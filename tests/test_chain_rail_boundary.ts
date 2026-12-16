/**
 * CHAIN-RAIL BOUNDARY: startup/rebuild reconcile clamps the boundary into
 * the range the resting chain orders allow BEFORE positional pairing
 * re-prices them onto desired slots picked from that boundary.
 *
 * Live incident (2026-12-16): a rebuild anchored its boundary ~64 slots
 * below the resting rails off a 1-raw-unit taker fill's execution price
 * (pivot 4532 against chain buys resting at 5765+). Phase-1 pairing is
 * positional — i-th unmatched chain order → i-th desired slot from the
 * boundary — so every buy was relocated by the anchor error (5765 ->
 * 4513), every sell relocation then crossed the live buys and was
 * refused by the startup cross-guard, and the book split between grid
 * geometry and chain reality at a ~4500 anchor with sells still at
 * 6025+. The resting chain rails are live money already placed: they
 * outrank any pivot-derived boundary. When the correction fires it also
 * clears the pivot (the picker’s last-fill skip would otherwise fall
 * through to the pre-correction levels and re-create the relocation);
 * the guard re-arms on the next real fill.
 */

const assert = require('assert');
const { deriveChainRailBoundary, reconcileGridOrders } = require('../modules/order/grid_reconcile');
const { ORDER_TYPES, ORDER_STATES } = require('../modules/constants');

let passed = 0;
let failed = 0;

function run(name: string, fn: () => void) {
    try {
        fn();
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failed++;
        console.error(`  ✗ ${name}`);
        console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    }
}

// 162-level ladder (price = 100 + idx), gap 4: resting buys top at idx 113,
// resting sells bottom at idx 130, so any consistent boundary sits in
// [113, 125]. The poisoned rebuild boundary was 61.
const LEVELS = Array.from({ length: 162 }, (_, i) => 100 + i);

function railManager(boundaryIdx: unknown, over: Record<string, any> = {}) {
    return {
        _genesis: { priceLevels: LEVELS },
        _gapSlots: 4,
        config: { incrementPercent: 1 },
        boundaryIdx,
        logger: { log: () => {} },
        ...over,
    } as any;
}

const railEntries = [
    ...[113, 112, 111, 110].map((idx) => ({ type: ORDER_TYPES.BUY, price: 100 + idx })),
    ...[130, 131, 132, 133].map((idx) => ({ type: ORDER_TYPES.SELL, price: 100 + idx })),
];

run('CHAIN-1 a boundary contradicting the resting rails is clamped into the rail range', () => {
    const fixed = deriveChainRailBoundary(railManager(61), railEntries);
    assert.ok(fixed, 'a correction must be derived');
    assert.strictEqual(fixed.topBuyIdx, 113);
    assert.strictEqual(fixed.botSellIdx, 130);
    assert.strictEqual(fixed.lo, 113);
    assert.strictEqual(fixed.hi, 125);
    assert.strictEqual(fixed.boundaryIdx, 113, 'boundary moves to the nearest rail-consistent edge, not the market/pivot guess');
});

run('CHAIN-2 a consistent boundary is untouched; crossed rails and missing evidence fail soft', () => {
    const inside = deriveChainRailBoundary(railManager(120), railEntries);
    assert.ok(inside);
    assert.strictEqual(inside.boundaryIdx, 120, 'inside the rail range: no move');

    const crossed = deriveChainRailBoundary(railManager(61), [
        { type: ORDER_TYPES.BUY, price: 240 },
        { type: ORDER_TYPES.SELL, price: 230 },
    ]);
    assert.strictEqual(crossed, null, 'crossed rails (empty range) keep the current boundary for the existing guards');

    assert.strictEqual(deriveChainRailBoundary(railManager(61, { _genesis: null }), railEntries), null, 'no genesis: no correction');
    assert.strictEqual(deriveChainRailBoundary(railManager(null), railEntries), null, 'unknown boundary: existing derivation paths own it');
    assert.strictEqual(deriveChainRailBoundary(railManager(61), []), null, 'no chain orders: nothing to be consistent with');
});

