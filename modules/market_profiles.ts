'use strict';

/**
 * Canonical market-profile loading and matching.
 *
 * `profiles/market_profiles.json` holds per-pair AMA profiles. Four call sites
 * used to re-implement the lookup (live adapter, LP chart loader, TradingView
 * chart, bot-key AMA resolver) with divergent rules — exact-vs-symmetric
 * ranking, symbol-vs-id matching, interval as hard filter vs tie-break,
 * newest-`updatedAt` vs first-match — so the same bot could resolve different
 * profiles depending on which tool asked. This module is the single matcher;
 * callers that historically differed pass their policy explicitly via
 * `FindMarketProfileOptions` instead of copying the matching loop.
 */

import { getStorage } from './storage/index.js';
import { PATHS } from './paths.js';
import { normalizeAssetSymbol, isAssetObjectId } from './utils/asset_symbols.js';
import { getErrorMessage } from './utils/errors.js';

const storage = getStorage();

interface MarketProfileEntry {
    assetA?: unknown;
    assetB?: unknown;
    assetAId?: unknown;
    assetBId?: unknown;
    intervalSeconds?: unknown;
    intervalLabel?: unknown;
    updatedAt?: unknown;
    [key: string]: unknown;
}

interface MarketProfileContainer {
    profiles?: unknown;
    [key: string]: unknown;
}

type ProfileLeg = string | { symbol?: unknown; id?: unknown } | null | undefined;

interface MarketProfileQuery {
    assetA?: ProfileLeg;
    assetB?: ProfileLeg;
    intervalSeconds?: unknown;
    intervalLabel?: unknown;
}

interface FindMarketProfileOptions {
    /**
     * `require` (default when the query carries an interval): only profiles at
     * the requested interval match. `prefer`: the requested interval only
     * breaks ties among pair matches. The live adapter and LP chart loader
     * historically preferred; the TradingView chart and bot-key resolver
     * historically required.
     */
    intervalMode?: 'require' | 'prefer';
    /** Interval for require/prefer when the query itself carries none. */
    intervalSeconds?: number;
    intervalLabel?: string;
}

function loadMarketProfiles(filePath: string | null | undefined = PATHS.PROFILES.MARKET_PROFILES_JSON): MarketProfileContainer | null {
    if (!filePath || !storage.exists(filePath)) return null;
    try {
        return storage.readJSON(filePath) as MarketProfileContainer;
    } catch (err) {
        console.warn(`[WARN] Failed to parse ${filePath}: ${getErrorMessage(err)}. Falling back to built-in AMA defaults.`);
        return null;
    }
}

interface NormalizedLeg {
    symbol: string;
    id: string;
}

function normalizeLeg(leg: ProfileLeg): NormalizedLeg {
    if (leg && typeof leg === 'object') {
        return { symbol: normalizeAssetSymbol(leg.symbol), id: String(leg.id ?? '').trim() };
    }
    const text = String(leg ?? '').trim();
    if (!text) return { symbol: '', id: '' };
    return isAssetObjectId(text) ? { symbol: '', id: text } : { symbol: normalizeAssetSymbol(text), id: '' };
}

function profileEntries(profiles: unknown): MarketProfileEntry[] {
    const list = Array.isArray(profiles)
        ? profiles
        : (profiles as MarketProfileContainer | null)?.profiles;
    return Array.isArray(list) ? (list as MarketProfileEntry[]) : [];
}

function matchRank(entry: MarketProfileEntry, a: NormalizedLeg, b: NormalizedLeg): number {
    const eA = normalizeAssetSymbol(entry.assetA);
    const eB = normalizeAssetSymbol(entry.assetB);
    const eAId = String(entry.assetAId ?? '').trim();
    const eBId = String(entry.assetBId ?? '').trim();
    const exactBySymbol = !!a.symbol && !!b.symbol && !!eA && !!eB && a.symbol === eA && b.symbol === eB;
    const exactById = !!a.id && !!b.id && !!eAId && !!eBId && a.id === eAId && b.id === eBId;
    if (exactBySymbol || exactById) return 2;
    const symmetricBySymbol = !!a.symbol && !!b.symbol && !!eA && !!eB && a.symbol === eB && b.symbol === eA;
    const symmetricById = !!a.id && !!b.id && !!eAId && !!eBId && a.id === eBId && b.id === eAId;
    return (symmetricBySymbol || symmetricById) ? 1 : 0;
}

function findMarketProfile(profiles: unknown, query: MarketProfileQuery = {}, opts: FindMarketProfileOptions = {}): Record<string, unknown> | null {
    const entries = profileEntries(profiles);
    if (entries.length === 0) return null;

    const a = normalizeLeg(query.assetA);
    const b = normalizeLeg(query.assetB);
    if ((!a.symbol && !a.id) || (!b.symbol && !b.id)) return null;

    const wantedSecondsRaw = opts.intervalSeconds ?? Number(query.intervalSeconds);
    const wantedSeconds = Number.isFinite(wantedSecondsRaw) && wantedSecondsRaw > 0 ? wantedSecondsRaw : null;
    const wantedLabelRaw = opts.intervalLabel ?? (query.intervalLabel ? String(query.intervalLabel) : null);
    const wantedLabel = wantedLabelRaw ? wantedLabelRaw.toLowerCase() : null;
    const hasInterval = wantedSeconds != null || wantedLabel != null;
    const mode = opts.intervalMode ?? (hasInterval ? 'require' : 'prefer');

    const matchesInterval = (entry: MarketProfileEntry): boolean => {
        if (wantedSeconds != null && Number(entry.intervalSeconds) === wantedSeconds) return true;
        if (wantedLabel && String(entry.intervalLabel || '').toLowerCase() === wantedLabel) return true;
        return false;
    };

    const ranked = entries
        .map((entry, index) => ({ entry, index, rank: matchRank(entry, a, b) }))
        .filter((m) => m.rank > 0);
    if (ranked.length === 0) return null;

    const exact = ranked.filter((m) => m.rank === 2);
    let candidates = (exact.length > 0 ? exact : ranked).map((m) => m.entry);

    if (hasInterval) {
        if (mode === 'require') {
            candidates = candidates.filter(matchesInterval);
            if (candidates.length === 0) return null;
        } else {
            const sameInterval = candidates.filter(matchesInterval);
            if (sameInterval.length > 0) candidates = sameInterval;
        }
    }

    // Newest profile wins; original order breaks ties (stable for equal or
    // missing timestamps, matching every historical caller's sort).
    candidates.sort((left, right) => {
        const aTs = Date.parse(String(left.updatedAt || 0)) || 0;
        const bTs = Date.parse(String(right.updatedAt || 0)) || 0;
        return bTs - aTs;
    });
    return (candidates[0] || null) as Record<string, unknown> | null;
}

export { loadMarketProfiles, findMarketProfile };
export type { MarketProfileEntry, MarketProfileContainer, MarketProfileQuery, FindMarketProfileOptions };
