'use strict';

import { path } from '../path_api.js';
import { getProcessDiscovery } from '../process_discovery.js';
import { getStorage } from '../storage/index.js';
import { PATHS } from '../paths.js';
import { getErrorCode } from '../utils/errors.js';

const storage = getStorage();

/** Exit code PM2 can use to avoid restart loops for controller conflicts. */
export const CONFLICT_EXIT_CODE = 73;

/** `unlock.js` / `unlock.ts`, in Node’s script-argument position. */
const UNLOCK_SCRIPT_BASENAMES = new Set(['unlock.js', 'unlock.ts']);
const NODE_EXECUTABLE_RE = /^node(?:js)?(?:[-_.]?\d+(?:\.\d+)*)?(?:\.exe)?$/;
const NODE_OPTIONS_WITH_SEPARATE_VALUE = new Set([
    '-r', '--require', '--import',
    '--loader', '--experimental-loader', '-C', '--conditions',
    '--inspect-port', '--icu-data-dir', '--openssl-config', '--redirect-warnings',
    '--input-type', '--unhandled-rejections', '--watch-path', '--watch-kill-signal',
    '--test-concurrency', '--test-isolation', '--test-name-pattern', '--test-skip-pattern',
    '--test-shard', '--test-timeout', '--test-reporter', '--test-reporter-destination',
    '--test-rerun-failures', '--test-coverage-exclude', '--test-coverage-include',
    '--test-coverage-branches', '--test-coverage-functions', '--test-coverage-lines',
    '--title', '--report-directory', '--report-dir', '--report-filename', '--report-signal',
    '--diagnostic-dir', '--cpu-prof-dir', '--cpu-prof-name', '--heap-prof-dir', '--heap-prof-name',
]);
const NODE_EVAL_PRINT_OPTIONS = new Set(['-e', '--eval', '-p', '--print']);
const NODE_NON_RUNNING_OPTIONS = new Set([
    '-c', '--check', '-v', '--version', '-h', '--help',
    '--prof-process', '--run', '--completion-bash', '--v8-options',
]);

function isUnlockScriptArg(arg: string): boolean {
    return UNLOCK_SCRIPT_BASENAMES.has(path.basename(arg));
}

function matchUnlockNodeInspectorArgs(args: string[]): boolean {
    if (args.length < 3) return false;
    let i = 2;
    while (i < args.length) {
        const arg = args[i];
        if (arg === '--') { i++; break; }
        if (!arg.startsWith('-') || arg === '-') break;
        if (NODE_NON_RUNNING_OPTIONS.has(arg)) return false;
        if (NODE_EVAL_PRINT_OPTIONS.has(arg)) return false;
        // `node inspect -p <pid>` attaches to an existing process; it does not
        // launch an `unlock` script. `-p` is inspector PID, not Node print.
        if (arg === '-p' || arg.startsWith('-p=') || /^-p\d/.test(arg)) return false;
        if (arg === '--port') { i += 2; continue; }
        if (arg.startsWith('--port=')) { i++; continue; }
        if (arg.startsWith('-p')) return false;
        i += NODE_OPTIONS_WITH_SEPARATE_VALUE.has(arg) ? 2 : 1;
    }

    return i < args.length && isUnlockScriptArg(args[i]);
}

function matchUnlockNodeArgs(args: string[]): boolean {
    if (args.length < 2) return false;
    const executable = (args[0].split(/[\\/]/).pop() || '').toLowerCase();
    if (!NODE_EXECUTABLE_RE.test(executable)) return false;
    if (args[1] === 'inspect') return matchUnlockNodeInspectorArgs(args);

    let i = 1;
    while (i < args.length) {
        const arg = args[i];
        if (arg === '--') { i++; break; }
        if (!arg.startsWith('-') || arg === '-') break;
        if (NODE_NON_RUNNING_OPTIONS.has(arg)) return false;
        if (arg.startsWith('--run=')) return false;
        if (NODE_EVAL_PRINT_OPTIONS.has(arg)) return false;
        if (arg.startsWith('--eval=') || arg.startsWith('--print=')) return false;
        if (arg.startsWith('-e') && arg.length > 2) return false;
        if (arg.startsWith('-p') && arg.length > 2) return false;
        i += NODE_OPTIONS_WITH_SEPARATE_VALUE.has(arg) ? 2 : 1;
    }

    return i < args.length && isUnlockScriptArg(args[i]);
}

export type MonolithicConflictState =
    | { status: 'absent'; pidFile: string }
    | { status: 'running'; pid: number; pidFile: string }
    | { status: 'unknown'; pidFile: string; reason: string; pid?: number };