run('CHAIN-3 one-sided rails and out-of-rail strays', () => {
    const buysOnly = deriveChainRailBoundary(railManager(61), [
        { type: ORDER_TYPES.BUY, price: 9999 },
        ...railEntries.slice(0, 4),
    ]);
    assert.ok(buysOnly);
    assert.strictEqual(buysOnly.topBuyIdx, 113, 'out-of-rail stray prices never enter the rail extremes (slotIndexForPrice clamps)');
    assert.strictEqual(buysOnly.boundaryIdx, 113);

    const sellsOnly = deriveChainRailBoundary(railManager(200), railEntries.slice(4));
    assert.ok(sellsOnly);
    assert.strictEqual(sellsOnly.boundaryIdx, 125, 'sell-only: boundary clamps to botSellIdx - gap - 1');
});

run('CHAIN-4 off-ladder prices are skipped, not snapped into geometry', () => {
    // slotIndexForPrice snaps to the NEAREST level, so the drift check must
    // be computed against that level: with a 0.1% increment, price 230.6
    // snaps to idx 131 (level 231) at 0.17% drift — outside the bound, so
    // the stray is skipped rather than snapped into geometry. (At the
    // bot's real 0.4% increment the same stray would count as idx 131:
    // within one increment is on-ladder by design.)
    const result = deriveChainRailBoundary(
        railManager(61, { config: { incrementPercent: 0.1 } }),
        [
            ...[113, 112].map((idx) => ({ type: ORDER_TYPES.BUY, price: 100 + idx })),
            { type: ORDER_TYPES.SELL, price: 230.6 },
        ]
    );
    assert.ok(result);
    assert.strictEqual(result.botSellIdx, null, 'with a 0.1% increment the 230.6 stray exceeds the drift bound and is skipped');
    assert.strictEqual(result.boundaryIdx, 113, 'buy rail alone still clamps the boundary');
});

run('CHAIN-5 strays do not vote (retrospective §9.10/P3): one stray 18 slots off never moves the boundary', () => {
    // P3's exact shape: a consistent book (boundary 120, buys at 101..119,
    // sells at 130+) plus ONE stray buy 18 slots above the boundary — the
    // shape that once clamped 138 -> 115 and re-typed the whole window.
    const entries = [
        ...Array.from({ length: 19 }, (_, i) => ({ type: ORDER_TYPES.BUY, price: 201 + i })), // idx 101..119
        { type: ORDER_TYPES.BUY, price: 238 }, // idx 138 — the stray
        ...[130, 131, 132].map((idx) => ({ type: ORDER_TYPES.SELL, price: 100 + idx })),
    ];
    const result = deriveChainRailBoundary(railManager(120), entries);
    assert.ok(result);
    assert.strictEqual(result.boundaryIdx, 120, 'a minority stray must not move a consistent boundary');
    assert.strictEqual(result.topBuyIdx, 119, 'the rail is reported from own-side remnants, stray excluded');

    // Wholesale contradiction still corrects: ALL buys above the boundary.
    const wholesale = deriveChainRailBoundary(railManager(61), [
        ...[113, 112, 111, 110].map((idx) => ({ type: ORDER_TYPES.BUY, price: 100 + idx })),
        ...[130, 131].map((idx) => ({ type: ORDER_TYPES.SELL, price: 100 + idx })),
    ]);
    assert.ok(wholesale);
    assert.strictEqual(wholesale.boundaryIdx, 113, 'majority wholesale contradiction is the evidence that justifies the repair');
});

run('CHAIN-8 a far stray riding a wholesale contradiction cannot cite itself as the rail', () => {
    const result = deriveChainRailBoundary(railManager(61), [
        ...[110, 111, 112, 113].map((idx) => ({ type: ORDER_TYPES.BUY, price: 100 + idx })),
        { type: ORDER_TYPES.BUY, price: 250 }, // idx 150 — far stray above the wholesale rail
        ...[130, 131, 132, 133].map((idx) => ({ type: ORDER_TYPES.SELL, price: 100 + idx })),
    ]);
    assert.ok(result);
    assert.strictEqual(result.topBuyIdx, 113, 'the rail extreme is the contiguous-cluster top, not the stray');
    assert.strictEqual(result.boundaryIdx, 113);
});

