#!/usr/bin/env node
'use strict';

/**
 * VOLATILITY / SYMMETRIC SHIFT RESEARCH TOOL
 *
 * Computes the symmetric volatility shift used by the market adapter.
 *
 * Signal path:
 *   ATR(period) -> weightVariance = atr / amaPrice
 *   rawSymmetricDelta = -pow(weightVariance, volatilityExponent) * volatilityScaleX
 *   clampedRawDelta = clamp(rawSymmetricDelta, -clamp, 0)
 *   symmetricDelta = |clampedRawDelta| < volatilityThreshold ? 0 : clampedRawDelta
 *
 * The shared primitive also accepts `gain`; this runner leaves it at 1 so the
 * base symmetric volatility effect can be researched without directional trend.
 * The live adapter adds the resulting penalty to both sides after the trend
 * term is built; `symGain` scales the volatility clamp/output in that path.
 * "Intentional isolation" means no directional trend branch, not no symmetric
 * volatility shift.
 *
 * Usage:
 *   dexbot vol <bot|pool|AssetA/AssetB> --month 3   # one-step fetch + chart
 *   node dist/analysis/analyze_volatility.js \
 *     --file market_adapter/data/lp/<path>/<to>/<lp-candles>.json
 *
 * The one-step command passes the bot's resolved AMA config via --bot-key and
 * a generated chart title via --title; research knobs stay on this analyzer
 * for direct parameter sweeps.
 */

import { getErrorMessage } from '../modules/utils/errors.js';
import path from 'node:path';

import { calculateAMA } from '../market_adapter/core/strategies/ama.js';
import { computeATRSeries } from '../market_adapter/core/strategies/atr/calculator.js';
import { normalizeAtrPeriod } from '../market_adapter/core/config_normalizers.js';
import { computeVolatilityShift } from '../market_adapter/core/strategies/volatility_shift.js';
import { generateHTML } from './trend_detection/volatility_chart_generator.js';
import type { VolatilityRow } from './trend_detection/volatility_chart_generator.js';
import { MARKET_ADAPTER } from '../modules/constants.js';
import { PATHS } from '../modules/paths.js';
import { getCandleClose, normalizeCandle } from './math_utils.js';
import { loadBotMeta, resolveAmaComputeMode } from './bot_key_utils.js';
import { writeChartFile, toFileUrl } from './chart_utils.js';
import { CLI_TAGS, savedLine } from '../modules/cli_progress.js';
import { listAvailableBots, type SourceConfig } from './resolve_source.js';
import { baseAnalysisConfig, consumeCommonAnalysisArg, loadAnalysisCandles } from './analyze_args.js';


const DEFAULT_ATR_PERIOD = MARKET_ADAPTER.DYNAMIC_WEIGHT_ATR_PERIOD_DEFAULT;
const MIN_WEIGHT = MARKET_ADAPTER.DYNAMIC_WEIGHT_MIN_WEIGHT;
const MAX_WEIGHT = MARKET_ADAPTER.DYNAMIC_WEIGHT_MAX_WEIGHT;
const DEFAULT_THRESHOLD = MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_THRESHOLD;
const DEFAULT_CLAMP = MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP;
const DEFAULT_CHART_DIR = PATHS.ANALYSIS.CHARTS_DIR;
const DEFAULT_CHART_FILE = path.join(DEFAULT_CHART_DIR, 'volatility_chart.html');

function computeATRSeriesNormalized(candles: unknown, period = DEFAULT_ATR_PERIOD) {
    return computeATRSeries(candles, normalizeAtrPeriod(period));
}

function parseArgs() {
    const args = process.argv.slice(2);
    const config: {
        source:    { type: string; config: SourceConfig };
        chartFile: string;
        threshold: number;
        atrPeriod: number;
        exponent:  number;
        scaleX:    number;
        clamp:     number;
        quiet:     boolean;
        listBots:  boolean;
        title:     string | null;
    } = {
        ...baseAnalysisConfig(),
        chartFile: DEFAULT_CHART_FILE,
        title: null,
        threshold: DEFAULT_THRESHOLD,
        atrPeriod: DEFAULT_ATR_PERIOD,
        exponent: MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_EXPONENT,
        scaleX: MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_SCALE_X_DEFAULT,
        clamp: DEFAULT_CLAMP,
    };

    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (consumeCommonAnalysisArg(arg, () => args[++i], config)) continue;
        if (arg === '--chart') config.chartFile = args[++i];
        else if (arg === '--title') config.title = args[++i] ?? null;
        else if (arg === '--threshold') config.threshold = parseFloat(args[++i]);
        else if (arg === '--atr-period') {
            const next = parseInt(args[++i], 10);
            if (Number.isFinite(next)) config.atrPeriod = normalizeAtrPeriod(next);
        }
        else if (arg === '--exp') config.exponent = parseFloat(args[++i]);
        else if (arg === '--scale-x') config.scaleX = parseFloat(args[++i]);
        else if (arg === '--clamp') config.clamp = parseFloat(args[++i]);
    }

    return config;
}

