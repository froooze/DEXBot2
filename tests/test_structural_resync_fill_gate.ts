/**
 * tests/test_structural_resync_fill_gate.ts
 *
 * Contract: the structural resync — which reloads the grid from the persisted
 * on-disk snapshot — must not run while the fill pipeline is still unsettled.
 *
 * A fill batch mutates the grid in memory long before its persistence flush
 * reaches disk, so at that moment the snapshot on disk still describes the
 * PRE-fill slot sizes. Reloading it rolls an applied fill back, and the next
 * fill for the same order is then subtracted from the rolled-back baseline,
 * leaving a phantom residual plus an orderId the chain no longer has. Observed
 * live: two partial fills of ONE order in consecutive blocks; the reload
 * between them turned a completed order into a phantom parked in the gap band,
 * which froze the boundary crawl so the spread could not be closed.
 *
 * The deferral reuses the existing batch-in-flight retry timer, but an
 * unsettled pipeline gets its own longer max-defer cap: forcing a reload at
 * the ordinary 30 s cap reintroduces the rollback this gate exists to prevent.
 * A permanently unsettled pipeline still forces the resync eventually (5 min),
 * and a global ceiling bounds the whole episode even if the defer cause keeps
 * alternating between short-cap and long-cap classes, so recovery cannot park
 * forever.
 */

const assert = require('assert');
const DEXBot = require('../modules/dexbot_class').default;

let failures = 0;
function check(name: string, actual: any, expected: any) {
    try {
        assert.deepStrictEqual(actual, expected);
        console.log(`   ✓ ${name}`);
    } catch (err: any) {
        failures += 1;
        console.error(`   ✗ ${name}\n      actual:   ${JSON.stringify(actual)}\n      expected: ${JSON.stringify(expected)}`);
    }
}

/**
 * Virtual clock for the defer mechanism.
 *
 * The production gate re-arms a `TIMING.LOCK_REFRESH_MIN_MS` (250 ms)
 * `setTimeout` on every defer and does its cap math with `Date.now()`. Driving
 * that with real wall-clock sleeps cost ~6 s per run of this file — the slowest
 * test in the suite by an order of magnitude — while asserting nothing about
 * real elapsed time. A virtual clock runs the exact same timer callbacks and
 * cap checks in a few milliseconds. This file runs in its own Node process
 * (the runner spawns one per test), so patching the globals here cannot affect
 * production or any other test.
 */
