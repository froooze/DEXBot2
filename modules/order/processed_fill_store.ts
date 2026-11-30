/**
 * @enum {string}
 */
import type { AccountOrdersLike } from '../types.js';
import { getErrorMessage } from '../utils/errors.js';
const PROCESSED_FILL_PERSISTENCE_MODES: { readonly IMMEDIATE: string; readonly BATCHED: string; readonly MANUAL: string } = Object.freeze({
    IMMEDIATE: 'immediate',
    BATCHED: 'batched',
    MANUAL: 'manual'
});

/**
 * Resolve the processed fill persistence mode from options.
 * @param {Object} [options] - Options object
 * @param {string} [options.persistenceMode] - Explicit persistence mode
 * @returns {string} Resolved persistence mode ('immediate', 'batched', or 'manual')
 */
function resolveProcessedFillPersistenceMode(options: { persistenceMode?: string } = {}): string {
    if (options?.persistenceMode === PROCESSED_FILL_PERSISTENCE_MODES.BATCHED) {
        return PROCESSED_FILL_PERSISTENCE_MODES.BATCHED;
    }
    if (options?.persistenceMode === PROCESSED_FILL_PERSISTENCE_MODES.IMMEDIATE) {
        return PROCESSED_FILL_PERSISTENCE_MODES.IMMEDIATE;
    }
    if (options?.persistenceMode === PROCESSED_FILL_PERSISTENCE_MODES.MANUAL) {
        return PROCESSED_FILL_PERSISTENCE_MODES.MANUAL;
    }
    return PROCESSED_FILL_PERSISTENCE_MODES.IMMEDIATE;
}

/**
 * @class
 */
class ProcessedFillStore {
    tracker: Map<string, number>;
    pendingWrites: Map<string, number> = new Map();
    _batchMs: number | undefined;
    _batchSize: number | undefined;
    _warn: (msg: string) => void;
    _persistTimer: ReturnType<typeof setTimeout> | null;
    _flushPromise: Promise<void>;
    /**
     * Outstanding write failures, one entry per fill key. A caller asking for
     * durability must see ONLY the failures of keys it asked to flush; a
     * store-wide verdict rolls back a credit whose own key was persisted just
     * because an unrelated key failed.
     */
    _flushFailures: Map<string, unknown>;
    /**
     * Keys whose write was abandoned by a credit rollback. A batch that was
     * already in flight when `discard()` ran must not resurrect the key on
     * failure — it would be persisted with no credit behind it.
     */
    _abandonedKeys: Set<string>;
    /** Keys currently inside a writer call. A discard while one is in flight
     *  cannot cancel the write, so the success path must compensate instead. */
    _inFlightKeys: Set<string>;
    _inFlightDiscarded: Set<string>;
    /** Keys whose compensating delete failed. A caller asking for durability
     *  must keep seeing the failure until the poison key is off disk. */
    _pendingCompensatingDeletes: Map<string, unknown>;
    _accountOrders: AccountOrdersLike | null;
    _shuttingDown: boolean;

    /**
     * Create a ProcessedFillStore instance.
     * @param {unknown} [options] - Configuration
     * @param {number} [options.batchMs] - Batch interval in ms for coalesced writes
     * @param {number} [options.batchSize] - Max batch size before auto-flush
     * @param {Function} [options.warn] - Warning logger function
     */
    constructor({
        batchMs,
        batchSize,
        warn
    }: { batchMs?: number; batchSize?: number; warn?: (msg: string) => void } = {}) {
        this.tracker = new Map();
        this.pendingWrites = new Map();
        this._batchMs = batchMs;
        this._batchSize = batchSize;
        this._warn = typeof warn === 'function' ? warn : () => {};
        this._persistTimer = null;
        this._flushPromise = Promise.resolve();
        this._flushFailures = new Map();
        this._abandonedKeys = new Set();
        this._inFlightKeys = new Set();
        this._inFlightDiscarded = new Set();
        this._pendingCompensatingDeletes = new Map();
        this._accountOrders = null;
        this._shuttingDown = false;
    }

    /**
     * Configure the store with an AccountOrders instance.
     * @param {Object} [options] - Configuration options
     * @param {Object} [options.accountOrders] - AccountOrders instance for persistence
     */
    configure({ accountOrders }: { accountOrders?: AccountOrdersLike } = {}): void {
        this._accountOrders = accountOrders || null;
    }

