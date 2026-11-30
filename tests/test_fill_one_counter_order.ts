/**
 * ONE FILL → ONE COUNTER ORDER — IN-MEMORY QUOTA LEDGER.
 *
 * Rewritten from the refused-level-marker suite for the fill-authoritative
 * policy. Every FULL fill owes exactly one counter order on the opposite
 * rail; the obligation is an in-memory Map keyed by the chain fill key, never
 * reserved proceeds and never persisted. At most `gapSlots + 1` owed counters
 * are forced into a cycle's target grid (oldest first); the remainder stays
 * owed with reason `batch-cap`. Re-delivery replaces, not stacks. A sitting
 * order in the counter slot does NOT clear a debt at plan time: settlement is
 * confirmation-gated, and only a stamped op's own on-chain confirmation clears
 * it. Partial residuals and dust-cancel synthetic fills owe nothing.
 */

const assert = require('assert');
const { ORDER_TYPES, ORDER_STATES, FILL_PROCESSING } = require('../modules/constants');
const StrategyEngine = require('../modules/order/strategy').default;
const { fillKeyOf } = require('../modules/order/fill_ledger');
const { adoptPlacedBatchFromChain } = require('../modules/dexbot_cow_runtime');
const { processFillsWithBootstrapMode } = require('../modules/dexbot_fill_runtime');
const { recordCounterDebt, findCounterDebtKeyByStamp, evictCounterDebtsBeyondCap } = require('../modules/order/utils/counter_debt');
const { attributeUnmatchedFillToGrid } = require('../modules/order/utils/order');
const { drainedBatchPartialIndexes, parkFillsForTotalsRetry } = require('../modules/dexbot_fill_runtime');
const SyncEngine = require('../modules/order/sync_engine').default;

let passed = 0;
let failed = 0;

function run(name: string, fn: () => void | Promise<void>) {
    try {
        const result = fn();
        if (result && typeof (result as Promise<void>).then === 'function') {
            return (result as Promise<void>).then(() => {
                passed++;
                console.log(`  ✓ ${name}`);
            }, (err) => {
                failed++;
                console.error(`  ✗ ${name}`);
                console.error(`    ${err instanceof Error ? err.message : String(err)}`);
            });
        }
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failed++;
        console.error(`  ✗ ${name}`);
        console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    }
}

const SLOTS = 40;
const GAP = 4;
const BASE = 100;

function price(idx: number): number { return BASE * Math.pow(1.01, idx); }

function makeManager(over: Record<string, any> = {}) {
    const logs: Array<{ msg: string; level?: string }> = [];
    const slots = Array.from({ length: SLOTS }, (_, i) => ({
        id: `slot-${i}`,
        price: price(i),
        type: i <= 20 ? ORDER_TYPES.BUY : (i >= 25 ? ORDER_TYPES.SELL : ORDER_TYPES.SPREAD),
        state: ORDER_STATES.VIRTUAL,
        size: 0,
        orderId: null,
        metadata: undefined as Record<string, unknown> | undefined,
    }));
    const manager: any = {
        orders: new Map(slots.map((s) => [s.id, { ...s }])),
        boundaryIdx: 20,
        _gapSlots: GAP,
        _genesis: { priceLevels: slots.map((s) => s.price), gapSlots: GAP, startPrice: BASE },
        config: {
            startPrice: BASE, incrementPercent: 1, targetSpreadPercent: 5,
            gridLimits: { PARTIAL_DUST_THRESHOLD_PERCENTAGE: 5 },
            coreOrders: { buy: 20, sell: 20 },
            weightDistribution: { buy: 0.5, sell: 0.5 },
            feeParams: { BTS_RESERVATION_MULTIPLIER: 1.2 },
            min_BTS_value: 0, assetA: 'TEST', assetB: 'BTS',
        },
        assets: {
            assetA: { id: '1.3.0', precision: 6, symbol: 'TEST' },
            assetB: { id: '1.3.1', precision: 6, symbol: 'BTS' },
        },
        logger: { log: (msg: string, level?: string) => logs.push({ msg: String(msg), level }) },
        _metrics: {
            counterOrdersOwedCount: 0,
            counterOrdersPlacedCount: 0,
            counterDebtSlotsCount: 0,
        },
        _counterDebt: new Map(),
        _pendingFillCrawls: [] as Array<{ slotId: string; side: string; ts: number }>,
        _boundaryShiftBudget: null,
        _markGridDirty() {},
        recalculateFunds: async () => {},
        logs,
        ...over,
    };
    return manager;
}

function fullFill(idx: number, over: Record<string, unknown> = {}) {
    return {
        id: `slot-${idx}`,
        orderId: `1.7.${1000 + idx}`,
        block_num: 2000 + idx,
        historyId: `h-${idx}`,
        type: ORDER_TYPES.SELL,
        price: price(idx),
        size: 10,
        isPartial: false,
        ...over,
    };
}

function plan(manager: any, strategy: any) {
    return strategy.calculateTargetGrid({
        frozenMasterGrid: manager.orders,
        config: manager.config,
        accountAssets: manager.assets,
        funds: {
            allocatedBuy: 10_000, allocatedSell: 10_000,
            chainFreeBuy: 10_000, chainFreeSell: 10_000,
            btsBalance: { free: 100 },
        },
        fills: [],
        currentBoundaryIdx: manager.boundaryIdx,
    });
}

