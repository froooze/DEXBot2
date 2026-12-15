'use strict';

import { MARKET_ADAPTER, MARKET_ADAPTER_CODE_DEFAULTS } from '../../modules/constants.js';
import { escapeHtml, serializeJsonForScript, UPLOT_SHARED_SCRIPT, embedFunctionSources, uplotInlineTags } from '../chart_utils.js';
import { cursorCSS, uplotBgCSS } from '../chart_css.js';
import { zoomResetScript, formatTimeLabelFn } from '../chart_ui.js';
import { normalizeCandle } from '../math_utils.js';
import { loadMarketProfiles, findMarketProfile } from '../../modules/market_profiles.js';
import { parseRelativeMultiplier } from '../../modules/order/utils/math.js';
import { computeAverageAmaSlopePct, computeHuberWindowSlopePct, computeAmaSlopeEmaSeries } from '../../market_adapter/core/strategies/dynamic_weight_series.js';
import { normalizeAmaSlopeEmaAlpha } from '../../market_adapter/core/config_normalizers.js';
import {
    resolveBaseBounds,
    computeAsymmetricBoundsMetrics,
    applyAsymmetricBounds,
    applyNarrowingSideGuard,
} from '../../market_adapter/core/asymmetric_bounds.js';
import {
    simulateGridResetSeries,
    gridSimSlopeSignal,
    gridSimPositiveNumber,
    gridSimNonNegativeNumber,
    gridSimNonNegativeInt,
    gridSimResolveSlopeEstimator,
    GRID_RESET_NONE,
    GRID_RESET_BOOTSTRAP,
    GRID_RESET_PRICE,
    GRID_RESET_SLOPE,
} from './grid_reset_sim.js';


// x-range (span) around the AMA price, in chart x-units. One slider (0.05 step)
// drives the band, the price-axis fit and the grid-reset sim, so the bounds
// live here and are interpolated into the generated page (slider markup,
// state hydration and the two compute paths all clamp to the same numbers).
const RANGE_SPAN_MIN = 1.3;
const RANGE_SPAN_MAX = 2.1;
interface MarketMeta {
    intervalSeconds?: unknown;
    pool?: unknown;
    poolId?: unknown;
    feed?: unknown;
    servePort?: unknown;
    assetA?: { symbol?: string; id?: string };
    assetB?: { symbol?: string; id?: string };
}

interface AmaDefaultsInput {
    amaDefaults?: { erPeriod?: unknown; fastPeriod?: unknown; slowPeriod?: unknown } | null;
    amaErPeriod?: unknown;
    amaFastPeriod?: unknown;
    amaSlowPeriod?: unknown;
}

const RANGE_SPAN_DEFAULT = 1.55;

// AMA-Slope control row. Bounds are interpolated into the generated page and
// reused by state hydration and both compute paths so the sliders cannot drift
// from the selector markup. lb/EMA mirror the centralized DW chart range;
// persist follows the bot editor; maxS is a chart-only window (0.1-0.25,
// decoupled from the shared DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT_MIN that still
// governs live validation and the DW chart floor); maxAsym is the chart
// exploration window, with a local 0.55 chart cap and the production ceiling
// as backstop.
const AS_LOOKBACK_MIN = MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS_MIN;
const AS_LOOKBACK_MAX = MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS_MAX;
const AS_EMA_MIN = MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA_MIN;
const AS_EMA_MAX = MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA_MAX;
// Log-mapped slider: position 0 = alpha 1 (off), 1000 = alpha AS_EMA_MIN.
const AS_EMA_STEPS = 1000;
const AS_PERSIST_MIN = MARKET_ADAPTER.AMA_SLOPE_PERSIST_BARS_MIN;
const AS_PERSIST_MAX = MARKET_ADAPTER.AMA_SLOPE_PERSIST_BARS_MAX;
const AS_MAX_S_MIN = 0.1;
const AS_MAX_S_MAX = 0.25;
// Log-mapped maxS slider: position 0 = AS_MAX_S_MIN (0.1 %/bar), 1000 = 0.25 %/bar.
const AS_MAX_S_STEPS = 1000;
const AS_ASYM_MIN = 0.15;
const AS_ASYM_CHART_CAP = 0.55;
const AS_ASYM_MAX = Math.min(AS_ASYM_CHART_CAP, MARKET_ADAPTER.ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR_MAX);

function inferBaseIntervalSeconds(candles: unknown, fallback: number = 3600): number {
    if (!Array.isArray(candles) || candles.length < 2) return fallback;
    const rows = candles as Array<Record<string, unknown>>;
    const deltas: number[] = [];
    for (let i = 1; i < rows.length; i++) {
        const prev = Number(rows[i - 1]?.time);
        const curr = Number(rows[i]?.time);
        if (!Number.isFinite(prev) || !Number.isFinite(curr)) continue;
        const d = curr - prev;
        if (d > 0) deltas.push(d);
    }
    if (deltas.length === 0) return fallback;
    deltas.sort((a, b) => a - b);
    const mid = Math.floor(deltas.length / 2);
    const med = deltas.length % 2 === 0 ? (deltas[mid - 1] + deltas[mid]) / 2 : deltas[mid];
    return Math.max(60, Math.round(med));
}

function resolveAmaDefaults({ meta, data, marketProfiles }: { meta?: MarketMeta; data?: AmaDefaultsInput; marketProfiles?: unknown } = {}) {
    const amaDefaultsSource = MARKET_ADAPTER.AMAS.AMA3;
    const profile = findMarketProfile(marketProfiles, meta) as { defaultAma?: string; amas?: Record<string, { erPeriod?: unknown; fastPeriod?: unknown; slowPeriod?: unknown }> } | null;
    const profileAmaKey = profile?.defaultAma && profile.amas && profile.amas[profile.defaultAma]
        ? profile.defaultAma
        : null;
    const profileAma = profileAmaKey && profile?.amas ? profile.amas[profileAmaKey] : null;
    const source = data?.amaDefaults || profileAma || amaDefaultsSource;
    return {
        erPeriod: Math.max(1, Math.round(Number(data?.amaErPeriod ?? source.erPeriod))),
        fastPeriod: Number.isFinite(Number(data?.amaFastPeriod))
            ? Number(data?.amaFastPeriod)
            : Number(source.fastPeriod),
        slowPeriod: Number.isFinite(Number(data?.amaSlowPeriod))
            ? Number(data?.amaSlowPeriod)
            : Number(source.slowPeriod),
    };
}

const TRADINGVIEW_PREFS_KEY_PREFIX = 'dexbot2-tradingview-uplot-v3';
const TRADINGVIEW_SYNC_KEY = 'dexbot2-tradingview-sync';

function sanitizeStorageComponent(value: unknown, fallback: string): string {
    // Objects (e.g. a meta asset node missing both id and symbol) stringify to
    // "[object Object]", which would collapse distinct assets onto one key.
    if (value == null || typeof value === 'object') return fallback;
    const raw = String(value).trim();
    const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '');
    return cleaned || fallback;
}

// Prefer asset ids over symbols: ids are immutable, symbols can be relabeled.
function resolveChartStorageKey(meta: MarketMeta = {}, baseIntervalSeconds: number = 0): string {
    const pool = sanitizeStorageComponent(meta?.pool ?? meta?.poolId, 'nipool');
    const assetA = sanitizeStorageComponent(meta?.assetA?.id ?? meta?.assetA?.symbol ?? meta?.assetA, 'assetA');
    const assetB = sanitizeStorageComponent(meta?.assetB?.id ?? meta?.assetB?.symbol ?? meta?.assetB, 'assetB');
    const interval = Number(baseIntervalSeconds) > 0 ? Math.round(Number(baseIntervalSeconds)) : 0;
    return `${TRADINGVIEW_PREFS_KEY_PREFIX}:${pool}:${assetA}_${assetB}:${interval || 'base'}`;
}

interface TvChartInput extends AmaDefaultsInput {
    candles?: unknown[];
    meta?: MarketMeta;
    defaultTimeframe?: string;
    marketProfiles?: unknown;
    smaPeriod?: number;
    smaEnabled?: boolean;
    amaEnabled?: boolean;
    emaEnabled?: boolean;
    emaPeriod?: number;
    priceScale?: string;
    rangeWidthPct?: number;
    rangeSpan?: number;
    grid?: { minPrice?: unknown; maxPrice?: unknown; incrementPercent?: number | null; maxAsymmetryFactor?: number | null; minScaleSlots?: number | null; [key: string]: unknown } | null;
    gridSim?: { enabled?: boolean; [key: string]: unknown } | null;
    gridBounds?: { low?: unknown; high?: unknown };
    orders?: { buys?: unknown[]; sells?: unknown[] };
    storageKey?: string;
    defaultPairMode?: string;
    // Pair orientation ('normal' | 'inverse', relative to the payload
    // candles) the AMA/bands/sim are computed on — the bot's own orientation
    // when a bot is attached, else the payload orientation. The opposite
    // view reciprocates the sampled overlays instead of recomputing them.
    amaComputeMode?: string;
    updateMarkerTsSec?: number | null;
    updateMarkerNewBars?: number | null;
    [key: string]: unknown;
}

