'use strict';

/**
 * BLOCK FOLLOWER
 *
 * Replays irreversible BitShares blocks into the history store, keeping only
 * the DEXBot2 operation types. Reuses the bot's own native client
 * (modules/bitshares_client), so node failover and transport recovery behave
 * exactly like the bot's.
 *
 * Documents are shaped like the ES indexer's documents:
 *   {
 *     block_data: { block_time, block_num },
 *     operation_type,
 *     operation_history: { op_object, operation_result_object?: { data_object } },
 *     operation_id_num
 *   }
 */

import { BitShares, waitForConnected, disconnectClient } from '../modules/bitshares_client.js';
import { parseChainTimeToMs } from '../market_adapter/interval_utils.js';
import { cutoffForOpType } from './scope.js';
import type { HistoryStore, StoredOp } from './store.js';

interface BlockTransaction {
    operations?: unknown[];
    operation_results?: unknown[];
}

export interface BlockLike {
    block_num?: number | string;
    block_id?: string;
    timestamp?: string;
    transactions?: BlockTransaction[];
}

interface HeadInfo {
    head: number;
    lib: number;
}

export interface FollowOptions {
    store: HistoryStore;
    opTypes?: number[];
    accounts?: string[];
    /** Keep only liquidity_pool_exchange ops for these pool ids. */
    pools?: string[];
    /** Keep only asset_publish_feed ops for these asset ids. */
    assetIds?: string[];
    fromBlock?: number;
    sinceTime?: string;
    confirmations?: number;
    once?: boolean;
    maxBlocks?: number;
    pollMs?: number;
    signal?: AbortSignal;
    log?: (message: string) => void;
    /** Test seams: bypass the chain. */
    getBlock?: (height: number) => Promise<BlockLike | null>;
    getHead?: () => Promise<HeadInfo>;
}

export interface FollowResult {
    blocks: number;
    stored: number;
    nextBlock: number | null;
}

type ChainDb = { call: (method: string, args?: unknown[]) => Promise<unknown> };

const DEFAULT_OP_TYPES = [4, 19, 63];

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
        if (signal?.aborted) { resolve(); return; }
        const timer = setTimeout(done, ms);
        function done() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', done);
            resolve();
        }
        signal?.addEventListener('abort', done, { once: true });
    });
}

function accountIds(payload: Record<string, unknown>): string[] {
    const ids: string[] = [];
    for (const field of ['seller', 'fee_paying_account', 'account_id']) {
        const v = payload[field];
        if (v != null) ids.push(String(v));
    }
    return ids;
}

/**
 * Normalize an `operation_results` entry into the `data_object` the ES
 * indexer exposes. LP exchanges are the only consumer that reads the result
 * (actual received amount), so they get special handling for the shapes a
 * node may return: { received }, [{amount, asset_id}], { amount, asset_id }.
 */
function normalizeResult(opType: number, result: unknown): unknown {
    if (result == null) return undefined;
    if (!Array.isArray(result)) return result;
    const data: unknown = result.length > 1 ? result[1] : result[0];
    if (opType === 63 && data && typeof data === 'object') {
        const rec = data as Record<string, unknown>;
        if (rec.received != null) return rec;
        const first = Array.isArray(data) ? data[0] : data;
        if (first && typeof first === 'object' && 'amount' in (first as Record<string, unknown>)) {
            return { received: first };
        }
    }
    return data;
}

/**
 * Store one block. Idempotent: re-processing the same block is a no-op, and a
 * changed block id at the same height replaces the old operations.
 *
 * @param minTimeMs ops at or before this timestamp are skipped (export overlap guard)
 */
function ingestBlock(
    store: HistoryStore,
    block: BlockLike,
    options: { opTypes: Set<number>; accounts: Set<string>; minTimeByType: Map<number, number>; pools?: Set<string>; assetIds?: Set<string> },
): { stored: number; skipped: boolean } {
    const blockNum = Number(block.block_num);
    const blockId = String(block.block_id ?? '');
    if (!Number.isFinite(blockNum) || !blockId) throw new Error('Block is missing block_num/block_id');

    const previous = store.getBlockId(blockNum);
    if (previous === blockId) return { stored: 0, skipped: true };
    if (previous) store.deleteBlock(blockNum);

    const timestamp = String(block.timestamp ?? '');
    const blockTimeMs = parseChainTimeToMs(timestamp);
    if (!Number.isFinite(blockTimeMs)) throw new Error(`Block ${blockNum} has an unparseable timestamp: ${timestamp}`);

    const ops: StoredOp[] = [];
    const transactions = Array.isArray(block.transactions) ? block.transactions : [];
    transactions.forEach((tx, txIdx) => {
        const operations = Array.isArray(tx.operations) ? tx.operations : [];
        operations.forEach((raw, opIdx) => {
            if (!Array.isArray(raw) || raw.length < 2) return;
            const opType = Number(raw[0]);
            const payload = raw[1] as Record<string, unknown>;
            if (!options.opTypes.has(opType)) return;
            if (opType === 63 && options.pools && options.pools.size > 0 && !options.pools.has(String(payload.pool ?? ''))) return;
            if (opType === 19 && options.assetIds && options.assetIds.size > 0 && !options.assetIds.has(String(payload.asset_id ?? ''))) return;
            if (options.accounts.size > 0) {
                const ids = accountIds(payload);
                // Only account-bearing ops can be judged; LP swaps and feed
                // publishes have no account field and must not be dropped.
                if (ids.length > 0 && !ids.some((id) => options.accounts.has(id))) return;
            }
            if (blockTimeMs <= (options.minTimeByType.get(opType) ?? Number.NEGATIVE_INFINITY)) return;

            const operationHistory: Record<string, unknown> = { op_object: payload };
            const dataObject = normalizeResult(opType, Array.isArray(tx.operation_results) ? tx.operation_results[opIdx] : undefined);
            if (dataObject !== undefined) operationHistory.operation_result_object = { data_object: dataObject };

            ops.push({
                docId: `b${blockNum}:${txIdx}:${opIdx}`,
                blockNum,
                blockTime: timestamp,
                blockTimeMs,
                opType,
                source: {
                    block_data: { block_time: timestamp, block_num: blockNum },
                    operation_type: opType,
                    operation_history: operationHistory,
                    operation_id_num: blockNum * 1000000 + txIdx * 1000 + opIdx,
                },
            });
        });
    });

    const stored = store.insertMany(ops);
    store.setBlockId(blockNum, blockId);
    return { stored, skipped: false };
}

