'use strict';

import { MARKET_ADAPTER } from '../../modules/constants.js';

interface AsymmetricMetricsInput {
    centerPrice?: unknown;
    minPrice?: unknown;
    maxPrice?: unknown;
    trend?: unknown;
    slopeOffset?: unknown;
    maxSlopeOffset?: unknown;
    maxAsymmetryFactor?: unknown;
}

/**
 * Resolve the grid tilt cap from config layers. This is a public helper used
 * by the live grid (not browser-embedded), so it applies the same ceiling as
 * the config normalizers: an unnormalized caller cannot bypass the bound.
 */
function resolveMaxAsymmetryFactor(primaryValue: unknown, secondaryValue: unknown, defaultValue: unknown) {
    const ceiling = MARKET_ADAPTER.ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR_MAX;
    if (Number.isFinite(primaryValue)) return Math.min(ceiling, Number(primaryValue));
    if (Number.isFinite(secondaryValue)) return Math.min(ceiling, Number(secondaryValue));
    return Number.isFinite(defaultValue) ? Math.min(ceiling, Number(defaultValue)) : null;
}

/**
 * Base grid-range ratios relative to the center price. Shared by the metrics
 * (safe-asymmetry cap) and the bounds application math so both stay consistent:
 *   baseMinDiv = gp / minP  → UP-side   safe factor is baseMinDiv − 1
 *   baseMaxMult = maxP / gp → DOWN-side safe factor is baseMaxMult − 1
 */
function resolveBaseBounds(centerPrice: unknown, minPrice: unknown, maxPrice: unknown) {
    const gp = Number(centerPrice);
    const minP = Number(minPrice);
    const maxP = Number(maxPrice);
    if (!Number.isFinite(gp) || gp <= 0
            || !Number.isFinite(minP) || minP <= 0
            || !Number.isFinite(maxP) || maxP <= 0) {
        return null;
    }
    return { gp, baseMinDiv: gp / minP, baseMaxMult: maxP / gp };
}

function computeAsymmetricBoundsMetrics({
    centerPrice,
    minPrice,
    maxPrice,
    trend,
    slopeOffset,
    maxSlopeOffset,
    maxAsymmetryFactor,
}: AsymmetricMetricsInput) {
    const slope = Number(slopeOffset);
    const maxSlope = Number(maxSlopeOffset);
    const maxAsym = Number(maxAsymmetryFactor);

    if (!Number.isFinite(slope) || !Number.isFinite(maxSlope) || maxSlope <= 0
            || !Number.isFinite(maxAsym) || maxAsym <= 0
            || (trend !== 'UP' && trend !== 'DOWN')) {
        return {
            rawAsymmetryFactor: null,
            appliedAsymmetryFactor: null,
            maxAsymmetryFactor: Number.isFinite(maxAsym) ? maxAsym : null,
        };
    }

    const slopeAbs = Math.min(Math.abs(slope) / maxSlope, 1);
    const rawAsymmetryFactor = slopeAbs * maxAsym;

    const baseBounds = resolveBaseBounds(centerPrice, minPrice, maxPrice);
    if (!baseBounds) {
        return {
            rawAsymmetryFactor,
            appliedAsymmetryFactor: rawAsymmetryFactor,
            maxAsymmetryFactor: maxAsym,
        };
    }

    const { baseMinDiv, baseMaxMult } = baseBounds;
    // Log-symmetric tilt shifts the whole band by 1/(1+a) (down) or (1+a)
    // (up). The tightened bound stays at/above the fixed AMA center when
    // baseMaxMult ≥ 1+a (down) / baseMinDiv ≥ 1+a (up), i.e. a ≤ bound − 1.
    const maxSafeAsymmetryFactor = trend === 'DOWN'
        ? (baseMaxMult > 1 ? baseMaxMult - 1 : 0)
        : (baseMinDiv > 1 ? baseMinDiv - 1 : 0);

    return {
        rawAsymmetryFactor,
        appliedAsymmetryFactor: Math.min(rawAsymmetryFactor, maxSafeAsymmetryFactor),
        maxAsymmetryFactor: maxAsym,
    };
}

