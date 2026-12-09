const assert = require('assert');
const path = require('path');
const { PATHS } = require('../modules/paths');
const { OrderManager } = require('../modules/order/manager');
const Grid = require('../modules/order/grid');
const storage = require('../modules/storage').getStorage();

const STALE_AMA_CENTER = 1740.89225891;
const LIVE_POOL_PRICE = 3383.86859581;

function snapshotFile(botKey: string): string {
    return path.join(PATHS.ORDERS_DIR, `${botKey}.dynamicgrid.json`);
}

function writeAmaSnapshot(botKey: string): string {
    const file = snapshotFile(botKey);
    storage.ensureDir(PATHS.ORDERS_DIR);
    storage.writeJSON(file, {
        gridCenterPrice: STALE_AMA_CENTER,
        centerPrice: STALE_AMA_CENTER,
        amaCenterPrice: STALE_AMA_CENTER,
        gridPriceOffsetPct: 0,
    });
    return file;
}

async function makeManager(botKey: string) {
    const manager = new OrderManager({
        assetA: 'TESTA',
        assetB: 'TESTB',
        botKey,
        startPrice: LIVE_POOL_PRICE,
        gridPrice: 'ama2',
        minPrice: '1.5x',
        maxPrice: '1.5x',
        incrementPercent: 0.3,
        targetSpreadPercent: 1.5,
        weightDistribution: { buy: 1, sell: 1 },
        botFunds: { buy: '100%', sell: '100%' },
        coreOrders: { buy: 20, sell: 20 },
    });
    manager.assets = {
        assetA: { id: '1.3.1', symbol: 'TESTA', precision: 5 },
        assetB: { id: '1.3.2', symbol: 'TESTB', precision: 5 },
    };
    (manager as any)._initializeAssets = async () => {};
    await manager.setAccountTotals({ buy: 1000000, sell: 1000000, buyFree: 1000000, sellFree: 1000000 });
    return manager;
}