    /**
     * Set the shutting down flag to prevent delayed writes during shutdown.
     * @param {boolean} value - Shutting down flag
     */
    setShuttingDown(value: boolean): void {
        this._shuttingDown = value === true;
    }

    /**
     * Load persisted fill records from disk into the in-memory tracker.
     * @param {Object} [options] - Load options
     * @param {boolean} [options.forceReload=false] - Force reload from disk
     * @param {number|null} [options.minTimestamp=null] - Minimum timestamp filter
     * @returns {number} Number of persisted entries loaded
     */
    loadPersisted({ forceReload = false, minTimestamp = null }: { forceReload?: boolean; minTimestamp?: number | null } = {}): number {
        if (!this._accountOrders) return 0;

        const persistedFills = this._accountOrders.loadProcessedFills({
            forceReload,
            minTimestamp
        });

        for (const [fillKey, timestamp] of persistedFills) {
            const existing = this.tracker.get(fillKey);
            if (existing === undefined || timestamp > existing) {
                this.tracker.set(fillKey, timestamp);
            }
        }

        return persistedFills.size;
    }

    /**
     * Merge entries from a source Map into the in-memory tracker.
     * @param {Map<string, number>} sourceTracker - Source fill tracker to merge
     */
    mergeTracker(sourceTracker: Map<string, number>): void {
        if (!(sourceTracker instanceof Map) || sourceTracker === this.tracker) return;

        for (const [fillKey, timestamp] of sourceTracker) {
            const existing = this.tracker.get(fillKey);
            if (existing === undefined || timestamp > existing) {
                this.tracker.set(fillKey, timestamp);
            }
        }
    }

    /**
     * Persist a single fill key with deduplication.
     * Queues the write and flushes immediately unless mode is BATCHED or MANUAL.
     * @param {string} fillKey - Fill deduplication key
     * @param {number} timestamp - Processing timestamp
     * @param {Object} [options] - Persist options
     * @param {string} [options.mode='immediate'] - Persistence mode
     * @returns {Promise<void>}
     */
    async persist(fillKey: string, timestamp: number, { mode = PROCESSED_FILL_PERSISTENCE_MODES.IMMEDIATE }: { mode?: string } = {}): Promise<void> {
        if (!this._accountOrders || !fillKey) return;

        if (mode === PROCESSED_FILL_PERSISTENCE_MODES.MANUAL) {
            this._queue(fillKey, timestamp, { schedule: false });
            return;
        }
        this._queue(fillKey, timestamp);
        if (mode === PROCESSED_FILL_PERSISTENCE_MODES.IMMEDIATE) {
            // Scope the durability check to THIS key. A whole-store flush can
            // throw on an unrelated key's failure and roll back a credit whose
            // own write already landed.
            await this.flushKeys([fillKey], 'fill-persist', { throwOnError: true });
        }
    }

    /**
     * Discard a write for a fill whose credit was rolled back.
     *
     * The key identifies ONE trade: a concurrent queued write with a later
     * timestamp is the same trade seen by a losing writer, not an independent
     * fact worth keeping. The old timestamp guard let that duplicate survive
     * the winner's rollback, so the next flush booked the fill with no credit
     * and `isFillBooked` refused every retry (also after a restart).
     *
     * A batch already drained into an in-flight write cannot be un-queued here,
     * so mark the key abandoned too: if that batch fails, its catch must not
     * requeue the key or record a failure for it.
     * @param {string} fillKey - Fill key to discard
     * @param {number} [_timestamp] - Accepted for caller compatibility; ignored
     */
    discard(fillKey: string, _timestamp?: number): void {
        this.pendingWrites.delete(fillKey);
        this._abandonedKeys.add(fillKey);
        this._flushFailures.delete(fillKey);
        // The credit behind this key is gone. Whatever row exists on disk (an
        // older booking's row, or one an in-flight write just landed) is now
        // unbacked and must be deleted. Recording the poison here is what makes
        // a re-booking that FAILS AGAIN re-arm the compensating delete: _queue
        // deliberately keeps this record so a new credit can supersede it.
        if (!this._pendingCompensatingDeletes.has(fillKey)) {
            this._pendingCompensatingDeletes.set(fillKey, null);
        }
        // A batch already handed to the writer cannot be un-queued here. Record
        // that fact so its success path removes the key again instead of
        // leaving a booked fill with no credit behind it.
        if (this._inFlightKeys.has(fillKey)) this._inFlightDiscarded.add(fillKey);
    }

