/**
 * modules/order/accounting.ts - Accountant Engine
 *
 * Specialized engine for financial state and fund tracking.
 * Responsible for calculating available funds, committed capital, and managing BTS blockchain fees.
 * Exports a single Accountant class that manages all fund accounting operations.
 *
 * ===============================================================================
 * TABLE OF CONTENTS - Accountant Class (29 methods)
 * ===============================================================================
 *
 * CORE INITIALIZATION & RECALCULATION (2 methods)
 *   1. constructor(manager) - Create new Accountant instance
 *   2. resetFunds() - Initialize funds structure with zeroed values
 *
 * MASTER FUND CALCULATIONS (1 method)
 *   3. recalculateFunds() - MASTER FUND CALCULATION: Recalculate all fund values based on order states
 *      Called after any state change. Aggregates committed/available funds and triggers allocation.
 *
 * VERIFICATION & RECOVERY (3 methods - async, internal)
 *   4. _verifyFundInvariants(mgr, chainFreeBuy, chainFreeSell, chainBuy, chainSell, actualBuy, actualSell) - Verify fund tracking invariants
 *   5. _performStateRecovery(mgr) - Centralized state recovery (fetch + sync + validate) (async, internal)
 *   6. _attemptFundRecovery(mgr, violationType) - Attempt immediate recovery from invariant violations (async, internal)
 *
 * CHAINFREE BALANCE MANAGEMENT (2 methods)
 *   7. tryDeductFromChainFree(orderType, size, operation) - Atomically deduct from FREE portion
 *   8. addToChainFree(orderType, size, operation) - Add amount back to optimistic chainFree balance
 *
 * BALANCE ADJUSTMENTS (5 methods)
 *   9. adjustTotalBalance(orderType, delta, operation) - Acquires _fundLock, adjusts total and free balances
 *   10. _adjustTotalBalanceLocked(orderType, delta, operation) - PRIVATE: body of adjustTotalBalance, caller must hold _fundLock
 *   11. _normalizeSideHint(sideHint) - Normalize side hint to standard key (internal)
 *   12. _resolveOrderSide(order, fallbackOrder, explicitSideHint) - Resolve order side (internal)
 *   13. updateOptimisticFreeBalance(oldOrder, newOrder, context, fee, skipAssetAccounting) - Update optimistic balance during transitions
 *
 * FEE MANAGEMENT (2 methods)
 *   14. deductBtsFees(requestedSide) - Deduct BTS fees using adjustTotalBalance with deferral strategy (async)
 *   15. _deductFeesFromProceeds(assetSymbol, rawAmount, isMaker) - Deduct fees from fill proceeds (internal)
 *
 * FILL PROCESSING (1 method)
 *   16. processFillAccounting(fillOp, fillKey, persistenceMode) - Process fund impact of order fill (atomically updates accountTotals)
 *
 * RECOVERY & VALIDATION (3 methods)
 *   17. resetRecoveryState() - Reset recovery backoff and state
 *   18. rearmRecoveryAfterNewFill() - Close a recovery episode when a genuinely new fill is credited
 *   19. isRecoveryExhausted() - Single read-time owner of the exhausted CREATE gate
 *
 * INTERNAL FEE / BALANCE HELPERS (9 methods - internal)
 *   20. _logThrottled(key, message, level, intervalMs) - Throttled logging helper
 *   21. _applyBalanceAdjustments(list) - Apply a list of balance adjustments
 *   22. _getBtsOrderType() - Resolve which side pays BTS fees
 *   23. _normalizeBtsFeeState(order) - Normalize an order's deferred-BTS-fee state
 *   24. _calculateUpdateDeferredCharge(oldDeferredFee, feeSchedule) - Deferred charge on update
 *   25. _resolveBtsFeeLifecycle(oldOrder, newOrder, context, explicitFee) - Resolve the
 *       BTS fee lifecycle for an order transition
 *   26. _buildBtsDeferredRefundAdjustment(orderId, isMaker) - Build the deferred refund
 *       adjustment for a fill
 *   27. _recalibrateTrackedFundsFromChain(mgr, openOrders) - Recalibrate tracked funds
 *       from a fresh chain snapshot
 *   28. _tryTrustChainFreeHeal(mgr, driftValidation) - Attempt a trust-chain-free heal
 *   29. _getBtsFeeSchedule() - Resolve the BTS fee schedule (create/update/cancel + maker refund %)
 *
 * ===============================================================================
 * FUND STRUCTURE (managed by Accountant)
 * ===============================================================================
 *
 * manager.funds = {
 *     available:   { buy, sell }          // Available funds for placement
 *     total:       { chain, grid }        // Total across blockchain + grid
 *     virtual:     { buy, sell }          // Virtual order capital
 *     committed:   { chain, grid }        // Capital locked in active orders
 *     btsFeesOwed: number                 // Unpaid BTS fees
 * }
 *
 * manager.accountTotals = {
 *     buy:      number                   // Total BUY balance on blockchain
 *     sell:     number                   // Total SELL balance on blockchain
 *     buyFree:  number                   // FREE BUY (not in any order)
 *     sellFree: number                   // FREE SELL (not in any order)
 * }
 *
 * ===============================================================================
 *
 * FUND INVARIANTS (verified by _verifyFundInvariants):
 * - blockchainTotal = chainFreeBalance + committedAmount
 * - Virtual orders don't reduce FREE balance
 *
 * ===============================================================================
 */


import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);

import { ORDER_TYPES, ORDER_STATES, PIPELINE_TIMING, TIMING, FEE_PARAMETERS, GRID_LIMITS, FILL_PROCESSING } from '../constants.js';
import { resolveAccountRef, readFillPipelineState } from './utils/system.js';
import { resolveSpreadOrderSide, parseChainOrder, applyChainSizeToGridOrder, convertToSpreadPlaceholder, resolveEdgeCount } from './utils/order.js';
import { parseSlotIndex } from './utils/slot.js';
import { readSlotLifecycle } from './lifecycle.js';
import { isSlotInRail, resolveGapSlots, floatToBlockchainInt } from './utils/math.js';
import * as Format from './format.js';
import * as fundRegistry from '../fund_registry.js';
import * as chainOrders from '../chain_orders.js';
import { readOpenOrdersGuarded } from '../chain_orders.js';
import {
    calculateAvailableFundsValue,
    getAssetFees,
    blockchainToFloat,
    getPrecisionSlack,
    getBtsSide,
    countGapBandSpread
} from './utils/math.js';
import {
    PROCESSED_FILL_PERSISTENCE_MODES,
    resolveProcessedFillPersistenceMode
} from './processed_fill_store.js';
import { getErrorMessage } from '../utils/errors.js';
import type { OrderManagerLike, ManagedOrder, ChainOrder, FundDriftCheck } from '../types.js';
const { toFiniteNumber } = Format;

/** Registry key must be the configured account name, not accountId (1.2.x). */
function registryAccountKey(mgr: OrderManagerLike): string | null {
    const preferred = mgr.config?.preferredAccount;
    if (typeof preferred === 'string' && preferred) return preferred;
    return typeof mgr.account === 'string' && mgr.account ? mgr.account : null;
}

/**
 * Bot's proportional share of a side on a shared account (1 for a single bot).
 * Delegates to the single registry resolver; pass the account explicitly as
 * the fallback so the manager's account-name resolution is preserved exactly.
 */
function botFundShare(mgr: OrderManagerLike, side: 'buy' | 'sell'): number {
    return fundRegistry.getBotSideSharesSync({
        botKey: mgr.config?.botKey ?? undefined,
        assetA: mgr.config?.assetA ?? undefined,
        assetB: mgr.config?.assetB ?? undefined,
    }, registryAccountKey(mgr) ?? undefined)[side];
}

interface FillPaysReceives {
    asset_id?: string;
    amount: number | string;
}

interface FillOperation {
    pays?: FillPaysReceives;
    receives?: FillPaysReceives;
    is_maker?: boolean;
    order_id?: string;
    [key: string]: unknown;
}

interface FillAccountingOptions {
    persistenceMode?: string;
    [key: string]: unknown;
}

// Warn once per asset instead of once per fill/operation when the fee cache is
// missing, so a cold/absent fee cache does not flood the logs while the bot
// keeps running on fallback fees.
const warnedBtsFeeScheduleFallback = new Set<string>();
const warnedFillFeeSymbols = new Set<string>();

/**
 * Accountant engine - Specialized handler for fund tracking and calculations
 * @class Accountant
 */
class Accountant {
    /**
     * Create a new Accountant instance
     *
     * @param {Object} manager - OrderManager instance
     * @param {Map<string, Object>} manager.orders - Orders map
     * @param {Object} manager.accountTotals - Blockchain account balances
     * @param {Object} manager.funds - Fund tracking structure
     * @param {Logger} manager.logger - Logger instance
     */
    manager: OrderManagerLike;
    _isVerifyingInvariants: boolean;
    _pendingInvariantSnapshot: { chainFreeBuy: number; chainFreeSell: number; chainBuy: number; chainSell: number; actualBuy?: number | null; actualSell?: number | null } | null;
    _logThrottleState: Map<string, { lastAt: number; suppressed: number }>;

    constructor(manager: OrderManagerLike) {
        this.manager = manager;
        this._isVerifyingInvariants = false;  // Prevents overlapping invariant checks
        this._pendingInvariantSnapshot = null;  // Coalesces latest request while one is running
        this._logThrottleState = new Map();
    }

    _logThrottled(key: string, message: string, level: string = 'warn', intervalMs: number = TIMING.LOG_THROTTLE_INTERVAL_MS) {
        const now = Date.now();
        let state = this._logThrottleState.get(key);

        if (!state || (now - state.lastAt) >= intervalMs) {
            const suffix = state && state.suppressed > 0 ? ` (suppressed ${state.suppressed} repeated log(s))` : '';
            this.manager?.logger?.log?.(`${message}${suffix}`, level);
            this._logThrottleState.set(key, { lastAt: now, suppressed: 0 });
            return true;
        }

        state.suppressed += 1;
        if (state.suppressed > 1_000_000) state.suppressed = 1_000_000;
        return false;
    }

    /**
     * Apply balance adjustments ALL-OR-NOTHING.
     *
     * A throw from the middle of the list used to leave the earlier deltas
     * applied. Since P2 releases the dedup claim on failure (so the fill can be
     * retried), a partial application would then be applied twice on the retry.
     * The credit is now atomic: an applied prefix is reversed before the error
     * propagates, so "not credited" is true whenever the claim was released.
     */
    async _applyBalanceAdjustments(balanceAdjustments: Array<{ orderType: string | null | undefined; delta: number; operation: string }>): Promise<() => Promise<void>> {
        if (balanceAdjustments.length === 0) return async () => {};
        const mgr = this.manager;
        const lock = mgr._fundLock;
        // Undo the OBSERVED change, not the requested delta. A debit that hit
        // the `Math.max(0, ...)` clamp moved `total` by less than `delta`;
        // replaying +delta on rollback overstated it and leaked funds.
        const undoDeltas: Array<{
            orderType: string | null | undefined;
            freeDelta: number;
            totalDelta: number;
            oldTotal: number | null;
            afterTotal: number | null;
        }> = [];
        const applyAll = async () => {
            const applyUnderLock = async () => {
                const totals = mgr.accountTotals;
                for (const adj of balanceAdjustments) {
                    const isBuy = adj.orderType === ORDER_TYPES.BUY;
                    const freeKey = isBuy ? 'buyFree' : 'sellFree';
                    const totalKey = isBuy ? 'buy' : 'sell';
                    const oldFree = toFiniteNumber(totals?.[freeKey]);
                    const oldTotal = totals && totals[totalKey] !== undefined && totals[totalKey] !== null
                        ? toFiniteNumber(totals[totalKey]) : null;
                    // Keep the public seam: callers/tests that inject a failure
                    // at adjustTotalBalance still exercise the rollback path.
                    await this.adjustTotalBalance(adj.orderType, adj.delta, adj.operation, true);
                    const newFree = toFiniteNumber(totals?.[freeKey]);
                    const newTotal = oldTotal === null ? null : toFiniteNumber(totals?.[totalKey]);
                    undoDeltas.push({
                        orderType: adj.orderType,
                        freeDelta: oldFree - newFree,
                        totalDelta: newTotal === null ? 0 : oldTotal! - newTotal,
                        oldTotal,
                        afterTotal: newTotal
                    });
                }
            };
            // Before/after readings must be under the same lock as the write:
            // otherwise a sibling fund operation can slip between the read and
            // adjustTotalBalance and its delta would be attributed to this undo.
            if (lock && typeof lock.acquire === 'function') await lock.acquire(applyUnderLock);
            else await applyUnderLock();
        };
        const applyUndo = () => {
            const totals = mgr.accountTotals;
            if (!totals) return;
            // LIFO: `afterTotal` of record N is `oldTotal` of record N+1. Undoing
            // forward would match neither snapshot when one list adjusts the
            // same bucket twice, and the clamp fallback would drift the total.
            for (const u of [...undoDeltas].reverse()) {
                const isBuy = u.orderType === ORDER_TYPES.BUY;
                const freeKey = isBuy ? 'buyFree' : 'sellFree';
                const totalKey = isBuy ? 'buy' : 'sell';
                totals[freeKey] = toFiniteNumber(totals[freeKey]) + u.freeDelta;
                if (totals[totalKey] !== undefined && totals[totalKey] !== null) {
                    const current = toFiniteNumber(totals[totalKey]);
                    if (u.afterTotal !== null && u.oldTotal !== null && current === u.afterTotal) {
                        // No sibling moved this bucket since our write: restore
                        // the exact pre-credit value. This is the only way to
                        // invert a debit that hit the forward `max(0, …)` clamp.
                        totals[totalKey] = Math.max(0, u.oldTotal);
                    } else {
                        // A sibling moved the bucket meanwhile (possibly into
                        // the clamp). Add the inverse delta WITH the clamp so
                        // undoing our credit cannot push a clamped total below 0.
                        totals[totalKey] = Math.max(0, current + u.totalDelta);
                    }
                }
            }
        };
        const undo = async (): Promise<void> => {
            if (undoDeltas.length === 0) return;
            if (lock && typeof lock.acquire === 'function') await lock.acquire(async () => applyUndo());
            else applyUndo();
        };
        try {
            await applyAll();
        } catch (err) {
            await undo();
            throw err;
        }
        return undo;
    }

    /**
     * Reverse a list of adjustments under ONE lock acquisition. A per-adjustment
     * `adjustTotalBalance` loop can throw on a later lock acquisition and leave
     * an applied prefix behind; the claim is released on rollback, so the retry
     * would apply that prefix twice. Reversing inside a single lock makes the
     * rollback as atomic as the forward path.
     */
    async _rollbackBalanceAdjustments(adjustments: Array<{ orderType: string | null | undefined; delta: number; operation: string }>): Promise<void> {
        if (adjustments.length === 0) return;
        const acquire = this.manager._fundLock?.acquire;
        if (typeof acquire !== 'function') {
            for (const adj of adjustments) {
                this._adjustTotalBalanceLocked(adj.orderType, -adj.delta, 'rollback-' + adj.operation);
            }
            return;
        }
        await this.manager._fundLock.acquire(async () => {
            for (const adj of adjustments) {
                this._adjustTotalBalanceLocked(adj.orderType, -adj.delta, 'rollback-' + adj.operation);
            }
        });
    }

    _getBtsOrderType() {
        return getBtsSide(this.manager.config?.assetA, this.manager.config?.assetB);
    }

