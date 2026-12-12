#!/usr/bin/env node

/**
 * DEXBot2 Auto-Update Script
 *
 * Supports two installation layouts:
 *
 * 1. Git checkout:
 *    - Fetches from configured remote repository
 *    - Detects if updates are available
 *    - Handles branch switching if needed
 *    - Reinstalls npm dependencies and rebuilds TypeScript sources
 *
 * 2. Package install (npm / pnpm / yarn):
 *    - Classifies the exact layout via scripts/update_layout.ts
 *    - Compares the installed version against the npm registry
 *    - npm global: runs `npm install -g <pkg>@<latest>` in place (its package
 *      directory is stable across reinstalls), then verifies version + dist/
 *    - local / linked / pnpm / yarn: NOT replaced in place (the parent
 *      lockfile owns a local dep; pnpm/yarn global trees are
 *      content-addressed and version-hashed). Update is refused with the exact
 *      command to run instead.
 *    - Skips the git and local build steps (published packages are pre-built)
 *    - Resolves the manager CLI next to the running Node (process.execPath) so
 *      a version-manager (nvm/fnm/volta) PATH mismatch is not a false failure
 *
 * Shared tail for both layouts:
 * - Selectively restarts active runtime processes
 * - Gracefully handles missing files or PM2
 *
 * Configuration:
 * - Repository URL: Hardcoded in modules/constants.ts (UPDATER.REPOSITORY_URL)
 * - Target branch: Configurable in constants.ts (UPDATER.BRANCH), supports 'auto' for auto-detection
 *
 * Exit codes:
 * - 0: Update completed successfully (or already up-to-date)
 * - 1: Update failed (with error details printed)
 *
 * Usage: node dist/scripts/update.js
 */

import { execSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { sendControlCommand } from '../modules/launcher/supervisor_control.js';
import { findMissingDistEntries, inspectDistBundle } from './update_dist_freshness.js';
import { redactRemoteUrl, shouldSwitchRemoteToHttps } from '../modules/git_remote_url.js';
import {
    classifyInstallLayout,
    globalInstallArgs,
    globalInstallCommand,
    parseVersionLine,
    type GlobalRoots,
    type InstallLayout,
    type PackageManager,
} from './update_layout.js';

// Import update configuration from constants
// Contains: REPOSITORY_URL, BRANCH, BUILD_DIR settings
import { UPDATER, BUILD_DIR } from '../modules/constants.js';
import { PATHS } from '../modules/paths.js';
import { Config } from '../modules/config.js';
import { getStorage } from '../modules/storage/index.js';
const { readJSON } = getStorage();
import { getErrorMessage } from '../modules/utils/errors.js';
import { CLI_COLORS } from '../modules/cli_colors.js';


const UPDATE_COLORS = {
    reset: CLI_COLORS.reset,
    ok: CLI_COLORS.brightGreen,
    warn: CLI_COLORS.yellowBold,
    error: CLI_COLORS.boldRed,
};

function colorUpdateOutput(text: string, color: string, stream: NodeJS.WriteStream = process.stdout) {
    return stream.isTTY && !Config.NO_COLOR
        ? `${color}${text}${UPDATE_COLORS.reset}`
        : text;
}

/**
 * log: Output timestamped update log message
 *
 * Formats: [ISO_TIMESTAMP] [UPDATE] message
 *
 * @param {string} msg - Message to log
 */
function log(msg: string) {
    console.log(`[${new Date().toISOString()}] [UPDATE] ${msg}`);
}

function logSuccess(msg: string) {
    console.log(colorUpdateOutput(`[${new Date().toISOString()}] [UPDATE] ${msg}`, UPDATE_COLORS.ok));
}

function updateError(msg: string): string {
    return colorUpdateOutput(msg, UPDATE_COLORS.error, process.stderr);
}

/**
 * runIn: Execute shell command in a given working directory with error handling
 *
 * Runs command with inherited stdio so user sees full output.
 * Throws error if command fails, breaking update process.
 *
 * @param {string} cwd - Working directory for the command
 * @param {string} cmd - Shell command to execute
 * @throws {Error} If command exits with non-zero status
 */
function runIn(cwd: string, cmd: string) {
    log(`Executing: ${cmd}`);
    try {
        execSync(cmd, { stdio: 'inherit', cwd });
    } catch (err) {
        console.error(updateError(`[ERROR] Command failed: ${cmd}`));
        throw err;
    }
}

/**
 * run: Execute shell command in the project root with error handling
 *
 * Runs command with inherited stdio so user sees full output.
 * Throws error if command fails, breaking update process.
 *
 * @param {string} cmd - Shell command to execute
 * @throws {Error} If command exits with non-zero status
 */
function run(cmd: string) {
    runIn(PATHS.PROJECT_ROOT, cmd);
}

/**
 * runGitRemoteCommand: run a `git remote …` mutation via argv (no shell, so
 * a configured URL containing spaces or shell metacharacters cannot break
 * out), logging only the redacted display form. Throws on failure.
 */
function runGitRemoteCommand(args: string[], display: string) {
    log(`Executing: git ${display}`);
    gitRun(args, display);
}

/**
 * gitRun: argv-form git with inherited stdio (the `run()` equivalent for
 * git). Every git invocation in the updater goes through the resolved
 * binary (`resolveGitBinary`) as argv — never a shell string — so PATH
 * hijacking via relative/empty entries and shell interpolation of branch
 * names/URLs are both out of the picture. Throws on failure.
 */
function gitRun(args: string[], display?: string) {
    const label = display ?? args.join(' ');
    const res = spawnCli(resolveGitBinary(), args, { stdio: 'inherit', cwd: PATHS.PROJECT_ROOT });
    if (res.error || res.status !== 0) {
        console.error(updateError(`[ERROR] Command failed: git ${label}`));
        throw res.error ?? new Error(`Command failed: git ${label}`);
    }
}

/** gitOutput: argv-form git capturing stdout; throws on failure. */
function gitOutput(args: string[]): string {
    const res = spawnCli(resolveGitBinary(), args, { encoding: 'utf8', cwd: PATHS.PROJECT_ROOT });
    if (res.error) throw res.error;
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} failed (exit ${res.status})`);
    return String(res.stdout ?? '');
}

/** gitTry: argv-form git that swallows failure (the old `2>/dev/null` sites). */
function gitTry(args: string[]): boolean {
    const res = spawnCli(resolveGitBinary(), args, { encoding: 'utf8', cwd: PATHS.PROJECT_ROOT });
    return !res.error && res.status === 0;
}

// ── npm-install helpers ──────────────────────────────────────────────

function readPackageJson(root: string): Record<string, unknown> | null {
    try {
        return readJSON(path.join(root, 'package.json')) as Record<string, unknown>;
    } catch (_) {
        return null;
    }
}

function readPackageVersion(root: string): string {
    const pkg = readPackageJson(root);
    return typeof pkg?.version === 'string' ? pkg.version : '';
}

function readPackageName(root: string): string {
    const pkg = readPackageJson(root);
    return typeof pkg?.name === 'string' && pkg.name ? pkg.name : 'dexbot';
}

/**
 * compareVersions: Minimal semver comparison for major.minor.patch strings.
 *
 * Returns a negative number when a < b, zero when equal, positive when a > b.
 * Prerelease/build suffixes are ignored (sufficient for update detection).
 */
function compareVersions(a: string, b: string): number {
    const na = a.split('.').map((n) => parseInt(n, 10) || 0);
    const nb = b.split('.').map((n) => parseInt(n, 10) || 0);
    const len = Math.max(na.length, nb.length);
    for (let i = 0; i < len; i++) {
        const va = na[i] ?? 0;
        const vb = nb[i] ?? 0;
        if (va !== vb) return va < vb ? -1 : 1;
    }
    return 0;
}

/**
 * spawnCli: spawn a package-manager CLI portably.
 *
 * On Windows the manager is a `.cmd`/`.bat` shim that CreateProcess cannot
 * launch directly, and Node's `shell: true` joins the file path into the
 * command line without quoting — which breaks the very common
 * `C:\Program Files\nodejs\npm.cmd`. Route through `cmd.exe /c` with every
 * argument explicitly quoted so spaces and the shim both survive.
 */
function spawnCli(bin: string, args: string[], opts: Parameters<typeof spawnSync>[2]) {
    if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(bin)) {
        const quote = (s: string) => `"${s.replace(/"/g, '""')}"`;
        const line = [quote(bin), ...args.map(quote)].join(' ');
        return spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', line], opts);
    }
    return spawnSync(bin, args, opts);
}

