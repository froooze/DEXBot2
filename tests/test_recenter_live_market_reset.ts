const assert = require('assert');
const path = require('path');
const { PATHS } = require('../modules/paths');
const { OrderManager } = require('../modules/order/manager');
const Grid = require('../modules/order/grid');
const storage = require('../modules/storage').getStorage();
const { setDerivePriceTestHook } = require('../modules/order/utils/system');

const STALE_AMA_CENTER = 1740.89225891;
const LIVE_POOL_PRICE = 3383.86859581;

function snapshotFile(botKey: string): string {
    return path.join(PATHS.ORDERS_DIR, `${botKey}.dynamicgrid.json`);
}

function writeAmaSnapshot(botKey: string, center: number = STALE_AMA_CENTER): string {
    const file = snapshotFile(botKey);
    storage.ensureDir(PATHS.ORDERS_DIR);
    storage.writeJSON(file, {
        gridCenterPrice: center,
        centerPrice: center,
        amaCenterPrice: center,
        gridPriceOffsetPct: 0,
    });
    return file;
}

let seededOrderSeq = 0;
// Inject live on-chain orders (ACTIVE with an orderId, slot-N id, positive
// size) so the recenter rule sees real open orders. Replaces the frozen map
// with a mutable copy and bumps the grid version so the lazy type/state
// indexes rebuild from the injected entries.
function seedOpenOrders(manager: any, side: 'buy' | 'sell', count: number) {
    const next = new Map(manager.orders);
    for (let i = 0; i < count; i++) {
        const id = `slot-${10000 + seededOrderSeq}`;
        next.set(id, {
            id,
            type: side,
            state: 'active',
            orderId: `1.7.${900000 + seededOrderSeq}`,
            // Far outside any test ladder; only type/state/orderId/size are read.
            price: side === 'sell' ? 4000 : 1000,
            size: 1,
        });
        seededOrderSeq++;
    }
    manager.orders = next;
    manager._gridVersion += 1;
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
        // Ordinary rebuilds with a live-derived pool OUTSIDE the stale
        // AMA-relative bounds also recenter: regeneration recomputes from
        // config + AMA snapshot (no persisted ladder to preserve), so the
        // AMA-center fallback would build a grid excluding the market and
        // strand every live order priced around it. Live incident
        // 2026-12-09: an unflagged funds-ladder resync rebuilt around stale
        // AMA while the pool sat above the bound, repricing buys onto AMA
        // slots. In-bounds but rail-edge/short-sided generations retry too
        // when the startPrice is live-derived (no valid geometry to
        // preserve); a fixed numeric startPrice keeps the old behavior.
        {
            const key = `${runId}-ordinary`;
            files.push(writeAmaSnapshot(key));
            {
                const manager = await makeManager(key);
                (manager.config as any).startPrice = 'pool';
                setDerivePriceTestHook(async () => LIVE_POOL_PRICE);
                try {
                    await Grid.initializeGrid(manager);
                } finally {
                    setDerivePriceTestHook(null);
                }
                const levels = ((manager as any)._genesis.priceLevels as number[]).slice();
                const market = Number(manager.config.startPrice);
                assert(Math.abs(market - LIVE_POOL_PRICE) < 1e-8, 'pool derivation supplied the live market');
                assert(levels[0] <= market && market <= levels[levels.length - 1], 'ordinary rebuild with pool outside AMA bounds recenters on live pool');
                assert(Math.abs(Number((manager as any)._genesis.startPrice) - market) < 1e-8, 'ordinary outside-bounds rebuild center is live pool');
                assert.strictEqual(manager.config.gridPrice, 'ama2', 'operator gridPrice restored after ordinary recenter');
            }
            {
                // Fixed numeric startPrice outside the bounds: pinned-price
                // semantics keep the AMA-center fallback (test_grid_logic).
                const manager = await makeManager(key);
                await Grid.initializeGrid(manager);
                const levels = ((manager as any)._genesis.priceLevels as number[]).slice();
                const market = Number(manager.config.startPrice);
                assert(levels[levels.length - 1] < market, 'fixed numeric startPrice keeps AMA fallback on ordinary rebuild');
            }
        }

        // A second initializeGrid on the same manager without a bots.json
        // reload must still recognize the live-derived mode: the first call
        // leaves config.startPrice/min/max at resolved numerics, and the
        // pricing-context hint restores the raw operator values.
        {
            const key = `${runId}-no-reload`;
            files.push(writeAmaSnapshot(key));
            const manager = await makeManager(key);
            (manager.config as any).startPrice = 'pool';
            setDerivePriceTestHook(async () => LIVE_POOL_PRICE);
            try {
                await Grid.initializeGrid(manager);
                const firstCenter = Number((manager as any)._lastGridPricingContext?.gridPrice);
                assert(Math.abs(firstCenter - LIVE_POOL_PRICE) < 1e-6, 'first call recenters on live pool');
                // Tighten the AMA band: it still contains the pool but leaves
                // too few sell slots for the 20 open sells, so only a
                // recovered live mode retries.
                files.push(writeAmaSnapshot(key, (LIVE_POOL_PRICE / 1.5) * 1.01));
                seedOpenOrders(manager, 'sell', 20);
                await Grid.initializeGrid(manager);
            } finally {
                setDerivePriceTestHook(null);
            }
            const context = (manager as any)._lastGridPricingContext;
            assert(Math.abs(Number(context.gridPrice) - LIVE_POOL_PRICE) < 1e-6,
                'second call without reload recovers the live-derived mode and recenters');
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
        // bound leaves zero sell slots (imbalanced rail throw). A
        // live-derived startPrice retries around the live pool even without
        // the explicit flag (containment: no valid geometry to preserve);
        // a fixed numeric startPrice keeps the refusal.
        {
            const key = `${runId}-rail-edge`;
            files.push(writeAmaSnapshot(key));
            const staleMax = STALE_AMA_CENTER * 1.5; // 1.5x upper bound around stale AMA
            const poolNearTop = staleMax * 0.995; // inside bounds, ~1 slot of headroom
            {
                const manager = await makeManager(key);
                (manager.config as any).startPrice = 'pool';
                setDerivePriceTestHook(async () => poolNearTop);
                try {
                    await Grid.initializeGrid(manager);
                } finally {
                    setDerivePriceTestHook(null);
                }
                const center = Number((manager as any)._genesis?.startPrice);
                assert(Math.abs(center - poolNearTop) < 1e-8, 'ordinary rail-edge retry centers on live pool');
                const types = Array.from((manager as any).orders.values()).map((o: any) => o.type);
                assert(types.filter((t: string) => t === 'sell').length >= 20, 'ordinary rail-edge retry produces a full sell side');
                assert(types.filter((t: string) => t === 'buy').length >= 20, 'ordinary rail-edge retry produces a full buy side');
            }
            {
                const manager = await makeManager(key);
                (manager as any).config.startPrice = poolNearTop;
                await assert.rejects(
                    Grid.initializeGrid(manager),
                    /imbalanced rail/,
                    'fixed numeric startPrice at the upper bound keeps the imbalanced-rail refusal'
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

        // Short-sided generation: only retried when an OPEN order has no
        // slot. The configured core window is a ceiling, not a demand, so a
        // short rail with fewer open orders than the window keeps the AMA
        // geometry (an empty manager is the exception: state unknown, full
        // window required).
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
                (manager.config as any).startPrice = 'pool';
                seedOpenOrders(manager, 'sell', 20);
                setDerivePriceTestHook(async () => poolShortSide);
                try {
                    await Grid.initializeGrid(manager);
                } finally {
                    setDerivePriceTestHook(null);
                }
                const sides = countSides(manager);
                assert(sides.sell >= 20 && sides.buy >= 20, `open-order short-side retry restores both core sides (${JSON.stringify(sides)})`);
                const center = Number((manager as any)._genesis?.startPrice);
                assert(Math.abs(center - poolShortSide) < 1e-8, 'open-order short-side retry centers on live pool');
            }
            {
                // No grid loaded at all: open-order state is unknown (the
                // startup-regenerate path runs before syncFromOpenOrders), so
                // the configured window is required and a short rail retries.
                const manager = await makeManager(key);
                (manager.config as any).startPrice = 'pool';
                setDerivePriceTestHook(async () => poolShortSide);
                try {
                    await Grid.initializeGrid(manager);
                } finally {
                    setDerivePriceTestHook(null);
                }
                const context = (manager as any)._lastGridPricingContext;
                assert(Math.abs(Number(context.gridPrice) - poolShortSide) < 1e-6, 'empty manager falls back to the full window and recenters');
            }
            {
                // Few open orders that fit the short rail: still no recenter.
                const manager = await makeManager(key);
                (manager.config as any).startPrice = 'pool';
                seedOpenOrders(manager, 'sell', 3);
                setDerivePriceTestHook(async () => poolShortSide);
                try {
                    await Grid.initializeGrid(manager);
                } finally {
                    setDerivePriceTestHook(null);
                }
                const context = (manager as any)._lastGridPricingContext;
                assert(Math.abs(Number(context.gridPrice) - STALE_AMA_CENTER) < 1e-6, 'open orders that fit do not trigger a recenter');
            }
            {
                const manager = await makeManager(key);
                (manager as any).config.startPrice = poolShortSide;
                await Grid.initializeGrid(manager);
                const sides = countSides(manager);
                assert(sides.sell > 0 && sides.sell < 20, `fixed numeric start keeps short sell side (sell=${sides.sell})`);
            }
            {
                const manager = await makeManager(key);
                (manager as any).config.startPrice = poolShortSide;
                seedOpenOrders(manager, 'sell', 20);
                await Grid.initializeGrid(manager, { recenterOnLiveMarket: true });
                const sides = countSides(manager);
                assert(sides.sell >= 20 && sides.buy >= 20, `recenter retry restores both core sides (${JSON.stringify(sides)})`);
                const center = Number((manager as any)._genesis?.startPrice);
                assert(Math.abs(center - poolShortSide) < 1e-8, 'short-side retry centers on live pool');
            }
        }

        // Below-min relative bounds also recenter on explicit reset, and on
        // an ordinary rebuild (pool below the AMA-relative range is the
        // same outside-bounds containment failure).
        {
            const key = `${runId}-below-min`;
            files.push(writeAmaSnapshot(key));
            {
                const manager = await makeManager(key);
                (manager as any).config.startPrice = 500;
                await Grid.initializeGrid(manager, { recenterOnLiveMarket: true });
                const levels = ((manager as any)._genesis.priceLevels as number[]).slice();
                const market = Number(manager.config.startPrice);
                assert(levels[0] <= market && market <= levels[levels.length - 1], 'below-min market recentered on explicit reset');
            }
            {
                const manager = await makeManager(key);
                (manager.config as any).startPrice = 'pool';
                setDerivePriceTestHook(async () => 500);
                try {
                    await Grid.initializeGrid(manager);
                } finally {
                    setDerivePriceTestHook(null);
                }
                const levels = ((manager as any)._genesis.priceLevels as number[]).slice();
                const market = Number(manager.config.startPrice);
                assert(levels[0] <= market && market <= levels[levels.length - 1], 'below-min market recentered on ordinary rebuild');
            }
        }

        // Numeric hard bounds still block the ordinary outside-bounds retry:
        // the pool is never allowed to widen an operator numeric bound.
        {
            const key = `${runId}-ordinary-numeric-blocked`;
            files.push(writeAmaSnapshot(key));
            const manager = await makeManager(key);
            (manager.config as any).minPrice = 1479.46;
            (manager.config as any).maxPrice = 3328.79;
            (manager.config as any).startPrice = 'pool';
            setDerivePriceTestHook(async () => LIVE_POOL_PRICE);
            try {
                await Grid.initializeGrid(manager);
            } finally {
                setDerivePriceTestHook(null);
            }
            const levels = ((manager as any)._genesis.priceLevels as number[]).slice();
            const market = Number(manager.config.startPrice);
            assert(levels[levels.length - 1] < market, 'numeric hard bounds block ordinary-pooled recenter too');
            // Mixed bounds, ordinary pool-derived: the numeric max still
            // blocks the outside-bounds safety (only the relative side
            // may re-base).
            const mixed = await makeManager(key);
            (mixed.config as any).minPrice = '1.5x';
            (mixed.config as any).maxPrice = 3328.79; // blocks live market
            (mixed.config as any).startPrice = 'pool';
            setDerivePriceTestHook(async () => LIVE_POOL_PRICE);
            try {
                await Grid.initializeGrid(mixed);
            } finally {
                setDerivePriceTestHook(null);
            }
            const mixedLevels = ((mixed as any)._genesis.priceLevels as number[]).slice();
            assert(mixedLevels[mixedLevels.length - 1] < LIVE_POOL_PRICE, 'numeric hard max blocks ordinary mixed-bound recenter');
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