    _normalizeBtsFeeState(order: Partial<ManagedOrder> | null | undefined) {
        const deferredFee = toFiniteNumber(order?.btsFeeState?.deferredFee, 0);
        return {
            deferredFee: Math.max(0, deferredFee)
        };
    }

    _getBtsFeeSchedule(): { createFee: number; updateFee: number; cancelFee: number; makerFeeDiscountPercent: number } {
        try {
            const fees = getAssetFees('BTS');
            return {
                createFee: Math.max(0, toFiniteNumber(fees?.createFee, 0)),
                updateFee: Math.max(0, toFiniteNumber(fees?.updateFee, 0)),
                cancelFee: Math.max(0, toFiniteNumber(fees?.cancelFee, 0)),
                makerFeeDiscountPercent: Math.max(0, toFiniteNumber(fees?.makerFeeDiscountPercent, this.manager?.config?.feeParams?.MAKER_REFUND_PERCENT ?? FEE_PARAMETERS.MAKER_REFUND_PERCENT))
            };
        } catch (err) {
            if (!warnedBtsFeeScheduleFallback.has('BTS')) {
                warnedBtsFeeScheduleFallback.add('BTS');
                this.manager?.logger?.log?.(`[FEE] Failed to load BTS fee schedule: ${getErrorMessage(err)}; using fallback defaults`, 'warn');
            }
            return {
                createFee: 0,
                updateFee: 0,
                cancelFee: 0,
                makerFeeDiscountPercent: this.manager?.config?.feeParams?.MAKER_REFUND_PERCENT ?? FEE_PARAMETERS.MAKER_REFUND_PERCENT
            };
        }
    }

    _calculateUpdateDeferredCharge(oldDeferredFee: number, feeSchedule: { cancelFee?: number; createFee?: number; updateFee?: number } | null) {
        const deferred = Math.max(0, toFiniteNumber(oldDeferredFee, 0));
        const cancelFee = Math.max(0, toFiniteNumber(feeSchedule?.cancelFee, 0));
        const createFee = Math.max(0, toFiniteNumber(feeSchedule?.createFee, 0));
        const updateFee = Math.max(0, toFiniteNumber(feeSchedule?.updateFee, 0));

        if (deferred <= 0 || cancelFee <= 0) return 0;

        // Core's formula (process_deferred_fee market_evaluator.cpp:294-296):
        //   charge = cancel_fee * update_fee / create_fee  (integer division)
        // Cap at deferred_fee. All amounts are already in float BTS units.
        let charge = cancelFee;
        if (createFee > 0) {
            charge = (cancelFee * updateFee) / createFee;
        }
        return Math.min(deferred, Math.max(0, charge));
    }

    _resolveBtsFeeLifecycle(oldOrder: Partial<ManagedOrder> | null, newOrder: Partial<ManagedOrder> | null, context: string, explicitFee: number) {
        const fee = Math.max(0, toFiniteNumber(explicitFee, 0));
        const oldActive = !!(oldOrder && (oldOrder.state === ORDER_STATES.ACTIVE || oldOrder.state === ORDER_STATES.PARTIAL) && oldOrder.orderId);
        const newActive = !!(newOrder && (newOrder.state === ORDER_STATES.ACTIVE || newOrder.state === ORDER_STATES.PARTIAL) && newOrder.orderId);
        const oldDeferred = this._normalizeBtsFeeState(oldOrder).deferredFee;
        const sameChainOrder = oldActive && newActive && oldOrder.orderId === newOrder.orderId;
        const feeSchedule = this._getBtsFeeSchedule();
        const isFillTransition = typeof context === 'string' && context.startsWith('handle-fill-');

        let balanceDelta = 0;
        let nextDeferred = newActive ? oldDeferred : 0;

        if (!oldActive && newActive && fee > 0) {
            // Core stores limit_order_create fees as deferred_fee on the new order.
            balanceDelta -= fee;
            nextDeferred = fee;
        } else if (oldActive && sameChainOrder && fee > 0) {
            // Core processes the previous deferred fee before deferring the update fee.
            const oldDeferredCharge = this._calculateUpdateDeferredCharge(oldDeferred, feeSchedule);
            balanceDelta += oldDeferred - oldDeferredCharge;
            balanceDelta -= fee;
            nextDeferred = fee;
        } else if (oldActive && isFillTransition) {
            // Core processes deferred fees during fill_order handling, before
            // the in-memory order is resized or removed.
            nextDeferred = 0;
        } else if (oldActive && !newActive && fee > 0) {
            // A real cancel pays the cancel operation fee and refunds the remaining deferred fee.
            // Core caps the cancel fee at deferred_fee (cancel_limit_order db_market.cpp:551-554).
            balanceDelta += Math.max(0, oldDeferred - fee);
            nextDeferred = 0;
        } else if (!newActive) {
            nextDeferred = 0;
        }

        if (newOrder && typeof newOrder === 'object') {
            if (nextDeferred > 0) {
                newOrder.btsFeeState = {
                    ...(newOrder.btsFeeState || {}),
                    deferredFee: nextDeferred
                };
            } else if (newOrder.btsFeeState) {
                // nextDeferred is 0: the deferred fee is consumed on-chain
                // (fill, cancel, or order removed). Core zeros both
                // deferred_fee and deferred_paid_fee on the order at this
                // point, so clear the entire btsFeeState.
                delete newOrder.btsFeeState;
            }
        }

        if (this.manager?.logger?.level === 'debug' && Math.abs(balanceDelta) > 0) {
            this.manager.logger.log(
                `[BTS-FEE] ${context}: oldDeferred=${Format.formatAmount8(oldDeferred)}, fee=${Format.formatAmount8(fee)}, nextDeferred=${Format.formatAmount8(nextDeferred)}, delta=${Format.formatAmount8(balanceDelta)}`,
                'debug'
            );
        }

        return { balanceDelta, nextDeferred };
    }

    _buildBtsDeferredRefundAdjustment(orderId: string | null | undefined, isMaker: boolean) {
        const btsOrderType = this._getBtsOrderType();
        if (!btsOrderType || !orderId) return null;

        const order = Array.from(this.manager.orders?.values?.() || []).find((o) => o?.orderId === orderId);
        const deferredFee = this._normalizeBtsFeeState(order).deferredFee;
        if (deferredFee <= 0) return null;

        const feeSchedule = this._getBtsFeeSchedule();
        if (!isMaker) return null;

        // Core's BSIP85 maker refund: deferred_fee * maker_discount_percent / GRAPHENE_100_PERCENT
        const refund = deferredFee * feeSchedule.makerFeeDiscountPercent;
        if (refund <= 0) return null;

        return {
            orderType: btsOrderType,
            delta: refund,
            operation: 'fill-bts-deferred-fee-refund'
        };
    }

    /**
     * Initialize the funds structure with zeroed values.
     *
     * @returns {void}
     */
    resetFunds() {
        const mgr = this.manager;
        mgr.accountTotals = mgr.accountTotals || (mgr.config.accountTotals ? { ...mgr.config.accountTotals } : { buy: null, sell: null, buyFree: null, sellFree: null });

        mgr.funds = {
            available: { buy: 0, sell: 0 },
            total: { chain: { buy: 0, sell: 0 }, grid: { buy: 0, sell: 0 } },
            virtual: { buy: 0, sell: 0 },
            committed: { chain: { buy: 0, sell: 0 }, grid: { buy: 0, sell: 0 } },
            btsFeesOwed: 0,                        // Unpaid BTS fees
            btsBalance: { free: 0, total: 0, locked: 0 } // BTS balance for non-BTS pairs
        };
    }

    /**
     * Recalculate all fund values based on current order states.
     * This is THE MASTER FUND CALCULATION and must be called after any state change.
     * Called automatically by _updateOrder(), but can be manually triggered to verify consistency.
     *
     * PSEUDOCODE ALGORITHM:
     * =====================
     * 1. Initialize accumulators (gridBuy, gridSell, chainBuy, chainSell, virtualBuy, virtualSell)
     * 2. Classify each order's state (ACTIVE/PARTIAL = on-chain committed, VIRTUAL = pending)
     * 3. Determine side from order.type, or derive from SPREAD price vs startPrice threshold
     * 4. Aggregate sizes by side and state:
     *    - ACTIVE/PARTIAL orders → committed.grid and committed.chain
     *    - VIRTUAL orders → virtual pool
     *    - Skip zero-sized orders
     * 5. Calculate blockchain totals:
     *    - chainTotalBuy = chainFreeBuy (from accountTotals) + chainBuy (committed on-chain)
     *    - chainTotalSell = chainFreeSell + chainSell
     * 6. Calculate available funds by subtracting committed amounts from blockchain totals
     *    - available.buy = chainTotalBuy - committed.chain.buy (after grid allocation)
     *    - available.sell = chainTotalSell - committed.chain.sell (after grid allocation)
     * 7. Apply percentage-based fund allocations (botFunds) if configured
     * 8. Verify fund invariants (total = free + committed) to detect tracking drift
     *
     * CRITICAL INVARIANTS MAINTAINED:
     * - Total on-chain balance = Free portion + Committed portion
     * - Virtual orders don't reduce blockchain-tracked free balance
     * - Grid totals = committed amounts + virtual amounts (pending placements)
     * - Available funds represent true spending power (after commitment deductions)
     *
     * @returns {void}
     */
    async recalculateFunds() {
         const mgr = this.manager;
         if (mgr._pauseFundRecalc > 0) return;
         if (!mgr.funds) {
             // Lazy funds init mutates mgr.funds wholesale, so run it under
             // _fundLock when available (reentrant when the caller already
             // holds it, e.g. manager.recalculateFunds). Guards the direct
             // accountant.recalculateFunds() path against unlocked mutation.
             if (mgr._fundLock) {
                 await mgr._fundLock.acquire(async () => {
                     this.resetFunds();
                 });
             } else {
                 this.resetFunds();
             }
         }

         // Sync btsBalance from manager into funds for non-BTS pairs
         if (mgr.btsBalance) {
             mgr.funds.btsBalance = { ...mgr.funds.btsBalance, ...mgr.btsBalance };
         }

         // No lock needed for read-only access to frozen orders (COW pattern)
         const orderSnapshot = Array.from(mgr.orders.values());

         let gridBuy = 0, gridSell = 0;
         let chainBuy = 0, chainSell = 0;
         let virtualBuy = 0, virtualSell = 0;

         // AUTO-SYNC SPREAD COUNT
         // Empty slots are normalized to SPREAD (side-neutral), so a raw
         // SPREAD-type count would include every empty slot on both rails.
         // countGapBandSpread requires both SPREAD type and band geometry —
         // matching initialSpreadCount (gapSlots) set at grid load/creation.
         mgr.currentSpreadCount = countGapBandSpread(mgr, orderSnapshot, (o) => parseSlotIndex(o.id));

          // STEP 1-4: Iterate all orders, classify, and aggregate by state
          for (const order of orderSnapshot) {
              const isActive = (order.state === ORDER_STATES.ACTIVE || order.state === ORDER_STATES.PARTIAL) && !!order.orderId;
              const isVirtual = (order.state === ORDER_STATES.VIRTUAL);
             const size = toFiniteNumber(order.size);
             if (size <= 0) continue;

             // SIDE DETERMINATION:
             // - Explicit BUY/SELL: use order.type directly
             // - SPREAD type: derive from price relation to startPrice (market midpoint)
             //   * price < startPrice → BUY side (lower prices are bids)
             //   * price >= startPrice → SELL side (higher prices are asks)
              const genesis = mgr._genesis;
              const boundaryIdx = mgr.boundaryIdx;
              // Never fall back to gap 0: a 0-wide band classifies the slot just
              // above the boundary as a SELL rail slot and would book a SPREAD
              // placeholder's size on the wrong side. resolveGapSlots keeps the
              // config-derived geometry as the fallback when neither the frozen
              // genesis gap nor _gapSlots has a usable value.
              const gapSlots = resolveGapSlots(mgr, genesis?.gapSlots);
              let spreadSide: string | null = null;
              if (order.type === ORDER_TYPES.SPREAD && genesis && boundaryIdx != null && Number.isFinite(Number(boundaryIdx))) {
                  if (isSlotInRail(boundaryIdx, gapSlots, ORDER_TYPES.BUY, order)) spreadSide = ORDER_TYPES.BUY;
                  else if (isSlotInRail(boundaryIdx, gapSlots, ORDER_TYPES.SELL, order)) spreadSide = ORDER_TYPES.SELL;
                  else spreadSide = null;
              } else if (order.type === ORDER_TYPES.SPREAD) {
                  spreadSide = resolveSpreadOrderSide(order.price, mgr.config.startPrice);
              }
              const isBuy = order.type === ORDER_TYPES.BUY || spreadSide === ORDER_TYPES.BUY;
              const isSell = order.type === ORDER_TYPES.SELL || spreadSide === ORDER_TYPES.SELL;

             if (isBuy) {
                 if (isActive) {
                     gridBuy += size;
                     chainBuy += size;
                 }
                 if (isVirtual) virtualBuy += size;
             } else if (isSell) {
                 if (isActive) {
                     gridSell += size;
                     chainSell += size;
                 }
                 if (isVirtual) virtualSell += size;
             }
         }

         // Deferred-but-live chain orders: the last sync saw these on chain
         // without a grid slot (out-of-grid, boundary-unknown deferrals).
         // They lock REAL funds — a BUY size is already quote, a SELL size is
         // already base, same conventions as the slot loop above — so they
         // belong in the on-chain committed sums. Without them every invariant
         // check reports drift equal to their value and triggers futile
         // recovery resyncs. Never counted as grid or placeable: only the
         // committed (locked) side. Staleness is bounded by the sync refresh
         // (the list is replaced wholesale each sync); a fill between syncs
         // over-counts until the next refresh, at most one transient recovery.
         try {
             const unmatched = mgr._lastUnmatchedChainOrders;
             if (Array.isArray(unmatched)) {
                 // The sync's unmatched list is ACCOUNT-WIDE: on a shared
                 // account it holds sibling bots' live orders too (out-of-grid
                 // holds, boundary-unknown deferrals, staggered-startup
                 // snapshots). INVARIANT 3 reads committed.chain directly, so
                 // adding those sizes unscaled re-creates the cross-bot
                 // over-allocation spiral that 450e1473 removed from the
                 // free/equality paths. Scale with the SAME bot share used for
                 // account-wide free balances; a single bot stays 1:1.
                 const unmatchedBuyShare = botFundShare(mgr, 'buy');
                 const unmatchedSellShare = botFundShare(mgr, 'sell');
                 for (const u of unmatched) {
                     const uSize = Number(u?.size);
                     if (!Number.isFinite(uSize) || uSize <= 0) continue;
                     if (u?.type === ORDER_TYPES.BUY) chainBuy += uSize * unmatchedBuyShare;
                     else if (u?.type === ORDER_TYPES.SELL) chainSell += uSize * unmatchedSellShare;
                 }
             }
         } catch { /* committed sums stay grid-only */ }

         // STEP 5: Fetch blockchain free balances and compute totals
         const chainFreeBuy = mgr.accountTotals?.buyFree || 0;
         const chainFreeSell = mgr.accountTotals?.sellFree || 0;

         // Store committed amounts (on-chain and in-memory grid)
         mgr.funds.committed.grid = { buy: gridBuy, sell: gridSell };
         mgr.funds.committed.chain = { buy: chainBuy, sell: chainSell };
         mgr.funds.virtual = { buy: virtualBuy, sell: virtualSell };

         // STEP 5: Compute total balances (free + committed)
         // These represent ALL funds we have, regardless of state
         const chainTotalBuy = chainFreeBuy + chainBuy;
         const chainTotalSell = chainFreeSell + chainSell;

         // account-wide free + THIS bot's committed orders is a mixed scope on
          // shared accounts; deliberately not share-scaled and only used by
          // logging. Sizing/triggers use share-scaled `funds.available` instead.
          mgr.funds.total.chain = { buy: chainTotalBuy, sell: chainTotalSell };
         mgr.funds.total.grid = { buy: gridBuy + virtualBuy, sell: gridSell + virtualSell };

         // STEP 6: Calculate available funds (what we can spend right now)
          // Uses utils::calculateAvailableFundsValue which deducts committe amounts
          // Edge ladder rides on the side counts for fee reservation: edge orders
          // rest live on-chain and pay creation fees like window orders.
          const edgeBuy = resolveEdgeCount(mgr.config, 'buy');
          const edgeSell = resolveEdgeCount(mgr.config, 'sell');
          const feeCoreOrders = mgr.config.coreOrders && typeof mgr.config.coreOrders === 'object'
              ? {
                  ...mgr.config.coreOrders,
                  buy: Math.max(0, Number(mgr.config.coreOrders.buy) || 0) + edgeBuy,
                  sell: Math.max(0, Number(mgr.config.coreOrders.sell) || 0) + edgeSell,
              }
              : mgr.config.coreOrders;
          // Share-scale account-wide free balances on shared accounts so
          // `available` is comparable with this bot's own virtual reservations
          // and allocated budget (see calculateAvailableFundsValue).
          const availableFundsAccount = registryAccountKey(mgr);
          mgr.funds.available.buy = calculateAvailableFundsValue('buy', mgr.accountTotals, mgr.funds, mgr.config.assetA, mgr.config.assetB, feeCoreOrders, mgr.config.min_BTS_value, mgr.config?.feeParams ?? null, availableFundsAccount, mgr.config?.botKey ?? undefined);
          mgr.funds.available.sell = calculateAvailableFundsValue('sell', mgr.accountTotals, mgr.funds, mgr.config.assetA, mgr.config.assetB, feeCoreOrders, mgr.config.min_BTS_value, mgr.config?.feeParams ?? null, availableFundsAccount, mgr.config?.botKey ?? undefined);

         // Ensure percentage-based allocations are applied to the newly calculated totals
         if (typeof mgr.applyBotFundsAllocation === 'function') {
             mgr.applyBotFundsAllocation();
         }

          if (mgr.logger && mgr.logger.level === 'debug' && mgr._pauseFundRecalc === 0 && !mgr._pauseRecalcLogging) {
              const buyPrecision = (mgr.config?.assetB as unknown as { precision?: number } | undefined)?.precision;
              const sellPrecision = (mgr.config?.assetA as unknown as { precision?: number } | undefined)?.precision;
             if (Number.isFinite(buyPrecision) && Number.isFinite(sellPrecision)) {
                 mgr.logger.log(`[RECALC] BUY: Total=${Format.formatAmountByPrecision(chainTotalBuy, buyPrecision)} (Free=${Format.formatAmountByPrecision(chainFreeBuy, buyPrecision)}, Grid=${Format.formatAmountByPrecision(gridBuy, buyPrecision)})`, 'debug');
                 mgr.logger.log(`[RECALC] SELL: Total=${Format.formatAmountByPrecision(chainTotalSell, sellPrecision)} (Free=${Format.formatAmountByPrecision(chainFreeSell, sellPrecision)}, Grid=${Format.formatAmountByPrecision(gridSell, sellPrecision)})`, 'debug');
             }
         }

        if (mgr._pauseFundRecalc === 0 && !mgr.isBootstrapping() && !mgr.isBroadcastingActive()) {
            const snapshot = { chainFreeBuy, chainFreeSell, chainBuy, chainSell, actualBuy: mgr.accountTotals?.buy, actualSell: mgr.accountTotals?.sell };

            const runVerification = (nextSnapshot: { chainFreeBuy: number; chainFreeSell: number; chainBuy: number; chainSell: number; actualBuy?: number | null; actualSell?: number | null }) => {
                this._isVerifyingInvariants = true;
                this._verifyFundInvariants(
                    mgr,
                    nextSnapshot.chainFreeBuy,
                    nextSnapshot.chainFreeSell,
                    nextSnapshot.chainBuy,
                    nextSnapshot.chainSell,
                    nextSnapshot.actualBuy,
                    nextSnapshot.actualSell
                )
                    .catch((err) => {
                        mgr.logger?.log?.(`[RECOVERY] Verification error: ${getErrorMessage(err)}`, 'error');
                    })
                    .finally(() => {
                        this._isVerifyingInvariants = false;
                        if (this._pendingInvariantSnapshot) {
                            const pending = this._pendingInvariantSnapshot;
                            this._pendingInvariantSnapshot = null;
                            runVerification(pending);
                        }
                    });
            };

            // Deliberate: only the last pending snapshot runs. Intermediate snapshots
            // that self-correct within consecutive recalc calls are transient fluctuations,
            // not systemic drift. Running all snapshots in sequence would queue unboundedly.
            if (this._isVerifyingInvariants) {
                this._pendingInvariantSnapshot = snapshot;
            } else {
                runVerification(snapshot);
            }
        }
    }