/**
 * Follow the chain from `fromBlock` (or the stored cursor) up to the last
 * irreversible block. With `once` it catches up and returns; otherwise it
 * keeps polling until the signal aborts.
 */
async function followBlocks(options: FollowOptions): Promise<FollowResult> {
    const log = options.log ?? (() => {});
    const store = options.store;
    const opTypes = new Set(options.opTypes ?? DEFAULT_OP_TYPES);
    const accounts = new Set(options.accounts ?? []);
    const pools = new Set(options.pools ?? []);
    const assetIds = new Set(options.assetIds ?? []);
    const pollMs = Math.max(250, Number(options.pollMs) || 2000);

    // Export/live overlap guard, per operation type and scope: only a
    // completed export covering the same slice may skip its time range.
    const scopeFilters = { accounts: [...accounts], pools: [...pools], assetIds: [...assetIds] };
    const minTimeByType = new Map<number, number>();
    for (const opType of opTypes) {
        if (options.sinceTime) {
            minTimeByType.set(opType, parseChainTimeToMs(options.sinceTime));
            continue;
        }
        const cutoff = cutoffForOpType(store, opType, scopeFilters);
        if (cutoff != null) minTimeByType.set(opType, cutoff);
    }

    let getBlock = options.getBlock;
    let getHead = options.getHead;
    let usedChain = false;
    if (!getBlock || !getHead) {
        usedChain = true;
        const connected = await waitForConnected(30000);
        if (!connected) throw new Error('Could not connect to a BitShares node');
        const db = BitShares.db as unknown as ChainDb;
        getBlock = getBlock ?? (async (height) => await db.call('get_block', [height]) as BlockLike | null);
        getHead = getHead ?? (async () => {
            const props = await db.call('get_dynamic_global_properties', []) as Record<string, unknown>;
            const head = Number(props.head_block_number);
            const lib = Number(props.last_irreversible_block_num);
            const confirmations = Math.max(0, Number(options.confirmations) || 0);
            return { head, lib: Number.isFinite(lib) && lib > 0 ? lib : head - confirmations };
        });
    }

    const scopeKey = JSON.stringify({
        opTypes: [...opTypes].sort((a, b) => a - b),
        accounts: [...accounts].sort(),
        pools: [...pools].sort(),
        assetIds: [...assetIds].sort(),
    });
    const previousScope = store.getMeta('follow_scope');
    if (previousScope && previousScope !== scopeKey) {
        log('[follow] WARNING: follow scope changed; already processed blocks are not re-ingested. Re-export or reset follow_height to backfill.');
    }
    store.setMeta('follow_scope', scopeKey);

    let next = options.fromBlock != null && Number.isFinite(Number(options.fromBlock))
        ? Number(options.fromBlock)
        : store.getMetaNumber('follow_height')
            ?? null;
    if (next == null) {
        if (minTimeByType.size > 0) {
            next = store.getMetaNumber('export_last_block');
        } else if (store.getMetaNumber('export_last_block') != null) {
            log('[follow] WARNING: exports exist but none match this scope; starting at the last irreversible block (pass --from-block/--since-time to continue from an export).');
        }
    }

    let blocks = 0;
    let stored = 0;
    let failures = 0;
    // A transient node/RPC error should not kill a long-running follower.
    const withRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
        while (true) {
            try {
                const value = await fn();
                failures = 0;
                return value;
            } catch (err) {
                failures += 1;
                if (options.signal?.aborted || failures >= 5) throw err;
                log(`[follow] transient failure ${failures}/5: ${err instanceof Error ? err.message : String(err)}`);
                await sleep(pollMs, options.signal);
            }
        }
    };
    try {
        while (!options.signal?.aborted) {
            const { lib } = await withRetry(() => getHead());
            if (next == null) next = Math.max(1, lib);
            const target = lib;
            while (next != null && next <= target) {
                if (options.signal?.aborted) break;
                const height: number = next;
                const block = await withRetry(() => getBlock(height));
                if (!block) {
                    log(`[follow] block ${height} not available yet, waiting`);
                    break;
                }
                if (Number(block.block_num) !== height) {
                    throw new Error(`Node returned block ${String(block.block_num)} while ${height} was requested`);
                }
                const result = ingestBlock(store, block, { opTypes, accounts, minTimeByType, pools, assetIds });
                stored += result.stored;
                blocks += 1;
                next = height + 1;
                store.setMeta('follow_height', String(next));
                if (blocks % 100 === 0) log(`[follow] ${blocks} blocks, ${stored} ops stored, at ${height}`);
                if (options.maxBlocks != null && blocks >= options.maxBlocks) return { blocks, stored, nextBlock: next };
                if (options.signal?.aborted) break;
            }
            if (options.once) return { blocks, stored, nextBlock: next };
            await sleep(pollMs, options.signal);
        }
    } finally {
        if (usedChain) disconnectClient();
    }
    return { blocks, stored, nextBlock: next };
}

export { followBlocks, ingestBlock, normalizeResult };
