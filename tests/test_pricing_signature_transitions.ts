const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Whitelist isolation: this suite rewrites the whitelist {} / test entries
// on whitelistFile(). Point it at a temp file BEFORE any project require
// (Config snapshots env at load; esmMockEntry re-execs and inherits env) —
// writing the real profiles file races the parallel runner, where another
// suite can snapshot the {} as its "original" and restore it over the
// operator's real entries, permanently wiping them.
const TEST_WHITELIST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-pricing-sig-wl-'));
process.env.DEXBOT_TEST_MARKET_ADAPTER_WHITELIST_FILE = path.join(TEST_WHITELIST_DIR, 'market_adapter_whitelist.json');

const { esmMockEntry, defineEsmMockAbs } = require('./helpers/esm_mocks');

// Compiled ESM namespaces are frozen, so chain_orders is replaced via loader
// hooks (same technique as test_cow_structural_resync): swappable functions
// resolve per-test overrides at CALL time via the Proxy.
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
            if (target[key] === value) {
                overrides.delete(key);
            } else {
                overrides.set(key, value);
            }
            return true;
        },
    });
}

const { BroadcastUncertainError } = require('../modules/dexbot_credential_client');
const chainOrdersModule = makeSwappableModule({
    BroadcastUncertainError,
    selectAccount: async () => {},
    setPreferredAccount: async () => {},
    resolveAccountId: async () => null,
    resolveAccountName: async () => null,
    readOpenOrders: async () => [],
    readOpenOrdersWithMeta: async () => ({ orders: [], truncated: false }),
    readOpenOrdersWithMetaSafe: async () => ({ orders: [], truncated: false }),
    readOpenOrdersGuarded: async () => [],
    readSingleOrder: async () => null,
    batchReadOrders: async () => [],
    listenForFills: async () => () => {},
    updateOrder: async () => { throw new Error('updateOrder not configured for this test'); },
    createOrder: async () => { throw new Error('createOrder not configured for this test'); },
    cancelOrder: async () => { throw new Error('cancelOrder not configured for this test'); },
    getOnChainAssetBalances: async () => ({}),
    getFillProcessingMode: async () => 'history',
    buildUpdateOrderOp: async () => { throw new Error('buildUpdateOrderOp not configured for this test'); },
    buildCreateOrderOp: async () => { throw new Error('buildCreateOrderOp not configured for this test'); },
    buildCancelOrderOp: async () => { throw new Error('buildCancelOrderOp not configured for this test'); },
    buildLiquidityPoolExchangeOp: async () => { throw new Error('buildLiquidityPoolExchangeOp not configured for this test'); },
    executeBatch: async () => ({ success: true, operation_results: [] }),
    findOverReducingUpdateOpError: async () => null,
    wasRecentlyOwnCancelled: () => false,
    recordOwnCancel: () => {},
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
], chainOrdersModule);

const { PATHS } = require('../modules/paths');
const { OrderManager } = require('../modules/order/manager');
const Grid = require('../modules/order/grid');
const storage = require('../modules/storage').getStorage();
const { setDerivePriceTestHook, persistGridSnapshot } = require('../modules/order/utils/system');
const { whitelistFile, resetMarketAdapterWhitelistCache } = require('../modules/market_adapter_whitelist');
const {
    applyPricingKeyReloadToContext,
    buildPricingSignature,
    buildLivePricingSignature,
    diffPricingSignatures,
    evaluatePricingSignature,
    normalizePricingSignature,
    pricingHintApplies,
    pricingRecoveryForConfig,
    resolveLivePricingConfigView
} = require('../modules/order/genesis_policy');
const { AccountOrders } = require('../modules/account_orders');
const { buildGenesisFromPriceLevels } = require('../modules/order/utils/math');
const DEXBot = require('../modules/dexbot_class').default;

// Pricing-geometry signature (retrospective §9.17 Stages 0-2): the operator
// inputs a generation was built from are stamped at generation, persisted in
// the snapshot debugInputs blob, and compared at startup + recovery reload.
// A mode switch (live pool/book <-> numeric pin, gridPrice source/preset,
// bounds, range whitelist) across a restart must regenerate instead of
// silently resuming the old rail; an unknown signature (legacy snapshot)
// must resume unchanged.

const BASE = {
    startPrice: 'pool',
    gridPrice: 'ama',
    minPrice: '2x',
    maxPrice: '2x',
    incrementPercent: 1,
    targetSpreadPercent: 2,
    coreOrders: { buy: 6, sell: 6 }
};

