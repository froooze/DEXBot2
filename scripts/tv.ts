#!/usr/bin/env node
'use strict';
/**
 * Usage:
 *   dexbot tv <bot|pool|AssetA/AssetB> [--month N] [--chart <path>] [--feed|--pool|--book]
 *   dexbot tv <bot|pool|AssetA/AssetB> [...] --serve [port]
 *     → local live-refresh server (127.0.0.1): in-chart Refresh button re-runs
 *       this command to regenerate the HTML, then reloads the tab. [--port N]
 *
 * Thin entry for the shared chart-command pipeline in scripts/chart_command.ts
 * (identical fetch/target logic as `dexbot dw`). This command renders through
 * the TradingView exporter (analysis/tradingview/analyze_tradingview.js):
 * 1h candles, N months of history (default 3), bot charts pick up the AMA +
 * order overlay from profiles/orders/<botKey>.json automatically. Pool/pair
 * charts auto-attach the largest-funded bot trading that pair.
 *
 * Target resolution (default: pool-first, orderbook fallback when no pool):
 *   - bot name/key from profiles/bots.json
 *   - pool id (e.g. 133 or 1.19.133, always LP pool candles)
 *   - AssetA/AssetB symbols; MPA pairs (e.g. BTS/HONEST.USD) can opt into
 *     the on-chain price-feed history with --feed.
 */

import { pathToFileURL } from 'node:url';
import { getErrorMessage } from '../modules/utils/errors.js';
import { run } from './chart_command.js';
import { extractServe } from './tv_serve.js';

const invoked = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invoked) {
    main(process.argv.slice(2)).catch((err: unknown) => {
        console.error(`[tv] Error: ${getErrorMessage(err)}`);
        process.exit(1);
    });
}

async function main(argv: string[]): Promise<void> {
    const serve = extractServe(argv);
    const wantsHelp = serve.rest.some((a) => a === '-h' || a === '--help');
    if (!serve.enabled && serve.portSpecified && !wantsHelp) {
        console.warn('[tv] Warning: --port has no effect without --serve; ignoring it.');
    }
    if (serve.enabled && !wantsHelp) {
        // Local live-refresh server; strips --serve/--port before re-running.
        const { runServe } = await import('./tv_serve.js');
        await runServe(serve.rest, serve.port);
        return;
    }
    // Serve-only flags are removed; the rest is forwarded verbatim.
    await run('tv', serve.rest);
}
