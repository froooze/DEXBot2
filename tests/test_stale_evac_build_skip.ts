/**
 * Build-loop regression: a stale gap-evacuation stamp must SKIP the UPDATE.
 *
 * The final-gate test covers the pre-broadcast check. This drives the real
 * `_updateOrdersOnChainBatchCOW` build loop so the stale-stamp branch is
 * exercised end-to-end: no update op may be built, and no batch may execute.
 */
const assert = require('assert');
const { esmMockEntry, defineEsmMockAbs } = require('./helpers/esm_mocks');

esmMockEntry();

function makeSwappableModule(defaults: Record<string, any>) {
    const overrides = new Map<string, any>();
    const resolved = (key: string) => (overrides.has(key) ? overrides.get(key) : defaults[key]);
    const target: Record<string, any> = {};
    for (const key of Object.keys(defaults)) {
        target[key] = typeof defaults[key] === 'function'
            ? (...args: any[]) => resolved(key)(...args)
            : defaults[key];
    }
    return new Proxy(target, {
        set(_t: any, prop: string | symbol, value: any) {
            const key = String(prop);
            if (target[key] === value) overrides.delete(key);
            else overrides.set(key, value);
            return true;
        },
    });
}

const { BroadcastUncertainError } = require('../modules/dexbot_credential_client');
const chainOrders = makeSwappableModule({
    BroadcastUncertainError,
    selectAccount: async () => {}, setPreferredAccount: async () => {},
    resolveAccountId: async () => null, resolveAccountName: async () => null,
    readOpenOrders: async () => [],
    readOpenOrdersWithMeta: async () => ({ orders: [], truncated: false }),
    readOpenOrdersWithMetaSafe: async () => ({ orders: [], truncated: false }),
    readOpenOrdersGuarded: async () => [],
    readSingleOrder: async () => null, batchReadOrders: async () => [],
    listenForFills: async () => () => {},
    updateOrder: async () => { throw new Error('updateOrder not configured'); },
    createOrder: async () => { throw new Error('createOrder not configured'); },
    cancelOrder: async () => { throw new Error('cancelOrder not configured'); },
    getOnChainAssetBalances: async () => ({}),
    getFillProcessingMode: async () => 'history',
    buildUpdateOrderOp: async () => { throw new Error('buildUpdateOrderOp not configured'); },
    buildCreateOrderOp: async () => { throw new Error('buildCreateOrderOp not configured'); },
    buildCancelOrderOp: async () => { throw new Error('buildCancelOrderOp not configured'); },
    buildLiquidityPoolExchangeOp: async () => { throw new Error('buildLiquidityPoolExchangeOp not configured'); },
    executeBatch: async () => { throw new Error('executeBatch not configured'); },
    findOverReducingUpdateOpError: async () => null,
    wasRecentlyOwnCancelled: () => false, recordOwnCancel: () => {},
    broadcastTxWithClassification: async () => ({})
});
defineEsmMockAbs(require.resolve('../modules/chain_orders'), [
    'selectAccount', 'setPreferredAccount', 'resolveAccountId', 'resolveAccountName',
    'readOpenOrders', 'readOpenOrdersWithMeta', 'readOpenOrdersWithMetaSafe', 'readOpenOrdersGuarded',
    'readSingleOrder', 'batchReadOrders', 'listenForFills', 'updateOrder', 'createOrder', 'cancelOrder',
    'getOnChainAssetBalances', 'getFillProcessingMode', 'buildUpdateOrderOp', 'buildCreateOrderOp',
    'buildCancelOrderOp', 'buildLiquidityPoolExchangeOp', 'executeBatch',
    'findOverReducingUpdateOpError', 'wasRecentlyOwnCancelled', 'recordOwnCancel',
    'BroadcastUncertainError', 'broadcastTxWithClassification'
], chainOrders);