    /** Compensating delete for a key discarded while its write was in flight.
     *  Throws so the caller fails closed instead of reporting durability while
     *  a key with no credit behind it is still on disk. */
    async _deletePersistedKeys(fillKeys: string[]): Promise<void> {
        const deleteFn = this._accountOrders?.deleteProcessedFills;
        if (typeof deleteFn !== 'function' || fillKeys.length === 0) return;
        await deleteFn.call(this._accountOrders, fillKeys);
    }

    /**
     * Retry compensating deletes; keeps their failures visible to callers.
     *
     * Deletes share the writer promise with every flush: a delete that is
     * already awaited cannot be cancelled by a re-booking, so letting it run
     * outside the chain let a stale delete remove the NEW row written by that
     * re-booking (double credit on restart). Serializing here makes the pair
     * ordered; the live-ownership check at execution time skips a delete whose
     * key has a new credit queued or claimed.
     */
    async _retryCompensatingDeletes(): Promise<void> {
        if (this._pendingCompensatingDeletes.size === 0 || !this._accountOrders) return;
        for (const fillKey of [...this._pendingCompensatingDeletes.keys()]) {
            const task = async () => {
                if (!this._pendingCompensatingDeletes.has(fillKey)) return;
                // A new booking owns this key. Its write is queued behind this
                // task, so deleting now would only remove the superseded row —
                // and if the write already landed, the row is the new credit's.
                if (this.pendingWrites.has(fillKey) || this.tracker.has(fillKey)) return;
                try {
                    await this._deletePersistedKeys([fillKey]);
                    this._pendingCompensatingDeletes.delete(fillKey);
                    this._flushFailures.delete(fillKey);
                } catch (err) {
                    this._flushFailures.set(fillKey, err);
                    this._pendingCompensatingDeletes.set(fillKey, err);
                    // Keep retrying until the poisoned key is actually gone; the
                    // empty-queue flush path does not schedule anything on its own.
                    this._schedule();
                }
            };
            this._flushPromise = this._flushPromise.then(task, task);
        }
        await this._flushPromise;
    }

    /** Throw the first outstanding failure for the keys this caller asked about. */
    _throwOnFailedKeys(keys: Iterable<string>): void {
        for (const fillKey of keys) {
            if (this._flushFailures.has(fillKey)) throw this._flushFailures.get(fillKey);
        }
    }

    /** Whole-store verdict, used only by callers that must not persist a
     *  credited snapshot while a discarded key is still on disk. */
    _throwOnPendingCompensatingDeletes(): void {
        for (const [fillKey, error] of this._pendingCompensatingDeletes) {
            if (error != null) throw error;
            if (this._flushFailures.has(fillKey)) throw this._flushFailures.get(fillKey);
        }
    }

    /**
     * Flush all pending writes to persistent storage.
     * @param {string} [reason='manual'] - Reason label for logging
     * @param {Object} [options] - Flush options
     * @param {boolean} [options.throwOnError=false] - Re-throw on flush failure
     * @returns {Promise<void>}
     */
    async flush(reason: string = 'manual', { throwOnError = false }: { throwOnError?: boolean } = {}): Promise<void> {
        if (this._persistTimer) {
            clearTimeout(this._persistTimer);
            this._persistTimer = null;
        }

        // Capture what THIS call is responsible for before any concurrent
        // drain can empty the queue. A caller that asked for durability of a
        // key drained by another flush must still see that key's failure.
        const requestedKeys = new Set(this.pendingWrites.keys());

        if (!this._accountOrders) {
            await this._flushPromise;
            await this._retryCompensatingDeletes();
            if (throwOnError) {
                this._throwOnFailedKeys(requestedKeys);
                this._throwOnPendingCompensatingDeletes();
            }
            return;
        }

        await this._retryCompensatingDeletes();

        if (this.pendingWrites.size === 0) {
            await this._flushPromise;
            if (throwOnError) {
                this._throwOnFailedKeys(requestedKeys);
                this._throwOnPendingCompensatingDeletes();
            }
            return;
        }

        const batch = new Map(this.pendingWrites);
        this.pendingWrites.clear();
        await this._flushBatch(batch, requestedKeys, reason, throwOnError, 'processed', true);
    }

