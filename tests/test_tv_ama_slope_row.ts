const assert = require('assert');

console.log('Running TV AMA-Slope row tests');

const { generateHTML } = require('../analysis/tradingview/tradingview_uplot_chart_generator');
const { MARKET_ADAPTER, MARKET_ADAPTER_CODE_DEFAULTS } = require('../modules/constants');
const asConst = (key: string, lo: number, hi: number) => Math.max(lo, Math.min(hi, Number(MARKET_ADAPTER_CODE_DEFAULTS[key])));

let passed = 0;
let failed = 0;

function check(name: string, fn: () => void) {
    try {
        fn();
        passed++;
    } catch (err: any) {
        failed++;
        console.error(`  FAIL: ${name}`);
        console.error(`    ${err && err.message ? err.message : err}`);
    }
}

const start = Date.UTC(2026, 0, 1);
const candles = Array.from({ length: 120 }, (_unused, i) => {
    const base = 100 + i * 0.1;
    return [start + i * 3600_000, base, base + 1, base - 1, base + 0.2, 100 + i];
});
const meta = { assetA: { symbol: 'AAA' }, assetB: { symbol: 'BBB' }, intervalSeconds: 3600 };
const gridSim = {
    enabled: true,
    priceDeltaThresholdPercent: 1,
    slopeDeltaThresholdPercent: 0.008,
    slopeDeltaThresholdFactorPct: 10,
    slopeEnabled: true,
    rangeScalingEnabled: true,
    lookbackBars: 12,
    emaAlpha: 0.1,
    slopePersistBars: 3,
    maxSlopePct: 0.08,
    maxAsymmetryFactor: 0.4,
};

function render(sim: any = gridSim) {
    return generateHTML({
        candles,
        meta,
        title: 'AMA-Slope row test',
        amaEnabled: true,
        grid: { minPrice: '0.5x', maxPrice: '2x' },
        gridSim: sim,
    } as any);
}

check('button sits next to Volume', () => {
    const html = render();
    const volume = html.indexOf('id="volume-toggle"');
    const as = html.indexOf('id="ama-slope-toggle"');
    assert.ok(volume > 0 && as > volume, 'AMA-Slope button must follow the Volume control in the primary row');
    assert.ok(html.includes('>AMA-Slope</button>'), 'button is labelled AMA-Slope');
});

check('third line exposes the five knobs with the requested bounds', () => {
    const html = render();
    const row = html.indexOf('id="ama-slope-row"');
    assert.ok(row > 0, 'third toolbar line exists');
    const slider = (id: string) => {
        const m = html.match(new RegExp(`<input type="range" id="${id}" min="([^"]+)" max="([^"]+)"`));
        assert.ok(m, `${id} slider exists`);
        return { min: Number(m![1]), max: Number(m![2]) };
    };
    assert.deepStrictEqual(slider('as-lb'), { min: 1, max: 24 });
    // EMA position is log-mapped to alpha 1 (left) → 0.0206 (right).
    assert.deepStrictEqual(slider('as-ema'), { min: 0, max: 1000 });
    assert.ok(html.includes('logarithmic: left = 1 (off), right = 0.0206'), 'EMA knob documents the log range');
    assert.ok(html.includes('function asEmaToSlider(') && html.includes('function asSliderToEma('), 'log mapping helpers');
    assert.deepStrictEqual(slider('as-persist'), { min: 0, max: 10 });
    // maxS position is log-mapped to DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT_MIN → 0.2 %/bar.
    assert.deepStrictEqual(slider('as-max-s'), { min: 0, max: 1000 });
    assert.ok(html.includes('Max slope %/bar used to scale the tilt, logarithmic'), 'maxS knob documents the log range');
    assert.ok(html.includes('function asMaxSToSlider(') && html.includes('function asSliderToMaxS('), 'maxS log mapping helpers');
    assert.deepStrictEqual(slider('as-max-asym'), { min: 0.15, max: 0.55 });
    assert.ok(/id="as-max-asym"[^>]*step="0\.001"/.test(html), 'maxAsym step reaches the 0.35 code default precisely');
});

