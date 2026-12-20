# History Service

A lightweight, DEXBot2-scoped replacement for the public Kibana/Elasticsearch
instance. It stores only the operation types DEXBot2 reads, answers the same
Elasticsearch queries, and draws charts with the generators already in this
repo.

## Why this exists

DEXBot2 never used Kibana's UI. Every consumer sent Elasticsearch DSL through
Kibana's console proxy (`market_adapter/core/kibana_client.ts`). The drawing was
already local (uPlot charts, PnL HTML). The heavy part was the ES cluster plus
Kibana, for a query surface of roughly seven primitives.

This service keeps the query surface and drops the stack:

```
collector (blocks / history API) ──► SQLite ──► ES-subset shim ──► existing clients
                                        └────► chart routes (existing uPlot generators)
```

One Node process and one SQLite file. No JVM, no cluster, no Kibana.

## Stored operation types

| op_type | operation | used for |
| --- | --- | --- |
| 4 | `fill_order` | market candles, PnL, grid checks |
| 19 | `asset_publish_feed` | MPA settlement-price history |
| 63 | `liquidity_pool_exchange` | LP price candles |
| 1, 2, 3, 77 | order create/cancel/update | bot-usage discovery |

Documents are shaped like the ES indexer's documents (`block_data`,
`operation_type`, `operation_history.op_object`,
`operation_history.operation_result_object.data_object`, `operation_id_num`),
so the existing fetch code works unchanged.

## Quick start

```bash
npm run build

# 1. Seed from the current Kibana/ES instance (resumable, idempotent).
#    Scope each job to the objects you actually chart, or the store grows fast.
node dist/history_service/main.js export --op-types 63 --pools 1.19.N,1.19.M
node dist/history_service/main.js export --op-types 19 --asset-ids 1.3.N
node dist/history_service/main.js export --op-types 4 --accounts 1.2.x,1.2.y

# 2. Cache asset symbols/precisions the charts need
node dist/history_service/main.js assets --refresh

# 3. Follow new blocks (catch up once, or run continuously)
node dist/history_service/main.js follow --once
node dist/history_service/main.js follow

# 4. Serve the shim + dashboard
node dist/history_service/main.js serve --port 8080
```

Then point clients at it:

```bash
export DEXBOT_KIBANA_URL=http://127.0.0.1:8080
```

The shim accepts the exact console-proxy path DEXBot2 already sends, so no
client code changes are needed. If the service runs with `--api-key`, set
`DEXBOT_KIBANA_API_KEY` to the same value on the clients.

## Commands

```
serve   --port 8080 [--host 127.0.0.1] [--db path] [--api-key key] [--max-concurrent n]
export  [--from ISO] [--to ISO] [--op-types 4,19,63] [--accounts 1.2.x,...]
        [--pools 1.19.x,...] [--asset-ids 1.3.x,...]
        [--page-size n] [--max-pages n] [--kibana-url url] [--api-key key]
follow  [--once] [--from-block n] [--op-types 4,19,63] [--accounts ...]
        [--pools ...] [--asset-ids ...]
        [--since-time ISO] [--max-blocks n] [--poll-ms n]
assets  --refresh
stats
backup  --out path
```

The database defaults to `$DEXBOT_HISTORY_DB` or
`./history_service/data/history.sqlite`.

### Export notes

- Run one job per operation group, and pair scope filters with their op type:
  `--op-types 63 --pools ...`, `--op-types 19 --asset-ids ...`,
  `--op-types 1,2,3,77 --accounts ...`, `--op-types 4 --accounts ...`.
  Mismatched combinations (a pool filter with fill ops, an account filter with
  feed ops) are rejected rather than silently covering nothing.
- `--from`/`--to` bound the range; `--to` is resolved once at start (default: now),
  so pages cannot chase the chain head. The resolved range is part of the
  checkpoint key: pass an explicit `--to` if you need to resume a long export
  days later.
- An interrupted export resumes from its checkpoint; re-running is safe because
  documents are keyed by their ES `_id`.
- A completed export registers what it covered (op types, filters, upper time
  bound) in the store's `completed_exports` metadata, which is what `follow`
  uses to skip the export/live overlap without skipping unexported data.

### Follow notes

- Only irreversible blocks are processed, so no reorg handling is needed; a
  changed block id at a stored height replaces that block's operations.
- The cursor lives in the `meta` table (`follow_height`), so restarts resume.
- Without an explicit `--from-block`, it starts at the last exported block when
  a matching-scope export exists, otherwise at the last irreversible block
  (with a warning if some export exists but does not match your scope).
- Changing `--op-types`/filters while reusing a database does not re-ingest
  already processed blocks; the follower warns on a scope change. Re-export or
  reset `follow_height` to backfill.
- Block replay is one RPC per block; use `--max-blocks` on very old ranges and
  re-run to catch up.

