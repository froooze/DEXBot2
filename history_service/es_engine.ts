'use strict';

/**
 * ES-SUBSET QUERY ENGINE
 *
 * Executes exactly the Elasticsearch DSL subset the DEXBot2 clients send
 * (kibana_candles, kibana_feed_source, fills_source, bot usage queries):
 *
 *   - query.bool.filter / must / should / must_not
 *   - term, terms, range, exists, match_all
 *   - sort + search_after (block_data.block_time, operation_id_num, any nested field)
 *   - _source projections
 *   - terms aggregations (field, size, min_doc_count, order)
 *
 * Anything outside that subset is rejected with a clear error instead of
 * silently returning wrong data.
 */

import type { HistoryStore } from './store.js';

type SqlValue = string | number | bigint | null | Uint8Array;

interface WhereParts {
    sql: string;
    params: SqlValue[];
}

interface SortSpec {
    expr: string;
    order: 'asc' | 'desc';
    kind: 'time' | 'id' | 'json';
    field: string;
}

type SourceMode = 'all' | 'none' | 'paths';

interface SourceSpec {
    mode: SourceMode;
    paths: string[];
}

/** Rejected query shapes surface as HTTP 400 in the shim. */
class EsQueryError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'EsQueryError';
    }
}

function asRecord(value: unknown): Record<string, unknown> | null {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        return value as Record<string, unknown>;
    }
    return null;
}

function singleEntry(value: unknown, what: string): [string, unknown] {
    const rec = asRecord(value);
    const entries = rec ? Object.entries(rec) : [];
    if (entries.length !== 1) throw new EsQueryError(`${what} must contain exactly one field`);
    return entries[0];
}

const FIELD_RE = /^[A-Za-z0-9_@.-]+$/;

/** Strip the ES multi-field suffix and validate the path we embed in SQL. */
function fieldPath(field: unknown): string {
    const raw = String(field ?? '').replace(/\.keyword$/, '');
    if (!raw || !FIELD_RE.test(raw)) {
        throw new EsQueryError(`Unsupported field name: ${String(field)}`);
    }
    return raw;
}

/** SQL expression for a document field. Hot fields map to real columns. */
function fieldExpr(field: unknown): string {
    const path = fieldPath(field);
    if (path === 'operation_type') return 'op_type';
    if (path === 'block_data.block_time') return 'block_time_ms';
    if (path === 'operation_id_num') return 'id';
    return `json_extract(source, '$.${path}')`;
}

function unitMs(unit: string): number {
    switch (unit) {
        case 's': return 1000;
        case 'm': return 60 * 1000;
        case 'h':
        case 'H': return 3600 * 1000;
        case 'd': return 86400 * 1000;
        case 'w': return 7 * 86400 * 1000;
        default: return 0;
    }
}

function addUnit(t: number, amount: number, unit: string): number {
    const d = new Date(t);
    switch (unit) {
        case 'y': d.setUTCFullYear(d.getUTCFullYear() + amount); return d.getTime();
        case 'M': d.setUTCMonth(d.getUTCMonth() + amount); return d.getTime();
        default: return t + amount * unitMs(unit);
    }
}

function floorToUnit(t: number, unit: string): number {
    const d = new Date(t);
    switch (unit) {
        case 'y': d.setUTCMonth(0); // fallthrough
        case 'M': d.setUTCDate(1); // fallthrough
        case 'd': d.setUTCHours(0); // fallthrough
        case 'h':
        case 'H': d.setUTCMinutes(0); // fallthrough
        case 'm': d.setUTCSeconds(0); // fallthrough
        case 's': d.setUTCMilliseconds(0); break;
        case 'w': {
            d.setUTCHours(0, 0, 0, 0);
            d.setUTCDate(d.getUTCDate() - d.getUTCDay());
            break;
        }
        default: break;
    }
    return d.getTime();
}

