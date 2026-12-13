'use strict';
/**
 * WINDOW CACHE — persistent bucket cache for windowed Kibana candle fetches.
 *
 * Storage is decoupled from querying: candles live in fixed calendar-month
 * shards (`<base>.shard_YYYY-MM.json`, UTC), one file per month with a stable
 * name that never shifts. A run maps its requested range onto the overlapping
 * shards, loads ONLY those files, fetches only genuinely missing buckets, and
 * writes back ONLY shards that gained buckets or query coverage. Pure-reuse
 * runs perform zero writes and zero deletes.
 *
 * Each shard holds `{ meta, candles }` where `meta.queriedRanges` records the
 * spans actually queried to produce the data together with `at`, the time
 * each query ran. Coverage is stored canonicalized (disjoint segments, the
 * max `at` per segment — see `canonicalizeQueriedRanges` in month_shards),
 * so re-verifying a bucket supersedes the old span instead of accumulating
 * one span per run. Reuse is decided per bucket ("hour-precise"): a bucket
 * — present or absent — needs a query iff no covering query ran
 * TAIL_SETTLE_LAG_MS after it closed (see findNeededBucketRanges). Absence
 * of local buckets alone therefore never certifies history as empty; a
 * settled-but-absent bucket is proven empty by its covering query. Buckets
 * a complete fetch proves empty are materialized as zero-volume
 * carry-forward candles (predecessor-seeded), so they join the same settle
 * rule as real candles. A run that re-verifies the tail therefore REWRITES
 * that shard even when the candles come back identical — the moved
 * verification time is the only news, and skipping the write would throw
 * it away. Pure-reuse runs (no query at all) still write nothing.
 * Undated legacy coverage (no `at` anywhere in the window) keeps the older
 * conservative path: presence trusted, absent gaps pruned only when
 * covered and older than GAP_SETTLE_HORIZON_MS, tail refreshed over the
 * fixed TAIL_REFRESH_HOURS window.
 *
 * Callers supply:
 *   - `requestKey` — opaque identity object stored in each shard's meta,
 *   - `isMatch(meta, requestKey)` — same-pool/feed/interval/assets check,
 *   - `fetchRange(gteIso, lteIso)` — query one (sub-)range, gap-filled grid,
 *   - `metaForWindow(window)` — identity meta fields (source/feed/pool/...);
 *     the runner overrides timeRange with the shard bounds.
 *
 * Node-only (disk I/O via storage). Browser-safe code must not import this.
 */

import { path } from '../../modules/path_api.js';
import { clearProgressLine } from '../../modules/cli_progress.js';
import { getStorage } from '../../modules/storage/index.js';
import { canonicalPair, inverseSiblingOutPath, invertCandleSeries } from '../utils/pair_orientation.js';

/**
 * Shard OHLC convention version. v1 shards (no marker) predate the
 * invertCandleSeries open/close fix: buckets populated through the flipped
 * or legacy-migration paths carry close = 1/first-trade instead of the
 * direct-fetch last-trade reciprocal. Such shards are treated as absent
 * (windows refetch and rewrite at the current version) rather than reused
 * forever — month shards do not roll off by retention.
 */
const SHARD_OHLC_VERSION = 2;
import { sleepMs, getErrorName, getErrorMessage } from '../../modules/utils/errors.js';
import { mergeCandles, higherVolumeWins } from '../candle_utils.js';
import {
    shardKeyForTimestamp,
    shardBoundsForKey,
    shardKeysForRange,
    shardPathFor,
    shardKeyFromName,
    timestampMs,
    verifiedAt,
    canonicalizeQueriedRanges,
    rangesCoveredBy,
    coverageSatisfied,
    allQueriedRanges,
    clipRangeTo,
} from '../utils/month_shards.js';
import type { QueriedRange } from '../utils/month_shards.js';

const storage = getStorage();
const { readJSON } = storage;

type Candle = number[];

interface FileCover {
    gte: number | null;
    lte: number | null;
    count: number;
    queried: QueriedRange[];
}

interface GapRange {
    gte: number;
    lte: number;
    hours: number;
}

interface BucketCache {
    byTs: Map<number, Candle>;
    files: number;
    fileCover: FileCover[];
    // `foreign` marks buckets read from the opposite-orientation shard family
    // (legacy `iob_xrp_bts` for a canonical `bts_iob_xrp` run) because the
    // canonical shard for that month was absent or did not validate. They are
    // reusable — and get migrated into the canonical shards on flush — but
    // must not count as the canonical shard's own prior content, or the flush
    // would see `before === after` and skip the migration write.
    shards: Array<{ file: string; shardKey: string; candles: Candle[]; queried: QueriedRange[]; foreign?: boolean }>;
}

interface ShardMeta {
    timeRange?: { gte?: unknown; lte?: unknown };
    fetchedAt?: unknown;
    queriedRanges?: unknown[];
    [key: string]: unknown;
}

interface ShardFileData {
    candles: Candle[];
    fetchedAt: unknown;
    file: string;
    rangeGte: number | null;
    rangeLte: number | null;
    queried: QueriedRange[];
}

interface FetchRangeResult {
    candles: Candle[];
    complete?: boolean;
}

/**
 * Opposite-orientation shard family, read as a migration source. When a month's
 * canonical shard is absent or does not validate (identity mismatch, stale
 * OHLC version) but this family has a valid shard, its candles are transformed
 * into the canonical orientation and reused; the flush then writes them into
 * the canonical shard and retires the legacy file (one-way migration, no
 * re-fetch).
 */
interface InverseCacheSource {
    outPath: string;
    isMatch: (meta: unknown, requestKey: unknown) => boolean;
    toRequest: (candles: Candle[]) => Candle[];
}

interface RunCachedWindowsOptions {
    windows: Array<{ index: number; gte: string; lte: string }>;
    outPath: string;
    requestKey: unknown;
    isMatch: (meta: unknown, requestKey: unknown) => boolean;
    inverse?: InverseCacheSource;
    metaForWindow: (window: { index: number; gte: string; lte: string }) => Record<string, unknown>;
    fetchRange: (gteIso: string, lteIso: string, window: unknown, signal?: AbortSignal) => Promise<Candle[] | FetchRangeResult>;
    bucketMs: number;
    allowSubFetch?: boolean;
    nowMs?: number;
    fetchAttempts?: number;
    fetchBackoffBaseMs?: number;
    fetchTimeoutMs?: number;
    onFetchRetry?: (info: { attempt: number; attempts: number; backoffMs: number; error: unknown; gte: string; lte: string }) => void;
    /** Suppress the per-window progress lines (warnings/errors still print). */
    quiet?: boolean;
    /**
     * With `quiet`, still print one compact progress line per completed
     * window (`Window 1/3 2026-01-10→2026-02-01 · cached`) instead of the
     * full-format lines — progress without the long lines.
     */
    shortWindows?: boolean;
}

// Trailing overlap for the newest window, used only by the legacy undated
// fallback in planWindowReuse (coverage with no `at` timestamps at all):
// Kibana indexing can lag minutes–hours, so cached zero-volume buckets may
// gain real trades after the fact, and 48h bounds that refresh to a small
// range. Dated coverage never needs the ceiling — unsettled buckets are
// queried exactly, and canonical segments cannot drop coverage, so a
// coverage hole is healed by one query instead of dragging the refresh
// boundary back on every run.
const TAIL_REFRESH_HOURS = 48;

// How long after a bucket closes its last trade may still be indexed. A
// bucket is settled once some query covering it ran at least this long after
// the bucket closed — after that, re-querying it can only confirm what we
// already have. 1h of lag + the 1h bucket itself means a rerun re-queries
// ~2 tail buckets instead of the previous 7 (6h lag): late-indexed trades
// arriving more than 1h after a bucket closed are frozen out — the accepted
// trade for a fresher tail. (The fills cache in analysis/fills_cache.ts
// mirrors this value under its own constant.)
const TAIL_SETTLE_LAG_MS = 3600 * 1000;

