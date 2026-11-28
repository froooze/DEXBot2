const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
// PATHS/Config snapshot profile locations at module load: isolate this launcher
// test in a temp root BEFORE requiring pm2.ts.
const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-pm2-dupe-'));
process.env.DEXBOT_PROFILE_ROOT = TEMP_ROOT;

console.log('Running PM2 logic tests');

const {
    buildCredentialDaemonApp,
    buildEcosystemApps,
    buildScopedChildEnv,
    countManagedBots,
    generateEcosystemConfig,
    isServiceApp,
    needsMarketAdapter,
    usesAmaGridPrice,
} = require('../pm2');
const { selectActiveBotEntries } = require('../modules/bot_settings');
const { PATHS } = require('../modules/paths');

assert.strictEqual(isServiceApp({ name: 'dexbot-cred' }), true, 'credential daemon should be treated as a service app');
assert.strictEqual(isServiceApp({ name: 'dexbot-update' }), true, 'updater should be treated as a service app');
assert.strictEqual(isServiceApp({ name: 'dexbot-adapter' }), true, 'adapter should be treated as a service app');
assert.strictEqual(isServiceApp({ name: 'AAA-BBB' }), false, 'bot processes should not be treated as service apps');
assert.strictEqual(usesAmaGridPrice({ gridPrice: 'ama' }), true, 'ama should require the market adapter');
assert.strictEqual(usesAmaGridPrice({ gridPrice: 'book' }), false, 'book should not require the market adapter');
assert.strictEqual(usesAmaGridPrice({ gridPrice: '  AMA4  ' }), true, 'ama4 matching should be case-insensitive');
assert.strictEqual(needsMarketAdapter([{ gridPrice: 'book' }, { gridPrice: null }]), false, 'non-AMA bots should not require the market adapter');
assert.strictEqual(needsMarketAdapter([{ gridPrice: 'book' }, { gridPrice: 'ama2' }]), true, 'any AMA bot should require the market adapter');
const adapterApp = buildEcosystemApps([{ name: 'AMA-BOT', gridPrice: 'ama' }], { includeUpdater: false })
    .find((app) => app.name === 'dexbot-adapter');
assert.ok(adapterApp, 'AMA bots should include the market adapter service');
assert.strictEqual(adapterApp.args, undefined, 'PM2 ecosystem should keep market adapter logging enabled by default');

assert.strictEqual(
    countManagedBots([
        { name: 'dexbot-cred' },
        { name: 'dexbot-adapter' },
        { name: 'dexbot-update' },
        { name: 'AAA-BBB' },
        { name: 'USD-BTS' },
    ]),
    2,
    'managed bot count should exclude service processes'
);

assert.deepStrictEqual(selectActiveBotEntries({ bots: [] }), [], 'empty bot config should remain empty');
assert.deepStrictEqual(
    selectActiveBotEntries({ bots: [{ name: 'AAA-BBB', active: false }, { name: '<bot>', active: true }] }),
    [{ name: '<bot>', active: true }],
    'inactive bots should be filtered out'
);
const clawOnlyApps = buildEcosystemApps([], { includeUpdater: false });
assert.deepStrictEqual(
    clawOnlyApps.map((app) => app.name),
    [],
    'claw-only ecosystem should not contain any bot-managed apps'
);

const credentialApp = buildCredentialDaemonApp({
    credentialEnv: {
        DEXBOT_CRED_BOOTSTRAP_PATH_FILE: '/tmp/test-bootstrap-path',
    },
});
assert.deepStrictEqual(
    credentialApp.env,
    {
        DEXBOT_CRED_DAEMON_SOCKET: credentialApp.env.DEXBOT_CRED_DAEMON_SOCKET,
        DEXBOT_CRED_DAEMON_READY_FILE: credentialApp.env.DEXBOT_CRED_DAEMON_READY_FILE,
        DEXBOT_CRED_BOOTSTRAP_PATH_FILE: '/tmp/test-bootstrap-path',
    },
    'credential bootstrap env should only be attached to dexbot-cred'
);
assert.strictEqual(credentialApp.autorestart, false, 'credential daemon should require a fresh unlock after stop/crash');
assert.strictEqual(credentialApp.merge_logs, true, 'credential daemon should merge logs into its single out_file like managed apps');
process.env.TEST_PM2_SECRET = 'should-not-leak';
const scopedEnv = buildScopedChildEnv({ extra: { DEXBOT_CRED_BOOTSTRAP_PATH_FILE: '/tmp/test-bootstrap-path' } });
delete process.env.TEST_PM2_SECRET;
assert.strictEqual(scopedEnv.TEST_PM2_SECRET, undefined, 'scoped child env should not forward arbitrary parent secrets');
assert.strictEqual(scopedEnv.DEXBOT_CRED_BOOTSTRAP_PATH_FILE, '/tmp/test-bootstrap-path', 'scoped child env should keep explicit launcher extras');
assert.strictEqual(
    buildEcosystemApps([{ name: 'AAA-BBB' }], { includeUpdater: false, credentialEnv: { DEXBOT_CRED_BOOTSTRAP_PATH_FILE: '/tmp/test-bootstrap-path' } })
        .find((app) => app.name === 'AAA-BBB').env,
    undefined,
    'bot apps should not receive credential bootstrap env'
);

// The PM2 path used to skip validation entirely: a duplicate account+market
// pair must abort before the ecosystem is generated/started, with the same
// issue text the monolithic launcher uses.
{
    const duplicateBots = [
        { name: 'GRID-A', active: true, preferredAccount: 'account-one', assetA: 'BTS', assetB: 'USD' },
        { name: 'GRID-B', active: true, preferredAccount: 'account-one', assetA: 'usd', assetB: 'bts' },
    ];
    fs.mkdirSync(path.dirname(PATHS.PROFILES.BOTS_JSON), { recursive: true });
    fs.writeFileSync(PATHS.PROFILES.BOTS_JSON, JSON.stringify({ bots: duplicateBots }, null, 2));
    assert.throws(
        () => generateEcosystemConfig({ exitOnError: false }),
        (err: Error) => /both trade account/.test(err.message) && !/Error reading bots\.json/.test(err.message),
        'PM2 must report the duplicate pair, not mislabel valid-but-unsafe config as unreadable'
    );
    assert.strictEqual(
        fs.existsSync(PATHS.PROFILES.ECOSYSTEM_CONFIG_JS),
        false,
        'no ecosystem config should be written for an unsafe active set'
    );

    fs.writeFileSync(PATHS.PROFILES.BOTS_JSON, JSON.stringify({ bots: [duplicateBots[0]] }, null, 2));
    const apps = generateEcosystemConfig({ exitOnError: false });
    assert.ok(apps.some((app) => app.name === 'GRID-A'), 'a safe active set must still generate normally');
    fs.rmSync(TEMP_ROOT, { recursive: true, force: true });
}

console.log('PM2 logic tests passed');
process.exit(0);
