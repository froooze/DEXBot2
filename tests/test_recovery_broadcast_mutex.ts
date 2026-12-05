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

    console.log('✅ recovery broadcast mutex is synchronous, non-reentrant, token-matched');
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});
