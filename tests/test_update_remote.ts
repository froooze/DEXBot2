'use strict';

// Regression tests for modules/git_remote_url.ts.
//
// A production checkout cloned over SSH (`git@github.com:froooze/DEXBot2.git`)
// stopped updating after its SSH key was deleted: `dexbot update` kept the
// existing SSH remote verbatim and `git fetch` died with
// "Permission denied (publickey)", even though the repository is public and
// the read-only fetch/pull needs no credential over HTTPS. The updater never
// pushes, so it never needs SSH: HTTPS is its default transport. These cases
// pin the narrow switch rule — only when the configured URL is HTTPS and the
// existing remote names that same repository over a non-HTTPS transport —
// and pin that forks/differently-named remotes are kept verbatim.

const assert = require('assert');

const {
    parseGitRemoteUrl,
    redactRemoteUrl,
    sameGitRepository,
    shouldSwitchRemoteToHttps,
} = require('../modules/git_remote_url');

const SSH_URL = 'git@github.com:froooze/DEXBot2.git';
const HTTPS_URL = 'https://github.com/froooze/DEXBot2.git';

function check(name, fn) {
    fn();
    console.log(`  \u2713 ${name}`);
}

function testParseForms() {
    const scp = parseGitRemoteUrl(SSH_URL);
    assert.strictEqual(scp.transport, 'ssh');
    assert.strictEqual(scp.host, 'github.com');
    assert.strictEqual(scp.owner, 'froooze');
    assert.strictEqual(scp.repo, 'DEXBot2');

    const sshUrl = parseGitRemoteUrl('ssh://git@github.com:22/froooze/DEXBot2.git');
    assert.strictEqual(sshUrl.transport, 'ssh');
    assert.strictEqual(sshUrl.repo, 'DEXBot2');

    // SCP-like syntax without a user, and git+ssh://, are SSH transports too.
    assert.strictEqual(parseGitRemoteUrl('github.com:froooze/DEXBot2.git').transport, 'ssh');
    assert.strictEqual(parseGitRemoteUrl('git+ssh://git@github.com/froooze/DEXBot2.git').transport, 'ssh');
    // Plain http is its own transport, never conflated with https.
    assert.strictEqual(parseGitRemoteUrl('http://github.com/froooze/DEXBot2.git').transport, 'http');

    const https = parseGitRemoteUrl(HTTPS_URL);
    assert.strictEqual(https.transport, 'https');
    assert.strictEqual(https.owner, 'froooze');

    // No `.git` suffix and a trailing slash parse the same way.
    assert.strictEqual(parseGitRemoteUrl('https://github.com/froooze/DEXBot2/').repo, 'DEXBot2');
    assert.strictEqual(parseGitRemoteUrl('git@GITHUB.COM:Froooze/DEXBot2').host, 'github.com');

    assert.strictEqual(parseGitRemoteUrl('/home/u/DEXBot2'), null);
    assert.strictEqual(parseGitRemoteUrl(''), null);
    assert.strictEqual(parseGitRemoteUrl('https://github.com/froooze'), null);
}

function testSameRepositoryAcrossTransports() {
    assert.strictEqual(sameGitRepository(SSH_URL, HTTPS_URL), true);
    assert.strictEqual(sameGitRepository(SSH_URL, 'ssh://git@github.com/froooze/DEXBot2'), true);
    assert.strictEqual(sameGitRepository(HTTPS_URL, HTTPS_URL), true);
    // A fork names a different repository: never the same.
    assert.strictEqual(sameGitRepository(SSH_URL, 'https://github.com/someone-else/DEXBot2.git'), false);
    assert.strictEqual(sameGitRepository(SSH_URL, 'https://github.com/froooze/other-repo.git'), false);
    assert.strictEqual(sameGitRepository(SSH_URL, 'https://gitlab.example.com/froooze/DEXBot2.git'), false);
    assert.strictEqual(sameGitRepository(SSH_URL, ''), false);
    // Host spelling variants that still name the same host.
    assert.strictEqual(sameGitRepository(SSH_URL, 'https://www.github.com/froooze/DEXBot2.git'), true);
    assert.strictEqual(sameGitRepository(SSH_URL, 'https://github.com./froooze/DEXBot2.git'), true);
    // ...but a www. subdomain of a multi-label host is a distinct vhost.
    assert.strictEqual(sameGitRepository('git@git.example.com:o/r.git', 'https://www.git.example.com/o/r.git'), false);
    // Bracketed IPv6 SCP form and home-relative SCP path name the same repo.
    assert.strictEqual(sameGitRepository('git@[2001:db8::1]:o/r.git', 'https://[2001:db8::1]/o/r.git'), true);
    assert.strictEqual(sameGitRepository('git@github.com:~/froooze/DEXBot2.git', HTTPS_URL), true);
    // Nested owner paths (self-hosted forges): the whole path must agree,
    // so group/sub/repo2 never matches group/sub/repo1, and a web path
    // below the repository does not match the repository itself.
    assert.strictEqual(sameGitRepository('git@gitlab.com:group/sub/repo.git', 'https://gitlab.com/group/sub/repo.git'), true);
    assert.strictEqual(sameGitRepository('git@gitlab.com:group/sub/repo1.git', 'https://gitlab.com/group/sub/repo2.git'), false);
    assert.strictEqual(sameGitRepository(SSH_URL, 'https://github.com/froooze/DEXBot2/tree/test'), false);
}

