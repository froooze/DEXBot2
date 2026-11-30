/**
 * tests/test_fill_store_authority.ts
 *
 * P2 gates: the processed-fill store is the dedupe authority, and it is marked
 * at CREDIT time, not after the persist flush.
 *
 * The bug class this closes: `processFillAccounting` only wrote the tracker
 * after a successful flush. During the window between "key queued" and "flush
 * done" a second event with the same key passed the duplicate check, so the
 * only thing standing between it and a second credit was the bot-level claim
 * lease (5 s, and absent in a bare manager). The invariant tested here is
 * "credited ⇒ tracker has the key", with rollback on every failure so a
 * half-claimed key cannot block a retry.
 *
 * Also pinned: `_isNewFillKey` refuses a BOOKED key without consulting any
 * clock. The lease only covers accepted-but-unbooked fills.
 */

const assert = require('assert');
const { TIMING } = require('../modules/constants');
const Accountant = require('../modules/order/accounting').default;

let failures = 0;
function check(name: string, actual: any, expected: any) {
    try {
        assert.deepStrictEqual(actual, expected);
        console.log(`   ✓ ${name}`);
    } catch {
        failures += 1;
        console.error(`   ✗ ${name}\n      actual:   ${JSON.stringify(actual)}\n      expected: ${JSON.stringify(expected)}`);
    }
}

function makeManager() {
    return {
        assets: { assetA: { id: '1.3.0', precision: 5 }, assetB: { id: '1.3.1', precision: 5 } },
        config: { assetA: 'BASE', assetB: 'QUOTE' },
        logger: { log: () => {} },
        orders: new Map(),
        accountTotals: { buy: 100000, sell: 1000, buyFree: 100000, sellFree: 1000 },
        _fundLock: { acquire: async (fn: any) => await fn() },
        processedFillTracker: new Map(),
        processedFillStore: null as any,
    };
}

function makeFill() {
    return {
        order_id: '1.7.150',
        pays: { asset_id: '1.3.0', amount: 100000 },
        receives: { asset_id: '1.3.1', amount: 250000 },
        is_maker: true,
    };
}

const FILL_KEY = '1.7.150:900:1.11.700';

async function testClaimBeforeCredit() {
    console.log('\n[1] The key is visible to the duplicate check before any balance moves');
    const mgr = makeManager();
    const accountant = new Accountant(mgr);
    let trackerHadKeyAtCredit: boolean | null = null;
    const original = accountant._applyBalanceAdjustments.bind(accountant);
    accountant._applyBalanceAdjustments = async (adjustments: any) => {
        trackerHadKeyAtCredit = mgr.processedFillTracker.has(FILL_KEY);
        return original(adjustments);
    };
    await accountant.processFillAccounting(makeFill(), FILL_KEY, {});
    check('tracker marked before credit', trackerHadKeyAtCredit, true);
    check('key still booked after success', mgr.processedFillTracker.has(FILL_KEY), true);
}

async function testSecondCreditIsRefusedInFlight() {
    console.log('\n[2] A duplicate that arrives while the first is in flight is refused');
    const mgr = makeManager();
    const accountant = new Accountant(mgr);
    let observedSecond: boolean | null = null;
    const original = accountant._applyBalanceAdjustments.bind(accountant);
    accountant._applyBalanceAdjustments = async (adjustments: any) => {
        // Re-enter with the same key from inside the credit window, exactly as a
        // second consumer would. Before the pre-credit mark this saw no key.
        const second = await accountant.processFillAccounting(makeFill(), FILL_KEY, {});
        observedSecond = second;
        return original(adjustments);
    };
    const first = await accountant.processFillAccounting(makeFill(), FILL_KEY, {});
    check('first credit applied', first, true);
    check('in-flight duplicate refused', observedSecond, false);
    // SELL: pays base (-1), receives quote (+2.5). Exactly one application.
    check('base side credited exactly once', mgr.accountTotals.sell, 999);
    check('quote side credited exactly once', mgr.accountTotals.buy, 100000 + 2.5);
}

