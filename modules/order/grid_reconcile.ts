import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

import {
    _countActiveOnGrid, _cancelChainOrder, _recoverStartupSyncFailure,
    _refreshStartupUpdatePlans,
    _executeStartupUpdateBatch,
    _executeStartupSequentialUpdateFallback,
    _executePlannedStartupCreates, _reconcileStartupSide,
} from './grid_reconcile_internal.js';
import { ORDER_TYPES, ORDER_STATES } from '../constants.js';
import { readOpenOrdersGuarded } from '../chain_orders.js';
import { getAssetFeesSafe, pricesOnSameLevel, resolveGapSlots, slotIndexForPrice, priceForSlot, validatePersistedBoundary, boundaryMoveReducesStrands, BOUNDARY_REJECT_PLACED_IN_BAND } from './utils/math.js';
import {
    isOrderPlaced, parseChainOrder, isOrderOnChain, findLiveOrderOwnerByChainId,
    chainOrderMatchesSlotWithTolerance,
    duplicateOrphanLogInfo, resolveEdgeCount,
    reviveVirtualSlotFromChain, getLivePendingBroadcasts, geometryTypeForSlotIndex,
} from './utils/order.js';
import { parseSlotIndex } from './utils/slot.js';
import * as Format from './format.js';
import { getErrorField, getErrorMessage } from '../utils/errors.js';
import type { OrderManagerLike, ChainOrder, ChainOrdersLike, ManagedOrder, ParsedChainEntry, PendingPriceCorrection, GridConfig, LoggerLike, StartupCancelPlan, StartupUpdatePlan, StartupCreatePlan, PipelineSourceLike } from '../types.js';
import { readSlotLifecycle } from './lifecycle.js';
import type { PlacementLease } from '../order/placement_lock.js';

/**
 * Identity-based ownership check for a fresh, parsed startup snapshot. Side
 * counts are insufficient: one live order may be unmapped while another slot
 * is double-owned. `gridOrders` may contain managed orders (read `orderId`) or
 * raw chain-id strings. Callers must pass only ids with confirmed grid-slot
 * ownership (`ownedIds`), NOT a superset that also protects an order from
 * cancellation: a live order whose ownership was never registered is
 * cancel-protected yet unmapped, and must still block CREATEs.
 * Only confirmed cancellations are removed from the result.
 */
export function collectUnmappedStartupOrderIds(
    chainOrders: Array<{ id?: unknown }>,
    gridOrders: Iterable<{ orderId?: unknown } | string>,
    confirmedCancelledIds: ReadonlySet<string> = new Set()
): string[] {
    const mappedIds = new Set<string>();
    for (const order of gridOrders) {
        if (typeof order === 'string') {
            if (order) mappedIds.add(order);
        } else if (order?.orderId) {
            mappedIds.add(String(order.orderId));
        }
    }
    return chainOrders
        .map((order) => String(order?.id ?? ''))
        .filter((id) => id && !mappedIds.has(id) && !confirmedCancelledIds.has(id));
}

/**
 * Ids of live chain orders that currently have confirmed grid-slot ownership
 * (`manager.orders[*].orderId`). This is `ownedIds`, deliberately NOT the
 * broader cancel-protection superset (`protectedFromCancelIds`).
 */
export function collectOwnedOrderIds(manager: OrderManagerLike | null | undefined): string[] {
    const owned = new Set<string>();
    const orders = manager?.orders;
    if (orders) {
        for (const order of orders.values()) {
            if (order?.orderId) owned.add(String(order.orderId));
        }
    }
    return [...owned];
}

/**
 * Shared recompute for `_unmappedStartupOrderIds` (finding: stale ownership
 * gate). Identity-based: a live chain order with no registered grid-slot
 * owner remains unmapped unless it was confirmed-cancelled this pass.
 */
export function recomputeUnmappedStartupOrderIds(
    manager: OrderManagerLike | null | undefined,
    chainOrders: Array<{ id?: unknown }>,
    confirmedCancelledIds: ReadonlySet<string> = new Set()
): string[] {
    return collectUnmappedStartupOrderIds(
        chainOrders,
        collectOwnedOrderIds(manager),
        confirmedCancelledIds
    );
}

/**
 * Low-level publish of `_unmappedStartupOrderIds`. Clears
 * `_startupOwnershipResyncRetryUsed` when nothing remains unmapped; clears
 * `_startupOwnershipResyncRetryPending` only when `resetPending` is set.
 *
 * `_startupOwnershipResyncRetryPending` is owned by the structural-resync
 * scheduler (set when a follow-up is queued, cleared when it is consumed).
 * The persisted-grid reload path does NOT reset it; the full reconcile path
 * (`reconcileGridOrders`) does, matching where a conflict is first seen.
 */
function publishUnmappedStartupOrderSnapshot(
    manager: OrderManagerLike | null | undefined,
    unmapped: string[],
    options: { resetPending?: boolean } = {}
): string[] {
    if (manager) {
        manager._unmappedStartupOrderIds = unmapped.slice();
        if (unmapped.length === 0) {
            manager._startupOwnershipResyncRetryUsed = false;
            if (options.resetPending === true) manager._startupOwnershipResyncRetryPending = false;
        }
    }
    return unmapped;
}

/**
 * Recompute AND publish `_unmappedStartupOrderIds`, clearing the bounded
 * ownership-retry budget when nothing remains unmapped. Shared helper called
 * by BOTH the full startup reconcile and the persisted-grid reload success
 * path so a reload that adopts every order cannot leave a stale
 * process-lifetime gate. `_startupOwnershipResyncRetryPending` is left to the
 * structural-resync scheduler.
 *
 * `excludedIds` removes ids from `_unmappedStartupOrderIds`. It is a superset
 * of "confirmed-cancelled" semantics: a caller may also exclude deliberately
 * HELD non-blocking unmatched orders (e.g. out-of-grid `-deferred` holds on
 * the persisted-grid reload path), which are not cancellations. The same-slot
 * CREATE re-validation (`validateCreateTargetSlots`) remains the authority
 * that blocks a duplicate CREATE; this set only trims the unmapped report.
 */
export function applyUnmappedStartupOrderSnapshot(
    manager: OrderManagerLike | null | undefined,
    chainOrders: Array<{ id?: unknown }>,
    excludedIds: ReadonlySet<string> = new Set()
): string[] {
    const unmapped = recomputeUnmappedStartupOrderIds(manager, chainOrders, excludedIds);
    return publishUnmappedStartupOrderSnapshot(manager, unmapped);
}

function _startupChainSnapshotSignature(orders: ChainOrder[], manager: OrderManagerLike): Map<string, string> {
    const signature = new Map<string, string>();
    for (const raw of Array.isArray(orders) ? orders : []) {
        if (!raw?.id) continue;
        const parsed = parseChainOrder(raw, manager.assets);
        if (!parsed) continue;
        signature.set(String(raw.id), `${parsed.type}|${parsed.price}|${parsed.size}`);
    }
    return signature;
}

/**
 * Validate a Phase-1 startup cancellation immediately before Phase 2.
 * The plan is only safe if its specific chain order is still unchanged and
 * the live grid still has the same ownership/role that justified the
 * cancellation. Other orders may have legitimately changed since planning.
 */
function _startupCancelPlanStillCurrent(
    plan: StartupCancelPlan,
    manager: OrderManagerLike,
    initialChainSignature: Map<string, string>,
    currentChainSignature: Map<string, string>
): boolean {
    const chainOrderId = String(plan?.chainOrderId || '');
    if (!chainOrderId || !currentChainSignature.has(chainOrderId)) return false;
    if (currentChainSignature.get(chainOrderId) !== initialChainSignature.get(chainOrderId)) return false;

    if (plan.gridOrderId) {
        // Geometry identity is compared through the same resolver the PLAN used
        // (resolveGapSlots), never the raw `_gapSlots` field: an unpublished field
        // would compare `undefined` against the plan's derived band and skip every
        // cancellation as "stale".
        if (plan.boundaryIdx !== undefined && (
            plan.boundaryIdx !== manager?.boundaryIdx || plan.gapSlots !== resolveGapSlots(manager)
        )) return false;
        const slot = manager?.orders instanceof Map ? manager.orders.get(plan.gridOrderId) : null;
        if (!slot || !isOrderOnChain(slot) || slot.orderId !== plan.chainOrderId) return false;
        if (plan.orderType && slot.type !== plan.orderType) return false;
        if (plan.gridOrder && Number.isFinite(Number(plan.gridOrder.price))
            && Number(slot.price) !== Number(plan.gridOrder.price)) return false;
        return true;
    }

    // An originally unmatched plan is safe only while the chain order is still
    // untracked. If it has since been adopted into any live slot, skip it.
    return !findLiveOrderOwnerByChainId(manager, plan.chainOrderId);
}