     /**
      * Verify critical fund tracking invariants.
      *
      * Checks that accountTotals.buy/sell match chainFree + committed amounts
      * within combined precision and percentage tolerances. Detects fee double-
      * deductions, missing fills, and blockchain state desync.
      *
      * @param {Object} mgr - OrderManager instance
      * @param {number} chainFreeBuy - Free (unallocated) buy-side balance from chain
      * @param {number} chainFreeSell - Free (unallocated) sell-side balance from chain
      * @param {number} chainBuy - Committed buy-side balance from chain
      * @param {number} chainSell - Committed sell-side balance from chain
      * @returns {void}
      * @private
      */
      async _verifyFundInvariants(mgr: OrderManagerLike, chainFreeBuy: number, chainFreeSell: number, chainBuy: number, chainSell: number, actualBuy: number | null | undefined, actualSell: number | null | undefined) {
          // Half-baked guard: while a fill batch is mid-accounting, the balance
          // snapshot may already reflect the just-filled orders on-chain while
          // the grid still counts them as committed (or the reverse during
          // optimistic fill adjustments). Running Total = Free + Committed in
          // that window produces a spurious CRITICAL equal to the batch size.
          // The check is deferred until the batch settles (grid mutation +
          // authoritative re-anchor) and is re-run by the resume recalculation.
          // One fail-closed reader (INV-FILL-003): a raw `?? 0` peek with no
          // validity check would run the CRITICAL check mid-batch if the
          // counter were unreadable — the spurious alert this guard exists to
          // prevent. Unreadable state defers, but ONLY for a bounded run of
          // consecutive cycles: after GRID_BLOCKED_ESCALATE_CYCLES the check is
          // forced with an error log, so a permanently malformed field cannot
          // silently disable the CRITICAL guard forever. Like
          // noteGridUpdateBlockers, escalation repeats on every further
          // unreadable cycle until the state clears (not one-and-done). This
          // is a cycle count (INV-TIME-001), not a new timing window.
          const fillPipeline = readFillPipelineState(mgr);
          if (!fillPipeline.ok) {
              const holder = mgr as OrderManagerLike & { _fundInvariantUnreadableCycles?: number };
              const prev = Number(holder._fundInvariantUnreadableCycles);
              const cycles = (Number.isFinite(prev) && prev > 0 ? prev : 0) + 1;
              holder._fundInvariantUnreadableCycles = cycles;
              const rawLimit = Number(FILL_PROCESSING.GRID_BLOCKED_ESCALATE_CYCLES);
              const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 12;
              if (cycles < limit) {
                  if (mgr.logger?.level === 'debug') {
                      mgr.logger.log(
                          `[INVARIANT] Fill pipeline unreadable (${fillPipeline.error}); deferring fund-invariant check ` +
                          `(${cycles}/${limit})`, 'debug'
                      );
                  }
                  return;
              }
              mgr.logger?.log(
                  `[INVARIANT] Fill pipeline unreadable for ${cycles} cycles (limit ${limit}): ${fillPipeline.error}. ` +
                  `Forcing the fund-invariant check so the CRITICAL guard cannot stay disabled.`, 'error'
              );
          } else {
              (mgr as OrderManagerLike & { _fundInvariantUnreadableCycles?: number })._fundInvariantUnreadableCycles = 0;
              if (fillPipeline.inFlight > 0) {
                  if (mgr.logger?.level === 'debug') {
                      mgr.logger.log('[INVARIANT] Fill batch in flight; deferring fund-invariant check until batch settles.', 'debug');
                  }
                  return;
              }
              // A chain-balance refresh can observe a fill before this bot's
              // consumer has credited it. Comparing that fresh blockchainTotal
              // against the not-yet-debited local ledger produces a spurious
              // CRITICAL whose drift is exactly the un-ingested fill size.
              // Defer while queued/deferred fills remain, with the same bounded
              // escalation as the unreadable case so a permanently stuck queue
              // cannot disable the guard forever. No new timing window: this
              // is a cycle count, and the wake is the normal fill consumer.
              const queuedHolder = mgr as OrderManagerLike & { _fundInvariantQueuedCycles?: number };
              if (fillPipeline.queued > 0 || fillPipeline.deferred) {
                  const prev = Number(queuedHolder._fundInvariantQueuedCycles);
                  const cycles = (Number.isFinite(prev) && prev > 0 ? prev : 0) + 1;
                  queuedHolder._fundInvariantQueuedCycles = cycles;
                  const rawLimit = Number(FILL_PROCESSING.GRID_BLOCKED_ESCALATE_CYCLES);
                  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 12;
                  if (cycles < limit) {
                      if (mgr.logger?.level === 'debug') {
                          mgr.logger.log(
                              `[INVARIANT] ${fillPipeline.queued} fill(s) queued / deferred=${fillPipeline.deferred}; ` +
                              `deferring fund-invariant check (${cycles}/${limit}) until the ledger absorbs them`, 'debug'
                          );
                      }
                      return;
                  }
                  mgr.logger?.log(
                      `[INVARIANT] Fill queue still pending after ${cycles} cycles: forcing fund-invariant check so the CRITICAL guard cannot stay disabled.`,
                      'error'
                  );
              } else {
                  queuedHolder._fundInvariantQueuedCycles = 0;
              }
          }
          const buyPrecision = mgr.assets?.assetB?.precision;
          const sellPrecision = mgr.assets?.assetA?.precision;
          if (!Number.isFinite(buyPrecision) || !Number.isFinite(sellPrecision)) {
              return;  // Skip invariant check if precision not available
          }
          const precisionSlackBuy = getPrecisionSlack(buyPrecision);
         const precisionSlackSell = getPrecisionSlack(sellPrecision);
          const PERCENT_TOLERANCE = toFiniteNumber(mgr.config?.gridLimits?.FUND_INVARIANT_PERCENT_TOLERANCE ?? GRID_LIMITS.FUND_INVARIANT_PERCENT_TOLERANCE) / 100;

         // FIX 5: Widen tolerance when orphan fills were recently credited.
         // Orphan fill accounting adjusts mgr.accountTotals optimistically, but
          // chainFree (sellFree/buyFree) from the last fetchAccountTotals call
          // may not yet reflect the proceeds. Widen tolerance to prevent false-
          // positive violations that trigger unproductive recovery cycles.
          // The timestamp is set at orphan-fill credit time and cleared by
          // _performStateRecovery (after a fresh chain fetch) or at the start
          // of the next fill cycle (_orphanFillsCreditedAt = null). It is NOT
          // consumed by this check — the widened tolerance persists through the
          // entire fill cycle so that multiple recalculateFunds calls within
          // the same cycle all see consistent tolerance.
          const orphanFillsAt = mgr._orphanFillsCreditedAt;
          const orphanToleranceMultiplier = (orphanFillsAt != null) ? 5 : 1;
         const effectivePercentTolerance = PERCENT_TOLERANCE * orphanToleranceMultiplier;

         let hasViolation = false;

         // INVARIANT 1: Drift detection for single-bot accounts.
         // accountTotals.* are account-wide; chainBuy/Sell are this bot's
         // orders. Shared accounts skip the equality (see sharedAccountMode)
         // and rely on INVARIANT 3's over-allocation bound.
        const registryKeyForInvariant = registryAccountKey(mgr);
        // On a shared account this equality cannot be proved from account
        // totals alone: siblings may hold arbitrary committed sizes. The
        // cross-bot over-allocation bound (INVARIANT 3) is the enforceable
        // check instead, so a sibling fill cannot trigger the recovery spiral.
        const sharedAccountMode = !!registryKeyForInvariant && fundRegistry.isSharedAccount(registryKeyForInvariant);
        const buyShare = botFundShare(mgr, 'buy');
        const sellShare = botFundShare(mgr, 'sell');
        const sharedActualBuy = actualBuy != null ? actualBuy * buyShare : actualBuy;
        const sharedActualSell = actualSell != null ? actualSell * sellShare : actualSell;
        const sharedFreeBuy = chainFreeBuy * buyShare;
        const sharedFreeSell = chainFreeSell * sellShare;
        const expectedBuy = sharedFreeBuy + chainBuy;
        const diffBuy = Math.abs((sharedActualBuy ?? expectedBuy) - expectedBuy);
         const allowedBuyTolerance = Math.max(precisionSlackBuy, (sharedActualBuy || expectedBuy) * effectivePercentTolerance);

        if (!sharedAccountMode && sharedActualBuy !== null && sharedActualBuy !== undefined && diffBuy > allowedBuyTolerance) {
            hasViolation = true;
            // CRITICAL FIX: Log as ERROR instead of WARN
            // Invariant violations indicate serious fund tracking corruption and must not be silent
            // This triggers immediate recovery attempt
            this._logThrottled(
                'fund-invariant-buy',
                `CRITICAL: Fund invariant violation (BUY): blockchainTotal (${Format.formatAmountByPrecision(sharedActualBuy, buyPrecision)}) != trackedTotal (${Format.formatAmountByPrecision(expectedBuy, buyPrecision)}) (diff: ${Format.formatAmountByPrecision(diffBuy, buyPrecision)}, allowed: ${Format.formatAmountByPrecision(allowedBuyTolerance, buyPrecision)}${orphanFillsAt != null ? ', orphan-fill buffer active' : ''})`,
                orphanFillsAt != null ? 'warn' : 'error'
            );
        }

        const expectedSell = sharedFreeSell + chainSell;
        const diffSell = Math.abs((sharedActualSell ?? expectedSell) - expectedSell);
        const allowedSellTolerance = Math.max(precisionSlackSell, (sharedActualSell || expectedSell) * effectivePercentTolerance);

        if (!sharedAccountMode && sharedActualSell !== null && sharedActualSell !== undefined && diffSell > allowedSellTolerance) {
            hasViolation = true;
            // CRITICAL FIX: Log as ERROR instead of WARN
            this._logThrottled(
                'fund-invariant-sell',
                `CRITICAL: Fund invariant violation (SELL): blockchainTotal (${Format.formatAmountByPrecision(sharedActualSell, sellPrecision)}) != trackedTotal (${Format.formatAmountByPrecision(expectedSell, sellPrecision)}) (diff: ${Format.formatAmountByPrecision(diffSell, sellPrecision)}, allowed: ${Format.formatAmountByPrecision(allowedSellTolerance, sellPrecision)}${orphanFillsAt != null ? ', orphan-fill buffer active' : ''})`,
                orphanFillsAt != null ? 'warn' : 'error'
            );
        }

        // INVARIANT 3: Cross-bot registry invariant (shared accounts)
        // Checks that this bot's committed ≤ expected proportional share, with
        // a wider tolerance than per-bot invariant to accommodate transient
        // over-allocation during mid-flight rebalances.
        // Use the SAME resolver as every other fund path: startup can wire a
        // shared account onto `manager.account` without a config
        // `preferredAccount`, and keying off config alone skipped the only
        // enforceable shared-account bound entirely.
        const crossBotAccount = registryAccountKey(mgr);
        if (crossBotAccount && mgr.config?.botKey) {
            try {
                const account = crossBotAccount;
                // isSharedAccount also falls back to active bots.json entries,
                // so the guard is not lost when the registry is empty/stale.
                if (fundRegistry.isSharedAccount(account)) {
                    const crossBotTolerance = Math.max(PERCENT_TOLERANCE * 3, 0.15);
                    // Use the SAME fallback-aware share resolver as every other
                    // fund path. Registry-only percentage lookups silently
                    // disabled this bound on legacy (non-asset-scoped) entries
                    // and on empty/partially populated registries — exactly the
                    // staggered-startup windows where over-allocation happens.
                    // Baseline is the account-wide total, not the mixed
                    // free+own-committed sum.
                    const proportionalBuy = (actualBuy ?? chainFreeBuy + chainBuy) * buyShare;
                    const committedBuy = mgr.funds?.committed?.chain?.buy || 0;
                    const maxAllowedBuy = proportionalBuy * (1 + crossBotTolerance);
                    if (committedBuy > maxAllowedBuy && proportionalBuy > precisionSlackBuy) {
                        hasViolation = true;
                        this._logThrottled(
                            'fund-invariant-crossbot-buy',
                            `[SHARED ACCOUNT] BUY over-allocation: committed=${Format.formatAmountByPrecision(committedBuy, buyPrecision)}, ` +
                            `proportionalShare=${Format.formatAmountByPrecision(proportionalBuy, buyPrecision)} ` +
                            `(share=${(buyShare * 100).toFixed(1)}%)`,
                            'error'
                        );
                    }

                    const proportionalSell = (actualSell ?? chainFreeSell + chainSell) * sellShare;
                    const committedSell = mgr.funds?.committed?.chain?.sell || 0;
                    const maxAllowedSell = proportionalSell * (1 + crossBotTolerance);
                    if (committedSell > maxAllowedSell && proportionalSell > precisionSlackSell) {
                        hasViolation = true;
                        this._logThrottled(
                            'fund-invariant-crossbot-sell',
                            `[SHARED ACCOUNT] SELL over-allocation: committed=${Format.formatAmountByPrecision(committedSell, sellPrecision)}, ` +
                            `proportionalShare=${Format.formatAmountByPrecision(proportionalSell, sellPrecision)} ` +
                            `(share=${(sellShare * 100).toFixed(1)}%)`,
                            'error'
                        );
                    }
                }
            } catch (_err) {
                mgr.logger?.log?.(`[INVARIANT] Cross-bot registry check skipped: ${getErrorMessage(_err)}`, 'warn');
            }
        }

        // One-sided persistent drift ledger (trust-chain heal eligibility).
        // A gap that flips side or direction between checks is a live
        // broadcast/fill interaction, not the accounting residue the heal is
        // for; only a STABLE one-sided gap across consecutive checks
        // qualifies. Cleared whenever the invariant passes so a healed
        // episode never lingers.
        if (hasViolation) {
            const sellBad = actualSell !== null && actualSell !== undefined && diffSell > allowedSellTolerance;
            const buyBad = actualBuy !== null && actualBuy !== undefined && diffBuy > allowedBuyTolerance;
            const side = (buyBad && !sellBad) ? 'buy' : (!buyBad && sellBad) ? 'sell' : 'both';
            // Use the share-scaled actuals: mixing a whole-account total with
            // a scaled expected always records 'tracked-low' on shared accounts.
            const direction = (side === 'buy') ? ((sharedActualBuy ?? 0) > expectedBuy ? 'tracked-low' : 'tracked-high')
                : (side === 'sell') ? ((sharedActualSell ?? 0) > expectedSell ? 'tracked-low' : 'tracked-high')
                : null;
            const prev = mgr._fundDriftLedger;
            if (prev && side !== 'both' && direction && prev.side === side && prev.direction === direction) {
                prev.count += 1;
                prev.lastAt = Date.now();
                mgr._fundDriftLedger = prev;
            } else {
                // Cross-bot-only violations (INVARIANT 3) or two-sided drift
                // reset the ledger to null — not healable.
                mgr._fundDriftLedger = (side === 'both' || !direction)
                    ? null
                    : { side, direction, count: 1, firstAt: Date.now(), lastAt: Date.now() };
            }
        } else {
            mgr._fundDriftLedger = null;
        }

        // NEW: Attempt immediate recovery if violation detected
        if (hasViolation) {
            const doRecovery = async () => {
                try {
                    await this._attemptFundRecovery(mgr, 'Fund invariant violation');
                } catch (err) {
                    mgr.logger?.log?.(`[RECOVERY] Deferred recovery failed: ${getErrorMessage(err)}`, 'error');
                    mgr._recoveryState = { ...mgr._recoveryState, lastFailureAt: Date.now() };
                }
            };
            if (mgr._gridLock?.isLocked?.()) {
                doRecovery().catch((err) => {
                    mgr.logger?.log?.(`[RECOVERY] Deferred recovery scheduling failed: ${getErrorMessage(err)}`, 'error');
                });
            } else {
                await doRecovery();
            }
        }
    }