async function testRollbackOnAdjustmentFailure() {
    console.log('\n[3] A failed credit releases the claim so the fill can be retried');
    const mgr = makeManager();
    const accountant = new Accountant(mgr);
    const original = accountant._applyBalanceAdjustments.bind(accountant);
    let threw = false;
    accountant._applyBalanceAdjustments = async (adjustments: any) => {
        if (!threw) {
            threw = true;
            throw new Error('injected adjustment failure');
        }
        return original(adjustments);
    };
    let rejected = false;
    try {
        await accountant.processFillAccounting(makeFill(), FILL_KEY, {});
    } catch {
        rejected = true;
    }
    check('failure surfaces (not silently swallowed)', rejected, true);
    check('claim released', mgr.processedFillTracker.has(FILL_KEY), false);
    const retried = await accountant.processFillAccounting(makeFill(), FILL_KEY, {});
    check('retry is accepted', retried, true);
    check('retry credits base exactly once', mgr.accountTotals.sell, 999);
    check('retry credits quote exactly once', mgr.accountTotals.buy, 100000 + 2.5);
}

async function testAtomicCredit() {
    console.log('\n[4] A mid-credit failure reverses the applied prefix (no half credit on retry)');
    const mgr = makeManager();
    const accountant = new Accountant(mgr);
    let calls = 0;
    const original = accountant.adjustTotalBalance.bind(accountant);
    accountant.adjustTotalBalance = async (orderType: any, delta: any, operation: any) => {
        calls += 1;
        if (calls === 2) throw new Error('injected second-adjustment failure');
        return original(orderType, delta, operation);
    };
    let rejected = false;
    try {
        await accountant.processFillAccounting(makeFill(), FILL_KEY, {});
    } catch {
        rejected = true;
    }
    check('failure surfaces', rejected, true);
    check('applied prefix reversed (base)', mgr.accountTotals.sell, 1000);
    check('applied prefix reversed (quote)', mgr.accountTotals.buy, 100000);
    check('claim released', mgr.processedFillTracker.has(FILL_KEY), false);
}

async function testRollbackOnPersistFailure() {
    console.log('\n[5] A failed persist flush rolls the credit AND the claim back');
    const mgr = makeManager();
    const discarded: string[] = [];
    mgr.processedFillStore = {
        tracker: mgr.processedFillTracker,
        pendingWrites: new Map(),
        // The real store queues the write; it does not mark the tracker (that is
        // the accounting claim) and a failed flush must not leave a booked key.
        persist: async () => {},
        flush: async () => {},
        discard: (key: string) => { discarded.push(key); },
        flushKeys: async () => { throw new Error('injected persist failure'); },
        configure: () => {},
        setShuttingDown: () => {},
        loadPersisted: () => 0,
        mergeTracker: () => {},
    };
    const accountant = new Accountant(mgr);
    let rejected = false;
    try {
        await accountant.processFillAccounting(makeFill(), FILL_KEY, {});
    } catch {
        rejected = true;
    }
    check('persist failure surfaces', rejected, true);
    check('claim released', mgr.processedFillTracker.has(FILL_KEY), false);
    check('pending write discarded', discarded, [FILL_KEY]);
    check('balances rolled back', mgr.accountTotals.sell, 1000);
}