async function run() {
    const runId = `recenter-live-market-${process.pid}`;
    const files: string[] = [];
    try {
        // Ordinary rebuilds retain the conservative existing fallback.
        {
            const key = `${runId}-ordinary`;
            files.push(writeAmaSnapshot(key));
            const manager = await makeManager(key);
            await Grid.initializeGrid(manager);
            const levels = ((manager as any)._genesis.priceLevels as number[]).slice();
            const market = Number(manager.config.startPrice);
            assert(levels[levels.length - 1] < market, 'ordinary rebuild keeps current conservative fallback');
        }

        // Reproduce live pool above stale AMA-centered 1.5x range. An explicit
        // reset re-bases relative bounds on current pool, not stale AMA.
        {
            const key = `${runId}-reset`;
            files.push(writeAmaSnapshot(key));
            const manager = await makeManager(key);
            await Grid.initializeGrid(manager, { recenterOnLiveMarket: true });

            const levels = ((manager as any)._genesis.priceLevels as number[]).slice();
            const market = Number(manager.config.startPrice);
            const gridMin = levels[0];
            const gridMax = levels[levels.length - 1];
            assert(gridMin <= market && market <= gridMax, `market ${market} inside [${gridMin},${gridMax}]`);
            assert(Math.abs(Number((manager as any)._genesis.startPrice) - market) < 1e-8, 'rebuild center is live pool');
            assert.strictEqual(manager.config.gridPrice, 'ama2', 'operator gridPrice restored');
            assert(Math.abs(gridMin / market - 2 / 3) < 0.01, 'relative min re-based around live market');
            assert(Math.abs(gridMax / market - 1.5) < 0.01, 'relative max re-based around live market');
        }

        // Hard numeric bounds are never silently widened, even for reset.
        {
            const key = `${runId}-numeric-bounds`;
            files.push(writeAmaSnapshot(key));
            const manager = await makeManager(key);
            (manager.config as any).minPrice = 1479.46;
            (manager.config as any).maxPrice = 3328.79;
            await Grid.initializeGrid(manager, { recenterOnLiveMarket: true });
            const levels = ((manager as any)._genesis.priceLevels as number[]).slice();
            const market = Number(manager.config.startPrice);
            assert(levels[levels.length - 1] < market, 'explicit numeric hard bounds are preserved');
        }

        // Mixed bounds blocked by numeric hard bound: do not widen numeric side.
        {
            const key = `${runId}-mixed-blocked`;
            files.push(writeAmaSnapshot(key));
            const manager = await makeManager(key);
            (manager.config as any).minPrice = '1.5x';
            (manager.config as any).maxPrice = 3328.79; // blocks live market
            await Grid.initializeGrid(manager, { recenterOnLiveMarket: true });
            const levels = ((manager as any)._genesis.priceLevels as number[]).slice();
            const market = Number(manager.config.startPrice);
            assert(levels[levels.length - 1] < market, 'numeric hard max blocks unsafe recenter');
        }

        // Owed crawls must not shift a live-market recentered center.
        {
            const key = `${runId}-crawls`;
            files.push(writeAmaSnapshot(key));
            const manager = await makeManager(key);
            const marketBefore = Number(manager.config.startPrice);
            (manager as any)._pendingFillCrawls = [
                { slotId: 'slot-1', side: 'sell' },
                { slotId: 'slot-2', side: 'sell' },
                { slotId: 'slot-3', side: 'sell' },
            ];
            await Grid.initializeGrid(manager, { recenterOnLiveMarket: true });
            const levels = ((manager as any)._genesis.priceLevels as number[]).slice();
            const mid = levels[Math.floor(levels.length / 2)];
            const center = Number((manager as any)._genesis?.startPrice);
            assert(Math.abs(center - marketBefore) / marketBefore < 0.001, 'owed crawls do not shift live recentered center');
            assert(Math.abs(mid - marketBefore) / marketBefore < 0.02, 'recentered grid remains around live market');
        }

        // In-bounds but rail-edge: live pool just inside the stale AMA upper
        // bound leaves zero sell slots (imbalanced rail throw). Ordinary
        // rebuilds keep the throw; an explicit recenter retries once
        // around the live pool instead of failing every reset cycle.
        {
            const key = `${runId}-rail-edge`;
            files.push(writeAmaSnapshot(key));
            const staleMax = STALE_AMA_CENTER * 1.5; // 1.5x upper bound around stale AMA
            const poolNearTop = staleMax * 0.995; // inside bounds, ~1 slot of headroom
            {
                const manager = await makeManager(key);
                (manager as any).config.startPrice = poolNearTop;
                await assert.rejects(
                    Grid.initializeGrid(manager),
                    /imbalanced rail/,
                    'ordinary rebuild at the upper bound keeps the imbalanced-rail refusal'
                );
            }
            {
                const manager = await makeManager(key);
                (manager as any).config.startPrice = poolNearTop;
                await Grid.initializeGrid(manager, { recenterOnLiveMarket: true });
                const center = Number((manager as any)._genesis?.startPrice);
                assert(Math.abs(center - poolNearTop) < 1e-8, 'rail-edge retry centers on live pool');
                const types = Array.from((manager as any).orders.values()).map((o: any) => o.type);
                assert(types.filter((t: string) => t === 'sell').length >= 20, 'retry produces a full sell side');
                assert(types.filter((t: string) => t === 'buy').length >= 20, 'retry produces a full buy side');
            }
        }

        // Short-sided generation (side present but below coreOrders): the
        // eligible recenter retries around the pool; without the flag the
        // short-sided generation stands unchanged.
        {
            const key = `${runId}-short-side`;
            files.push(writeAmaSnapshot(key));
            const staleMax = STALE_AMA_CENTER * 1.5;
            const poolShortSide = staleMax * 0.96; // a handful of sell slots above the gap
            const countSides = (manager: any) => {
                const types = Array.from(manager.orders.values()).map((o: any) => o.type);
                return {
                    buy: types.filter((t: string) => t === 'buy').length,
                    sell: types.filter((t: string) => t === 'sell').length,
                };
            };
            {
                const manager = await makeManager(key);
                (manager as any).config.startPrice = poolShortSide;
                await Grid.initializeGrid(manager);
                const sides = countSides(manager);
                assert(sides.sell > 0 && sides.sell < 20, `ordinary rebuild keeps short sell side (sell=${sides.sell})`);
            }
            {
                const manager = await makeManager(key);
                (manager as any).config.startPrice = poolShortSide;
                await Grid.initializeGrid(manager, { recenterOnLiveMarket: true });
                const sides = countSides(manager);
                assert(sides.sell >= 20 && sides.buy >= 20, `recenter retry restores both core sides (${JSON.stringify(sides)})`);
                const center = Number((manager as any)._genesis?.startPrice);
                assert(Math.abs(center - poolShortSide) < 1e-8, 'short-side retry centers on live pool');
            }
        }

        // Below-min relative bounds also recenter on explicit reset.
        {
            const key = `${runId}-below-min`;
            files.push(writeAmaSnapshot(key));
            const manager = await makeManager(key);
            (manager as any).config.startPrice = 500;
            await Grid.initializeGrid(manager, { recenterOnLiveMarket: true });
            const levels = ((manager as any)._genesis.priceLevels as number[]).slice();
            const market = Number(manager.config.startPrice);
            assert(levels[0] <= market && market <= levels[levels.length - 1], 'below-min market recentered');
        }
    } finally {
        for (const file of files) {
            try { storage.unlink(file); } catch {}
        }
    }
}

run().then(() => console.log('✓ recenterOnLiveMarket full reset test passed')).catch((err) => {
    console.error(err);
    process.exit(1);
});
