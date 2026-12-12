'use strict';

/**
 * Shared target resolution for chart-style CLI commands (`dexbot tv`, `dw`,
 * `vol`, `liquid`). Keeping bot lookup and key formatting here prevents the commands
 * from drifting on which bots are recognised and how the "unknown target"
 * hint is rendered.
 */

import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../modules/paths.js';
import { isPoolIdRef, isPoolRefLike } from '../modules/liquidity_pool_ref.js';
import { computeBotKey, loadBotMeta, loadBotSettings, matchBotTargetIn } from '../analysis/bot_key_utils.js';
import type { BotEntry } from '../modules/bot_settings.js';

interface BotTarget {
    botKey: string;
    meta: BotEntry;
    /** True when the bot's pair is the reverse of the queried chart pair. */
    reversed?: boolean;
}

/** Pool id targets (`133` / `1.19.x`) — delegates to the shared pool-ref rules. */
function isPoolIdTarget(target: string): boolean {
    return isPoolIdRef(target);
}

/** True when a target could name a pool (numeric id or pool-token symbol). */
function isPoolTarget(target: string): boolean {
    return isPoolRefLike(target);
}

/** Find a bot by display name or by key (same rules as `dexbot tv`). */
function findBotByTarget(target: string): BotTarget | null {
    const settings = loadBotSettings();
    const entries: BotEntry[] = Array.isArray(settings?.bots) ? settings.bots : [];
    // Name/key matching is the shared `<bot|account>` rule set
    // (analysis/bot_key_utils); these commands take bot targets only — an
    // account can back several bots, so an account spelling would silently
    // chart whichever entry came first.
    const match = matchBotTargetIn(entries, target).find((m) => m.matchedBy !== 'account');
    if (!match) return null;
    // loadBotMeta canonicalises the pair symbols (analysis-wide convention).
    const meta = loadBotMeta(match.botKey) ?? (match.meta as unknown as BotEntry);
    return { botKey: match.botKey, meta };
}

/**
 * Every bot trading `symA/symB` in either orientation (case-insensitive).
 * `reversed` marks bots written `symB/symA`: their order-overlay prices are
 * denominated in the bot's own A/B units, so attaching one to this chart
 * requires inverting the prices into chart units (callers own that).
 * Pure over the given entries so tests can pin the rule.
 */
function matchBotsByPairIn(
    entries: Array<BotEntry | null | undefined> | null | undefined,
    symA: unknown,
    symB: unknown,
): BotTarget[] {
    const a = String(symA ?? '').trim().toUpperCase();
    const b = String(symB ?? '').trim().toUpperCase();
    if (!a || !b || a === b) return [];
    const out: BotTarget[] = [];
    const list = Array.isArray(entries) ? entries : [];
    for (let index = 0; index < list.length; index++) {
        const entry = list[index];
        if (!entry) continue;
        // Inactive bots hold no live grid (their orders file is stale).
        if (entry.active === false) continue;
        const eA = String(entry.assetA ?? '').trim().toUpperCase();
        const eB = String(entry.assetB ?? '').trim().toUpperCase();
        const reversed = eA === b && eB === a;
        if (!reversed && (eA !== a || eB !== b)) continue;
        const botKey = computeBotKey(entry, index);
        const meta = loadBotMeta(botKey) ?? entry;
        out.push({ botKey, meta, reversed });
    }
    return out;
}

/**
 * Deployed funds of one bot in *chart* assetB units, from its persisted grid
 * (`profiles/orders/<botKey>.json`): BUY sizes are in the bot's assetB, SELL
 * sizes in its assetA (modules/order/format.ts), price is botB per botA.
 * Same orientation: buys contribute `size`, sells `size*price`. Reversed
 * bot pair: chart assetB is the bot's assetA, so buys contribute
 * `size/price` and sells `size`. Active/partial slots only (virtual slots
 * hold no funds). Null when the file is missing/unreadable or holds no
 * live slot — callers treat that as "cannot rank this bot".
 */
