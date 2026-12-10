const assert = require('assert');
const path = require('path');
const fs = require('fs');
const { PATHS } = require('../modules/paths');
const { OrderManager } = require('../modules/order/manager');
const Grid = require('../modules/order/grid');
const storage = require('../modules/storage').getStorage();
const { setDerivePriceTestHook } = require('../modules/order/utils/system');
const { whitelistFile, resetMarketAdapterWhitelistCache } = require('../modules/market_adapter_whitelist');

// Range scaling (AMA-slope tilt + start offset) is totally deactivated in
// live-price modes: when startPrice is live-derived (pool/book/auto, the
// containment retry included) the placement price already tracks the market,
// so the band stays plain AMA-relative with no tilt and no offset, and the
// ladder centers exactly on the live price. Fixed numeric starts keep full
// scaling.

const AMA_CENTER = 1000;
const INCIDENT_AMA = 1740.89225891;
const INCIDENT_POOL = 3383.86859581;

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
        // Live pool anywhere relative to the AMA center: no tilt, no offset,
        // plain AMA-relative bounds, ladder centered exactly on the pool.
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
            assert.strictEqual(ctx.rangeScalingFactor, null, `${label}: live-price mode applies no tilt factor`);
            assert.strictEqual(ctx.gridPriceOffsetPct, 0, `${label}: live-price mode applies no start offset`);
            assert(close(ctx.offsetAdjustedStartPrice, poolPrice), `${label}: placement price is the raw live price`);
            assert(close(manager.config.minPrice, 500), `${label}: min bound is plain AMA-relative`);
            assert(close(manager.config.maxPrice, 2000), `${label}: max bound is plain AMA-relative`);
            assert(close((manager as any)._genesis.startPrice, poolPrice), `${label}: ladder centered exactly on the live price`);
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
            assert.strictEqual(ctx.rangeScalingFactor, null, 'retry: no tilt factor in live-price mode');
            assert.strictEqual(ctx.gridPriceOffsetPct, 0, 'retry: no start offset in live-price mode');
            assert(close(manager.config.minPrice, INCIDENT_POOL * Math.pow(4, -2 / 3)), 'retry: min bound is the 2/3 far side toward the lagging AMA');
            assert(close(manager.config.maxPrice, INCIDENT_POOL * Math.pow(4, 1 / 3)), 'retry: max bound is the shortened 1/3 near side');
            assert(Math.abs(Number(ctx.liveRecenterNearSideShare) - 1 / 3) < 1e-9, 'retry: near-side share recorded');
            assert.strictEqual(ctx.liveRecenterDirection, 'up', 'retry: up-move direction recorded');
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

run().then(() => console.log('✓ range scaling deactivated in live-price mode test passed')).catch((err) => {
    console.error(err);
    process.exit(1);
});
