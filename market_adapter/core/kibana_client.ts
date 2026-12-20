'use strict';
/**
 * KIBANA ELASTICSEARCH CLIENT
 *
 * Shared HTTP client for querying the BitShares Kibana instance.
 * Centralizes the request/response handling used by the Kibana candle
 * sources (inputs/kibana_source.ts, core/kibana_candles.ts).
 *
 * All Kibana-consuming modules should use this client instead of
 * maintaining their own HTTP implementation.
 *
 * Data source:
 *   Kibana: https://kibana.bitshares.dev
 *   Index:  bitshares-*  (time field: block_data.block_time)
 */


import { createRequire } from 'node:module';
import { MARKET_ADAPTER } from '../../modules/constants.js';
import { hasProcess } from '../../modules/env.js';
import { getErrorMessage, isTransientNetworkError, sleepMs } from '../../modules/utils/errors.js';

const _require = createRequire(import.meta.url);
let _https: typeof import('node:https') | undefined;
const https: typeof import('node:https') = new Proxy({} as typeof import('node:https'), {
    get(_target, prop) {
        if (!_https && _require) _https = _require('https') as typeof import('node:https');
        return _https ? Reflect.get(_https, prop) : undefined;
    }
});

const ENV = hasProcess() ? process.env : {};
// Point every Kibana consumer at a replacement (e.g. the history service
// shim) without editing each tool. Defaults keep the public instance.
const KIBANA_URL = ENV.DEXBOT_KIBANA_URL || 'https://kibana.bitshares.dev';
const KIBANA_API_KEY = ENV.DEXBOT_KIBANA_API_KEY || null;
const INDEX      = 'bitshares-*';

const DEFAULT_CONFIG = Object.freeze({
  kibanaUrl:  KIBANA_URL,
  apiKey:     KIBANA_API_KEY,     // 'base64(id:key)' if auth required
  timeout:    MARKET_ADAPTER.KIBANA_REQUEST_TIMEOUT_MS,
  // One-shot queries (discovery aggs, bot-usage scans) go through
  // kibanaSearch directly with no page loop of their own, so the client
  // retries transient failures itself. Paged candle fetches do their own
  // per-page retry and pass kibanaSearchRetries: 1 to avoid stacking
  // retries (page budget x client budget).
  kibanaSearchRetries: 3,       // total attempts per request
  kibanaSearchRetryDelayMs: 1000, // base delay, linear backoff (x attempt)
});

interface KibanaRequestConfig {
  kibanaUrl?: string;
  apiKey?: string | null;
  timeout?: number;
  signal?: AbortSignal;
  kibanaSearchRetries?: number;
  kibanaSearchRetryDelayMs?: number;
}

const PROXY_PATH = (index: string) =>
  `/api/console/proxy?path=${encodeURIComponent(index + '/_search')}&method=POST`;

/**
 * Execute an Elasticsearch query against the Kibana proxy.
 *
 * @param {Object} cfg       – { kibanaUrl, apiKey, timeout, signal }
 * @param {Object} esQuery   – Elasticsearch query body
 * @param {Function} resolve – Promise resolve callback
 * @param {Function} reject  – Promise reject callback
 * @param {number} [redirectCount=0] – Redirect counter
 */
