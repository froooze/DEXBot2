'use strict';

import { buildScopedChildEnv } from './child_env.js';
import { Config } from '../config.js';
import { LAUNCHER } from '../constants.js';
import { PATHS } from '../paths.js';
import { withTimeout } from '../order/utils/timeout.js';
import { spawn } from 'node:child_process';
import { getStorage } from '../storage/index.js';
import { getErrorCode } from '../utils/errors.js';
import { isLikelyMarketAdapterProcess } from '../../market_adapter/utils/file_lock.js';

const storage = getStorage();
const { readJSON, unlink: safeUnlink } = storage;
import { buildRuntimeScriptPath, SCRIPTS_ROOT as DEFAULT_CODE_ROOT } from './runtime_entry.js';

const DEFAULT_SCRIPT = buildRuntimeScriptPath(DEFAULT_CODE_ROOT, ['market_adapter', 'market_adapter']);

/**
 * Display-only lock read (status reporting): collapses every failure to
 * `{}`. Ownership decisions must use `tryLoadLockInfo` below, never this.
 */
function loadLockInfo(lockPath: string): Record<string, unknown> {
    try {
        const parsed = readJSON(lockPath);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
        return {};
    }
}

/**
 * Tri-state lock read for ownership decisions: `ok` (readable payload),
 * `missing` (ENOENT — verifiably gone), `unreadable` (any other read/parse
 * failure — UNKNOWN ownership). Only `missing` may be treated like an
 * empty lock; `unreadable` must preserve the file, since a transient
 * error must never unlink a live adapter's lock (the lock-verification
 * rule file_lock applies to its own sites).
 */
function tryLoadLockInfo(lockPath: string): { state: 'ok'; info: Record<string, unknown> } | { state: 'missing' | 'unreadable' } {
    try {
        const parsed = readJSON(lockPath);
        return { state: 'ok', info: parsed && typeof parsed === 'object' ? parsed : {} };
    } catch (err) {
        return { state: getErrorCode(err) === 'ENOENT' ? 'missing' : 'unreadable' };
    }
}

function isLockStale(
    lockPath = PATHS.MARKET_ADAPTER.LOCK_FILE,
    _staleAfterMs?: number,
    isAdapterProcess = isLikelyMarketAdapterProcess
): boolean {
    try {
        const loaded = tryLoadLockInfo(lockPath);
        if (loaded.state === 'missing') return true;
        if (loaded.state !== 'ok') return false;
        const pid = Number(loaded.info.pid);
        // Runtime startup may remove malformed locks so a new owned process can acquire the file.
        if (!Number.isInteger(pid) || pid <= 0) return true;
        // A lock whose holder is not a live market adapter process is stale,
        // regardless of file age. A live adapter's lock is never removed
        // solely because its mtime is old.
        return !isAdapterProcess(pid);
    } catch (_) {
        return false;
    }
}

function isLikelyAdapterRunning(lockPath = PATHS.MARKET_ADAPTER.LOCK_FILE) {
    try {
        const loaded = tryLoadLockInfo(lockPath);
        if (loaded.state !== 'ok') return false;
        const pid = Number(loaded.info.pid);
        if (!Number.isInteger(pid) || pid <= 0) return false;
        return isLikelyMarketAdapterProcess(pid);
    } catch (_) {
        return false;
    }
}

function waitForChildExit(child: ReturnType<typeof spawn> | null): Promise<number | null> {
    return new Promise((resolve, reject) => {
        if (!child) {
            resolve(0);
            return;
        }

        child.once('error', reject);
        child.once('close', (code) => resolve(code));
    });
}