const DEXBot = require('../modules/dexbot_class').default;
const { WorkingGrid } = require('../modules/order/working_grid');
const { buildGenesisFromPriceLevels } = require('../modules/order/utils/math');
const { ORDER_TYPES, ORDER_STATES, COW_ACTIONS, COW_ORIGINS } = require('../modules/constants');

async function testStaleEvacBuildSkip() {
    console.log('\n[EVAC-SKIP-BUILD] stale stamp is skipped before op-building...');
    const genesis = buildGenesisFromPriceLevels(100, 1, 4, Array.from({ length: 220 }, (_, i) => 100 + i));

    const logs: string[] = [];
    const manager: any = {
        _genesis: genesis,
        _gridVersion: 0,
        // Live geometry moved far above the plan stamp: source slot-100 is
        // no longer in the band and is already a valid SELL rail order.
        boundaryIdx: 80,
        _gapSlots: 4,
        assets: {
            assetA: { id: '1.3.0', precision: 8, symbol: 'BTS' },
            assetB: { id: '1.3.1', precision: 5, symbol: 'USD' }
        },
        orders: new Map([
            ['slot-100', { id: 'slot-100', type: ORDER_TYPES.SELL, state: ORDER_STATES.ACTIVE, price: 100, size: 10, orderId: '1.7.100' }],
            ['slot-104', { id: 'slot-104', type: ORDER_TYPES.SELL, state: ORDER_STATES.VIRTUAL, price: 104, size: 10, orderId: '' }]
        ]),
        config: { incrementPercent: 1 },
        _lastFilledPrice: 104,
        _lastFilledType: ORDER_TYPES.SELL,
        lastFillPivotSource: 'fill',
        _lastMarketFillPrice: null,
        _lastMarketFillType: null,
        _pendingBroadcasts: new Map(),
        logger: {
            log: (msg: any) => logs.push(String(msg)),
            logFundsStatus: () => {}
        },
        lockOrders: () => {}, unlockOrders: () => {},
        _setRebalanceState: () => {}, _resetRebalanceStateToDepth: () => {},
        startBroadcasting: () => {}, stopBroadcasting: () => {},
        pauseFundRecalc: () => {}, resumeFundRecalc: async () => {},
        _commitWorkingGrid: async () => true,
        persistGrid: async () => {}, _clearWorkingGridRef: () => {},
        getChainFundsSnapshot: () => ({ chainFreeSell: 1e9, chainFreeBuy: 1e9 }),
        accountant: { updateOptimisticFreeBalance: async () => {} },
        applyGridUpdateBatch: async () => {},
        synchronizeWithChain: async () => {}
    };

    const bot: any = {
        _currentCycleId: 42,
        dryRun: false,
        account: 'acct',
        privateKey: 'pk',
        config: { incrementPercent: 1 },
        _markGridActivity: () => {},
        _incomingFillQueue: [],
        _scheduleFillConsumerRestart: () => {},
        manager
    };
    bot._updateOrdersOnChainBatchCOW = DEXBot.prototype._updateOrdersOnChainBatchCOW;

    const workingGrid = new WorkingGrid(manager.orders, { baseVersion: 0 });
    const action = {
        type: COW_ACTIONS.UPDATE,
        id: 'slot-100',
        orderId: '1.7.100',
        newGridId: 'slot-104',
        newPrice: 104,
        newSize: 10,
        order: { id: 'slot-104', type: ORDER_TYPES.SELL, price: 104, size: 10 },
        origin: COW_ORIGINS.GAP_EVACUATION,
        evacBoundary: 99,
        evacGapSlots: 4
    };

    let built = 0;
    let executed = 0;
    const origBuild = chainOrders.buildUpdateOrderOp;
    const origExecute = chainOrders.executeBatch;
    chainOrders.buildUpdateOrderOp = async () => {
        built += 1;
        return {
            op: [2, { amount_to_sell: { amount: 1, asset_id: '1.3.0' } }],
            finalInts: { sellAmount: 1, receiveAmount: 1 }
        };
    };
    chainOrders.executeBatch = async () => {
        executed += 1;
        return { success: true, operation_results: [] };
    };

    try {
        await bot._updateOrdersOnChainBatchCOW({
            workingGrid,
            workingIndexes: workingGrid.getIndexes(),
            workingBoundary: 80,
            actions: [action]
        });
    } finally {
        chainOrders.buildUpdateOrderOp = origBuild;
        chainOrders.executeBatch = origExecute;
    }

    assert.strictEqual(built, 0, 'a stale evacuation must not build an update op');
    assert.strictEqual(executed, 0, 'a stale evacuation must not execute a batch');
    assert.ok(logs.some((l) => l.includes('stale gap-evacuation')),
        `the build loop must log the fail-closed skip; logs:\n${logs.join('\n')}`);
    console.log('✓ EVAC-SKIP-BUILD passed');
}