## Disk footprint

Measured on real documents (SQLite including indexes, after `VACUUM`):

| op_type | bytes/doc | all-time docs (Dec 2026) | all-time size |
| --- | --- | --- | --- |
| 4 fill_order | ~1.5 KB | 200.8 M | ~302 GB |
| 19 asset_publish_feed | ~1.5 KB | 101.4 M | ~151 GB |
| 63 liquidity_pool_exchange | ~2.2 KB | 6.0 M | ~13 GB |

Unscoped, that is ~466 GB. Scoped, use `docs × bytes/doc`:
one pool with 1 M swaps ≈ 2.2 GB, one MPA with 1 M feed publishes ≈ 1.5 GB,
one bot account with 1 M fills ≈ 1.5 GB. For reference, the last 365 days of
all three op types is only ~10 GB (1.2 M fills, 4.6 M feeds, 0.68 M swaps),
so a scoped or time-bounded store stays in the single-digit-to-tens-of-GB range.

## HTTP API

| Route | Purpose |
| --- | --- |
| `POST /api/console/proxy?path=bitshares-*/_search&method=POST` | Kibana-compatible search |
| `POST /_search` | direct search |
| `GET /api/stats`, `GET /health` | document counts/block range (auth) and a cheap public liveness probe |
| `GET /` | dashboard with pools/accounts and chart forms |
| `GET /chart/lp?pool=1.19.N&interval=3600&hours=720` | LP candles + AMA overlay |
| `GET /chart/tv?pool=1.19.N` or `?base=1.3.N&quote=1.3.M` | TradingView-style candles |

Supported ES subset: `bool.filter/must/should/must_not`, `term`, `terms`,
`range`, `exists`, `match_all`, `sort`, `search_after`, `_source` projections,
and `terms` aggregations. Anything else returns HTTP 400 with a clear message
instead of wrong data.

Chart routes need asset precision. `assets --refresh` fills it from chain;
`precA`/`precB` (and `symA`/`symB`) query parameters override it per request.

## Deployment

Run `serve` and `follow` as two PM2 processes (or two systemd units) sharing
the same database file. SQLite in WAL mode supports one writer and many
readers, which fits this split.

Resource profile: measured on a 105 MiB store, 76 MB RSS idle and ~186 MB
under repeated 10k-document pages (live JS heap ~59 MB). The SQLite page
cache is capped at 8 MiB per connection, temp sorting spills to disk, and the
database is never memory-mapped, so the dataset stays on SSD and the process
footprint does not grow with the database. Disk grows only with the stored
operations (a few op types instead of the whole chain).

## Security

- `serve` binds `127.0.0.1` by default. Put it behind a TLS reverse proxy
  (nginx/Caddy) before exposing it; the process itself speaks plain HTTP.
- `--api-key` (or `DEXBOT_HISTORY_API_KEY`) protects every data route, not just
  search. `/health` stays public. Chart links in a browser may pass
  `?apiKey=...` because they cannot set an Authorization header; that value
  will appear in access logs, so prefer header auth for API clients.
- The HTTP surface is read-only and deliberately narrow: only the `_search`
  subset, with a field-name whitelist, bound SQL parameters, a 10 MB body
  limit, bounded concurrency (429 beyond it), and clamped page/aggregation
  sizes. Unsupported queries return 400 instead of wrong data.
- Internal errors return a generic message; details go to the server log.

Example hardened systemd unit:

```ini
[Unit]
Description=DEXBot history API
After=network-online.target

[Service]
User=dexbot
EnvironmentFile=/etc/dexbot-history.env
ExecStart=/usr/bin/node /opt/dexbot/dist/history_service/main.js serve --db /var/lib/dexbot-history/history.sqlite
MemoryMax=512M
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
ReadWritePaths=/var/lib/dexbot-history
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

Run a companion unit for `follow` with the same sandbox options.

### Backups

`backup --out path` uses SQLite `VACUUM INTO` to write a consistent, compacted
copy while the server keeps running:

```bash
node dist/history_service/main.js backup --out /backups/history-$(date +%F).sqlite
```

Keep the last few copies; restore by stopping the services and swapping the
file. To shrink the database after changing scope, delete old rows and
`VACUUM` (needs free disk roughly equal to the final size).

## Migrating off the current Kibana

1. Export each operation group to completion.
2. Check `stats` counts and spot-check a known market/pool.
3. `assets --refresh`.
4. Start `serve` + `follow`.
5. Point consumers at `DEXBOT_KIBANA_URL`.
6. Keep the old instance read-only for a deprecation window, then stop it.

## Limitations

- Search subset only: no `_msearch`, scroll/PIT, saved objects or dashboards.
- The PnL report route is not wired yet; LP and candle charts are.
- `node:sqlite` is experimental in Node: the service needs Node >= 22.13
  (Node 24 recommended).
