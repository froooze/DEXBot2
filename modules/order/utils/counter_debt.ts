/**
 * Single owner of the in-memory one-counter-per-fill obligation ledger.
 *
 * A full fill on either rail owes exactly one counter order on the opposite
 * rail. The debt is keyed by chain fill identity, never by the grid slot id
 * (a regeneration can re-use slot ids). Partial residuals and dust-cancel
 * synthetic fills owe nothing: their slot is still live, or the cancellation
 * is maintenance rather than a trade.
 *
 * No funds are reserved: sizing stays driven by the side budget. Debts are
 * settled only when their stamped op is confirmed through
 * `clearCounterDebtsFromContexts` in the COW runtime. The obligations are
 * snapshotted with the grid and restored into the SAME generation (slot ids
 * must still exist); process-only stamps are never restored.
 */

import { ORDER_TYPES, TIMING } from '../../constants.js';
import { fillKeyOf } from '../fill_ledger.js';
import { resolveGapSlots } from './math.js';
import { parseSlotIndex } from './slot.js';
import type { OrderManagerLike, CounterDebtEntry } from '../../types.js';

// Hard bound on unsatisfied obligations. Matches the pending-crawl ledger cap
// in strategy.ts: an unsatisfiable debt (no rail slot, direction-rule block,
// phantom CREATE) must not accumulate forever and turn every plan into an
// O(debts x slots) scan. Eviction prefers deferred entries, then any
// unselected entry; a debt selected into the current plan is never dropped.
const MAX_COUNTER_DEBTS = 500;
// Backstop for plans that stop running (empty grid / unrecoverable boundary):
// without it every debt keeps selectedInCycle and the cap can overshoot without
// bound. Use the pending-broadcast lifetime, not a guessed short window: a
// CREATE can legitimately stay uncertain far longer than 60 seconds.
const STALE_COUNTER_DEBT_MS = Math.max(
    60_000,
    Number(TIMING.PENDING_BROADCAST_TTL_MS) > 0 ? Number(TIMING.PENDING_BROADCAST_TTL_MS) : 1_800_000
);

// Diagnostics must never abort fill attribution: this helper is called from
// the fill pipeline, where a throwing logger would lose the whole fill.
function safeWarn(manager: OrderManagerLike, msg: string): void {
    try { manager.logger?.log?.(msg, 'warn'); } catch { /* best-effort */ }
}

export interface CounterFillInput {
    id?: string;
    type?: string;
    price?: number;
    size?: number;
    isPartial?: boolean;
    isDelayedRotationTrigger?: boolean;
    orderId?: string | null;
    blockNum?: number;
    block_num?: number;
    historyId?: string;
}

/**
 * Debt keys for one TRADE, identified by order + block. The open-orders writer
 * has no history id; the block is the only identity it shares with the history
 * writer. A later fill of the same order lives in a different block, so joining
 * on (order, block) does not merge distinct fills — unlike joining on the order
 * alone, which silently dropped a counter owed by a second trade.
 *
 * A writer with NO block cannot tell two trades of one order apart, so it must
 * NEVER merge onto an existing debt of that order: either ordering can be a
 * distinct fill, and merging would silently lose that fill's counter. The
 * chain writer, which HAS a block, may instead upgrade a blockless degraded
 * entry of the same order when its price proves the same trade — otherwise the
 * pass-1 open-orders spelling and the history spelling of ONE fill would each
 * place a counter (an extra opposite-side order, fee bleed and a crossed-book
 * risk). Price proof is mandatory in both directions; a blockless entry with
 * no price is never merged.
 */
function degradedKeysForTrade(debt: Map<string, CounterDebtEntry>, orderId: string, block: string): string[] {
    if (!orderId || !block) return [];
    const prefix = `degraded|${orderId}|${block}|`;
    return [...debt.keys()].filter((key) => key.startsWith(prefix));
}

/**
 * Degraded entries written by the open-orders pass 1, which has no fill block
 * (it infers the fill from an order that vanished from a chain snapshot).
 * These are the only spelling that a same-block lookup cannot ever find.
 */
function blocklessDegradedKeysForOrder(debt: Map<string, CounterDebtEntry>, orderId: string): string[] {
    if (!orderId) return [];
    const prefix = `degraded|${orderId}||`;
    return [...debt.keys()].filter((key) => key.startsWith(prefix) && !key.slice(prefix.length).includes('|'));
}

