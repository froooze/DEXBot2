'use strict';

/**
 * Symmetric volatility shift — canonical implementation shared by the AMA slope
 * model, the volatility research tool, and the browser-embedded chart scripts.
 *
 * Signal path (mirrors the live adapter):
 *   rawDelta            = -weightVariance^exponent * scaleX * gain
 *   clampedRawDelta     = clamp(rawDelta, -clampValue, 0)
 *   symmetricDelta      = |clampedRawDelta| < threshold ? 0 : clampedRawDelta
 *   effectiveWeight     = clamp(baselineWeight + symmetricDelta, minWeight, maxWeight)
 *
 * Self-contained on purpose so the chart generators can inject this exact source
 * into generated HTML — do not add imports referenced from the function body.
 */

interface VolatilityShiftOpts {
    exponent?: number;
    scaleX?: number;
    threshold?: number;
    clampValue?: number;
    minWeight?: number;
    maxWeight?: number;
    baselineWeight?: number;
    gain?: number;
    [key: string]: unknown;
}

function computeVolatilityShift(weightVariance: number, opts: VolatilityShiftOpts = {}) {
    const {
        exponent = 1.25,
        scaleX = 40.0,
        threshold = 0.15,
        clampValue = 0.5,
        minWeight = -1,
        maxWeight = 2,
        baselineWeight = 0.5,
        gain = 1.0,
    } = opts;

    const safeVariance = Number.isFinite(weightVariance) && weightVariance > 0 ? weightVariance : 0;
    const safeExponent = Number.isFinite(exponent) && exponent >= 0 ? exponent : 1.25;
    const safeScaleX = Number.isFinite(scaleX) && scaleX >= 0 ? scaleX : 40.0;
    const safeThreshold = Number.isFinite(threshold) && threshold >= 0 ? threshold : 0.15;
    const safeClamp = Number.isFinite(clampValue) && clampValue >= 0 ? clampValue : 0.5;
    const safeGain = Number.isFinite(gain) && gain >= 0 ? gain : 1.0;
    // Effective ranges (mirrors MARKET_ADAPTER.DYNAMIC_WEIGHT_VOLATILITY_*_MIN/MAX
    // in modules/constants.ts; the live service normalizes to these same bounds
    // at its config read point, so this is a safety net for direct callers).
    const effectiveExponent = Math.max(1.0, Math.min(1.5, safeExponent));
    const effectiveScaleX = Math.max(10.0, Math.min(200.0, safeScaleX));

    const rawDelta = -Math.pow(safeVariance, effectiveExponent) * effectiveScaleX * safeGain;
    const clampedRawDelta = Math.max(safeClamp * -1, Math.min(0, rawDelta));
    const symmetricDelta = Math.abs(clampedRawDelta) < safeThreshold ? 0 : clampedRawDelta;
    const effectiveWeight = Math.max(minWeight, Math.min(maxWeight, baselineWeight + symmetricDelta));

    return {
        rawSymmetricDelta: clampedRawDelta,
        symmetricDelta,
        effectiveWeight,
        sellW: effectiveWeight,
        buyW: effectiveWeight,
    };
}

export { computeVolatilityShift }