function botDeployedFundsInChartB(botKey: string, reversed: boolean, ordersDir: string = PATHS.ORDERS_DIR): number | null {
    try {
        const od = JSON.parse(fs.readFileSync(path.join(ordersDir, `${botKey}.json`), 'utf8'));
        const grid = Array.isArray(od?.grid) ? od.grid : [];
        let total = 0;
        let live = 0;
        for (const slot of grid) {
            if (slot?.state !== 'active' && slot?.state !== 'partial') continue;
            const size = Number(slot?.size);
            const price = Number(slot?.price);
            if (!Number.isFinite(size) || size <= 0) continue;
            if (slot?.type === 'buy' && Number.isFinite(price) && price > 0) { total += reversed ? size / price : size; live++; }
            else if (slot?.type === 'sell' && Number.isFinite(price) && price > 0) { total += reversed ? size : size * price; live++; }
        }
        return live && Number.isFinite(total) && total > 0 ? total : null;
    } catch {
        return null;
    }
}

/** Configured `botFunds` buy+sell percentages (tie-break only); 0 if absent. */
function botFundsPercentSum(meta: BotEntry | null | undefined): number {
    const bf = (meta?.botFunds ?? null) as { buy?: unknown; sell?: unknown } | null;
    if (!bf) return 0;
    const pct = (v: unknown): number => {
        if (typeof v === 'string') { const n = parseFloat(v); return Number.isFinite(n) ? n : 0; }
        const n = Number(v);
        return Number.isFinite(n) ? n : 0;
    };
    return pct(bf.buy) + pct(bf.sell);
}

/**
 * Default overlay bot when several trade one market: the one using the most
 * funds (deployed grid value in chart assetB units). Ties break on the
 * configured botFunds percentages, then bots.json order. Candidates without
 * a measurable deployed value (no readable orders file / no live slots) are
 * not ranked; returns null when none can be ranked.
 */
function pickLargestFundedBot(
    candidates: BotTarget[],
    deployedByKey: Readonly<Record<string, number | null>>,
): BotTarget | null {
    let best: BotTarget | null = null;
    let bestDeployed = -Infinity;
    let bestPct = -Infinity;
    for (const cand of candidates) {
        const deployed = deployedByKey[cand.botKey];
        if (deployed == null || !Number.isFinite(deployed) || deployed <= 0) continue;
        const pct = botFundsPercentSum(cand.meta);
        if (deployed > bestDeployed || (deployed === bestDeployed && pct > bestPct)) {
            best = cand;
            bestDeployed = deployed;
            bestPct = pct;
        }
    }
    return best;
}

/** Bots trading `symA/symB` from profiles/bots.json (see matchBotsByPairIn). */
function findBotsTradingPair(symA: unknown, symB: unknown): BotTarget[] {
    const settings = loadBotSettings();
    const entries: BotEntry[] = Array.isArray(settings?.bots) ? settings.bots : [];
    return matchBotsByPairIn(entries, symA, symB);
}

/** Bot keys used in the unknown-target hint (first 8 shown by callers). */
function knownBotKeys(): string[] {
    const settings = loadBotSettings();
    const entries: BotEntry[] = Array.isArray(settings?.bots) ? settings.bots : [];
    return entries.map((entry, index) => computeBotKey(entry, index)).filter(Boolean);
}

/** Shared trailing hint for an unresolved target. */
function knownTargetsHint(includePool: boolean): string {
    const keys = knownBotKeys();
    const botHint = keys.length ? ` (${keys.slice(0, 8).join(', ')}${keys.length > 8 ? ', …' : ''})` : '';
    return includePool
        ? `Use a bot name/key${botHint}, a pool id (133 / 1.19.133) or pool token, or AssetA/AssetB.`
        : `Use a bot name/key${botHint} or AssetA/AssetB.`;
}

export { isPoolIdTarget, isPoolTarget, findBotByTarget, knownBotKeys, knownTargetsHint, matchBotsByPairIn, findBotsTradingPair, botDeployedFundsInChartB, botFundsPercentSum, pickLargestFundedBot };
export type { BotTarget };
