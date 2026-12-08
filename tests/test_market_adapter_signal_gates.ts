'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { MARKET_ADAPTER } = require('../modules/constants');
const { computeAmaSlopeWeights } = require('../market_adapter/core/strategies/ama_slope_model');
const { calculateATR, computeATRSeries } = require('../market_adapter/core/strategies/atr/calculator');
const { computeVolatilityShift } = require('../market_adapter/core/strategies/volatility_shift');
const { KalmanTrendAnalyzer } = require('../analysis/trend_detection/kalman_trend_analyzer');
const { computeRegimeMultiplier } = require('../market_adapter/core/strategies/regime_gate');
const { getAmaWarmupBars } = require('../market_adapter/core/strategies/ama');
const { generateHTML } = require('../analysis/trend_detection/dynamic_weight_chart_generator');
const { generateHTML: generateVolatilityHTML } = require('../analysis/trend_detection/volatility_chart_generator');

console.log('Running market adapter signal gate tests');

function testAmaSlopeWarmupUsesSlowPeriod() {
    const erPeriod = MARKET_ADAPTER.AMAS[MARKET_ADAPTER.DEFAULT_AMA_KEY].erPeriod;
    const slowPeriod = MARKET_ADAPTER.AMAS[MARKET_ADAPTER.DEFAULT_AMA_KEY].slowPeriod;
    const fastPeriod = MARKET_ADAPTER.AMAS[MARKET_ADAPTER.DEFAULT_AMA_KEY].fastPeriod;
    const lookbackBars = MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS;
    const minBars = erPeriod + lookbackBars + 1;

    const shortSeries = new Array(minBars - 1).fill(100);
    const shortResult = computeAmaSlopeWeights(shortSeries, 0, {
        erPeriod,
        slowPeriod,
        fastPeriod,
        lookbackBars,
    });
    assert.strictEqual(shortResult.isReady, false, 'AMA slope should not be ready before minBars');

    const readySeries = new Array(minBars).fill(100);
    readySeries[minBars - 1] = 101;
    const readyResult = computeAmaSlopeWeights(readySeries, 0, {
        erPeriod,
        slowPeriod,
        fastPeriod,
        lookbackBars,
    });
    assert.strictEqual(readyResult.isReady, true, 'AMA slope should be ready at minBars');
}

function testAtrRejectsInvalidCandles() {
    const candles = [];
    for (let i = 0; i < 20; i++) {
        candles.push([i + 1, 1, 2 + (i * 0.01), 1, 1 + (i * 0.01), 10]);
    }
    candles[8] = [9, 1, Number.NaN, 1, 1.08, 10];

    const atr = calculateATR(candles, 3);
    assert.ok(Number.isFinite(atr), 'ATR should skip isolated invalid candles instead of disabling volatility');
    assert.ok(atr > 0, 'ATR should remain positive when enough valid candles are present');
}

function testAtrInvalidCandleBreaksTrueRangeChain() {
    const candles = [
        [1, 0, 101, 99, 100, 10],
        [2, 0, 101, 99, 100, 10],
        [3, 0, 101, 99, 100, 10],
        [4, 0, Number.NaN, Number.NaN, Number.NaN, 10],
        [5, 0, 201, 199, 200, 10],
        [6, 0, 201, 199, 200, 10],
        [7, 0, 201, 199, 200, 10],
    ];

    const atr = calculateATR(candles, 2);
    assert.strictEqual(atr, 2, 'ATR should restart after an invalid candle instead of carrying forward a stale close');
}

function testAtrSupportsObjectCandles() {
    const objectCandles = [
        { timestamp: 1, open: 100, high: 102, low: 98, close: 101 },
        { timestamp: 2, open: 101, high: 103, low: 99, close: 102 },
        { timestamp: 3, open: 102, high: 104, low: 100, close: 103 },
        { timestamp: 4, open: 103, high: 105, low: 101, close: 104 },
    ];
    const arrayCandles = objectCandles.map((c, i) => [c.timestamp, c.open, c.high, c.low, c.close, 0]);

    const expected = computeATRSeries(arrayCandles, 2);
    const actual = computeATRSeries(objectCandles, 2);
    assert.deepStrictEqual(actual, expected, 'ATR series should treat object candles the same as array rows');
    assert.ok(actual.some((v) => v > 0), 'ATR series should produce values for object candles');

    const atr = calculateATR(objectCandles, 2);
    assert.ok(Number.isFinite(atr) && atr > 0, 'calculateATR should accept object candles');

    // The browser-embedded copy runs the exact same function source and must
    // accept the object-shaped payload the research tool feeds it.
    const html = generateVolatilityHTML({
        allResults: objectCandles.map((c) => ({
            timestamp: c.timestamp,
            price: c.close,
            ama3Price: c.close,
            weightVariance: 0,
        })),
        candles: objectCandles,
        atrPeriod: 2,
    }, 'ATR Volatility Test');
    const embedded = evalVolatilitySharedFunctions(html);
    assert.deepStrictEqual(
        embedded.computeATRSeries(objectCandles, 2),
        expected,
        'embedded chart ATR should match the canonical module for object candles'
    );
}