function chainKeysForTrade(debt: Map<string, CounterDebtEntry>, orderId: string, block: string): string[] {
    if (!orderId || !block) return [];
    const prefix = `${orderId}:${block}:`;
    return [...debt.keys()].filter((key) => key.startsWith(prefix));
}

/** Degraded keys end in `|<price>`; recover it for same-block disambiguation. */
function priceFromDegradedKey(key: string): number | null {
    const raw = key.slice(key.lastIndexOf('|') + 1);
    if (!raw) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
}

/**
 * Same-block fills of one order are distinct unless BOTH prices are present
 * and agree. A small relative tolerance keeps the cross-writer merge when the
 * two writers derive the price slightly differently. A missing price is no
 * proof of identity in EITHER direction: joining on it can delete a distinct
 * fill's counter, while minting a separate obligation is recoverable (the
 * conservative side). This is the single price-proof gate for both cross-writer
 * spellings — the chain→degraded and degraded→chain merges must not disagree.
 */
function sameFillPrice(a: number | null | undefined, b: number | null | undefined): boolean {
    if (a == null || b == null) return false;
    // Relative tolerance only: an absolute floor would merge genuinely
    // distinct micro-priced fills (a 5x gap at 1e-5 is still a different fill).
    const scale = Math.max(Math.abs(a), Math.abs(b));
    return Math.abs(a - b) <= Math.max(Number.EPSILON, scale * 1e-4);
}

/**
 * Record another identity for the same trade on an existing debt. The Map key
 * is never migrated: a plan may already have stamped it into a CREATE op, and
 * rewriting the key would orphan that stamp (and let a second counter be
 * minted when the debt stays owed).
 */
function addDebtAlias(entry: CounterDebtEntry | undefined, key: string): void {
    if (!entry || !key || entry.fillKey === key) return;
    if (!Array.isArray(entry.aliases)) entry.aliases = [];
    if (!entry.aliases.includes(key)) entry.aliases.push(key);
}

/** Resolve a stamped fill key to the live Map key, following same-trade aliases. */
export function findCounterDebtKeyByStamp(
    debt: Map<string, CounterDebtEntry> | null | undefined,
    stampedKey: unknown
): string | null {
    if (!(debt instanceof Map) || typeof stampedKey !== 'string') return null;
    if (debt.has(stampedKey)) return stampedKey;
    for (const [key, entry] of debt) {
        if (Array.isArray(entry?.aliases) && entry.aliases.includes(stampedKey)) return key;
    }
    return null;
}

/**
 * Restore one snapshot entry into the ledger. This is the restart loader's
 * ONLY way to write a debt: normal fill intake must go through
 * `recordCounterDebt`, so the single-writer contract stays intact even across
 * a process boundary. Process-only stamps are never restored — the next plan
 * derives its own in-flight protection.
 */
export function restoreCounterDebtFromSnapshot(
    manager: OrderManagerLike,
    entry: CounterDebtEntry
): void {
    const debt = manager._counterDebt;
    if (!(debt instanceof Map) || !entry?.fillKey || debt.has(entry.fillKey)) return;
    debt.set(entry.fillKey, {
        fillKey: entry.fillKey,
        fillSide: entry.fillSide,
        fillSlotId: entry.fillSlotId,
        counterSide: entry.counterSide,
        counterSlotId: entry.counterSlotId,
        at: entry.at,
        attempts: entry.attempts,
        price: entry.price,
        aliases: Array.isArray(entry.aliases) ? [...entry.aliases] : undefined,
        lastDeferReason: entry.lastDeferReason,
        selectedInCycle: false,
        selectedPlanSeq: 0,
    });
}

/**
 * Enforce the ledger cap without ever evicting a debt selected into the
 * current plan. Deferred entries go first, then any unselected entry (Map
 * order = oldest first). A cycle cannot select hundreds of debts, so when
 * every entry is selected we tolerate a small overshoot and warn instead of
 * breaking a counter that may already be broadcasting.
 */