run('CHAIN-9 small-N wholesale contradiction: isolated far stray is trimmed (buy and sell)', () => {
    // Buys: all on wrong side, but 150 is an isolated far-high stray; the
    // real rail cluster is [110,111].
    const buyResult = deriveChainRailBoundary(railManager(61), [
        ...[110, 111].map((idx) => ({ type: ORDER_TYPES.BUY, price: 100 + idx })),
        { type: ORDER_TYPES.BUY, price: 250 }, // idx 150 — far stray
    ]);
    assert.ok(buyResult);
    assert.strictEqual(buyResult.topBuyIdx, 111, 'small-N buy: far stray must not become the rail top');
    assert.strictEqual(buyResult.boundaryIdx, 111);

    // Two adjacent strays far above a real rail cluster must also be trimmed.
    const adjacentStrays = deriveChainRailBoundary(railManager(61), [
        ...[110, 111, 112, 113].map((idx) => ({ type: ORDER_TYPES.BUY, price: 100 + idx })),
        { type: ORDER_TYPES.BUY, price: 250 }, // idx 150
        { type: ORDER_TYPES.BUY, price: 251 }, // idx 151 (adjacent to 150, isolated from rail)
    ]);
    assert.ok(adjacentStrays);
    assert.strictEqual(adjacentStrays.topBuyIdx, 113, 'adjacent stray pair must not become the rail top');
    assert.strictEqual(adjacentStrays.boundaryIdx, 113);

    // Sells: all on wrong side (below sellStart for boundary 200), but idx 30
    // is an isolated far-low stray; the real rail cluster is [150,151].
    const sellResult = deriveChainRailBoundary(railManager(200), [
        { type: ORDER_TYPES.SELL, price: 130 }, // idx 30 — far stray below the real rail
        ...[150, 151].map((idx) => ({ type: ORDER_TYPES.SELL, price: 100 + idx })),
    ]);
    assert.ok(sellResult);
    assert.strictEqual(sellResult.botSellIdx, 150, 'small-N sell: far stray must not become the rail bottom');
    assert.strictEqual(sellResult.boundaryIdx, 145, 'sell-only: boundary clamps to botSellIdx - gap - 1');
});

