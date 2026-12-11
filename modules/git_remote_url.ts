/**
 * modules/git_remote_url.ts - Git remote-URL parsing/redaction (pure).
 *
 * Lives in modules/ (not scripts/) because both the updater script and
 * `modules/version_notice.ts` consume it; dependencies point inward.
 * Zero imports, no fs/child_process: every branch is table-testable.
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
 * HTTPS URL and the same default applies to it. Known limitation: an SSH
 * config host alias (`git@github-work:owner/repo`) never matches the
 * canonical host and is kept verbatim (fail-safe — the updater then uses
 * the operator's own SSH setup for that remote).
 */

export type GitRemoteTransport = 'ssh' | 'https' | 'http' | 'git' | 'other';

export interface ParsedGitRemote {
    transport: GitRemoteTransport;
    /** Lowercased hostname (`github.com`), `www.` prefix and trailing dot removed. */
    host: string;
    /**
     * Effective port: explicit port, or '' when the port is the scheme's
     * default (ssh 22 / https 443 / http 80 / git 9418) or absent (SCP-like
     * has no port). Informational: repository identity (below) deliberately
     * excludes it — the switch target is always the operator-configured
     * URL verbatim, so an SSH clone of a repository whose configured HTTPS
     * URL uses a custom port still matches and switches.
     */
    port: string;
    /** Owner path: `owner` on GitHub, possibly nested (`group/subgroup`) elsewhere. */
    owner: string;
    /** Repository name with any trailing `.git` stripped. */
    repo: string;
}

const DEFAULT_PORTS: Record<string, string> = { ssh: '22', https: '443', http: '80', git: '9418' };

