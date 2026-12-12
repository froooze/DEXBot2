const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Hermetic profile root (must precede every require that loads
// modules/paths or modules/config, which snapshot the env at load time):
// this test rewrites the whitelist file wholesale per bot, so against the
// real profiles dir it races every other parallel test that touches the
// whitelist and intermittently loses its asymmetricBounds entry.
const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-range-market-mode-'));
process.env.DEXBOT_PROFILE_ROOT = TEST_ROOT;

const { PATHS } = require('../modules/paths');
const { OrderManager } = require('../modules/order/manager');
const Grid = require('../modules/order/grid');
const storage = require('../modules/storage').getStorage();
const { setDerivePriceTestHook } = require('../modules/order/utils/system');
const { whitelistFile, resetMarketAdapterWhitelistCache } = require('../modules/market_adapter_whitelist');

// Range scaling (AMA-slope tilt + start offset) is removed ONLY on the
// market-based retry pass (_recenteredOnLiveMarket): the normal AMA-based
// first pass keeps full scaling in every start mode — pool/book live-derived
// starts included — so live-mode bots keep their tilted AMA rail. On the
// containment retry the tilt/offset come off and the 1:2 split applies.

const AMA_CENTER = 1000;
const INCIDENT_AMA = 1740.89225891;
// Outside even the tilted AMA bounds ([930.9, 3725] at factor 0.07), so the
// AMA first pass still fails and the containment retry must fire.
const INCIDENT_POOL = 4200;

function close(a: number, b: number, tol = 1e-6): boolean {
    return Math.abs(Number(a) - Number(b)) <= Math.max(tol, Math.abs(Number(b)) * 1e-9);
}

function snapshotFile(botKey: string): string {
    return path.join(PATHS.ORDERS_DIR, `${botKey}.dynamicgrid.json`);
}

function writeSnapshot(botKey: string, center: number): string {
    const file = snapshotFile(botKey);
    storage.ensureDir(PATHS.ORDERS_DIR);
    storage.writeJSON(file, {
        gridCenterPrice: center,
        centerPrice: center,
        amaCenterPrice: center,
        gridPriceOffsetPct: 0.8,
        dynamicWeights: {
            trend: 'UP',
            slopeOffset: 0.1,
            maxSlopeOffset: 0.5,
            maxAsymmetryFactor: 0.35,
        },
        updatedAt: new Date().toISOString(),
    });
    return file;
}

function whitelistBot(botKey: string) {
    storage.writeJSON(whitelistFile(), {
        whitelist: {
            [botKey]: { ama: true, dynamicWeight: true, asymmetricBounds: true },
        },
    });
    resetMarketAdapterWhitelistCache();
}

async function makeManager(botKey: string, startPrice: unknown) {
    const manager = new OrderManager({
        assetA: 'TESTA',
        assetB: 'TESTB',
        botKey,
        startPrice,
        gridPrice: 'ama',
        minPrice: '2x',
        maxPrice: '2x',
        incrementPercent: 1,
        targetSpreadPercent: 2,
        weightDistribution: { buy: 0.5, sell: 0.5 },
        botFunds: { buy: '100%', sell: '100%' },
        coreOrders: { buy: 6, sell: 6 },
    });
    manager.assets = {
        assetA: { id: '1.3.1', symbol: 'TESTA', precision: 5 },
        assetB: { id: '1.3.2', symbol: 'TESTB', precision: 5 },
    };
    (manager as any)._initializeAssets = async () => {};
    await manager.setAccountTotals({ buy: 1000000, sell: 1000000, buyFree: 1000000, sellFree: 1000000 });
    return manager;
}

async function runWithPool(manager: any, poolPrice: number) {
    setDerivePriceTestHook(async () => poolPrice);
    try {
        await Grid.initializeGrid(manager);
    } finally {
        setDerivePriceTestHook(null);
    }
}

async function run() {
    const runId = `range-market-mode-${process.pid}`;
    const files: string[] = [];
    const originalWhitelist = fs.existsSync(whitelistFile())
        ? fs.readFileSync(whitelistFile(), 'utf8')
        : null;
    try {
        // Live pool anywhere relative to the AMA center: the AMA-based
        // first pass keeps FULL range scaling (tilt factor, bounds and
        // start offset exactly as a fixed numeric start), ladder centered
        // on the offset-adjusted live price.
        for (const [label, poolPrice] of [
            ['above', 1100],
            ['parity', 1000],
            ['below', 900],
        ] as const) {
            const botKey = `${runId}-${label}`;
            files.push(writeSnapshot(botKey, AMA_CENTER));
            whitelistBot(botKey);
            const manager = await makeManager(botKey, 'pool');
            await runWithPool(manager, poolPrice);
            const ctx = (manager as any)._lastGridPricingContext;
            assert(close(ctx.rangeScalingFactor, 0.07), `${label}: AMA pass keeps full tilt factor in live-price mode`);
            assert(close(ctx.gridPriceOffsetPct, 0.8), `${label}: AMA pass keeps full start offset in live-price mode`);
            assert(close(ctx.offsetAdjustedStartPrice, poolPrice * 1.008), `${label}: placement price is the offset-adjusted live price`);
            assert(close(manager.config.minPrice, 535), `${label}: min bound is fully tilted`);
            assert(close(manager.config.maxPrice, 2140), `${label}: max bound is fully tilted`);
            assert(close((manager as any)._genesis.startPrice, poolPrice * 1.008), `${label}: ladder centered on the offset-adjusted live price`);
            assert.strictEqual(ctx.recenteredOnLiveMarket, false, `${label}: AMA pass records AMA-based generation basis`);
        }

        // Fixed numeric start: range scaling stays fully active (tilt factor
        // and offset exactly as before the live-mode deactivation).
        {
            const botKey = `${runId}-numeric`;
            files.push(writeSnapshot(botKey, AMA_CENTER));
            whitelistBot(botKey);
            const manager = await makeManager(botKey, 100);
            await Grid.initializeGrid(manager);
            const ctx = (manager as any)._lastGridPricingContext;
            assert(close(ctx.rangeScalingFactor, 0.07), 'fixed numeric start keeps full tilt factor');
            assert(close(ctx.gridPriceOffsetPct, 0.8), 'fixed numeric start keeps full offset');
            assert(close(ctx.offsetAdjustedStartPrice, 100.8), 'fixed numeric start offset-adjusted price unchanged');
            assert(close(manager.config.minPrice, 535), 'fixed numeric start min bound fully tilted');
            assert(close(manager.config.maxPrice, 2140), 'fixed numeric start max bound fully tilted');
        }

        // Containment retry (incident geometry): bounds still rebase around
        // the live pool — the only generation containing the market — but
        // with no slope tilt and no offset on top of the rebase. Instead the
        // bot's total 2x/2x log width is re-split 1:2 around the pool: the
        // near (upper/sell, trend) side SHORTENED to 1/3 of the width, the
        // far (lower/buy, toward the lagging AMA) side lengthened to 2/3.
        // This split REPLACES the range-scaling tilt on the retry (the tilt
        // shifts the band toward the trend — the opposite direction), so
        // ctx.rangeScalingFactor stays null here.
        {
            const botKey = `${runId}-retry`;
            files.push(writeSnapshot(botKey, INCIDENT_AMA));
            whitelistBot(botKey);
            const manager = await makeManager(botKey, 'pool');
            await runWithPool(manager, INCIDENT_POOL);
            const ctx = (manager as any)._lastGridPricingContext;
            assert.strictEqual(ctx.rangeScalingFactor, null, 'retry: tilt removed on the market-based retry pass');
            assert.strictEqual(ctx.gridPriceOffsetPct, 0, 'retry: start offset removed on the market-based retry pass');
            assert(close(manager.config.minPrice, INCIDENT_POOL * Math.pow(4, -2 / 3)), 'retry: min bound is the 2/3 far side toward the lagging AMA');
            assert(close(manager.config.maxPrice, INCIDENT_POOL * Math.pow(4, 1 / 3)), 'retry: max bound is the shortened 1/3 near side');
            assert(Math.abs(Number(ctx.liveRecenterNearSideShare) - 1 / 3) < 1e-9, 'retry: near-side share recorded');
            assert.strictEqual(ctx.liveRecenterDirection, 'up', 'retry: up-move direction recorded');
            assert.strictEqual(ctx.recenteredOnLiveMarket, true, 'retry: market-based generation basis recorded');
            assert(close((manager as any)._genesis.startPrice, INCIDENT_POOL), 'retry: ladder centered exactly on the live pool');
        }
    } finally {
        for (const file of files) {
            try { storage.unlink(file); } catch {}
        }
        if (originalWhitelist == null) {
            try { storage.unlink(whitelistFile()); } catch {}
        } else {
            fs.writeFileSync(whitelistFile(), originalWhitelist, 'utf8');
        }
        resetMarketAdapterWhitelistCache();
    }
}

run().then(() => console.log('✓ range scaling removed only on market-based retry test passed')).catch((err) => {
    console.error(err);
    process.exit(1);
}).finally(() => {
    try { fs.rmSync(TEST_ROOT, { recursive: true, force: true }); } catch {}
});
