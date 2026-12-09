/** Centralized monolithic/PM2 double-controller conflict probe. */

process.env.DEXBOT_SKIP_VERSION_NOTICE = '1';
const TEMP_ROOT = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'dexbot-monolithic-conflict-'));
process.env.DEXBOT_PROFILE_ROOT = TEMP_ROOT;

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { PATHS } = require('../modules/paths');
const {
    LinuxProcessDiscovery,
    NullProcessDiscovery,
    setProcessDiscovery,
    resetProcessDiscovery,
} = require('../modules/process_discovery');
const { runtime } = require('../modules/runtime');
const {
    assertNoMonolithicConflict,
    assertNoMonolithicConflictForPm2Action,
    formatMonolithicConflict,
    MonolithicConflictError,
    probeMonolithicConflict,
} = require('../modules/launcher/monolithic_conflict');
const { BotInstanceLockConflictError } = require('../modules/launcher/instance_lock');

const PID_FILE = PATHS.PROFILES.MONOLITHIC_PID;
let passed = 0;
let failed = 0;

function clearPidFile() {
    fs.rmSync(PID_FILE, { recursive: true, force: true });
}

function writePidFile(value: string) {
    clearPidFile();
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    fs.writeFileSync(PID_FILE, value);
}

function setDiscovery({ alive = true, cmdline = '', isAlive = null, readCmdline = null }: {
    alive?: boolean;
    cmdline?: string;
    isAlive?: (() => boolean) | null;
    readCmdline?: (() => string) | null;
} = {}) {
    const discovery = new NullProcessDiscovery();
    discovery.isAlive = isAlive || (() => alive);
    discovery.readCmdline = readCmdline || (() => cmdline);
    setProcessDiscovery(discovery);
}

function test(name: string, fn: () => void) {
    try {
        clearPidFile();
        setDiscovery();
        fn();
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failed++;
        console.error(`  ✗ ${name}`);
        console.error(err instanceof Error ? err.stack || err.message : String(err));
    } finally {
        resetProcessDiscovery();
        clearPidFile();
    }
}

console.log('Running monolithic conflict tests');

test('no PID file is verified absent', () => {
    setDiscovery({ cmdline: 'node unlock.js' });
    assert.deepStrictEqual(probeMonolithicConflict(), { status: 'absent', pidFile: PID_FILE });
});

test('verified ENOENT is absent, other read failures are unknown', () => {
    // A directory at the PID-file path produces a read error other than ENOENT.
    fs.mkdirSync(PID_FILE, { recursive: true });
    assert.strictEqual(probeMonolithicConflict().status, 'unknown');
});

test('empty PID file is unknown, verified stale PID is absent', () => {
    writePidFile('');
    assert.strictEqual(probeMonolithicConflict().status, 'unknown');

    writePidFile('424242');
    setDiscovery({ alive: false });
    assert.strictEqual(probeMonolithicConflict().status, 'absent');
});

test('malformed and unsafe PIDs are unknown', () => {
    for (const value of ['abc', '12junk', '1e3', '1.0', '-1', '0', '+1', '1\n2', '99999999999999999999999999']) {
        writePidFile(value);
        assert.strictEqual(probeMonolithicConflict().status, 'unknown', `PID ${JSON.stringify(value)}`);
    }
});

test('valid whitespace around a PID is accepted', () => {
    writePidFile('424242\n');
    setDiscovery({ cmdline: 'node /root/DEXBot2/dist/unlock.js' });
    const conflict = probeMonolithicConflict();
    assert.strictEqual(conflict.status, 'running');
    assert.strictEqual((conflict as { pid: number }).pid, 424242);
});

test('readable recycled PID is verified absent; readable unrelated process is not called unknown', () => {
    writePidFile('424242');
    setDiscovery({ cmdline: 'node /root/DEXBot2/dist/other.js' });
    assert.strictEqual(probeMonolithicConflict().status, 'absent');

    setDiscovery({ cmdline: 'nginx: worker process' });
    assert.strictEqual(probeMonolithicConflict().status, 'absent');
});

test('unlock.js and unlock.ts command lines are running', () => {
    const commands = [
        'node unlock.js',
        'node ./unlock.js',
        'node /root/DEXBot2/dist/unlock.js',
        'node /root/DEXBot2/dist/unlock.js --foo',
        'node /root/DEXBot2/unlock.ts',
        'node /root/DEXBot2/unlock.ts foo bar',
        '/usr/bin/node\0/root/DEXBot2/dist/unlock.js'.replace(/\0/g, ' '),
    ];

    for (const cmdline of commands) {
        writePidFile('424242');
        setDiscovery({ cmdline });
        assert.strictEqual(probeMonolithicConflict().status, 'running', cmdline);
    }
});

test('unlock name lookalikes and embedded strings do not match', () => {
    for (const cmdline of ['node myunlock.js', 'node unlock.js.bak', 'node unlock.jsx', 'node unlock.mjs', 'node unlocked.js', 'node other.js unlocked']) {
        writePidFile('424242');
        setDiscovery({ cmdline });
        assert.strictEqual(probeMonolithicConflict().status, 'absent', cmdline);
    }
});

