'use strict';

/**
 * HISTORY SERVICE DRAWING LAYER
 *
 * HTML routes that reuse the chart generators already in the repo:
 *   - /chart/lp   LP price candles + AMA overlay  (market_adapter/lp_chart_core)
 *   - /chart/tv   TradingView-style candle chart  (analysis/tradingview)
 *   - /           dashboard with pools/accounts and links into the charts
 *
 * Candle data is read from the local store through the ES shim, so the exact
 * same fetch code the bot uses is exercised here.
 */

import type { HistoryStore } from './store.js';
import { executeSearch } from './es_engine.js';
import { discoverPoolAssets, getLpCandlesForPool } from '../market_adapter/inputs/kibana_source.js';
import { getMarketCandles } from '../market_adapter/core/kibana_market_candles.js';
import { generateHTML as generateLpChartHtml } from '../market_adapter/lp_chart_core.js';
import { generateHTML as generateTvChartHtml } from '../analysis/tradingview/tradingview_uplot_chart_generator.js';
import { calculateAMA } from '../market_adapter/core/strategies/ama.js';

export interface ChartResponse {
    status: number;
    body: string;
}

interface AssetRef {
    id: string;
    precision: number;
    symbol: string;
}

const DEFAULT_INTERVAL = 3600;
const DEFAULT_HOURS = 24 * 30;