    /**
     * Perform centralized state recovery (fetch + sync + validate).
     * Shared by both immediate recovery and stabilization gate.
     *
     * @param {Object} mgr - Manager instance
     * @returns {Promise<Object>} - Validation result from validateGridStateForPersistence()
     */
    async _performStateRecovery(mgr: OrderManagerLike) {
        const accountRef = resolveAccountRef(mgr, '');
        if (!accountRef) {
            return {
                isValid: false,
                reason: 'Recovery skipped: missing account context (accountId/account)'
            };
        }

        // 1. Fetch fresh blockchain state
        // Verify the fetch actually refreshed: _setAccountTotals stamps
        // _lastFetchedAt only when the balance lookup succeeded. A failed fetch
        // leaves the stale/optimistic snapshot in place — validating against it
        // reports the drift as unfixable and burns a recovery attempt on data
        // no amount of re-syncing can repair (production incident 2026-09-05:
        // SELL drift 7.4151 reported identical before and after recovery).
        const fetchedBefore = mgr.accountTotals?._lastFetchedAt || 0;
        await mgr.fetchAccountTotals(accountRef);
        const fetchedAfter = mgr.accountTotals?._lastFetchedAt || 0;
        if (fetchedAfter <= fetchedBefore) {
            return {
                isValid: false,
                deferred: true,
                reason: 'Recovery fetch did not refresh accountTotals (chain read failed or returned no balances) — deferring to next reconcile cycle instead of validating stale/optimistic balances',
            };
        }
        // 2. Sync from open orders
        // An empty/truncated read is ambiguous — the account is either genuinely
        // empty or the node is lagging/capped (fresh orders omitted). Running
        // syncFromOpenOrders on it would let pass-1 phantom cleanup virtualize
        // ACTIVE/PARTIAL slots that are live on chain, after which the next
        // cycle re-creates them as duplicates. Skip the sync and defer to the
        // next reconcile cycle, mirroring the other recovery-read guards.
        const openOrders = await readOpenOrdersGuarded(chainOrders, accountRef, {
            log: (message: string, level?: string) => mgr.logger?.log?.(message, level),
            label: 'RECOVERY',
            detail: 'during state recovery',
            deferEmpty: true,
        });
        if (openOrders === null) {
            return {
                isValid: false,
                deferred: true,
                reason: 'Recovery sync skipped: ambiguous chain read (truncated or empty) - node may be lagging; deferring to next reconcile cycle',
            };
        }
        // Chain reads above are asynchronous: a COW rebalance or fill can begin
        // after recovery started and before this snapshot is applied. Never
        // reconcile that snapshot against a grid which is actively changing.
        // Treat unreadable pipeline state the same way; recovery can retry from
        // the next regular sync/invariant wake without spending an attempt.
        // NOTE: accounting recovery does NOT take `_recoveryBroadcastMutex`
        // (that fence serializes only COW broadcast vs structural resync); it
        // relies on `isPlanningActive()` + `readFillPipelineState()` here and
        // re-checks after the sync below.
        const recoveryPipeline = readFillPipelineState(mgr);
        const gridMutationActive = mgr.isPlanningActive?.() === true;
        if (!recoveryPipeline.ok || recoveryPipeline.inFlight > 0
            || recoveryPipeline.queued > 0 || recoveryPipeline.deferred
            || recoveryPipeline.owed > 0 || gridMutationActive) {
            const activity = !recoveryPipeline.ok
                ? `fill pipeline unreadable (${recoveryPipeline.error || 'unknown'})`
                : gridMutationActive ? 'grid plan/broadcast active'
                    : `fill pipeline unsettled (inFlight=${recoveryPipeline.inFlight}, queued=${recoveryPipeline.queued}, deferred=${recoveryPipeline.deferred}, owed=${recoveryPipeline.owed})`;
            return {
                isValid: false,
                deferred: true,
                reason: `Recovery sync deferred: ${activity}; retry after the active work settles`,
            };
        }
        // Recovery runs after fetchAccountTotals() has refreshed authoritative balances
        // from chain. During this pass we only want to reconcile grid structure/order
        // mapping against open orders; re-applying optimistic accounting deltas here
        // double-counts commitment changes and can amplify invariant drift.
        const syncResult = await mgr.syncFromOpenOrders(openOrders, { skipAccounting: true });
        const postSyncPipeline = readFillPipelineState(mgr);
        const postSyncGridMutationActive = mgr.isPlanningActive?.() === true;
        if (!postSyncPipeline.ok || postSyncPipeline.inFlight > 0 || postSyncPipeline.queued > 0
            || postSyncPipeline.deferred || postSyncPipeline.owed > 0 || postSyncGridMutationActive) {
            return {
                isValid: false,
                deferred: true,
                reason: 'Recovery validation deferred: fill/grid work became active during open-order sync; retry with settled state',
            };
        }
        // Clear only the orphan buffer that predates the authoritative totals
        // fetch. A fill credited while this recovery was in flight must retain
        // its temporary tolerance until a later fetch includes it.
        const orphanCreditedAt = Number(mgr._orphanFillsCreditedAt) || 0;
        if (orphanCreditedAt < fetchedAfter) mgr._orphanFillsCreditedAt = null;
        const unmatchedChainOrders = Array.isArray(syncResult?.unmatchedChainOrders)
            ? syncResult.unmatchedChainOrders
            : [];

        // 3. Validate recovery. Persistence validation catches structural
        // corruption; drift validation catches accounting mismatches that are
        // otherwise masked while bootstrap suppression is active.
        const persistenceValidation = mgr.validateGridStateForPersistence({ allowBootstrapTransient: false });
        if (!persistenceValidation.isValid) {
            if (unmatchedChainOrders.length > 0) {
                return {
                    ...persistenceValidation,
                    structuralGridResyncRequired: true,
                    unmatchedChainOrders,
                    reason: `${persistenceValidation.reason}; ${unmatchedChainOrders.length} unmatched chain order(s) require structural grid resync`
                };
            }
            return persistenceValidation;
        }

        if (typeof mgr.checkFundDriftAfterFills === 'function') {
            let driftValidation = mgr.checkFundDriftAfterFills();
            if (driftValidation && driftValidation.isValid === false) {
                // Drift persisted past the structural resync. The sync re-matches
                // orders but leaves the tracked commitment (grid ACTIVE/PARTIAL
                // sizes) and the optimistic free balance un-reconciled when the
                // divergence came from fill/broadcast races — re-matching alone
                // reports the same drift forever (production incident 2026-09-05:
                // SELL drift 7.4151 survived every recovery attempt). Rebuild the
                // tracked commitment from the fresh chain read, recompute fund
                // totals from the reconciled grid, and re-measure.
                const recalibration = await this._recalibrateTrackedFundsFromChain(mgr, openOrders);
                if (recalibration.attempted > 0) {
                    mgr.logger?.log?.(
                        `[RECOVERY] Fund recalibration from chain: attempted=${recalibration.attempted} ` +
                        `resized=${recalibration.resized} virtualized=${recalibration.virtualized} rejected=${recalibration.rejected}`,
                        'warn'
                    );
                    try {
                        if (typeof mgr.recalculateFunds === 'function') {
                            await mgr.recalculateFunds();
                        }
                    } catch (recalcErr) {
                        mgr.logger?.log?.(`[RECOVERY] Post-recalibration fund recalc failed: ${getErrorMessage(recalcErr)}`, 'warn');
                    }
                    driftValidation = mgr.checkFundDriftAfterFills();
                }
            }
            if (driftValidation && driftValidation.isValid === false) {
                const healed = await this._tryTrustChainFreeHeal(mgr, driftValidation);
                if (healed) {
                    const healPrecision = mgr.assets && (healed.side === 'sell'
                        ? mgr.assets.assetA?.precision
                        : mgr.assets.assetB?.precision);
                    const prec = Number.isFinite(Number(healPrecision)) ? Number(healPrecision) : 4;
                    mgr.logger?.log?.(
                        `[RECOVERY] Trust-chain free-balance heal applied (side=${healed.side}, ` +
                        `seededFree=${Format.formatAmountByPrecision(healed.seededFree, prec)}, ` +
                        `committed=${Format.formatAmountByPrecision(healed.committed, prec)}, ` +
                        `chainTotal=${Format.formatAmountByPrecision(healed.chainTotal, prec)})`,
                        'warn'
                    );
                    try {
                        if (typeof mgr.recalculateFunds === 'function') {
                            await mgr.recalculateFunds();
                        }
                    } catch (recalcErr) {
                        mgr.logger?.log?.(`[RECOVERY] Post-heal fund recalc failed: ${getErrorMessage(recalcErr)}`, 'warn');
                    }
                    driftValidation = mgr.checkFundDriftAfterFills();
                    if (driftValidation && driftValidation.isValid === false) {
                        mgr.logger?.log?.(
                            `[RECOVERY] Trust-chain heal did not resolve drift: ${driftValidation.reason || 'unknown'}`,
                            'warn'
                        );
                    }
                }
            }
            if (driftValidation && driftValidation.isValid === false) {
                if (unmatchedChainOrders.length > 0) {
                    return {
                        ...driftValidation,
                        structuralGridResyncRequired: true,
                        unmatchedChainOrders,
                        reason: `${driftValidation.reason}; ${unmatchedChainOrders.length} unmatched chain order(s) require structural grid resync`
                    };
                }
                return driftValidation;
            }
        }

        return persistenceValidation;
    }