function generateHTML(data: TvChartInput, title: string = 'TradingView Style Research') {
    const rawCandles = Array.isArray(data.candles) ? data.candles : [];
    const normalizedCandles = rawCandles
        .map(normalizeCandle)
        .filter((c): c is NonNullable<ReturnType<typeof normalizeCandle>> => c != null);
    // Data-quality guard: uPlot, inferBaseIntervalSeconds and aggregateCandles all
    // assume ascending bucket time, and an out-of-order series silently corrupts
    // the chart (zig-zag lines, wrong base interval, buckets split during
    // aggregation). Normalize order at the single entry point so every source is
    // safe. A stable sort is a no-op for already-ascending input, so valid charts
    // render unchanged; only bad input is reordered (and reported).
    let outOfOrder = false;
    for (let i = 1; i < normalizedCandles.length; i++) {
        if (normalizedCandles[i].time < normalizedCandles[i - 1].time) { outOfOrder = true; break; }
    }
    const candles = outOfOrder
        ? normalizedCandles.slice().sort((a, b) => a.time - b.time)
        : normalizedCandles;
    if (outOfOrder) console.warn('[TradingView] candle input was out of order; sorted ascending before rendering');
    if (candles.length === 0) throw new Error('No candle data in input');

    const meta = data.meta || {};
    const baseIntervalSeconds = Number(meta.intervalSeconds) > 0
        ? Number(meta.intervalSeconds)
        : inferBaseIntervalSeconds(candles, 3600);

    const timeframes: Array<{ label: string; seconds: number; calendar?: string; enabled: boolean }> = ([
        { label: '1h', seconds: 3600 },
        { label: '4h', seconds: 14400 },
        { label: '1d', seconds: 86400 },
        { label: '1w', seconds: 604800 },
        { label: '1M', seconds: 2592000, calendar: 'month' },
    ] as Array<{ label: string; seconds: number; calendar?: string; enabled: boolean }>).map((item) => ({ ...item, enabled: item.seconds >= baseIntervalSeconds }));

    const defaultTimeframe = timeframes.find((item) => item.label === data.defaultTimeframe && item.enabled)
        || timeframes.find((item) => item.enabled)
        || timeframes[0];

    const marketProfiles = data.marketProfiles || loadMarketProfiles();
    const defaultAmaConfig = resolveAmaDefaults({ meta, data, marketProfiles });
    // Normalize once so a bad deployment setting cannot make the chart fall
    // back to an alpha the live service would have rejected.
    const defaultEmaAlpha = normalizeAmaSlopeEmaAlpha(MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA);
    const rangeSlope = {
        lookbackBars: MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS,
        maxSlopePct: MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT,
        neutralZonePct: MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_NEUTRAL_ZONE_PCT,
        maxSlopeOffset: MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP,
        maxAsymmetryFactor: MARKET_ADAPTER.ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR,
        minScaleSlots: MARKET_ADAPTER.ASYMMETRIC_BOUNDS_MIN_SCALE_SLOTS,
        emaAlpha: defaultEmaAlpha,
    };
    // Slider seeds follow the resolved bot config (gridSim), falling back to
    // the constants for pool/pair charts. Clamped to the control's own bounds
    // so a hand-edited deployment value cannot put the thumb outside the row.
    const clampKnob = (raw: unknown, min: number, max: number, fallback: number): number => {
        const n = Number(raw);
        return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
    };
    const gridSimDefaults = data.gridSim && typeof data.gridSim === 'object'
        ? data.gridSim as Record<string, unknown>
        : null;
    const amaSlopeKnobs = {
        lb: clampKnob(gridSimDefaults?.lookbackBars ?? rangeSlope.lookbackBars, AS_LOOKBACK_MIN, AS_LOOKBACK_MAX, MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS),
        ema: clampKnob(gridSimDefaults?.emaAlpha ?? defaultEmaAlpha, AS_EMA_MIN, AS_EMA_MAX, defaultEmaAlpha),
        persist: clampKnob(gridSimDefaults?.slopePersistBars ?? MARKET_ADAPTER.AMA_SLOPE_PERSIST_BARS, AS_PERSIST_MIN, AS_PERSIST_MAX, MARKET_ADAPTER.AMA_SLOPE_PERSIST_BARS),
        maxS: clampKnob(gridSimDefaults?.maxSlopePct ?? rangeSlope.maxSlopePct, AS_MAX_S_MIN, AS_MAX_S_MAX, rangeSlope.maxSlopePct),
        maxAsym: clampKnob(
            data.grid?.maxAsymmetryFactor ?? gridSimDefaults?.maxAsymmetryFactor ?? rangeSlope.maxAsymmetryFactor,
            AS_ASYM_MIN, AS_ASYM_MAX, rangeSlope.maxAsymmetryFactor,
        ),
    };
    // The blue "default" markers and the reset button use the SHIPPED constants
    // (a pre-general-settings snapshot), never the deployment or bot config;
    // the per-bot resolved config merely seeds the current slider positions.
    const codeDefaultEma = normalizeAmaSlopeEmaAlpha(MARKET_ADAPTER_CODE_DEFAULTS.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA);
    const amaSlopeDefaults = {
        lb: clampKnob(MARKET_ADAPTER_CODE_DEFAULTS.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS, AS_LOOKBACK_MIN, AS_LOOKBACK_MAX, MARKET_ADAPTER_CODE_DEFAULTS.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS),
        ema: clampKnob(codeDefaultEma, AS_EMA_MIN, AS_EMA_MAX, codeDefaultEma),
        persist: clampKnob(MARKET_ADAPTER_CODE_DEFAULTS.AMA_SLOPE_PERSIST_BARS, AS_PERSIST_MIN, AS_PERSIST_MAX, MARKET_ADAPTER_CODE_DEFAULTS.AMA_SLOPE_PERSIST_BARS),
        maxS: clampKnob(MARKET_ADAPTER_CODE_DEFAULTS.DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT, AS_MAX_S_MIN, AS_MAX_S_MAX, MARKET_ADAPTER_CODE_DEFAULTS.DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT),
        maxAsym: clampKnob(MARKET_ADAPTER_CODE_DEFAULTS.ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR, AS_ASYM_MIN, AS_ASYM_MAX, MARKET_ADAPTER_CODE_DEFAULTS.ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR),
    };
    // Same log map the in-page control uses: alpha 1 -> slider 0, alpha min ->
    // slider 1000, with equal distance per decade instead of per alpha unit.
    const asEmaToSlider = (alpha: number): number => {
        const a = Math.max(AS_EMA_MIN, Math.min(AS_EMA_MAX, alpha));
        return Math.round(Math.log(AS_EMA_MAX / a) / Math.log(AS_EMA_MAX / AS_EMA_MIN) * AS_EMA_STEPS);
    };
    const asMaxSToSlider = (value: number): number => {
        const v = Math.max(AS_MAX_S_MIN, Math.min(AS_MAX_S_MAX, value));
        return Math.round(Math.log(v / AS_MAX_S_MIN) / Math.log(AS_MAX_S_MAX / AS_MAX_S_MIN) * AS_MAX_S_STEPS);
    };
    const asTickPct = (value: number, min: number, max: number): number =>
        Math.max(0, Math.min(100, (value - min) / (max - min) * 100));
    // Thumb centre travels from 8px to (width - 8px), not 0..100% of the track.
    const asTickLeft = (pct: number): string =>
        `calc(8px + ${pct.toFixed(3)}% - ${(pct * 0.16).toFixed(3)}px)`;
    // Slider bounds for the x-range around AMA live in RANGE_SPAN_MIN/MAX above
    // and are interpolated into the generated page; the clamps here and there
    // must not drift apart.
    function defaultRangeSpan(input: { rangeSpan?: unknown; grid?: { minPrice?: unknown; maxPrice?: unknown } | null }): number {
        const cli = Number(input.rangeSpan);
        if (Number.isFinite(cli)) return Math.min(RANGE_SPAN_MAX, Math.max(RANGE_SPAN_MIN, cli));
        const down = parseRelativeMultiplier(input.grid?.minPrice);
        const up = parseRelativeMultiplier(input.grid?.maxPrice);
        if (down != null && down > 1 && up != null && up > 1) return Math.min(RANGE_SPAN_MAX, Math.max(RANGE_SPAN_MIN, (down + up) / 2));
        const vd = Number(input.grid?.minPrice);
        const vu = Number(input.grid?.maxPrice);
        if (Number.isFinite(vd) && Number.isFinite(vu) && vd > 0 && vu > vd) {
            const ref = Math.sqrt(vd * vu);
            return Math.min(RANGE_SPAN_MAX, Math.max(RANGE_SPAN_MIN, (ref / vd + vu / ref) / 2));
        }
        return RANGE_SPAN_DEFAULT;
    }
    const defaults = {
        smaPeriod: Math.max(1, Math.round(data.smaPeriod ?? 250)),
        amaDefaults: defaultAmaConfig,
        smaEnabled: data.smaEnabled === true,
        amaEnabled: data.amaEnabled === true,
        emaEnabled: data.emaEnabled === true,
        emaPeriod: Math.max(5, Math.round(data.emaPeriod ?? 250)),
        priceScale: data.priceScale === 'linear' ? 'linear' : 'log',
        // Range / Scale always start off: they are AMA-derived in-chart toggles
        // with an auto opt-in chain, and the user's choice is persisted per
        // chart in localStorage, so no generation-time default is needed.
        rangeEnabled: false,
        rangeScaleEnabled: false,
        rangeWidthPct: Number.isFinite(Number(data.rangeWidthPct)) && Number(data.rangeWidthPct) > 0
            ? Number(data.rangeWidthPct)
            : 2,
        rangeSpan: defaultRangeSpan(data),
        grid: data.grid && data.grid.minPrice != null && data.grid.maxPrice != null ? {
            minPrice: data.grid.minPrice,
            maxPrice: data.grid.maxPrice,
            incrementPercent: Number(data.grid.incrementPercent) > 0 ? Number(data.grid.incrementPercent) : null,
            maxAsymmetryFactor: Number.isFinite(Number(data.grid.maxAsymmetryFactor)) && Number(data.grid.maxAsymmetryFactor) > 0
                ? Number(data.grid.maxAsymmetryFactor)
                : rangeSlope.maxAsymmetryFactor,
            minScaleSlots: Number.isFinite(Number(data.grid.minScaleSlots)) && Number(data.grid.minScaleSlots) > 0
                ? Number(data.grid.minScaleSlots)
                : rangeSlope.minScaleSlots,
        } : null,
        rangeSlope,
        amaSlopeKnobs,
        amaSlopeDefaults,
        // Grid-reset simulation: thresholds already resolved through the live
        // adapter's config chain (analysis/tradingview/grid_reset_config.ts).
        // Only present for AMA-grid bots, so pool/pair charts stay untouched.
        gridSim: (data.gridSim && data.gridSim.enabled === true) ? data.gridSim : null,
        // Off unless explicitly enabled: the simulation is opt-in per chart
        // (the in-chart Resets toggle persists the user's choice).
        gridSimEnabled: data.gridSimEnabled === true,
    };

    const assetLabelA = meta.assetA?.symbol || meta.assetA?.id || 'Asset A';
    const assetLabelB = meta.assetB?.symbol || meta.assetB?.id || 'Asset B';
    const pairLabelNormal = `${assetLabelA}/${assetLabelB}`;
    const pairLabelInverse = `${assetLabelB}/${assetLabelA}`;
    const poolLabel = meta.pool ? `Pool ${String(meta.pool).replace(/^1\.19\./, '')}` : 'Pair';
    // Suggested re-run for the file:// Refresh guard (see in-page submit
    // handler): pool id when known, else the asset pair, --feed for MPA-feed
    // charts. Generic fallback when the meta carries neither.
    const serveTarget = meta.pool
        ? String(meta.pool)
        : (meta.assetA?.symbol && meta.assetB?.symbol ? `${meta.assetA.symbol}/${meta.assetB.symbol}` : '<target>');
    const serveCommandHint = `dexbot tv ${serveTarget}${meta.feed ? ' --feed' : ''} --serve`;
    // URL the file:// hint should open: the actual port when this chart was
    // generated under `tv --serve` (stamped into meta by the serve parent),
    // else the default serve port.
    const servePort = Number(meta.servePort);
    const hasServePort = Number.isInteger(servePort) && servePort >= 1 && servePort <= 65535;
    const serveUrlHint = `http://127.0.0.1:${hasServePort ? servePort : 4173}/`;
    const serveUrlHintLabel = hasServePort ? '' : ' (default)';
    const intervalLabel = baseIntervalSeconds >= 86400
        ? `${Math.round(baseIntervalSeconds / 86400)}d`
        : `${Math.round(baseIntervalSeconds / 3600)}h`;
    const defaultPairMode = data.defaultPairMode === 'inverse' ? 'inverse' : 'normal';
    const amaComputeMode = data.amaComputeMode === 'inverse' ? 'inverse' : 'normal';
    const storageKey = typeof data.storageKey === 'string' && data.storageKey.length > 0
        ? data.storageKey
        : resolveChartStorageKey(meta, baseIntervalSeconds);

    // Data-freshness anchor for the in-page live age badge: the newest candle's
    // bucket time (epoch seconds), falling back to the source file's
    // `meta.updatedAt`. Null hides the age (non-JSON sources may carry neither).
    const lastCandleEntry = candles.length ? (candles[candles.length - 1] as { time?: unknown } | null) : null;
    const lastCandleSec = Number(lastCandleEntry?.time);
    const metaUpdatedMs = Date.parse(String((meta as { updatedAt?: unknown }).updatedAt ?? ''));
    const dataUpdatedAtSec = Number.isFinite(lastCandleSec) && lastCandleSec > 0
        ? Math.floor(lastCandleSec)
        : (Number.isFinite(metaUpdatedMs) ? Math.floor(metaUpdatedMs / 1000) : null);

    const payload = {
        storageKey,
        syncKey: TRADINGVIEW_SYNC_KEY,
        candles,
        timeframes,
        defaultTimeframe: defaultTimeframe.label,
        smaPeriod: defaults.smaPeriod,
        amaDefaults: defaultAmaConfig,
        smaEnabled: defaults.smaEnabled,
        amaEnabled: defaults.amaEnabled,
        emaEnabled: defaults.emaEnabled,
        emaPeriod: defaults.emaPeriod,
        priceScale: defaults.priceScale,
        rangeEnabled: defaults.rangeEnabled,
        rangeScaleEnabled: defaults.rangeScaleEnabled,
        rangeWidthPct: defaults.rangeWidthPct,
        rangeSpan: defaults.rangeSpan,
        grid: defaults.grid,
        orderBuys: Array.isArray(data.orders?.buys) ? data.orders.buys.map(Number).filter(Number.isFinite) : [],
        orderSells: Array.isArray(data.orders?.sells) ? data.orders.sells.map(Number).filter(Number.isFinite) : [],
        gridBounds: {
            low: Number.isFinite(Number(data.gridBounds?.low)) && Number(data.gridBounds?.low) > 0 ? Number(data.gridBounds?.low) : null,
            high: Number.isFinite(Number(data.gridBounds?.high)) && Number(data.gridBounds?.high) > 0 ? Number(data.gridBounds?.high) : null,
        },
        updateMarkerTsSec: Number(data.updateMarkerTsSec) > 0 ? Number(data.updateMarkerTsSec) : null,
        updateMarkerNewBars: Number(data.updateMarkerNewBars) || null,
        rangeSlope,
        amaSlopeKnobs,
        amaSlopeDefaults,
        gridSim: defaults.gridSim,
        gridSimEnabled: defaults.gridSimEnabled,
        defaultPairMode,
        amaComputeMode,
        assetLabelA,
        assetLabelB,
        pairLabelNormal,
        pairLabelInverse,
        poolLabel,
        intervalLabel,
        intervalSeconds: baseIntervalSeconds,
        dataUpdatedAtSec,
        // When this HTML was rendered. The served-page poll compares it
        // against tv_serve's /__version updatedAtMs (chart-file mtime) so a
        // regeneration landing during the first poll still reloads the tab
        // instead of silently baselining onto the new generation.
        generatedAtMs: Date.now(),
        amaDefaultsSource: marketProfiles ? 'market_profiles' : 'constants',
        volumeIsCount: !!meta?.feed,
    };

    return `<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="color-scheme" content="dark">
    <meta name="darkreader-lock">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    ${uplotInlineTags()}
    <style>
        * { box-sizing: border-box; }
        :root { color-scheme: dark; }
        body {
            margin: 0;
            overflow: hidden;
            background: linear-gradient(180deg, #090d12 0%, #0b0f14 40%, #0a0c11 100%);
            color: #d7e0ea;
            font-family: Inter, "Segoe UI", system-ui, sans-serif;
        }
        #app { height: 100vh; display: flex; flex-direction: column; }
        #topbar {
            display: flex;
            justify-content: space-between;
            gap: 16px;
            padding: 12px 16px 10px;
            border-bottom: 1px solid #263241;
            background: rgba(15,19,26,0.94);
            backdrop-filter: blur(10px);
        }
        #brand { display: flex; flex-direction: column; gap: 4px; min-width: 240px; }
        #title-row { display: flex; align-items: baseline; gap: 10px; }
        #title { font-size: 15px; font-weight: 700; color: #f5f8fb; }
        #subtitle { font-size: 12px; color: #b9c6d4; text-transform: uppercase; letter-spacing: 0.6px; }
        #data-age { display: inline-flex; align-items: center; gap: 6px; font-size: 14px; font-weight: 600; color: #8290a2; letter-spacing: 0.2px; }
        #data-age::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: #22c55e; box-shadow: 0 0 0 2px rgba(34,197,94,0.18); }
        #data-age.is-stale { color: #d8b36a; }
        #data-age.is-stale::before { background: #f59e0b; box-shadow: 0 0 0 2px rgba(245,158,11,0.18); }
        #data-age.is-outdated { color: #e08585; }
        #data-age.is-outdated::before { background: #ef5350; box-shadow: 0 0 0 2px rgba(239,83,80,0.18); }
        #data-age.is-unknown::before { background: #475569; box-shadow: none; }
        /* Refresh: re-run the generating command, then reload (works when served via dexbot tv ... --serve). */
        .refresh-form { display: inline-flex; margin: 0; }
        .refresh-btn { display: inline-flex; align-items: center; gap: 5px; font: inherit; font-size: 12px; font-weight: 600; line-height: 1; color: #cbd5e1; background: rgba(255,255,255,0.05); border: 1px solid #334155; border-radius: 999px; padding: 5px 11px; cursor: pointer; letter-spacing: 0.2px; transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease; }
        .refresh-btn:hover { background: rgba(255,255,255,0.1); border-color: #475569; color: #f5f8fb; }
        .refresh-btn:focus-visible { outline: 2px solid #3b82f6; outline-offset: 1px; }
        .refresh-btn:disabled { opacity: 0.6; cursor: progress; }
        .refresh-btn .refresh-icon { display: inline-block; }
        .refresh-btn.is-busy .refresh-icon { animation: refresh-spin 0.8s linear infinite; }
        .refresh-btn.is-error { color: #fca5a5; border-color: #ef5350; }
        .refresh-hint { font-size: 15px; color: #fca5a5; line-height: 1.5; max-width: 640px; }
        .refresh-hint[hidden] { display: none; }
        .refresh-cmd { display: block; margin: 6px 0; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; font-size: 15px; font-weight: 700; color: #e2e8f0; background: rgba(255,255,255,0.06); border: 1px solid #334155; border-radius: 8px; padding: 6px 10px; cursor: copy; text-align: left; }
        .refresh-cmd:hover { border-color: #475569; color: #f8fafc; }
        .refresh-cmd.is-copied { color: #86efac; border-color: #22c55e; }
        .refresh-hint a { color: #93c5fd; text-decoration: underline; text-underline-offset: 2px; }
        .refresh-hint a:hover { color: #bfdbfe; }
        @keyframes refresh-spin { to { transform: rotate(360deg); } }
        #toolbar { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
        .toolbar-row { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px 12px; align-items: center; }
        .group { display: inline-flex; align-items: center; gap: 8px; padding-left: 12px; border-left: 1px solid #263241; }
        .group:first-child { padding-left: 0; border-left: 0; }
        .primary-toolbar-row .group { padding-left: 0; border-left: 0; }
        :root {
            --control-height: 36px;
        }
        .time-btn {
            appearance: none;
            border: 1px solid #263241;
            background: rgba(24,30,39,0.85);
            color: #8290a2;
            font-size: 11px;
            font-weight: 700;
            letter-spacing: 0.5px;
            text-transform: uppercase;
            padding: 7px 10px;
            border-radius: 8px;
            cursor: pointer;
        }
        .time-btn.active {
            color: #fff;
            border-color: rgba(94,161,255,0.85);
            background: linear-gradient(180deg, rgba(35,53,79,0.95), rgba(22,32,47,0.98));
        }
        .time-btn:disabled { opacity: 0.35; cursor: not-allowed; text-decoration: line-through; }
        .ama-preset-btn.active {
            color: #fff;
            border-color: rgba(250,204,21,0.85);
            background: linear-gradient(180deg, rgba(79,66,22,0.95), rgba(47,40,18,0.98));
        }
        .indicator {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            min-height: var(--control-height);
            padding: 0 13px;
            border: 1px solid #263241;
            border-radius: 10px;
            background: rgba(20,25,33,0.86);
        }
        .indicator label {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            min-height: var(--control-height);
            font-size: 11px;
            font-weight: 700;
            color: #d7e0ea;
            text-transform: uppercase;
            white-space: nowrap;
        }
        .indicator input[type="checkbox"] { width: 14px; height: 14px; accent-color: #5ea1ff; }
        .indicator input[type="number"], .indicator select {
            appearance: none;
            border: 1px solid #263241;
            background: rgba(10,14,19,0.92);
            color: #d7e0ea;
            border-radius: 8px;
            padding: 7px 10px;
            font-size: 11px;
            outline: none;
            width: 79px;
            min-width: 79px;
            height: calc(var(--control-height) - 8px);
        }
        .pair-toggle {
            appearance: none;
            width: 32px;
            height: 32px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            border: 1px solid #263241;
            border-radius: 999px;
            background: radial-gradient(circle at 30% 30%, rgba(94,161,255,0.18), rgba(10,14,19,0.96));
            color: #d7e0ea;
            cursor: pointer;
            padding: 0;
            box-shadow: inset 0 0 0 1px rgba(255,255,255,0.03);
            transition: transform 120ms ease, border-color 120ms ease, background 120ms ease, color 120ms ease;
        }
        .pair-toggle:hover {
            transform: translateY(-1px);
            border-color: rgba(94,161,255,0.85);
            color: #fff;
        }
        .pair-toggle:active {
            transform: translateY(0);
        }
        .pair-toggle svg {
            width: 17px;
            height: 17px;
            fill: currentColor;
            display: block;
        }
        .pair-toggle.is-inverse {
            color: #5ea1ff;
            border-color: rgba(94,161,255,0.45);
        }
        .indicator .step-stack {
            display: inline-flex;
            flex-direction: column;
            vertical-align: middle;
            margin-left: 2px;
        }
        .indicator .step-btn {
            appearance: none;
            display: block;
            width: 24px;
            height: 13px;
            border: 1px solid #3d4a5a;
            background: #1a2332;
            color: #8b949e;
            font-size: 9px;
            line-height: 1;
            cursor: pointer;
            padding: 0;
            margin: 0;
        }
        .indicator .step-btn:first-child {
            border-radius: 3px 3px 0 0;
            border-bottom: none;
        }
        .indicator .step-btn:last-child {
            border-radius: 0 0 3px 3px;
        }
        .indicator .step-btn:hover {
            background: #263241;
        }
        .indicator .step-btn:active {
            background: #3d4a5a;
        }
        .indicator input[type="text"] {
            appearance: none;
            border: 1px solid #263241;
            background: rgba(6,8,12,0.95);
            color: #d7e0ea;
            border-radius: 8px;
            padding: 7px 4px;
            font-size: 12px;
            outline: none;
            width: 44px;
            text-align: center;
        }
        .indicator input[type="text"]:focus {
            border-color: #5ea1ff;
        }
        #ama-fast {
            width: 38px;
        }
        .scale-toggle {
            appearance: none;
            min-width: 76px;
            height: 32px;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            border: 1px solid #263241;
            border-radius: 999px;
            background: rgba(10,14,19,0.92);
            color: #d7e0ea;
            font-size: 11px;
            font-weight: 700;
            letter-spacing: 0.45px;
            text-transform: uppercase;
            cursor: pointer;
            padding: 0 11px;
            transition: transform 120ms ease, border-color 120ms ease, background 120ms ease, color 120ms ease;
        }
        .scale-toggle:hover {
            transform: translateY(-1px);
            border-color: rgba(94,161,255,0.85);
            color: #fff;
        }
        .scale-toggle:active {
            transform: translateY(0);
        }
        .scale-toggle.is-linear {
            color: #5ea1ff;
            border-color: rgba(94,161,255,0.45);
        }
        .reset-btn {
            appearance: none;
            border: 1px solid #263241;
            background: rgba(24,30,39,0.85);
            color: #d7e0ea;
            font-size: 11px;
            font-weight: 700;
            letter-spacing: 0.45px;
            text-transform: uppercase;
            padding: 6px 11px;
            border-radius: 8px;
            cursor: pointer;
        }
        .reset-btn:hover {
            border-color: rgba(94,161,255,0.85);
            color: #fff;
        }
        .indicator .tag { font-size: 10px; color: #8290a2; text-transform: uppercase; letter-spacing: 0.5px; }
        .ama-slope-knob .tag { border:1px solid #263241; border-radius:8px; padding:5px 8px; background:rgba(24,30,39,0.85); color:#d7e0ea; font-weight:700; }
        .as-slider-wrap { position:relative; display:inline-flex; align-items:center; }
        .as-default-tick { position:absolute; bottom:-4px; width:2px; height:6px; border-radius:1px; background:#5ea1ff; pointer-events:none; transform:translateX(-1px); }
        .as-val { font-size:11px; color:#8b949e; width:44px; display:inline-block; text-align:right; }
        .as-val.is-default { color:#5ea1ff; font-weight:700; }
        #chart-shell { position: relative; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; }
        #price-chart { position: relative; flex: 1 1 auto; min-height: 0; overflow: hidden; }
        #volume-chart { position: relative; flex: 0 0 19%; min-height: 0; border-top: 1px solid #263241; overflow: hidden; }
        #legend {
            position: absolute;
            top: 14px;
            left: 14px;
            z-index: 4;
            padding: 10px 12px;
            min-width: 280px;
            max-width: calc(100vw - 28px);
            border: 1px solid #263241;
            border-radius: 12px;
            background: rgba(10,14,20,0.72);
            backdrop-filter: blur(10px);
        }
        .legend-line { display: flex; flex-wrap: wrap; gap: 10px 14px; align-items: center; font-size: 12px; }
        .legend-line + .legend-line { margin-top: 6px; padding-top: 6px; border-top: 1px solid rgba(255,255,255,0.06); }
        .legend-item { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
        .legend-dot { width: 10px; height: 10px; border-radius: 999px; flex: 0 0 auto; }
        .legend-label { color: #8290a2; text-transform: uppercase; letter-spacing: 0.45px; font-size: 12px; }
        .legend-value { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; color: #eef4fb; font-weight: 700; }
        .status { display: inline-flex; align-items: center; gap: 8px; font-size: 10px; color: #8290a2; text-transform: uppercase; letter-spacing: 0.5px; }
        .pill { border: 1px solid rgba(255,255,255,0.06); border-radius: 999px; padding: 4px 8px; background: rgba(255,255,255,0.03); }
        ${uplotBgCSS('#0b0f14')}
        ${cursorCSS()}
        @media (max-width: 980px) {
            #topbar { flex-direction: column; align-items: flex-start; }
            #toolbar { align-items: flex-start; }
            .toolbar-row { justify-content: flex-start; }
            .group { padding-left: 0; border-left: 0; flex-wrap: wrap; }
            #legend { min-width: 0; max-width: calc(100vw - 24px); }
        }
    </style>
</head>
<body>
    <div id="app">
        <div id="topbar">
            <div id="brand">
                <div id="title-row">
                    <form class="refresh-form" method="post" action="/__refresh"><button type="submit" id="refresh-btn" class="refresh-btn" title="Refresh: re-run the command that generated this chart, then reload. Needs the local server: start with dexbot tv … --serve." aria-label="Refresh chart"><span class="refresh-icon" aria-hidden="true">⟳</span><span class="refresh-label">Refresh</span></button></form><span id="refresh-hint" class="refresh-hint" aria-live="polite" hidden><span class="refresh-hint-text">Needs the local server (file:// has none). Run:</span><button type="button" id="refresh-cmd" class="refresh-cmd" title="Click to copy">${escapeHtml(serveCommandHint)}</button><span class="refresh-hint-text">then open <a href="${serveUrlHint}" target="_blank" rel="noopener">${serveUrlHint}</a>${serveUrlHintLabel}</span></span>
                    <div id="title">${escapeHtml(title)}</div>
                    <span id="data-age" title="Age of the newest candle, recomputed live in the browser. Fresh: under 24h, stale: 1–7 days, out of date: over a week.">—</span>
                </div>
                <div id="subtitle">${escapeHtml(poolLabel)} · ${escapeHtml(pairLabelNormal)} · ${escapeHtml(intervalLabel)} base · indicators from 1h</div>
            </div>
            <div id="toolbar">
                <div class="toolbar-row primary-toolbar-row">
                <div class="group">
                    <div class="indicator"><label><input type="checkbox" id="volume-toggle" checked> Volume</label> <button type="button" class="reset-btn" id="volume-unit-toggle" data-volume-mode="base" title="Volume units: base asset — click for quote asset">${escapeHtml(defaultPairMode === 'inverse' ? assetLabelB : assetLabelA)}</button></div>
                    <div class="indicator"><button type="button" class="scale-toggle ama-slope-toggle" id="ama-slope-toggle" aria-pressed="false" title="Show the AMA-Slope knobs: lookback, EMA, persist gate, max slope and max asymmetry. They steer the range tilt and the grid-reset replay.">AMA-Slope</button></div>
                    <div class="indicator">
                        <span class="tag">pair</span>
                        <button type="button" class="pair-toggle${defaultPairMode === 'inverse' ? ' is-inverse' : ''}" id="pair-toggle" aria-label="Swap pair orientation" title="Swap pair orientation" data-pair-mode="${escapeHtml(defaultPairMode)}">
                            <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                                <path d="M6.5 7H19v2H6.5v3L2 8.5 6.5 5v2Zm11 10H5v-2h12.5v-3L22 15.5 17.5 19v-2Z"/>
                            </svg>
                        </button>
                    </div>
                    <div class="indicator">
                        <span class="tag">scale</span>
                        <button type="button" class="scale-toggle${defaults.priceScale === 'linear' ? ' is-linear' : ''}" id="scale-toggle" data-scale="${escapeHtml(defaults.priceScale)}" aria-label="Toggle price scale" title="Toggle price scale">${defaults.priceScale === 'linear' ? 'Linear' : 'Log'}</button>
                    </div>
                </div>
                <div class="group" id="tf-group">
                    ${timeframes.map((item) => `<button class="time-btn${item.label === defaultTimeframe.label ? ' active' : ''}" data-timeframe="${escapeHtml(item.label)}"${item.enabled ? '' : ' disabled'}>${escapeHtml(item.label)}</button>`).join('')}
                </div>
                <div class="group">
                    <div class="indicator">
                        <label><input type="checkbox" id="sma-toggle"${defaults.smaEnabled ? ' checked' : ''}> SMA</label>
                        <input type="text" inputmode="numeric" id="sma-period" value="${defaults.smaPeriod}">
                        <span class="step-stack">
                            <button type="button" class="step-btn" id="sma-period-inc">▲</button>
                            <button type="button" class="step-btn" id="sma-period-dec">▼</button>
                        </span>
                    </div>
                    <div class="indicator">
                        <label><input type="checkbox" id="ema-toggle"${defaults.emaEnabled ? ' checked' : ''}> EMA</label>
                        <input type="text" inputmode="numeric" id="ema-period" value="${defaults.emaPeriod}">
                        <span class="step-stack">
                            <button type="button" class="step-btn" id="ema-period-inc">▲</button>
                            <button type="button" class="step-btn" id="ema-period-dec">▼</button>
                        </span>
                    </div>
                    ${(((payload.orderBuys?.length || 0) + (payload.orderSells?.length || 0) > 0 || payload.gridBounds?.low != null || payload.gridBounds?.high != null) ? '<div class="indicator"><label><input type="checkbox" id="orders-toggle"> Orders</label></div>' : '')}
                </div>
                </div>
                <div class="toolbar-row">
                <div class="group">
                    <div class="indicator">
                        <label><input type="checkbox" id="ama-toggle"${defaults.amaEnabled ? ' checked' : ''}> AMA</label>
                        <span class="tag">er</span>
                        <input type="text" inputmode="numeric" id="ama-er" value="${defaults.amaDefaults.erPeriod}">
                        <span class="step-stack">
                            <button type="button" class="step-btn" id="ama-er-inc">▲</button>
                            <button type="button" class="step-btn" id="ama-er-dec">▼</button>
                        </span>
                        <span class="tag">fast</span>
                        <input type="text" inputmode="decimal" id="ama-fast" value="${defaults.amaDefaults.fastPeriod}">
                        <span class="step-stack">
                            <button type="button" class="step-btn" id="ama-fast-inc">▲</button>
                            <button type="button" class="step-btn" id="ama-fast-dec">▼</button>
                        </span>
                        <span class="tag">slow</span>
                        <input type="text" inputmode="decimal" id="ama-slow" value="${defaults.amaDefaults.slowPeriod}">
                        <span class="step-stack">
                            <button type="button" class="step-btn" id="ama-slow-inc">▲</button>
                            <button type="button" class="step-btn" id="ama-slow-dec">▼</button>
                        </span>
                        <button type="button" class="reset-btn ama-preset-btn" data-ama-preset="AMA1" title="AMA1 (slow 62.1)">1</button>
                        <button type="button" class="reset-btn ama-preset-btn" data-ama-preset="AMA2" title="AMA2 (slow 71.5)">2</button>
                        <button type="button" class="reset-btn ama-preset-btn" data-ama-preset="AMA3" title="AMA3 (slow 83.5)">3</button>
                        <button type="button" class="reset-btn ama-preset-btn" data-ama-preset="AMA4" title="AMA4 (slow 99.3)">4</button>
                    </div>
                    <div class="indicator" title="Range band: when a grid-reset replay is available, it steps on accepted 1% AMA-price resets and uses the replay's accepted slope; otherwise it follows live AMA. Scale sizes it by AMA slope like the grid build. Turning either on also turns on what it needs (Range → AMA, Scale → Range + AMA)">
                        <label><input type="checkbox" id="range-toggle"${defaults.rangeEnabled ? ' checked' : ''}> Range</label>
                        <label title="Range Scaling: size the band by AMA slope like the grid build (trend side widens, opposite tightens) and fit the price axis to it. Turning it on also turns on Range and AMA"><input type="checkbox" id="range-scale-toggle"${defaults.rangeScaleEnabled ? ' checked' : ''}> Scale</label>
                        <span id="range-grid-wrap" style="display:inline" title="x-range around AMA (${RANGE_SPAN_MIN}x–${RANGE_SPAN_MAX}x)">
                            <input type="range" id="range-span" min="${RANGE_SPAN_MIN}" max="${RANGE_SPAN_MAX}" step="0.05" value="${defaults.rangeSpan.toFixed(2)}" style="width:90px;vertical-align:middle">
                            <span id="range-span-val" style="font-size:11px;color:#8b949e;width:40px;display:inline-block;text-align:right">${defaults.rangeSpan.toFixed(2)}x</span>
                        </span>
                    </div>
                    ${defaults.gridSim ? `<div class="indicator" title="Simulated grid resets: accepted grid center (step line) and range, recentered when the AMA moves past the AMA-\u0394 threshold or the AMA slope past AMA-Slope \u0394">
                        <label><input type="checkbox" id="grid-sim-toggle"${defaults.gridSimEnabled ? ' checked' : ''}> Resets</label>
                    </div>` : ''}
                    <div class="indicator">
                        <label title="Init Offset"><input type="checkbox" id="ama-init-offset-toggle"> Offset</label>
                        <input type="range" id="ama-init-offset" min="-50" max="50" value="0" step="1" style="width:90px;vertical-align:middle" disabled>
                        <span id="ama-init-offset-val" style="font-size:11px;color:#8b949e;width:32px;display:inline-block;text-align:right">0%</span>
                    </div>
                </div>
                </div>
                <div class="toolbar-row ama-slope-row" id="ama-slope-row" style="display:none">
                    <div class="group">
                        <div class="indicator"><button type="button" class="reset-btn" id="ama-slope-reset" title="Restore the centralized AMA-Slope defaults (constants only) for all five knobs">reset</button></div>
                        <div class="indicator ama-slope-knob" title="Lookback bars for the Huber slope (${AS_LOOKBACK_MIN}-${AS_LOOKBACK_MAX}); blue tick = constants default">
                            <span class="tag">lb</span>
                            <span class="as-slider-wrap">
                                <input type="range" id="as-lb" min="${AS_LOOKBACK_MIN}" max="${AS_LOOKBACK_MAX}" step="1" value="${amaSlopeKnobs.lb}" style="width:90px;vertical-align:middle">
                                <span class="as-default-tick" style="left:${asTickLeft(asTickPct(amaSlopeDefaults.lb, AS_LOOKBACK_MIN, AS_LOOKBACK_MAX))}" title="default ${amaSlopeDefaults.lb}"></span>
                            </span>
                            <span class="as-val" id="as-lb-val" data-default="${amaSlopeDefaults.lb}">${amaSlopeKnobs.lb}</span>
                        </div>
                        <div class="indicator ama-slope-knob" title="Slope EMA alpha, logarithmic: left = 1 (off), right = ${AS_EMA_MIN.toFixed(4)} (heaviest); blue tick = constants default">
                            <span class="tag">ema</span>
                            <span class="as-slider-wrap">
                                <input type="range" id="as-ema" min="0" max="${AS_EMA_STEPS}" step="1" value="${asEmaToSlider(amaSlopeKnobs.ema)}" style="width:90px;vertical-align:middle">
                                <span class="as-default-tick" style="left:${asTickLeft(asEmaToSlider(amaSlopeDefaults.ema) / AS_EMA_STEPS * 100)}" title="default ${amaSlopeDefaults.ema >= 1 ? 'off' : amaSlopeDefaults.ema.toFixed(3)}"></span>
                            </span>
                            <span class="as-val" id="as-ema-val" data-default="${amaSlopeDefaults.ema}">${amaSlopeKnobs.ema >= 1 ? 'off' : amaSlopeKnobs.ema.toFixed(3)}</span>
                        </div>
                        <div class="indicator ama-slope-knob" title="Consecutive confirming bars before a slope reset (${AS_PERSIST_MIN}-${AS_PERSIST_MAX}; 0/1 = first crossing); blue tick = constants default">
                            <span class="tag">persist</span>
                            <span class="as-slider-wrap">
                                <input type="range" id="as-persist" min="${AS_PERSIST_MIN}" max="${AS_PERSIST_MAX}" step="1" value="${amaSlopeKnobs.persist}" style="width:90px;vertical-align:middle">
                                <span class="as-default-tick" style="left:${asTickLeft(asTickPct(amaSlopeDefaults.persist, AS_PERSIST_MIN, AS_PERSIST_MAX))}" title="default ${amaSlopeDefaults.persist}"></span>
                            </span>
                            <span class="as-val" id="as-persist-val" data-default="${amaSlopeDefaults.persist}">${amaSlopeKnobs.persist}</span>
                        </div>
                        <div class="indicator ama-slope-knob" title="Max slope %/bar used to scale the tilt, logarithmic (${AS_MAX_S_MIN}-${AS_MAX_S_MAX}); blue tick = constants default">
                            <span class="tag">maxS</span>
                            <span class="as-slider-wrap">
                                <input type="range" id="as-max-s" min="0" max="${AS_MAX_S_STEPS}" step="1" value="${asMaxSToSlider(amaSlopeKnobs.maxS)}" style="width:90px;vertical-align:middle">
                                <span class="as-default-tick" style="left:${asTickLeft(asMaxSToSlider(amaSlopeDefaults.maxS) / AS_MAX_S_STEPS * 100)}" title="default ${amaSlopeDefaults.maxS.toFixed(3)}"></span>
                            </span>
                            <span class="as-val" id="as-max-s-val" data-default="${amaSlopeDefaults.maxS}">${amaSlopeKnobs.maxS.toFixed(3)}</span>
                        </div>
                        <div class="indicator ama-slope-knob" title="Max asymmetry factor for the tilted range (${AS_ASYM_MIN.toFixed(3)}-${AS_ASYM_MAX.toFixed(3)}); blue tick = constants default">
                            <span class="tag">maxAsym</span>
                            <span class="as-slider-wrap">
                                <input type="range" id="as-max-asym" min="${AS_ASYM_MIN}" max="${AS_ASYM_MAX}" step="0.001" value="${amaSlopeKnobs.maxAsym}" style="width:90px;vertical-align:middle">
                                <span class="as-default-tick" style="left:${asTickLeft(asTickPct(amaSlopeDefaults.maxAsym, AS_ASYM_MIN, AS_ASYM_MAX))}" title="default ${amaSlopeDefaults.maxAsym.toFixed(3)}"></span>
                            </span>
                            <span class="as-val" id="as-max-asym-val" data-default="${amaSlopeDefaults.maxAsym}">${amaSlopeKnobs.maxAsym.toFixed(3)}</span>
                        </div>
                    </div>
                </div>
            </div>
        </div>
        <div id="chart-shell">
            <div id="legend">
                <div class="legend-line">
                    <span class="legend-item"><span class="legend-label">Time</span> <span class="legend-value" id="legend-time">-</span></span>
                    <span class="legend-item"><span class="legend-label">C</span> <span class="legend-value" id="legend-close">-</span></span>
                    <span class="legend-item"><span class="legend-label">Delta</span> <span class="legend-value" id="legend-delta">-</span></span>
                    <span class="legend-item"><span class="legend-label">Vol</span> <span class="legend-value" id="legend-volume" title="${payload.volumeIsCount ? 'Volume: feed publish count per bucket' : 'Volume units — click to switch base/quote'}" style="cursor:${payload.volumeIsCount ? 'default' : 'pointer'}">-</span></span>
                </div>
                <div class="legend-line">
                    <span class="legend-item"><span class="legend-dot" style="background:#f472b6"></span><span class="legend-label">SMA</span> <span class="legend-value" id="legend-sma">-</span></span>
                    <span class="legend-item"><span class="legend-dot" style="background:#38bdf8"></span><span class="legend-label">EMA</span> <span class="legend-value" id="legend-ema">-</span></span>
                    <span class="legend-item"><span class="legend-dot" style="background:#22c55e"></span><span class="legend-label">AMA Init</span> <span class="legend-value" id="legend-sma-init">-</span></span>
                    <span class="legend-item"><span class="legend-dot" style="background:#facc15"></span><span class="legend-label">AMA</span> <span class="legend-value" id="legend-ama">-</span></span>
                    ${defaults.gridSim ? `<span class="legend-item"><span class="legend-dot" style="background:#c084fc"></span><span class="legend-label" title="Grid center the bot would be running right now (step line)">Grid</span> <span class="legend-value" id="legend-grid-center">-</span><span class="legend-value" id="legend-grid-reason"></span></span>` : ''}
                </div>
            </div>
            <div id="price-chart" title="Wheel: zoom time (out = empty space around data) · Shift+wheel: zoom price · Drag: pan time + price (sets manual price scale) · Wheel/drag on price axis: zoom price · Drag on time axis: zoom time · Double-click price axis: autofit"></div>
            <div id="volume-chart"></div>
        </div>
    </div>

    <script id="payload" type="application/json">${serializeJsonForScript(payload)}</script>

    <script>
    (function () {
        const payload = JSON.parse(document.getElementById('payload').textContent);
        const priceEl = document.getElementById('price-chart');
        const volumeEl = document.getElementById('volume-chart');
        const baseCandles = Array.isArray(payload.candles) ? payload.candles.slice() : [];
        const baseCloseValues = baseCandles.map((c) => c.close);
        // Live data-age badge: recomputed from the clock every minute, so a chart
        // saved or opened later shows how stale its newest candle is. The
        // freshness anchor is the newest candle's bucket time, embedded at
        // generation time; the interval sets the color thresholds.
        const dataAgeEl = document.getElementById('data-age');
        const dataUpdatedAtSec = Number(payload.dataUpdatedAtSec) > 0 ? Number(payload.dataUpdatedAtSec) : NaN;
        function formatDataAge(sec) {
            const totalMin = Math.floor(sec / 60);
            if (totalMin < 60) return totalMin + 'm';
            const totalHours = Math.floor(totalMin / 60);
            if (totalHours < 24) return totalHours + 'h ' + String(totalMin % 60).padStart(2, '0') + 'm';
            return Math.floor(totalHours / 24) + 'd ' + (totalHours % 24) + 'h';
        }
        function refreshDataAge() {
            if (!dataAgeEl) return;
            if (!Number.isFinite(dataUpdatedAtSec)) {
                dataAgeEl.className = 'is-unknown';
                dataAgeEl.textContent = '—';
                return;
            }
            const ageSec = Math.max(0, Date.now() / 1000 - dataUpdatedAtSec);
            // Fresh: under 24h. Stale: 1d–7d. Out of date: over a week.
            const DAY = 86400;
            const level = ageSec < DAY ? 'fresh'
                : ageSec < DAY * 7 ? 'stale' : 'outdated';
            dataAgeEl.className = level === 'fresh' ? '' : 'is-' + level;
            dataAgeEl.textContent = formatDataAge(ageSec);
            dataAgeEl.title = 'Newest candle in this chart is ' + Math.round(ageSec / 60) + ' minute(s) old (computed live in the browser).';
        }
        refreshDataAge();
        setInterval(refreshDataAge, 60000);
        // Auto-reload onto fresh data: tv_serve regenerates when the chart
        // file reaches its age limit (hourly by default; a manual Refresh
        // resets that clock) and bumps its generation counter. Poll every
        // minute — and immediately when the tab becomes visible again,
        // since timers freeze in hidden tabs — and reload when the server
        // chart is newer than this page, so data behind an open tab never
        // lags a regeneration. Served http(s) pages poll their own origin;
        // a copy opened from the saved file (file://) discovers its serve
        // process on localhost by matching the chart path tv_serve reports
        // (the server may not be on the default port), then reload() simply
        // re-reads the regenerated file from disk. No server reachable is a
        // quiet no-op — the manual Refresh form above still works as before.
        // file:// pages also expose triggerFileRefresh (assigned in the
        // block below) so the in-chart Refresh button can POST to the
        // discovered server instead of dead-ending on the form guard.
        let triggerFileRefresh = null;
        {
            let serveGeneration = null;
            const pageGeneratedAtMs = Number(payload.generatedAtMs) || 0;
            const isFilePage = window.location.protocol === 'file:';
            let serveBase = isFilePage ? null : '';
            const fetchServeVersion = async (base) => {
                const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
                const timer = ctrl ? setTimeout(() => ctrl.abort(), 1000) : null;
                try {
                    const res = await fetch(base + '/__version', { cache: 'no-store', signal: ctrl ? ctrl.signal : undefined });
                    if (!res.ok) return null;
                    return await res.json();
                } finally { if (timer) clearTimeout(timer); }
            };
            const discoverServe = async () => {
                let ownPath = '';
                try { ownPath = decodeURIComponent(window.location.pathname || ''); } catch (err) { ownPath = window.location.pathname || ''; }
                const ownBase = ownPath.split('/').pop() || '';
                let basenameMatch = null;
                for (let port = 4173; port < 4173 + 20; port++) {
                    const base = 'http://127.0.0.1:' + port;
                    let data = null;
                    try { data = await fetchServeVersion(base); } catch (err) { data = null; }
                    if (!data || typeof data.chartFile !== 'string') continue;
                    if (data.chartFile === ownPath) return { base, data };
                    if (!basenameMatch && ownBase && data.chartFile.split('/').pop() === ownBase) basenameMatch = { base, data };
                }
                return basenameMatch;
            };
            // Reload-loop guard, counted per chart-file update: sessionStorage
            // survives the reload, so if a reload somehow serves this same
            // stale page again, stop after a couple of attempts for that
            // update instead of looping forever.
            const reloadAttemptsFor = (updatedAtMs) => {
                try {
                    const parts = (sessionStorage.getItem('dexbot-tv-reloaded-updated-at') || '').split('#');
                    return Number(parts[0]) === updatedAtMs ? (Number(parts[1]) || 0) : 0;
                } catch (err) { return 0; }
            };
            const claimReload = (updatedAtMs) => {
                const attempts = reloadAttemptsFor(updatedAtMs);
                if (attempts >= 2) return false;
                try { sessionStorage.setItem('dexbot-tv-reloaded-updated-at', String(updatedAtMs) + '#' + (attempts + 1)); } catch (err) { /* storage unavailable: reload anyway */ }
                return true;
            };
            const pollServeGeneration = async () => {
                try {
                    let data = null;
                    if (serveBase === null) {
                        const found = await discoverServe();
                        if (!found) return;
                        serveBase = found.base;
                        data = found.data;
                    } else {
                        try { data = await fetchServeVersion(serveBase); } catch (err) { data = null; }
                        if (!data) { if (isFilePage) serveBase = null; return; }
                    }
                    const gen = Number(data && data.generation);
                    if (!Number.isFinite(gen)) return;
                    const updatedAtMs = Number(data && data.updatedAtMs);
                    // Chart file rewritten well after this page rendered
                    // (age-limit auto-regen or manual refresh): reload onto
                    // it — including on the first poll, where baselining
                    // would otherwise absorb the new generation and pin
                    // this tab to stale data until the next regeneration.
                    const fileNewerThanPage = pageGeneratedAtMs > 0 && Number.isFinite(updatedAtMs) && updatedAtMs > pageGeneratedAtMs + 5000;
                    if (fileNewerThanPage) {
                        if (claimReload(updatedAtMs)) window.location.reload();
                        serveGeneration = gen;
                        return;
                    }
                    if (serveGeneration === null) { serveGeneration = gen; return; }
                    if (gen > serveGeneration && claimReload(updatedAtMs)) window.location.reload();
                } catch (err) { /* not tv_serve, or server down: keep polling quietly */ }
            };
            pollServeGeneration();
            setInterval(pollServeGeneration, 60000);
            // Hidden tabs freeze timers (and this poll); check again the
            // moment the tab is shown/focused so a chart that aged past its
            // limit — or was regenerated — while away reloads at once.
            document.addEventListener('visibilitychange', () => { if (!document.hidden) void pollServeGeneration(); });
            window.addEventListener('focus', () => { void pollServeGeneration(); });
            if (isFilePage) {
                // Manual Refresh from the saved copy: POST to the discovered
                // server (which regenerates, then 303s); the caller reloads
                // this file tab once that completes. No server -> false, and
                // the form guard below shows the run-the-server hint.
                triggerFileRefresh = async () => {
                    try {
                        let base = serveBase;
                        if (base === null) {
                            const found = await discoverServe();
                            if (!found) return false;
                            base = found.base;
                            serveBase = base;
                        }
                        const res = await fetch(base + '/__refresh', { method: 'POST', cache: 'no-store' });
                        return res.ok;
                    } catch (err) { return false; }
                };
            }
        }
        // Refresh from disk: on a plain file:// copy the form's POST to
        // /__refresh resolves to file:///__refresh — "file not found", and the
        // chart is gone. So intercept the submit: if the localhost discovery
        // above found this chart's serve process, POST its /__refresh and
        // reload here once regeneration finishes; otherwise stay on the
        // chart and explain how to get a live button. The served (http)
        // case keeps the no-JS form untouched.
        const refreshForm = document.querySelector('.refresh-form');
        const refreshBtn = document.getElementById('refresh-btn');
        const refreshHint = document.getElementById('refresh-hint');
        const SERVE_COMMAND_HINT = ${JSON.stringify(serveCommandHint)};
        if (refreshForm && refreshBtn && window.location.protocol === 'file:') {
            const explain = 'Needs the local server (file:// has none). Run \`' + SERVE_COMMAND_HINT + '\`, then open ' + ${JSON.stringify(serveUrlHint)};
            refreshBtn.title = 'Refresh: re-run via the local serve server if it is running, then reload.';
            refreshForm.addEventListener('submit', async (event) => {
                event.preventDefault();
                if (triggerFileRefresh && !refreshBtn.disabled) {
                    refreshBtn.disabled = true;
                    refreshBtn.title = 'Refreshing chart via the local server…';
                    const refreshed = await triggerFileRefresh();
                    if (refreshed) { window.location.reload(); return; }
                    refreshBtn.disabled = false;
                }
                refreshBtn.classList.add('is-error');
                refreshBtn.title = explain;
                if (refreshHint) refreshHint.hidden = false;
            });
            // Command on its own monospace line: click to copy (Clipboard API,
            // falling back to a temporary textarea on file:// where the async
            // clipboard may be unavailable or denied).
            const refreshCmd = document.getElementById('refresh-cmd');
            if (refreshCmd) {
                const copyTitle = refreshCmd.title;
                let copyTimer = null;
                refreshCmd.addEventListener('click', async () => {
                    const cmd = refreshCmd.textContent.trim();
                    let copied = false;
                    try {
                        if (navigator.clipboard && navigator.clipboard.writeText) {
                            await navigator.clipboard.writeText(cmd);
                            copied = true;
                        }
                    } catch (err) { copied = false; }
                    if (!copied) {
                        const ta = document.createElement('textarea');
                        ta.value = cmd;
                        ta.style.position = 'fixed';
                        ta.style.opacity = '0';
                        document.body.appendChild(ta);
                        ta.select();
                        try { copied = document.execCommand('copy'); } catch (err) { copied = false; }
                        ta.remove();
                    }
                    if (copied) {
                        refreshCmd.classList.add('is-copied');
                        refreshCmd.title = 'Copied!';
                        if (copyTimer) clearTimeout(copyTimer);
                        copyTimer = setTimeout(() => {
                            refreshCmd.classList.remove('is-copied');
                            refreshCmd.title = copyTitle;
                        }, 1500);
                    }
                });
            }
        }
        const timeframes = Array.isArray(payload.timeframes) ? payload.timeframes.slice() : [];
        const timeframeMap = new Map(timeframes.map((item) => [item.label, item]));
        const STORAGE_KEY = typeof payload.storageKey === 'string' && payload.storageKey.length > 0
            ? payload.storageKey
            : 'dexbot2-tradingview-uplot-v3:default';
        const SYNC_KEY = typeof payload.syncKey === 'string' && payload.syncKey.length > 0
            ? payload.syncKey
            : 'dexbot2-tradingview-sync';

        const state = loadState();
        let currentTimeframe = state.timeframe || payload.defaultTimeframe || '1h';
        let currentSmaEnabled = state.smaEnabled ?? !!payload.smaEnabled;
        let currentSmaPeriod = Number.isFinite(state.smaPeriod) ? state.smaPeriod : Number(payload.smaPeriod || 250);
        let currentAmaEnabled = state.amaEnabled ?? !!payload.amaEnabled;
        let currentAmaErPeriod = Number.isFinite(state.amaErPeriod)
            ? Number(state.amaErPeriod)
            : Number(payload.amaDefaults?.erPeriod || ${MARKET_ADAPTER.AMAS.AMA3.erPeriod});
        let currentAmaFastPeriod = Number.isFinite(state.amaFastPeriod)
            ? Number(state.amaFastPeriod)
            : Number(payload.amaDefaults?.fastPeriod || ${MARKET_ADAPTER.AMAS.AMA3.fastPeriod});
        let currentAmaSlowPeriod = Number.isFinite(state.amaSlowPeriod)
            ? Number(state.amaSlowPeriod)
            : Number(payload.amaDefaults?.slowPeriod || ${MARKET_ADAPTER.AMAS.AMA3.slowPeriod});
        let currentEmaEnabled = state.emaEnabled ?? !!payload.emaEnabled;
        let currentEmaPeriod = Number.isFinite(state.emaPeriod) ? state.emaPeriod : Number(payload.emaPeriod || 250);
        let currentRangeEnabled = state.rangeEnabled ?? !!payload.rangeEnabled;
        let currentRangeScaleEnabled = state.rangeScaleEnabled ?? !!payload.rangeScaleEnabled;
        // Dependency chain: the band is built from the AMA price, and Scale sizes
        // the band by AMA slope, so Scale needs Range and both need AMA. A
        // persisted state (or CLI default) that enabled Scale without them would
        // render a dead toggle, so re-apply the same auto opt-in on load.
        if (currentRangeScaleEnabled) currentRangeEnabled = true;
        if (currentRangeEnabled || currentRangeScaleEnabled) currentAmaEnabled = true;
        let currentRangeWidthPct = Number.isFinite(state.rangeWidthPct) && Number(state.rangeWidthPct) > 0
            ? Number(state.rangeWidthPct)
            : (Number.isFinite(Number(payload.rangeWidthPct)) && Number(payload.rangeWidthPct) > 0 ? Number(payload.rangeWidthPct) : 2);
        let currentRangeSpan = Number.isFinite(state.rangeSpan) && Number(state.rangeSpan) > 0
            ? Math.min(${RANGE_SPAN_MAX}, Math.max(${RANGE_SPAN_MIN}, Number(state.rangeSpan)))
            : (Number.isFinite(Number(payload.rangeSpan)) && Number(payload.rangeSpan) > 0 ? Math.min(${RANGE_SPAN_MAX}, Math.max(${RANGE_SPAN_MIN}, Number(payload.rangeSpan))) : ${RANGE_SPAN_DEFAULT});
        // Orders overlay is off by default (persisted per-chart choice wins
        // once the user toggles it; saveState persists ordersVisible).
        let currentOrdersVisible = state.ordersVisible ?? false;
        // Grid-reset simulation (AMA-price Δ / AMA-slope Δ). Static per
        // generation: payload.gridSim is null for non-AMA charts, which removes
        // the toggle, the series and the panel together.
        const gridSimCfg = payload.gridSim || null;
        let currentGridSimEnabled = gridSimCfg ? (state.gridSimEnabled ?? !!payload.gridSimEnabled) : false;
        // AMA-Slope row: per-chart overrides seeded from the resolved bot
        // config (payload.amaSlopeKnobs), clamped to the selector's own bounds.
        const asKnobs = payload.amaSlopeKnobs || {};
        const asDefaults = payload.amaSlopeDefaults || {};
        const asNum = (raw, fallback) => Number.isFinite(Number(raw)) ? Number(raw) : fallback;
        let currentAmaSlopePanelVisible = state.amaSlopePanelVisible === true;
        let currentAmaSlopeLb = Math.round(clamp(asNum(state.amaSlopeLb, asNum(asKnobs.lb, ${MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS})), ${AS_LOOKBACK_MIN}, ${AS_LOOKBACK_MAX}));
        let currentAmaSlopeEma = clamp(asNum(state.amaSlopeEma, asNum(asKnobs.ema, ${JSON.stringify(defaultEmaAlpha)})), ${AS_EMA_MIN}, ${AS_EMA_MAX});
        let currentAmaSlopePersist = Math.round(clamp(asNum(state.amaSlopePersist, asNum(asKnobs.persist, ${MARKET_ADAPTER.AMA_SLOPE_PERSIST_BARS})), ${AS_PERSIST_MIN}, ${AS_PERSIST_MAX}));
        let currentAmaSlopeMaxS = clamp(asNum(state.amaSlopeMaxS, asNum(asKnobs.maxS, ${JSON.stringify(rangeSlope.maxSlopePct)})), ${AS_MAX_S_MIN}, ${AS_MAX_S_MAX});
        let currentAmaSlopeMaxAsym = clamp(asNum(state.amaSlopeMaxAsym, asNum(asKnobs.maxAsym, ${JSON.stringify(rangeSlope.maxAsymmetryFactor)})), ${AS_ASYM_MIN}, ${AS_ASYM_MAX});
        // Logarithmic EMA slider: position 0 = alpha 1 (off), ${AS_EMA_STEPS} = ${AS_EMA_MIN}.
        function asEmaToSlider(alpha) {
            const a = Math.max(${AS_EMA_MIN}, Math.min(${AS_EMA_MAX}, Number(alpha) || ${AS_EMA_MAX}));
            return Math.round(Math.log(${AS_EMA_MAX} / a) / Math.log(${AS_EMA_MAX} / ${AS_EMA_MIN}) * ${AS_EMA_STEPS});
        }
        function asSliderToEma(pos) {
            const t = Math.max(0, Math.min(${AS_EMA_STEPS}, Number(pos) || 0)) / ${AS_EMA_STEPS};
            return Math.max(${AS_EMA_MIN}, Math.min(${AS_EMA_MAX}, ${AS_EMA_MAX} * Math.pow(${AS_EMA_MIN} / ${AS_EMA_MAX}, t)));
        }
        // maxS uses the same log treatment: equal distance per decade between
        // ${AS_MAX_S_MIN} and ${AS_MAX_S_MAX} %/bar.
        function asMaxSToSlider(value) {
            const v = Math.max(${AS_MAX_S_MIN}, Math.min(${AS_MAX_S_MAX}, Number(value) || ${AS_MAX_S_MIN}));
            return Math.round(Math.log(v / ${AS_MAX_S_MIN}) / Math.log(${AS_MAX_S_MAX} / ${AS_MAX_S_MIN}) * ${AS_MAX_S_STEPS});
        }
        function asSliderToMaxS(pos) {
            const t = Math.max(0, Math.min(${AS_MAX_S_STEPS}, Number(pos) || 0)) / ${AS_MAX_S_STEPS};
            return Math.max(${AS_MAX_S_MIN}, Math.min(${AS_MAX_S_MAX}, ${AS_MAX_S_MIN} * Math.pow(${AS_MAX_S_MAX} / ${AS_MAX_S_MIN}, t)));
        }
        function resetAmaSlopeKnobs() {
            // Shipped constants only (pre-general-settings snapshot): the bot
            // config seeds the current values, but reset returns to code defaults.
            currentAmaSlopeLb = Math.round(clamp(asNum(asDefaults.lb, ${JSON.stringify(amaSlopeDefaults.lb)}), ${AS_LOOKBACK_MIN}, ${AS_LOOKBACK_MAX}));
            currentAmaSlopeEma = clamp(asNum(asDefaults.ema, ${JSON.stringify(amaSlopeDefaults.ema)}), ${AS_EMA_MIN}, ${AS_EMA_MAX});
            currentAmaSlopePersist = Math.round(clamp(asNum(asDefaults.persist, ${JSON.stringify(amaSlopeDefaults.persist)}), ${AS_PERSIST_MIN}, ${AS_PERSIST_MAX}));
            currentAmaSlopeMaxS = clamp(asNum(asDefaults.maxS, ${JSON.stringify(amaSlopeDefaults.maxS)}), ${AS_MAX_S_MIN}, ${AS_MAX_S_MAX});
            currentAmaSlopeMaxAsym = clamp(asNum(asDefaults.maxAsym, ${JSON.stringify(amaSlopeDefaults.maxAsym)}), ${AS_ASYM_MIN}, ${AS_ASYM_MAX});
        }
        let currentVolumeVisible = state.volumeVisible ?? true;
        let currentVolumeMode = state.volumeMode === 'quote' ? 'quote' : 'base';
        // Static per generation: the overlay (levels, reserve/ceiling lines,
        // spread label) exists only when order data was embedded.
        // --no-orders or a missing orders file therefore removes the whole
        // overlay, including the reserve/ceiling lines.
        const hasOrders = ((payload.orderBuys?.length || 0) + (payload.orderSells?.length || 0)) > 0;
        // Bounds-only grids (virtual slots, no live levels yet) still show
        // the reserve/ceiling lines; levels/spread/panel rows need live data.
        const hasBounds = payload.gridBounds?.low != null || payload.gridBounds?.high != null;
        let currentAmaInitOffsetEnabled = false;
        let currentAmaInitOffset = Number.isFinite(state.amaInitOffset) ? state.amaInitOffset : 0;
        let currentPriceScale = state.priceScale || payload.priceScale || 'log';
        let currentPairMode = state.pairMode === 'inverse' ? 'inverse' : (payload.defaultPairMode === 'inverse' ? 'inverse' : 'normal');
        // Orientation the overlays are computed on (the bot's own pair
        // orientation when stamped by the analyzer, else the payload
        // orientation). The opposite view reciprocates sampled overlays.
        const amaComputeMode = payload.amaComputeMode === 'inverse' ? 'inverse' : 'normal';
        let currentCandles = [];
        let currentSeriesState = null;
        let currentSeriesCandles = baseCandles;
        let currentOpen = [];
        let currentHigh = [];
        let currentLow = [];
        let currentClose = [];
        let currentDisplayCandles = [];
        let currentPriceData = [];
        let currentVolumeData = [];
        let currentSma = [];
        let currentAma = [];
        let currentEma = [];
        let currentSmaInit = [];
        let currentSmaInitOff = [];
        let currentAmaOff = [];
        let currentRangeUpper = [];
        let currentRangeLower = [];
        let currentGridCenter = [];
        let currentSimUpper = [];
        let currentSimLower = [];
        let currentSimReason = [];
        let currentSimStats = null;
        let priceChart = null;
        let volumeChart = null;
        let lastRenderedPriceScale = null;
        let charts = [];
        let chartEventsBound = false;
        let manualYRange = null;
        let lastCandleKey = null;
        let pendingRange = null;
        let pendingRangeRaf = 0;
        let rangePanelRaf = 0;
        let yRefitRaf = 0;
        let pendingViewY = null;
        let xMin = 0;
        let xMax = 0;
        let smaWorker = null;
        let smaWorkerJob = null;
        let smaWorkerStartRaf = 0;
        let smaWorkerPaintRaf = 0;
        let smaWorkerSeq = 0;
        const aggregateCache = new Map();
        const smaCache = new Map();
        const amaCache = new Map();
        const emaCache = new Map();
        const seriesCache = new Map();

        ${UPLOT_SHARED_SCRIPT}

        // TradingView-exporter interaction overrides (PR #3 / #11 feature):
        // redeclare after UPLOT_SHARED_SCRIPT so these hoisted declarations win
        // for this page only, without mutating the shared stack used by other charts.
        function bindWheelZoom(chart) {
            chart.root.addEventListener('wheel', (e) => {
                if (e.ctrlKey || e.metaKey || e.altKey) return;
                e.preventDefault();
                const rect = chart.root.getBoundingClientRect();
                const pxRatio = chart.pxRatio || 1;
                const bboxLeft = chart.bbox ? chart.bbox.left / pxRatio : 0;
                const bboxTop = chart.bbox ? chart.bbox.top / pxRatio : 0;
                // Shift+wheel scales price (cursor-anchored) anywhere over the
                // price pane — same as wheeling over the price axis. Volume has
                // no manual Y lock, so it keeps the timeframe zoom.
                if (chart === priceChart && (e.shiftKey || inYAxisZone(chart, e.clientX))) {
                    const centerY = chart.posToVal(e.clientY - rect.top - bboxTop, 'y');
                    const delta = e.deltaY !== 0 ? e.deltaY : e.deltaX;
                    zoomYAt(chart, centerY, delta < 0 ? 0.91 : 1.10);
                    return;
                }
                e.stopPropagation();
                const left = e.clientX - rect.left - bboxLeft;
                const center = chart.posToVal(left, 'x');
                const s = chart.scales.x || {};
                const currMin = Number.isFinite(s.min) ? s.min : xMin;
                const currMax = Number.isFinite(s.max) ? s.max : xMax;
                const span = currMax - currMin;
                if (!Number.isFinite(span) || span <= 0) return;
                const factor = e.deltaY < 0 ? 0.85 : 1.15;
                // Uloszoomaus datan reunojen yli: kokonaisnakyyma enintaan 2.5x datan pituus
                const fullSpan = Math.max(1, xMax - xMin);
                const nextSpan = Math.max(1, Math.min(fullSpan * 2.5, span * factor));
                const ratio = (center - currMin) / span;
                syncXRange(center - nextSpan * ratio, center - nextSpan * ratio + nextSpan);
            }, { passive: false });
        }
        function clampRange(min, max) {
            if (!Number.isFinite(xMin) || !Number.isFinite(xMax) || xMax <= xMin) return null;
            if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return null;
            // Allow empty space on both sides of the data (TradingView-style):
            // enintaan 75 % datan pituudesta reunapuskurina kummallekin puolelle.
            // Span-locked: pans slide the window and never squash it — only a
            // deliberate over-wide zoom-out is centered down to the limit.
            // Plot drags therefore move but never scale; scaling lives on
            // the axis gutters alone.
            const dataSpan = Math.max(1, xMax - xMin);
            const maxPad = dataSpan * 0.75;
            const lo = xMin - maxPad;
            const hi = xMax + maxPad;
            const span = max - min;
            if (span > hi - lo) {
                const center = (min + max) / 2;
                const half = (hi - lo) / 2;
                return { min: center - half, max: center + half };
            }
            let nMin = min;
            if (nMin < lo) nMin = lo;
            if (nMin + span > hi) nMin = hi - span;
            return { min: nMin, max: nMin + span };
        }
        function syncXRange(min, max) {
            pendingRange = clampRange(min, max);
            if (pendingRangeRaf) return;
            pendingRangeRaf = requestAnimationFrame(() => {
                const next = pendingRange;
                pendingRange = null;
                pendingRangeRaf = 0;
                if (!next || charts.length === 0) return;
                charts.forEach((chart) => chart.batch(() => chart.setScale('x', next)));
            });
        }
        function bindPan(chart) {
            let dragging = false;
            let startClientX = 0;
            let startClientY = 0;
            let startMin = 0;
            let startMax = 0;
            let startYRange = null;
            let startBboxLeft = 0;
            let startBboxTop = 0;
            let panRaf = 0;
            let pendingPan = null;
            const applyPendingPan = () => {
                panRaf = 0;
                const p = pendingPan;
                pendingPan = null;
                if (!dragging || !p) return;
                // Plot drag pans time and price (TradingView-style): the price
                // move sets a manual Y range; double-click the price axis to
                // return to autofit. Axis gutters never pan — they scale.
                if (chart === priceChart && startYRange && Number.isFinite(p.clientY)) {
                    // Plot-relative coords: subtract the axis gutter offset
                    // (bbox) like bindWheelZoom. On linear scales the offset
                    // cancels in subtraction, but on log scale the ratio
                    // corrupts and vertical drag dies without it.
                    const vStart = chart.posToVal(p.startY - p.rectTop - p.bboxTop, 'y');
                    const vCur = chart.posToVal(p.clientY - p.rectTop - p.bboxTop, 'y');
                    if (Number.isFinite(vStart) && Number.isFinite(vCur) && vCur !== vStart) {
                        // Rigid move only: the span is locked by construction so a
                        // plot drag can never rescale — Y scaling happens solely
                        // on the price-axis gutter (wheel/drag there).
                        if (currentPriceScale === 'log') {
                            const ratio = Math.max(1e-12, vStart) / Math.max(1e-12, vCur);
                            const spanRatio = startYRange.max / startYRange.min;
                            if (Number.isFinite(ratio) && ratio > 0 && Number.isFinite(spanRatio) && spanRatio > 0) {
                                const nextMin = startYRange.min * ratio;
                                applyYRange(chart, nextMin, nextMin * spanRatio);
                            }
                        } else {
                            const dy = vStart - vCur;
                            const span = startYRange.max - startYRange.min;
                            if (Number.isFinite(dy) && Number.isFinite(span) && span > 0) {
                                const nextMin = startYRange.min + dy;
                                applyYRange(chart, nextMin, nextMin + span);
                            }
                        }
                    }
                }
                const delta = chart.posToVal(p.clientX - p.rectLeft - p.bboxLeft, 'x') - chart.posToVal(p.startX - p.rectLeft - p.bboxLeft, 'x');
                syncXRange(startMin - delta, startMax - delta);
            };
            const onMove = (e) => {
                if (!dragging) return;
                e.preventDefault();
                const rect = chart.root.getBoundingClientRect();
                pendingPan = {
                    clientX: e.clientX, clientY: e.clientY,
                    startX: startClientX, startY: startClientY,
                    rectLeft: rect.left, rectTop: rect.top,
                    bboxLeft: startBboxLeft, bboxTop: startBboxTop,
                };
                if (!panRaf) panRaf = requestAnimationFrame(applyPendingPan);
            };
            const endDrag = () => {
                if (!dragging) return;
                dragging = false;
                startYRange = null;
                pendingPan = null;
                if (panRaf) { cancelAnimationFrame(panRaf); panRaf = 0; }
                document.body.style.cursor = '';
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', endDrag);
            };
            chart.root.addEventListener('mousedown', (e) => {
                if (!e || e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey) return;
                const rect = chart.root.getBoundingClientRect();
                if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;
                if (chart === priceChart && inYAxisZone(chart, e.clientX)) return;
                if (inXAxisZone(chart, e.clientY)) return;
                e.preventDefault();
                e.stopPropagation();
                dragging = true;
                startClientX = e.clientX;
                startClientY = e.clientY;
                const startPxRatio = chart.pxRatio || 1;
                startBboxLeft = chart.bbox ? chart.bbox.left / startPxRatio : 0;
                startBboxTop = chart.bbox ? chart.bbox.top / startPxRatio : 0;
                const s = chart.scales.x || {};
                startMin = Number.isFinite(s.min) ? s.min : currentCandles[0].time;
                startMax = Number.isFinite(s.max) ? s.max : currentCandles[currentCandles.length - 1].time;
                if (chart === priceChart) startYRange = currentYRange(chart);
                document.body.style.cursor = 'grabbing';
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', endDrag, { once: true });
            });
        }
        function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }
        // Significant-digit price formatting (4 "active" digits), matching the
        // DEXBot order-price style (formatCurrency).
        // Very small values get SI micro-suffixes (m/µ/n/p/...); large values
        // get comma grouping. Examples: 34.94 -> "34.94", 119.98 -> "120.0",
        // 3014.9 -> "3,015", 0.00567 -> "5.670m".
        function fmtPrice(v) {
            if (v == null || !Number.isFinite(v)) return '-';
            const num = Number(v);
            if (num === 0) return '0';
            const abs = Math.abs(num);
            if (abs < 0.1) {
                if (abs >= 0.001) return fmtPrice(num * 1000) + 'm';
                if (abs >= 0.000001) return fmtPrice(num * 1e6) + 'µ';
                if (abs >= 1e-9) return fmtPrice(num * 1e9) + 'n';
                if (abs >= 1e-12) return fmtPrice(num * 1e12) + 'p';
                if (abs >= 1e-15) return fmtPrice(num * 1e15) + 'f';
                if (abs >= 1e-18) return fmtPrice(num * 1e18) + 'a';
                return num.toFixed(6);
            }
            const digits = 4;
            let intDigits = Math.floor(Math.log10(abs)) + 1;
            if (abs < 1) intDigits = 1;
            const formatted = intDigits >= digits ? String(Math.round(num)) : num.toFixed(digits - intDigits);
            return intDigits >= 4 ? formatted.replace(/\B(?=(\d{3})+(?!\d))/g, ',') : formatted;
        }
        function fmtPriceAxis(vals) {
            if (!Array.isArray(vals) || vals.length === 0) return [];
            return vals.map((v) => (v == null || !Number.isFinite(v)) ? '' : fmtPrice(v));
        }
        function fmtPriceLabel(v) {
            if (v == null || !Number.isFinite(v)) return '-';
            return fmtPrice(v);
        }
        function logAxisSplits(self, axisIdx, scaleMin, scaleMax, foundIncr, foundSpace) {
            if (!Number.isFinite(scaleMin) || !Number.isFinite(scaleMax) || scaleMin <= 0 || scaleMax <= 0) return [];
            let h = 600;
            if (self && self.bbox && Number.isFinite(self.bbox.height)) h = self.bbox.height / (self.pxRatio || 1);
            else if (self && self.over && self.over.clientHeight) h = self.over.clientHeight;
            const target = Math.max(8, Math.min(16, Math.floor(h / 30)));
            const lmin = Math.log10(scaleMin);
            const lmax = Math.log10(scaleMax);
            const out = [];
            for (let i = 0; i <= target; i++) {
                out.push(Math.pow(10, lmin + (lmax - lmin) * (i / target)));
            }
            return out;
        }
        // Significant-digit volume formatting (4 "active" digits) with K/M/B/T
        // suffixes, matching the price-axis style. Examples: 1234567 -> "1235K",
        // 1234567890 -> "1.235B".
        function fmtVolume(v) {
            if (v == null || !Number.isFinite(v)) return '-';
            const num = Number(v);
            if (num === 0) return '0';
            const abs = Math.abs(num);
            const units = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
            for (const [factor, suffix] of units) {
                if (abs >= factor) {
                    const scaled = num / factor;
                    const a = Math.abs(scaled);
                    let intDigits = Math.floor(Math.log10(a)) + 1;
                    if (a < 1) intDigits = 1;
                    const digits = 4;
                    const formatted = intDigits >= digits ? String(Math.round(scaled)) : scaled.toFixed(digits - intDigits);
                    return formatted + suffix;
                }
            }
            let intDigits = Math.floor(Math.log10(abs)) + 1;
            if (abs < 1) intDigits = 1;
            const digits = 4;
            return intDigits >= digits ? String(Math.round(num)) : num.toFixed(digits - intDigits);
        }
        function candleDirection(open, close) {
            if (close > open) return 'up';
            if (close < open) return 'down';
            return 'flat';
        }
        function fmtTime(ts) {
            if (!Number.isFinite(ts)) return '-';
            const d = new Date(ts * 1000);
            return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
        }
        ${formatTimeLabelFn({ dateTimeSep: ', ', padDay: true })}
        function makeTimeAxis(showLabels) {
            return {
                show: true,
                size: showLabels ? 24 : 14,
                stroke: '#ffffff',
                grid: { stroke: '#1c2128' },
                ticks: { stroke: '#30363d', width: 1 },
                font: '11px Segoe UI, sans-serif',
                values: showLabels ? (u, vals) => {
                    if (String(currentTimeframe) === '1M') {
                        return vals.map((ts) => new Date(ts * 1000).toLocaleString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' }));
                    }
                    const xScale = u.scales.x || {};
                    const spanSec = Number.isFinite(xScale.min) && Number.isFinite(xScale.max)
                        ? Math.max(0, xScale.max - xScale.min)
                        : 0;
                    return vals.map((ts) => formatTimeLabel(ts, spanSec));
                } : () => [],
            };
        }
        function loadState() {
            try { return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}'); } catch (e) { return {}; }
        }
        function saveState() {
            try {
                localStorage.setItem(STORAGE_KEY, JSON.stringify({
                    timeframe: currentTimeframe,
                    smaEnabled: currentSmaEnabled,
                    smaPeriod: currentSmaPeriod,
                    amaEnabled: currentAmaEnabled,
                    amaErPeriod: currentAmaErPeriod,
                    amaFastPeriod: currentAmaFastPeriod,
                    amaSlowPeriod: currentAmaSlowPeriod,
                    emaEnabled: currentEmaEnabled,
                    emaPeriod: currentEmaPeriod,
                    rangeEnabled: currentRangeEnabled,
                    rangeScaleEnabled: currentRangeScaleEnabled,
                    rangeWidthPct: currentRangeWidthPct,
                    rangeSpan: currentRangeSpan,
                    ordersVisible: currentOrdersVisible,
                    gridSimEnabled: currentGridSimEnabled,
                    amaSlopePanelVisible: currentAmaSlopePanelVisible,
                    amaSlopeLb: currentAmaSlopeLb,
                    amaSlopeEma: currentAmaSlopeEma,
                    amaSlopePersist: currentAmaSlopePersist,
                    amaSlopeMaxS: currentAmaSlopeMaxS,
                    amaSlopeMaxAsym: currentAmaSlopeMaxAsym,
                    volumeVisible: currentVolumeVisible,
                    volumeMode: currentVolumeMode,
                    amaInitOffset: currentAmaInitOffset,
                    priceScale: currentPriceScale,
                    pairMode: currentPairMode,
                }));
            } catch (e) {}
        }
        function normalizePairMode(mode) {
            return String(mode).toLowerCase() === 'inverse' ? 'inverse' : 'normal';
        }
        function getPairLabel(mode = currentPairMode) {
            return normalizePairMode(mode) === 'inverse'
                ? (payload.pairLabelInverse || (payload.assetLabelB + '/' + payload.assetLabelA))
                : (payload.pairLabelNormal || (payload.assetLabelA + '/' + payload.assetLabelB));
        }
        // Volume units: base = displayed pair's base asset (TradingView
        // standard), quote = base * display close (per-candle
        // approximation of true quote volume). Persisted per chart in
        // localStorage like the AMA settings (volumeMode).
        function getVolumeSymbols() {
            const inverse = normalizePairMode(currentPairMode) === 'inverse';
            return {
                base: inverse ? payload.assetLabelB : payload.assetLabelA,
                quote: inverse ? payload.assetLabelA : payload.assetLabelB,
            };
        }
        function getVolumeUnit() {
            if (payload.volumeIsCount) return { mode: 'count', symbol: 'feeds' };
            const syms = getVolumeSymbols();
            return currentVolumeMode === 'quote'
                ? { mode: 'quote', symbol: syms.quote }
                : { mode: 'base', symbol: syms.base };
        }
        function getDisplayVolume(c) {
            const v = Number(c?.volume);
            if (!Number.isFinite(v)) return NaN;
            if (payload.volumeIsCount) return v;
            if (currentVolumeMode === 'quote') {
                const p = Number(c?.close);
                return Number.isFinite(p) && p > 0 ? v * p : NaN;
            }
            return v;
        }
        function fmtVolumeWithSym(v) {
            const s = fmtVolume(v);
            if (s == null || s === '-') return '-';
            const u = getVolumeUnit();
            return u.symbol ? s + ' ' + u.symbol : s;
        }
        function setActiveVolumeUnit() {
            const btn = document.getElementById('volume-unit-toggle');
            if (!btn) return;
            const u = getVolumeUnit();
            btn.dataset.volumeMode = u.mode;
            btn.textContent = u.symbol || u.mode;
            btn.title = payload.volumeIsCount
                ? 'Volume: feed publish count per bucket'
                : (u.mode === 'quote'
                    ? 'Volume units: quote asset (' + u.symbol + ') — click for base asset'
                    : 'Volume units: base asset (' + u.symbol + ') — click for quote asset');
            btn.disabled = !!payload.volumeIsCount;
            btn.style.opacity = payload.volumeIsCount ? '0.45' : '';
            btn.style.cursor = payload.volumeIsCount ? 'not-allowed' : 'pointer';
            const lv = document.getElementById('legend-volume');
            if (lv) {
                lv.style.cursor = payload.volumeIsCount ? 'default' : 'pointer';
                lv.title = payload.volumeIsCount
                    ? 'Volume: feed publish count per bucket'
                    : 'Volume units — click to switch base/quote';
            }
            const vp = document.getElementById('vol-panel');
            if (vp) {
                vp.style.cursor = payload.volumeIsCount ? 'default' : 'pointer';
                vp.title = payload.volumeIsCount
                    ? 'Volume: feed publish count per bucket'
                    : 'Volume units — click to switch base/quote';
            }
        }
        function toggleVolumeUnit() {
            if (payload.volumeIsCount) return;
            currentVolumeMode = currentVolumeMode === 'quote' ? 'base' : 'quote';
            setActiveVolumeUnit();
            rerender(true);
        }
        function refreshSubtitle() {
            const subtitleEl = document.getElementById('subtitle');
            if (!subtitleEl) return;
            subtitleEl.textContent = payload.poolLabel + ' · ' + getPairLabel() + ' · ' + payload.intervalLabel + ' base · indicators from 1h';
        }
        function snapInitOffset(value) {
            const next = Math.round(Number(value) || 0);
            return Math.abs(next) <= 2 ? 0 : next;
        }
        function setActivePairMode(mode) {
            const label = normalizePairMode(mode);
            const btn = document.getElementById('pair-toggle');
            if (!btn) return;
            btn.dataset.pairMode = label;
            btn.classList.toggle('is-inverse', label === 'inverse');
            btn.title = label === 'inverse' ? 'Swap to A/B' : 'Swap to B/A';
            btn.setAttribute('aria-label', label === 'inverse' ? 'Swap to A/B' : 'Swap to B/A');
        }
        function invertCandle(candle) {
            const open = Number(candle?.open);
            const high = Number(candle?.high);
            const low = Number(candle?.low);
            const close = Number(candle?.close);
            if (![open, high, low, close].every(Number.isFinite) || open <= 0 || high <= 0 || low <= 0 || close <= 0) return null;
            const volume = Number(candle?.volume);
            return {
                time: candle.time,
                // Same convention as the candle cache
                // (market_adapter/utils/pair_orientation invertCandleSeries):
                // reciprocal OHLC with high/low swapped, open/close NOT
                // swapped — the inverse bucket's open is 1/original open and
                // its close is 1/original close, matching what a direct
                // fetch of the inverse pair produces (first/last trade per
                // bucket, reciprocated per trade).
                open: 1 / open,
                high: 1 / low,
                low: 1 / high,
                close: 1 / close,
                // Convert base-asset volume into the inverse pair's base units approximately.
                volume: Number.isFinite(volume) ? volume * close : 0,
            };
        }
        function getSeriesState(mode = currentPairMode) {
            const key = normalizePairMode(mode);
            if (seriesCache.has(key)) return seriesCache.get(key);
            const candles = key === 'inverse'
                ? baseCandles.map(invertCandle).filter(Boolean)
                : baseCandles.slice();
            const state = {
                candles,
                closeValues: candles.map((c) => c.close),
            };
            seriesCache.set(key, state);
            return state;
        }
        function aggregateCandles(rows, seconds, label) {
            const monthly = String(label || '') === '1M';
            const bucketSec = Math.max(1, Math.round(seconds || 3600));
            const cacheKey = currentPairMode + '|' + (monthly ? '1M' : String(bucketSec));
            if (aggregateCache.has(cacheKey)) return aggregateCache.get(cacheKey);
            const out = [];
            const idxs = [];
            let cur = null;
            let curBucket = null;
            let curIdx = -1;
            const finishBucket = (bucket) => {
                if (!bucket) return;
                // Feed volume is a publication rate, not trade quantity. Keep
                // it comparable across 1h/week/month views instead of turning
                // a monthly candle into a sum such as 388 publishes.
                if (payload.volumeIsCount && bucket.barCount > 0) {
                    bucket.volume /= bucket.barCount;
                }
                delete bucket.barCount;
                out.push(bucket);
            };
            for (let i = 0; i < rows.length; i++) {
                const row = rows[i];
                const ts = Number(row.time);
                if (!Number.isFinite(ts)) continue;
                let bucket;
                if (monthly) {
                    const d = new Date(ts * 1000);
                    bucket = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) / 1000;
                } else {
                    bucket = Math.floor(ts / bucketSec) * bucketSec;
                }
                if (!cur || bucket !== curBucket) {
                    if (cur) {
                        finishBucket(cur);
                        idxs.push(curIdx);
                    }
                    curBucket = bucket;
                    curIdx = i;
                    cur = {
                        time: bucket,
                        open: row.open,
                        high: row.high,
                        low: row.low,
                        close: row.close,
                        volume: row.volume || 0,
                        barCount: 1,
                    };
                } else {
                    cur.high = Math.max(cur.high, row.high);
                    cur.low = Math.min(cur.low, row.low);
                    cur.close = row.close;
                    cur.volume += row.volume || 0;
                    cur.barCount += 1;
                    curIdx = i;
                }
            }
            if (cur) {
                finishBucket(cur);
                idxs.push(curIdx);
            }
            const result = { candles: out, idxs };
            aggregateCache.set(cacheKey, result);
            return result;
        }
        function sampleSeriesByIndex(series, idxs) {
            if (!Array.isArray(series) || !Array.isArray(idxs)) return [];
            return idxs.map((idx) => (Number.isFinite(idx) && series[idx] != null ? series[idx] : null));
        }
        // Overlays compute on the bot-orientation (compute) series and map
        // onto the DISPLAYED buckets by row time, so the opposite view can
        // reciprocate the sampled values instead of recomputing nonlinear
        // indicators on the other orientation's closes (which bend
        // differently: AMA(1/x) != 1/AMA(x)). Each displayed bucket samples
        // its LAST surviving row's compute index, so rows dropped by
        // inverse filtering (invalid OHLC) never leak a later bar in.
        function sampleSeriesByEndRow(series, computeRows, displayRows, displayIdxs) {
            if (!Array.isArray(series) || !Array.isArray(computeRows) || !Array.isArray(displayRows) || !Array.isArray(displayIdxs)) return [];
            const byTime = new Map();
            computeRows.forEach((c, i) => {
                const t = Number(c?.time);
                if (Number.isFinite(t)) byTime.set(t, i);
            });
            return displayIdxs.map((idx) => {
                const row = Number.isFinite(idx) ? displayRows[idx] : null;
                const bi = row ? byTime.get(Number(row.time)) : undefined;
                return bi != null && series[bi] != null ? series[bi] : null;
            });
        }

        function deriveDisplayCandles(candles) {
            if (!Array.isArray(candles) || candles.length === 0) return [];
            return candles.map((c, i) => {
                const prevClose = i > 0 ? candles[i - 1].close : c.close;
                const open = Number.isFinite(prevClose) ? prevClose : c.close;
                const close = c.close;
                return {
                    time: c.time,
                    open,
                    close,
                    volume: c.volume,
                };
            });
        }
        function computeSMA(candles, period) {
            const safePeriod = Math.max(1, Math.round(period));
            const cacheKey = amaComputeMode + '|' + safePeriod + '|' + candles.length;
            if (smaCache.has(cacheKey)) return smaCache.get(cacheKey);
            const out = [];
            let sum = 0;
            const window = new Array(safePeriod);
            let head = 0;
            let count = 0;
            for (const candle of candles) {
                const price = candle.close;
                if (count < safePeriod) {
                    window[count] = price;
                    sum += price;
                    count++;
                    out.push(count === safePeriod ? (sum / safePeriod) : null);
                    continue;
                }
                sum -= window[head];
                window[head] = price;
                sum += price;
                head = (head + 1) % safePeriod;
                out.push(sum / safePeriod);
            }
            smaCache.set(cacheKey, out);
            return out;
        }
        function getSmaCacheKey(period) {
            // SMA computes on the compute-orientation closes in both views;
            // the opposite view reciprocates the sampled values.
            return amaComputeMode + '|' + Math.max(1, Math.round(period)) + '|' + getSeriesState(amaComputeMode).closeValues.length;
        }
        function createSMAWorker() {
            if (typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') return null;
            const workerSource = [
                'self.onmessage = function(e) {',
                '  const data = e.data || {};',
                '  const id = data.id;',
                '  const key = data.key;',
                '  const closes = Array.isArray(data.closes) ? data.closes : [];',
                '  const period = Math.max(1, Math.round(Number(data.period) || 1));',
                '  const out = new Array(closes.length);',
                '  const window = new Array(period);',
                '  let sum = 0;',
                '  let head = 0;',
                '  let count = 0;',
                '  for (let i = 0; i < closes.length; i++) {',
                '    const price = Number(closes[i]);',
                '    if (count < period) {',
                '      window[count] = price;',
                '      sum += price;',
                '      count++;',
                '      out[i] = count === period ? (sum / period) : null;',
                '      continue;',
                '    }',
                '    sum -= window[head];',
                '    window[head] = price;',
                '    sum += price;',
                '    head = (head + 1) % period;',
                '    out[i] = sum / period;',
                '  }',
                '  self.postMessage({ id, key, series: out });',
                '};',
            ].join('\\n');
            const blob = new Blob([workerSource], { type: 'text/javascript' });
            const worker = new Worker(URL.createObjectURL(blob));
            worker.onmessage = (e) => {
                const msg = e && e.data ? e.data : {};
                if (!smaWorkerJob || msg.id !== smaWorkerJob.id || msg.key !== smaWorkerJob.key) return;
                smaCache.set(msg.key, Array.isArray(msg.series) ? msg.series : []);
                smaWorkerJob = null;
                if (currentSmaEnabled && msg.key === getSmaCacheKey(currentSmaPeriod)) {
                    rerender(false);
                }
            };
            worker.onerror = () => {
                try { worker.terminate(); } catch (e) {}
                smaWorker = null;
                smaWorkerJob = null;
            };
            return worker;
        }
        function clearSMAWorker() {
            if (smaWorkerStartRaf) {
                cancelAnimationFrame(smaWorkerStartRaf);
                smaWorkerStartRaf = 0;
            }
            if (smaWorkerPaintRaf) {
                cancelAnimationFrame(smaWorkerPaintRaf);
                smaWorkerPaintRaf = 0;
            }
            if (!smaWorker) return;
            try { smaWorker.terminate(); } catch (e) {}
            smaWorker = null;
            smaWorkerJob = null;
        }
        function requestSMA(period) {
            const safePeriod = Math.max(1, Math.round(period));
            const key = getSmaCacheKey(safePeriod);
            if (smaCache.has(key)) return;
            if (smaWorkerJob && smaWorkerJob.key === key) return;
            if (smaWorkerJob && smaWorkerJob.key !== key) clearSMAWorker();
            if (!smaWorker) smaWorker = createSMAWorker();
            if (!smaWorker) {
                smaCache.set(key, computeSMA(getSeriesState(amaComputeMode).candles, safePeriod));
                if (currentSmaEnabled && key === getSmaCacheKey(currentSmaPeriod)) rerender(false);
                return;
            }
            smaWorkerJob = { id: ++smaWorkerSeq, key };
            if (smaWorkerStartRaf) cancelAnimationFrame(smaWorkerStartRaf);
            if (smaWorkerPaintRaf) cancelAnimationFrame(smaWorkerPaintRaf);
            smaWorkerStartRaf = requestAnimationFrame(() => {
                smaWorkerStartRaf = 0;
                smaWorkerPaintRaf = requestAnimationFrame(() => {
                    smaWorkerPaintRaf = 0;
                    if (!smaWorker || !smaWorkerJob || smaWorkerJob.key !== key || !currentSmaEnabled) return;
                    smaWorker.postMessage({
                        id: smaWorkerJob.id,
                        key,
                        period: safePeriod,
                        closes: getSeriesState(amaComputeMode).closeValues,
                    });
                });
            });
        }
        function currentAmaConfig() {
            return {
                erPeriod: Math.max(1, Math.round(currentAmaErPeriod)),
                fastPeriod: Math.max(0.1, Number(currentAmaFastPeriod) || 0.1),
                slowPeriod: Math.max(0.1, Number(currentAmaSlowPeriod) || 0.1),
            };
        }
        function computeAMA(candles, cfg, initOffset = 0) {
            const params = cfg || currentAmaConfig();
            const erPeriod = Math.max(1, Math.round(params.erPeriod ?? 10));
            const fastPeriod = Math.max(0.1, Number(params.fastPeriod ?? 2));
            const slowPeriod = Math.max(0.1, Number(params.slowPeriod ?? 30));
            const cacheKey = amaComputeMode + '|' + erPeriod + '|' + fastPeriod + '|' + slowPeriod + '|' + candles.length + '|' + initOffset;
            if (amaCache.has(cacheKey)) return amaCache.get(cacheKey);
            const fastSC = 2 / (fastPeriod + 1);
            const slowSC = 2 / (slowPeriod + 1);
            const out = [];
            const windowSize = erPeriod + 1;
            const history = new Array(windowSize);
            let head = 0;
            let len = 0;
            let volatility = 0;
            let prev = null;
            let smaSum = 0;
            for (const candle of candles) {
                const price = candle.close;
                if (len < windowSize) {
                    history[(head + len) % windowSize] = price;
                    smaSum += price;
                    if (len > 0) {
                        volatility += Math.abs(price - history[(head + len - 1) % windowSize]);
                    }
                    len++;
                    if (len < windowSize) {
                        out.push(null);
                        continue;
                    }
                    prev = initOffset !== 0 ? (smaSum / windowSize) * (1 + initOffset / 100) : smaSum / windowSize;
                    out.push(prev);
                    continue;
                }
                const oldest = history[head];
                const second = history[(head + 1) % windowSize];
                const last = history[(head + windowSize - 1) % windowSize];
                volatility += Math.abs(price - last) - Math.abs(second - oldest);
                history[head] = price;
                head = (head + 1) % windowSize;
                const first = history[head];
                const direction = Math.abs(price - first);
                const er = volatility === 0 ? 0 : (direction / volatility);
                const smoothing = Math.pow(er * (fastSC - slowSC) + slowSC, 2);
                const ama = prev + smoothing * (price - prev);
                prev = ama;
                out.push(ama);
            }
            amaCache.set(cacheKey, out);
            return out;
        }
        function computeEMA(candles, period) {
            const safePeriod = Math.max(1, Math.round(period || 250));
            const cacheKey = amaComputeMode + '|' + safePeriod + '|' + candles.length;
            if (emaCache.has(cacheKey)) return emaCache.get(cacheKey);
            const alpha = 2 / (safePeriod + 1);
            const out = [];
            let ema = null;
            let seedSum = 0;
            let count = 0;
            for (const candle of candles) {
                const price = candle.close;
                if (ema === null) {
                    // SMA seed over the first safePeriod closes (the standard
                    // EMA convention and this chart's warmup behaviour: null
                    // until the period is filled, like SMA/AMA).
                    seedSum += price;
                    count++;
                    if (count === safePeriod) ema = seedSum / safePeriod;
                    out.push(ema);
                    continue;
                }
                ema = price * alpha + ema * (1 - alpha);
                out.push(ema);
            }
            emaCache.set(cacheKey, out);
            return out;
        }
        // Bot-grid range band: when a grid-reset replay is available, the band
        // centers on the accepted (1% AMA-price step) center and tilts with the
        // replay's accepted slope baseline, so the overlay reflects the same
        // 1% price-reset + slope-persistence standard as the live grid. Without
        // a replay (pool/pair charts), it falls back to live AMA price.
        // All math below runs the canonical market_adapter/grid sources,
        // embedded verbatim (not hand-copied): computeAverageAmaSlopePct,
        // applyAsymmetricBounds (+ metrics/base),
        // applyNarrowingSideGuard, parseRelativeMultiplier. With Range Scaling
        // on, the AMA slope tilts the span-symmetric band like the
        // grid build: trend side widens, opposite side tightens. Painted
        // red [center, upper], green [lower, center].
        // Never reads candles, pair-display mapping, or axis/zoom state —
        // computed on the bot-orientation AMA; the opposite view
        // reciprocates the sampled band (upper/lower swapped) in buildData.
        // Canonical Huber-slope parameters, injected from MARKET_ADAPTER so the
        // embedded estimator runs the same values as the live adapter.
        const AMA_SLOPE_HUBER = ${serializeJsonForScript(MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_HUBER)};
        // Injected under the same name grid_reset_sim.ts reads at module scope,
        // so the embedded replay clamps alpha to the live service's range.
        const GRID_SIM_EMA_ALPHA_BOUNDS = ${serializeJsonForScript({ MIN: MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA_MIN, MAX: MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA_MAX })};
        // Same centralized range the bot editor and the DW research chart use,
        // so an unnormalized payload cannot silently widen the slope window.
        const GRID_SIM_LOOKBACK_BARS_BOUNDS = ${serializeJsonForScript({ MIN: MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS_MIN, MAX: MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS_MAX })};
        ${embedFunctionSources([computeAverageAmaSlopePct, resolveBaseBounds, computeAsymmetricBoundsMetrics, applyAsymmetricBounds, applyNarrowingSideGuard, parseRelativeMultiplier, gridSimPositiveNumber, gridSimNonNegativeNumber, gridSimNonNegativeInt, gridSimSlopeSignal, gridSimResolveSlopeEstimator, computeHuberWindowSlopePct, computeAmaSlopeEmaSeries, simulateGridResetSeries])}
        // One slope window for every consumer on this page. The band must not
        // stay pinned to the shared constant while the replay honours a
        // bot-configured lookbackBars: that split let the plotted range and the
        // replayed \u0394s trigger disagree about how far back to measure the
        // slope. The replay's already-resolved value wins; the constant is the
        // fallback for charts that carry no grid-sim data (pool/pair charts).
        // AMA-Slope knob values always drive the preview; panel visibility only
        // shows/hides the controls, so on/off output stays identical unless knobs change.
        function amaSlopeOverride() {
            return {
                lookbackBars: currentAmaSlopeLb,
                emaAlpha: currentAmaSlopeEma,
                slopePersistBars: currentAmaSlopePersist,
                maxSlopePct: currentAmaSlopeMaxS,
                maxAsymmetryFactor: currentAmaSlopeMaxAsym,
            };
        }
        function resolveSlopeLookbackBars() {
            const fromKnobs = amaSlopeOverride().lookbackBars;
            const fromConstants = Number(payload.rangeSlope && payload.rangeSlope.lookbackBars);
            const value = Number.isFinite(fromKnobs) && fromKnobs > 0 ? fromKnobs : fromConstants;
            const bars = Number.isFinite(value) && value > 0
                ? Math.round(value)
                : ${MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS};
            return Math.max(GRID_SIM_LOOKBACK_BARS_BOUNDS.MIN,
                Math.min(GRID_SIM_LOOKBACK_BARS_BOUNDS.MAX, bars));
        }
        // Same alpha the live adapter resolves after normalization. The replay
        // config wins; the range-slope payload and the centralized constant are
        // fallbacks for pool/pair charts with no bot gridSim data. Any incoming
        // value is clamped to MARKET_ADAPTER's bounds (the same ones the
        // embedded replay uses), so an unnormalized payload cannot plot an
        // alpha the bot would have replaced at read time.
        function resolveSlopeEmaAlpha() {
            const fromKnobs = amaSlopeOverride().emaAlpha;
            const fromRangeSlope = Number(payload.rangeSlope && payload.rangeSlope.emaAlpha);
            const value = Number.isFinite(fromKnobs) && fromKnobs > 0 ? fromKnobs : fromRangeSlope;
            return Number.isFinite(value) && value > 0
                ? Math.max(GRID_SIM_EMA_ALPHA_BOUNDS.MIN, Math.min(GRID_SIM_EMA_ALPHA_BOUNDS.MAX, value))
                : ${JSON.stringify(defaultEmaAlpha)};
        }
        // One ER window for the band and the replay. The bot's configured ER
        // wins when gridSim is present, matching the live adapter; otherwise
        // the chart's own ER control is used.
        function resolveSlopeErPeriod() {
            const fromGridSim = Number(gridSimCfg && gridSimCfg.erPeriod);
            if (Number.isFinite(fromGridSim) && fromGridSim > 0) return Math.ceil(fromGridSim);
            return Number.isFinite(currentAmaErPeriod) && currentAmaErPeriod > 0
                ? Math.ceil(currentAmaErPeriod)
                : Math.ceil(Number(payload.amaDefaults?.erPeriod) || 781);
        }
        // ── Grid-reset simulation ──
        // Replays the two market-adapter recentering triggers (docs/GRID_RECALCULATION.md
        // §3 AMA Δ / §4 AMA-Slope Δ) over the 1h AMA series: the accepted grid center
        // ratchets only on a trigger, and the accepted slope baseline re-seeds on every
        // reset (the advanceTriggeredBotState chain). Thresholds arrive pre-resolved
        // through the live config chain in payload.gridSim. The replay itself is the
        // canonical simulateGridResetSeries() embedded above — not a hand copy.
        // The chart replays the SAME slope the live adapter publishes: the
        // canonical Huber -> EMA series (computeAmaSlopeEmaSeries, embedded
        // above), used for BOTH the delta-s reset trigger and the plotted band
        // tilt. The alpha is resolved from the same config chain as production.
        // 'endpoint' (the old two-point difference: same magnitude, far
        // jitterier) remains a chart-only comparison mode.
        const CHART_SLOPE_ESTIMATOR = 'canonical';
        function resolveChartSlopeEstimator() {
            if (CHART_SLOPE_ESTIMATOR === 'endpoint') {
                // Wrap to the seam signature (series, index, bars): the raw
                // helper takes two endpoints and would be mis-called directly.
                return function (series, index, bars) {
                    return computeAverageAmaSlopePct(Number(series[index]), Number(series[index - bars]), bars);
                };
            }
            return computeHuberWindowSlopePct;
        }
        const GRID_RESET_NONE = ${GRID_RESET_NONE};
        const GRID_RESET_BOOTSTRAP = ${GRID_RESET_BOOTSTRAP};
        const GRID_RESET_PRICE = ${GRID_RESET_PRICE};
        const GRID_RESET_SLOPE = ${GRID_RESET_SLOPE};
        const GRID_RESET_REASON = {
            none: GRID_RESET_NONE,
            bootstrap: GRID_RESET_BOOTSTRAP,
            price: GRID_RESET_PRICE,
            slope: GRID_RESET_SLOPE,
        };
        function gridSimReasonLabel(reason) {
            if (reason === GRID_RESET_REASON.bootstrap) return 'init';
            if (reason === GRID_RESET_REASON.price) return '\u0394P';
            if (reason === GRID_RESET_REASON.slope) return '\u0394R';
            return '';
        }
        function buildGridSimSeries(baseAma) {
            if (!gridSimCfg || !currentAmaEnabled || !Array.isArray(baseAma) || baseAma.length === 0) return null;
            // The adapter only starts accepting centers after the AMA has
            // converged (getAmaWarmupBars). On a chart shorter than that
            // convergence window the gate would swallow the whole series, so
            // cap it at half the data and report the applied value in the
            // panel — the replay then honestly shows the AMA transient.
            const n = baseAma.length;
            const warmup = Math.min(
                Math.max(0, Math.round(Number(gridSimCfg.warmupBars) || 0)),
                Math.floor(n / 2),
            );
            const override = gridSimCfg.warmupBarsOverride;
            const warmupBars = (override != null && Number.isFinite(Number(override)) && Number(override) >= 0)
                ? Math.ceil(Number(override))
                : warmup;
            // warmupBars stays config-derived (getAmaWarmupBars); lookbackBars
            // comes straight from gridSimCfg, i.e. from the same resolved value
            // the Range tilt reads through resolveSlopeLookbackBars(), so both
            // consumers sample the identical window.
            const slopeKnobs = amaSlopeOverride();
            const gridSimSlopeFactorPct = Number(gridSimCfg.slopeDeltaThresholdFactorPct);
            const cfg = Object.assign({}, gridSimCfg, {
                warmupBars: warmupBars,
                // Same averaging model AND EMA alpha as the band above, so the
                // replayed Δs trigger and the plotted tilt keep measuring one
                // quantity — the one the live adapter publishes. The AMA-Slope
                // row re-points all three replay knobs together.
                emaAlpha: resolveSlopeEmaAlpha(),
                slopeEstimator: resolveChartSlopeEstimator(),
                lookbackBars: slopeKnobs.lookbackBars,
                slopePersistBars: slopeKnobs.slopePersistBars,
                maxSlopePct: slopeKnobs.maxSlopePct,
                ...(Number.isFinite(gridSimSlopeFactorPct) && gridSimSlopeFactorPct > 0
                    ? { slopeDeltaThresholdPercent: (gridSimSlopeFactorPct / 100) * slopeKnobs.maxSlopePct }
                    : {}),
            });
            return simulateGridResetSeries(baseAma, cfg);
        }
        // Simulated grid range for each bar: the accepted center with the accepted
        // (frozen) slope tilt, through the same canonical pipeline the grid build
        // uses — applyAsymmetricBounds then applyNarrowingSideGuard. The tilt is
        // gated on the bot's range scaling (gridSim.rangeScalingEnabled, resolved
        // from the asymmetricBounds whitelist + explicit weights in
        // grid_reset_config.ts), matching the grid build's whitelist gate: a bot
        // without range scaling gets the plain symmetric range. The slopeEnabled
        // fallback covers payloads generated before rangeScalingEnabled existed
        // (slopeEnabled implies range scaling; it only adds the Δs threshold).
        // The base range resolves per side: an absolute bot bound is a fixed
        // level, a "Nx" bound
        // travels with the accepted center, and a missing side falls back to the
        // x-range span slider, exactly like computeRangeBand.
        function computeGridSimRange(sim) {
            const n = sim && Array.isArray(sim.center) ? sim.center.length : 0;
            const upper = new Array(n).fill(null);
            const lower = new Array(n).fill(null);
            if (!sim || n === 0) return { upper, lower };
            const gridCfg = payload.grid || null;
            const downMul = parseRelativeMultiplier(gridCfg && gridCfg.minPrice);
            const upMul = parseRelativeMultiplier(gridCfg && gridCfg.maxPrice);
            const hasRelMin = downMul != null && downMul > 1;
            const hasRelMax = upMul != null && upMul > 1;
            const inc = gridCfg && Number(gridCfg.incrementPercent) > 0
                ? Number(gridCfg.incrementPercent)
                : (Number(gridSimCfg.incrementPercent) > 0 ? Number(gridSimCfg.incrementPercent) : null);
            const minSlots = Math.floor(Number(gridCfg && gridCfg.minScaleSlots) > 0 ? Number(gridCfg.minScaleSlots) : (Number(gridSimCfg.minScaleSlots) || 0));
            const slopeKnobs = amaSlopeOverride();
            const maxAsym = slopeKnobs.maxAsymmetryFactor;
            const maxSlopeOffset = gridSimNonNegativeNumber(gridSimCfg.maxSlopeOffset, ${MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP});
            const span = Math.min(${RANGE_SPAN_MAX}, Math.max(${RANGE_SPAN_MIN}, Number(currentRangeSpan) > 0 ? Number(currentRangeSpan) : ${RANGE_SPAN_DEFAULT}));
            // Absolute bot bounds are fixed price levels; relative ("Nx") bounds
            // travel with the accepted center. Each side resolves independently so
            // a mixed absolute/"Nx" config matches the runtime grid build.
            const absMin = Number(gridSimCfg.clampMin);
            const absMax = Number(gridSimCfg.clampMax);
            const hasAbsMin = Number.isFinite(absMin) && absMin > 0;
            const hasAbsMax = Number.isFinite(absMax) && absMax > 0;
            const rangeScalingEnabled = gridSimCfg.rangeScalingEnabled === true
                || (gridSimCfg.rangeScalingEnabled == null && gridSimCfg.slopeEnabled === true);
            for (let i = 0; i < n; i++) {
                const center = sim.center[i];
                if (!Number.isFinite(center) || center <= 0) continue;
                const rMin = hasAbsMin ? absMin : (hasRelMin ? center / downMul : center / span);
                const rMax = hasAbsMax ? absMax : (hasRelMax ? center * upMul : center * span);
                if (!Number.isFinite(rMin) || !Number.isFinite(rMax) || rMin <= 0 || rMax <= rMin) continue;
                const trend = sim.acceptedTrend[i];
                if (rangeScalingEnabled && (trend === 'UP' || trend === 'DOWN') && Number(sim.acceptedSlopeOffset[i]) !== 0) {
                    const tilt = applyAsymmetricBounds({
                        centerPrice: center,
                        minPrice: rMin,
                        maxPrice: rMax,
                        trend,
                        slopeOffset: sim.acceptedSlopeOffset[i],
                        maxSlopeOffset,
                        maxAsymmetryFactor: maxAsym,
                    });
                    const guard = applyNarrowingSideGuard({
                        centerPrice: center,
                        minPrice: tilt.resolvedMinPrice,
                        maxPrice: tilt.resolvedMaxPrice,
                        trend,
                        incrementPercent: inc,
                        minScaleSlots: minSlots,
                    });
                    upper[i] = guard.maxPrice;
                    lower[i] = guard.minPrice;
                } else {
                    upper[i] = rMax;
                    lower[i] = rMin;
                }
            }
            return { upper, lower };
        }
        function computeRangeBand(baseAma, persistedSlopeSeries, acceptedCenterSeries) {
            const n = Array.isArray(baseAma) ? baseAma.length : 0;
            const upper = new Array(n).fill(null);
            const lower = new Array(n).fill(null);
            const trend = new Array(n).fill(0);
            const slopeCfg = payload.rangeSlope || {};
            const gridCfg = payload.grid || null;
            const lookback = resolveSlopeLookbackBars();
            const slopeKnobs = amaSlopeOverride();
            const maxSlope = slopeKnobs.maxSlopePct;
            const neutral = Number.isFinite(Number(gridSimCfg?.neutralZonePct))
                ? Number(gridSimCfg.neutralZonePct)
                : (Number(slopeCfg.neutralZonePct) >= 0 ? Number(slopeCfg.neutralZonePct) : 0);
            const maxSlopeOffset = gridSimNonNegativeNumber(
                gridSimCfg?.maxSlopeOffset,
                Number(slopeCfg.maxSlopeOffset) > 0 ? Number(slopeCfg.maxSlopeOffset) : ${MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP}
            );
            const maxAsym = slopeKnobs.maxAsymmetryFactor;
            const inc = gridCfg && Number(gridCfg.incrementPercent) > 0 ? Number(gridCfg.incrementPercent) : null;
            const minSlots = Math.floor(Number(gridCfg && gridCfg.minScaleSlots) > 0 ? Number(gridCfg.minScaleSlots) : (Number(gridSimCfg?.minScaleSlots) > 0 ? Number(gridSimCfg.minScaleSlots) : (Number(slopeCfg.minScaleSlots) || 0)));
            // User x-range span (slider ${RANGE_SPAN_MIN}x–${RANGE_SPAN_MAX}x, default ${RANGE_SPAN_DEFAULT}x): the only
            // width input — symmetric base min = center/span, max = center*span.
            const span = Math.min(${RANGE_SPAN_MAX}, Math.max(${RANGE_SPAN_MIN}, Number(currentRangeSpan) > 0 ? Number(currentRangeSpan) : ${RANGE_SPAN_DEFAULT}));
            // Canonical grid pipeline (ama_slope_model): offset + trend on the
            // unclipped AMA slope — the same numbers the live grid build feeds
            // into applyAsymmetricBounds.
            const clipEr = resolveSlopeErPeriod();
            const slopeScaling = !!currentRangeScaleEnabled;
            const centerSeries = (Array.isArray(acceptedCenterSeries) && acceptedCenterSeries.length === n)
                ? acceptedCenterSeries
                : null;
            if (!currentAmaEnabled || n === 0) return { upper, lower, trend };
            const bandSlopeEstimator = resolveChartSlopeEstimator();
            // Same canonical Huber -> EMA series the live adapter and the replay
            // use.
            const bandSlopeSeries = computeAmaSlopeEmaSeries(baseAma, clipEr, lookback, resolveSlopeEmaAlpha(), bandSlopeEstimator);
            // The band tilt must follow the replay's accepted slope baseline
            // whenever a sim exists. That baseline already reflects BOTH the
            // 1% AMA-price delta rule (trigger A re-seeds slope on recenter)
            // and AMA-slope persistence (trigger B). Using raw slope when
            // persistBars<=1 would drop the price-rule re-seeding; gating on
            // bandPersistGate alone would do the same. Only fall back to a
            // local slope-only gate for pool/no-gridSim charts.
            const bandPersistBars = Math.max(1, Math.round(slopeKnobs.slopePersistBars));
            const gridSimSlopeDeltaThr = Number(gridSimCfg && gridSimCfg.slopeDeltaThresholdPercent);
            const gridSimSlopeArmed = !!(gridSimCfg && gridSimCfg.slopeEnabled === true && Number.isFinite(gridSimSlopeDeltaThr) && gridSimSlopeDeltaThr > 0);
            const gridSimSlopeFactor = Number(gridSimCfg && gridSimCfg.slopeDeltaThresholdFactorPct);
            const bandSlopeDeltaThr = gridSimSlopeArmed
                ? (Number.isFinite(gridSimSlopeFactor) && gridSimSlopeFactor > 0
                    ? (gridSimSlopeFactor / 100) * maxSlope
                    : gridSimSlopeDeltaThr)
                : (!gridSimCfg ? (${MARKET_ADAPTER.AMA_SLOPE_DELTA_THRESHOLD_PERCENT} / 100) * maxSlope : NaN);
            const bandPersistGate = bandPersistBars > 1 && Number.isFinite(bandSlopeDeltaThr) && bandSlopeDeltaThr > 0;
            const bandPersistSeries = (Array.isArray(persistedSlopeSeries) && persistedSlopeSeries.length === n)
                ? persistedSlopeSeries
                : null;
            let bandAcceptedSlope = 0;
            let bandSlopePersistCount = 0;
            let bandSlopePersistDir = 0;
            let bandSlopeInitialized = false;
            for (let i = 0; i < n; i++) {
                const ama = baseAma[i];
                if (!Number.isFinite(ama) || ama <= 0) continue;
                // 1% AMA-price reset steps are the standard: when a replay
                // center exists, the overlay steps with accepted center rather
                // than sliding continuously with live AMA.
                const center = centerSeries && Number.isFinite(centerSeries[i]) && centerSeries[i] > 0
                    ? centerSeries[i]
                    : ama;
                // Same shaped slope series the replay uses, so the band and the
                // delta-s trigger measure one quantity. Pre-warmup bars stay null.
                const slopePct = bandSlopeSeries[i];
                if (slopePct == null || !Number.isFinite(slopePct)) continue;
                let useSlope = slopePct;
                if (bandPersistSeries) {
                    const persisted = bandPersistSeries[i];
                    if (Number.isFinite(persisted)) {
                        useSlope = persisted;
                    }
                    // Before the replay has an accepted slope, keep raw slope so
                    // the band does not jump to 0; the replay will take over once
                    // it bootstraps.
                } else if (bandPersistGate) {
                    // Pool/no-gridSim fallback: slope-only confirmation gate.
                    // Full price-trigger recentering is unavailable here, but
                    // pool charts have no grid-sim price trigger config either.
                    if (!bandSlopeInitialized) { bandAcceptedSlope = slopePct; bandSlopeInitialized = true; }
                    const slopeDelta = slopePct - bandAcceptedSlope;
                    if (Math.abs(slopeDelta) >= bandSlopeDeltaThr) {
                        const pDir = slopeDelta > 0 ? 1 : -1;
                        if (pDir === bandSlopePersistDir) bandSlopePersistCount++;
                        else { bandSlopePersistDir = pDir; bandSlopePersistCount = 1; }
                        if (bandSlopePersistCount >= bandPersistBars) {
                            bandAcceptedSlope = slopePct;
                            bandSlopePersistCount = 0;
                            bandSlopePersistDir = 0;
                        }
                    } else {
                        bandSlopePersistCount = 0;
                        bandSlopePersistDir = 0;
                    }
                    useSlope = bandAcceptedSlope;
                }
                const csp = useSlope;
                const dir = Math.abs(csp) <= neutral ? 0 : (csp > 0 ? 1 : -1);
                // Symmetric base from accepted/replay center and the user span.
                let rMin = center / span;
                let rMax = center * span;
                if (slopeScaling && dir !== 0) {
                    // Canonical tilt: slope offset applied through
                    // asymmetric_bounds, then the narrowing-side guard.
                    const trendName = dir > 0 ? 'UP' : 'DOWN';
                    const slopeOffset = clamp(csp / maxSlope, -1, 1) * maxSlopeOffset;
                    const tilt = applyAsymmetricBounds({
                        centerPrice: center,
                        minPrice: center / span,
                        maxPrice: center * span,
                        trend: trendName,
                        slopeOffset,
                        maxSlopeOffset,
                        maxAsymmetryFactor: maxAsym,
                    });
                    const guard = applyNarrowingSideGuard({
                        centerPrice: ama,
                        minPrice: tilt.resolvedMinPrice,
                        maxPrice: tilt.resolvedMaxPrice,
                        trend: trendName,
                        incrementPercent: inc,
                        minScaleSlots: minSlots,
                    });
                    rMin = guard.minPrice;
                    rMax = guard.maxPrice;
                }
                if (!Number.isFinite(rMin) || !Number.isFinite(rMax) || rMin <= 0 || rMax <= rMin) continue;
                upper[i] = rMax;
                lower[i] = rMin;
                trend[i] = dir;
            }
            return { upper, lower, trend };
        }
        function lowerBound(arr, value) {
            let lo = 0;
            let hi = arr.length;
            while (lo < hi) {
                const mid = (lo + hi) >> 1;
                if (arr[mid] < value) lo = mid + 1;
                else hi = mid;
            }
            return lo;
        }
        // How far the simulated grid range may stretch the auto price fit
        // before it is ignored. Bots with extreme bounds (e.g. 1.65x / 10x)
        // would otherwise squash the candles into a sliver; the band simply
        // clips in that case and the user can zoom out on the axis.
        const SIM_FIT_MAX_STRETCH = 2.5;
        function visiblePriceRange(u) {
            if (!currentCandles.length) return null;
            const xs = u.data[0];
            const xScale = u.scales.x || {};
            const minX = Number.isFinite(xScale.min) ? xScale.min : xs[0];
            const maxX = Number.isFinite(xScale.max) ? xScale.max : xs[xs.length - 1];
            let start = Math.max(0, lowerBound(xs, minX) - 1);
            let end = Math.min(xs.length, lowerBound(xs, maxX) + 2);
            let min = Infinity;
            let max = -Infinity;
            let simMin = Infinity;
            let simMax = -Infinity;
            // Range scaling active: fit the price axis to the full envelope
            // (lower ↔ upper through AMA) instead of the candles, so the
            // switch visibly adjusts the range. Falls through to the candle
            // fit when the band has no finite values in view.
            if (currentRangeEnabled && currentRangeScaleEnabled && currentAmaEnabled) {
                let bmin = Infinity;
                let bmax = -Infinity;
                for (let i = start; i < end; i++) {
                    const a = currentAma[i];
                    const up = currentRangeUpper[i];
                    const lo = currentRangeLower[i];
                    if (Number.isFinite(a) && a > 0) { if (a < bmin) bmin = a; if (a > bmax) bmax = a; }
                    if (Number.isFinite(up) && up > 0) { if (up < bmin) bmin = up; if (up > bmax) bmax = up; }
                    if (Number.isFinite(lo) && lo > 0) { if (lo < bmin) bmin = lo; if (lo > bmax) bmax = lo; }
                }
                if (Number.isFinite(bmin) && Number.isFinite(bmax) && bmin > 0 && bmax > bmin) {
                    return [bmin * 0.97, bmax * 1.03];
                }
            }
            for (let i = start; i < end; i++) {
                const lo = currentLow[i];
                const hi = currentHigh[i];
                if (Number.isFinite(lo) && lo > 0 && lo < min) min = lo;
                if (Number.isFinite(hi) && hi > max) max = hi;
                const s = currentSma[i];
                const a = currentAma[i];
                const v = currentEma[i];
                if (Number.isFinite(s)) { if (s < min) min = s; if (s > max) max = s; }
                if (Number.isFinite(a)) { if (a < min) min = a; if (a > max) max = a; }
                if (Number.isFinite(v)) { if (v < min) min = v; if (v > max) max = v; }
                // Simulated grid: the accepted center always joins the fit (it
                // is the price the grid is anchored to); its band only joins it
                // while that stays within SIM_FIT_MAX_STRETCH.
                if (currentGridSimEnabled && gridSimCfg) {
                    const c = currentGridCenter[i];
                    const su = currentSimUpper[i];
                    const sl = currentSimLower[i];
                    if (Number.isFinite(c) && c > 0) { if (c < min) min = c; if (c > max) max = c; }
                    if (Number.isFinite(su) && su > 0) { if (su > simMax) simMax = su; }
                    if (Number.isFinite(sl) && sl > 0) { if (sl < simMin) simMin = sl; }
                }
            }
            if (Number.isFinite(simMin) && Number.isFinite(simMax) && simMax > simMin) {
                const candleSpan = max - min;
                const simSpan = simMax - simMin;
                if (!(candleSpan > 0) || simSpan <= candleSpan * SIM_FIT_MAX_STRETCH) {
                    if (simMin < min) min = simMin;
                    if (simMax > max) max = simMax;
                }
            }
            if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max <= 0) return null;
            if (min === max) return [min * 0.96, max * 1.04];
            // ~7 % hengitystilaa yla- ja alapuolelle (TradingView-tyyli)
            return [min * 0.93, max * 1.07];
        }
        function visibleVolumeRange(u) {
            if (!currentCandles.length) return null;
            const xs = u.data[0];
            const xScale = u.scales.x || {};
            const minX = Number.isFinite(xScale.min) ? xScale.min : xs[0];
            const maxX = Number.isFinite(xScale.max) ? xScale.max : xs[xs.length - 1];
            let start = Math.max(0, lowerBound(xs, minX) - 1);
            let end = Math.min(xs.length, lowerBound(xs, maxX) + 2);
            let max = 0;
            for (let i = start; i < end; i++) {
                const v = getDisplayVolume(currentCandles[i]);
                if (Number.isFinite(v) && v > max) max = v;
            }
            if (!Number.isFinite(max) || max <= 0) return [0, 1];
            return [0, max * 1.15];
        }
        function setActiveTimeframe(label) {
            document.querySelectorAll('.time-btn').forEach((btn) => btn.classList.toggle('active', btn.dataset.timeframe === label));
        }
        function setActivePriceScale(label) {
            const btn = document.getElementById('scale-toggle');
            if (!btn) return;
            const next = label === 'linear' ? 'linear' : 'log';
            btn.dataset.scale = next;
            btn.classList.toggle('is-linear', next === 'linear');
            btn.textContent = next === 'linear' ? 'Linear' : 'Log';
            btn.title = next === 'linear' ? 'Toggle to log scale' : 'Toggle to linear scale';
            btn.setAttribute('aria-label', next === 'linear' ? 'Toggle to log scale' : 'Toggle to linear scale');
        }
        // AMA presets for the quick buttons (values from constants.ts AMAS).
        const AMA_PRESETS = {
            AMA1: { erPeriod: ${MARKET_ADAPTER.AMAS.AMA1.erPeriod}, fastPeriod: ${MARKET_ADAPTER.AMAS.AMA1.fastPeriod}, slowPeriod: ${MARKET_ADAPTER.AMAS.AMA1.slowPeriod} },
            AMA2: { erPeriod: ${MARKET_ADAPTER.AMAS.AMA2.erPeriod}, fastPeriod: ${MARKET_ADAPTER.AMAS.AMA2.fastPeriod}, slowPeriod: ${MARKET_ADAPTER.AMAS.AMA2.slowPeriod} },
            AMA3: { erPeriod: ${MARKET_ADAPTER.AMAS.AMA3.erPeriod}, fastPeriod: ${MARKET_ADAPTER.AMAS.AMA3.fastPeriod}, slowPeriod: ${MARKET_ADAPTER.AMAS.AMA3.slowPeriod} },
            AMA4: { erPeriod: ${MARKET_ADAPTER.AMAS.AMA4.erPeriod}, fastPeriod: ${MARKET_ADAPTER.AMAS.AMA4.fastPeriod}, slowPeriod: ${MARKET_ADAPTER.AMAS.AMA4.slowPeriod} },
        };
        function markActiveAmaPreset() {
            const cur = { e: Math.round(Number(currentAmaErPeriod)), f: Number(currentAmaFastPeriod), s: Number(currentAmaSlowPeriod) };
            document.querySelectorAll('.ama-preset-btn').forEach((b) => {
                const p = AMA_PRESETS[b.dataset.amaPreset];
                const match = p && Math.round(p.erPeriod) === cur.e && Number(p.fastPeriod) === cur.f && Number(p.slowPeriod) === cur.s;
                b.classList.toggle('active', !!match);
            });
        }
        function applyAmaPreset(key) {
            const p = AMA_PRESETS[key];
            if (!p) return;
            document.getElementById('ama-er').value = String(p.erPeriod);
            document.getElementById('ama-fast').value = String(p.fastPeriod);
            document.getElementById('ama-slow').value = String(p.slowPeriod);
            document.getElementById('ama-toggle').checked = true;
            syncInputs();
        }
        function setIndicatorSeriesVisible(seriesIndex, visible) {
            if (!priceChart) return;
            priceChart.setSeries(seriesIndex, { show: visible }, false, false);
        }
        function syncIndicatorSeriesVisibility() {
            if (!priceChart) return;
            setIndicatorSeriesVisible(5, currentSmaEnabled);
            setIndicatorSeriesVisible(6, currentAmaEnabled);
            setIndicatorSeriesVisible(7, currentEmaEnabled);
            setIndicatorSeriesVisible(8, currentAmaEnabled);
            setIndicatorSeriesVisible(9, currentAmaEnabled && currentAmaInitOffset !== 0);
            setIndicatorSeriesVisible(10, currentAmaEnabled && currentAmaInitOffset !== 0);
            setIndicatorSeriesVisible(11, currentAmaEnabled && currentGridSimEnabled && !!gridSimCfg);
        }
        function hideSmaSeriesImmediate() {
            clearSMAWorker();
            currentSma = new Array(currentCandles.length).fill(null);
            if (Array.isArray(currentPriceData) && currentPriceData.length >= 11) {
                currentPriceData[5] = currentSma;
            }
            setIndicatorSeriesVisible(5, false);
            refreshLegend();
            saveState();
        }
        // Range and Scale are AMA-derived: the band min/max come from the AMA
        // price and Scale additionally reads the AMA slope. Turning either on
        // therefore opts AMA in as well. One-way only — switching an indicator
        // off never switches off the ones it depends on. Returns true when AMA
        // was actually turned on, so the caller can pick the AMA-toggle render
        // path (full rerender, series added) instead of the keep-view one.
        function autoOptInAma() {
            if (currentAmaEnabled) return false;
            currentAmaEnabled = true;
            return true;
        }
        function hideRangeBandImmediate() {
            currentRangeUpper = new Array(currentCandles.length).fill(null);
            currentRangeLower = new Array(currentCandles.length).fill(null);
            // The band is a draw hook with no uPlot series: nothing else
            // repaints on hide, so redraw explicitly (stale pixels otherwise linger).
            if (priceChart && typeof priceChart.redraw === 'function') priceChart.redraw();
            refreshLegend();
            saveState();
        }
        function hideAmaSeriesImmediate() {
            currentAma = new Array(currentCandles.length).fill(null);
            currentAmaOff = new Array(currentCandles.length).fill(null);
            currentSmaInit = new Array(currentCandles.length).fill(null);
            currentSmaInitOff = new Array(currentCandles.length).fill(null);
            currentRangeUpper = new Array(currentCandles.length).fill(null);
            currentRangeLower = new Array(currentCandles.length).fill(null);
            // The simulation replays triggers off the AMA series, so it goes
            // dark with it (draw hooks have no uPlot series of their own and
            // would otherwise keep painting the last replay).
            currentGridCenter = new Array(currentCandles.length).fill(null);
            currentSimUpper = new Array(currentCandles.length).fill(null);
            currentSimLower = new Array(currentCandles.length).fill(null);
            currentSimReason = new Array(currentCandles.length).fill(null);
            currentSimStats = null;
            if (Array.isArray(currentPriceData) && currentPriceData.length >= 11) {
                currentPriceData[6] = currentAma;
                currentPriceData[8] = currentSmaInit;
                currentPriceData[9] = currentSmaInitOff;
                currentPriceData[10] = currentAmaOff;
            }
            if (Array.isArray(currentPriceData) && currentPriceData.length >= 12) {
                currentPriceData[11] = currentGridCenter;
            }
            setIndicatorSeriesVisible(6, false);
            setIndicatorSeriesVisible(8, false);
            setIndicatorSeriesVisible(9, false);
            setIndicatorSeriesVisible(10, false);
            setIndicatorSeriesVisible(11, false);
            refreshLegend();
            renderGridSimPanel();
            saveState();
        }
        function hideEmaSeriesImmediate() {
            currentEma = new Array(currentCandles.length).fill(null);
            if (Array.isArray(currentPriceData) && currentPriceData.length >= 11) {
                currentPriceData[7] = currentEma;
            }
            setIndicatorSeriesVisible(7, false);
            refreshLegend();
            saveState();
        }
        function updateLegend(idx) {
            const c = currentCandles[idx];
            if (!c) return;
            const smaKey = getSmaCacheKey(currentSmaPeriod);
            const smaPending = currentSmaEnabled && smaWorkerJob && smaWorkerJob.key === smaKey && !smaCache.has(smaKey);
            document.getElementById('legend-time').textContent = fmtTime(c.time);
            document.getElementById('legend-close').textContent = fmtPrice(c.close);
            const delta = Number.isFinite(c.open) && Number.isFinite(c.close) ? (c.close - c.open) : null;
            document.getElementById('legend-delta').textContent = Number.isFinite(delta)
                ? ((delta >= 0 ? '+' : '') + fmtPrice(delta))
                : '-';
            document.getElementById('legend-volume').textContent = fmtVolumeWithSym(getDisplayVolume(c));
            document.getElementById('legend-sma').textContent = Number.isFinite(currentSma[idx]) ? fmtPrice(currentSma[idx]) : (smaPending ? '...' : '-');
            document.getElementById('legend-ema').textContent = Number.isFinite(currentEma[idx]) ? fmtPrice(currentEma[idx]) : '-';
            document.getElementById('legend-sma-init').textContent = Number.isFinite(currentSmaInit[idx]) ? fmtPrice(currentSmaInit[idx]) : '-';
            document.getElementById('legend-ama').textContent = Number.isFinite(currentAma[idx]) ? fmtPrice(currentAma[idx]) : '-';
            const gridLegend = document.getElementById('legend-grid-center');
            if (gridLegend) {
                gridLegend.textContent = Number.isFinite(currentGridCenter[idx]) ? fmtPrice(currentGridCenter[idx]) : '-';
                const reasonEl = document.getElementById('legend-grid-reason');
                if (reasonEl) {
                    const label = gridSimReasonLabel(currentSimReason[idx]);
                    reasonEl.textContent = label ? ' ' + label : '';
                    reasonEl.style.color = currentSimReason[idx] === GRID_RESET_REASON.slope
                        ? '#22d3ee'
                        : (currentSimReason[idx] === GRID_RESET_REASON.price ? '#f59e0b' : '#94a3b8');
                }
            }
        }
        function candlePlugin() {
            function drawCandles(u) {
                u.ctx.save();

                const offset = 0.5;
                u.ctx.translate(offset, offset);

                const [iMin, iMax] = u.series[0].idxs;

                for (let i = iMin; i <= iMax; i++) {
                    const xVal = u.scales.x.distr == 2 ? i : u.data[0][i];
                    const open = u.data[1][i];
                    const high = u.data[2][i];
                    const low = u.data[3][i];
                    const close = u.data[4][i];

                    const x = u.valToPos(xVal, 'x', true);
                    const openY = u.valToPos(open, 'y', true);
                    const highY = u.valToPos(high, 'y', true);
                    const lowY = u.valToPos(low, 'y', true);
                    const closeY = u.valToPos(close, 'y', true);
                    if (![x, openY, highY, lowY, closeY].every(Number.isFinite)) continue;

                    const nextX = i + 1 <= iMax ? u.valToPos(u.scales.x.distr == 2 ? (i + 1) : u.data[0][i + 1], 'x', true) : null;
                    const prevX = i - 1 >= iMin ? u.valToPos(u.scales.x.distr == 2 ? (i - 1) : u.data[0][i - 1], 'x', true) : null;
                    const spacing = Number.isFinite(nextX) ? (nextX - x) : (Number.isFinite(prevX) ? (x - prevX) : 12);
                    // Wider bodies read better when zoomed in and reduce empty space between candles.
                    const bodyW = Math.max(
                        4,
                        Math.min(
                            Math.abs(spacing) * 0.86,
                            Math.max(18, Math.abs(spacing) * 0.94),
                        ),
                    );
                    const dir = candleDirection(open, close);
                    const bodyColor = dir === 'up' ? '#26a69a' : (dir === 'down' ? '#ef5350' : '#64748b');
                    const wickColor = dir === 'up' ? '#b3fff3' : (dir === 'down' ? '#ffb3b3' : '#94a3b8');
                    const bodyTop = Math.min(openY, closeY);
                    const bodyBottom = Math.max(openY, closeY);
                    const bodyH = Math.max(dir === 'flat' ? 2 : 3, Math.round(bodyBottom - bodyTop));
                    const bodyX = Math.round(x - bodyW / 2);
                    const bodyY = Math.round(bodyTop);

                    const wickW = Math.max(1, Math.min(5, Math.round(Math.abs(spacing) * 0.14)));
                    u.ctx.strokeStyle = wickColor;
                    u.ctx.lineWidth = wickW;
                    u.ctx.beginPath();
                    u.ctx.moveTo(x, highY);
                    u.ctx.lineTo(x, lowY);
                    u.ctx.stroke();

                    u.ctx.fillStyle = bodyColor;
                    u.ctx.fillRect(bodyX, bodyY, Math.round(bodyW), bodyH);
                    if (bodyW > 2 && bodyH > 2) {
                        u.ctx.strokeStyle = dir === 'up' ? '#0f7f77' : (dir === 'down' ? '#a92d35' : '#475569');
                        u.ctx.lineWidth = 1;
                        u.ctx.strokeRect(bodyX + 0.5, bodyY + 0.5, Math.round(bodyW) - 1, bodyH - 1);
                    }
                }

                u.ctx.translate(-offset, -offset);
                u.ctx.restore();
            }

                return {
                    opts: (u, opts) => {
                        uPlot.assign(opts, {
                            cursor: { drag: { x: false, y: false, setScale: false }, focus: { prox: 20 } },
                        });
                    opts.series.forEach((s, i) => {
                        if (i > 0 && i <= 4) {
                            s.paths = () => null;
                            s.points = { show: false };
                            s.stroke = 'transparent';
                        }
                    });
                },
                hooks: { drawAxes: [drawCandles] },
            };
        }
        function volumePlugin() {
            function drawVolumeBars(u) {
                u.ctx.save();

                const offset = 0.5;
                u.ctx.translate(offset, offset);

                const [iMin, iMax] = u.series[0].idxs;
                const xVals = u.data[0];
                const volVals = u.data[1];

                for (let i = iMin; i <= iMax; i++) {
                    const vol = volVals[i];
                    if (!Number.isFinite(vol) || vol <= 0) continue;

                    const xVal = u.scales.x.distr == 2 ? i : xVals[i];
                    const x = u.valToPos(xVal, 'x', true);
                    const top = u.valToPos(vol, 'y', true);
                    const bottom = u.valToPos(0, 'y', true);
                    if (![x, top, bottom].every(Number.isFinite)) continue;

                    const nextX = i + 1 <= iMax ? u.valToPos(u.scales.x.distr == 2 ? (i + 1) : xVals[i + 1], 'x', true) : null;
                    const prevX = i - 1 >= iMin ? u.valToPos(u.scales.x.distr == 2 ? (i - 1) : xVals[i - 1], 'x', true) : null;
                    const spacing = Number.isFinite(nextX) ? (nextX - x) : (Number.isFinite(prevX) ? (x - prevX) : 12);
                    const barW = Math.max(
                        4,
                        Math.min(
                            Math.abs(spacing) * 0.86,
                            Math.max(18, Math.abs(spacing) * 0.94),
                        ),
                    );

                    const left = Math.round(x - barW / 2);
                    const topY = Math.round(Math.min(top, bottom));
                    const h = Math.max(1, Math.round(Math.abs(bottom - top)));

                    u.ctx.fillStyle = '#ffffff';
                    u.ctx.fillRect(left, topY, Math.round(barW), h);
                }

                u.ctx.translate(-offset, -offset);
                u.ctx.restore();
            }

            return {
                opts: (u, opts) => {
                    uPlot.assign(opts, {
                        cursor: { drag: { x: false, y: false, setScale: false }, focus: { prox: 20 } },
                    });
                    opts.series.forEach((s, i) => {
                        if (i === 1) {
                            s.paths = () => null;
                            s.points = { show: false };
                            s.stroke = 'transparent';
                            s.fill = 'transparent';
                        }
                    });
                },
                hooks: { drawAxes: [drawVolumeBars] },
            };
        }
        function rangeBandPlugin() {
            function drawRangeBand(u) {
                if (!currentRangeEnabled || !currentAmaEnabled || !currentCandles.length) return;
                const xs = u.data[0];
                if (!Array.isArray(xs) || xs.length === 0) return;
                u.ctx.save();
                u.ctx.beginPath();
                u.ctx.rect(u.bbox.left, u.bbox.top, u.bbox.width, u.bbox.height);
                u.ctx.clip();
                // Behind candles/AMA lines (same trick as the dynamic-weight signal background).
                u.ctx.globalCompositeOperation = 'destination-over';
                const UP_FILL = 'rgba(239,83,80,0.16)';
                const DOWN_FILL = 'rgba(38,166,154,0.16)';
                // Symmetric envelope, always both sides: red [AMA, upper]
                // plus green [lower, AMA] along the whole AMA, tilted by the
                // grid's range scaling. Paint per contiguous valid segment.
                let segTop = [];
                let segBot = [];
                const flush = () => {
                    if (segTop.length > 1) {
                        u.ctx.fillStyle = UP_FILL;
                        u.ctx.beginPath();
                        u.ctx.moveTo(segTop[0][0], segTop[0][1]);
                        for (let k = 1; k < segTop.length; k++) u.ctx.lineTo(segTop[k][0], segTop[k][1]);
                        for (let k = segTop.length - 1; k >= 0; k--) u.ctx.lineTo(segTop[k][0], segTop[k][2]);
                        u.ctx.closePath();
                        u.ctx.fill();
                    }
                    if (segBot.length > 1) {
                        u.ctx.fillStyle = DOWN_FILL;
                        u.ctx.beginPath();
                        u.ctx.moveTo(segBot[0][0], segBot[0][1]);
                        for (let k = 1; k < segBot.length; k++) u.ctx.lineTo(segBot[k][0], segBot[k][1]);
                        for (let k = segBot.length - 1; k >= 0; k--) u.ctx.lineTo(segBot[k][0], segBot[k][2]);
                        u.ctx.closePath();
                        u.ctx.fill();
                    }
                    u.ctx.strokeStyle = 'rgba(239,83,80,0.55)';
                    u.ctx.lineWidth = 1;
                    u.ctx.beginPath();
                    segTop.forEach((p, k) => { if (k === 0) u.ctx.moveTo(p[0], p[1]); else u.ctx.lineTo(p[0], p[1]); });
                    u.ctx.stroke();
                    u.ctx.strokeStyle = 'rgba(38,166,154,0.55)';
                    u.ctx.beginPath();
                    segBot.forEach((p, k) => { if (k === 0) u.ctx.moveTo(p[0], p[1]); else u.ctx.lineTo(p[0], p[1]); });
                    u.ctx.stroke();
                    segTop = [];
                    segBot = [];
                };
                // Clip to the visible bar window (same rule as the grid-reset
                // band below) so a zoomed-in redraw does not walk every bar.
                // One bar of padding each side keeps segments that cross the
                // viewport edge connected; only contiguous valid runs are
                // painted, so off-screen bars add no pixels either way.
                const idxs = (u.series[0] && u.series[0].idxs) ? u.series[0].idxs : [0, xs.length - 1];
                const iLo = Math.max(0, idxs[0] - 1);
                const iHi = Math.min(xs.length - 1, idxs[1] + 1);
                for (let i = iLo; i <= iHi; i++) {
                    const mid = (Array.isArray(currentGridCenter) && Number.isFinite(currentGridCenter[i]) && currentGridCenter[i] > 0)
                        ? currentGridCenter[i]
                        : currentAma[i];
                    const up = currentRangeUpper[i];
                    const lo = currentRangeLower[i];
                    if (!Number.isFinite(mid) || mid <= 0 || !Number.isFinite(up) || up <= mid
                            || !Number.isFinite(lo) || lo <= 0 || lo >= mid) {
                        flush();
                        continue;
                    }
                    const x = u.valToPos(xs[i], 'x', true);
                    const yMid = u.valToPos(mid, 'y', true);
                    const yU = u.valToPos(up, 'y', true);
                    const yL = u.valToPos(lo, 'y', true);
                    if (!Number.isFinite(x) || !Number.isFinite(yMid) || !Number.isFinite(yU) || !Number.isFinite(yL)) {
                        flush();
                        continue;
                    }
                    segTop.push([x, yU, yMid]);
                    segBot.push([x, yL, yMid]);
                }
                flush();
                u.ctx.restore();
            }
            return { hooks: { draw: [drawRangeBand] } };
        }
        // ── Grid-reset simulation overlay ──
        // Two layers:
        //   1. the simulated grid range (accepted center + accepted slope tilt),
        //      painted behind the candles like the AMA range band but in the
        //      simulation's own hue, and
        //   2. one vertical marker per simulated reset, colored by trigger
        //      (amber = AMA-price Δ, cyan = AMA-slope Δ, grey = first snapshot).
        function gridResetPlugin() {
            const BAND_FILL = 'rgba(192,132,252,0.10)';
            const BAND_EDGE = 'rgba(192,132,252,0.75)';
            const REASON_COLOR = {
                [GRID_RESET_REASON.bootstrap]: '#94a3b8',
                [GRID_RESET_REASON.price]: '#f59e0b',
                [GRID_RESET_REASON.slope]: '#22d3ee',
            };
            function drawSimBand(u) {
                if (!currentGridSimEnabled || !currentAmaEnabled || !currentCandles.length) return;
                const xs = u.data[0];
                if (!Array.isArray(xs) || xs.length === 0) return;
                u.ctx.save();
                u.ctx.beginPath();
                u.ctx.rect(u.bbox.left, u.bbox.top, u.bbox.width, u.bbox.height);
                u.ctx.clip();
                // Behind candles/lines, same trick as the range band.
                u.ctx.globalCompositeOperation = 'destination-over';
                const [iMin, iMax] = (u.series[0] && u.series[0].idxs) ? u.series[0].idxs : [0, xs.length - 1];
                let seg = [];
                const flush = () => {
                    if (seg.length > 1) {
                        u.ctx.fillStyle = BAND_FILL;
                        u.ctx.beginPath();
                        u.ctx.moveTo(seg[0][0], seg[0][1]);
                        for (let k = 1; k < seg.length; k++) u.ctx.lineTo(seg[k][0], seg[k][1]);
                        for (let k = seg.length - 1; k >= 0; k--) u.ctx.lineTo(seg[k][0], seg[k][2]);
                        u.ctx.closePath();
                        u.ctx.fill();
                        u.ctx.strokeStyle = BAND_EDGE;
                        u.ctx.lineWidth = 1;
                        u.ctx.beginPath();
                        u.ctx.moveTo(seg[0][0], seg[0][1]);
                        for (let k = 1; k < seg.length; k++) u.ctx.lineTo(seg[k][0], seg[k][1]);
                        u.ctx.stroke();
                        u.ctx.beginPath();
                        u.ctx.moveTo(seg[0][0], seg[0][2]);
                        for (let k = 1; k < seg.length; k++) u.ctx.lineTo(seg[k][0], seg[k][2]);
                        u.ctx.stroke();
                    }
                    seg = [];
                };
                for (let i = iMin; i <= iMax; i++) {
                    const center = currentGridCenter[i];
                    const up = currentSimUpper[i];
                    const lo = currentSimLower[i];
                    if (!Number.isFinite(center) || center <= 0
                            || !Number.isFinite(up) || up <= center
                            || !Number.isFinite(lo) || lo <= 0 || lo >= center) {
                        flush();
                        continue;
                    }
                    const x = u.valToPos(xs[i], 'x', true);
                    const yU = u.valToPos(up, 'y', true);
                    const yL = u.valToPos(lo, 'y', true);
                    if (!Number.isFinite(x) || !Number.isFinite(yU) || !Number.isFinite(yL)) {
                        flush();
                        continue;
                    }
                    seg.push([x, yU, yL]);
                }
                flush();
                u.ctx.restore();
            }
            // Canvas coords here are DEVICE pixels (valToPos(..., true),
            // bbox): uPlot scales its own fonts by the global pxRatio, so
            // badge/line sizes must too — raw px rendered at half CSS size
            // on retina displays, which is why ΔP badges looked tiny.
            // (u.pxRatio is not set on instances in this uPlot build; the
            // ratio lives on the uPlot constructor / window.)
            function simPxRatio(u) {
                return (typeof uPlot !== 'undefined' && Number(uPlot.pxRatio) > 0 ? Number(uPlot.pxRatio) : 0)
                    || (Number(u.pxRatio) > 0 ? Number(u.pxRatio) : 0)
                    || (Number(window.devicePixelRatio) > 0 ? Number(window.devicePixelRatio) : 1);
            }
            function drawSimResetLines(u) {
                if (!currentGridSimEnabled || !currentAmaEnabled || !currentCandles.length) return;
                const xs = u.data[0];
                if (!Array.isArray(xs) || xs.length === 0) return;
                const [iMin, iMax] = (u.series[0] && u.series[0].idxs) ? u.series[0].idxs : [0, xs.length - 1];
                const top = u.bbox.top;
                const height = u.bbox.height;
                const pxRatio = simPxRatio(u);
                u.ctx.save();
                u.ctx.beginPath();
                u.ctx.rect(u.bbox.left, u.bbox.top, u.bbox.width, u.bbox.height);
                u.ctx.clip();
                u.ctx.globalCompositeOperation = 'source-over';
                for (let i = iMin; i <= iMax; i++) {
                    const reason = currentSimReason[i];
                    if (!reason) continue;
                    const x = u.valToPos(xs[i], 'x', true);
                    if (!Number.isFinite(x)) continue;
                    const color = REASON_COLOR[reason] || '#94a3b8';
                    // Both triggers draw identically: dashed at 0.75 alpha.
                    // Color + badge (ΔP amber / ΔR cyan) distinguish them;
                    // solid-vs-dashed would make one wash out next to the other.
                    const emphasis = 0.75;
                    u.ctx.strokeStyle = color;
                    u.ctx.globalAlpha = emphasis;
                    u.ctx.lineWidth = 1.5 * pxRatio;
                    u.ctx.setLineDash([6 * pxRatio, 3 * pxRatio]);
                    u.ctx.beginPath();
                    u.ctx.moveTo(x, top);
                    u.ctx.lineTo(x, top + height);
                    u.ctx.stroke();
                    // A tick where the center jumped to, so the step is visible
                    // even when the accepted center is off-screen.
                    const center = currentGridCenter[i];
                    const yC = Number.isFinite(center) ? u.valToPos(center, 'y', true) : NaN;
                    if (Number.isFinite(yC)) {
                        u.ctx.setLineDash([]);
                        u.ctx.fillStyle = color;
                        u.ctx.beginPath();
                        u.ctx.arc(x, yC, 4 * pxRatio, 0, Math.PI * 2);
                        u.ctx.fill();
                    }
                }
                u.ctx.setLineDash([]);
                u.ctx.globalAlpha = 1;
                u.ctx.restore();
            }
            function drawSimResetBadges(u) {
                if (!currentGridSimEnabled || !currentAmaEnabled || !currentCandles.length) return;
                const xs = u.data[0];
                if (!Array.isArray(xs) || xs.length === 0) return;
                const [iMin, iMax] = (u.series[0] && u.series[0].idxs) ? u.series[0].idxs : [0, xs.length - 1];
                const top = u.bbox.top;
                const pxRatio = simPxRatio(u);
                u.ctx.save();
                u.ctx.beginPath();
                u.ctx.rect(u.bbox.left, u.bbox.top, u.bbox.width, u.bbox.height);
                u.ctx.clip();
                let lastLabelX = [-Infinity, -Infinity];
                const badgeFontPx = Math.round(14 * pxRatio);
                const badgeBoxH = Math.round(22 * pxRatio);
                const badgePadX = Math.round(7 * pxRatio);
                const badgeLaneGap = Math.round(56 * pxRatio);
                const badgeLaneH = Math.round(28 * pxRatio);
                u.ctx.font = '700 ' + badgeFontPx + 'px Segoe UI, sans-serif';
                u.ctx.textAlign = 'left';
                u.ctx.textBaseline = 'middle';
                u.ctx.globalCompositeOperation = 'source-over';
                u.ctx.globalAlpha = 1;
                for (let i = iMin; i <= iMax; i++) {
                    const reason = currentSimReason[i];
                    if (!reason) continue;
                    const x = u.valToPos(xs[i], 'x', true);
                    if (!Number.isFinite(x)) continue;
                    const color = REASON_COLOR[reason] || '#94a3b8';
                    // Two label lanes; a lane is skipped when the next marker
                    // would overlap the previous label on it.
                    if (x - u.bbox.left > u.bbox.width - 88 * pxRatio) continue;
                    const lane = (x - lastLabelX[0]) > badgeLaneGap ? 0 : 1;
                    if ((x - lastLabelX[lane]) <= badgeLaneGap) continue;
                    lastLabelX[lane] = x;
                    const labelY = top + Math.round(14 * pxRatio) + lane * badgeLaneH;
                    const text = gridSimReasonLabel(reason);
                    const w = u.ctx.measureText(text).width + badgePadX * 2;
                    u.ctx.fillStyle = 'rgba(13,17,23,0.9)';
                    u.ctx.fillRect(x + 2 * pxRatio, labelY - badgeBoxH / 2, w, badgeBoxH);
                    u.ctx.fillStyle = color;
                    u.ctx.fillText(text, x + 2 * pxRatio + badgePadX, labelY);
                }
                u.ctx.setLineDash([]);
                u.ctx.globalAlpha = 1;
                u.ctx.restore();
            }
            // Reset lines paint in the drawAxes phase (before candles,
            // which this plugin precedes in the plugins array): source-over
            // on the fresh bitmap, then candles/series paint over them and
            // the band fills (destination-over, draw phase) land behind
            // them. Painting the lines destination-over in the draw phase
            // instead made them vanish behind opaque paint in real Firefox
            // during scroll-zoom (badges stayed visible), so the lines must
            // not rely on it; the large band fills keep their original
            // destination-over painting (grid lines stay crisp over them).
            // Badges stay in the draw phase, on top of everything.
            return { hooks: { drawAxes: [drawSimResetLines], draw: [drawSimBand, drawSimResetBadges] } };
        }
        function buildData() {
            const tf = timeframeMap.get(currentTimeframe) || timeframeMap.get(payload.defaultTimeframe) || timeframes[0];
            currentSeriesState = getSeriesState(currentPairMode);
            currentSeriesCandles = currentSeriesState.candles;
            const aggregated = aggregateCandles(currentSeriesCandles, tf?.seconds || 3600, tf?.label || currentTimeframe);
            currentCandles = aggregated.candles;
            if (currentCandles.length) {
                xMin = currentCandles[0].time;
                xMax = currentCandles[currentCandles.length - 1].time;
            }
            currentDisplayCandles = deriveDisplayCandles(currentCandles);
            currentOpen = currentDisplayCandles.map((c) => c.open);
            currentHigh = currentCandles.map((c) => c.high);
            currentLow = currentCandles.map((c) => c.low);
            currentClose = currentDisplayCandles.map((c) => c.close);
            // Indicators/sim/bands compute on the bot-orientation series in
            // BOTH views and are reciprocated for the opposite view below,
            // so the overlay bending/range-scaling matches the bot's grid
            // in its own orientation and mirrors exactly in the other.
            const baseState = getSeriesState(amaComputeMode);
            const baseAma = currentAmaEnabled ? computeAMA(baseState.candles, currentAmaConfig()) : [];
            const baseAmaOff = currentAmaEnabled && currentAmaInitOffset !== 0
                ? computeAMA(baseState.candles, currentAmaConfig(), currentAmaInitOffset)
                : [];
            const baseEma = currentEmaEnabled ? computeEMA(baseState.candles, currentEmaPeriod) : [];
            if (currentSmaEnabled) {
                const smaKey = getSmaCacheKey(currentSmaPeriod);
                const baseSma = smaCache.get(smaKey);
                if (baseSma) {
                    currentSma = sampleSeriesByEndRow(baseSma, baseState.candles, currentSeriesCandles, aggregated.idxs);
                } else {
                    currentSma = new Array(currentCandles.length).fill(null);
                    requestSMA(currentSmaPeriod);
                }
            } else {
                currentSma = new Array(currentCandles.length).fill(null);
            }
            currentAma = currentAmaEnabled ? sampleSeriesByEndRow(baseAma, baseState.candles, currentSeriesCandles, aggregated.idxs) : new Array(currentCandles.length).fill(null);
            // Grid-reset simulation: replayed on the 1h AMA series (so AMA input
            // changes re-run it), then sampled onto the active timeframe like
            // every other indicator. Build whenever gridSim config exists so the
            // range band can reuse the replay's acceptedSlopePct and match the
            // same persistence/trigger semantics as the sim.
            const baseSim = gridSimCfg ? buildGridSimSeries(baseAma) : null;
            const baseRange = computeRangeBand(baseAma, baseSim ? baseSim.acceptedSlopePct : null, baseSim ? baseSim.center : null);
            currentRangeUpper = sampleSeriesByEndRow(baseRange.upper, baseState.candles, currentSeriesCandles, aggregated.idxs);
            currentRangeLower = sampleSeriesByEndRow(baseRange.lower, baseState.candles, currentSeriesCandles, aggregated.idxs);
            currentSimStats = baseSim ? baseSim.stats : null;
            if (baseSim) {
                currentGridCenter = sampleSeriesByEndRow(baseSim.center, baseState.candles, currentSeriesCandles, aggregated.idxs);
                currentSimReason = sampleSeriesByEndRow(baseSim.reason, baseState.candles, currentSeriesCandles, aggregated.idxs);
                const simRange = computeGridSimRange(baseSim);
                currentSimUpper = sampleSeriesByEndRow(simRange.upper, baseState.candles, currentSeriesCandles, aggregated.idxs);
                currentSimLower = sampleSeriesByEndRow(simRange.lower, baseState.candles, currentSeriesCandles, aggregated.idxs);
            } else {
                currentGridCenter = new Array(currentCandles.length).fill(null);
                currentSimReason = new Array(currentCandles.length).fill(null);
                currentSimUpper = new Array(currentCandles.length).fill(null);
                currentSimLower = new Array(currentCandles.length).fill(null);
            }
            currentAmaOff = currentAmaEnabled && currentAmaInitOffset !== 0 ? sampleSeriesByEndRow(baseAmaOff, baseState.candles, currentSeriesCandles, aggregated.idxs) : new Array(currentCandles.length).fill(null);
            currentEma = currentEmaEnabled ? sampleSeriesByEndRow(baseEma, baseState.candles, currentSeriesCandles, aggregated.idxs) : new Array(currentCandles.length).fill(null);
            const amaCfg = currentAmaConfig();
            const warmupInit = currentAmaEnabled && baseAma.length > amaCfg.erPeriod ? baseAma[amaCfg.erPeriod] : null;
            // Build the init segment in the selected timeframe. Sampling the
            // 1h init series by each bucket's final 1h index can make it end
            // inside a week/month bucket, leaving a gap before the first
            // sampled AMA value appears.
            const firstAmaIndex = currentAma.findIndex((value) => Number.isFinite(value));
            // The first visible higher-timeframe AMA sample can already be
            // several 1h updates past the true warmup point. Anchor that
            // sample to the warmup average so the AMA starts where the init
            // line ends instead of appearing detached at a different value.
            if (warmupInit !== null && firstAmaIndex >= 0) currentAma[firstAmaIndex] = warmupInit;
            currentSmaInit = warmupInit !== null
                ? currentAma.map((value, i) => i <= firstAmaIndex || (firstAmaIndex < 0 && i === currentAma.length - 1) ? warmupInit : null)
                : new Array(currentCandles.length).fill(null);
            const offsetInit = currentAmaEnabled && currentAmaInitOffset !== 0 && baseAmaOff.length > amaCfg.erPeriod
                ? baseAmaOff[amaCfg.erPeriod]
                : null;
            const firstAmaOffIndex = currentAmaOff.findIndex((value) => Number.isFinite(value));
            currentSmaInitOff = offsetInit !== null
                ? currentAmaOff.map((value, i) => i < firstAmaOffIndex || (firstAmaOffIndex < 0 && i === currentAmaOff.length - 1) ? offsetInit : null)
                : new Array(currentCandles.length).fill(null);
            // Opposite view: reciprocate the sampled overlays (upper/lower
            // swapped) so bending and range-scaling mirror the compute
            // orientation exactly, like the orders overlay. Reset reasons
            // are time-indexed and stay unchanged; candles themselves use
            // the canonical pair-orientation inversion above.
            if (normalizePairMode(currentPairMode) !== amaComputeMode) {
                const recip = (arr) => arr.map((v) => (Number.isFinite(v) && v > 0 ? 1 / v : null));
                const recipSwap = (upper, lower) => [recip(lower), recip(upper)];
                currentSma = recip(currentSma);
                currentAma = recip(currentAma);
                currentEma = recip(currentEma);
                currentSmaInit = recip(currentSmaInit);
                currentSmaInitOff = recip(currentSmaInitOff);
                currentAmaOff = recip(currentAmaOff);
                currentGridCenter = recip(currentGridCenter);
                [currentRangeUpper, currentRangeLower] = recipSwap(currentRangeUpper, currentRangeLower);
                [currentSimUpper, currentSimLower] = recipSwap(currentSimUpper, currentSimLower);
            }
            currentPriceData = [
                currentCandles.map((c) => c.time),
                currentOpen,
                currentHigh,
                currentLow,
                currentClose,
                currentSma,
                currentAma,
                currentEma,
                currentSmaInit,
                currentSmaInitOff,
                currentAmaOff,
                currentGridCenter,
            ];
            currentVolumeData = [
                currentCandles.map((c) => c.time),
                currentCandles.map((c) => getDisplayVolume(c)),
            ];
            return {
                priceData: currentPriceData,
                volumeData: currentVolumeData,
            };
        }
        function makeChart() {
            const data = buildData();
            const isLogScale = currentPriceScale !== 'linear';

            const priceOpts = {
                width: priceEl.clientWidth,
                height: priceEl.clientHeight,
                padding: [14, 8, 8, 8],
                legend: { show: false },
                select: { show: false },
                cursor: { sync: { key: SYNC_KEY, setSeries: false, scales: ['x', null] }, drag: { x: false, y: false, setScale: false }, focus: { prox: 20 } },
                scales: {
                    x: { time: true },
                    y: {
                        auto: true,
                        distr: isLogScale ? 3 : 1,
                        log: isLogScale ? 10 : undefined,
                        range: (u, min, max) => {
                            if (manualYRange) return [manualYRange.min, manualYRange.max];
                            const vis = visiblePriceRange(u);
                            if (vis) return vis;
                            if (isLogScale) {
                                if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max <= 0) return [1, 10];
                            } else if (!Number.isFinite(min) || !Number.isFinite(max)) {
                                return [0, 1];
                            }
                            return [min * 0.97, max * 1.03];
                        },
                    },
                },
                series: [
                    { label: 'Time' },
                    { label: 'Open' },
                    { label: 'High' },
                    { label: 'Low' },
                    { label: 'Close' },
                    { label: 'SMA', stroke: '#f472b6', width: 2, points: { show: false }, spanGaps: true },
                    { label: 'AMA', stroke: '#facc15', width: 2, points: { show: false }, spanGaps: true },
                    { label: 'EMA', stroke: '#38bdf8', width: 2, points: { show: false }, spanGaps: true },
                    { label: 'AMA Init', stroke: '#22c55e', width: 1.5, dash: [6, 4], points: { show: false }, spanGaps: false },
                    { label: 'Off Init', stroke: '#a855f7', width: 1.5, dash: [6, 4], points: { show: false }, spanGaps: false },
                    { label: 'AMA Off', stroke: '#a855f7', width: 1.5, dash: [4, 4], points: { show: false }, spanGaps: false },
                    // Accepted grid center: piecewise constant (ratchets only on a
                    // simulated reset), so the plain polyline already draws as steps.
                    { label: 'Grid Ctr', stroke: '#c084fc', width: 1.5, dash: [3, 3], points: { show: false }, spanGaps: false },
                ],
                axes: [
                    makeTimeAxis(false),
                    {
                        scale: 'y',
                        side: 1,
                        size: 84,
                        space: isLogScale ? 1 : 45,
                        stroke: '#ffffff',
                        grid: { stroke: '#272f3a' },
                        ticks: { stroke: '#414b57', width: 1 },
                        font: '600 13px Segoe UI, sans-serif',
                        splits: isLogScale ? logAxisSplits : undefined,
                        values: (u, vals) => isLogScale
                            ? vals.map((v) => (Number.isFinite(v) ? fmtPrice(v) : ''))
                            : fmtPriceAxis(vals),
                    },
                ],
                hooks: {
                    draw: [(u) => { positionPriceMarker(u); positionReserveLine(u); positionOrderLines(u); positionUpdateMarker(u, true); }],
                    // Keep the bottom-right stat badges glued to the visible
                    // window while zooming/panning (rAF-throttled text swap).
                    // Refit Y to the visible window on timeframe (x) moves —
                    // uPlot does not recompute Y on setScale('x') by itself.
                    setScale: [(u, key) => { if (key === 'x') scheduleYRefit(); scheduleStatPanels(); }],
                },
            };

            const plugin = candlePlugin();
            plugin.opts(null, priceOpts);
            priceOpts.plugins = [rangeBandPlugin(), gridResetPlugin(), plugin];
            if (!priceChart) priceChart = new uPlot(priceOpts, data.priceData, priceEl);
            else priceChart.setData(data.priceData, false);

            const volumeOpts = {
                width: volumeEl.clientWidth,
                height: volumeEl.clientHeight,
                padding: [6, 8, 8, 8],
                legend: { show: false },
                select: { show: false },
                cursor: { sync: { key: SYNC_KEY, setSeries: false, scales: ['x', null] }, drag: { x: false, y: false, setScale: false }, focus: { prox: 20 } },
                scales: {
                    x: { time: true },
                    y: {
                        auto: true,
                        range: (u, min, max) => {
                            const vis = visibleVolumeRange(u);
                            if (vis) return vis;
                            if (!Number.isFinite(min) || !Number.isFinite(max) || max <= 0) return [0, 1];
                            return [0, max * 1.15];
                        },
                    },
                },
                series: [
                    { label: 'Time' },
                    { label: 'Volume', stroke: '#ffffff', fill: '#ffffff', width: 1, points: { show: false } },
                ],
                axes: [
                    makeTimeAxis(true),
                    { scale: 'y', side: 1, size: 84, space: 22, stroke: '#ffffff', grid: { stroke: '#1c2128' }, ticks: { stroke: '#30363d', width: 1 }, font: '600 12px Segoe UI, sans-serif', values: (u, vals) => vals.map((v) => (v == null ? '' : fmtVolume(v))) },
                ],
                hooks: {
                    // x is synced from the price chart; refit volume Y to the
                    // visible window and refresh the max badge.
                    setScale: [(u, key) => { if (key === 'x') scheduleYRefit(); scheduleStatPanels(); }],
                },
            };

            const volumePluginInst = volumePlugin();
            volumePluginInst.opts(null, volumeOpts);
            volumeOpts.plugins = [volumePluginInst];
            if (!volumeChart) volumeChart = new uPlot(volumeOpts, data.volumeData, volumeEl);
            else volumeChart.setData(data.volumeData, false);

            charts = [priceChart, volumeChart];
            lastRenderedPriceScale = currentPriceScale;
            return priceChart;
        }
        // True when clientX sits over the true price-axis gutter (right of
        // the plot area). Keyed off uPlot's plot rect, not the container
        // width, so grabs on candles — even the newest ones at the plot's
        // right edge — always pan instead of scaling. Only the axis itself
        // zooms price; the rest pans time.
        function inYAxisZone(chart, clientX) {
            if (chart !== priceChart || !chart.over) return false;
            const overRect = chart.over.getBoundingClientRect();
            if (!overRect || overRect.width <= 0) return false;
            return clientX >= overRect.right - 2;
        }
        // True when the pointer sits over the time-axis gutter (below the
        // plot area) of either chart. Dragging there scales the timeframe;
        // drags on candles always pan instead.
        function inXAxisZone(chart, clientY) {
            if (!chart || !chart.over) return false;
            const overRect = chart.over.getBoundingClientRect();
            if (!overRect || overRect.height <= 0) return false;
            return clientY >= overRect.bottom - 2;
        }
        let priceMarkerLabel = null;
        function ensurePriceMarker(u) {
            if (priceMarkerLabel && priceMarkerLabel.parentNode === u.root) return;
            if (priceMarkerLabel && priceMarkerLabel.parentNode) priceMarkerLabel.parentNode.removeChild(priceMarkerLabel);
            try { if (getComputedStyle(u.root).position === 'static') u.root.style.position = 'relative'; } catch (e) {}
            priceMarkerLabel = document.createElement('div');
            priceMarkerLabel.style.cssText = 'position:absolute;z-index:30;pointer-events:none;font:600 12px Segoe UI, sans-serif;line-height:19px;height:19px;padding:0 7px;border-radius:3px;color:#ffffff;white-space:nowrap;box-sizing:border-box;text-align:center;overflow:hidden;';
            u.root.appendChild(priceMarkerLabel);
        }
        function positionPriceMarker(u) {
            if (!u || !u.over || !currentCandles.length) return;
            ensurePriceMarker(u);
            const last = currentCandles[currentCandles.length - 1];
            const prev = currentCandles.length > 1 ? currentCandles[currentCandles.length - 2] : last;
            const price = last.close;
            if (!Number.isFinite(price)) {
                priceMarkerLabel.style.display = 'none';
                return;
            }
            const up = price >= (Number.isFinite(prev.close) ? prev.close : price);
            const color = up ? '#26a69a' : '#ef5350';
            const s = u.scales.y || {};
            const sMin = Number.isFinite(s.min) ? s.min : null;
            const sMax = Number.isFinite(s.max) ? s.max : null;
            if (sMin == null || sMax == null || sMax <= sMin) {
                priceMarkerLabel.style.display = 'none';
                return;
            }
            let frac;
            if (currentPriceScale === 'log') {
                const lmin = Math.log10(sMin);
                const lmax = Math.log10(sMax);
                const lp = Math.log10(Math.max(price, 1e-12));
                frac = (lp - lmin) / (lmax - lmin);
            } else {
                frac = (price - sMin) / (sMax - sMin);
            }
            const rootRect = u.root.getBoundingClientRect();
            const overRect = u.over.getBoundingClientRect();
            if (!overRect || overRect.height <= 0) return;
            const plotTop = overRect.top - rootRect.top;
            const yRel = (1 - frac) * overRect.height;
            // No full-width dashed line by design (disturbs reading) — the
            // axis label above carries the last price on its own.
            priceMarkerLabel.style.display = 'block';
            priceMarkerLabel.textContent = fmtPriceLabel(price);
            priceMarkerLabel.style.background = color;
            priceMarkerLabel.style.top = (plotTop + Math.max(0, Math.min(overRect.height, yRel)) - 10) + 'px';
            const leftAxisW = overRect.left - rootRect.left;
            const rightAxisW = rootRect.right - overRect.right;
            if (leftAxisW >= rightAxisW) {
                priceMarkerLabel.style.left = '0px';
                priceMarkerLabel.style.right = '';
                priceMarkerLabel.style.width = Math.max(40, leftAxisW - 4) + 'px';
            } else {
                priceMarkerLabel.style.left = '';
                priceMarkerLabel.style.right = '0px';
                priceMarkerLabel.style.width = Math.max(40, rightAxisW - 4) + 'px';
            }
        }
        // ── Order overlay ──
        // Active grid orders as dashed levels: green = buys, red = sells.
        // Grid bounds span the full grid (live + virtual slots), never
        // calculated: reserve = lowest grid buy, ceiling = highest grid sell.
        // Spread = best buy/best sell gap.
        // Pair-aware: order prices invert (1/p) with the candles so B/A shows
        // the same levels in display units (side colors preserved).
        let edgeLine = null;
        let edgeLabel = null;
        let ceilingLine = null;
        let ceilingLabel = null;
        let spreadMidLabel = null;
        let orderLineDivs = [];
        let orderBuyLabel = null;
        let orderSellLabel = null;
        let orderPriceTags = [];
        let lastOverlayKey = '';
        function getDisplayOrders() {
            const rawBuys = Array.isArray(payload.orderBuys) ? payload.orderBuys.filter(Number.isFinite).filter((p) => p > 0) : [];
            const rawSells = Array.isArray(payload.orderSells) ? payload.orderSells.filter(Number.isFinite).filter((p) => p > 0) : [];
            if (normalizePairMode(currentPairMode) !== 'inverse') return { buys: rawBuys, sells: rawSells };
            const inv = (arr) => arr.map((p) => 1 / p).filter(Number.isFinite).filter((p) => p > 0);
            return { buys: inv(rawBuys), sells: inv(rawSells) };
        }
        function yForPriceCached(ys, overRect, rootRect, price) {
            const sMin = Number.isFinite(ys.min) ? ys.min : null;
            const sMax = Number.isFinite(ys.max) ? ys.max : null;
            if (sMin == null || sMax == null || sMax <= sMin) return null;
            let frac;
            if (currentPriceScale === 'log') {
                if (!(sMin > 0) || !(price > 0)) return null;
                const lmin = Math.log10(sMin), lmax = Math.log10(sMax);
                frac = (Math.log10(price) - lmin) / (lmax - lmin);
            } else {
                frac = (price - sMin) / (sMax - sMin);
            }
            if (frac < 0 || frac > 1) return null;
            return (overRect.top - rootRect.top) + (1 - frac) * overRect.height;
        }
        function hideOverlayNodes() {
            [edgeLine, edgeLabel, ceilingLine, ceilingLabel, spreadMidLabel, orderBuyLabel, orderSellLabel].forEach((n) => { if (n) n.style.display = 'none'; });
            orderLineDivs.forEach((d) => { d.style.display = 'none'; });
            orderPriceTags.forEach((t) => { t.style.display = 'none'; });
        }
        function positionReserveLine(u) {
            if (!u || !u.over || !currentCandles.length) return;
            if (!currentOrdersVisible || (!hasOrders && !hasBounds)) { hideOverlayNodes(); return; }
            try { if (getComputedStyle(u.root).position === 'static') u.root.style.position = 'relative'; } catch (e) {}
            if (!edgeLine || edgeLine.parentNode !== u.root) {
                if (edgeLine && edgeLine.parentNode) edgeLine.parentNode.removeChild(edgeLine);
                if (edgeLabel && edgeLabel.parentNode) edgeLabel.parentNode.removeChild(edgeLabel);
                edgeLine = document.createElement('div');
                edgeLine.style.cssText = 'position:absolute;z-index:1;pointer-events:none;height:0;border-top:2px dashed #f97316;opacity:0.7;left:0;right:0;display:none;';
                edgeLabel = document.createElement('div');
                edgeLabel.style.cssText = 'position:absolute;z-index:25;pointer-events:none;font:600 10px Segoe UI, sans-serif;line-height:15px;height:15px;padding:0 5px;border-radius:3px;color:#f97316;background:rgba(30,41,59,0.9);white-space:nowrap;display:none;';
                u.root.appendChild(edgeLine);
                u.root.appendChild(edgeLabel);
            }
            // Grid bounds span the full DEXBot grid (live + virtual slots
            // in base units), never calculated: bottom = lowest grid buy,
            // top = highest grid sell. Reciprocals flip the ordering, so
            // the sides swap in B/A view. A missing side hides its line
            // instead of drawing an invented level.
            const { buys: boundBuys, sells: boundSells } = getDisplayOrders();
            const rawLow = Number(payload.gridBounds?.low);
            const rawHigh = Number(payload.gridBounds?.high);
            const gridLow = Number.isFinite(rawLow) && rawLow > 0 ? rawLow : null;
            const gridHigh = Number.isFinite(rawHigh) && rawHigh > 0 ? rawHigh : null;
            const inversePairs = normalizePairMode(currentPairMode) === 'inverse';
            const edgePrice = inversePairs
                ? (gridHigh != null ? 1 / gridHigh : null)
                : gridLow;
            const ceilingPrice = inversePairs
                ? (gridLow != null ? 1 / gridLow : null)
                : gridHigh;
            const ys = u.scales.y || {};
            const rootRect = u.root.getBoundingClientRect();
            const overRect = u.over.getBoundingClientRect();
            const y = edgePrice != null ? yForPriceCached(ys, overRect, rootRect, edgePrice) : null;
            if (y == null) {
                edgeLine.style.display = 'none';
                edgeLabel.style.display = 'none';
            } else {
                edgeLine.style.display = 'block';
                edgeLine.style.top = y + 'px';
                const lastClose = currentCandles[currentCandles.length - 1].close;
                const dipRaw = Number.isFinite(lastClose) && lastClose > 0 ? (lastClose - edgePrice) / lastClose * 100 : NaN;
                const dipTxt = Number.isFinite(dipRaw) ? (dipRaw >= 0 ? '-' : '+') + Math.abs(Math.round(dipRaw)) + '%' : '-';
                edgeLabel.style.display = 'block';
                edgeLabel.textContent = 'reserve ' + fmtPriceLabel(edgePrice) + ' (' + dipTxt + ')';
                edgeLabel.style.left = '8px';
                edgeLabel.style.top = (y - 16) + 'px';
            }
            if (!ceilingLine || ceilingLine.parentNode !== u.root) {
                if (ceilingLine && ceilingLine.parentNode) ceilingLine.parentNode.removeChild(ceilingLine);
                if (ceilingLabel && ceilingLabel.parentNode) ceilingLabel.parentNode.removeChild(ceilingLabel);
                ceilingLine = document.createElement('div');
                ceilingLine.style.cssText = 'position:absolute;z-index:1;pointer-events:none;height:0;border-top:2px dashed #f97316;opacity:0.7;left:0;right:0;display:none;';
                ceilingLabel = document.createElement('div');
                ceilingLabel.style.cssText = 'position:absolute;z-index:25;pointer-events:none;font:600 10px Segoe UI, sans-serif;line-height:15px;height:15px;padding:0 5px;border-radius:3px;color:#f97316;background:rgba(30,41,59,0.9);white-space:nowrap;display:none;';
                u.root.appendChild(ceilingLine);
                u.root.appendChild(ceilingLabel);
            }
            const cY = ceilingPrice != null ? yForPriceCached(ys, overRect, rootRect, ceilingPrice) : null;
            if (cY == null) {
                ceilingLine.style.display = 'none';
                ceilingLabel.style.display = 'none';
            } else {
                ceilingLine.style.display = 'block';
                ceilingLine.style.top = cY + 'px';
                const lastCloseTop = currentCandles[currentCandles.length - 1].close;
                const upRaw = Number.isFinite(lastCloseTop) && lastCloseTop > 0 ? (ceilingPrice - lastCloseTop) / lastCloseTop * 100 : NaN;
                const upTxt = Number.isFinite(upRaw) ? (upRaw >= 0 ? '+' : '-') + Math.abs(Math.round(upRaw)) + '%' : '-';
                ceilingLabel.style.display = 'block';
                ceilingLabel.textContent = 'top ' + fmtPriceLabel(ceilingPrice) + ' (' + upTxt + ')';
                ceilingLabel.style.left = '8px';
                ceilingLabel.style.top = (cY + 4) + 'px';
            }
            if (!spreadMidLabel || spreadMidLabel.parentNode !== u.root) {
                if (spreadMidLabel && spreadMidLabel.parentNode) spreadMidLabel.parentNode.removeChild(spreadMidLabel);
                spreadMidLabel = document.createElement('div');
                spreadMidLabel.style.cssText = 'position:absolute;z-index:25;pointer-events:none;font:700 11px Segoe UI, sans-serif;line-height:16px;height:16px;padding:0 6px;border-radius:3px;color:#0b0f14;background:#facc15;white-space:nowrap;display:none;';
                u.root.appendChild(spreadMidLabel);
            }
            if (boundBuys.length && boundSells.length) {
                const bestBuy = Math.max(...boundBuys);
                const bestSell = Math.min(...boundSells);
                const yB = yForPriceCached(ys, overRect, rootRect, bestBuy);
                const yS = yForPriceCached(ys, overRect, rootRect, bestSell);
                if (yB != null && yS != null && bestBuy > 0) {
                    const spr = (bestSell - bestBuy) / bestBuy * 100;
                    spreadMidLabel.style.display = 'block';
                    spreadMidLabel.textContent = 'spread ' + spr.toFixed(2) + '%';
                    spreadMidLabel.style.left = '8px';
                    spreadMidLabel.style.top = ((yB + yS) / 2 - 8) + 'px';
                } else {
                    spreadMidLabel.style.display = 'none';
                }
            } else if (spreadMidLabel) {
                spreadMidLabel.style.display = 'none';
            }
        }
        function positionOrderLines(u) {
            if (!u || !u.over) return;
            if (!currentOrdersVisible) {
                orderLineDivs.forEach((d) => { d.style.display = 'none'; });
                orderPriceTags.forEach((t) => { t.style.display = 'none'; });
                if (orderBuyLabel) orderBuyLabel.style.display = 'none';
                if (orderSellLabel) orderSellLabel.style.display = 'none';
                return;
            }
            try { if (getComputedStyle(u.root).position === 'static') u.root.style.position = 'relative'; } catch (e) {}
            const { buys, sells } = getDisplayOrders();
            const total = buys.length + sells.length;
            if (orderLineDivs.length && orderLineDivs[0].parentNode !== u.root) {
                orderLineDivs.forEach((d) => u.root.appendChild(d));
                orderPriceTags.forEach((t) => u.root.appendChild(t));
                lastOverlayKey = '';
            }
            while (orderLineDivs.length < total) {
                const d = document.createElement('div');
                d.style.cssText = 'position:absolute;z-index:1;pointer-events:none;height:0;left:0;right:0;display:none;';
                u.root.appendChild(d);
                orderLineDivs.push(d);
            }
            const ys = u.scales.y || {};
            const overlayKey = (ys.min || 0) + '|' + (ys.max || 0) + '|' + (u.root.clientWidth || 0) + '|' + (u.root.clientHeight || 0) + '|' + currentPriceScale + '|' + currentPairMode;
            if (overlayKey === lastOverlayKey) return;
            lastOverlayKey = overlayKey;
            const rootRect = u.root.getBoundingClientRect();
            const overRect = u.over.getBoundingClientRect();
            if (!orderBuyLabel || orderBuyLabel.parentNode !== u.root) {
                if (orderBuyLabel && orderBuyLabel.parentNode) orderBuyLabel.parentNode.removeChild(orderBuyLabel);
                orderBuyLabel = document.createElement('div');
                orderBuyLabel.style.cssText = 'position:absolute;z-index:25;pointer-events:none;font:600 10px Segoe UI, sans-serif;line-height:15px;height:15px;padding:0 5px;border-radius:3px;color:#26a69a;background:rgba(30,41,59,0.9);white-space:nowrap;display:none;';
                u.root.appendChild(orderBuyLabel);
            }
            if (!orderSellLabel || orderSellLabel.parentNode !== u.root) {
                if (orderSellLabel && orderSellLabel.parentNode) orderSellLabel.parentNode.removeChild(orderSellLabel);
                orderSellLabel = document.createElement('div');
                orderSellLabel.style.cssText = 'position:absolute;z-index:25;pointer-events:none;font:600 10px Segoe UI, sans-serif;line-height:15px;height:15px;padding:0 5px;border-radius:3px;color:#ef5350;background:rgba(30,41,59,0.9);white-space:nowrap;display:none;';
                u.root.appendChild(orderSellLabel);
            }
            let idx = 0;
            const place = (price, color) => {
                const d = orderLineDivs[idx++];
                const y = yForPriceCached(ys, overRect, rootRect, price);
                if (y == null) { d.style.display = 'none'; return null; }
                d.style.display = 'block';
                d.style.top = y + 'px';
                d.style.borderTop = '1.5px dashed ' + color;
                d.style.opacity = '0.55';
                return y;
            };
            let botBuyY = null;
            buys.forEach((p) => { const y = place(p, '#26a69a'); if (y != null && (botBuyY == null || y > botBuyY)) botBuyY = y; });
            let topSellY = null;
            sells.forEach((p) => { const y = place(p, '#ef5350'); if (y != null && (topSellY == null || y < topSellY)) topSellY = y; });
            for (; idx < orderLineDivs.length; idx++) orderLineDivs[idx].style.display = 'none';
            if (orderPriceTags.length && orderPriceTags[0].parentNode !== u.root) {
                orderPriceTags.forEach((t) => u.root.appendChild(t));
            }
            const levels = [
                ...buys.map((p) => ({ p, c: '#26a69a', bg: 'rgba(20,30,28,0.92)' })),
                ...sells.map((p) => ({ p, c: '#ef5350', bg: 'rgba(30,20,22,0.92)' })),
            ].sort((a, b) => a.p - b.p);
            let ti = 0, lastTagY = -Infinity;
            const ensureTag = () => {
                if (ti >= orderPriceTags.length) {
                    const t = document.createElement('div');
                    t.style.cssText = 'position:absolute;z-index:25;pointer-events:none;font:600 9px Segoe UI, sans-serif;line-height:14px;height:14px;padding:0 4px;border-radius:3px;white-space:nowrap;display:none;';
                    u.root.appendChild(t);
                    orderPriceTags.push(t);
                }
                return orderPriceTags[ti++];
            };
            for (const lv of levels) {
                const tag = ensureTag();
                const y = yForPriceCached(ys, overRect, rootRect, lv.p);
                if (y == null || Math.abs(y - lastTagY) < 13) { tag.style.display = 'none'; continue; }
                tag.style.display = 'block';
                tag.style.top = (y - 7) + 'px';
                tag.style.right = '4px';
                tag.style.color = lv.c;
                tag.style.background = lv.bg;
                tag.style.border = '1px solid ' + lv.c;
                tag.textContent = fmtPriceLabel(lv.p);
                lastTagY = y;
            }
            for (; ti < orderPriceTags.length; ti++) orderPriceTags[ti].style.display = 'none';
            if (buys.length && botBuyY != null) {
                orderBuyLabel.style.display = 'block';
                orderBuyLabel.textContent = 'BUYS (' + buys.length + ') ' + fmtPriceLabel(Math.min(...buys));
                orderBuyLabel.style.left = '8px';
                orderBuyLabel.style.top = (botBuyY + 4) + 'px';
            } else {
                orderBuyLabel.style.display = 'none';
            }
            if (sells.length && topSellY != null) {
                orderSellLabel.style.display = 'block';
                orderSellLabel.textContent = 'SELLS (' + sells.length + ') ' + fmtPriceLabel(Math.max(...sells));
                orderSellLabel.style.left = '8px';
                orderSellLabel.style.top = (topSellY - 16) + 'px';
            } else {
                orderSellLabel.style.display = 'none';
            }
        }
        function resetOverlayNodes() {
            edgeLine = null;
            edgeLabel = null;
            ceilingLine = null;
            ceilingLabel = null;
            spreadMidLabel = null;
            orderLineDivs = [];
            orderBuyLabel = null;
            orderSellLabel = null;
            orderPriceTags = [];
            lastOverlayKey = '';
        }
        // ── Volume hover tooltip ──
        let volumeHoverTip = null;
        // ── Update marker ("updated from here"): vertical line where the
        // latest incremental fetch started, with a date label. Shown only
        // when the generator was given a marker timestamp.
        const UPDATE_MARKER_SEC = Number(payload.updateMarkerTsSec) > 0 ? Number(payload.updateMarkerTsSec) : null;
        function positionUpdateMarker(u, withLabel) {
            if (!UPDATE_MARKER_SEC || !u || !u.over || !currentCandles.length) return;
            let wrap = u.root.querySelector(':scope > .um-wrap');
            if (!wrap) {
                try { if (getComputedStyle(u.root).position === 'static') u.root.style.position = 'relative'; } catch (e) {}
                wrap = document.createElement('div');
                wrap.className = 'um-wrap';
                wrap.style.cssText = 'position:absolute;z-index:24;pointer-events:none;';
                wrap.innerHTML =
                    '<div class="um-line" style="position:absolute;top:0;height:100%;width:0;border-left:2px dashed #22d3ee;opacity:0.75;"></div>' +
                    '<div class="um-tag" style="position:absolute;top:2px;left:6px;font:600 10px Segoe UI, sans-serif;line-height:15px;color:#22d3ee;white-space:nowrap;"></div>';
                u.root.appendChild(wrap);
            }
            const s = u.scales.x || {};
            const sMin = Number.isFinite(s.min) ? s.min : null;
            const sMax = Number.isFinite(s.max) ? s.max : null;
            if (sMin == null || sMax == null || sMax <= sMin) { wrap.style.display = 'none'; return; }
            const frac = (UPDATE_MARKER_SEC - sMin) / (sMax - sMin);
            const inView = frac >= 0 && frac <= 1;
            if (!inView) { wrap.style.display = 'none'; return; }
            const rootRect = u.root.getBoundingClientRect();
            const overRect = u.over.getBoundingClientRect();
            const xRoot = (overRect.left - rootRect.left) + frac * overRect.width;
            wrap.style.display = 'block';
            wrap.style.left = xRoot + 'px';
            wrap.style.top = (overRect.top - rootRect.top) + 'px';
            wrap.style.height = overRect.height + 'px';
            if (withLabel) {
                const tag = wrap.querySelector('.um-tag');
                const d = new Date(UPDATE_MARKER_SEC * 1000);
                const hh = String(d.getUTCHours()).padStart(2, '0');
                const mm = String(d.getUTCMinutes()).padStart(2, '0');
                const bars = Number(payload.updateMarkerNewBars) > 0 ? ' (+' + Math.round(Number(payload.updateMarkerNewBars)) + ')' : '';
                tag.textContent = 'update ' + d.toLocaleDateString(undefined) + ' ' + hh + ':' + mm + bars + ' →';
                tag.style.left = (frac > 0.8 ? -(tag.offsetWidth + 8) : 6) + 'px';
            }
        }
        function ensureVolumeHoverTip(u) {
            if (volumeHoverTip && volumeHoverTip.parentNode === u.root) return;
            if (volumeHoverTip && volumeHoverTip.parentNode) volumeHoverTip.parentNode.removeChild(volumeHoverTip);
            volumeHoverTip = document.createElement('div');
            volumeHoverTip.style.cssText = 'position:absolute;z-index:31;pointer-events:none;display:none;font:600 11px Segoe UI, sans-serif;line-height:18px;height:18px;padding:0 8px;border-radius:4px;color:#ffffff;background:rgba(48,54,61,0.95);border:1px solid #6e7681;white-space:nowrap;box-sizing:border-box;';
            u.root.appendChild(volumeHoverTip);
        }
        function showVolumeHover(u) {
            if (!u || !u.over || !currentCandles.length) return;
            ensureVolumeHoverTip(u);
            const idx = u.cursor.idx;
            if (idx == null || idx < 0 || idx >= currentCandles.length) {
                volumeHoverTip.style.display = 'none';
                return;
            }
            const c = currentCandles[idx];
            const dv = getDisplayVolume(c);
            if (!Number.isFinite(dv)) {
                volumeHoverTip.style.display = 'none';
                return;
            }
            const barX = u.valToPos(u.data[0][idx], 'x', true);
            volumeHoverTip.style.display = 'block';
            volumeHoverTip.textContent = 'Vol ' + fmtVolumeWithSym(dv);
            volumeHoverTip.style.left = Math.max(2, barX - volumeHoverTip.offsetWidth / 2) + 'px';
            // Pinned to the panel top — never covers the bars
            volumeHoverTip.style.top = '2px';
        }
        function currentYRange(chart) {
            const s = chart.scales.y || {};
            let min = Number.isFinite(s.min) ? s.min : null;
            let max = Number.isFinite(s.max) ? s.max : null;
            if (min == null || max == null) {
                const vis = visiblePriceRange(chart);
                if (vis) { min = vis[0]; max = vis[1]; }
            }
            if (min == null || max == null || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) return null;
            return { min: min, max: max };
        }
        let priceBounds = null;
        function computePriceBounds() {
            let min = Infinity;
            let max = -Infinity;
            for (let i = 0; i < currentCandles.length; i++) {
                const lo = currentLow[i];
                const hi = currentHigh[i];
                if (Number.isFinite(lo) && lo > 0 && lo < min) min = lo;
                if (Number.isFinite(hi) && hi > max) max = hi;
            }
            if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max <= min) {
                priceBounds = null;
                return;
            }
            // Uloszoomauksen rajat: alin naytettava hinta voi painua viimeistaan
            // ~1/2 datan minimin alapuolelle, ylin ~2x datan maksimin —
            // paneminen kayttaa tata 2x-bandia ja pysahtyy jaykkana sen
            // reunaan (ei siis paase "lipsahtamaan" candleita nakyvasta
            // kadottaen). Kokonaisvalille ei ole ylarajaa: pystyakselia saa
            // zoomata ulos vapaasti.
            priceBounds = { min: min, max: max, floor: min / 2, ceil: max * 2.0 };
        }
        function applyYRange(chart, min, max) {
            if (!Number.isFinite(min) || !Number.isFinite(max) || max <= min) return false;
            const ref = Math.max(Math.abs(min), Math.abs(max), 1e-12);
            if (max - min < ref * 1e-9) return false;
            if (currentPriceScale === 'log' && min <= 0) {
                min = max > 0 ? max * 1e-6 : 1e-6;
                if (max <= min) return false;
            }
            if (priceBounds) {
                // Span-locked slide within the 2x zoom band: a pan that would
                // cross the zoom-out limits stops as a rigid block instead of
                // getting squashed (squashing reads as scaling halfway through
                // a drag). Only a span wider than the band itself snaps to the
                // full band. Scaling lives on the axis gutters alone.
                if (currentPriceScale === 'log') {
                    const spanRatio = max / min;
                    if (spanRatio > priceBounds.ceil / priceBounds.floor) {
                        min = priceBounds.floor;
                        max = priceBounds.ceil;
                    } else {
                        if (max > priceBounds.ceil) {
                            const f = max / priceBounds.ceil;
                            min /= f; max /= f;
                        }
                        if (min < priceBounds.floor) {
                            const f = priceBounds.floor / min;
                            min *= f; max *= f;
                        }
                    }
                } else {
                    const span = max - min;
                    if (span > priceBounds.ceil - priceBounds.floor) {
                        min = priceBounds.floor;
                        max = priceBounds.ceil;
                    } else {
                        if (max > priceBounds.ceil) { max = priceBounds.ceil; min = max - span; }
                        if (min < priceBounds.floor) { min = priceBounds.floor; max = min + span; }
                    }
                }
                if (!(max > min) || !Number.isFinite(min) || !Number.isFinite(max)) return false;
            }
            manualYRange = { min: min, max: max };
            chart.setScale('y', { min: min, max: max });
            return true;
        }
        function zoomYAt(chart, centerY, factor) {
            const r = currentYRange(chart);
            if (!r) return;
            const span = r.max - r.min;
            let ratio = (centerY - r.min) / span;
            if (!Number.isFinite(ratio)) ratio = 0.5;
            ratio = Math.max(0.05, Math.min(0.95, ratio));
            const nextSpan = span * factor;
            const nextMin = centerY - nextSpan * ratio;
            applyYRange(chart, nextMin, nextMin + nextSpan);
        }
        function bindYAxisDrag(chart) {
            let dragging = false;
            let startClientY = 0;
            let startRange = null;
            const onMove = (e) => {
                if (!dragging || !startRange) return;
                e.preventDefault();
                chart.root.style.cursor = 'ns-resize';
                const deltaPx = e.clientY - startClientY;
                if (!Number.isFinite(deltaPx) || deltaPx === 0) return;
                const factor = Math.exp(deltaPx / 350);
                const span = startRange.max - startRange.min;
                const center = (startRange.min + startRange.max) / 2;
                const nextSpan = span * factor;
                applyYRange(chart, center - nextSpan / 2, center + nextSpan / 2);
            };
            const endDrag = () => {
                if (!dragging) return;
                dragging = false;
                startRange = null;
                chart.root.style.cursor = '';
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', endDrag);
            };
            chart.root.addEventListener('mousedown', (e) => {
                if (!e || e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey) return;
                // capture phase so we pre-empt uPlot's own plot drag when in the y-zone
                const rect = chart.root.getBoundingClientRect();
                if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;
                if (chart !== priceChart || !inYAxisZone(chart, e.clientX)) return;
                const range = currentYRange(chart);
                if (!range) return;
                e.preventDefault();
                e.stopPropagation();
                dragging = true;
                startClientY = e.clientY;
                startRange = range;
                chart.root.style.cursor = 'ns-resize';
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', endDrag, { once: true });
            }, true);
        }
        // Time-axis drag scales the timeframe around its center (mirror of
        // the price-axis drag): drag right to zoom out, left to zoom in.
        // Synced across charts via syncXRange; capture phase pre-empts plot pan.
        function bindXAxisDrag(chart) {
            let dragging = false;
            let startClientX = 0;
            let startRange = null;
            const onMove = (e) => {
                if (!dragging || !startRange) return;
                e.preventDefault();
                chart.root.style.cursor = 'ew-resize';
                const deltaPx = e.clientX - startClientX;
                if (!Number.isFinite(deltaPx) || deltaPx === 0) return;
                const factor = Math.exp(deltaPx / 350);
                const span = startRange.max - startRange.min;
                if (!Number.isFinite(span) || span <= 0) return;
                const center = (startRange.min + startRange.max) / 2;
                const nextSpan = span * factor;
                syncXRange(center - nextSpan / 2, center + nextSpan / 2);
            };
            const endDrag = () => {
                if (!dragging) return;
                dragging = false;
                startRange = null;
                chart.root.style.cursor = '';
                window.removeEventListener('mousemove', onMove);
                window.removeEventListener('mouseup', endDrag);
            };
            chart.root.addEventListener('mousedown', (e) => {
                if (!e || e.button !== 0 || e.ctrlKey || e.metaKey || e.altKey) return;
                // capture phase so we pre-empt the plot pan when in the x-zone
                const rect = chart.root.getBoundingClientRect();
                if (e.clientX < rect.left || e.clientX > rect.right || e.clientY < rect.top || e.clientY > rect.bottom) return;
                if (!inXAxisZone(chart, e.clientY)) return;
                const s = chart.scales.x || {};
                const range = {
                    min: Number.isFinite(s.min) ? s.min : xMin,
                    max: Number.isFinite(s.max) ? s.max : xMax,
                };
                if (!Number.isFinite(range.min) || !Number.isFinite(range.max) || range.max <= range.min) return;
                e.preventDefault();
                e.stopPropagation();
                dragging = true;
                startClientX = e.clientX;
                startRange = range;
                chart.root.style.cursor = 'ew-resize';
                window.addEventListener('mousemove', onMove);
                window.addEventListener('mouseup', endDrag, { once: true });
            }, true);
        }
        function bindYAxisReset(chart) {
            chart.root.addEventListener('dblclick', (e) => {
                if (chart !== priceChart) return;
                manualYRange = null;
                const vis = visiblePriceRange(chart);
                if (vis) chart.setScale('y', { min: vis[0], max: vis[1] });
            });
        }
        function refreshLegend() {
            updateLegend(Math.max(0, currentCandles.length - 1));
        }
        function setControls() {
            setActivePairMode(currentPairMode);
            setActivePriceScale(currentPriceScale);
            const ordersToggle = document.getElementById('orders-toggle');
            if (ordersToggle) ordersToggle.checked = currentOrdersVisible;
            const gridSimToggle = document.getElementById('grid-sim-toggle');
            if (gridSimToggle) gridSimToggle.checked = currentGridSimEnabled;
            const asToggle = document.getElementById('ama-slope-toggle');
            if (asToggle) {
                asToggle.classList.toggle('is-linear', currentAmaSlopePanelVisible);
                asToggle.setAttribute('aria-pressed', currentAmaSlopePanelVisible ? 'true' : 'false');
            }
            const asRow = document.getElementById('ama-slope-row');
            if (asRow) asRow.style.display = currentAmaSlopePanelVisible ? '' : 'none';
            const asMark = (id, current, text) => {
                const el = document.getElementById(id + '-val');
                el.textContent = text;
                const def = Number(el.dataset.default);
                el.classList.toggle('is-default', Number.isFinite(def) && Math.abs(def - Number(current)) < 1e-9);
            };
            document.getElementById('as-lb').value = String(currentAmaSlopeLb);
            asMark('as-lb', currentAmaSlopeLb, String(currentAmaSlopeLb));
            document.getElementById('as-ema').value = String(asEmaToSlider(currentAmaSlopeEma));
            asMark('as-ema', currentAmaSlopeEma, currentAmaSlopeEma >= 1 ? 'off' : currentAmaSlopeEma.toFixed(3));
            document.getElementById('as-persist').value = String(currentAmaSlopePersist);
            asMark('as-persist', currentAmaSlopePersist, String(currentAmaSlopePersist));
            document.getElementById('as-max-s').value = String(asMaxSToSlider(currentAmaSlopeMaxS));
            asMark('as-max-s', currentAmaSlopeMaxS, currentAmaSlopeMaxS.toFixed(3));
            document.getElementById('as-max-asym').value = String(currentAmaSlopeMaxAsym);
            asMark('as-max-asym', currentAmaSlopeMaxAsym, currentAmaSlopeMaxAsym.toFixed(3));
            const volumeToggleEl = document.getElementById('volume-toggle');
            if (volumeToggleEl) volumeToggleEl.checked = currentVolumeVisible;
            setActiveVolumeUnit();
            markActiveAmaPreset();
            document.getElementById('sma-toggle').checked = currentSmaEnabled;
            document.getElementById('sma-period').value = String(currentSmaPeriod);
            document.getElementById('ama-toggle').checked = currentAmaEnabled;
            document.getElementById('ama-er').value = String(currentAmaErPeriod);
            document.getElementById('ama-fast').value = currentAmaFastPeriod.toFixed(1);
            document.getElementById('ama-slow').value = currentAmaSlowPeriod.toFixed(1);
            document.getElementById('ema-toggle').checked = currentEmaEnabled;
            document.getElementById('ema-period').value = String(currentEmaPeriod);
            document.getElementById('range-toggle').checked = currentRangeEnabled;
            document.getElementById('range-scale-toggle').checked = currentRangeScaleEnabled;
            document.getElementById('range-span').value = Number(currentRangeSpan).toFixed(2);
            document.getElementById('range-span-val').textContent = Number(currentRangeSpan).toFixed(2) + 'x';
            document.getElementById('range-grid-wrap').style.display = 'inline';
            document.getElementById('ama-init-offset-toggle').checked = currentAmaInitOffsetEnabled;
            document.getElementById('ama-init-offset').value = String(currentAmaInitOffset);
            document.getElementById('ama-init-offset').disabled = !currentAmaInitOffsetEnabled;
            document.getElementById('ama-init-offset-val').textContent = currentAmaInitOffset + '%';
            setActiveTimeframe(currentTimeframe);
            refreshSubtitle();
        }
        function rerender(keepRange = true) {
            const oldRange = keepRange && priceChart ? priceChart.scales.x : null;
            const needsRebuild = !priceChart || !volumeChart || lastRenderedPriceScale !== currentPriceScale;
            if (needsRebuild) {
                manualYRange = null;
                priceMarkerLabel = null;
                resetOverlayNodes();
                volumeHoverTip = null;
                if (priceEl) priceEl.innerHTML = '';
                if (volumeEl) volumeEl.innerHTML = '';
                priceChart = null;
                volumeChart = null;
                charts = [];
                chartEventsBound = false;
            }
            const data = buildData();
            // Dataset changed (timeframe switch, fresh candles): drop any manual
            // price scale so auto-fit takes over again for the new data shape.
            const candleKey = currentCandles.length
                ? currentCandles[0].time + ':' + currentCandles[currentCandles.length - 1].time + ':' + currentCandles.length
                : '';
            if (candleKey !== lastCandleKey) {
                lastCandleKey = candleKey;
                manualYRange = null;
            }
            computePriceBounds();
            if (needsRebuild) {
                makeChart();
            } else {
                priceChart.setData(data.priceData, false);
                volumeChart.setData(data.volumeData, false);
            }
            syncIndicatorSeriesVisibility();
            if (!priceChart || !volumeChart) return;
            if (!chartEventsBound) {
                charts.forEach((chart) => {
                    bindWheelZoom(chart);
                    bindPan(chart);
                    bindXAxisDrag(chart);
                    if (chart === priceChart) {
                        bindYAxisDrag(chart);
                        bindYAxisReset(chart);
                        chart.root.addEventListener('mousemove', (e) => {
                            chart.root.style.cursor = inYAxisZone(chart, e.clientX) ? 'ns-resize' : (inXAxisZone(chart, e.clientY) ? 'ew-resize' : '');
                        });
                        // Cursor price tag: floating label next to the mouse
                        // showing the price under the cursor (price chart only).
                        let cursorPriceTag = null;
                        const ensureCursorPriceTag = () => {
                            if (!cursorPriceTag || cursorPriceTag.parentNode !== chart.root) {
                                if (cursorPriceTag && cursorPriceTag.parentNode) cursorPriceTag.parentNode.removeChild(cursorPriceTag);
                                cursorPriceTag = document.createElement('div');
                                cursorPriceTag.style.cssText = 'position:absolute;z-index:30;pointer-events:none;font:700 11px ui-monospace,SFMono-Regular,Menlo,monospace;line-height:16px;height:16px;padding:0 6px;border-radius:3px;color:#0b0f14;background:#e8eef5;white-space:nowrap;display:none;';
                                chart.root.appendChild(cursorPriceTag);
                            }
                            return cursorPriceTag;
                        };
                        chart.over.addEventListener('mousemove', (e) => {
                            const tag = ensureCursorPriceTag();
                            const rect = chart.root.getBoundingClientRect();
                            const overRect = chart.over.getBoundingClientRect();
                            const price = chart.posToVal(e.clientY - overRect.top, 'y');
                            if (!Number.isFinite(price)) { tag.style.display = 'none'; return; }
                            tag.style.display = 'block';
                            tag.textContent = fmtPriceLabel(price);
                            let x = e.clientX - rect.left + 14;
                            const y = e.clientY - rect.top - 8;
                            const maxX = rect.width - tag.offsetWidth - 6;
                            if (x > maxX) x = e.clientX - rect.left - tag.offsetWidth - 14;
                            tag.style.left = Math.max(2, x) + 'px';
                            tag.style.top = Math.max(2, y) + 'px';
                        });
                        chart.over.addEventListener('mouseleave', () => {
                            if (cursorPriceTag) cursorPriceTag.style.display = 'none';
                        });
                    }
                    chart.root.addEventListener('mousemove', () => {
                        if (chart.cursor.idx != null) updateLegend(chart.cursor.idx);
                    });
                    if (chart === volumeChart) {
                        chart.over.addEventListener('mousemove', () => showVolumeHover(chart));
                        chart.over.addEventListener('mouseleave', () => {
                            if (volumeHoverTip) volumeHoverTip.style.display = 'none';
                        });
                    }
                    chart.root.addEventListener('mouseleave', refreshLegend);
                    chart.root.addEventListener('mouseenter', () => chart.root.classList.add('is-hovered'));
                    chart.root.addEventListener('mouseleave', () => chart.root.classList.remove('is-hovered'));
                });
                chartEventsBound = true;
            }
            if (oldRange && Number.isFinite(oldRange.min) && Number.isFinite(oldRange.max)) {
                const next = clampRange(oldRange.min, oldRange.max);
                if (next) charts.forEach((chart) => chart.batch(() => chart.setScale('x', next)));
            }
            refreshLegend();
            renderMarketPanel();
            renderRangePanel();
            renderVolumePanel();
            renderGridSimPanel();
            saveState();
        }

        setControls();
        rerender(false);
        document.querySelectorAll('.time-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                if (btn.disabled) return;
                const label = btn.dataset.timeframe;
                if (!label || label === currentTimeframe) return;
                currentTimeframe = label;
                setActiveTimeframe(label);
                rerender(true);
            });
        });
        const scaleToggle = document.getElementById('scale-toggle');
        if (scaleToggle) {
            scaleToggle.addEventListener('click', () => {
                currentPriceScale = currentPriceScale === 'linear' ? 'log' : 'linear';
                setActivePriceScale(currentPriceScale);
                rerender(false);
            });
        }
        // AMA-Slope button toggles the third toolbar line; the knobs change the
        // plotted tilt and the grid-reset replay, so both need a rerender.
        // Activating it also lights up the range-scaling chart (same dependency
        // chain as the AMA button): Scale needs Range, both need AMA.
        const asToggleInit = document.getElementById('ama-slope-toggle');
        if (asToggleInit) {
            asToggleInit.addEventListener('click', () => {
                currentAmaSlopePanelVisible = !currentAmaSlopePanelVisible;
                if (currentAmaSlopePanelVisible) {
                    currentAmaEnabled = true;
                    currentRangeEnabled = true;
                    currentRangeScaleEnabled = true;
                }
                setControls();
                rerender(false);
            });
        }
        const asResetInit = document.getElementById('ama-slope-reset');
        if (asResetInit) {
            asResetInit.addEventListener('click', () => {
                resetAmaSlopeKnobs();
                setControls();
                rerender(false);
            });
        }
        const pairToggle = document.getElementById('pair-toggle');
        if (pairToggle) {
            pairToggle.addEventListener('click', () => {
                currentPairMode = currentPairMode === 'inverse' ? 'normal' : 'inverse';
                manualYRange = null;
                lastOverlayKey = '';
                setControls();
                rerender(true);
                padXRight();
            });
        }
        const ordersToggle = document.getElementById('orders-toggle');
        if (ordersToggle) {
            ordersToggle.addEventListener('change', () => {
                currentOrdersVisible = ordersToggle.checked;
                lastOverlayKey = '';
                if (!currentOrdersVisible && priceChart) hideOverlayNodes();
                setControls();
                saveState();
                if (priceChart) {
                    positionReserveLine(priceChart);
                    positionOrderLines(priceChart);
                }
                renderMarketPanel();
            });
        }
        // Grid-reset simulation toggle: replays the accepted center/band, so it
        // needs a full rerender (the replay is derived from the AMA series).
        const gridSimToggleInit = document.getElementById('grid-sim-toggle');
        if (gridSimToggleInit) {
            gridSimToggleInit.checked = currentGridSimEnabled;
            gridSimToggleInit.addEventListener('change', () => {
                currentGridSimEnabled = gridSimToggleInit.checked;
                setControls();
                rerender(true);
            });
        }
        // Volume toggle: hide the volume chart so flex yields the space to
        // the price chart (larger). No rerender, resize only.
        const applyVolumeVisibility = () => {
            if (!volumeEl || !priceChart) return;
            volumeEl.style.display = currentVolumeVisible ? '' : 'none';
            requestAnimationFrame(() => fitCharts());
        };
        const volumeToggleInit = document.getElementById('volume-toggle');
        if (volumeToggleInit) {
            volumeToggleInit.checked = currentVolumeVisible;
            volumeToggleInit.addEventListener('change', () => {
                currentVolumeVisible = volumeToggleInit.checked;
                saveState();
                applyVolumeVisibility();
            });
        }
        const volumeUnitToggle = document.getElementById('volume-unit-toggle');
        if (volumeUnitToggle) {
            volumeUnitToggle.addEventListener('click', () => toggleVolumeUnit());
        }
        const legendVolume = document.getElementById('legend-volume');
        if (legendVolume) {
            legendVolume.addEventListener('click', () => toggleVolumeUnit());
        }
        // Initial state on load (previously stored in localStorage)
        applyVolumeVisibility();
        document.querySelectorAll('.ama-preset-btn').forEach((b) => {
            b.addEventListener('click', () => applyAmaPreset(b.dataset.amaPreset));
        });

        const syncInputs = () => {
            currentSmaEnabled = document.getElementById('sma-toggle').checked;
            currentSmaPeriod = clamp(Math.round(Number(document.getElementById('sma-period').value) || 20), 1, 9999);
            currentAmaEnabled = document.getElementById('ama-toggle').checked;
            currentAmaErPeriod = clamp(Math.round(Number(document.getElementById('ama-er').value) || ${MARKET_ADAPTER.AMAS.AMA3.erPeriod}), 1, 999999);
            currentAmaFastPeriod = Math.round(clamp(Number(document.getElementById('ama-fast').value) || Number(payload.amaDefaults?.fastPeriod || ${MARKET_ADAPTER.AMAS.AMA3.fastPeriod}), 0.1, 999999) * 10) / 10;
            currentAmaSlowPeriod = Math.round(clamp(Number(document.getElementById('ama-slow').value) || Number(payload.amaDefaults?.slowPeriod || ${MARKET_ADAPTER.AMAS.AMA3.slowPeriod}), 0.1, 999999) * 10) / 10;
            currentAmaInitOffsetEnabled = document.getElementById('ama-init-offset-toggle').checked;
            currentAmaInitOffset = currentAmaInitOffsetEnabled ? snapInitOffset(document.getElementById('ama-init-offset').value) : 0;
            document.getElementById('ama-init-offset').value = String(currentAmaInitOffset);
            document.getElementById('ama-init-offset').disabled = !currentAmaInitOffsetEnabled;
            document.getElementById('ama-init-offset-val').textContent = currentAmaInitOffset + '%';
            currentEmaEnabled = document.getElementById('ema-toggle').checked;
            currentEmaPeriod = clamp(Math.round(Number(document.getElementById('ema-period').value) || 250), 10, 2000);
            currentRangeEnabled = document.getElementById('range-toggle').checked;
            currentRangeScaleEnabled = document.getElementById('range-scale-toggle').checked;
            currentRangeSpan = Math.min(${RANGE_SPAN_MAX}, Math.max(${RANGE_SPAN_MIN}, Math.round((Number(document.getElementById('range-span').value) || ${RANGE_SPAN_DEFAULT}) * 20) / 20));
            const asVal = (id) => {
                const n = Number(document.getElementById(id).value);
                return Number.isFinite(n) ? n : null;
            };
            const asLb = asVal('as-lb');
            const asEma = asVal('as-ema');
            const asPersist = asVal('as-persist');
            const asMaxS = asVal('as-max-s');
            const asMaxAsym = asVal('as-max-asym');
            if (asLb != null) currentAmaSlopeLb = Math.round(clamp(asLb, ${AS_LOOKBACK_MIN}, ${AS_LOOKBACK_MAX}));
            if (asEma != null) currentAmaSlopeEma = asSliderToEma(asEma);
            if (asPersist != null) currentAmaSlopePersist = Math.round(clamp(asPersist, ${AS_PERSIST_MIN}, ${AS_PERSIST_MAX}));
            if (asMaxS != null) currentAmaSlopeMaxS = asSliderToMaxS(asMaxS);
            if (asMaxAsym != null) currentAmaSlopeMaxAsym = clamp(asMaxAsym, ${AS_ASYM_MIN}, ${AS_ASYM_MAX});
            const ordersEl = document.getElementById('orders-toggle');
            if (ordersEl) currentOrdersVisible = ordersEl.checked;
            setControls();
            markActiveAmaPreset();
            rerender(false);
        };

        document.getElementById('sma-toggle').addEventListener('change', () => {
            const nextEnabled = document.getElementById('sma-toggle').checked;
            if (currentSmaEnabled === nextEnabled) return;
            currentSmaEnabled = nextEnabled;
            setControls();
            if (!currentSmaEnabled) {
                hideSmaSeriesImmediate();
                return;
            }
            rerender(false);
        });
        document.getElementById('ama-toggle').addEventListener('change', () => {
            const nextEnabled = document.getElementById('ama-toggle').checked;
            if (currentAmaEnabled === nextEnabled) return;
            currentAmaEnabled = nextEnabled;
            if (!currentAmaEnabled) {
                // AMA is the base of the band and of its slope scaling: the
                // mirror image of the auto opt-in, so the toggles never sit in
                // the dead state Scale/Range-without-AMA would be.
                currentRangeEnabled = false;
                currentRangeScaleEnabled = false;
            }
            setControls();
            if (!currentAmaEnabled) {
                hideAmaSeriesImmediate();
                return;
            }
            rerender(false);
        });
        document.getElementById('ema-toggle').addEventListener('change', () => {
            const nextEnabled = document.getElementById('ema-toggle').checked;
            if (currentEmaEnabled === nextEnabled) return;
            currentEmaEnabled = nextEnabled;
            setControls();
            if (!currentEmaEnabled) {
                hideEmaSeriesImmediate();
                return;
            }
            rerender(false);
        });
        document.getElementById('ama-init-offset-toggle').addEventListener('change', syncInputs);
        document.getElementById('range-toggle').addEventListener('change', () => {
            const nextEnabled = document.getElementById('range-toggle').checked;
            if (currentRangeEnabled === nextEnabled) return;
            currentRangeEnabled = nextEnabled;
            if (currentRangeEnabled) {
                // Range draws from the AMA price: opting in opts AMA in too.
                const enabledAma = autoOptInAma();
                setControls();
                if (enabledAma) {
                    rerender(false);
                    return;
                }
                preserveView(() => rerender(true));
                return;
            }
            setControls();
            preserveView(hideRangeBandImmediate);
        });
        document.getElementById('range-scale-toggle').addEventListener('change', () => {
            const nextEnabled = document.getElementById('range-scale-toggle').checked;
            if (currentRangeScaleEnabled === nextEnabled) return;
            currentRangeScaleEnabled = nextEnabled;
            if (currentRangeScaleEnabled) {
                // Scale is the Range band sized by AMA slope: opt into both.
                currentRangeEnabled = true;
                const enabledAma = autoOptInAma();
                setControls();
                if (enabledAma) {
                    rerender(false);
                    return;
                }
            } else {
                setControls();
            }
            // No manualYRange reset: the price axis keeps the window it had,
            // so un/setting Scale never refits the view (the band still
            // draws, the legend readout still updates).
            preserveView(() => rerender(true));
        });
        ['sma-period', 'ama-er', 'ama-fast', 'ama-slow', 'ema-period'].forEach((id) => {
            document.getElementById(id).addEventListener('change', syncInputs);
            document.getElementById(id).addEventListener('blur', syncInputs);
        });
        ['ama-er'].forEach((id) => {
            document.getElementById(id).addEventListener('input', syncInputs);
        });
        function makeStepper(id, step, lo, precision) {
            const dec = document.getElementById(id + '-dec');
            const inc = document.getElementById(id + '-inc');
            if (!dec || !inc) return;
            const input = document.getElementById(id);
            function stepVal(dir) {
                const val = parseFloat(input.value) || 0;
                let next = dir < 0 ? Math.max(lo, val - step) : val + step;
                if (precision === 0) next = Math.round(next);
                else if (precision > 0) next = Math.round(next * Math.pow(10, precision)) / Math.pow(10, precision);
                input.value = precision >= 0 ? next.toFixed(precision) : String(next);
                syncInputs();
            }
            function addHold(el, dir) {
                let timer = null;
                function start() {
                    stepVal(dir);
                    timer = setTimeout(() => {
                        timer = setInterval(() => stepVal(dir), 100);
                    }, 300);
                }
                function stop() {
                    if (timer) { clearInterval(timer); clearTimeout(timer); timer = null; }
                }
                el.addEventListener('mousedown', start);
                el.addEventListener('mouseup', stop);
                el.addEventListener('mouseleave', stop);
            }
            addHold(dec, -1);
            addHold(inc, 1);
        }
        makeStepper('sma-period', 10, 10, 0);
        makeStepper('ema-period', 10, 10, 0);
        makeStepper('ama-er', 10, 1, 0);
        makeStepper('ama-fast', 0.1, 0.1, 1);
        makeStepper('ama-slow', 1, 0.1, 1);
        document.getElementById('ama-init-offset').addEventListener('input', () => {
            const input = document.getElementById('ama-init-offset');
            const snapped = snapInitOffset(input.value);
            if (String(snapped) !== String(input.value)) input.value = String(snapped);
            document.getElementById('ama-init-offset-val').textContent = snapped + '%';
            syncInputs();
        });
        document.getElementById('range-span').addEventListener('input', () => {
            const input = document.getElementById('range-span');
            document.getElementById('range-span-val').textContent = Number(input.value).toFixed(2) + 'x';
            preserveView(syncInputs);
        });
        ['as-lb', 'as-ema', 'as-persist', 'as-max-s', 'as-max-asym'].forEach((id) => {
            const input = document.getElementById(id);
            if (input) input.addEventListener('input', () => preserveView(syncInputs));
        });

        // Room to the right past the last bar (~12%): for the market panel
        // and future candles. Applied at init and on pair flip; user
        // zoom/pan never trigger it, so it does not fight the user zoom.
        function padXRight() {
            if (!priceChart || !currentCandles.length) return;
            const first = currentCandles[0]?.time;
            const last = currentCandles[currentCandles.length - 1]?.time;
            if (!Number.isFinite(first) || !Number.isFinite(last) || last <= first) return;
            const span = last - first;
            syncXRange(first - span * 0.02, last + span * 0.12);
        }
        // Market panel top-right: SELL / Market / BUY with distance-to-market
        // %. Pair-aware (same display levels as the overlay). Static per
        // generation, so drawn once (no draw hook); refreshed on pair flip
        // via rerender. Hidden while the Orders overlay is unchecked — the
        // BUY/SELL rows are overlay data, so they go away with it.
        function renderMarketPanel() {
            if (!priceChart) return;
            let panel = document.getElementById('mkt-panel');
            if (!panel) {
                panel = document.createElement('div');
                panel.id = 'mkt-panel';
                panel.style.cssText = 'position:absolute;z-index:26;top:10px;right:88px;pointer-events:none;font:600 14px ui-monospace,SFMono-Regular,Menlo,monospace;line-height:1.6;padding:8px 12px;border-radius:8px;background:rgba(13,17,23,0.85);border:1px solid #263241;white-space:nowrap;text-align:right;';
                priceChart.root.appendChild(panel);
            }
            if (!currentOrdersVisible && (hasOrders || hasBounds)) { panel.style.display = 'none'; return; }
            panel.style.display = 'block';
            const last = currentCandles[currentCandles.length - 1];
            const mkt = last ? last.close : NaN;
            const { buys, sells } = getDisplayOrders();
            let html = '';
            if (sells.length && Number.isFinite(mkt)) {
                const s = Math.min(...sells);
                const p = (s - mkt) / mkt * 100;
                html += '<div style="color:#ef5350">SELL ' + fmtPriceLabel(s) + ' ' + (p >= 0 ? '+' : '') + p.toFixed(1) + '%</div>';
            }
            html += '<div style="color:#e8eef5">Market ' + (Number.isFinite(mkt) ? fmtPriceLabel(mkt) : '-') + '</div>';
            if (buys.length && Number.isFinite(mkt)) {
                const b = Math.max(...buys);
                const p = (b - mkt) / mkt * 100;
                html += '<div style="color:#26a69a">BUY ' + fmtPriceLabel(b) + ' ' + (p >= 0 ? '+' : '') + p.toFixed(1) + '%</div>';
            }
            panel.innerHTML = html;
        }
        // Range panel bottom-right: visible-window candle High (red) /
        // Low (green) — sell-side red on top, buy-side green below, mirroring
        // the top-right market badge. Volume max lives in its own badge on
        // the volume chart below. Slightly smaller type than the top-right market badge.
        // Pair-aware via currentCandles (already inverted in B/A view).
        // Refreshed on rerender and on x zoom/pan through the setScale hooks.
        function visibleCandleStats() {
            if (!currentCandles.length) return null;
            let minX = NaN;
            let maxX = NaN;
            if (priceChart) {
                const xs = priceChart.scales.x || {};
                if (Number.isFinite(xs.min)) minX = xs.min;
                if (Number.isFinite(xs.max)) maxX = xs.max;
            }
            if (!Number.isFinite(minX)) minX = currentCandles[0].time;
            if (!Number.isFinite(maxX)) maxX = currentCandles[currentCandles.length - 1].time;
            const times = currentCandles.map((c) => c.time);
            const start = Math.max(0, lowerBound(times, minX) - 1);
            const end = Math.min(times.length, lowerBound(times, maxX) + 2);
            let hi = -Infinity;
            let lo = Infinity;
            let vol = 0;
            for (let i = start; i < end; i++) {
                const c = currentCandles[i];
                if (!c) continue;
                if (Number.isFinite(c.high) && c.high > hi) hi = c.high;
                if (Number.isFinite(c.low) && c.low < lo) lo = c.low;
                const dv = getDisplayVolume(c);
                if (Number.isFinite(dv) && dv > vol) vol = dv;
            }
            if (!Number.isFinite(hi) || !Number.isFinite(lo)) return null;
            return { hi, lo, vol };
        }
        function renderRangePanel() {
            if (!priceChart) return;
            let panel = document.getElementById('range-panel');
            if (!panel) {
                panel = document.createElement('div');
                panel.id = 'range-panel';
                panel.style.cssText = 'position:absolute;z-index:26;bottom:10px;right:88px;pointer-events:none;font:600 12px ui-monospace,SFMono-Regular,Menlo,monospace;line-height:1.6;padding:6px 10px;border-radius:8px;background:rgba(13,17,23,0.85);border:1px solid #263241;white-space:nowrap;text-align:right;';
                priceChart.root.appendChild(panel);
            }
            const stats = visibleCandleStats();
            if (!stats) { panel.style.display = 'none'; return; }
            panel.style.display = 'block';
            panel.innerHTML = '<div style="color:#ef5350">H ' + fmtPriceLabel(stats.hi) + '</div>'
                + '<div style="color:#26a69a">L ' + fmtPriceLabel(stats.lo) + '</div>';
        }
        // Volume badge top-right on the volume chart: max volume of the
        // visible window only. Same small type as the range panel. Lives on
        // the volume root, so hiding the volume chart hides the badge too.
        function renderVolumePanel() {
            if (!volumeChart) return;
            let panel = document.getElementById('vol-panel');
            if (!panel) {
                panel = document.createElement('div');
                panel.id = 'vol-panel';
                panel.style.cssText = 'position:absolute;z-index:26;top:10px;right:88px;pointer-events:auto;font:600 12px ui-monospace,SFMono-Regular,Menlo,monospace;line-height:1.6;padding:6px 10px;border-radius:8px;background:rgba(13,17,23,0.85);border:1px solid #263241;white-space:nowrap;text-align:right;';
                panel.addEventListener('click', () => toggleVolumeUnit());
                volumeChart.root.appendChild(panel);
            }
            panel.style.cursor = payload.volumeIsCount ? 'default' : 'pointer';
            panel.title = payload.volumeIsCount
                ? 'Volume: feed publish count per bucket'
                : 'Volume units — click to switch base/quote';
            const stats = visibleCandleStats();
            if (!stats) { panel.style.display = 'none'; return; }
            panel.style.display = 'block';
            panel.innerHTML = '<div style="color:#e8eef5">max ' + fmtVolumeWithSym(stats.vol) + '</div>';
        }
        // Grid-reset panel (bottom-left of the price chart): the thresholds the
        // replay used, where each came from (constants / general.settings /
        // market_adapter_settings globals|pair|bot / cli), and how often the
        // grid would have recentered. Only rendered for AMA-grid bots.
        function fmtSimSource(source) {
            if (source === 'market_adapter_settings:bot') return 'bot';
            if (source === 'market_adapter_settings:pair') return 'pair';
            if (source === 'market_adapter_settings:globals') return 'ma-globals';
            if (source === 'general.settings') return 'general';
            if (source === 'cli') return 'cli';
            return 'default';
        }
        function renderGridSimPanel() {
            if (!priceChart) return;
            let panel = document.getElementById('grid-sim-panel');
            if (!panel) {
                panel = document.createElement('div');
                panel.id = 'grid-sim-panel';
                panel.style.cssText = 'position:absolute;z-index:26;bottom:10px;left:10px;pointer-events:none;font:600 12px ui-monospace,SFMono-Regular,Menlo,monospace;line-height:1.5;padding:6px 10px;border-radius:8px;background:rgba(13,17,23,0.85);border:1px solid #263241;white-space:nowrap;text-align:left;';
                priceChart.root.appendChild(panel);
            }
            if (!gridSimCfg || !currentGridSimEnabled || !currentSimStats) { panel.style.display = 'none'; return; }
            const slopeKnobs = amaSlopeOverride();
            const st = currentSimStats;
            const priceThr = gridSimCfg.priceDeltaThresholdPercent;
            const gridSimSlopeFactorPct = Number(gridSimCfg.slopeDeltaThresholdFactorPct);
            const baseSlopeThr = gridSimCfg.slopeDeltaThresholdPercent;
            const slopeThr = Number.isFinite(gridSimSlopeFactorPct) && gridSimSlopeFactorPct > 0
                ? (gridSimSlopeFactorPct / 100) * slopeKnobs.maxSlopePct
                : baseSlopeThr;
            panel.style.display = 'block';
            let html = '<div style="color:#c084fc">sim grid resets: ' + st.resets + ' <span style="color:#f59e0b">' + gridSimReasonLabel(GRID_RESET_REASON.price) + ' ' + st.priceResets + '</span> <span style="color:#22d3ee">' + gridSimReasonLabel(GRID_RESET_REASON.slope) + ' ' + st.slopeResets + '</span></div>';
            html += '<div style="color:#e8eef5">AMA \u0394 ' + (Number.isFinite(priceThr) ? Number(priceThr).toFixed(2) + '%' : '-') + ' <span style="color:#8b949e">(' + fmtSimSource(gridSimCfg.priceSource) + ')</span></div>';
            html += '<div style="color:#e8eef5">Slope \u0394 ' + (Number.isFinite(slopeThr) ? Number(slopeThr).toFixed(4) + '%/bar' : '-')
                + ' <span style="color:#8b949e">(' + fmtSimSource(gridSimCfg.slopeSource) + (st.slopeTriggerArmed ? '' : ', off')
                + (Number(slopeKnobs.slopePersistBars) > 1
                    ? ', persist ' + Number(slopeKnobs.slopePersistBars) : '')
                + (Number.isFinite(Number(st.emaAlpha)) && Number(st.emaAlpha) < 1 ? ', ema ' + Number(st.emaAlpha).toFixed(3) : '') + ')</span></div>';
            panel.innerHTML = html;
        }
        function scheduleStatPanels() {
            if (rangePanelRaf) return;
            rangePanelRaf = requestAnimationFrame(() => {
                rangePanelRaf = 0;
                renderRangePanel();
                renderVolumePanel();
            });
        }
        // uPlot does not recompute an auto Y scale when X moves via
        // setScale('x') — the scale range fns only run on init/data
        // change. Refit Y to the visible window after every timeframe
        // move so candles/volume follow the pan/zoom instead of getting
        // stuck outside the view. A user-locked price range (axis
        // wheel/drag → manualYRange) is respected; double-click the
        // price axis to return to autofit. y-keyed setScale calls never
        // schedule a refit, so this cannot loop with itself.
        function yRangeDirty(u, vis) {
            const s = u.scales.y || {};
            if (!Number.isFinite(s.min) || !Number.isFinite(s.max)) return true;
            const span = Math.max(1e-12, Math.abs(vis[1] - vis[0]));
            return Math.abs(s.min - vis[0]) / span > 1e-9 || Math.abs(s.max - vis[1]) / span > 1e-9;
        }
        // Snapshot/restore of the visible window across a control toggle.
        // Y needs an explicit put back because the auto-fit follows the range
        // band — switching the band (or Scale) on/off would otherwise refit
        // the price axis and jump the view under the cursor. The restore is
        // applied from the same rAF as the refit (and after it) so a toggle
        // only ever paints the original window, and it does NOT set
        // manualYRange: panning afterwards still autofits as before.
        function captureView() {
            if (!priceChart) return null;
            const x = priceChart.scales.x || {};
            const y = priceChart.scales.y || {};
            const view = {
                x: Number.isFinite(x.min) && Number.isFinite(x.max) ? { min: x.min, max: x.max } : null,
                y: Number.isFinite(y.min) && Number.isFinite(y.max) ? { min: y.min, max: y.max } : null,
            };
            return view.x || view.y ? view : null;
        }
        function preserveView(fn) {
            const view = captureView();
            const res = fn();
            if (!view || !priceChart) return res;
            // X: re-assert the captured window (rerender/setData already keep
            // it) so the full view survives whatever path the callback took.
            if (view.x) {
                const next = clampRange(view.x.min, view.x.max);
                if (next) charts.forEach((chart) => chart.batch(() => chart.setScale('x', next)));
            }
            if (view.y) {
                pendingViewY = view.y;
                scheduleYRefit();
            }
            return res;
        }
        function scheduleYRefit() {
            if (yRefitRaf) return;
            yRefitRaf = requestAnimationFrame(() => {
                yRefitRaf = 0;
                if (priceChart && !manualYRange) {
                    const vis = visiblePriceRange(priceChart);
                    if (vis && yRangeDirty(priceChart, vis)) priceChart.setScale('y', { min: vis[0], max: vis[1] });
                }
                if (volumeChart) {
                    const vvis = visibleVolumeRange(volumeChart);
                    if (vvis && yRangeDirty(volumeChart, vvis)) volumeChart.setScale('y', { min: vvis[0], max: vvis[1] });
                }
                // View lock from preserveView(): win over the refit above.
                const keep = pendingViewY;
                pendingViewY = null;
                if (keep && priceChart && Number.isFinite(keep.min) && Number.isFinite(keep.max) && keep.max > keep.min) {
                    const s = priceChart.scales.y || {};
                    if (!Number.isFinite(s.min) || Math.abs(s.min - keep.min) > 1e-12 || Math.abs(s.max - keep.max) > 1e-12) {
                        priceChart.setScale('y', { min: keep.min, max: keep.max });
                    }
                }
            });
        }
        padXRight();
        renderMarketPanel();
        renderRangePanel();
        renderVolumePanel();
        renderGridSimPanel();

        // Fit uPlot roots to their flex containers. Layout can change
        // without any window resize (e.g. the AMA-Slope knob row appearing
        // grows the toolbar and shrinks the chart shell), which previously
        // left the price root taller than its container, painting its
        // bottom-right H/L badge over the volume chart's top-right max
        // badge. A ResizeObserver on the shell catches every such change;
        // the window handler stays as a fallback and the size guard makes
        // duplicate calls no-ops.
        function fitCharts() {
            if (!charts.length) return;
            const fit = (chart, el) => {
                if (!chart || !el || el.clientWidth <= 0 || el.clientHeight <= 0) return;
                if (chart.width !== el.clientWidth || chart.height !== el.clientHeight) {
                    chart.setSize({ width: el.clientWidth, height: el.clientHeight });
                }
            };
            fit(priceChart, priceEl);
            if (currentVolumeVisible) fit(volumeChart, volumeEl);
        }
        const chartShellEl = document.getElementById('chart-shell');
        if (chartShellEl && typeof ResizeObserver !== 'undefined') {
            new ResizeObserver(() => fitCharts()).observe(chartShellEl);
        }
        window.addEventListener('resize', fitCharts);

        window.addEventListener('keydown', (e) => {
            const tag = (document.activeElement && document.activeElement.tagName) || '';
            if (tag === 'INPUT' || tag === 'TEXTAREA') return;
            if ((e.ctrlKey || e.metaKey) && e.key === '0' && charts.length) {
                const first = currentCandles[0]?.time;
                const last = currentCandles[currentCandles.length - 1]?.time;
                if (Number.isFinite(first) && Number.isFinite(last)) syncXRange(first, last);
            }
        });

        ${zoomResetScript()}
    })();
    </script>
</body>
</html>`;
}

export { generateHTML, normalizeCandle, resolveChartStorageKey, sanitizeStorageComponent, TRADINGVIEW_PREFS_KEY_PREFIX, TRADINGVIEW_SYNC_KEY }