async function testConcurrentEntryCreditsOnce() {
    console.log('\n[6] Two concurrent callers: the synchronous claim picks one winner');
    const mgr = makeManager();
    mgr.processedFillStore = {
        tracker: mgr.processedFillTracker,
        pendingWrites: new Map(),
        // The duplicate check runs before this await, so without the
        // check-and-set at the claim point both callers would pass it.
        persist: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); },
        flush: async () => {},
        discard: () => {},
        flushKeys: async () => {},
        configure: () => {},
        setShuttingDown: () => {},
        loadPersisted: () => 0,
        mergeTracker: () => {},
    };
    const accountant = new Accountant(mgr);
    const results = await Promise.all([
        accountant.processFillAccounting(makeFill(), FILL_KEY, {}),
        accountant.processFillAccounting(makeFill(), FILL_KEY, {}),
    ]);
    check('exactly one caller credits', results.sort(), [false, true]);
    check('base credited once', mgr.accountTotals.sell, 999);
    check('quote credited once', mgr.accountTotals.buy, 100000 + 2.5);
    check('key booked', mgr.processedFillTracker.has(FILL_KEY), true);
}

async function testSplitTrackerMaps() {
    console.log('\n[7] A split store/manager tracker still refuses a booked key and shares the claim');
    const mgr = makeManager();
    const storeTracker = new Map<string, number>();
    mgr.processedFillStore = {
        tracker: storeTracker,
        pendingWrites: new Map(),
        persist: async () => {},
        flush: async () => {},
        discard: () => {},
        flushKeys: async () => {},
        configure: () => {},
        setShuttingDown: () => {},
        loadPersisted: () => 0,
        mergeTracker: () => {},
    };
    const accountant = new Accountant(mgr);

    // Booked in the store only: the retention check (manager map) misses it,
    // the claim gate must not.
    storeTracker.set(FILL_KEY, Date.now());
    check('store-booked key refused', await accountant.processFillAccounting(makeFill(), FILL_KEY, {}), false);
    check('no credit for the booked key', mgr.accountTotals.sell, 1000);

    // Unbooked key: the claim lands on the store map, so the ingest check
    // (which reads the store) sees it immediately.
    const other = '1.7.151:901:1.11.701';
    check('unbooked key credited', await accountant.processFillAccounting(makeFill(), other, {}), true);
    check('claim visible to the store', storeTracker.has(other), true);
}

function testIngestConsultsTheStore() {
    console.log('\n[8] A booked key is refused at ingest, regardless of its age');
    const DEXBot = require('../modules/dexbot_class').default;
    const bot: any = Object.create(DEXBot.prototype);
    bot._processedFillStore = { tracker: new Map() };
    bot._recentlyQueuedFills = new Map();
    bot._fillDedupeWindowMs = TIMING.FILL_DEDUPE_WINDOW_MS;
    bot.manager = { logger: { log: () => {} } };

    // Booked 10 days ago: far beyond any lease, still refused (7-day retention is
    // longer than the lease, and the check takes no clock at all).
    bot._processedFillStore.tracker.set(FILL_KEY, Date.now() - 10 * 24 * 60 * 60 * 1000);
    check('booked key refused without a claim', bot._isNewFillKey(FILL_KEY, new Set()), false);
    check('refusal does not create a claim', bot._recentlyQueuedFills.size, 0);

    // Unbooked + unclaimed: accepted and claimed.
    const otherKey = '1.7.151:901:1.11.701';
    check('unbooked key accepted', bot._isNewFillKey(otherKey, new Set()), true);
    check('accepted key is claimed', bot._recentlyQueuedFills.has(otherKey), true);

    // Fresh claim (lease held): refused.
    check('fresh claim refused', bot._isNewFillKey(otherKey, new Set()), false);

    // Expired claim and still unbooked: accepted again (the lease is the only
    // thing that expires; a booked key does not).
    bot._recentlyQueuedFills.set(otherKey, Date.now() - (bot._fillDedupeWindowMs + 1000));
    check('expired unbooked claim is retried', bot._isNewFillKey(otherKey, new Set()), true);
}

