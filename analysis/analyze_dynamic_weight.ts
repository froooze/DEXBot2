#!/usr/bin/env node
'use strict';

/**
 * DYNAMIC WEIGHT RESEARCH TOOL
 *
 * Computes AMA slope + Kalman + Hurst + PE signals and generates an
 * interactive HTML chart for researching dynamic weight parameters.
 *
 * Usage:
 *   node dist/analysis/analyze_dynamic_weight.js \
 *     --source json \
 *     --file market_adapter/data/lp/<path>/<to>/<lp-candles>.json
 */

import { getErrorMessage } from '../modules/utils/errors.js';
import type { TrendAnalysis } from '../market_adapter/core/signals/kalman_trend_analyzer.js';
import path from 'node:path';
import { KalmanTrendAnalyzer } from '../market_adapter/core/signals/kalman_trend_analyzer.js';
import { HurstAnalyzer } from '../market_adapter/core/signals/hurst_analyzer.js';
import { PermutationEntropyAnalyzer } from '../market_adapter/core/signals/permutation_entropy_analyzer.js';
import { generateHTML, CHART_LOOKBACK_BARS_BOUNDS } from './trend_detection/dynamic_weight_chart_generator.js';
import { normalizeAmaSlopeEmaAlpha } from '../market_adapter/core/config_normalizers.js';
import { calculateAMA } from '../market_adapter/core/strategies/ama.js';
import { computeAmaSlopeWeights } from '../market_adapter/core/strategies/ama_slope_model.js';
import { computeAmaSlopeEmaSeries } from '../market_adapter/core/strategies/dynamic_weight_series.js';
import { MARKET_ADAPTER } from '../modules/constants.js';
import { PATHS } from '../modules/paths.js';
import { writeChartFile, toFileUrl } from './chart_utils.js';
import { CLI_TAGS, savedLine } from '../modules/cli_progress.js';
import { getCandleClose } from './math_utils.js';
import { loadBotMeta, resolveAmaComputeMode } from './bot_key_utils.js';
import { listAvailableBots, type SourceConfig } from './resolve_source.js';
import { baseAnalysisConfig, consumeCommonAnalysisArg, loadAnalysisCandles } from './analyze_args.js';


// AMA Slope weight calculation config — use DEFAULTS from market adapter
const AMA_WEIGHT_CONFIG = {
    lookbackBars:           MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS,
    amaMaxSlopePct:         MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT,
    kalmanMaxSlopePct:      MARKET_ADAPTER.DYNAMIC_WEIGHT_KALMAN_MAX_SLOPE_PCT,
    neutralZonePct:         MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_NEUTRAL_ZONE_PCT,
    emaAlpha:               MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA,
    volatilityExponent:     MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_EXPONENT,
    volatilityScaleX:       MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_SCALE_X_DEFAULT,
    volatilityThreshold:    MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_THRESHOLD,
    maxSlopeOffset:         MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP,
    maxVolatilityOffset:    MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP,
};

// Kalman configuration
const KALMAN_CONFIG = {
    rNoise: MARKET_ADAPTER.DYNAMIC_WEIGHT_KALMAN_R_NOISE_DEFAULT,
    qTactical: MARKET_ADAPTER.DYNAMIC_WEIGHT_KALMAN_Q_TACTICAL_DEFAULT,
    qModal: MARKET_ADAPTER.DYNAMIC_WEIGHT_KALMAN_Q_MODAL_DEFAULT,
};

// Regime analyzers configuration (Hurst + Permutation Entropy)
const { HURST_CONFIG, PE_CONFIG } = MARKET_ADAPTER;


function parseArgs() {
    const args = process.argv.slice(2);
    const config: {
        source: { type: string; config: SourceConfig };
        chartFile: string;
        title: string | null;
        alpha?: number;
        gain?: number;
        dispWeight?: number;
        quiet: boolean;
        listBots: boolean;
        lookbackBars?: number;
        dispScaleMinPct?: number;
    } = {
        ...baseAnalysisConfig(),
        chartFile: path.join(PATHS.ANALYSIS.CHARTS_DIR, 'dynamic_weight_chart.html'),
        title: null,
        alpha: MARKET_ADAPTER.DYNAMIC_WEIGHT_ALPHA,
        gain: MARKET_ADAPTER.DYNAMIC_WEIGHT_GAIN,
        dispWeight: MARKET_ADAPTER.DYNAMIC_WEIGHT_DW,
    };

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (consumeCommonAnalysisArg(arg, () => args[++i], config)) continue;
        if (arg === '--chart') config.chartFile = args[++i];
        else if (arg === '--title') config.title = args[++i] ?? null;
        else if (arg === '--alpha') config.alpha = parseFloat(args[++i]);
        else if (arg === '--gain') config.gain = parseFloat(args[++i]);
        else if (arg === '--dw') config.dispWeight = parseFloat(args[++i]);
        else if (arg === '--lb') config.lookbackBars = parseInt(args[++i], 10);
    }

    return config;
}