// Legacy-undated fallback horizon (see planWindowReuse): a missing bucket
// range that ended longer ago than this is immutable when coverage carries
// no verification times. Judged PER GAP, not per window. Dated coverage
// does not use it — there the per-bucket settle rule (TAIL_SETTLE_LAG_MS)
// decides, judged by the covering query's own verdict. 7 days, i.e. the
// margin the window-level rule used before: nothing in this repo measures
// how far behind Kibana indexing can lag, so the horizon stays at the last
// value that was live-proven for the cases with no dated query to judge by.
const GAP_SETTLE_HORIZON_MS = 7 * 24 * 3600 * 1000;

// Sub-range fetch budget. Needed ranges are queried individually; gaps
// closer than GAP_MERGE_TOLERANCE_BUCKETS collapse into one query, and the
// tolerance doubles until the merged spans fit MAX_SUBFETCH_RANGES —
// coarsening the merges instead of escalating to a full-window fetch (the
// old span-ratio cap made a 4th tiny gap escalate to a ~700-bucket fetch).
// The sub-range path is skipped only when the merged spans cover nearly
// the whole window (FULL_FETCH_MERGED_RATIO) or nothing is reusable.
const GAP_MERGE_TOLERANCE_BUCKETS = 2;
const MAX_SUBFETCH_RANGES = 8;
const FULL_FETCH_MERGED_RATIO = 0.9;
// Independent sub-range queries run in parallel up to this many at once.
const SUBFETCH_CONCURRENCY = 4;

// ─── Month-shard naming ───────────────────────────────────────────────────────
// Shard key, bounds, path and coverage helpers live in
// `market_adapter/utils/month_shards.ts` so the candle and fills caches share
// one contract and cannot disagree on a month boundary.

function siblingCacheFiles(outPath: string): Array<{ file: string; shardKey: string }> {
    const resolved = path.resolve(outPath);
    const parsed = path.parse(resolved);
    if (!storage.exists(parsed.dir)) return [];
    const out: { file: string; shardKey: string }[] = [];
    for (const name of storage.readdir(parsed.dir)) {
        const key = shardKeyFromName(name, parsed.name, parsed.ext);
        if (!key) continue;
        out.push({ file: path.join(parsed.dir, name), shardKey: key });
    }
    out.sort((a, b) => (a.file < b.file ? -1 : 1));
    return out;
}

function readShardFile(shardFile: string, requestKey: unknown, isMatch: (meta: unknown, requestKey: unknown) => boolean, requireOhlcVersion = true): ShardFileData | null {
    // Same-identity check WITHOUT the timeRange match — any shard for this
    // request can contribute buckets.
    try {
        const parsed = readJSON(shardFile) as { meta?: ShardMeta; candles?: Candle[] } | null;
        const meta = parsed?.meta || {};
        if (!isMatch(meta, requestKey)) return null;
        // Canonical shards must carry the current OHLC convention version.
        // Foreign legacy inverse shards are exempt: they were written by
        // direct inverse fetches (direct first/last-trade convention), and
        // the migration transform now reciprocates them correctly.
        if (requireOhlcVersion && meta.ohlcVersion !== SHARD_OHLC_VERSION) return null;
        if (!parsed || !Array.isArray(parsed.candles)) return null;
        const rangeGte = Date.parse(String(meta.timeRange?.gte || ''));
        const rangeLte = Date.parse(String(meta.timeRange?.lte || ''));
        const gte = Number.isFinite(rangeGte) ? rangeGte : null;
        const lte = Number.isFinite(rangeLte) ? rangeLte : null;
        // Ranges actually queried to produce these candles. Pre-fix files
        // predate sub-range fetches (full-window only), so their timeRange
        // claim is exact and serves as the fallback.
        // `at` = when the covering query actually ran. Shards written before
        // timestamps were recorded carry none, so the FILE's own write time
        // stands in: `persistShardFile` stamps `fetchedAt` at flush time and
        // the data in that file was queried in the same run, so the real query
        // time is at most one run-duration earlier. That optimism is minutes
        // against the settle lag and only touches the run's own tail; the
        // alternative — treating those spans as unverifiable — poisons the
        // whole window (see planWindowReuse) and silently disables the
        // late-indexing refresh on every cache that has one old shard.
        const fileAt = timestampMs(meta?.fetchedAt);
        const spanAt = (q: unknown) => verifiedAt(q) ?? fileAt;
        const queried: QueriedRange[] = Array.isArray(meta.queriedRanges)
            ? meta.queriedRanges
                .filter((q: unknown) => Number.isFinite(Number((q as { gte?: unknown })?.gte)) && Number.isFinite(Number((q as { lte?: unknown })?.lte)))
                .map((q: unknown) => ({ gte: Number((q as { gte?: unknown }).gte), lte: Number((q as { lte?: unknown }).lte), at: spanAt(q) }))
            : (gte !== null && lte !== null ? [{ gte, lte, at: fileAt }] : []);
        return {
            candles: parsed.candles,
            fetchedAt: meta.fetchedAt || null,
            file: shardFile,
            rangeGte: gte,
            rangeLte: lte,
            queried,
        };
    } catch (_) {
        return null;
    }
}

/**
 * Shard-file candidates for a run, canonical first. Both families are listed
 * per month (the inverse flagged `foreign`); `loadBucketCache` picks the
 * canonical shard when it actually validates and falls back to the inverse
 * copy only when it does not — absent, identity-mismatched, or a stale
 * pre-versioning shard. Existence alone must not short-circuit: a v1
 * canonical shard sitting next to a valid legacy inverse shard would
 * otherwise shadow the inverse copy forever and force a full refetch
 * instead of the one-way migration the flush performs.
 */
function cacheEntriesFor(outPath: string, inverse: InverseCacheSource | undefined, range?: { gte: number; lte: number } | null): Array<{ file: string; shardKey: string; foreign: boolean }> {
    const out: Array<{ file: string; shardKey: string; foreign: boolean }> = [];
    const scoped = range && Number.isFinite(range.gte) && Number.isFinite(range.lte);
    if (scoped) {
        for (const shardKey of shardKeysForRange((range as { gte: number }).gte, (range as { lte: number }).lte)) {
            const primary = shardPathFor(outPath, shardKey);
            if (storage.exists(primary)) out.push({ file: primary, shardKey, foreign: false });
            if (!inverse) continue;
            const alt = shardPathFor(inverse.outPath, shardKey);
            if (storage.exists(alt)) out.push({ file: alt, shardKey, foreign: true });
        }
        return out;
    }
    for (const entry of siblingCacheFiles(outPath)) {
        out.push({ ...entry, foreign: false });
    }
    if (inverse) {
        for (const entry of siblingCacheFiles(inverse.outPath)) {
            out.push({ ...entry, foreign: true });
        }
    }
    out.sort((a, b) => (a.file < b.file ? -1 : 1));
    return out;
}

function loadBucketCache(outPath: string, requestKey: unknown, isMatch: (meta: unknown, requestKey: unknown) => boolean, range?: { gte: number; lte: number } | null, inverse?: InverseCacheSource): BucketCache {
    const byTs = new Map<number, Candle>();
    const fileCover: FileCover[] = [];
    const shards: Array<{ file: string; shardKey: string; candles: Candle[]; queried: QueriedRange[]; foreign?: boolean }> = [];
    let files = 0;
    const entries = cacheEntriesFor(outPath, inverse, range);
    // Canonical first, inverse only as a validated fallback: a foreign shard
    // is read solely for months whose canonical shard did not validate
    // (absent, identity mismatch, or stale OHLC version). One accepted
    // shard per month keeps the two orientations from being merged bucket
    // by bucket — the inverse copy migrates wholesale on flush instead.
    const acceptedShardKeys = new Set<string>();
    const accept = (entry: { file: string; shardKey: string; foreign: boolean }): boolean => {
        const matcher = entry.foreign && inverse ? inverse.isMatch : isMatch;
        const raw = readShardFile(entry.file, requestKey, matcher, !entry.foreign);
        if (!raw) return false;
        const shard = entry.foreign && inverse
            ? { ...raw, candles: inverse.toRequest(raw.candles) }
            : raw;
        files += 1;
        acceptedShardKeys.add(entry.shardKey);
        fileCover.push({ gte: shard.rangeGte, lte: shard.rangeLte, count: shard.candles.length, queried: shard.queried });
        for (const c of shard.candles) {
            if (!Array.isArray(c)) continue;
            const ts = Number(c[0]);
            if (!Number.isFinite(ts)) continue;
            const prev = byTs.get(ts);
            if (!prev || Number(c[5] || 0) > Number(prev[5] || 0)) byTs.set(ts, c);
        }
        shards.push({ file: entry.file, shardKey: entry.shardKey, candles: shard.candles.filter((c): c is Candle => Array.isArray(c)), queried: shard.queried, foreign: entry.foreign });
        return true;
    };
    for (const entry of entries) {
        if (!entry.foreign) accept(entry);
    }
    for (const entry of entries) {
        if (entry.foreign && !acceptedShardKeys.has(entry.shardKey)) accept(entry);
    }
    return { byTs, files, fileCover, shards };
}