check('knob seeds come from the resolved gridSim config', () => {
    const html = render();
    const payload = JSON.parse(html.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)![1]);
    assert.deepStrictEqual(payload.amaSlopeKnobs, { lb: 12, ema: 0.1, persist: 3, maxS: 0.08, maxAsym: 0.4 });
    assert.ok(/<input type="range" id="as-lb"[^>]*value="12"/.test(html), 'lookback slider seed');
    assert.ok(html.includes('id="as-ema-val"'), 'EMA value label');
});

check('default markers and reset use constants, not the bot config', () => {
    const html = render();
    const payload = JSON.parse(html.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)![1]);
    assert.deepStrictEqual(payload.amaSlopeDefaults, {
        lb: asConst('DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS', 1, 24),
        ema: asConst('DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA', MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA_MIN, 1),
        persist: asConst('AMA_SLOPE_PERSIST_BARS', 0, 10),
        maxS: asConst('DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT', MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT_MIN, 0.2),
        maxAsym: asConst('ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR', 0.15, 0.55),
    });
    const defaults = payload.amaSlopeDefaults;
    assert.strictEqual(defaults.lb, MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS, 'lb code default, not the bot-config seed');
    assert.strictEqual(defaults.persist, MARKET_ADAPTER_CODE_DEFAULTS.AMA_SLOPE_PERSIST_BARS, 'persist code default, not the general-settings value');
    assert.strictEqual(defaults.maxAsym, MARKET_ADAPTER_CODE_DEFAULTS.ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR, 'maxAsym code default');
    assert.ok(html.includes(`id="as-lb-val" data-default="${defaults.lb}"`), 'lb marker from constants');
    assert.ok(html.includes(`id="as-max-asym-val" data-default="${defaults.maxAsym}"`), 'maxAsym marker from constants');
    assert.ok(html.includes('as-default-tick" style="left:calc(8px + '), 'default tick is aligned to the thumb centre');
    assert.ok(html.includes('asNum(asDefaults.lb,') && !/asNum\(asKnobs\.lb,\s*\d+\)/.test(html.slice(html.indexOf('function resetAmaSlopeKnobs'), html.indexOf('function resetAmaSlopeKnobs') + 700)),
        'reset reads constants defaults, not the bot-config seeds');
});