function doKibanaRequest(cfg: KibanaRequestConfig, esQuery: unknown, resolve: (value: unknown) => void, reject: (err: unknown) => void, redirectCount = 0): void {
  const body = JSON.stringify(esQuery);
  const url  = new URL(cfg.kibanaUrl as string);
  const signal = cfg.signal;

  if (signal?.aborted) {
    const err = signal.reason instanceof Error ? signal.reason : new Error('Kibana request aborted');
    err.name = 'AbortError';
    reject(err);
    return;
  }

  const headers: Record<string, string | number> = {
    'Content-Type':   'application/json',
    'kbn-xsrf':       'true',
    'Content-Length': new TextEncoder().encode(body).length,
  };
  if (cfg.apiKey) headers['Authorization'] = `ApiKey ${cfg.apiKey}`;

  const req = https.request({
    hostname: url.hostname,
    port:     url.port || 443,
    path:     PROXY_PATH(INDEX),
    method:   'POST',
    headers,
    timeout:  cfg.timeout,
  }, (res: import('node:http').IncomingMessage) => {
    const statusCode = Number(res.statusCode ?? 0);
    // Follow a single redirect (common with auth or load-balancer rewrites)
    if (redirectCount === 0 && statusCode >= 300 && statusCode < 400 && res.headers.location) {
      // Consume/destroy the 3xx body so the socket is released instead of
      // being held open until timeout.
      res.resume();
      const redirectUrl = new URL(res.headers.location, cfg.kibanaUrl);
      return doKibanaRequest({ ...cfg, kibanaUrl: redirectUrl.href }, esQuery, resolve, reject, redirectCount + 1);
    }

    let raw = '';
    let resSettled = false;
    const fail = (err: unknown) => {
      if (resSettled) return;
      resSettled = true;
      reject(err);
    };
    res.on('data', (c: Buffer) => { raw += c; });
    // A response stream that dies mid-transfer (server/proxy connection reset
    // on large payloads) never emits 'end' — without these handlers the
    // surrounding promise stays pending forever and callers hang.
    res.on('aborted', () => {
      fail(new Error('Kibana response aborted (connection reset mid-transfer — reduce kibanaPageSize / restrict _source fields)'));
    });
    res.on('error', (e: unknown) => {
      fail(new Error(`Kibana response stream error: ${getErrorMessage(e)}`));
    });
    res.on('end', () => {
      if (resSettled) return;
      if (statusCode === 401 || statusCode === 403) {
        fail(new Error(
          `Kibana auth required (HTTP ${statusCode}). ` +
          `Set config.apiKey — generate in Kibana → Stack Management → API Keys.`
        ));
        return;
      }
      if (statusCode >= 400) {
        fail(new Error(`HTTP ${statusCode}: ${raw.slice(0, 300)}`));
        return;
      }
      try { resSettled = true; resolve(JSON.parse(raw)); }
      catch (e) { fail(new Error(`JSON parse failed: ${getErrorMessage(e)}\n${raw.slice(0, 200)}`)); }
    });
  });

  const onAbort = () => {
    const reason = signal?.reason instanceof Error ? signal.reason : new Error('Kibana request aborted');
    reason.name = 'AbortError';
    req.destroy(reason);
  };

  if (signal) {
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('close', () => signal.removeEventListener('abort', onAbort));
  }

  // A destroyed request can emit both 'timeout' and 'error' — settle once.
  let settled = false;
  const settleReject = (err: unknown) => {
    if (settled) return;
    settled = true;
    reject(err);
  };

  req.on('error', settleReject);
  req.on('timeout', () => {
    req.destroy();
    settleReject(new Error('Kibana request timed out'));
  });
  req.write(body);
  req.end();
}

function kibanaSearchOnce(config: KibanaRequestConfig, esQuery: unknown): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    doKibanaRequest(config, esQuery, resolve, reject);
  });
}

async function kibanaSearch(config: KibanaRequestConfig, esQuery: unknown): Promise<unknown> {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  const retriesRaw = Number(cfg.kibanaSearchRetries);
  const attempts = Number.isFinite(retriesRaw) && retriesRaw >= 1 ? Math.floor(retriesRaw) : 1;
  const delayRaw = Number(cfg.kibanaSearchRetryDelayMs);
  const retryDelayMs = Number.isFinite(delayRaw) && delayRaw >= 0 ? delayRaw : 1000;
  let lastErr: unknown = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await kibanaSearchOnce(cfg, esQuery);
    } catch (err) {
      lastErr = err;
      if (attempt >= attempts || !isTransientNetworkError(err)) throw err;
      if (retryDelayMs > 0) await sleepMs(retryDelayMs * attempt);
    }
  }
  throw lastErr;
}

export { DEFAULT_CONFIG, kibanaSearch }