function cachedCandlesInRange(localCache: BucketCache, gteMs: number, lteMs: number): Candle[] {
    const out: Candle[] = [];
    for (const [ts, c] of localCache.byTs) {
        if (ts >= gteMs && ts <= lteMs) out.push(c);
    }
    out.sort((a, b) => Number(a[0]) - Number(b[0]));
    return out;
}

// ─── Queried-range set ops ────────────────────────────────────────────────────
// Coverage provenance: normalize recorded spans (sort, merge overlapping or
// bucket-adjacent) so growth checks and absorption decisions are exact.
// A span also carries the time its covering query RAN (`at`), which is what
// makes the tail refresh incremental: extent says "we asked", `at` says "and
// the answer is still current".

/**
 * How settled a window is, given the recorded coverage.
 *
 * A bucket is settled when some recorded query covering it ran at least
 * `lagMs` after the bucket closed — late indexing has certainly landed by
 * then, so re-querying it can only re-confirm cached data. Returns
 * `hasTimestamps: false` when no coverage carries a verification time (all
 * pre-`at` shards), which tells the caller to fall back to the fixed window.
 * Otherwise `firstUnsettled` is the earliest bucket that still needs a query
 * (null when the whole window is settled).
 */
function settleCoverage(opts: { gteMs: number; lteMs: number; bucketMs: number; queried: QueriedRange[]; lagMs: number }): { hasTimestamps: boolean; firstUnsettled: number | null } {
    const { gteMs, lteMs, bucketMs, lagMs } = opts;
    const spans = (opts.queried || []).filter((q) => q && Number.isFinite(Number(q.gte)) && Number.isFinite(Number(q.lte)));
    const hasTimestamps = spans.some((q) => verifiedAt(q) != null);
    if (!hasTimestamps) return { hasTimestamps: false, firstUnsettled: null };
    const first = Math.floor(gteMs / bucketMs) * bucketMs;
    const last = Math.floor(lteMs / bucketMs) * bucketMs;
    for (let ts = first; ts <= last; ts += bucketMs) {
        let settled = false;
        for (const q of spans) {
            if (q.gte > ts || q.lte < ts) continue;
            const at = verifiedAt(q);
            if (at != null && at >= ts + bucketMs + lagMs) { settled = true; break; }
        }
        if (!settled) return { hasTimestamps: true, firstUnsettled: ts };
    }
    return { hasTimestamps: true, firstUnsettled: null };
}

function addUtcMonths(date: Date, months: number): Date {
    const result = new Date(date.getTime());
    const day = result.getUTCDate();
    result.setUTCDate(1);
    result.setUTCMonth(result.getUTCMonth() + months);
    const lastDay = new Date(Date.UTC(
        result.getUTCFullYear(),
        result.getUTCMonth() + 1,
        0
    )).getUTCDate();
    result.setUTCDate(Math.min(day, lastDay));
    return result;
}

/** First instant of the UTC month after `date`. */
function nextUtcMonthStart(date: Date): Date {
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1));
}

/** True when `date` sits exactly on a UTC month start (midnight, day 1). */
function isUtcMonthStart(date: Date): boolean {
    return date.getUTCDate() === 1
        && date.getUTCHours() === 0
        && date.getUTCMinutes() === 0
        && date.getUTCSeconds() === 0
        && date.getUTCMilliseconds() === 0;
}

function normalizeDateInput(raw: unknown, label: unknown): Date {
    const ms = Date.parse(String(raw || ''));
    if (!Number.isFinite(ms)) {
        throw new Error(`Invalid ${label} date: ${raw}`);
    }
    return new Date(ms);
}

function buildFetchWindowsFromRange(timeRange: { gte?: unknown; lte?: unknown }, chunkMonths: number): Array<{ gte: string; lte: string }> {
    const start = normalizeDateInput(timeRange.gte, 'start');
    const end = normalizeDateInput(timeRange.lte, 'end');

    if (start >= end) {
        throw new Error(`Invalid fetch range: ${start.toISOString()} must be earlier than ${end.toISOString()}`);
    }

    const step = Number.isFinite(Number(chunkMonths)) && Number(chunkMonths) >= 1
        ? Math.floor(Number(chunkMonths))
        : 1;

    // Interior window boundaries snap to UTC month starts — the same grid the
    // storage shards use — so a window maps onto whole calendar months instead
    // of straddling two of them. The requested start/end stay exact: only the
    // first window can be short (a mid-month start), and the last is clipped
    // to `end`.
    const windows: Array<{ gte: string; lte: string }> = [];
    let cursor = start;
    while (cursor < end) {
        const next = isUtcMonthStart(cursor)
            ? addUtcMonths(cursor, step)
            : nextUtcMonthStart(cursor);
        const windowEnd = next < end ? next : end;
        windows.push({
            gte: cursor.toISOString(),
            lte: windowEnd.toISOString(),
        });
        cursor = windowEnd;
    }

    return windows;
}

function findMissingBucketRanges(gteMs: number, lteMs: number, bucketMs: number, haveTs: Set<number>): GapRange[] {
    const first = Math.floor(gteMs / bucketMs) * bucketMs;
    const last = Math.floor(lteMs / bucketMs) * bucketMs;
    const missing: GapRange[] = [];
    let runStart: number | null = null;
    for (let ts = first; ts <= last; ts += bucketMs) {
        if (haveTs.has(ts)) {
            if (runStart !== null) {
                missing.push({ gte: runStart, lte: ts - bucketMs, hours: Math.round((ts - runStart) / bucketMs) });
                runStart = null;
            }
        } else if (runStart === null) {
            runStart = ts;
        }
    }
    if (runStart !== null) {
        missing.push({ gte: runStart, lte: last, hours: Math.round((last - runStart) / bucketMs) + 1 });
    }
    return missing;
}

/**
 * Merge gap ranges that sit closer together than `toleranceBuckets`, so a
 * cluster of one-bucket holes costs one query instead of one per hole. Only
 * the bounding span widens (the buckets in between get queried too — they are
 * local anyway, so the over-claim is harmless), and input order is preserved.
 */
function mergeGapRanges(missing: GapRange[], bucketMs: number, toleranceBuckets: number): GapRange[] {
    const tolMs = Number.isFinite(bucketMs) && bucketMs > 0 ? bucketMs * Math.max(0, toleranceBuckets || 0) : 0;
    const out: GapRange[] = [];
    for (const m of missing || []) {
        if (!m) continue;
        const prev = out[out.length - 1];
        if (prev && m.gte <= prev.lte + tolMs) {
            if (m.lte > prev.lte) {
                prev.lte = m.lte;
                prev.hours = Math.round((m.lte - prev.gte) / bucketMs) + 1;
            }
        } else {
            out.push({ gte: m.gte, lte: m.lte, hours: m.hours });
        }
    }
    return out;
}

function pruneImmutableGaps(missing: GapRange[], fileCover: FileCover[], nowMs: number = Date.now()): GapRange[] {
    const settleBeforeMs = nowMs - GAP_SETTLE_HORIZON_MS;
    return missing.filter((m) => {
        // Absence of local buckets is NEVER proof of emptiness: stray
        // buckets from a sibling window's file (e.g. boundary over-fetch)
        // must not vouch for anything. Only queriedRanges count.
        // (A former "leading no-trade gap" heuristic pruned everything
        // before the first local bucket; it once certified a whole month
        // as empty from 5 stray boundary buckets of the next window.)
        // Coverage comes from meta.queriedRanges, not the file's overall
        // timeRange: a shard rewritten from reused buckets plus sub-range
        // fetches only proves its fetched sub-ranges empty, never the
        // ranges it merely copied forward.
        // Immutability is judged per GAP, not per window: a month-old gap at
        // the leading edge of the newest window is exactly as settled as one
        // in a fully past window, and a window-level test could never prune it
        // (that gap was re-queried on every single run). Gaps ending inside
        // the horizon are always kept — recent buckets may still gain
        // late-indexed trades.
        if (m.lte >= settleBeforeMs) return true;
        for (const f of fileCover) {
            for (const q of f.queried || []) {
                if (q.gte <= m.gte && q.lte >= m.lte) return false;
            }
        }
        return true;
    });
}