function testSwitchSshCloneOfConfiguredRepoToHttps() {
    // The reported case: an SSH-cloned checkout of the configured (HTTPS)
    // repository must switch before fetching, so no SSH attempt is made.
    assert.strictEqual(shouldSwitchRemoteToHttps(SSH_URL, HTTPS_URL), true);
    assert.strictEqual(shouldSwitchRemoteToHttps('ssh://git@github.com/froooze/DEXBot2.git', HTTPS_URL), true);
    assert.strictEqual(shouldSwitchRemoteToHttps('git://github.com/froooze/DEXBot2.git', HTTPS_URL), true);
    // A configured URL on a custom port still names the same repository
    // (the updater switches to the configured URL verbatim, port included).
    assert.strictEqual(shouldSwitchRemoteToHttps(SSH_URL, 'https://github.com:8443/froooze/DEXBot2.git'), true);
}

function testNoSwitchWhenAlreadyHttps() {
    assert.strictEqual(shouldSwitchRemoteToHttps(HTTPS_URL, HTTPS_URL), false);
    // Plain http *current* remote upgrades to the configured https...
    assert.strictEqual(shouldSwitchRemoteToHttps('http://github.com/froooze/DEXBot2.git', HTTPS_URL), true);
    // ...but an http configured URL never causes a downgrade switch.
    assert.strictEqual(shouldSwitchRemoteToHttps(SSH_URL, 'http://github.com/froooze/DEXBot2.git'), false);
}