test('empty readable command line is unknown when PID is alive', () => {
    writePidFile('424242');
    setDiscovery({ cmdline: '' });
    const conflict = probeMonolithicConflict();
    assert.strictEqual(conflict.status, 'unknown');
    assert.strictEqual((conflict as { pid?: number }).pid, 424242);
});

test('whitespace-only command line is unknown', () => {
    writePidFile('424242');
    setDiscovery({ cmdline: '   ' });
    assert.strictEqual(probeMonolithicConflict().status, 'unknown');
});

test('process liveness check errors are unknown, not absent', () => {
    writePidFile('424242');
    setDiscovery({ isAlive: () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); } });
    const conflict = probeMonolithicConflict();
    assert.strictEqual(conflict.status, 'unknown');
    assert.match((conflict as { reason: string }).reason, /EPERM/);
});

test('command line read errors are unknown, not absent', () => {
    writePidFile('424242');
    setDiscovery({ readCmdline: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } });
    const conflict = probeMonolithicConflict();
    assert.strictEqual(conflict.status, 'unknown');
    assert.match((conflict as { reason: string }).reason, /EACCES/);
});

test('non-string read result is unknown', () => {
    writePidFile('424242');
    setDiscovery({ readCmdline: () => '' });
    // Force a runtime type violation to verify no accidental absence fallback.
    (require('../modules/process_discovery').getProcessDiscovery() as { readCmdline: () => unknown }).readCmdline = () => null;
    assert.strictEqual(probeMonolithicConflict().status, 'unknown');
});

test('running conflict message is safe and names operation + PID file', () => {
    writePidFile('424242');
    setDiscovery({ cmdline: 'node unlock.js secret-argument' });
    assert.throws(
        () => assertNoMonolithicConflict('dexbot pm2 restart all'),
        (err: unknown) => {
            assert.ok(err instanceof MonolithicConflictError);
            const message = err instanceof Error ? err.message : String(err);
            assert.match(message, /DEXBot2 is already running outside PM2/);
            assert.match(message, /monolithic PID 424242/);
            assert.match(message, /dexbot pm2 restart all/);
            assert.match(message, new RegExp(PID_FILE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
            assert.ok(!message.includes('secret-argument'), 'raw process command line must not leak');
            return true;
        }
    );
});

test('unknown conflict is rejected with reason + recovery checks', () => {
    writePidFile('not-a-pid');
    assert.throws(
        () => assertNoMonolithicConflict('dexbot pm2'),
        (err: unknown) => {
            assert.ok(err instanceof MonolithicConflictError);
            const message = err instanceof Error ? err.message : String(err);
            assert.match(message, /cannot verify/);
            assert.match(message, /valid PID/);
            assert.match(message, /profile root/);
            return true;
        }
    );
});

test('format conflict does not require raw process output', () => {
    const text = formatMonolithicConflict('test', { status: 'unknown', pidFile: PID_FILE, reason: 'verification failed' });
    assert.match(text, /verification failed/);
    assert.ok(!text.includes('node unlock.js'));
});

test('only starting/restarting/reloading PM2 actions are gated', () => {
    writePidFile('424242');
    setDiscovery({ cmdline: 'node unlock.js' });

    for (const action of ['start', 'restart', 'reload']) {
        assert.throws(() => assertNoMonolithicConflictForPm2Action(action, `test ${action}`), MonolithicConflictError);
    }

    for (const action of ['stop', 'delete', 'jlist', 'help']) {
        assert.doesNotThrow(() => assertNoMonolithicConflictForPm2Action(action, `test ${action}`));
    }
});

test('process discovery preserves ESRCH / EPERM / EACCES / unknown distinctions', () => {
    const discoveryClasses = [LinuxProcessDiscovery];
    const originalKill = runtime.kill;
    try {
        for (const Discovery of discoveryClasses) {
            const discovery = new Discovery();
            const name = Discovery.name;

            runtime.kill = () => { throw Object.assign(new Error('gone'), { code: 'ESRCH' }); };
            assert.strictEqual(discovery.isAlive(424242), false, `${name} ESRCH`);

            runtime.kill = () => { throw Object.assign(new Error('denied'), { code: 'EPERM' }); };
            assert.strictEqual(discovery.isAlive(424242), true, `${name} EPERM`);

            runtime.kill = () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); };
            assert.strictEqual(discovery.isAlive(424242), true, `${name} EACCES`);

            runtime.kill = () => { throw Object.assign(new Error('unexpected'), { code: 'EIO' }); };
            assert.throws(() => discovery.isAlive(424242), /unexpected/, `${name} unknown error`);
        }
    } finally {
        runtime.kill = originalKill;
    }
});

test('BotInstanceLockConflictError is a typed controller conflict', () => {
    const err = new BotInstanceLockConflictError('already controlled');
    assert.ok(err instanceof Error);
    assert.ok(err instanceof BotInstanceLockConflictError);
    assert.strictEqual(err.name, 'BotInstanceLockConflictError');
    assert.strictEqual(err.message, 'already controlled');
});

console.log(`Monolithic conflict tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);

fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