/**
 * Parse an ES range value: ISO chain timestamp, epoch seconds/millis, or
 * Kibana date math (`now`, `now-500h`, `now-1d/d`).
 */
function parseDateMath(value: unknown, nowMs: number = Date.now()): number {
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    const raw = String(value ?? '').trim();
    if (!raw) throw new EsQueryError('Empty date value');
    if (/^\d{10}$/.test(raw)) return Number(raw) * 1000;
    if (/^\d{13}$/.test(raw)) return Number(raw);
    if (raw.startsWith('now')) {
        const m = raw.match(/^now((?:[+-]\d+[yMwdhHms])*)(?:\/([yMwdhHms]))?$/);
        if (!m) throw new EsQueryError(`Unsupported date math: ${raw}`);
        let t = nowMs;
        const shifts = m[1].match(/[+-]\d+[yMwdhHms]/g) ?? [];
        for (const shift of shifts) {
            const parts = shift.match(/^([+-])(\d+)([yMwdhHms])$/);
            if (!parts) continue;
            t = addUnit(t, (parts[1] === '-' ? -1 : 1) * Number(parts[2]), parts[3]);
        }
        if (m[2]) t = floorToUnit(t, m[2]);
        return t;
    }
    // Chain timestamps have no zone suffix; parse them as UTC.
    const ms = Date.parse(raw.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(raw) ? raw : `${raw}Z`);
    if (!Number.isFinite(ms)) throw new EsQueryError(`Cannot parse date: ${raw}`);
    return ms;
}

function buildTerm(field: unknown, value: unknown, params: SqlValue[]): string {
    const path = fieldPath(field);
    const expr = fieldExpr(field);
    const rec = asRecord(value);
    const v = rec && 'value' in rec ? rec.value : value;
    if (path === 'block_data.block_time') {
        params.push(parseDateMath(v));
        return `${expr} = ?`;
    }
    params.push(typeof v === 'number' || typeof v === 'bigint' ? v : String(v));
    return `${expr} = ?`;
}

function buildTerms(field: unknown, values: unknown, params: SqlValue[]): string {
    if (!Array.isArray(values) || values.length === 0) return '0=1';
    const expr = fieldExpr(field);
    const placeholders = values.map((v) => {
        if (v == null) { params.push(null); return '?'; }
        params.push(typeof v === 'number' || typeof v === 'bigint' ? v : String(v));
        return '?';
    });
    return `${expr} IN (${placeholders.join(', ')})`;
}

function buildRange(field: unknown, spec: unknown, params: SqlValue[]): string {
    const rec = asRecord(spec);
    if (!rec) throw new EsQueryError('range expects an object');
    const expr = fieldExpr(field);
    const isTime = fieldPath(field) === 'block_data.block_time';
    const clauses: string[] = [];
    for (const [opRaw, value] of Object.entries(rec)) {
        if (value == null) continue;
        // ES accepts display options alongside bounds; they do not affect matching.
        if (opRaw === 'format' || opRaw === 'time_zone' || opRaw === 'boost') continue;
        const op = opRaw === 'gte' ? '>='
            : opRaw === 'gt' ? '>'
                : opRaw === 'lte' ? '<='
                    : opRaw === 'lt' ? '<'
                        : null;
        if (!op) throw new EsQueryError(`Unsupported range operator: ${opRaw}`);
        if (isTime) {
            clauses.push(`${expr} ${op} ?`);
            params.push(parseDateMath(value));
        } else if (typeof value === 'number') {
            clauses.push(`CAST(${expr} AS REAL) ${op} ?`);
            params.push(value);
        } else {
            clauses.push(`${expr} ${op} ?`);
            params.push(String(value));
        }
    }
    return clauses.length ? clauses.map((c) => `(${c})`).join(' AND ') : '1=1';
}

function clauseList(value: unknown): unknown[] {
    if (value == null) return [];
    return Array.isArray(value) ? value : [value];
}