function testRedactRemoteUrl() {
    assert.strictEqual(
        redactRemoteUrl('https://token123@github.com/froooze/DEXBot2.git'),
        'https://***@github.com/froooze/DEXBot2.git'
    );
    assert.strictEqual(
        redactRemoteUrl('https://user:password@github.com:8443/froooze/DEXBot2.git'),
        'https://***@github.com:8443/froooze/DEXBot2.git'
    );
    // A password containing `@` is redacted whole (userinfo ends at the
    // last `@` inside the authority), and every URL on a line is
    // redacted, not just one.
    assert.strictEqual(
        redactRemoteUrl('https://user:p@ss@github.com/o/r.git'),
        'https://***@github.com/o/r.git'
    );
    assert.strictEqual(
        redactRemoteUrl('https://tok1@a.example/o/r.git https://tok2@b.example/o/r.git'),
        'https://***@a.example/o/r.git https://***@b.example/o/r.git'
    );
    // Token-like query parameters are redacted too.
    assert.strictEqual(
        redactRemoteUrl('https://github.com/o/r.git?token=abc123&x=1'),
        'https://github.com/o/r.git?token=***&x=1'
    );
    // No credentials (plain HTTPS and SCP-like SSH) is left unchanged, and
    // an ssh:// username (`git@`) is not a credential: it stays so a logged
    // restore command for an ssh:// remote remains runnable.
    assert.strictEqual(redactRemoteUrl(HTTPS_URL), HTTPS_URL);
    assert.strictEqual(redactRemoteUrl(SSH_URL), SSH_URL);
    assert.strictEqual(redactRemoteUrl('ssh://git@github.com/froooze/DEXBot2.git'), 'ssh://git@github.com/froooze/DEXBot2.git');
    assert.strictEqual(redactRemoteUrl('git+ssh://git@github.com/froooze/DEXBot2.git'), 'git+ssh://git@github.com/froooze/DEXBot2.git');
    assert.strictEqual(redactRemoteUrl('ssh+git://git@github.com/froooze/DEXBot2.git'), 'ssh+git://git@github.com/froooze/DEXBot2.git');
    // An SSH password component (unusual, ignored by ssh) is still redacted.
    assert.strictEqual(redactRemoteUrl('ssh://user:pass@github.com/o/r.git'), 'ssh://user:***@github.com/o/r.git');
    // Custom schemes merely containing "ssh" are not SSH transports: their
    // userinfo is redacted whole (it may be a token).
    assert.strictEqual(redactRemoteUrl('foossh://tok123@github.com/o/r.git'), 'foossh://***@github.com/o/r.git');
    assert.strictEqual(redactRemoteUrl('sshd://tok123@github.com/o/r.git'), 'sshd://***@github.com/o/r.git');
    // Query/fragment variants: auth_token, hyphenated, and fragment forms.
    assert.strictEqual(
        redactRemoteUrl('https://github.com/o/r.git?auth_token=abc&access-token=def'),
        'https://github.com/o/r.git?auth_token=***&access-token=***'
    );
    assert.strictEqual(
        redactRemoteUrl('https://github.com/o/r.git#access_token=abc'),
        'https://github.com/o/r.git#access_token=***'
    );
    assert.strictEqual(redactRemoteUrl(''), '');
    // Broader token-like query names (unseparated forms included).
    assert.strictEqual(
        redactRemoteUrl('https://github.com/o/r.git?apikey=abc&key=def&pass=ghi&pwd=jkl&auth=mno&credentials=pqr&signature=stu'),
        'https://github.com/o/r.git?apikey=***&key=***&pass=***&pwd=***&auth=***&credentials=***&signature=***'
    );
    // git:// userinfo is a token, never a needed username: stripped whole.
    assert.strictEqual(redactRemoteUrl('git://tok123@github.com/o/r.git'), 'git://***@github.com/o/r.git');
    // SCP-like password form has no scheme to match: still redacted,
    // including a password containing '@' (userinfo ends at the last `@`
    // before the first `/`, the host colon follows it).
    assert.strictEqual(redactRemoteUrl('user:pass@github.com:o/r.git'), 'user:***@github.com:o/r.git');
    assert.strictEqual(redactRemoteUrl('user:p@ss@github.com:o/r.git'), 'user:***@github.com:o/r.git');
    // Structural boundaries, not greedy matching: a `:` inside the SCP
    // password stays inside the redacted span, a bracketed IPv6 host's
    // own colons are not mistaken for the host separator, an `@` in the
    // path (after the first `/`) does not move the userinfo boundary,
    // and an ssh:// password containing `@` masks only the password.
    assert.strictEqual(redactRemoteUrl('user:p:ss@github.com:o/r.git'), 'user:***@github.com:o/r.git');
    assert.strictEqual(redactRemoteUrl('user:p@ss@[2001:db8::1]:o/r.git'), 'user:***@[2001:db8::1]:o/r.git');
    assert.strictEqual(redactRemoteUrl('user:p@ss@github.com:o/r@x.git'), 'user:***@github.com:o/r@x.git');
    assert.strictEqual(redactRemoteUrl('ssh://user:p@ss@github.com/o/r.git'), 'ssh://user:***@github.com/o/r.git');
    // Mixed tokens on one line redact independently; credential-free
    // SCP/SSH forms and local paths pass through untouched.
    assert.strictEqual(
        redactRemoteUrl('fetch user:pass@github.com:o/r.git failed'),
        'fetch user:***@github.com:o/r.git failed'
    );
    assert.strictEqual(redactRemoteUrl('/home/u/DEXBot2'), '/home/u/DEXBot2');
    assert.strictEqual(redactRemoteUrl('C:\\o\\r'), 'C:\\o\\r');
}

