const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

// Whitelist isolation: this suite rewrites the whitelist {} on
// whitelistFile(). Point it at a temp file BEFORE any project require
// (Config snapshots env at load; esmMockEntry re-execs and inherits env) —
// writing the real profiles file races the parallel runner, where another
// suite can snapshot the {} as its "original" and restore it over the
// operator's real entries, permanently wiping them.
const TEST_WHITELIST_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-stale-geometry-wl-'));
process.env.DEXBOT_TEST_MARKET_ADAPTER_WHITELIST_FILE = path.join(TEST_WHITELIST_DIR, 'market_adapter_whitelist.json');

const { esmMockEntry, defineEsmMockAbs } = require('./helpers/esm_mocks');

// Compiled ESM namespaces are frozen, so chain_orders is replaced via loader
// hooks (same technique as test_pricing_signature_transitions): swappable
// functions resolve per-test overrides at CALL time via the Proxy.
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
const Grid = require('../modules/order/grid');
const storage = require('../modules/storage').getStorage();
const { whitelistFile, resetMarketAdapterWhitelistCache } = require('../modules/market_adapter_whitelist');
const { buildPricingSignature, evaluateStalePersistedGeometry } = require('../modules/order/genesis_policy');
const { buildGenesisFromPriceLevels, derivePriceLevels } = require('../modules/order/utils/math');
const DEXBot = require('../modules/dexbot_class').default;

// Startup stale-geometry gate: a restart whose OPERATOR pricing inputs are
// unchanged signature-matches and would resume the persisted rail blindly,
// even after the pool/AMA moved (or generation behavior changed across a
// deploy). The gate compares the persisted genesis bounds against the
// bounds a generation NOW would produce (live pool + current AMA snapshot,
// via grid.resolveLiveMarketExpectedBounds — the same resolver pieces
// initializeGrid generates with) and regenerates when they drift by more
// than one grid step. Unknown/failure defers to resume.

function close(a: number, b: number, tol = 1e-6): boolean {
    return Math.abs(Number(a) - Number(b)) <= Math.max(tol, Math.abs(Number(b)) * 1e-9);
}

