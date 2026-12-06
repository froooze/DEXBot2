/**
 * Synchronous, non-reentrant mutual-exclusion fence shared by COW broadcasts
 * and structural state recovery.
 *
 * SCOPE: this fence serializes ONLY `cow-broadcast` (COW updateOrdersOnChainBatchCOW)
 * against `structural-resync`. The name says "recovery", but ACCOUNTING state
 * recovery (`order/accounting.ts` `_performStateRecovery`) does NOT acquire it.
 * That path relies on `isPlanningActive()` (COW raises `_rebalanceState =
 * REBALANCING` before planning) plus `readFillPipelineState()` re-checks before
 * and after `syncFromOpenOrders`, not on this mutex. Do not assume
 * `_recoveryBroadcastMutex.isHeld()` covers accounting recovery.
 *
 * A check-then-broadcast `isRecoveryInFlight()` read is not enough: recovery
 * can start after the read but before a chain op is broadcast. JS runs each
 * synchronous section atomically, so `tryAcquire()` + `release()` gives a real
 * mutex as long as both sides acquire before mutating. There is intentionally
 * no blocking `acquire()`: callers on this codebase must defer/fail closed
 * instead of queueing behind a possibly slow chain read while holding other
 * locks (lock-order inversion).
 */
export class RecoveryBroadcastMutex {
    private held: { token: number; owner: string } | null = null;
    private nextToken = 1;

    /** True while COW broadcast or structural recovery holds the fence. */
    isHeld(): boolean {
        return this.held !== null;
    }

    /** Diagnostic owner label of the current holder, or null. */
    owner(): string | null {
        return this.held?.owner ?? null;
    }

    /**
     * Synchronously acquire if free. Returns a token for a matched release,
     * or null when another owner holds the fence. Not re-entrant.
     */
    tryAcquire(owner: string): number | null {
        if (this.held) return null;
        const token = this.nextToken++;
        this.held = { token, owner: owner || 'unknown' };
        return token;
    }

    /** Release only the matching token; stale/unknown releases are ignored. */
    release(token: number | null | undefined): void {
        if (token == null || !this.held) return;
        if (this.held.token !== token) return;
        this.held = null;
    }
}