export function evictCounterDebtsBeyondCap(manager: OrderManagerLike): void {
    const debt = manager._counterDebt;
    if (!(debt instanceof Map)) return;
    while (debt.size > MAX_COUNTER_DEBTS) {
        let victim: string | undefined;
        for (const [k, v] of debt) {
            if (!v.selectedInCycle && v.lastDeferReason) { victim = k; break; }
        }
        if (victim == null) {
            for (const [k, v] of debt) {
                if (!v.selectedInCycle) { victim = k; break; }
            }
        }
        if (victim == null && debt.size > MAX_COUNTER_DEBTS + 1) {
            // A single-entry overshoot is tolerated for a genuinely selected
            // cycle (CQ-7). Beyond that, a stale STAMP (not a stale fill) may be
            // evicted — but never one from the current plan, whose CREATE may
            // still be broadcasting.
            const now = Date.now();
            const currentSeq = Number(manager._counterPlanSeq) || 0;
            for (const [k, v] of debt) {
                if (currentSeq > 0 && (Number(v.selectedPlanSeq) || 0) === currentSeq
                && now - (v.selectedAt ?? v.at ?? 0) <= STALE_COUNTER_DEBT_MS) continue;
                if (now - (v.selectedAt ?? v.at ?? 0) > STALE_COUNTER_DEBT_MS) { victim = k; break; }
            }
        }
        if (victim == null) {
            safeWarn(manager, `[COUNTER-DEBT] Ledger cap ${MAX_COUNTER_DEBTS} reached but every debt is selected in the current cycle or recently stamped; skipping eviction`);
            break;
        }
        debt.delete(victim);
        if (manager._metrics) {
            manager._metrics.counterOrdersOwedCount = Math.max(0, (manager._metrics.counterOrdersOwedCount || 0) - 1);
            manager._metrics.counterDebtSlotsCount = debt.size;
        }
        safeWarn(manager, `[COUNTER-DEBT] Dropped debt ${victim}: ledger cap ${MAX_COUNTER_DEBTS} reached`);
    }
}

/**
 * Record the counter obligation for a fill. Returns true only for a new debt
 * (re-delivery replaces the entry without minting a second obligation).
 */
