/** Unknown lock verification must never steal a lock; typed conflicts stay typed. */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { acquireFileLock, acquireFileLockSync, releaseFileLockSync } = require('../market_adapter/utils/file_lock');
const { getStorage } = require('../modules/storage');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'file-lock-verification-'));
const storage = getStorage();
const originalStat = storage.stat;

function errorWithCode(message: string, code: string) {
    return Object.assign(new Error(message), { code });
}

function restoreStat() {
    storage.stat = originalStat;
}

async function run() {
    let checks = 0;
    let conflictFactoryCalls = 0;
    const verificationError = errorWithCode('stat failed', 'EIO');
    const originalContents = '{"ownerId":"foreign","pid":424242}\n';

    // Synchronous `stat` verification failure preserves a foreign lock.
    const syncLock = path.join(tempRoot, 'sync.lock');
    fs.writeFileSync(syncLock, originalContents);
    storage.stat = () => { throw verificationError; };
    let rejectedError: unknown = null;
    try {
        acquireFileLockSync(syncLock, {
            staleMs: 60_000,
            contention: 'throw',
            aliveCheck: () => { checks++; return true; },
            conflictError: (message) => { conflictFactoryCalls++; return new Error(message); },
        });
    } catch (err) {
        rejectedError = err;
    } finally {
        restoreStat();
    }
    assert.strictEqual(rejectedError, verificationError);
    assert.strictEqual(fs.readFileSync(syncLock, 'utf8'), originalContents);
    assert.strictEqual(checks, 0, 'stat verification failure must not be reinterpreted as dead');
    assert.strictEqual(conflictFactoryCalls, 0, 'verification failure is not verified live contention');

    // Async `stat` verification failure preserves a foreign lock.
    checks = 0;
    conflictFactoryCalls = 0;
    const asyncBase = path.join(tempRoot, 'async-verification');
    const asyncLock = `${asyncBase}.lock`;
    fs.writeFileSync(asyncLock, originalContents);
    storage.stat = () => { throw verificationError; };
    await assert.rejects(
        acquireFileLock(asyncBase, {
            staleMs: 60_000,
            timeoutMs: 1000,
            retryMs: 10,
            aliveCheck: () => { checks++; return true; },
            conflictError: (message) => { conflictFactoryCalls++; return new Error(message); },
        }),
        (err: unknown) => err === verificationError
    );
    restoreStat();
    assert.strictEqual(fs.readFileSync(asyncLock, 'utf8'), originalContents);
    assert.strictEqual(checks, 0);
    assert.strictEqual(conflictFactoryCalls, 0);

    // Verified ENOENT rejects this attempt safely; a later retry can acquire
    // after verification recovers. No foreign lock content is removed.
    const enoentLock = path.join(tempRoot, 'enoent.lock');
    fs.writeFileSync(enoentLock, originalContents);
    storage.stat = () => { throw errorWithCode('gone', 'ENOENT'); };
    assert.throws(() => acquireFileLockSync(enoentLock, { aliveCheck: () => true }), /gone/);
    restoreStat();
    assert.strictEqual(fs.readFileSync(enoentLock, 'utf8'), originalContents);
    fs.rmSync(enoentLock); // verified disappearance cleanup by this test
    const enoentAcquired = acquireFileLockSync(enoentLock, { aliveCheck: () => true });
    releaseFileLockSync(enoentAcquired);

    // Verified stale mtime recovery.
    const staleLock = path.join(tempRoot, 'stale.lock');
    fs.writeFileSync(staleLock, originalContents);
    const old = new Date(Date.now() - 120_000);
    fs.utimesSync(staleLock, old, old);
    const staleAcquired = acquireFileLockSync(staleLock, { staleMs: 1000, aliveCheck: () => true, contention: 'throw' });
    releaseFileLockSync(staleAcquired);

    // Verified dead/unrelated holder recovery with fresh mtime.
    const deadLock = path.join(tempRoot, 'dead.lock');
    fs.writeFileSync(deadLock, originalContents);
    const deadAcquired = acquireFileLockSync(deadLock, { staleMs: 60_000, aliveCheck: () => false, contention: 'throw' });
    releaseFileLockSync(deadAcquired);

    // Process-liveness verification failure cannot be treated as dead.
    const aliveCheckLock = path.join(tempRoot, 'alive-check.lock');
    fs.writeFileSync(aliveCheckLock, originalContents);
    const aliveCheckError = errorWithCode('liveness denied', 'EPERM');
    assert.throws(
        () => acquireFileLockSync(aliveCheckLock, { staleMs: 60_000, aliveCheck: () => { throw aliveCheckError; }, contention: 'throw' }),
        (err: unknown) => err === aliveCheckError
    );
    assert.strictEqual(fs.readFileSync(aliveCheckLock, 'utf8'), originalContents);

    const aliveCheckAsyncBase = path.join(tempRoot, 'alive-check-async');
    const aliveCheckAsyncLock = `${aliveCheckAsyncBase}.lock`;
    fs.writeFileSync(aliveCheckAsyncLock, originalContents);
    await assert.rejects(
        acquireFileLock(aliveCheckAsyncBase, { staleMs: 60_000, aliveCheck: () => { throw aliveCheckError; }, retryMs: 10 }),
        (err: unknown) => err === aliveCheckError
    );
    assert.strictEqual(fs.readFileSync(aliveCheckAsyncLock, 'utf8'), originalContents);

    // Public async `acquireFileLock` forwards a custom verified-conflict error.
    class Conflict extends Error {}
    const conflictBase = path.join(tempRoot, 'async-conflict');
    const first = await acquireFileLock(conflictBase, { aliveCheck: () => true, staleMs: 60_000 });
    let conflictConflictFactoryCalls = 0;
    try {
        await assert.rejects(
            acquireFileLock(conflictBase, {
                aliveCheck: () => true,
                staleMs: 60_000,
                timeoutMs: 1000,
                retryMs: 10,
                conflictError: (message) => { conflictConflictFactoryCalls++; return new Conflict(message); },
            }),
            (err: unknown) => err instanceof Conflict
        );
        assert.ok(conflictConflictFactoryCalls >= 1, 'conflictError should create verified live-lock contention');
    } finally {
        first();
    }

    // Public sync API uses the same factory for verified live contention.
    const syncConflictLock = path.join(tempRoot, 'sync-conflict.lock');
    const syncConflictAcquired = acquireFileLockSync(syncConflictLock, { aliveCheck: () => true, staleMs: 60_000 });
    try {
        assert.throws(
            () => acquireFileLockSync(syncConflictLock, {
                aliveCheck: () => true,
                staleMs: 60_000,
                contention: 'throw',
                conflictError: (message) => new Conflict(message),
            }),
            (err: unknown) => err instanceof Conflict
        );
    } finally {
        releaseFileLockSync(syncConflictAcquired);
    }

    console.log('File-lock verification failure tests passed');
}

run()
    .catch((err) => { console.error(err); process.exitCode = 1; })
    .finally(() => {
        restoreStat();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });
