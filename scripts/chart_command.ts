#!/usr/bin/env node
'use strict';
/**
 * Shared one-step chart-command pipeline behind `dexbot tv`, `dexbot dw` and
 * `dexbot vol`. All three entries (scripts/tv.ts, scripts/dw.ts, scripts/vol.ts)
 * are thin wrappers around run(cmd).
 *
 * Usage:
 *   dexbot tv <bot|pool|AssetA/AssetB> [--month N] [--chart <path>] [--feed|--pool|--book]
 *   dexbot dw <bot|pool|AssetA/AssetB> [--month N] [--chart <path>] [--feed|--pool|--book]
 *   dexbot vol <bot|pool|AssetA/AssetB> [--month N] [--chart <path>] [--feed|--pool|--book]
 *
 * The pipeline owns everything up to the rendered HTML:
 *   1. parse target/flags (parseArgs),
 *   2. resolve the target → assets (bot name/key, pool id, AssetA/AssetB),
 *   3. route the candle source (auto: pool-first with orderbook fallback;
 *      --feed/--pool/--book override; MPA + prediction-market guards),
 *   4. fetch 1h candles in cached 1-month chunks (the SAME cache files every
 *      other consumer of these fetchers uses — reruns query only what is missing),
 *   5. write the candles to a temp JSON file,
 *   6. spawn the renderer registered in RENDERERS[cmd].
 *
 * Steps 1–5 are identical for every command. The only per-command differences
 * live in the RENDERERS table: exporter binary, title kind label, usage blurb,
 * plus the cmd-derived file prefix (tv_ / dw_ / vol_) and log prefix
 * ([tv] / [dw] / [vol]).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { BotEntry } from '../modules/bot_settings.js';

interface AssetMeta {
    id?: string;
    precision?: number;
    symbol?: string;
    [key: string]: unknown;
}

interface ChainClientLike {
    BitShares?: { db?: Record<string, (...args: unknown[]) => Promise<unknown>> };
}

interface MpaBackingCtx {
    [key: string]: unknown;
    mpa: AssetMeta;
    backing: AssetMeta;
    isPredictionMarket: boolean;
    feedPublicationTime: string | null;
}

interface FeedCtx {
    [key: string]: unknown;
    kind: string;
    legs: MpaBackingCtx[];
}
import { PATHS } from '../modules/paths.js';
import { poolAssetIds, resolvePoolRef } from '../modules/liquidity_pool_ref.js';
import { resolveAsset, findPoolByAssets } from '../market_adapter/utils/chain.js';
import { normalizeAssetSymbol, splitPairTarget } from '../modules/utils/asset_symbols.js';
import { fetchCandlesSequentially, outputPath } from '../market_adapter/inputs/fetch_lp_data.js';
import { fetchMarketCandlesSequentially } from '../market_adapter/inputs/fetch_book_data.js';
import { fetchFeedCandlesSequentially } from '../market_adapter/inputs/kibana_feed_source.js';
import { fetchCrossPoolCandlesForPair } from '../market_adapter/inputs/cross_pool_candles.js';
import type { CrossRoute } from '../market_adapter/inputs/cross_pool_candles.js';
import { muteChainLogs } from '../modules/utils/chain_logs.js';
import { sanitizeKey } from '../modules/utils/sanitize_key.js';
import { servePortFromEnv } from './tv_serve.js';
import { slugPart, parseChainTimeToMs } from '../market_adapter/interval_utils.js';
import { monthsToHours } from '../modules/utils/time_range.js';
import { botDeployedFundsInChartB, findBotByTarget, findBotsTradingPair, isPoolIdTarget, isPoolTarget, knownTargetsHint, pickLargestFundedBot } from './chart_targets.js';
import { runAnalysisScript } from './analysis_runner.js';
import { CLI_TAGS, clearProgressLine, progressLine, savedLine } from '../modules/cli_progress.js';
import { toFileUrl } from '../analysis/chart_utils.js';

const INTERVAL_SECONDS = 3600;
const DEFAULT_MONTHS = 3;
// Explicit --feed warns when the settlement feed is older than this
// (a stale feed draws a flat/misleading chart). Default: 7 days.
const FEED_STALE_WARN_AGE_MS = 7 * 24 * 3600 * 1000;
const CHUNK_MONTHS = 1;

/**
 * Chart command identity: 'tv' → TradingView exporter, 'dw' → dynamic-weight
 * research chart, 'vol' → ATR volatility (symmetric shift) research chart.
 */
type ChartCmd = 'tv' | 'dw' | 'vol';