async function main() {
    console.log('\n=== ONE FILL / ONE COUNTER QUOTA ===\n');

    await run('Q-1 N distinct full fills create N debts with distinct counter slots', async () => {
        const mgr = makeManager();
        const strategy = new StrategyEngine(mgr);
        const fills = [10, 11, 12, 13, 14, 15].map((i) => fullFill(i));
        await strategy.processFillsOnly(fills);
        assert.strictEqual(mgr._counterDebt.size, 6, 'one debt per distinct full fill');
        assert.strictEqual(mgr._metrics.counterOrdersOwedCount, 6, 'the owed counter increments per new fill');
        const slots = [...mgr._counterDebt.values()].map((e: any) => e.counterSlotId);
        assert.deepStrictEqual(slots, ['slot-6', 'slot-7', 'slot-8', 'slot-9', 'slot-10', 'slot-11'],
            'counter slot is s - gap for a SELL fill');
        assert.strictEqual(new Set(slots).size, slots.length, 'each fill owns a distinct counter slot');
        for (const [key, entry] of mgr._counterDebt) {
            assert.strictEqual(key, fillKeyOf({ orderId: entry.fillKey.split(':')[0], block_num: Number(entry.fillKey.split(':')[1]), id: entry.fillKey.split(':')[2] }),
                'the ledger key comes from the shared fill-key owner');
            assert.strictEqual((entry as any).fillSide, ORDER_TYPES.SELL);
            assert.strictEqual((entry as any).counterSide, ORDER_TYPES.BUY, 'a SELL fill owes a BUY counter');
        }
    });

    await run('Q-2 a BUY fill owes a SELL counter at s + gap', async () => {
        const mgr = makeManager();
        const strategy = new StrategyEngine(mgr);
        await strategy.processFillsOnly([fullFill(8, { type: ORDER_TYPES.BUY })]);
        const entry: any = [...mgr._counterDebt.values()][0];
        assert.strictEqual(entry.counterSide, ORDER_TYPES.SELL);
        assert.strictEqual(entry.counterSlotId, 'slot-12');
    });

    await run('Q-3 re-delivery of the same fill replaces, never stacks', async () => {
        const mgr = makeManager();
        const strategy = new StrategyEngine(mgr);
        const fill = fullFill(10);
        await strategy.processFillsOnly([fill]);
        const before: any = [...mgr._counterDebt.values()][0];
        before.attempts = 2;
        before.lastDeferReason = 'batch-cap';
        await strategy.processFillsOnly([fill]);
        assert.strictEqual(mgr._counterDebt.size, 1, 'the ledger holds one entry per fill key');
        const after: any = [...mgr._counterDebt.values()][0];
        assert.notStrictEqual(after, before, 're-delivery replaces the old entry with a fresh one');
        assert.strictEqual(after.fillKey, before.fillKey, 'the key is unchanged');
        assert.strictEqual(after.counterSlotId, before.counterSlotId, 'the counter slot is unchanged');
        assert.strictEqual(after.at, before.at, 'the original clock survives replacement');
        assert.strictEqual(after.attempts, 2, 'retry history survives re-delivery');
        assert.strictEqual(after.lastDeferReason, 'batch-cap');
        assert.strictEqual(mgr._metrics.counterOrdersOwedCount, 1, 're-delivery does not double count');
    });

    await run('Q-4 partial residuals and dust-cancel synthetic fills owe nothing', async () => {
        const mgr = makeManager();
        const strategy = new StrategyEngine(mgr);
        await strategy.processFillsOnly([
            fullFill(10, { isPartial: true }),
            fullFill(11, { isPartial: false, isDelayedRotationTrigger: true, skipAnchorUpdate: true }),
            fullFill(12, { isPartial: true, isDelayedRotationTrigger: true }),
        ]);
        assert.strictEqual(mgr._counterDebt.size, 0, 'no synthetic/partial fill mints a counter debt');
        assert.strictEqual(mgr._metrics.counterOrdersOwedCount, 0);
    });

    await run('Q-5 at most gap+1 counters are stacked per cycle; the rest stay owed', () => {
        const mgr = makeManager();
        const strategy = new StrategyEngine(mgr);
        // Seed six debts directly: the ingestion path is covered above, this
        // case isolates the batch cap in calculateTargetGrid.
        for (let i = 0; i < 6; i++) {
            mgr._counterDebt.set(`key-${i}`, {
                fillKey: `key-${i}`, fillSide: ORDER_TYPES.SELL, fillSlotId: `slot-${10 + i}`,
                counterSide: ORDER_TYPES.BUY, counterSlotId: `slot-${6 + i}`,
                at: 1_000 + i, attempts: 0,
            });
        }
        const result = plan(mgr, strategy);
        const entries = [...mgr._counterDebt.values()] as any[];
        assert.strictEqual(entries.filter((e) => !e.lastDeferReason).length, GAP + 1,
            'exactly gapSlots+1 oldest debts are selected (6..10)');
        assert.strictEqual(mgr._metrics.counterDebtSlotsCount, 6, 'the whole ledger stays owed for later cycles');
        const capped = entries.filter((e) => e.lastDeferReason === 'batch-cap');
        assert.deepStrictEqual(capped.map((e) => e.fillKey), ['key-5'], 'the remainder keeps a batch-cap reason');
        assert.strictEqual(capped[0].attempts, 1, 'a capped debt records the attempt');
        const stamped = [...result.targetGrid.entries()]
            .filter(([, o]: any) => o.metadata && o.metadata.counterForFillKey)
            .map(([id, o]: any) => [id, o.metadata.counterForFillKey]) as Array<[string, string]>;
        const byIdx = (a: string, b: string) => Number(a.replace('slot-', '')) - Number(b.replace('slot-', ''));
        assert.deepStrictEqual(stamped.map(([id]) => id).sort(byIdx),
            ['slot-6', 'slot-7', 'slot-8', 'slot-9', 'slot-10'],
            'the selected counter slots are forced into the active target grid');
        assert.deepStrictEqual(stamped.map(([, key]) => key).sort(),
            ['key-0', 'key-1', 'key-2', 'key-3', 'key-4'],
            'each stamped op carries the fill key it settles');
        for (const [id] of stamped) {
            assert.strictEqual((result.targetGrid.get(id) as any).state, ORDER_STATES.ACTIVE,
                `counter slot ${id} must be active at plan time`);
        }
        assert.ok(mgr.logs.some((l: any) => l.level === 'debug'
            && new RegExp(`^\\[COUNTER-QUOTA\\] batch buy=${GAP + 1} sell=0 owed=6(?:\\s|$)`).test(l.msg)),
            'the batch-summary debug line uses the documented buy/sell/owed shape');
    });

    await run('Q-6 a debt clears only when its stamped counter op is confirmed', async () => {
        const mgr = makeManager();
        const strategy = new StrategyEngine(mgr);
        mgr._counterDebt.set('key-confirmed', {
            fillKey: 'key-confirmed', fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-10',
            counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-6',
            at: 1, attempts: 0,
        });
        mgr._counterDebt.set('key-wrong-side', {
            fillKey: 'key-wrong-side', fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-11',
            counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-30',
            at: 2, attempts: 0,
        });
        // slot-6 carries a placed BUY (the counter). slot-30 is a SELL-rail
        // slot carrying a placed SELL — not the BUY counter this debt owes.
        (mgr.orders.get('slot-6') as any).state = ORDER_STATES.ACTIVE;
        (mgr.orders.get('slot-6') as any).type = ORDER_TYPES.BUY;
        (mgr.orders.get('slot-6') as any).orderId = '1.7.999';
        (mgr.orders.get('slot-30') as any).state = ORDER_STATES.ACTIVE;
        (mgr.orders.get('slot-30') as any).type = ORDER_TYPES.SELL;
        (mgr.orders.get('slot-30') as any).orderId = '1.7.wrong-side';
        const result = plan(mgr, strategy);
        // An order merely SITTING in the counter slot is not proof that THIS
        // fill's stamped counter op landed: neither debt clears at plan time.
        assert.strictEqual(mgr._counterDebt.has('key-confirmed'), true);
        assert.strictEqual(mgr._counterDebt.has('key-wrong-side'), true);
        assert.strictEqual(mgr._metrics.counterOrdersPlacedCount, 0);
        // Only a stamped op context confirmed through adoption settles its own
        // debt. Use the metadata the plan stamped on the target slot.
        const stamped = [...result.targetGrid.values()].find((o: any) =>
            o.metadata?.counterForFillKey === 'key-confirmed') as any;
        assert.ok(stamped, 'the confirmed counter target carries the fill key');
        const bot: any = {
            accountId: '1.2.345',
            manager: {
                orders: mgr.orders,
                _counterDebt: mgr._counterDebt,
                _metrics: mgr._metrics,
                logger: mgr.logger,
                syncFromOpenOrders: async () => {},
            },
        };
        const chainOrders: any = {
            batchReadOrders: async (ids: string[]) => new Map(ids.map((id) => [id, { id }])),
        };
        const adopted = await adoptPlacedBatchFromChain(bot, chainOrders, '[COUNTER-QUOTA] test', {
            polledCreateIds: ['1.7.999'],
            placedContexts: [{
                kind: 'create',
                orderId: '1.7.999',
                order: { metadata: stamped.metadata, orderId: '1.7.999' },
            }],
        });
        assert.strictEqual(adopted, true, 'the stamped counter op was confirmed on chain');
        assert.strictEqual(mgr._counterDebt.has('key-confirmed'), false, 'its own debt clears');
        assert.strictEqual(mgr._counterDebt.has('key-wrong-side'), true, 'the other debt stays owed');
        assert.strictEqual(mgr._metrics.counterOrdersPlacedCount, 1, 'only confirmed counters count as placed');
        assert.strictEqual(mgr._metrics.counterDebtSlotsCount, 1);
    });

    await run('Q-7 a debt survives a plan with no free counter rail slot', () => {
        const mgr = makeManager();
        const strategy = new StrategyEngine(mgr);
        mgr._counterDebt.set('key-stranded', {
            fillKey: 'key-stranded', fillSide: ORDER_TYPES.BUY, fillSlotId: 'slot-5',
            counterSide: ORDER_TYPES.SELL, counterSlotId: 'slot-9',
            at: 1, attempts: 0,
        });
        // Every SELL-rail slot is occupied, so the BUY fill's counter has no
        // free destination. The debt must remain owed, never vanish.
        for (const slot of mgr.orders.values()) {
            if ((slot as any).type === ORDER_TYPES.SELL) {
                (slot as any).state = ORDER_STATES.ACTIVE;
                (slot as any).orderId = '1.7.occupied';
            }
        }
        plan(mgr, strategy);
        const entry: any = mgr._counterDebt.get('key-stranded');
        assert.ok(entry, 'an unplaceable counter stays owed');
        assert.strictEqual(entry.lastDeferReason, 'no-slot',
            `the deferral must name the missing slot (got ${entry.lastDeferReason})`);
        assert.strictEqual(entry.attempts, 1);
        assert.strictEqual(mgr._metrics.counterOrdersPlacedCount, 0);
    });

    await run('Q-8 the debt ledger is capped oldest-first so it cannot grow without bound', () => {
        const mgr = makeManager();
        for (let i = 0; i < 502; i++) {
            recordCounterDebt(mgr, fullFill(i, { id: `slot-${i % SLOTS}` }));
        }
        assert.strictEqual(mgr._counterDebt.size, 500, 'the ledger holds at most the crawl-ledger cap');
        assert.strictEqual(mgr._counterDebt.has('1.7.1000:2000:h-0'), false, 'the oldest debt is evicted');
        assert.strictEqual(mgr._counterDebt.has('1.7.1501:2501:h-501'), true, 'the freshest fill stays owed');
        assert.strictEqual(mgr._metrics.counterDebtSlotsCount, 500);
        assert.ok(mgr.logs.some((l: any) => l.level === 'warn' && /ledger cap/.test(String(l.msg))),
            'an eviction is diagnosable');
    });

    await run('Q-9 recovery settles only debts whose stamped op was confirmed by the poll', async () => {
        const mgr = makeManager();
        mgr._counterDebt.set('key-a', {
            fillKey: 'key-a', fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-30',
            counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-6', at: 1, attempts: 0,
        });
        mgr._counterDebt.set('key-b', {
            fillKey: 'key-b', fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-31',
            counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-7', at: 2, attempts: 0,
        });
        const ctxA = { kind: 'create', orderId: '1.7.901', order: { id: 'slot-6', orderId: '1.7.901', metadata: { counterForFillKey: 'key-a' } } };
        const ctxB = { kind: 'create', orderId: '1.7.902', order: { id: 'slot-7', orderId: '1.7.902', metadata: { counterForFillKey: 'key-b' } } };
        const bot: any = {
            accountId: '1.2.345',
            manager: {
                orders: mgr.orders, _counterDebt: mgr._counterDebt, _metrics: mgr._metrics,
                logger: mgr.logger, syncFromOpenOrders: async () => {},
            },
        };
        const chainOrders: any = {
            batchReadOrders: async (ids: string[]) => new Map(ids.map((id) => [id, { id }])),
        };
        const adopted = await adoptPlacedBatchFromChain(bot, chainOrders, '[COUNTER-QUOTA] test', {
            placedContexts: [ctxA, ctxB],
            polledCreateIds: ['1.7.901', '1.7.902'],
            // Only ctxA was poll-confirmed: ctxB's CREATE must NOT settle its debt.
            polledConfirmedContexts: [ctxA],
        });
        assert.strictEqual(adopted, true);
        assert.strictEqual(mgr._counterDebt.has('key-a'), false, 'the confirmed op clears its own debt');
        assert.strictEqual(mgr._counterDebt.has('key-b'), true, 'the unconfirmed op stays owed');
        assert.strictEqual(mgr._metrics.counterOrdersPlacedCount, 1);
    });

    await run('Q-10 both fill writers dedupe on full chain fill identity', () => {
        const mgr = makeManager();
        const slot: any = mgr.orders.get('slot-30');
        slot.orderId = '1.7.777';
        const fill = fullFill(30, { orderId: '1.7.777', block_num: 2000, historyId: 'h-shared' });
        recordCounterDebt(mgr, fill);
        // The second writer resolves a different slot but the SAME chain fill;
        // without block/history threading it would mint a slot-keyed second debt.
        const attributed = attributeUnmatchedFillToGrid(mgr, {
            orderId: '1.7.777', blockNum: 2000, historyId: 'h-shared'
        });
        assert.strictEqual(attributed, true, 'the unmatched fill was attributed');
        assert.strictEqual(mgr._counterDebt.size, 1, 'the two writers mint one debt, not two');
        assert.strictEqual(mgr._metrics.counterOrdersOwedCount, 1);
    });

    await run('Q-12 bootstrap handoff keeps chain identity for the counter writer', async () => {
        const mgr = makeManager();
        const slot: any = mgr.orders.get('slot-30');
        slot.orderId = '1.7.777';
        const fill = {
            op: [FILL_PROCESSING.OPERATION_TYPE, { order_id: '1.7.777', is_maker: true }],
            id: 'h-shared',
            block_num: 2000,
        };
        let handedOff: any[] = [];
        const bot: any = {
            _shuttingDown: false,
            _incomingFillQueue: [fill],
            accountId: '1.2.345',
            manager: {
                orders: mgr.orders,
                _counterDebt: mgr._counterDebt,
                _metrics: mgr._metrics,
                logger: mgr.logger,
                lockOrders: () => {},
                unlockOrders: () => {},
            },
            _isNewFillKey: () => true,
            _applyReplaySafeTrackedFillAccounting: async () => ({ status: 'applied' }),
            _flushProcessedFillPersistence: async () => {},
            _log: () => {},
            _warn: () => {},
            _metrics: { fillsProcessed: 0, fillProcessingTimeMs: 0 },
            _processFillsWithBatching: async (orders: any[]) => {
                handedOff = orders;
                return { aborted: false };
            },
        };
        await processFillsWithBootstrapMode(bot, {} as any);

        assert.strictEqual(handedOff.length, 1, 'the matched bootstrap fill reaches the standard pipeline');
        assert.strictEqual(handedOff[0].price, price(30), 'without economics the slot price is the documented fallback');
        assert.strictEqual(handedOff[0].type, ORDER_TYPES.SELL, 'without economics the slot type is the fallback');
        recordCounterDebt(mgr, handedOff[0]);
        const attributed = attributeUnmatchedFillToGrid(mgr, {
            orderId: '1.7.777', blockNum: 2000, historyId: 'h-shared',
        });
        assert.strictEqual(attributed, true, 'the same fill is attributed by the orphan writer');
        assert.strictEqual(mgr._counterDebt.size, 1, 'both writers mint one debt from the same chain fill');
        assert.ok([...mgr._counterDebt.keys()][0].startsWith('1.7.777:2000:'),
            'the ledger key is the chain fill key, not a slot key');
    });

    await run('Q-13 bootstrap handoff carries pays/receives economics, not just the slot', async () => {
        const mgr = makeManager();
        const slot: any = mgr.orders.get('slot-30');
        slot.orderId = '1.7.778';
        // The slot rests at price(30) and is typed SELL; the raw fill pays the
        // QUOTE asset (1.3.1) and receives base (1.3.0), i.e. a BUY at 2.0.
        const fill = {
            op: [FILL_PROCESSING.OPERATION_TYPE, {
                order_id: '1.7.778', is_maker: true,
                pays: { asset_id: '1.3.1', amount: 200000 },
                receives: { asset_id: '1.3.0', amount: 100000 },
            }],
            id: 'h-econ',
            block_num: 2100,
        };
        let handedOff: any[] = [];
        const bot: any = {
            _shuttingDown: false,
            _incomingFillQueue: [fill],
            accountId: '1.2.345',
            manager: {
                orders: mgr.orders,
                assets: mgr.assets,
                _counterDebt: mgr._counterDebt,
                _metrics: mgr._metrics,
                logger: mgr.logger,
                lockOrders: () => {},
                unlockOrders: () => {},
            },
            _isNewFillKey: () => true,
            _applyReplaySafeTrackedFillAccounting: async () => ({ status: 'applied' }),
            _flushProcessedFillPersistence: async () => {},
            _log: () => {},
            _warn: () => {},
            _metrics: { fillsProcessed: 0, fillProcessingTimeMs: 0 },
            _processFillsWithBatching: async (orders: any[]) => {
                handedOff = orders;
                return { aborted: false };
            },
        };
        await processFillsWithBootstrapMode(bot, {} as any);

        assert.strictEqual(handedOff.length, 1, 'the fill reaches the standard pipeline');
        assert.strictEqual(handedOff[0].id, 'slot-30', 'the slot identity is preserved for accounting');
        assert.strictEqual(handedOff[0].orderId, '1.7.778', 'the chain order id is preserved');
        assert.strictEqual(handedOff[0].blockNum, 2100, 'the block number is threaded');
        assert.strictEqual(handedOff[0].historyId, 'h-econ', 'the history id is threaded');
        assert.strictEqual(handedOff[0].type, ORDER_TYPES.BUY, 'the side comes from the paid asset, not the slot');
        assert.strictEqual(handedOff[0].price, 2, 'the price is the execution price, not the resting slot price');
        // Same handoff into the counter writer: one chain-keyed debt, at the
        // traded side/price, with no slot-keyed duplicate from the orphan path.
        await new StrategyEngine(mgr).processFillsOnly(handedOff);
        const entry: any = [...mgr._counterDebt.values()][0];
        assert.strictEqual(mgr._counterDebt.size, 1, 'one debt for the fill');
        assert.ok(entry.fillKey.startsWith('1.7.778:2100:'), 'the debt uses chain fill identity');
        assert.strictEqual(entry.fillSide, ORDER_TYPES.BUY, 'the debt records the traded side');
    });

    await run('Q-11 a missing poll id keeps its context slot so later ids do not shift', async () => {
        const mgr = makeManager();
        mgr._counterDebt.set('key-a', {
            fillKey: 'key-a', fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-30',
            counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-6', at: 1, attempts: 0,
        });
        mgr._counterDebt.set('key-b', {
            fillKey: 'key-b', fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-31',
            counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-7', at: 2, attempts: 0,
        });
        const ctxA = { kind: 'create', orderId: '1.7.900', order: { id: 'slot-6', orderId: '1.7.900', metadata: { counterForFillKey: 'key-a' } } };
        const ctxB = { kind: 'create', orderId: '1.7.902', order: { id: 'slot-7', orderId: '1.7.902', metadata: { counterForFillKey: 'key-b' } } };
        const bot: any = {
            accountId: '1.2.345',
            manager: {
                orders: mgr.orders, _counterDebt: mgr._counterDebt, _metrics: mgr._metrics,
                logger: mgr.logger, syncFromOpenOrders: async () => {},
            },
        };
        const chainOrders: any = {
            batchReadOrders: async (ids: string[]) => new Map(ids.map((id) => [id, { id }])),
        };
        const adopted = await adoptPlacedBatchFromChain(bot, chainOrders, '[COUNTER-QUOTA] test', {
            placedContexts: [ctxA, ctxB],
            // ctxA matched no usable chain id; its empty slot must not let
            // ctxB's id shift left and wrongly settle ctxA's debt.
            polledCreateIds: ['', '1.7.902'],
            polledConfirmedContexts: [ctxA, ctxB],
        });
        assert.strictEqual(adopted, true);
        assert.strictEqual(mgr._counterDebt.has('key-a'), true, 'the id-less context stays owed');
        assert.strictEqual(mgr._counterDebt.has('key-b'), false, 'the aligned id settles its own debt');
        assert.strictEqual(mgr._metrics.counterOrdersPlacedCount, 1);
    });

    await run('Q-14 bootstrap handoff marks earlier same-order fills as partial', async () => {
        const mgr = makeManager();
        const slot: any = mgr.orders.get('slot-30');
        slot.orderId = '1.7.900';
        const mkFill = (id: string, blockNum: number) => ({
            op: [FILL_PROCESSING.OPERATION_TYPE, { order_id: '1.7.900', is_maker: true }],
            id, block_num: blockNum,
        });
        let handedOff: any[] = [];
        const bot: any = {
            _shuttingDown: false,
            _incomingFillQueue: [mkFill('h-901', 3000), mkFill('h-902', 3001)],
            accountId: '1.2.345',
            manager: {
                orders: mgr.orders, _counterDebt: mgr._counterDebt, _metrics: mgr._metrics,
                logger: mgr.logger, lockOrders: () => {}, unlockOrders: () => {},
            },
            _isNewFillKey: () => true,
            _applyReplaySafeTrackedFillAccounting: async () => ({ status: 'applied' }),
            _flushProcessedFillPersistence: async () => {},
            _log: () => {}, _warn: () => {},
            _metrics: { fillsProcessed: 0, fillProcessingTimeMs: 0 },
            _processFillsWithBatching: async (orders: any[]) => { handedOff = orders; return { aborted: false }; },
        };
        await processFillsWithBootstrapMode(bot, {} as any);

        assert.strictEqual(handedOff.length, 2, 'both fills reach the standard pipeline');
        assert.strictEqual(handedOff[0].isPartial, true, 'the earlier same-order fill is a residual');
        assert.strictEqual(handedOff[1].isPartial, false, 'the last same-order fill can be full');
        await new StrategyEngine(mgr).processFillsOnly(handedOff);
        assert.strictEqual(mgr._counterDebt.size, 1, 'only the full fill owes a counter');
    });

    await run('Q-15 degraded debt key never uses the grid slot id', () => {
        const mgr = makeManager();
        recordCounterDebt(mgr, {
            id: 'slot-30', type: ORDER_TYPES.SELL, price: 123.45,
            // No chain triple: the fallback must stay chain-derived, never
            // slot-derived (a regeneration reuses slot ids).
        });
        assert.strictEqual(mgr._counterDebt.size, 1);
        const key = [...mgr._counterDebt.keys()][0] as string;
        assert.ok(key.startsWith('degraded|'), 'degraded key is flagged, not slot-keyed');
        assert.ok(!key.includes('slot-30'), `degraded key must not contain the slot id: ${key}`);
    });

    await run('Q-16 sole residual fill uses fill-size evidence, not batch order', async () => {
        const mgr = makeManager();
        const slot: any = mgr.orders.get('slot-30');
        slot.orderId = '1.7.903';
        slot.size = 100000;
        // A lone fill cannot be recognised by batch order. It pays only part
        // of the resting size, so it left a tradeable remainder on chain.
        const fill = {
            op: [FILL_PROCESSING.OPERATION_TYPE, {
                order_id: '1.7.903', is_maker: true,
                pays: { asset_id: '1.3.0', amount: 40000000 },
                receives: { asset_id: '1.3.1', amount: 40000000 },
            }],
            id: 'h-residual', block_num: 2200,
        };
        let handedOff: any[] = [];
        const bot: any = {
            _shuttingDown: false,
            _incomingFillQueue: [fill],
            accountId: '1.2.345',
            manager: {
                orders: mgr.orders, assets: mgr.assets,
                _counterDebt: mgr._counterDebt, _metrics: mgr._metrics,
                logger: mgr.logger, lockOrders: () => {}, unlockOrders: () => {},
            },
            _isNewFillKey: () => true,
            _applyReplaySafeTrackedFillAccounting: async () => ({ status: 'applied' }),
            _flushProcessedFillPersistence: async () => {},
            _log: () => {}, _warn: () => {},
            _metrics: { fillsProcessed: 0, fillProcessingTimeMs: 0 },
            _processFillsWithBatching: async (orders: any[]) => { handedOff = orders; return { aborted: false }; },
        };
        await processFillsWithBootstrapMode(bot, {} as any);

        assert.strictEqual(handedOff.length, 1, 'the fill reaches the standard pipeline');
        assert.strictEqual(handedOff[0].isPartial, true, 'fill-size evidence marks a sole residual');
        await new StrategyEngine(mgr).processFillsOnly(handedOff);
        assert.strictEqual(mgr._counterDebt.size, 0, 'a residual fill owes no counter');
    });

    await run('Q-17 a fill seen by both fill writers shares ONE debt', () => {
        // Open-orders sync sees the order disappear without a chain fill event
        // (degraded key); the history writer carries the full chain triple.
        const degradedFirst = makeManager();
        assert.strictEqual(recordCounterDebt(degradedFirst, fullFill(33, {
            historyId: undefined,
        })), true, 'the open-orders writer records a degraded debt');
        const degradedKey = String([...degradedFirst._counterDebt.keys()][0]);
        assert.ok(degradedKey.startsWith('degraded|'));
        assert.strictEqual(recordCounterDebt(degradedFirst, fullFill(33)), false,
            'the chain-keyed delivery upgrades, rather than mints, the obligation');
        assert.strictEqual(degradedFirst._counterDebt.size, 1, 'no second debt is minted');
        assert.strictEqual([...degradedFirst._counterDebt.keys()][0], degradedKey,
            'the Map key stays stable so a stamp written into a plan still settles');
        assert.ok((degradedFirst._counterDebt.get(degradedKey).aliases || []).includes(
            fillKeyOf({ orderId: '1.7.1033', blockNum: 2033, historyId: 'h-33' })),
            'the surviving debt aliases the history writer chain key');

        const chainFirst = makeManager();
        recordCounterDebt(chainFirst, fullFill(34));
        assert.strictEqual(recordCounterDebt(chainFirst, fullFill(34, {
            historyId: undefined, price: price(34) + 0.01,
        })), false, 'a degraded re-delivery does not mint a second (price-unstable) debt');
        assert.strictEqual(chainFirst._counterDebt.size, 1);
    });

    await run('Q-18 a previously selected unsettled debt stays evictable', async () => {
        const mgr = makeManager();
        const strategy = new StrategyEngine(mgr);
        // Simulate debts selected by many past cycles with no confirmation:
        // every entry carries selectedInCycle=true from its own plan.
        for (let i = 0; i < 500; i++) {
            mgr._counterDebt.set(`key-${i}`, {
                fillKey: `key-${i}`, fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-30',
                counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-26',
                at: 1_000 + i, attempts: 0, selectedInCycle: true,
            });
        }
        await plan(mgr, strategy);
        const selected = [...mgr._counterDebt.values()].filter((e: any) => e.selectedInCycle === true);
        assert.strictEqual(selected.length, GAP + 1,
            'the new plan re-marks only its own selections, clearing stale flags');
        // Selection clears defer reasons; worst case for reason-based eviction.
        for (const e of mgr._counterDebt.values()) (e as any).lastDeferReason = undefined;
        assert.strictEqual(recordCounterDebt(mgr, fullFill(35)), true, 'a new fill still mints a debt');
        assert.strictEqual(mgr._counterDebt.size, 500, 'the cap evicts a stale selected debt');
        assert.ok(mgr._counterDebt.has('key-0'), 'still-in-flight debts of this plan survive');
        assert.strictEqual(mgr._counterDebt.has('key-5'), false,
            'the oldest no-longer-selected debt is evicted');
    });

    await run('Q-19 a bootstrap orphan keeps the residual verdict of an earlier drain', async () => {
        const mgr = makeManager();
        const fill = {
            op: [FILL_PROCESSING.OPERATION_TYPE, {
                // No chain order id: isUnknownFillOrderAdoptable returns false
                // before touching the chain-orders module, so this test stays
                // offline while still driving the shared orphan writer.
                order_id: '', is_maker: true,
                pays: { asset_id: '1.3.1', amount: 1_000_000 },
                receives: { asset_id: '1.3.0', amount: 100_000_000 },
            }],
            id: 'h-bootstrap-orphan', block_num: 2400,
            // Stamped by the live drain before the fill was totals-parked.
            isPartial: true,
        };
        let handedOff: any[] = [];
        const bot: any = {
            _shuttingDown: false,
            _incomingFillQueue: [fill],
            accountId: '1.2.345',
            manager: {
                orders: mgr.orders, assets: mgr.assets,
                _counterDebt: mgr._counterDebt, _metrics: mgr._metrics,
                logger: mgr.logger, lockOrders: () => {}, unlockOrders: () => {},
            },
            _isNewFillKey: () => true,
            _buildOrphanFillFallbackKey: () => 'orphan-fallback',
            _applyReplaySafeOrphanFillAccounting: async () => ({ status: 'applied' }),
            _applyReplaySafeTrackedFillAccounting: async () => ({ status: 'applied' }),
            _flushProcessedFillPersistence: async () => {},
            _log: () => {}, _warn: () => {},
            _metrics: { fillsProcessed: 0, fillProcessingTimeMs: 0 },
            _processFillsWithBatching: async (orders: any[]) => { handedOff = orders; return { aborted: false }; },
        };
        await processFillsWithBootstrapMode(bot, {} as any);
        assert.strictEqual(mgr._counterDebt.size, 0,
            'the orphan writer forwards the stamped verdict; a residual owes no counter');
    });

    await run('Q-20 every deferred handoff preserves the prior residual verdict', () => {
        const fs = require('fs');
        const path = require('path');
        // Tests execute from dist/tests; source lives two levels up.
        const srcRoot = path.join(__dirname, '..', '..', 'modules');
        const fillSrc = fs.readFileSync(path.join(srcRoot, 'dexbot_fill_runtime.ts'), 'utf8');
        const startupSrc = fs.readFileSync(path.join(srcRoot, 'dexbot_startup_runtime.ts'), 'utf8');
        assert.ok(/context: 'BOOTSTRAP', label: 'BOOTSTRAP',[\s\S]{0,900}?isPartial: partialIdx\.has\(i\) \|\| fill\.isPartial === true/.test(fillSrc),
            'bootstrap orphan sweep preserves a stamped verdict');
        assert.ok(/context: 'POST-RESET',[\s\S]{0,900}?isPartial: partialIdx\.has\(i\) \|\| fill\.isPartial === true/.test(startupSrc),
            'post-reset orphan sweep preserves a stamped verdict');
        assert.ok(/isPartial: partialIdx\.has\(i\)\s*\|\| fill\.isPartial === true\s*\|\| \(sole/.test(fillSrc),
            'bootstrap tracked handoff preserves a stamped verdict');
        assert.ok(/isPartial: partialIdx\.has\(i\)\s*\|\| fill\.isPartial === true\s*\|\| \(orderCounts/.test(startupSrc),
            'post-reset tracked handoff preserves a stamped verdict');
    });

    await run('Q-21 an EMPTY poll list does not suppress every debt settlement', async () => {
        const mgr = makeManager();
        mgr._counterDebt.set('key-a', {
            fillKey: 'key-a', fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-31',
            counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-6', at: 1, attempts: 0,
        });
        mgr._counterDebt.set('key-b', {
            fillKey: 'key-b', fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-31',
            counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-7', at: 2, attempts: 0,
        });
        const ctxA = { kind: 'create', orderId: '1.7.901', order: { id: 'slot-6', orderId: '1.7.901', metadata: { counterForFillKey: 'key-a' } } };
        const ctxB = { kind: 'create', orderId: '1.7.902', order: { id: 'slot-7', orderId: '1.7.902', metadata: { counterForFillKey: 'key-b' } } };
        const bot: any = {
            accountId: '1.2.345',
            manager: {
                orders: mgr.orders, _counterDebt: mgr._counterDebt, _metrics: mgr._metrics,
                logger: mgr.logger, syncFromOpenOrders: async () => {},
            },
        };
        const chainOrders: any = {
            batchReadOrders: async (ids: string[]) => new Map(ids.map((id) => [id, { id }])),
        };
        const adopted = await adoptPlacedBatchFromChain(bot, chainOrders, '[COUNTER-QUOTA] test', {
            placedContexts: [ctxA, ctxB],
            polledCreateIds: ['1.7.901', '1.7.902'],
            // An empty confirmation list must NOT be treated as an authority
            // that suppresses all settlement.
            polledConfirmedContexts: [],
        });
        assert.strictEqual(adopted, true);
        assert.strictEqual(mgr._counterDebt.size, 0, 'both debts settle via create-order alignment');
    });

    await run('Q-22 two distinct chain-keyed full fills of one order stay separate', () => {
        const mgr = makeManager();
        assert.strictEqual(recordCounterDebt(mgr, fullFill(36, {
            orderId: '1.7.1036', block_num: 2000, historyId: 'h-36a',
        })), true);
        assert.strictEqual(recordCounterDebt(mgr, fullFill(36, {
            orderId: '1.7.1036', block_num: 2001, historyId: 'h-36b',
        })), true, 'a later dust-residual fill is a distinct obligation');
        assert.strictEqual(mgr._counterDebt.size, 2, 'order-level dedupe must not merge chain keys');
    });

    await run('Q-23 two degraded fills of one order at different blocks stay separate', () => {
        const mgr = makeManager();
        assert.strictEqual(recordCounterDebt(mgr, fullFill(40, {
            historyId: undefined, block_num: 2040,
        })), true, 'the first trade is owed');
        assert.strictEqual(recordCounterDebt(mgr, fullFill(40, {
            historyId: undefined, block_num: 2041, price: price(40) + 0.01,
        })), true, 'a LATER fill of the same order is a distinct obligation');
        assert.strictEqual(mgr._counterDebt.size, 2,
            'joining on the order alone would silently drop the second counter');
    });

    await run('Q-24 a chain fill of a distinct later trade is not merged into a degraded debt', () => {
        const mgr = makeManager();
        recordCounterDebt(mgr, fullFill(41, { historyId: undefined, block_num: 2041 }));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(41, {
            block_num: 2042, historyId: 'h-41b',
        })), true, 'a different block is a different fill, even for one order');
        assert.strictEqual(mgr._counterDebt.size, 2);
    });

    await run('Q-25 an upgraded debt keeps its stable key and settles via the chain-key alias', () => {
        const mgr = makeManager();
        recordCounterDebt(mgr, fullFill(42, { historyId: undefined, block_num: 2042 }));
        const degradedKey = String([...mgr._counterDebt.keys()][0]);
        const chainKey = fillKeyOf({ orderId: '1.7.1042', blockNum: 2042, historyId: 'h-42' });
        assert.strictEqual(recordCounterDebt(mgr, fullFill(42)), false, 'same trade, one debt');
        assert.strictEqual([...mgr._counterDebt.keys()][0], degradedKey,
            'the Map key does not migrate after a plan may have stamped it');
        assert.strictEqual(findCounterDebtKeyByStamp(mgr._counterDebt, chainKey), degradedKey,
            'a stamp carrying the history-writer key still resolves to the live debt');
        assert.strictEqual(findCounterDebtKeyByStamp(mgr._counterDebt, degradedKey), degradedKey);
    });

    await run('Q-26 an in-flight stamp keeps eviction protection across one intervening plan', async () => {
        const mgr = makeManager();
        const strategy = new StrategyEngine(mgr);
        mgr._counterPlanSeq = 1;
        for (let i = 0; i < 8; i++) {
            mgr._counterDebt.set(`key-${i}`, {
                fillKey: `key-${i}`, fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-30',
                counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-8',
                at: 1_000 + i, attempts: 0,
                // keys 0..6 were stamped by the preceding plan; key-7 is a stale stamp.
                selectedInCycle: true, selectedPlanSeq: i < 7 ? 1 : 0,
            });
        }
        await plan(mgr, strategy);
        assert.strictEqual(mgr._counterDebt.get('key-5').selectedInCycle, true,
            'an unconfirmed CREATE from the preceding plan stays protected');
        assert.strictEqual(mgr._counterDebt.get('key-6').selectedInCycle, true);
        assert.strictEqual(mgr._counterDebt.get('key-7').selectedInCycle, false,
            'a stale stamp is still cleared and stays evictable');
        assert.strictEqual(mgr._counterDebt.get('key-0').selectedPlanSeq, 2,
            'debts selected by the new plan carry its sequence');
    });

    await run('Q-27 the batch residual verdict is computed over processable fills only', () => {
        const fillA = {
            op: [FILL_PROCESSING.OPERATION_TYPE, {
                order_id: '1.7.777', is_maker: true,
                pays: { asset_id: '1.3.1', amount: 1_000 },
                receives: { asset_id: '1.3.0', amount: 100 },
            }],
            id: 'h-real', block_num: 2400,
        };
        const artifact = {
            op: [FILL_PROCESSING.OPERATION_TYPE, { order_id: '1.7.777', is_maker: true }],
            id: 'h-artifact', block_num: 2400,
        };
        const bot: any = {
            manager: { orders: new Map() },
            _staleCleanedOrderIds: new Map(),
            _staleCleanupRetentionMs: 0,
            _buildOrphanFillFallbackKey: (f: any) => `fallback|${f.id}`,
        };
        const chainOrders: any = { wasRecentlyOwnCancelled: (id: string) => id === '1.7.777' };
        const skipped = drainedBatchPartialIndexes([fillA, artifact] as any, bot, chainOrders, 'live');
        assert.strictEqual(skipped.has(0), false,
            'a skipped self-cancel artifact must not mark the real final fill residual');
        const kept = drainedBatchPartialIndexes([fillA, artifact] as any, bot, null, 'bootstrap');
        assert.strictEqual(kept.has(0), true,
            'control: without the artifact filter, batch order still marks the earlier fill');
    });

    await run('Q-28 a drained residual verdict survives the matched-fill writer', async () => {
        const mgr: any = {
            assets: {
                assetA: { id: '1.3.0', precision: 6 },
                assetB: { id: '1.3.1', precision: 6 },
            },
            logger: { log: () => {} },
        };
        const matched: any = {
            id: 'slot-30', orderId: '1.7.777', type: ORDER_TYPES.SELL,
            price: 100, size: 10, state: ORDER_STATES.ACTIVE,
        };
        const engine = new SyncEngine(mgr);
        const base = {
            matchedGridOrder: matched, orderType: ORDER_TYPES.SELL, precision: 6,
            filledAmount: 1, filledAmountInt: 1_000_000,
            currentSizeIntFromGrid: 10_000_000, rawForSaleInt: NaN,
            chainRefetched: false, chainConfirmsEmpty: true, effectiveRawForSale: NaN,
            blockNum: 2400, historyId: 'h-777', isMaker: true, fillPrice: 100,
        };
        const stamped = await engine._computeFillTransitionResult(mgr, { ...base, isPartial: true });
        assert.strictEqual(stamped.filledOrder.isPartial, true,
            'strategy receives the residual stamp even on a full grid transition');
        const plain = await engine._computeFillTransitionResult(mgr, base);
        assert.notStrictEqual(plain.filledOrder.isPartial, true,
            'an unstamped full fill is unchanged');
    });

    await run('Q-29 the adoption-deferral handoff parks the fill with its verdict', () => {
        const fs = require('fs');
        const path = require('path');
        const src = fs.readFileSync(path.join(__dirname, '..', '..', 'modules', 'dexbot_fill_runtime.ts'), 'utf8');
        assert.ok(/isUnknownFillOrderAdoptable\(bot, fillOp\)[\s\S]{0,1400}?parkFillsForTotalsRetry\(bot, opts\.chainOrders,[\s\S]{0,200}?isPartial: opts\.isPartial === true/.test(src),
            'a deferred adoption hands the stamped fill to the bounded retry, not nowhere');
        for (const label of ['BOOTSTRAP', 'ORPHAN-FILL']) {
            assert.ok(new RegExp(`label: '${label}'[\\s\\S]{0,400}?chainOrders`).test(src),
                `${label} supplies the chain seam for the retry`);
        }
    });

    await run('Q-30 two fills of one order in one block keep two obligations', () => {
        const mgr = makeManager();
        recordCounterDebt(mgr, fullFill(43, { historyId: undefined, block_num: 2043 }));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(43, {
            block_num: 2043, historyId: 'h-43a',
        })), false, 'the first chain fill upgrades the degraded debt');
        assert.strictEqual(recordCounterDebt(mgr, fullFill(43, {
            block_num: 2043, historyId: 'h-43b',
        })), true, 'a second fill in the SAME block is a distinct obligation');
        assert.strictEqual(mgr._counterDebt.size, 2, 'the second counter is not collapsed into the first');
        assert.strictEqual(recordCounterDebt(mgr, fullFill(43, {
            block_num: 2043, historyId: 'h-43a',
        })), false, 're-delivery of the first fill does not mint a third debt');
        assert.strictEqual(mgr._counterDebt.size, 2);
    });

    await run('Q-32 two degraded writers of one blockless trade share one debt', () => {
        const mgr = makeManager();
        assert.strictEqual(recordCounterDebt(mgr, fullFill(44, {
            historyId: undefined, block_num: undefined, price: 1267.00,
        })), true, 'the first degraded writer records the obligation');
        assert.strictEqual(recordCounterDebt(mgr, fullFill(44, {
            historyId: undefined, block_num: undefined, price: 1267.00,
        })), false, 'the same trade spelling does not mint a second debt');
        assert.strictEqual(mgr._counterDebt.size, 1, 'one trade owes one counter');
    });

    await run('Q-33 without a shared block, a chain writer never merges a degraded debt', () => {
        const mgr = makeManager();
        recordCounterDebt(mgr, fullFill(45, {
            historyId: undefined, block_num: undefined, price: 1267.00,
        }));
        const degradedKey = String([...mgr._counterDebt.keys()][0]);
        const chainKey = fillKeyOf({ orderId: '1.7.1045', blockNum: 2045, historyId: 'h-45' });
        // Either ordering can be a distinct fill of this order, so identity is
        // unprovable. A duplicate counter is the conservative side; merging
        // would lose the second fill's counter entirely.
        assert.strictEqual(recordCounterDebt(mgr, fullFill(45, {
            block_num: 2045, historyId: 'h-45', price: 1345.73,
        })), true, 'no block is shared, so this is a separate obligation');
        assert.strictEqual(mgr._counterDebt.size, 2);
        assert.strictEqual(findCounterDebtKeyByStamp(mgr._counterDebt, degradedKey), degradedKey,
            'the degraded debt keeps its own identity instead of being aliased away');
        assert.strictEqual(findCounterDebtKeyByStamp(mgr._counterDebt, chainKey), chainKey,
            'the chain stamp settles only its own debt');
    });

    await run('Q-34 a late blockless writer does not steal an earlier fill\'s debt', () => {
        const mgr = makeManager();
        recordCounterDebt(mgr, fullFill(46, { block_num: 2049, historyId: 'h-46a' }));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(46, {
            historyId: undefined, block_num: undefined, price: 1267.00,
        })), true, 'a later fill seen without a block still owes its own counter');
        assert.strictEqual(mgr._counterDebt.size, 2,
            'joining on the order alone would lose the second fill\'s counter');
    });

    await run('Q-35 a blockless writer with several same-order debts mints a new debt', () => {
        const mgr = makeManager();
        recordCounterDebt(mgr, fullFill(47, { historyId: undefined, block_num: 2049 }));
        recordCounterDebt(mgr, fullFill(47, { historyId: undefined, block_num: 2050 }));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(47, {
            historyId: undefined, block_num: undefined, price: 1267.00,
        })), true, 'identity is ambiguous, so prefer a duplicate counter over a lost one');
        assert.strictEqual(mgr._counterDebt.size, 3);
    });

    await run('Q-36 a chain writer never merges a blockless-plus-blockful mix', () => {
        const mgr = makeManager();
        recordCounterDebt(mgr, fullFill(48, { historyId: undefined, block_num: 2049 }));
        recordCounterDebt(mgr, fullFill(48, {
            historyId: undefined, block_num: undefined, price: 1267.00,
        }));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(48, {
            block_num: 2050, historyId: 'h-48', price: 1345.73,
        })), true, 'the chain fill is a distinct obligation');
        assert.strictEqual(mgr._counterDebt.size, 3);
    });

    await run('Q-40 the cap evicts a stale selected debt when plans stop running', () => {
        const mgr = makeManager();
        for (let i = 0; i < 501; i++) {
            recordCounterDebt(mgr, fullFill(1000 + i, { id: `slot-${i % 60}` }));
        }
        assert.ok(mgr._counterDebt.size <= 500, 'normal eviction still applies');
        mgr._counterPlanSeq = 10;
        for (const entry of mgr._counterDebt.values()) {
            (entry as any).selectedInCycle = true;
            (entry as any).selectedPlanSeq = 9;
            (entry as any).at = Date.now();
            (entry as any).selectedAt = Date.now();
        }
        const oldestKey = mgr._counterDebt.keys().next().value as string;
        (mgr._counterDebt.get(oldestKey) as any).selectedAt = Date.now() - (30 * 60 * 1000) - 1;
        // Normal eviction already trimmed the ledger to exactly 500. A single
        // all-selected overshoot is tolerated; two more put it past the
        // backstop threshold so the stale stamp becomes evictable.
        for (const suffix of ['extra-a', 'extra-b']) {
            mgr._counterDebt.set(suffix, { ...mgr._counterDebt.get(oldestKey), fillKey: suffix, selectedInCycle: true });
        }
        evictCounterDebtsBeyondCap(mgr);
        assert.strictEqual(mgr._counterDebt.has(oldestKey), false,
            'a minute-old stamp cannot still be broadcasting, so the stale debt must be evictable');
        assert.ok(mgr._counterDebt.size <= 501);
    });

    await run('Q-39 an unbooked orphan does not mint a counter obligation', () => {
        const mgr = makeManager();
        (mgr.orders.get('slot-30') as any).orderId = '1.7.1234';
        const input = {
            orderId: '1.7.1234',
            paysAssetId: mgr.assets.assetA.id, paysAmountRaw: 1_000_000,
            receivesAssetId: mgr.assets.assetB.id, receivesAmountRaw: 2_000_000,
        };
        attributeUnmatchedFillToGrid(mgr, { ...input, bookCounterDebt: false });
        assert.strictEqual(mgr._counterDebt.size, 0,
            'an error/missing-key orphan has no booked credit, so it owes no counter');
        attributeUnmatchedFillToGrid(mgr, input);
        assert.strictEqual(mgr._counterDebt.size, 1,
            'control: a booked attribution still mints one obligation');
    });

    await run('Q-38 a totals-deferred fill survives park overflow', () => {
        const { NATIVE_CLIENT } = require('../modules/constants');
        const cap = Number(NATIVE_CLIENT.SUBSCRIPTIONS.MAX_INCOMING_FILL_QUEUE) || 1000;
        const logs: string[] = [];
        const bot: any = {
            _fillTotalsParkedFills: Array.from({ length: cap }, (_, i) => ({ id: `old-${i}`, op: [4, { order_id: `1.7.${i}` }] })),
            _fillTotalsRetryTimer: {}, // suppress the retry timer; this test only checks the cap
            _fillTotalsRetryAttempt: 0,
            manager: { logger: { log: (msg: string) => logs.push(String(msg)) } },
        };
        const fresh = { id: 'fresh', op: [4, { order_id: '1.7.9999' }] };
        parkFillsForTotalsRetry(bot, null, [fresh], { preserveOnOverflow: true });
        assert.strictEqual(bot._fillTotalsParkedFills.includes(fresh), true,
            'a fill with no credit and a released key must not be dropped at cap overflow');
        assert.strictEqual(bot._fillTotalsParkedFills.length, cap + 1);
        assert.ok(logs.some((m) => m.includes('keeping 1 unattributed fill')));
    });

    await run('Q-37 two degraded same-block fills keep two obligations', () => {
        const mgr = makeManager();
        const base = { historyId: undefined, block_num: 2050, orderId: '1.7.1049' };
        assert.strictEqual(recordCounterDebt(mgr, fullFill(49, { ...base, price: 100 })), true);
        assert.strictEqual(recordCounterDebt(mgr, fullFill(49, {
            ...base, price: 101, id: 'slot-50',
        })), true, 'different prices in the same block are distinct fills even without history ids');
        assert.strictEqual(mgr._counterDebt.size, 2,
            'joining onto another degraded debt would silently lose the second counter');
        assert.strictEqual(recordCounterDebt(mgr, fullFill(49, {
            ...base, price: 100, historyId: 'h-49a',
        })), false, 'the chain spelling upgrades only the matching degraded debt');
        assert.strictEqual(mgr._counterDebt.size, 2,
            'the upgrade must not delete the other fill\'s debt');
        assert.ok(findCounterDebtKeyByStamp(mgr._counterDebt, '1.7.1049:2050:h-49a'));
        assert.ok(findCounterDebtKeyByStamp(mgr._counterDebt, 'degraded|1.7.1049|2050|101'));
    });

    await run('Q-41 a chain writer cannot claim a differently priced degraded debt', () => {
        const mgr = makeManager();
        const base = { historyId: undefined, block_num: 2051, orderId: '1.7.1050' };
        recordCounterDebt(mgr, fullFill(60, { ...base, price: 100 }));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(60, {
            ...base, price: 101, historyId: 'h-60',
        })), true, 'one degraded candidate is not proof that a different-priced fill is the same trade');
        assert.strictEqual(mgr._counterDebt.size, 2);
    });

    await run('Q-42 a degraded writer cannot claim a differently priced chain debt', () => {
        const mgr = makeManager();
        const base = { block_num: 2052, orderId: '1.7.1051', historyId: 'h-61', price: 100 };
        recordCounterDebt(mgr, fullFill(61, base));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(61, {
            ...base, historyId: undefined, price: 101,
        })), true, 'chain-first ordering must also keep distinct same-block fills');
        assert.strictEqual(mgr._counterDebt.size, 2);
    });

    await run('Q-45 a current-plan stamp older than the broadcast TTL is evictable', () => {
        const mgr = makeManager();
        mgr._counterPlanSeq = 1;
        for (let i = 0; i < 502; i++) {
            mgr._counterDebt.set(`stale-${i}`, {
                fillKey: `stale-${i}`, fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-30',
                counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-8',
                at: Date.now(), attempts: 0, selectedInCycle: true,
                selectedPlanSeq: 1, selectedAt: Date.now() - (31 * 60 * 1000),
            } as any);
        }
        evictCounterDebtsBeyondCap(mgr);
        assert.ok(mgr._counterDebt.size <= 501,
            'a stopped plan cannot keep a two-hour-old stamp alive forever');
    });

    await run('Q-43 micro-priced same-block fills stay distinct', () => {
        const mgr = makeManager();
        const base = { historyId: undefined, block_num: 2060, orderId: '1.7.1060' };
        recordCounterDebt(mgr, fullFill(70, { ...base, price: 0.00001 }));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(70, {
            ...base, price: 0.00005, id: 'slot-71',
        })), true, 'a relative tolerance must not merge a 5x gap at micro prices');
        assert.strictEqual(mgr._counterDebt.size, 2);
    });

    await run('Q-44 a re-delivery preserves the authoritative price', () => {
        const mgr = makeManager();
        const base = { historyId: 'h-72', block_num: 2061, orderId: '1.7.1061', price: 100 };
        recordCounterDebt(mgr, fullFill(72, base));
        recordCounterDebt(mgr, fullFill(72, { ...base, price: 101 }));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(72, {
            ...base, historyId: undefined, price: 100,
        })), false, 'the degraded observer of the original trade still joins its debt');
        assert.strictEqual(mgr._counterDebt.size, 1);
    });

    await run('Q-49 the chain writer upgrades a blockless pass-1 debt of the same trade', () => {
        const mgr = makeManager();
        const base = { historyId: undefined, orderId: '1.7.1080', price: 100 };
        assert.strictEqual(recordCounterDebt(mgr, fullFill(80, { ...base, block_num: undefined })), true);
        assert.strictEqual(recordCounterDebt(mgr, fullFill(80, {
            ...base, block_num: 2080, historyId: 'h-80',
        })), false, 'the history spelling must upgrade the blockless entry, not mint a second debt');
        assert.strictEqual(mgr._counterDebt.size, 1);
        assert.ok(findCounterDebtKeyByStamp(mgr._counterDebt, '1.7.1080:2080:h-80'),
            'stamps written with either spelling must settle the one obligation');
    });

    await run('Q-50 a spent blockless entry does not absorb a distinct chain fill', () => {
        const mgr = makeManager();
        const base = { historyId: undefined, orderId: '1.7.1081', price: 100 };
        recordCounterDebt(mgr, fullFill(81, { ...base, block_num: undefined }));
        recordCounterDebt(mgr, fullFill(81, { ...base, block_num: 2081, historyId: 'h-81a' }));
        assert.strictEqual(mgr._counterDebt.size, 1, 'control: the first chain fill upgraded the pass-1 debt');
        assert.strictEqual(recordCounterDebt(mgr, fullFill(81, {
            ...base, block_num: 2082, historyId: 'h-81b',
        })), true, 'a second block is a distinct fill and must mint its own counter');
        assert.strictEqual(mgr._counterDebt.size, 2);
    });

    await run('Q-51 a blockless entry with a different price is not upgraded', () => {
        const mgr = makeManager();
        const base = { historyId: undefined, orderId: '1.7.1082' };
        recordCounterDebt(mgr, fullFill(82, { ...base, block_num: undefined, price: 100 }));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(82, {
            ...base, block_num: 2082, historyId: 'h-82', price: 101,
        })), true, 'a different price is not proof that the blockless fill is this trade');
        assert.strictEqual(mgr._counterDebt.size, 2);
    });

    await run('Q-46 an unpriced degraded writer cannot claim a priced chain debt', () => {
        const mgr = makeManager();
        const base = { block_num: 2070, orderId: '1.7.1070', historyId: 'h-70', price: 100 };
        recordCounterDebt(mgr, fullFill(70, base));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(70, {
            ...base, historyId: undefined, price: null,
        })), true, 'no price is no proof that the degraded fill is the same trade');
        assert.strictEqual(mgr._counterDebt.size, 2);
    });

    await run('Q-47 a chain writer cannot claim a degraded debt with no price', () => {
        const mgr = makeManager();
        const base = { historyId: undefined, block_num: 2071, orderId: '1.7.1071' };
        recordCounterDebt(mgr, fullFill(71, { ...base, price: null }));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(71, {
            ...base, price: 100, historyId: 'h-71',
        })), true, 'an unpriced degraded entry is not proof that the chain fill is the same trade');
        assert.strictEqual(mgr._counterDebt.size, 2);
    });

    await run('Q-48 a degraded writer cannot claim a chain debt with no price', () => {
        const mgr = makeManager();
        const base = { block_num: 2072, orderId: '1.7.1072', historyId: 'h-72' };
        recordCounterDebt(mgr, fullFill(72, { ...base, price: null }));
        assert.strictEqual(recordCounterDebt(mgr, fullFill(72, {
            ...base, historyId: undefined, price: 100,
        })), true, 'an unpriced chain entry is not proof that the degraded fill is the same trade');
        assert.strictEqual(mgr._counterDebt.size, 2);
    });

    await run('Q-31 cancel and skip decisions are single-sourced across the batch', () => {
        const fs = require('fs');
        const path = require('path');
        const root = path.join(__dirname, '..', '..', 'modules');
        const fillSrc = fs.readFileSync(path.join(root, 'dexbot_fill_runtime.ts'), 'utf8');
        const syncSrc = fs.readFileSync(path.join(root, 'order', 'sync_engine.ts'), 'utf8');
        assert.ok(/residualCancel = null;/.test(syncSrc) && /residualCancels: result\.isFull && result\.residualCancel/.test(syncSrc),
            'a fill reclassified as partial never cancels the order its slot still references');
        assert.ok(/const decisions = classifyDrainedFills\(allFills, bot, chainOrders, 'live'\)/.test(fillSrc)
            && /const decision = decisionByIndex\.get\(i\)/.test(fillSrc)
            && /decision\?\.selfCancelArtifact/.test(fillSrc),
            'the drain loop reuses the batch skip decision instead of re-asking a stateful predicate');
        assert.ok(/preserveOnOverflow: true/.test(fillSrc),
            'an adoption-deferred fill is never dropped by the parked-queue cap');
    });

    console.log(`\nONE-FILL-ONE-COUNTER: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
}

main().catch((err) => {
    console.error(err);
    process.exit(2);
});