function computeShift(weightVariance: number, exponent: number, scaleX: number, threshold: number, clampValue: number) {
    const shift = computeVolatilityShift(weightVariance, {
        exponent,
        scaleX,
        threshold,
        clampValue,
        minWeight: MIN_WEIGHT,
        maxWeight: MAX_WEIGHT,
    });
    return {
        rawSymmetricDelta: shift.rawSymmetricDelta,
        symmetricDelta: shift.symmetricDelta,
        effectiveWeight: shift.effectiveWeight,
        sellW: shift.sellW,
        buyW: shift.buyW,
    };
}

async function main() {
    try {
        const config = parseArgs();

        if (config.listBots) {
            listAvailableBots();
            return;
        }

        const { source, botKey, amaConfig, meta, candles } = await loadAnalysisCandles(config);
        if (!config.quiet) console.log(`[Volatility] Loading candles from ${source.name}...`);

        // Compute orientation: the live adapter computes AMA and ATR on the
        // bot's own pair orientation (weightVariance = atr/amaPrice in bot
        // units). When a bot is attached to candles in the opposite (pool)
        // orientation, compute there and reciprocate the AMA back for
        // display — ATR on inverted candles is NOT the reciprocal of the
        // display ATR, so both series must be rebuilt in compute units
        // (same orientation fix as the dw/tv charts).
        const chartMeta = meta as { assetA?: { symbol?: unknown; id?: unknown } | string; assetB?: { symbol?: unknown; id?: unknown } | string } | null;
        const amaComputeMode = resolveAmaComputeMode(botKey ? loadBotMeta(botKey) : null, chartMeta);
        const amaComputeInverted = amaComputeMode === 'inverse';
        // Reciprocation is its own inverse: one helper converts both
        // display→compute (inputs) and compute→display (the AMA series).
        const orientPrice = (price: number): number =>
            amaComputeInverted && Number.isFinite(price) && price > 0 ? 1 / price : price;
        // Inverted OHLC tuples for the ATR recompute (high/low swap, open/close
        // stay in place — per-trade reciprocation). Rows without a complete
        // finite-positive OHLC pass through untouched (ATR chain-break
        // semantics for invalid rows are preserved by computeATRSeries).
        const atrCandles = amaComputeInverted
            ? candles.map((c) => {
                const n = normalizeCandle(c);
                if (!n) return c;
                const { open, high, low, close } = n;
                if (![open, high, low, close].every((v) => Number.isFinite(v) && v > 0)) return c;
                return [n.time * 1000, 1 / open, 1 / low, 1 / high, 1 / close, n.volume];
            })
            : candles;

        const closes = candles.map(c => getCandleClose(c) ?? 0);
        const amaComputeValues = calculateAMA(amaComputeInverted ? closes.map(orientPrice) : closes, amaConfig);
        const atrPeriod = normalizeAtrPeriod(config.atrPeriod);
        const atrs = computeATRSeriesNormalized(atrCandles, atrPeriod);

        const allResults: VolatilityRow[] = [];
        for (let i = 0; i < candles.length; i++) {
            const { marketPrice, timestamp } = source.extractMarketPrice(candles[i]);
            // amaPrice/atr are compute-orientation (bot units) for the
            // weightVariance ratio; ama3Price below is reciprocated back to
            // display units for the price panel.
            const amaComputePrice = amaComputeValues[i] ?? null;
            const amaPrice = amaComputePrice == null || !amaComputeInverted
                ? amaComputePrice
                : orientPrice(amaComputePrice);
            const atr = atrs[i] ?? 0;
            const weightVariance = amaComputePrice > 0 ? atr / amaComputePrice : 0;
            const shift = computeShift(weightVariance, config.exponent, config.scaleX, config.threshold, config.clamp);

            allResults.push({
                timestamp,
                price: marketPrice,
                ama3Price: amaPrice,
                amaComputePrice,
                atr,
                weightVariance,
                rawSymmetricDelta: shift.rawSymmetricDelta,
                symmetricDelta: shift.symmetricDelta,
                effectiveWeight: shift.effectiveWeight,
                sellW: shift.sellW,
                buyW: shift.buyW,
            });
        }

        const html = generateHTML({
            allResults,
            candles,
            amaComputeMode,
            atrCandles: amaComputeInverted ? atrCandles : undefined,
            volatilityThreshold: config.threshold,
            volatilityExponent: config.exponent,
            volatilityScaleX: config.scaleX,
            volatilityClamp: config.clamp,
            atrPeriod,
            minWeight: MIN_WEIGHT,
            maxWeight: MAX_WEIGHT,
            marketAdapter: MARKET_ADAPTER,
        }, config.title || 'ATR Volatility Research');

        writeChartFile(config.chartFile, html);

        if (!config.quiet) console.log(savedLine(CLI_TAGS.volatility, 'Chart', toFileUrl(config.chartFile)));
    } catch (err: unknown) {
        console.error(`[Volatility] Error: ${getErrorMessage(err)}`);
        process.exit(1);
    }
}

main().catch((err: unknown) => { console.error(err); process.exit(1); });