function applyAsymmetricBounds(params: AsymmetricMetricsInput) {
    const metrics = computeAsymmetricBoundsMetrics(params);
    const trend = params?.trend;

    let resolvedMinPrice = Number(params?.minPrice);
    let resolvedMaxPrice = Number(params?.maxPrice);

    if (Number.isFinite(metrics.appliedAsymmetryFactor)
            && (trend === 'UP' || trend === 'DOWN')) {
        const baseBounds = resolveBaseBounds(params?.centerPrice, params?.minPrice, params?.maxPrice);
        if (baseBounds) {
            const { gp, baseMinDiv, baseMaxMult } = baseBounds;
            const asymmetry = metrics.appliedAsymmetryFactor as number;

            // Reciprocal / log-symmetric tilt: scale BOTH bounds by the same
            // factor. Δlog = ±ln(1+a) exactly, so total log-width (and slot
            // count) is preserved and only the band's geometric center
            // translates toward the trend. The tightened side can never
            // reach the center (1/(1+a) > 0).
            const scale = trend === 'DOWN' ? 1 / (1 + asymmetry) : 1 + asymmetry;
            resolvedMinPrice = (gp / baseMinDiv) * scale;
            resolvedMaxPrice = (gp * baseMaxMult) * scale;
        }
    }

    return {
        ...metrics,
        resolvedMinPrice,
        resolvedMaxPrice,
    };
}

/**
 * Narrowing-side slot guard: range scaling tightens one bound toward the
 * center. Without a floor this can collapse that side into a near-center
 * sliver holding few or zero active orders. Guarantees at least
 * minScaleSlots price levels remain between the grid center and the
 * tightened bound (in multiples of incrementPercent). The widened side
 * still extends freely. Self-contained (no imports) so chart generators can
 * embed its exact source via fn.toString() instead of a hand copy.
 */
function applyNarrowingSideGuard(params: {
    centerPrice: unknown;
    minPrice: number | null | undefined;
    maxPrice: number | null | undefined;
    trend: unknown;
    incrementPercent: unknown;
    minScaleSlots: unknown;
}): { minPrice: number | null | undefined; maxPrice: number | null | undefined; held: 'min' | 'max' | null } {
    let resolvedMinPrice = params.minPrice;
    let resolvedMaxPrice = params.maxPrice;
    let held: 'min' | 'max' | null = null;
    const gridStartPrice = Number(params.centerPrice);
    const inc = Number(params.incrementPercent);
    const mss = Number.isFinite(Number(params.minScaleSlots)) ? Math.floor(Number(params.minScaleSlots)) : 0;
    if ((params.trend === 'UP' || params.trend === 'DOWN')
            && Number.isFinite(gridStartPrice) && gridStartPrice > 0
            && Number.isFinite(inc) && inc > 0 && mss > 0) {
        const stepMult = 1 + (inc / 100);
        if (params.trend === 'DOWN' && resolvedMaxPrice != null) {
            const keepAbove = gridStartPrice * Math.pow(stepMult, mss);
            if (resolvedMaxPrice < keepAbove) {
                resolvedMaxPrice = keepAbove;
                held = 'max';
            }
        } else if (params.trend === 'UP' && resolvedMinPrice != null) {
            const belowMin = gridStartPrice * Math.pow(1 - (inc / 100), mss);
            if (resolvedMinPrice > belowMin) {
                resolvedMinPrice = belowMin;
                held = 'min';
            }
        }
    }
    return { minPrice: resolvedMinPrice, maxPrice: resolvedMaxPrice, held };
}

export { resolveMaxAsymmetryFactor, computeAsymmetricBoundsMetrics, applyAsymmetricBounds, applyNarrowingSideGuard, resolveBaseBounds }