check('separate knob pills, left reset button and default markers', () => {
    const html = render();
    assert.ok(html.includes('id="ama-slope-reset"'), 'reset button on the left of the row');
    assert.strictEqual((html.match(/class="indicator ama-slope-knob"/g) || []).length, 5, 'each knob has its own separated control');
    assert.strictEqual((html.match(/class="as-default-tick"/g) || []).length, 5, 'each slider marks its default');
    assert.strictEqual((html.match(/class="as-val" id="as-[^"]+-val" data-default=/g) || []).length, 5, 'each value label knows its default');
    assert.ok(html.includes('classList.toggle(\'is-default\''), 'current default is highlighted');
    assert.ok(html.includes('resetAmaSlopeKnobs()'), 'reset restores all five knobs');
});

check('activation lights up the range-scaling chart', () => {
    const html = render();
    const handler = html.match(/asToggleInit\.addEventListener\('click'[\s\S]{0,450}/);
    assert.ok(handler, 'toggle handler exists');
    for (const flag of ['currentAmaEnabled = true', 'currentRangeEnabled = true', 'currentRangeScaleEnabled = true']) {
        assert.ok(handler![0].includes(flag), `${flag} in AMA-Slope activation`);
    }
});

check('controls are persisted and drive both compute paths', () => {
    const html = render();
    for (const key of ['amaSlopePanelVisible', 'amaSlopeLb', 'amaSlopeEma', 'amaSlopePersist', 'amaSlopeMaxS', 'amaSlopeMaxAsym']) {
        assert.ok(html.includes(`${key}: currentAmaSlope`), `${key} saved in localStorage`);
    }
    assert.ok(html.includes('function amaSlopeOverride()'), 'one override source feeds all consumers');
    assert.ok(html.includes("id('as-lb').value") || html.includes("getElementById('as-lb').value"), 'slider hydration');
    assert.ok(html.includes("'as-max-asym'].forEach"), 'slider input listeners');
    assert.ok(html.includes('slopePersistBars: slopeKnobs.slopePersistBars'), 'persist feeds the replay');
    assert.ok(html.includes('maxSlopePct: slopeKnobs.maxSlopePct'), 'maxS feeds the replay');
    assert.ok(html.includes('const maxAsym = slopeKnobs.maxAsymmetryFactor'), 'maxAsym feeds the tilt and sim range');
});

check('pool charts keep the row with default seeds', () => {
    const html = render(null);
    const payload = JSON.parse(html.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)![1]);
    assert.strictEqual(payload.amaSlopeKnobs.lb, MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS);
    assert.strictEqual(payload.amaSlopeKnobs.ema, MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA);
    assert.strictEqual(payload.amaSlopeKnobs.persist, MARKET_ADAPTER.AMA_SLOPE_PERSIST_BARS);
    assert.strictEqual(payload.amaSlopeKnobs.maxS, MARKET_ADAPTER_CODE_DEFAULTS.DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT);
});

check('persist preview honors slope arm and reuses replay accepted slope', () => {
    const html = render();
    assert.ok(html.includes('const gridSimSlopeArmed = !!(gridSimCfg && gridSimCfg.slopeEnabled === true && Number.isFinite(gridSimSlopeDeltaThr) && gridSimSlopeDeltaThr > 0);'),
        'range-band persist gate requires an armed slope trigger when gridSimCfg exists');
    assert.ok(/: \(!gridSimCfg \? \([\d.]+ \/ 100\) \* maxSlope : NaN\);/.test(html),
        'disabled/absent slope trigger in gridSimCfg must not get a fake fallback threshold');
    assert.ok(html.includes('const baseSim = gridSimCfg ? buildGridSimSeries(baseAma) : null;'),
        'sim is built whenever gridSim config is available so band can match replay');
    assert.ok(html.includes('computeRangeBand(baseAma, baseSim ? baseSim.acceptedSlopePct : null, baseSim ? baseSim.center : null)'),
        'range band reuses replay accepted slope and center whenever sim is available');
});

check('range band always uses sim accepted slope so AMA-price 1% rule re-seeds tilt', () => {
    const html = render();
    assert.ok(html.includes('const bandPersistSeries = (Array.isArray(persistedSlopeSeries) && persistedSlopeSeries.length === n)'),
        'band should use sim accepted slope series whenever available, not only when persist gate is active');
    assert.ok(html.includes('if (bandPersistSeries) {'),
        'band should prefer replay accepted slope before fallback gate logic');
    assert.ok(html.includes('The band tilt must follow the replay\'s accepted slope baseline'),
        'comment should document AMA-price re-seed + slope persistence overlay');
    assert.ok(html.includes('1% AMA-price reset steps are the standard'),
        'range band should center on replay accepted center to reflect 1% price steps');
});

check('slope delta threshold follows 8%-of-max factor from config/constants', () => {
    const html = render();
    assert.ok(html.includes('const gridSimSlopeFactor = Number(gridSimCfg && gridSimCfg.slopeDeltaThresholdFactorPct);'),
        'band should read the slope threshold factor from gridSim config');
    assert.ok(html.includes('(gridSimSlopeFactor / 100) * maxSlope'),
        'armed band threshold should be recomputed as factor% of maxS knob');
    assert.ok(html.includes('slopeDeltaThresholdPercent: (gridSimSlopeFactorPct / 100) * slopeKnobs.maxSlopePct'),
        'grid sim replay should recompute threshold when maxS knob changes');
    assert.ok(html.includes('const slopeThr = Number.isFinite(gridSimSlopeFactorPct) && gridSimSlopeFactorPct > 0'),
        'panel should display the effective knob-adjusted slope threshold');
});

check('simulated range tilt is gated on the bot range-scaling flag', () => {
    const html = render();
    assert.ok(html.includes('const rangeScalingEnabled = gridSimCfg.rangeScalingEnabled === true'),
        'sim range reads the resolved rangeScalingEnabled flag, not slopeEnabled alone');
    assert.ok(html.includes('gridSimCfg.rangeScalingEnabled == null && gridSimCfg.slopeEnabled === true'),
        'pre-flag payloads fall back to slopeEnabled (which implies range scaling)');
    assert.ok(html.includes("if (rangeScalingEnabled && (trend === 'UP' || trend === 'DOWN')"),
        'tilt applies only when range scaling is enabled for the bot');
    const payload = JSON.parse(html.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)![1]);
    assert.strictEqual(payload.gridSim.rangeScalingEnabled, true, 'flag reaches the page payload');
    const off = JSON.parse(render({ ...gridSim, rangeScalingEnabled: false }).match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)![1]);
    assert.strictEqual(off.gridSim.rangeScalingEnabled, false, 'disabled flag reaches the page payload');
});