async function testDiscardDropsConcurrentQueuedWrite() {
    console.log('\n[7] A rollback discards even a later-timestamped concurrent write');
    const { ProcessedFillStore } = require('../modules/order/processed_fill_store');
    const store = new ProcessedFillStore();
    store.configure({ accountOrders: {
        updateProcessedFillsBatch: async () => {},
        loadProcessedFills: () => new Map(),
    } });
    await store.persist(FILL_KEY, 1000, { mode: 'manual' });
    await store.persist(FILL_KEY, 2000, { mode: 'manual' });
    check('latest timestamp retained in queue', store.pendingWrites.get(FILL_KEY), 2000);
    store.discard(FILL_KEY, 1000);
    check('rollback removes the whole fill key', store.pendingWrites.has(FILL_KEY), false);
}

function stopTimers(store: any): void {
    if (store._persistTimer) {
        clearTimeout(store._persistTimer);
        store._persistTimer = null;
    }
}

async function testConcurrentFlushFailureIsObservable() {
    console.log('\n[8] A caller sees a failure from a concurrent drain of ITS key');
    const { ProcessedFillStore } = require('../modules/order/processed_fill_store');
    const store = new ProcessedFillStore({ batchMs: 100000, warn: () => {} });
    let shouldFail = true;
    store.configure({ accountOrders: {
        updateProcessedFillsBatch: async () => {
            if (shouldFail) { shouldFail = false; throw new Error('injected batch failure'); }
        },
        loadProcessedFills: () => new Map(),
    } });
    await store.persist('key-concurrent', 1000, { mode: 'manual' });
    const drained = new Map(store.pendingWrites);
    store.pendingWrites.clear();
    const inFlight = store._flushBatch(drained, ['key-concurrent'], 'batch-size', false, 'processed');
    let thrown = false;
    try {
        await store.flushKeys(['key-concurrent'], 'fill-persist', { throwOnError: true });
    } catch {
        thrown = true;
    }
    check('a caller asking for its key still sees the failure', thrown, true);
    await inFlight.catch(() => {});
    store.discard('key-concurrent');
    check('discard clears the abandoned key failure', store._flushFailures.has('key-concurrent'), false);
    stopTimers(store);
}

async function testUnrelatedFailureDoesNotRollbackSuccessfulKey() {
    console.log('\n[10] A persisted key is not condemned by an unrelated key failure');
    const { ProcessedFillStore } = require('../modules/order/processed_fill_store');
    const store = new ProcessedFillStore({ batchMs: 100000, warn: () => {} });
    let rejectX: ((err: Error) => void) | null = null;
    const xWrite = new Promise<void>((_resolve, reject) => { rejectX = reject; });
    const persisted: string[] = [];
    store.configure({ accountOrders: {
        updateProcessedFillsBatch: async (batch: Map<string, number>) => {
            if (batch.has('X')) await xWrite;
            for (const key of batch.keys()) persisted.push(key);
        },
        loadProcessedFills: () => new Map(),
    } });

    await store.persist('X', 1000, { mode: 'manual' });
    const xFlush = store.flush('x', { throwOnError: true }).catch(() => {});
    await Promise.resolve(); await Promise.resolve();
    // X has been dequeued but its write has not failed yet.
    await store.persist('K', 1001, { mode: 'manual' });
    let kThrew = false;
    const kFlush = store.flushKeys(['K'], 'k', { throwOnError: true })
        .then(() => {}, () => { kThrew = true; });
    rejectX!(new Error('injected X failure'));
    await xFlush;
    await kFlush;
    check('K is durable', persisted.includes('K'), true);
    check('K does not throw for X\'s failure', kThrew, false);
    check('X still reports its own failure', store._flushFailures.has('X'), true);
    stopTimers(store);
}