function buildBool(spec: Record<string, unknown>, params: SqlValue[]): string {
    const must = clauseList(spec.must);
    const filter = clauseList(spec.filter);
    const should = clauseList(spec.should);
    const mustNot = clauseList(spec.must_not);
    const parts: string[] = [];

    for (const clause of [...must, ...filter]) parts.push(buildClause(clause, params));

    if (should.length > 0) {
        const explicit = spec.minimum_should_match;
        const msm = explicit != null ? Number(explicit) : (parts.length > 0 ? 0 : 1);
        if (msm > 0) {
            const shouldSql = should.map((clause) => buildClause(clause, params));
            if (msm === 1) {
                parts.push(`(${shouldSql.join(' OR ')})`);
            } else {
                const scored = shouldSql.map((c) => `CASE WHEN (${c}) THEN 1 ELSE 0 END`);
                parts.push(`((${scored.join(' + ')}) >= ${Math.floor(msm)})`);
            }
        }
    }

    for (const clause of mustNot) parts.push(`NOT (${buildClause(clause, params)})`);

    return parts.length ? parts.map((p) => `(${p})`).join(' AND ') : '1=1';
}

function buildClause(clause: unknown, params: SqlValue[]): string {
    const rec = asRecord(clause);
    if (!rec) throw new EsQueryError('Query clause must be an object');

    if (rec.match_all != null) return '1=1';
    if (rec.bool != null) {
        const bool = asRecord(rec.bool);
        if (!bool) throw new EsQueryError('bool expects an object');
        return buildBool(bool, params);
    }
    if (rec.term != null) {
        const [field, value] = singleEntry(rec.term, 'term');
        return buildTerm(field, value, params);
    }
    if (rec.terms != null) {
        const [field, values] = singleEntry(rec.terms, 'terms');
        return buildTerms(field, values, params);
    }
    if (rec.range != null) {
        const [field, spec] = singleEntry(rec.range, 'range');
        return buildRange(field, spec, params);
    }
    if (rec.exists != null) {
        const exists = asRecord(rec.exists);
        if (!exists || exists.field == null) throw new EsQueryError('exists expects a field');
        return `${fieldExpr(exists.field)} IS NOT NULL`;
    }
    throw new EsQueryError(`Unsupported query clause: ${Object.keys(rec).join(', ') || '(empty)'}`);
}

function sortSpecFor(field: string, order: 'asc' | 'desc'): SortSpec {
    const path = fieldPath(field);
    if (path === 'block_data.block_time') return { expr: 'block_time_ms', order, kind: 'time', field: path };
    if (path === 'operation_id_num') return { expr: 'id', order, kind: 'id', field: path };
    return { expr: `json_extract(source, '$.${path}')`, order, kind: 'json', field: path };
}

function parseSort(raw: unknown): SortSpec[] {
    const specs: SortSpec[] = [];
    if (Array.isArray(raw)) {
        for (const entry of raw) {
            if (typeof entry === 'string') {
                specs.push(sortSpecFor(entry, 'asc'));
                continue;
            }
            const rec = asRecord(entry);
            if (!rec) continue;
            for (const [field, cfg] of Object.entries(rec)) {
                const cfgRec = asRecord(cfg);
                const orderRaw = typeof cfg === 'string' ? cfg : String(cfgRec?.order ?? 'asc');
                specs.push(sortSpecFor(field, orderRaw === 'desc' ? 'desc' : 'asc'));
            }
        }
    } else if (typeof raw === 'string') {
        specs.push(sortSpecFor(raw, 'asc'));
    }

    // A total order is required for search_after pagination. ES leaves ties
    // unspecified; we pin them to the insertion id.
    if (!specs.some((s) => s.expr === 'id')) specs.push({ expr: 'id', order: 'asc', kind: 'id', field: 'operation_id_num' });
    return specs;
}

