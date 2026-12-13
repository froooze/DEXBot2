'use strict';

import { MARKET_ADAPTER } from '../../modules/constants.js';


function normalizeAtrPeriod(period: unknown, defaultValue = MARKET_ADAPTER.DYNAMIC_WEIGHT_ATR_PERIOD_DEFAULT) {
    // Treat null/undefined/empty as "not provided" BEFORE Number() coercion:
    // Number(null) === 0 would otherwise turn explicit JSON null into a
    // fallback hit instead of using the default.
    if (period == null || period === '') return defaultValue;
    const value = Number(period);
    if (!Number.isFinite(value) || value <= 0) return defaultValue;

    const rounded = Math.round(value);
    return Math.max(MARKET_ADAPTER.DYNAMIC_WEIGHT_ATR_PERIOD_MIN, Math.min(MARKET_ADAPTER.DYNAMIC_WEIGHT_ATR_PERIOD_MAX, rounded));
}

/**
 * Coerce to a finite, non-negative number, else `defaultValue`. `null`,
 * `undefined` and `''` are treated as "not provided" before `Number()`
 * coercion so explicit JSON null does not become 0. Zero is allowed (it
 * explicitly disables the volatility shift).
 */
function normalizeNonNegative(value: unknown, defaultValue: number) {
    if (value == null || value === '') return defaultValue;
    const numeric = Number(value);
    return Number.isFinite(numeric) && numeric >= 0 ? numeric : defaultValue;
}

function normalizeMaxVolatilityOffset(value: unknown, defaultValue = MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP) {
    return normalizeNonNegative(value, defaultValue);
}

function normalizeVolatilityThreshold(value: unknown, defaultValue = MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_THRESHOLD) {
    return normalizeNonNegative(value, defaultValue);
}

function normalizeBounded(value: unknown, defaultValue: number, min: number, max: number) {
    if (value == null || value === '') return defaultValue;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return defaultValue;
    return Math.max(min, Math.min(max, numeric));
}

function deriveBondedClamp(gain: number, base: unknown, max: unknown, fallbackBase: number, fallbackMax: number) {
    // Preserve the meaningful distinction between an explicit zero (disable /
    // clamp to nothing) and an invalid value (fall back).
    const b = typeof base === 'number' && Number.isFinite(base) && base >= 0 ? base : fallbackBase;
    const m = typeof max === 'number' && Number.isFinite(max) && max >= 0 ? max : fallbackMax;
    return Math.max(0, Math.min(m, b * gain));
}

/**
 * AMA-slope EMA alpha. 1 = off; finite positive values are clamped to
 * [2/97, 1] (2/97 = 96-bar variance-equivalent). Null, empty, non-finite
 * and non-positive values fall back to the centralized default. Kept here so
 * config, applied value and reported payload agree.
 */
function normalizeAmaSlopeEmaAlpha(value: unknown, defaultValue = MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA) {
    if (value == null || value === '') return defaultValue;
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) return defaultValue;
    return Math.max(
        MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA_MIN,
        Math.min(MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA_MAX, numeric)
    );
}

/**
 * Dynamic-weight gain (scale). 0 disables the dynamic-weight offset; 1.25 is the
 * default (MARKET_ADAPTER.DYNAMIC_WEIGHT_GAIN); 2 is the maximum (maps to the maximum offset cap). Null,
 * empty and non-finite values fall back to the centralized default.
 */
function normalizeDynamicWeightGain(value: unknown, defaultValue = MARKET_ADAPTER.DYNAMIC_WEIGHT_GAIN) {
    return normalizeBounded(value, defaultValue, MARKET_ADAPTER.DYNAMIC_WEIGHT_GAIN_MIN, MARKET_ADAPTER.DYNAMIC_WEIGHT_GAIN_MAX);
}

/**
 * Effective asymmetric offset cap bonded to gain (scale). gain=1 -> base cap
 * (0.5), gain=2 -> max cap (1.0), gain=0 -> 0 (disabled). Centralized so the
 * live service, chart generator and any UI stay consistent.
 */
function deriveDynamicWeightOffsetClamp(
    gain: unknown,
    base: unknown = MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP,
    max: unknown = MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP_MAX,
) {
    return deriveBondedClamp(
        normalizeDynamicWeightGain(gain),
        base,
        max,
        MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP,
        MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP_MAX,
    );
}

/**
 * Dynamic-weight symmetric/volatility gain (scale). Same range semantics as
 * asymmetric gain: 0 disables volatility shift, 1 = base cap (0.5), 2 = max (1.0).
 */
function normalizeDynamicWeightSymGain(value: unknown, defaultValue = MARKET_ADAPTER.DYNAMIC_WEIGHT_SYM_GAIN) {
    return normalizeBounded(value, defaultValue, MARKET_ADAPTER.DYNAMIC_WEIGHT_SYM_GAIN_MIN, MARKET_ADAPTER.DYNAMIC_WEIGHT_SYM_GAIN_MAX);
}

/**
 * Effective symmetric (volatility) shift cap bonded to symGain.
 * symGain=1 -> base cap (0.5), symGain=2 -> max cap (1.0), symGain=0 -> 0.
 */
function deriveDynamicWeightSymOffsetClamp(
    gain: unknown,
    base: unknown = MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP,
    max: unknown = MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP_MAX,
) {
    return deriveBondedClamp(
        normalizeDynamicWeightSymGain(gain),
        base,
        max,
        MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP,
        MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP_MAX,
    );
}

export { normalizeAtrPeriod, normalizeMaxVolatilityOffset, normalizeVolatilityThreshold, normalizeAmaSlopeEmaAlpha, normalizeDynamicWeightGain, deriveDynamicWeightOffsetClamp, normalizeDynamicWeightSymGain, deriveDynamicWeightSymOffsetClamp }

