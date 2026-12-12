/**
 * `dexbot tv <target> … --serve [port]` — local live-refresh server.
 *
 * A static HTML chart cannot trigger a local command from a browser, so this
 * mode wraps the SAME `dexbot tv` pipeline in a tiny localhost server:
 *
 *   1. bind 127.0.0.1:<port> before rendering — an explicit port fails fast
 *      when taken, while the default port scans upward to the next free one
 *      (4173, 4174, …) so several serve processes can run side by side,
 *   2. run the generator once (identical args, explicit `--chart <file>`),
 *   3. serve the generated self-contained HTML at  http://127.0.0.1:<port>/ ,
 *   4. expose  POST /__refresh  which RE-RUNS the generating command to the
 *      same chart file and only then answers `303` back to `/`, so the
 *      in-chart Refresh button — a plain `<form method="post">`, no
 *      JavaScript — reloads the tab with the regenerated chart,
 *   5. re-run the generator automatically when the chart file reaches
 *      the age limit (hourly by default, override via
 *      DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS, 0 to disable; every successful
 *      run — initial, manual, or automatic — resets that clock); each
 *      successful run bumps a generation counter served at GET /__version
 *      (with the chart path and next due time), which the page polls every
 *      minute and reloads itself when it changes — also when the tab was
 *      opened from the saved file:// copy, which discovers this server on
 *      localhost by matching the chart path.
 *
 * Regeneration runs in a FRESH child process (the sibling `tv` entry point,
 * without --serve/--port), so BitShares connections, caches and module state
 * never leak between runs. Concurrent refreshes coalesce onto the in-flight
 * regeneration instead of queueing duplicates, and a hung generator is
 * killed after DEXBOT_TV_SERVE_TIMEOUT_MS (default 10 minutes). The server
 * binds 127.0.0.1 only and rejects non-local Host / cross-site Origin
 * requests, since POST /__refresh executes a local command.
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PATHS } from '../modules/paths.js';
import { sanitizeKey } from '../modules/utils/sanitize_key.js';
import { getErrorMessage } from '../modules/utils/errors.js';

export const REFRESH_PATH = '/__refresh';
export const PING_PATH = '/__ping';
export const VERSION_PATH = '/__version';
export const DEFAULT_SERVE_PORT = 4173;

const DEFAULT_REGEN_TIMEOUT_MS = 10 * 60 * 1000;
const DEFAULT_REGEN_INTERVAL_MS = 60 * 60 * 1000; // auto-regenerate hourly
const AUTO_REFRESH_RETRY_MS = 5 * 60 * 1000; // failed auto-regen retries sooner than the full cadence
const KILL_GRACE_MS = 5000;

export interface ServeFlags {
    /** `--serve` was passed. */
    enabled: boolean;
    /** `--serve[=N]` / `--port N`, null when unset. */
    port: number | null;
    /** A `--port` flag was passed (whether or not `--serve` was). */
    portSpecified: boolean;
    /** argv with all serve-only flags removed. */
    rest: string[];
}

/** Validate a port token; throws instead of silently falling back to the default. */
function parseServePort(value: string, flag: string): number {
    if (!/^\d+$/.test(value)) {
        throw new Error(`${flag}: invalid port "${value}" (expected an integer 1-65535)`);
    }
    const port = parseInt(value, 10);
    if (port < 1 || port > 65535) {
        throw new Error(`${flag}: invalid port "${value}" (expected an integer 1-65535)`);
    }
    return port;
}