async function testDiscardCancelsInFlightBatch() {
    console.log('\n[11] A rollback discards even a batch already in flight');
    const { ProcessedFillStore } = require('../modules/order/processed_fill_store');
    const store = new ProcessedFillStore({ batchMs: 100000, warn: () => {} });
    let rejectWrite: ((err: Error) => void) | null = null;
    const gate = new Promise<void>((_resolve, reject) => { rejectWrite = reject; });
    store.configure({ accountOrders: {
        updateProcessedFillsBatch: async () => { await gate; throw new Error('injected batch failure'); },
        loadProcessedFills: () => new Map(),
    } });
    await store.persist('abandoned-key', 1000, { mode: 'manual' });
    const flush = store.flush('batch-size').catch(() => {});
    await Promise.resolve(); await Promise.resolve();
    store.discard('abandoned-key');
    rejectWrite!(new Error('injected batch failure'));
    await flush;
    check('failed in-flight batch does not resurrect the key', store.pendingWrites.has('abandoned-key'), false);
    check('no stale failure is left for the abandoned key', store._flushFailures.has('abandoned-key'), false);
    stopTimers(store);
}

async function testFlushKeysChecksItsOwnKeyWithoutWriter() {
    console.log('\n[12] flushKeys checks durability of its keys even with no writer configured');
    const { ProcessedFillStore } = require('../modules/order/processed_fill_store');
    const store = new ProcessedFillStore({ warn: () => {} });
    store._flushFailures.set('failed-key', new Error('injected failure'));
    let threw = false;
    try { await store.flushKeys(['failed-key'], 'check', { throwOnError: true }); } catch { threw = true; }
    check('the failed key is reported', threw, true);
    let otherThrew = false;
    try { await store.flushKeys(['other-key'], 'check', { throwOnError: true }); } catch { otherThrew = true; }
    check('an unrelated key is not reported', otherThrew, false);
}

async function testRollbackUsesOneLock() {
    console.log('\n[9] A rollback reverses every adjustment under one lock acquisition');
    const mgr = makeManager();
    let acquires = 0;
    mgr._fundLock = { acquire: async (fn: any) => { acquires += 1; return fn(); } };
    const accountant = new Accountant(mgr);
    await accountant._rollbackBalanceAdjustments([
        { orderType: 'sell', delta: 1, operation: 'fill-se11' },
        { orderType: 'buy', delta: -2.5, operation: 'fill-buy' },
    ]);
    check('one acquisition for the whole rollback', acquires, 1);
    check('all adjustments reversed', [mgr.accountTotals.sell, mgr.accountTotals.buy], [999, 100000 + 2.5]);
}

async function testDiscardDuringSuccessfulInFlightBatchCompensates() {
    console.log('\n[13] A discard during an in-flight batch that succeeds removes the key again');
    const { ProcessedFillStore } = require('../modules/order/processed_fill_store');
    const store = new ProcessedFillStore({ batchMs: 100000, warn: () => {} });
    let releaseWrite: ((value: void | PromiseLike<void>) => void) | null = null;
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    const persisted: string[] = [];
    const deleted: string[] = [];
    store.configure({ accountOrders: {
        updateProcessedFillsBatch: async (batch: Map<string, number>) => {
            await gate;
            persisted.push(...batch.keys());
        },
        deleteProcessedFills: async (keys: string[]) => { deleted.push(...keys); },
        loadProcessedFills: () => new Map(),
    } });
    await store.persist('abandoned-success', 1000, { mode: 'manual' });
    const flush = store.flush('batch-size');
    await Promise.resolve(); await Promise.resolve();
    store.discard('abandoned-success');
    releaseWrite!();
    await flush;
    check('the write cannot be cancelled mid-flight', persisted, ['abandoned-success']);
    check('the discarded key is removed from disk', deleted, ['abandoned-success']);
    check('the key stays abandoned for later retries', store._abandonedKeys.has('abandoned-success'), true);
    stopTimers(store);
}