export class MonolithicConflictError extends Error {
    constructor(message: string, readonly conflict: Exclude<MonolithicConflictState, { status: 'absent' }>, readonly operation: string) {
        super(message);
        this.name = 'MonolithicConflictError';
    }
}

function absent(pidFile: string): MonolithicConflictState {
    return { status: 'absent', pidFile };
}

function unknown(pidFile: string, reason: string, pid?: number): MonolithicConflictState {
    return { status: 'unknown', pidFile, reason, ...(pid === undefined ? {} : { pid }) };
}

/**
 * Read-only probe for a live monolithic controller.
 *
 * `unknown` is not permission to start. Only verified `absent`, verified stale
 * PIDs, or a readable recycled PID can return `absent`; all checks that cannot
 * rule out a controller return `unknown`.
 */
export function probeMonolithicConflict(): MonolithicConflictState {
    const pidFile = PATHS.PROFILES.MONOLITHIC_PID;
    let rawPid = '';

    try {
        rawPid = storage.readFile(pidFile).trim();
    } catch (err) {
        if (getErrorCode(err) === 'ENOENT') return absent(pidFile);
        return unknown(pidFile, `monolithic PID file could not be read${errorCodeSuffix(err)}`);
    }

    if (rawPid === '') return unknown(pidFile, 'monolithic PID file is empty');
    if (!/^\d+$/.test(rawPid)) return unknown(pidFile, 'monolithic PID file does not contain a valid PID');

    const pid = Number(rawPid);
    if (!Number.isSafeInteger(pid) || pid <= 0) {
        return unknown(pidFile, 'monolithic PID is invalid');
    }

    let discovery: ReturnType<typeof getProcessDiscovery>;
    try {
        discovery = getProcessDiscovery();
    } catch (err) {
        return unknown(pidFile, `process discovery could not be initialized${errorCodeSuffix(err)}`, pid);
    }

    let alive = false;
    try {
        alive = discovery.isAlive(pid);
    } catch (err) {
        return unknown(pidFile, `process liveness could not be checked${errorCodeSuffix(err)}`, pid);
    }

    // ESRCH / false means verified no longer alive. Process-discovery
    // implementations report EPERM as alive or throw; neither can prove absent.
    if (!alive) return absent(pidFile);

    let args: string[] = [];
    try {
        args = discovery.readArgs(pid);
    } catch (err) {
        return unknown(pidFile, `process command line could not be read${errorCodeSuffix(err)}`, pid);
    }

    if (!Array.isArray(args) || args.length === 0) {
        return unknown(pidFile, 'process command line could not be read', pid);
    }
    if (!args.every((arg) => typeof arg === 'string')) {
        return unknown(pidFile, 'process command line could not be read', pid);
    }

    if (!matchUnlockNodeArgs(args)) return absent(pidFile);

    return { status: 'running', pid, pidFile };
}

function errorCodeSuffix(err: unknown): string {
    const code = getErrorCode(err);
    return code ? ` (${code})` : '';
}

export function formatMonolithicConflict(operation: string, conflict: Exclude<MonolithicConflictState, { status: 'absent' }>): string {
    const title = conflict.status === 'running'
        ? `DEXBot2 is already running outside PM2 (monolithic PID ${conflict.pid}).`
        : `DEXBot2 cannot verify that no monolithic runtime is active.`;

    const reason = conflict.status === 'running'
        ? `A second controller would put two controllers on the same accounts.`
        : conflict.reason;
    const pid = conflict.pid === undefined ? '' : `\nPID: ${conflict.pid}`;

    return (
        `${title}\n` +
        `${operation}: ${reason}\n` +
        `PID file: ${conflict.pidFile}${pid}\n` +
        `If DEXBot2 monolithic is active, stop it first with 'dexbot stop', then rerun this command. ` +
        `If it is not active, verify the PID file, profile root, process ownership, and process command line.`
    );
}

export function assertNoMonolithicConflict(operation: string): void {
    const conflict = probeMonolithicConflict();
    if (conflict.status === 'absent') return;
    throw new MonolithicConflictError(formatMonolithicConflict(operation, conflict), conflict, operation);
}

/** Gate PM2 actions which can create or restart DEXBot2 processes. */
export function assertNoMonolithicConflictForPm2Action(action: string, operation: string): void {
    if (action === 'start' || action === 'restart' || action === 'reload') {
        assertNoMonolithicConflict(operation);
    }
}