/** Split `--serve[=port]` / `--port[=N]` out of argv (they are not chart flags). */
export function extractServe(argv: string[]): ServeFlags {
    let enabled = false;
    let port: number | null = null;
    let portSpecified = false;
    const rest: string[] = [];
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--serve') {
            enabled = true;
            // Optional inline port: `--serve 5000`. A following flag (or a
            // non-numeric target such as `BTS/HONEST.USD`) is not a port.
            const next = argv[i + 1];
            if (next && /^\d+$/.test(next)) { port = parseServePort(next, '--serve'); portSpecified = true; i++; }
        } else if (arg.startsWith('--serve=')) {
            enabled = true;
            port = parseServePort(arg.slice('--serve='.length), '--serve');
            portSpecified = true;
        } else if (arg === '--port') {
            portSpecified = true;
            const value = argv[i + 1];
            if (!value || value.startsWith('-')) {
                throw new Error('--port: missing port value (expected an integer 1-65535)');
            }
            port = parseServePort(value, '--port');
            i++;
        } else if (arg.startsWith('--port=')) {
            portSpecified = true;
            port = parseServePort(arg.slice('--port='.length), '--port');
        } else {
            rest.push(arg);
        }
    }
    return { enabled, port, portSpecified, rest };
}

interface ChartPick { chartFile: string; rest: string[]; }

/** Honor explicit `--chart`/`--chart=`, else pick a stable serve-mode output; strip `--chart` from rest. */
export function pickChartFile(rest: string[]): ChartPick {
    let user: string | null = null;
    const out: string[] = [];
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--chart') {
            const value = rest[i + 1];
            if (!value || value.startsWith('-')) {
                throw new Error('--chart: missing path value');
            }
            user = value;
            i++;
        } else if (arg.startsWith('--chart=')) {
            user = arg.slice('--chart='.length);
            if (!user) throw new Error('--chart: missing path value');
        } else {
            out.push(arg);
        }
    }
    let chartFile: string;
    if (user) {
        chartFile = path.resolve(user);
    } else {
        chartFile = path.join(PATHS.ANALYSIS.CHARTS_DIR, `tv_serve_${sanitizeKey(chartSlug(out))}.html`);
    }
    return { chartFile, rest: out };
}

// Flags that take a separate value in `dexbot tv` (mirrors parseArgs in
// scripts/chart_command.ts); everything else starting with '-' is either a
// boolean flag or an error the child run will report.
const VALUE_FLAGS = new Set(['--month', '--months', '--chart']);

/** First positional token (the target), or null when argv has none. */
function firstPositional(rest: string[]): string | null {
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (VALUE_FLAGS.has(arg)) { i++; continue; } // skip a flag + its value
        if (arg.startsWith('-')) continue;
        if (arg) return arg;
    }
    return null;
}

/**
 * Filename slug for the default serve output: the target plus the options
 * that change the chart's data (--month(s) lookback, --feed/--pool/--book
 * source), so two servers for the same target with different options never
 * clobber each other's chart file.
 */
function chartSlug(rest: string[]): string {
    const parts: string[] = [firstPositional(rest) ?? 'chart'];
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (arg === '--month' || arg === '--months') {
            if (rest[i + 1]) parts.push(`${rest[i + 1]}m`);
            i++;
        } else if (arg.startsWith('--month=') || arg.startsWith('--months=')) {
            parts.push(`${arg.slice(arg.indexOf('=') + 1)}m`);
        } else if (arg === '--feed' || arg === '--pool' || arg === '--book' || arg === '--orderbook') {
            parts.push(arg === '--orderbook' ? 'book' : arg.slice(2));
        }
    }
    return parts.join('-');
}

function regenTimeoutMs(): number {
    const raw = Number(process.env.DEXBOT_TV_SERVE_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_REGEN_TIMEOUT_MS;
}

/**
 * Auto-regeneration cadence: hourly by default. Override with
 * DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS (milliseconds; 0 disables).
 */
export function regenIntervalMs(): number {
    const raw = process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS;
    if (raw === undefined || raw.trim() === '') return DEFAULT_REGEN_INTERVAL_MS;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) return DEFAULT_REGEN_INTERVAL_MS;
    if (value === 0) return 0;
    // Floor to whole ms and clamp both ends: a sub-second cadence would
    // re-spawn the generator back-to-back once each run finished, and a
    // delay beyond Node's ~24.8-day timer limit would overflow/fire early.
    return Math.min(7 * 24 * 60 * 60 * 1000, Math.max(1000, Math.floor(value)));
}

