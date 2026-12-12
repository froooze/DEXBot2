'use strict';

import { getErrorCode } from './utils/errors.js';
import { getStorage } from './storage/index.js';
import { path } from './path_api.js';
import { runtime } from './runtime.js';
import { sleep } from './order/utils/system.js';

const storage = getStorage();

export interface ProcessStat {
    utime: number;
    stime: number;
    starttime: number;
}

export interface ProcessDiscovery {
    isAlive(pid: number): boolean;
    readArgs(pid: number): string[];
    /**
     * Tri-state argv read for ownership decisions: the argv array when it
     * could be read, `[]` when the process is confirmed dead, `null` when
     * the process is alive but its argv could not be read (EACCES/hidepid).
     * Ownership checks must treat `null` as UNKNOWN (preserve the lock),
     * never as evidence of absence — `readArgs` collapses both to `[]`.
     * Optional so test doubles without it keep working via `readArgs`.
     */
    readArgsStrict?(pid: number): string[] | null;
    /**
     * Whether this discovery has a real argv source at all (Linux /proc).
     * Distinguishes a *transient* strict-read null (hidepid/EACCES on a
     * host whose argv is normally readable — deferring ownership decisions
     * is right) from a *permanent* null (no argv source exists on this
     * platform — deferring forever would strand PID-file cleanup; callers
     * without an expiry backstop must not defer on it). Optional: test
     * doubles without the flag read as no-source (historical behavior).
     */
    hasArgvSource?: boolean;
    readCmdline(pid: number): string;
    readCwd(pid: number): string;
    readRSSBytes(pid: number): number;
    readStat(pid: number): ProcessStat | null;
    readMemMB(pid: number): string;
    readCpuTime(pid: number): string;
    readCpuPercent(pid: number, samples?: number, intervalMs?: number): Promise<string>;
    readUptime(pid: number): string;
    readSystemUptimeSec(): number;
    readSocketInode(socketPath: string): number;
    findSocketOwnerPid(socketPath: string, isLikelyProcess?: (pid: number) => boolean): number;
    listAllPids(): number[];
}

export class LinuxProcessDiscovery implements ProcessDiscovery {
    readonly hasArgvSource = true;

    isAlive(pid: number): boolean {
        if (!Number.isInteger(pid) || pid <= 0) return false;
        try {
            return runtime.kill(pid, 0);
        } catch (err) {
            // kill(pid, 0) does not signal the process. EPERM proves it exists;
            // readCmdline/readStat can still fail later and callers must treat
            // that as unknown rather than assuming absence.
            const code = getErrorCode(err);
            if (code === 'ESRCH') return false;
            if (code === 'EPERM' || code === 'EACCES') return true;
            throw err;
        }
    }

    readArgs(pid: number): string[] {
        if (!this.isAlive(pid)) return [];
        try {
            return storage.readFile(`/proc/${pid}/cmdline`).split('\0').filter(Boolean);
        } catch {
            return [];
        }
    }

    readArgsStrict(pid: number): string[] | null {
        if (!this.isAlive(pid)) return [];
        try {
            return storage.readFile(`/proc/${pid}/cmdline`).split('\0').filter(Boolean);
        } catch {
            // Alive (isAlive just proved it) but argv unreadable: UNKNOWN,
            // distinct from the confirmed-dead `[]` above.
            return null;
        }
    }

    readCmdline(pid: number): string {
        return this.readArgs(pid).join(' ');
    }

    readCwd(pid: number): string {
        try {
            return storage.realpath(`/proc/${pid}/cwd`);
        } catch {
            return '';
        }
    }

    readRSSBytes(pid: number): number {
        try {
            const statm = storage.readFile(`/proc/${pid}/statm`);
            const parts = statm.trim().split(/\s+/);
            if (parts.length >= 2) {
                return parseInt(parts[1], 10) * 4096;
            }
        } catch {}
        return -1;
    }

    readStat(pid: number): ProcessStat | null {
        try {
            const stat = storage.readFile(`/proc/${pid}/stat`);
            const lastParen = stat.lastIndexOf(')');
            if (lastParen === -1) return null;
            const fields = stat.slice(lastParen + 2).split(/\s+/);
            return {
                utime: parseInt(fields[11], 10) || 0,
                stime: parseInt(fields[12], 10) || 0,
                starttime: parseInt(fields[19], 10) || 0,
            };
        } catch {
            return null;
        }
    }

    readMemMB(pid: number): string {
        try {
            const status = storage.readFile(`/proc/${pid}/status`);
            const match = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
            if (match) {
                return `${Math.round(parseInt(match[1], 10) / 1024)}MB`;
            }
        } catch {}
        return '-';
    }

    readCpuTime(pid: number): string {
        try {
            const stat = this.readStat(pid);
            if (!stat) return '-';
            const totalSec = (stat.utime + stat.stime) / 100;
            if (totalSec < 60) return `${totalSec.toFixed(1)}s`;
            const m = Math.floor(totalSec / 60);
            const s = Math.floor(totalSec % 60);
            if (m < 60) return `${m}m ${s}s`;
            const h = Math.floor(m / 60);
            return `${h}h ${m % 60}m`;
        } catch {
            return '-';
        }
    }