    /**
     * Flush pending writes for specific fill keys.
     * @param {string[]|Set<string>} fillKeys - Fill keys to flush
     * @param {string} [reason='manual-selected'] - Reason label for logging
     * @param {Object} [options] - Flush options
     * @param {boolean} [options.throwOnError=false] - Re-throw on flush failure
     * @returns {Promise<void>}
     */
    async flushKeys(fillKeys: string[] | Set<string>, reason: string = 'manual-selected', { throwOnError = false }: { throwOnError?: boolean } = {}): Promise<void> {
        const keySet = fillKeys instanceof Set ? fillKeys : new Set(fillKeys || []);
        if (keySet.size === 0) return;

        if (!this._accountOrders) {
            await this._flushPromise;
            await this._retryCompensatingDeletes();
            if (throwOnError) this._throwOnFailedKeys(keySet);
            return;
        }

        await this._retryCompensatingDeletes();

        const batch = new Map();
        for (const fillKey of keySet) {
            if (!fillKey || !this.pendingWrites.has(fillKey)) continue;
            batch.set(fillKey, this.pendingWrites.get(fillKey));
            this.pendingWrites.delete(fillKey);
        }

        // Even when a concurrent flush drained all of these keys, the caller
        // asked for proof that ITS keys are durable — pass the full key set,
        // not only what was left in the queue.
        await this._flushBatch(batch, keySet, reason, throwOnError, 'selected processed');
    }

    /**
     * Persist a batch of already-dequeued fills, re-queuing entries when the
     * write fails. Shared by flush() and flushKeys() so the retry/back-off
     * path cannot drift apart.
     * @param {Map<string, number>} batch - Dequeued fill keys to persist
     * @param {Iterable<string>} requestedKeys - Keys the caller needs proof for
     *   (may be wider than `batch` when a concurrent flush drained them)
     * @param {string} reason - Reason label for logging
     * @param {boolean} throwOnError - Re-throw on failure of a requested key
     * @param {string} descriptor - Noun describing the batch in the failure log
     * @returns {Promise<void>}
     */
    async _flushBatch(batch: Map<string, number>, requestedKeys: Iterable<string>, reason: string, throwOnError: boolean, descriptor: string, wholeStore: boolean = false): Promise<void> {
        if (batch.size === 0) {
            await this._flushPromise;
            // A concurrent flush may have drained and failed these keys; the
            // caller asked for durability proof of its own keys, so surface
            // only THOSE failures.
            if (throwOnError) {
                this._throwOnFailedKeys(requestedKeys);
                if (wholeStore) this._throwOnPendingCompensatingDeletes();
            }
            return;
        }

        const flushWork = async () => {
            // A credit rollback can discard a key after this batch was dequeued
            // but before the writer settles. Never send an abandoned key to disk
            // in the first place; when the discard lands mid-write, compensate
            // after the write succeeds.
            const writing = new Map([...batch].filter(([fillKey]) => !this._abandonedKeys.has(fillKey)));
            for (const fillKey of writing.keys()) this._inFlightKeys.add(fillKey);
            try {
                if (writing.size > 0) {
                    await this._accountOrders!.updateProcessedFillsBatch(writing);
                }
                // A successful write clears only ITS keys from any outstanding
                // failure; unrelated failed keys stay visible to their callers.
                for (const fillKey of writing.keys()) {
                    if (this._inFlightDiscarded.has(fillKey)) {
                        // Keep the abandoned marker: a retry must not re-book a
                        // fill whose credit was rolled back, but the key the
                        // writer just landed has to be removed from disk. A
                        // failed delete must stay visible to durability callers.
                        try {
                            await this._deletePersistedKeys([fillKey]);
                            this._flushFailures.delete(fillKey);
                            this._pendingCompensatingDeletes.delete(fillKey);
                        } catch (err) {
                            this._flushFailures.set(fillKey, err);
                            this._pendingCompensatingDeletes.set(fillKey, err);
                            this._warn(`[FILL-DEDUP] Failed to remove abandoned fill ${fillKey}: ${getErrorMessage(err)}`);
                        }
                    } else {
                        this._flushFailures.delete(fillKey);
                        this._abandonedKeys.delete(fillKey);
                        // The row that just landed is backed by a live credit;
                        // a pending compensating delete (from an earlier
                        // rolled-back booking) must not remove it later.
                        this._pendingCompensatingDeletes.delete(fillKey);
                    }
                }
                if (this._pendingCompensatingDeletes.size > 0) this._schedule();
            } catch (err) {
                // Record failures per key on the STORE, not in this call's
                // closure: a concurrent caller awaiting `_flushPromise` must
                // learn that ITS key failed or it credits a fill whose key was
                // never persisted (double credit on crash/replay).
                for (const [fillKey, timestamp] of batch) {
                    // A rollback during this batch's flight abandoned the key.
                    // Requeuing it would persist a fill with no credit behind it.
                    if (this._abandonedKeys.has(fillKey)) {
                        // The credit was rolled back but a row may still be on
                        // disk from this or an earlier booking. Keep the poison
                        // so the retry loop removes it; never requeue the key.
                        if (!this._pendingCompensatingDeletes.has(fillKey)) {
                            this._pendingCompensatingDeletes.set(fillKey, null);
                        }
                        continue;
                    }
                    this._flushFailures.set(fillKey, err);
                    const queuedTimestamp = this.pendingWrites.get(fillKey);
                    if (queuedTimestamp === undefined || timestamp > queuedTimestamp) {
                        this.pendingWrites.set(fillKey, timestamp);
                    }
                }
                this._warn(`[FILL-DEDUP] Failed to flush ${batch.size} ${descriptor} fill record(s) (${reason}): ${getErrorMessage(err)}`);
                this._schedule();
            } finally {
                for (const fillKey of writing.keys()) {
                    this._inFlightKeys.delete(fillKey);
                    this._inFlightDiscarded.delete(fillKey);
                }
            }
        };

        this._flushPromise = this._flushPromise.then(flushWork, flushWork);
        await this._flushPromise;
        if (throwOnError) {
            this._throwOnFailedKeys(requestedKeys);
            if (wholeStore) this._throwOnPendingCompensatingDeletes();
        }
    }

