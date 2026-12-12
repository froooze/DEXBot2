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

    // Async contention on a pre-existing foreign lock preserves it: with
    // open('wx')-first creation the contender never creates, never builds a
    // payload against it, and times out with the foreign file untouched.
    const preCreateBase = path.join(tempRoot, 'async-precreate');
    const preCreateLock = `${preCreateBase}.lock`;
    fs.writeFileSync(preCreateLock, originalContents);
    let contentionBuilds = 0;
    await assert.rejects(
        acquireFileLock(preCreateBase, {
            staleMs: 60_000, timeoutMs: 200, retryMs: 10,
            buildPayload: () => { contentionBuilds++; return {}; },
        } as never),
        /Could not acquire lock/
    );
    assert.strictEqual(contentionBuilds, 0, 'contended attempts never invoke buildPayload (open wx fails first)');
    assert.strictEqual(fs.readFileSync(preCreateLock, 'utf8'), originalContents, 'contention preserves the foreign lock');

    // Async stale steal: an expired-mtime foreign lock is stolen via the
    // classify-stale branch re-create (not just the sync core).
    const stealBase = path.join(tempRoot, 'async-steal');
    const stealLock = `${stealBase}.lock`;
    fs.writeFileSync(stealLock, originalContents);
    const longAgo = new Date(Date.now() - 120_000);
    fs.utimesSync(stealLock, longAgo, longAgo);
    const stealRelease = await acquireFileLock(stealBase, { staleMs: 1000, timeoutMs: 2000, retryMs: 10 });
    const stolen = JSON.parse(fs.readFileSync(stealLock, 'utf8')) as { ownerId?: unknown };
    assert.ok(typeof stolen.ownerId === 'string' && stolen.ownerId !== 'foreign', 'async stale steal installs our token');
    stealRelease();
    assert.ok(!fs.existsSync(stealLock), 'async stale-steal release removes our lock');

    // Stale-steal recheck: the file classified stale must still be the file
    // at the path when the unlink is about to happen. A stat whose mtime
    // moves on every read simulates a successor that re-acquired in the
    // classify→unlink gap — the contender must preserve the file and fail
    // contention instead of unlinking the successor's lock.
    const recheckLock = path.join(tempRoot, 'recheck-stale.lock');
    fs.writeFileSync(recheckLock, originalContents);
    fs.utimesSync(recheckLock, longAgo, longAgo);
    let statCalls = 0;
    storage.stat = (p: string) => {
        statCalls++;
        const real = originalStat(p);
        return { ...real, mtimeMs: real.mtimeMs + statCalls * 1000 };
    };
    try {
        assert.throws(
            () => acquireFileLockSync(recheckLock, { staleMs: 1000 }),
            /cannot acquire lock/,
            'changed lock file is never unlinked by a stale steal'
        );
    } finally {
        restoreStat();
    }
    assert.strictEqual(fs.readFileSync(recheckLock, 'utf8'), originalContents, 'successor lock preserved when identity changed after classify');

    // Async buildPayload failure AFTER our wx create removes our own
    // just-created (empty) orphan instead of leaving it to block
    // contenders until stale expiry — proof-keyed on the successful open,
    // exactly like the sync core.
    const payloadBase = path.join(tempRoot, 'async-payload');
    const payloadLock = `${payloadBase}.lock`;
    const payloadError = errorWithCode('payload boom', 'EIO');
    await assert.rejects(
        acquireFileLock(payloadBase, {
            staleMs: 60_000,
            timeoutMs: 1000,
            retryMs: 10,
            buildPayload: () => { throw payloadError; },
        } as never),
        (err: unknown) => err === payloadError
    );
    assert.ok(!fs.existsSync(payloadLock), 'own post-create payload failure removes the orphan');

    // Async partial-write failure removes OUR just-created orphan: the
    // write after a successful wx open fails (ENOSPC) and the malformed
    // lock must not be left behind.
    const partialBase = path.join(tempRoot, 'async-partial');
    const partialLock = `${partialBase}.lock`;
    const originalWrite = (storage as any).write;
    (storage as any).write = () => { throw errorWithCode('no space left', 'ENOSPC'); };
    try {
        await assert.rejects(
            acquireFileLock(partialBase, { staleMs: 60_000, timeoutMs: 1000, retryMs: 10 }),
            /no space left/
        );
    } finally {
        (storage as any).write = originalWrite;
    }
    assert.ok(!fs.existsSync(partialLock), 'own partial-write orphan is removed on failure');

    // ENOENT from stat is the benign vanish race (holder released between
    // the contender's EEXIST and the stat): the lock is verifiably gone,
    // so acquisition retries and succeeds instead of surfacing a spurious
    // ENOENT failure to wait-loop callers. Non-ENOENT failures above still
    // propagate and preserve the lock.
    const enoentLock = path.join(tempRoot, 'enoent.lock');
    fs.writeFileSync(enoentLock, originalContents);
    let enoentCalls = 0;
    storage.stat = (p: string) => {
        enoentCalls++;
        if (enoentCalls === 1) {
            // Simulate the real vanish race: the holder released (file
            // actually gone) between our EEXIST and this stat.
            try { fs.unlinkSync(p); } catch {}
            throw errorWithCode('gone', 'ENOENT');
        }
        return originalStat(p);
    };
    const enoentAcquired = acquireFileLockSync(enoentLock, { aliveCheck: () => true, staleMs: 60_000, contention: 'throw' });
    restoreStat();
    assert.strictEqual(enoentCalls, 1, 'the single ENOENT verification failure is absorbed by the retry loop');
    releaseFileLockSync(enoentAcquired);
    assert.ok(!fs.existsSync(enoentLock), 'released ENOENT-race lock is cleaned up');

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

    // Public async `acquireFileLock` is wait-mode (mirroring the sync
    // sibling): a verified-live holder is waited out until the deadline,
    // which exits via timeoutMsg; conflictError is not invoked in wait mode.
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
            /Could not acquire lock/
        );
        assert.strictEqual(conflictConflictFactoryCalls, 0, 'wait-mode contention exits via timeoutMsg, never the conflict factory');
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
