'use strict';

/**
 * EXPORT COVERAGE
 *
 * Tracks which slice of the chain a completed export covered, so the follower
 * only skips time it knows was exported. Coverage is a superset check per
 * filter: an export with no filter covers a filtered follow, but a narrow
 * export never covers a broader one. When nothing matches the follower
 * re-ingests (duplicates possible) instead of skipping data (holes are not
 * recoverable from the store).
 */

import type { HistoryStore } from './store.js';

export interface ScopeFilters {
    accounts?: string[];
    pools?: string[];
    assetIds?: string[];
}

export interface ExportRecord {
    opTypes: number[];
    accounts: string[];
    pools: string[];
    assetIds: string[];
    /** Exclusive upper bound covered by the export. */
    to: string;
}

const EXPORTS_META = 'completed_exports';
const MAX_RECORDS = 50;

function sortedUnique(values: string[] | undefined): string[] {
    return [...new Set((values ?? []).map(String))].sort();
}

function normalize(record: ExportRecord): ExportRecord {
    return {
        opTypes: [...new Set(record.opTypes.map(Number).filter((n) => Number.isFinite(n)))].sort((a, b) => a - b),
        accounts: sortedUnique(record.accounts),
        pools: sortedUnique(record.pools),
        assetIds: sortedUnique(record.assetIds),
        to: record.to,
    };
}

function sameScope(a: ExportRecord, b: ExportRecord): boolean {
    return JSON.stringify([a.opTypes, a.accounts, a.pools, a.assetIds])
        === JSON.stringify([b.opTypes, b.accounts, b.pools, b.assetIds]);
}

function loadExports(store: HistoryStore): ExportRecord[] {
    const raw = store.getMeta(EXPORTS_META);
    if (!raw) return [];
    try {
        const parsed = JSON.parse(raw) as unknown;
        if (!Array.isArray(parsed)) return [];
        return parsed
            .filter((e): e is Record<string, unknown> => Boolean(e) && typeof e === 'object')
            .filter((e) => typeof e.to === 'string')
            .map((e) => normalize({
                opTypes: Array.isArray(e.opTypes) ? e.opTypes as number[] : [],
                accounts: Array.isArray(e.accounts) ? e.accounts as string[] : [],
                pools: Array.isArray(e.pools) ? e.pools as string[] : [],
                assetIds: Array.isArray(e.assetIds) ? e.assetIds as string[] : [],
                to: e.to as string,
            }));
    } catch (_) {
        return [];
    }
}

/** Remember a completed export (replaces an older record with the same scope). */
function recordExport(store: HistoryStore, record: ExportRecord): void {
    const normalized = normalize(record);
    const list = loadExports(store).filter((e) => !sameScope(e, normalized));
    list.push(normalized);
    store.setMeta(EXPORTS_META, JSON.stringify(list.slice(-MAX_RECORDS)));
}

function includesAll(exportValues: string[], followValues: string[]): boolean {
    if (exportValues.length === 0) return true; // export covered everything
    if (followValues.length === 0) return false; // follow wants everything
    return followValues.every((v) => exportValues.includes(v));
}

function covers(record: ExportRecord, opType: number, filters: ScopeFilters): boolean {
    // Only the filter that applies to an op type matters: pools narrow LP
    // swaps, asset ids narrow feed publishes, accounts narrow account-bearing
    // ops. Export jobs are validated to use a filter only with its op type.
    if (opType === 63) return includesAll(record.pools, filters.pools ?? []);
    if (opType === 19) return includesAll(record.assetIds, filters.assetIds ?? []);
    return includesAll(record.accounts, filters.accounts ?? []);
}

function toMs(value: string): number {
    return Date.parse(/[zZ]$|[+-]\d{2}:\d{2}$/.test(value) ? value : `${value}Z`);
}

/**
 * Latest time covered for an op type under the given follow filters, or null
 * when no completed export covers this slice.
 */
function cutoffForOpType(store: HistoryStore, opType: number, filters: ScopeFilters): number | null {
    let max: number | null = null;
    for (const record of loadExports(store)) {
        if (!record.opTypes.includes(opType) || !covers(record, opType, filters)) continue;
        const t = toMs(record.to);
        if (Number.isFinite(t) && (max == null || t > max)) max = t;
    }
    return max;
}

export { cutoffForOpType, recordExport };
export const __test = { covers, includesAll, loadExports };