/** The only part of the pipeline that differs between commands. */
interface ChartRenderer {
    /** Analyzer entry point, relative to analysis/ (compiled .js). */
    analyzerRel: string[];
    /** Label used in existence/exit error messages. */
    exporterName: string;
    /** Suffix in the chart title: `<bot> · <label> · 1h · <titleLabel>`. */
    titleLabel: string;
    /** Lines printed directly under the `Usage:` line. */
    usageBlurb: string[];
}

const RENDERERS: Record<ChartCmd, ChartRenderer> = {
    tv: {
        analyzerRel: ['tradingview', 'analyze_tradingview.js'],
        exporterName: 'TradingView exporter',
        titleLabel: 'TradingView',
        usageBlurb: [
            'One-step TradingView-style 1h chart; bot charts also get the AMA + order overlay.',
        ],
    },
    dw: {
        analyzerRel: ['analyze_dynamic_weight.js'],
        exporterName: 'Dynamic weight chart generator',
        titleLabel: 'Dynamic Weight',
        usageBlurb: [
            'One-step dynamic-weight research chart (AMA slope + Kalman, Hurst/PE regime gate).',
            'A bot target feeds its resolved AMA config; research knobs (--alpha, --gain, --dw,',
            '--lb) stay on analysis/analyze_dynamic_weight.js.',
        ],
    },
    vol: {
        analyzerRel: ['analyze_volatility.js'],
        exporterName: 'Volatility chart generator',
        titleLabel: 'Volatility',
        usageBlurb: [
            'One-step volatility research chart: ATR-driven symmetric weight shift for dynamic weight.',
            'A bot target feeds its resolved AMA config; research knobs (--threshold, --atr-period,',
            '--exp, --scale-x, --clamp) stay on analysis/analyze_volatility.js.',
        ],
    },
};

function printUsage(cmd: ChartCmd = 'tv'): void {
    console.log(`Usage: dexbot ${cmd} <bot|pool|AssetA/AssetB> [--month N] [--chart <path>] [--feed|--pool|--book]`);
    for (const line of RENDERERS[cmd].usageBlurb) console.log(line);
    console.log('');
    console.log('  <bot>          Bot name or key from profiles/bots.json');
    console.log('  <pool>         Pool id (133 or 1.19.133) or its pool token (LP share-asset symbol); always pool candles');
    console.log('  AssetA/AssetB  Pair symbols, e.g. TOKENA/TOKENB (pool-first, orderbook fallback)');
    console.log('                 Case-insensitive: assetA/assetB is uppercased before it reaches the chain');
    console.log('                 MPA pairs (e.g. BTS/HONEST.USD) can chart price-feed history via --feed');
    console.log('');
    console.log('Options:');
    console.log(`  --month N        Months of 1h history (default ${DEFAULT_MONTHS})`);
    console.log('  --months N       Alias for --month');
    console.log('  --chart <path>   Override auto output path');
    console.log('  --feed           Price-feed candles (MPA pairs; BTS/MPA or MPA/MPA cross)');
    console.log('  --pool           Force LP pool candles (errors when the pair has no pool)');
    console.log('  --book           Force order-book fill candles (--orderbook is an alias)');
    console.log('  Note: pool/pair charts auto-attach the largest-funded bot trading the pair (tv only); chart a bot directly for a specific one.');
    if (cmd === 'tv') {
        console.log('  --serve [port]   (tv only) Local live-refresh server on 127.0.0.1: the in-chart Refresh button');
        console.log('                   re-runs this command to regenerate the HTML, then reloads the tab (default port 4173).');
        console.log('  --port N         (tv only, with --serve) Port override.');
    }
}
async function resolveMpaBacking(mpaSymbol: string, bitsharesClient: ChainClientLike): Promise<MpaBackingCtx | null> {
    const db = bitsharesClient.BitShares?.db;
    if (!db || typeof db.lookup_asset_symbols !== 'function') return null;
    // Canonical UPPERCASE symbol for the chain call and for every message
    // below, so a lowercase assetA/assetB pair is reported UPPERCASE.
    mpaSymbol = normalizeAssetSymbol(mpaSymbol);
    let mpa: AssetMeta | null = null;
    try {
        const found = await db.lookup_asset_symbols([mpaSymbol]) as AssetMeta[] | null;
        mpa = found?.[0] || null;
    } catch (_) {
        return null;
    }
    if (!mpa?.id || !mpa.bitasset_data_id) return null;
    try {
        const objs = await db.get_objects([mpa.bitasset_data_id]) as AssetMeta[] | AssetMeta | null;
        const bitasset = (Array.isArray(objs) ? objs[0] : objs) as { options?: { short_backing_asset?: unknown; is_prediction_market?: unknown }; current_feed_publication_time?: unknown } | null | undefined;
        const backingId = String(bitasset?.options?.short_backing_asset || '');
        if (!backingId) return null;
        const metas = typeof db.get_assets === 'function' ? await db.get_assets([backingId]) : null;
        const list = (Array.isArray(metas) ? metas.flat(Infinity) : []) as AssetMeta[];
        const backing = list.find((a) => String(a?.id) === backingId) || null;
        if (!backing?.id || !Number.isFinite(Number(backing.precision))) return null;
        return {
            mpa: { id: String(mpa.id), precision: Number(mpa.precision), symbol: mpaSymbol },
            backing: { id: String(backing.id), precision: Number(backing.precision), symbol: String(backing.symbol || backingId) },
            isPredictionMarket: bitasset?.options?.is_prediction_market === true,
            feedPublicationTime: typeof bitasset?.current_feed_publication_time === 'string' ? bitasset.current_feed_publication_time : null,
        };
    } catch (_) {
        return null;
    }
}