function testAtrAllInvalidCandlesReturnNaN() {
    const invalidCandles = [];
    for (let i = 0; i < 10; i++) {
        invalidCandles.push([i + 1, 1, Number.NaN, Number.NaN, Number.NaN, 10]);
    }
    const atr = calculateATR(invalidCandles, 3);
    assert.ok(Number.isNaN(atr), 'ATR should be NaN when no valid true ranges exist so callers can disable the penalty');

    // Fewer than two valid consecutive rows yields no true range → NaN, not 0.
    const singleValid = [
        [1, 0, 101, 99, 100, 10],
        [2, 0, Number.NaN, Number.NaN, Number.NaN, 10],
        [3, 0, Number.NaN, Number.NaN, Number.NaN, 10],
        [4, 0, Number.NaN, Number.NaN, Number.NaN, 10],
    ];
    assert.ok(
        Number.isNaN(calculateATR(singleValid, 3)),
        'ATR should be NaN when fewer than two valid consecutive rows exist'
    );

    // Too few rows for the period is still a warmup 0, not NaN.
    assert.strictEqual(calculateATR([[1, 0, 101, 99, 100, 10], [2, 0, 101, 99, 100, 10]], 14), 0,
        'insufficient rows for the period should remain a warmup 0');
}

function testAtrDefaultsAndInvalidPeriodsStayAligned() {
    const candles = Array.from({ length: 50 }, (_, i) => [i, 100, 101, 99, 100, 1]);
    const periodDefault = MARKET_ADAPTER.DYNAMIC_WEIGHT_ATR_PERIOD_DEFAULT;
    const explicitDefaultSeries = computeATRSeries(candles, periodDefault);
    const explicitDefaultValue = calculateATR(candles, periodDefault);
    assert.deepStrictEqual(
        computeATRSeries(candles),
        explicitDefaultSeries,
        'computeATRSeries default period should match DYNAMIC_WEIGHT_ATR_PERIOD_DEFAULT'
    );
    assert.strictEqual(
        calculateATR(candles),
        explicitDefaultValue,
        'calculateATR default period should match DYNAMIC_WEIGHT_ATR_PERIOD_DEFAULT'
    );

    const invalidPeriods = [
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
        0,
        -1,
        '0',
        '-5',
        ' ',
        '',
        null,
        false,
        '24.4x',
    ];
    for (const invalidPeriod of invalidPeriods) {
        assert.deepStrictEqual(
            computeATRSeries(candles, invalidPeriod),
            explicitDefaultSeries,
            `invalid period ${String(invalidPeriod)} should fall back to the tuned computeATRSeries default`
        );
        assert.strictEqual(
            calculateATR(candles, invalidPeriod),
            explicitDefaultValue,
            `invalid period ${String(invalidPeriod)} should fall back to the tuned calculateATR default`
        );
    }

    // Runtime callers may supply numeric strings; preserve Math.round coercion.
    assert.deepStrictEqual(
        computeATRSeries(candles, String(periodDefault) as any),
        explicitDefaultSeries,
        'numeric-string periods should match an equivalent number'
    );
    assert.deepStrictEqual(
        computeATRSeries(candles, `${periodDefault}.4` as any),
        computeATRSeries(candles, periodDefault),
        'numeric-string periods should retain Math.round coercion'
    );
    assert.strictEqual(
        calculateATR(candles, `${periodDefault}.4` as any),
        explicitDefaultValue,
        'numeric-string periods should retain Math.round coercion in calculateATR'
    );
}

function testAtrSeriesExposesValidRangeCount() {
    const candles = [
        [1, 0, 101, 99, 100, 10],
        [2, 0, 102, 98, 101, 10],
        [3, 0, 103, 97, 102, 10],
        [4, 0, Number.NaN, Number.NaN, Number.NaN, 10],
        [5, 0, 202, 198, 200, 10],
        [6, 0, 203, 197, 201, 10],
        [7, 0, 204, 196, 202, 10],
        [8, 0, 205, 195, 203, 10], // 3rd TR in post-break segment -> ready
    ];

    const stats: any = {};
    const series = computeATRSeries(candles, 3, stats);
    assert.strictEqual(stats.validRanges, 5, 'stats.validRanges should count valid true ranges across the whole series (including post-break segments)');
    assert.strictEqual(series.length, candles.length, 'series length should still match input rows');
    assert.ok((series[series.length - 1] ?? 0) > 0, 'series should be ready once the post-break segment reaches period');

    // calculateATR uses the same path: mixed valid/invalid input stays finite.
    assert.ok(Number.isFinite(calculateATR(candles, 3)), 'calculateATR should remain finite when a segment is ready');

    // Embedded chart copy must accept the optional stats arg without changing behavior.
    const html = generateVolatilityHTML({
        allResults: candles.map((c, i) => ({
            timestamp: i + 1,
            price: c[4],
            ama3Price: c[4],
            weightVariance: 0,
        })),
        candles,
        atrPeriod: 3,
    }, 'ATR Stats Test');
    const embedded = evalVolatilitySharedFunctions(html);
    const embeddedStats: any = {};
    assert.deepStrictEqual(
        embedded.computeATRSeries(candles, 3, embeddedStats),
        series,
        'embedded chart ATR should match the canonical module when called with the stats out-param'
    );
    assert.strictEqual(embeddedStats.validRanges, 5, 'embedded chart ATR should populate the same stats out-param');

    // A trailing invalid row must not collapse a ready ATR to 0.
    const trailingInvalid = candles.concat([[9, 0, Number.NaN, Number.NaN, Number.NaN, 10]]);
    const trailingStats: any = {};
    const trailingSeries = computeATRSeries(trailingInvalid, 3, trailingStats);
    assert.strictEqual(trailingSeries[trailingSeries.length - 1], 0, 'invalid trailing row should be 0 in the series');
    assert.strictEqual(trailingStats.validRanges, 5, 'trailing invalid row should not add a valid range');
    assert.ok(
        Number.isFinite(trailingStats.atr) && trailingStats.atr > 0,
        'stats.atr should hold the last computed ATR despite the trailing invalid row'
    );
    assert.ok(
        Number.isFinite(calculateATR(trailingInvalid, 3)) && calculateATR(trailingInvalid, 3) > 0,
        'calculateATR should return the last ready ATR even when the final row is invalid'
    );
}