/**
 * getLatestVersion: Query npm for the latest published version.
 *
 * Uses the npm CLI that belongs to the *running* Node (resolved next to
 * process.execPath) rather than whatever `npm` is first on PATH. A Node
 * version manager (nvm/fnm/volta) can put a different Node's npm on PATH,
 * whose global root does not contain this package — the mismatch that used to
 * reject perfectly valid global installs.
 *
 * Returns '' when the registry cannot be reached; callers then install
 * `@latest` and verify the result instead of failing the whole update.
 */
function getLatestVersion(pkgName: string): string {
    const res = spawnCli(resolveManagerBinary('npm'), ['view', pkgName, 'version'], { encoding: 'utf8' });
    if (res.error || res.status !== 0) return '';
    return parseVersionLine(String(res.stdout || ''));
}

/**
 * Resolve a path to its real filesystem location, falling back to the
 * lexical path when realpath fails (e.g. a missing intermediate component).
 */
function realpathSafe(p: string): string {
    try {
        return fs.realpathSync.native(p);
    } catch {
        try {
            return fs.realpathSync(p);
        } catch {
            return p;
        }
    }
}

/**
 * resolveManagerBinary: Find a package manager CLI.
 *
 * Prefers the binary next to the running Node (process.execPath), which is
 * what makes version-manager installs work: the npm beside the running node
 * necessarily shares its global root. Falls back to the bare name so the PATH
 * is used when the launcher layout is unusual (npx, shims).
 */
function resolveManagerBinary(manager: PackageManager): string {
    const dir = path.dirname(process.execPath);
    const candidates = process.platform === 'win32'
        ? [`${manager}.cmd`, `${manager}.exe`, manager]
        : [manager];
    for (const candidate of candidates) {
        const full = path.join(dir, candidate);
        if (fs.existsSync(full)) return full;
    }
    return manager;
}

/**
 * resolveGitBinary: Find the git CLI for argv spawning.
 *
 * Bare `git` works for spawnSync on POSIX and for git.exe installs, but on
 * Windows git may exist only as a `.cmd`/`.bat` shim, which spawnCli can
 * only route through cmd.exe when the shim filename is explicit. Walk PATH
 * on Windows (an empty component means the current directory, as in
 * Windows search semantics), restricting to extensions spawnCli can launch
 * and preferring a real `git.exe` so the cmd.exe shim path — where %VAR%
 * in arguments would expand — is taken only when no git.exe is on PATH.
 * Falls back to the bare name when nothing matches.
 */