    /**
     * Rebuild the tracked fund commitment from a fresh chain read (recovery
     * recalibration).
     *
     * Runs AFTER the structural sync when the fund-drift check still fails.
     * The sync re-matches orders but reconciliation short-circuits (pending
     * price corrections, committed-order guards, rejected updates) can leave
     * grid ACTIVE/PARTIAL sizes diverged from the chain's actual open-order
     * sizes — the tracked total then disagrees with chain truth and every
     * recovery attempt re-reports the same drift without repairing it.
     *
     * Conservative sweep, mirroring pass-1 semantics:
     * - Matched order (orderId present in the fresh read, same type):
     *   force slot size to the chain size; transition to PARTIAL when the
     *   chain shows a smaller remainder; virtualize when fully consumed.
     * - Absent order: leave untouched when recently committed/assigned
     *   (the chain read may lag a live broadcast — virtualizing then would
     *   strand live orders); otherwise treat as gone and virtualize.
     * - Free balances are NEVER derived here (total − grid would absorb
     *   third-party locked funds on shared accounts); they stay as fetched.
     *
     * Every mutation honors _applyOrderUpdate's result: a rejected update
     * (fatal validation) is counted, not recorded as repaired.
     *
     * @param {Object} mgr - Manager instance
     * @param {Array} openOrders - Fresh raw chain open orders (same read the sync used)
     * @returns {Promise<{attempted: number, resized: number, virtualized: number, rejected: number}>}
     */
    async _recalibrateTrackedFundsFromChain(mgr: OrderManagerLike, openOrders: ChainOrder[]) {
        const result = { attempted: 0, resized: 0, virtualized: 0, rejected: 0 };
        if (!mgr?.orders || !Array.isArray(openOrders)) return result;
        // An empty read is meaningful (all-filled account): the absent
        // branch's recent-commit/assign guards protect fresh orders while
        // stale slots get virtualized. Unknown ≠ absent, so unparseable
        // live orders are tracked separately and never virtualized.

        const malformedOrderIds = new Set<string>();
        const parsedChainOrders = new Map();
        for (const order of openOrders) {
            try {
                const parsed = parseChainOrder(order, mgr.assets);
                if (!parsed) {
                    if (order?.id != null) malformedOrderIds.add(String(order.id));
                    continue;
                }
                parsedChainOrders.set(order.id, parsed);
            } catch {
                if (order?.id != null) malformedOrderIds.add(String(order.id));
                continue;
            }
        }

        const applyUpdate = async (nextOrder: ManagedOrder, context: string): Promise<boolean> => {
            try {
                const applied = await mgr._applyOrderUpdate(nextOrder, context, { skipAccounting: true, fee: 0 });
                return applied !== false;
            } catch (err) {
                // _throwOnIllegalState mode throws instead of returning false —
                // one rejected slot must not abort the whole sweep.
                mgr.logger?.log?.(`[RECOVERY] Recalibration update rejected for ${nextOrder?.id}: ${getErrorMessage(err)}`, 'warn');
                return false;
            }
        };

        const sweep = async () => {
            for (const gridOrder of Array.from(mgr.orders.values())) {
                if (!gridOrder?.orderId) continue;
                if (gridOrder.state !== ORDER_STATES.ACTIVE && gridOrder.state !== ORDER_STATES.PARTIAL) continue;
                const chainOrder = parsedChainOrders.get(gridOrder.orderId);

                if (chainOrder) {
                    if (chainOrder.type !== gridOrder.type) continue; // type mismatches belong to the corrections path
                    const precision = chainOrder.type === ORDER_TYPES.SELL ? mgr.assets.assetA.precision : mgr.assets.assetB.precision;
                    let gridInt: number;
                    let chainInt: number;
                    try {
                        gridInt = floatToBlockchainInt(gridOrder.size, precision);
                        chainInt = floatToBlockchainInt(chainOrder.size, precision);
                    } catch { continue; }
                    if (gridInt === chainInt) continue;
                    result.attempted++;
                    if (chainInt <= 0) {
                        const spreadOrder = convertToSpreadPlaceholder(gridOrder);
                        if (await applyUpdate(spreadOrder, 'recovery-fund-recalibration')) result.virtualized++;
                        else result.rejected++;
                        continue;
                    }
                    let updated: Partial<ManagedOrder> | null = null;
                    try { updated = await applyChainSizeToGridOrder(mgr, gridOrder, chainOrder.size); } catch { updated = null; }
                    const next: ManagedOrder = { ...gridOrder, ...(updated || {}) };
                    if (chainInt < gridInt) next.state = ORDER_STATES.PARTIAL;
                    if (await applyUpdate(next, 'recovery-fund-recalibration')) result.resized++;
                    else result.rejected++;
                } else {
                    // Absent from the fresh read — same lag guards as pass 1's
                    // committed-order escape hatches.
                    //
                    // Unknown ≠ absent: an order that failed to parse is live
                    // but unreadable — never virtualize it on that basis.
                    if (gridOrder.orderId != null && malformedOrderIds.has(String(gridOrder.orderId))) {
                        mgr.logger?.log?.(`[RECOVERY] Skipping recalibration for ${gridOrder.id}: live order ${gridOrder.orderId} is unparseable (unknown, not absent)`, 'debug');
                        continue;
                    }
                    // Single in-flight guard (modules/order/lifecycle.ts).
                    // This site used to OR together `_committedOrderIds` and
                    // `_orderIdAssignedAt` while the startup reconcile OR'd
                    // neither-or-one; same order, different answer. Read through the
                    // SLOT so the persisted create-uncertain marker participates.
                    if (readSlotLifecycle(mgr, gridOrder).isInFlight()) continue;
                    result.attempted++;
                    const spreadOrder = convertToSpreadPlaceholder(gridOrder);
                    if (await applyUpdate(spreadOrder, 'recovery-fund-recalibration')) result.virtualized++;
                    else result.rejected++;
                }
            }
        };

        try {
            if (mgr._gridLock?.acquire) await mgr._gridLock.acquire(sweep);
            else await sweep();
        } catch (err) {
            mgr.logger?.log?.(`[RECOVERY] Fund recalibration sweep failed: ${getErrorMessage(err)}`, 'warn');
        }
        return result;
    }

      /**
       * Guarded "trust-chain" free-balance seeding for a persistent one-sided
       * fund drift (recovery heal path).
       *
       * When state recovery keeps failing because the tracked FREE balance on
       * one side is consistently short of (or above) the chain total — the
       * accounting residue of a fill/broadcast chaos window — this seeds the
       * tracked free balance from the freshly fetched chain total minus the
       * reconciled committed grid sizes. The committed-side recalibration
       * cannot repair this by design: free balances are never derived from
       * chain (shared-account safety), so healing is opt-in and guarded.
       *
       * Returns null (no heal) unless ALL hold:
       *   - FUND_INVARIANT_HEAL_ON_RECOVERY_FAIL enabled in gridLimits
       *   - the drift is one-sided (only BUY or only SELL violated)
       *   - the same side+direction was observed on at least
       *     FUND_INVARIANT_HEAL_MIN_PERSISTENT_CHECKS consecutive checks
       *   - the account is not shared by other registered bots, unless
       *     FUND_INVARIANT_HEAL_ALLOW_SHARED is also enabled
       *
       * @param {Object} mgr - Manager instance
       * @param {Object} driftValidation - Result of checkFundDriftAfterFills()
       * @returns {Promise<{side: string, seededFree: number, committed: number, chainTotal: number}|null>}
       */
    async _tryTrustChainFreeHeal(mgr: OrderManagerLike, driftValidation: FundDriftCheck) {
          const limits = mgr.config?.gridLimits || GRID_LIMITS;
          if (limits.FUND_INVARIANT_HEAL_ON_RECOVERY_FAIL !== true) return null;
          if (!mgr.accountTotals || !mgr.funds?.committed?.chain) return null;
          if (!driftValidation || typeof driftValidation !== 'object') return null;

          const driftBuy = toFiniteNumber(driftValidation.driftBuy);
          const allowedBuy = toFiniteNumber(driftValidation.allowedDriftBuy);
          const driftSell = toFiniteNumber(driftValidation.driftSell);
          const allowedSell = toFiniteNumber(driftValidation.allowedDriftSell);
          const buyBad = Number.isFinite(driftBuy) && Number.isFinite(allowedBuy) && driftBuy > allowedBuy;
          const sellBad = Number.isFinite(driftSell) && Number.isFinite(allowedSell) && driftSell > allowedSell;
          if (buyBad === sellBad) return null; // both or none — not one-sided

          const side = sellBad ? 'sell' : 'buy';
          const ledger = mgr._fundDriftLedger;
          if (!ledger || ledger.side !== side) return null;
          const minChecks = Math.max(1, Number(limits.FUND_INVARIANT_HEAL_MIN_PERSISTENT_CHECKS) || 2);
          if (ledger.count < minChecks) return null;
          // Wall-clock persistence gate: two quick recalculateFunds calls
          // within one busy fill cycle must not satisfy the persistence
          // requirement on their own.
          const minPersistMs = Math.max(0, Number(limits.FUND_INVARIANT_HEAL_MIN_PERSIST_MS) || 0);
          if (minPersistMs > 0 && Number.isFinite(ledger.firstAt) && Number.isFinite(ledger.lastAt)
              && (ledger.lastAt - ledger.firstAt) < minPersistMs) {
              return null;
          }

          // Shared-account guard: free = chainTotal − committed would absorb
          // other bots' committed funds as this bot's free. The registry is
          // keyed by preferredAccount (a name), so resolveAccountRef() (which
          // prefers accountId) must NOT be used here.
          const registryKey = registryAccountKey(mgr);
          try {
              const accountRef = registryKey;
              if (accountRef) {
                  if (fundRegistry.isSharedAccount(accountRef) && limits.FUND_INVARIANT_HEAL_ALLOW_SHARED !== true) {
                      mgr.logger?.log?.(
                          `[RECOVERY] Trust-chain heal refused: shared account ${accountRef}; ` +
                          `enable FUND_INVARIANT_HEAL_ALLOW_SHARED to override`,
                          'warn'
                      );
                      return null;
                  }
              }
          } catch (err) {
              mgr.logger?.log?.(`[RECOVERY] Trust-chain heal shared-account check skipped: ${getErrorMessage(err)}`, 'warn');
          }

          const share = botFundShare(mgr, side);
          const accountChainTotal = toFiniteNumber(side === 'sell' ? mgr.accountTotals.sell : mgr.accountTotals.buy);
          const chainTotal = accountChainTotal * share;
          const committed = toFiniteNumber(side === 'sell' ? mgr.funds.committed.chain.sell : mgr.funds.committed.chain.buy);
          if (!Number.isFinite(chainTotal) || chainTotal < 0 || !Number.isFinite(committed) || committed < 0) return null;

          // Direction re-validation: the ledger snapshot may predate the
          // recovery-time drift read (checkFundDriftAfterFills); only heal
          // when the CURRENT mismatch still points the same way.
          const expected = toFiniteNumber(side === 'sell' ? mgr.accountTotals.sellFree : mgr.accountTotals.buyFree) * share + committed;
          const currentDirection = chainTotal > expected ? 'tracked-low' : 'tracked-high';
          if (ledger.direction && currentDirection !== ledger.direction) {
              mgr.logger?.log?.(
                  `[RECOVERY] Trust-chain heal refused: drift direction flipped (ledger=${ledger.direction}, now=${currentDirection})`,
                  'warn'
              );
              return null;
          }
          // The invariant scales the ACCOUNT-WIDE free balance by `share`
          // before comparing with this bot's committed orders. A shared heal
          // must therefore seed free = accountTotal - committed / share,
          // otherwise the next invariant check scales it a second time and
          // re-reports drift (tracked-low by exactly committed × (1 - share)).
          const committedAtAccountScale = share > 0 ? committed / share : committed;
          if (committedAtAccountScale > accountChainTotal) {
              mgr.logger?.log?.(
                  `[RECOVERY] Trust-chain heal refused: committed (${committed}) exceeds chain total (${accountChainTotal}) — awaiting manual intervention`,
                  'error'
              );
              return null;
          }

          const seededFree = Math.max(0, accountChainTotal - committedAtAccountScale);
          if (side === 'sell') mgr.accountTotals.sellFree = seededFree;
          else mgr.accountTotals.buyFree = seededFree;

          // Heal runs once per episode: a re-offending drift must re-establish
          // persistence (minChecks checks) from scratch.
          mgr._fundDriftLedger = null;
          return { side, seededFree, committed, chainTotal };
      }