function effectivePort(scheme: string, explicitPort: string): string {
    if (!explicitPort) return '';
    return DEFAULT_PORTS[scheme] === explicitPort ? '' : explicitPort;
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
    // Drop any query/fragment suffix (SCP-like paths carry them verbatim;
    // URL paths never reach here with them), then percent-decode segments
    // so `o%2Fsub` compares equal to its decoded written form.
    const bare = pathname.split(/[?#]/, 1)[0];
    let segments = bare.split('/').filter(Boolean).map((segment) => {
        try { return decodeURIComponent(segment); } catch { return segment; }
    });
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
const SSH_SCHEME_NAMES = new Set(['ssh', 'git+ssh', 'ssh+git']);

/**
 * Redact credentials in ONE whitespace-free token, structurally (no
 * greedy regex): scheme-form userinfo ends at the LAST `@` inside the
 * authority (the segment after `://` up to the first `/`, `?` or `#`),
 * so a password containing `@` or `:` is consumed whole. SCP form is
 * bounded by the first `/`: within that prefix the userinfo ends at
 * its last `@` and the host colon is the first `:` after it (past a
 * bracketed IPv6 host), while the password starts at the FIRST `:` of
 * the userinfo — so `@`/`:` inside the password cannot move either
 * boundary. A password containing `/` cannot be expressed in SCP form
 * at all (it would read as the path separator) and is out of scope.
 */
function redactToken(token: string): string {
    const schemeEnd = token.indexOf('://');
    if (schemeEnd >= 0) {
        const authorityStart = schemeEnd + 3;
        let authorityEnd = token.length;
        for (const sep of ['/', '?', '#']) {
            const at = token.indexOf(sep, authorityStart);
            if (at >= 0 && at < authorityEnd) authorityEnd = at;
        }
        const authority = token.slice(authorityStart, authorityEnd);
        const lastAt = authority.lastIndexOf('@');
        if (lastAt < 0) return token;
        const scheme = token.slice(0, authorityStart);
        const schemeName = scheme.slice(0, -3).toLowerCase();
        // Exact SSH scheme set (as recognized by parseGitRemoteUrl): its
        // userinfo is a bare username, kept so a logged restore command
        // stays runnable; only a password component is masked. Any other
        // scheme (incl. merely ssh-containing custom ones and `git://`)
        // may carry a token userinfo and is stripped whole.
        if (SSH_SCHEME_NAMES.has(schemeName)) {
            const userinfo = authority.slice(0, lastAt);
            const colon = userinfo.indexOf(':');
            if (colon < 0) return token;
            return `${scheme}${userinfo.slice(0, colon)}:***@${authority.slice(lastAt + 1)}${token.slice(authorityEnd)}`;
        }
        return `${scheme}***@${authority.slice(lastAt + 1)}${token.slice(authorityEnd)}`;
    }
    // SCP-like form [user:pass@]host:path — no scheme to match.
    const slash = token.indexOf('/');
    const prefixEnd = slash >= 0 ? slash : token.length;
    const prefix = token.slice(0, prefixEnd);
    const lastAt = prefix.lastIndexOf('@');
    if (lastAt < 0) return token;
    const userinfo = prefix.slice(0, lastAt);
    const colon = userinfo.indexOf(':');
    if (colon < 0) return token; // bare username (`git@host:path`), not a credential
    // The host colon follows the last `@`; a bracketed IPv6 host carries
    // its own colons inside `[...]`, which are not the separator.
    const afterAt = lastAt + 1;
    let hostColon: number;
    if (prefix[afterAt] === '[') {
        const close = prefix.indexOf(']', afterAt);
        hostColon = close >= 0 && prefix[close + 1] === ':' ? close + 1 : -1;
    } else {
        hostColon = prefix.indexOf(':', afterAt);
    }
    if (hostColon < 0) return token;
    return `${userinfo.slice(0, colon)}:***@${prefix.slice(afterAt)}${token.slice(prefixEnd)}`;
}

export function redactRemoteUrl(raw: string): string {
    return String(raw || '')
        .split(/(\s+)/)
        .map((part) => (/^\s+$/.test(part) || !part ? part : redactToken(part)))
        .join('')
        .replace(/([?&#](?:token|password|passwd|pwd|pass|secret|access[-_]?token|api[-_]?key|apikey|auth[-_]?token|auth|credentials?|signature|sig|key)=)[^&\s#]*/gi, '$1***');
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
        return {
            transport,
            host: normalizeHost(parsed.hostname),
            port: effectivePort(transport === 'ssh' ? 'ssh' : scheme, parsed.port),
            ...ownerRepo,
        };
    }

    // A drive-letter path (`C:/repo`, `C:\repo`) is a local path, not an
    // SCP-like remote — its single-letter "host" must never parse.
    if (/^[a-z]:[\\/]/i.test(url)) return null;

    // SCP-like SSH syntax: [user@]host:owner/repo[.git], host possibly a
    // bracketed IPv6 literal (git@[2001:db8::1]:owner/repo).
    const scp = url.match(/^(?:[^@/:]+@)?(?:\[([^\]]+)\]|([^:/]+)):(.+)$/);
    if (scp) {
        const host = normalizeHost(scp[1] ?? scp[2]);
        // Single-letter hosts are drive letters / local paths, not remotes.
        if (host.length < 2) return null;
        const ownerRepo = cleanOwnerRepo(scp[3].startsWith('/') ? scp[3] : `/${scp[3]}`);
        if (!ownerRepo) return null;
        return { transport: 'ssh', host, port: '', ...ownerRepo };
    }

    return null;
}

/**
 * True when both URLs name the same host/owner/repository (transport and
 * port aside: ports select transport endpoints of the same forge host —
 * ssh :22/:2222 and https :443/:8443 routinely front one repository —
 * and the updater only ever switches TO the operator-configured URL, so
 * matching across ports of the same host/path cannot retarget anywhere
 * the operator did not already configure).
 */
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
    // Whitelist the transports worth rewriting: ssh/http/git are the known
    // hosted-repo schemes. A custom/helper transport (`other`) — a deliberate
    // operator setup naming the same repository — is kept verbatim.
    if (remote.transport !== 'ssh' && remote.transport !== 'http' && remote.transport !== 'git') return false;
    return sameGitRepository(currentRemote, configuredUrl);
}