export function recordCounterDebt(manager: OrderManagerLike, fill: CounterFillInput): boolean {
    if (fill.isPartial === true || fill.isDelayedRotationTrigger === true) return false;
    if (fill.type !== ORDER_TYPES.BUY && fill.type !== ORDER_TYPES.SELL) return false;
    try {
        const debt = manager._counterDebt;
        if (!(debt instanceof Map)) return false;
        const fillIdx = typeof fill.id === 'string' ? parseSlotIndex(fill.id) : null;
        const gap = resolveGapSlots(manager as never, manager._genesis?.gapSlots, manager.config ?? undefined);
        if (fillIdx == null || !Number.isFinite(gap) || gap < 0) return false;
        // `fill.id` is the GRID SLOT id and must never be used as the chain
        // history id: a regeneration could otherwise mint a second debt for
        // the same trade.
        const chainKey = fillKeyOf({
            orderId: fill.orderId ?? undefined,
            blockNum: fill.blockNum ?? fill.block_num,
            historyId: fill.historyId
        });
        const orderId = fill.orderId != null ? String(fill.orderId) : '';
        const blockNum = fill.blockNum ?? fill.block_num;
        const block = blockNum == null ? '' : String(blockNum);
        let key: string;
        let prior: CounterDebtEntry | undefined;
        if (chainKey) {
            // Exact re-delivery — including a chain key already aliased onto a
            // stable degraded entry — replaces that one obligation in place.
            const existing = findCounterDebtKeyByStamp(debt, chainKey);
            if (existing) {
                key = existing;
                prior = debt.get(existing);
            } else {
                // Look for the SAME TRADE under the open-orders degraded key
                // (same order + block), not for any debt of this order. A
                // degraded entry that already aliases another key of this trade
                // is spent: a second fill in the SAME block is a distinct
                // obligation and must mint its own debt.
                const orderChainPrefix = `${orderId}:`;
                const degradedPrefix = `degraded|${orderId}|`;
                // Include the blockless pass-1 spelling as well as the same-block
                // one. A degraded entry that already aliases ANY chain key of
                // this order is spent: it has been upgraded by an earlier chain
                // writer (possibly in a different block) and must not steal
                // this fill's obligation.
                const degraded = [
                    ...degradedKeysForTrade(debt, orderId, block),
                    ...blocklessDegradedKeysForOrder(debt, orderId),
                ].filter((k) => {
                    const aliases = debt.get(k)?.aliases;
                    return !Array.isArray(aliases) || !aliases.some((a) =>
                        a.startsWith(orderChainPrefix) || (a.startsWith(degradedPrefix) && a !== k));
                });
                const sameTradeChain = chainKeysForTrade(debt, orderId, block);
                // With several unclaimed degraded entries they are distinct
                // fills. Upgrade only the one whose price matches this chain
                // writer; if there is no such proof, mint a separate chain
                // obligation (a duplicate is conservative, a deleted debt is
                // a lost counter).
                // Price proof is required to join two different spellings of
                // one trade. A chain writer with no price cannot tell a
                // distinct same-block fill from the degraded entry, so it must
                // mint its own obligation: a duplicate counter is recoverable,
                // a dropped one is not (one counter per fill).
                let degradedMatch: string | undefined;
                if (fill.price != null && degraded.length > 0) {
                    degradedMatch = degraded.find((k) => sameFillPrice(priceFromDegradedKey(k), fill.price));
                }
                if (degradedMatch && sameTradeChain.length === 0) {
                    // Keep the degraded Map key: a plan may already have stamped
                    // it into a CREATE. Alias the chain key so either stamp
                    // settles this one debt.
                    key = degradedMatch;
                    prior = debt.get(key);
                    addDebtAlias(prior, chainKey);
                } else {
                    key = chainKey;
                }
            }
        } else {
            // A degraded fill without the full chain triple gets a chain-derived
            // fallback only. The GRID SLOT id must never enter a debt key: a
            // regeneration reuses slot ids, which would mint a second obligation
            // for the same trade (or collide with an unrelated fill at that slot).
            key = `degraded|${orderId}|${block}|${String(fill.price ?? '')}`;
            prior = debt.get(key);
            if (!prior) {
                // Two writers key the same trade differently. Join ONLY onto a
                // chain-keyed debt of this order + block: that is the cross-writer
                // case where both spellings prove one trade. A degraded spelling
                // with a block is NOT proof that two different prices are one
                // fill, so never merge onto another degraded debt — that would
                // silently drop the second fill's counter.
                const sameTradeChain = chainKeysForTrade(debt, orderId, block).filter(
                    (k) => sameFillPrice(debt.get(k)?.price, fill.price)
                );
                if (sameTradeChain.length > 0) {
                    addDebtAlias(debt.get(sameTradeChain[0]), key);
                    return false;
                }
            }
        }
        // With a zero-width gap the fill and counter slots share a price,
        // which the direction rule blocks; step one rung across the pivot.
        const offset = gap > 0 ? gap : 1;
        const counterIdx = fill.type === ORDER_TYPES.SELL ? fillIdx - offset : fillIdx + offset;
        const entry: CounterDebtEntry = {
            fillKey: key,
            fillSide: String(fill.type),
            fillSlotId: String(fill.id),
            counterSide: fill.type === ORDER_TYPES.SELL ? ORDER_TYPES.BUY : ORDER_TYPES.SELL,
            counterSlotId: `slot-${Math.max(0, counterIdx)}`,
            at: prior?.at ?? Date.now(),
            attempts: prior?.attempts ?? 0,
            lastDeferReason: prior?.lastDeferReason,
            selectedInCycle: prior?.selectedInCycle,
            selectedPlanSeq: prior?.selectedPlanSeq,
            selectedAt: prior?.selectedAt,
            // The first authoritative price must survive a re-delivery whose
            // derived price differs; otherwise a later writer cannot tell two
            // same-block fills apart and mints a duplicate debt.
            price: prior?.price ?? fill.price,
            aliases: prior?.aliases
        };
        debt.set(key, entry);
        if (!prior) {
            // lastDeferReason alone is not a safe eviction signal: selecting a
            // debt clears it, so the old cap eviction could drop the OLDEST
            // selected debt (and its in-flight stamped counter).
            evictCounterDebtsBeyondCap(manager);
            if (manager._metrics) {
                manager._metrics.counterOrdersOwedCount = (manager._metrics.counterOrdersOwedCount || 0) + 1;
                manager._metrics.counterDebtSlotsCount = debt.size;
            }
        }
        return !prior;
    } catch (err) {
        // The single owner of the guarantee must not fail silently: a malformed
        // manager or a throwing resolver otherwise loses a counter with no
        // trace. Ordinary partial/type early-returns above stay quiet.
        safeWarn(manager,
            `[COUNTER-DEBT] Could not record obligation for fill ${String(fill.id ?? '')}: ${String(err)}`);
        return false;
    }
}
