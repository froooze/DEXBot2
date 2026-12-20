'use strict';

/**
 * HISTORY STORE
 *
 * SQLite-backed operation store for the DEXBot2 history service. One row per
 * chain operation, with the Elasticsearch-style document kept verbatim in
 * `source` so the ES compatibility shim can answer the same queries Kibana did.
 *
 * Only the operation types DEXBot2 actually reads are meant to live here:
 * fill_order (4), asset_publish_feed (19), liquidity_pool_exchange (63) and
 * the order lifecycle ops (1, 2, 3, 77).
 */

import { DatabaseSync, type StatementSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

/** One operation document ready to be stored. */
export interface StoredOp {
    /** Stable unique id: the ES `_id` when exported, or `b<block>:<tx>:<op>`. */
    docId: string;
    blockNum: number;
    /** Original chain timestamp string (kept verbatim for `_source`). */
    blockTime: string;
    /** Epoch milliseconds, used for range queries and ordering. */
    blockTimeMs: number;
    opType: number;
    /** The ES-shaped document. */
    source: Record<string, unknown>;
}

/** Aggregate row counts for the CLI/stats endpoint. */
export interface StoreStats {
    docs: number;
    minBlock: number | null;
    maxBlock: number | null;
    byOpType: Array<{ opType: number; count: number }>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS ops (
    id            INTEGER PRIMARY KEY,
    doc_id        TEXT    NOT NULL UNIQUE,
    block_num     INTEGER NOT NULL,
    block_time    TEXT    NOT NULL,
    block_time_ms INTEGER NOT NULL,
    op_type       INTEGER NOT NULL,
    source        TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS ops_time      ON ops(block_time_ms, id);
CREATE INDEX IF NOT EXISTS ops_type_time ON ops(op_type, block_time_ms, id);
CREATE INDEX IF NOT EXISTS ops_block     ON ops(block_num);
CREATE INDEX IF NOT EXISTS ops_seller    ON ops(json_extract(source, '$.operation_history.op_object.seller'));
CREATE INDEX IF NOT EXISTS ops_account   ON ops(json_extract(source, '$.operation_history.op_object.account_id'));
CREATE INDEX IF NOT EXISTS ops_pool      ON ops(json_extract(source, '$.operation_history.op_object.pool'));

CREATE TABLE IF NOT EXISTS blocks (
    height   INTEGER PRIMARY KEY,
    block_id TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS assets (
    id        TEXT PRIMARY KEY,
    symbol    TEXT,
    precision INTEGER
);
`;

/** Asset metadata needed to turn raw chain amounts into human prices. */
export interface AssetMeta {
    id: string;
    symbol?: string | null;
    precision?: number | null;
}

/**
 * Thin typed wrapper around `node:sqlite`. Queries used by the ES shim are
 * built in es_engine.ts; this class owns the schema and the write path.
 */
export class HistoryStore {
    readonly db: DatabaseSync;
    readonly dbPath: string;
    private readonly insertStmt: StatementSync;
    private readonly blockIdStmt: StatementSync;
    private readonly setBlockStmt: StatementSync;
    private readonly deleteBlockStmt: StatementSync;
    private readonly metaGetStmt: StatementSync;
    private readonly metaSetStmt: StatementSync;
    private readonly assetGetStmt: StatementSync;
    private readonly assetUpsertStmt: StatementSync;

    constructor(dbPath: string) {
        if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
        this.dbPath = dbPath;
        this.db = new DatabaseSync(dbPath);
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.db.exec('PRAGMA synchronous = NORMAL;');
        // serve (reader) and follow (writer) are separate processes: wait out
        // a checkpoint instead of failing with SQLITE_BUSY.
        this.db.exec('PRAGMA busy_timeout = 5000;');
        // Keep the process off the "load it all in RAM" path: a small bounded
        // page cache, no mmap, and big sorts/group-bys spill to disk. The OS
        // page cache may still cache hot pages, but that is reclaimable and
        // not part of the process footprint.
        this.db.exec('PRAGMA cache_size = -8192;'); // 8 MiB per connection
        this.db.exec('PRAGMA temp_store = FILE;');
        this.db.exec('PRAGMA mmap_size = 0;');
        this.db.exec(SCHEMA);

        this.insertStmt = this.db.prepare(
            'INSERT INTO ops (doc_id, block_num, block_time, block_time_ms, op_type, source) ' +
            'VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(doc_id) DO NOTHING'
        );
        this.blockIdStmt = this.db.prepare('SELECT block_id FROM blocks WHERE height = ?');
        this.setBlockStmt = this.db.prepare(
            'INSERT INTO blocks (height, block_id) VALUES (?, ?) ' +
            'ON CONFLICT(height) DO UPDATE SET block_id = excluded.block_id'
        );
        this.deleteBlockStmt = this.db.prepare('DELETE FROM ops WHERE block_num = ?');
        this.metaGetStmt = this.db.prepare('SELECT value FROM meta WHERE key = ?');
        this.metaSetStmt = this.db.prepare(
            'INSERT INTO meta (key, value) VALUES (?, ?) ' +
            'ON CONFLICT(key) DO UPDATE SET value = excluded.value'
        );
        this.assetGetStmt = this.db.prepare('SELECT id, symbol, precision FROM assets WHERE id = ?');
        this.assetUpsertStmt = this.db.prepare(
            'INSERT INTO assets (id, symbol, precision) VALUES (?, ?, ?) ' +
            'ON CONFLICT(id) DO UPDATE SET symbol = excluded.symbol, precision = excluded.precision'
        );
    }

    close(): void {
        this.db.close();
    }

    /** Insert one document (single-op convenience around insertMany). */
    insertOp(op: StoredOp): boolean {
        return this.insertMany([op]) === 1;
    }

    /**
     * Insert documents in one transaction. Documents whose `docId` already
     * exists are silently skipped, which makes export/follow re-runs idempotent.
     *
     * @returns number of newly inserted rows
     */
    insertMany(ops: StoredOp[]): number {
        if (ops.length === 0) return 0;
        let inserted = 0;
        this.db.exec('BEGIN IMMEDIATE');
        try {
            for (const op of ops) {
                const result = this.insertStmt.run(
                    op.docId,
                    op.blockNum,
                    op.blockTime,
                    op.blockTimeMs,
                    op.opType,
                    JSON.stringify(op.source),
                );
                inserted += Number(result.changes);
            }
            this.db.exec('COMMIT');
        } catch (err) {
            this.db.exec('ROLLBACK');
            throw err;
        }
        return inserted;
    }

    /** Record a processed block. Returns the previously stored id, if any. */
    getBlockId(height: number): string | null {
        const row = this.blockIdStmt.get(height) as { block_id?: string } | undefined;
        return row?.block_id ?? null;
    }

    setBlockId(height: number, blockId: string): void {
        this.setBlockStmt.run(height, blockId);
    }

    /** Drop all ops for a height (used when a re-processed block changed id). */
    deleteBlock(height: number): number {
        const result = this.deleteBlockStmt.run(height);
        return Number(result.changes);
    }

    getMeta(key: string): string | null {
        const row = this.metaGetStmt.get(key) as { value?: string } | undefined;
        return row?.value ?? null;
    }

    setMeta(key: string, value: string): void {
        this.metaSetStmt.run(key, value);
    }

    getMetaNumber(key: string): number | null {
        const raw = this.getMeta(key);
        if (raw == null || raw === '') return null;
        const n = Number(raw);
        return Number.isFinite(n) ? n : null;
    }

    /**
     * Write a consistent, compacted copy of the database while it keeps
     * serving (SQLite `VACUUM INTO`). Safe to run against a live server.
     */
    backup(outPath: string): string {
        const resolved = path.resolve(outPath);
        if (this.dbPath !== ':memory:') {
            const live = path.resolve(this.dbPath);
            // Never let a typo'd --out clobber the live database or its WAL.
            if (resolved === live || resolved.startsWith(`${live}-`)) {
                throw new Error(`Refusing to back up over the live database: ${resolved}`);
            }
        }
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        if (fs.existsSync(resolved)) fs.unlinkSync(resolved);
        this.db.prepare('VACUUM INTO ?').run(resolved);
        return resolved;
    }

    getAsset(id: string): AssetMeta | null {
        const row = this.assetGetStmt.get(id) as { id?: string; symbol?: string | null; precision?: number | null } | undefined;
        if (!row?.id) return null;
        return { id: row.id, symbol: row.symbol ?? null, precision: row.precision ?? null };
    }

    upsertAssets(assets: AssetMeta[]): number {
        let changed = 0;
        this.db.exec('BEGIN IMMEDIATE');
        try {
            for (const asset of assets) {
                if (!asset.id) continue;
                const result = this.assetUpsertStmt.run(
                    asset.id,
                    asset.symbol ?? null,
                    asset.precision == null ? null : Number(asset.precision),
                );
                changed += Number(result.changes);
            }
            this.db.exec('COMMIT');
        } catch (err) {
            this.db.exec('ROLLBACK');
            throw err;
        }
        return changed;
    }

    /** Distinct asset ids referenced by stored operations (for `assets --refresh`). */
    listReferencedAssetIds(): string[] {
        const rows = this.db.prepare(`
            SELECT DISTINCT value FROM (
                SELECT json_extract(source, '$.operation_history.op_object.amount_to_sell.asset_id') AS value FROM ops
                UNION SELECT json_extract(source, '$.operation_history.op_object.min_to_receive.asset_id') FROM ops
                UNION SELECT json_extract(source, '$.operation_history.op_object.fee.asset_id') FROM ops
                UNION SELECT json_extract(source, '$.operation_history.op_object.pays.asset_id') FROM ops
                UNION SELECT json_extract(source, '$.operation_history.op_object.receives.asset_id') FROM ops
                UNION SELECT json_extract(source, '$.operation_history.op_object.asset_id') FROM ops
            ) WHERE value IS NOT NULL
        `).all() as Array<{ value: string }>;
        return rows
            .map((r) => String(r.value))
            .filter((id) => /^1\.3\.\d+$/.test(id));
    }

    stats(): StoreStats {
        const totals = this.db
            .prepare('SELECT COUNT(*) AS docs, MIN(block_num) AS minBlock, MAX(block_num) AS maxBlock FROM ops')
            .get() as { docs?: number; minBlock?: number | null; maxBlock?: number | null };
        const byOpType = this.db
            .prepare('SELECT op_type AS opType, COUNT(*) AS count FROM ops GROUP BY op_type ORDER BY count DESC')
            .all() as Array<{ opType: number; count: number }>;
        return {
            docs: Number(totals.docs ?? 0),
            minBlock: totals.minBlock ?? null,
            maxBlock: totals.maxBlock ?? null,
            byOpType,
        };
    }
}