function normalizeAfterValue(value: unknown, spec: SortSpec): SqlValue {
    if (value == null) return null;
    if (spec.kind === 'time') return typeof value === 'number' ? value : parseDateMath(value);
    if (spec.kind === 'id') {
        const n = Number(value);
        if (!Number.isFinite(n)) throw new EsQueryError(`Invalid search_after value for ${spec.field}: ${String(value)}`);
        return n;
    }
    if (typeof value === 'object') throw new EsQueryError(`Invalid search_after value for ${spec.field}`);
    return typeof value === 'number' || typeof value === 'bigint' ? value : String(value);
}

/** Lexicographic tuple comparison matching ORDER BY, with per-field direction. */
function buildSearchAfter(specs: SortSpec[], values: unknown[]): WhereParts | null {
    let n = Math.min(specs.length, values.length);
    for (let i = 0; i < n; i++) {
        if (values[i] == null) { n = i; break; }
    }
    if (n === 0) return null;

    const normalized: SqlValue[] = [];
    for (let i = 0; i < n; i++) normalized.push(normalizeAfterValue(values[i], specs[i]));

    const cmp = (i: number): string => `${specs[i].expr} ${specs[i].order === 'asc' ? '>' : '<'} ?`;
    const eq = (i: number): string => `${specs[i].expr} = ?`;

    let sql = cmp(n - 1);
    for (let i = n - 2; i >= 0; i--) sql = `(${cmp(i)} OR (${eq(i)} AND ${sql}))`;

    const params: SqlValue[] = [];
    for (let i = 0; i < n; i++) {
        params.push(normalized[i]);
        if (i < n - 1) params.push(normalized[i]);
    }
    return { sql, params };
}

function parseSource(raw: unknown): SourceSpec {
    if (raw == null || raw === true) return { mode: 'all', paths: [] };
    if (raw === false) return { mode: 'none', paths: [] };
    if (typeof raw === 'string') return { mode: 'paths', paths: [raw] };
    if (Array.isArray(raw)) return { mode: 'paths', paths: raw.map(String) };
    const rec = asRecord(raw);
    if (rec && Array.isArray(rec.includes)) {
        return { mode: 'paths', paths: rec.includes.map(String) };
    }
    return { mode: 'all', paths: [] };
}

/**
 * Project a document down to the requested branches. ES filters leaves; we
 * keep the whole top-level branch, which is a superset of every leaf path and
 * therefore safe for every consumer (they only read requested branches).
 */
function projectSource(source: Record<string, unknown>, spec: SourceSpec): Record<string, unknown> | null {
    if (spec.mode === 'none') return null;
    if (spec.mode === 'all') return source;
    const branches = new Set<string>();
    for (const p of spec.paths) {
        const top = String(p).replace(/\.keyword$/, '').split('.')[0];
        if (top) branches.add(top);
    }
    const out: Record<string, unknown> = {};
    for (const key of branches) {
        if (key in source) out[key] = source[key];
    }
    return out;
}

interface AggResult {
    aggregations?: Record<string, unknown>;
}

function runAggs(store: HistoryStore, raw: unknown, where: WhereParts): AggResult {
    const aggs = asRecord(raw);
    if (!aggs) return {};
    const result: Record<string, unknown> = {};

    for (const [name, defRaw] of Object.entries(aggs)) {
        const def = asRecord(defRaw);
        const terms = def ? asRecord(def.terms) : null;
        if (!terms) throw new EsQueryError(`Unsupported aggregation "${name}": only terms is implemented`);
        const expr = fieldExpr(terms.field);
        const size = Number.isFinite(Number(terms.size)) ? Math.min(10000, Math.max(0, Math.floor(Number(terms.size)))) : 10;
        const minDocCount = Number.isFinite(Number(terms.min_doc_count)) ? Math.max(0, Math.floor(Number(terms.min_doc_count))) : 1;
        const orderRec = asRecord(terms.order);
        const orderKey = orderRec ? Object.keys(orderRec)[0] : '_count';
        const orderDir = orderRec && String(orderRec[orderKey]).toLowerCase() === 'asc' ? 'ASC' : 'DESC';
        const orderSql = orderKey === '_key'
            ? `key ${orderDir}`
            : `c ${orderDir}, key ASC`;

        const rows = store.db.prepare(
            `SELECT ${expr} AS key, COUNT(*) AS c FROM ops ` +
            `WHERE (${where.sql}) AND ${expr} IS NOT NULL ` +
            `GROUP BY ${expr} HAVING c >= ? ORDER BY ${orderSql} LIMIT ?`
        ).all(...where.params, minDocCount, size) as Array<{ key: unknown; c: number }>;

        result[name] = { buckets: rows.map((r) => ({ key: r.key, doc_count: Number(r.c) })) };
    }

    return { aggregations: result };
}

