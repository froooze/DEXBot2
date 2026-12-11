#!/bin/bash
# Shared preflight for the branch-promotion scripts (ptest / pdev / pmain).
#
# `git push` is the first step that discovers a dead auth path, and it discovers
# it halfway through a promotion: origin/test moves, then origin/dev is refused,
# and origin/main is never attempted. One read-only round trip up front makes
# that failure arrive before any ref is touched.
#
# A real read (`git ls-remote`) is used instead of parsing the greeting of
# `ssh -T`: the greeting is provider-specific ("Hi user!", "Welcome to
# Codeberg, ..."), `ssh -T` exits non-zero even on success, and neither proves
# the repository itself is reachable.
#
# This is a point-in-time probe: a degraded auth path can still fail after it
# passes (that is why pmain's downstream mirror is a single --atomic push, so
# the worst case is "neither branch moved" instead of "dev moved, main did
# not").
#
# Callers must compute SCRIPT_DIR before sourcing:
#   SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
#   source "$SCRIPT_DIR/lib/git_preflight.sh"
#   require_origin_access origin || exit 1
#
# Set DEXBOT_SKIP_GIT_PREFLIGHT=1 to bypass the check.

# require_origin_access [remote] — 0 when the remote answers a read, 1 otherwise.
require_origin_access() {
    local remote="${1:-origin}"
    local url err

    if [ "${DEXBOT_SKIP_GIT_PREFLIGHT:-0}" = "1" ]; then
        echo "⚠️  DEXBOT_SKIP_GIT_PREFLIGHT=1 — skipping the remote access check."
        return 0
    fi

    local display_url=""
    if ! url=$(git remote get-url "$remote" 2>/dev/null); then
        echo "❌ Remote '$remote' is not configured — nothing to push to." >&2
        return 1
    fi

    # Never print credentials: an HTTPS origin switched by `dexbot update`
    # may carry a token userinfo (or token query params). Mirror the
    # updater's redaction (modules/git_remote_url.ts: redactRemoteUrl) —
    # strip scheme userinfo whole and mask token-like query values.
    # Case-insensitive query-name pattern: expand each name to per-letter
    # classes ([Tt][Oo]...) so TOKEN=/ApiKey= redact like the TS /gi flag.
    _ci_pattern() {
        local word="$1" out="" ch upper
        while [ -n "$word" ]; do
            ch="${word:0:1}"; word="${word:1}"
            case "$ch" in
                [a-z]) upper=$(printf '%s' "$ch" | tr '[:lower:]' '[:upper:]'); out="$out[$ch$upper]" ;;
                *) out="$out$ch" ;;
            esac
        done
        printf '%s' "$out"
    }
    local names_pattern=""
    local _n
    for _n in token password passwd pwd pass secret access_token access-token accesstoken api_key api-key apikey auth_token auth-token authtoken auth credentials credential signature sig key; do
        [ -n "$names_pattern" ] && names_pattern="$names_pattern|"
        names_pattern="$names_pattern$(_ci_pattern "$_n")"
    done
    unset -f _ci_pattern
    display_url=$(printf '%s' "$url" | sed -E \
        -e 's#([a-zA-Z][a-zA-Z0-9+.-]*://)[^/[:space:]]*@#\1***@#g' \
        -e "s#([?&#]($names_pattern)=)[^&#[:space:]]*#\\1***#g")
    # SCP-like password form (scheme-less only): user:pass@host:path, with
    # the password allowed to span '@' (greedy to the host-colon). The
    # scheme test is anchored: a `://` later in an SCP path/query must not
    # disable SCP masking.
    if [[ ! "$url" =~ ^[A-Za-z][A-Za-z0-9+.-]*:// ]]; then
        display_url=$(printf '%s' "$display_url" | sed -E \
            -e 's#([^/[:space:]:@]+):([^/[:space:]]+)@([^/[:space:]:]+:)#\1:***@\3#g')
    fi

    echo "🔑 Checking '$remote' ($display_url)..."
    # stderr -> capture (for the reason), stdout -> /dev/null (ref list unused).
    if err=$(git ls-remote --heads "$remote" 2>&1 >/dev/null); then
        return 0
    fi

    echo "❌ Cannot read from '$remote' ($display_url) — no branch was touched." >&2
    if [ -n "$err" ]; then
        # First line is the cause ("... Permission denied (publickey)."); the
        # rest is the provider's localized boilerplate.
        echo "   $(printf '%s\n' "$err" | head -n 1)" >&2
    fi
    echo "   Usual causes: the server no longer accepts this SSH key, a provider" >&2
    echo "   incident, or no network. Verify the remote by hand (e.g." >&2
    echo "   'ssh -T git@github.com'), then re-run. Bypass: DEXBOT_SKIP_GIT_PREFLIGHT=1." >&2
    return 1
}
