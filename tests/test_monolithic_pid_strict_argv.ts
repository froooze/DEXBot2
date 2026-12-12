const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

// readLiveMonolithicPid's strict-read deferral must engage only when the
// platform discovery actually has an argv source (Linux hidepid/EACCES is
// transient). Off Linux there is no argv source, so the strict null is
// permanent: deferring would strand the PID file (it has no mtime-expiry
// backstop) and report a recycled pid as the live controller forever.
// Exercised in a child process because discovery + profiles resolution
// are load-time singletons.

const repoRoot = path.resolve(__dirname, '..', '..');
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-monolithic-pid-'));

function runCase(hasArgvSource: boolean): { res: { pid: number; stale: boolean }; exists: boolean } {
    const script = `
        const fs = require('fs');
        const path = require('path');
        const root = process.env.DEXBOT_PROFILE_ROOT;
        const repoRoot = ${JSON.stringify(repoRoot)};
        fs.mkdirSync(root, { recursive: true });
        const pidFile = path.join(root, 'monolithic.pid');
        fs.writeFileSync(pidFile, String(process.pid));
        const pd = require(path.join(repoRoot, 'dist/modules/process_discovery.js'));
        pd.setProcessDiscovery({
            hasArgvSource: ${hasArgvSource ? 'true' : 'false'},
            isAlive: () => true,
            readArgs: () => [],
            readArgsStrict: () => null,
            readCmdline: () => '',
            readCwd: () => '',
            readRSSBytes: () => -1,
            readStat: () => null,
            readMemMB: () => '-',
            readCpuTime: () => '-',
            readCpuPercent: async () => '-',
            readUptime: () => '-',
            readSystemUptimeSec: () => 0,
            readSocketInode: () => 0,
            findSocketOwnerPid: () => 0,
            listAllPids: () => [process.pid],
        });
        const mr = require(path.join(repoRoot, 'dist/modules/launcher/monolithic_runtime.js'));
        const res = mr.readLiveMonolithicPid();
        console.log(JSON.stringify({ res, exists: fs.existsSync(pidFile) }));
    `;
    const child = spawnSync(process.execPath, ['-e', script], {
        cwd: repoRoot,
        encoding: 'utf8',
        env: { ...process.env, DEXBOT_PROFILE_ROOT: tmpRoot },
    });
    assert.strictEqual(child.status, 0, `child (hasArgvSource=${hasArgvSource}) failed: ${child.stderr}`);
    const line = child.stdout.trim().split('\n').pop();
    return JSON.parse(line);
}

(async () => {
    try {
        const withSource = runCase(true);
        assert.strictEqual(withSource.res.stale, false, 'argv-source discovery: unreadable argv defers (not stale)');
        assert.ok(withSource.res.pid > 0, 'argv-source discovery: pid reported live');
        assert.strictEqual(withSource.exists, true, 'argv-source discovery: PID file preserved');

        const withoutSource = runCase(false);
        assert.strictEqual(withoutSource.res.stale, true, 'no-argv-source discovery: permanent unknown reads as stale');
        assert.strictEqual(withoutSource.res.pid, 0, 'no-argv-source discovery: no live pid reported');
        assert.strictEqual(withoutSource.exists, false, 'no-argv-source discovery: stale PID file removed');

        console.log('monolithic PID strict-argv tests passed');
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