async function testReconcileAppliesCorrectionIntegration() {
    // Full Phase-1 path: fresh virtual grid at the poisoned boundary 61,
    // resting chain rails at idx 110-113 (buys) / 130-133 (sells). The
    // correction must fire before pairing: boundary -> 113, pivot reset
    // recorded, and pairing then re-prices buys onto slots at/near their
    // chain prices instead of the 161-era low slots.
    const logs: Array<{ msg: string; level?: string }> = [];
    const orders = new Map<string, any>();
    for (let idx = 0; idx < LEVELS.length; idx++) {
        const type = idx <= 61 ? ORDER_TYPES.BUY : (idx >= 66 ? ORDER_TYPES.SELL : ORDER_TYPES.SPREAD);
        orders.set(`slot-${idx}`, {
            id: `slot-${idx}`,
            price: LEVELS[idx],
            type,
            state: ORDER_STATES.VIRTUAL,
            size: type === ORDER_TYPES.BUY ? 1000 : (type === ORDER_TYPES.SELL ? 10 : 0),
            orderId: null,
        });
    }
    let pivotResets = 0;
    const manager: any = {
        orders,
        logger: { log: (msg: string, level?: string) => logs.push({ msg: String(msg), level }) },
        assets: {
            assetA: { id: '1.3.1', precision: 5, symbol: 'BASE' },
            assetB: { id: '1.3.0', precision: 5, symbol: 'BTS' },
        },
        config: { coreOrders: { buy: 4, sell: 4 }, incrementPercent: 1, gridLimits: {} },
        _genesis: { priceLevels: LEVELS },
        _gapSlots: 4,
        boundaryIdx: 61,
        accountTotals: { buyFree: 100000000, sellFree: 1000000 },
        accountant: { addToChainFree: () => {} },
        getOrdersByTypeAndState: (type: string, state: string) =>
            Array.from(orders.values()).filter((o: any) => o && o.type === type && o.state === state),
        _gridLock: { acquire: async (fn: any) => await fn() },
        synchronizeWithChain: async () => {},
        _applySync: async () => {},
        _updateOrder: (order: any) => { orders.set(order.id, order); },
        _applyOrderUpdate: async (order: any) => { orders.set(order.id, order); return true; },
        _restoreBoundary: (v: number) => { manager.boundaryIdx = v; },
        _resetLastFillPivot: () => { pivotResets++; return true; },
        _orderIdAssignedAt: new Map(),
    };

    const rawBuy = (id: string, price: number) => ({
        id,
        sell_price: {
            base: { amount: price * 100000, asset_id: '1.3.0' },
            quote: { amount: 100000, asset_id: '1.3.1' },
        },
        for_sale: 100000000,
    });
    const rawSell = (id: string, price: number) => ({
        id,
        sell_price: {
            base: { amount: 100000, asset_id: '1.3.1' },
            quote: { amount: price * 100000, asset_id: '1.3.0' },
        },
        for_sale: 1000000,
    });
    const chainOpenOrders = [
        rawBuy('1.7.201', 213), rawBuy('1.7.202', 212), rawBuy('1.7.203', 211), rawBuy('1.7.204', 210),
        rawSell('1.7.301', 230), rawSell('1.7.302', 231), rawSell('1.7.303', 232), rawSell('1.7.304', 233),
    ];
    const chainOrders = {
        updateOrder: async () => {},
        buildUpdateOrderOp: async () => ({ op: { op_name: 'limit_order_update', op_data: { fee: { amount: 0, asset_id: '1.3.0' } } } }),
        executeBatch: async () => ({ success: true, operation_results: [] }),
        cancelOrder: async () => {},
        createOrder: async () => [],
        readOpenOrders: async () => chainOpenOrders,
    };

    await reconcileGridOrders({
        manager,
        config: { coreOrders: { buy: 4, sell: 4 }, incrementPercent: 1, gridLimits: {} },
        account: 'acct',
        privateKey: 'pk',
        chainOrders,
        chainOpenOrders,
    });

    assert.strictEqual(manager.boundaryIdx, 113, 'correction must publish the rail-consistent boundary before pairing');
    assert.strictEqual(pivotResets, 1, 'the pivot that anchored the contradicted boundary must be cleared exactly once');
    assert.ok(logs.some((l) => /boundary corrected 61 -> 113/.test(l.msg)),
        `correction must be logged (got: ${logs.map((l) => l.msg).filter((m) => m.includes('boundary corrected')).join(' | ')})`);
    // Slot retyping followed the corrected geometry.
    assert.strictEqual(orders.get('slot-70')?.type, ORDER_TYPES.BUY, 'slot-70 is inside the corrected buy window');
    assert.strictEqual(orders.get('slot-115')?.type, ORDER_TYPES.SPREAD, 'slot-115 is inside the corrected gap band (114..117; sell window starts 118)');
    assert.strictEqual(orders.get('slot-120')?.type, ORDER_TYPES.SELL, 'slot-120 is on the corrected sell rail');
}