function installFakeClock() {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    const realDateNow = Date.now;
    let now = realDateNow();
    let seq = 0;
    const timers = new Map<number, { id: number; at: number; fn: () => void; every: number | null }>();

    (globalThis as any).setTimeout = (fn: (...a: any[]) => void, ms = 0, ...args: any[]) => {
        const id = ++seq;
        timers.set(id, { id, at: now + ms, fn: () => fn(...args), every: null });
        return id as any;
    };
    (globalThis as any).clearTimeout = (id: any) => { timers.delete(Number(id)); };
    (globalThis as any).setInterval = (fn: (...a: any[]) => void, ms = 0, ...args: any[]) => {
        const id = ++seq;
        timers.set(id, { id, at: now + ms, fn: () => fn(...args), every: ms });
        return id as any;
    };
    (globalThis as any).clearInterval = (id: any) => { timers.delete(Number(id)); };
    Date.now = () => now;

    /** Move virtual time forward, firing every due timer in order. */
    async function advance(ms: number) {
        const target = now + ms;
        while (true) {
            let next: { id: number; at: number; fn: () => void; every: number | null } | undefined;
            for (const t of timers.values()) {
                if (t.at <= target && (!next || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
            }
            if (!next) break;
            now = Math.max(now, next.at);
            if (next.every !== null) next.at = now + next.every;
            else timers.delete(next.id);
            next.fn();
            // Let promise continuations spawned by the callback settle before
            // evaluating the next timer or a predicate.
            await new Promise<void>((resolve) => realSetTimeout(resolve, 0));
        }
        now = target;
    }

    function restore() {
        (globalThis as any).setTimeout = realSetTimeout;
        (globalThis as any).clearTimeout = realClearTimeout;
        (globalThis as any).setInterval = realSetInterval;
        (globalThis as any).clearInterval = realClearInterval;
        Date.now = realDateNow;
    }
    return { advance, restore };
}

const clock = installFakeClock();

function sleep(ms: number) {
    return clock.advance(ms);
}

/** Advance virtual time until `predicate` is true. */
async function waitFor(predicate: () => boolean, message: string, maxMs = 3000) {
    let waited = 0;
    while (!predicate()) {
        if (waited >= maxMs) throw new Error(`Timed out waiting for ${message}`);
        await clock.advance(10);
        waited += 10;
    }
}

function makeBot(botKey: string) {
    const bot: any = new DEXBot({
        botKey,
        dryRun: false,
        startPrice: 1,
        assetA: 'BTS',
        assetB: 'USD',
        incrementPercent: 0.5,
    });
    // Minimal manager shape: the resync wiring only reaches for logging, the
    // recovery state and the reload hook. Every fill-pipeline field stays
    // undefined (= settled) except the incoming queue owned by the bot.
    bot.manager = {
        assets: {
            assetA: { id: '1.3.0', precision: 8, symbol: 'BTS' },
            assetB: { id: '1.3.1', precision: 5, symbol: 'USD' },
        },
        orders: new Map(),
        logger: { log: () => {}, logFundsStatus: () => {} },
        _recoveryState: { attemptCount: 2, lastAttemptAt: 1, lastFailureAt: 2, structuralResyncRequested: false },
        _repairRetry: { deferredAt: 0, deferReason: null, gapEvacAt: 0, heldSignature: null, heldSuppressions: 0 },
        isPlacementActive: () => false,
        isStructuralRebuildInProgress: () => false,
        isBroadcastingActive: () => false,
    };
    bot.account = 'test-account';
    bot.privateKey = 'test-private-key';
    const calls: string[] = [];
    bot._recoverFromPersistedGrid = async () => {
        calls.push('reload');
        return { success: true };
    };
    bot.requestGridReset = async (reason: string) => {
        calls.push(`reset:${reason}`);
        return { success: true };
    };
    return { bot, calls };
}

// ---------------------------------------------------------------------------
// 1. A queued fill defers the reload
// ---------------------------------------------------------------------------
async function testQueuedFillDefersReload() {
    console.log('\n[1] A queued fill defers the snapshot reload');
    const { bot, calls } = makeBot('test_structural_resync_fill_gate');
    bot._wireStructuralGridResyncRequest();

    bot._incomingFillQueue.push({ op: { order_id: '1.7.900' }, block_num: 1, id: '1.1.1' });

    await bot.manager.requestStructuralGridResync('pre-broadcast update target missing on chain', {});
    // Let several defer ticks elapse (the defer re-arms every 250ms).
    await sleep(600);
    check('no reload while a fill is queued', calls, []);
    check('resync still scheduled (deferred, not dropped)', Boolean(bot._structuralGridResyncTimer), true);
    check('defer is counted', bot._structuralGridResyncDeferCount > 1, true);

    // The pipeline drains: the deferred resync must now run.
    bot._incomingFillQueue.length = 0;
    await waitFor(() => calls.length >= 1, 'deferred resync to run after the fill pipeline settles');
    check('reload ran exactly once after settle', calls, ['reload']);
    check('defer bookkeeping cleared', [bot._structuralGridResyncDeferStartedAt, bot._structuralGridResyncDeferCount], [null, 0]);
}

// ---------------------------------------------------------------------------
// 1b. An active placement region defers the reload too
// ---------------------------------------------------------------------------
async function testPlacementRegionDefersReload() {
    console.log('\n[1b] an active placement region defers the snapshot reload');
    const { bot, calls } = makeBot('test_structural_resync_placement_gate');
    let held = true;
    (bot.manager as any).isPlacementActive = () => held;
    (bot.manager as any).placementKind = () => 'spread-correction';
    bot._wireStructuralGridResyncRequest();

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    await sleep(600);
    check('no reload while a placement region is held', calls, []);
    check('placement defer is counted', bot._structuralGridResyncDeferCount > 1, true);

    held = false;
    await waitFor(() => calls.length >= 1, 'deferred resync to run after the region ends');
    check('reload ran once after region end', calls, ['reload']);
}

// ---------------------------------------------------------------------------
// 1c. The reload gate honours the same four deferrals as the snapshot gate
// ---------------------------------------------------------------------------
async function testOtherInFlightFlagsDeferReload() {
    console.log('\n[1c] recovery-sync and deferred-rebalance flags defer the reload too');
    for (const flag of ['recovery', 'rebalance'] as const) {
        const { bot, calls } = makeBot(`test_structural_resync_${flag}_gate`);
        if (flag === 'recovery') bot._recoverySyncInFlight = 1;
        else (bot.manager as any)._repairRetry.deferredAt = Date.now();
        bot._wireStructuralGridResyncRequest();
        await bot.manager.requestStructuralGridResync('fund invariant drift', {});
        await sleep(450);
        check(`no reload while ${flag} is pending`, calls, []);
        if (bot._structuralGridResyncTimer) clearTimeout(bot._structuralGridResyncTimer);
    }
}

// ---------------------------------------------------------------------------
// 2. A deferred fill drain (the reload-between-two-fills case) defers as well
// ---------------------------------------------------------------------------
async function testDeferredDrainDefersReload() {
    console.log('\n[2] A pending deferred-fill drain defers the snapshot reload');
    const { bot, calls } = makeBot('test_structural_resync_fill_gate_deferred');
    bot._wireStructuralGridResyncRequest();

    // No queued fill, but the consumer still owes a drain: the grid has moved
    // and the snapshot has not caught up yet.
    bot._deferredFillsPending = true;

    await bot.manager.requestStructuralGridResync('pre-broadcast update target missing on chain', {});
    await sleep(400);
    check('no reload while a deferred drain is pending', calls, []);

    bot._deferredFillsPending = false;
    await waitFor(() => calls.length >= 1, 'deferred resync to run after the drain clears');
    check('reload ran once after the drain cleared', calls, ['reload']);
}

// ---------------------------------------------------------------------------
// 2b. Ownership requests made during a running structural resync get one follow-up.
// ---------------------------------------------------------------------------
async function testRunningResyncRearmsOneOwnershipFollowup() {
    console.log('\n[2b] an ownership request swallowed by a running resync is re-armed once');
    const { bot, calls } = makeBot('test_structural_resync_ownership_followup');
    bot.manager._unmappedStartupOrderIds = ['live-unmapped'];
    bot._wireStructuralGridResyncRequest();
    bot._recoverFromPersistedGrid = async () => {
        calls.push('reload');
        await bot.manager.requestStructuralGridResync('startup reconcile left live chain orders unmapped', { source: 'startup-reconcile-ownership-conflict' });
        return { success: true };
    };

    await bot.manager.requestStructuralGridResync('startup reconcile left live chain orders unmapped', { source: 'startup-reconcile-ownership-conflict' });
    await waitFor(() => calls.length >= 2, 'the queued ownership follow-up');
    await sleep(50);
    check('one follow-up runs after the in-flight resync', calls, ['reload', 'reload']);
    check('retry budget stays bounded', bot.manager._startupOwnershipResyncRetryUsed, true);
    check('no third resync is recursively queued', Boolean(bot._structuralGridResyncTimer), false);
}

// ---------------------------------------------------------------------------
// 2c. A DISTINCT request made during a running resync queues one bounded
// follow-up instead of being dropped; a same-reason repeat of the follow-up
// itself does not chain a third run.
// ---------------------------------------------------------------------------
async function testDistinctRequestDuringRunQueuesFollowup() {
    console.log('\n[2c] a distinct request during a running resync queues one follow-up');
    const { bot, calls } = makeBot('test_structural_resync_distinct_followup');
    bot._wireStructuralGridResyncRequest();
    let innerResult: any = null;
    let innerRepeatResult: any = null;
    let innerDistinctResult: any = null;
    let reloadCount = 0;
    bot._recoverFromPersistedGrid = async () => {
        calls.push('reload');
        reloadCount += 1;
        if (reloadCount === 1) {
            innerResult = await bot.manager.requestStructuralGridResync('deferred-hold-stale', { heldCount: 3 });
        } else if (reloadCount === 2) {
            innerRepeatResult = await bot.manager.requestStructuralGridResync('deferred-hold-stale', { heldCount: 3 });
            // Distinct reason during the FOLLOW-UP run: the one-per-episode
            // chain budget is already consumed, so this must not chain.
            innerDistinctResult = await bot.manager.requestStructuralGridResync('boundary-at-rail-edge', {});
        }
        return { success: true };
    };

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    await waitFor(() => calls.length >= 2, 'the coalesced distinct follow-up');
    await sleep(50);
    check('distinct during-run request reports requeued', Boolean(innerResult?.requeued), true);
    check('exactly one follow-up ran', calls, ['reload', 'reload']);
    check('same-reason repeat during the follow-up is not requeued', Boolean(innerRepeatResult?.requeued), false);
    check('distinct request during the follow-up exceeds the chain budget', Boolean(innerDistinctResult?.requeued), false);
    check('no third resync chained', Boolean(bot._structuralGridResyncTimer), false);
    check('follow-up slot cleared', bot._structuralGridResyncFollowUp ?? null, null);
}

// ---------------------------------------------------------------------------
// 2d. A same-reason repeat during a running resync stays dropped: the active
// resync already carries that exact condition.
// ---------------------------------------------------------------------------
async function testSameReasonDuplicateDuringRunNotQueued() {
    console.log('\n[2d] a same-reason repeat during a running resync stays dropped');
    const { bot, calls } = makeBot('test_structural_resync_same_reason');
    bot._wireStructuralGridResyncRequest();
    let innerResult: any = null;
    bot._recoverFromPersistedGrid = async () => {
        calls.push('reload');
        innerResult = await bot.manager.requestStructuralGridResync('fund invariant drift', {});
        return { success: true };
    };

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    await waitFor(() => calls.length >= 1, 'the first reload');
    await sleep(50);
    check('same-reason repeat is skipped', Boolean(innerResult?.skipped), true);
    check('same-reason repeat is not requeued', Boolean(innerResult?.requeued), false);
    check('no follow-up reload ran', calls, ['reload']);
}

// ---------------------------------------------------------------------------
// 2e. The deferred-hold escalation stamps its cooldown BEFORE firing; fired
// mid-resync it must land in the follow-up slot, not vanish with the stamp.
// ---------------------------------------------------------------------------
async function testDeferredHoldEscalationDuringRunIsQueued() {
    console.log('\n[2e] a deferred-hold escalation fired mid-resync is queued, not lost with its stamp');
    const { bot, calls } = makeBot('test_structural_resync_deferred_hold_followup');
    bot._wireStructuralGridResyncRequest();
    const { considerDeferredHoldEscalation } = require('../modules/dexbot_maintenance_runtime').default._internalDeferredHold;
    let escalated = false;
    bot._recoverFromPersistedGrid = async () => {
        calls.push('reload');
        if (!escalated) {
            escalated = true;
            considerDeferredHoldEscalation(
                bot,
                [{ type: 'sell', price: 1.5, size: 2, reason: 'out-of-grid-deferred' }],
                25 * 3600 * 1000
            );
        }
        return { success: true };
    };

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    await waitFor(() => calls.length >= 2, 'the deferred-hold follow-up');
    await sleep(50);
    check('cooldown stamp was consumed at fire time', Number(bot._lastDeferredHoldResyncAt) > 0, true);
    check('queued deferred-hold follow-up still ran', calls, ['reload', 'reload']);
}

// ---------------------------------------------------------------------------
// 4. Idle-defer schedulers coalesce into the pending run: a second caller's
// options merge (latest wins per key) instead of being dropped with the
// already-scheduled timer.
// ---------------------------------------------------------------------------
function makeSchedulerCtx() {
    const maintenanceCalls: any[] = [];
    const resyncCalls: any[] = [];
    const ctx: any = {
        _shuttingDown: false,
        _incomingFillQueue: [],
        _lastGridActivityAt: Date.now(),
        _maintenanceIdleTimer: null,
        _deferredGridResyncTimer: null,
        _maintenanceIdlePending: null,
        _deferredGridResyncPendingOptions: null,
        _deferredGridResyncPendingTrigger: false,
        manager: {
            _recoveryState: {},
            _fillProcessingLock: { acquire: async (fn: any) => fn() },
        },
        _runGridMaintenance: async (context: string, options: any) => { maintenanceCalls.push({ context, options }); },
        _performGridResync: async (options: any) => { resyncCalls.push(options); return true; },
        _warn: () => {},
    };
    return { ctx, maintenanceCalls, resyncCalls };
}

async function testIdleSchedulersMergePendingOptions() {
    console.log('\n[4] idle-defer schedulers merge options into the pending run');
    const { scheduleDeferredGridResync, scheduleMaintenanceAfterIdle } = require('../modules/dexbot_maintenance_runtime');
    const { ctx, maintenanceCalls, resyncCalls } = makeSchedulerCtx();

    scheduleMaintenanceAfterIdle(ctx, 'first-context', { alpha: 1 });
    scheduleMaintenanceAfterIdle(ctx, 'second-context', { beta: 2 });
    scheduleDeferredGridResync(ctx, { refreshCenterPrice: false });
    scheduleDeferredGridResync(ctx, { clearLastFillGuards: true });

    await sleep(6000);
    check('maintenance ran once with merged options and latest context', maintenanceCalls, [
        { context: 'second-context', options: { alpha: 1, beta: 2 } },
    ]);

    await sleep(6000);
    check('resync ran once with merged options (clean-slate not dropped)', resyncCalls, [
        { refreshCenterPrice: false, clearLastFillGuards: true },
    ]);
    check('maintenance pending cleared after fire', ctx._maintenanceIdlePending, null);
    check('resync pending cleared after fire', ctx._deferredGridResyncPendingOptions, null);
}

// ---------------------------------------------------------------------------
// 2f. Ownership retry AND generic follow-up pending in the same episode:
// the ownership run claims the slot first; the generic request must be
// restored behind it, not dropped (round-1 review regression).
// ---------------------------------------------------------------------------
async function testOwnershipAndGenericFollowupsBothRun() {
    console.log('\n[2f] ownership + generic follow-ups pending together both run');
    const { bot, calls } = makeBot('test_structural_resync_both_followups');
    bot.manager._unmappedStartupOrderIds = ['live-unmapped'];
    bot._wireStructuralGridResyncRequest();
    let reloadCount = 0;
    bot._recoverFromPersistedGrid = async () => {
        calls.push('reload');
        reloadCount += 1;
        if (reloadCount === 1) {
            await bot.manager.requestStructuralGridResync('startup reconcile left live chain orders unmapped', { source: 'startup-reconcile-ownership-conflict' });
            await bot.manager.requestStructuralGridResync('deferred-hold-stale', { heldCount: 2 });
        }
        return { success: true };
    };

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    await waitFor(() => calls.length >= 3, 'ownership run plus restored generic follow-up');
    await sleep(50);
    check('primary + ownership + generic all ran', calls, ['reload', 'reload', 'reload']);
    check('ownership retry budget consumed', bot.manager._startupOwnershipResyncRetryUsed, true);
    check('follow-up slot cleared at the end', bot._structuralGridResyncFollowUp ?? null, null);
    check('no resync left scheduled', Boolean(bot._structuralGridResyncTimer), false);
}

// ---------------------------------------------------------------------------
// 2g. Deferred-hold escalation landing in the scheduled-only window (run
// scheduled but episode not begun): dropped WITHOUT requeue, so the caller
// must un-consume its cooldown stamp and retry next cycle.
// ---------------------------------------------------------------------------
async function testDeferredHoldStampRestoredOnScheduledOnlyDrop() {
    console.log('\n[2g] deferred-hold stamp is un-consumed when dropped in the scheduled-only window');
    const { bot, calls } = makeBot('test_structural_resync_deferred_hold_stamp');
    bot._wireStructuralGridResyncRequest();
    const { considerDeferredHoldEscalation } = require('../modules/dexbot_maintenance_runtime').default._internalDeferredHold;

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    // Same tick: the 0ms timer has not fired (virtual clock), so the episode
    // has not begun and this request is deduped without requeue.
    considerDeferredHoldEscalation(
        bot,
        [{ type: 'sell', price: 1.5, size: 2, reason: 'out-of-grid-deferred' }],
        25 * 3600 * 1000
    );
    for (let i = 0; i < 10; i++) await Promise.resolve();
    check('cooldown stamp un-consumed after drop', Number(bot._lastDeferredHoldResyncAt) || 0, 0);

    await sleep(50);
    check('only the primary reload ran', calls, ['reload']);
}

// ---------------------------------------------------------------------------
// 2h. A pre-try failure (manager callback throws before the try/finally
// region) must release the accounting latch and clear the episode stamps
// instead of stranding them.
// ---------------------------------------------------------------------------
async function testPreTryFailureReleasesLatch() {
    console.log('\n[2h] a pre-try run failure releases latch and episode stamps');
    const { bot, calls } = makeBot('test_structural_resync_pretry_failure');
    bot._wireStructuralGridResyncRequest();
    bot.manager.isPlacementActive = () => { throw new Error('placement probe boom'); };
    bot.manager._recoveryState.structuralResyncRequested = true;

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    await sleep(50);
    check('no reload attempted', calls, []);
    check('active reason cleared', bot._structuralGridResyncActiveReason ?? null, null);
    check('accounting latch released', bot.manager._recoveryState.structuralResyncRequested, false);
    check('no timer stranded', Boolean(bot._structuralGridResyncTimer), false);
}

// ---------------------------------------------------------------------------
// 2i. A follow-up queued during a defer episode must FIRE (not drop) when
// the deferred run then fails pre-try: its caller was told requeued:true
// and stamped callers cannot un-consume after the fact.
// ---------------------------------------------------------------------------
async function testFollowupFiresAfterDeferEpisodeFailure() {
    console.log('\n[2i] a follow-up queued mid-defer fires after the deferred run fails pre-try');
    const { bot, calls } = makeBot('test_structural_resync_defer_failure_followup');
    bot._wireStructuralGridResyncRequest();
    bot._incomingFillQueue.push({ op: { order_id: '1.7.901' }, block_num: 1, id: '1.1.2' });
    let probeCalls = 0;
    bot.manager.isPlacementActive = () => {
        probeCalls += 1;
        if (probeCalls === 2) throw new Error('placement probe boom');
        return false;
    };

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    await sleep(100); // first tick defers (unsettled fill), episode begun; re-arm is at +250ms
    const inner = await bot.manager.requestStructuralGridResync('deferred-hold-stale', { heldCount: 1 });
    check('mid-defer distinct request requeued', Boolean(inner?.requeued), true);

    await sleep(300); // second tick throws pre-try -> failure guard fires the slot
    bot._incomingFillQueue.length = 0;
    await waitFor(() => calls.length >= 1, 'the stranded follow-up reload');
    await sleep(50);
    check('only the follow-up ever reloaded', calls, ['reload']);
    check('active reason cleared at the end', bot._structuralGridResyncActiveReason ?? null, null);
    check('follow-up slot cleared at the end', bot._structuralGridResyncFollowUp ?? null, null);
}

// ---------------------------------------------------------------------------
// 2j. Repeat skip warns for the same reason are throttled to one per minute
// (stamp-restoring callers re-fire per batch while an episode runs); a
// different reason warns again immediately.
// ---------------------------------------------------------------------------
async function testSkipWarnThrottledPerReason() {
    console.log('\n[2j] structural-resync skip warns are throttled per reason');
    const { bot, calls } = makeBot('test_structural_resync_skip_warn');
    bot._wireStructuralGridResyncRequest();
    const warns: string[] = [];
    bot._warn = (msg: string) => { warns.push(String(msg)); };

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    await bot.manager.requestStructuralGridResync('boundary-at-rail-edge', {});
    await bot.manager.requestStructuralGridResync('boundary-at-rail-edge', {});
    await bot.manager.requestStructuralGridResync('boundary-at-rail-edge', {});
    await bot.manager.requestStructuralGridResync('spread-stale-persistent', {});

    const boundaryWarns = warns.filter((w) => w.includes('boundary-at-rail-edge'));
    const spreadWarns = warns.filter((w) => w.includes('spread-stale-persistent'));
    check('same-reason repeat warns once within the window', boundaryWarns.length, 1);
    check('a different reason warns again', spreadWarns.length, 1);

    await sleep(50);
    check('primary reload still ran once', calls, ['reload']);
}

// ---------------------------------------------------------------------------
// 3. An unsettled fill pipeline gets a dedicated max-defer cap
// ---------------------------------------------------------------------------
async function testUnsettledFillHasLongerCap() {
    console.log('\n[3] an unsettled fill pipeline is not forced at the 30s cap');
    const { bot, calls } = makeBot('test_structural_resync_long_cap');
    bot._wireStructuralGridResyncRequest();
    bot._incomingFillQueue.push({ op: { order_id: '1.7.900' }, block_num: 1, id: '1.1.1' });

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    await sleep(300);
    // Pretend the ordinary 30s cap has elapsed: the fill cause must still defer.
    bot._structuralGridResyncDeferStartedAt = Date.now() - 31_000;
    await sleep(450);
    check('no forced reload at 30s with an unsettled pipeline', calls, []);
    check('resync still scheduled under the longer cap', Boolean(bot._structuralGridResyncTimer), true);

    // The dedicated 5-minute cap still bounds the deferral.
    bot._structuralGridResyncDeferStartedAt = Date.now() - (5 * 60 * 1000 + 1000);
    await waitFor(() => calls.length >= 1, 'forced reload after the dedicated fill cap');
    check('reload eventually forced', calls, ['reload']);
    bot._incomingFillQueue.length = 0;
    if (bot._structuralGridResyncTimer) clearTimeout(bot._structuralGridResyncTimer);

    // Other causes keep the ordinary 30s cap.
    const { bot: placementBot, calls: placementCalls } = makeBot('test_structural_resync_short_cap');
    placementBot._wireStructuralGridResyncRequest();
    let held = true;
    (placementBot.manager as any).isPlacementActive = () => held;
    (placementBot.manager as any).placementKind = () => 'spread-correction';
    await placementBot.manager.requestStructuralGridResync('fund invariant drift', {});
    await sleep(300);
    placementBot._structuralGridResyncDeferStartedAt = Date.now() - 31_000;
    await waitFor(() => placementCalls.length >= 1, 'forced reload at 30s for a placement region');
    check('ordinary causes still force at 30s', placementCalls, ['reload']);
    held = false;
    if (placementBot._structuralGridResyncTimer) clearTimeout(placementBot._structuralGridResyncTimer);
}

// ---------------------------------------------------------------------------
// 4. A cause-class change restarts the defer clock
// ---------------------------------------------------------------------------
async function testDeferClassChangeRestoresClock() {
    console.log('\n[4] switching cause classes saves and restores each clock');
    const { bot, calls } = makeBot('test_structural_resync_class_switch');
    bot._wireStructuralGridResyncRequest();
    let held = true;
    (bot.manager as any).isPlacementActive = () => held;
    (bot.manager as any).placementKind = () => 'spread-correction';

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    await sleep(300);
    const shortStart = bot._structuralGridResyncDeferStartedAt;

    // Short -> long: placement ends, a fill queues.
    held = false;
    bot._incomingFillQueue.push({ op: { order_id: '1.7.901' }, block_num: 1, id: '1.1.2' });
    await sleep(450);
    check('no reload after the first switch', calls, []);
    check('defer class switched to long', bot._structuralGridResyncDeferClass, 'long');
    check('long clock started fresh', bot._structuralGridResyncDeferStartedAt > shortStart, true);
    const longStart = bot._structuralGridResyncDeferStartedAt;

    // Long -> short: returning to a used class must restore its OWN window,
    // not restart from now (a mutation of `saved.startedAt || now` breaks this).
    held = true;
    bot._incomingFillQueue.length = 0;
    await sleep(450);
    check('no reload after the second switch', calls, []);
    check('defer class switched back to short', bot._structuralGridResyncDeferClass, 'short');
    check('short clock restored to its original start', bot._structuralGridResyncDeferStartedAt, shortStart);
    check('long clock saved for a future switch',
        bot._structuralGridResyncDeferClocks.long.startedAt, longStart);

    if (bot._structuralGridResyncTimer) clearTimeout(bot._structuralGridResyncTimer);
}

// ---------------------------------------------------------------------------
// 5. Alternating causes cannot park the resync forever
// ---------------------------------------------------------------------------
async function testAlternatingCauseStillForces() {
    console.log('\n[5] an alternating defer cause still reaches the global ceiling');
    const { bot, calls } = makeBot('test_structural_resync_alternating');
    bot._wireStructuralGridResyncRequest();
    let placementHeld = true;
    (bot.manager as any).isPlacementActive = () => placementHeld;
    (bot.manager as any).placementKind = () => 'spread-correction';

    await bot.manager.requestStructuralGridResync('fund invariant drift', {});
    await sleep(300);
    // Simulate a long episode, then flip between the short-cap and long-cap
    // causes faster than the defer tick. With one resettable clock this would
    // never force; the global ceiling must still end the episode.
    bot._structuralGridResyncDeferGlobalStartedAt = Date.now() - (5 * 60 * 1000 + 1000);
    const flip = setInterval(() => {
        placementHeld = !placementHeld;
        if (placementHeld) bot._incomingFillQueue.length = 0;
        else bot._incomingFillQueue.push({ op: { order_id: '1.7.902' }, block_num: 1, id: '1.1.3' });
    }, 40);
    try {
        await waitFor(() => calls.length >= 1, 'forced reload despite alternating causes');
        check('global ceiling forces reload under alternating causes', calls, ['reload']);
    } finally {
        clearInterval(flip);
        bot._incomingFillQueue.length = 0;
        if (bot._structuralGridResyncTimer) clearTimeout(bot._structuralGridResyncTimer);
    }
}

async function run() {
    console.log('Running structural-resync fill-gate tests...');
    await testQueuedFillDefersReload();
    await testPlacementRegionDefersReload();
    await testOtherInFlightFlagsDeferReload();
    await testDeferredDrainDefersReload();
    await testRunningResyncRearmsOneOwnershipFollowup();
    await testDistinctRequestDuringRunQueuesFollowup();
    await testSameReasonDuplicateDuringRunNotQueued();
    await testDeferredHoldEscalationDuringRunIsQueued();
    await testOwnershipAndGenericFollowupsBothRun();
    await testDeferredHoldStampRestoredOnScheduledOnlyDrop();
    await testPreTryFailureReleasesLatch();
    await testFollowupFiresAfterDeferEpisodeFailure();
    await testSkipWarnThrottledPerReason();
    await testIdleSchedulersMergePendingOptions();
    await testUnsettledFillHasLongerCap();
    await testDeferClassChangeRestoresClock();
    await testAlternatingCauseStillForces();

    clock.restore();
    if (failures > 0) {
        console.error(`\n❌ ${failures} structural-resync fill-gate assertion(s) failed`);
        process.exit(1);
    }
    console.log('\n✅ All structural-resync fill-gate assertions passed');
}

run().catch((err) => {
    clock.restore();
    console.error('Structural-resync fill-gate test failed:', err);
    process.exit(1);
});
