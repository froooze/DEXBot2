const assert = require('assert');
const { RecoveryBroadcastMutex } = require('../modules/order/recovery_broadcast_mutex');

const mutex = new RecoveryBroadcastMutex();
assert.strictEqual(mutex.isHeld(), false);
assert.strictEqual(mutex.owner(), null);

const cowToken = mutex.tryAcquire('cow-broadcast');
assert.strictEqual(typeof cowToken, 'number');
assert.strictEqual(mutex.isHeld(), true);
assert.strictEqual(mutex.owner(), 'cow-broadcast');

// Non-reentrant: a second acquire while held fails closed.
assert.strictEqual(mutex.tryAcquire('structural-resync'), null);
assert.strictEqual(mutex.owner(), 'cow-broadcast');

// Stale/unknown release cannot clear another owner's fence.
mutex.release(999999);
assert.strictEqual(mutex.isHeld(), true);
mutex.release(cowToken);
assert.strictEqual(mutex.isHeld(), false);
assert.strictEqual(mutex.owner(), null);

const recoveryToken = mutex.tryAcquire('structural-resync');
assert.strictEqual(typeof recoveryToken, 'number');
assert.strictEqual(mutex.tryAcquire('cow-broadcast'), null);
mutex.release(recoveryToken);
assert.strictEqual(mutex.isHeld(), false);

async function run() {
    const { updateOrdersOnChainBatchCOW } = require('../modules/dexbot_cow_runtime');

    // COW `updateOrdersOnChainBatchCOW` uses the same fence. If recovery owns
    // it, a COW batch fails closed with RECOVERY_IN_FLIGHT before any body /
    // broadcast work. The pre-existing owner is not released by the loser.
    const contended = new RecoveryBroadcastMutex();
    const recoveryToken = contended.tryAcquire('structural-resync');
    const result = await updateOrdersOnChainBatchCOW(
        { manager: { _recoveryBroadcastMutex: contended } } as any,
        {} as any,
        {}
    );
    assert.strictEqual(result.executed, false);
    assert.strictEqual(result.aborted, true);
    assert.strictEqual(result.reason, 'RECOVERY_IN_FLIGHT');
    assert.strictEqual(result.hadRotation, false);
    assert.strictEqual(contended.isHeld(), true);
    assert.strictEqual(contended.owner(), 'structural-resync');
    contended.release(recoveryToken);
    assert.strictEqual(contended.isHeld(), false);

    // Fence-lost early return must NOT leak the pushed working-grid entry or
    // the inherited plan lease. The COW body is never entered, so its own
    // pop/release cannot run; the wrapper must pop `popPushedWorkingGrid` and
    // release `effectivePlacementLease` (production hands the lease through
    // `options.placementLease`; `resultPlanLease` on the result is released
    // idempotently in `finally`). Every sibling pre-broadcast abort does this.
    {
        const contended2 = new RecoveryBroadcastMutex();
        const recoveryToken2 = contended2.tryAcquire('structural-resync');
        let pops = 0;
        let placementReleases = 0;
        const pushedResult: any = { _workingGridPushed: true };
        const placementLease = { kind: 'test', release: () => { placementReleases++; } };
        const bot = {
            manager: {
                _recoveryBroadcastMutex: contended2,
                _popWorkingGridRef: (result: any) => {
                    if (result && result._workingGridPushed === true) {
                        pops++;
                        result._workingGridPushed = false;
                    }
                },
            },
        } as any;
        const result2 = await updateOrdersOnChainBatchCOW(
            bot,
            pushedResult,
            { placementLease }
        );
        assert.strictEqual(result2.reason, 'RECOVERY_IN_FLIGHT');
        assert.strictEqual(result2.executed, false);
        assert.strictEqual(result2.aborted, true);
        assert.strictEqual(pops, 1, 'fence-lost must pop the pushed working-grid entry exactly once');
        assert.strictEqual(pushedResult._workingGridPushed, false, 'push marker cleared');
        assert.strictEqual(placementReleases, 1, 'fence-lost releases the inherited plan lease once');
        // The pre-existing fence owner is untouched.
        assert.strictEqual(contended2.isHeld(), true);
        contended2.release(recoveryToken2);
    }

    // Lease carried ON THE RESULT (result-carried `_planPlacementLease`,
    // `takePlanLease`): `effectivePlacementLease === resultPlanLease`, so
    // `release()` is INVOKED twice — once in the fence-lost branch, once in
    // the outer `finally` (`resultPlanLease?.release()`). That is safe only
    // because real leases are token-guarded/idempotent (a `released` flag);
    // the region is torn down once. Assert against an idempotent lease, not
    // a counting stub.
    {
        const contended2b = new RecoveryBroadcastMutex();
        const recoveryToken2b = contended2b.tryAcquire('structural-resync');
        let pops = 0;
        let released = false;
        let releaseCalls = 0;
        const idempotentLease = {
            kind: 'test',
            release: () => { releaseCalls++; released = true; },
        };
        const pushedResult: any = { _workingGridPushed: true, _planPlacementLease: idempotentLease };
        const bot = {
            manager: {
                _recoveryBroadcastMutex: contended2b,
                _popWorkingGridRef: (result: any) => {
                    if (result && result._workingGridPushed === true) { pops++; result._workingGridPushed = false; }
                },
            },
        } as any;
        const result2b = await updateOrdersOnChainBatchCOW(bot, pushedResult, {});
        assert.strictEqual(result2b.reason, 'RECOVERY_IN_FLIGHT');
        assert.strictEqual(pops, 1, 'result-carried lease case still pops once');
        assert.strictEqual(pushedResult._workingGridPushed, false);
        // `takePlanLease` removes the key; it is not re-read.
        assert.strictEqual(pushedResult._planPlacementLease, undefined, 'plan lease taken off the result');
        // release() is invoked twice (branch + finally) but is idempotent.
        assert.ok(releaseCalls >= 1, 'lease released');
        assert.strictEqual(released, true);
        contended2b.release(recoveryToken2b);
    }

    // Fence-lost is a no-op pop/release when nothing was pushed and no lease
    // was handed in (marker-guarded pop + null release are safe).
    {
        const contended3 = new RecoveryBroadcastMutex();
        const recoveryToken3 = contended3.tryAcquire('structural-resync');
        const result3 = await updateOrdersOnChainBatchCOW(
            { manager: { _recoveryBroadcastMutex: contended3 } } as any,
            {} as any,
            {}
        );
        assert.strictEqual(result3.reason, 'RECOVERY_IN_FLIGHT');
        contended3.release(recoveryToken3);
    }

    console.log('✅ recovery broadcast mutex is synchronous, non-reentrant, token-matched');
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