      /**
       * Attempt immediate recovery from fund invariant violations.
       * Runs once per cycle - subsequent violations in same cycle are skipped.
       *
       * @param {Object} mgr - Manager instance
       * @param {string} violationType - Description of the violation for logging
       * @returns {Promise<boolean>} - True if recovery succeeded, false otherwise
       */
    async _attemptFundRecovery(mgr: OrderManagerLike, violationType: string) {
          if (!mgr._recoveryState || typeof mgr._recoveryState !== 'object') {
              mgr._recoveryState = { attemptCount: 0, lastAttemptAt: 0, inFlight: false, lastFailureAt: 0, structuralResyncRequested: false };
          }

          const pt = (mgr.config?.pipelineTiming ?? PIPELINE_TIMING) as Record<string, unknown>;
          const state = mgr._recoveryState as { phase?: string; attemptCount: number; lastAttemptAt: number; inFlight: boolean; lastFailureAt: number; structuralResyncRequested: boolean };
          const now = Date.now();
          const retryIntervalMs = Math.max(0, toFiniteNumber(pt.RECOVERY_RETRY_INTERVAL_MS));
          const maxAttemptsRaw = Number(pt.MAX_RECOVERY_ATTEMPTS);
          const hasAttemptLimit = Number.isFinite(maxAttemptsRaw) && maxAttemptsRaw > 0;

          if (state.inFlight) {
              mgr.logger?.log?.('[RECOVERY] Skipping recovery: attempt already in flight', 'debug');
              return false;
          }

          // Decay: if enough time has passed since the last failure, treat this
          // as a fresh violation cycle to prevent stale counts from a previous
          // cycle permanently exhausting the attempt budget.
          const decayMs = retryIntervalMs > 0 ? retryIntervalMs * 3 : toFiniteNumber(pt.RECOVERY_DECAY_FALLBACK_MS ?? PIPELINE_TIMING.RECOVERY_DECAY_FALLBACK_MS);
          if (state.attemptCount > 0 && state.lastFailureAt > 0 && (now - state.lastFailureAt) > decayMs) {
              // Log at 'info' level so operators can monitor for repeated decay patterns
              // which may indicate a persistent issue that self-corrects just long enough
              // to trigger decay, then recurs. Pattern: repeated "decayed" messages.
              mgr.logger?.log?.(
                  `[RECOVERY] Attempt count decayed (${state.attemptCount} -> 0) after ${Math.round((now - state.lastFailureAt) / TIMING.MILLISECONDS_PER_SECOND)}s idle`,
                  'info'
              );
              state.attemptCount = 0;
              state.lastFailureAt = 0;
          }

          // A persistent gap paired with account-wide chain orders that are
          // not in this bot's grid (a paused sibling's live orders, or own
          // deferred orders) cannot be repaired by more recovery attempts.
          // The drift is still detected and logged on every check; only the
          // terminal CREATE freeze is suppressed so the bot can keep working.
          // We do NOT widen the shared-account check here: a solo bot with a
          // stalled own order must still get the equality drift check.
          const unexplainedGap = Array.isArray(mgr?._lastUnmatchedChainOrders)
              && mgr._lastUnmatchedChainOrders.length > 0;
          if (hasAttemptLimit && state.attemptCount >= maxAttemptsRaw) {
              if (unexplainedGap) {
                  // Keep the recovery loop alive — a fresh chain read may still
                  // heal a real drift even though some account orders remain
                  // unmatched. Only the terminal freeze is suppressed.
                  this._logThrottled(
                      'recovery-unexplained-gap',
                      '[RECOVERY] Drift persists alongside unmatched account orders; no CREATE freeze',
                      'warn'
                  );
                  state.attemptCount = Math.max(0, maxAttemptsRaw - 1);
                  state.lastFailureAt = now;
              } else {
              this._logThrottled(
                  'recovery-max-attempts',
                  `[RECOVERY] Max attempts reached (${state.attemptCount}/${maxAttemptsRaw}). ` +
                  `Entering idle-only mode — no new orders will be placed until a genuinely new fill is credited ` +
                  `or the periodic blockchain fetch resets the episode.`,
                  'warn'
              );
              // Gap 5: Set exhausted mode to block further CREATEs until the next
              // fill or blockchain fetch resets the recovery state. This prevents the
              // bot from spinning unproductively and generating more orphan orders.
              if (mgr && !mgr._recoveryExhaustedAt) {
                  mgr._recoveryExhaustedAt = Date.now();
                  // Throttled like the WARN above it: a fill can re-arm the
                  // gate and re-exhaust it inside one cycle during sustained
                  // drift, so an unthrottled ERROR would fire on every fill.
                  this._logThrottled(
                      'recovery-exhausted',
                      '[RECOVERY-EXHAUSTED] Recovery attempts exhausted. Bot will stop placing new orders ' +
                      'until a genuinely new fill is credited or the periodic blockchain fetch runs. ' +
                      'Existing orders remain active and will continue to be monitored. ' +
                      'Manual intervention may be required if this state persists.',
                      'error'
                  );
              }
                  return false;
              }
          }

          if (state.attemptCount > 0 && retryIntervalMs > 0) {
              const elapsed = now - state.lastAttemptAt;
              if (elapsed < retryIntervalMs) {
                  mgr.logger?.log?.(
                      `[RECOVERY] Cooldown active (${elapsed}ms/${retryIntervalMs}ms). Skipping retry.`,
                      'debug'
                  );
                  return false;
              }
          }

          state.inFlight = true;
          state.attemptCount += 1;
          state.lastAttemptAt = now;
          mgr._recoveryAttempted = true;
          mgr.logger?.log?.(
              `[RECOVERY] ${violationType} - attempting state recovery (attempt ${state.attemptCount}${hasAttemptLimit ? `/${maxAttemptsRaw}` : ''})...`,
              'warn'
          );

          try {
              const validation = await this._performStateRecovery(mgr);

              if (validation?.deferred) {
                  // Ambiguous (empty/truncated) chain read: the recovery was
                  // DEFERRED, not failed. Roll back the attempt increment so an
                  // ambiguous snapshot can never burn the attempt budget toward
                  // MAX_RECOVERY_ATTEMPTS (which blocks all CREATEs until the
                  // next fill/sync cycle), and skip the structural resync — a
                  // full grid reset driven by an ambiguous read would
                  // virtualize live slots via pass-1 phantom cleanup.
                  state.attemptCount = Math.max(0, state.attemptCount - 1);
                  state.lastFailureAt = 0;
                  mgr.logger?.log?.(
                      `[RECOVERY] State recovery deferred (${validation.reason}); attempt not counted`,
                      'warn'
                  );
                  return false;
              }

              if (validation.isValid) {
                  state.structuralResyncRequested = false;
                  // A recovery that actually re-validated the fund invariant
                  // closes the episode. isValid alone is not enough: a manager
                  // without checkFundDriftAfterFills, or a "Skipped: ..." drift
                  // result, validates persistence only. Keeping the counter
                  // there preserves the fail-closed max-attempt gate for a
                  // "successful" but ineffective recovery. Conversely, counting
                  // genuine successes made MAX_RECOVERY_ATTEMPTS a lifetime
                  // budget (live: successes consumed attempts 4/5 and the next
                  // drift blocked every CREATE until a destructive reload).
                  // Consequence: a drift that recurs but keeps validating clean
                  // is no longer bounded by MAX_RECOVERY_ATTEMPTS, and the zero
                  // count also opens the RECOVERY_RETRY_INTERVAL_MS cooldown
                  // gate — each clean validation is fresh evidence that closes
                  // the episode. `_recoveryAttempted` is legacy cycle
                  // bookkeeping retained for callers; it does not gate recovery.
                  let fundsValidated = false;
                  let driftReason = '';
                  try {
                      if (typeof mgr.checkFundDriftAfterFills === 'function') {
                          const drift = mgr.checkFundDriftAfterFills() as { isValid?: unknown; reason?: unknown } | null | undefined;
                          driftReason = String(drift?.reason ?? '');
                          fundsValidated = drift?.isValid === true && !driftReason.startsWith('Skipped:');
                      }
                  } catch {
                      fundsValidated = false;
                  }
                  if (fundsValidated) {
                      // Only a proven clean fund state clears the drift ledger:
                      // it is the persistence evidence the trust-chain heal uses
                      // (§9.13/F2: a partial/healed-by-ignore result is not a heal).
                      mgr._fundDriftLedger = null;
                      mgr._bootstrapFundDrift = null;
                      state.attemptCount = 0;
                      state.lastFailureAt = 0;
                      mgr.logger?.log?.('[RECOVERY] State recovery succeeded', 'info');
                  } else {
                      mgr.logger?.log?.(
                          `[RECOVERY] State recovery completed without fund-drift proof (${driftReason || 'drift check unavailable'}); ` +
                          `keeping the episode open until a clean validation is observed`, 'warn'
                      );
                  }
                  return true;
              }

              state.lastFailureAt = Date.now();
              if (validation.structuralGridResyncRequired && typeof mgr.requestStructuralGridResync === 'function') {
                  const requestStructuralGridResync = mgr.requestStructuralGridResync;
                  const unmatchedCount = Array.isArray(validation.unmatchedChainOrders)
                      ? validation.unmatchedChainOrders.length
                      : 0;
                  if (!state.structuralResyncRequested) {
                      state.structuralResyncRequested = true;
                      mgr.logger?.log?.(
                          `[RECOVERY] Structural drift detected (${unmatchedCount} unmatched chain order(s)); scheduling full grid resync.`,
                          'warn'
                      );
                      Promise.resolve()
                          .then(async () => {
                              const scheduleResult = await requestStructuralGridResync('fund invariant structural drift', {
                                  unmatchedChainOrders: validation.unmatchedChainOrders || [],
                                  source: 'fund-invariant-recovery'
                              });
                              if (scheduleResult?.requeued) {
                                  // Coalesced into a bounded follow-up: the work
                                  // WILL run, so keep the latch set (the run's
                                  // finally clears it) instead of re-arming a
                                  // duplicate request on the next failure cycle.
                                  mgr.logger?.log?.(
                                      `[RECOVERY] Structural grid resync coalesced into a follow-up: ${scheduleResult.reason || 'busy'}`,
                                      'warn'
                                  );
                              } else if (scheduleResult?.skipped) {
                                  state.structuralResyncRequested = false;
                                  mgr.logger?.log?.(
                                      `[RECOVERY] Structural grid resync not scheduled: ${scheduleResult.reason || 'request skipped'}`,
                                      'warn'
                                  );
                              }
                          })
                          .catch((err) => {
                              state.structuralResyncRequested = false;
                              mgr.logger?.log?.(`[RECOVERY] Structural grid resync scheduling failed: ${getErrorMessage(err)}`, 'error');
                          });
                  } else {
                      this._logThrottled(
                          'structural-resync-already-requested',
                          '[RECOVERY] Structural grid resync already scheduled; suppressing duplicate request.',
                          'warn'
                      );
                  }
              }
              const level = String(validation.reason).includes('missing account context') ? 'warn' : 'error';
              mgr.logger?.log?.(`[RECOVERY] State recovery failed: ${String(validation.reason)}`, level);
              return false;
          } catch (err) {
              state.lastFailureAt = Date.now();
              mgr.logger?.log?.(`[RECOVERY] State recovery error: ${getErrorMessage(err)}`, 'error');
              return false;
          } finally {
              state.inFlight = false;
              mgr._recoveryAttempted = false;
          }
      }

      /**
       * Reset the recovery attempt flag.
       * Called at the start of each fill processing cycle to allow fresh recovery attempts.
       * @returns {void}
       */
        resetRecoveryState() {
             if (!this.manager) return;
             this.manager._recoveryAttempted = false;
             this.manager._recoveryState = {
                 attemptCount: 0,
                 lastAttemptAt: 0,
                 inFlight: false,
                 lastFailureAt: 0,
                 structuralResyncRequested: false
             };
             // Gap 5: Clear exhausted flag so the bot can attempt new CREATEs
             // on the next fill or periodic sync cycle.
             this.manager._recoveryExhaustedAt = null;
             // A fresh recovery cycle has no drift history; the trust-chain
             // heal (FUND_INVARIANT_HEAL_ON_RECOVERY_FAIL) must re-establish
             // persistence from scratch instead of inheriting stale geometry.
             this.manager._fundDriftLedger = null;
         }

      /**
       * Close a recovery episode when a NEW fill is actually credited.
       *
       * The exhausted gate used to clear only in the 240-minute periodic fetch
       * (the docs promised "the next fill", but no fill-path caller existed), so
       * one fund-drift exhaustion could block every CREATE for ~40 minutes while
       * fills kept arriving — and the only escape was a destructive snapshot
       * reload. `processFillAccounting()` calls this only on its `return true`
       * path, which the dedupe check + synchronous claim guarantee is a newly
       * credited fill key; replays (which return false) cannot re-arm it.
       *
       * The whole episode is reset, not just the timestamp: leaving
       * `attemptCount === MAX` would make the next invariant check re-enter the
       * max-attempt branch immediately and re-block (flapping).
       *
       * @param {string} fillKey - The newly credited fill key (log provenance)
       * @returns {void}
       */
      rearmRecoveryAfterNewFill(fillKey: string) {
          const mgr = this.manager;
          if (!mgr || !mgr._recoveryExhaustedAt) return;
          this.resetRecoveryState();
          mgr.logger?.log?.(
              `[RECOVERY-EXHAUSTED] Cleared by newly credited fill ${fillKey}; recovery re-armed for a fresh episode`,
              'info'
          );
      }

      /**
       * Single owner of the "recovery is exhausted" answer for the COW CREATE
       * gate. No other module should interpret `_recoveryExhaustedAt` directly.
       *
       * @returns {boolean} true while new CREATEs must be withheld
       */
      isRecoveryExhausted() {
          return Boolean(this.manager?._recoveryExhaustedAt);
      }

    /**
     * Check if sufficient funds exist AND atomically deduct (FREE portion only).
     * PRIVATE: Must be called while holding _fundLock.
     * @param {string} orderType - ORDER_TYPES.BUY or ORDER_TYPES.SELL
     * @param {number} size - Amount to deduct from chainFree
     * @param {string} [operation='move'] - Label for logging
     * @returns {Promise<{ok: boolean, reason?: string}>} {ok: true} on success, {ok: false, reason} on failure
     */
    async tryDeductFromChainFree(orderType: string | null | undefined, size: number, operation: string = 'move') {
         const mgr = this.manager;
         const isBuy = orderType === ORDER_TYPES.BUY;
         const key = isBuy ? 'buyFree' : 'sellFree';

          if (!mgr.accountTotals || mgr.accountTotals[key] === undefined) {
              return { ok: false, reason: 'undefined' };
          }

          // Stale-fetch guard: if accountTotals was fetched too long ago, refuse
          // optimistic deduction and force the caller to re-fetch. This prevents
          // optimistic balance drift from diverging too far from chain reality
          // between periodic blockchain fetches.
          const MAX_ACCOUNT_TOTALS_AGE_MS = require('../constants').TIMING.MAX_ACCOUNT_TOTALS_AGE_MS;
          const lastFetched = mgr.accountTotals._lastFetchedAt || 0;
          if (Date.now() - lastFetched > MAX_ACCOUNT_TOTALS_AGE_MS) {
              mgr.logger.log(
                  `[chainFree] ${orderType} ${operation}: STALE accountTotals (age=${Date.now() - lastFetched}ms > ${MAX_ACCOUNT_TOTALS_AGE_MS}ms). ` +
                  `Skipping optimistic deduction; caller should re-fetch.`,
                  'warn'
              );
              return { ok: false, reason: 'stale' };
          }

          const current = toFiniteNumber(mgr.accountTotals[key]);
         if (current < size) {
             mgr.logger.log(`[chainFree] ${orderType} ${operation}: INSUFFICIENT FUNDS (have ${Format.formatAmount8(current)}, need ${Format.formatAmount8(size)})`, 'warn');
             return { ok: false, reason: 'insufficient' };
         }

         const oldValue = mgr.accountTotals[key];
         mgr.accountTotals[key] = Math.max(0, current - size);

         if (mgr.logger && mgr.logger.level === 'debug') {
             mgr.logger.log(`[ACCOUNTING] ${key} -${Format.formatAmount8(size)} (${operation}) -> ${Format.formatAmount8(toFiniteNumber(mgr.accountTotals[key]))} (was ${Format.formatAmount8(toFiniteNumber(oldValue))})`, 'debug');
         }
         return { ok: true };
    }

    /**
     * Add an amount back to the optimistic chainFree balance (FREE portion only).
     * PRIVATE: Must be called while holding _fundLock.
     * @param {string} orderType - ORDER_TYPES.BUY or ORDER_TYPES.SELL
     * @param {number} size - Amount to add to chainFree
     * @param {string} [operation='release'] - Label for logging
     * @returns {Promise<boolean>} true if addition succeeded
     */
    async addToChainFree(orderType: string | null | undefined, size: number, operation: string = 'release') {
         const mgr = this.manager;
         const isBuy = orderType === ORDER_TYPES.BUY;
         const key = isBuy ? 'buyFree' : 'sellFree';

         if (!mgr.accountTotals || mgr.accountTotals[key] === undefined) return false;

         const oldFree = toFiniteNumber(mgr.accountTotals[key]);
         mgr.accountTotals[key] = oldFree + size;

         if (mgr.logger && mgr.logger.level === 'debug') {
             mgr.logger.log(`[ACCOUNTING] ${key} +${Format.formatAmount8(size)} (${operation}) -> ${Format.formatAmount8(toFiniteNumber(mgr.accountTotals[key]))} (was ${Format.formatAmount8(oldFree)})`, 'debug');
          }
          return true;
    }

    /**
     * PRIVATE: Must be called while holding _fundLock.
     * Body of adjustTotalBalance; takes the lock externally for clean
     * nesting in callers that already hold the lock.
     */
    _adjustTotalBalanceLocked(orderType: string | null | undefined, delta: number, operation: string) {
        const mgr = this.manager;
        const isBuy = (orderType === ORDER_TYPES.BUY);
        const freeKey = isBuy ? 'buyFree' : 'sellFree';
        const totalKey = isBuy ? 'buy' : 'sell';

        if (!mgr.accountTotals) return;

        const oldFree = toFiniteNumber(mgr.accountTotals[freeKey]);
        // IMPORTANT: No clamping to 0 here. Allowing temporary negative Free balance
        // ensures the invariant Total = Free + Committed remains stable during
        // the short race between Fill detection and Order state update.
        mgr.accountTotals[freeKey] = oldFree + delta;

        if (mgr.accountTotals[totalKey] !== undefined && mgr.accountTotals[totalKey] !== null) {
            const oldTotal = toFiniteNumber(mgr.accountTotals[totalKey]);
            mgr.accountTotals[totalKey] = Math.max(0, oldTotal + delta);
        }

        if (mgr.logger && mgr.logger.level === 'debug') {
            mgr.logger.log(`[ACCOUNTING] ${totalKey} ${delta >= 0 ? '+' : ''}${Format.formatAmount8(delta)} (${operation}) -> Total: ${Format.formatAmount8(toFiniteNumber(mgr.accountTotals[totalKey]))}, Free: ${Format.formatAmount8(toFiniteNumber(mgr.accountTotals[freeKey]))}`, 'debug');
        }
    }