function resolveGitBinary(): string {
    if (process.platform !== 'win32') return 'git';
    const exts = ['.exe', '.cmd', '.bat', '.com'];
    // Only absolute PATH entries are considered: an empty component means
    // "current directory" in Windows search semantics and a relative entry
    // resolves against wherever the process happens to run — both would
    // let a planted repo-root `git.exe`/`git.cmd` execute merely because
    // the updater chdirs to the project root. Skipping them is the safe
    // default (a real git install is on an absolute PATH entry).
    const dirs = (process.env.PATH || '').split(';').filter((dir) => dir && path.isAbsolute(dir));
    // Extension-outer: a git.exe anywhere on PATH wins over an earlier
    // directory's .cmd shim, so the cmd.exe route is a last resort.
    for (const ext of exts) {
        for (const dir of dirs) {
            const candidate = path.join(dir, `git${ext}`);
            try {
                fs.accessSync(candidate, fs.constants.X_OK);
                return candidate;
            } catch (_) {}
        }
    }
    // No absolute PATH entry carries git: fall back to the well-known
    // install locations before the bare name (whose Windows search order
    // puts the current directory — the project root here — ahead of PATH).
    const wellKnown = [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd', 'git.exe'),
        path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'cmd', 'git.exe'),
        ...(process.env.LOCALAPPDATA ? [path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe')] : []),
    ];
    for (const candidate of wellKnown) {
        try {
            fs.accessSync(candidate, fs.constants.X_OK);
            return candidate;
        } catch (_) {}
    }
    return 'git';
}

/** Last non-empty line of a CLI query, or '' when the command fails. */
function queryCliLine(bin: string, args: string[]): string {
    try {
        const res = spawnCli(bin, args, { encoding: 'utf8' });
        if (res.error || res.status !== 0) return '';
        const lines = String(res.stdout || '').split('\n').map((l) => l.trim()).filter(Boolean);
        return lines.length > 0 ? lines[lines.length - 1] : '';
    } catch (_) {
        return '';
    }
}

/**
 * collectGlobalRoots: Ask each manager where its global tree lives.
 *
 * Any query may fail (CLI missing, pnpm refusing when its bin dir is off
 * PATH) — the classifier falls back to path signatures for those. Roots are
 * realpath'd so a symlinked prefix compares equal to the already-realpath'd
 * PROJECT_ROOT.
 */
function collectGlobalRoots(npmRootKnown?: string): GlobalRoots {
    const npmRoot = npmRootKnown ?? queryCliLine(resolveManagerBinary('npm'), ['root', '-g']);
    const pnpmRoot = queryCliLine(resolveManagerBinary('pnpm'), ['root', '-g']);
    const yarnDir = queryCliLine(resolveManagerBinary('yarn'), ['global', 'dir']);
    return {
        npm: npmRoot ? realpathSafe(npmRoot) : '',
        pnpm: pnpmRoot ? realpathSafe(pnpmRoot) : '',
        yarn: yarnDir ? realpathSafe(path.join(yarnDir, 'node_modules')) : '',
    };
}

/**
 * detectInstallLayout: classify the install, probing only what is needed.
 *
 * An npm-global match settles the layout without spawning pnpm/yarn: invoking
 * pnpm can trigger a corepack download or hit a broken shim on first run, and
 * there is no reason to pay for that when npm already matched. Non-npm layouts
 * fall through to the full probe (required for pnpm/yarn root comparison).
 */
function detectInstallLayout(pkgName: string): InstallLayout {
    const npmRoot = queryCliLine(resolveManagerBinary('npm'), ['root', '-g']);
    const npmOnly = classifyInstallLayout(
        PATHS.PROJECT_ROOT,
        { npm: npmRoot ? realpathSafe(npmRoot) : '', pnpm: '', yarn: '' },
        pkgName
    );
    if (npmOnly.kind === 'npm-global') return npmOnly;
    return classifyInstallLayout(PATHS.PROJECT_ROOT, collectGlobalRoots(npmRoot), pkgName);
}

/**
 * runProgram: Spawn a CLI with inherited stdio, throwing on failure.
 *
 * An argv array (not a shell string) keeps paths with spaces intact; spawnCli
 * handles the Windows `.cmd` shim case.
 */
function runProgram(cwd: string, bin: string, args: string[]) {
    log(`Executing: ${bin} ${args.join(' ')}`);
    const res = spawnCli(bin, args, { stdio: 'inherit', cwd });
    if (res.error || res.status !== 0) {
        console.error(updateError(`[ERROR] Command failed: ${bin} ${args.join(' ')}`));
        throw res.error ?? new Error(`Command exited with status ${res.status}`);
    }
}

function readLivePidFile(filePath: string): number {
    if (!fs.existsSync(filePath)) return 0;

    try {
        const pid = Number(fs.readFileSync(filePath, 'utf8').trim());
        if (!Number.isInteger(pid) || pid <= 0) return 0;
        process.kill(pid, 0);
        return pid;
    } catch (_) {
        return 0;
    }
}

function detectMonolithicRuntime() {
    const wrapperPid = readLivePidFile(PATHS.PROFILES.MONOLITHIC_PID);
    if (!wrapperPid) return null;

    const detected = { wrapperPid, botPid: readLivePidFile(PATHS.PROFILES.MONOLITHIC_BOT_PID), botNames: [] as string[] };
    try {
        const info = readJSON(PATHS.PROFILES.MONOLITHIC_BOT_INFO);
        if (Array.isArray(info.botNames)) {
            detected.botNames = info.botNames.map((name: unknown) => String(name));
        } else if (info.botName) {
            detected.botNames = [String(info.botName)];
        }
    } catch (_) {}
    return detected;
}

function detectAnyMonolithicFiles() {
    return fs.existsSync(PATHS.PROFILES.MONOLITHIC_PID)
        || fs.existsSync(PATHS.PROFILES.MONOLITHIC_BOT_INFO)
        || fs.existsSync(PATHS.PROFILES.MONOLITHIC_CRED_PID);
}

function restartMonolithicRuntime(monolithic: { wrapperPid?: unknown; botPid?: unknown; botNames: string[] }) {
    const details = [
        `wrapper PID ${monolithic.wrapperPid}`,
        monolithic.botPid ? `bot PID ${monolithic.botPid}` : null,
        monolithic.botNames.length ? `bots: ${monolithic.botNames.join(', ')}` : null,
    ].filter(Boolean).join('; ');

    log(`Monolithic runtime detected (${details}). Restarting via SIGUSR2...`);
    try {
        const lockRaw = fs.readFileSync(PATHS.MARKET_ADAPTER.LOCK_FILE, 'utf8').trim();
        const info = JSON.parse(lockRaw);
        const adapterPid = Number(info.pid);
        if (Number.isInteger(adapterPid) && adapterPid > 0) {
            try { process.kill(adapterPid, 'SIGTERM'); } catch (_) {}
        }
    } catch (_) {}
    try { process.kill(Number(monolithic.wrapperPid), 'SIGUSR2'); } catch (_) {}
}

/**
 * Start the monolithic daemon by invoking `dexbot start`.
 *
 * Returns true only when the unlock command exited successfully. In
 * non-interactive (non-TTY) mode the function prints a manual-start hint
 * and returns false; the caller can then surface its own fallback message.
 * On a thrown error (e.g. wrong password, user cancellation) the function
 * logs a warning and returns false.
 */
function startMonolithicRuntime() {
    const unlockPath = fs.existsSync(path.join(PATHS.PROJECT_ROOT, BUILD_DIR, 'unlock.js'))
        ? path.join(PATHS.PROJECT_ROOT, BUILD_DIR, 'unlock.js')
        : path.join(PATHS.PROJECT_ROOT, 'unlock.js');
    const isTTY = process.stdin && process.stdin.isTTY;
    if (!isTTY) {
        console.log(colorUpdateOutput(
            '\n⚠️  Monolithic daemon was running before update but cannot be auto-started\n' +
            '   in non-interactive mode (no TTY).\n' +
            '   To start it manually:\n' +
            '     dexbot start\n' +
            '   (or with --headless --password-file <path> for automation)\n',
            UPDATE_COLORS.warn,
        ));
        return false;
    }
    log('Starting monolithic daemon (dexbot start)...');
    try {
        execSync(`node "${unlockPath}"`, {
            cwd: PATHS.PROJECT_ROOT,
            stdio: 'inherit',
        });
        logSuccess('Monolithic daemon started.');
        return true;
    } catch (err) {
        log(`Warning: Could not auto-start monolithic daemon (${getErrorMessage(err)}). Start manually with: dexbot start`);
        return false;
    }
}

function hasLocalChanges() {
    try {
        const tracked = gitOutput(['diff', '--name-only']).trim();
        if (tracked) return true;
        const untracked = gitOutput(['ls-files', '--others', '--exclude-standard']).trim();
        return !!untracked;
    } catch (_) {
        return false;
    }
}

/**
 * Resolve a stash ref (e.g. `stash@{0}`) for a given stash message.
 *
 * Capturing the ref by message — rather than always using `stash@{0}` —
 * makes the apply+drop pair robust against any other stash operation that
 * may occur between push and pop (e.g. an external tool, hook, or operator
 * action). Falls back to `stash@{0}` if the lookup fails so the script
 * still attempts a restore.
 */
function resolveStashRef(message: string): string {
    try {
        const list = gitOutput(['stash', 'list', '--format=%gd %gs']).trim();
        if (list) {
            for (const line of list.split('\n')) {
                if (line.includes(message)) {
                    return line.split(' ')[0];
                }
            }
        }
    } catch (_) {
        log('Debug: Could not enumerate stash list to resolve stash ref. Falling back to stash@{0}.');
    }
    return 'stash@{0}';
}

/**
 * needsDepsInstall: post-pull check whether `npm install` is required.
 *
 * Only pre-state is the starting commit SHA (captured before
 * checkout/pull, passed in); the decision itself happens after the pull:
 * - `node_modules` missing or without npm's hidden lockfile (broken tree)
 *   -> install.
 * - `package.json`/`package-lock.json` changed since the pre-update
 *   commit (covers branch switch + pull) -> install.
 * - those files dirty in the worktree (e.g. stash-restored local edits)
 *   -> install (fail-open).
 * Fail-open (true) on any git error so a broken check never skips a
 * needed install.
 */
function needsDepsInstall(preUpdateHead: string): boolean {
    if (!fs.existsSync(path.join(PATHS.PROJECT_ROOT, 'node_modules'))
        || !fs.existsSync(path.join(PATHS.PROJECT_ROOT, 'node_modules', '.package-lock.json'))) {
        log('node_modules missing or incomplete — dependencies need install.');
        return true;
    }
    // Diff since the pre-update commit: covers branch switch + pull.
    // Falls back to HEAD@{1} when the SHA capture failed.
    const baseRef = preUpdateHead || 'HEAD@{1}';
    try {
        const pulled = gitOutput(['diff', '--name-only', baseRef, 'HEAD', '--', 'package.json', 'package-lock.json']).trim();
        if (pulled) {
            log(`Dependency manifests changed in pull: ${pulled.split('\n').join(', ')}`);
            return true;
        }
    } catch (_) {
        return true;
    }
    try {
        const dirty = gitOutput(['status', '--porcelain', '--', 'package.json', 'package-lock.json']).trim();
        if (dirty) {
            log('Dependency manifests have local modifications — dependencies need install.');
            return true;
        }
    } catch (_) {
        return true;
    }
    return false;
}

/**
 * Eject the production incremental build cache so the next `tsc` re-emits every
 * output. An intact `.tsbuildinfo` makes tsc skip outputs it believes are
 * current — including a file deleted or replaced out of band — so a full
 * rebuild is the only way to guarantee `dist/` matches the sources.
 */
function ejectIncrementalBuildCache() {
    const cache = path.join(PATHS.PROJECT_ROOT, 'node_modules', '.cache', 'tsc-prod.tsbuildinfo');
    if (!fs.existsSync(cache)) return;
    try {
        fs.rmSync(cache, { force: true });
        log(`Removed ${path.relative(PATHS.PROJECT_ROOT, cache)} to force a full TypeScript rebuild.`);
    } catch (err) {
        log(`Warning: Could not remove the incremental build cache (${getErrorMessage(err)}).`);
    }
}

async function detectIsolatedSupervisor(): Promise<Record<string, unknown> | null> {
    try {
        const resp = await sendControlCommand({ cmd: 'status' }) as { ok?: boolean; status?: Record<string, unknown> } | null;
        return resp?.ok ? resp.status || {} : null;
    } catch (_) {
        return null;
    }
}

async function restartActiveIsolatedProcesses() {
    const status = await detectIsolatedSupervisor();
    if (!status) {
        return false;
    }

    const runningNames = Object.entries(status)
        .filter(([name, info]) => name !== 'dexbot-update' && Boolean(info) && (info as { status?: unknown }).status === 'running')
        .map(([name]) => name);

    if (runningNames.length === 0) {
        log('No active isolated processes are currently running. Skipping supervisor restart.');
        return true;
    }

    log(`Active isolated processes detected: ${runningNames.join(', ')}`);
    await sendControlCommand({ cmd: 'restart-running' });
    return true;
}

// ── Shared update tail (both git and npm layouts) ────────────────────

/**
 * Snapshot pre-update runtime state BEFORE touching code (git pull or
 * `npm install -g`). The daemon may shut down during the operation (e.g.
 * a prepare hook or build), erasing its PID file. By capturing state up
 * front, we can still restart it after the update completes.
 */
function snapshotMonolithicState() {
    const monolithicWasRunning = !!detectMonolithicRuntime();
    const hadMonolithicFiles = detectAnyMonolithicFiles();
    if (monolithicWasRunning) {
        log('Monolithic daemon detected running before update. Will restart after update.');
    } else if (hadMonolithicFiles) {
        log('Monolithic PID/file artifacts found but daemon is not alive. Will attempt restart after update.');
    }
    return { monolithicWasRunning, hadMonolithicFiles };
}

/**
 * Absolute file:// URL of the freshly built pm2.js. Prefers dist/ and falls
 * back to the source-tree shim when no build output exists.
 */
function resolvePm2ModuleUrl(): string {
    const distPath = path.join(PATHS.PROJECT_ROOT, BUILD_DIR, 'pm2.js');
    const pm2Path = fs.existsSync(distPath)
        ? distPath
        : path.join(PATHS.PROJECT_ROOT, 'pm2.js');
    return pathToFileURL(pm2Path).href;
}

/**
 * Regenerate the PM2 ecosystem config so profiles/ecosystem.config.cjs
 * reflects the current bots.json state (including dexbot-adapter and
 * dexbot-update service apps).
 *
 * This MUST run in a fresh process. The updater loaded the pre-pull copies of
 * modules/paths.js, config.js, constants.js, ... at startup, and Node's ESM
 * registry is keyed by resolved URL for the process lifetime. Rewriting dist/
 * via `npm run build` does not evict those cached modules, so importing the
 * freshly built dist/pm2.js in-process resolves its static imports back to
 * the stale cached copies. That surfaces as build-fresh-but-import-broken
 * errors such as "does not provide an export named 'printRelocationNotices'".
 * A child process starts with an empty registry and sees the new build.
 */
async function regenerateEcosystemConfig() {
    log('Regenerating PM2 ecosystem config...');
    try {
        const moduleUrl = resolvePm2ModuleUrl();
        const script = [
            `import(${JSON.stringify(moduleUrl)})`,
            '  .then((m) => m.generateEcosystemConfig({ clawOnly: false, exitOnError: false }))',
            '  .catch((err) => { console.error(err && err.stack ? err.stack : String(err)); process.exit(1); });',
        ].join('\n');
        const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
            stdio: 'inherit',
            cwd: PATHS.PROJECT_ROOT,
        });
        if (result.error) throw result.error;
        if (result.status !== 0) {
            throw new Error(`ecosystem generator exited with code ${result.status}`);
        }
        log('Ecosystem config regenerated successfully.');
    } catch (err) {
        log(`Warning: Ecosystem config regeneration failed (${getErrorMessage(err)}). Continuing with existing config.`);
    }
}