async function pickFeedContext(symA: string, symB: string, source: string, bitsharesClient: ChainClientLike): Promise<FeedCtx | null> {
    // Feed candles are strictly opt-in (--feed). All other modes chart
    // tradeable market candles (pool-first, orderbook fallback) without
    // touching the chain for MPA detection.
    if (source !== 'feed') return null;
    const ctxA = await resolveMpaBacking(symA, bitsharesClient);
    const ctxB = await resolveMpaBacking(symB, bitsharesClient);
    const legs = [ctxA, ctxB].filter(Boolean) as MpaBackingCtx[];
    if (legs.length === 0) throw new Error(`--feed requires an MPA pair, got ${symA}/${symB}`);
    // Prediction markets are bitassets too, but their "feed" is a binary
    // settlement outcome, not a price series — never chart it as one.
    for (const leg of legs) {
        if (leg.isPredictionMarket) throw new Error(`--feed cannot chart ${leg.mpa.symbol}: prediction-market feeds are settlement outcomes, not prices`);
    }
    if (legs.length === 2) {
        if (String(legs[0].backing.id) !== String(legs[1].backing.id)) {
            throw new Error(`--feed cannot cross ${legs[0].mpa.symbol}/${legs[1].mpa.symbol}: different backing assets (${legs[0].backing.symbol} vs ${legs[1].backing.symbol})`);
        }
        return { kind: 'cross', legs };
    }
    return { kind: 'single', legs };
}

function feedAgeMs(ctx: { feedPublicationTime: string | null }, nowMs: number = Date.now()): number | null {
    if (!ctx?.feedPublicationTime) return null;
    const ts = parseChainTimeToMs(ctx.feedPublicationTime);
    if (!Number.isFinite(ts)) return null;
    return nowMs - ts;
}

function feedName(feedCtx: FeedCtx): string {
    if (feedCtx.kind === 'cross') return `${feedCtx.legs[0].mpa.symbol}/${feedCtx.legs[1].mpa.symbol}`;
    return String(feedCtx.legs[0].mpa.symbol ?? '');
}

async function activateFeedIfCovered(symA: string, symB: string, assetA: AssetMeta, assetB: AssetMeta, source: string, bitsharesClient: ChainClientLike, label = 'tv'): Promise<FeedCtx | null> {
    const ctx = await pickFeedContext(symA, symB, source, bitsharesClient);
    if (!ctx) return null;
    const ids = [String(assetA?.id || ''), String(assetB?.id || '')];
    if (ctx.kind === 'cross') {
        const covered = ids.includes(String(ctx.legs[0].mpa.id)) && ids.includes(String(ctx.legs[1].mpa.id));
        if (!covered) {
            throw new Error(`--feed cannot price ${assetA?.symbol || ''}/${assetB?.symbol || ''}: the cross feed covers ${feedName(ctx)} only`);
        }
    } else if (!ids.includes(String(ctx.legs[0].mpa.id)) || !ids.includes(String(ctx.legs[0].backing.id))) {
        throw new Error(`--feed cannot price ${assetA?.symbol || ''}/${assetB?.symbol || ''}: the ${ctx.legs[0].mpa.symbol} feed covers ${ctx.legs[0].backing.symbol}/${ctx.legs[0].mpa.symbol} only`);
    }
    // A stale settlement price draws a flat/misleading chart. Explicit
    // --feed still charts it on request, but says so out loud.
    // For a cross, the stalest leg gates the warning.
    const ages = ctx.legs.map((leg) => feedAgeMs(leg));
    const known: number[] = ages.filter((a): a is number => a != null);
    const worst = known.length === ages.length && known.length > 0 ? Math.max(...known) : null;
    if (worst == null || worst > FEED_STALE_WARN_AGE_MS) {
        const ageLabel = worst == null ? 'unknown age' : `${Math.round(worst / 86400000)}d old`;
        console.warn(`[${label}] Warning: ${feedName(ctx)} feed is stale (${ageLabel}); charting it anyway by explicit request`);
    }
    return ctx;
}

