/** PM2 commands reject monolithic conflicts before any side effects. */

process.env.DEXBOT_SKIP_VERSION_NOTICE = '1';
const TEMP_ROOT = require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'dexbot-pm2-conflict-'));
process.env.DEXBOT_PROFILE_ROOT = TEMP_ROOT;

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { runEsmMockStages, defineEsmMockAbs } = require('./helpers/esm_mocks');
const { installPm2PathShim } = require('./helpers/pm2_path_shim');
const { NullProcessDiscovery, setProcessDiscovery, resetProcessDiscovery } = require('../modules/process_discovery');
const { MonolithicConflictError, CONFLICT_EXIT_CODE } = require('../modules/launcher/monolithic_conflict');

type ConflictStatus = 'running' | 'unknown';
type Pm2Call = { args?: unknown[]; marker?: string };

const counters = {
    keySecurityChecks: 0,
    policySecurityChecks: 0,
    daemonProbes: 0,
    authentications: 0,
    passwordReads: 0,
    bootstrapServers: 0,
    connectedChecks: 0,
};

function installModuleMocks() {
    defineEsmMockAbs(require.resolve('../modules/chain_keys'), [
        'checkKeysFileSecurity', 'isDaemonReady', 'isDaemonResponsive',
        'authenticate', 'unlockWithPassword', 'waitForDaemon',
    ], {
        checkKeysFileSecurity: () => { counters.keySecurityChecks++; },
        isDaemonReady: async () => false,
        isDaemonResponsive: async () => { counters.daemonProbes++; return false; },
        authenticate: async () => { counters.authentications++; return 'test-password'; },
        unlockWithPassword: () => { counters.passwordReads++; return 'test-password'; },
        waitForDaemon: async () => {},
    });

    defineEsmMockAbs(require.resolve('../modules/credential_policy'), ['checkPolicyFileSecurity', 'ensurePolicyConfig'], {
        checkPolicyFileSecurity: () => { counters.policySecurityChecks++; },
        ensurePolicyConfig: () => {},
    });

    defineEsmMockAbs(require.resolve('../modules/launcher/credential_bootstrap'), ['createPasswordBootstrapServer'], {
        createPasswordBootstrapServer: async () => {
            counters.bootstrapServers++;
            return { socketPath: '/tmp/bootstrap.sock', close() {}, waitForTransfer: async () => {} };
        },
    });

    defineEsmMockAbs(require.resolve('../modules/bitshares_client'), ['waitForConnected'], {
        waitForConnected: async () => { counters.connectedChecks++; },
    });

    defineEsmMockAbs(require.resolve('../modules/version_notice'), ['startVersionStatusCheck', 'flushVersionStatusOrHeader'], {
        startVersionStatusCheck: () => Promise.resolve(null),
        flushVersionStatusOrHeader: async () => {},
    });
}

class ProcessExit extends Error {
    constructor(readonly code: number | undefined) {
        super(`process.exit(${code ?? 0})`);
    }
}

function setConflict(status: ConflictStatus) {
    const { PATHS } = require('../modules/paths');
    const pidFile = PATHS.PROFILES.MONOLITHIC_PID;
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, status === 'running' ? '424242\n' : 'not-a-pid\n');

    const discovery = new NullProcessDiscovery();
    discovery.isAlive = () => true;
    discovery.readCmdline = () => 'node /root/DEXBot2/dist/unlock.js';
    discovery.readArgs = () => ['node', '/root/DEXBot2/dist/unlock.js'];
    setProcessDiscovery(discovery);
}

function pm2Calls(shim: { readCalls(): Pm2Call[] }): unknown[][] {
    return shim.readCalls().filter((call) => Array.isArray(call.args)).map((call) => call.args || []);
}

function pm2Actions(shim: { readCalls(): Pm2Call[] }, start: number): unknown[] {
    return pm2Calls(shim).slice(start).map((args) => args[0]);
}