/** Epoch ms at which a chart regenerated at `lastSuccessAtMs` reaches `intervalMs` age; 0 when disabled/unknown. */
export function nextRefreshAtMs(lastSuccessAtMs: number, intervalMs: number): number {
    return intervalMs > 0 && lastSuccessAtMs > 0 ? lastSuccessAtMs + intervalMs : 0;
}

/** Delay until that moment from `nowMs` (0 when already due, disabled, or unknown). */
export function refreshDelayMs(nowMs: number, lastSuccessAtMs: number, intervalMs: number): number {
    const dueAtMs = nextRefreshAtMs(lastSuccessAtMs, intervalMs);
    return dueAtMs > 0 ? Math.max(0, dueAtMs - nowMs) : 0;
}

/** Env var tv_serve sets on the generator child so the rendered page can name this server's actual port. */
export const SERVE_PORT_ENV = 'DEXBOT_TV_SERVE_PORT';

/** Validated serve port from `env[SERVE_PORT_ENV]`, or null when unset/invalid (plain non-serve generation). */
export function servePortFromEnv(env: NodeJS.ProcessEnv = process.env): number | null {
    const raw = env[SERVE_PORT_ENV];
    if (raw === undefined || !/^\d+$/.test(raw.trim())) return null;
    const port = parseInt(raw, 10);
    return port >= 1 && port <= 65535 ? port : null;
}

/** True when the Host header (if any) names this loopback server itself. */
export function isLocalServeHost(host: string | undefined): boolean {
    if (!host) return true; // HTTP/1.0 request without Host; socket is loopback-only anyway
    let hostname: string;
    try { hostname = new URL(`http://${host}`).hostname; }
    catch { return false; }
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1';
}

/**
 * True for browser requests this server intends to accept: no Origin
 * (curl, address-bar navigation), a same-localhost Origin (the served
 * chart itself), or `null` (a chart opened from disk via file://).
 * Any other site's Origin is rejected — POST /__refresh runs a command.
 */
