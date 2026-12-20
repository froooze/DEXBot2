'use strict';

/**
 * KIBANA → HISTORY STORE EXPORT
 *
 * One-time (resumable) export of the operation types DEXBot2 cares about from
 * the public Kibana/Elasticsearch instance into the local SQLite store.
 *
 * Pages with search_after and stores documents by their ES `_id`, so:
 *   - an interrupted export resumes from its checkpoint,
 *   - overlapping re-runs are idempotent (INSERT ... ON CONFLICT DO NOTHING).
 *
 * Run one job per operation group, e.g.
 *   main.js export --op-types 4,19,63
 *   main.js export --op-types 1,2,3,77 --accounts 1.2.x,1.2.y
 */

import { kibanaSearch } from '../market_adapter/core/kibana_client.js';
import { parseChainTimeToMs } from '../market_adapter/interval_utils.js';
import { recordExport } from './scope.js';
import type { HistoryStore, StoredOp } from './store.js';

export interface ExportOptions {
    store: HistoryStore;
    from?: string;
    to?: string;
    opTypes?: number[];
    accounts?: string[];
    /** Restrict liquidity_pool_exchange docs to these pool ids (run with --op-types 63). */
    pools?: string[];
    /** Restrict asset_publish_feed docs to these asset ids (run with --op-types 19). */
    assetIds?: string[];
    pageSize?: number;
    maxPages?: number;
    kibanaUrl?: string;
    apiKey?: string | null;
    log?: (message: string) => void;
}

interface ExportCheckpoint {
    searchAfter: unknown[] | null;
    done: boolean;
    fetched: number;
}

interface EsHit {
    _id?: string;
    sort?: unknown[];
    _source?: Record<string, unknown>;
}

interface EsSearchResponse {
    hits?: { hits?: EsHit[] };
}

const DEFAULT_PAGE_SIZE = 2000;
const DEFAULT_MAX_PAGES = 1000;
const DEFAULT_FROM = '2014-01-01T00:00:00Z';

/** Keep pages small: only the branches the shim and the analyses read. */
const SOURCE_FIELDS = [
    'block_data.block_time',
    'block_data.block_num',
    'operation_type',
    'operation_history',
    'operation_id_num',
    'account_history.operation_id',
    'account_history.sequence',
];

function checkpointKey(opts: Required<Pick<ExportOptions, 'from' | 'to' | 'opTypes' | 'accounts'>> & { pools: string[]; assetIds: string[] }): string {
    return `export:${JSON.stringify({ from: opts.from, to: opts.to, opTypes: opts.opTypes, accounts: opts.accounts, pools: opts.pools, assetIds: opts.assetIds })}`;
}

function loadCheckpoint(store: HistoryStore, key: string): ExportCheckpoint {
    const raw = store.getMeta(key);
    if (!raw) return { searchAfter: null, done: false, fetched: 0 };
    try {
        const parsed = JSON.parse(raw) as ExportCheckpoint;
        return {
            searchAfter: Array.isArray(parsed.searchAfter) ? parsed.searchAfter : null,
            done: Boolean(parsed.done),
            fetched: Number(parsed.fetched) || 0,
        };
    } catch (_) {
        return { searchAfter: null, done: false, fetched: 0 };
    }
}

function saveCheckpoint(store: HistoryStore, key: string, checkpoint: ExportCheckpoint): void {
    store.setMeta(key, JSON.stringify(checkpoint));
}

function buildExportQuery(opts: { opTypes: number[]; accounts: string[]; pools: string[]; assetIds: string[]; from: string; to: string; size: number; searchAfter: unknown[] | null }) {
    const filters: unknown[] = [
        { terms: { operation_type: opts.opTypes } },
        { range: { 'block_data.block_time': { gte: opts.from, lte: opts.to } } },
    ];
    if (opts.accounts.length > 0) {
        filters.push({
            bool: {
                should: [
                    { terms: { 'operation_history.op_object.seller.keyword': opts.accounts } },
                    { terms: { 'operation_history.op_object.fee_paying_account.keyword': opts.accounts } },
                    { terms: { 'operation_history.op_object.account_id.keyword': opts.accounts } },
                ],
                minimum_should_match: 1,
            },
        });
    }
    // Scope filters apply to the whole job, so pair them with their op type:
    // --op-types 63 --pools ...   and   --op-types 19 --asset-ids ...
    if (opts.pools.length > 0) {
        filters.push({ terms: { 'operation_history.op_object.pool.keyword': opts.pools } });
    }
    if (opts.assetIds.length > 0) {
        filters.push({ terms: { 'operation_history.op_object.asset_id.keyword': opts.assetIds } });
    }
    const query: Record<string, unknown> = {
        size: opts.size,
        track_total_hits: false,
        _source: SOURCE_FIELDS,
        query: { bool: { filter: filters } },
        sort: [
            { 'block_data.block_time': { order: 'asc' } },
            { operation_id_num: { order: 'asc' } },
        ],
    };
    if (opts.searchAfter) query.search_after = opts.searchAfter;
    return query;
}

