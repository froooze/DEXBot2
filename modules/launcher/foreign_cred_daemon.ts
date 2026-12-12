
import { getStorage } from '../storage/index.js';
import { getProcessDiscovery } from '../process_discovery.js';
import { isPidAlive } from './bot_supervisor.js';
import { runtime } from '../runtime.js';
import { sleep } from '../order/utils/system.js';
import { getErrorCode } from '../utils/errors.js';
const storage = getStorage();
const { unlink: safeUnlink } = storage;

/**
 * Foreign credential daemon detection.
 *
 * The launcher can end up reusing a credential daemon that was NOT started
 * by the current `dexbot start` invocation. The readiness probe
 * (`isDaemonReady` / `isDaemonResponsive`) only checks that the socket is
 * answering, so a leftover daemon from a previous run, an old PM2 entry, or
 * a manually-spawned daemon can silently satisfy that probe — and the
 * launcher then skips the master password prompt.
 *
 * This module exposes the helper we use to detect and clean up that case.
 * Ownership is tracked via a PID file written by the launcher; the live
 * socket owner is discovered through ProcessDiscovery. If the two disagree
 * the helper kills the foreign daemon, removes the orphan runtime files,
 * and lets the caller fall through to the normal "prompt for master
 * password" path.
 */

function readCredentialSocketInode(socketPath: string) {
    return getProcessDiscovery().readSocketInode(socketPath);
}

function findCredentialSocketOwnerPid(socketPath: string, isLikelyProcess: ((pid: number) => boolean) | null | undefined) {
    return getProcessDiscovery().findSocketOwnerPid(socketPath, isLikelyProcess || undefined);
}

type OwnedDaemonRead =
    | { state: 'owned'; pid: number }
    | { state: 'not-owned' }
    | { state: 'unknown' };

/**
 * Ownership read, tri-state: `owned`/`not-owned` are proven (the latter
 * unlinks the stale PID file as before); `unknown` is any failure that
 * proves nothing — a non-ENOENT PID-file read error, or a strict predicate
 * that cannot read the holder's argv. Unknown must preserve the PID file
 * and, critically, must not let the caller kill or unlink around a daemon
 * that may be the owned one.
 */
function readOwnedCredentialDaemonPid(
    pidFile: string | null | undefined,
    isLikelyProcess: ((pid: number) => boolean) | null | undefined,
    isLikelyProcessStrict?: ((pid: number) => boolean | null) | null
): OwnedDaemonRead {
    if (!pidFile) return { state: 'not-owned' };
    let raw;
    try {
        raw = storage.readFile(pidFile);
    } catch (err) {
        // ENOENT: verifiably no ownership record. Anything else (EACCES,
        // EISDIR, EMFILE…) is UNKNOWN ownership — never collapse it to
        // "not owned", which would mislabel the owned daemon foreign.
        return getErrorCode(err) === 'ENOENT' ? { state: 'not-owned' } : { state: 'unknown' };
    }
    const pid = Number(raw.trim());
    if (!Number.isInteger(pid) || pid <= 0) {
        safeUnlink(pidFile)
        return { state: 'not-owned' };
    }
    if (!isPidAlive(pid)) {
        safeUnlink(pidFile)
        return { state: 'not-owned' };
    }
    if (typeof isLikelyProcessStrict === 'function') {
        const strict = isLikelyProcessStrict(pid);
        if (strict === null) return { state: 'unknown' };
        if (!strict) {
            safeUnlink(pidFile)
            return { state: 'not-owned' };
        }
        return { state: 'owned', pid };
    }
    if (typeof isLikelyProcess === 'function' && !isLikelyProcess(pid)) {
        safeUnlink(pidFile)
        return { state: 'not-owned' };
    }
    return { state: 'owned', pid };
}

async function stopPid(pid: number, timeoutMs: number = 5000) {
    if (!isPidAlive(pid)) return true;
    runtime.kill(pid, 'SIGTERM');

    const startedAt = Date.now();
    while ((Date.now() - startedAt) < timeoutMs) {
        if (!isPidAlive(pid)) return true;
        await sleep(100);
    }

    runtime.kill(pid, 'SIGKILL');

    const killSettledAt = Date.now();
    while ((Date.now() - killSettledAt) < timeoutMs) {
        if (!isPidAlive(pid)) return true;
        await sleep(100);
    }
    return !isPidAlive(pid);
}