function testAtrUsesEmaSmoothingNotWilder() {
    // Distinguishes EMA(alpha=2/(P+1)) from Wilder/RMA(alpha=1/P).
    // TRs are [1, 2, 4, 8] (high==low==close). P=3 => EMA alpha = 0.5.
    // SMA seed (index 3, 3rd TR): (1+2+4)/3 = 7/3.
    // EMA step (index 4, 4th TR): 0.5*8 + 0.5*(7/3) = 31/6.
    // Wilder/RMA would give (7/3 * 2 + 8) / 3 = 38/9.
    const rows = [100, 101, 103, 107, 115].map((close, i) => [i, close, close, close, close, 0]);
    const series = computeATRSeries(rows, 3);
    assert.deepStrictEqual(series.slice(0, 3), [0, 0, 0], 'ATR should be in warmup before period TRs are available');
    assert.ok(Math.abs((series[3] ?? 0) - (7 / 3)) < 1e-12, `ATR SMA seed should be 7/3, got ${series[3]}`);
    assert.ok(Math.abs((series[4] ?? 0) - (31 / 6)) < 1e-12, `EMA-smoothed ATR should be 31/6, got ${series[4]}`);
    assert.ok(Math.abs((series[4] ?? 0) - (38 / 9)) > 1e-6, 'ATR must not use Wilder/RMA smoothing');
}

function testAtrScalarMatchesSeriesAfterBreakWarmup() {
    // Regression: after a chain break, calculateATR must not return a partial
    // new-segment warmup value when the current segment is not ready.
    // k = 0 partial TRs after break (first post-break candle establishes prevClose only).
    const k0 = [
        [1, 0, 101, 99, 100, 10],
        [2, 0, 102, 98, 101, 10],
        [3, 0, 103, 97, 102, 10], // ready for period 2
        [4, 0, Number.NaN, Number.NaN, Number.NaN, 10], // break
        [5, 0, 210, 190, 200, 10], // first valid after break, no TR yet
    ];
    assert.strictEqual(computeATRSeries(k0, 2).at(-1), 0, 'series should be warmup with 0 post-break TRs');
    assert.strictEqual(calculateATR(k0, 2), 0, 'calculateATR should return 0 with 0 post-break TRs');

    // k = 1 partial TR after break (period 2 needs 2 TRs).
    const k1 = [
        [1, 0, 101, 99, 100, 10],
        [2, 0, 102, 98, 101, 10],
        [3, 0, 103, 97, 102, 10], // ready for period 2
        [4, 0, Number.NaN, Number.NaN, Number.NaN, 10], // break
        [5, 0, 200, 200, 200, 10], // first valid after break, no TR
        [6, 0, 210, 190, 200, 10], // 1st TR in new segment (not ready)
    ];
    assert.strictEqual(computeATRSeries(k1, 2).at(-1), 0, 'series should be warmup with 1 post-break TR (period 2)');
    assert.strictEqual(calculateATR(k1, 2), 0, 'calculateATR should return 0 with 1 post-break TR (period 2)');

    // Same as k=1 but ending with a trailing invalid row after the partial rewarm.
    const k1TrailingInvalid = [
        [1, 0, 101, 99, 100, 10],
        [2, 0, 102, 98, 101, 10],
        [3, 0, 103, 97, 102, 10], // ready for period 2
        [4, 0, Number.NaN, Number.NaN, Number.NaN, 10], // break
        [5, 0, 200, 200, 200, 10], // first valid after break, no TR
        [6, 0, 210, 190, 200, 10], // 1st TR in new segment (not ready)
        [7, 0, Number.NaN, Number.NaN, Number.NaN, 10], // trailing invalid
    ];
    assert.strictEqual(computeATRSeries(k1TrailingInvalid, 2).at(-1), 0, 'series should be 0 when trailing invalid ends an unready post-break segment');
    assert.strictEqual(calculateATR(k1TrailingInvalid, 2), 0, 'calculateATR should return 0 when trailing invalid ends an unready post-break segment');

    // Trailing invalid after a ready segment must still return the last ready ATR.
    const trailingInvalid = [
        [1, 0, 101, 99, 100, 10],
        [2, 0, 102, 98, 101, 10],
        [3, 0, 103, 97, 102, 10],
        [4, 0, Number.NaN, Number.NaN, Number.NaN, 10],
    ];
    const trailingSeries = computeATRSeries(trailingInvalid, 2);
    assert.strictEqual(trailingSeries.at(-1), 0, 'trailing invalid row is 0 in series');
    assert.ok(Number.isFinite(calculateATR(trailingInvalid, 2)) && calculateATR(trailingInvalid, 2) > 0,
        'calculateATR should keep last ready ATR when a trailing invalid row ends an already-ready segment');
}

