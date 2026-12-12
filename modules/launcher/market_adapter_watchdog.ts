'use strict';

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { LAUNCHER, MARKET_ADAPTER } from '../constants.js';
import { Config } from '../config.js';
import { PATHS } from '../paths.js';
import { isLikelyMarketAdapterProcess, isLockStale } from './market_adapter_runtime.js';
import { buildScopedChildEnv } from './child_env.js';
import { readProcMemMB, readProcUptime } from './status_reporting.js';
import { getActiveAmaBotFingerprint } from './monolithic_runtime.js';

import { buildRuntimeScriptArgs, SCRIPTS_ROOT as DEFAULT_CODE_ROOT } from './runtime_entry.js';
import { getErrorMessage, getErrorCode } from '../utils/errors.js';
import { withTimeout } from '../order/utils/timeout.js';
import { getStorage } from '../storage/index.js';
const storage = getStorage();
const { readJSON, unlink: safeUnlink } = storage;

interface WatchdogOptions {
    codeRoot?: string;
    root?: string;
    lockFile?: string;
    botsFile?: string;
    logWarn?: (...args: unknown[]) => void;
    logError?: (...args: unknown[]) => void;
}

function createMarketAdapterWatchdog({
    codeRoot = DEFAULT_CODE_ROOT,
    root = PATHS.PROJECT_ROOT,
    lockFile = PATHS.MARKET_ADAPTER.LOCK_FILE,
    botsFile = PATHS.PROFILES.BOTS_JSON,
    logWarn = console.warn,
    logError = console.error,
}: WatchdogOptions = {}) {
    let _watchdogTimer: ReturnType<typeof setInterval> | null = null;
    let _child: ReturnType<typeof spawn> | null = null;
    let _childStartedAt = 0;
    let _restartCount = 0;
    let _restartExhaustedAt = 0;
    let _fingerprint = '';

    function clearTimer() {
        if (_watchdogTimer) {
            clearInterval(_watchdogTimer);
            _watchdogTimer = null;
        }
    }

    function isOwnedChildRunning() {
        return !!(_child && !_child.killed && _child.exitCode == null && _child.signalCode == null);
    }

    /**
     * Lock pid, tri-state: the pid (0 when the file is missing or its pid
     * is malformed), or null when the lock cannot be read at all
     * (UNKNOWN ownership — a transient read error must never be treated
     * as "holder dead" and unlink a live adapter's lock).
     */
    function readLockPid(): number | null {
        try {
            const info = readJSON(lockFile);
            return Number(info.pid) || 0;
        } catch (err) {
            return getErrorCode(err) === 'ENOENT' ? 0 : null;
        }
    }

    function removeLockIfNotLive() {
        const pid = readLockPid();
        if (pid === null) return false;
        if (!pid || !isLikelyMarketAdapterProcess(pid)) {
            safeUnlink(lockFile)
            return true;
        }
        return false;
    }

    async function stopOwnedChild() {
        if (!_child || _child.killed) {
            _child = null;
            _childStartedAt = 0;
            return;
        }
        try {
            _child.kill('SIGTERM');
        } catch (_) {}
        const exited = await withTimeout(
            new Promise<boolean>((resolve) => {
                if (!_child) { resolve(true); return; }
                _child.once('close', () => resolve(true));
            }),
            LAUNCHER.SUPERVISOR.SHUTDOWN_TIMEOUT_MS,
            { onTimeout: 'resolve', defaultValue: false }
        );
        if (!exited && _child && _child.exitCode == null) {
            try {
                _child.kill('SIGKILL');
            } catch (_) {}
        }
        _child = null;
        _childStartedAt = 0;
        safeUnlink(lockFile)
    }

    function spawnChild(errorLog: string) {
        const args = buildRuntimeScriptArgs({ codeRoot, scriptSegments: ['market_adapter', 'market_adapter'] });
        const child = spawn(Config.EXEC_PATH, args, {
            cwd: root,
            env: buildScopedChildEnv(),
            stdio: ['ignore', 'ignore', 'pipe'],
        });
        const childLogStreams: fs.WriteStream[] = [];
        if (child.stderr) {
            const errStream = fs.createWriteStream(errorLog, { flags: 'a' });
            childLogStreams.push(errStream);
            child.stderr.pipe(errStream);
            child.stderr.on('error', () => {});
        }
        child.once('close', () => {
            for (const stream of childLogStreams) {
                try { stream.end(); } catch (_) {}
            }
            if (_child === child) {
                _child = null;
                _childStartedAt = 0;
            }
        });
        _child = child;
        _childStartedAt = Date.now();
        return child;
    }

    function resetRestartBudget() {
        _restartCount = 0;
        _restartExhaustedAt = 0;
    }

    function readAdapterStatus() {
        try {
            const info = readJSON(lockFile);
            const pid = Number(info.pid);
            if (!Number.isInteger(pid) || pid <= 0) {
                return { pid: null, alive: false, uptime: '-', mem: '-' };
            }
            const alive = isLikelyMarketAdapterProcess(pid);
            return {
                pid,
                alive,
                uptime: alive ? readProcUptime(pid) : '-',
                mem: alive ? readProcMemMB(pid) : '-',
            };
        } catch (_) {
            return { pid: null, alive: false, uptime: '-', mem: '-' };
        }
    }

    function isLikelyRunning() {
        const status = readAdapterStatus();
        return !!(status.pid && status.alive);
    }

    function schedule(errorLog: string) {
        clearTimer();

        const tick = () => {
            try {
                const activeAmaFingerprint = getActiveAmaBotFingerprint(botsFile);
                if (activeAmaFingerprint !== _fingerprint) {
                    _fingerprint = activeAmaFingerprint;
                    resetRestartBudget();
                }

                if (!activeAmaFingerprint) {
                    if (isOwnedChildRunning()) {
                        stopOwnedChild().catch(() => {});
                    }
                    removeLockIfNotLive();
                    resetRestartBudget();
                    return;
                }

                const staleGraceMs = (
                    MARKET_ADAPTER.RUNTIME_DEFAULTS.pollSeconds * 1000 +
                    MARKET_ADAPTER.WATCHDOG_DEFAULTS.staleLockGraceMs
                );
                const lockPidBefore = readLockPid();
                if (isLockStale(lockFile, staleGraceMs)) {
                    // Re-verify the lock identity before unlinking: a
                    // successor re-acquiring in the gap must not be removed.
                    if (readLockPid() === lockPidBefore) {
                        safeUnlink(lockFile)
                        logWarn(`[market-adapter-watchdog] removed stale lock (was pid=${lockPidBefore})`);
                    }
                }

                if (isLikelyRunning()) {
                    return;
                }

                if (isOwnedChildRunning()) {
                    return;
                }

                const uptime = Date.now() - _childStartedAt;
                if (_childStartedAt > 0 && uptime >= MARKET_ADAPTER.WATCHDOG_DEFAULTS.minUptimeMs) {
                    resetRestartBudget();
                }

                if (_restartExhaustedAt > 0) {
                    const exhaustedForMs = Date.now() - _restartExhaustedAt;
                    if (exhaustedForMs < MARKET_ADAPTER.WATCHDOG_DEFAULTS.restartExhaustionResetMs) {
                        return;
                    }
                    resetRestartBudget();
                    logWarn('[market-adapter-watchdog] restart budget reset after cooldown');
                }

                const nextAttempt = _restartCount + 1;
                if (nextAttempt > MARKET_ADAPTER.WATCHDOG_DEFAULTS.maxRestarts) {
                    _restartExhaustedAt = Date.now();
                    logError(`[market-adapter-watchdog] exceeded max restarts (${MARKET_ADAPTER.WATCHDOG_DEFAULTS.maxRestarts}), giving up until restart budget resets`);
                    return;
                }
                _restartCount = nextAttempt;
                logWarn(`[market-adapter-watchdog] spawning market adapter (attempt ${_restartCount}/${MARKET_ADAPTER.WATCHDOG_DEFAULTS.maxRestarts})`);
                try {
                    spawnChild(errorLog);
                } catch (err) {
                    logError(`[market-adapter-watchdog] spawn failed: ${getErrorMessage(err)}`);
                }
            } catch (err) {
                logWarn(`[market-adapter-watchdog] tick error: ${getErrorMessage(err)}`);
            }
        };

        _watchdogTimer = setInterval(tick, MARKET_ADAPTER.WATCHDOG_DEFAULTS.intervalMs);
        if (_watchdogTimer && typeof _watchdogTimer.unref === 'function') {
            _watchdogTimer.unref();
        }

        tick();

        return () => {
            clearTimer();
        };
    }

    async function stop() {
        clearTimer();
        await stopOwnedChild();
    }

    return {
        schedule,
        stop,
        isLikelyRunning,
        readAdapterStatus,
        stopOwnedChild,
    };
}

export { createMarketAdapterWatchdog }