/**
 * Evaluate `needsMarketAdapter(runningActiveBots)` from the freshly built
 * dist/pm2.js in a child process. Importing pm2.js in-process after the build
 * is unsafe for the same ESM-cache reason documented on
 * regenerateEcosystemConfig(): its link against the cached pre-pull
 * modules/paths.js can fail even though dist/ is fresh.
 */
function pm2NeedsMarketAdapter(runningActiveBots: Array<{ active?: unknown; name?: string }>): boolean {
    const moduleUrl = resolvePm2ModuleUrl();
    const script =
        `import(${JSON.stringify(moduleUrl)})` +
        `.then((m) => { process.stdout.write(m.needsMarketAdapter(${JSON.stringify(runningActiveBots)}) ? 'true' : 'false'); })` +
        `.catch((err) => { console.error(err && err.stack ? err.stack : String(err)); process.exit(1); });`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'pipe', 'inherit'],
        cwd: PATHS.PROJECT_ROOT,
        encoding: 'utf8',
    });
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`pm2 helper exited with code ${result.status}`);
    return (result.stdout || '').trim() === 'true';
}

/**
 * Restart active runtime processes after an update so the new code is picked
 * up. Handles, in order of preference:
 * - Monolithic daemon (SIGUSR2 restart)
 * - Isolated supervisor (control-command restart)
 * - PM2 selective restart from bots.json
 * - Fallback auto-start of a monolithic daemon that died during the update
 * Never touches dexbot-cred through bulk PM2 actions.
 */
