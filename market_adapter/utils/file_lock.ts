'use strict';

import { getErrorCode } from '../../modules/utils/errors.js';
import { getStorage } from '../../modules/storage/index.js';
import type { UnknownRecord } from '../../modules/types.js';
import { getProcessDiscovery, matchNodeScriptArgs } from '../../modules/process_discovery.js';
import { path } from '../../modules/path_api.js';
import { isBrowser } from '../../modules/env.js';
import { runtime } from '../../modules/runtime.js';
import { MARKET_ADAPTER } from '../../modules/constants.js';
const storage = getStorage();
const { readJSON, unlink: safeUnlink } = storage;

interface AcquireLockOptions {
    staleMs?: number;
    timeoutMs?: number;
    retryMs?: number;
    maxAttempts?: number;
    contention?: 'throw' | 'wait';
    aliveCheck?: ((pid: number) => boolean) | null;
    buildPayload?: () => UnknownRecord;
    alreadyRunningMsg?: string | (() => string);
    /** Build a typed error for verified live-lock contention. */
    conflictError?: (message: string) => Error;
    timeoutMsg?: string;
}

interface AcquiredLock {
    fd: number | null;
    lockPath: string;
    heartbeat: ReturnType<typeof setInterval> | null;
    ownerId: number | string;
}

/**
 * Identity token for a lock acquisition. Always unique per acquire — NOT the
 * pid — so release-time token comparison stays correct even where pids can
 * collide across holders (e.g. containers sharing a mounted volume). The
 * composite fallback covers runtimes without crypto.randomUUID.
 */
