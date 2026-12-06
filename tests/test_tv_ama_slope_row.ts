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
    assert.ok(html.includes('logarithmic: left = 1 (off), right = 0.021'), 'EMA knob documents the log range');
    assert.ok(html.includes('function asEmaToSlider(') && html.includes('function asSliderToEma('), 'log mapping helpers');
    assert.deepStrictEqual(slider('as-persist'), { min: 0, max: 10 });
    // maxS position is log-mapped to 0.05 → 0.2 %/bar.
    assert.deepStrictEqual(slider('as-max-s'), { min: 0, max: 1000 });
    assert.ok(html.includes('Max slope %/bar used to scale the tilt, logarithmic'), 'maxS knob documents the log range');
    assert.ok(html.includes('function asMaxSToSlider(') && html.includes('function asSliderToMaxS('), 'maxS log mapping helpers');
    assert.deepStrictEqual(slider('as-max-asym'), { min: 0.15, max: 0.55 });
    assert.ok(/id="as-max-asym"[^>]*step="0\.001"/.test(html), 'maxAsym step reaches the 0.333 code default precisely');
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
        maxS: asConst('DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT', 0.05, 0.2),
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
    assert.ok(html.includes('slopePersistBars: asOverride.slopePersistBars'), 'persist feeds the replay');
    assert.ok(html.includes('maxSlopePct: asOverride.maxSlopePct'), 'maxS feeds the replay');
    assert.ok(html.includes('asOverride ? asOverride.maxAsymmetryFactor'), 'maxAsym feeds the tilt and sim range');
});

check('pool charts keep the row with default seeds', () => {
    const html = render(null);
    const payload = JSON.parse(html.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)![1]);
    assert.strictEqual(payload.amaSlopeKnobs.lb, MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS);
    assert.strictEqual(payload.amaSlopeKnobs.ema, MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA);
    assert.strictEqual(payload.amaSlopeKnobs.persist, MARKET_ADAPTER.AMA_SLOPE_PERSIST_BARS);
    assert.strictEqual(payload.amaSlopeKnobs.maxS, 0.1);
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
    assert.ok(html.includes('slopeDeltaThresholdPercent: (gridSimSlopeFactorPct / 100) * asOverride.maxSlopePct'),
        'grid sim replay should recompute threshold when maxS knob changes');
    assert.ok(html.includes('const slopeThr = (asOverride && Number.isFinite(gridSimSlopeFactorPct) && gridSimSlopeFactorPct > 0)'),
        'panel should display the effective knob-adjusted slope threshold');
});

console.log(`AMA-Slope row tests: ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
