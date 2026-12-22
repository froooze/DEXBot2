/**
 * tests/test_ladder_rebuild_gate.ts
 *
 * Regression: a healthy whole-side ladder must not re-arm the unconditional
 * rebuild on its own.
 *
 * Before the fix, _computeSideLadderDriftSync judged VIRTUAL rungs at the
 * commit tolerance (0.1%) instead of the on-chain emission gate (3%), so any
 * dynamic-weight change made almost every virtual rung "significant". The
 * residual counter was also permanently true: it counted committed rungs with
 * sub-gate differences, and the resize never writes sub-gate changes, so a
 * rounded size always differed in integer space. One committed rung >= 5% off
 * then flipped `stepped` and forced a full grid resync after every resync.
 *
 * Pins:
 *   - LADDER-1 one badly off committed rung does NOT rebuild the rail
 *   - LADDER-2 a genuinely stepped ladder still rebuilds
 *   - LADDER-3 pure quantization leftovers do NOT count as residual rungs
 */
const assert = require('assert');
const { checkAndUpdateGridIfNeeded } = require('../modules/order/grid');
const { ORDER_TYPES, ORDER_STATES } = require('../modules/constants');
const { initializeFeeCache } = require('../modules/order/utils/system');
const { calculateRotationOrderSizes, getPrecisionByOrderType } = require('../modules/order/utils/math');

const mockBitShares = {
    db: {
        getGlobalProperties: async () => ({
            parameters: { current_fees: { parameters: [[1, { fee: 100000 }], [2, { fee: 10000 }], [77, { fee: 1000 }]] } }
        }),
        lookupAssetSymbols: async (symbols) => symbols.map((s) => ({
            id: s === 'BTS' ? '1.3.0' : '1.3.1',
            symbol: s,
            options: { market_fee_percent: 0, extensions: {} }
        }))
    }
};

const SLOT_COUNT = 40;
const SIDE_BUDGET = 1000;

/**
 * Build a SELL-side manager whose persisted ladder is mostly within the 3%
 * emission gate. `badlyOffCommitted` controls how many committed rungs are
 * 12% away from ideal (a real ladder error).
 */
function makeManager({ badlyOffCommitted, leftoverFactor = 0.98 }) {
    const config = {
        assetA: 'USD',
        assetB: 'EUR',
        coreOrders: { buy: 0, sell: SLOT_COUNT },
        incrementPercent: 0.4,
        weightDistribution: { buy: 1, sell: 1 },
        gridLimits: { GRID_REGENERATION_PERCENTAGE: 3 },
    };
    const assets = { assetA: { precision: 4 }, assetB: { precision: 4 } };
    const precision = getPrecisionByOrderType(assets, ORDER_TYPES.SELL);
    const ideal = calculateRotationOrderSizes(
        SIDE_BUDGET, 0, SLOT_COUNT, ORDER_TYPES.SELL, config, precision
    );

    const orders = new Map();
    let total = 0;
    const put = (i, state, factor) => {
        const size = Math.max(0, ideal[i] * factor);
        total += size;
        orders.set(`slot-${i}`, {
            id: `slot-${i}`,
            type: ORDER_TYPES.SELL,
            state,
            size,
            price: 1 + i * 0.004,
            orderId: state === ORDER_STATES.VIRTUAL ? '' : `1.7.${1000 + i}`,
        });
    };

    // 25 virtual rungs 1% off ideal (the dynamic-weight drift shape).
    for (let i = 0; i < 25; i++) put(i, ORDER_STATES.VIRTUAL, 1.01);
    // 3 committed rungs 1% off (pure rounding residue).
    for (let i = 25; i < 28; i++) put(i, ORDER_STATES.ACTIVE, 0.99);
    // N committed rungs 12% off (the real ladder error).
    for (let i = 28; i < 28 + badlyOffCommitted; i++) put(i, ORDER_STATES.ACTIVE, 0.88);
    // 4 committed rungs `leftoverFactor` off: sub-gate leftovers.
    for (let i = 28 + badlyOffCommitted; i < 32 + badlyOffCommitted; i++) put(i, ORDER_STATES.ACTIVE, leftoverFactor);
    // Fill the rest with virtual rungs 1% off.
    for (let i = 32 + badlyOffCommitted; i < SLOT_COUNT; i++) put(i, ORDER_STATES.VIRTUAL, 1.01);

    const manager = {
        config,
        assets,
        orders,
        funds: {
            available: { buy: 0, sell: 0 },
            total: { grid: { buy: 0, sell: total } },
            virtual: { buy: 0, sell: 0 },
            btsFeesOwed: 0,
        },
        accountTotals: {
            buyFree: 0,
            sellFree: 20,
            buy: 0,
            sell: total + 20,
        },
        logger: { log: () => {} },
        _gridSidesUpdated: new Set(),
        getChainFundsSnapshot() {
            return {
                chainTotalBuy: 0,
                chainTotalSell: total + 20,
                allocatedBuy: 0,
                allocatedSell: SIDE_BUDGET,
            };
        },
    };
    return manager;
}

async function runLadder1() {
    console.log('\n[LADDER-1] one badly off committed rung must not rebuild the rail...');
    const result = checkAndUpdateGridIfNeeded(makeManager({ badlyOffCommitted: 1 }));
    console.log(`  sellRebuild=${result.sellRebuild}`);
    assert.strictEqual(result.sellRebuild, false,
        'a single 12% rung plus sub-gate virtual/committed drift must NOT trigger an unconditional rebuild');
}

async function runLadder2() {
    console.log('\n[LADDER-2] a genuinely stepped ladder still rebuilds...');
    const result = checkAndUpdateGridIfNeeded(makeManager({ badlyOffCommitted: 8 }));
    console.log(`  sellRebuild=${result.sellRebuild}`);
    assert.strictEqual(result.sellRebuild, true,
        'many rungs past the gate plus a badly off committed rung must still trigger the rebuild');
}

async function runLadder3() {
    console.log('\n[LADDER-3] quantization leftovers must not satisfy the residual gate...');
    const result = checkAndUpdateGridIfNeeded(makeManager({ badlyOffCommitted: 8, leftoverFactor: 0.99 }));
    console.log(`  sellRebuild=${result.sellRebuild}`);
    assert.strictEqual(result.sellRebuild, false,
        'committed rungs only ~1% off ideal are rounding noise, not sub-gate residuals');
}

(async () => {
    try {
        console.log('=== Ladder Rebuild Gate Tests ===');
        await initializeFeeCache(['BTS', 'USD', 'EUR'], mockBitShares);
        await runLadder1();
        await runLadder2();
        await runLadder3();
        console.log('\n✅ All Ladder Rebuild Gate Tests Passed!');
        process.exit(0);
    } catch (err) {
        console.error('\n❌ Test Failed:', err);
        process.exit(1);
    }
})();