async function assertBlocked(
    shim: { readCalls(): Pm2Call[] },
    status: ConflictStatus,
    operation: () => Promise<void>,
    rejection: 'throw' | 'processExit' = 'throw',
) {
    setConflict(status);

    const { PATHS } = require('../modules/paths');
    const ecosystemFile = PATHS.PROFILES.ECOSYSTEM_CONFIG_JS;
    fs.mkdirSync(path.dirname(ecosystemFile), { recursive: true });
    fs.writeFileSync(ecosystemFile, '// preserve me\n');

    const countersBefore = { ...counters };
    const callsBefore = pm2Calls(shim).length;
    let rejected = false;
    let exitCode: number | undefined;

    if (rejection === 'processExit') {
        const originalExit = process.exit;
        process.exit = ((code?: number) => { exitCode = code; throw new ProcessExit(code); }) as typeof process.exit;
        try {
            await operation();
        } catch (err) {
            if (err instanceof ProcessExit) rejected = true;
            else throw err;
        } finally {
            process.exit = originalExit;
        }
        assert.strictEqual(exitCode, 1);
    } else {
        try {
            await operation();
        } catch (err) {
            const conflictErr = err as { conflict: { status: ConflictStatus } };
            assert.ok(err instanceof MonolithicConflictError, `unexpected error: ${err instanceof Error ? err.stack : String(err)}`);
            assert.strictEqual(conflictErr.conflict.status, status, 'rejected conflict must preserve running vs unknown');
            rejected = true;
        }
    }

    assert.ok(rejected, 'operation should reject');
    assert.strictEqual(pm2Calls(shim).length, callsBefore, 'no PM2 commands should be spawned');
    assert.strictEqual(fs.readFileSync(ecosystemFile, 'utf8'), '// preserve me\n', 'ecosystem must not be rewritten');
    assert.deepStrictEqual(counters, countersBefore, 'no key, PM2, credential, or chain side effects');
}

async function runStage() {
    const shim = installPm2PathShim({ rules: [] });
    try {
        installModuleMocks();
        const {
            buildEcosystemApps,
            main,
            restartPM2Processes,
            reloadPM2Processes,
            ensureCredentialDaemonPM2,
            startManagedRuntimePM2,
            stopPM2Processes,
            deletePM2Processes,
        } = require('../pm2');

        const operations: Array<[string, () => Promise<void>]> = [
            ['restart <bot>', () => restartPM2Processes('AAA-BBB')],
            ['restart all', () => restartPM2Processes('all')],
            ['restart dexbot-cred', () => restartPM2Processes('dexbot-cred')],
            ['reload <bot>', () => reloadPM2Processes('AAA-BBB')],
            ['reload all', () => reloadPM2Processes('all')],
            ['ensureCredentialDaemonPM2', () => ensureCredentialDaemonPM2()],
            ['startManagedRuntimePM2', () => startManagedRuntimePM2({ apps: [] })],
        ];

        const mainOperations: Array<[string, () => Promise<void>]> = [
            ['dexbot pm2', () => main()],
            ['dexbot pm2 <bot>', () => main({ botNameFilter: 'AAA-BBB' })],
            ['dexbot pm2 claw-only', () => main({ clawOnly: true })],
        ];

        for (const status of ['running', 'unknown'] as ConflictStatus[]) {
            for (const [, operation] of operations) await assertBlocked(shim, status, operation);
            for (const [, operation] of mainOperations) await assertBlocked(shim, status, operation, 'processExit');
        }

        // Conflict cleanup is not blocked, and can never issue start/restart/
        // reload. (PM2 log/table output is irrelevant; inspect spawned verbs.)
        setConflict('running');
        let callsBefore = pm2Calls(shim).length;
        await stopPM2Processes('all');
        let actions = pm2Actions(shim, callsBefore);
        assert.ok(actions.length > 0, 'stop should reach PM2');
        assert.ok(actions.every((action) => action === 'stop'), `stop emitted ${actions.join(',')}`);

        callsBefore = pm2Calls(shim).length;
        await deletePM2Processes('all');
        actions = pm2Actions(shim, callsBefore);
        assert.ok(actions.length > 0, 'delete should reach PM2');
        assert.ok(actions.every((action) => action === 'delete'), `delete emitted ${actions.join(',')}`);

        const apps = buildEcosystemApps([{ name: 'AAA-BBB', active: true }], { includeUpdater: false });
        const botApp = apps.find((app: { name: string }) => app.name === 'AAA-BBB');
        assert.ok(botApp, 'bot app generated');
        assert.deepStrictEqual(botApp.stop_exit_codes, [CONFLICT_EXIT_CODE]);
        assert.strictEqual(botApp.autorestart, true, 'ordinary crashes remain restartable');

        console.log('PM2 monolithic conflict tests passed');
    } finally {
        resetProcessDiscovery();
        shim.restore();
    }
}

runEsmMockStages(['monolithic_conflict'], async () => {
    try {
        await runStage();
    } catch (err) {
        console.error(err);
        process.exit(1);
    }
});