function parseArgs(argv: string[], cmd: ChartCmd = 'tv'): { target: string | null; months: number; chart: string | null; source: string; help: boolean } {
    let target: string | null = null;
    let months = DEFAULT_MONTHS;
    let chart: string | null = null;
    let source = 'auto';
    let help = false;
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '-h' || arg === '--help') help = true;
        else if (arg === '--month' || arg === '--months') {
            const raw = argv[++i];
            const n = Number(raw);
            if (!Number.isFinite(n) || n <= 0) throw new Error(`--month: invalid value "${raw}" (expected positive months, e.g. --month 6)`);
            months = n;
        } else if (arg.startsWith('--month=') || arg.startsWith('--months=')) {
            // `--month` is the canonical spelling; `--months` is a pure alias
            // (same value, same error label).
            const n = Number(arg.split('=')[1]);
            if (!Number.isFinite(n) || n <= 0) throw new Error(`--month: invalid value "${arg}" (expected positive months, e.g. --month 6)`);
            months = n;
        } else if (arg === '--chart') {
            chart = String(argv[++i] || '');
            if (!chart) throw new Error('--chart: missing path');
        } else if (arg.startsWith('--chart=')) {
            chart = arg.split('=').slice(1).join('=');
            if (!chart) throw new Error('--chart: missing path');
        } else if (arg === '--feed' || arg === '--pool' || arg === '--book' || arg === '--orderbook') {
            const picked = arg === '--feed' ? 'feed' : arg === '--pool' ? 'pool' : 'book';
            if (source !== 'auto' && source !== picked) throw new Error(`Conflicting source flags: --${source} with ${arg} (use only one of --feed, --pool, --book)`);
            source = picked;
        } else if (arg.startsWith('--')) {
            throw new Error(`Unknown flag "${arg}". Usage: dexbot ${cmd} <bot|pool|AssetA/AssetB> [--month N]`);
        } else if (!target) {
            target = arg;
        } else {
            throw new Error(`Unexpected argument "${arg}". Only one target is supported. Usage: dexbot ${cmd} <bot|pool|AssetA/AssetB> [--month N]`);
        }
    }
    return { target, months, chart, source, help };
}

function monthsLabel(months: number): string {
    return Number.isInteger(months) ? `${months}m` : `${String(months).replace('.', 'p')}m`;
}

async function resolvePoolAssets(poolRef: string, bitsharesClient: ChainClientLike): Promise<{ assetA: AssetMeta; assetB: AssetMeta; poolId: string }> {
    const db = bitsharesClient.BitShares?.db;
    if (!db) throw new Error('BitShares client has no database API');

    // `poolRef` is a pool id (133 / 1.19.133) or a pool token (LP share-asset
    // symbol); modules/liquidity_pool_ref owns both spellings so `tv`, `dw`,
    // `vol` and `liq` cannot drift on which pools they accept.
    const pool = await resolvePoolRef((method, args) => {
        const call = db[method];
        if (typeof call !== 'function') throw new Error(`Chain API '${method}' is not available on this node`);
        return call(...(args ?? [])) as Promise<unknown>;
    }, poolRef);
    const poolId = String(pool.id);

    const [idA, idB] = poolAssetIds(pool);
    if (idA && idB && typeof db.get_assets === 'function') {
        const assets = await db.get_assets([String(idA), String(idB)]).catch(() => null);
        // Tolerate both [..] and [[..]] result shapes.
        const list = (Array.isArray(assets) ? assets.flat(Infinity) : []) as AssetMeta[];
        const metaA = list.find((a) => String(a?.id) === String(idA));
        const metaB = list.find((a) => String(a?.id) === String(idB));
        if (metaA && metaB) {
            return {
                assetA: { id: String(metaA.id), precision: Number(metaA.precision), symbol: String(metaA.symbol || idA) },
                assetB: { id: String(metaB.id), precision: Number(metaB.precision), symbol: String(metaB.symbol || idB) },
                poolId,
            };
        }
    }

    // Fallback: Kibana discovery (what went into the pool) + chain precision lookup.
    const { discoverPoolAssets } = await import('../market_adapter/inputs/kibana_source.js');
    const ids = await discoverPoolAssets(poolId, {});
    if (!Array.isArray(ids) || ids.length !== 2) {
        throw new Error(`Pool ${poolId}: expected exactly 2 assets, discovered [${(ids || []).join(', ')}]. Pass AssetA/AssetB instead.`);
    }
    const [fallbackA, fallbackB] = ids.map(String);
    if (typeof db.get_assets !== 'function') throw new Error(`Pool ${poolId}: chain asset lookup unavailable`);
    const assets = await db.get_assets([fallbackA, fallbackB]) as AssetMeta[] | null;
    const metaA = (assets || []).find((a) => String(a?.id) === fallbackA);
    const metaB = (assets || []).find((a) => String(a?.id) === fallbackB);
    if (!metaA || !metaB || !Number.isFinite(Number(metaA.precision)) || !Number.isFinite(Number(metaB.precision))) {
        throw new Error(`Pool ${poolId}: failed to resolve asset metadata for ${fallbackA}/${fallbackB}`);
    }
    return {
        assetA: { id: fallbackA, precision: Number(metaA.precision), symbol: String(metaA.symbol || fallbackA) },
        assetB: { id: fallbackB, precision: Number(metaB.precision), symbol: String(metaB.symbol || fallbackB) },
        poolId,
    };
}