/**
 * Boundary-coherence incident replay: a batch planned
 * against boundary 12 (buys rotating into slots 11/12, sell evacuation
 * stamped at boundary 12) executes under committed boundary 10. The sell
 * evacuation is stale-skipped under live geometry, the rail gate refuses
 * planned boundary 12 (`placed_order_in_band` on the un-evacuated sell),
 * and the commit falls back to 10. The buy rotations — legal only under
 * 12 — must be dropped by the coherence sweep BEFORE broadcast instead of
 * stranding inside the committed band (11..14). The unrelated sell CREATE
 * at slot-31 is outside the band and must still ship.
 * Control: the same shapes under a coherent live boundary (evacuation
 * stamp valid live, boundary 10 commits) must ship untouched.
 */
async function testBoundaryCoherenceIncidentAndControl() {
    console.log('\n[COHERENCE] planned-boundary buys must not strand under the held boundary; coherent batch untouched...');
    const { ensureFeeCache } = require('./helpers/fee_cache_init');
    ensureFeeCache();

    const genesis = buildGenesisFromPriceLevels(100, 1, 4, Array.from({ length: 220 }, (_, i) => 100 + i));
    const priceOf = (idx: number) => 100 + idx;

    function makeFixture(active13 = true) {
        const logs: string[] = [];
        const orders = new Map<string, any>();
        for (let i = 0; i < 40; i++) {
            const type = i <= 10 ? ORDER_TYPES.BUY : (i <= 14 ? ORDER_TYPES.SPREAD : ORDER_TYPES.SELL);
            orders.set(`slot-${i}`, {
                id: `slot-${i}`, type, state: ORDER_STATES.VIRTUAL,
                price: priceOf(i), size: 0, orderId: ''
            });
        }
        orders.set('slot-8', { id: 'slot-8', type: ORDER_TYPES.BUY, state: ORDER_STATES.ACTIVE, price: priceOf(8), size: 10, orderId: '1.7.8' });
        orders.set('slot-9', { id: 'slot-9', type: ORDER_TYPES.BUY, state: ORDER_STATES.ACTIVE, price: priceOf(9), size: 10, orderId: '1.7.9' });
        // Incident shape keeps slot-13 virtual: an active sell there would
        // make the live rails conflict (maxBuy > minSell-gap-1) and the
        // forced-retreat allowance would (correctly, for that geometry)
        // let the stamped evacuation proceed.
        if (active13) {
            orders.set('slot-13', { id: 'slot-13', type: ORDER_TYPES.SELL, state: ORDER_STATES.ACTIVE, price: priceOf(13), size: 10, orderId: '1.7.13' });
        }
        orders.set('slot-30', { id: 'slot-30', type: ORDER_TYPES.SELL, state: ORDER_STATES.VIRTUAL, price: priceOf(30), size: 10, orderId: '' });
        orders.set('slot-15', { id: 'slot-15', type: ORDER_TYPES.SELL, state: ORDER_STATES.ACTIVE, price: priceOf(15), size: 10, orderId: '1.7.15' });
        const manager: any = {
            _genesis: genesis,
            _gridVersion: 0,
            boundaryIdx: 10,
            _gapSlots: 4,
            assets: {
                assetA: { id: '1.3.0', precision: 8, symbol: 'BTS' },
                assetB: { id: '1.3.1', precision: 5, symbol: 'USD' }
            },
            orders,
            config: { incrementPercent: 1 },
            _lastFilledPrice: priceOf(15),
            _lastFilledType: ORDER_TYPES.SELL,
            lastFillPivotSource: 'fill',
            _lastMarketFillPrice: null,
            _lastMarketFillType: null,
            _pendingBroadcasts: new Map(),
            logger: {
                log: (msg: any) => logs.push(String(msg)),
                logFundsStatus: () => {}
            },
            lockOrders: () => {}, unlockOrders: () => {},
            _setRebalanceState: () => {}, _resetRebalanceStateToDepth: () => {},
            startBroadcasting: () => {}, stopBroadcasting: () => {},
            pauseFundRecalc: () => {}, resumeFundRecalc: async () => {},
            _commitWorkingGrid: async () => true,
            persistGrid: async () => {}, _clearWorkingGridRef: () => {},
            getChainFundsSnapshot: () => ({ chainFreeSell: 1e9, chainFreeBuy: 1e9 }),
            accountant: { updateOptimisticFreeBalance: async () => {} },
            applyGridUpdateBatch: async () => {},
            synchronizeWithChain: async () => {}
        };
        const bot: any = new DEXBot({
            botKey: 'test_coherence', dryRun: false, startPrice: priceOf(15),
            assetA: 'BTS', assetB: 'USD', incrementPercent: 1
        });
        bot.manager = manager;
        bot.account = 'acct';
        bot.privateKey = 'pk';
        bot._incomingFillQueue = [];
        return { bot, manager, logs };
    }

    const rotation = (src: number, dst: number, type: string, extra: Record<string, any> = {}) => ({
        type: COW_ACTIONS.UPDATE,
        id: `slot-${src}`,
        orderId: `1.7.${src}`,
        newGridId: `slot-${dst}`,
        newPrice: priceOf(dst),
        newSize: 10,
        order: { id: `slot-${dst}`, type, price: priceOf(dst), size: 10 },
        ...extra
    });
    const sellCreate31 = {
        type: COW_ACTIONS.CREATE,
        id: 'slot-31',
        order: { id: 'slot-31', type: ORDER_TYPES.SELL, price: priceOf(31), size: 10, state: ORDER_STATES.VIRTUAL, orderId: '' }
    };

    async function runBatch(actions: any[], workingBoundary: number, preApply: (wg: any) => void, active13 = true) {
        const { bot, manager, logs } = makeFixture(active13);
        const workingGrid = new WorkingGrid(manager.orders, { baseVersion: 0 });
        preApply(workingGrid);
        const executedOps: any[] = [];
        const origBuildUpdate = chainOrders.buildUpdateOrderOp;
        const origBuildCreate = chainOrders.buildCreateOrderOp;
        const origExecute = chainOrders.executeBatch;
        chainOrders.buildUpdateOrderOp = async () => ({
            op: [2, { amount_to_sell: { amount: 1, asset_id: '1.3.0' } }],
            finalInts: { sellAmount: 1, receiveAmount: 1 }
        });
        chainOrders.buildCreateOrderOp = async () => ({
            op: [1, { amount_to_sell: { amount: 1, asset_id: '1.3.0' } }],
            finalInts: { sellAmount: 1, receiveAmount: 1 }
        });
        chainOrders.executeBatch = async (_acct: any, _pk: any, ops: any[]) => {
            executedOps.push(...(ops || []));
            return { success: true, operation_results: [] };
        };
        try {
            const result = await bot._updateOrdersOnChainBatchCOW({
                workingGrid,
                workingIndexes: workingGrid.getIndexes(),
                workingBoundary,
                actions
            }, { pollIntervalMs: 0 });
            return { result, executedOps, workingGrid, logs };
        } finally {
            chainOrders.buildUpdateOrderOp = origBuildUpdate;
            chainOrders.buildCreateOrderOp = origBuildCreate;
            chainOrders.executeBatch = origExecute;
        }
    }

    // --- Incident shape: planned 12, live 10, sell evac stamped at 12. ---
    const incident = await runBatch([
        rotation(8, 11, ORDER_TYPES.BUY),
        rotation(9, 12, ORDER_TYPES.BUY),
        rotation(15, 30, ORDER_TYPES.SELL, {
            origin: COW_ORIGINS.GAP_EVACUATION, evacBoundary: 12, evacGapSlots: 4
        }),
        sellCreate31
    ], 12, (wg: any) => {
        // Pre-applied rotations, as performSafeRebalance leaves them.
        wg.set('slot-8', { id: 'slot-8', type: ORDER_TYPES.BUY, state: ORDER_STATES.VIRTUAL, price: priceOf(8), size: 0, orderId: '' });
        wg.set('slot-11', { id: 'slot-11', type: ORDER_TYPES.BUY, state: ORDER_STATES.ACTIVE, price: priceOf(11), size: 10, orderId: '1.7.8' });
        wg.set('slot-12', { id: 'slot-12', type: ORDER_TYPES.BUY, state: ORDER_STATES.ACTIVE, price: priceOf(12), size: 10, orderId: '1.7.9' });
        wg.set('slot-31', { id: 'slot-31', type: ORDER_TYPES.SELL, state: ORDER_STATES.VIRTUAL, price: priceOf(31), size: 10, orderId: '' });
    }, false);
    assert.strictEqual(incident.executedOps.length, 1,
        `only the out-of-band CREATE may broadcast; got ${incident.executedOps.length} op(s): ${JSON.stringify(incident.executedOps)}\nlogs:\n${incident.logs.join('\n')}`);
    assert.ok(incident.logs.some((l) => l.includes('keeping committed 10 over planned 12')),
        `rail gate must fall back to the committed boundary; logs:\n${incident.logs.join('\n')}`);
    assert.ok(incident.logs.some((l) => l.includes('Boundary coherence') && l.includes('slot-11')),
        `coherence sweep must name the dropped buy destination; logs:\n${incident.logs.join('\n')}`);
    assert.ok(incident.logs.some((l) => l.includes('Boundary coherence') && l.includes('slot-12')),
        'coherence sweep must drop both planned-boundary buys');
    const restoredSrc = incident.workingGrid.get('slot-8');
    assert.strictEqual(restoredSrc?.state, ORDER_STATES.ACTIVE, 'dropped rotation source slot-8 must be restored from master');
    assert.strictEqual(restoredSrc?.orderId, '1.7.8');
    const restoredDst = incident.workingGrid.get('slot-11');
    assert.ok(!restoredDst?.orderId, 'dropped rotation destination slot-11 must not keep the pre-applied orderId');

    // --- Control: coherent under live boundary 10 — everything ships. ---
    const control = await runBatch([
        rotation(8, 10, ORDER_TYPES.BUY),
        rotation(13, 30, ORDER_TYPES.SELL, {
            origin: COW_ORIGINS.GAP_EVACUATION, evacBoundary: 10, evacGapSlots: 4
        }),
        sellCreate31
    ], 10, (wg: any) => {
        wg.set('slot-31', { id: 'slot-31', type: ORDER_TYPES.SELL, state: ORDER_STATES.VIRTUAL, price: priceOf(31), size: 10, orderId: '' });
    });
    assert.strictEqual(control.executedOps.length, 3,
        `a coherent batch must ship all ops; got ${control.executedOps.length}`);
    assert.ok(!control.logs.some((l) => l.includes('Boundary coherence: dropped')),
        'coherence sweep must not drop ops from a coherent batch');

    console.log('✓ COHERENCE passed');
}

