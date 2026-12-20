'use strict';

/**
 * HISTORY HTTP SERVER
 *
 * Exposes the history store in three shapes:
 *   1. The Kibana console-proxy endpoint DEXBot2 already speaks:
 *        POST /api/console/proxy?path=bitshares-*<slash>_search&method=POST
 *      (plus direct POST /_search and /bitshares-*<slash>_search)
 *   2. A tiny JSON API for the dashboard (/health, /api/stats).
 *   3. Chart pages under /chart/* rendered from the generators in the repo.
 */

import http from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { HistoryStore } from './store.js';
import { executeSearch, EsQueryError } from './es_engine.js';
import { renderChartRoute, renderDashboard } from './charts.js';

export interface HistoryServerOptions {
    apiKey?: string | null;
    maxBodyBytes?: number;
    /** Bounded in-flight requests; the rest get 429 (default 8). */
    maxConcurrent?: number;
    log?: (message: string) => void;
}

class HttpError extends Error {
    readonly status: number;
    constructor(status: number, message: string) {
        super(message);
        this.name = 'HttpError';
        this.status = status;
    }
}

const CORS_HEADERS: Record<string, string> = {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, authorization, kbn-xsrf',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
};

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        ...CORS_HEADERS,
    });
    res.end(body);
}

function sendHtml(res: http.ServerResponse, status: number, html: string): void {
    res.writeHead(status, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(html),
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'referrer-policy': 'no-referrer',
        ...CORS_HEADERS,
    });
    res.end(html);
}

function readBody(req: http.IncomingMessage, limit: number): Promise<string> {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => {
            size += chunk.length;
            if (size > limit) {
                reject(new HttpError(413, `Request body exceeds ${limit} bytes`));
                req.destroy();
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error', reject);
    });
}

function safeEqual(a: string, b: string): boolean {
    const ab = Buffer.from(a);
    const bb = Buffer.from(b);
    if (ab.length !== bb.length) return false;
    return timingSafeEqual(ab, bb);
}

function isAuthorized(req: http.IncomingMessage, apiKey: string | null, url: URL): boolean {
    if (!apiKey) return true;
    const header = String(req.headers.authorization ?? '');
    // Browsers cannot set Authorization on a plain navigation, so chart
    // links may carry the key as a query parameter (visible in access logs).
    const value = header
        ? header.replace(/^(ApiKey|Bearer)\s+/i, '')
        : String(url.searchParams.get('apiKey') ?? '');
    return value.length > 0 && safeEqual(value, apiKey);
}

// The path DEXBot2 sends is bitshares-*/_search; only search is supported.
function parseEsProxyPath(rawPath: string | null): void {
    const target = String(rawPath ?? '');
    if (!target.endsWith('/_search') && target !== '_search') {
        throw new HttpError(400, `Unsupported Elasticsearch endpoint: ${target || '(missing path)'} (only _search is implemented)`);
    }
}

function esErrorBody(err: unknown): Record<string, unknown> {
    const reason = err instanceof Error ? err.message : String(err);
    return {
        error: { type: 'parsing_exception', reason, root_cause: [{ type: 'parsing_exception', reason }] },
        status: 400,
    };
}

/**
 * Build the HTTP server. The store is shared and all queries are synchronous
 * SQLite reads, which are fast enough at DEXBot2's data volume to run inline.
 */
function createHistoryServer(store: HistoryStore, options: HistoryServerOptions = {}): http.Server {
    const apiKey = options.apiKey ?? null;
    const maxBodyBytes = options.maxBodyBytes ?? 10 * 1024 * 1024;
    const maxConcurrent = Math.max(1, Number(options.maxConcurrent) || 8);
    const log = options.log ?? (() => {});
    let inFlight = 0;

    return http.createServer((req, res) => {
        if (inFlight >= maxConcurrent) {
            sendJson(res, 429, { error: { type: 'too_many_requests', reason: `More than ${maxConcurrent} concurrent requests` }, status: 429 });
            return;
        }
        inFlight += 1;
        // 'finish' and 'close' can both fire (and 'close' semantics vary with
        // keep-alive); release exactly once.
        let released = false;
        const release = () => {
            if (released) return;
            released = true;
            inFlight -= 1;
        };
        res.on('finish', release);
        res.on('close', release);

        void (async () => {
            const method = String(req.method ?? 'GET').toUpperCase();
            if (method === 'OPTIONS') {
                res.writeHead(204, CORS_HEADERS);
                res.end();
                return;
            }

            const url = new URL(req.url ?? '/', 'http://localhost');
            const pathname = url.pathname;
            const isProxy = pathname === '/api/console/proxy';
            const isDirectSearch = pathname === '/_search' || pathname.endsWith('/_search');

            if (pathname !== '/health' && !isAuthorized(req, apiKey, url)) {
                sendJson(res, 401, { error: { type: 'security_exception', reason: 'Missing or invalid API key' }, status: 401 });
                return;
            }

            if (isProxy || isDirectSearch) {
                if (method !== 'POST') throw new HttpError(405, 'Search requires POST');
                if (isProxy) parseEsProxyPath(url.searchParams.get('path'));
                const raw = await readBody(req, maxBodyBytes);
                let body: unknown;
                try {
                    body = raw ? JSON.parse(raw) : {};
                } catch (err) {
                    throw new HttpError(400, `Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`);
                }
                try {
                    sendJson(res, 200, executeSearch(store, body));
                } catch (err) {
                    if (err instanceof EsQueryError) {
                        sendJson(res, 400, esErrorBody(err));
                        return;
                    }
                    throw err;
                }
                return;
            }

            if (method !== 'GET') throw new HttpError(405, `Method not allowed: ${method}`);

            if (pathname === '/health') {
                // Deliberately cheap: this route is public, and a COUNT(*) over
                // a multi-GB store on every probe is a DoS vector.
                sendJson(res, 200, { ok: true, followHeight: store.getMetaNumber('follow_height'), memory: process.memoryUsage() });
                return;
            }
            if (pathname === '/api/stats') {
                sendJson(res, 200, store.stats());
                return;
            }
            if (pathname === '/') {
                sendHtml(res, 200, renderDashboard(store, url.searchParams.get('apiKey')));
                return;
            }
            if (pathname.startsWith('/chart/')) {
                const chart = await renderChartRoute(store, pathname, url.searchParams);
                if (chart) {
                    sendHtml(res, chart.status, chart.body);
                    return;
                }
            }
            throw new HttpError(404, `Not found: ${pathname}`);
        })().catch((err: unknown) => {
            if (res.headersSent) {
                res.destroy();
                return;
            }
            if (err instanceof HttpError) {
                sendJson(res, err.status, { error: { type: 'bad_request', reason: err.message }, status: err.status });
                return;
            }
            log(`[history] request failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
            // Do not leak internal paths/SQL details to clients; the log has them.
            sendJson(res, 500, { error: { type: 'internal_error', reason: 'Internal server error' }, status: 500 });
        });
    });
}

export { createHistoryServer, HttpError };