    async readCpuPercent(pid: number, samples: number = 2, intervalMs: number = 400): Promise<string> {
        try {
            const snap = () => {
                const stat = this.readStat(pid);
                if (!stat) return null;
                return { pidCpu: stat.utime + stat.stime, ts: Date.now() };
            };
            const prev = snap();
            if (!prev) return '-';
            for (let i = 0; i < samples - 1; i++) {
                await sleep(intervalMs);
            }
            const cur = snap();
            if (!cur) return '-';
            const dt = (cur.ts - prev.ts) / 1000;
            const dcpu = (cur.pidCpu - prev.pidCpu) / 100;
            if (dt <= 0) return '-';
            const pct = (dcpu / dt) * 100;
            return `${pct.toFixed(1)}%`;
        } catch {
            return '-';
        }
    }

    readUptime(pid: number): string {
        try {
            const stat = this.readStat(pid);
            if (!stat) return '-';
            const uptimeSec = this.readSystemUptimeSec();
            const clkTck = 100;
            const processStartSec = stat.starttime / clkTck;
            const uptimeMs = (uptimeSec - processStartSec) * 1000;
            return formatUptime(uptimeMs);
        } catch {
            return '-';
        }
    }

    readSystemUptimeSec(): number {
        try {
            return parseFloat(storage.readFile('/proc/uptime').split(/\s+/)[0]);
        } catch {
            return 0;
        }
    }

    readSocketInode(socketPath: string): number {
        if (!socketPath) return 0;
        try {
            const lines = storage.readFile('/proc/net/unix').split('\n');
            for (const line of lines) {
                if (!line) continue;
                const parts = line.trim().split(/\s+/);
                if (parts.length < 7) continue;
                const path = parts[7] || '';
                if (path !== socketPath) continue;
                const inode = Number(parts[6]);
                if (Number.isInteger(inode) && inode > 0) return inode;
            }
        } catch {}
        return 0;
    }

    findSocketOwnerPid(socketPath: string, isLikelyProcess?: (pid: number) => boolean): number {
        const inode = this.readSocketInode(socketPath);
        if (!inode) return 0;
        const target = `socket:[${inode}]`;
        const pids = this.listAllPids();
        for (const pid of pids) {
            const fdDir = `/proc/${pid}/fd`;
            let fds: string[] = [];
            try { fds = storage.readdir(fdDir); } catch { continue; }
            for (const fd of fds) {
                let link: string;
                try { link = storage.readlink(`${fdDir}/${fd}`); } catch { continue; }
                if (link === target) {
                    if (typeof isLikelyProcess === 'function' && !isLikelyProcess(pid)) continue;
                    return pid;
                }
            }
        }
        return 0;
    }

    listAllPids(): number[] {
        try {
            return storage.readdir('/proc')
                .filter((name) => /^\d+$/.test(name))
                .map(Number);
        } catch {
            return [];
        }
    }

}

export function formatUptime(ms: number): string {
    const s = Math.floor(ms / 1000);
    const m = Math.floor(s / 60);
    const h = Math.floor(m / 60);
    const d = Math.floor(h / 24);
    if (d > 0) return `${d}d ${h % 24}h`;
    if (h > 0) return `${h}h ${m % 60}m`;
    if (m > 0) return `${m}m ${s % 60}s`;
    return `${s}s`;
}

/**
 * Node script-position matching over a process argv array: true when argv
 * launches `node [options] <script>` (or `node inspect [options] <script>`)
 * with the script's platform basename in `scriptBasenames`. Ordinary
 * arguments that merely mention a script name never match, and eval/print,
 * check/version and other non-running modes are rejected. This is the one
 * matcher every ownership check (monolithic controller, adapter lock
 * holder, …) shares, so they cannot drift into flattened-string matching.
 */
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
    '--host', '--port', '--env-file',
]);
const NODE_EVAL_PRINT_OPTIONS = new Set(['-e', '--eval', '-p', '--print']);
const NODE_NON_RUNNING_OPTIONS = new Set([
    '-c', '--check', '-v', '--version', '-h', '--help',
    '--prof-process', '--run', '--completion-bash', '--v8-options',
]);

function _isScriptArg(arg: string, scriptBasenames: ReadonlySet<string>): boolean {
    return scriptBasenames.has(path.basename(arg));
}

function _nodeInspectorScriptIndex(args: string[]): number {
    if (args.length < 3) return -1;
    let i = 2;
    while (i < args.length) {
        const arg = args[i];
        if (arg === '--') { i++; break; }
        if (!arg.startsWith('-') || arg === '-') break;
        if (NODE_NON_RUNNING_OPTIONS.has(arg)) return -1;
        if (NODE_EVAL_PRINT_OPTIONS.has(arg)) return -1;
        // `node inspect -p <pid>` attaches to an existing process; it does not
        // launch a local script. `-p` is inspector PID, not Node print.
        if (arg === '-p' || arg.startsWith('-p=') || /^-p\d/.test(arg)) return -1;
        if (arg === '--port') { i += 2; continue; }
        if (arg.startsWith('--port=')) { i++; continue; }
        if (arg.startsWith('-p')) return -1;
        i += NODE_OPTIONS_WITH_SEPARATE_VALUE.has(arg) ? 2 : 1;
    }
    return i < args.length ? i : -1;
}