function escapeHtml(value: unknown): string {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function page(title: string, body: string): string {
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
:root{color-scheme:dark}
body{margin:0;font:14px/1.45 system-ui,-apple-system,Segoe UI,sans-serif;background:#0f141a;color:#d7dde5}
main{max-width:1080px;margin:0 auto;padding:24px}
h1{font-size:20px;font-weight:600;margin:0 0 4px}
h2{font-size:15px;font-weight:600;margin:28px 0 10px;color:#9fb0c3}
.sub{color:#6f8093;margin:0 0 20px}
.cards{display:flex;gap:12px;flex-wrap:wrap}
.card{background:#161d26;border:1px solid #232d39;border-radius:8px;padding:12px 16px;min-width:140px}
.card b{display:block;font-size:20px;color:#e8eef5}
.card span{color:#6f8093;font-size:12px}
table{border-collapse:collapse;width:100%;background:#161d26;border:1px solid #232d39;border-radius:8px;overflow:hidden}
th,td{text-align:left;padding:7px 12px;border-bottom:1px solid #202a35;font-variant-numeric:tabular-nums}
th{color:#8ea1b5;font-weight:500;font-size:12px}
tr:last-child td{border-bottom:0}
a{color:#6cb6ff;text-decoration:none}
a:hover{text-decoration:underline}
form{display:flex;gap:8px;flex-wrap:wrap;align-items:end;background:#161d26;border:1px solid #232d39;border-radius:8px;padding:12px}
label{display:flex;flex-direction:column;gap:4px;font-size:12px;color:#8ea1b5}
input{background:#0f141a;border:1px solid #2a3745;border-radius:6px;color:#d7dde5;padding:6px 8px;width:130px}
button{background:#2563eb;border:0;border-radius:6px;color:#fff;padding:7px 14px;cursor:pointer}
code{color:#a5c7e8}
.err{border-left:3px solid #d9534f;padding:10px 14px;background:#1d1618;border-radius:6px;margin:16px 0}
</style></head><body><main>${body}</main></body></html>`;
}

function errorPage(title: string, message: string): ChartResponse {
    return { status: 400, body: page(title, `<h1>${escapeHtml(title)}</h1><div class="err">${escapeHtml(message)}</div><p><a href="/">← dashboard</a></p>`) };
}

function positiveInt(raw: string | null, fallback: number): number {
    const n = Number(raw);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/** Resolve precision/symbol from query overrides, then the asset cache. */
function resolveAsset(store: HistoryStore, id: string, side: 'A' | 'B', params: URLSearchParams): AssetRef {
    const cached = store.getAsset(id);
    const precisionRaw = params.get(`prec${side}`) ?? (cached?.precision != null ? String(cached.precision) : null);
    const symbol = params.get(`sym${side}`) ?? cached?.symbol ?? id;
    const precision = Number(precisionRaw);
    if (precisionRaw == null || precisionRaw.trim() === '' || !Number.isFinite(precision) || precision < 0 || precision > 20) {
        throw new Error(
            `Unknown precision for asset ${id}. ` +
            `Run \`node dist/history_service/main.js assets --refresh\` or pass prec${side}=<n>.`
        );
    }
    return { id, precision, symbol };
}

function searchSeam(store: HistoryStore) {
    return (_cfg: unknown, query: unknown): Promise<unknown> => Promise.resolve(executeSearch(store, query));
}

interface CandleRequest {
    interval: number;
    hours: number;
    timeRange: { gte: string; lte: string } | null;
}

function candleRequest(params: URLSearchParams): CandleRequest {
    const gte = params.get('from');
    const lte = params.get('to');
    return {
        interval: positiveInt(params.get('interval'), DEFAULT_INTERVAL),
        hours: positiveInt(params.get('hours'), DEFAULT_HOURS),
        timeRange: gte && lte ? { gte, lte } : null,
    };
}

interface CandlesForPool {
    pool: string;
    interval: number;
    assetA: AssetRef;
    assetB: AssetRef;
    candles: number[][];
}

async function poolCandles(store: HistoryStore, params: URLSearchParams): Promise<CandlesForPool> {
    const pool = String(params.get('pool') ?? '').trim();
    if (!/^1\.19\.\d+$/.test(pool)) throw new Error('pool must be a liquidity pool id like 1.19.133');
    const { interval, hours, timeRange } = candleRequest(params);
    const search = searchSeam(store);
    const ids = await discoverPoolAssets(pool, { kibanaSearch: search, lookbackHours: hours, timeRange });
    if (ids.length < 2) throw new Error(`Could not discover two assets for pool ${pool} (found: ${ids.join(', ') || 'none'})`);
    const assetA = resolveAsset(store, ids[0], 'A', params);
    const assetB = resolveAsset(store, ids[1], 'B', params);
    const candles = await getLpCandlesForPool(pool, assetA, assetB, {
        kibanaSearch: search,
        intervalSeconds: interval,
        lookbackHours: hours,
        timeRange,
    }) as number[][];
    return { pool, interval, assetA, assetB, candles };
}

async function renderLpChart(store: HistoryStore, params: URLSearchParams): Promise<ChartResponse> {
    const { pool, interval, assetA, assetB, candles } = await poolCandles(store, params);
    if (candles.length === 0) return errorPage('LP chart', `No LP candles for pool ${pool} in the stored history.`);
    const closes = candles.map((c) => Number(c[4]));
    const amaConfig = {
        erPeriod: positiveInt(params.get('er'), 10),
        fastPeriod: positiveInt(params.get('fast'), 2),
        slowPeriod: positiveInt(params.get('slow'), 30),
    };
    const amaResults = [{
        name: `AMA ${amaConfig.erPeriod}/${amaConfig.fastPeriod}/${amaConfig.slowPeriod}`,
        color: '#ff9800',
        lineWidth: 2,
        ...amaConfig,
        values: calculateAMA(closes, amaConfig),
    }];
    const html = generateLpChartHtml(
        {
            assetA,
            assetB,
            intervalSeconds: interval,
            fetchedAt: new Date().toISOString(),
            pool,
        },
        candles,
        amaResults,
    );
    return { status: 200, body: html };
}

async function renderTvChart(store: HistoryStore, params: URLSearchParams): Promise<ChartResponse> {
    const { interval, hours, timeRange } = candleRequest(params);
    const search = searchSeam(store);
    let candles: number[][];
    let assetA: AssetRef;
    let assetB: AssetRef;
    let pool: string | null = null;

    if (params.get('pool')) {
        const result = await poolCandles(store, params);
        candles = result.candles;
        assetA = result.assetA;
        assetB = result.assetB;
        pool = result.pool;
    } else {
        const base = String(params.get('base') ?? '').trim();
        const quote = String(params.get('quote') ?? '').trim();
        if (!/^1\.3\.\d+$/.test(base) || !/^1\.3\.\d+$/.test(quote)) {
            throw new Error('pass either pool=1.19.N or base=1.3.N&quote=1.3.M');
        }
        assetA = resolveAsset(store, base, 'A', params);
        assetB = resolveAsset(store, quote, 'B', params);
        candles = await getMarketCandles(assetA, assetB, {
            kibanaSearch: search,
            intervalSeconds: interval,
            lookbackHours: hours,
            timeRange,
        }) as number[][];
    }

    if (candles.length === 0) return errorPage('Candle chart', 'No candles in the stored history for this request.');
    const html = generateTvChartHtml({
        candles,
        meta: { assetA, assetB, intervalSeconds: interval, poolId: pool ?? undefined },
        defaultTimeframe: interval === 86400 ? '1D' : interval === 14400 ? '4H' : interval === 3600 ? '1H' : undefined,
        storageKey: `history-${pool ?? `${assetA.id}-${assetB.id}`}`,
    }, 'DEXBot History');
    return { status: 200, body: html };
}

/**
 * Route a /chart/* request. Returns null when the path is not a chart route.
 */
async function renderChartRoute(store: HistoryStore, pathname: string, params: URLSearchParams): Promise<ChartResponse | null> {
    try {
        if (pathname === '/chart/lp') return await renderLpChart(store, params);
        if (pathname === '/chart/tv') return await renderTvChart(store, params);
        return null;
    } catch (err) {
        return errorPage('Chart error', err instanceof Error ? err.message : String(err));
    }
}

interface PoolRow { pool: string; count: number }
interface AccountRow { account: string; count: number }

function topPools(store: HistoryStore, limit = 20): PoolRow[] {
    return store.db.prepare(
        `SELECT json_extract(source, '$.operation_history.op_object.pool') AS pool, COUNT(*) AS count
         FROM ops WHERE op_type = 63 AND pool IS NOT NULL
         GROUP BY pool ORDER BY count DESC LIMIT ?`
    ).all(limit) as unknown as PoolRow[];
}

function topFillAccounts(store: HistoryStore, limit = 20): AccountRow[] {
    return store.db.prepare(
        `SELECT json_extract(source, '$.operation_history.op_object.account_id') AS account, COUNT(*) AS count
         FROM ops WHERE op_type = 4 AND account IS NOT NULL
         GROUP BY account ORDER BY count DESC LIMIT ?`
    ).all(limit) as unknown as AccountRow[];
}

function renderDashboard(store: HistoryStore, apiKey: string | null = null): string {
    const { stats, pools, accounts } = dashboardData(store);
    const keyQuery = apiKey ? `apiKey=${encodeURIComponent(apiKey)}` : '';
    const withKey = (href: string) => keyQuery ? `${href}${href.includes('?') ? '&' : '?'}${keyQuery}` : href;
    const keyInput = apiKey ? `<input type="hidden" name="apiKey" value="${escapeHtml(apiKey)}">` : '';
    const opList = stats.byOpType.map((r) => `<span class="card"><b>${r.count.toLocaleString()}</b><span>op_type ${r.opType}</span></span>`).join('');

    const poolRows = pools.map((r) => `
        <tr><td><code>${escapeHtml(r.pool)}</code></td><td>${r.count.toLocaleString()}</td>
        <td><a href="${withKey(`/chart/lp?pool=${encodeURIComponent(r.pool)}`)}">LP chart</a> ·
            <a href="${withKey(`/chart/tv?pool=${encodeURIComponent(r.pool)}`)}">candles</a></td></tr>`).join('');
    const accountRows = accounts.map((r) => `
        <tr><td><code>${escapeHtml(r.account)}</code></td><td>${r.count.toLocaleString()}</td></tr>`).join('');

    const body = `
<h1>DEXBot history</h1>
<p class="sub">A Kibana-sized slice of the chain: DEXBot2 operation types only, served from SQLite.</p>
<div class="cards">
    <span class="card"><b>${stats.docs.toLocaleString()}</b><span>documents</span></span>
    <span class="card"><b>${stats.minBlock ?? '–'} – ${stats.maxBlock ?? '–'}</b><span>block range</span></span>
    ${opList}
</div>

<h2>LP chart</h2>
<form action="/chart/lp" method="get">
    ${keyInput}
    <label>Pool id<input name="pool" placeholder="1.19.133" required></label>
    <label>Interval (s)<input name="interval" value="3600"></label>
    <label>Lookback (h)<input name="hours" value="720"></label>
    <label>AMA er/fast/slow<input name="er" value="10" size="3"><input name="fast" value="2" size="3"><input name="slow" value="30" size="3"></label>
    <button>Draw</button>
</form>

<h2>Candles</h2>
<form action="/chart/tv" method="get">
    ${keyInput}
    <label>Pool id<input name="pool" placeholder="1.19.133"></label>
    <label>or base<input name="base" placeholder="1.3.0"></label>
    <label>quote<input name="quote" placeholder="1.3.121"></label>
    <label>Interval (s)<input name="interval" value="3600"></label>
    <label>Lookback (h)<input name="hours" value="720"></label>
    <button>Draw</button>
</form>

<h2>Pools seen (op_type 63)</h2>
<table><tr><th>pool</th><th>swaps</th><th>charts</th></tr>${poolRows || '<tr><td colspan="3">none stored yet</td></tr>'}</table>

<h2>Fill accounts (op_type 4)</h2>
<table><tr><th>account</th><th>fills</th></tr>${accountRows || '<tr><td colspan="2">none stored yet</td></tr>'}</table>
`;
    return page('DEXBot history', body);
}

interface DashboardData {
    at: number;
    stats: ReturnType<HistoryStore['stats']>;
    pools: PoolRow[];
    accounts: AccountRow[];
}

// One store per server process, so a process-wide cache is safe. The dashboard
// runs several full-table aggregates; caching keeps a public page from turning
// into a repeated scan of a multi-GB store.
const DASHBOARD_TTL_MS = 30_000;
let dashboardCache: DashboardData | null = null;

function dashboardData(store: HistoryStore): DashboardData {
    if (dashboardCache && Date.now() - dashboardCache.at < DASHBOARD_TTL_MS) return dashboardCache;
    dashboardCache = { at: Date.now(), stats: store.stats(), pools: topPools(store), accounts: topFillAccounts(store) };
    return dashboardCache;
}

export { renderChartRoute, renderDashboard };
