#!/usr/bin/env node
'use strict';
/**
 * Usage:
 *   dexbot vol <bot|pool|AssetA/AssetB> [--month N] [--chart <path>] [--feed|--pool|--book]
 *
 * Thin entry for the shared chart-command pipeline in scripts/chart_command.ts
 * (identical fetch/target logic as `dexbot tv` and `dexbot dw`). This command
 * renders through analysis/analyze_volatility.js — the ATR volatility research
 * HTML for the symmetric weight shift applied by the dynamic-weight adapter.
 * Output: analysis/charts/vol_<bot|pool_<id>|<a>_<b>>_1h_<N>m.html
 *
 * Research knobs (--threshold, --atr-period, --exp, --scale-x, --clamp)
 * intentionally stay on the analyzer itself — call it directly for sweeps:
 *   node dist/analysis/analyze_volatility.js --file <candles.json> --exp 0.8
 *
 * Advanced/weight-tuning command — see analysis/README.md,
 * market_adapter/README.md and analysis/trend_detection/DYNAMIC_WEIGHT_RESEARCH.md.
 */

import { pathToFileURL } from 'node:url';
import { getErrorMessage } from '../modules/utils/errors.js';
import { run } from './chart_command.js';

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
    run('vol').catch((err: unknown) => {
        console.error(`[vol] Error: ${getErrorMessage(err)}`);
        process.exit(1);
    });
}
