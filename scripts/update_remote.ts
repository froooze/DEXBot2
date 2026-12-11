/**
 * Remote-URL parsing for the updater's git flow.
 *
 * `dexbot update` only ever *reads* from origin (fetch + pull --rebase); it
 * never pushes, so it never needs SSH. HTTPS is the updater's default
 * transport: when the configured `UPDATER.REPOSITORY_URL` is HTTPS and the
 * existing `origin` names that same repository over a non-HTTPS transport,
 * the updater switches `origin` to the configured HTTPS URL before fetching.
 * A checkout cloned over SSH (`git@github.com:<owner>/<repo>.git`) therefore
 * updates with no private key and no SSH attempt — deleting the SSH key (or
 * its configured IdentityFile) cannot break it. For a public repository (or
 * one with an HTTPS credential helper) no token is needed either; a private
 * repository reachable *only* by SSH key would need HTTPS credentials
 * instead, and the updater logs the exact command that restores the
 * previous remote.
 *
 * The switch is deliberately narrow: a remote naming a *different*
 * repository (a fork or mirror, including nested group paths) is kept
 * verbatim, so a fork operator's chosen remote is never silently retargeted
 * at the canonical repository. Point `UPDATER.REPOSITORY_URL` at the fork's
 * HTTPS URL and the same default applies to it.
 *
 * Pure (no fs, no child_process) so every branch is table-testable, in the
 * same spirit as scripts/update_layout.ts.
 */

export type GitRemoteTransport = 'ssh' | 'https' | 'http' | 'git' | 'other';

export interface ParsedGitRemote {
    transport: GitRemoteTransport;
    /** Lowercased hostname (`github.com`), `www.` prefix and trailing dot removed. */
    host: string;
    /** Owner path: `owner` on GitHub, possibly nested (`group/subgroup`) elsewhere. */
    owner: string;
    /** Repository name with any trailing `.git` stripped. */
    repo: string;
}

function normalizeHost(host: string): string {
    const lower = host.toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
    // Strip `www.` only from an apex host (www.github.com -> github.com);
    // www.git.example.com is a distinct vhost from git.example.com and
    // must not be conflated with it.
    const labels = lower.split('.');
    return labels.length === 3 && labels[0] === 'www' ? labels.slice(1).join('.') : lower;
}

/**
 * Split a remote path into owner path + repository: everything but the last
 * segment is the owner (nested groups on self-hosted forges included), the
 * last segment is the repository. Requiring the *whole* path to agree is
 * what keeps `group/sub/repo2` from matching `group/sub/repo1`.
 */
function cleanOwnerRepo(pathname: string): { owner: string; repo: string } | null {
    let segments = pathname.split('/').filter(Boolean);
    // A leading `~`/`~user` segment is the SCP home-relative marker
    // (git@host:~/owner/repo), not part of the owner path.
    if (segments[0]?.startsWith('~')) segments = segments.slice(1);
    if (segments.length < 2) return null;
    const repo = segments[segments.length - 1].replace(/\.git$/i, '');
    const owner = segments.slice(0, -1).join('/');
    if (!owner || !repo) return null;
    return { owner, repo };
}

/**
 * Strip credentials from a remote URL so it is safe to log: for http(s) the
 * whole userinfo (token or user:password, including a password containing
 * `@`) and any token-like query/fragment parameter. SSH userinfo is only a
 * username (`git@`, also under git+ssh:// / ssh+git://), not a credential,
 * and is left intact so a logged restore command for an SSH remote stays
 * runnable; an SSH password component, if present, is still redacted.
 */
export function redactRemoteUrl(raw: string): string {
    return String(raw || '')
        .replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s]+)@/gi, (match, scheme: string, userinfo: string) => {
            // Exact SSH scheme set (as recognized by parseGitRemoteUrl):
            // a merely ssh-containing custom scheme may carry a token
            // userinfo and must be redacted whole.
            const schemeName = scheme.toLowerCase().replace(/:\/\/$/, '');
            if (schemeName === 'ssh' || schemeName === 'git+ssh' || schemeName === 'ssh+git' || schemeName === 'git') {
                const colon = userinfo.indexOf(':');
                return colon >= 0 ? `${scheme}${userinfo.slice(0, colon)}:***@` : match;
            }
            return `${scheme}***@`;
        })
        .replace(/([?&#](?:token|password|passwd|secret|access[-_]token|api[-_]key|auth[-_]token)=)[^&\s#]*/gi, '$1***');
}

/**
 * Parse a git remote URL in any of the forms git accepts for a hosted repo:
 * SCP-like SSH (`git@github.com:owner/repo.git`), `ssh://`/`git+ssh://`,
 * `https://`/`http://`, and `git://`. Local paths return null.
 */
export function parseGitRemoteUrl(raw: string): ParsedGitRemote | null {
    const url = String(raw || '').trim();
    if (!url) return null;

    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) {
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            return null;
        }
        if (!parsed.hostname) return null;
        const scheme = parsed.protocol.replace(/:$/, '').toLowerCase();
        const transport: GitRemoteTransport =
            scheme === 'ssh' || scheme === 'git+ssh' || scheme === 'ssh+git'
                ? 'ssh'
                : scheme === 'https'
                    ? 'https'
                    : scheme === 'http'
                        ? 'http'
                        : scheme === 'git'
                            ? 'git'
                            : 'other';
        const ownerRepo = cleanOwnerRepo(parsed.pathname);
        if (!ownerRepo) return null;
        return { transport, host: normalizeHost(parsed.hostname), ...ownerRepo };
    }

    // SCP-like SSH syntax: [user@]host:owner/repo[.git], host possibly a
    // bracketed IPv6 literal (git@[2001:db8::1]:owner/repo).
    const scp = url.match(/^(?:[^@/:]+@)?(?:\[([^\]]+)\]|([^:/]+)):(.+)$/);
    if (scp) {
        const ownerRepo = cleanOwnerRepo(scp[3].startsWith('/') ? scp[3] : `/${scp[3]}`);
        if (!ownerRepo) return null;
        return { transport: 'ssh', host: normalizeHost(scp[1] ?? scp[2]), ...ownerRepo };
    }

    return null;
}

/** True when both URLs name the same host/owner/repository (transport aside). */
export function sameGitRepository(a: string, b: string): boolean {
    const pa = parseGitRemoteUrl(a);
    const pb = parseGitRemoteUrl(b);
    if (!pa || !pb) return false;
    return pa.host === pb.host
        && pa.owner.toLowerCase() === pb.owner.toLowerCase()
        && pa.repo.toLowerCase() === pb.repo.toLowerCase();
}

/**
 * True when the updater should switch `origin` to the configured HTTPS URL
 * before fetching: the configured URL is HTTPS, the current remote is parseable
 * and not already HTTPS, and both name the same host/owner/repository.
 * Forks and other differently-named remotes return false and are kept as-is.
 */
export function shouldSwitchRemoteToHttps(currentRemote: string, configuredUrl: string): boolean {
    const remote = parseGitRemoteUrl(currentRemote);
    const configured = parseGitRemoteUrl(configuredUrl);
    if (!remote || !configured) return false;
    if (configured.transport !== 'https' || remote.transport === 'https') return false;
    return sameGitRepository(currentRemote, configuredUrl);
}