async function testCompensatingDeleteFailureFailsClosed() {
    console.log("\n[14] A failed compensating delete keeps the key's durability failure visible");
    const { ProcessedFillStore } = require('../modules/order/processed_fill_store');
    const store = new ProcessedFillStore({ batchMs: 100000, warn: () => {} });
    let releaseWrite: ((value: void | PromiseLike<void>) => void) | null = null;
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let deletions = 0;
    let allowDelete = false;
    store.configure({ accountOrders: {
        updateProcessedFillsBatch: async () => { await gate; },
        deleteProcessedFills: async () => { deletions += 1; if (!allowDelete) throw new Error('injected delete failure'); },
        loadProcessedFills: () => new Map(),
    } });
    await store.persist('abandoned-delete-fails', 1000, { mode: 'manual' });
    const flush = store.flush('batch-size');
    await Promise.resolve(); await Promise.resolve();
    store.discard('abandoned-delete-fails');
    releaseWrite!();
    await flush;
    let threw = false;
    try { await store.flush('verify', { throwOnError: true }); } catch { threw = true; }
    check('compensation failure is reported to a durability caller', threw, true);
    allowDelete = true;
    await store.flush('retry');
    let retryThrew = false;
    try { await store.flush('verify', { throwOnError: true }); } catch { retryThrew = true; }
    check('a successful retry clears the failure', retryThrew, false);
    check('compensation was retried', deletions >= 2, true);
    stopTimers(store);
}

async function testCompensationScopeAndRebooking() {
    console.log('\n[15] A pending compensation is scoped and superseded by a re-booking');
    const { ProcessedFillStore } = require('../modules/order/processed_fill_store');
    const store = new ProcessedFillStore({ batchMs: 100000, warn: () => {} });
    let releaseWrite: ((value: void | PromiseLike<void>) => void) | null = null;
    const gate = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let failDelete = true;
    const disk = new Map<string, number>();
    store.configure({ accountOrders: {
        updateProcessedFillsBatch: async (batch: Map<string, number>) => {
            await gate;
            for (const [k, v] of batch) disk.set(k, v);
        },
        deleteProcessedFills: async (keys: string[]) => {
            if (failDelete) throw new Error('injected delete failure');
            for (const k of keys) disk.delete(k);
        },
        loadProcessedFills: () => new Map(disk),
    } });
    await store.persist('poison', 1000, { mode: 'manual' });
    const flush = store.flush('batch-size');
    await Promise.resolve(); await Promise.resolve();
    store.discard('poison');
    releaseWrite!();
    await flush;

    await store.persist('unrelated', 1001, { mode: 'manual' });
    let unrelatedThrew = false;
    try { await store.flushKeys(['unrelated'], 'scoped', { throwOnError: true }); } catch { unrelatedThrew = true; }
    check('an unrelated key is not condemned by the poison key', unrelatedThrew, false);

    failDelete = false;
    await store.persist('poison', 1002, { mode: 'manual' }); // re-booked with a new credit
    await store.flush('rebooked');
    await store._retryCompensatingDeletes();
    check('a re-booking supersedes the old compensation', disk.has('poison'), true);
    stopTimers(store);
}

async function run() {
    console.log('Processed-fill store authority tests');
    await testClaimBeforeCredit();
    await testSecondCreditIsRefusedInFlight();
    await testRollbackOnAdjustmentFailure();
    await testAtomicCredit();
    await testRollbackOnPersistFailure();
    await testConcurrentEntryCreditsOnce();
    await testDiscardDropsConcurrentQueuedWrite();
    await testConcurrentFlushFailureIsObservable();
    await testUnrelatedFailureDoesNotRollbackSuccessfulKey();
    await testDiscardCancelsInFlightBatch();
    await testDiscardDuringSuccessfulInFlightBatchCompensates();
    await testCompensatingDeleteFailureFailsClosed();
    await testCompensationScopeAndRebooking();
    await testFlushKeysChecksItsOwnKeyWithoutWriter();
    await testRollbackUsesOneLock();
    await testSplitTrackerMaps();
    testIngestConsultsTheStore();
    if (failures > 0) {
        console.error(`\n❌ ${failures} store-authority assertion(s) failed`);
        process.exit(1);
    }
    console.log('\n✅ All store-authority assertions passed');
}

run();