/**
 * Unit-level sweep mechanics: lockstep compaction, pending-entry removal for
 * a dropped CREATE, ctxIndex remap for kept THIS-batch entries, and the
 * absent-aware fail-open (unknown gap => no band to judge => keep).
 */
function testCoherenceSweepMechanics() {
    console.log('\n[COHERENCE-UNIT] compaction + pending remap + unknown-gap fail-open...');
    const { dropOpsLandingInCommittedBand } = require('../modules/dexbot_cow_runtime');
    const logs: string[] = [];
    const pending = new Map<string, any>([
        ['fp-drop', { slotId: 'slot-11', ctxIndex: 0, opIndex: 0 }],
        ['fp-keep', { slotId: 'slot-31', ctxIndex: 2, opIndex: 2 }]
    ]);
    const bot: any = { manager: { logger: { log: (m: any) => logs.push(String(m)) }, _pendingBroadcasts: pending } };
    const operations: any[] = [{ op: 'create11' }, { op: 'rot30' }, { op: 'create31' }];
    const opContexts: any[] = [
        { kind: 'create', id: 'slot-11', order: { id: 'slot-11', type: ORDER_TYPES.BUY, price: 111, size: 10 } },
        { kind: 'rotation', rotation: { oldOrder: { id: 'slot-15' }, newGridId: 'slot-30', type: ORDER_TYPES.SELL } },
        { kind: 'create', id: 'slot-31', order: { id: 'slot-31', type: ORDER_TYPES.SELL, price: 131, size: 10 } }
    ];
    const skippedCreateSlotIds = new Set<string>();
    const skippedUpdateSlotIds = new Set<string>();
    const batchPendingFps = new Set(['fp-drop', 'fp-keep']);
    const { dropped } = dropOpsLandingInCommittedBand(bot, operations, opContexts, {
        boundaryIdx: 10, gapSlots: 4, batchPendingFps, skippedCreateSlotIds, skippedUpdateSlotIds,
        skippedUpdateCountRef: { count: 0 }
    });
    assert.strictEqual(dropped.length, 1, 'only the in-band CREATE drops');
    assert.strictEqual(dropped[0].slotId, 'slot-11');
    assert.deepStrictEqual(operations.map((o: any) => o.op), ['rot30', 'create31'], 'ops compacted in lockstep');
    assert.strictEqual(opContexts.length, 2, 'contexts compacted in lockstep');
    assert.ok(!pending.has('fp-drop'), 'dropped CREATE pending entry removed');
    assert.strictEqual(pending.get('fp-keep').ctxIndex, 1, 'kept pending entry remapped to compacted position');
    assert.strictEqual(pending.get('fp-keep').opIndex, 1);
    assert.ok(skippedCreateSlotIds.has('slot-11'), 'dropped CREATE feeds the skipped-create set');

    // Unknown gap: no band to judge => fail open, arrays untouched.
    const ops2: any[] = [{ op: 'create11' }];
    const ctx2: any[] = [{ kind: 'create', id: 'slot-11', order: { id: 'slot-11', type: ORDER_TYPES.BUY, price: 111, size: 10 } }];
    const res2 = dropOpsLandingInCommittedBand(bot, ops2, ctx2, { boundaryIdx: 10, gapSlots: null });
    assert.strictEqual(res2.dropped.length, 0, 'unknown gap must fail open');
    assert.strictEqual(ops2.length, 1, 'fail-open leaves operations untouched');
    console.log('✓ COHERENCE-UNIT passed');
}

(async () => {
    await testStaleEvacBuildSkip();
    await testBoundaryCoherenceIncidentAndControl();
    testCoherenceSweepMechanics();
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