/**
 * Hour-precise query plan for dated coverage: the bucket ranges that still
 * need a query. A bucket needs one iff no recorded query covering it ran at
 * least TAIL_SETTLE_LAG_MS after it closed — regardless of whether a candle
 * is cached for it. Present-but-unsettled buckets may still gain
 * late-indexed trades; absent-but-unsettled buckets were either never
 * queried or queried before their indexing lag expired. Settled buckets
 * (present with real or materialized candles, absent proven empty) are
 * never re-queried. This one predicate replaces the old combination of
 * missing-bucket pruning and the tail-only refresh widening.
 */
function findNeededBucketRanges(gteMs: number, lteMs: number, bucketMs: number, spans: QueriedRange[]): GapRange[] {
    const segments = canonicalizeQueriedRanges(spans, bucketMs, TAIL_SETTLE_LAG_MS);
    const first = Math.floor(gteMs / bucketMs) * bucketMs;
    const last = Math.floor(lteMs / bucketMs) * bucketMs;
    const needed: GapRange[] = [];
    let runStart: number | null = null;
    let segIdx = 0;
    for (let ts = first; ts <= last; ts += bucketMs) {
        while (segIdx < segments.length && segments[segIdx].lte < ts) segIdx += 1;
        const seg = segIdx < segments.length ? segments[segIdx] : null;
        const at = seg && seg.gte <= ts ? verifiedAt(seg) : null;
        const settled = at != null && at >= ts + bucketMs + TAIL_SETTLE_LAG_MS;
        if (settled) {
            if (runStart !== null) {
                needed.push({ gte: runStart, lte: ts - bucketMs, hours: Math.round((ts - runStart) / bucketMs) });
                runStart = null;
            }
        } else if (runStart === null) {
            runStart = ts;
        }
    }
    if (runStart !== null) {
        needed.push({ gte: runStart, lte: last, hours: Math.round((last - runStart) / bucketMs) + 1 });
    }
    return needed;
}

/**
 * Materialize zero-volume carry-forward candles for buckets a complete
 * fetch proved empty (no trades returned for them). Fetchers skip leading
 * buckets of a sub-range (no baseline price in-range) and return nothing
 * for a fully empty sub-range, which left those buckets "missing" and
 * re-queried on every run. Seeding from the previous known close — in this
 * window's candles, or the immediately preceding bucket in the local cache
 * — gives them the same
 * synthesized-candle representation internal gaps already get, so the
 * settle rule above then governs them like every other bucket. Only
 * predecessor seeding is used: buckets before the first known close stay
 * absent (settled coverage still proves them empty without a query), which
 * preserves the fetchers' existing leading-edge output shape.
 */
function materializeMissingBuckets(candles: Candle[], opts: { gteMs: number; lteMs: number; bucketMs: number; seedByTs: Map<number, Candle> }): Candle[] {
    const { gteMs, lteMs, bucketMs, seedByTs } = opts;
    if (!(Number.isFinite(bucketMs) && bucketMs > 0)) return candles;
    const byTs = new Map<number, Candle>();
    for (const c of candles) {
        if (Array.isArray(c) && Number.isFinite(Number(c[0]))) byTs.set(Number(c[0]), c);
    }
    // Predecessor seed from outside the window: only the immediately
    // preceding bucket counts (the previous window's last close). A stale
    // stray bucket from much earlier in the shard must not fabricate a
    // whole empty window at its price.
    let carry: number | null = null;
    let seedTs = -Infinity;
    for (const [ts, c] of seedByTs) {
        if (ts >= gteMs - bucketMs && ts < gteMs && ts > seedTs && Number.isFinite(Number(c[4]))) { seedTs = ts; carry = Number(c[4]); }
    }
    const first = Math.floor(gteMs / bucketMs) * bucketMs;
    const last = Math.floor(lteMs / bucketMs) * bucketMs;
    const out: Candle[] = [];
    for (let ts = first; ts <= last; ts += bucketMs) {
        const known = byTs.get(ts);
        if (known) {
            carry = Number(known[4]);
            out.push(known);
        } else if (carry != null && Number.isFinite(carry) && carry > 0) {
            out.push([ts, carry, carry, carry, carry, 0]);
        }
    }
    // Candles outside the window grid (boundary over-fetch) stay in the
    // output exactly as fetched — clamping is the caller's job, and the
    // sub-range path already clamps before calling this.
    for (const c of candles) {
        const ts = Number(c?.[0]);
        if (!Number.isFinite(ts) || ts < first || ts > last) out.push(c);
    }
    out.sort((a, b) => Number(a[0]) - Number(b[0]));
    return out;
}

function persistShardFile(shardFile: string, meta: ShardMeta, candles: Candle[]): void {
    const payload = {
        meta: {
            ...meta,
            ohlcVersion: SHARD_OHLC_VERSION,
            candleCount: candles.length,
            firstTs: candles.length > 0 ? new Date(Number(candles[0][0])).toISOString() : null,
            lastTs: candles.length > 0 ? new Date(Number(candles[candles.length - 1][0])).toISOString() : null,
        },
        candles,
    };
    storage.writeJSON(shardFile, payload);
}

function candlesEqual(a: Candle[], b: Candle[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        const x = a[i];
        const y = b[i];
        if (!Array.isArray(x) || !Array.isArray(y) || x.length !== y.length) return false;
        for (let j = 0; j < x.length; j++) {
            if (Number(x[j]) !== Number(y[j])) return false;
        }
    }
    return true;
}

/**
 * Reuse plan for one window: buckets already on disk + the ranges that still
 * need querying. With dated coverage the plan is hour-precise for EVERY
 * window: `missing` holds exactly the buckets no query has settled yet
 * (present or absent — see findNeededBucketRanges), so new hours, the
 * incomplete current hour, and not-yet-settled buckets are queried once
 * each and then never again. Coverage with no verification times at all
 * (pre-`at` shards that also lack a write time) keeps the legacy plan:
 * presence trusted, absent gaps pruned by coverage age, tail refreshed
 * over the fixed window. When `allowSubFetch` is false (data with
 * cross-range state the fetcher cannot seed), the legacy tail widening is
 * skipped and the caller must take full-window fetches for whatever the
 * plan still needs — reuse (zero queries) still applies.
 */