check('SMA and EMA periods default to 250 and respect explicit values', () => {
    const payload = JSON.parse(render().match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)![1]);
    assert.strictEqual(payload.smaPeriod, 250, 'SMA default start value');
    assert.strictEqual(payload.emaPeriod, 250, 'EMA default start value');
    const explicit = JSON.parse(generateHTML({
        candles, meta, title: 'explicit periods', smaPeriod: 90, emaPeriod: 40,
    } as any).match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)![1]);
    assert.strictEqual(explicit.smaPeriod, 90, 'explicit SMA period wins');
    assert.strictEqual(explicit.emaPeriod, 40, 'explicit EMA period wins');
    const html = render();
    assert.ok(html.includes('Number(payload.smaPeriod || 250)'), 'in-page SMA fallback matches');
    assert.ok(html.includes('Number(payload.emaPeriod || 250)'), 'in-page EMA fallback matches');
    assert.ok(html.includes('Math.round(period || 250)'), 'computeEMA falsy-period fallback matches the 250 default');
    assert.ok(html.includes("getElementById('ema-period').value) || 250"), 'EMA input-sync fallback matches the 250 default');
});

check('reset badges scale with pxRatio (device px, not raw CSS px)', () => {
    const html = render();
    // Canvas coords are device pixels and uPlot scales its own fonts by
    // the global pxRatio; a raw '13px' font renders at half size on retina.
    // Badge geometry must therefore be multiplied by that ratio.
    assert.ok(html.includes('Number(uPlot.pxRatio) > 0'), 'badge geometry reads the global uPlot pxRatio (instances do not carry it)');
    assert.ok(html.includes('Number(window.devicePixelRatio) > 0'), 'devicePixelRatio fallback when uPlot.pxRatio is unset');
    assert.ok(html.includes('const badgeFontPx = Math.round(14 * pxRatio);'), 'badge intended size is 14 CSS px, scaled to device px');
    assert.ok(html.includes("u.ctx.font = '700 ' + badgeFontPx + 'px Segoe UI, sans-serif';"), 'badge font uses the scaled size');
    assert.ok(html.includes('u.ctx.fillRect(x + 2 * pxRatio, labelY - badgeBoxH / 2, w, badgeBoxH);'), 'badge box uses scaled geometry');
    assert.ok(html.includes('u.ctx.arc(x, yC, 4 * pxRatio, 0, Math.PI * 2);'), 'reset tick dot scaled');
    assert.ok(!html.includes("u.ctx.font = '700 13px"), 'no unscaled raw-px badge font remains');
    assert.ok(html.includes('const emphasis = 0.75;'), 'ΔP and ΔR lines share the same 0.75 alpha');
    assert.ok(html.includes('u.ctx.setLineDash([6 * pxRatio, 3 * pxRatio]);'), 'both reset lines dashed with scaled dash');
    assert.ok(!html.includes('GRID_RESET_REASON.price ? []'), 'no solid ΔP line remains');
});

