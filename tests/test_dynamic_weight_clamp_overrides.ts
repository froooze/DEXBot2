'use strict';

const assert = require('assert');

const { MarketAdapterService } = require('../market_adapter/core/market_adapter_service');
const {
    deriveDynamicWeightOffsetClamp,
    deriveDynamicWeightSymOffsetClamp,
} = require('../market_adapter/core/config_normalizers');
const { MARKET_ADAPTER } = require('../modules/constants');

function testBondedClampBaseOverridesInvalidAndZero() {
    assert.strictEqual(deriveDynamicWeightOffsetClamp(1, 0.3, 1), 0.3);
    assert.strictEqual(deriveDynamicWeightOffsetClamp(2, 0.3, 1), 0.6);
    assert.strictEqual(deriveDynamicWeightOffsetClamp(1, 0.3, 0.4), 0.3);
    assert.strictEqual(deriveDynamicWeightOffsetClamp(2, 0.3, 0.4), 0.4);
    assert.strictEqual(deriveDynamicWeightOffsetClamp(1, 0.3, 0), 0, 'explicit max=0 clamps everything to zero');
    assert.strictEqual(deriveDynamicWeightOffsetClamp(2, 1, -1), 1, 'invalid max falls back rather than clamping to zero');
    assert.strictEqual(
        deriveDynamicWeightSymOffsetClamp(2, 1, Number.NaN),
        1,
        'non-finite symmetric max falls back to the configured maximum'
    );

    // Explicit zero disables; invalid values fall back instead of becoming zero.
    assert.strictEqual(deriveDynamicWeightOffsetClamp(1, 0, 1), 0);
    assert.strictEqual(deriveDynamicWeightSymOffsetClamp(1, 0, 1), 0);
    assert.strictEqual(
        deriveDynamicWeightOffsetClamp(1, -0.25, 1),
        MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP
    );
    assert.strictEqual(
        deriveDynamicWeightSymOffsetClamp(1, -0.25, 1),
        MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP
    );
    assert.strictEqual(
        deriveDynamicWeightOffsetClamp(1, Number.NaN, 1),
        MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP
    );
    assert.strictEqual(
        deriveDynamicWeightSymOffsetClamp(1, Number.NaN, 1),
        MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP
    );
}

function testServiceUsesMaxSlopeAndVolatilityBaseOverrides() {
    const service = new MarketAdapterService({});
    const bars = 100;
    const closes = Array.from({ length: bars }, () => 100);
    const amaValues = Array.from({ length: bars }, () => 100);
    const result = service._computeDynamicWeights({
        closes,
        amaValues,
        lookbackBars: 1,
        botAma: { erPeriod: 10, fastPeriod: 2, slowPeriod: 30 },
        weightVariance: 0,
        nowIso: '2026-01-01T00:00:00.000Z',
        cfg: {
            gain: 1,
            symGain: 1,
            maxSlopeOffset: 0.3,
            maxVolatilityOffset: 0.25,
        },
        bot: { weightDistribution: { sell: 0.5, buy: 0.5 } },
        atrPeriod: MARKET_ADAPTER.DYNAMIC_WEIGHT_ATR_PERIOD_DEFAULT,
    });

    assert.strictEqual(result.weights.meta.maxSlopeOffset, 0.3);
    assert.strictEqual(result.weights.meta.maxVolatilityOffset, 0.25);
}

function testServiceSanitizesInvalidClampsWithoutConfusingZero() {
    const service = new MarketAdapterService({});
    const bars = 100;
    const closes = Array.from({ length: bars }, () => 100);
    const amaValues = Array.from({ length: bars }, () => 100);
    const run = (maxSlopeOffset: unknown, maxVolatilityOffset: unknown) => service._computeDynamicWeights({
        closes,
        amaValues,
        lookbackBars: 1,
        botAma: { erPeriod: 10, fastPeriod: 2, slowPeriod: 30 },
        weightVariance: 0,
        nowIso: '2026-01-01T00:00:00.000Z',
        cfg: { gain: 1, symGain: 1, maxSlopeOffset, maxVolatilityOffset },
        bot: { weightDistribution: { sell: 0.5, buy: 0.5 } },
        atrPeriod: MARKET_ADAPTER.DYNAMIC_WEIGHT_ATR_PERIOD_DEFAULT,
    }).weights.meta;

    const invalid = run(-0.25, -0.25);
    assert.strictEqual(invalid.maxSlopeOffset, MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP);
    assert.strictEqual(invalid.maxVolatilityOffset, MARKET_ADAPTER.DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP);

    const zero = run(0, 0);
    assert.strictEqual(zero.maxSlopeOffset, 0, 'explicit zero disables rather than falling back');
    assert.strictEqual(zero.maxVolatilityOffset, 0, 'explicit zero disables rather than falling back');
}

function testTradingViewUsesResolvedGainBondedCap() {
    const { resolveGridResetSimConfig } = require('../analysis/tradingview/grid_reset_config');
    const sim = resolveGridResetSimConfig({
        botKey: 'clamp-override-test',
        bot: {
            name: 'clamp-override-test',
            gridPrice: 'ama',
            dynamicWeight: { asymGain: 2 },
        },
        ama: { erPeriod: 10, fastPeriod: 2, slowPeriod: 30 },
    });

    assert.strictEqual(
        sim.maxSlopeOffset,
        MARKET_ADAPTER.DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP * 2,
        'TV range tilt must receive the gain-bonded effective cap, not a constant base'
    );
}

function testOverrideMergePreservesEarlierValidBaseClamp() {
    const { __test } = require('../market_adapter/market_adapter');
    const apply = __test.applyMarketAdapterOverrides;
    const target = { maxSlopeOffset: 0.3, maxVolatilityOffset: 0.25 };

    // Invalid lower-priority values must not erase an earlier valid layer.
    for (const bad of ['', NaN, Infinity, -1, 'abc', '0.2']) {
        apply(target, { maxSlopeOffset: bad, maxVolatilityOffset: bad });
    }
    assert.strictEqual(target.maxSlopeOffset, 0.3, 'valid earlier maxSlopeOffset must survive invalid lower-priority overrides');
    assert.strictEqual(target.maxVolatilityOffset, 0.25, 'valid earlier maxVolatilityOffset must survive invalid lower-priority overrides');

    // null/undefined are absent values and must not erase either.
    apply(target, { maxSlopeOffset: null, maxVolatilityOffset: undefined });
    assert.strictEqual(target.maxSlopeOffset, 0.3);
    assert.strictEqual(target.maxVolatilityOffset, 0.25);

    // Explicit zero is meaningful and must override.
    apply(target, { maxSlopeOffset: 0, maxVolatilityOffset: 0 });
    assert.strictEqual(target.maxSlopeOffset, 0);
    assert.strictEqual(target.maxVolatilityOffset, 0);
}

testBondedClampBaseOverridesInvalidAndZero();
testServiceUsesMaxSlopeAndVolatilityBaseOverrides();
testServiceSanitizesInvalidClampsWithoutConfusingZero();
testTradingViewUsesResolvedGainBondedCap();
testOverrideMergePreservesEarlierValidBaseClamp();
console.log('dynamic weight clamp override tests passed');
