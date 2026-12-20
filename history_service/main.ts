#!/usr/bin/env node
'use strict';

/**
 * HISTORY SERVICE CLI
 *
 *   main.js serve  [--port 8080] [--host 127.0.0.1] [--db path] [--api-key key] [--max-concurrent n]
 *   main.js export [--from date] [--to date] [--op-types 4,19,63]
 *                  [--accounts 1.2.x,1.2.y] [--pools 1.19.x,...] [--asset-ids 1.3.x,...]
 *                  [--page-size n] [--max-pages n]
 *                  [--kibana-url url] [--api-key key]
 *   main.js follow [--once] [--from-block n] [--op-types ...] [--accounts ...]
 *                  [--pools ...] [--asset-ids ...]
 *                  [--since-time iso] [--max-blocks n] [--poll-ms n]
 *   main.js assets --refresh
 *   main.js stats
 *   main.js backup --out path
 *
 * The database defaults to $DEXBOT_HISTORY_DB or ./history_service/data/history.sqlite.
 */

import path from 'node:path';
import { HistoryStore } from './store.js';
import { createHistoryServer } from './server.js';
import { exportFromKibana } from './export_kibana.js';
import { followBlocks } from './follow_blocks.js';
import { BitShares, waitForConnected, disconnectClient } from '../modules/bitshares_client.js';

interface ParsedArgs {
    command: string;
    flags: Map<string, string | true>;
}

function parseArgv(argv: string[]): ParsedArgs {
    const [command = 'help', ...rest] = argv;
    const flags = new Map<string, string | true>();
    for (let i = 0; i < rest.length; i++) {
        const arg = rest[i];
        if (!arg.startsWith('--')) continue;
        const eq = arg.indexOf('=');
        if (eq > 0) {
            flags.set(arg.slice(2, eq), arg.slice(eq + 1));
            continue;
        }
        const key = arg.slice(2);
        const next = rest[i + 1];
        if (next != null && !next.startsWith('--')) {
            flags.set(key, next);
            i += 1;
        } else {
            flags.set(key, true);
        }
    }
    return { command, flags };
}

function flag(args: ParsedArgs, name: string): string | null {
    const value = args.flags.get(name);
    return typeof value === 'string' ? value : null;
}

function boolFlag(args: ParsedArgs, name: string): boolean {
    return args.flags.has(name);
}

function listFlag(args: ParsedArgs, name: string): string[] | undefined {
    const raw = flag(args, name);
    if (!raw) return undefined;
    const items = raw.split(',').map((s) => s.trim()).filter(Boolean);
    return items.length > 0 ? items : undefined;
}

function numberFlag(args: ParsedArgs, name: string): number | undefined {
    const raw = flag(args, name);
    if (raw == null) return undefined;
    const n = Number(raw);
    return Number.isFinite(n) ? n : undefined;
}

function dbPath(args: ParsedArgs): string {
    return flag(args, 'db') ?? process.env.DEXBOT_HISTORY_DB ?? path.resolve('history_service', 'data', 'history.sqlite');
}

function openStore(args: ParsedArgs): HistoryStore {
    return new HistoryStore(dbPath(args));
}

function printHelp(): void {
    console.log(`DEXBot history service

  serve   --port 8080 [--host 127.0.0.1] [--db path] [--api-key key] [--max-concurrent n]
  export  [--from ISO] [--to ISO] [--op-types 4,19,63] [--accounts 1.2.x,...]
          [--pools 1.19.x,...] [--asset-ids 1.3.x,...]
          [--page-size n] [--max-pages n] [--kibana-url url] [--api-key key]
  follow  [--once] [--from-block n] [--op-types 4,19,63] [--accounts ...]
          [--pools ...] [--asset-ids ...]
          [--since-time ISO] [--max-blocks n] [--poll-ms n]
  assets  --refresh           cache asset symbols/precisions used by the charts
  stats                       print stored document counts
  backup  --out path          consistent copy of the database (safe while serving)

Database: --db, $DEXBOT_HISTORY_DB or ./history_service/data/history.sqlite
`);
}

async function refreshAssets(store: HistoryStore): Promise<void> {
    const ids = store.listReferencedAssetIds();
    if (ids.length === 0) {
        console.log('[assets] no referenced asset ids in the store yet');
        return;
    }
    const connected = await waitForConnected(30000);
    if (!connected) throw new Error('Could not connect to a BitShares node');
    const db = BitShares.db as unknown as { call: (method: string, args?: unknown[]) => Promise<unknown> };
    try {
        let updated = 0;
        for (let i = 0; i < ids.length; i += 100) {
            const chunk = ids.slice(i, i + 100);
            const assets = await db.call('get_assets', [chunk]) as Array<{ id?: string; symbol?: string; precision?: number } | null>;
            const rows = assets
                .filter((a): a is { id: string; symbol?: string; precision?: number } => Boolean(a?.id))
                .map((a) => ({ id: a.id, symbol: a.symbol ?? null, precision: a.precision ?? null }));
            updated += store.upsertAssets(rows);
            console.log(`[assets] cached ${rows.length}/${chunk.length} assets`);
        }
        console.log(`[assets] ${updated} asset rows updated`);
    } finally {
        disconnectClient();
    }
}