async function run() {
    // EXPECT-01: pool outside AMA bounds -> 1:2 split expected bounds
    // (incident geometry: AMA 2405.58, pool 4598.06, 1.55x/1.55x, 0.3%).
    {
        const ama = 2405.58428794;
        const mp = 4598.0607975;
        const got = Grid.resolveLiveMarketExpectedBounds({
            amaCenterPrice: ama, marketPrice: mp,
            minPrice: '1.55x', maxPrice: '1.55x',
            incrementPercent: 0.3, nearSideShare: 1 / 3,
            requiredBuyLevels: 22, requiredSellLevels: 22,
        });
        assert(got, 'EXPECT-01: resolver returns bounds');
        assert.strictEqual(got.outsideAmaBounds, true, 'EXPECT-01: pool outside AMA bounds');
        assert.strictEqual(got.appliedSplit, true, 'EXPECT-01: split applies');
        assert(close(got.plainMinPrice, ama / 1.55), 'EXPECT-01: plain min is AMA-relative');
        assert(close(got.plainMaxPrice, ama * 1.55), 'EXPECT-01: plain max is AMA-relative');
        assert(close(got.expectedMinPrice, mp * Math.exp(-(2 / 3) * 2 * Math.log(1.55))), 'EXPECT-01: expected min is the 2/3 far side toward the AMA');
        assert(close(got.expectedMaxPrice, mp * Math.exp((1 / 3) * 2 * Math.log(1.55))), 'EXPECT-01: expected max is the shortened 1/3 near side');
        console.log('✓ EXPECT-01 passed');
    }

    // EXPECT-02: pool inside AMA bounds -> plain AMA-relative bounds.
    {
        const got = Grid.resolveLiveMarketExpectedBounds({
            amaCenterPrice: 1000, marketPrice: 1100,
            minPrice: '2x', maxPrice: '2x',
            incrementPercent: 0.5, nearSideShare: 1 / 3,
            requiredBuyLevels: 8, requiredSellLevels: 8,
        });
        assert(got && got.outsideAmaBounds === false && got.appliedSplit === false, 'EXPECT-02: inside keeps plain bounds');
        assert(close(got.expectedMinPrice, 500) && close(got.expectedMaxPrice, 2000), 'EXPECT-02: plain 2x bounds around AMA');
        console.log('✓ EXPECT-02 passed');
    }

    // EXPECT-03: mixed bounds outside -> relative side rebases 1:1 around
    // the market, numeric side untouched, no split.
    {
        const got = Grid.resolveLiveMarketExpectedBounds({
            amaCenterPrice: 1740, marketPrice: 3383,
            minPrice: 1000, maxPrice: '1.5x',
            incrementPercent: 0.3, nearSideShare: 1 / 3,
            requiredBuyLevels: 22, requiredSellLevels: 22,
        });
        assert(got && got.outsideAmaBounds === true && got.appliedSplit === false, 'EXPECT-03: mixed outside does not split');
        assert(close(got.expectedMinPrice, 1000), 'EXPECT-03: numeric min untouched');
        assert(close(got.expectedMaxPrice, 3383 * 1.5), 'EXPECT-03: relative max rebased 1:1 around market');
        console.log('✓ EXPECT-03 passed');
    }

    // EXPECT-04: numeric bound blocks the recenter -> plain bounds stand.
    {
        const got = Grid.resolveLiveMarketExpectedBounds({
            amaCenterPrice: 1740, marketPrice: 3383,
            minPrice: '1.5x', maxPrice: 3328.79,
            incrementPercent: 0.3, nearSideShare: 1 / 3,
            requiredBuyLevels: 22, requiredSellLevels: 22,
        });
        assert(got && got.recenterBlockedByNumeric === true, 'EXPECT-04: numeric max blocks recenter');
        assert(close(got.expectedMinPrice, 1740 / 1.5) && close(got.expectedMaxPrice, 3328.79), 'EXPECT-04: plain AMA bounds stand');
        assert.strictEqual(Grid.resolveLiveMarketExpectedBounds({ amaCenterPrice: 0, marketPrice: 100 }), null, 'EXPECT-04: invalid AMA -> null');
        console.log('✓ EXPECT-04 passed');
    }

    // EXPECT-05: whitelisted bot with snapshot tilt inputs -> expected
    // bounds are the TILTED AMA bounds (the AMA first pass keeps full
    // range scaling in live mode; removal is retry-only), plain fields
    // stay pre-tilt. Same dw inputs as the grid generation tilt test.
    {
        const got = Grid.resolveLiveMarketExpectedBounds({
            amaCenterPrice: 1000, marketPrice: 1100,
            minPrice: '2x', maxPrice: '2x',
            incrementPercent: 1, nearSideShare: 1 / 3,
            requiredBuyLevels: 8, requiredSellLevels: 8,
            rangeScalingWhitelisted: true,
            dynamicWeights: { trend: 'UP', slopeOffset: 0.1, maxSlopeOffset: 0.5, maxAsymmetryFactor: 0.35 },
        });
        assert(got && got.outsideAmaBounds === false && got.appliedSplit === false, 'EXPECT-05: inside keeps tilted bounds');
        assert(close(got.plainMinPrice, 500) && close(got.plainMaxPrice, 2000), 'EXPECT-05: plain fields stay pre-tilt AMA bounds');
        assert(close(got.expectedMinPrice, 535) && close(got.expectedMaxPrice, 2140), 'EXPECT-05: expected bounds are fully tilted');
        console.log('✓ EXPECT-05 passed');
    }

    // EXPECT-06: market INSIDE the bounds still lists the retry-pass split
    // as a candidate — generation retries on the live pool when the first
    // pass is short-sided against open orders, so a persisted split ladder
    // is current geometry, not stale. Outside-bounds predictions stay
    // primary-only (a plain ladder then IS stale).
    {
        const got = Grid.resolveLiveMarketExpectedBounds({
            amaCenterPrice: 1000, marketPrice: 1100,
            minPrice: '2x', maxPrice: '2x',
            incrementPercent: 1, nearSideShare: 1 / 3,
            requiredBuyLevels: 8, requiredSellLevels: 8,
        });
        assert(got && got.outsideAmaBounds === false && got.appliedSplit === false, 'EXPECT-06: inside keeps plain primary');
        const wantMin = 1100 * Math.exp(-(2 / 3) * 2 * Math.log(2));
        const wantMax = 1100 * Math.exp((1 / 3) * 2 * Math.log(2));
        assert(
            got.expectedBoundsCandidates.some((c) => close(c.minPrice, wantMin) && close(c.maxPrice, wantMax)),
            'EXPECT-06: inside-bounds candidates include the retry split geometry',
        );
        const outside = Grid.resolveLiveMarketExpectedBounds({
            amaCenterPrice: 1000, marketPrice: 3000,
            minPrice: '2x', maxPrice: '2x',
            incrementPercent: 1, nearSideShare: 1 / 3,
            requiredBuyLevels: 8, requiredSellLevels: 8,
        });
        assert(outside && outside.appliedSplit === true && outside.expectedBoundsCandidates.length <= 1,
            'EXPECT-06: outside-bounds primary is the split (plain ladder stays stale)');
        console.log('✓ EXPECT-06 passed');
    }

    // EXPECT-07: persisted-ladder level counts are another required-level
    // estimate — generation widened its split to the slot-N counts it saw,
    // which can differ from the gate's chain-row counts. A split widened to
    // exactly the persisted counts must appear as a candidate.
    {
        const got = Grid.resolveLiveMarketExpectedBounds({
            amaCenterPrice: 1000, marketPrice: 1100,
            minPrice: '1.2x', maxPrice: '1.2x',
            incrementPercent: 1, nearSideShare: 1 / 3,
            requiredBuyLevels: 8, requiredSellLevels: 8,
            persistedBuyLevels: 80, persistedSellLevels: 80,
        });
        assert(got && got.outsideAmaBounds === false, 'EXPECT-07: inside bounds');
        const wantMin = 1100 * Math.exp(-80 * -Math.log(1 - 1 / 100));
        const wantMax = 1100 * Math.exp(80 * Math.log(1 + 1 / 100));
        assert(
            got.expectedBoundsCandidates.some((c) => close(c.minPrice, wantMin) && close(c.maxPrice, wantMax)),
            'EXPECT-07: candidates include the split widened to the persisted level counts',
        );
        console.log('✓ EXPECT-07 passed');
    }

    // VERDICT-01: per-side one-step tolerance (genesis bounds are read from
    // extreme LEVELS, which sit up to one step inside the resolved bound).
    {
        const inc = 0.3;
        const downStep = -Math.log(1 - inc / 100);
        const upStep = Math.log(1 + inc / 100);
        const base = { genesisMinPrice: 1000, genesisMaxPrice: 2000, expectedMinPrice: 1000, expectedMaxPrice: 2000, incrementPercent: inc };
        assert.deepStrictEqual(evaluateStalePersistedGeometry(base), { verdict: 'match', fields: [] }, 'VERDICT-01: identical bounds match');
        assert.strictEqual(evaluateStalePersistedGeometry({ ...base, expectedMinPrice: 1000 * Math.exp(-downStep) }).verdict, 'match', 'VERDICT-01: exactly one down-step still matches');
        assert.deepStrictEqual(
            evaluateStalePersistedGeometry({ ...base, expectedMinPrice: 1000 * Math.exp(-downStep * 1.5) }),
            { verdict: 'stale', fields: ['minPrice'] },
            'VERDICT-01: >1 down-step on min is stale (minPrice only)'
        );
        assert.deepStrictEqual(
            evaluateStalePersistedGeometry({ ...base, expectedMaxPrice: 2000 * Math.exp(upStep * 2) }),
            { verdict: 'stale', fields: ['maxPrice'] },
            'VERDICT-01: >1 up-step on max is stale (maxPrice only)'
        );
        assert.strictEqual(evaluateStalePersistedGeometry({ ...base, genesisMinPrice: 0 }).verdict, 'unknown', 'VERDICT-01: invalid genesis bound is unknown');
        assert.strictEqual(evaluateStalePersistedGeometry({ ...base, incrementPercent: 0 }).verdict, 'unknown', 'VERDICT-01: invalid increment is unknown');
        console.log('✓ VERDICT-01 passed');
    }

    // VERDICT-02: a persisted ladder matching a CANDIDATE geometry (retry
    // split / guard hold) is current even when it differs from the primary
    // prediction by more than one step — without this the gate regenerates
    // the identical geometry on every restart. Unusable candidates are
    // ignored; a ladder matching nothing still verdicts stale on the
    // primary's fields.
    {
        const inc = 1;
        const splitMin = 1100 * Math.exp(-(2 / 3) * 2 * Math.log(2));
        const splitMax = 1100 * Math.exp((1 / 3) * 2 * Math.log(2));
        const params = {
            genesisMinPrice: splitMin, genesisMaxPrice: splitMax,
            expectedMinPrice: 500, expectedMaxPrice: 2000,
            incrementPercent: inc,
        };
        assert.strictEqual(evaluateStalePersistedGeometry(params).verdict, 'stale', 'VERDICT-02: split ladder vs plain primary alone is stale');
        assert.strictEqual(
            evaluateStalePersistedGeometry({ ...params, expectedBoundsCandidates: [{ minPrice: 1, maxPrice: 0 }, { minPrice: splitMin, maxPrice: splitMax }] }).verdict,
            'match',
            'VERDICT-02: candidate match wins (unusable candidates ignored)',
        );
        assert.deepStrictEqual(
            evaluateStalePersistedGeometry({ ...params, expectedBoundsCandidates: [{ minPrice: 900, maxPrice: 1200 }] }),
            { verdict: 'stale', fields: ['minPrice', 'maxPrice'] },
            'VERDICT-02: no candidate match -> stale on primary fields',
        );
        console.log('✓ VERDICT-02 passed');
    }

    // Integration: finishStartupSequence with fake bot seams (pattern from
    // test_pricing_signature_transitions SIG-09..11).
    const runId = `stale-geometry-${process.pid}`;
    const wlFile = whitelistFile();
    const wlOriginal = fs.existsSync(wlFile) ? fs.readFileSync(wlFile, 'utf8') : null;
    const snapshotFiles: string[] = [];

    const AMA = 2405.58428794;
    const POOL = 4598.0607975;
    const MULT = 1.55;
    const INC = 0.3;

    function writeAmaSnapshot(botKey: string) {
        const file = path.join(PATHS.ORDERS_DIR, `${botKey}.dynamicgrid.json`);
        storage.ensureDir(PATHS.ORDERS_DIR);
        storage.writeJSON(file, { gridCenterPrice: AMA, centerPrice: AMA, amaCenterPrice: AMA, gridPriceOffsetPct: 0 });
        snapshotFiles.push(file);
    }

    function oldSplitLevels() {
        // Pre-split 1:1 generation around the same pool.
        return derivePriceLevels(POOL, POOL / MULT, POOL * MULT, INC);
    }
    function freshSplitLevels() {
        const w = 2 * Math.log(MULT);
        return derivePriceLevels(POOL, POOL * Math.exp(-(2 / 3) * w), POOL * Math.exp((1 / 3) * w), INC);
    }

    async function runStartupCase(opts: {
        startPrice: unknown;
        genesisLevels: number[];
        derive: (() => Promise<number>) | null;
        withResolver: boolean;
    }) {
        const logs: string[] = [];
        let decideCalls = 0;
        let loadGridCalls = 0;
        let initializeCalls = 0;
        let placeInitialCalls = 0;
        let deriveCalls = 0;
        const botKey = `${runId}-case-${Math.random().toString(36).slice(2, 8)}`;
        writeAmaSnapshot(botKey);
        const config = {
            botKey, startPrice: opts.startPrice, gridPrice: 'ama',
            minPrice: `${MULT}x`, maxPrice: `${MULT}x`,
            incrementPercent: INC, targetSpreadPercent: 1.5,
            coreOrders: { buy: 20, sell: 20 },
            assetA: 'TESTA', assetB: 'TESTB',
        };
        const bot: any = new DEXBot({
            botKey, dryRun: true, startPrice: opts.startPrice, assetA: 'TESTA', assetB: 'TESTB',
            incrementPercent: INC, weightDistribution: { sell: 0.5, buy: 0.5 }, botFunds: { buy: 1, sell: 1 }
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
        bot._deriveLivePriceHook = async () => { deriveCalls++; return opts.derive ? opts.derive() : POOL; };
        bot._gridModule = {
            loadGrid: async () => { loadGridCalls++; },
            initializeGrid: async () => { initializeCalls++; },
            ...(opts.withResolver ? { resolveLiveMarketExpectedBounds: Grid.resolveLiveMarketExpectedBounds } : {}),
        };
        bot._gridReconcileModule = {
            attemptResumePersistedGridByPriceMatch: async () => ({ resumed: false }),
            decideStartupGridAction: async () => { decideCalls++; return { shouldRegenerate: false }; },
            reconcileGridOrders: async () => ({ actions: [] })
        };
        bot.manager = {
            config: { ...config },
            assets: { assetA: { id: '1.3.1', symbol: 'TESTA', precision: 5 }, assetB: { id: '1.3.2', symbol: 'TESTB', precision: 5 } },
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
            persistedGrid: [{ id: 'slot-0', state: 'active', type: 'buy', price: opts.genesisLevels[0], size: 1, orderId: '' }],
            persistedBtsFeesOwed: 0,
            persistedBoundaryIdx: 0,
            persistedGenesis: buildGenesisFromPriceLevels(POOL, INC, 4, opts.genesisLevels),
            persistedPricingSignature: buildPricingSignature(config, { asymmetricBoundsWhitelisted: false }),
        });
        return { logs: logs.join('\n'), decideCalls, loadGridCalls, initializeCalls, placeInitialCalls, deriveCalls };
    }

    try {
        storage.writeJSON(wlFile, { whitelist: {} });
        resetMarketAdapterWhitelistCache();

        // STALE-01: the restart case — signature matches (operator inputs
        // unchanged) but the persisted 1:1 genesis bounds no longer match
        // the current generation bounds (pool far outside AMA bounds, the
        // 1:2 split would apply now). Must regenerate without loading.
        {
            const r = await runStartupCase({ startPrice: 'pool', genesisLevels: oldSplitLevels(), derive: null, withResolver: true });
            assert.match(r.logs, /\[PRICING-SIG\] Pricing geometry unchanged/, 'STALE-01: signature matches (operator inputs unchanged)');
            assert.match(r.logs, /\[STALE-GEOMETRY\] Persisted grid bounds .* no longer match current generation bounds/, 'STALE-01: stale geometry logged');
            assert.match(r.logs, /outside AMA bounds, 1:2 split would apply/, 'STALE-01: outside-AMA split context logged');
            assert.strictEqual(r.loadGridCalls, 0, 'STALE-01: stale grid never loaded');
            assert.strictEqual(r.decideCalls, 0, 'STALE-01: regenerates before resume decision');
            assert.strictEqual(r.placeInitialCalls, 1, 'STALE-01: regeneration branch runs');
            assert.ok(r.deriveCalls >= 1, 'STALE-01: live pool derived by the gate');
            console.log('✓ STALE-01 passed');
        }

        // STALE-02: just-generated split grid, unchanged market/AMA -> MATCH,
        // resume decision proceeds and the persisted grid loads (no churn).
        {
            const r = await runStartupCase({ startPrice: 'pool', genesisLevels: freshSplitLevels(), derive: null, withResolver: true });
            assert.match(r.logs, /\[STALE-GEOMETRY\] Persisted grid bounds still match/, 'STALE-02: fresh split grid matches');
            assert.strictEqual(r.decideCalls, 1, 'STALE-02: resume decision runs');
            assert.strictEqual(r.loadGridCalls, 1, 'STALE-02: persisted grid loaded');
            assert.strictEqual(r.placeInitialCalls, 0, 'STALE-02: no regeneration');
            console.log('✓ STALE-02 passed');
        }

        // STALE-03: derivation failure defers to resume (never break startup).
        {
            const r = await runStartupCase({
                startPrice: 'pool', genesisLevels: oldSplitLevels(),
                derive: async () => { throw new Error('pool unavailable'); }, withResolver: true,
            });
            assert.strictEqual(r.loadGridCalls, 1, 'STALE-03: derive failure resumes persisted grid');
            assert.strictEqual(r.placeInitialCalls, 0, 'STALE-03: no regeneration on derive failure');
            console.log('✓ STALE-03 passed');
        }

        // STALE-04: fixed numeric pin is out of scope — no derivation, resume.
        {
            const r = await runStartupCase({ startPrice: POOL, genesisLevels: oldSplitLevels(), derive: null, withResolver: true });
            assert.strictEqual(r.deriveCalls, 0, 'STALE-04: numeric pin never derives a live price');
            assert.strictEqual(r.loadGridCalls, 1, 'STALE-04: numeric pin resumes persisted grid');
            console.log('✓ STALE-04 passed');
        }

        // STALE-05: resolver seam unavailable (mocked grid module) -> resume
        // without deriving (existing startup tests with partial grid mocks
        // keep their exact resume behavior).
        {
            const r = await runStartupCase({ startPrice: 'pool', genesisLevels: oldSplitLevels(), derive: null, withResolver: false });
            assert.strictEqual(r.deriveCalls, 0, 'STALE-05: no derivation when resolver unavailable');
            assert.strictEqual(r.loadGridCalls, 1, 'STALE-05: resumes when resolver unavailable');
            console.log('✓ STALE-05 passed');
        }
    } finally {
        resetMarketAdapterWhitelistCache();
        if (wlOriginal == null) { try { storage.unlink(wlFile); } catch {} } else fs.writeFileSync(wlFile, wlOriginal, 'utf8');
        resetMarketAdapterWhitelistCache();
        for (const file of snapshotFiles) {
            try { storage.unlink(file); } catch {}
        }
    }

    console.log('✓ startup stale-geometry gate tests passed');
}

run().then(() => {
    fs.rmSync(TEST_WHITELIST_DIR, { recursive: true, force: true });
    process.exit(0);
}).catch((err) => {
    fs.rmSync(TEST_WHITELIST_DIR, { recursive: true, force: true });
    console.error(err);
    process.exit(1);
});