/**
 * Index of the script argument in a Node argv array (`node [options]
 * <script>`, `node inspect [options] <script>`), or -1 when argv does not
 * launch a local script (eval/print, check/version, malformed, …). The
 * single script-position definition every ownership check shares.
 */
export function nodeScriptArgIndex(args: string[]): number {
    if (!Array.isArray(args) || args.length < 2 || !args.every((arg) => typeof arg === 'string')) return -1;
    const executable = (args[0].split(/[\\/]/).pop() || '').toLowerCase();
    if (!NODE_EXECUTABLE_RE.test(executable)) return -1;
    if (args[1] === 'inspect') return _nodeInspectorScriptIndex(args);

    let i = 1;
    while (i < args.length) {
        const arg = args[i];
        if (arg === '--') { i++; break; }
        if (!arg.startsWith('-') || arg === '-') break;
        if (NODE_NON_RUNNING_OPTIONS.has(arg)) return -1;
        if (arg.startsWith('--run=')) return -1;
        if (NODE_EVAL_PRINT_OPTIONS.has(arg)) return -1;
        if (arg.startsWith('--eval=') || arg.startsWith('--print=')) return -1;
        if (arg.startsWith('-e') && arg.length > 2) return -1;
        if (arg.startsWith('-p') && arg.length > 2) return -1;
        i += NODE_OPTIONS_WITH_SEPARATE_VALUE.has(arg) ? 2 : 1;
    }

    return i < args.length ? i : -1;
}

export function matchNodeScriptArgs(args: string[], scriptBasenames: ReadonlySet<string>): boolean {
    const idx = nodeScriptArgIndex(args);
    return idx >= 0 && _isScriptArg(args[idx], scriptBasenames);
}

export class NullProcessDiscovery implements ProcessDiscovery {
    readonly hasArgvSource = false;

    isAlive(_pid: number): boolean { return false; }
    readArgs(_pid: number): string[] { return []; }
    // No readArgsStrict here on purpose: subclasses/test doubles that
    // override readArgs must keep working through the readArgs fallback
    // in callers, not inherit a blanket UNKNOWN that poisons them.
    readCmdline(_pid: number): string { return ''; }
    readCwd(_pid: number): string { return ''; }
    readRSSBytes(_pid: number): number { return -1; }
    readStat(_pid: number): ProcessStat | null { return null; }
    readMemMB(_pid: number): string { return '-'; }
    readCpuTime(_pid: number): string { return '-'; }
    async readCpuPercent(_pid: number, _samples?: number, _intervalMs?: number): Promise<string> { return '-'; }
    readUptime(_pid: number): string { return '-'; }
    readSystemUptimeSec(): number { return 0; }
    readSocketInode(_socketPath: string): number { return 0; }
    findSocketOwnerPid(_socketPath: string, _isLikelyProcess?: (pid: number) => boolean): number { return 0; }
    listAllPids(): number[] { return []; }
}

class FallbackProcessDiscovery extends NullProcessDiscovery {
    // No argv source off Linux (inherited readArgs always returns []):
    // report UNKNOWN (null) for ALIVE pids deliberately, so ownership
    // checks preserve a possibly-live holder's lock instead of stealing
    // it on missing evidence; a genuinely dead holder's lock still
    // expires through the mtime-stale path, which runs before any
    // alive-check. The isAlive gate matters: callers that distinguish
    // dead (`[]`) from unknown (`null`) without gating isAlive first
    // (monolithic_runtime's PID-file cleanup) must see dead as dead.
    // `hasArgvSource` stays false (inherited): this null is PERMANENT, so
    // callers with no expiry backstop (the monolithic PID file) must not
    // defer on it forever — see readLiveMonolithicPid.
    readArgsStrict(pid: number): string[] | null {
        try {
            if (!this.isAlive(pid)) return [];
        } catch (_) {
            // Unexpected liveness errors (absurd pid values can make
            // kill(pid, 0) throw non-ESRCH codes): UNKNOWN, never a throw
            // through ownership callers that expect the tri-state.
            return null;
        }
        return null;
    }
    isAlive(pid: number): boolean {
        if (!Number.isInteger(pid) || pid <= 0) return false;
        try {
            return runtime.kill(pid, 0);
        } catch (err) {
            const code = err ? getErrorCode(err) : undefined;
            if (code === 'ESRCH') return false;
            if (code === 'EPERM' || code === 'EACCES') return true;
            throw err;
        }
    }
}

let _instance: ProcessDiscovery | null = null;

export function setProcessDiscovery(impl: ProcessDiscovery | null): void {
    _instance = impl;
}

export function resetProcessDiscovery(): void {
    _instance = null;
}

export function getProcessDiscovery(): ProcessDiscovery {
    if (!_instance) {
        _instance = runtime.platform === 'linux'
            ? new LinuxProcessDiscovery()
            : new FallbackProcessDiscovery();
    }
    return _instance;
}