function planWindowReuse(localCache: BucketCache, opts: { gteMs: number; lteMs: number; bucketMs: number; isTail: boolean; allowSubFetch?: boolean; nowMs?: number }) {
    const { gteMs, lteMs, bucketMs, isTail } = opts;
    const allowSubFetch = opts.allowSubFetch !== false;
    const nowMs = opts.nowMs != null ? opts.nowMs : Date.now();
    const valid = Number.isFinite(gteMs) && Number.isFinite(lteMs) && Number.isFinite(bucketMs) && bucketMs > 0;
    const reusable = valid
        ? cachedCandlesInRange(localCache, gteMs, lteMs)
        : [];
    const spans = valid ? allQueriedRanges(localCache.fileCover) : [];
    const hasDatedCoverage = valid && spans.some((q) => q.lte >= gteMs && q.gte <= lteMs && verifiedAt(q) != null);
    let missing: GapRange[];
    if (hasDatedCoverage) {
        missing = findNeededBucketRanges(gteMs, lteMs, bucketMs, spans);
        const missingHours = missing.reduce((sum, m) => sum + m.hours, 0);
        const windowHours = Math.max(1, Math.round((lteMs - gteMs) / bucketMs));
        return { reusable, missing, missingHours, windowHours, inputsValid: valid };
    }
    missing = valid
        ? findMissingBucketRanges(gteMs, lteMs, bucketMs, new Set(reusable.map((c) => Number(c[0]))))
        : [];
    // Immutable history (pruned again after the tail widening below, which
    // reintroduces the leading gap via its refresh set).
    const prune = () => {
        missing = pruneImmutableGaps(missing, localCache.fileCover, nowMs);
    };
    prune();
    // Late-indexing guard for the legacy undated path: the newest window
    // re-fetches a bounded trailing window, since no per-bucket settle
    // verdict exists without verification times.
    if (allowSubFetch && isTail && reusable.length > 0) {
        const settle = settleCoverage({
            gteMs, lteMs, bucketMs,
            queried: allQueriedRanges(localCache.fileCover),
            lagMs: TAIL_SETTLE_LAG_MS,
        });
        // Refresh start, widest case last:
        //   no timestamps      -> the bounded 48h fallback,
        //   everything settled -> no refresh at all,
        //   unsettled tail     -> the earliest unsettled bucket, but never
        //     earlier than 48h. An unsettled bucket older than the legacy
        //     window is past any plausible indexing lag, and letting it pull
        //     the boundary back (a coverage hole after span compaction, an
        //     undatable span, a hand-written file) would re-query weeks of
        //     settled history on every run. The clamp also covers the old
        //     `firstUnsettled <= gte` fallback: when the window begins
        //     unsettled, `max` lands on the 48h floor rather than switching
        //     the late-indexing refresh off.
        const fallbackFromMs = lteMs - TAIL_REFRESH_HOURS * 3600 * 1000;
        const refreshFromMs = settle.hasTimestamps
            ? (settle.firstUnsettled == null
                ? lteMs + bucketMs
                : Math.max(settle.firstUnsettled, fallbackFromMs))
            : fallbackFromMs;
        if (refreshFromMs > gteMs && refreshFromMs <= lteMs) {
            const refreshSet = new Set(
                reusable.filter((c) => Number(c[0]) < refreshFromMs).map((c) => Number(c[0])),
            );
            const refreshed = findMissingBucketRanges(gteMs, lteMs, bucketMs, refreshSet);
            // Only widen, never narrow: keep previously-missing buckets.
            const seen = new Set(missing.map((m) => `${m.gte}-${m.lte}`));
            for (const m of refreshed) {
                if (!seen.has(`${m.gte}-${m.lte}`)) missing.push(m);
            }
            missing.sort((a, b) => a.gte - b.gte);
            prune();
        }
    }
    const missingHours = missing.reduce((sum, m) => sum + m.hours, 0);
    const windowHours = valid ? Math.max(1, Math.round((lteMs - gteMs) / bucketMs)) : 1;
    return { reusable, missing, missingHours, windowHours, inputsValid: valid };
}

// ─── Shared progress output ───────────────────────────────────────────────────
// Both fetch modes (pool and feed windows) print the same per-window
// lines so the output is comparable: one line per cached/reused window and
// one line per executed range query.
function formatWindowLine(unit: string, index: number, total: number, gte: string, lte: string, detail = '') {
    return `  ${unit} ${index}/${total}: ${gte} → ${lte}${detail ? ` ${detail}` : ''}`;
}

/** Compact progress line (`Window 1/3  2026-01-10 → 2026-02-01 · cached`): date-only range, one short status word. */
function formatShortWindowLine(index: number, total: number, gte: string, lte: string, detail: string) {
    return `  Window ${index}/${total}  ${String(gte).slice(0, 10)} → ${String(lte).slice(0, 10)} · ${detail}`;
}

/**
 * Per-range fetch budget shared by every cached candle fetcher (pool, book,
 * feed). Retries a failing range up to `attempts` times with linear backoff
 * and an optional per-attempt timeout (aborted via signal passed as the 4th
 * fetchRange argument — fetchers that ignore it simply get no abort).
 * Defaults (attempts 1, no timeout) preserve the old single-shot behavior.
 */
async function fetchRangeWithRetry(
    fetchRange: (gteIso: string, lteIso: string, window: unknown, signal?: AbortSignal) => Promise<Candle[] | FetchRangeResult>,
    opts: {
        gte: string;
        lte: string;
        window: unknown;
        label: string;
        attempts?: number;
        backoffBaseMs?: number;
        timeoutMs?: number;
        /** External abort (e.g. a sibling sub-fetch failed): linked into
         * every attempt's signal and stops the retry loop immediately. */
        signal?: AbortSignal;
        onRetry?: (info: { attempt: number; attempts: number; backoffMs: number; error: unknown; gte: string; lte: string }) => void;
    }
): Promise<{ candles: Candle[] | FetchRangeResult; attempts: number }> {
    const attempts = Number.isFinite(Number(opts.attempts)) && Number(opts.attempts) >= 1 ? Math.floor(Number(opts.attempts)) : 1;
    const backoffBaseMs = Number.isFinite(Number(opts.backoffBaseMs)) && Number(opts.backoffBaseMs) >= 0 ? Number(opts.backoffBaseMs) : 0;
    const timeoutMs = Number.isFinite(Number(opts.timeoutMs)) && Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : 0;
    const externalSignal = opts.signal;
    let lastErr: unknown = null;
    for (let attempt = 1; attempt <= attempts; attempt++) {
        if (externalSignal?.aborted) {
            throw externalSignal.reason ?? new Error(`${opts.label} aborted`);
        }
        // Per-attempt signal: the external one verbatim, or linked to a
        // timeout controller that also aborts when the external signal fires.
        let signal: AbortSignal | undefined = externalSignal;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let timedOut = false;
        let onExternalAbort: (() => void) | null = null;
        const timeoutMessage = `${opts.label} timed out after ${Math.round(timeoutMs / 1000)}s`;
        if (timeoutMs > 0) {
            const controller = new AbortController();
            signal = controller.signal;
            if (externalSignal) {
                onExternalAbort = () => controller.abort(externalSignal.reason);
                if (externalSignal.aborted) controller.abort(externalSignal.reason);
                else externalSignal.addEventListener('abort', onExternalAbort, { once: true });
            }
            timer = setTimeout(() => {
                timedOut = true;
                controller.abort(new Error(timeoutMessage));
            }, timeoutMs);
        }
        try {
            const candles = await fetchRange(opts.gte, opts.lte, opts.window, signal);
            return { candles, attempts: attempt };
        } catch (err) {
            lastErr = timedOut && (getErrorName(err) === 'AbortError' || getErrorMessage(err) === timeoutMessage)
                ? new Error(timeoutMessage)
                : err;
            // External abort (sibling failure): propagate at once, no retry.
            if (externalSignal?.aborted) throw lastErr;
            if (attempt < attempts) {
                const backoffMs = backoffBaseMs * attempt;
                try { opts.onRetry?.({ attempt, attempts, backoffMs, error: lastErr, gte: opts.gte, lte: opts.lte }); } catch (_) { /* logging must never fail the fetch */ }
                if (backoffMs > 0) {
                    if (externalSignal) {
                        // Abort-aware backoff: a sibling failure during the
                        // sleep resolves it immediately; the loop head then
                        // throws the external reason instead of retrying.
                        await new Promise<void>((resolve) => {
                            const onAbort = (): void => {
                                clearTimeout(timer);
                                resolve();
                            };
                            const timer = setTimeout(() => {
                                externalSignal.removeEventListener('abort', onAbort);
                                resolve();
                            }, backoffMs);
                            if (externalSignal.aborted) onAbort();
                            else externalSignal.addEventListener('abort', onAbort, { once: true });
                        });
                    } else {
                        await sleepMs(backoffMs);
                    }
                }
            }
        } finally {
            if (timer) clearTimeout(timer);
            if (externalSignal && onExternalAbort) externalSignal.removeEventListener('abort', onExternalAbort);
        }
    }
    throw lastErr;
}