function createMarketAdapterRuntime({
    root = PATHS.PROJECT_ROOT,
    script = DEFAULT_SCRIPT,
    lockFile = PATHS.MARKET_ADAPTER.LOCK_FILE,
    spawnFn = spawn,
    buildEnv = buildScopedChildEnv,
} = {}) {
    let child: ReturnType<typeof spawn> | null = null;
    let childExitPromise: Promise<number | null> | null = null;
    const desiredBots = new Set();

    function isOwnedChildRunning() {
        return !!(child && !child.killed && child.exitCode == null && child.signalCode == null);
    }

    function getActiveCount() {
        return desiredBots.size;
    }

    function getLockInfo() {
        return loadLockInfo(lockFile);
    }

    function isRunningExternally() {
        return isLikelyAdapterRunning(lockFile);
    }

    async function startOwnedProcess() {
        if (isOwnedChildRunning()) {
            return { running: true, owned: true, started: false };
        }

        // Snapshot the lock identity before the stale verdict and re-verify
        // it immediately before unlinking: a successor that re-acquired in
        // the gap (different pid/owner token) must never be unlinked.
        const lockSnapshot = ((): string => {
            const loaded = tryLoadLockInfo(lockFile);
            return loaded.state === 'ok' ? `ok:${loaded.info.pid}|${loaded.info.ownerId ?? ''}` : loaded.state;
        })();
        if (isLockStale(lockFile)) {
            const current = ((): string => {
                const loaded = tryLoadLockInfo(lockFile);
                return loaded.state === 'ok' ? `ok:${loaded.info.pid}|${loaded.info.ownerId ?? ''}` : loaded.state;
            })();
            if (current === lockSnapshot) safeUnlink(lockFile)
        }

        if (isRunningExternally()) {
            return { running: true, owned: false, external: true, started: false };
        }

        const spawnedChild = spawnFn(Config.EXEC_PATH, [script], {
            cwd: root,
            env: buildEnv(),
            stdio: 'ignore',
        });
        child = spawnedChild;
        childExitPromise = waitForChildExit(spawnedChild).catch(() => 0).finally(() => {
            if (child === spawnedChild) {
                child = null;
                childExitPromise = null;
            }
        });

        return { running: true, owned: true, started: true };
    }

    async function stopOwnedProcess() {
        if (!child || child.killed) {
            child = null;
            childExitPromise = null;
            return { running: false, stopped: false };
        }

        try {
            child.kill('SIGTERM');
        } catch (_) {}

        await withTimeout(
            childExitPromise || waitForChildExit(child).catch(() => 0),
            LAUNCHER.SUPERVISOR.SHUTDOWN_TIMEOUT_MS,
            { onTimeout: 'resolve', defaultValue: 0 }
        );

        if (child && child.exitCode == null) {
            try {
                child.kill('SIGKILL');
            } catch (_) {}
        }

        child = null;
        childExitPromise = null;
        return { running: false, stopped: true };
    }

    async function syncBot(botId: string, shouldRun: boolean) {
        if (!botId) {
            throw new Error('botId is required');
        }

        if (shouldRun) {
            desiredBots.add(botId);
            return startOwnedProcess();
        }

        desiredBots.delete(botId);
        if (desiredBots.size === 0) {
            return stopOwnedProcess();
        }

        return {
            running: isOwnedChildRunning(),
            owned: isOwnedChildRunning(),
            started: false,
        };
    }

    async function releaseBot(botId: string) {
        if (botId) {
            desiredBots.delete(botId);
        }

        if (desiredBots.size === 0) {
            return stopOwnedProcess();
        }

        return {
            running: isOwnedChildRunning(),
            owned: isOwnedChildRunning(),
            stopped: false,
        };
    }

    function getStatus() {
        return {
            activeBotCount: getActiveCount(),
            botIds: [...desiredBots],
            hasOwnedChild: isOwnedChildRunning(),
            ownedPid: child?.pid || null,
            runningExternally: isRunningExternally(),
            lockInfo: getLockInfo(),
        };
    }

    async function shutdown() {
        desiredBots.clear();
        return stopOwnedProcess();
    }

    return {
        getStatus,
        releaseBot,
        shutdown,
        syncBot,
    };
}

let sharedRuntime: ReturnType<typeof createMarketAdapterRuntime> | null = null;

function getSharedMarketAdapterRuntime(options = {}) {
    if (!sharedRuntime) {
        sharedRuntime = createMarketAdapterRuntime(options);
    }
    return sharedRuntime;
}

export { createMarketAdapterRuntime, getSharedMarketAdapterRuntime, isLikelyMarketAdapterProcess, isLockStale, loadLockInfo }