/**
 * Execute an ES search request against the store and return an ES-shaped
 * response body.
 *
 * @param store history store
 * @param body parsed JSON request body
 */
function executeSearch(store: HistoryStore, body: unknown): Record<string, unknown> {
    const started = Date.now();
    const request = asRecord(body);
    if (!request) throw new EsQueryError('Request body must be a JSON object');

    const params: SqlValue[] = [];
    const whereSql = request.query != null ? buildClause(request.query, params) : '1=1';
    const where: WhereParts = { sql: whereSql, params };

    const specs = parseSort(request.sort);
    const after = Array.isArray(request.search_after) ? buildSearchAfter(specs, request.search_after) : null;
    const finalWhere: WhereParts = after
        ? { sql: `(${where.sql}) AND (${after.sql})`, params: [...where.params, ...after.params] }
        : where;

    const sizeRaw = Number(request.size);
    const size = Number.isFinite(sizeRaw) ? Math.min(10000, Math.max(0, Math.floor(sizeRaw))) : 10;
    const fromRaw = Number(request.from);
    const from = Number.isFinite(fromRaw) ? Math.max(0, Math.floor(fromRaw)) : 0;
    // Same default window as ES: deep offsets are a scan amplifier.
    if (from + size > 10000) {
        throw new EsQueryError(`Result window is too large: from + size must be <= 10000 (got ${from + size}). Use search_after instead.`);
    }

    const selectSort = specs.map((s, i) => `${s.expr} AS sort_${i}`).join(', ');
    const orderBy = specs.map((s) => `${s.expr} ${s.order.toUpperCase()}`).join(', ');
    const rows = store.db.prepare(
        `SELECT doc_id, source, ${selectSort} FROM ops WHERE ${finalWhere.sql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`
    ).all(...finalWhere.params, size, from) as Array<Record<string, unknown>>;

    const sourceSpec = parseSource(request._source);
    const hits = rows.map((row) => {
        const source = JSON.parse(String(row.source)) as Record<string, unknown>;
        const projected = projectSource(source, sourceSpec);
        const sort = specs.map((s, i) => {
            const value = row[`sort_${i}`];
            return s.kind === 'time' ? new Date(Number(value)).toISOString() : value;
        });
        const hit: Record<string, unknown> = {
            _index: 'bitshares-history',
            _id: row.doc_id,
            _score: null,
            sort,
        };
        if (projected !== null) hit._source = projected;
        return hit;
    });

    const response: Record<string, unknown> = {
        took: Date.now() - started,
        timed_out: false,
        _shards: { total: 1, successful: 1, skipped: 0, failed: 0 },
        hits: {
            max_score: null,
            hits,
        },
    };

    if (request.track_total_hits !== false) {
        const counted = store.db.prepare(`SELECT COUNT(*) AS c FROM ops WHERE ${where.sql}`)
            .get(...where.params) as { c: number };
        (response.hits as Record<string, unknown>).total = { value: Number(counted.c), relation: 'eq' };
    }

    const aggs = runAggs(store, request.aggs ?? request.aggregations, where);
    if (aggs.aggregations) response.aggregations = aggs.aggregations;

    return response;
}

export { executeSearch, parseDateMath, EsQueryError };
export type { SqlValue, SortSpec };
