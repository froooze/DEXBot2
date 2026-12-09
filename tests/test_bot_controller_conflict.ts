/** Real child-process check: conflict exits before profile/key access. */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { CONFLICT_EXIT_CODE } = require('../modules/launcher/monolithic_conflict');

async function runStage() {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-bot-conflict-'));
    const profileRoot = path.join(tempRoot, 'profiles');
    const unlockScript = path.join(tempRoot, 'unlock.js');
    fs.mkdirSync(profileRoot, { recursive: true });
    fs.writeFileSync(unlockScript, 'setInterval(() => {}, 1000);\n');

    const monolithic = spawn(process.execPath, [unlockScript], { stdio: 'ignore' });
    try {
        await new Promise<void>((resolve, reject) => {
            monolithic.once('spawn', () => resolve());
            monolithic.once('error', reject);
        });

        assert.ok(monolithic.pid, 'temporary monolithic PID');
        fs.writeFileSync(path.join(profileRoot, 'monolithic.pid'), `${monolithic.pid}\n`, { mode: 0o600 });

        const result = spawnSync(process.execPath, [path.resolve(__dirname, '..', 'bot.js'), 'AAA-BBB'], {
            cwd: path.resolve(__dirname, '..', '..'),
            env: {
                ...process.env,
                DEXBOT_PROFILE_ROOT: profileRoot,
                DEXBOT_SKIP_PROFILE_VALIDATION: '1',
                DEXBOT_SKIP_VERSION_NOTICE: '1',
                BOT_NAME: '',
                PREFERRED_ACCOUNT: '',
            },
            encoding: 'utf8',
            timeout: 30000,
        });

        assert.ifError(result.error);
        assert.strictEqual(result.status, CONFLICT_EXIT_CODE, `stdout=${result.stdout}\nstderr=${result.stderr}`);
        const output = `${result.stdout}\n${result.stderr}`;
        assert.match(output, /already running outside PM2|another controller|cannot verify/);
        assert.match(output, /bot AAA-BBB startup/);
        assert.ok(!output.includes('Starting PM2 would put two controllers'), 'bot conflict must not claim PM2 was being started');
        assert.ok(!fs.existsSync(path.join(profileRoot, 'keys.json')), 'no key profile should be created');
        assert.ok(!fs.existsSync(path.join(profileRoot, 'bots.json')), 'bot profile must not be read/created on conflict');
        console.log('Bot controller conflict tests passed');
    } finally {
        monolithic.kill('SIGKILL');
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

runStage().catch((err) => {
    console.error(err);
    process.exit(1);
});
