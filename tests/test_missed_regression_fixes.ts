/**
 * Regression pins for the missed order-engine gaps found in the 2026-11-30
 * review. Each case fails on the parent commit and passes with the fixes:
 *  - dedup-store: a re-booking that fails re-arms the compensating delete,
 *    and a stale in-flight delete can no longer remove the new row;
 *  - accounting: cleanup survives a failing undo, a clamped debit is
 *    invertible, and the dedupe authority is never pruned in memory only;
 *  - counter debt: a same-block fill with no price still mints its counter.
 * Source-level pins cover the four fixes that need a wired bot to exercise.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { ProcessedFillStore } = require('../modules/order/processed_fill_store');
const Accountant = require('../modules/order/accounting').default;
const { recordCounterDebt } = require('../modules/order/utils/counter_debt');
const { ORDER_TYPES } = require('../modules/constants');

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
function source(rel: string): string {
    return fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
}

function makeStore(disk: Map<string, number>, hooks: {
    failDelete?: boolean;
    holdDelete?: boolean;
    onDeleteStart?: () => void;
} = {}) {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const store = new ProcessedFillStore({ batchMs: 100000, warn: () => {} });
    store.configure({ accountOrders: {
        updateProcessedFillsBatch: async (batch: Map<string, number>) => {
            for (const [k, v] of batch) disk.set(k, v);
        },
        deleteProcessedFills: async (keys: string[]) => {
            hooks.onDeleteStart?.();
            if (hooks.holdDelete) await gate;
            if (hooks.failDelete) throw new Error('injected delete failure');
            for (const k of keys) disk.delete(k);
        },
        loadProcessedFills: () => new Map(disk),
    } });
    return { store, releaseDelete: () => release?.(), gate };
}

async function testRebookAfterPoisonReArmsDelete() {
    console.log('\n[MR-1] a re-booking that fails again re-arms the poison delete');
    const disk = new Map<string, number>();
    const hooks = { failDelete: true };
    const { store } = makeStore(disk, hooks);
    await store.persist('K', 1000, { mode: 'manual' });
    await store.flush('land-old');
    store.discard('K');               // rollback after the write landed -> poison
    await store.flush('retry-poison').catch(() => {});
    check('poison row is on disk', disk.has('K'), true);
    check('compensation is pending', store._pendingCompensatingDeletes.size, 1);

    // The retry succeeds now, then a re-booking fails before its write lands.
    hooks.failDelete = false;
    await store.persist('K', 1002, { mode: 'manual' });
    store.discard('K', 1002);
    await store.flush('verify', { throwOnError: true }).catch(() => {});
    await store._retryCompensatingDeletes().catch(() => {});
    check('the unbacked row is gone', disk.has('K'), false);
    check('no poison remains', store._pendingCompensatingDeletes.size, 0);
    if (store._persistTimer) clearTimeout(store._persistTimer);
}

async function testStaleDeleteCannotRemoveRebookedRow() {
    console.log('\n[MR-2] a stale compensating delete cannot remove a re-booked row');
    const disk = new Map<string, number>();
    let deleteStarted: (() => void) | null = null;
    const started = new Promise<void>((resolve) => { deleteStarted = resolve; });
    const { store, releaseDelete } = makeStore(disk, {
        holdDelete: true,
        onDeleteStart: () => deleteStarted?.(),
    });
    await store.persist('K', 1000, { mode: 'manual' });
    await store.flush('land-old');
    store.discard('K');
    check('poison row present', disk.get('K'), 1000);

    // Start the compensating delete FIRST and hold it mid-flight. Then re-book
    // and drop the poison record (the parent `_queue` did this): the rebook
    // write is appended to `_flushPromise` only behind the in-flight delete.
    // With the parent code the delete was off-chain and the new row landed
    // underneath it, then got removed when the stale delete resolved.
    const retry = store.flush('start-compensation');
    await started;
    await store.persist('K', 2000, { mode: 'manual' });
    store._pendingCompensatingDeletes.clear(); // simulate a re-booking superseding the poison
    const rebook = store.flushKeys(['K'], 'rebook', { throwOnError: true });
    // The new row must NOT land while the older delete is still in flight.
    // With the parent implementation (delete awaited outside `_flushPromise`)
    // the rebook write lands here, under the gated delete.
    await new Promise<void>((resolve) => setImmediate(resolve));
    check('the rebook write waits behind the in-flight delete', disk.get('K'), 1000);
    releaseDelete();
    await retry;
    await rebook;
    check('the new booking wins over the stale delete', disk.get('K'), 2000);
    if (store._persistTimer) clearTimeout(store._persistTimer);
    if (store._persistTimer) clearTimeout(store._persistTimer);
}

function makeManager() {
    return {
        assets: { assetA: { id: '1.3.0', precision: 5 }, assetB: { id: '1.3.1', precision: 5 } },
        config: { assetA: 'BASE', assetB: 'QUOTE' },
        logger: { log: () => {}, level: 'info' },
        orders: new Map(),
        accountTotals: { buy: 100000, sell: 1000, buyFree: 100000, sellFree: 1000 },
        _fundLock: { acquire: async (fn: any) => await fn() },
        processedFillTracker: new Map<string, number>(),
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

async function testUndoFailureStillReleasesClaim() {
    console.log('\n[MR-3] a failing undo cannot leave a booked key with no credit');
    const mgr = makeManager();
    const discarded: string[] = [];
    mgr.processedFillStore = {
        tracker: mgr.processedFillTracker,
        persist: async () => {},
        flushKeys: async () => { throw new Error('injected persist failure'); },
        discard: (key: string) => { discarded.push(key); },
    };
    const accountant = new Accountant(mgr);
    accountant._applyBalanceAdjustments = async () => {
        return async () => { throw new Error('injected undo failure'); };
    };
    let threw = false;
    try { await accountant.processFillAccounting(makeFill(), 'K', { persistenceMode: 'immediate' }); }
    catch { threw = true; }
    check('the undo error surfaces', threw, true);
    check('the claim is released', mgr.processedFillTracker.has('K'), false);
    check('the store key is discarded', discarded, ['K']);
}

async function testClampSafeRollback() {
    console.log('\n[MR-4] a clamped debit is restored exactly on rollback');
    const mgr = makeManager();
    mgr.accountTotals.buy = 5;
    mgr.accountTotals.buyFree = 5;
    const accountant = new Accountant(mgr);
    const original = accountant._adjustTotalBalanceLocked.bind(accountant);
    let calls = 0;
    accountant._adjustTotalBalanceLocked = (type: any, delta: any, op: any) => {
        if (++calls === 2) throw new Error('injected second-adjustment failure');
        return original(type, delta, op);
    };
    let threw = false;
    try {
        await accountant._applyBalanceAdjustments([
            { orderType: ORDER_TYPES.BUY, delta: -6, operation: 'fill-pays' },
            { orderType: ORDER_TYPES.SELL, delta: 6, operation: 'fill-receives' },
        ]);
    } catch { threw = true; }
    check('the failure surfaces', threw, true);
    check('total restored exactly (not clamped-inverted)', mgr.accountTotals.buy, 5);
    check('free restored exactly', mgr.accountTotals.buyFree, 5);
}

async function testUndoRespectsConcurrentClamp() {
    console.log('\n[MR-8] undoing a credit after a concurrent clamped debit stays non-negative');
    const mgr = makeManager();
    mgr.accountTotals.buy = 10;
    mgr.accountTotals.buyFree = 10;
    const accountant = new Accountant(mgr);
    const undoCredit = await accountant._applyBalanceAdjustments([
        { orderType: ORDER_TYPES.BUY, delta: 6, operation: 'fill-receives' },
    ]);
    check('credit applied', [mgr.accountTotals.buy, mgr.accountTotals.buyFree], [16, 16]);
    await accountant._applyBalanceAdjustments([
        { orderType: ORDER_TYPES.BUY, delta: -20, operation: 'concurrent-debit' },
    ]);
    check('sibling debit clamped total', mgr.accountTotals.buy, 0);
    await undoCredit();
    check('undo cannot drive a clamped total negative', mgr.accountTotals.buy, 0);
    check('free is restored additively', mgr.accountTotals.buyFree, -10);
}

async function testMultiAdjustmentUndoIsLifo() {
    console.log('\n[MR-9] two adjustments to one bucket undo in LIFO order');
    const mgr = makeManager();
    mgr.accountTotals.buy = 5;
    mgr.accountTotals.buyFree = 5;
    const accountant = new Accountant(mgr);
    const undo = await accountant._applyBalanceAdjustments([
        { orderType: ORDER_TYPES.BUY, delta: 3, operation: 'first' },
        { orderType: ORDER_TYPES.BUY, delta: -6, operation: 'second' },
    ]);
    check('both adjustments applied', [mgr.accountTotals.buy, mgr.accountTotals.buyFree], [2, 2]);
    await undo();
    check('exact pre-list totals restored', [mgr.accountTotals.buy, mgr.accountTotals.buyFree], [5, 5]);
}

async function testNoNestedFundLockAcquisition() {
    console.log('\n[MR-10] a list application never re-acquires the fund lock');
    const mgr = makeManager();
    let acquisitions = 0;
    mgr._fundLock = { acquire: async (fn: any) => {
        if (++acquisitions > 1) throw new Error('nested _fundLock acquisition');
        return fn();
    } };
    const accountant = new Accountant(mgr);
    await accountant._applyBalanceAdjustments([
        { orderType: ORDER_TYPES.BUY, delta: 1, operation: 'a' },
        { orderType: ORDER_TYPES.SELL, delta: 2, operation: 'b' },
    ]);
    check('one acquisition for the whole list', acquisitions, 1);
    check('both adjustments applied', [mgr.accountTotals.buy, mgr.accountTotals.sell], [100001, 1002]);
}

async function testAuthorityTrackerNotPruned() {
    console.log('\n[MR-5] the dedupe authority is never pruned in memory alone');
    const mgr = makeManager();
    const tracker = mgr.processedFillTracker as Map<string, number>;
    for (let i = 0; i < 501; i++) tracker.set(`old-${i}`, 1);
    mgr.processedFillStore = {
        tracker,
        persist: async () => {},
        flushKeys: async () => {},
        discard: () => {},
    };
    const accountant = new Accountant(mgr);
    await accountant.processFillAccounting(makeFill(), 'new-key', { persistenceMode: 'batched' });
    check('old authority entries are retained', tracker.has('old-0'), true);
    check('the new key is claimed', tracker.has('new-key'), true);
}

function makeCounterManager() {
    return {
        _counterDebt: new Map(),
        _genesis: { gapSlots: 2, startPrice: 100, priceLevels: Array.from({ length: 40 }, (_, i) => 100 + i) },
        config: { coreOrders: { buy: 6, sell: 6 }, incrementPercent: 1, assetA: 'TEST', assetB: 'BTS' },
        logger: { log: () => {} },
        orders: new Map(),
    };
}

function testNullPriceSameBlockStillMintsCounter() {
    console.log('\n[MR-6] a same-block fill with no price does not lose its counter');
    const mgr = makeCounterManager();
    const degraded = recordCounterDebt(mgr, {
        id: 'slot-10', type: ORDER_TYPES.SELL, price: 100, orderId: '1.2.99', blockNum: 500,
    });
    check('degraded debt minted', degraded, true);
    const unpriced = recordCounterDebt(mgr, {
        id: 'slot-10', type: ORDER_TYPES.SELL, price: null as any, orderId: '1.2.99', blockNum: 500,
        historyId: 'h2',
    });
    check('an unpriced distinct fill mints its own debt', unpriced, true);
    check('two obligations remain', mgr._counterDebt.size, 2);
}

function testSourcePins() {
    console.log('\n[MR-7] source-level pins for wired-bot fixes');
    const system = source('modules/order/utils/system.ts');
    check('fresh grace restores the master size before deferring',
        /isFreshlyPlacedOrder[\s\S]{0,900}?size: masterSlot\.size/.test(system), true);
    const manager = source('modules/order/manager.ts');
    check('the previous boundary is captured before the swap',
        /const prevBoundary = this\.boundaryIdx;\s*\n\s*this\.orders = Object\.freeze\(finalMap\);\s*\n\s*this\._setBoundary\(commitBoundary\)/.test(manager), true);
    const accountant = source('modules/order/accounting.ts');
    check('unmatched orders only suppress the terminal CREATE freeze',
        /unexplainedGap[\s\S]{0,600}?state\.attemptCount = Math\.max\(0, maxAttemptsRaw - 1\)/.test(accountant), true);
    check('recovery continues past unmatched orders',
        /if \(unexplainedGap\) \{[\s\S]{0,1000}?\} else \{[\s\S]{0,200}?recovery-max-attempts/.test(accountant), true);
    check('the solo equality check is not widened by unmatched orders',
        /const sharedAccountMode = !!registryKeyForInvariant && fundRegistry\.isSharedAccount/.test(accountant), true);
    const startup = source('modules/dexbot_startup_runtime.ts');
    check('legacy persisted fee debt is not restored',
        /btsFeesOwed = 0;[\s\S]{0,200}?Ignoring legacy persisted BTS fees owed/.test(startup), true);
}

async function main() {
    console.log('Missed-regression fix pins');
    await testRebookAfterPoisonReArmsDelete();
    await testStaleDeleteCannotRemoveRebookedRow();
    await testUndoFailureStillReleasesClaim();
    await testClampSafeRollback();
    await testUndoRespectsConcurrentClamp();
    await testMultiAdjustmentUndoIsLifo();
    await testNoNestedFundLockAcquisition();
    await testAuthorityTrackerNotPruned();
    testNullPriceSameBlockStillMintsCounter();
    testSourcePins();
    if (failures > 0) {
        console.error(`\n${failures} assertion(s) failed`);
        process.exit(1);
    }
    console.log('\nAll missed-regression fix pins passed ✔');
}

main().catch((err) => { console.error(err); process.exit(1); });