function hitToStoredOp(hit: EsHit, log: (message: string) => void): StoredOp | null {
    const source = hit?._source;
    if (!source) return null;
    const blockTime = String((source.block_data as Record<string, unknown> | undefined)?.block_time ?? '');
    const blockTimeMs = parseChainTimeToMs(blockTime);
    const opType = Number(source.operation_type);
    if (!blockTime || !Number.isFinite(blockTimeMs) || !Number.isFinite(opType)) {
        log(`[export] skipping malformed hit ${String(hit._id)} (block_time=${blockTime || '?'}, operation_type=${String(source.operation_type)})`);
        return null;
    }
    const docId = hit._id
        ? String(hit._id)
        : `es:${String((source.block_data as Record<string, unknown> | undefined)?.block_num)}:${String(source.operation_id_num)}`;
    return {
        docId,
        blockNum: Number((source.block_data as Record<string, unknown> | undefined)?.block_num) || 0,
        blockTime,
        blockTimeMs,
        opType,
        source,
    };
}

/**
 * Export one job to completion (or until maxPages). Returns the number of
 * documents fetched and newly inserted.
 */
async function exportFromKibana(options: ExportOptions): Promise<{ fetched: number; inserted: number; pages: number; done: boolean }> {
    const log = options.log ?? (() => {});
    const from = options.from ?? DEFAULT_FROM;
    // Resolve 'now' once: ES evaluates date math per request, so leaving it
    // relative would let pages chase the chain head forever and blur the
    // export/live boundary the follower relies on.
    const to = !options.to || options.to === 'now' ? new Date().toISOString() : options.to;
    const opTypes = (options.opTypes ?? [4, 19, 63]).map(Number).filter((n) => Number.isFinite(n));
    const accounts = options.accounts ?? [];
    const pools = options.pools ?? [];
    const assetIds = options.assetIds ?? [];
    if (opTypes.length === 0) throw new Error('export needs at least one --op-types value');
    // A filter narrows the whole job, so it must only be paired with op types
    // that actually have the field. Otherwise the job silently covers nothing
    // and registers misleading coverage.
    const ACCOUNT_OP_TYPES = new Set([1, 2, 3, 4, 77]);
    if (pools.length > 0 && opTypes.some((t) => t !== 63)) throw new Error('--pools requires --op-types 63');
    if (assetIds.length > 0 && opTypes.some((t) => t !== 19)) throw new Error('--asset-ids requires --op-types 19');
    if (accounts.length > 0 && opTypes.some((t) => !ACCOUNT_OP_TYPES.has(t))) {
        throw new Error('--accounts requires account-bearing op types (1,2,3,4,77)');
    }
    const pageSize = Math.min(10000, Math.max(1, Number(options.pageSize) || DEFAULT_PAGE_SIZE));
    const maxPages = Math.max(1, Number(options.maxPages) || DEFAULT_MAX_PAGES);

    const key = checkpointKey({ from, to, opTypes, accounts, pools, assetIds });
    let checkpoint = loadCheckpoint(options.store, key);
    if (checkpoint.done) {
        log(`[export] job already complete (${checkpoint.fetched} fetched): ${key}`);
        return { fetched: 0, inserted: 0, pages: 0, done: true };
    }

    const cfg = {
        ...(options.kibanaUrl ? { kibanaUrl: options.kibanaUrl } : {}),
        ...(options.apiKey ? { apiKey: options.apiKey } : {}),
    };

    let fetched = 0;
    let inserted = 0;
    let pages = 0;

    while (pages < maxPages) {
        const query = buildExportQuery({ opTypes, accounts, pools, assetIds, from, to, size: pageSize, searchAfter: checkpoint.searchAfter });
        const response = await kibanaSearch(cfg, query) as EsSearchResponse;
        const hits = response?.hits?.hits ?? [];
        pages += 1;
        if (hits.length === 0) {
            checkpoint = { ...checkpoint, done: true };
            saveCheckpoint(options.store, key, checkpoint);
            break;
        }

        const ops: StoredOp[] = [];
        for (const hit of hits) {
            const op = hitToStoredOp(hit, log);
            if (op) ops.push(op);
        }
        const newRows = options.store.insertMany(ops);
        fetched += hits.length;
        inserted += newRows;

        const last = hits[hits.length - 1];
        const lastSort = Array.isArray(last?.sort) ? last.sort : null;
        if (hits.length >= pageSize && !lastSort) {
            // Do not persist a checkpoint we cannot advance: the page is
            // already stored (idempotent), so the next run safely retries it.
            throw new Error('export hit has no sort values; cannot continue pagination');
        }
        const lastBlock = Number((last?._source?.block_data as Record<string, unknown> | undefined)?.block_num);
        if (Number.isFinite(lastBlock) && lastBlock > (options.store.getMetaNumber('export_last_block') ?? 0)) {
            options.store.setMeta('export_last_block', String(lastBlock));
        }
        checkpoint = {
            searchAfter: lastSort ?? checkpoint.searchAfter,
            done: hits.length < pageSize,
            fetched: checkpoint.fetched + hits.length,
        };
        saveCheckpoint(options.store, key, checkpoint);

        const lastTime = String((last?._source?.block_data as Record<string, unknown> | undefined)?.block_time ?? '');
        log(`[export] page ${pages}: fetched ${hits.length} (${newRows} new), total ${fetched}, at ${lastTime || '?'}`);

        if (hits.length < pageSize) break;
    }

    if (checkpoint.done) {
        // Register what this export covered so `follow` can skip exactly the
        // export/live overlap (see scope.ts).
        recordExport(options.store, { opTypes, accounts, pools, assetIds, to });
    }

    return { fetched, inserted, pages, done: checkpoint.done };
}

export { exportFromKibana };

/** Internal seams exercised directly by tests. */
export const __test = { buildExportQuery, hitToStoredOp, checkpointKey };