function testKalmanWarmupIsConfigurable() {
    const analyzer = new KalmanTrendAnalyzer({ warmupBars: 5 });
    for (let i = 0; i < 5; i++) {
        const result = analyzer.update(100 + i);
        assert.strictEqual(result.isReady, false, 'Kalman analyzer should still be warming up at the configured boundary');
    }
    const ready = analyzer.update(105);
    assert.strictEqual(ready.isReady, true, 'Kalman analyzer should become ready after the configured warmup');
}

function testRegimeMultiplierReturnsSeries() {
    const closes = [];
    for (let i = 0; i < 400; i++) closes.push(100 + i * 0.1);
    const result = computeRegimeMultiplier(closes, { regimeSensitivity: 1 });
    assert.ok(Array.isArray(result.series), 'regime multiplier should expose the per-bar series');
    assert.strictEqual(result.series.length, closes.length, 'regime multiplier series should match the input length');
    assert.ok(Number.isFinite(result.multiplier), 'final regime multiplier should remain finite');
}

function extractHtmlPayload(html) {
    const match = html.match(/<script id="payload" type="application\/json">(.*?)<\/script>/s);
    assert.ok(match, 'generated HTML should include an embedded JSON payload');
    return JSON.parse(match[1]);
}

function testDynamicWeightChartUsesErPlusLookbackWarmup() {
    // The chart clamps lookbackBars to LB_MIN, so size the sentinel warmup from
    // the same constants instead of hardcoding the old slider floor.
    const warmupRows = 1 + MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS_MIN;
    const allResults = Array.from({ length: warmupRows + 3 }, (_unused, i) => {
        const price = 100 + i;
        return {
            timestamp: new Date(Date.UTC(2026, 0, 1, i)).toISOString(),
            price,
            ama3Price: price,
            amaSlopePct: i < warmupRows ? 999 : i - warmupRows + 1,
            velocityPct: null,
            displacementPct: null,
            isReady: i >= warmupRows,
            signal: 'NEUTRAL',
        };
    });
    const html = generateHTML({
        allResults,
        amaConfig: { erPeriod: 1, slowPeriod: 1 },
        amaWeightConfig: { lookbackBars: 1 },
    }, 'Dynamic Weight Test');

    const payload = extractHtmlPayload(html);
    const defaultAma = MARKET_ADAPTER.AMAS[MARKET_ADAPTER.DEFAULT_AMA_KEY];
    assert.strictEqual(payload.amaSlowPeriod, 1, 'chart payload should still expose the AMA slow period');
    // `lookbackBars` is clamped to the slider's LB_MIN by the chart, so derive
    // the expected warmup from the payload rather than a hardcoded value.
    assert.strictEqual(
        payload.amaWarmupBars,
        getAmaWarmupBars(1, 1, payload.lookbackBars, defaultAma.fastPeriod),
        'chart payload should expose the full AMA warmup window'
    );
    assert.strictEqual(payload.amaSlopeReadyBars, 1 + payload.lookbackBars, 'chart payload should expose the ER-plus-lookback readiness gate');
    assert.strictEqual(payload.amaPercentiles[100], 3, 'AMA clip percentiles should start once ER-plus-lookback bars are available');
    assert.match(html, /data\.amaErPeriod/, 'interactive chart should use the AMA ER period in its readiness gate');
    assert.match(
        html,
        /computeAmaSlopeEmaSeries\(currentAmaSource, amaErWarmup, lb, currentAmaSlopeEmaAlpha\)/,
        'interactive chart should use the canonical Huber -> EMA slope helper'
    );
}