export function isAllowedServeOrigin(origin: string | undefined): boolean {
    if (!origin) return true;
    if (origin === 'null') return true;
    try {
        const url = new URL(origin);
        return url.protocol === 'http:'
            && (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1');
    } catch {
        return false;
    }
}

export async function runServe(rawRest: string[], portOverride: number | null): Promise<void> {
    // Regenerate through the sibling `tv` entry point (dist/scripts/tv.js),
    // never through argv[1]: the process that loaded us may be the `dexbot`
    // launcher, whose argv does not accept bare chart args.
    const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tv.js');
    if (!fs.existsSync(scriptPath)) {
        throw new Error(`Cannot re-run generator: tv entry point not found at ${scriptPath} (run npm run build first)`);
    }
    if (!firstPositional(rawRest)) {
        throw new Error('tv --serve: missing target (usage: dexbot tv <bot|pool|AssetA/AssetB> [...] --serve [port])');
    }

    const { chartFile, rest } = pickChartFile(rawRest);
    const childArgs = [...rest, '--chart', chartFile];
    const cwd = PATHS.PROJECT_ROOT;
    let port = portOverride ?? DEFAULT_SERVE_PORT;
    const timeoutMs = regenTimeoutMs();
    const activeChildren = new Set<ChildProcess>();

    /** Spawn one fresh `dexbot tv` render; resolves its exit status, rejects on spawn error/timeout. */
    function spawnOnce(): Promise<number> {
        return new Promise((resolve, reject) => {
            const child = spawn(process.execPath, [scriptPath, ...childArgs], {
                cwd,
                stdio: 'inherit',
                env: { ...process.env, [SERVE_PORT_ENV]: String(port) },
            });
            activeChildren.add(child);
            let settled = false;
            const finish = (settle: () => void): void => {
                if (settled) return;
                settled = true;
                clearTimeout(killTimer);
                clearTimeout(graceTimer);
                activeChildren.delete(child);
                settle();
            };
            let timedOut = false;
            const killTimer = setTimeout(() => {
                timedOut = true;
                console.error(`[tv_serve] generator exceeded ${timeoutMs}ms; killing it`);
                child.kill('SIGTERM');
            }, timeoutMs);
            const graceTimer = setTimeout(() => {
                if (!child.killed) child.kill('SIGKILL');
            }, timeoutMs + KILL_GRACE_MS);
            graceTimer.unref();
            child.on('error', (err) => finish(() => reject(err)));
            child.on('exit', (code, signal) => finish(() => {
                if (timedOut) {
                    reject(new Error(`generator timed out after ${timeoutMs}ms`));
                } else if (signal) {
                    reject(new Error(`generator killed by ${signal}`));
                } else {
                    resolve(code ?? 1);
                }
            }));
        });
    }

    // Bumped after every successful regeneration (initial, manual, hourly);
    // served at VERSION_PATH so open tabs can notice new data and reload.
    let generation = 0;
    // Chart-file mtime of the last successful regeneration: the chart's
    // birth time. Auto-refresh is age-based — the next run is due exactly
    // `intervalMs` after this, reset by every successful manual refresh.
    let lastSuccessAtMs = 0;
    const intervalMs = regenIntervalMs();
    let autoTimer: NodeJS.Timeout | null = null;
    const getNextRefreshAtMs = (): number | null => {
        const dueAtMs = nextRefreshAtMs(lastSuccessAtMs, intervalMs);
        return dueAtMs > 0 ? dueAtMs : null;
    };
    // (Re)arm the single auto-refresh timer for when the chart turns
    // `intervalMs` old. A failed auto run retries after the shorter retry
    // delay instead of leaving stale data in place for a whole cadence.
    function armAutoRefresh(retry = false): void {
        if (intervalMs <= 0) return;
        if (autoTimer) clearTimeout(autoTimer);
        const delayMs = retry
            ? Math.min(AUTO_REFRESH_RETRY_MS, intervalMs)
            : refreshDelayMs(Date.now(), lastSuccessAtMs, intervalMs);
        autoTimer = setTimeout(() => {
            autoTimer = null;
            void scheduleRefresh().catch((err) => {
                console.error(`[tv_serve] auto-refresh failed: ${getErrorMessage(err)}`);
                armAutoRefresh(true);
            });
        }, delayMs);
        autoTimer.unref();
    }

    async function regenerate(): Promise<void> {
        const status = await spawnOnce();
        if (status !== 0) throw new Error(`generator exited with status ${status}`);
        generation++;
        try { lastSuccessAtMs = fs.statSync(chartFile).mtimeMs; } catch { lastSuccessAtMs = Date.now(); }
        armAutoRefresh();
    }

    // Coalesce refreshes: a click during an in-flight regen joins that same
    // run (its result is already fresh) instead of queueing another one.
    let inflight: Promise<void> | null = null;
    function scheduleRefresh(): Promise<void> {
        if (inflight) return inflight;
        const run = regenerate();
        inflight = run;
        const clear = (): void => { if (inflight === run) inflight = null; };
        void run.then(clear, clear);
        return run;
    }

    const server = http.createServer((req, res) => {
        void handleRequest(req, res, { chartFile, scheduleRefresh, getGeneration: () => generation, getNextRefreshAtMs });
    });
    // A regeneration (and the client's wait for its 303) may legitimately
    // take far longer than Node's default 300s request timeout.
    server.requestTimeout = 0;

    const onSignal = (signal: NodeJS.Signals): void => {
        console.log(`[tv_serve] ${signal} received; stopping server`);
        if (autoTimer) clearTimeout(autoTimer);
        for (const child of activeChildren) child.kill('SIGTERM');
        server.close(() => process.exit(1));
        server.closeIdleConnections?.();
        setTimeout(() => process.exit(1), 2000).unref();
    };
    const onSigint = (): void => onSignal('SIGINT');
    const onSigterm = (): void => onSignal('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    const removeSignalHandlers = (): void => {
        process.off('SIGINT', onSigint);
        process.off('SIGTERM', onSigterm);
    };

    // Bind BEFORE the initial render so a taken port fails in milliseconds
    // instead of after a full candle fetch. An explicitly requested port is
    // exact (fail fast with a hint); the default port instead scans upward
    // to the next free one, so concurrent serve processes each get a port.
    try {
        let scanAttempts = 0;
        for (;;) {
            try {
                await new Promise<void>((resolve, reject) => {
                    const onError = (err: Error): void => reject(err);
                    server.once('error', onError);
                    server.listen(port, '127.0.0.1', () => {
                        server.off('error', onError);
                        resolve();
                    });
                });
                break;
            } catch (err) {
                const code = (err as NodeJS.ErrnoException)?.code;
                if (code === 'EADDRINUSE' && portOverride === null && port < 65535 && scanAttempts < 100) {
                    console.log(`[tv] Port ${port} already in use, trying ${port + 1}…`);
                    port++;
                    scanAttempts++;
                    continue;
                }
                if (code === 'EADDRINUSE') {
                    const suggestion = port < 65535
                        ? ` Pick a different port for this chart, e.g. --serve ${port + 1} (the printed URL will use it).`
                        : ' Pick a different port for this chart (the printed URL will use it).';
                    throw new Error(`port ${port} is already in use — another tv serve (or other program) is running there.${suggestion}`);
                }
                throw err;
            }
        }
    } catch (err) {
        removeSignalHandlers();
        throw err;
    }
    server.on('error', (err) => console.error(`[tv_serve] server error: ${getErrorMessage(err)}`));

    try {
        // Initial render before we advertise the URL.
        await scheduleRefresh();
    } catch (err) {
        removeSignalHandlers();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        throw err;
    }

    const address = server.address();
    const actualPort = typeof address === 'object' && address ? address.port : port;
    const base = `http://127.0.0.1:${actualPort}`;
    console.log(`[tv] Serving chart at ${base}/`);
    console.log(`[tv] In-chart Refresh button re-runs: node ${path.basename(scriptPath)} ${childArgs.join(' ')}`);
    console.log(`[tv] Refresh endpoint: POST ${base}${REFRESH_PATH}  ·  chart file: ${chartFile}`);

    // Age-based auto-regeneration is armed by every successful run (see
    // armAutoRefresh): the next regeneration is due when the chart file is
    // `intervalMs` old, and open tabs poll VERSION_PATH every minute and
    // reload themselves onto it when the generation counter moves.
    if (intervalMs > 0) {
        const cadence = intervalMs >= 60000 ? `${intervalMs / 60000} min` : `${intervalMs / 1000} s`;
        const dueAtMs = getNextRefreshAtMs();
        console.log(`[tv] Auto-refresh every ${cadence} when the chart is that old${dueAtMs ? ` (next ${new Date(dueAtMs).toISOString()})` : ''} (DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS=0 disables).`);
    } else {
        console.log('[tv] Auto-refresh disabled (DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS=0).');
    }
    console.log('[tv] Press Ctrl+C to stop.');

    // Keep running until SIGINT/SIGTERM (handled above).
}

export async function handleRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    ctx: { chartFile: string; scheduleRefresh: () => Promise<void>; getGeneration: () => number; getNextRefreshAtMs: () => number | null },
): Promise<void> {
    try {
        const method = (req.method ?? 'GET').toUpperCase();

        // CORS + Private-Network-Access headers FIRST, so even the error
        // responses below are readable by the chart page instead of being
        // masked by the browser as generic CORS failures (status null).
        // PNA: a page outside the private network (a file:// copy has the
        // opaque `null` origin) fetching this loopback server triggers a
        // preflight carrying `Access-Control-Request-Private-Network: true`;
        // without the matching allow header Chrome/Firefox block the actual
        // request. ACAO is still only granted to allowed origins below.
        const origin = req.headers.origin;
        const originAllowed = isAllowedServeOrigin(origin);
        if (origin && originAllowed) {
            // file:// pages send Origin `null` (opaque origin): answer `*`
            // for them — browsers do not reliably match a literal `null`
            // ACAO, and the chart file:// copy only needs read polls here.
            res.setHeader('Access-Control-Allow-Origin', origin === 'null' ? '*' : origin);
            res.setHeader('Vary', 'Origin');
        }
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
        res.setHeader('Access-Control-Allow-Private-Network', 'true');
        res.setHeader('Cache-Control', 'no-store');

        let pathname: string;
        try {
            pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://127.0.0.1').pathname);
        } catch {
            res.writeHead(400).end('bad request');
            return;
        }

        // POST /__refresh executes a local command. Refuse DNS-rebinding
        // hosts and cross-site origins; the served chart (same origin, no
        // Origin on navigation, or file://'s `null`) still works.
        if (!isLocalServeHost(req.headers.host)) {
            res.writeHead(403).end('forbidden host');
            return;
        }
        if (!originAllowed) {
            res.writeHead(403).end('forbidden origin');
            return;
        }

        if (method === 'OPTIONS') { res.writeHead(204).end(); return; }

        if (pathname === REFRESH_PATH) {
            if (method !== 'POST') { res.writeHead(405, { 'Allow': 'POST' }).end('method not allowed'); return; }
            // Drain any request body so the socket can be reused.
            req.resume();
            try {
                await ctx.scheduleRefresh();
                if (res.writableEnded || res.destroyed) return;
                // 303 See Other → browser navigates back to `/`, which re-serves
                // the freshly rewritten chart. This is a plain-form POST: NO
                // JavaScript needed for "trigger cmd, then reload the tab".
                res.writeHead(303, { 'Location': '/', 'Cache-Control': 'no-store' }).end();
            } catch (err) {
                if (res.writableEnded || res.destroyed) return;
                res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' })
                    .end(`refresh failed: ${getErrorMessage(err)}`);
            }
            return;
        }

        if ((method === 'GET' || method === 'HEAD') && pathname === VERSION_PATH) {
            let updatedAtMs: number | null = null;
            let chartFile: string = ctx.chartFile;
            try { updatedAtMs = fs.statSync(ctx.chartFile).mtimeMs; chartFile = fs.realpathSync(ctx.chartFile); } catch { /* keep defaults */ }
            const body = JSON.stringify({ ok: true, generation: ctx.getGeneration(), updatedAtMs, nextRefreshAtMs: ctx.getNextRefreshAtMs(), chartFile });
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
                .end(method === 'HEAD' ? undefined : body);
            return;
        }

        if ((method === 'GET' || method === 'HEAD') && pathname === PING_PATH) {
            const body = JSON.stringify({ ok: true });
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) })
                .end(method === 'HEAD' ? undefined : body);
            return;
        }

        if ((method === 'GET' || method === 'HEAD')
            && (pathname === '/' || pathname === '/index.html' || pathname === `/${path.basename(ctx.chartFile)}`)) {
            let html: string;
            try { html = fs.readFileSync(ctx.chartFile, 'utf8'); }
            catch { res.writeHead(404).end('chart not found'); return; }
            // The generator always writes HTML, whatever the chosen filename.
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': Buffer.byteLength(html) })
                .end(method === 'HEAD' ? undefined : html);
            return;
        }

        if (method === 'GET' && pathname === '/favicon.ico') { res.writeHead(204).end(); return; }

        res.writeHead(404).end('not found');
    } catch (err) {
        try { res.writeHead(500).end(getErrorMessage(err)); } catch { /* socket gone */ }
    }
}