    /**
     * Queue a fill key for batched persistence.
     * @param {string} fillKey - Fill deduplication key
     * @param {number} timestamp - Processing timestamp
     * @param {Object} [options] - Queue options
     * @param {boolean} [options.schedule=true] - Schedule auto-flush timer
     * @private
     */
    _queue(fillKey: string, timestamp: number, { schedule = true }: { schedule?: boolean } = {}): void {
        // A new booking of this key supersedes an abandoned write: its own
        // failure/retry bookkeeping must not be suppressed by the old one.
        this._abandonedKeys.delete(fillKey);
        // An in-flight write from the OLD booking must not be compensated after
        // a new booking has legitimately re-queued this key. The poison record
        // is deliberately KEPT: the new credit may itself fail, and then the
        // unbacked row still has to be deleted. A successful write clears it in
        // _flushBatch, and the compensating-delete task skips a live key.
        this._inFlightDiscarded.delete(fillKey);
        this._flushFailures.delete(fillKey);
        const existing = this.pendingWrites.get(fillKey);
        if (existing === undefined || timestamp > existing) {
            this.pendingWrites.set(fillKey, timestamp);
        }

        if (!schedule) return;

        if (this._batchSize !== undefined && this.pendingWrites.size >= this._batchSize) {
            void this.flush('batch-size');
            return;
        }

        this._schedule();
    }

    /**
     * Schedule a delayed flush if not already scheduled.
     * @private
     */
    _schedule(): void {
        if (this._persistTimer || this._shuttingDown ||
            (this.pendingWrites.size === 0 && this._pendingCompensatingDeletes.size === 0)) return;

        const batchMs = Number(this._batchMs);
        // Always use a macrotask: a compensation retry that re-arms from a
        // synchronous immediate flush would recurse without yielding.
        const delayMs = Number.isFinite(batchMs) && batchMs >= 0 ? batchMs : 0;
        this._persistTimer = setTimeout(() => {
            this._persistTimer = null;
            void this.flush('timer');
        }, delayMs);
    }
}

export { ProcessedFillStore, PROCESSED_FILL_PERSISTENCE_MODES, resolveProcessedFillPersistenceMode }