/**
 * Resume a persisted grid whose order ids no longer match the book, by
 * re-adopting the live chain orders into the frozen ladder (nearest-slot).
 *
 * The name is historical: there is no price matcher here any more. It loads the
 * persisted grid (which establishes the price ladder, or is refused with
 * MissingGenesisError and reported as "not resumed") and lets the normal sync
 * bind each live chain order to the slot its price maps to. A grid whose ladder
 * is unusable never resumes — the caller regenerates.
 *
 * Returns { resumed: boolean, matchedCount: number }.
 * @param {Object} params - Destructured parameters
 * @param {Object} params.manager - OrderManager instance
 * @param {Array<Object>} params.persistedGrid - Persisted grid orders
 * @param {Array<Object>} params.chainOpenOrders - On-chain open orders
 * @param {Object} params.logger - Logger instance
 * @param {Function} params.storeGrid - Grid persistence callback
 * @returns {Promise<{resumed: boolean, matchedCount: number}>}
 */
export async function attemptResumePersistedGridByPriceMatch({
    manager,
    persistedGrid,
    chainOpenOrders,
    logger,
    storeGrid,
    boundaryIdx = null,
    genesis = null,
    pricingSignature,
}: {
    manager: OrderManagerLike;
    persistedGrid: ManagedOrder[];
    chainOpenOrders: ChainOrder[];
    logger: LoggerLike;
    storeGrid: (orders: ManagedOrder[]) => unknown;
    boundaryIdx?: number | null;
    genesis?: unknown;
    pricingSignature?: unknown;
}): Promise<{ resumed: boolean; matchedCount: number }> {
    if (!Array.isArray(persistedGrid) || persistedGrid.length === 0) return { resumed: false, matchedCount: 0 };
    if (!Array.isArray(chainOpenOrders) || chainOpenOrders.length === 0) return { resumed: false, matchedCount: 0 };
    if (!manager || typeof manager.synchronizeWithChain !== 'function') return { resumed: false, matchedCount: 0 };

    try {
        logger && logger.log && logger.log('No matching active order IDs found. Attempting to re-adopt by ladder level...', 'info');
        const { loadGrid } = require('./grid');
        // Prefer explicit genesis if caller wired it, else fall back to manager._genesis
        const genesisArg = genesis ?? manager._genesis ?? null;
        // This is a resume/adoption path, not a poison-ingestion path. Pure
        // in-band stranding is the normal SPREAD-GUARD / partial-fill-anchor
        // state and GAP-EVAC owns cleanup; keep the persisted boundary so a
        // re-anchor surviving in the snapshot is not rebuilt away here.
        await loadGrid(manager, persistedGrid, boundaryIdx, genesisArg, { tolerateTransientStranding: true, pricingSignature });
        await manager.synchronizeWithChain(chainOpenOrders, 'readOpenOrders');

        const matchedOrderIds = new Set(
            (Array.from(manager.orders.values()))
                .filter((o) => o && isOrderOnChain(o))
                .map((o) => o.orderId)
                .filter(Boolean)
        );

        if (matchedOrderIds.size === 0) {
            logger && logger.log && logger.log('Ladder-level re-adoption found no matches. Generating new grid.', 'info');
            return { resumed: false, matchedCount: 0 };
        }

        logger && logger.log && logger.log(`Successfully re-adopted ${matchedOrderIds.size} orders by ladder level. Resuming with existing grid.`, 'info');
        if (typeof storeGrid === 'function') {
            await storeGrid(Array.from(manager.orders.values()));
        }
        return { resumed: true, matchedCount: matchedOrderIds.size };
    } catch (err) {
        logger && logger.log && logger.log(`Ladder-level resume attempt failed: ${err && getErrorMessage(err) ? getErrorMessage(err) : err}`, 'warn');
        return { resumed: false, matchedCount: 0 };
    }
}

/**
 * Decide whether a startup should regenerate the grid or resume a persisted grid.
 *
 * Resulting behavior matches the existing startup policy:
 * - If no persisted grid -> regenerate
 * - If any persisted ACTIVE orderId exists on-chain -> resume
 * - Else if there are on-chain orders -> attempt price-based matching; resume if it matches any
 * - Else -> regenerate
 * @param {Object} params - Destructured parameters
 * @param {Array<Object>} params.persistedGrid - Persisted grid orders
 * @param {Array<Object>} params.chainOpenOrders - On-chain open orders
 * @param {Object} params.manager - OrderManager instance
 * @param {Object} params.logger - Logger instance
 * @param {Function} params.storeGrid - Grid persistence callback
 * @param {Function} [params.attemptResumeFn=attemptResumePersistedGridByPriceMatch] - Resume function
 * @returns {Promise<Object>} { shouldRegenerate, hasActiveMatch, resumedByPrice, matchedCount }
 */
export async function decideStartupGridAction({
    persistedGrid,
    chainOpenOrders,
    manager,
    logger,
    storeGrid,
    boundaryIdx = null,
    genesis = null,
    pricingSignature,
    attemptResumeFn = attemptResumePersistedGridByPriceMatch,
}: {
    persistedGrid: ManagedOrder[];
    chainOpenOrders: ChainOrder[];
    manager: OrderManagerLike;
    logger: LoggerLike;
    storeGrid: (orders: ManagedOrder[]) => unknown;
    boundaryIdx?: number | null;
    genesis?: unknown;
    pricingSignature?: unknown;
    attemptResumeFn?: typeof attemptResumePersistedGridByPriceMatch;
}) {
    const persisted = Array.isArray(persistedGrid) ? persistedGrid : [];
    const chain = Array.isArray(chainOpenOrders) ? chainOpenOrders : [];

    if (persisted.length === 0) {
        return { shouldRegenerate: true, hasActiveMatch: false, resumedByPrice: false, matchedCount: 0 };
    }

    const chainOrderIds = new Set(chain.map(o => o && o.id).filter(Boolean));
    const hasActiveMatch = persisted.some(order => order && order.state === ORDER_STATES.ACTIVE && order.orderId && chainOrderIds.has(order.orderId));
    if (hasActiveMatch) {
        return { shouldRegenerate: false, hasActiveMatch: true, resumedByPrice: false, matchedCount: 0 };
    }

    if (chain.length > 0) {
        const resume = await attemptResumeFn({ manager, persistedGrid: persisted, chainOpenOrders: chain, logger, storeGrid, boundaryIdx, genesis, pricingSignature });
        return { shouldRegenerate: !resume.resumed, hasActiveMatch: false, resumedByPrice: !!resume.resumed, matchedCount: resume.matchedCount || 0 };
    }

    return { shouldRegenerate: true, hasActiveMatch: false, resumedByPrice: false, matchedCount: 0 };
}

/**
 * Chain-rail boundary consistency for startup/rebuild reconcile.
 *
 * Phase-1 pairing is positional: the i-th unmatched chain order is
 * re-priced onto the i-th desired slot picked from the boundary. That is
 * only sound while the boundary is consistent with where the live chain
 * rails actually rest. When it is not — the live incident being a rebuild
 * whose boundary was anchored ~64 slots below the resting rails off a
 * dust-fill pivot — the pairing rewrites every chain price by the anchor
 * error (buys placed @5765 were relocated onto @4513 slots), and the
 * cross-guard then refuses the opposite side's relocations, splitting
 * the book between grid geometry and chain reality.
 *
 * The resting chain rails are the strongest geometry evidence available
 * at this point (live money, already placed): map each side's chain
 * prices onto the genesis ladder (in-rail, within one increment —
 * `slotIndexForPrice` clamps out-of-rail prices, so both checks are
 * load-bearing) and clamp the boundary into the range the rails allow:
 * `topBuyIdx <= boundary <= botSellIdx - gap - 1`.
 *
 * STRAY RULE (retrospective §9.10/P3 — "strays do not vote"): orders on
 * the wrong side of the boundary line are strays (a stranded hold, a
 * refused-commit adoption at an old level). A minority of strays never
 * votes: own-side remnants define the rail, and that side's bound cannot
 * exclude the current boundary. Only a strict MAJORITY of a side resting
 * across the line (more violating than own-side orders, or no own-side
 * order at all) evidences a wholesale-contradicted boundary (the rebuild
 * incident); that side's rail is then the extreme of the largest
 * CONTIGUOUS cluster of the violating set (a slot gap > 3 breaks a
 * cluster), so an isolated far stray cannot cite itself as the rail, and
 * equal-size clusters prefer the one closer to the boundary. Crossed rails
 * (empty range), missing genesis/boundary, or no on-ladder chain orders
 * fail soft to the current boundary.
 */
