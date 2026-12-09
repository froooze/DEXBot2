'use strict';

import { getProcessDiscovery } from '../process_discovery.js';
import { getStorage } from '../storage/index.js';
import { PATHS } from '../paths.js';
import { getErrorCode } from '../utils/errors.js';

const storage = getStorage();

/** Exit code PM2 can use to avoid restart loops for controller conflicts. */
export const CONFLICT_EXIT_CODE = 73;

/** Current Linux matching uses spaces; accept NUL / whitespace without loosening the script boundary. */
const UNLOCK_PROCESS_RE = /(^|[\s\\/])unlock\.(?:js|ts)(?:\0|$|[\s])/;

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

    let cmdline = '';
    try {
        cmdline = discovery.readCmdline(pid);
    } catch (err) {
        return unknown(pidFile, `process command line could not be read${errorCodeSuffix(err)}`, pid);
    }

    if (typeof cmdline !== 'string' || cmdline.trim() === '') {
        return unknown(pidFile, 'process command line could not be read', pid);
    }

    if (!UNLOCK_PROCESS_RE.test(cmdline)) return absent(pidFile);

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
        ? `Starting PM2 would put two controllers on the same accounts.`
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
