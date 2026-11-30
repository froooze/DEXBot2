/**
 * Single owner of the in-memory one-counter-per-fill obligation ledger.
 *
 * A full fill on either rail owes exactly one counter order on the opposite
 * rail. The debt is keyed by chain fill identity, never by the grid slot id
 * (a regeneration can re-use slot ids). Partial residuals and dust-cancel
 * synthetic fills owe nothing: their slot is still live, or the cancellation
 * is maintenance rather than a trade.
 *
 * Nothing here is persisted, and no funds are reserved: sizing stays driven
 * by the side budget. Debts are settled only when their stamped op is
 * confirmed through `clearCounterDebtsFromContexts` in the COW runtime.
 */

import { ORDER_TYPES } from '../../constants.js';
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
 * Degraded debts for one chain order (oldest first). The open-orders sync sees
 * an order disappear without a chain fill event and can only write a degraded
 * key; the history writer later carries the full `orderId:block:historyId`
 * triple. They describe the same trade, so the degraded entry is upgraded to
 * the chain key instead of becoming a second obligation.
 *
 * Deliberately chain-key-format-specific: two DISTINCT chain-keyed full fills
 * of the same order must NOT be merged (the dust-upgrade path can treat a fill
 * as full while a chain residual remains and is later filled again).
 */
function degradedKeysForOrder(debt: Map<string, CounterDebtEntry>, orderId: string): string[] {
    if (!orderId) return [];
    const prefix = `degraded|${orderId}|`;
    return [...debt.keys()].filter((key) => key.startsWith(prefix));
}

/** A full-identity debt for this chain order, if the history writer already won the race. */
function chainKeyForOrder(debt: Map<string, CounterDebtEntry>, orderId: string): string | null {
    if (!orderId) return null;
    const prefix = `${orderId}:`;
    for (const key of debt.keys()) {
        if (key.startsWith(prefix)) return key;
    }
    return null;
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
        if (victim == null) {
            safeWarn(manager, `[COUNTER-DEBT] Ledger cap ${MAX_COUNTER_DEBTS} reached but every debt is selected in the current cycle; skipping eviction`);
            break;
        }
        debt.delete(victim);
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
        let key: string;
        let prior: CounterDebtEntry | undefined;
        if (chainKey) {
            // Upgrade ONE degraded debt from the open-orders writer to the
            // full chain identity rather than minting a second obligation.
            // Preserve its age/attempts so the ranked quota does not reorder
            // it. Any further degraded entries for this order stay owed: the
            // conservative direction is a duplicate counter, not a lost one.
            // Only migrate when no exact chain debt exists yet. If both are
            // present they are distinct obligations (the dust-upgrade path can
            // fully settle one fill while another is still owed); merging them
            // would silently lose a counter.
            const degraded = debt.has(chainKey) ? [] : degradedKeysForOrder(debt, orderId);
            if (degraded.length > 0) {
                prior = debt.get(degraded[0]);
                debt.delete(degraded[0]);
            } else {
                prior = debt.get(chainKey);
            }
            key = chainKey;
        } else {
            // A degraded fill is already owed — possibly under a full chain
            // key from the history writer. Never mint a second debt for it,
            // even when the two writers resolved different prices.
            if (chainKeyForOrder(debt, orderId) || degradedKeysForOrder(debt, orderId).length > 0) return false;
            // A degraded fill without the full chain triple gets a chain-derived
            // fallback only. The GRID SLOT id must never enter a debt key: a
            // regeneration reuses slot ids, which would mint a second obligation
            // for the same trade (or collide with an unrelated fill at that slot).
            key = `degraded|${orderId}|${String(fill.blockNum ?? fill.block_num ?? '')}|${String(fill.price ?? '')}`;
            prior = debt.get(key);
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
            selectedInCycle: prior?.selectedInCycle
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