function testParseEdgeCases() {
    // Effective port: explicit non-default kept, scheme defaults normalized.
    assert.strictEqual(parseGitRemoteUrl('https://github.com:8443/o/r.git')?.port, '8443');
    assert.strictEqual(parseGitRemoteUrl('https://github.com:443/o/r.git')?.port, '');
    assert.strictEqual(parseGitRemoteUrl('ssh://git@github.com:22/o/r.git')?.port, '');
    assert.strictEqual(parseGitRemoteUrl('ssh://git@github.com:2222/o/r.git')?.port, '2222');
    assert.strictEqual(parseGitRemoteUrl(SSH_URL)?.port, '');
    // Uppercase scheme/host and `.GIT` suffix parse like their lowercase forms.
    const upper = parseGitRemoteUrl('HTTPS://GITHUB.COM/o/r.GIT');
    assert.ok(upper && upper.host === 'github.com' && upper.repo === 'r' && upper.transport === 'https', 'uppercase HTTPS form parses');
    // Userinfo+port https parses (userinfo ignored for identity).
    const userinfoPort = parseGitRemoteUrl('https://tok@github.com:8443/o/r.git');
    assert.ok(userinfoPort && userinfoPort.port === '8443' && userinfoPort.owner === 'o', 'https userinfo+port parses');
    // Percent-encoded owner segments compare equal to their decoded form.
    assert.strictEqual(sameGitRepository('git@github.com:o%2Fsub/r.git', 'https://github.com/o/sub/r.git'), true, 'percent-encoded owner matches decoded');
    // SCP fragment/query suffixes do not pollute the repository name.
    assert.strictEqual(parseGitRemoteUrl('git@github.com:o/r.git#frag')?.repo, 'r');
    // Drive-letter local paths are not remotes.
    assert.strictEqual(parseGitRemoteUrl('C:/o/r'), null, 'forward-slash drive path is local');
    assert.strictEqual(parseGitRemoteUrl('C:\\o\\r'), null, 'backslash drive path is local');
    // Custom/helper transports never trigger the HTTPS switch (kept verbatim).
    assert.strictEqual(shouldSwitchRemoteToHttps('ftp://github.com/froooze/DEXBot2.git', HTTPS_URL), false, 'other transport is not rewritten');
    assert.strictEqual(shouldSwitchRemoteToHttps('custom://github.com/froooze/DEXBot2.git', HTTPS_URL), false, 'custom transport is not rewritten');
}

function testNoSwitchForDifferentRepository() {
    // A fork over SSH must not be silently retargeted at the canonical
    // repository; its remote is the operator's choice and is kept verbatim.
    const fork = 'git@github.com:someone-else/DEXBot2.git';
    assert.strictEqual(shouldSwitchRemoteToHttps(fork, HTTPS_URL), false);
    // Pointing the configured URL at the fork's HTTPS form opts it in.
    assert.strictEqual(shouldSwitchRemoteToHttps(fork, 'https://github.com/someone-else/DEXBot2.git'), true);
    assert.strictEqual(shouldSwitchRemoteToHttps(SSH_URL, 'https://gitlab.example.com/froooze/DEXBot2.git'), false);
}

function testNoSwitchWhenConfiguredUrlIsNotHttps() {
    assert.strictEqual(shouldSwitchRemoteToHttps(SSH_URL, SSH_URL), false);
}

function testNoSwitchForUnparseableRemotes() {
    assert.strictEqual(shouldSwitchRemoteToHttps('/home/u/DEXBot2', HTTPS_URL), false);
    assert.strictEqual(shouldSwitchRemoteToHttps('', HTTPS_URL), false);
    assert.strictEqual(shouldSwitchRemoteToHttps(SSH_URL, ''), false);
}

function main() {
    console.log('\n=== update remote tests ===');
    check('parses SCP-like, ssh:// and https:// remote forms', testParseForms);
    check('same repository across transports, never across forks', testSameRepositoryAcrossTransports);
    check('SSH/git clone of the configured repo switches to HTTPS', testSwitchSshCloneOfConfiguredRepoToHttps);
    check('no switch when the remote is already HTTPS', testNoSwitchWhenAlreadyHttps);
    check('userinfo is redacted before a remote URL is logged', testRedactRemoteUrl);
    check('no switch retargeting a fork at the canonical repo', testNoSwitchForDifferentRepository);
    check('no switch when the configured URL is not HTTPS', testNoSwitchWhenConfiguredUrlIsNotHttps);
    check('no switch for unparseable or missing remotes', testNoSwitchForUnparseableRemotes);
    check('parse edge cases: ports, drive paths, encodings, other transports', testParseEdgeCases);
    console.log('update remote tests passed');
}

main();
