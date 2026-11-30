const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// fund_registry snapshots config at module load: isolate it before any require.
const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-cow-funds-'));
process.env.DEXBOT_PROFILE_ROOT = TEMP_ROOT;
const BOTS_JSON = require('../modules/paths').PATHS.PROFILES.BOTS_JSON;
fs.mkdirSync(path.dirname(BOTS_JSON), { recursive: true });
fs.writeFileSync(BOTS_JSON, JSON.stringify({ bots: [] }));

const { validateWorkingGridFunds } = require('../modules/order/utils/validate');
const { WorkingGrid } = require('../modules/order/working_grid');
const { ORDER_TYPES, ORDER_STATES } = require('../modules/constants');
const fundRegistry = require('../modules/fund_registry');
const { validateOperationFunds } = require('../modules/dexbot_cow_runtime');

const PRECISIONS = { buyPrecision: 5, sellPrecision: 4 };

function createWorkingGridWithSingleSell(size) {
    const master = new Map([
        ['slot-1', {
            id: 'slot-1',
            type: ORDER_TYPES.SELL,
            state: ORDER_STATES.ACTIVE,
            price: 100,
            size,
            orderId: '1.7.1'
        }]
    ]);
    return new WorkingGrid(master, { baseVersion: 1 });
}

async function testAllowsTinyFloatNoise() {
    const workingGrid = createWorkingGridWithSingleSell(5.0867);

    const result = validateWorkingGridFunds(workingGrid, {
        allocatedBuy: 0,
        allocatedSell: 5.0866999999999996
    }, PRECISIONS);

    assert.strictEqual(result.isValid, true, 'one-ulp float noise should not fail fund validation');
}

async function testRejectsRealPrecisionShortfall() {
    const workingGrid = createWorkingGridWithSingleSell(5.0867);

    const result = validateWorkingGridFunds(workingGrid, {
        allocatedBuy: 0,
        allocatedSell: 5.0866
    }, PRECISIONS);

    assert.strictEqual(result.isValid, false, 'actual shortfall at precision should fail fund validation');
    assert(result.reason && result.reason.includes('Fund shortfall'), 'reason should mention fund shortfall');
}

async function testOperationGateUsesPerBotFunds() {
    fundRegistry.resetRegistry();
    await fundRegistry.registerAllocation('shared-cow', 'botA', 'buy', '40%', 'BTS');
    await fundRegistry.registerAllocation('shared-cow', 'botA', 'sell', '40%', 'XRP');
    await fundRegistry.registerAllocation('shared-cow', 'botB', 'sell', '60%', 'XRP');
    const bot: any = {
        config: { preferredAccount: 'shared-cow', botKey: 'botA', assetA: 'XRP', assetB: 'BTS' },
        account: 'shared-cow',
        manager: {
            funds: {},
            getChainFundsSnapshot: () => ({ chainFreeSell: 1000, chainFreeBuy: 1000, chainTotalSell: 1000, chainTotalBuy: 1000 }),
            logger: { log: () => {} },
        },
    };
    const assets: any = {
        assetA: { id: '1.3.0', precision: 6, symbol: 'XRP' },
        assetB: { id: '1.3.1', precision: 6, symbol: 'BTS' },
    };
    const op: any = {
        op_name: 'limit_order_create',
        op_data: { amount_to_sell: { asset_id: '1.3.0', amount: 500_000_000 } },
    };
    const shared = validateOperationFunds(bot, [op], assets.assetA, assets.assetB);
    assert.strictEqual(shared.isValid, false,
        'a 40% bot must not validate a 500 XRP batch against the account-wide 1000 XRP free balance');
    // A larger total-balance allocation must not authorize funds locked in orders.
    bot.manager.funds.allocated = { sell: 900, buy: 900 };
    const locked = validateOperationFunds(bot, [op], assets.assetA, assets.assetB);
    assert.strictEqual(locked.isValid, false,
        'the allocation budget is on total balance; it must be clamped to free cash');
    bot.manager.funds.allocated = {};
    const soloBot = { ...bot, config: { ...bot.config, preferredAccount: 'solo-cow', botKey: 'solo' }, account: 'solo-cow' };
    const solo = validateOperationFunds(soloBot, [op], assets.assetA, assets.assetB);
    assert.strictEqual(solo.isValid, true, 'control: a solo bot keeps the full free balance');
}

async function run() {
    try {
        console.log('Running COW fund validation precision tests...');
        await testAllowsTinyFloatNoise();
        await testRejectsRealPrecisionShortfall();
        await testOperationGateUsesPerBotFunds();
        console.log('✓ COW fund validation precision tests passed');
    } finally {
        fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
    }
}

run().catch((err) => {
    console.error('✗ COW fund validation precision tests failed');
    console.error(err);
    process.exit(1);
});