async function main() {
    try {
        const config = parseArgs();

        if (config.listBots) {
            listAvailableBots();
            return;
        }

        const { source, botKey, amaConfig, amaKey, meta, candles } = await loadAnalysisCandles(config);

        const AMA_CONFIG = amaConfig;
        // Compute orientation: the live adapter runs AMA/Kalman on the bot's
        // own pair orientation. When a bot is attached to candles in the
        // opposite (pool) orientation, compute there and reciprocate the AMA
        // back for display — AMA on 1/price bends tighter/differently than on
        // price, so the pool-orientation AMA lagged the live one (same fix
        // the TradingView chart got via amaComputeMode). Hurst (log returns)
        // and PE (ordinal patterns) are reciprocal-invariant, but they are
        // fed the same compute price so every signal sees one series.
        const chartMeta = meta as { assetA?: { symbol?: unknown; id?: unknown }; assetB?: { symbol?: unknown; id?: unknown } } | null;
        const amaComputeMode = resolveAmaComputeMode(botKey ? loadBotMeta(botKey) : null, chartMeta);
        const amaComputeInverted = amaComputeMode === 'inverse';
        // Reciprocation is its own inverse, so this one helper converts both
        // display→compute (inputs) and compute→display (the AMA series).
        const orientPrice = (price: number): number =>
            amaComputeInverted && Number.isFinite(price) && price > 0 ? 1 / price : price;
        if (!config.quiet) console.log(`[DynamicWeight] Loading candles from ${source.name}...`);

        // ── Kalman analysis ──────────────────────────────────────────────────
        const analyzer = new KalmanTrendAnalyzer({
            rNoise: KALMAN_CONFIG.rNoise,
            qTactical: KALMAN_CONFIG.qTactical,
            qModal: KALMAN_CONFIG.qModal,
        });

        // ── Hurst & PE analyzers ──────────────────────────────────────────────
        const hurstAnalyzer = new HurstAnalyzer({
            window: HURST_CONFIG.window,
            scales: HURST_CONFIG.scales,
        });
        const peAnalyzer = new PermutationEntropyAnalyzer({
            m:      PE_CONFIG.m,
            delay:  PE_CONFIG.delay,
            window: PE_CONFIG.window,
        });

        interface DynamicWeightResult extends Omit<TrendAnalysis, 'hurst' | 'pe'> {
            timestamp: number;
            price: number;
            hurst: number | null;
            pe: number | null;
            ama3Price?: number | null;
            amaComputePrice?: number | null;
            atr?: number;
            weightVariance?: number;
            amaSlopePct?: number | null;
            amaWeightReady?: boolean;
            amaSlopeOffset?: number | null;
            amaSymmetricDelta?: number | null;
        }

        const allResults: DynamicWeightResult[] = [];
        for (let i = 0; i < candles.length; i++) {
            const { marketPrice, timestamp } = source.extractMarketPrice(candles[i]);
            // Signals run on the compute (bot) orientation; `price` below
            // stays in display (payload) orientation for the price panel.
            const computePrice = orientPrice(marketPrice);
            const result = analyzer.update(computePrice) as DynamicWeightResult;
            const hurst = hurstAnalyzer.update(computePrice);
            const pe    = peAnalyzer.update(computePrice);
            result.timestamp = timestamp;
            result.price = marketPrice;
            result.hurst = hurst.isReady ? hurst.hurst : null;
            result.pe    = pe.isReady    ? pe.normalizedEntropy : null;
            allResults.push(result);
        }

        // ── AMA weight calculation ───────────────────────────────────────────
        const closes = candles.map(c => getCandleClose(c) ?? 0);
        const amaValues = calculateAMA(amaComputeInverted ? closes.map(orientPrice) : closes, AMA_CONFIG);
        // Precompute with the same window the chart will display: --lb outside
        // the slider range is clamped there, so it must be clamped here too or
        // the shipped slope payload describes a different window.
        const requestedLb = Number(config.lookbackBars ?? AMA_WEIGHT_CONFIG.lookbackBars);
        const safeLb = Number.isFinite(requestedLb) ? requestedLb : CHART_LOOKBACK_BARS_BOUNDS.MIN;
        const lbBars = Math.ceil(Math.max(CHART_LOOKBACK_BARS_BOUNDS.MIN, Math.min(CHART_LOOKBACK_BARS_BOUNDS.MAX, safeLb)));
        // General settings are deep-merged without numeric validation; clamp
        // here just like the live service and the chart do.
        const emaAlpha = normalizeAmaSlopeEmaAlpha(AMA_WEIGHT_CONFIG.emaAlpha);
        // Same canonical Huber -> EMA replay the live adapter and DW chart use.
        const emaSlopeSeries = computeAmaSlopeEmaSeries(amaValues, AMA_CONFIG.erPeriod, lbBars, emaAlpha);

        // No percentile clip anywhere (matching live
        // computeAmaSlopeWeights and the weight series): the saturation
        // clamps at maxSlopePct are the magnitude bounds.
        // Minimal history window computeAmaSlopeWeights can act on (guard is
        // erPeriod + lookbackBars + 1 and it only reads the last two sampled
        // bars), so a rolling slice avoids O(n²) prefix copies.
        const weightWindowBars = Math.ceil(AMA_CONFIG.erPeriod) + lbBars + 1;

        for (let i = 0; i < allResults.length; i++) {
            // The research chart keeps ATR out of the Kalman branch on purpose.
            // Production applies ATR later as a separate symmetric volatility penalty.
            const atr = 0;
            const weightVariance = 0;
            const slice = amaValues.slice(Math.max(0, i + 1 - weightWindowBars), i + 1);

            const weights = computeAmaSlopeWeights(slice, weightVariance, {
                erPeriod: AMA_CONFIG.erPeriod,
                lookbackBars: lbBars,
                maxSlopePct: AMA_WEIGHT_CONFIG.amaMaxSlopePct,
                neutralZonePct: AMA_WEIGHT_CONFIG.neutralZonePct,
                volatilityExponent: AMA_WEIGHT_CONFIG.volatilityExponent,
                volatilityScaleX: AMA_WEIGHT_CONFIG.volatilityScaleX,
                volatilityThreshold: AMA_WEIGHT_CONFIG.volatilityThreshold,
                maxSlopeOffset: AMA_WEIGHT_CONFIG.maxSlopeOffset,
                maxVolatilityOffset: AMA_WEIGHT_CONFIG.maxVolatilityOffset,
                // The AMA window above is a rolling slice, so its last index is
                // NOT the full-series index. Pass the current bar's shaped slope
                // explicitly; indexing the full series by N-1 would read the
                // first ready bar forever and publish a constant signal.
                currentSlopePct: emaSlopeSeries[i],
            });

            // ama3Price is the display series (reciprocated back when the
            // compute orientation is inverse); amaComputePrice keeps the
            // bot-orientation series the slope/weight recomputation needs.
            const amaComputePrice = amaValues[i] ?? null;
            allResults[i].amaComputePrice = amaComputePrice;
            allResults[i].ama3Price = amaComputePrice == null || !amaComputeInverted
                ? amaComputePrice
                : orientPrice(amaComputePrice);
            allResults[i].atr = atr;
            allResults[i].weightVariance = weightVariance;
            allResults[i].amaSlopePct = weights.slopePct;
            allResults[i].amaWeightReady = weights.isReady;
            allResults[i].amaSlopeOffset = weights.slopeOffset;
            allResults[i].amaSymmetricDelta = weights.symmetricDelta;
        }

        // ── Generate chart ───────────────────────────────────────────────────
        const html = generateHTML({
            allResults,
            amaConfig: AMA_CONFIG,
            amaKey,
            amaComputeMode,
            amaWeightConfig: {
                ...AMA_WEIGHT_CONFIG,
                lookbackBars: lbBars,
            },
            alpha: config.alpha,
            gain: config.gain,
            dispWeight: config.dispWeight,
            amaSlopeEmaAlpha: emaAlpha,
            regimeSensitivity: MARKET_ADAPTER.DYNAMIC_WEIGHT_REGIME_SENSITIVITY,
            dispScaleMinPct:  config.dispScaleMinPct  ?? MARKET_ADAPTER.DYNAMIC_WEIGHT_DISP_SCALE_MIN_PCT,
            minOutputThreshold: MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_TREND_THRESHOLD,
            outputClamp: MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP,
            marketAdapter: {
                alpha:                   MARKET_ADAPTER.DYNAMIC_WEIGHT_ALPHA,
                gain:                    MARKET_ADAPTER.DYNAMIC_WEIGHT_GAIN,
                dispWeight:              MARKET_ADAPTER.DYNAMIC_WEIGHT_DW,
                regimeSensitivity:       MARKET_ADAPTER.DYNAMIC_WEIGHT_REGIME_SENSITIVITY,
                minOutputThreshold:      MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_TREND_THRESHOLD,
                outputClamp:             MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP,
                amaLookbackBars:        MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS,
                amaMaxSlopePct:         MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT,
                kalmanMaxSlopePct:      MARKET_ADAPTER.DYNAMIC_WEIGHT_KALMAN_MAX_SLOPE_PCT,
                amaNeutralZonePct:      MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_NEUTRAL_ZONE_PCT,
                dispScaleMinPct:        MARKET_ADAPTER.DYNAMIC_WEIGHT_DISP_SCALE_MIN_PCT,
            },
        }, config.title || 'Dynamic Weight Research Tool');

        writeChartFile(config.chartFile, html);

        if (!config.quiet) console.log(savedLine(CLI_TAGS.dynamicWeight, 'Chart', toFileUrl(config.chartFile)));
    } catch (err: unknown) {
        console.error(`[DynamicWeight] Error: ${getErrorMessage(err)}`);
        process.exit(1);
    }
}

main().catch((err: unknown) => { console.error(err); process.exit(1); });