check('overlays compute on the bot orientation and reciprocate for the opposite view', () => {
    const html = render();
    // Overlays compute on the payload-stamped compute orientation (the bot's
    // own pair orientation when attached) and map onto displayed buckets by
    // end-row time; the opposite view reciprocates sampled values
    // (upper/lower swapped) so bending/range-scaling mirror instead of
    // recomputing nonlinear indicators on the other orientation's closes.
    assert.ok(html.includes("const amaComputeMode = payload.amaComputeMode === 'inverse' ? 'inverse' : 'normal';"), 'compute orientation comes from the payload stamp');
    assert.ok(html.includes('"amaComputeMode":"normal"'), 'payload carries amaComputeMode (defaults to payload orientation)');
    assert.ok(html.includes("computeAMA(baseState.candles, currentAmaConfig())"), 'AMA computes on the compute-orientation series in both views');
    assert.ok(html.includes('const baseState = getSeriesState(amaComputeMode);'), 'compute series is the stamped orientation');
    assert.ok(html.includes('function sampleSeriesByEndRow'), 'overlay sampling maps displayed buckets onto compute rows by time');
    assert.ok(html.includes('sampleSeriesByEndRow(baseAma, baseState.candles, currentSeriesCandles, aggregated.idxs)'), 'AMA sampled at each displayed bucket end row');
    assert.ok(html.includes("if (normalizePairMode(currentPairMode) !== amaComputeMode) {"), 'reciprocal transform applies only in the opposite view');
    assert.ok(html.includes('const recip = (arr) => arr.map((v) => (Number.isFinite(v) && v > 0 ? 1 / v : null));'), 'reciprocal transform nulls non-positive values instead of passing them through');
    assert.ok(html.includes('const recipSwap = (upper, lower) => [recip(lower), recip(upper)];'), 'band reciprocal swaps upper/lower');
    assert.ok(html.includes("[currentRangeUpper, currentRangeLower] = recipSwap(currentRangeUpper, currentRangeLower);"), 'range band reciprocates with upper/lower swapped');
    assert.ok(html.includes("[currentSimUpper, currentSimLower] = recipSwap(currentSimUpper, currentSimLower);"), 'sim band reciprocates with upper/lower swapped');
    assert.ok(html.includes("closes: getSeriesState(amaComputeMode).closeValues"), 'SMA worker computes on compute-orientation closes');
});

check('overlay sampling by end row: same-orientation equivalence and dropped rows', () => {
    const html = render();
    const start = html.indexOf('function sampleSeriesByIndex');
    const end = html.indexOf('function deriveDisplayCandles');
    assert.ok(start >= 0 && end > start, 'sampling helpers present in generated chart');
    const factory = new Function(html.slice(start, end) + '; return { sampleSeriesByIndex, sampleSeriesByEndRow };') as any;
    const { sampleSeriesByIndex, sampleSeriesByEndRow } = factory();
    const rows = (times: number[]) => times.map((time) => ({ time }));
    const baseRows = rows([0, 3600, 7200, 10800]);
    const series = [10, 20, 30, 40];
    // Same orientation: display rows ARE the compute rows; end-row sampling
    // must equal index sampling on the aggregated idxs.
    assert.deepStrictEqual(
        sampleSeriesByEndRow(series, baseRows, baseRows, [1, 3]),
        sampleSeriesByIndex(series, [1, 3]),
        'same-orientation end-row sampling equals index sampling',
    );
    // Opposite view with the bucket's trailing row dropped by invertCandle
    // filtering: the bucket must sample its last SURVIVING row (7200 -> 30),
    // never the dropped trailing compute bar (10800 -> 40).
    const displayRows = rows([0, 3600, 7200]);
    assert.deepStrictEqual(
        sampleSeriesByEndRow(series, baseRows, displayRows, [1, 2]),
        [20, 30],
        'dropped trailing display row does not leak a later compute bar into the overlay',
    );
    assert.deepStrictEqual(
        sampleSeriesByEndRow(series, baseRows, rows([99999]), [0]),
        [null],
        'unknown display row time samples null',
    );
    assert.deepStrictEqual(
        sampleSeriesByEndRow([null, 20, 30, 40], baseRows, baseRows, [0]),
        [null],
        'null-valued series entries pass through as null positions',
    );
});

