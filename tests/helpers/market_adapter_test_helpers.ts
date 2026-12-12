'use strict';

/**
 * TEST HELPERS for market_adapter
 *
 * Canonical import point for tests that need internal market-adapter helpers.
 * Keeps test dependencies centralized and explicit.
 *
 * Written with require() like the rest of the CJS test suite: this file
 * compiles under tsconfig.tests.json (CommonJS), while the production
 * modules it reaches into are ESM — Node's require(ESM) handles the
 * boundary, exactly as the test files' own require() calls do.
 */

const {
    writeCenterSnapshot,
    writeBotDynamicGrid,
    writeGridResetTrigger,
    sleepUntilAlignedBoundary,
    computeStartupDelayMs,
    evaluateStartupSleep,
} = require('../../market_adapter/market_adapter');

const {
    resolveAsset,
    resolveBotContext,
    resolveMarketSourceForBot,
} = require('../../market_adapter/utils/chain');

export { writeCenterSnapshot, writeBotDynamicGrid, writeGridResetTrigger, sleepUntilAlignedBoundary, computeStartupDelayMs, evaluateStartupSleep, resolveMarketSourceForBot, resolveAsset, resolveBotContext };