async function fetchRangeLogged(fetchRange: (gteIso: string, lteIso: string, window?: unknown, signal?: AbortSignal) => Promise<Candle[] | FetchRangeResult>, opts: { unit: string; index: number; total: number; gte: string; lte: string; note?: string; window?: unknown; signal?: AbortSignal; quiet?: boolean; retry?: { attempts?: number; backoffBaseMs?: number; timeoutMs?: number; onRetry?: (info: { attempt: number; attempts: number; backoffMs: number; error: unknown; gte: string; lte: string }) => void } }): Promise<{ candles: Candle[]; complete: boolean }> {
    const startMs = Date.now();
    const label = `${opts.unit} ${opts.index}/${opts.total}`;
    const { candles: raw, attempts } = await fetchRangeWithRetry(fetchRange, {
        gte: opts.gte,
        lte: opts.lte,
        window: opts.window,
        label,
        attempts: opts.retry?.attempts,
        backoffBaseMs: opts.retry?.backoffBaseMs,
        timeoutMs: opts.retry?.timeoutMs,
        signal: opts.signal,
        onRetry: opts.retry?.onRetry,
    });
    // A fetcher may return { candles, complete: false } for a partial result
    // (e.g. one swap direction failed). Partial candles are still merged
    // into this run's output, but the caller must not persist them as full
    // coverage — otherwise the missing side would never be re-queried.
    const complete = !Array.isArray(raw) && raw?.complete === false ? false : true;
    const candles = Array.isArray(raw) ? raw : (raw?.candles ?? []);
    const attemptNote = attempts > 1 ? ` (attempt ${attempts})` : '';
    const partialNote = complete ? '' : ' (partial — not cached)';
    const note = opts.note ? `${opts.note}` : '';
    if (!opts.quiet) console.log(formatWindowLine(opts.unit, opts.index, opts.total, opts.gte, opts.lte, `-> ${candles.length} candles (${((Date.now() - startMs) / 1000).toFixed(1)}s)${attemptNote}${partialNote}${note}`));
    return { candles, complete };
}

function sortedCandles(byTs: Map<number, Candle>): Candle[] {
    return [...byTs.values()].sort((a, b) => Number(a[0]) - Number(b[0]));
}

/**
 * Run windows with bucket-level reuse against month-shard storage. `windows`
 * entries are `{ index, gte, lte }` (1-based index, fetch-planning splits —
 * `chunkMonths` controls query batching only, never file layout). Returns
 * merged candles clipped to the requested windows.
 *
 * Fetch policy per window: exact reuse when nothing is missing, sub-range
 * queries merged over local when gaps are small (and `allowSubFetch`), else
 * one full-window fetch merged over local. Fresh data wins collisions by
 * volume/count, output is clamped to the window and sorted. A window whose
 * fetch reports partial (`{ candles, complete: false }`) is merged into
 * this run's output but NOT persisted, so the missing side is re-queried
 * on the next run instead of being baked in as gap-filled zeros.
 *
 * Persistence is per shard and write-on-change only: a shard file is
 * rewritten solely when it gains buckets or query coverage. Reuse-only runs
 * touch nothing on disk.
 */