async function restartActiveRuntimes({ monolithicWasRunning, hadMonolithicFiles }: { monolithicWasRunning: boolean; hadMonolithicFiles: boolean }) {
    let restarted = false;
    log('Restarting active runtime processes...');
    try {
        if (Config.DEXBOT_UPDATE_SKIP_RELOAD) {
            log('Restart skipped (managed by launcher).');
            restarted = true;
        } else {
            const monolithic = detectMonolithicRuntime();
            if (monolithic) {
                restartMonolithicRuntime(monolithic);
                restarted = true;
            } else if (await restartActiveIsolatedProcesses()) {
                log('Isolated supervisor runtime restarted.');
                restarted = true;
            } else {
                const BOTS_FILE = PATHS.PROFILES.BOTS_JSON;
                if (fs.existsSync(BOTS_FILE)) {
                    const raw = fs.readFileSync(BOTS_FILE, 'utf8');
                    const stripped = raw.replace(/\/\*(?:.|[\r\n])*?\*\//g, '').replace(/(^|\s*)\/\/.*$/gm, '');
                    const config = JSON.parse(stripped) as { bots?: Array<{ active?: unknown; name?: string }> };

                    const activeInConfig = (config.bots || [])
                        .filter((b) => b.active !== false)
                        .map((b) => b.name)
                        .filter((name): name is string => !!name);

                    if (activeInConfig.length > 0) {
                        let runningProcesses: string[] = [];
                        let pm2Usable = true;
                        try {
                            const output = execSync('pm2 jlist').toString().trim();
                            const jsonStart = output.indexOf('[');
                            if (jsonStart !== -1) {
                                const jsonPart = output.substring(jsonStart);
                                const parsed = JSON.parse(jsonPart);
                                runningProcesses = (parsed as Array<{ name?: string }>).map((p) => String(p.name ?? '')).filter(Boolean);
                            } else {
                                log('Warning: PM2 jlist output did not contain JSON array.');
                            }
                        } catch (e) {
                            // pm2 is not installed (or not usable). Config-active
                            // bots are not proof of running processes, so don't
                            // fabricate a process list — skip PM2-managed restarts
                            // and leave `restarted` false so the monolithic
                            // auto-start fallback / manual-start notice applies.
                            log('Warning: PM2 process list unavailable (is pm2 installed?). Skipping PM2-managed restarts.');
                            pm2Usable = false;
                        }

                        if (pm2Usable) {
                            const botsToRestart = activeInConfig.filter((name: string) => (runningProcesses as string[]).includes(name));
                            const activeBots = (config.bots || []).filter((b) => b.active !== false);
                            const runningActiveBots = activeBots.filter((b) => (runningProcesses as string[]).includes(String(b.name)));
                            const marketAdapterRequired = pm2NeedsMarketAdapter(runningActiveBots);

                            const serviceAppsToRestart: string[] = marketAdapterRequired ? ['dexbot-adapter'] : [];
                            const servicesToRestart: string[] = serviceAppsToRestart.filter((name: string) => (runningProcesses as string[]).includes(name));
                            const allToRestart: string[] = [...botsToRestart, ...servicesToRestart];

                            if (allToRestart.length > 0) {
                                log(`Active processes detected: ${allToRestart.join(', ')}`);
                                let restartOk = false;
                                for (const name of allToRestart) {
                                    try {
                                        run(`pm2 restart "${name}"`);
                                        restartOk = true;
                                    } catch (e) {
                                        log(`Warning: Failed to restart process "${name}" (it might not be running).`);
                                    }
                                }
                                if (restartOk) {
                                    restarted = true;
                                } else {
                                    log('Warning: none of the PM2 restart attempts succeeded.');
                                }
                            } else {
                                log('No active processes currently running in PM2. Skipping restart.');
                            }

                            if (marketAdapterRequired && !runningProcesses.includes('dexbot-adapter')) {
                                log('dexbot-adapter is required by an AMA-grid bot but not running. Starting from ecosystem...');
                                try {
                                    run(`pm2 start "${PATHS.PROFILES.ECOSYSTEM_CONFIG_JS}" --only dexbot-adapter`);
                                } catch (e) {
                                    log('Warning: Failed to start dexbot-adapter from ecosystem config.');
                                }
                            }
                        }
                    } else {
                        log('No active bots found in config.');
                    }
                } else {
                    log(`Warning: ${PATHS.PROFILES.BOTS_JSON} not found, skipping selective restart.`);
                }
            }
        }
    } catch (err) {
        log(`Warning: runtime restart logic failed (${getErrorMessage(err)}). Skipping bulk restart to avoid touching dexbot-cred.`);
    }

    // Fallback restart for monolithic daemon that died during the update
    if (!restarted && !Config.DEXBOT_UPDATE_SKIP_RELOAD) {
        if (monolithicWasRunning || hadMonolithicFiles) {
            log('Monolithic daemon was detected before update but is no longer running. Auto-starting...');
            if (startMonolithicRuntime()) {
                restarted = true;
            } else {
                log('Auto-start did not succeed; the manual-start instructions below apply.');
            }
        }
    }

    if (!restarted) {
        console.log(colorUpdateOutput(
            '\n⚠️  No active runtime was restarted.\n' +
            '   If the daemon was running before, start it manually from a terminal:\n' +
            '     dexbot start\n' +
            '   (will prompt for master password; add --foreground for interactive mode)\n' +
            '   For non-interactive automation:\n' +
            '     dexbot start --headless --password-file <path>\n',
            UPDATE_COLORS.warn,
        ));
    }
}

/**
 * Fail loudly when the post-build bundle is incomplete or still lags its
 * source. `dist/dexbot.js` matters here: the CLI alias table lives in it, and
 * the previous single-marker guard never looked at it.
 */
function assertDistBundleFresh(status = inspectDistBundle(PATHS.PROJECT_ROOT, BUILD_DIR)) {
    if (status.needsRebuild) {
        throw new Error(
            `Build left ${BUILD_DIR}/ incomplete or stale (${status.reason}). ` +
            `Refusing to restart PM2 with a stale bundle. ` +
            `Run \`npm run build\` manually and inspect tsc output.`
        );
    }
    log(`${BUILD_DIR}/ is fresh.`);
}

/**
 * Build the TypeScript bundle, verify it is fresh, regenerate the PM2 ecosystem
 * config, and restart active runtimes. Shared by the normal update tail and the
 * "already up to date but dist/ is stale" recovery path.
 */
async function buildAndRestartRuntimes({
    monolithicWasRunning,
    hadMonolithicFiles,
    forceFull,
    successMessage,
}: {
    monolithicWasRunning: boolean;
    hadMonolithicFiles: boolean;
    forceFull: boolean;
    successMessage: string;
}) {
    if (forceFull) ejectIncrementalBuildCache();
    log('Building TypeScript sources (npm run build)...');
    run('npm run build');

    // An incremental build can skip an output whose source only changed mtime
    // (e.g. a stash re-apply on conflict). If that leaves dist/ stale, clear the
    // cache and emit everything once more so a false-stale can never fail the
    // update or spin the cron job. Capture the status so the final check does
    // not re-walk the source tree.
    let distStatus = inspectDistBundle(PATHS.PROJECT_ROOT, BUILD_DIR);
    if (distStatus.needsRebuild) {
        log('Incremental build left dist/ stale — forcing a full rebuild...');
        ejectIncrementalBuildCache();
        run('npm run build');
        distStatus = inspectDistBundle(PATHS.PROJECT_ROOT, BUILD_DIR);
    }

    assertDistBundleFresh(distStatus);

    await regenerateEcosystemConfig();
    await restartActiveRuntimes({ monolithicWasRunning, hadMonolithicFiles });
    logSuccess(successMessage);
    process.exit(0);
}

// ── npm-install update flow ──────────────────────────────────────────

/**
 * Update an installed package to the latest published version.
 *
 * Steps:
 * 1. Classify the install layout (scripts/update_layout.ts).
 * 2. Compare the installed package.json version against the npm registry and
 *    exit cleanly (0) when already up to date — no restart needed.
 * 3. In-place update is only safe for an npm global install; local, linked,
 *    pnpm and yarn layouts are refused with the exact command to run (the
 *    running process cannot safely re-resolve a content-addressed tree).
 * 4. Snapshot runtime state, then run the manager's global install from a
 *    neutral cwd (home dir) so it can freely swap the package directory this
 *    process executes from.
 * 5. Regenerate the ecosystem config and restart active runtimes using the
 *    new code — the published package ships a pre-built dist/, so there is
 *    no local TypeScript build step.
 */
async function runPackageUpdateFlow() {
    log('Detected a package install. Checking registry for updates...');

    const pkgName = readPackageName(PATHS.PROJECT_ROOT);
    const currentVersion = readPackageVersion(PATHS.PROJECT_ROOT);
    if (!currentVersion) {
        throw new Error(`Could not read a version from package.json at ${PATHS.PROJECT_ROOT}.`);
    }
    log(`Current installed version: ${currentVersion}`);

    // Classify where we are INSTALLED before touching anything. Local, linked,
    // pnpm and yarn layouts must not be replaced in place; each gets an exact
    // command instead. Only an npm global install is swapped in place (its
    // package directory is stable across reinstalls).
    const layout = detectInstallLayout(pkgName);
    log(`Install layout: ${layout.kind}${layout.manager ? ` (${layout.manager})` : ''}`);

    // Best-effort: an unreachable registry means we install `@latest` and let
    // the post-install check confirm the result instead of failing outright.
    const latestVersion = getLatestVersion(pkgName);
    log(`Latest published version: ${latestVersion || 'unknown'}`);

    if (latestVersion && compareVersions(currentVersion, latestVersion) >= 0) {
        log('DEXBot2 is already up to date (installed version matches or exceeds the latest published version).');
        process.exit(0);
    }

    if (!layout.autoUpdatable) {
        throw new Error(
            `DEXBot2 is installed at ${PATHS.PROJECT_ROOT} (${layout.kind} layout). ` +
            'Auto-update cannot replace this installation in place. ' +
            layout.hint
        );
    }

    const manager = layout.manager ?? 'npm';
    const managerBin = resolveManagerBinary(manager);
    const versionToInstall = latestVersion || 'latest';
    log(`${currentVersion} -> ${versionToInstall} update available. Proceeding with ${manager} update...`);

    // Snapshot pre-update runtime state BEFORE the package files are replaced.
    const snapshot = snapshotMonolithicState();

    // Run from a neutral cwd: the manager swaps the package directory this
    // process is executing from, so the working directory may briefly vanish.
    runProgram(homedir(), managerBin, globalInstallArgs(manager, pkgName, versionToInstall));

    // Post-install sanity checks: the published package is pre-built, so a
    // successful install MUST leave the requested version and a usable dist/
    // bundle behind. Refuse to restart runtimes against a broken install
    // (mirrors the git flow's staleness guard).
    const installedAfter = readPackageVersion(PATHS.PROJECT_ROOT);
    log(`Installed version after update: ${installedAfter || 'unknown'}`);
    if (!installedAfter) {
        throw new Error(
            `Update completed but the package version could not be read at ${PATHS.PROJECT_ROOT}. ` +
            `The global install may be broken; inspect it with \`npm ls -g ${pkgName}\`.`
        );
    }
    if (latestVersion && compareVersions(installedAfter, latestVersion) < 0) {
        throw new Error(
            `Update completed but the installed version (${installedAfter}) is older than the requested ` +
            `${latestVersion}. Run \`${globalInstallCommand(manager, pkgName, latestVersion)}\` manually and inspect the output.`
        );
    }

    // Verify the pre-built bundle is complete. Published packages ship a
    // pre-built dist/, so a missing file here means the publish is broken and
    // restarting runtimes against it would strand them on a dead install.
    // Shares the required-entry list with the git flow's freshness check.
    const missingDist = findMissingDistEntries(PATHS.PROJECT_ROOT, BUILD_DIR);
    if (missingDist.length > 0) {
        throw new Error(
            `Update completed but ${BUILD_DIR}/ is missing required files (${missingDist.join(', ')}). ` +
            `The published package appears to ship no pre-built bundle; refusing to restart runtimes against ` +
            `a broken install.`
        );
    }
    log(`${BUILD_DIR}/ verified after update.`);

    await regenerateEcosystemConfig();
    await restartActiveRuntimes(snapshot);
}

(async () => {
try {
    // Change to project root for all git operations
    process.chdir(PATHS.PROJECT_ROOT);
    log('Starting DEXBot2 update process...');

    /**
     * STEP 0: Detect Installation Layout
     *
     * A git checkout (has a .git dir) -> git pull + npm install + build.
     * Any npm/pnpm/yarn package install -> runPackageUpdateFlow(), which
     * classifies the exact layout and either updates in place (npm global) or
     * reports the precise command to run (local, linked, pnpm, yarn).
     *
     * A git checkout wins over the package path so a repo that was npm-linked
     * is still updated through git.
     */
    const isGitRepo = fs.existsSync(path.join(PATHS.PROJECT_ROOT, '.git'));

    if (!isGitRepo) {
        await runPackageUpdateFlow();
        logSuccess('DEXBot2 update completed successfully.');
        process.exit(0);
    }

    // Get configured repository URL and target branch
    const repoUrl = UPDATER.REPOSITORY_URL;
    let branch = UPDATER.BRANCH;

    /**
     * STEP 2: Detect Current Branch
     * Gets the current checked-out branch name
     */
    log('Checking for updates...');

    let currentBranch;
    try {
        // Get detached/attached branch name
        currentBranch = gitOutput(['rev-parse', '--abbrev-ref', 'HEAD']).trim();
    } catch (e) {
        // Fallback if command fails
        currentBranch = 'unknown';
    }

    /**
     * STEP 3: Handle Branch Auto-Detection
     * If UPDATER.BRANCH is 'auto', detect or default to 'main'
     * Otherwise use the configured branch name
     */
    if (branch === 'auto') {
        if (currentBranch === 'HEAD' || currentBranch === 'unknown') {
            // Detached HEAD or unknown state - default to main
            branch = 'main';
            log(`Could not detect current branch, defaulting to: ${branch}`);
        } else {
            // Auto-detect: use current branch
            branch = currentBranch;
            log(`Detected current branch: ${branch}`);
        }
    }

    /**
     * STEP 4: Verify/Fix Remote Configuration
     * Adds origin remote if missing; switches an origin naming the configured
     * repository over a non-HTTPS transport to the configured HTTPS URL.
     *
     * HTTPS is the updater's default transport: update only reads (fetch +
     * pull --rebase) and never pushes, so it never needs SSH. The switch
     * happens up front (also on a check-only run that turns out to be up to
     * date), so an SSH-cloned checkout updates with no key and — for a public
     * repository — no token. A remote naming a different repository (a fork
     * or mirror) is kept verbatim. URLs are logged redacted: a configured
     * URL may carry userinfo credentials.
     */
    const displayRepoUrl = redactRemoteUrl(repoUrl);
    const remoteNames = gitOutput(['remote'])
        .split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
    if (!remoteNames.includes('origin')) {
        // Remote doesn't exist, add it from config
        log(`Adding origin remote: ${displayRepoUrl}`);
        runGitRemoteCommand(['remote', 'add', 'origin', repoUrl], `remote add origin ${displayRepoUrl}`);
    } else {
        const currentRemote = gitOutput(['remote', 'get-url', 'origin']).trim();
        const displayCurrentRemote = redactRemoteUrl(currentRemote);
        const queryLines = (args: string[]): string[] => {
            try {
                return gitOutput(args)
                    .split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
            } catch (_) { return []; }
        };
        const allUrls = queryLines(['remote', 'get-url', '--all', 'origin']);
        if (shouldSwitchRemoteToHttps(currentRemote, repoUrl) && allUrls.length > 1) {
            // Verified against git: `remote set-url` REFUSES a multi-valued
            // remote.url ("has multiple values... cannot set"). Collapsing
            // the extras silently would drop operator-configured fallback
            // URLs, so keep origin verbatim and say how to enable the switch.
            log(`Note: origin has ${allUrls.length} fetch URLs; git cannot set-url a multi-valued remote, so the HTTPS switch is skipped and origin is kept verbatim. Remove the extra URLs (git remote set-url --delete origin <url> per extra) to enable the HTTPS default.`);
        } else if (shouldSwitchRemoteToHttps(currentRemote, repoUrl)) {
            // A distinct pushurl survives the fetch-URL switch untouched
            // (pushes keep working over it). `get-url --push` falls back to
            // the fetch URLs when no pushurl is set, so distinctness is
            // judged against ALL fetch URLs, not just the first.
            const pushUrls = queryLines(['remote', 'get-url', '--push', 'origin']);
            const hasDistinctPushUrl = pushUrls.some((u) => !allUrls.includes(u));
            // Switch to the configured URL verbatim (a canonicalized form could
            // drop a custom port or userinfo the configured URL carries). If
            // the write itself fails (config lock, read-only .git/config),
            // keep the existing remote and let the fetch below surface any
            // real transport problem instead of aborting on the switch.
            log(`Executing: git remote set-url origin ${displayRepoUrl}`);
            const res = spawnCli(resolveGitBinary(), ['remote', 'set-url', 'origin', repoUrl], { stdio: 'inherit', cwd: PATHS.PROJECT_ROOT });
            if (res.error || res.status !== 0) {
                log(`Warning: Could not switch origin to ${displayRepoUrl}; continuing with existing remote (${displayCurrentRemote}).`);
            } else {
                log(
                    `Switched origin from ${displayCurrentRemote} to ${displayRepoUrl} (HTTPS is the update default; ` +
                    `this read-only update needs no SSH key). ` +
                    (hasDistinctPushUrl
                        ? `A separate pushurl is configured and was retained, so pushes keep using it. `
                        : `Pushing from this checkout may need credentials again — restore the previous remote with: ` +
                          `git remote set-url origin ${displayCurrentRemote}`)
                );
            }
        } else {
            log(`Remote origin already configured (${displayCurrentRemote}). Keeping existing remote.`);
        }
    }

    /**
     * STEP 5: Check for Available Updates
     * Fetches remote branch metadata and compares with local
     */
    gitRun(['fetch', 'origin', branch]);

    // Get current commit hashes for comparison

    /**
     * Check for incoming commits
     * git rev-list --count HEAD..origin/branch = commits that exist remotely but not locally
     * This is the core check: if > 0, updates are available
     */
    const incomingCommits = parseInt(gitOutput(['rev-list', '--count', `HEAD..origin/${branch}`]).trim(), 10);
    const updatesAvailable = incomingCommits > 0;
    const branchSwitchNeeded = currentBranch !== branch;

    /**
     * Decision Logic for Update Flow
     *
     * Three scenarios are possible:
     * 1. NO incoming updates (updatesAvailable = false)
     *    - Local is either equal to or ahead of remote
     *    - Action: Switch branch if needed, then exit cleanly — unless dist/
     *      is stale or incomplete, in which case rebuild and restart so a
     *      bundle that never got built is not preserved forever
     * 2. Incoming updates available (updatesAvailable = true)
     *    - Remote has new commits we need to pull
     *    - Action: Proceed with full update (pull, npm install, restart runtimes)
     */
    if (!updatesAvailable) {
        // No updates available - check if branch switch is needed
        if (branchSwitchNeeded) {
            log(`Aligning branch reference: ${currentBranch} -> ${branch} (no incoming updates).`);
            gitRun(['checkout', branch]);
            log('DEXBot2 is now tracking the correct branch.');
        }
        // `git` never reconciles dist/ (it is gitignored); only the build does.
        // If a source update bypassed the build (a manual pull/checkout, or a
        // tsc run that skipped outputs via its incremental cache), the bundle
        // lags its sources indefinitely while every later run reports
        // "up to date". Detect that and self-heal instead of exiting stale.
        const dist = inspectDistBundle(PATHS.PROJECT_ROOT, BUILD_DIR);
        if (dist.needsRebuild) {
            log(`Local source is current, but ${BUILD_DIR}/ ${dist.reason}. Rebuilding from source...`);
            const snapshot = snapshotMonolithicState();
            await buildAndRestartRuntimes({
                monolithicWasRunning: snapshot.monolithicWasRunning,
                hadMonolithicFiles: snapshot.hadMonolithicFiles,
                forceFull: true,
                successMessage: 'DEXBot2 rebuild completed successfully.',
            });
        }

        log('DEXBot2 is already up to date (local is equal or ahead of remote).');
        process.exit(0);
    }

    log(`${incomingCommits} update(s) available. Proceeding with update process...`);

    // List changes
    console.log('\n----------------------------------------------------------------');
    console.log('Incoming Changes:');
    try {
        gitRun(['log', '--oneline', '--graph', '--decorate', `HEAD..origin/${branch}`]);
    } catch (e) {
        log('Warning: Could not list changes.');
    }
    console.log('----------------------------------------------------------------\n');

    /**
     * STEP 6a: Snapshot pre-update runtime state
     *
     * Detect whether the monolithic daemon is alive BEFORE we touch git.
     * The daemon may shut down during git/npm operations (e.g. prepare
     * hook or build), erasing its PID file. By capturing state up front,
     * we can still restart it after the build completes.
     */
    const snapshot = snapshotMonolithicState();
    const monolithicWasRunning = snapshot.monolithicWasRunning;
    const hadMonolithicFiles = snapshot.hadMonolithicFiles;

    // Starting commit for the post-pull dep check (covers both branch
    // switch and pull — the decision itself still happens after).
    let preUpdateHead = '';
    try {
        preUpdateHead = gitOutput(['rev-parse', 'HEAD']).trim();
    } catch (_) {}

    /**
     * STEP 6b: Prepare Working Directory
     * Stashes local changes to ensure a clean pull.
     * Skips stash entirely if there are no local changes (avoids creating
     * orphaned empty stash entries).
     * Ignores gitignored directories (profiles/, dist/) — they are
     * never touched by stash, so bot configs and keys are safe.
     */
    let stashed = false;
    const STASH_MESSAGE = 'dexbot-update-auto';
    if (hasLocalChanges()) {
        log('Stashing local changes before pull...');
        gitTry(['stash', 'push', '--include-untracked', '--message', STASH_MESSAGE]);
        stashed = true;
    } else {
        log('No local changes — skipping stash.');
    }

    /**
     * STEP 7: Pull Latest Code Changes
     * Switches branch if needed, then pulls remote changes
     */
    if (currentBranch !== branch) {
        log(`Switching to branch: ${branch}...`);
        gitRun(['checkout', branch]);
    }
    log(`Pulling latest changes from ${displayRepoUrl} (branch: ${branch})...`);
    // Use --rebase to avoid merge commits and keep clean linear history
    gitRun(['pull', '--rebase', 'origin', branch]);

    /**
     * Restore stashed changes using apply + explicit drop.
     *
     * Using `git stash apply` instead of `git stash pop` avoids the stash
     * leak bug: `pop` keeps the stash entry when conflicts occur, causing
     * orphaned entries to accumulate across runs. `apply` always preserves
     * the stash, so we clean it up unconditionally with `git stash drop`.
     *
     * If the apply produces merge conflicts we auto-resolve by keeping
     * the stashed (user-local) version with `--theirs`. In a `git stash
     * apply` 3-way merge, `--ours` is the current worktree (the pulled-in
     * remote content) and `--theirs` is the stashed content (the user's
     * local edits). Local changes take precedence over incoming remote.
     */
    let lockRegenerated = false;
    if (stashed) {
        const stashRef = resolveStashRef(STASH_MESSAGE);
        log('Restoring stashed changes...');
        try {
            gitOutput(['stash', 'apply', stashRef]);
        } catch (_) {
            // Apply had conflicts — auto-resolve in favor of the stashed (local) content
            log('Stash apply had conflicts, auto-resolving in favor of local changes...');
            gitTry(['checkout', '--theirs', '--', '.']);
        }
        // Unconditionally drop the stash entry — no orphan accumulation
        if (!gitTry(['stash', 'drop', stashRef])) {
            log('Warning: Could not drop stash entry — it may have been already dropped.');
        }
        // Check for leftover unmerged paths and resolve them
        try {
            const unmergedRaw = gitOutput(['diff', '--name-only', '--diff-filter=U']).trim();
            if (unmergedRaw) {
                const unmerged = unmergedRaw.split('\n').filter(Boolean);
                log(`Cleaning up ${unmerged.length} unresolved merge marker(s) after stash restore...`);
                gitTry(['checkout', '--theirs', '--', ...unmerged]);
                // If package-lock.json was conflicted, regenerate it so it's
                // consistent with the (potentially updated) package.json
                if (unmerged.includes('package-lock.json')) {
                    log('package-lock.json was conflicted — regenerating...');
                    execSync('npm install --prefer-offline --ignore-scripts 2>&1', { stdio: 'pipe', cwd: PATHS.PROJECT_ROOT });
                    lockRegenerated = true;
                }
            }
        } catch (_) {}
    }

    /**
     * STEP 8: Reinstall Dependencies (only when needed)
     * Runs `npm install` when the pull touched package.json/package-lock.json,
     * when those files are dirty (stash-restored local edits), or when
     * node_modules is missing/incomplete. Otherwise skips — the build below
     * is what picks up pure .ts changes.
     * --ignore-scripts prevents npm from running the package `prepare` hook,
     * which would build once here before the explicit build step below.
     * --prefer-offline: Uses cached packages when possible
     */
    if (lockRegenerated) {
        log('Dependencies already regenerated after lockfile conflict — skipping npm install.');
    } else if (needsDepsInstall(preUpdateHead)) {
        log('Updating dependencies...');
        run('npm install --prefer-offline --ignore-scripts');
    } else {
        log('Dependencies unchanged — skipping npm install.');
    }

    /**
     * STEP 8b/8c/9: Build + verify, regenerate the ecosystem config, and restart
     * active runtimes. Shared with the stale-dist recovery path so both go
     * through the same freshness guard.
     *
     * Do NOT rely on the npm `prepare` hook: it only re-fires when package.json
     * changes, not when only .ts files do. After a pull that touches only .ts,
     * `npm install` is skipped (STEP 8) and `tsc` would never run, leaving the
     * running bot on a stale dist/ with no error surfaced. `buildAndRestartRuntimes`
     * runs the explicit build and aborts before restarting if the bundle is
     * still incomplete or stale.
     */
    await buildAndRestartRuntimes({
        monolithicWasRunning,
        hadMonolithicFiles,
        forceFull: false,
        successMessage: 'DEXBot2 update completed successfully.',
    });
} catch (err) {
    console.error(updateError('=========================================='));
    console.error(updateError('UPDATE FAILED'));
    console.error(updateError(`Error: ${getErrorMessage(err)}`));
    console.error(updateError('=========================================='));
    process.exit(1);
}
})();