/**
 * Detect and clean up a credential daemon that is listening on our socket
 * but was NOT started by the current unlock session.
 *
 * Parameters
 * ----------
 * @param {Object} options
 * @param {string} options.socketPath - Path to the credential daemon's
 *   Unix socket (e.g. `$XDG_RUNTIME_DIR/dexbot2/dexbot-cred-daemon.sock`).
 * @param {string} options.readyFilePath - Path to the daemon's ready
 *   marker file.
 * @param {string} options.pidFile - Path to the ownership PID file the
 *   launcher writes when it starts a daemon.
 * @param {(pid: number) => boolean} options.isLikelyProcess - Returns true
 *   when the PID is a credential-daemon process.
 * @param {boolean} [options.verbose=true] - Log when a foreign daemon is
 *   found.
 *
 * @returns {Promise<boolean>} true when a foreign daemon was removed.
 */
async function ensureNoForeignCredentialDaemon({
    socketPath,
    readyFilePath,
    pidFile,
    isLikelyProcess,
    isLikelyProcessStrict,
    verbose = true,
}: {
    socketPath?: string;
    readyFilePath?: string;
    pidFile?: string;
    isLikelyProcess?: (pid: number) => boolean;
    /** Tri-state predicate; null (argv unreadable) defers all destructive
     * action. Preferred over `isLikelyProcess` when supplied. */
    isLikelyProcessStrict?: (pid: number) => boolean | null;
    verbose?: boolean;
} = {}) {
    if (!socketPath || !readyFilePath) return false;
    const socketExists = storage.exists(socketPath);
    const readyExists = storage.exists(readyFilePath);

    // Nothing on disk: nothing to clean, nothing to kill.
    if (!socketExists && !readyExists) return false;

    // Orphan ready file with no socket behind it (e.g. a previous launch
    // crashed after writing the ready marker but before binding the
    // socket, or someone manually deleted the socket). Treat as stale.
    if (!socketExists && readyExists) {
        safeUnlink(readyFilePath);
        return false;
    }

    // socketExists is true from here on. Probe the kernel and compare with
    // our ownership record. We deliberately do NOT require the ready
    // marker: a foreign daemon may be holding the socket after the ready
    // file was removed (e.g. by a previous unlock that did not own the
    // daemon). If we skip this case the controller will unlink the
    // socket and start a new daemon, leaving the old one orphaned in
    // memory with a live socket to nobody.
    const ownedRead = readOwnedCredentialDaemonPid(pidFile, isLikelyProcess, isLikelyProcessStrict);
    if (ownedRead.state === 'unknown') {
        // Ownership unverifiable (PID file unreadable or holder argv
        // unreadable): the daemon on the socket may be the owned one.
        // Killing it or unlinking its socket would orphan a live daemon
        // (or kill our own); leave everything untouched this round.
        if (verbose) {
            // eslint-disable-next-line no-console
            console.warn(`[unlock] Credential daemon ownership on ${socketPath} could not be verified — leaving the daemon and runtime files untouched this round.`);
        }
        return false;
    }
    const ownedPid = ownedRead.state === 'owned' ? ownedRead.pid : 0;
    // Socket-owner scan: with a strict predicate, an argv-unreadable holder
    // (null) still counts as the live owner — it provably holds our socket
    // inode, and ownership above already proved it is not our recorded
    // daemon, so it is foreign. (The boolean predicate would filter it out
    // and the fall-through below would unlink its socket, orphaning it.)
    const livePredicate = typeof isLikelyProcessStrict === 'function'
        ? (pid: number) => isLikelyProcessStrict(pid) !== false
        : isLikelyProcess;
    const liveOwnerPid = findCredentialSocketOwnerPid(socketPath, livePredicate);

    if (ownedPid > 0 && liveOwnerPid === ownedPid) {
        return false;
    }

    if (liveOwnerPid > 0) {
        if (verbose) {
            // eslint-disable-next-line no-console
            console.warn(
                `[unlock] Detected foreign credential daemon (PID ${liveOwnerPid}) on ${socketPath} ` +
                `not started by this launcher — removing it to force a fresh master password prompt.`
            );
        }
        await stopPid(liveOwnerPid);
        safeUnlink(socketPath);
        safeUnlink(readyFilePath);
        return true;
    }

    // No live owner but the socket file is still on disk (e.g. left over
    // by a crashed daemon). Clean it up so the controller's own
    // removeStaleDaemonFiles does not have to deal with the wreckage.
    safeUnlink(socketPath);
    if (readyExists) safeUnlink(readyFilePath);
    return false;
}

export { ensureNoForeignCredentialDaemon, findCredentialSocketOwnerPid, readCredentialSocketInode }