async function runCachedWindows(opts: RunCachedWindowsOptions): Promise<Candle[]> {
    const { windows, outPath, requestKey, isMatch, metaForWindow, fetchRange, bucketMs } = opts;
    const allowSubFetch = opts.allowSubFetch !== false;
    const nowMs = opts.nowMs != null ? opts.nowMs : Date.now();
    const total = windows.length;
    const retry = {
        attempts: opts.fetchAttempts,
        backoffBaseMs: opts.fetchBackoffBaseMs,
        timeoutMs: opts.fetchTimeoutMs,
        onRetry: opts.onFetchRetry,
    };
    // Compact per-window progress (quiet + shortWindows): one short line per
    // completed window, so a long fetch still shows progress without the
    // full-format lines.
    const shortWindows = !!opts.quiet && !!opts.shortWindows;

    const bounds = windows.map((w) => ({
        gte: Date.parse(String(w.gte)),
        lte: Date.parse(String(w.lte)),
    }));
    const finiteBounds = bounds.every((b) => Number.isFinite(b.gte) && Number.isFinite(b.lte));
    const overall = finiteBounds && bounds.length > 0
        ? { gte: Math.min(...bounds.map((b) => b.gte)), lte: Math.max(...bounds.map((b) => b.lte)) }
        : null;

    // Scoped load: only shards overlapping the run are opened — extended
    // one bucket before the first window so the predecessor bucket a
    // leading empty stretch seeds from is present even when the window
    // starts exactly at a month boundary (its shard would otherwise not
    // be opened and the leading buckets would stay absent-but-settled).
    const loadRange = overall && Number.isFinite(bucketMs) && bucketMs > 0
        ? { gte: overall.gte - bucketMs, lte: overall.lte }
        : overall;
    const localCache = loadBucketCache(outPath, requestKey, isMatch, loadRange, opts.inverse);
    if (localCache.files > 0 && !opts.quiet) {
        console.log(`  Local cache: ${localCache.files} file(s), ${localCache.byTs.size} buckets — fetching only what is missing`);
    }

    // In-memory shard states for every month the run touches, seeded from
    // whatever shard files already exist.
    const shardStates = new Map<string, {
        key: string; file: string;
        candles: Map<number, Candle>;
        queried: QueriedRange[];
        pendingQueried: QueriedRange[];
    }>();
    if (overall) {
        for (const key of shardKeysForRange(overall.gte, overall.lte)) {
            const file = shardPathFor(outPath, key);
            const existing = localCache.shards.find((s) => s.shardKey === key);
            const candles = new Map<number, Candle>();
            if (existing) {
                for (const c of existing.candles) {
                    const ts = Number(c[0]);
                    if (Number.isFinite(ts)) candles.set(ts, c);
                }
            }
            shardStates.set(key, {
                key, file, candles,
                queried: canonicalizeQueriedRanges(existing?.queried ?? [], bucketMs, TAIL_SETTLE_LAG_MS),
                pendingQueried: [],
            });
        }
    }

    const noteCompletedWindow = (gteMs: number, lteMs: number, candles: Candle[], queried: QueriedRange[]) => {
        // Later windows plan against what earlier windows proved: fresh
        // buckets join the pool and fresh coverage joins the cover, so a
        // re-query inside one run never fetches the same span twice.
        // Only complete windows feed this — partial data stays in this
        // run's output and is re-queried next run.
        for (const c of candles) {
            if (!Array.isArray(c)) continue;
            const ts = Number(c[0]);
            if (!Number.isFinite(ts)) continue;
            const prev = localCache.byTs.get(ts);
            if (!prev || Number(c[5] || 0) > Number(prev[5] || 0)) localCache.byTs.set(ts, c);
        }
        if (queried.length > 0) {
            localCache.fileCover.push({ gte: gteMs, lte: lteMs, count: candles.length, queried });
        }
        // Fan window results out to the shards they fall in.
        for (const state of shardStates.values()) {
            const { start, end } = shardBoundsForKey(state.key);
            for (const c of candles) {
                const ts = Number(c[0]);
                if (!Number.isFinite(ts) || ts < start || ts >= end) continue;
                const prev = state.candles.get(ts);
                if (!prev || Number(c[5] || 0) > Number(prev[5] || 0)) state.candles.set(ts, c);
            }
            for (const q of queried) {
                const clipped = clipRangeTo(q, start, end);
                if (clipped) state.pendingQueried.push(clipped);
            }
        }
    };

    let merged: Candle[] = [];
    for (const windowEntry of windows) {
        const tag = formatWindowLine('Window', windowEntry.index, total, windowEntry.gte, windowEntry.lte);
        const logShortWindow = (detail: string): void => {
            if (!shortWindows) return;
            clearProgressLine(true);
            console.log(formatShortWindowLine(windowEntry.index, total, windowEntry.gte, windowEntry.lte, detail));
        };
        let shortDetail = 'fetched';
        const gteMs = Date.parse(String(windowEntry.gte));
        const lteMs = Date.parse(String(windowEntry.lte));

        const plan = planWindowReuse(localCache, {
            gteMs, lteMs, bucketMs,
            isTail: windowEntry.index === total,
            allowSubFetch, nowMs,
        });
        const { reusable, missing, windowHours, inputsValid } = plan;
        // Gap clusters closer than GAP_MERGE_TOLERANCE_BUCKETS collapse into
        // one query. When too many ranges remain, the tolerance doubles
        // (merging neighboring gaps into wider spans, re-querying the
        // present buckets between them) rather than escalating to a
        // full-window fetch: querying only the merged spans is never more
        // expensive than the window, and usually far cheaper.
        let mergeTolerance = GAP_MERGE_TOLERANCE_BUCKETS;
        let subRanges = mergeGapRanges(missing, bucketMs, mergeTolerance);
        while (subRanges.length > MAX_SUBFETCH_RANGES && mergeTolerance <= windowHours) {
            mergeTolerance *= 2;
            subRanges = mergeGapRanges(missing, bucketMs, mergeTolerance);
        }
        const subRangeHours = subRanges.reduce((sum, m) => sum + m.hours, 0);
        const reusableNote = reusable.length > 0 ? `, ${reusable.length} buckets local` : '';
        if (inputsValid && missing.length === 0 && (reusable.length > 0 || localCache.files > 0)) {
            if (!opts.quiet) console.log(`${tag} (reused ${reusable.length} local buckets, nothing missing)`);
            logShortWindow('cached');
            // Reuse is read-only: shard files already hold these buckets, so
            // nothing is rewritten. Settled-but-absent buckets (proven empty
            // by a past complete fetch, never materialized then) still join
            // the RETURNED output as predecessor-seeded zero-volume candles
            // so historical re-runs present the same shape as fetched ones;
            // they persist on the next fetching run's materialize+flush.
            // Bound synthesis at the last PRESENT bucket: the window's lte
            // is an inclusive bucket start on the fetch path (fetchers
            // over-fetch it), but the reuse plan's bucket grid may end at
            // the last present bucket — synthesizing past it would invent
            // a bucket the plan never counted as missing.
            const lastReusableTs = reusable.reduce((mx, c) => Math.max(mx, Number(c[0]) || 0), gteMs);
            const reusableMaterialized = reusable.length > 0
                ? materializeMissingBuckets(reusable, { gteMs, lteMs: lastReusableTs, bucketMs, seedByTs: localCache.byTs })
                : reusable;
            merged = merged.length === 0
                ? reusableMaterialized
                : (mergeCandles(merged, reusableMaterialized, { onCollision: higherVolumeWins }) as Candle[]);
            continue;
        }

        let candles: Candle[];
        let queriedRanges: QueriedRange[] = [];
        // A partial sub-range makes the whole window partial: gap-filled
        // buckets from the surviving side would otherwise claim coverage
        // the failed side never earned, baking the skew into the cache.
        let windowComplete = true;
        if (allowSubFetch && reusable.length > 0 && subRanges.length > 0
            && subRangeHours <= windowHours * FULL_FETCH_MERGED_RATIO
            && subRanges.length <= MAX_SUBFETCH_RANGES) {
            // Needed ranges only: query the merged sub-ranges (in parallel,
            // capped), merge over local.
            if (!opts.quiet) console.log(`${tag} (local cover${reusableNote}; fetching ${subRangeHours}h in ${subRanges.length} sub-range(s))`);
            const parts: Array<{ candles: Candle[]; complete: boolean; at: number } | undefined> = new Array(subRanges.length);
            let cursor = 0;
            let failed = false;
            // One abort controller for the whole parallel batch: the first
            // failure aborts every sibling's in-flight fetch and stops its
            // retries, so no orphaned queries keep running after the throw.
            // (`failed` additionally stops idle workers picking new ranges.)
            const batchController = new AbortController();
            const runWorker = async () => {
                while (cursor < subRanges.length && !failed) {
                    const i = cursor++;
                    const m = subRanges[i];
                    // Extend lte past the final bucket start: the ES range is
                    // inclusive and m.lte is a bucket *start*, so without this
                    // the bucket's real trades are cut off and the gap-filler
                    // freezes it as a zero-volume candle. Over-fetch is safe —
                    // merged output is clamped to the window below.
                    let part: Awaited<ReturnType<typeof fetchRangeLogged>>;
                    try {
                        part = await fetchRangeLogged(
                            fetchRange,
                            { unit: 'Window', index: windowEntry.index, total, gte: new Date(m.gte).toISOString(), lte: new Date(m.lte + bucketMs).toISOString(), window: windowEntry, signal: batchController.signal, quiet: opts.quiet, retry },
                        );
                    } catch (err) {
                        failed = true;
                        batchController.abort(err);
                        throw err;
                    }
                    // Claimed coverage is the canonical missing range (a
                    // conservative subset of what was actually queried with the
                    // +1-bucket overlap), stamped per sub-range with the moment
                    // THAT query returned — one shared stamp would date the first
                    // sub-range to the end of the whole loop.
                    parts[i] = { candles: part.candles, complete: part.complete, at: Date.now() };
                }
            };
            await Promise.all(Array.from({ length: Math.min(SUBFETCH_CONCURRENCY, subRanges.length) }, () => runWorker()));
            let mergedLocal: Candle[] = reusable.slice();
            for (let i = 0; i < subRanges.length; i++) {
                const part = parts[i] as { candles: Candle[]; complete: boolean; at: number };
                if (!part.complete) windowComplete = false;
                mergedLocal = (mergeCandles(mergedLocal, part.candles, { onCollision: higherVolumeWins }) as Candle[]);
                queriedRanges.push({ gte: subRanges[i].gte, lte: subRanges[i].lte, at: part.at });
            }
            // Clamp to the window (drops the one-bucket over-fetch above).
            candles = mergedLocal.filter((c) => Number(c[0]) >= gteMs && Number(c[0]) <= lteMs);
            shortDetail = `fetched ${subRangeHours}h`;
        } else {
            if (reusable.length > 0 && !opts.quiet) {
                console.log(`${tag} (local cover${reusableNote}; gap too large — full window fetch)`);
            }
            const fresh = await fetchRangeLogged(
                fetchRange,
                { unit: 'Window', index: windowEntry.index, total, gte: windowEntry.gte, lte: windowEntry.lte, window: windowEntry, quiet: opts.quiet, retry },
            );
            if (!fresh.complete) windowComplete = false;
            candles = reusable.length > 0
                ? (mergeCandles(reusable, fresh.candles, { onCollision: higherVolumeWins }) as Candle[]).filter((c) => Number(c[0]) >= gteMs && Number(c[0]) <= lteMs).sort((a, b) => Number(a[0]) - Number(b[0]))
                : fresh.candles;
            // Full-window fetch. `at` is deliberately the WALL clock, never
            // `nowMs`: `at` answers "when did this query run", so stamping a
            // backdated test clock would certify old buckets as freshly
            // verified. That also means a backdated-window test sees those
            // buckets as already settled — a property tests must account for.
            queriedRanges = [{ gte: gteMs, lte: lteMs, at: Date.now() }];
            shortDetail = 'fetched full';
        }
        logShortWindow(`${shortDetail}${windowComplete ? '' : ' · partial, not cached'}`);
        if (windowComplete) {
            // Buckets the fetch proved empty but returned no candle for
            // (empty sub-ranges, leading buckets without an in-range
            // baseline) become explicit zero-volume candles seeded from the
            // previous known close, so the next run's settle rule — not a
            // repeated query — governs them. Partial windows never
            // materialize: their holes stay missing and re-queried.
            candles = materializeMissingBuckets(candles, { gteMs, lteMs, bucketMs, seedByTs: localCache.byTs });
            noteCompletedWindow(gteMs, lteMs, candles, queriedRanges);
        } else {
            if (!opts.quiet) console.log(`${tag} (partial — kept for this run, not cached; will re-query next run)`);
        }
        merged = merged.length === 0
            ? candles
            : (mergeCandles(merged, candles, { onCollision: higherVolumeWins }) as Candle[]);
    }

    // Flush: rewrite only shards that gained buckets or coverage. Everything
    // else on disk is already current.
    if (overall) {
        const fetchedAt = new Date().toISOString();
        // O(1) lookup of each shard's loaded candles for the write-on-change
        // comparison below (instead of a linear scan per shard state).
        // Foreign (inverse-orientation) shards deliberately excluded: their
        // buckets are folded into the canonical state below, and counting them
        // as the canonical shard's prior content would suppress the write that
        // performs the migration.
        const loadedShardCandles = new Map(localCache.shards.filter((s) => !s.foreign).map((s) => [s.shardKey, s.candles]));
        for (const state of shardStates.values()) {
            const { start, end } = shardBoundsForKey(state.key);
            // Fold every loaded bucket into its home shard. Presence on disk
            // already makes a bucket reusable, so this preserves the cache's
            // trust semantics when a shard is rewritten.
            for (const [ts, c] of localCache.byTs) {
                if (ts < start || ts >= end) continue;
                const prev = state.candles.get(ts);
                if (!prev || Number(c[5] || 0) > Number(prev[5] || 0)) state.candles.set(ts, c);
            }
            const before = sortedCandles(new Map(
                (loadedShardCandles.get(state.key) || [])
                    .filter((c) => Array.isArray(c) && Number.isFinite(Number(c[0])))
                    .map((c) => [Number(c[0]), c] as [number, Candle]),
            ));
            const after = sortedCandles(state.candles);
            const union = canonicalizeQueriedRanges(state.queried.concat(state.pendingQueried), bucketMs, TAIL_SETTLE_LAG_MS);
            // Retire the legacy inverse-orientation shard for this month once
            // the canonical shard on disk holds everything it contributed:
            // after the fold above, `after` includes every foreign bucket, so
            // a canonical file that already equals `after` (the unchanged path
            // below) or was just rewritten by this flush makes the legacy file
            // redundant. Deleting it here is what makes the migration actually
            // one-way instead of re-reading the inverse family forever. The
            // exists() guard keeps empty legacy shards whose canonical
            // counterpart was never written (their coverage proof is the only
            // copy, so it stays until a real canonical shard exists).
            const retireForeignShard = () => {
                if (!opts.inverse || !storage.exists(state.file)) return;
                const legacyFile = shardPathFor(opts.inverse.outPath, state.key);
                if (legacyFile !== state.file && storage.exists(legacyFile)) storage.unlink(legacyFile);
            };
            // Coverage counts as unchanged only when the recorded verification
            // times are current too: a re-query that returned identical candles
            // still moved the "verified as of" mark forward, and persisting
            // that is what lets the next run shrink its tail refresh.
            if (candlesEqual(before, after) && coverageSatisfied(state.queried, union)) {
                retireForeignShard();
                continue;
            }
            const synthWindow = {
                index: 0,
                gte: new Date(start).toISOString(),
                lte: new Date(end).toISOString(),
            };
            const meta: ShardMeta = { ...metaForWindow(synthWindow), fetchedAt, queriedRanges: union };
            meta.timeRange = { gte: synthWindow.gte, lte: synthWindow.lte };
            meta.shard = state.key;
            persistShardFile(state.file, meta, after);
            state.queried = union;
            state.pendingQueried = [];
            retireForeignShard();
        }

    }
    return merged;
}