export function deriveChainRailBoundary(
    manager: OrderManagerLike | null | undefined,
    parsedEntries: Array<{ type?: unknown; price?: unknown }> | null | undefined
): { boundaryIdx: number; currentBoundaryIdx: number; lo: number; hi: number; topBuyIdx: number | null; botSellIdx: number | null; gapSlots: number } | null {
    try {
        if (!manager || !Array.isArray(parsedEntries) || parsedEntries.length === 0) return null;
        const genesis = (manager as unknown as { _genesis?: { priceLevels?: unknown } | null })._genesis;
        const levels = genesis?.priceLevels;
        if (!genesis || !Array.isArray(levels) || levels.length === 0) return null;
        const lo0 = Number(levels[0]);
        const hi0 = Number(levels[levels.length - 1]);
        if (!Number.isFinite(lo0) || !Number.isFinite(hi0) || hi0 <= 0) return null;
        const gap = Number(resolveGapSlots(manager, (genesis as { gapSlots?: unknown }).gapSlots));
        if (!Number.isFinite(gap) || gap < 0) return null;
        const incrementPct = Math.abs(Number((manager as unknown as { config?: { incrementPercent?: unknown } })?.config?.incrementPercent));
        const maxDrift = Number.isFinite(incrementPct) && incrementPct > 0 ? incrementPct / 100 : 0.005;
        const g = genesis as Parameters<typeof slotIndexForPrice>[1];
        const buyIdxs: number[] = [];
        const sellIdxs: number[] = [];
        for (const e of parsedEntries) {
            if (!e || (e.type !== ORDER_TYPES.BUY && e.type !== ORDER_TYPES.SELL)) continue;
            const price = Number(e.price);
            if (!Number.isFinite(price) || price <= 0 || price < lo0 || price > hi0) continue;
            let idx: number;
            let level: number;
            try {
                idx = Number(slotIndexForPrice(price, g));
                level = Number(priceForSlot(idx, g));
            } catch { continue; }
            if (!Number.isFinite(idx) || idx < 0 || !Number.isFinite(level) || level <= 0) continue;
            if (Math.abs(level - price) / price > maxDrift) continue;
            if (e.type === ORDER_TYPES.BUY) buyIdxs.push(idx);
            else sellIdxs.push(idx);
        }
        if (buyIdxs.length === 0 && sellIdxs.length === 0) return null;
        const currentRaw = (manager as unknown as { boundaryIdx?: unknown }).boundaryIdx;
        if (currentRaw === null || currentRaw === undefined || (currentRaw as unknown) === '') return null;
        const current = Number(currentRaw);
        if (!Number.isFinite(current)) return null;
        const floorGap = Math.floor(gap);
        const ceiling = Math.max(0, levels.length - floorGap - 1);
        const sellStart = current + floorGap + 1;
        // STRAY RULE (P3 "strays do not vote"): wrong-side orders are strays.
        // A minority is ignored and own-side remnants define the rail; only a
        // strict majority on the wrong side (wholesale contradiction) overrides
        // them, using the extreme of the largest contiguous cluster in the
        // violating set (slot gap > STRAY_GAP breaks a cluster) so an isolated
        // far stray cannot cite itself as the rail.
        const STRAY_GAP = 3;
        const largestCluster = (sorted: number[], preferLow: boolean): number[] => {
            if (sorted.length === 0) return sorted;
            let bestStart = 0;
            let bestLen = 1;
            let curStart = 0;
            for (let i = 1; i <= sorted.length; i++) {
                const gapBreak = i === sorted.length || (sorted[i] - sorted[i - 1]) > STRAY_GAP;
                if (gapBreak) {
                    const len = i - curStart;
                    const better = len > bestLen || (len === bestLen && (preferLow ? curStart < bestStart : curStart > bestStart));
                    if (better) { bestStart = curStart; bestLen = len; }
                    curStart = i;
                }
            }
            return sorted.slice(bestStart, bestStart + bestLen);
        };

        let topBuyIdx: number | null = null;
        let lo = 0;
        if (buyIdxs.length > 0) {
            const violating = buyIdxs.filter((i) => i > current).sort((a, b) => a - b);
            const own = buyIdxs.filter((i) => i <= current);
            if (violating.length > own.length) {
                // Majority on wrong side: boundary wholesale-contradicted.
                // Prefer the lower cluster on tie (closer to boundary).
                const cluster = largestCluster(violating, true);
                topBuyIdx = cluster.length > 0 ? cluster[cluster.length - 1] : null;
            } else {
                topBuyIdx = own.length > 0 ? Math.max(...own) : null;
            }
            lo = topBuyIdx !== null ? topBuyIdx : 0;
        }
        let botSellIdx: number | null = null;
        let hi = ceiling;
        if (sellIdxs.length > 0) {
            const violating = sellIdxs.filter((i) => i < sellStart).sort((a, b) => a - b);
            const own = sellIdxs.filter((i) => i >= sellStart);
            if (violating.length > own.length) {
                // Prefer the higher cluster on tie (closer to sellStart).
                const cluster = largestCluster(violating, false);
                botSellIdx = cluster.length > 0 ? cluster[0] : null;
            } else {
                botSellIdx = own.length > 0 ? Math.min(...own) : null;
            }
            hi = botSellIdx !== null ? botSellIdx - floorGap - 1 : ceiling;
        }
        if (lo > hi) return null;
        const boundaryIdx = Math.max(0, Math.min(ceiling, Math.max(lo, Math.min(hi, current))));
        return { boundaryIdx, currentBoundaryIdx: current, lo, hi, topBuyIdx, botSellIdx, gapSlots: floorGap };
    } catch {
        return null;
    }
}

/**
 * Reconcile existing on-chain orders to a newly generated grid.
 *
 * Policy (per side):
 * - Prefer updating existing unmatched chain orders to match the target grid slots.
 * - Then create missing orders if chain has fewer than target.
 * - Then cancel excess orders if chain has more than target.
 *
 * Targets are derived from config.coreOrders.{buy,sell} and chain counts are computed
 * from current on-chain open orders.
 * @param {Object} params - Destructured parameters
 * @param {Object} params.manager - OrderManager instance
 * @param {Object} params.config - Bot configuration
 * @param {string} params.account - Account ID or name
 * @param {string} params.privateKey - Active/owner private key
 * @param {Function} params.chainOrders - Chain order query function
 * @param {Array<Object>} params.chainOpenOrders - On-chain open orders
 * @returns {Promise<Object|null>} Reconciliation result, or null when reconciliation completes without a summary object
 */