function _lockOwnerId(): number | string {
    if (typeof globalThis !== 'undefined' && globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
        return globalThis.crypto.randomUUID();
    }
    return `lock-${runtime.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * Read a lock payload. Returns the parsed record, or `null` when the file
 * could not be read/parsed at all (missing mid-race, EACCES, malformed
 * JSON) — callers must treat `null` as UNKNOWN ownership, never as an
 * empty lock they may freely steal or unlink. A readable non-object
 * payload reads as `{}` (present but carrying no pid/token).
 */
function loadLockInfo(lockPath: string): UnknownRecord | null {
    try {
        const parsed = readJSON(lockPath);
        return parsed && typeof parsed === 'object' ? parsed as UnknownRecord : {};
    } catch (_) {
        return null;
    }
}

/**
 * Entrypoint basenames a market-adapter lock holder can legitimately run
 * as: the standalone adapter, or the dexbot runtime entrypoints that embed
 * it (runOnceForAma). Matched in Node's script-argument position via the
 * shared `matchNodeScriptArgs`, so an ordinary argument that merely
 * mentions `unlock.js`/`market_adapter.js` never qualifies.
 */
const ADAPTER_HOLDER_SCRIPT_BASENAMES = new Set([
    'market_adapter.js', 'market_adapter.ts',
    'dexbot.js', 'dexbot.ts',
    'bot.js', 'bot.ts',
    'pm2.js', 'pm2.ts',
    'credential-daemon.js', 'credential-daemon.ts',
    'unlock.js', 'unlock.ts',
]);

function isLikelyMarketAdapterProcess(pid: number): boolean {
    const discovery = getProcessDiscovery();
    if (!discovery.isAlive(pid)) return false;
    if (typeof discovery.readArgsStrict === 'function') {
        const args = discovery.readArgsStrict(pid);
        // Alive but argv unreadable (EACCES/hidepid, or a platform with no
        // argv source — see FallbackProcessDiscovery.readArgsStrict):
        // UNKNOWN — the holder may be a live adapter, so report likely and
        // let lock callers preserve the lock instead of stealing it on a
        // read failure. A genuinely dead holder still expires via the
        // mtime-stale check, which runs before this alive check.
        if (args === null) return true;
        if (args.length === 0) return false;
        return matchNodeScriptArgs(args, ADAPTER_HOLDER_SCRIPT_BASENAMES);
    }
    // Discovery implementations without the tri-state read (test doubles):
    // fall back to the plain argv read + the same script-position matcher.
    // An empty argv here keeps the historical `false` (double's choice);
    // production discoveries all provide the strict read.
    const args = discovery.readArgs(pid);
    if (!args || args.length === 0) return false;
    return matchNodeScriptArgs(args, ADAPTER_HOLDER_SCRIPT_BASENAMES);
}

function sleepSync(ms: number): void {
    const buffer = new SharedArrayBuffer(4);
    const view = new Int32Array(buffer);
    Atomics.wait(view, 0, 0, ms);
}

function sleepAsync(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Classify a contended lock file: `stale` (mtime expired or holder proven
 * dead — the caller may unlink and retry), `gone` (verifiably vanished —
 * the caller retries WITHOUT unlinking, so a new holder that re-acquired
 * in the race window is never deleted), or `live` (holder plausibly
 * alive / ownership unverifiable — contention handling applies).
 * Verification failure is not evidence of staleness: non-ENOENT `stat`
 * errors propagate so callers reject acquisition and preserve the lock.
 * The one benign failure is ENOENT — the holder released between the
 * contender's EEXIST and this stat.
 */
interface LockHolderClassification {
    verdict: 'stale' | 'gone' | 'live';
    /** Identity of the file that was classified (its mtime + owner token),
     * captured so a caller stealing a stale lock can re-verify immediately
     * before unlinking that the file at the path is still the classified
     * one — a successor that re-acquired in the classify→unlink gap has a
     * different mtime/token and must never be unlinked. */
    mtimeMs: number | null;
    ownerId: unknown;
}

function _classifyLockHolder(lockPath: string, staleMs: number, now: number, aliveCheck: ((pid: number) => boolean) | null): LockHolderClassification {
    let stat: ReturnType<typeof storage.stat>;
    try {
        stat = storage.stat(lockPath);
    } catch (err) {
        if (getErrorCode(err) === 'ENOENT') return { verdict: 'gone', mtimeMs: null, ownerId: null };
        throw err;
    }
    const snapshotOwnerId = (): unknown => {
        try {
            return loadLockInfo(lockPath)?.ownerId ?? null;
        } catch (_) {
            return null;
        }
    };
    if ((now - stat.mtimeMs) > staleMs) return { verdict: 'stale', mtimeMs: stat.mtimeMs, ownerId: snapshotOwnerId() };
    if (aliveCheck) {
        const info = loadLockInfo(lockPath);
        // Unreadable payload: ownership cannot be verified — treat the
        // holder as alive (same rule as a non-numeric owner id below).
        if (info === null) return { verdict: 'live', mtimeMs: stat.mtimeMs, ownerId: null };
        const pid = Number(info.pid);
        // Non-numeric owner ids (UUID fallback when runtime.pid is unusable)
        // cannot be liveness-checked — treat the holder as alive rather than
        // stealing a lock we cannot verify.
        if (!Number.isInteger(pid) || pid <= 0) return { verdict: 'live', mtimeMs: stat.mtimeMs, ownerId: info.ownerId ?? null };
        if (!aliveCheck(pid)) return { verdict: 'stale', mtimeMs: stat.mtimeMs, ownerId: info.ownerId ?? null };
    }
    return { verdict: 'live', mtimeMs: stat.mtimeMs, ownerId: snapshotOwnerId() };
}

/**
 * Re-verify, immediately before unlinking a lock classified stale, that the
 * file at the path is still the classified one (same mtime and owner token;
 * a heartbeat between classify and now also changes mtime and preserves the
 * file). Any verification failure — vanished, unreadable, changed — reads
 * as "not the classified file": the caller must not unlink. This shrinks
 * the classify→unlink race to the unlink itself; POSIX offers no atomic
 * compare-and-unlink for paths, so a successor created in the final instant
 * remains theoretically removable, but the multi-millisecond classify
 * window (payload read + liveness probe) no longer is.
 */
function _isClassifiedLockFile(lockPath: string, classified: LockHolderClassification): boolean {
    try {
        const stat = storage.stat(lockPath);
        if (classified.mtimeMs === null || stat.mtimeMs !== classified.mtimeMs) return false;
        const info = loadLockInfo(lockPath);
        // Unreadable at both reads: identity rests on the matched mtime
        // alone (an expired-payload lock stays stealable); unreadable now
        // but readable at classify time is a changed file — preserve it.
        if (info === null) return classified.ownerId === null;
        return (info.ownerId ?? null) === classified.ownerId;
    } catch (_) {
        return false;
    }
}

interface ResolvedLockPayload {
    ownerId: number | string;
    buildPayload: () => UnknownRecord;
    resolveRunningMsg: () => string;
    timeoutMsg: string;
}

/**
 * Resolve the ownership token, payload builder, and lazy error messages shared
 * by the sync and async lock cores.
 */
function _resolveLockPayload(lockPath: string, opts: AcquireLockOptions, timeoutMs: number): ResolvedLockPayload {
    const ownerId = _lockOwnerId();
    const buildPayloadFn = opts.buildPayload;
    const buildPayload = typeof buildPayloadFn === 'function'
        ? () => ({ ...buildPayloadFn(), ownerId })
        : () => ({ pid: runtime.pid, at: Date.now(), ownerId });
    const alreadyRunningMsg = opts.alreadyRunningMsg;
    const resolveRunningMsg = typeof alreadyRunningMsg === 'function'
        ? alreadyRunningMsg
        : () => (alreadyRunningMsg || `already locked: `);
    const timeoutMsg = opts.timeoutMsg || `Could not acquire lock on ${lockPath} within ${timeoutMs}ms`;
    return { ownerId, buildPayload, resolveRunningMsg, timeoutMsg };
}

/**
 * Shared file-lock primitive.
 *
 * Collapses the previous three lock variants (market-adapter lifecycle lock,
 * per-path short-lived lock, async per-path lock) into one EEXIST / stale-mtime
 * / unlink / retry loop. Behavior is parameterized via opts:
 *
 *   staleMs          - lock age (mtime) after which a lock is considered stale
 *   timeoutMs        - hard deadline; default Infinity (bounded by maxAttempts)
 *   retryMs          - sleep between failed attempts (0 = busy retry)
 *   maxAttempts      - cap on attempts (default Infinity)
 *   contention       - 'throw' | 'wait' when a fresh live lock is found
 *   aliveCheck       - fn(pid) => boolean; when false the lock may be stolen
 *   heartbeatMs      - derived internally as clamp(staleMs/2, 1s..30s) so the
 *                      beat always fires strictly inside the staleness window
 *   buildPayload     - fn() => object written into the lock file
 *   alreadyRunningMsg / timeoutMsg - error message string, or fn() => string
 *                      (evaluated lazily at throw time, so e.g. the pid is read
 *                      from the lock file only when contention is actually hit)
 */
function _acquireLockCore(lockPath: string, opts: AcquireLockOptions = {}): AcquiredLock {
    const staleMs = typeof opts.staleMs === 'number' && Number.isFinite(opts.staleMs) && opts.staleMs > 0 ? opts.staleMs : 30000;
    const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : Infinity;
    const retryMs = typeof opts.retryMs === 'number' && Number.isFinite(opts.retryMs) && opts.retryMs > 0 ? opts.retryMs : 0;
    const maxAttempts = typeof opts.maxAttempts === 'number' && Number.isFinite(opts.maxAttempts) && opts.maxAttempts > 0 ? opts.maxAttempts : Infinity;
    const contention = opts.contention === 'wait' ? 'wait' : 'throw';
    const aliveCheck = typeof opts.aliveCheck === 'function' ? opts.aliveCheck : null;
    // The heartbeat must fire strictly inside the staleness window, otherwise a
    // live-held lock looks stale between beats and can be stolen.
    const heartbeatMs = Math.min(
        MARKET_ADAPTER.FILE_LOCK_HEARTBEAT_MAX_MS,
        Math.max(MARKET_ADAPTER.FILE_LOCK_HEARTBEAT_MIN_MS, Math.floor(staleMs / 2))
    );
    const { ownerId, buildPayload, resolveRunningMsg, timeoutMsg } = _resolveLockPayload(lockPath, opts, timeoutMs);

    const deadline = Number.isFinite(timeoutMs) ? Date.now() + timeoutMs : Infinity;
    let attempts = 0;
    let goneRetries = 0;

    while (attempts < maxAttempts && Date.now() < deadline) {
        let fd: number | null = null;
        let acquiredThisIteration = false;
        try {
            fd = storage.open(lockPath, 'wx');
            acquiredThisIteration = true;
            storage.write(fd, `${JSON.stringify(buildPayload(), null, 2)}\n`);
            let heartbeat: ReturnType<typeof setInterval> | null = null;
            if (heartbeatMs > 0) {
                heartbeat = setInterval(() => {
                    try {
                        const ts = new Date();
                        storage.utimes(lockPath, ts, ts);
                    } catch (_) {}
                }, heartbeatMs);
                if (typeof heartbeat.unref === 'function') heartbeat.unref();
            }
            return { fd, lockPath, heartbeat, ownerId };
        } catch (err) {
            if (fd !== null) {
                try { storage.close(fd); } catch (_) {}
            }
            if (acquiredThisIteration) {
                // We created the file but failed to write the payload (e.g.
                // ENOSPC). Remove the orphaned lock we just created so we do
                // not lock out every later contender with a "fresh" lock file.
                try { safeUnlink(lockPath); } catch (_) {}
            }
            if (getErrorCode(err) !== 'EEXIST') throw err;

            const classified = _classifyLockHolder(lockPath, staleMs, Date.now(), aliveCheck);
            const lockVerdict = classified.verdict;
            if (lockVerdict === 'gone' && goneRetries < maxAttempts) {
                // Vanished mid-race: retry the create without unlinking
                // (a new holder may already have re-acquired the path) and
                // without burning the finite attempt budget — the vanish
                // is not contention. Capped at maxAttempts so a pathological
                // vanish/reappear cycle still terminates via contention.
                goneRetries++;
                if (retryMs > 0) sleepSync(retryMs);
                continue;
            }
            attempts++;
            if (lockVerdict === 'stale') {
                // Only unlink the exact file classified stale: a successor
                // that re-acquired in the gap (different mtime/token) is
                // preserved and the loop re-contends against it.
                if (_isClassifiedLockFile(lockPath, classified)) safeUnlink(lockPath);
                if (retryMs > 0) sleepSync(retryMs);
                continue;
            }
            if (contention === 'wait') {
                if (retryMs > 0) sleepSync(retryMs);
                continue;
            }
            const message = resolveRunningMsg();
            throw opts.conflictError ? opts.conflictError(message) : new Error(message);
        }
    }

    throw new Error(timeoutMsg);
}

/**
 * Release helper shared by the sync/async variants: only unlink the lock file
 * when it still carries our ownership token. If the token differs (our stale
 * lock was already stolen and re-created by another process) the file belongs
 * to someone else and must be left alone.
 */
function _releaseOwnedLock(lockPath: string, ownerId: number | string | null | undefined, unlinkFn: (p: string) => void): boolean {
    const info = loadLockInfo(lockPath);
    // Unreadable payload with a token to verify against: ownership is
    // UNKNOWN, so preserve the file (a later stale check expires it)
    // rather than unlinking what may be a foreign lock. Token-less
    // (legacy) releases keep the historical unlink behavior.
    if (info === null) {
        if (ownerId != null) return false;
        unlinkFn(lockPath);
        return true;
    }
    if (info.ownerId != null && ownerId != null && info.ownerId !== ownerId) return false;
    unlinkFn(lockPath);
    return true;
}

async function _acquireLockCoreAsync(lockPath: string, opts: AcquireLockOptions = {}): Promise<() => void> {
    const staleMs = typeof opts.staleMs === 'number' && Number.isFinite(opts.staleMs) && opts.staleMs > 0 ? opts.staleMs : 30000;
    const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 5000;
    const retryMs = typeof opts.retryMs === 'number' && Number.isFinite(opts.retryMs) && opts.retryMs > 0 ? opts.retryMs : 50;
    const aliveCheck = typeof opts.aliveCheck === 'function' ? opts.aliveCheck : null;
    const contention = opts.contention === 'wait' ? 'wait' : 'throw';
    const { ownerId, buildPayload, resolveRunningMsg, timeoutMsg } = _resolveLockPayload(lockPath, opts, timeoutMs);

    const deadline = Date.now() + timeoutMs;
    const release = (): void => {
        _releaseOwnedLock(lockPath, ownerId, (p: string) => storage.unlink(p));
    };

    // Create-and-write with POSITIVE creation proof, mirroring the sync
    // core: open('wx') first, payload built/written second. A failure
    // after a successful open may have left our partial file behind and
    // only then is it unlinked directly; a failure before/at open
    // (buildPayload throw happens after open here, ensureDir/open errors
    // before it) created nothing of ours, so no cleanup unlink runs and a
    // foreign lock can never be deleted by inference from absence/stat.
    const tryCreate = (): boolean => {
        // Browser storage has no fd API (open/write/close throw there);
        // its writeJSON wx is atomic (stringify-then-set): success proves
        // creation, failure created nothing — no cleanup unlink either way.
        if (isBrowser()) {
            storage.writeJSON(lockPath, buildPayload(), { flag: 'wx' });
            return true;
        }
        let fd: number | null = null;
        let created = false;
        try {
            try { storage.ensureDir(path.dirname(lockPath)); } catch (_) {}
            fd = storage.open(lockPath, 'wx');
            created = true;
            const payload = buildPayload();
            storage.write(fd, `${JSON.stringify(payload, null, 2)}\n`);
            const fdToClose = fd;
            fd = null;
            storage.close(fdToClose);
            return true;
        } catch (err) {
            if (fd !== null) {
                try { storage.close(fd); } catch (_) {}
            }
            if (created) {
                try { safeUnlink(lockPath); } catch (_) {}
            }
            throw err;
        }
    };

    while (Date.now() < deadline) {
        try {
            if (tryCreate()) return release;
        } catch (err) {
            if (getErrorCode(err) !== 'EEXIST') throw err;
            const classified = _classifyLockHolder(lockPath, staleMs, Date.now(), aliveCheck);
            const lockVerdict = classified.verdict;
            if (lockVerdict === 'gone') {
                // Vanished mid-race: retry the create without unlinking
                // (a new holder may already have re-acquired the path).
                await sleepAsync(retryMs);
                continue;
            }
            if (lockVerdict === 'stale') {
                try {
                    // Only unlink the exact file classified stale (see the
                    // sync core): a successor that re-acquired in the gap
                    // keeps its lock and we re-contend against it below.
                    if (_isClassifiedLockFile(lockPath, classified)) {
                        try { storage.unlink(lockPath); } catch (_) {}
                        if (tryCreate()) return release;
                    }
                } catch (err) {
                    // EEXIST = another writer beat us to the re-create:
                    // fall through and retry. Anything else (payload throw,
                    // ENOSPC after our create — already cleaned up inside
                    // tryCreate) propagates instead of being masked by a
                    // deadline timeout one loop turn later.
                    if (getErrorCode(err) !== 'EEXIST') throw err;
                }
                await sleepAsync(retryMs);
                continue;
            }
            if (aliveCheck && contention !== 'wait') {
                const message = resolveRunningMsg();
                throw opts.conflictError ? opts.conflictError(message) : new Error(message);
            }
            // Wait mode (the public acquireFileLock contract, mirroring the
            // sync core): a verified-live holder is waited out until the
            // deadline, which exits via timeoutMsg below — conflictError is
            // only invoked on the throw path.
            await sleepAsync(retryMs);
        }
    }

    throw new Error(timeoutMsg);
}

/**
 * Market-adapter lifecycle lock: long stale window + heartbeat + process-aware
 * ownership check, so a live adapter lock is never stolen by a newer process.
 */
function acquireFileLockSync(lockPath: string, opts: AcquireLockOptions = {}): AcquiredLock {
    const staleMs = typeof opts.staleMs === 'number' && Number.isFinite(opts.staleMs) && opts.staleMs > 0 ? opts.staleMs : (6 * 3600 * 1000);
    // Explicit opts override the market-adapter defaults (default payload,
    // liveness heuristic, and message). Callers that pass none — the market
    // adapter lifecycle lock — keep the exact behavior above; generic callers
    // (e.g. the per-account bot instance lock) parameterize their own payload,
    // holder liveness, and contention message.
    const buildPayload = typeof opts.buildPayload === 'function'
        ? opts.buildPayload
        : () => ({ pid: runtime.pid, createdAt: new Date().toISOString() });
    const aliveCheck = typeof opts.aliveCheck === 'function' ? opts.aliveCheck : isLikelyMarketAdapterProcess;
    // Function form keeps the lazy holder-pid read; string form passes
    // through verbatim (the core resolver honors both). timeoutMs/retryMs/
    // maxAttempts/contention are deliberately NOT honored here: this is the
    // fail-fast lifecycle specialization (maxAttempts 2, throw contention).
    const resolveRunningMsg = typeof opts.alreadyRunningMsg === 'function'
        ? opts.alreadyRunningMsg
        : (typeof opts.alreadyRunningMsg === 'string'
            ? opts.alreadyRunningMsg
            : () => `market adapter already running (lock: ${lockPath}, pid: ${loadLockInfo(lockPath)?.pid ?? 'unknown'})`);
    return _acquireLockCore(lockPath, {
        staleMs,
        maxAttempts: 2,
        retryMs: 0,
        contention: 'throw',
        aliveCheck,
        // The payload's `pid` is display metadata for this message; the
        // release-time identity token is the core-injected `ownerId` (always a
        // fresh unique id, never reused across acquires).
        buildPayload,
        // Evaluated lazily at throw time so the reported pid reflects the lock
        // holder at the moment contention is detected, not the state when this
        // function was first called (loadLockInfo tolerates a missing lock file).
        alreadyRunningMsg: resolveRunningMsg,
        conflictError: opts.conflictError,
        timeoutMsg: opts.timeoutMsg || `cannot acquire lock: ${lockPath}`,
    });
}

function releaseFileLockSync(lock: { heartbeat?: ReturnType<typeof setInterval> | null; fd?: number | null; lockPath?: string; ownerId?: number | string } | null): void {
    if (!lock) return;
    try { if (lock.heartbeat) clearInterval(lock.heartbeat); } catch (_) {}
    try { if (typeof lock.fd === 'number') storage.close(lock.fd); } catch (_) {}
    if (lock.lockPath) {
        // Ownership-checked release: if our lock was stolen and re-created by
        // another process, leave the new holder's lock file alone.
        _releaseOwnedLock(lock.lockPath, lock.ownerId, (p: string) => safeUnlink(p));
    }
}

/**
 * Short-lived per-path lock (e.g. dynamic grid snapshots): waits for the holder
 * to release (or for the lock to go stale) up to timeoutMs.
 */
function acquirePathLockSync(filePath: string, opts: AcquireLockOptions = {}): AcquiredLock {
    const lockPath = `${filePath}.lock`;
    const staleMs = typeof opts.staleMs === 'number' && Number.isFinite(opts.staleMs) && opts.staleMs > 0 ? opts.staleMs : 30000;
    const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 5000;
    const retryMs = typeof opts.retryMs === 'number' && Number.isFinite(opts.retryMs) && opts.retryMs > 0 ? opts.retryMs : 50;
    const lock = _acquireLockCore(lockPath, {
        staleMs,
        timeoutMs,
        retryMs,
        contention: 'wait',
        // Forward the caller's ownership-aware options like the sibling
        // acquirers do (previously dropped silently here). Note the wait
        // contract: conflictError is only invoked on the sync core's
        // throw-contention path, so in this wait mode a live holder exits
        // via timeoutMsg at the deadline instead.
        aliveCheck: opts.aliveCheck,
        buildPayload: opts.buildPayload,
        conflictError: opts.conflictError,
        timeoutMsg: opts.timeoutMsg || `Could not acquire lock on ${filePath} within ${timeoutMs}ms`,
    });
    return { fd: lock.fd, lockPath: lock.lockPath, heartbeat: lock.heartbeat, ownerId: lock.ownerId };
}

async function acquireFileLock(filePath: string, opts: AcquireLockOptions = {}): Promise<() => void> {
    const lockPath = `${filePath}.lock`;
    const staleMs = typeof opts.staleMs === 'number' && Number.isFinite(opts.staleMs) && opts.staleMs > 0 ? opts.staleMs : 30000;
    const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 5000;
    return _acquireLockCoreAsync(lockPath, {
        staleMs,
        timeoutMs,
        retryMs: typeof opts.retryMs === 'number' && Number.isFinite(opts.retryMs) && opts.retryMs > 0 ? opts.retryMs : 50,
        aliveCheck: opts.aliveCheck,
        buildPayload: opts.buildPayload,
        alreadyRunningMsg: opts.alreadyRunningMsg,
        conflictError: opts.conflictError,
        contention: 'wait',
        timeoutMsg: opts.timeoutMsg || `Could not acquire lock on ${filePath} within ${timeoutMs}ms`,
    });
}

export { acquireFileLockSync, releaseFileLockSync, acquirePathLockSync, acquireFileLock, isLikelyMarketAdapterProcess };