async function testReconcileGateBlocksCorrectionOnLoadedGrid() {
    // Loaded-grid shape: slots are PLACED (ACTIVE with chain ids) under the
    // poisoned boundary 61. The rail clamp candidate (113) would strand the
    // placed sells at slots 66..117 inside the implied band, and it strands
    // strictly more than the current boundary (0) — the persisted-boundary
    // gate must refuse the whole correction: no boundary write, no pivot
    // reset, no retype. GAP-EVAC/COW keep ownership of loaded-grid geometry.
    const logs: Array<{ msg: string; level?: string }> = [];
    const orders = new Map<string, any>();
    for (let idx = 0; idx < LEVELS.length; idx++) {
        const type = idx <= 61 ? ORDER_TYPES.BUY : (idx >= 66 ? ORDER_TYPES.SELL : ORDER_TYPES.SPREAD);
        orders.set(`slot-${idx}`, {
            id: `slot-${idx}`,
            price: LEVELS[idx],
            type,
            state: ORDER_STATES.ACTIVE,
            size: type === ORDER_TYPES.BUY ? 1000 : (type === ORDER_TYPES.SELL ? 10 : 0),
            orderId: `1.7.${9000 + idx}`,
        });
    }
    let pivotResets = 0;
    const manager: any = {
        orders,
        logger: { log: (msg: string, level?: string) => logs.push({ msg: String(msg), level }) },
        assets: {
            assetA: { id: '1.3.1', precision: 5, symbol: 'BASE' },
            assetB: { id: '1.3.0', precision: 5, symbol: 'BTS' },
        },
        config: { coreOrders: { buy: 4, sell: 4 }, incrementPercent: 1, gridLimits: {} },
        _genesis: { priceLevels: LEVELS },
        _gapSlots: 4,
        boundaryIdx: 61,
        accountTotals: { buyFree: 100000000, sellFree: 1000000 },
        accountant: { addToChainFree: () => {} },
        getOrdersByTypeAndState: (type: string, state: string) =>
            Array.from(orders.values()).filter((o: any) => o && o.type === type && o.state === state),
        _gridLock: { acquire: async (fn: any) => await fn() },
        synchronizeWithChain: async () => {},
        _applySync: async () => {},
        _updateOrder: (order: any) => { orders.set(order.id, order); },
        _applyOrderUpdate: async (order: any) => { orders.set(order.id, order); return true; },
        _restoreBoundary: (v: number) => { manager.boundaryIdx = v; },
        _resetLastFillPivot: () => { pivotResets++; return true; },
        _orderIdAssignedAt: new Map(),
    };
    const rawBuy = (id: string, price: number) => ({
        id,
        sell_price: { base: { amount: price * 100000, asset_id: '1.3.0' }, quote: { amount: 100000, asset_id: '1.3.1' } },
        for_sale: 100000000,
    });
    const rawSell = (id: string, price: number) => ({
        id,
        sell_price: { base: { amount: 100000, asset_id: '1.3.1' }, quote: { amount: price * 100000, asset_id: '1.3.0' } },
        for_sale: 1000000,
    });
    // Chain snapshot carries only the rail orders (idx 110-113 buys /
    // 130-133 sells, as in CHAIN-6): wholesale majority violation, so the
    // derivation fires — the placed SLOT grid above is what the validator
    // gate then judges the candidate against.
    const chainOpenOrders: any[] = [
        rawBuy('1.7.201', 213), rawBuy('1.7.202', 212), rawBuy('1.7.203', 211), rawBuy('1.7.204', 210),
        rawSell('1.7.301', 230), rawSell('1.7.302', 231), rawSell('1.7.303', 232), rawSell('1.7.304', 233),
    ];
    const chainOrders = {
        updateOrder: async () => {},
        buildUpdateOrderOp: async () => ({ op: { op_name: 'limit_order_update', op_data: { fee: { amount: 0, asset_id: '1.3.0' } } } }),
        executeBatch: async () => ({ success: true, operation_results: [] }),
        cancelOrder: async () => {},
        createOrder: async () => [],
        readOpenOrders: async () => chainOpenOrders,
    };

    await reconcileGridOrders({
        manager,
        config: { coreOrders: { buy: 4, sell: 4 }, incrementPercent: 1, gridLimits: {} },
        account: 'acct',
        privateKey: 'pk',
        chainOrders,
        chainOpenOrders,
    });

    assert.strictEqual(manager.boundaryIdx, 61, 'gate-refused correction must not move the boundary on a loaded grid');
    assert.strictEqual(pivotResets, 0, 'gate-refused correction must not clear the pivot');
    assert.ok(logs.some((l) => /refused by the persisted-boundary gate/.test(l.msg)),
        `the refusal must be logged (got: ${logs.map((l) => l.msg).filter((m) => m.includes('persisted-boundary')).join(' | ')})`);
}

(async () => {
    try {
        await testReconcileGateBlocksCorrectionOnLoadedGrid();
        passed++;
        console.log('  ✓ CHAIN-7 validator gate refuses the correction on a loaded grid (boundary+pivot untouched)');
    } catch (err) {
        failed++;
        console.error('  ✗ CHAIN-7 validator gate refuses the correction on a loaded grid (boundary+pivot untouched)');
        console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
        await testReconcileAppliesCorrectionIntegration();
        passed++;
        console.log('  ✓ CHAIN-6 reconcile applies the correction end-to-end (boundary + retype + pivot reset)');
    } catch (err) {
        failed++;
        console.error('  ✗ CHAIN-6 reconcile applies the correction end-to-end (boundary + retype + pivot reset)');
        console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    }
    console.log(`\nCHAIN-RAIL-BOUNDARY summary: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
})().catch((err) => { console.error(err); process.exit(1); });