    /**
     * PUBLIC API: Acquires _fundLock.
     * Adjust both total and free balances (for fills, fees, deposits).
     * @returns {Promise<void>}
     */
    async adjustTotalBalance(orderType: string | null | undefined, delta: number, operation: string, alreadyHeld: boolean = false) {
        if (alreadyHeld || !this.manager._fundLock?.acquire) {
            // Caller already owns _fundLock (a list application). Re-acquiring
            // here deadlocks in the no-AsyncLocalStorage path after the first
            // await, and is identical to the direct locked write below.
            this._adjustTotalBalanceLocked(orderType, delta, operation);
            return;
        }
        await this.manager._fundLock.acquire(async () => {
            this._adjustTotalBalanceLocked(orderType, delta, operation);
        });
    }

    /**
     * Normalize side hint to standard ORDER_TYPES constant.
     * @param {string|null} sideHint - Side hint ('buy', 'sell', ORDER_TYPES.BUY, ORDER_TYPES.SELL, or null)
     * @returns {string|null} Normalized side or null if unrecognised
     */
    _normalizeSideHint(sideHint: string | null | undefined) {
        if (sideHint === ORDER_TYPES.BUY || sideHint === 'buy') return ORDER_TYPES.BUY;
        if (sideHint === ORDER_TYPES.SELL || sideHint === 'sell') return ORDER_TYPES.SELL;
        return null;
    }

    /**
     * Resolve the effective order side from multiple sources of truth.
     * @param {Object|null} order - Order object carrying optional side hints
     * @param {Object|null} [fallbackOrder] - Fallback order object
     * @param {string|null} [explicitSideHint] - Explicit side override
     * @returns {string|null} Resolved side (ORDER_TYPES.BUY, ORDER_TYPES.SELL) or null
     */
    _resolveOrderSide(order: Partial<ManagedOrder> | null | undefined, fallbackOrder: Partial<ManagedOrder> | null = null, explicitSideHint: string | null = null) {
        const fromHint = this._normalizeSideHint(explicitSideHint);
        if (fromHint) return fromHint;

        // Prefer explicit order type over carried metadata.
        // committedSide/sideHint can be stale during boundary flips, but type is the
        // authoritative current side for BUY/SELL commitments.
        const fromOrderType = this._normalizeSideHint(order?.type);
        if (fromOrderType) return fromOrderType;

        const fromFallbackType = this._normalizeSideHint(fallbackOrder?.type);
        if (fromFallbackType) return fromFallbackType;

        const candidates = [
            order?.sideHint,
            order?.committedSide,
            fallbackOrder?.sideHint,
            fallbackOrder?.committedSide
        ];

        for (const candidate of candidates) {
            const normalized = this._normalizeSideHint(candidate);
            if (normalized) return normalized;
        }

        return null;
    }

    /**
     * Update optimistic balance during transitions.
     * @param {Object} oldOrder - Previous order state
     * @param {Object} newOrder - New order state
     * @param {string} context - Context for logging/tracking
     * @param {number} fee - Blockchain fee to deduct
     * @param {boolean} skipAssetAccounting - If true, skip capital commitment changes (asset amounts) but still process fees
     */
    async updateOptimisticFreeBalance(oldOrder: Partial<ManagedOrder> | null | undefined, newOrder: Partial<ManagedOrder>, context: string, fee: number = 0, skipAssetAccounting: boolean = false) {
        const mgr = this.manager;
        if (!oldOrder || !newOrder) return;

        // If this transition will LOCK capital, ensure a fresh accountTotals snapshot
        // BEFORE acquiring _fundLock. The refresh is a live chain RPC (30s timeout,
        // 3 retries, then node failover) — running it while holding _fundLock would
        // stall every other fund-critical waiter (deductBtsFees, setAccountTotals,
        // persistGrid) and, past the 30s acquire timeout, force them to throw instead
        // of deferring. Only the plain mutation runs under the lock.
        let preLockRefreshFailed = false;
        if (!skipAssetAccounting) {
            const oldIsActive = (oldOrder.state === ORDER_STATES.ACTIVE || oldOrder.state === ORDER_STATES.PARTIAL);
            const newIsActive = (newOrder.state === ORDER_STATES.ACTIVE || newOrder.state === ORDER_STATES.PARTIAL);
            const willLock = (newIsActive ? toFiniteNumber(newOrder.size) : 0) - (oldIsActive ? toFiniteNumber(oldOrder.size) : 0) > 0;
            if (willLock) {
                try {
                    const pre = await mgr.refreshAccountTotalsIfStale();
                    preLockRefreshFailed = !pre.ok;
                } catch (err) {
                    preLockRefreshFailed = true;
                    mgr.logger?.log?.(`[ACCOUNTING] pre-lock accountTotals refresh error: ${getErrorMessage(err)}`, 'warn');
                }
            }
        }

        return await mgr._fundLock.acquire(async () => {
            // Ensure a copy: _resolveBtsFeeLifecycle mutates btsFeeState on
            // newOrder (line 230), but the caller may pass a frozen master-grid order.
            if (Object.isFrozen(newOrder)) {
                newOrder = { ...newOrder };
            }

            if (!skipAssetAccounting) {
                const oldIsActive = (oldOrder.state === ORDER_STATES.ACTIVE || oldOrder.state === ORDER_STATES.PARTIAL);
                const newIsActive = (newOrder.state === ORDER_STATES.ACTIVE || newOrder.state === ORDER_STATES.PARTIAL);
                const oldSize = toFiniteNumber(oldOrder.size);
                const newSize = toFiniteNumber(newOrder.size);

                // 1. Handle Capital Commitment (Moves between FREE and LOCKED)
                // For COMMITMENT: Use GRID state (isActive), not blockchain ID
                const oldGridCommitted = oldIsActive ? oldSize : 0;
                const newGridCommitted = newIsActive ? newSize : 0;
                const commitmentDelta = newGridCommitted - oldGridCommitted;
                const newSideType = this._resolveOrderSide(newOrder, oldOrder);
                const oldSideType = this._resolveOrderSide(oldOrder, newOrder);
                const sideForPrecision = newSideType || oldSideType;

                if (mgr.logger && mgr.logger.level === 'debug') {
                    // Debug-formatter guard: formatSizeByOrderType throws on an
                    // unresolvable side (precision undefined). A debug line must
                    // never crash the accounting flow — fall back to raw numbers.
                    const sideIsResolvable = sideForPrecision === ORDER_TYPES.BUY || sideForPrecision === ORDER_TYPES.SELL;
                    const fmtSize = (value: number) => sideIsResolvable
                        ? Format.formatSizeByOrderType(value, sideForPrecision, mgr.assets)
                        : toFiniteNumber(value);
                    mgr.logger.log(
                        `[ACCOUNTING] updateOptimisticFreeBalance: id=${newOrder.id}, type=${newOrder.type}, ` +
                        `state=${oldOrder.state}->${newOrder.state}, ` +
                        `size=${fmtSize(oldSize)}->${fmtSize(newSize)}, ` +
                        `delta=${fmtSize(commitmentDelta)}, context=${context}`,
                        'debug'
                    );
                }

                if (commitmentDelta > 0) {
                    // Lock capital: move from Free to Committed
                    const commitmentSide = newSideType || newOrder.type;
                    let result = await this.tryDeductFromChainFree(commitmentSide, commitmentDelta, `${context}`);

                    // Fix staleness in the first place: a stale snapshot refused
                    // the lock. When the pre-lock refresh was skipped (not needed)
                    // or is in flight and this deduction still races a fresh window,
                    // refresh accountTotals from chain and retry once. But if the
                    // pre-lock refresh already FAILED, the chain is unhealthy — do
                    // NOT re-run the 30s/3-retry/node-failover RPC while holding
                    // _fundLock (that would stall every other fund-critical waiter
                    // exactly like the regression this rework eliminated). Fall
                    // through to the failure/recovery path below instead.
                    if (!result.ok && result.reason === 'stale' && !preLockRefreshFailed) {
                        mgr.logger?.log?.(
                            `[ACCOUNTING] Stale accountTotals during ${context}; refreshing from chain before retrying optimistic lock.`,
                            'warn'
                        );
                        const refresh = await mgr.refreshAccountTotalsIfStale();
                        if (refresh.ok) {
                            result = await this.tryDeductFromChainFree(commitmentSide, commitmentDelta, `${context} (post-refresh retry)`);
                        } else if (mgr._rateLimitStaleTotalsWarn?.('refresh-failed') !== false) {
                            mgr.logger?.log?.(
                                `[ACCOUNTING] accountTotals refresh failed (${refresh.reason}); cannot retry optimistic lock of ${Format.formatAmount8(commitmentDelta)} for ${commitmentSide}.`,
                                'warn'
                            );
                        }
                    } else if (!result.ok && result.reason === 'stale' && preLockRefreshFailed) {
                        // The pre-lock refresh already failed (chain unhealthy) so we
                        // refuse to re-run the blocking RPC under _fundLock. Fall
                        // through to the stale failure/recovery path below; the batch
                        // stays accounted for and recovery is scheduled.
                        if (mgr._rateLimitStaleTotalsWarn?.('pre-lock-refresh-failed') !== false) {
                            mgr.logger?.log?.(
                                `[ACCOUNTING] Stale accountTotals during ${context}; pre-lock refresh failed, skipping in-lock refresh to avoid holding _fundLock across a blocking chain RPC.`,
                                'warn'
                            );
                        }
                    }

                    if (!result.ok) {
                        const failure = {
                            code: result.reason === 'stale' ? 'ACCOUNTING_STALE_ACCOUNT_TOTALS' : 'ACCOUNTING_COMMITMENT_FAILED',
                            side: commitmentSide,
                            amount: commitmentDelta,
                            context,
                            reason: result.reason,
                            at: Date.now()
                        };
                        mgr._lastAccountingFailure = failure;

                        if (result.reason === 'stale') {
                            if (mgr._rateLimitStaleTotalsWarn?.('skip-optimistic-lock') !== false) {
                                mgr.logger?.log?.(
                                    `[ACCOUNTING] Stale accountTotals: skipping optimistic lock of ${Format.formatAmount8(commitmentDelta)} for ${commitmentSide} during ${context}. Recovery scheduled.`,
                                    'warn'
                                );
                            }
                            // Schedule recovery but DON'T throw — staleness is transient.
                            // The batch already confirmed on-chain; aborting the commit
                            // would orphan a successful broadcast from the grid state.
                        } else {
                            mgr.logger?.log?.(
                                `[ACCOUNTING] CRITICAL: Failed to lock ${Format.formatAmount8(commitmentDelta)} for ${commitmentSide} during ${context}. Scheduling recovery.`,
                                'error'
                            );

                            if (mgr._throwOnIllegalState) {
                                const err = new Error(
                                    `CRITICAL ACCOUNTING STATE: failed to lock ${Format.formatAmount8(commitmentDelta)} ${commitmentSide} during ${context}`
                                );
                                (err as { code?: string }).code = 'ACCOUNTING_COMMITMENT_FAILED';
                                throw err;
                            }
                        }

                        // Promote recovery from fire-and-forget to a stored promise.
                        // Subsequent callers can await the in-flight recovery before
                        // attempting new deductions, reducing redundant recovery cycles.
                        if (!mgr._pendingRecovery) {
                            mgr._pendingRecovery = this._attemptFundRecovery(mgr, 'Optimistic commitment deduction failure')
                                .catch((err) => {
                                    mgr.logger?.log?.(`[RECOVERY] Immediate recovery scheduling failed: ${getErrorMessage(err)}`, 'error');
                                    mgr._recoveryState = { ...mgr._recoveryState, lastFailureAt: Date.now() };
                                })
                                .finally(() => {
                                    mgr._pendingRecovery = null;
                                });
                        } else {
                            mgr.logger?.log?.(
                                `[ACCOUNTING] Recovery already in-flight; waiting for existing recovery to complete before retry deduction of ${Format.formatAmount8(commitmentDelta)} for ${commitmentSide}`,
                                'warn'
                            );
                        }
                    }
                } else if (commitmentDelta < 0) {
                    // Release capital: move from Committed back to Free
                    const releaseSide = oldSideType || oldOrder.type;
                    await this.addToChainFree(releaseSide, Math.abs(commitmentDelta), `${context}`);
                }
            }

            // 2. Handle BTS blockchain fee lifecycle.
            // BitShares stores create/update fees as order.deferred_fee and later
            // refunds or charges that deferred fee on fill, update, or cancel.
            const btsOrderType = this._getBtsOrderType();
            if (btsOrderType) {
                const { balanceDelta } = this._resolveBtsFeeLifecycle(oldOrder, newOrder, context, fee);
                if (Math.abs(balanceDelta) > 0) {
                    // Caller already holds _fundLock, so use the locked body directly
                    // (adjustTotalBalance would re-acquire the re-entrant lock).
                    this._adjustTotalBalanceLocked(btsOrderType, balanceDelta, `${context}-fee`);
                }
            }
        });
    }

    /**
     * Deduct BTS fees using adjustTotalBalance.
     *
     * Strategy: Accumulate fees in btsFeesOwed, then settle when sufficient funds available.
     * - Fees are part of chainFree (not separate capital)
     * - Full fee amount must reduce chainFree
     * - Defers settlement if insufficient funds (will retry when funds become available)
     * @param {string|null} [requestedSide=null] - ORDER_TYPES.BUY or ORDER_TYPES.SELL to target a specific side
     * @returns {void}
     */
    async deductBtsFees(requestedSide: string | null = null) {
        const mgr = this.manager;

        // Early returns for no work needed (existence checks only — value reads
        // happen inside _fundLock below so overlapping calls cannot double-deduct)
        if (!mgr.funds || !mgr.accountTotals) return;

        const btsSide = getBtsSide(mgr.config?.assetA, mgr.config?.assetB);
        const normalizedRequestedSide = (requestedSide === 'buy' || requestedSide === 'sell') ? requestedSide : null;
        let side = btsSide || normalizedRequestedSide;

        if (normalizedRequestedSide && btsSide && normalizedRequestedSide !== btsSide) {
            mgr.logger?.log?.(
                `[BTS-FEE] Ignoring requested side '${normalizedRequestedSide}' (configured BTS side is '${btsSide}').`,
                'warn'
            );
            side = btsSide;
        }

        if (!side) return;

        let settled = false;

        // ATOMIC: read btsFeesOwed + sufficiency check + deduction + reset in one
        // lock. Two overlapping calls then serialize: the second sees fees=0 and
        // no-ops instead of double-deducting a stale amount.
        await mgr._fundLock.acquire(async () => {
            const fees = mgr.funds.btsFeesOwed;
            if (!fees || fees <= 0) return;

            const orderType = (side === 'buy') ? ORDER_TYPES.BUY : ORDER_TYPES.SELL;
            const freeKey = (side === 'buy') ? 'buyFree' : 'sellFree';
            const chainFree = mgr.accountTotals[freeKey] || 0;

            // SUFFICIENCY CHECK: Defer if insufficient funds
            if (chainFree < fees) {
                if (mgr.logger && mgr.logger.level === 'debug') {
                    mgr.logger.log(`[BTS-FEE] Deferring settlement: need ${Format.formatAmount8(fees)}, have ${Format.formatAmount8(chainFree)}`, 'debug');
                }
                return;
            }

            this._adjustTotalBalanceLocked(orderType, -fees, 'bts-fee-settlement');
            mgr.funds.btsFeesOwed = 0;
            settled = true;

            if (mgr.logger && mgr.logger.level === 'debug') {
                mgr.logger.log(`[BTS-FEE] Settled: ${Format.formatAmount8(fees)} BTS`, 'debug');
            }
        });

        // Recalculate funds only when something was actually settled — the
        // no-op calls (no fees owed, or deferred for insufficient funds) skip
        // the full grid iteration.
        if (settled) {
            await mgr.recalculateFunds();
        }
    }