async function run() {
    // SIG-01: canonicalization — case/whitespace/unset/key-order do not diff,
    // unrelated (market/fund/name) fields are not part of the signature.
    {
        const a = buildPricingSignature({ ...BASE, minPrice: '2X', coreOrders: { sell: 6, buy: 6 }, botFunds: { buy: '100%' } }, { asymmetricBoundsWhitelisted: true });
        const b = buildPricingSignature({ ...BASE, coreOrders: { buy: 6, sell: 6 }, botFunds: { buy: '50%' }, name: 'renamed' }, { asymmetricBoundsWhitelisted: true });
        assert.deepStrictEqual(diffPricingSignatures(a, b), [], 'SIG-01: canonicalization collapses case/key-order/unrelated fields');
        assert.strictEqual(a.start, 'live:pool');
        assert.strictEqual(buildPricingSignature({ ...BASE, startPrice: undefined }).start, 'live:auto');
        assert.strictEqual(buildPricingSignature({ ...BASE, startPrice: undefined, priceMode: 'Book' }).start, 'live:book');
        assert.strictEqual(buildPricingSignature({ ...BASE, startPrice: 1000 }).start, 'n:1000');
        assert.strictEqual(buildPricingSignature({ ...BASE, gridPrice: undefined }).gridPrice, '__start__');
        assert.strictEqual(buildPricingSignature({ ...BASE, minPrice: undefined }).minPrice, '__unset__');
        console.log('✓ SIG-01 passed');
    }

    // SIG-02: structural transitions diff in exactly the expected fields.
    {
        const live = buildPricingSignature(BASE, { asymmetricBoundsWhitelisted: true });
        const numeric = buildPricingSignature({ ...BASE, startPrice: 1000 }, { asymmetricBoundsWhitelisted: true });
        assert.deepStrictEqual(diffPricingSignatures(live, numeric), ['start'], 'SIG-02: pool->numeric diff is start only');
        assert.ok(diffPricingSignatures(live, buildPricingSignature({ ...BASE, gridPrice: 'ama2' })).includes('gridPrice'), 'SIG-02: gridPrice preset diff');
        assert.ok(diffPricingSignatures(live, buildPricingSignature(BASE, { asymmetricBoundsWhitelisted: false })).includes('asymmetricBounds'), 'SIG-02: range whitelist diff');
        assert.ok(diffPricingSignatures(live, buildPricingSignature({ ...BASE, maxPrice: '3x' })).includes('maxPrice'), 'SIG-02: bound diff');
        assert.ok(diffPricingSignatures(live, buildPricingSignature({ ...BASE, edgeOrders: { buy: 2, sell: 0 } })).includes('edgeOrders'), 'SIG-02: edge diff');
        console.log('✓ SIG-02 passed');
    }

    // SIG-03: normalize rejects malformed/foreign rows (UNKNOWN, not mismatch).
    {
        const good = buildPricingSignature(BASE, { asymmetricBoundsWhitelisted: false });
        assert.deepStrictEqual(normalizePricingSignature(good), good, 'SIG-03: roundtrip');
        assert.strictEqual(normalizePricingSignature(null), null);
        assert.strictEqual(normalizePricingSignature('pool'), null);
        assert.strictEqual(normalizePricingSignature({ ...good, v: 2 }), null);
        assert.strictEqual(normalizePricingSignature({ ...good, asymmetricBounds: 'yes' }), null);
        assert.strictEqual(normalizePricingSignature({ ...good, start: 42 }), null);
        console.log('✓ SIG-03 passed');
    }

    // SIG-04: verdict — unknown defers, known-equal matches, known-different mismatches.
    {
        const a = buildPricingSignature(BASE, {});
        const b = buildPricingSignature({ ...BASE, startPrice: 5 }, {});
        assert.strictEqual(evaluatePricingSignature(null, a).verdict, 'unknown');
        assert.strictEqual(evaluatePricingSignature(a, null).verdict, 'unknown');
        assert.strictEqual(evaluatePricingSignature(a, a).verdict, 'match');
        const mm = evaluatePricingSignature(a, b);
        assert.strictEqual(mm.verdict, 'mismatch');
        assert.deepStrictEqual(mm.fields, ['start']);
        console.log('✓ SIG-04 passed');
    }

    // SIG-05: live view recovers raw inputs from the pricing context after a
    // generation overwrote manager.config with resolved numerics.
    {
        const manager = {
            config: { startPrice: 1100, minPrice: 500, maxPrice: 2000, gridPrice: 'ama' },
            _lastGridPricingContext: {
                startPriceRaw: 'pool',
                startPriceResolved: 1100,
                configuredMinPrice: '2x',
                configuredMaxPrice: '2x'
            }
        };
        const view = resolveLivePricingConfigView(manager);
        assert.strictEqual(view.startPrice, 'pool', 'SIG-05: raw start recovered');
        assert.strictEqual(view.minPrice, '2x', 'SIG-05: raw min recovered');
        const live = buildLivePricingSignature(manager, false);
        assert.strictEqual(live.start, 'live:pool', 'SIG-05: live signature uses recovered raw mode');
        assert.strictEqual(buildLivePricingSignature(manager, null), null, 'SIG-05: unreadable whitelist -> unknown live signature');
        const fresh = { config: { startPrice: 'pool', minPrice: '2x', maxPrice: '2x' }, _lastGridPricingContext: null };
        assert.strictEqual(resolveLivePricingConfigView(fresh).startPrice, 'pool', 'SIG-05: no context -> passthrough');
        console.log('✓ SIG-05 passed');
    }

    // SIG-05b: a partial pricing-key reload updates the context PER KEY —
    // defined keys replace their fields, omitted keys keep the hint (the
    // whole-hint clear stranded omitted keys as fixed-numeric pins).
    {
        const ctx: Record<string, unknown> = {
            startPriceRaw: 'pool', startPriceResolved: 1100,
            configuredMinPrice: '2x', configuredMaxPrice: '2x',
        };
        applyPricingKeyReloadToContext(ctx, { minPrice: '3x' });
        assert.strictEqual(ctx.configuredMinPrice, '3x', 'SIG-05b: defined minPrice replaces its context field');
        assert.strictEqual(ctx.configuredMaxPrice, '2x', 'SIG-05b: omitted maxPrice keeps its context field');
        assert.strictEqual(pricingHintApplies(ctx, 1100), true, 'SIG-05b: hint still applies to the retained resolved start');
        applyPricingKeyReloadToContext(ctx, { startPrice: 'book' });
        assert.strictEqual(ctx.startPriceRaw, 'book', 'SIG-05b: redefined string mode records raw');
        assert.ok(Number.isNaN(Number(ctx.startPriceResolved)), 'SIG-05b: string mode records no numeric resolved value');
        assert.strictEqual(pricingHintApplies(ctx, 1100), false, 'SIG-05b: string mode never recovers over a numeric config');
        applyPricingKeyReloadToContext(ctx, { startPrice: 1200 });
        assert.strictEqual(pricingHintApplies(ctx, 1200), true, 'SIG-05b: numeric redefinition records itself as resolved');
        console.log('✓ SIG-05b passed');
    }

    // SIG-05c: per-key recovery — a reload redefining startPrice as a string
    // mode must not strand omitted bounds at their stale resolved numerics:
    // min/max recover independently when the config still holds exactly the
    // numerics the context resolved to, and never over a redefined bound.
    {
        const ctx: Record<string, unknown> = {
            startPriceRaw: 'pool', startPriceResolved: 1100,
            configuredMinPrice: '2x', configuredMaxPrice: '2x',
            minPriceResolved: 500, maxPriceResolved: 2000,
        };
        applyPricingKeyReloadToContext(ctx, { startPrice: 'book' });
        const config = { startPrice: 'book', minPrice: 500, maxPrice: 2000 };
        const recovered = pricingRecoveryForConfig(ctx, config);
        assert.strictEqual(recovered.startPrice, undefined, 'SIG-05c: string startPrice is not recovered over the entry value');
        assert.strictEqual(recovered.minPrice, '2x', 'SIG-05c: omitted min recovers from the retained resolved numeric');
        assert.strictEqual(recovered.maxPrice, '2x', 'SIG-05c: omitted max recovers from the retained resolved numeric');
        const view = resolveLivePricingConfigView({ config, _lastGridPricingContext: ctx });
        assert.strictEqual(view.startPrice, 'book', 'SIG-05c: view keeps the redefined start mode');
        assert.strictEqual(view.minPrice, '2x', 'SIG-05c: view recovers the omitted min bound');

        // A redefined numeric bound records itself as resolved and recovers
        // as itself (never the stale relative multiplier).
        applyPricingKeyReloadToContext(ctx, { minPrice: 700 });
        assert.strictEqual(ctx.minPriceResolved, 700, 'SIG-05c: numeric min redefinition records its resolved marker');
        assert.strictEqual(
            pricingRecoveryForConfig(ctx, { ...config, minPrice: 700 }).minPrice,
            700,
            'SIG-05c: redefined numeric min recovers as the new pin'
        );
        // A redefined string bound is never overwritten by the old hint.
        applyPricingKeyReloadToContext(ctx, { minPrice: '3x' });
        assert.ok(Number.isNaN(Number(ctx.minPriceResolved)), 'SIG-05c: string min redefinition records no resolved numeric');
        assert.strictEqual(
            pricingRecoveryForConfig(ctx, { ...config, minPrice: '3x' }).minPrice,
            undefined,
            'SIG-05c: redefined string min is not recovered over'
        );
        console.log('✓ SIG-05c passed');
    }

    // SIG-06..08: generation stamps, persist roundtrip, loadGrid restore.
    const runId = `pricing-sig-${process.pid}`;
    const wlFile = whitelistFile();
    const wlOriginal = fs.existsSync(wlFile) ? fs.readFileSync(wlFile, 'utf8') : null;
    const snapshotFiles: string[] = [];
    const writeSnapshot = (botKey: string, center = 1000) => {
        const file = path.join(PATHS.ORDERS_DIR, `${botKey}.dynamicgrid.json`);
        storage.ensureDir(PATHS.ORDERS_DIR);
        storage.writeJSON(file, {
            gridCenterPrice: center, centerPrice: center, amaCenterPrice: center,
            gridPriceOffsetPct: 0.8,
            dynamicWeights: { trend: 'UP', slopeOffset: 0.1, maxSlopeOffset: 0.5, maxAsymmetryFactor: 0.35 },
            updatedAt: new Date().toISOString()
        });
        snapshotFiles.push(file);
        return file;
    };
    const makeManager = async (botKey: string, startPrice: unknown) => {
        const manager = new OrderManager({
            assetA: 'TESTA', assetB: 'TESTB', botKey, startPrice, gridPrice: 'ama',
            minPrice: '2x', maxPrice: '2x', incrementPercent: 1, targetSpreadPercent: 2,
            weightDistribution: { buy: 0.5, sell: 0.5 }, botFunds: { buy: '100%', sell: '100%' },
            coreOrders: { buy: 6, sell: 6 }
        });
        manager.assets = {
            assetA: { id: '1.3.1', symbol: 'TESTA', precision: 5 },
            assetB: { id: '1.3.2', symbol: 'TESTB', precision: 5 }
        };
        (manager as any)._initializeAssets = async () => {};
        await manager.setAccountTotals({ buy: 1000000, sell: 1000000, buyFree: 1000000, sellFree: 1000000 });
        return manager;
    };
    try {
        storage.writeJSON(wlFile, { whitelist: { [`${runId}-live`]: { ama: true, dynamicWeight: true, asymmetricBounds: true }, [`${runId}-numeric`]: { ama: true, dynamicWeight: true, asymmetricBounds: true } } });
        resetMarketAdapterWhitelistCache();

        // SIG-06: live generation stamps live mode + range whitelist.
        const liveKey = `${runId}-live`;
        writeSnapshot(liveKey);
        const liveManager = await makeManager(liveKey, 'pool');
        setDerivePriceTestHook(async () => 1100);
        try { await Grid.initializeGrid(liveManager); } finally { setDerivePriceTestHook(null); }
        const liveStamp = (liveManager as any)._pricingSignature;
        assert.strictEqual(liveStamp.start, 'live:pool', 'SIG-06: live stamp start');
        assert.strictEqual(liveStamp.gridPrice, 's:ama', 'SIG-06: live stamp gridPrice');
        assert.strictEqual(liveStamp.asymmetricBounds, true, 'SIG-06: live stamp captures generation-time whitelist');

        // SIG-06b: numeric generation stamps the pin; cross-mode verdict mismatches on start.
        const numericKey = `${runId}-numeric`;
        writeSnapshot(numericKey);
        const numericManager = await makeManager(numericKey, 1000);
        await Grid.initializeGrid(numericManager);
        const numericStamp = (numericManager as any)._pricingSignature;
        assert.strictEqual(numericStamp.start, 'n:1000', 'SIG-06: numeric stamp start');
        const cross = evaluatePricingSignature(liveStamp, buildLivePricingSignature(numericManager, true));
        assert.strictEqual(cross.verdict, 'mismatch', 'SIG-06: live->numeric restart verdict');
        assert.deepStrictEqual(cross.fields, ['start'], 'SIG-06: only start differs across the switch');
        const sameLive = evaluatePricingSignature(liveStamp, buildLivePricingSignature(liveManager, true));
        assert.strictEqual(sameLive.verdict, 'match', 'SIG-06: same-mode restart (resolved config recovered) matches');
        console.log('✓ SIG-06 passed');

        // SIG-06c: generation under an UNREADABLE whitelist stamps nothing
        // (null), never a collapsed-defaults `false` a later readable
        // startup would mismatch spuriously. Unreadability is simulated by
        // replacing the (isolated temp) whitelist document with garbage —
        // a present-but-unparsable file caches `false`. A MISSING file is
        // a definitive empty whitelist (readable) since the 1.9.0 fix, so
        // it must not be used to simulate unreadability here.
        const unreadableKey = `${runId}-unreadable`;
        writeSnapshot(unreadableKey);
        const unreadableManager = await makeManager(unreadableKey, 'pool');
        const wlSaved = fs.existsSync(wlFile) ? fs.readFileSync(wlFile, 'utf8') : null;
        fs.writeFileSync(wlFile, '{not json', 'utf8');
        resetMarketAdapterWhitelistCache();
        setDerivePriceTestHook(async () => 1100);
        try {
            await Grid.initializeGrid(unreadableManager);
        } finally {
            setDerivePriceTestHook(null);
            if (wlSaved == null) { try { fs.unlinkSync(wlFile); } catch {} } else fs.writeFileSync(wlFile, wlSaved, 'utf8');
            resetMarketAdapterWhitelistCache();
        }
        assert.strictEqual((unreadableManager as any)._pricingSignature, null, 'SIG-06c: unreadable whitelist -> no stamp written');
        console.log('✓ SIG-06c passed');

        // SIG-06d: generation-level per-key recovery — a bots.json reload
        // that redefines startPrice as a string mode while omitting the
        // bounds leaves the resolved numerics in config; the next
        // generation must recover the configured relative bounds from the
        // context, not generate against the stale resolved numerics.
        {
            const ctxBefore = (unreadableManager as any)._lastGridPricingContext;
            assert.strictEqual(ctxBefore.configuredMinPrice, '2x', 'SIG-06d: first generation recorded the configured min');
            assert.ok(Number.isFinite(Number(ctxBefore.minPriceResolved)), 'SIG-06d: first generation recorded the resolved min numeric');
            (unreadableManager as any).config.startPrice = 'book';
            setDerivePriceTestHook(async () => 1100);
            try {
                await Grid.initializeGrid(unreadableManager);
            } finally {
                setDerivePriceTestHook(null);
            }
            const ctxAfter = (unreadableManager as any)._lastGridPricingContext;
            assert.strictEqual(ctxAfter.startPriceRaw, 'book', 'SIG-06d: redefined string start mode stands');
            assert.strictEqual(ctxAfter.configuredMinPrice, '2x', 'SIG-06d: omitted min bound recovered per-key despite the string start redefinition');
            assert.strictEqual(ctxAfter.configuredMaxPrice, '2x', 'SIG-06d: omitted max bound recovered per-key despite the string start redefinition');
            console.log('✓ SIG-06d passed');
        }

        // SIG-07: persist roundtrip through the snapshot debugInputs blob + clearGrid clears it.
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot2-pricing-sig-'));
        try {
            const db = new AccountOrders({ botKey: liveKey, profilesPath: path.join(tempDir, `${liveKey}.json`) });
            await db.syncMeta({ name: 'Pricing Sig Bot', assetA: 'TESTA', assetB: 'TESTB', active: true, botIndex: 0 } as any);
            const persisted = await persistGridSnapshot(liveManager, db);
            assert.strictEqual(persisted, true, 'SIG-07: snapshot persist succeeds');
            assert.deepStrictEqual(db.loadPricingSignature(true), liveStamp, 'SIG-07: stamp roundtrips through debugInputs');
            await db.clearGrid();
            assert.strictEqual(db.loadPricingSignature(true), null, 'SIG-07: clearGrid wipes the stamp with the generation');
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
        console.log('✓ SIG-07 passed');

        // SIG-08: loadGrid restores the stamp onto the loading manager.
        const resumedManager = await makeManager(`${runId}-live`, 'pool');
        (resumedManager as any)._initializeAssets = async () => {};
        await Grid.loadGrid(
            resumedManager,
            [...(liveManager as any).orders.values()],
            (liveManager as any).boundaryIdx ?? null,
            (liveManager as any)._genesis,
            { pricingSignature: liveStamp }
        );
        assert.deepStrictEqual((resumedManager as any)._pricingSignature, liveStamp, 'SIG-08: loadGrid restores stamp');
        console.log('✓ SIG-08 passed');

        // SIG-08b: loadGrid adoption drops a pricing context stamped with a
        // DIFFERENT generation hash (it would otherwise win the next
        // persist's basis fields for the adopted generation), and keeps a
        // context stamped with the adopted generation's own hash.
        const liveHash = (liveManager as any)._genesis?.priceLevelsHash;
        assert.ok(typeof liveHash === 'string' && liveHash, 'SIG-08b: generation carries a genesis hash');
        (resumedManager as any)._lastGridPricingContext = { startPriceRaw: 'pool', startPriceResolved: 1100, genesisHash: 'some-other-generation' };
        await Grid.loadGrid(
            resumedManager,
            [...(liveManager as any).orders.values()],
            (liveManager as any).boundaryIdx ?? null,
            (liveManager as any)._genesis,
            { pricingSignature: liveStamp }
        );
        assert.strictEqual((resumedManager as any)._lastGridPricingContext, null, 'SIG-08b: stale-generation context cleared on adoption');
        (resumedManager as any)._lastGridPricingContext = { startPriceRaw: 'pool', startPriceResolved: 1100, genesisHash: liveHash };
        await Grid.loadGrid(
            resumedManager,
            [...(liveManager as any).orders.values()],
            (liveManager as any).boundaryIdx ?? null,
            (liveManager as any)._genesis,
            { pricingSignature: liveStamp }
        );
        assert.ok((resumedManager as any)._lastGridPricingContext, 'SIG-08b: same-generation context retained on adoption');
        console.log('✓ SIG-08b passed');
    } finally {
        for (const file of snapshotFiles) { try { storage.unlink(file); } catch {} }
        resetMarketAdapterWhitelistCache();
        if (wlOriginal == null) { try { storage.unlink(wlFile); } catch {} } else fs.writeFileSync(wlFile, wlOriginal, 'utf8');
        resetMarketAdapterWhitelistCache();
    }

    // SIG-09..11: startup gate via _finishStartupSequence seams.
    const LIVE_CONFIG = {
        botKey: 'test_pricing_sig_startup',
        startPrice: 1000, gridPrice: 'ama', minPrice: '2x', maxPrice: '2x',
        incrementPercent: 0.5, targetSpreadPercent: 2, coreOrders: { buy: 6, sell: 6 }
    };
    const liveStampForStartup = buildPricingSignature({ ...LIVE_CONFIG, startPrice: 'pool' }, { asymmetricBoundsWhitelisted: false });
    const matchStampForStartup = buildPricingSignature(LIVE_CONFIG, { asymmetricBoundsWhitelisted: false });

    async function runStartupCase(persistedPricingSignature: any) {
        const logs: string[] = [];
        let decideCalls = 0;
        let loadGridCalls = 0;
        let placeInitialCalls = 0;
        const bot: any = new DEXBot({
            botKey: LIVE_CONFIG.botKey, dryRun: true, startPrice: 1000, assetA: 'TESTA', assetB: 'BTS',
            incrementPercent: 0.5, weightDistribution: { sell: 0.5, buy: 0.5 }, botFunds: { buy: 1, sell: 1 }
        });
        bot._log = (msg: string) => { logs.push(String(msg)); };
        bot._warn = (msg: string) => { logs.push(String(msg)); };
        bot._handlePendingTriggerReset = async () => false;
        bot._setupTriggerFileDetection = async () => {};
        bot._setupCreditRuntime = async () => {};
        bot._setupBlockchainFetchInterval = () => {};
        bot._isOpenOrdersSyncLoopEnabled = () => false;
        bot._runGridMaintenance = async () => {};
        bot._persistAndRecoverIfNeeded = async () => {};
        bot._executeBatchIfNeeded = async () => ({ skippedNoActions: true, hadRotation: false });
        bot._skipEmptyReadConfirmDelay = true;
        bot._listenForFillsHook = async () => async () => {};
        bot._readOpenOrdersHook = async () => [];
        bot.placeInitialOrders = async () => { placeInitialCalls++; };
        bot.shutdown = async () => {};
        bot._gridModule = {
            loadGrid: async () => { loadGridCalls++; },
            initializeGrid: async () => {}
        };
        bot._gridReconcileModule = {
            attemptResumePersistedGridByPriceMatch: async () => ({ resumed: false }),
            decideStartupGridAction: async () => { decideCalls++; return { shouldRegenerate: false }; },
            reconcileGridOrders: async () => ({ actions: [] })
        };
        bot.manager = {
            config: { ...LIVE_CONFIG },
            funds: { btsFeesOwed: 0 },
            logger: { log: () => {} },
            resetFunds: () => {},
            startBootstrap: () => {},
            finishBootstrap: () => {},
            _initializeAssets: async () => {},
            _fillProcessingLock: { acquire: async (fn: any) => await fn(), isLocked: () => false, getQueueLength: () => 0 },
            _fundLock: { acquire: async (fn: any) => await fn() },
            syncFromOpenOrders: async () => ({ filledOrders: [] }),
            synchronizeWithChain: async () => ({ filledOrders: [] }),
            fetchAccountTotals: async () => {},
            checkGridHealth: async () => ({ buyDustOrders: [], sellDustOrders: [] })
        };
        await bot._finishStartupSequence({
            persistedGrid: [{ id: 'slot-1', state: 'active', type: 'sell', price: 1100, size: 1, orderId: '' }],
            persistedBtsFeesOwed: 0,
            persistedBoundaryIdx: 0,
            persistedGenesis: buildGenesisFromPriceLevels(1000, 0.5, 1, [1000]),
            persistedPricingSignature
        });
        return { logs: logs.join('\n'), decideCalls, loadGridCalls, placeInitialCalls };
    }

    {
        const file = whitelistFile();
        const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
        storage.writeJSON(file, { whitelist: {} });
        resetMarketAdapterWhitelistCache();
        try {
            const mismatch = await runStartupCase(liveStampForStartup);
            assert.match(mismatch.logs, /\[PRICING-SIG\] Pricing geometry changed since snapshot \(fields: start\)/, 'SIG-09: mismatch logged with field');
            assert.strictEqual(mismatch.decideCalls, 0, 'SIG-09: gate regenerates before resume decision');
            assert.strictEqual(mismatch.loadGridCalls, 0, 'SIG-09: stale-mode grid never loaded');
            assert.strictEqual(mismatch.placeInitialCalls, 1, 'SIG-09: regeneration branch places fresh grid');
            console.log('✓ SIG-09 passed');

            const match = await runStartupCase(matchStampForStartup);
            assert.match(match.logs, /\[PRICING-SIG\] Pricing geometry unchanged/, 'SIG-10: match logged');
            assert.strictEqual(match.decideCalls, 1, 'SIG-10: resume decision runs');
            assert.strictEqual(match.loadGridCalls, 1, 'SIG-10: persisted grid loaded');
            assert.strictEqual(match.placeInitialCalls, 0, 'SIG-10: no regeneration');
            console.log('✓ SIG-10 passed');

            const legacy = await runStartupCase(null);
            assert.match(legacy.logs, /No comparable pricing signature/, 'SIG-11: legacy unknown logged');
            assert.strictEqual(legacy.loadGridCalls, 1, 'SIG-11: legacy snapshot resumes unchanged');
            console.log('✓ SIG-11 passed');
        } finally {
            resetMarketAdapterWhitelistCache();
            if (original == null) { try { storage.unlink(file); } catch {} } else fs.writeFileSync(file, original, 'utf8');
            resetMarketAdapterWhitelistCache();
        }
    }

    // SIG-12/13: recovery reload gate.
    function makeRecoveryBot(persistedStamp: any) {
        const bot: any = new DEXBot({
            botKey: 'test_pricing_sig_recovery', dryRun: false, startPrice: 1000, assetA: 'BTS', assetB: 'USD', incrementPercent: 0.5
        });
        bot.accountId = 'test-account';
        bot.account = 'test-account';
        bot.privateKey = 'test-private-key';
        bot.manager = {
            config: { botKey: 'test_pricing_sig_recovery', startPrice: 1000, gridPrice: 'ama', minPrice: '2x', maxPrice: '2x', incrementPercent: 0.5, targetSpreadPercent: 2, coreOrders: { buy: 6, sell: 6 } },
            assets: { assetA: { id: '1.3.0', precision: 8, symbol: 'BTS' }, assetB: { id: '1.3.121', precision: 5, symbol: 'USD' } },
            orders: new Map(),
            logger: { log: () => {}, logFundsStatus: () => {} },
            _gridLock: { acquire: async (fn: any) => fn(), isLocked: () => false, isReentrant: () => false },
            _fundLock: { acquire: async (fn: any) => fn(), isLocked: () => false, isReentrant: () => false },
            _fillProcessingLock: { acquire: async (fn: any) => fn(), isLocked: () => false, isReentrant: () => false },
            _syncLock: { acquire: async (fn: any) => fn(), isLocked: () => false, isReentrant: () => false, forceRelease: () => 0 },
            _applyOrderUpdate: async () => true,
            _initializeAssets: async () => {},
            resetFunds: () => {},
            pauseRecalcLogging: () => {},
            resumeRecalcLogging: () => {},
            pauseFundRecalc: () => {},
            resumeFundRecalc: async () => {},
            lockOrders: () => {},
            unlockOrders: () => {},
            startBroadcasting: () => {},
            stopBroadcasting: () => {},
            funds: { btsFeesOwed: 0 },
            boundaryIdx: 0,
            _restoreBoundary: (idx: any) => { bot.manager.boundaryIdx = idx; },
            syncFromOpenOrders: async () => ({ filledOrders: [], updatedOrders: [] }),
            persistGrid: async () => ({ isValid: true })
        };
        bot.accountOrders = {
            loadGrid: () => ([
                { id: 'slot-1', type: 'buy', price: 0.04, size: 200, orderId: '1.7.111' },
                { id: 'slot-2', type: 'sell', price: 0.06, size: 100, orderId: '1.7.222' }
            ]),
            loadBoundaryIdx: () => null,
            loadGenesis: () => buildGenesisFromPriceLevels(0.05, 1, 1, [0.04, 0.06]),
            loadPricingSignature: () => persistedStamp,
            loadGapEvacStreaks: () => null
        };
        return bot;
    }

    {
        const file = whitelistFile();
        const original = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
        storage.writeJSON(file, { whitelist: {} });
        resetMarketAdapterWhitelistCache();
        const origRead = chainOrdersModule.readOpenOrdersWithMeta;
        try {
            // SIG-12: known mismatch refuses the reload before any chain read/sync.
            let chainReads = 0;
            chainOrdersModule.readOpenOrdersWithMeta = async () => { chainReads++; return { orders: [], truncated: false }; };
            const mismatchBot = makeRecoveryBot(liveStampForStartup);
            let syncCalls = 0;
            const origSync = mismatchBot.manager.syncFromOpenOrders;
            mismatchBot.manager.syncFromOpenOrders = async (...args: any[]) => { syncCalls++; return origSync(...args); };
            const refused = await mismatchBot._recoverFromPersistedGrid();
            assert.strictEqual(refused.success, false, 'SIG-12: mismatched reload refused');
            assert.match(String(refused.reason), /pricing geometry mismatch \(start\)/, 'SIG-12: refusal reason names the field');
            assert.strictEqual(chainReads, 0, 'SIG-12: refusal happens before any chain read');
            assert.strictEqual(syncCalls, 0, 'SIG-12: refusal happens before sync');
            console.log('✓ SIG-12 passed');

            // SIG-13: unknown (legacy) stamp defers — reload proceeds past the gate.
            const origGuarded = chainOrdersModule.readOpenOrdersGuarded;
            chainOrdersModule.readOpenOrdersGuarded = async () => ([
                { id: '1.7.111', type: 'buy', price: 0.04, for_sale: 200 },
                { id: '1.7.222', type: 'sell', price: 0.06, for_sale: 100 }
            ]);
            const legacyBot = makeRecoveryBot(null);
            let legacySyncCalls = 0;
            const origLegacySync = legacyBot.manager.syncFromOpenOrders;
            legacyBot.manager.syncFromOpenOrders = async (...args: any[]) => { legacySyncCalls++; return origLegacySync(...args); };
            const proceeded = await legacyBot._recoverFromPersistedGrid();
            assert.doesNotMatch(String(proceeded.reason ?? ''), /pricing geometry mismatch/, 'SIG-13: legacy stamp is not a mismatch');
            assert.ok(legacySyncCalls > 0, 'SIG-13: reload proceeded to sync');
            chainOrdersModule.readOpenOrdersGuarded = origGuarded;
            console.log('✓ SIG-13 passed');
        } finally {
            chainOrdersModule.readOpenOrdersWithMeta = origRead;
            resetMarketAdapterWhitelistCache();
            if (original == null) { try { storage.unlink(file); } catch {} } else fs.writeFileSync(file, original, 'utf8');
            resetMarketAdapterWhitelistCache();
        }
    }

    console.log('✓ pricing signature transition tests passed');
}

run().then(() => {
    fs.rmSync(TEST_WHITELIST_DIR, { recursive: true, force: true });
    process.exit(0);
}).catch((err) => {
    fs.rmSync(TEST_WHITELIST_DIR, { recursive: true, force: true });
    console.error(err);
    process.exit(1);
});