export async function reconcileGridOrders({
    manager,
    config,
    account,
    privateKey,
    chainOrders,
    chainOpenOrders,
    options = {},
}: {
    manager: OrderManagerLike;
    config: GridConfig;
    account: string;
    privateKey: string;
    chainOrders: ChainOrdersLike;
    chainOpenOrders: ChainOrder[];
    options?: {
        /** Rebuild callers own the rebuild and must be allowed to reconcile. */
        allowDuringRebuild?: boolean;
        /**
         * Bot-owned pipeline source for the startup top-up's unsettled-fill gate (B2).
         * Its `manager` MUST be the `manager` passed to this call: the reader falls
         * back to `source.manager` for manager-level crawls, and a detached stub
         * would silently read the wrong manager's pipeline (a fail-open top-up).
         * Bot-owning callers pass the bot; `recalculateGrid` omits it and keeps the
         * manager-only gate plus the structural-rebuild bracket.
         */
        pipelineSource?: PipelineSourceLike;
    };
}) {
    // Parameter validation
    if (!manager || typeof manager.synchronizeWithChain !== 'function') {
        throw new Error('reconcileGridOrders: manager must be provided with synchronizeWithChain method');
    }
    if (typeof manager.getOrdersByTypeAndState !== 'function') {
        throw new Error('reconcileGridOrders: manager.getOrdersByTypeAndState method not found');
    }
    if (!account || !privateKey) {
        throw new Error('reconcileGridOrders: account and privateKey are required');
    }
    if (!chainOrders || typeof chainOrders.cancelOrder !== 'function' || typeof chainOrders.createOrder !== 'function') {
        throw new Error('reconcileGridOrders: chainOrders must provide cancelOrder and createOrder methods');
    }
    if (typeof chainOrders.readOpenOrders !== 'function') {
        throw new Error('reconcileGridOrders: chainOrders.readOpenOrders is required for recovery sync');
    }
    const supportsBatchUpdate = typeof chainOrders.buildUpdateOrderOp === 'function' && typeof chainOrders.executeBatch === 'function';
    const supportsSequentialUpdate = typeof chainOrders.updateOrder === 'function';
    if (!supportsBatchUpdate && !supportsSequentialUpdate) {
        throw new Error('reconcileGridOrders: chainOrders must provide updateOrder or (buildUpdateOrderOp + executeBatch) for startup updates');
    }

    const logger = manager && manager.logger;
    const dryRun = !!(config && config.dryRun);

    // A maintenance/targeted reconcile must NOT broadcast while a structural
    // rebuild owns placement: Phase 1 mutates the master and Phase 2 places
    // orders, so running it inside the rebuild re-creates the duplicate class
    // the rebuild's own reconcile is designed to avoid. Rebuild callers pass
    // allowDuringRebuild (they ARE the rebuild and run update-first).
    const rebuildInProgress = manager.isStructuralRebuildInProgress?.() === true;
    if (rebuildInProgress && options.allowDuringRebuild !== true) {
        logger?.log?.(
            'Reconcile deferred: structural grid rebuild in progress; the rebuild owns placement and update-first repair',
            'info'
        );
        return null;
    }

    // PHASE 1: In-memory reconciliation under lock — planning runs with no
    // blockchain I/O INSIDE the lock. All cancellations are collected into
    // plannedCancels and executed in Phase 2. This keeps the lock hierarchy
    // clean (no _gridLock held across sync calls).
    //
    // The exclusive placement region is acquired BEFORE the chain snapshot is
    // used: the caller read the chain before this call, and waiting up to 120s
    // for placement lets another path broadcast in between. Planning from that
    // stale view is the duplicate-class race. After the acquire we re-read the
    // chain (guarded: non-truncated, non-empty) so Phase 1/2 work from a
    // snapshot no older than the region. Held across Phase 1 + Phase 2 and
    // released after stopBroadcasting in the finally below.
    // TOKEN-LEVEL HOLDER: this function acquires and releases its own placement
    // lease because it must span Phase 1 (planning) and Phase 2 (broadcasting)
    // — a `withPlacement` callback body would invert the phase structure. Every
    // OTHER chain-mutating path goes through `manager.withPlacement()`; keep it
    // that way (see placement_lock.ts).
    let placementLease: PlacementLease | null = null;
    let regionStarted = false;
    const releaseRegion = () => {
        if (regionStarted) manager.stopBroadcasting?.();
        placementLease?.release();
        placementLease = null;
    };

    let chainSnapshot: ChainOrder[] = Array.isArray(chainOpenOrders) ? chainOpenOrders : [];
    const activeCfg = (config && config.coreOrders) ? config.coreOrders : {};
    let targetBuy = Math.max(0, Number.isFinite(Number(activeCfg.buy)) ? Number(activeCfg.buy) : 1)
        + resolveEdgeCount(config, 'buy');
    let targetSell = Math.max(0, Number.isFinite(Number(activeCfg.sell)) ? Number(activeCfg.sell) : 1)
        + resolveEdgeCount(config, 'sell');
    let phase1Result;
    try {
        if (typeof manager.acquirePlacement === 'function') {
            placementLease = await manager.acquirePlacement('startup-reconcile', { timeoutMs: 120000 });
            if (!placementLease) {
                logger?.log?.(
                    'Startup reconcile: exclusive placement region unavailable (timeout/shutdown); deferring to the next sync cycle.',
                    'warn'
                );
                return null;
            }
        }
        try {
            const refreshed = await readOpenOrdersGuarded(chainOrders, account, {
                log: (msg: string, level?: string) => logger?.log?.(msg, level),
                label: 'STARTUP-RECONCILE',
                detail: 'post-placement refresh',
                deferEmpty: true,
            });
            if (Array.isArray(refreshed) && refreshed.length > 0) {
                chainSnapshot = refreshed;
                logger?.log?.(
                    `Startup reconcile: refreshed ${chainSnapshot.length} open order(s) after acquiring placement`,
                    'debug'
                );
            }
        } catch (readErr) {
            // Keep the caller's snapshot; the Phase 2 re-checks still guard the
            // destructive decisions.
            logger?.log?.(
                `Startup reconcile: post-acquire open-orders refresh failed (${getErrorMessage(readErr)}); using caller snapshot`,
                'warn'
            );
        }

        const parsedChain: ParsedChainEntry[] = chainSnapshot
            .map((co) => ({ chain: co, parsed: parseChainOrder(co, manager.assets) }))
            .filter((x): x is ParsedChainEntry => x.parsed !== null);

        const chainBuys = parsedChain.filter((x) => x.parsed.type === ORDER_TYPES.BUY).map((x) => x.chain);
        const chainSells = parsedChain.filter((x) => x.parsed.type === ORDER_TYPES.SELL).map((x) => x.chain);

        // Chain-rail boundary consistency (see deriveChainRailBoundary):
        // evaluated against the post-placement snapshot, applied inside
        // the Phase-1 lock below before any pairing reads the boundary.
        const chainRailCorrection = deriveChainRailBoundary(
            manager,
            parsedChain.map((x) => ({ type: x.parsed.type, price: x.parsed.price }))
        );

        // Start the broadcast region INSIDE the try so a throw releases the
        // placement lease in the catch below.
        regionStarted = typeof manager.startBroadcasting === 'function';
        if (regionStarted) manager.startBroadcasting?.();
        phase1Result = await manager._gridLock.acquire(async () => {
        if (typeof manager._applyOrderUpdate !== 'function') {
            throw new Error('manager._applyOrderUpdate is required for startup reconciliation');
        }
        const applyUpdate = manager._applyOrderUpdate.bind(manager);

        // Apply the chain-rail correction before any window accounting or
        // pairing reads the boundary: retype the virtual slots between the
        // old and corrected geometry (placed slots keep their type — the
        // SPREAD GUARD principle; the picker is geometry-filtered by index,
        // and this reconcile re-prices placed orders itself), then publish
        // the corrected boundary through the same restore write the load
        // paths use.
        if (chainRailCorrection && chainRailCorrection.boundaryIdx !== chainRailCorrection.currentBoundaryIdx) {
            const target = chainRailCorrection.boundaryIdx;
            const gapSlots = chainRailCorrection.gapSlots;
            // FINAL GATE — the SAME validator the restore/commit/rail-clamp
            // paths use (retrospective §9.10/P3): the correction may never
            // legalize a boundary that strands a placed order inside the
            // implied band. Dense ladders only (the validator's ceiling is
            // array-derived; on a sparse map it would refuse everything),
            // with the violation-reducing-repair allowance mirroring
            // deriveRailBoundary. On a fresh rebuild every slot is virtual
            // and the gate passes trivially; on a loaded grid whose placed
            // orders the clamp would strand, the correction is skipped and
            // the existing GAP-EVAC/COW machinery keeps ownership.
            let correctionBlocked = false;
            {
                const slotsForGate = Array.from(manager.orders.values());
                let maxSlotIdx: number | null = null;
                for (const s of slotsForGate as Array<{ id?: unknown }>) {
                    const parsed = parseSlotIndex(s?.id);
                    if (parsed !== null && parsed !== undefined && Number.isFinite(Number(parsed))) {
                        maxSlotIdx = maxSlotIdx === null ? Number(parsed) : Math.max(maxSlotIdx, Number(parsed));
                    }
                }
                const dense = slotsForGate.length > 0 && maxSlotIdx !== null && Number(maxSlotIdx) === slotsForGate.length - 1;
                if (dense) {
                    const check = validatePersistedBoundary(target, slotsForGate, gapSlots);
                    if (!check || check.ok !== true) {
                        const repairsStrands = check?.reason === BOUNDARY_REJECT_PLACED_IN_BAND
                            && boundaryMoveReducesStrands(chainRailCorrection.currentBoundaryIdx, target, slotsForGate, gapSlots);
                        if (!repairsStrands) {
                            correctionBlocked = true;
                            logger?.log?.(
                                `Startup reconcile: chain-rail boundary correction ${chainRailCorrection.currentBoundaryIdx} -> ${target} refused by the persisted-boundary gate (${check?.reason ?? 'unknown'}); keeping the current boundary`,
                                'warn'
                            );
                        }
                    }
                }
            }
            for (const slot of correctionBlocked ? [] : manager.orders.values()) {
                if (!slot || isOrderOnChain(slot)) continue;
                const idx = parseSlotIndex(slot.id);
                if (idx === null) continue;
                const wantType = geometryTypeForSlotIndex(idx, target, gapSlots);
                if (!wantType || slot.type === wantType) continue;
                await applyUpdate({ ...slot, type: wantType }, 'startup-chain-rail-boundary', { skipAccounting: true });
            }
            if (!correctionBlocked) {
                manager._restoreBoundary?.(target);
                manager.notifyBoundaryUpdate?.(target);
                // The pivot that anchored the contradicted boundary is part of
                // the same bad geometry: left armed, its direction rule would
                // make the startup picker skip every rail slot on the correct
                // side of the last fill and fall through to the pre-correction
                // levels — re-creating the relocation this correction exists
                // to prevent. Live chain rails outrank it; drop it and let the
                // guard re-arm on the next real fill.
                manager._resetLastFillPivot?.('chain-rail boundary correction');
                logger?.log?.(
                    `Startup reconcile: boundary corrected ${chainRailCorrection.currentBoundaryIdx} -> ${target} from chain rails ` +
                    `(topBuyIdx=${chainRailCorrection.topBuyIdx}, botSellIdx=${chainRailCorrection.botSellIdx}, allowed=[${chainRailCorrection.lo}, ${chainRailCorrection.hi}]); ` +
                    `the previous boundary contradicted the resting chain orders and positional pairing would have relocated them by the anchor error; ` +
                    `last-fill pivot cleared (it anchored the contradicted geometry)`,
                    'warn'
                );
            }
        }

        const chainIds = new Set<string>((Array.isArray(chainSnapshot) ? chainSnapshot : []).map(o => o?.id).filter((id): id is string => Boolean(id)));
        const chainOrderById = new Map<string, ChainOrder>();
        for (const raw of (Array.isArray(chainSnapshot) ? chainSnapshot : [])) {
            if (raw?.id) chainOrderById.set(String(raw.id), raw);
        }
        for (const order of manager.orders.values()) {
            if (isOrderPlaced(order)) {
                if (!order.orderId || !chainIds.has(order.orderId)) {
                    // Absence-decision guard: only virtualize as a phantom when
                    // the absence is trustworthy. An orderId assigned within the
                    // sync-lock window may be an in-flight create/adopt whose
                    // broadcast has not landed or is not yet visible to a
                    // lagging/truncated read. Virtualizing it here and
                    // re-creating would duplicate a real live order (the
                    // reconcile-timeout death-spiral root cause). Same unified
                    // guard as the sync engine and the fund recalibration sweep,
                    // read through the slot so the persisted create-uncertain
                    // marker participates too. Ghost orders (PARTIAL + size=0)
                    // still pass through so known fills get cleaned up.
                    const lifecycle = readSlotLifecycle(manager, order);
                    const isGhost = order.size <= 0 && order.state === ORDER_STATES.PARTIAL;
                    if (!isGhost && lifecycle.isInFlight()) {
                        const reason = lifecycle.isRecentlyAssigned()
                            ? `freshly assigned ${Date.now() - lifecycle.assignedAt}ms ago`
                            : lifecycle.isUnresolved
                                ? 'its lifecycle phase is unresolved (a lost CREATE receipt or an ambiguous read)'
                                : 'recently committed';
                        logger?.log?.(
                            `Startup: Order ${order.id} (ID ${order.orderId}) absent from snapshot but ${reason}; ` +
                            `deferring phantom cleanup (duplicate-order protection).`,
                            'warn'
                        );
                        continue;
                    }
                    logger?.log?.(`Startup: Found phantom order ${order.id} (ID ${order.orderId}) not on chain. Resetting to VIRTUAL.`, 'warn');

                    await applyUpdate({
                        ...order,
                        state: ORDER_STATES.VIRTUAL,
                        orderId: "",
                        rawOnChain: null
                    }, 'startup-phantom', { skipAccounting: true });
                }
            } else if (order.orderId && chainIds.has(String(order.orderId))) {
                // DARK LEVEL: the slot is not placed but its chain order is
                // still live (a phantom cleanup on a truncated read, or a
                // refused-commit adoption). Left as-is it is invisible to
                // window accounting (_countActiveOnGrid counts only
                // ACTIVE/PARTIAL) while its order still counts in chainCount —
                // so this side reads a shortfall it can never repair, and the
                // planner sees a free level that already holds an order (the
                // duplicate-price precondition). Revive in place: no broadcast,
                // and only when the order really rests at this slot's level.
                const rawChain = chainOrderById.get(String(order.orderId)) ?? null;
                const parsedChain = rawChain ? parseChainOrder(rawChain, manager.assets) : null;
                // The helper logs the revive itself (one warn line, same text
                // on both call sites) — no second log here.
                await reviveVirtualSlotFromChain(
                    manager,
                    order,
                    parsedChain,
                    rawChain,
                    'startup-revive',
                    { skipAccounting: true }
                );
            }
        }

        const matchedChainOrderIds = new Set<string>();
        for (const gridOrder of manager.orders.values()) {
            if (gridOrder && gridOrder.orderId) {
                matchedChainOrderIds.add(gridOrder.orderId);
            }
        }

        const unmatchedChain = (Array.isArray(chainSnapshot) ? chainSnapshot : []).filter((co) => co && !matchedChainOrderIds.has(co.id));
        let unmatchedParsed: ParsedChainEntry[] = unmatchedChain
            .map((co) => ({ chain: co, parsed: parseChainOrder(co, manager.assets) }))
            .filter((x): x is ParsedChainEntry => x.parsed !== null);

        const plannedCancels: StartupCancelPlan[] = [];
        const cancelledDuplicateIds = new Set<string>();
        // "Unmatched" here is a PRE-adoption observation: the order is about to
        // be price-updated onto the regenerated ladder by _reconcileStartupSide
        // in this same reconcile pass. Logging it at WARN (40 lines per rebuild)
        // made the §7 counter measure resolved transients as orphans. Collect
        // the diagnostics, then emit them after Phase 1 when the outcome is
        // known: resolved -> debug, genuinely unresolved -> warn.
        const unmatchedDiagnostics: Array<{ orderId: string; message: string }> = [];
        const activeGridOrders = (Array.from(manager.orders.values())).filter((o) => o && o.orderId && isOrderPlaced(o));
        // Update-first policy: unmatched chain orders are NEVER cancelled here.
        // They flow into _reconcileStartupSide below, which price-updates them onto
        // rail slots in a single batch (plannedUpdates), creates missing orders, and
        // cancels only true surplus (chainCount > targetCount). Pre-emptive
        // cancellation would turn one batched update into per-order cancel+create
        // churn and strip the bot's own live orders during a reset.
        for (const u of unmatchedParsed) {
            const p = u.parsed!;
            const desc = `Unmatched chain order: ${p.orderId} (${p.type === ORDER_TYPES.BUY ? 'BUY' : 'SELL'}), price=${Format.formatPrice6(p.price)}, size=${Format.formatSizeByOrderType(p.size ?? 0, p.type, manager.assets)}`;
            let nearest: { gridOrder: ManagedOrder; priceDiff: number; isEqual: boolean } | null = null;
            for (const gridOrder of activeGridOrders) {
                if (gridOrder.type !== p.type) continue;
                // Tolerance-based level check, NOT priceSlotEqual at the asset
                // precision (a low-precision asset collapses adjacent levels).
                const isEqual = pricesOnSameLevel(p.price, p.size ?? 0, p.type, gridOrder.price, gridOrder.size, gridOrder.type, manager.assets, manager.config?.incrementPercent);
                const priceDiff = Math.abs(p.price - gridOrder.price);
                const candidate = { gridOrder, priceDiff, isEqual };
                if (!nearest || priceDiff < nearest.priceDiff) nearest = candidate;
            }
            if (nearest && nearest.isEqual) {
                // The sync layer already owns this duplicate: PASS 2 queues a
                // cancel-only correction, and startup runs it (correctAllPriceMismatches)
                // before reconcile — leaving a stale snapshot where the order is already
                // cancelled. Defer to the correction so a single orphan is cancelled once,
                // but restore the untracked-fund accounting its cancel-only path does not
                // perform (reconcile's Phase-2 cancel used to do it via releaseUntrackedFunds).
                const alreadyQueued = Array.isArray(manager.ordersNeedingPriceCorrection) &&
                    manager.ordersNeedingPriceCorrection.some((q) => q?.chainOrderId === p.orderId && q?.cancelOnly === true);
                const alreadyCancelled = typeof chainOrders.wasRecentlyOwnCancelled === 'function' &&
                    chainOrders.wasRecentlyOwnCancelled(p.orderId);
                if (alreadyQueued || alreadyCancelled) {
                    if (manager.accountant && manager._fundLock && p.size != null && p.size > 0) {
                        const size = p.size;
                        await manager._fundLock.acquire(async () => {
                            await manager.accountant.addToChainFree(p.type, size, 'startup-skip-duplicate');
                        });
                    }
                    cancelledDuplicateIds.add(p.orderId);
                    continue;
                }
                const { level, suffix } = duplicateOrphanLogInfo(p.orderId);
                logger?.log?.(
                    `SUSPECTED DUPLICATE: ${desc} - nearest active grid ${nearest.gridOrder.id} ` +
                    `(orderId=${nearest.gridOrder.orderId}, price=${Format.formatPrice6(nearest.gridOrder.price)}, ` +
                    `diff=${Format.formatPrice6(nearest.priceDiff)}, slotEqual=${nearest.isEqual})${suffix}`,
                    level
                );
                // Queue duplicate for Phase 2 cancellation instead of executing under lock
                cancelledDuplicateIds.add(p.orderId);
                plannedCancels.push({
                    chainOrderId: p.orderId,
                    chainOrderObj: u.chain,
                    releaseUntrackedFunds: true,
                });
            } else if (nearest) {
                unmatchedDiagnostics.push({
                    orderId: p.orderId,
                    message: `${desc}; nearest active same-side grid ${nearest.gridOrder.id} ` +
                    `(orderId=${nearest.gridOrder.orderId}, price=${Format.formatPrice6(nearest.gridOrder.price)}, ` +
                    `diff=${Format.formatPrice6(nearest.priceDiff)}, slotEqual=${nearest.isEqual})`,
                });
            } else {
                unmatchedDiagnostics.push({
                    orderId: p.orderId,
                    message: `${desc}; no active same-side grid order exists`,
                });
            }
        }

        if (cancelledDuplicateIds.size > 0) {
            unmatchedParsed = unmatchedParsed.filter((u) => !cancelledDuplicateIds.has(u.parsed.orderId));
        }

        let unmatchedBuys = unmatchedParsed.filter((x) => x.parsed.type === ORDER_TYPES.BUY).map((x) => x.chain);
        let unmatchedSells = unmatchedParsed.filter((x) => x.parsed.type === ORDER_TYPES.SELL).map((x) => x.chain);
        const plannedCreates: StartupCreatePlan[] = [];
        const plannedUpdates: StartupUpdatePlan[] = [];

        logger && logger.log && logger.log(
            `Startup reconcile starting: unmatched(sell=${unmatchedSells.length}, buy=${unmatchedBuys.length}), target(sell=${targetSell}, buy=${targetBuy})`,
            'info'
        );

        const sellResult = await _reconcileStartupSide({
            orderType: ORDER_TYPES.SELL,
            pipelineSource: options.pipelineSource,
            targetCount: targetSell,
            chainSideOrders: chainSells,
            unmatchedSideOrders: unmatchedSells,
            manager,
            chainOrders,
            account,
            privateKey,
            dryRun,
            plannedCreates,
            plannedUpdates,
            plannedCancels,
            planOnly: true,
        });

        const buyResult = await _reconcileStartupSide({
            orderType: ORDER_TYPES.BUY,
            pipelineSource: options.pipelineSource,
            targetCount: targetBuy,
            chainSideOrders: chainBuys,
            unmatchedSideOrders: unmatchedBuys,
            manager,
            chainOrders,
            account,
            privateKey,
            dryRun,
            plannedCreates,
            plannedUpdates,
            plannedCancels,
            planOnly: true,
        });

        const resolvedInPass = new Set<string>([
            ...plannedUpdates.map((u) => u.chainOrderId),
            ...plannedCancels.map((c) => c.chainOrderId),
        ]);
        let resolvedCount = 0;
        for (const diagnostic of unmatchedDiagnostics) {
            if (resolvedInPass.has(diagnostic.orderId)) {
                resolvedCount++;
                logger?.log?.(`${diagnostic.message} (adopted in this reconcile pass)`, 'debug');
            } else {
                logger?.log?.(diagnostic.message, 'warn');
            }
        }
        if (manager._metrics && resolvedCount > 0) {
            manager._metrics.unmatchedResolvedInSamePassCount =
                (manager._metrics.unmatchedResolvedInSamePassCount || 0) + resolvedCount;
        }
        if (unmatchedDiagnostics.length > 0) {
            logger?.log?.(
                `Startup reconcile: ${resolvedCount}/${unmatchedDiagnostics.length} unmatched chain order(s) ` +
                `adopted in this pass` +
                (resolvedCount < unmatchedDiagnostics.length ? ' — unresolved entries above' : ''),
                resolvedCount === unmatchedDiagnostics.length ? 'debug' : 'warn'
            );
        }

        return { plannedCreates, plannedUpdates, plannedCancels, chainSellCount: sellResult.chainCount, chainBuyCount: buyResult.chainCount };
    });
    } catch (phase1Err) {
        releaseRegion();
        throw phase1Err;
    }

    // PHASE 2: Blockchain operations outside lock (batch updates, creates, cancels, read)
    // These are the heavy operations that would block all other grid operations
    // if held under _gridLock. All lock acquisitions here follow the canonical
    // hierarchy (fillProcessingLock → syncLock → gridLock → fundLock).
    //
    // Placement was acquired before Phase 1, and the broadcast region was
    // started there too, so a fill-driven COW rebalance cannot plan/broadcast
    // the SAME slots in parallel with this loop. The refcount alone is
    // ADVISORY (it only defers fills); the exclusive placement lease is the
    // authoritative mutual exclusion and covers Phase 1's master mutations as
    // well as Phase 2's I/O.

    let unmanagedStartupOrderIds: string[] = [];
    let ownershipSnapshotValid = false;
    try {
        // LEASE-LIVENESS GATE (Phase 2 is the first mutation). This reconcile is
        // one of the two token-level holders; the stale-region watchdog may have
        // force-released the lease while Phase 1 or the pre-cancel chain read was
        // slow, and another path can own the region by now. Phase 1 touched only
        // the master (no chain effect), and the next cycle re-reads the chain
        // after re-acquiring the region, so dropping this plan is recoverable —
        // broadcasting it unprotected is the duplicate window the teardown was
        // supposed to be safe about. The mirror of the COW body's check.
        if (placementLease
            && typeof manager.isPlacementLeaseCurrent === 'function'
            && !manager.isPlacementLeaseCurrent(placementLease)) {
            logger?.log?.(
                'Startup reconcile: placement lease was force-released after planning (stale-region watchdog); ' +
                'discarding the plan instead of broadcasting without the region.',
                'warn'
            );
            return null;
        }

        const { plannedCreates, plannedUpdates, plannedCancels, chainSellCount, chainBuyCount } = phase1Result;

        // Execute planned cancellations (duplicates, edge, excess) outside lock.
        // Re-read immediately before the first cancellation: Phase 1 is pure
        // planning and releases _gridLock, so the ownership/role snapshot that
        // justified a cancel can become stale before any broadcast is sent.
        const phase2CancellationPlanIds = new Set<string>();
        if (!dryRun && plannedCancels.length > 0) {
            // An empty, non-truncated read is intentionally authoritative here:
            // every plan is an explicit cancel target, so [] safely skips all
            // plans. We do not use deferEmpty because this is not a retry probe.
            for (const cancelPlan of plannedCancels) {
                if (cancelPlan?.chainOrderId) phase2CancellationPlanIds.add(String(cancelPlan.chainOrderId));
            }
            const initialChainSignature = _startupChainSnapshotSignature(chainSnapshot || [], manager);
            let currentChainSignature: Map<string, string> | null = null;
            try {
                const currentChainOrders = await readOpenOrdersGuarded(chainOrders, account, {
                    log: (message: string, level?: string) => logger?.log?.(message, level),
                    label: 'STARTUP-PHASE2-CANCEL',
                });
                if (currentChainOrders === null) {
                    logger?.log?.(
                        `Startup: Skipping ${plannedCancels.length} stale cancellation plan(s): ` +
                        `the pre-cancel chain read was ambiguous or truncated`,
                        'warn'
                    );
                } else {
                    currentChainSignature = _startupChainSnapshotSignature(currentChainOrders, manager);
                }
            } catch (readErr) {
                logger?.log?.(
                    `Startup: Skipping ${plannedCancels.length} stale cancellation plan(s): ` +
                    `pre-cancel chain read failed (${getErrorMessage(readErr)})`,
                    'warn'
                );
            }

            if (currentChainSignature) {
                logger?.log?.(`Startup: Executing ${plannedCancels.length} queued cancellations (Phase 2)`, 'info');
                // The chain signature is intentionally read once for the loop,
                // not once per broadcast. If an earlier plan cancels, the next
                // order-gone handling covers that intra-loop drift safely.
                for (const cancelPlan of plannedCancels) {
                    try {
                        const submitted = await _cancelChainOrder({
                            chainOrders,
                            account,
                            privateKey,
                            manager,
                            chainOrderId: cancelPlan.chainOrderId,
                            dryRun,
                            chainOrderObj: cancelPlan.chainOrderObj,
                            releaseUntrackedFunds: cancelPlan.releaseUntrackedFunds,
                            shouldCancel: () => _startupCancelPlanStillCurrent(
                                cancelPlan,
                                manager,
                                initialChainSignature,
                                currentChainSignature as Map<string, string>
                            ),
                        });
                        if (!submitted) {
                            logger?.log?.(
                                `Startup: Skipping stale planned cancellation ${cancelPlan.chainOrderId} (ownership, role, geometry, or chain snapshot changed)`,
                                'warn'
                            );
                            continue;
                        }
                        logger?.log?.(
                            `Startup: Cancelled queued order ${cancelPlan.chainOrderId} (Phase 2)`,
                            'info'
                        );
                    } catch (cancelErr) {
                        logger?.log?.(
                            `Startup: Failed to cancel queued order ${cancelPlan.chainOrderId}: ${getErrorMessage(cancelErr)}. ` +
                            `The order stays live: the relocation/create phases will skip a placement ` +
                            `that would cross it (STARTUP-CROSS-GUARD) and re-align on the next cycle.`,
                            'error'
                        );
                    }
                }
            }
        }

        if (!dryRun && plannedUpdates.length > 0) {
            let updatePlans = plannedUpdates;
            const maxBatchAttempts = 3;
            let batchCompleted = false;

            if (supportsBatchUpdate) {
                for (let attempt = 1; attempt <= maxBatchAttempts; attempt++) {
                    try {
                        const batchResult = await _executeStartupUpdateBatch({
                            updatePlans,
                            chainOrders,
                            account,
                            privateKey,
                            manager,
                            dryRun,
                        });

                        if (batchResult.executed) {
                            logger?.log?.(`Startup: Update batch complete (${batchResult.prepared} updated)`, 'info');
                        }
                        batchCompleted = true;
                        break;
                    } catch (err) {
                        logger?.log?.(`Startup: Update batch attempt ${attempt}/${maxBatchAttempts} failed: ${getErrorMessage(err)}`, 'error');
                        // getErrorMessage() strips the stack; keep it at debug so a
                        // TypeError from a shared guard/log helper is pinpointable.
                        const stack = getErrorField<string>(err, 'stack');
                        if (stack) logger?.log?.(`Startup: Update batch attempt ${attempt}/${maxBatchAttempts} stack: ${stack}`, 'debug');

                        const refreshedChainOrders = await _recoverStartupSyncFailure({
                            chainOrders,
                            manager,
                            account,
                            logger,
                            triggerMessage: `Startup: Triggering recovery sync after update batch failure (attempt ${attempt}/${maxBatchAttempts})`,
                            source: 'startupReconcileUpdateBatchFailure',
                        });

                        updatePlans = _refreshStartupUpdatePlans(updatePlans, refreshedChainOrders ?? []);
                        if (updatePlans.length === 0) {
                            logger?.log?.('Startup: No update plans remain after recovery sync; skipping further update attempts', 'warn');
                            batchCompleted = true;
                            break;
                        }

                        if (attempt >= maxBatchAttempts) {
                            logger?.log?.('Startup: Update batch retries exhausted; switching to sequential fallback', 'warn');
                            break;
                        }
                    }
                }
            } else {
                logger?.log?.('Startup: Batch update helpers unavailable; using sequential fallback updates', 'warn');
            }

            if (!batchCompleted && updatePlans.length > 0) {
                try {
                    const fallbackResult = await _executeStartupSequentialUpdateFallback({
                        updatePlans,
                        chainOrders,
                        account,
                        privateKey,
                        manager,
                        dryRun,
                    });

                    if (fallbackResult.executed > 0 || fallbackResult.skipped > 0 || fallbackResult.failed > 0) {
                        logger?.log?.(
                            `Startup: Sequential fallback complete (updated=${fallbackResult.executed}, skipped=${fallbackResult.skipped}, failed=${fallbackResult.failed})`,
                            fallbackResult.failed > 0 ? 'warn' : 'info'
                        );
                    }
                } catch (err) {
                    logger?.log?.(`Startup: Sequential fallback failed unexpectedly: ${getErrorMessage(err)}`, 'error');
                }
            }
        }

        const phase2CreatedOrderIds = new Set<string>();
        if (!dryRun && plannedCreates.length > 0) {
            const createdIds = await _executePlannedStartupCreates({
                createPlans: plannedCreates,
                chainOrders,
                account,
                privateKey,
                manager,
                dryRun,
            });
            for (const id of createdIds) {
                phase2CreatedOrderIds.add(id);
            }
        }

        let finalChainSellCount = chainSellCount;
        let finalChainBuyCount = chainBuyCount;
        if (!dryRun) {
            try {
                // Truncated-read guard: get_full_accounts caps the limit_orders
                // window and fresh orders (exactly the Phase-2 creates) sort last
                // and are the first entries omitted. The adoption loop and the
                // surplus-cancel counts would silently operate on a partial
                // snapshot — defer to the sync loop's targeted drift detection and
                // keep the pre-Phase-2 counts for the summary log.
                const freshOpenOrders = await readOpenOrdersGuarded(chainOrders, account, {
                    log: (message: string, level?: string) => logger?.log?.(message, level),
                    label: 'STARTUP',
                    detail: 'Post-Phase-2 chain read',
                });
                if (freshOpenOrders !== null) {
                    const freshParsed: ParsedChainEntry[] = (Array.isArray(freshOpenOrders) ? freshOpenOrders : [])
                        .map((co) => ({ chain: co, parsed: parseChainOrder(co, manager.assets) }))
                        .filter((x): x is ParsedChainEntry => x.parsed !== null);

                    const protectedFromCancelIds = new Set<string>();
                    for (const order of manager.orders.values()) {
                        if (order && order.orderId) protectedFromCancelIds.add(order.orderId);
                    }
                    // Merge any chain order IDs Phase 2 successfully created on-chain
                    // (even if _applySync failed to register them in manager.orders).
                    // This prevents Phase 3 from cancelling legitimately created orders.
                    for (const id of phase2CreatedOrderIds) {
                        protectedFromCancelIds.add(id);
                    }

                    // Adopt any Phase-2 uncertain-landed chain orders that never made
                    // it into grid slots (the group adoption sync only runs when the
                    // post-uncertain read returned orders). Targeted slot adoption
                    // only: match VIRTUAL/SPREAD slots without an orderId by
                    // type+price+size within tolerance (clamped to ~2 quanta —
                    // the just-broadcast create may have landed with
                    // rounding-drifted price; the strict matcher would miss it
                    // and the next cycle would re-broadcast a duplicate).
                    // Full syncFromOpenOrders is
                    // deliberately NOT used here — its pass-1 virtualizes ACTIVE slots
                    // missing from the snapshot, and a lagging read right after the
                    // Phase-2 broadcast would destroy the confirmed grid.
                    const btsFeeData = getAssetFeesSafe('BTS');
                    for (const entry of freshParsed) {
                        const co: ChainOrder = entry.chain;
                        const parsed = entry.parsed;
                        if (!co?.id || !parsed) continue;
                        if (protectedFromCancelIds.has(co.id)) continue;
                        const candidate: ManagedOrder | undefined = Array.from(manager.orders.values()).find((o) => {
                            if (!o || o.orderId || o.state !== ORDER_STATES.VIRTUAL) return false;
                            return chainOrderMatchesSlotWithTolerance(parsed, o, manager.assets);
                        });
                        if (!candidate) continue;
                        try {
                            await manager._applySync({
                                gridOrderId: candidate.id,
                                chainOrderId: co.id,
                                isPartialPlacement: false,
                                expectedType: parsed.type,
                                fee: btsFeeData?.createFee || 0,
                            }, 'createOrder');
                            // `synchronizeWithChain('createOrder')` resolves to
                            // an empty sync result and does NOT surface
                            // `_applyOrderUpdate`'s `false`; a silent
                            // non-registration is therefore not a `false`
                            // result. The chain order is still live and must
                            // not be cancellable by the surplus sweep
                            // (`protectedFromCancelIds`), but ownership is
                            // decided by the actual `manager.orders` linkage:
                            // a live order whose registration failed is NOT
                            // counted as adopted/owned.
                            protectedFromCancelIds.add(co.id);
                            const registeredOrder = manager.orders?.get(candidate.id);
                            const adopted = registeredOrder?.orderId === co.id;
                            if (adopted) {
                                phase2CreatedOrderIds.add(co.id);
                                logger?.log?.(
                                    `Startup: Adopted uncertain-landed chain order ${co.id} into slot ${candidate.id} (${parsed.type}, price=${parsed.price})`,
                                    'warn'
                                );
                            } else {
                                logger?.log?.(
                                    `Startup: adoption sync for live chain order ${co.id} into slot ${candidate.id} did not register ownership; ` +
                                    `protecting it from surplus cancellation; not counting it as successfully adopted`,
                                    'error'
                                );
                            }
                        } catch (adoptErr) {
                            logger?.log?.(
                                `Startup: Failed to adopt landed order ${co.id} into slot ${candidate?.id}: ${getErrorMessage(adoptErr)}`,
                                'warn'
                            );
                            // The order IS on chain (Phase-2 uncertain-landed). Even
                            // though the slot registration failed, the ID must still
                            // be protected from the same pass's surplus-cancel —
                            // mirror the capturedId protection of _createOrderFromGrid.
                            // The next sync loop's orphan adoption registers it.
                            protectedFromCancelIds.add(co.id);
                        }
                    }
                    const queuedCancellationIds = new Set(
                        (Array.isArray(manager.ordersNeedingPriceCorrection) ? manager.ordersNeedingPriceCorrection : [])
                            .filter((entry: PendingPriceCorrection) => entry?.chainOrderId && (entry?.cancelOnly === true || entry?.isSurplus === true))
                            .map((entry: PendingPriceCorrection) => String(entry.chainOrderId))
                    );
                    // Absence/cancel decisions must never be taken on a snapshot
                    // that is lagging or that still has unresolved in-flight
                    // creates. Two independent guards:
                    //   1. every Phase-2 created ID must be visible — a missing
                    //      one means this node has not caught up with our own
                    //      broadcast;
                    //   2. no pending-broadcast entry may still be live — those
                    //      are CREATEs from another (possibly concurrent) batch
                    //      whose chain IDs are not known yet, so this pass cannot
                    //      tell them apart from surplus and must not cancel.
                    // Skipping is safe: the next full sync/duplicate drain
                    // resolves the surplus with a caught-up view. Cancelling on
                    // the stale view is not (2026-11-03: 15
                    // legitimate fresh BUY orders this way).
                    const freshChainIds = new Set(freshParsed.map((x) => String(x.chain.id)));
                    const missingPhase2Ids = [...phase2CreatedOrderIds]
                        .filter((id) => !freshChainIds.has(String(id)));
                    const pendingBroadcastCount = getLivePendingBroadcasts(manager).length;
                    let skipSurplusSweepReason = '';
                    if (missingPhase2Ids.length > 0) {
                        skipSurplusSweepReason =
                            `post-Phase-2 chain read is lagging (${missingPhase2Ids.length} freshly created id(s) absent: ${missingPhase2Ids.slice(0, 5).join(', ')})`;
                    } else if (pendingBroadcastCount > 0) {
                        skipSurplusSweepReason =
                            `${pendingBroadcastCount} pending-broadcast entr${pendingBroadcastCount === 1 ? 'y' : 'ies'} still protected (fresh CREATEs may be from another batch)`;
                    }
                    let cancelledSellCount = 0;
                    let cancelledBuyCount = 0;
                    const staleSurplusCancels: Array<{ chainOrderObj: ChainOrder; sideLabel: string }> = [];
                    if (skipSurplusSweepReason) {
                        logger?.log?.(`Startup: skipping surplus sweep — ${skipSurplusSweepReason}`, 'warn');
                    } else {
                        for (const side of [ORDER_TYPES.SELL, ORDER_TYPES.BUY]) {
                            const targetCount = side === ORDER_TYPES.SELL ? targetSell : targetBuy;
                            let sideOrders = freshParsed.filter((x) => x.parsed.type === side);
                            const sideLabel = side === ORDER_TYPES.SELL ? 'SELL' : 'BUY';

                            if (sideOrders.length > targetCount) {
                                // Sort by chain ID for deterministic cancellation order.
                                sideOrders = sideOrders.sort((a, b) =>
                                    (a.chain.id || '').localeCompare(b.chain.id || '')
                                );
                                let cancelLimit = sideOrders.length - targetCount;
                                // Protected candidates do not consume cancelLimit;
                                // selection therefore moves to the next eligible
                                // sorted order instead of the pre-guard candidate.
                                for (const so of sideOrders) {
                                    if (cancelLimit <= 0) break;
                                    const recentlyCancelled = typeof chainOrders.wasRecentlyOwnCancelled === 'function'
                                        && chainOrders.wasRecentlyOwnCancelled(so.chain.id);
                                    if (!protectedFromCancelIds.has(so.chain.id)
                                        && !queuedCancellationIds.has(String(so.chain.id))
                                        && !phase2CancellationPlanIds.has(String(so.chain.id))
                                        && !recentlyCancelled) {
                                        staleSurplusCancels.push({ chainOrderObj: so.chain, sideLabel });
                                        cancelLimit--;
                                    }
                                }
                            }
                        }
                    }

                    const cancelledSurplusIds = new Set<string>();
                    if (staleSurplusCancels.length > 0) {
                        for (const sc of staleSurplusCancels) {
                            try {
                                await _cancelChainOrder({
                                    chainOrders,
                                    account,
                                    privateKey,
                                    manager,
                                    chainOrderId: sc.chainOrderObj.id,
                                    dryRun,
                                    chainOrderObj: sc.chainOrderObj,
                                    releaseUntrackedFunds: true,
                                });
                                cancelledSurplusIds.add(String(sc.chainOrderObj.id));
                                if (sc.sideLabel === 'SELL') cancelledSellCount++;
                                else cancelledBuyCount++;
                                logger?.log?.(`Startup: Cancelled stale surplus ${sc.sideLabel} order ${sc.chainOrderObj.id}`, 'info');
                            } catch (e) {
                                logger?.log?.(`Startup: Failed to cancel surplus ${sc.sideLabel} ${sc.chainOrderObj.id}: ${getErrorMessage(e)}`, 'warn');
                            }
                        }
                    }

                    // Snapshot ownership only after all confirmed Phase-3
                    // surplus cancellations. Do not retain a gate for an order
                    // this reconcile successfully removed; ambiguous reads
                    // leave the previous gate untouched (fail-closed).
                    //
                    // Feed only `ownedIds`, NOT `protectedFromCancelIds`. The
                    // cancel-protection superset also shields an order from
                    // the surplus sweep when its ownership was never
                    // registered; counting that id as mapped would hide it
                    // from the CREATE gate. Owned = a live chain order id
                    // registered on a grid slot in `manager.orders`. A live
                    // order whose `_applySync` registration failed is
                    // cancel-protected but still unmapped, and must fail
                    // closed for CREATEs.
                    unmanagedStartupOrderIds = recomputeUnmappedStartupOrderIds(
                        manager,
                        freshParsed.map((entry) => entry.chain),
                        cancelledSurplusIds
                    );
                    ownershipSnapshotValid = true;

                    finalChainSellCount = freshParsed.filter((x) => x.parsed.type === ORDER_TYPES.SELL).length - cancelledSellCount;
                    finalChainBuyCount = freshParsed.filter((x) => x.parsed.type === ORDER_TYPES.BUY).length - cancelledBuyCount;
                }
            } catch (err) {
                logger?.log?.(`Startup: Failed to refresh final chain counts: ${getErrorMessage(err)}`, 'warn');
            }
        }

        logger && logger.log && logger.log(
            `Startup reconcile complete: target(sell=${targetSell}, buy=${targetBuy}), chain(sell=${finalChainSellCount}, buy=${finalChainBuyCount}), ` +
            `gridActive(sell=${_countActiveOnGrid(manager, ORDER_TYPES.SELL)}, buy=${_countActiveOnGrid(manager, ORDER_TYPES.BUY)})`,
            'info'
        );
    } finally {
        releaseRegion();
    }

    // Release/update ownership only after the reconcile has completed AND the
    // placement region has been released cleanly. dryRun, truncated/unreadable
    // fresh chain reads (`freshOpenOrders === null`), and any thrown reconcile
    // error leave `_unmappedStartupOrderIds` untouched (fail-closed).
    if (!dryRun && ownershipSnapshotValid) {
        // Same shared publish as `applyUnmappedStartupOrderSnapshot`, but the
        // list is already computed; `resetPending: true` because a reconcile
        // is the authoritative re-scan that re-arms a fresh bounded retry.
        publishUnmappedStartupOrderSnapshot(manager, unmanagedStartupOrderIds, { resetPending: true });
        if (unmanagedStartupOrderIds.length > 0) {
            logger?.log?.(
                `Startup: ${unmanagedStartupOrderIds.length} live chain order(s) remain unmapped after reconcile ` +
                `(${unmanagedStartupOrderIds.slice(0, 8).join(', ')}${unmanagedStartupOrderIds.length > 8 ? ', …' : ''}); ` +
                `scheduling a fresh structural reconcile`,
                'error'
            );
        }
    }

    if (!dryRun && ownershipSnapshotValid && unmanagedStartupOrderIds.length > 0) {
        if (typeof manager.requestStructuralGridResync === 'function') {
            try {
                const scheduled = await manager.requestStructuralGridResync(
                    'startup reconcile left live chain orders unmapped',
                    { orderIds: unmanagedStartupOrderIds, source: 'startup-reconcile-ownership-conflict' }
                );
                if (scheduled?.skipped) {
                    logger?.log?.(
                        `Startup: structural reconcile for unmapped live orders was deferred (${scheduled.reason || 'busy'}); ` +
                        'the next open-orders sync must retry ownership reconciliation',
                        'error'
                    );
                }
            } catch (scheduleErr) {
                logger?.log?.(
                    `Startup: failed to schedule structural reconcile for unmapped live orders: ${getErrorMessage(scheduleErr)}`,
                    'error'
                );
            }
        } else {
            logger?.log?.(
                'Startup: cannot schedule structural reconcile for unmapped live orders; ownership remains unresolved',
                'error'
            );
        }
    }

    return null;
}


