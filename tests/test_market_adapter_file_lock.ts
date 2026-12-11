const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const root = path.join(__dirname, '..');
const { acquireFileLockSync, releaseFileLockSync } = require('../market_adapter/utils/file_lock');

function waitForFile(filePath, timeoutMs = 5000) {
    const started = Date.now();
    return new Promise((resolve, reject) => {
        const tick = () => {
            if (fs.existsSync(filePath)) {
                resolve(undefined);
                return;
            }
            if (Date.now() - started > timeoutMs) {
                reject(new Error(`Timed out waiting for ${filePath}`));
                return;
            }
            setTimeout(tick, 25);
        };
        tick();
    });
}

function waitForExit(child, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Timed out waiting for child exit')), timeoutMs);
        child.on('exit', (code, signal) => {
            clearTimeout(timer);
            resolve({ code, signal });
        });
        child.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
    });
}

async function testLiveAdapterLockIsNotStolen() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-market-adapter-lock-'));
    const lockPath = path.join(tmpDir, 'market_adapter.lock');
    const readyPath = path.join(tmpDir, 'ready');
    const childCode = `
const fs = require('fs');
const { acquireFileLockSync, releaseFileLockSync } = require(${JSON.stringify(path.join(root, 'market_adapter', 'utils', 'file_lock'))});
const lock = acquireFileLockSync(process.argv[2], { staleMs: 60000 });
fs.writeFileSync(process.argv[3], String(process.pid));
setTimeout(() => {
  releaseFileLockSync(lock);
  process.exit(0);
}, 2000);
`;

    // The child runs from a real script file named `market_adapter.ts` so
    // it sits in Node's script-argument position — the production lock
    // heuristic (isLikelyMarketAdapterProcess) matches script position
    // via the shared node-argv matcher, never a trailing marker argument
    // on an `-e` eval (which rightly does not count as the adapter).
    const childScript = path.join(tmpDir, 'market_adapter.ts');
    fs.writeFileSync(childScript, childCode);
    const childArgs = [childScript, lockPath, readyPath];
    const child = spawn(process.execPath, childArgs, {
        cwd: root,
        stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
        await waitForFile(readyPath);
        const childPid = parseInt(fs.readFileSync(readyPath, 'utf8'), 10);
        assert.throws(
            () => acquireFileLockSync(lockPath, { staleMs: 60000 }),
            (err) => {
                assert.match(err.message, /market adapter already running/, 'a live market adapter lock must not be removed by a newer process');
                // The pid in the message must be read lazily from the lock file at
                // throw time (the actual holder), never a stale/empty value.
                assert.ok(
                    err.message.includes(`pid: ${childPid}`),
                    `already-running message should report the live holder pid (${childPid}), got: ${err.message}`
                );
                return true;
            },
            'a live market adapter lock must not be removed by a newer process'
        );
    } finally {
        child.kill('SIGTERM');
        await waitForExit(child).catch(() => {});
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
    }
}

(async () => {
    console.log('Running market adapter file lock tests');
    await testLiveAdapterLockIsNotStolen();
    console.log('market adapter file lock tests passed');
})().catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exit(1);
});
