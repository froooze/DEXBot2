const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { AccountOrders, createBotKey } = require('../modules/account_orders');
const { OrderManager, utils } = require('../modules/order').default;
const { ORDER_TYPES, ORDER_STATES } = require('../modules/constants');

async function main() {
  const botConfig = { name: 'My Bot', assetA: 'ASSET.A', assetB: 'ASSET.B', active: true, botIndex: 0 };
  const botKey = createBotKey(botConfig, 0);
  const db = new AccountOrders({ botKey });

  await db.syncMeta(botConfig);

  const orders = [
    { id: '1', type: ORDER_TYPES.SELL, state: ORDER_STATES.VIRTUAL, size: 1, orderId: '' },
    { id: '2', type: ORDER_TYPES.SELL, state: ORDER_STATES.ACTIVE, size: 2, orderId: '1.7.1' },
    { id: '3', type: ORDER_TYPES.BUY, state: ORDER_STATES.VIRTUAL, size: 5, orderId: '' },
    { id: '4', type: ORDER_TYPES.BUY, state: ORDER_STATES.ACTIVE, size: 3, orderId: '1.7.2' },
    { id: '5', type: ORDER_TYPES.SPREAD, state: ORDER_STATES.VIRTUAL, size: 10, orderId: '' }
  ];

  await db.storeMasterGrid(orders);

  const res = db.getAssetBalances();
  assert(res, 'Expected non-null result');
  assert.strictEqual(res.assetA.virtual, 1, 'SELL virtual should be 1');
  assert.strictEqual(res.assetA.active, 2, 'SELL active should be 2');
  assert.strictEqual(res.assetB.virtual, 5, 'BUY virtual should be 5');
  assert.strictEqual(res.assetB.active, 3, 'BUY active should be 3');
  assert.strictEqual(res.meta.name, 'My Bot');

  const debugBotKey = createBotKey({ name: 'Debug Bot' }, 0);
  const tempOrdersDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot2-indexdb-'));
  try {
    const debugDb = new AccountOrders({
      botKey: debugBotKey,
      profilesPath: path.join(tempOrdersDir, `${debugBotKey}.json`)
    });
    const manager = new OrderManager({
      name: 'Debug Bot',
      botKey: debugBotKey,
      assetA: 'ASSET.A',
      assetB: 'ASSET.B',
      privateKey: 'should-not-persist',
      botHmacSecret: 'should-not-persist'
    });
    manager.accountOrders = debugDb;
    manager.assets = {
      assetA: { symbol: 'ASSET.A', precision: 5 },
      assetB: { symbol: 'ASSET.B', precision: 5 }
    };
    manager.accountTotals = { buy: 10, sell: 20, buyFree: 8, sellFree: 18 };
    // Retired pivot-mid knobs must never be re-emitted into the debug config
    // snapshot; the live TTL must survive.
    manager.config.gridLimits = {
        LAST_FILL_PIVOT_TTL_MS: 86400000,
        LAST_FILL_PIVOT_WRONG_SIDE_TOLERANCE_STEPS: 99,
        LAST_FILL_PIVOT_MAX_MID_DISTANCE_STEPS: 99,
        LAST_FILL_PIVOT_MARKET_FRESH_MS: 99,
    };
    manager._lastGridPricingContext = {
      gridPrice: 1.1,
      configuredMinPrice: '2x',
      configuredMaxPrice: '2x',
      rangeScalingFactor: 0.1
    };
    manager.funds.btsFeesOwed = 0.01;

    await utils.persistGridSnapshot(manager, debugDb);

    const debugEntry = debugDb._loadData();
    assert(debugEntry.debugInputs, 'Expected debug input snapshot to persist');
    assert.strictEqual(debugEntry.debugInputs.config.assetA, 'ASSET.A');
    assert.strictEqual(debugEntry.debugInputs.config.gridPrice, 1.1);
    assert.strictEqual(debugEntry.debugInputs.config.configuredMinPrice, '2x');
    assert.strictEqual(debugEntry.debugInputs.config.configuredMaxPrice, '2x');
    assert.strictEqual(debugEntry.debugInputs.config.rangeScalingFactor, 0.1);
    assert.strictEqual(debugEntry.debugInputs.config.recenteredOnLiveMarket, false, 'generation basis flag persists (absent pricing flag = AMA-based)');
    assert.strictEqual(debugEntry.debugInputs.accountTotals.buyFree, 8);
    assert.strictEqual(debugEntry.debugInputs.pricing, undefined);
    assert.strictEqual(debugEntry.debugInputs.assets, undefined);
    assert.strictEqual(debugEntry.debugInputs.boundaryIdx, undefined);
    assert.strictEqual(debugEntry.debugInputs.orderCount, undefined);
    assert.strictEqual(debugEntry.debugInputs.botKey, undefined);
    assert.strictEqual(debugEntry.debugInputs.runtimeState, undefined);
    assert.strictEqual(debugEntry.debugInputs.config.privateKey, '[REDACTED]');
    assert.strictEqual(debugEntry.debugInputs.config.botHmacSecret, '[REDACTED]');
    const persistedLimits = debugEntry.debugInputs.config.gridLimits;
    assert.strictEqual(persistedLimits.LAST_FILL_PIVOT_TTL_MS, 86400000, 'the live TTL stays tunable');
    for (const dead of [
        'LAST_FILL_PIVOT_WRONG_SIDE_TOLERANCE_STEPS',
        'LAST_FILL_PIVOT_MAX_MID_DISTANCE_STEPS',
        'LAST_FILL_PIVOT_MARKET_FRESH_MS',
    ]) {
        assert.strictEqual(persistedLimits[dead], undefined, `${dead} is no longer persisted`);
    }

    // Legacy snapshots still on disk must also stop exposing the dead knobs.
    const legacyPath = path.join(tempOrdersDir, 'legacy-limits.json');
    fs.writeFileSync(legacyPath, JSON.stringify({
        meta: { key: 'legacy-limits' }, grid: [],
        debugInputs: { config: { gridLimits: {
            LAST_FILL_PIVOT_TTL_MS: 1234,
            LAST_FILL_PIVOT_WRONG_SIDE_TOLERANCE_STEPS: 7,
            LAST_FILL_PIVOT_MAX_MID_DISTANCE_STEPS: 7,
            LAST_FILL_PIVOT_MARKET_FRESH_MS: 7,
        } } },
    }));
    const legacyDb = new AccountOrders({ botKey: 'legacy-limits', profilesPath: legacyPath });
    const loaded = legacyDb.data.debugInputs.config.gridLimits;
    assert.strictEqual(loaded.LAST_FILL_PIVOT_TTL_MS, 1234, 'loading keeps the live TTL');
    assert.strictEqual(loaded.LAST_FILL_PIVOT_WRONG_SIDE_TOLERANCE_STEPS, undefined,
        'loading drops the inert wrong-side tolerance knob');
    assert.strictEqual(loaded.LAST_FILL_PIVOT_MAX_MID_DISTANCE_STEPS, undefined,
        'loading drops the inert distance knob');
    assert.strictEqual(loaded.LAST_FILL_PIVOT_MARKET_FRESH_MS, undefined,
        'loading drops the inert market-freshness knob');

    // Restart round-trip: a market-based generation persists its basis;
    // a fresh process (new AccountOrders instance, manager without a
    // pricing context — grid restored, not regenerated) must carry the
    // stored basis forward instead of erasing it with the live config.
    const basisPath = path.join(tempOrdersDir, 'basis.json');
    const basisDb = new AccountOrders({ botKey: 'basis-bot', profilesPath: basisPath });
    manager.accountOrders = basisDb;
    manager._lastGridPricingContext = {
      gridPrice: 2.2,
      configuredMinPrice: '1.5x',
      configuredMaxPrice: '1.5x',
      rangeScalingFactor: null,
      recenteredOnLiveMarket: true,
    };
    await utils.persistGridSnapshot(manager, basisDb);
    let basisEntry = basisDb._loadData();
    assert.strictEqual(basisEntry.debugInputs.config.recenteredOnLiveMarket, true, 'market-based generation persists basis flag');
    assert.strictEqual(basisEntry.debugInputs.config.rangeScalingFactor, null, 'retry tilt factor persists as null');

    const restartedDb = new AccountOrders({ botKey: 'basis-bot', profilesPath: basisPath });
    assert.deepStrictEqual(restartedDb.loadPersistedGridBasis(), {
      gridPrice: 2.2,
      configuredMinPrice: '1.5x',
      configuredMaxPrice: '1.5x',
      // Split diagnostics persist alongside the basis (null off-retry).
      liveRecenterAmaCenterPrice: null,
      liveRecenterDirection: null,
      liveRecenterNearSideShare: null,
      liveRecenterFarSideShare: null,
      rangeScalingFactor: null,
      recenteredOnLiveMarket: true,
    }, 'stored basis loads after restart');

    manager._lastGridPricingContext = null;
    manager.config.gridPrice = 'ama2';
    manager.config.minPrice = '1.5x';
    manager.config.maxPrice = '1.5x';
    await utils.persistGridSnapshot(manager, restartedDb);
    basisEntry = restartedDb._loadData();
    assert.strictEqual(basisEntry.debugInputs.config.recenteredOnLiveMarket, true, 'restore-persist preserves market-based flag');
    assert.strictEqual(basisEntry.debugInputs.config.rangeScalingFactor, null, 'restore-persist preserves null tilt factor');
    assert.strictEqual(basisEntry.debugInputs.config.configuredMinPrice, '1.5x', 'restore-persist preserves configured bounds');
    assert.strictEqual(basisEntry.debugInputs.config.gridPrice, 2.2, 'restore-persist keeps generation grid price, not the live operator mode');

    // Snapshot wipe deletes the basis with its generation, and a later
    // restore-persist must not resurrect it onto the rebuilt grid.
    await restartedDb.clearGrid();
    assert.strictEqual(restartedDb.loadPersistedGridBasis(), null, 'wipe deletes stored basis');
    await utils.persistGridSnapshot(manager, restartedDb);
    basisEntry = restartedDb._loadData();
    assert.strictEqual(basisEntry.debugInputs.config.recenteredOnLiveMarket, undefined, 'wiped basis flag is not resurrected by restore-persist');
    assert.strictEqual(basisEntry.debugInputs.config.rangeScalingFactor, undefined, 'wiped tilt factor is not resurrected');

    // Generation-persist with a pricing context that leaves fields
    // undefined fills them from the stored generation instead of
    // dropping the keys (which would read back as basis-unknown).
    manager._lastGridPricingContext = {
      gridPrice: 4.4,
      configuredMinPrice: '3x',
      configuredMaxPrice: '3x',
      rangeScalingFactor: 0.25,
      recenteredOnLiveMarket: false,
    };
    await utils.persistGridSnapshot(manager, restartedDb);
    manager._lastGridPricingContext = { gridPrice: 9.9 };
    await utils.persistGridSnapshot(manager, restartedDb);
    basisEntry = restartedDb._loadData();
    assert.strictEqual(basisEntry.debugInputs.config.gridPrice, 9.9, 'generation grid price wins over stored');
    assert.strictEqual(basisEntry.debugInputs.config.configuredMinPrice, '3x', 'undefined configured bounds fill from stored generation');
    assert.strictEqual(basisEntry.debugInputs.config.rangeScalingFactor, 0.25, 'undefined tilt factor fills from stored generation');

    // ...but a PROVEN generation change blocks the fill: a new generation
    // must not resurrect the previous generation's bounds.
    (manager as any)._genesis = { priceLevelsHash: 'gen-A', priceLevels: [1, 2] };
    manager._lastGridPricingContext = { gridPrice: 5.5, configuredMinPrice: '4x', configuredMaxPrice: '4x', rangeScalingFactor: 0.5, recenteredOnLiveMarket: false };
    await utils.persistGridSnapshot(manager, basisDb);
    (manager as any)._genesis = { priceLevelsHash: 'gen-B', priceLevels: [3, 4] };
    manager._lastGridPricingContext = { gridPrice: 6.6 };
    await utils.persistGridSnapshot(manager, basisDb);
    basisEntry = basisDb._loadData();
    assert.strictEqual(basisEntry.debugInputs.config.gridPrice, 6.6, 'new generation grid price wins');
    assert.strictEqual(basisEntry.debugInputs.config.configuredMinPrice, undefined, 'previous generation bounds are not resurrected across a proven generation change');
  } finally {
    fs.rmSync(tempOrdersDir, { recursive: true, force: true });
  }

  // Dust persistence tests removed — dust is cancelled immediately, no maps/timers.
  console.log('AccountOrders getAssetBalances tests passed');
  process.exit(0);
}

main().catch(err => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(2);
});
