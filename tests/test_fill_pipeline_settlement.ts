/**
 * Fill-pipeline settlement regressions.
 *
 * Every drain clears stale deferred-drain residue only after `_incomingFillQueue`
 * is actually empty. Fills arriving during async work stay parked; separate
 * `_pendingFillCrawls` obligations are not discarded.
 */
const assert = require('assert');

const {
    consumeFillQueue,
    processFillsWithBootstrapMode,
    scheduleDeferredFillRetry,
    scheduleFillConsumerRestart,
    settleFillPipelineIfQueueEmpty,
} = require('../modules/dexbot_fill_runtime');
const { checkPipelineInFlightWatchdogs } = require('../modules/dexbot_maintenance_runtime');
const { readFillPipelineState } = require('../modules/order/utils/system');
const { OrderManager } = require('../modules/order/manager');
const DEXBot = require('../modules/dexbot_class').default;
const { finishStartupSequence } = require('../modules/dexbot_startup_runtime');

let passed = 0;
let failed = 0;

async function run(name: string, fn: () => Promise<void> | void): Promise<void> {
    try {
        await fn();
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failed++;
        console.error(`  ✗ ${name}`);
        console.error(`    ${err instanceof Error ? err.stack || err.message : String(err)}`);
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function assertSettled(bot: any): void {
    assert.strictEqual(bot._incomingFillQueue.length, 0, 'incoming queue must be empty');
    assert.strictEqual(bot._deferredFillsPending, false, 'bot deferred-drain marker must clear');
    assert.strictEqual(bot.manager._deferredFillsPending, false, 'manager deferred-drain marker must clear');
    assert.strictEqual(bot.manager._fillQueuePendingCount, 0, 'manager queue mirror must clear');
    assert.strictEqual(bot._deferredFillRetryWaits, 0, 'deferred retry count must clear');

    const pipeline = readFillPipelineState(bot);
    assert.strictEqual(pipeline.ok, true, 'pipeline must remain readable');
    assert.strictEqual(pipeline.queued, 0, 'pipeline queued count must clear');
    assert.strictEqual(pipeline.deferred, false, 'pipeline deferred flag must clear');
    assert.strictEqual(pipeline.inFlight, 0, 'no fill batch may remain in flight');
}

function makeConsumeBot(overrides: Record<string, unknown> = {}): any {
    return {
        _incomingFillQueue: [],
        _shuttingDown: false,
        _deferredFillsPending: true,
        _deferredFillRetryWaits: 7,
        _consecutiveConsumeFailures: 0,
        _consumeFailureFirstAt: 0,
        _warn: () => {},
        manager: {
            _deferredFillsPending: true,
            _fillQueuePendingCount: 1,
            _fillBatchInFlight: 0,
            _pendingFillCrawls: [],
            _orphanFillsCreditedAt: null,
            logger: { log: () => {} },
        },
        ...overrides,
    };
}

function makeBootstrapBot(): any {
    return {
        _incomingFillQueue: [{}],
        _shuttingDown: false,
        _deferredFillsPending: true,
        _deferredFillRetryWaits: 7,
        _recentlyQueuedFills: new Map(),
        _log: () => {},
        _warn: () => {},
        _flushProcessedFillPersistence: async () => {},
        manager: {
            _deferredFillsPending: true,
            _fillQueuePendingCount: 1,
            _fillBatchInFlight: 0,
            _orphanFillsCreditedAt: null,
            _pendingFillCrawls: [],
            orders: new Map(),
            logger: { log: () => {} },
            lockOrders: () => {},
            unlockOrders: () => {},
        },
    };
}

function makePostResetBot(): any {
    return {
        config: {},
        account: 'account-name',
        accountId: 'account-id',
        privateKey: '',
        _incomingFillQueue: [{}],
        _deferredFillsPending: true,
        _deferredFillRetryWaits: 7,
        _shuttingDown: false,
        _fillsUnsubscribe: null,
        _reconnectUnregister: {}, // suppress reconnect registration
        _log: () => {},
        _warn: () => {},
        shutdown: async () => {},
        _handlePendingTriggerReset: async () => true,
        _listenForFillsHook: async () => async () => {},
        _createFillCallback: () => async () => {},
        _flushProcessedFillPersistence: async () => {},
        _getRecentFillKeysSnapshot: () => [],
        _syncOpenOrdersAndProcessFills: async () => ({ aborted: false, hasUnmatched: false }),
        _persistAndRecoverIfNeeded: async () => {},
        _cancelDustOrders: async () => {},
        _setupTriggerFileDetection: async () => {},
        _setupCreditRuntime: async () => {},
        _refreshAndSyncCreditRuntime: async () => {},
        _runCreditRuntimeMaintenance: async () => {},
        _setupBlockchainFetchInterval: () => {},
        _setupBotsConfigPollInterval: () => {},
        _setupCreditWatchdogInterval: () => {},
        _setupCredentialDaemonWatchdogInterval: () => {},
        _setupDustHealthCheckInterval: () => {},
        _runDustHealthCheck: async () => {},
        _isOpenOrdersSyncLoopEnabled: () => false,
        _startOpenOrdersSyncLoop: () => {},
        updateOrdersOnChainPlan: async () => ({ executed: false }),
        manager: {
            _deferredFillsPending: true,
            _fillQueuePendingCount: 1,
            _fillBatchInFlight: 0,
            _orphanFillsCreditedAt: null,
            _pendingFillCrawls: [],
            orders: new Map(),
            logger: { log: () => {} },
            _fillProcessingLock: { acquire: async (fn: () => Promise<void>) => { await fn(); } },
            persistGrid: async () => {},
            recalculateFunds: async () => {},
            checkSpreadCondition: async () => ({ ordersPlaced: 0 }),
            checkGridHealth: async () => ({ buyDustOrders: [], sellDustOrders: [] }),
            finishBootstrap: () => {},
            accountOrders: {},
            isBootstrapping: () => true,
        },
    };
}

function postResetStartupState(): Record<string, unknown> {
    return {
        persistedGrid: [],
        persistedBtsFeesOwed: 0,
        persistedBoundaryIdx: null,
        persistedBtsBalance: null,
        persistedRecentFillKeys: null,
        persistedGenesis: null,
        persistedGapEvacStreaks: null,
    };
}

async function testConsumeFillQueueEmpty(): Promise<void> {
    const bot = makeConsumeBot();
    await consumeFillQueue(bot, {});
    assertSettled(bot);
}

async function testRepeatedInvariantCannotRemainStuck(): Promise<void> {
    const mgr = new OrderManager({
        startPrice: 100,
        incrementPercent: 0.3,
        targetSpreadPercent: 1.5,
        assetA: 'TESTA',
        assetB: 'TESTB',
        minPrice: 50,
        maxPrice: 200,
    });
    mgr.logger.log = () => {};
    mgr.assets = null;
    mgr._deferredFillsPending = true;
    mgr._fillQueuePendingCount = 1;
    mgr._fillBatchInFlight = 0;
    mgr._pendingFillCrawls = [];
    mgr._fundInvariantQueuedCycles = 11;
    mgr._fundInvariantUnreadableCycles = 0;
    mgr._orphanFillsCreditedAt = null;

    const logs: Array<{ message: string; level?: string }> = [];
    mgr.logger.log = (message: string, level?: string) => { logs.push({ message, level }); };

    const bot = {
        _incomingFillQueue: [],
        _deferredFillsPending: true,
        _deferredFillRetryWaits: 0,
        _consecutiveConsumeFailures: 0,
        _consumeFailureFirstAt: 0,
        _warn: () => {},
        manager: mgr,
    };
    await consumeFillQueue(bot, {});
    assertSettled(bot);

    // No precision is needed once the fill pipeline is proven idle; the check
    // returns before drift validation. Capture logging to pin the original symptom.
    await mgr.accountant._verifyFundInvariants(mgr, 0, 0, 0, 0, 0, 0);
    assert.strictEqual(mgr._fundInvariantQueuedCycles, 0, 'invariant counter resets when pipeline is idle');
    assert.ok(!logs.some((entry) => entry.message.includes('[INVARIANT] Fill queue still pending')),
        'an idle queue must not emit Fill queue still pending');
}

async function testConsumeFillQueueErrorAfterDrain(): Promise<void> {
    const bot = makeConsumeBot({
        _incomingFillQueue: [{}],
        _metrics: { lockContentionEvents: 0 },
        _log: () => {},
        _isCredentialDaemonError: () => false,
    });
    bot.manager.isBootstrapping = () => false;
    bot.manager.isBroadcastingActive = () => false;
    bot.manager._clearStaleBroadcastFlag = () => {};
    bot.manager._clearStalePlacementRegion = () => {};
    bot.manager._fillProcessingLock = {
        acquire: async () => {
            bot._incomingFillQueue.splice(0);
            bot.manager._fillQueuePendingCount = 0;
            throw new Error('injected consumer failure');
        },
    };

    await consumeFillQueue(bot, {}); // errors are logged; final empty check still settles
    assertSettled(bot);
}

async function testManagerOnlyMarkerAndCrawlPreservation(): Promise<void> {
    const bot = makeConsumeBot({
        _deferredFillsPending: false,
        _deferredFillRetryWaits: 0,
    });
    bot.manager._deferredFillsPending = true;
    bot.manager._fillQueuePendingCount = 99;
    bot.manager._pendingFillCrawls = [{ slotId: 'slot-1', side: 'BUY', ts: Date.now() }];

    await consumeFillQueue(bot, {});
    assertSettled(bot);
    assert.strictEqual(bot.manager._pendingFillCrawls.length, 1, 'settlement must not clear separate owed boundary crawls');
    assert.strictEqual(readFillPipelineState(bot).owed, 1, 'pipeline owed-crawl count remains independently visible');
    assert.ok(Number.isFinite(bot.manager._orphanFillsCreditedAt), 'a real marker consumes deferred-drain tolerance');
}

async function testSettlementRequiresEmptyQueue(): Promise<void> {
    const nonEmptyBot = makeConsumeBot({ _incomingFillQueue: [{}] });
    assert.strictEqual(settleFillPipelineIfQueueEmpty(nonEmptyBot), false);
    assert.strictEqual(nonEmptyBot._deferredFillsPending, true);
    assert.strictEqual(nonEmptyBot.manager._deferredFillsPending, true);
    assert.strictEqual(nonEmptyBot.manager._fillQueuePendingCount, 1);
    assert.strictEqual(nonEmptyBot._deferredFillRetryWaits, 7);

    const emptyBot = makeConsumeBot();
    assert.strictEqual(settleFillPipelineIfQueueEmpty(emptyBot), true);
    assertSettled(emptyBot);
}

async function testScheduleDeferredFillRetryEmptyAtSchedule(): Promise<void> {
    const bot = makeConsumeBot({
        _incomingFillQueue: [],
        _deferredFillRetryWaits: 3,
        _deferredFillRetryTimer: null,
    });

    scheduleDeferredFillRetry(bot, {}, 'settlement regression', { retryDelayMs: 1 });
    assertSettled(bot);
    assert.strictEqual(bot._deferredFillRetryTimer, null, 'no retry timer is armed for an empty queue');
}

async function testScheduleFillConsumerRestartOnEmptyQueue(): Promise<void> {
    const bot = makeConsumeBot({
        _incomingFillQueue: [],
        _metrics: {},
        _log: () => {},
        config: {},
    });
    bot._consumeFillQueue = async () => { await consumeFillQueue(bot, {}); };

    scheduleFillConsumerRestart(bot, {});
    await sleep(30);
    assertSettled(bot);
}

async function testScheduleDeferredFillRetryEmptyTimer(): Promise<void> {
    const bot = makeConsumeBot({
        _incomingFillQueue: [{}],
        _deferredFillsPending: true,
        _deferredFillRetryWaits: 0,
        _deferredFillRetryTimer: null,
        _deferredFillRetryDelayMs: 0,
        _consumeFillQueue: async () => { /* Another drain already settled; observe timer cleanup. */ },
    });

    try {
        scheduleDeferredFillRetry(bot, {}, 'settlement regression', { retryDelayMs: 1 });
        assert.strictEqual(bot._deferredFillRetryWaits, 1, 'scheduling a retry starts backoff');
        assert.ok(bot._deferredFillRetryTimer != null, 'scheduling a retry arms a timer');
        assert.strictEqual(bot._incomingFillQueue.length, 1);

        // Simulate another consumer draining without clearing markers.
        bot._incomingFillQueue.length = 0;
        await sleep(30);
        assertSettled(bot);
        assert.strictEqual(bot._deferredFillRetryTimer, null, 'fired retry timer must clear');
    } finally {
        if (bot._deferredFillRetryTimer) clearTimeout(bot._deferredFillRetryTimer);
        bot._deferredFillRetryTimer = null;
    }
}

async function testScheduleDeferredFillRetryLateArrival(): Promise<void> {
    let consumeCalls = 0;
    const bot = makeConsumeBot({
        _incomingFillQueue: [{}],
        _deferredFillRetryWaits: 0,
        _deferredFillRetryTimer: null,
        _consumeFillQueue: async () => { consumeCalls++; },
    });

    try {
        scheduleDeferredFillRetry(bot, {}, 'settlement regression', { retryDelayMs: 1 });
        await sleep(30);
        assert.ok(consumeCalls > 0, 'a non-empty retry must invoke the real drain');
        // Injected consumer deliberately does not settle. Nothing may clear
        // markers while work remains queued.
        assert.strictEqual(bot._incomingFillQueue.length, 1);
        assert.strictEqual(bot._deferredFillsPending, true);
        assert.strictEqual(bot.manager._deferredFillsPending, true);
    } finally {
        if (bot._deferredFillRetryTimer) clearTimeout(bot._deferredFillRetryTimer);
        bot._deferredFillRetryTimer = null;
    }
}

async function testPipelineClearEmptyQueue(): Promise<void> {
    const bot = makeConsumeBot({
        _batchInFlight: 0,
        _recoverySyncInFlight: NaN,
        _recoverySyncInFlightStartedAt: 0,
        _deferredRebalanceAt: 0,
    });
    bot.manager.isBroadcastingActive = () => false;
    bot.manager._fillBatchInFlight = 0;

    checkPipelineInFlightWatchdogs(bot, { wakeDrain: true });
    assertSettled(bot);
}

async function testBootstrapDrain(): Promise<void> {
    const bot = makeBootstrapBot();
    await processFillsWithBootstrapMode(bot, {});
    assertSettled(bot);
}

async function testBootstrapDrainOnEmpty(): Promise<void> {
    const bot = makeBootstrapBot();
    bot._incomingFillQueue = [];
    await processFillsWithBootstrapMode(bot, {});
    assertSettled(bot);
}

async function testBootstrapDrainLateArrival(): Promise<void> {
    const bot = makeBootstrapBot();
    bot._flushProcessedFillPersistence = async () => {
        bot._incomingFillQueue.push({});
        // createFillCallback would normally update this mirror. Settlement
        // must not clear it while work remains.
        bot.manager._fillQueuePendingCount = bot._incomingFillQueue.length;
    };

    await processFillsWithBootstrapMode(bot, {});
    assert.strictEqual(bot._incomingFillQueue.length, 1, 'late-arriving fill remains queued');
    assert.strictEqual(bot._deferredFillsPending, true, 'late-arriving fill keeps bot deferred-drain marker');
    assert.strictEqual(bot.manager._deferredFillsPending, true, 'late-arriving fill keeps manager deferred-drain marker');
    assert.strictEqual(bot._deferredFillRetryWaits, 7, 'late-arriving fill keeps retry backoff until its drain');
    assert.strictEqual(readFillPipelineState(bot).deferred, true, 'late-arriving fill keeps pipeline deferred');
}

async function testBootstrapDrainThrownAfterDrain(): Promise<void> {
    const bot = makeBootstrapBot();
    bot._flushProcessedFillPersistence = async () => { throw new Error('injected persistence failure'); };

    // Injected persistence failure is propagated; `finally`, not swallowing,
    // is what settles an already-drained queue.
    await assert.rejects(processFillsWithBootstrapMode(bot, {}), /injected persistence failure/);
    assertSettled(bot);
}

async function testRegionEndEmptyQueue(): Promise<void> {
    let listener: (() => Promise<void> | void) | null = null;
    let scheduledRestarts = 0;
    const bot: any = {
        _incomingFillQueue: [],
        _deferredFillsPending: true,
        _deferredFillRetryWaits: 7,
        _deferredRebalanceAt: 0,
        _shuttingDown: false,
        _log: () => {},
        _warn: () => {},
        _scheduleFillConsumerRestart: () => { scheduledRestarts++; },
        manager: {
            _deferredFillsPending: true,
            _fillQueuePendingCount: 1,
            _fillBatchInFlight: 0,
            _recoverySyncInFlight: 0,
            _onBroadcastRegionEndListeners: [] as unknown[],
            _orphanFillsCreditedAt: null,
            _pendingFillCrawls: [],
            isBroadcastingActive: () => false,
            addBroadcastRegionEndListener(fn: () => Promise<void> | void) {
                listener = fn;
                this._onBroadcastRegionEndListeners.push(fn);
            },
            logger: { log: () => {} },
        },
    };

    DEXBot.prototype._wireBroadcastRegionEndDrain.call(bot);
    assert.ok(listener != null, 'region-end listener must be registered');
    const regionEnd = listener as unknown as () => Promise<void> | void;
    await regionEnd();
    assertSettled(bot);
    assert.strictEqual(scheduledRestarts, 0, 'no restart is needed when no fills remain; stale marker is cleared directly');
}

async function testPostResetDrain(): Promise<void> {
    const bot = makePostResetBot();
    await finishStartupSequence(bot, postResetStartupState());
    assertSettled(bot);
}

async function testPostResetDrainThrownAfterDrain(): Promise<void> {
    const bot = makePostResetBot();
    bot._flushProcessedFillPersistence = async () => { throw new Error('injected POST-RESET persistence failure'); };

    await assert.rejects(
        finishStartupSequence(bot, postResetStartupState()),
        /injected POST-RESET persistence failure/
    );
    assertSettled(bot);
}

async function main(): Promise<void> {
    console.log('=== Fill pipeline settlement regressions ===');
    await run('consumeFillQueue settles stale markers on an already-empty queue', testConsumeFillQueueEmpty);
    await run('consumeFillQueue settles after an error following a drain', testConsumeFillQueueErrorAfterDrain);
    await run('repeated invariant cannot remain stuck on an idle fill pipeline', testRepeatedInvariantCannotRemainStuck);
    await run('manager-only marker clears; separate owed crawls remain', testManagerOnlyMarkerAndCrawlPreservation);
    await run('settlement is conditional on an actually empty queue', testSettlementRequiresEmptyQueue);
    await run('scheduling on an empty retry settles stale markers', testScheduleDeferredFillRetryEmptyAtSchedule);
    await run('generic consumer restart on an empty queue settles markers', testScheduleFillConsumerRestartOnEmptyQueue);
    await run('scheduled retry settles an empty retry', testScheduleDeferredFillRetryEmptyTimer);
    await run('scheduled retry does not clear a late-arriving fill', testScheduleDeferredFillRetryLateArrival);
    await run('pipeline-clear check settles an empty queue', testPipelineClearEmptyQueue);
    await run('bootstrap mode settles after a skipped invalid fill', testBootstrapDrain);
    await run('bootstrap mode settles on an initially empty queue', testBootstrapDrainOnEmpty);
    await run('bootstrap mode preserves late-arriving fills', testBootstrapDrainLateArrival);
    await run('bootstrap mode settles in finally after an injected error', testBootstrapDrainThrownAfterDrain);
    await run('region-end drain settles an empty queue', testRegionEndEmptyQueue);
    await run('POST-RESET drain settles markers', testPostResetDrain);
    await run('POST-RESET drain settles in finally after an injected error', testPostResetDrainThrownAfterDrain);

    console.log(`\nFill pipeline settlement summary: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