async function main(): Promise<void> {
    const args = parseArgv(process.argv.slice(2));

    switch (args.command) {
        case 'serve': {
            const store = openStore(args);
            const port = numberFlag(args, 'port') ?? 8080;
            const host = flag(args, 'host') ?? '127.0.0.1';
            const apiKey = flag(args, 'api-key') ?? process.env.DEXBOT_HISTORY_API_KEY ?? null;
            const isLoopback = host === '127.0.0.1' || host === '::1' || host === 'localhost';
            if (!isLoopback && !apiKey) {
                console.warn('[history] WARNING: listening on a public interface without an API key — anyone can query the store');
            }
            const server = createHistoryServer(store, {
                apiKey,
                maxConcurrent: numberFlag(args, 'max-concurrent'),
                log: (msg) => console.log(msg),
            });
            server.listen(port, host, () => {
                console.log(`[history] serving ${dbPath(args)} on http://${host}:${port}`);
            });
            let shuttingDown = false;
            const shutdown = () => {
                if (shuttingDown) process.exit(0);
                shuttingDown = true;
                server.close(() => { store.close(); process.exit(0); });
                server.closeIdleConnections();
                // A stuck in-flight request must not block a restart forever.
                setTimeout(() => process.exit(0), 5000).unref();
            };
            process.on('SIGINT', shutdown);
            process.on('SIGTERM', shutdown);
            return;
        }

        case 'export': {
            const store = openStore(args);
            try {
                const result = await exportFromKibana({
                    store,
                    from: flag(args, 'from') ?? undefined,
                    to: flag(args, 'to') ?? undefined,
                    opTypes: listFlag(args, 'op-types')?.map(Number),
                    accounts: listFlag(args, 'accounts'),
                    pools: listFlag(args, 'pools'),
                    assetIds: listFlag(args, 'asset-ids'),
                    pageSize: numberFlag(args, 'page-size'),
                    maxPages: numberFlag(args, 'max-pages'),
                    kibanaUrl: flag(args, 'kibana-url') ?? undefined,
                    apiKey: flag(args, 'api-key'),
                    log: (msg) => console.log(msg),
                });
                console.log(`[export] done=${result.done} fetched=${result.fetched} inserted=${result.inserted} pages=${result.pages}`);
            } finally {
                store.close();
            }
            return;
        }

        case 'follow': {
            const store = openStore(args);
            const controller = new AbortController();
            if (!boolFlag(args, 'once')) {
                process.on('SIGINT', () => controller.abort());
                process.on('SIGTERM', () => controller.abort());
            }
            try {
                const result = await followBlocks({
                    store,
                    opTypes: listFlag(args, 'op-types')?.map(Number),
                    accounts: listFlag(args, 'accounts'),
                    pools: listFlag(args, 'pools'),
                    assetIds: listFlag(args, 'asset-ids'),
                    fromBlock: numberFlag(args, 'from-block'),
                    sinceTime: flag(args, 'since-time') ?? undefined,
                    maxBlocks: numberFlag(args, 'max-blocks'),
                    pollMs: numberFlag(args, 'poll-ms'),
                    once: boolFlag(args, 'once'),
                    signal: controller.signal,
                    log: (msg) => console.log(msg),
                });
                console.log(`[follow] blocks=${result.blocks} stored=${result.stored} next=${result.nextBlock ?? '?'}`);
            } finally {
                store.close();
            }
            return;
        }

        case 'assets': {
            const store = openStore(args);
            try {
                if (!boolFlag(args, 'refresh')) throw new Error('assets requires --refresh');
                await refreshAssets(store);
            } finally {
                store.close();
            }
            return;
        }

        case 'stats': {
            const store = openStore(args);
            try {
                const stats = store.stats();
                console.log(JSON.stringify(stats, null, 2));
            } finally {
                store.close();
            }
            return;
        }

        case 'backup': {
            const out = flag(args, 'out');
            if (!out) throw new Error('backup requires --out <file>');
            const store = openStore(args);
            try {
                console.log(`[backup] wrote ${store.backup(out)}`);
            } finally {
                store.close();
            }
            return;
        }

        default:
            printHelp();
    }
}

main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.stack ?? err.message : String(err));
    process.exit(1);
});
