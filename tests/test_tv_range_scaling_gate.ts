'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Config snapshots process.env at module load — set the whitelist override
// BEFORE the first project require() so these tests never touch the real
// profiles/market_adapter_whitelist.json.
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-tv-range-scaling-'));
const WHITELIST_FILE = path.join(TEMP_DIR, 'market_adapter_whitelist.json');
process.env.DEXBOT_TEST_MARKET_ADAPTER_WHITELIST_FILE = WHITELIST_FILE;
fs.writeFileSync(WHITELIST_FILE, JSON.stringify({
    whitelist: {
        'scaling-bot': { ama: true, dynamicWeight: false, asymmetricBounds: true },
        'plain-bot': { ama: true, dynamicWeight: false, asymmetricBounds: false },
    },
}, null, 2) + '\n', 'utf8');

const { resetMarketAdapterWhitelistCache } = require('../modules/market_adapter_whitelist');
resetMarketAdapterWhitelistCache();

const { resolveGridResetSimConfig, toGridSimPayload } = require('../analysis/tradingview/grid_reset_config');

const AMA = { erPeriod: 10, fastPeriod: 2, slowPeriod: 30 };
const WEIGHTS = { sell: 0.5, buy: 0.5 };

function resolve(botKey: string, bot: Record<string, unknown>) {
    return resolveGridResetSimConfig({ botKey, bot, ama: AMA } as any);
}

function testRangeScalingGateComposition() {
    const scaling = resolve('scaling-bot', {
        name: 'scaling-bot', gridPrice: 'ama', weightDistribution: WEIGHTS,
    });
    assert.strictEqual(scaling.enabled, true, 'AMA bot resolves an enabled sim');
    assert.strictEqual(scaling.rangeScalingEnabled, true,
        'whitelisted + explicit weights + AMA bot enables range scaling');

    const plain = resolve('plain-bot', {
        name: 'plain-bot', gridPrice: 'ama', weightDistribution: WEIGHTS,
    });
    assert.strictEqual(plain.rangeScalingEnabled, false,
        'asymmetricBounds off disables range scaling even with weights');
    assert.strictEqual(plain.slopeEnabled, false,
        'asymmetricBounds off also disables slope resets');

    const weightless = resolve('scaling-bot', {
        name: 'scaling-bot', gridPrice: 'ama',
    });
    assert.strictEqual(weightless.rangeScalingEnabled, false,
        'whitelisted but no explicit weightDistribution never tilts (adapter skips the slope signal)');
}

function testPayloadCarriesRangeScalingIndependently() {
    // A bot can have range scaling without an armed Δs trigger (no positive
    // slope threshold): the payload must not collapse the two flags.
    const payload = toGridSimPayload({ slopeEnabled: false, rangeScalingEnabled: true });
    assert.strictEqual(payload.rangeScalingEnabled, true);
    assert.strictEqual(payload.slopeEnabled, false);
    assert.strictEqual(toGridSimPayload({}).rangeScalingEnabled, false,
        'absent flag flattens to false (symmetric simulated range)');
}

function main() {
    console.log('Running TV range-scaling gate tests');
    try {
        testRangeScalingGateComposition();
        testPayloadCarriesRangeScalingIndependently();
        console.log('TV range-scaling gate tests passed');
    } finally {
        fs.rmSync(TEMP_DIR, { recursive: true, force: true });
    }
}

main();