async function run(cmd: ChartCmd, argv: string[] = process.argv.slice(2)): Promise<void> {
    // `tv` runs quiet: no full-format progress lines, only a transient fetching
    // indicator on a TTY, one short progress line per completed fetch window,
    // and the final clickable chart link (dw/vol stay verbose). Under
    // `tv --serve` the window progress still shows (including on refresh),
    // but the final chart link is suppressed — the server prints the file +
    // localhost links once at startup instead of duplicating the file link.
    const quiet = cmd === 'tv';
    const shortWindows = quiet;
    // Mute chain connection chatter first — shared helper, console.error untouched.
    muteChainLogs();
    const { target, months, chart, source, help } = parseArgs(argv, cmd);
    if (help || !target) {
        printUsage(cmd);
        if (!target && !help) process.exit(1);
        process.exit(0);
    }

    const lookbackHours = monthsToHours(months);
    const bucketMs = INTERVAL_SECONDS * 1000;
    const endMs = Math.floor(Date.now() / bucketMs) * bucketMs;
    const startMs = endMs - lookbackHours * 3600 * 1000;
    const timeRange = { gte: new Date(startMs).toISOString(), lte: new Date(endMs).toISOString() };

    // Classify the target locally first so a malformed pair fails fast without
    // waiting for a chain connection. A bot is matched by name/key, a pair by
    // its `/`; everything else is a pool reference (id or pool token), which is
    // resolved on chain with a clear error when it is neither.
    const botHit = findBotByTarget(target as string);
    const pairTarget = !botHit && (target as string).includes('/');
    const poolTarget = !botHit && !pairTarget && isPoolTarget(target as string);
    // A pair target may be typed in any case ("assetb/asseta"); the legs are
    // canonicalized here so the chain call, the cache keys, the chart title and
    // the exported HTML all speak the same UPPERCASE symbols.
    const pairParts = pairTarget ? splitPairTarget(target) : [];
    if (!botHit && !pairTarget && !poolTarget) {
        throw new Error(`Unknown target "${target}". ${knownTargetsHint(true)}`);
    }
    if (pairTarget && pairParts.length !== 2) throw new Error(`Invalid pair "${target}". Use AssetA/AssetB, e.g. TOKENA/TOKENB (case is normalized to uppercase)`);

    const bitsharesClient = await import('../modules/bitshares_client.js');
    const { waitForConnected } = bitsharesClient;
    await waitForConnected();

    let tmpFile: string | null = null;
    try {
        let assetA: AssetMeta = {};
        let assetB: AssetMeta = {};
        let poolId: string | null = null;
        let feedCtx: FeedCtx | null = null;
        let crossCtx: CrossRoute | null = null;
        let sourceLabel = '';
        let botKey: string | null = null;
        let botMeta: BotEntry | null = null;
        if (botHit) {
            botKey = botHit.botKey;
            botMeta = botHit.meta;
            const symA = normalizeAssetSymbol(botMeta.assetA);
            const symB = normalizeAssetSymbol(botMeta.assetB);
            if (!symA || !symB) throw new Error(`Bot '${target}' has no assetA/assetB pair in profiles/bots.json`);
            const [metaA, metaB] = await Promise.all([resolveAsset(symA, bitsharesClient), resolveAsset(symB, bitsharesClient)]);
            assetA = { id: metaA.id, precision: metaA.precision, symbol: symA };
            assetB = { id: metaB.id, precision: metaB.precision, symbol: symB };
            feedCtx = await activateFeedIfCovered(symA, symB, assetA, assetB, source, bitsharesClient, cmd);
            if (feedCtx) {
                sourceLabel = `feed ${feedName(feedCtx)}`;
            } else if (source === 'book') {
                sourceLabel = 'orderbook';
            } else {
                try {
                    poolId = (await findPoolByAssets(String(assetA.id), String(assetB.id), { bitsharesClient, sortBy: 'assetABalance' })).id ?? null;
                } catch (_) {
                    poolId = null;
                }
                sourceLabel = poolId ? `pool ${poolId}` : 'orderbook';
            }
        } else if (poolTarget) {
            const resolved = await resolvePoolAssets(target as string, bitsharesClient);
            poolId = resolved.poolId;
            assetA = resolved.assetA;
            assetB = resolved.assetB;
            sourceLabel = `pool ${poolId}`;
        } else {
            const [metaA, metaB] = await Promise.all([resolveAsset(pairParts[0], bitsharesClient), resolveAsset(pairParts[1], bitsharesClient)]);
            assetA = { id: metaA.id, precision: metaA.precision, symbol: pairParts[0] };
            assetB = { id: metaB.id, precision: metaB.precision, symbol: pairParts[1] };
            feedCtx = await activateFeedIfCovered(pairParts[0], pairParts[1], assetA, assetB, source, bitsharesClient, cmd);
            if (feedCtx) {
                sourceLabel = `feed ${feedName(feedCtx)}`;
            } else if (source === 'book') {
                sourceLabel = 'orderbook';
            } else {
                try {
                    poolId = (await findPoolByAssets(String(assetA.id), String(assetB.id), { bitsharesClient, sortBy: 'assetABalance' })).id ?? null;
                } catch (_) {
                    poolId = null;
                }
                sourceLabel = poolId ? `pool ${poolId}` : 'orderbook';
            }
        }

        // ── Order-overlay bot for pool/pair charts (tv only) ─────────────────
        // A bot target already carries its botKey. Pool/pair targets resolve
        // their assets above, so tv auto-attaches the bot trading that pair
        // (either orientation — pool asset order often differs from the
        // bot's, and reversed overlays are inverted into chart units by the
        // tv renderer via --orders-invert). With several candidates the one
        // using the most funds (deployed grid value) is the default; anyone
        // wanting a specific bot charts that bot target directly. dw/vol
        // keep their previous no-bot behavior for pool/pair targets.
        let overlayInverted = false;
        if (!botHit && cmd === 'tv') {
            const candidates = findBotsTradingPair(assetA.symbol, assetB.symbol);
            if (candidates.length === 1) {
                // Attach only when a persisted grid exists — otherwise the
                // log/title/filename would claim an overlay that is not drawn.
                if (fs.existsSync(path.join(PATHS.ORDERS_DIR, `${candidates[0].botKey}.json`))) {
                    botKey = candidates[0].botKey;
                    botMeta = candidates[0].meta;
                    overlayInverted = candidates[0].reversed === true;
                    if (!quiet) console.log(`[${cmd}] Attaching open-orders/grid overlay for bot '${botKey}' (only bot trading ${assetA.symbol}/${assetB.symbol})${overlayInverted ? ' with prices inverted into chart units (bot pair is reversed)' : ''}`);
                }
            } else if (candidates.length > 1) {
                const deployed: Record<string, number | null> = {};
                for (const c of candidates) deployed[c.botKey] = botDeployedFundsInChartB(c.botKey, c.reversed === true);
                const picked = pickLargestFundedBot(candidates, deployed);
                if (picked) {
                    botKey = picked.botKey;
                    botMeta = picked.meta;
                    overlayInverted = picked.reversed === true;
                    if (!quiet) console.log(`[${cmd}] Attaching open-orders/grid overlay for bot '${picked.botKey}' (largest deployed funds of ${candidates.length} bots trading ${assetA.symbol}/${assetB.symbol}: ${candidates.map((c) => c.botKey).join(', ')})${overlayInverted ? ' with prices inverted into chart units (bot pair is reversed)' : ''}`);
                } else {
                    console.warn(`[${cmd}] Warning: ${candidates.length} bots trade ${assetA.symbol}/${assetB.symbol} (${candidates.map((c) => c.botKey).join(', ')}), none with a readable live grid to rank by funds; rendering without the order overlay (chart a bot directly for its overlay)`);
                }
            }
        }

        // ── Data pull (the only shared job of this pipeline) ─────────────────
        // All three sources share ONE chunk-cache function (runCachedWindows)
        // in 1-month windows; the LP path additionally sets a per-chunk
        // timeout/retry budget. Reruns query only what is missing.
        // No fetch logic is duplicated anywhere (tv/dw/vol or vs. other tools).
        if (quiet) {
            progressLine(`[${cmd}]`, true, `Fetching 1h candles (${months}mo, ${timeRange.gte.slice(0, 10)} → ${timeRange.lte.slice(0, 10)}) from ${sourceLabel} for ${assetA.symbol}/${assetB.symbol}…`);
        } else {
            console.log(`[${cmd}] Fetching 1h candles (${months}mo, ${timeRange.gte.slice(0, 10)} → ${timeRange.lte.slice(0, 10)}) from ${sourceLabel} for ${assetA.symbol}/${assetB.symbol}...`);
        }
        let candles: number[][];
        if (feedCtx) {
            // Feed publishes go through the same chunk-cache machinery as LP
            // candles: reruns reuse local buckets and query only what is
            // missing (plus a tail refresh for late-indexed publishes).
            candles = await fetchFeedCandlesSequentially(feedCtx, assetA, assetB, {
                intervalSeconds: INTERVAL_SECONDS,
                timeRange,
                chunkMonths: CHUNK_MONTHS,
                quiet,
                shortWindows,
            });
        } else if (poolId) {
            candles = await fetchCandlesSequentially(poolId, assetA, assetB, {
                intervalSeconds: INTERVAL_SECONDS,
                timeRange,
                chunkMonths: CHUNK_MONTHS,
                quiet,
                shortWindows,
            }, outputPath(poolId, INTERVAL_SECONDS, assetA, assetB));
        } else {
            // Order-book fills go through the same chunk-cache machinery as LP
            // candles and feed publishes: reruns reuse local buckets and query
            // only what is missing (plus a tail refresh for late-indexed fills).
            candles = await fetchMarketCandlesSequentially(assetA, assetB, {
                intervalSeconds: INTERVAL_SECONDS,
                timeRange,
                chunkMonths: CHUNK_MONTHS,
                quiet,
                shortWindows,
            });
        }
        // Pairs with no direct pool AND no direct fills can still be charted
        // when both legs swap against a common bridge asset. The fallback is
        // shared by the direct-pool and order-book branches: a pool that exists
        // but returned no candles in this range is no more authoritative than
        // an empty fill series. Explicit --feed/--pool/--book stay authoritative
        // (auto mode only), so an operator-requested source never silently
        // becomes a synthetic cross.
        if (candles.length === 0 && source === 'auto') {
            const cross = await fetchCrossPoolCandlesForPair(assetA, assetB, {
                intervalSeconds: INTERVAL_SECONDS,
                timeRange,
                chunkMonths: CHUNK_MONTHS,
                quiet,
                shortWindows,
            }, bitsharesClient);
            if (cross) {
                const quoteLabel = cross.route.quote.symbol || String(cross.route.quote.id);
                const poolLabels = cross.route.legs.map((leg) => String(leg.pool.id ?? '?').replace(/^1\.19\./, '')).join(' + ');
                if (!quiet) console.log(`[${cmd}] No direct candles; synthesizing ${assetA.symbol}/${assetB.symbol} from pool cross via ${quoteLabel} (${poolLabels})`);
                crossCtx = cross.route;
                candles = cross.candles;
                // The direct pool produced no candles: it must not remain the
                // recorded source. Renderers key labels and storage off
                // `meta.pool` (and do not read `meta.cross`), so clearing it
                // keeps the cross chart from colliding with a real pool chart.
                poolId = null;
            }
        }
        if (!Array.isArray(candles) || candles.length === 0) throw new Error('No candles returned for the requested range');

        tmpFile = path.join(os.tmpdir(), `dexbot-${cmd}-${sanitizeKey(botKey || assetA.symbol + '-' + assetB.symbol)}-${process.pid}.json`);
        fs.writeFileSync(tmpFile, JSON.stringify({
            meta: {
                fetchedAt: new Date().toISOString(),
                feed: feedCtx ? feedName(feedCtx) : null,
                pool: poolId,
                cross: crossCtx ? {
                    quote: { id: crossCtx.quote.id, symbol: crossCtx.quote.symbol || crossCtx.quote.id },
                    legs: crossCtx.legs.map((leg) => ({
                        pool: leg.pool.id,
                        assets: [leg.pool.asset_a, leg.pool.asset_b].filter(Boolean),
                    })),
                } : null,
                assetA: { id: assetA.id, precision: assetA.precision, symbol: assetA.symbol },
                assetB: { id: assetB.id, precision: assetB.precision, symbol: assetB.symbol },
                intervalSeconds: INTERVAL_SECONDS,
                servePort: servePortFromEnv(),
                lookbackHours,
                format: feedCtx
                    ? '[timestamp_ms, open, high, low, close, feed_publish_count]'
                    : '[timestamp_ms, open, high, low, close, volume_A]',
            },
            candles,
        }), 'utf8');

        // ── Delegate rendering to the registered exporter ────────────────────
        // Everything above this point is identical for every command; only the
        // RENDERERS entry below differs.
        const renderer = RENDERERS[cmd];
        const feedSuffix = feedCtx ? '_feed' : '';
        const crossSuffix = crossCtx ? '_cross' : '';
        // A bot attached to a pool/pair chart keeps the
        // target-based name plus the bot key, so it never collides with the
        // plain pool/pair chart or the bot-target chart of the same bot.
        const overlaySuffix = botKey && !botHit ? `_${sanitizeKey(botKey)}` : '';
        const baseName = botHit && botKey
            ? `${cmd}_${sanitizeKey(botKey)}${feedSuffix}${crossSuffix}`
            : poolId
                ? `${cmd}_pool_${String(poolId).replace(/^1\.19\./, '')}${overlaySuffix}${crossSuffix}`
                : `${cmd}_${slugPart(assetA.symbol)}_${slugPart(assetB.symbol)}${overlaySuffix}${feedSuffix}${crossSuffix}`;
        const chartFile = chart
            ? path.resolve(chart)
            : path.join(PATHS.ANALYSIS.CHARTS_DIR, `${baseName}_1h_${monthsLabel(months)}.html`);
        const crossLabel = crossCtx
            ? `${assetA.symbol}/${assetB.symbol} (cross via ${crossCtx.quote.symbol || String(crossCtx.quote.id)})`
            : null;
        const label = feedCtx
            ? `Feed ${feedName(feedCtx)} (${assetA.symbol}/${assetB.symbol})`
            // A cross can replace an EMPTY direct pool fetch; in that case the
            // pool id is still set but the chart is a synthetic cross, so the
            // cross label must win or the title would mislabel the data.
            : crossLabel ? crossLabel
                : poolId ? `Pool ${String(poolId).replace(/^1\.19\./, '')}`
                    : `${assetA.symbol}/${assetB.symbol}`;
        const title = botKey && botMeta?.name ? `${botMeta.name} · ${label} · 1h · ${renderer.titleLabel}` : `${label} · 1h · ${renderer.titleLabel}`;
        const analyzerArgs = ['--file', tmpFile, '--chart', chartFile, '--title', title];
        // Every renderer resolves bot-scoped config itself from the SAME
        // --bot-key (AMA config via resolveAmaConfig; tv additionally grid
        // bounds + order overlay). Explicit --ama-*-period forwarding was
        // dropped on purpose: it duplicated that resolution.
        if (botKey) analyzerArgs.push('--bot-key', botKey);
        // Only the tv exporter understands --orders-invert (dw/vol have no
        // order overlay; their --bot-key only feeds AMA config).
        if (overlayInverted && cmd === 'tv') analyzerArgs.push('--orders-invert');
        // Quiet (tv): the exporter suppresses its progress lines AND its own
        // saved-chart trailer; the single link below replaces both.
        if (quiet) analyzerArgs.push('--quiet');
        runAnalysisScript(renderer.analyzerRel, analyzerArgs, renderer.exporterName);
        if (quiet) {
            clearProgressLine(true);
            // Under `tv --serve` the server prints the file + localhost links
            // once at startup; printing the file link here too would duplicate
            // it on the initial render and after every refresh.
            if (!servePortFromEnv()) console.log(savedLine(CLI_TAGS.tradingView, 'Chart', toFileUrl(chartFile)));
        }
        try { fs.unlinkSync(tmpFile); } catch (_) { /* keep on failure path only */ }
        tmpFile = null;
    } finally {
        // Erase the transient fetching line on the error path (on success the
        // saved-chart link above already replaced it).
        if (quiet) clearProgressLine(true);
        try {
            const { disconnectClient: dc } = await import('../modules/bitshares_client.js');
            dc();
        } catch (_) { /* best-effort */ }
        // The BitShares WS + node monitor keep the event loop alive; exit explicitly.
        setTimeout(() => process.exit(0), 50).unref();
    }
}

export { parseArgs, isPoolIdTarget, resolveMpaBacking, pickFeedContext, activateFeedIfCovered, feedAgeMs, feedName, run, FEED_STALE_WARN_AGE_MS }
export type { ChartCmd, ChartRenderer }