    /**
     * Centralized fee deduction helper - prevents duplicate logic across codebase.
     * Returns net proceeds after market fees, or raw amount if asset is not recognized.
     * @param {string} assetSymbol - Asset symbol (e.g., 'BTS', 'XRP')
     * @param {number} rawAmount - Amount before fees
     * @param {boolean} isMaker - Whether this was a maker order (lower fee) vs taker (full fee)
     * @returns {number} Net proceeds after fees, or rawAmount if symbol not found
     * @private
     */
    _deductFeesFromProceeds(assetSymbol: string | null | undefined, rawAmount: number, isMaker: boolean) {
        if (!assetSymbol) return rawAmount;

        // BTS has no market fee. Deferred order-fee refunds are handled from
        // fill_order.order_id in processFillAccounting so they are not tied to
        // whether BTS was the received asset.
        if (assetSymbol === 'BTS') {
            return rawAmount;
        }

        // For other assets: apply normal fee calculation (market fee %)
        // Fail-safe: if fee cache is missing/stale, do not crash fill processing.
        try {
            const feeInfo = getAssetFees(assetSymbol, rawAmount, isMaker);
            const netProceeds = toFiniteNumber(feeInfo?.netProceeds, null);
            if (netProceeds === null) {
                throw new Error('netProceeds is not finite');
            }
            return netProceeds;
        } catch (err) {
            if (!warnedFillFeeSymbols.has(assetSymbol)) {
                warnedFillFeeSymbols.add(assetSymbol);
                this.manager?.logger?.log?.(
                    `[FILL-FEE] CRITICAL: Failed to compute fees for ${assetSymbol}: ${getErrorMessage(err)}. Using raw proceeds (${Format.formatAmount8(rawAmount)}) — fund tracking will over-credit by un-deducted fee.`,
                    'error'
                );
            }
            return rawAmount;
        }
    }

     /**
      * Process the fund impact of an order fill.
      * Atomically updates accountTotals to keep internal state in sync with blockchain.
      * CRITICAL: Called within fill processing lock context to prevent race conditions.
      * @param {Object} fillOp - Fill operation object from chain history
      * @param {string} [fillKey=null] - Deduplication key for processed fill store
      * @param {Object} [options={}] - Persistence mode options
      * @returns {Promise<boolean>} true if fill was successfully processed
      */
    async processFillAccounting(fillOp: FillOperation, fillKey: string | null = null, options: FillAccountingOptions = {}) {
         const mgr = this.manager;
         // Persistence is durable by default. Callers that process many fills under
         // the fill lock can opt into deferred persistence and close the window with
         // one explicit batch flush before leaving the processing cycle.
         const persistenceMode = resolveProcessedFillPersistenceMode(options);
         const pays = fillOp?.pays;
         const receives = fillOp?.receives;
         if (!pays || !receives) return false;

         // Default to maker (not taker) because:
         // 1. This bot primarily places orders (maker orders, not taker)
         // 2. Maker fees are CHEAPER: 10% of fee vs 100% for taker
         // 3. When is_maker is missing, it's safer to assume maker (the normal case)
         // 4. Makers get 90% refund on BTS fees, so we account for that
         if (fillOp.is_maker === undefined) {
             mgr?.logger?.log?.(
                 `[FILL-FEE] is_maker flag missing from fill data for order ${fillOp.order_id}; defaulting to maker — fee and BTS refund will be optimistic`,
                 'warn'
             );
         }
         const isMaker = fillOp.is_maker !== false;

        const assetAId = mgr.assets?.assetA?.id;
        const assetBId = mgr.assets?.assetB?.id;

        const assetAPrecision = mgr.assets?.assetA?.precision;
        const assetBPrecision = mgr.assets?.assetB?.precision;

         if (assetAPrecision === undefined || assetBPrecision === undefined) return false;

         // Idempotency with sync pass 1: an open-orders pass may already have
         // resized the slot from the same post-fill chain snapshot (and
         // released that commitment into free). The fill transition must not
         // shrink/release the same base units a second time (3.6604 -> 3.3046
         // -> 2.9488). The trade's pays/receives are still applied here — pass
         // 1 never books them. A limit-order fill always PAYS the order's base
         // asset (assetA for a SELL, assetB for a BUY); the order's `size` and
         // the pass-1 delta are in that same base unit. `receives` is the
         // quote side and must not be used for the marker.
         const filledBaseInt = Number(pays.amount);
         // The marker is consumed LATER, just before the adjustments are
         // applied: a duplicate fill key or a failed dedup-key persist must not
         // eat marker units a following split fill of the same order needs.
         let appliedInt = 0;

         // Derive all numeric effects before recording the fill key.
         // This keeps retries safe if a later computation unexpectedly fails.
         const balanceAdjustments: Array<{ orderType: string | null | undefined; delta: number; operation: string }> = [];
         const assetASymbol = mgr.config?.assetA;
         const assetBSymbol = mgr.config?.assetB;

         // NOTE: these two mappings are NOT a duplicate of resolveTradedSide.
         // That helper answers "which side did the fill TRADE?" from the paid
         // asset. `orderType` here names the BALANCE BUCKET being adjusted:
         // paying the base debits the SELL bucket while receiving the quote
         // credits the BUY bucket, and the mirror for the other orientation.
         // Collapsing them to one traded side would move fill proceeds onto the
         // wrong bucket (proven by the accounting/fee suites). Keep the two
         // independent bucket mappings.
         if (pays.asset_id === assetAId) {
             const amount = blockchainToFloat(pays.amount, assetAPrecision);
             balanceAdjustments.push({ orderType: ORDER_TYPES.SELL, delta: -amount, operation: 'fill-pays' });
         } else if (pays.asset_id === assetBId) {
             const amount = blockchainToFloat(pays.amount, assetBPrecision);
             balanceAdjustments.push({ orderType: ORDER_TYPES.BUY, delta: -amount, operation: 'fill-pays' });
         }

         if (receives.asset_id === assetAId) {
             const rawAmount = blockchainToFloat(receives.amount, assetAPrecision);
             const netAmount = this._deductFeesFromProceeds(assetASymbol, rawAmount, isMaker);
             balanceAdjustments.push({ orderType: ORDER_TYPES.SELL, delta: netAmount, operation: 'fill-receives' });
         } else if (receives.asset_id === assetBId) {
             const rawAmount = blockchainToFloat(receives.amount, assetBPrecision);
             const netAmount = this._deductFeesFromProceeds(assetBSymbol, rawAmount, isMaker);
             balanceAdjustments.push({ orderType: ORDER_TYPES.BUY, delta: netAmount, operation: 'fill-receives' });
         }

         const btsRefundAdjustment = this._buildBtsDeferredRefundAdjustment(fillOp.order_id, isMaker);
         if (btsRefundAdjustment) {
             balanceAdjustments.push(btsRefundAdjustment);
         }
         // IMPORTANT: do NOT clear `balanceAdjustments` when pass 1 already
         // resized the slot. Pass 1's updateOptimisticFreeBalance only RELEASES
         // the commitment into free; it never applies the trade's pays/receives.
         // The duplicate the marker protects against is the second SIZE release
         // in the fill transition, which is handled by __chainSizeAppliedInt
         // (subtract only the remainder). Zeroing this list dropped the actual
         // trade until the post-batch reanchor happened to repair it.

         let processedAt: number | null = null;
          const tracker = this.manager.processedFillTracker;
         if (fillKey) {
             processedAt = Date.now();
             const lastProcessed = tracker.get(fillKey);
             if (lastProcessed !== undefined && (processedAt - lastProcessed) < TIMING.FILL_RECORD_RETENTION_MS) {
                 this.manager?.logger?.log(
                     `[FILL-DEDUP] Skipping duplicate credit for fill ${fillKey} (processed ${processedAt - lastProcessed}ms ago)`,
                     'warn'
                 );
                 return false;
             }
         }

          const processedFillStore = this.manager.processedFillStore;
          // The claim, the duplicate gate and the rollback must all touch ONE map.
          // In a wired bot `processedFillTracker` IS `processedFillStore.tracker`
          // (dexbot_fill_runtime assigns the store map to the manager), but a
          // split fixture or a host that wiring never reached would otherwise
          // claim a key the ingest check cannot see. Prefer the store's map when
          // it exists; the in-memory tracker is the fallback.
          const claimTracker = processedFillStore?.tracker instanceof Map
              ? processedFillStore.tracker
              : tracker;

          // Queue the dedup key before applying balance adjustments. This ensures
          // persist failures are caught before any balance mutation. The queue entry
          // is flushed only after balance adjustments succeed below.
          if (fillKey && processedFillStore) {
              try {
                  // Queue without flush — flush follows after balance adjustments succeed.
                  await processedFillStore.persist(fillKey, processedAt || Date.now(), { mode: PROCESSED_FILL_PERSISTENCE_MODES.MANUAL });
              } catch (err) {
                  mgr.logger?.log?.(
                      `[FILL-DEDUP] Failed to queue fill ${fillKey}: ${getErrorMessage(err)}`,
                      'warn'
                  );
                  return false;
              }
          }

          // CLAIM THE KEY AT CREDIT TIME (docs/FILL_PIPELINE.md stage 2).
          // The store is the dedupe authority, so the key must be visible to the
          // duplicate check before any balance moves — not after the flush. Without
          // this, a second fill with the same key can pass the check while the
          // first is still in flight and reach the transition a second time; the
          // claim lease in the bot only covers that when its window has not
          // expired. Rolled back on every failure path below, so the invariant is
          // "booked ⇒ tracker has the key" with no half-claimed keys.
          //
          // The check and the set are ONE synchronous step: the duplicate check
          // above happens before `persist()` awaits, so two concurrent callers can
          // both pass it and then both credit. Re-checking here (no await in
          // between) makes the claim the actual single-winner gate. The loser must
          // NOT discard the queued write: the pending entry is keyed by fill key
          // and belongs to the winner's booking.
          if (fillKey) {
              if (claimTracker.has(fillKey)) return false;
              claimTracker.set(fillKey, processedAt || Date.now());
          }

          // Exact-inverse undo handle from the credit. Captured here so a
          // failed durability proof can reverse the OBSERVED balance changes
          // (clamp-safe) even if the fund lock rejects afterwards.
          let undoBalanceAdjustments: (() => Promise<void>) | null = null;
          try {
              // Consume the pass-1 marker only now that this fill is not a
              // duplicate and its dedup key is queued. Partial consumption: pass 1
              // may have absorbed only part of this fill (A+B observed, fill A
              // drained now); the transition subtracts only the remainder.
              // Inside the try: the claim above must be released if the marker
              // accessor throws, or the fill could never be retried.
              const consumeApplied = mgr.consumeChainSizeAppliedFillAmount;
              if (Number.isFinite(filledBaseInt) && typeof consumeApplied === 'function') {
                  appliedInt = Math.max(0, Math.min(
                      Math.round(Number(consumeApplied.call(mgr, String(fillOp.order_id), filledBaseInt)) || 0),
                      Math.round(filledBaseInt)
                  ));
              }
              if (appliedInt > 0) {
                  (fillOp as unknown as { __chainSizeAppliedInt?: number }).__chainSizeAppliedInt = appliedInt;
                  mgr?.logger?.log?.(
                      `[FILL-DEDUP] Fill ${fillKey || fillOp.order_id}: ${appliedInt}/${Math.round(filledBaseInt)} base units already absorbed by sync pass 1; the transition will not shrink them again`,
                      'debug'
                  );
              } else {
                  delete (fillOp as unknown as { __chainSizeAppliedInt?: number }).__chainSizeAppliedInt;
              }

              undoBalanceAdjustments = await this._applyBalanceAdjustments(balanceAdjustments);
          } catch (err) {
              // The claim was ours (the duplicate check above returned early for an
              // existing key) and no credit was committed, so release it — otherwise
              // the fill could never be retried.
              if (fillKey) {
                  claimTracker.delete(fillKey);
                  processedFillStore?.discard(fillKey, processedAt || Date.now());
              }
              if (appliedInt > 0 && typeof mgr.noteChainSizeAppliedFill === 'function') {
                  mgr.noteChainSizeAppliedFill(String(fillOp.order_id), appliedInt);
              }
              throw err;
          }

          // Flush the queued dedup key now that balance adjustments succeeded.
          // For IMMEDIATE mode, this persists durably. For BATCHED mode, the
          // key remains queued for the caller's batch flush.
          if (fillKey && processedFillStore) {
              try {
                  if (persistenceMode === PROCESSED_FILL_PERSISTENCE_MODES.IMMEDIATE) {
                      // Ask for durability of THIS key only. A whole-store
                      // flush would roll this credit back on an unrelated
                      // key's failure while this key was already persisted.
                      await processedFillStore.flushKeys([fillKey], 'fill-persist', { throwOnError: true });
                  }
              } catch (err) {
                  // Reverse the OBSERVED changes (clamp-safe), but NEVER let
                  // a rollback failure suppress the claim/store cleanup: a
                  // booked key with no credit behind it refuses every retry.
                  let undoError: unknown = null;
                  try {
                      if (undoBalanceAdjustments) await undoBalanceAdjustments();
                  } catch (undoErr) {
                      undoError = undoErr;
                  }
                  processedFillStore.discard(fillKey, processedAt || Date.now());
                  claimTracker.delete(fillKey);
                  // The marker was consumed for this attempt; the rolled-back
                  // fill must be able to skip the pass-1 size release on retry.
                  if (appliedInt > 0 && typeof mgr.noteChainSizeAppliedFill === 'function') {
                      mgr.noteChainSizeAppliedFill(String(fillOp.order_id), appliedInt);
                  }
                  if (undoError) {
                      mgr.logger?.log?.(
                          `[FILL] Balance undo failed after an unbooked fill ${fillKey}: ${getErrorMessage(undoError)}`,
                          'error'
                      );
                      throw undoError;
                  }
                  throw err;
              }
          }

          if (fillKey && claimTracker !== processedFillStore?.tracker) {
              // Prune ONLY a local fallback tracker. When the tracker IS the
              // processed-fill store's authority, dropping an in-memory key
              // whose durable row still exists lets a stale replay pass both
              // `isFillBooked` and the expired lease -> double credit. The
              // store's rows have their own retention cleanup.
              if (claimTracker.size > 500) {
                  const cutoff = (processedAt || Date.now()) - TIMING.FILL_RECORD_RETENTION_MS;
                  for (const [k, ts] of claimTracker) {
                      if (ts < cutoff) claimTracker.delete(k);
                  }
              }
          }

         // A newly credited fill is fresh chain evidence: close any stale
         // recovery episode so the exhausted gate cannot freeze CREATEs for
         // the whole 240-minute periodic-fetch interval. The dedupe/claim
         // above makes this level-triggered — replays return false earlier.
         if (fillKey) this.rearmRecoveryAfterNewFill(fillKey);

         return true;
    }
}

export default Accountant