/**
 * Shared wiring for the three canonical candle fetchers (LP pool, order book,
 * MPA feed). Each fetcher historically repeated the same block: order the pair
 * canonically, split the range into fetch windows, resolve the legacy
 * inverse-orientation sibling as a migration source, run the cached windows,
 * and invert the result back when the caller asked for the other side. This
 * helper owns that block; fetchers supply only what actually differs (request
 * key, range fetch, shard meta, volume inversion mode).
 */
interface CanonicalAssetLike {
    id?: string | null;
    precision?: unknown;
    symbol?: string | null;
}

interface CanonicalFetchContext<AssetType, RequestKey> {
    storeA: AssetType;
    storeB: AssetType;
    flipped: boolean;
    outPath: string;
    requestKey: RequestKey;
    windows: Array<{ index: number; gte: string; lte: string }>;
}

interface RunCanonicalCachedFetchOptions<AssetType extends CanonicalAssetLike, RequestKey> {
    assetA: AssetType;
    assetB: AssetType;
    outPath: string | ((storeA: AssetType, storeB: AssetType) => string);
    timeRange: { gte?: unknown; lte?: unknown };
    chunkMonths: number;
    buildRequestKey: (storeA: AssetType, storeB: AssetType, outPath: string) => RequestKey;
    buildFetchRange: (ctx: CanonicalFetchContext<AssetType, RequestKey>) => RunCachedWindowsOptions['fetchRange'];
    buildMetaForWindow: (ctx: CanonicalFetchContext<AssetType, RequestKey>) => RunCachedWindowsOptions['metaForWindow'];
    isMatch: RunCachedWindowsOptions['isMatch'];
    isMatchInverse: RunCachedWindowsOptions['isMatch'];
    bucketMs: number;
    /** 'scale' (LP/book: base volume × close) or 'preserve' (feed publish counts). */
    volumeMode: 'scale' | 'preserve';
    inverseBaseName?: string | ((storeA: AssetType, storeB: AssetType) => string);
    allowSubFetch?: boolean;
    fetchAttempts?: number;
    fetchBackoffBaseMs?: number;
    fetchTimeoutMs?: number;
    onFetchRetry?: RunCachedWindowsOptions['onFetchRetry'];
    /** Suppress the per-window progress lines (warnings/errors still print). */
    quiet?: boolean;
    /** With `quiet`, print one compact progress line per completed window. */
    shortWindows?: boolean;
    nowMs?: number;
    onPlan?: (windows: Array<{ index: number; gte: string; lte: string }>) => void;
}

async function runCanonicalCachedFetch<AssetType extends CanonicalAssetLike, RequestKey>(opts: RunCanonicalCachedFetchOptions<AssetType, RequestKey>): Promise<Candle[]> {
    const pair = canonicalPair(opts.assetA, opts.assetB);
    const storeA = pair.assetA as AssetType;
    const storeB = pair.assetB as AssetType;
    const outPath = typeof opts.outPath === 'function' ? opts.outPath(storeA, storeB) : opts.outPath;
    const windows = buildFetchWindowsFromRange(opts.timeRange, opts.chunkMonths)
        .map((window, idx) => ({ index: idx + 1, gte: window.gte, lte: window.lte }));
    opts.onPlan?.(windows);
    const requestKey = opts.buildRequestKey(storeA, storeB, outPath);
    const ctx: CanonicalFetchContext<AssetType, RequestKey> = {
        storeA, storeB, flipped: pair.flipped, outPath, requestKey, windows,
    };

    const inverseBaseName = typeof opts.inverseBaseName === 'function'
        ? opts.inverseBaseName(storeA, storeB)
        : opts.inverseBaseName;
    const legacy = inverseSiblingOutPath(outPath, storeA, storeB, inverseBaseName);
    const merged = await runCachedWindows({
        windows,
        outPath,
        requestKey,
        isMatch: opts.isMatch,
        inverse: legacy
            ? { outPath: legacy, isMatch: opts.isMatchInverse, toRequest: (c: Candle[]) => invertCandleSeries(c, { volume: opts.volumeMode }) }
            : undefined,
        metaForWindow: opts.buildMetaForWindow(ctx),
        fetchRange: opts.buildFetchRange(ctx),
        bucketMs: opts.bucketMs,
        allowSubFetch: opts.allowSubFetch,
        fetchAttempts: opts.fetchAttempts,
        fetchBackoffBaseMs: opts.fetchBackoffBaseMs,
        fetchTimeoutMs: opts.fetchTimeoutMs,
        onFetchRetry: opts.onFetchRetry,
        quiet: opts.quiet,
        shortWindows: opts.shortWindows,
        nowMs: opts.nowMs,
    });
    return pair.flipped ? invertCandleSeries(merged, { volume: opts.volumeMode }) : merged;
}

export {
    TAIL_SETTLE_LAG_MS,
    shardKeyForTimestamp,
    shardBoundsForKey,
    shardKeysForRange,
    shardPathFor,
    canonicalizeQueriedRanges,
    rangesCoveredBy,
    coverageSatisfied,
    verifiedAt,
    timestampMs,
    allQueriedRanges,
    formatWindowLine,
    formatShortWindowLine,
    runCachedWindows,
    runCanonicalCachedFetch,
};

/** Internal seams exercised directly by tests. */
export const __test = {
    TAIL_REFRESH_HOURS,
    GAP_SETTLE_HORIZON_MS,
    readShardFile,
    loadBucketCache,
    settleCoverage,
    findMissingBucketRanges,
    findNeededBucketRanges,
    materializeMissingBuckets,
    mergeGapRanges,
    pruneImmutableGaps,
    persistShardFile,
    planWindowReuse,
    fetchRangeWithRetry,
    buildFetchWindowsFromRange,
};
export type { QueriedRange } from '../utils/month_shards.js';