function testDynamicWeightChartDisablesAmaClipWithoutStaleCap() {
    const html = generateHTML({
        allResults: [
            { timestamp: '2026-01-01T00:00:00Z', price: 100, ama3Price: 100, amaSlopePct: 999, velocityPct: null, displacementPct: null, isReady: false, signal: 'NEUTRAL' },
            { timestamp: '2026-01-01T01:00:00Z', price: 101, ama3Price: 101, amaSlopePct: 1, velocityPct: null, displacementPct: null, isReady: true, signal: 'NEUTRAL' },
        ],
        amaConfig: { erPeriod: 1, slowPeriod: 1 },
        amaWeightConfig: { lookbackBars: 1 },
        clipPct: 0,
    }, 'Dynamic Weight Clip Test');

    // The AMA clip threshold must always come from the canonical
    // computeAmaSlopeClipThreshold (Infinity when clipping is off), never from a
    // stale generation-time percentile cap that no longer matches the current
    // lookback. Regression guard for the clipPct===0 / lookback-knob bug.
    assert.doesNotMatch(html, /currentAmaClipThreshold/, 'chart must not keep a stale AMA clip cap');
    assert.match(
        html,
        /amaClipThreshold: dynamicClipThreshold,/,
        'AMA clip threshold should always come from the canonical recompute'
    );
    // The old two-point estimator is no longer called by this page.
    assert.doesNotMatch(
        html,
        /function computeAverageAmaSlopePct\(/,
        'DW chart should not embed the unused endpoint estimator'
    );
}

function testDynamicWeightChartRegimeParityWithLiveGate() {
    const html = generateHTML({
        allResults: [
            { timestamp: '2026-01-01T00:00:00Z', price: 100, ama3Price: 100, amaSlopePct: 1, velocityPct: 0.1, displacementPct: 0.01, isReady: true, signal: 'NEUTRAL', hurst: 0.6, pe: 0.8 },
            { timestamp: '2026-01-01T01:00:00Z', price: 101, ama3Price: 101, amaSlopePct: 1, velocityPct: 0.1, displacementPct: 0.01, isReady: true, signal: 'NEUTRAL', hurst: 0.6, pe: 0.8 },
        ],
        amaConfig: { erPeriod: 1, slowPeriod: 1 },
        amaWeightConfig: { lookbackBars: 1 },
    }, 'Dynamic Weight Regime Test');

    // bilinearInterpolate reads `opts.peNodes`; passing `pNodes` silently used
    // the inline defaults instead of the configured PE nodes.
    assert.match(
        html,
        /bilinearInterpolate\(H, PE, REGIME_TABLE, \{ hNodes: H_NODES, peNodes: P_NODES \}\)/,
        'chart should pass peNodes (the canonical option name) to bilinearInterpolate'
    );
    assert.doesNotMatch(html, /hNodes: H_NODES, pNodes: P_NODES/, 'chart must not pass the misspelled pNodes key');
    // Live rounds the per-bar regime series to 3 decimals and clamps to 1.0
    // before the absolute-threshold dead-band; the chart must do the same.
    assert.match(
        html,
        /roundToN\(Math\.min\(Math\.pow\(baseMult, currentRegimeSensitivity\), 1\.0\), 1000\)/,
        'chart regime series should match the live clamp + 3-decimal rounding'
    );
}

function testDynamicWeightChartKeepsGainLinearAtEnd() {
    const html = generateHTML({
        allResults: [
            { timestamp: '2026-01-01T00:00:00Z', price: 100, ama3Price: 100, amaSlopePct: 0.4, velocityPct: 0.2, displacementPct: 0.1, isReady: true, signal: 'NEUTRAL' },
            { timestamp: '2026-01-01T01:00:00Z', price: 101, ama3Price: 101, amaSlopePct: 0.5, velocityPct: 0.25, displacementPct: 0.15, isReady: true, signal: 'NEUTRAL' },
        ],
        gain: 0.8,
        minOutputThreshold: 0.12,
    }, 'Dynamic Weight Test');

    // The interactive chart must embed the canonical per-bar pipeline rather
    // than a hand-copied implementation.
    assert.match(
        html,
        /function computeDynamicWeightSeries\(/,
        'chart should embed the canonical dynamic weight pipeline'
    );
    assert.match(
        html,
        /function computeAmaSlopeEmaSeries\(/,
        'chart should embed the canonical Huber -> EMA slope helper'
    );
    assert.ok(
        html.includes(`const AMA_SLOPE_HUBER = ${JSON.stringify(MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_HUBER)};`),
        'chart should inject the centralized Huber params from constants'
    );

    const embedded = evalEmbeddedSharedFunctions(html);

    // Kalman-only fixture: alpha = 0 so only the Kalman channel contributes.
    const gain = 1.75;
    const minOutputThreshold = 0.05;
    const offsetClamp = 0.5;
    const inputs = {
        amaValues: [100, 100, 100, 100, 100],
        kalmanVelocityPct: [null, null, 0.2, 0.2, 0.2],
        kalmanDisplacementPct: [null, null, 0.02, 0.02, 0.02],
        kalmanIsReady: [false, false, true, true, true],
        regimeMultipliers: [1.0, 1.0, 1.0, 1.0, 1.0],
        lookbackBars: 1,
        amaErPeriod: 1,
        amaClipThreshold: Infinity,
        kalClipThreshold: Infinity,
        neutralZonePct: 0,
        amaMaxSlopePct: 0.085,
        kalmanMaxSlopePct: 0.8,
        offsetClamp,
        dispScaleMinPct: 1.0,
        alpha: 0,
        dw: 0.7,
        gain,
        minOutputThreshold,
        signalConfirmBars: 0,
        clampFinalOutput: false,
    };
    const res = embedded.computeDynamicWeightSeries(inputs);

    assert.strictEqual(res.combinedOffSeries[0], 0, 'pre-warmup bars should stay flat');
    assert.ok(res.combinedOffSeries[2] !== 0, 'fixture should exercise a non-zero latched output');
    assert.ok(Math.abs(res.gatedOffSeries[2]) >= minOutputThreshold, 'dead-band should be decided in pre-gain space');

    // Gain applied only as a final linear scale factor: combined = round(gated * gain, 3).
    for (let i = 0; i < inputs.amaValues.length; i++) {
        const expected = Math.round(res.gatedOffSeries[i] * gain * 1000) / 1000;
        assert.strictEqual(res.combinedOffSeries[i], expected, `gain should stay linear at the end (bar ${i})`);
    }

    // Chart output is NOT clamped by the runtime output clamp (clampFinalOutput false),
    // so a saturated AMA channel can push the combined output past the clamp.
    const saturated = embedded.computeDynamicWeightSeries({
        ...inputs,
        alpha: 1,
        kalmanVelocityPct: inputs.amaValues.map(() => null),
        kalmanDisplacementPct: inputs.amaValues.map(() => null),
        kalmanIsReady: inputs.amaValues.map(() => false),
        amaValues: [100, 100, 101, 102, 103],
        gain: 1.0,
        minOutputThreshold: 0,
    });
    assert.ok(
        saturated.combinedOffSeries.some((value) => Math.abs(value) > offsetClamp),
        'chart should allow the blended shape to exceed the runtime clamp before gain'
    );
}

function testDynamicWeightChartWiresEmaThroughCopyPasteReset() {
    const html = generateHTML({
        allResults: [
            { timestamp: '2026-01-01T00:00:00Z', price: 100, ama3Price: 100, isReady: false, signal: 'NEUTRAL' },
        ],
    }, 'Dynamic Weight Test');
    assert.ok(
        html.includes('amaSlopeEmaAlpha:  currentAmaSlopeEmaAlpha,'),
        'copy should serialize the applied EMA alpha at full precision (the log-scale minimum must not round at 3 decimals)'
    );
    assert.ok(
        html.includes('if (p.amaSlopeEmaAlpha != null)'),
        'paste should accept a copied EMA alpha'
    );
    assert.ok(
        html.includes(`"amaSlopeEmaAlpha":${JSON.stringify(MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA)}`),
        'reset should restore the centralized EMA default'
    );
    assert.ok(
        html.includes("document.getElementById('ema-slider').addEventListener('input'"),
        'the EMA slider should trigger a recompute'
    );
}

function testDynamicWeightChartAmaMaxSlopeSliderFollowsConfiguredValue() {
    const html = generateHTML({
        allResults: [
            { timestamp: '2026-01-01T00:00:00Z', price: 100, ama3Price: 100, isReady: false, signal: 'NEUTRAL' },
        ],
        amaWeightConfig: { amaMaxSlopePct: 0.5 },
    }, 'Dynamic Weight Test');
    const payload = JSON.parse(/<script id="payload"[^>]*>([\s\S]*?)<\/script>/.exec(html)![1]);
    assert.strictEqual(payload.amaMaxSlopePct, 0.5, 'a valid no-upper-cap setting must reach the payload unchanged');
    assert.ok(payload.sliderRanges.amaMaxSlopePct[1] >= 0.5,
        'the research slider must widen past 0.12 instead of clamping a valid configured slope');
}

function testDynamicWeightChartShowsOutputClampGuide() {
    const html = generateHTML({
        allResults: [
            { timestamp: '2026-01-01T00:00:00Z', price: 100, ama3Price: 100, amaSlopePct: 0.4, velocityPct: 0.2, displacementPct: 0.1, isReady: true, signal: 'NEUTRAL' },
            { timestamp: '2026-01-01T01:00:00Z', price: 101, ama3Price: 101, amaSlopePct: 0.5, velocityPct: 0.25, displacementPct: 0.15, isReady: true, signal: 'NEUTRAL' },
        ],
        gain: 0.8,
    }, 'Dynamic Weight Test');

    assert.match(html, /const OUTPUT_CLAMP_BASE = data\.outputClampBase \?\? [\d.]+;/,
        'bottom output panel should resolve the bonded clamp base from payload data or the runtime default');
    assert.match(html, /const OUTPUT_CLAMP_MAX_CAP = data\.outputClampMax \?\? [\d.]+;/,
        'bottom output panel should resolve the bonded clamp max from payload data or the runtime default');
    assert.match(html, /const outputClampForGain = \(g\) => Math\.max\(0, Math\.min\(OUTPUT_CLAMP_MAX_CAP, OUTPUT_CLAMP_BASE \* g\)\);/,
        'bottom output panel should derive the clamp from gain (bonded cap)');
    assert.match(html, /makeClampPairHooks\('ow', \(\) => outputClampForGain\(currentGain\)\)/,
        'bottom output panel should draw both clamp guide lines from the gain-bonded clamp');
    assert.match(html, /typeof clampValueOrGetter === 'function'\s*\?\s*\(\) => -clampValueOrGetter\(\)\s*:\s*-clampValueOrGetter/,
        'bottom output panel should include the mirrored negative clamp guide');
    assert.match(html, /const outputClampForGain = \(g\) =>[\s\S]*function recalcInputs\(\)/,
        'output clamp helper should be declared before recalcInputs uses it');
}

// Source-level assertions must read the TypeScript sources, not the compiled
// output; locate the repo checkout by walking up from dist/tests.
function findRepoRoot(startDir: string): string {
    let dir = path.resolve(startDir);
    for (;;) {
        if (fs.existsSync(path.join(dir, 'package.json'))
            && fs.existsSync(path.join(dir, 'market_adapter', 'core', 'market_adapter_service.ts'))) {
            return dir;
        }
        const parent = path.dirname(dir);
        if (parent === dir) throw new Error(`repo root with market_adapter sources not found above ${startDir}`);
        dir = parent;
    }
}

const SRC_ROOT = findRepoRoot(__dirname);

function testLiveServiceMatchesChartGainStructure() {
    const serviceSource = fs.readFileSync(
        path.join(SRC_ROOT, 'market_adapter', 'core', 'market_adapter_service.ts'),
        'utf8'
    );

    assert.match(
        serviceSource,
        /computeDynamicWeightSeries\(\{/,
        'live service should delegate the per-bar series to the shared dynamic weight pipeline'
    );
    assert.match(
        serviceSource,
        /const hasDirectionalOffset = mo > 0;/,
        'live service should disable the directional branch when maxSlopeOffset is zero'
    );
    assert.match(
        serviceSource,
        /const useAmaBlend = hasDirectionalOffset && alpha !== 0;/,
        'live service should short-circuit the AMA branch when alpha is zero or directional offset is disabled'
    );
    assert.match(
        serviceSource,
        /const useKalmanBlend = hasDirectionalOffset && alpha !== 1;/,
        'live service should short-circuit the Kalman branch when alpha is one'
    );
    assert.match(
        serviceSource,
        /const finalPreGainOff = echoedGatedOffSeries\[echoedGatedOffSeries\.length - 1\] \?\? rawFinalPreGainOff;/,
        'live service should evaluate the threshold against the confirmed pre-gain state'
    );
    assert.match(
        serviceSource,
        /const belowMinOutputThreshold = Math\.abs\(finalPreGainOff\) < outputThreshold;/,
        'live service should keep thresholding aligned with the latched output state'
    );

    // The gain / dead-band / clamp semantics that used to live inline in the
    // service are now canonical in the shared per-bar pipeline module.
    const seriesSource = fs.readFileSync(
        path.join(SRC_ROOT, 'market_adapter', 'core', 'strategies', 'dynamic_weight_series.ts'),
        'utf8'
    );
    assert.match(
        seriesSource,
        /const channelNorm = Math\.max\(Math\.abs\(offsetClamp\), 1e-9\);/,
        'shared pipeline should normalize the blended channels by the runtime offset clamp'
    );
    assert.match(
        seriesSource,
        /const gatedOff = Math\.abs\(regimeAdjusted\) < minOutputThreshold \? 0 : regimeAdjusted;/,
        'shared pipeline should make the dead-band decision in pre-gain space so gain does not reshape the signal'
    );
    assert.match(
        seriesSource,
        /const applied = clampFinalOutput\s*\?\s*Math\.max\(-offsetClamp, Math\.min\(offsetClamp, gatedOff \* gain\)\)\s*:\s*\(gatedOff \* gain\);/,
        'shared pipeline should apply gain as the final linear scale factor before the runtime clamp'
    );
}

function extractEmbeddedSharedFunctions(html) {
    const startMarker = '/* EMBEDDED_FUNCS_START */';
    const endMarker = '/* EMBEDDED_FUNCS_END */';
    const start = html.indexOf(startMarker);
    const end = html.indexOf(endMarker);
    assert.ok(start >= 0 && end > start, 'generated HTML should embed the shared functions between markers');
    return html.slice(start + startMarker.length, end);
}

function evalEmbeddedSharedFunctions(html) {
    const block = extractEmbeddedSharedFunctions(html);
    // The generated page declares the centralized Huber params before the
    // embedded functions; the estimator's default `hub` reads that const, so
    // the eval scope must define it too (empty when a chart omits it).
    const hubMatch = /const AMA_SLOPE_HUBER = (\{[^;]*\});/.exec(html);
    const hubPrefix = hubMatch ? `const AMA_SLOPE_HUBER = ${hubMatch[1]};\n` : '';
    const f = new Function(hubPrefix + block + '\nreturn { computeDynamicWeightSeries, echoLatchSeries, bilinearInterpolate, buildKalmanVelocitySeries, computeHuberWindowSlopePct, computeAmaSlopeEmaSeries };');
    return f();
}

function evalVolatilitySharedFunctions(html) {
    const block = extractEmbeddedSharedFunctions(html);
    const f = new Function(block + '\nreturn { computeATRSeries, computeVolatilityShift };');
    return f();
}

function testVolatilityChartEmbedsCanonicalFunctions() {
    const html = generateVolatilityHTML({
        allResults: [
            { timestamp: '2026-01-01T00:00:00Z', price: 100, ama3Price: 100, weightVariance: 0.02 },
            { timestamp: '2026-01-01T01:00:00Z', price: 101, ama3Price: 101, weightVariance: 0.02 },
        ],
        atrPeriod: 14,
        volatilityExponent: 1.0,
        volatilityScaleX: 10.0,
        volatilityThreshold: 0.1,
        volatilityClamp: 0.5,
    }, 'ATR Volatility Test');

    assert.match(html, /function computeATRSeries\(/, 'volatility chart should embed the canonical ATR series');
    assert.match(html, /function computeVolatilityShift\(/, 'volatility chart should embed the canonical volatility shift');

    const embedded = evalVolatilitySharedFunctions(html);

    // Embedded shift must match the canonical Node module on a non-trivial input.
    const variance = 0.04;
    const opts = { exponent: 1.0, scaleX: 10.0, threshold: 0.1, clampValue: 0.5, minWeight: -1, maxWeight: 2 };
    assert.deepStrictEqual(
        embedded.computeVolatilityShift(variance, opts),
        computeVolatilityShift(variance, opts),
        'embedded volatility shift should match the canonical module'
    );
}

function testEmbeddableDefaultsMirrorMarketAdapterConstants() {
    const { bilinearInterpolate } = require('../market_adapter/core/strategies/regime_interp');
    const { computeVolatilityShift } = require('../market_adapter/core/strategies/volatility_shift');
    const { KALMAN_VELOCITY_DEFAULTS } = require('../market_adapter/core/signals/kalman_velocity_smoothing');

    // bilinearInterpolate inline defaults must mirror MARKET_ADAPTER constants so
    // the browser-embedded copy stays aligned with the live regime gate.
    const defaultMult = bilinearInterpolate(0.62, 0.8, null);
    const explicitMult = bilinearInterpolate(0.62, 0.8, MARKET_ADAPTER.REGIME_TABLE, {
        hurstZoneBand: MARKET_ADAPTER.HURST_ZONE_BAND,
        peNodes: MARKET_ADAPTER.PE_NODES,
    });
    assert.strictEqual(defaultMult, explicitMult, 'bilinearInterpolate inline defaults should mirror MARKET_ADAPTER constants');

    // computeVolatilityShift inline defaults must mirror MARKET_ADAPTER constants.
    // Compare the FULL result (effectiveWeight / buyW / sellW included) so a drift
    // in any mirrored default fails loudly, not just symmetricDelta.
    const defaultShift = computeVolatilityShift(0.04);
    const explicitShift = computeVolatilityShift(0.04, {
        exponent: MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_EXPONENT,
        scaleX: MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_SCALE_X_DEFAULT,
        threshold: MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_THRESHOLD,
        clampValue: MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP,
        minWeight: MARKET_ADAPTER.DYNAMIC_WEIGHT_MIN_WEIGHT,
        maxWeight: MARKET_ADAPTER.DYNAMIC_WEIGHT_MAX_WEIGHT,
    });
    assert.deepStrictEqual(
        defaultShift,
        explicitShift,
        'computeVolatilityShift inline defaults should mirror MARKET_ADAPTER constants'
    );

    // Effective ranges are a second hard-coded mirror inside the import-free
    // browser-embedded strategy. Compare boundary equivalence, not just that
    // today's shipped values happen to match.
    const variance = 0.001;
    const rangeOpts = {
        threshold: 0,
        clampValue: 5,
        minWeight: MARKET_ADAPTER.DYNAMIC_WEIGHT_MIN_WEIGHT,
        maxWeight: MARKET_ADAPTER.DYNAMIC_WEIGHT_MAX_WEIGHT,
    };
    assert.deepStrictEqual(
        computeVolatilityShift(variance, { ...rangeOpts, exponent: 0, scaleX: 40 }),
        computeVolatilityShift(variance, { ...rangeOpts, exponent: MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_EXPONENT_MIN, scaleX: 40 }),
        'inline exponent lower clamp must mirror MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_EXPONENT_MIN'
    );
    assert.deepStrictEqual(
        computeVolatilityShift(variance, { ...rangeOpts, exponent: 999, scaleX: 40 }),
        computeVolatilityShift(variance, { ...rangeOpts, exponent: MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_EXPONENT_MAX, scaleX: 40 }),
        'inline exponent upper clamp must mirror MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_EXPONENT_MAX'
    );
    assert.deepStrictEqual(
        computeVolatilityShift(variance, { ...rangeOpts, exponent: 1, scaleX: 1 }),
        computeVolatilityShift(variance, { ...rangeOpts, exponent: 1, scaleX: MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_SCALE_X_MIN }),
        'inline scaleX lower clamp must mirror MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_SCALE_X_MIN'
    );
    assert.deepStrictEqual(
        computeVolatilityShift(variance, { ...rangeOpts, exponent: 1, scaleX: 99999 }),
        computeVolatilityShift(variance, { ...rangeOpts, exponent: 1, scaleX: MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_SCALE_X_MAX }),
        'inline scaleX upper clamp must mirror MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_SCALE_X_MAX'
    );

    // Kalman velocity smoothing Node defaults must mirror MARKET_ADAPTER constants.
    assert.strictEqual(
        KALMAN_VELOCITY_DEFAULTS.kalmanSmoothPct,
        MARKET_ADAPTER.DYNAMIC_WEIGHT_KALMAN_SMOOTH_PCT_DEFAULT,
        'kalman smoothing default should mirror MARKET_ADAPTER'
    );
    assert.strictEqual(
        KALMAN_VELOCITY_DEFAULTS.smoothingBudget,
        MARKET_ADAPTER.DYNAMIC_WEIGHT_KALMAN_SMOOTHING_BUDGET,
        'kalman smoothing budget should mirror MARKET_ADAPTER'
    );
}

function main() {
    testAmaSlopeWarmupUsesSlowPeriod();
    testAtrRejectsInvalidCandles();
    testAtrInvalidCandleBreaksTrueRangeChain();
    testAtrSupportsObjectCandles();
    testAtrAllInvalidCandlesReturnNaN();
    testAtrDefaultsAndInvalidPeriodsStayAligned();
    testAtrSeriesExposesValidRangeCount();
    testAtrUsesEmaSmoothingNotWilder();
    testAtrScalarMatchesSeriesAfterBreakWarmup();
    testKalmanWarmupIsConfigurable();
    testRegimeMultiplierReturnsSeries();
    testDynamicWeightChartUsesErPlusLookbackWarmup();
    testDynamicWeightChartDisablesAmaClipWithoutStaleCap();
    testDynamicWeightChartRegimeParityWithLiveGate();
    testDynamicWeightChartKeepsGainLinearAtEnd();
    testDynamicWeightChartWiresEmaThroughCopyPasteReset();
    testDynamicWeightChartAmaMaxSlopeSliderFollowsConfiguredValue();
    testDynamicWeightChartShowsOutputClampGuide();
    testVolatilityChartEmbedsCanonicalFunctions();
    testLiveServiceMatchesChartGainStructure();
    testEmbeddableDefaultsMirrorMarketAdapterConstants();
    console.log('market adapter signal gate tests passed');
}

main();