check('reset lines paint in drawAxes phase with source-over (not destination-over)', () => {
    const html = render();
    // Lines used to paint destination-over in the draw phase, onto the
    // finished bitmap; in real Firefox they vanished during scroll-zoom
    // while the source-over badges stayed. Lines now paint source-over in
    // drawAxes (before candles/series paint over them); the large band
    // fills keep their original draw-phase destination-over painting.
    assert.ok(html.includes("return { hooks: { drawAxes: [drawSimResetLines], draw: [drawSimBand, drawSimResetBadges] } };"), 'reset lines registered as a drawAxes hook, sim band + badges stay in draw');
    assert.ok(html.includes("return { hooks: { draw: [drawRangeBand] } };"), 'range band keeps its draw-phase painting');
    assert.ok(html.includes('priceOpts.plugins = [rangeBandPlugin(), gridResetPlugin(), plugin];'), 'grid-reset plugin precedes the candle plugin, so its drawAxes lines land before candles');
    assert.ok(html.includes("u.ctx.globalCompositeOperation = 'source-over';"), 'reset line painter uses source-over compositing');
    const linesStart = html.indexOf('function drawSimResetLines');
    const linesEnd = html.indexOf('function drawSimResetBadges');
    assert.ok(linesStart >= 0 && linesEnd > linesStart, 'drawSimResetLines defined before badges');
    assert.ok(!html.slice(linesStart, linesEnd).includes('destination-over'), 'reset line painter never uses destination-over');
});

check('reset badges label the trigger: ΔP price, ΔR range/slope, init bootstrap', () => {
    const html = render();
    assert.ok(html.includes("return '\u0394P';"), 'price trigger badge is ΔP');
    assert.ok(html.includes("return '\u0394R';"), 'slope/range trigger badge is ΔR');
    assert.ok(!html.includes("return '\u03941';"), 'generic Δ1 badge is gone');
    assert.ok(html.includes("gridSimReasonLabel(GRID_RESET_REASON.price)"), 'panel price count reuses the badge label');
    assert.ok(html.includes("gridSimReasonLabel(GRID_RESET_REASON.slope)"), 'panel range count reuses the badge label');
});

check('Orders overlay is off by default (toggle present but unchecked)', () => {
    const html = generateHTML({
        candles,
        meta,
        title: 'Orders default test',
        orders: { buys: [99], sells: [101] },
    } as any);
    assert.ok(html.includes('id="orders-toggle"'), 'Orders toggle renders when order data is present');
    assert.ok(!html.includes('id="orders-toggle" checked'), 'Orders checkbox is not checked by default');
    assert.ok(html.includes('state.ordersVisible ?? false'), 'in-page fallback defaults ordersVisible to false');
    assert.ok(!html.includes('state.ordersVisible ?? true'), 'no default-true ordersVisible fallback remains');
});

check('grid-sim panel has no last-reset / sim-from lines', () => {
    const html = render();
    assert.ok(!html.includes('bars ago'), 'last-reset line removed from the panel');
    assert.ok(!html.includes('sim from '), 'sim-from/warmup line removed from the panel');
    assert.ok(!html.includes('currentSimStartIdx'), 'dead bootstrap display-index state removed');
    assert.ok(html.includes('sim grid resets: '), 'panel still shows the reset counts');
});

console.log(`AMA-Slope row tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
