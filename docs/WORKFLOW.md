# Branch Workflow: test → dev → main

This document describes the branch strategy for DEXBot2 development.

## Branch Hierarchy

```
feature branches
       ↓
    test (testing/staging branch)
       ↓
    dev (active development integration)
       ↓
    main (stable/production releases)
```

## Branch Purposes

- **test**: Primary development branch where feature work lands
- **dev**: Integration/staging branch (receives merges from test)
- **main**: Stable, production-ready branch
- **feature/\***: Feature branches for specific features/fixes

## Agent Git Action Gate (User-Directed Writes)

Agents (AI coding assistants) must **not** proactively ask for or execute git
write actions — they only run them when the user clearly requests them. Git write
actions include: `git add`, `git commit`, `git commit --amend`, `git reset` (any
mode), `git rebase`, `git merge`, `git push`, `git tag`, and branch switching
(`git checkout` / `git switch`). Read-only git commands (`git status`, `git diff`,
`git log`, `git show`) are always allowed.

Interpretation rules:
1. If a user clearly asks for a git write action, execute it.
2. Short approvals like "yes", "ok", "do it", or "go ahead" are valid confirmation
   when they clearly refer to the immediately previous proposed action.
3. If wording is ambiguous, ask one clarifying question before running destructive
   actions.
4. `git commit --amend` is allowed when explicitly requested by the user.
5. Before a git write action, restate the user authorization in one short line.

The branch-promotion scripts (`npm run ptest` / `pdev` / `pmain`) count as git
write actions too — use them only when the user explicitly asks.

## Workflow

### 1. Creating a Feature

```bash
# Start from test (latest testing branch)
git checkout test
git pull origin test

# Create feature branch
git checkout -b feature/my-feature test
```

### 2. Working on a Feature

```bash
# Make your changes, commit as normal
git add .
git commit -m "feat: describe your feature"

# Push to remote when ready for review
git push -u origin feature/my-feature
```

### 3. Testing & Integration

```bash
# When ready for testing, create PR: feature/my-feature → test
# After review and testing passes:
git checkout test
git pull origin test
git merge --no-ff feature/my-feature
git push origin test

# Delete feature branch after merging
git branch -D feature/my-feature
git push origin --delete feature/my-feature
```

### 4. Merging to Dev

```bash
# After test branch is validated and tested
git checkout dev
git pull origin dev
git merge --no-ff test
git push origin dev
```

### 5. Releasing to Main

```bash
# When code is stable and ready for production
git checkout main
git pull origin main
git merge --no-ff dev
git push origin main

# Tag releases
git tag -a v0.X.Y -m "Release version 0.X.Y"
git push origin v0.X.Y
```

## Current Branch Status

Run `git branch -vv` and `git log --oneline main..test | wc -l` / `git log --oneline main..dev | wc -l` for live commit counts.

## Architectural Safety: Copy-on-Write

DEXBot2 uses a Copy-on-Write (COW) grid architecture (frozen master,
isolated `WorkingGrid`, atomic commit). Rule for contributors: feature
branches touching rebalancing/grid planning/order state **must** operate on
`WorkingGrid`, not `manager.orders` directly. Full specification:
[COPY_ON_WRITE_MASTER_PLAN.md](COPY_ON_WRITE_MASTER_PLAN.md); coding rules:
[developer_guide.md#copy-on-write-cow-development-rules](developer_guide.md#copy-on-write-cow-development-rules).
Before promoting `test` -> `dev`, review [COW_INVARIANTS.md](COW_INVARIANTS.md)
for the current stable-theory contract.

---

## Key Rules

### ✅ DO:
- Always pull before creating a feature branch
- Use `--no-ff` flag for merge commits to maintain history
- Work on **test** branch (primary development)
- Push **test** to origin/test
- Merge **test INTO dev** when stable
- Push **dev** after merging from test
- Keep dev and main clean (no direct commits)
- Use feature branches for larger features
- Code review should happen on feature → test PRs
- Integration testing happens on test branch
- Only merge to dev after test validation
- Only merge to main for releases

### ❌ DON'T:
- Never merge dev → test (wrong direction!)
- Never force push to test, dev, or main
- Never commit directly to dev or main
- Never push dev without merging from test first
- Never forget to pull before merging

## Verification & Synchronization

### Check Branch Status
```bash
# View all branches with tracking
git branch -vv

# Count commits ahead of main
echo "test:" && git log --oneline main..test | wc -l
echo "dev:" && git log --oneline main..dev | wc -l

# Both should show the same number
```

### Sync test with dev
The pipeline is one-directional: `test → dev`, never `dev → test`. If `test`
appears to be missing commits that `dev` has, do **not** merge `dev` into
`test` (this is the forbidden direction — see DON'T below). Instead:

```bash
# Check what dev has that test does not
git log --oneline test..dev

# Cherry-pick the specific missing commits forward into test if needed
git checkout test
git pull origin test
git cherry-pick <commit-hash>
git push origin test

# Verify sync counts (both should show the same number)
git log --oneline main..test | wc -l
git log --oneline main..dev | wc -l
```

## Recommended Runtime: `start`

DEXBot2 runs as a **monolithic daemon** (`dexbot start`). This is the production-
recommended mode:

- **Single process** — no PM2, no separate credential daemon management
- **Optional auto-update** — `dexbot update` (or `UPDATER.ACTIVE` in general settings, **default off**) pulls, builds and restarts cleanly; by default the bot only *reports* that a newer release exists
- **Crash restart** — background mode re-spawns on failure
- **Per-bot log files** — each bot logs to `<profiles>/logs/<bot>.log` (`~/.config/dexbot2/profiles/logs` by default)
- **Built-in daemon** — the credential daemon is managed internally

Legacy PM2 mode (`npm run pm2:unlock`) is de-emphasized but still available.

```bash
# Start as background daemon (default)
dexbot start

# Start in foreground (interactive)
dexbot start --foreground

# Start with claw automation
dexbot start --claw-only

# Start credit-only worker in the background (no grid trading, just credit runtime)
dexbot start credit
```

### Shared accounts

Several bots may trade the **same blockchain account** in the monolithic runtime,
but only on **different markets**: `fund_registry` splits assets proportionally
between bots trading the *same* asset (other assets stay separate), and the
account lock is shared between the bots in that one process. Two active bots with the same account and the same `assetA`/`assetB`
pair are rejected at startup — they would keep independent grids over the same
open orders, cancel each other's orders and double-book fills. Give the second
bot a different account or a different market. Spell `preferredAccount`
identically for every bot on one account (name or `1.2.x` id); mixed spellings
are treated as different accounts.

### Overview of CLI Commands

The `dexbot <subcommand>` family provides runtime management. The full
canonical command/alias list is `dexbot --help` (grouped by Runtime/Trading/Config/Analysis/Files; source: `CLI_COMMANDS`/`COMMAND_ALIASES` in `dexbot.ts`). This doc intentionally does not re-enumerate it — the table it used to carry drifted on every new subcommand (most recently `vol`). Two warnings that `--help` does not carry:

> ⚠️ **The `clear*` commands are offline-only** — stop the runtime first
> (`dexbot stop` / `dexbot pm2 stop all`). They detect a live runtime (pid files
> + this install's online PM2 apps) and warn, but the warning is advisory: the
> deletion still runs, a live bot re-creates the state within seconds, and open
> log FDs keep the disk space until it restarts.
>
> `clear*` never touches config — `bots.json`, `keys.json`, the settings files and
> `credit_runtime/` survive. `clear` / `clear-all` do delete the credential audit
> trail `logs/daemon-audit.jsonl` (and its rotated siblings) along with the rest
> of the logs; the preview names it explicitly.

> ℹ️ **Renaming in `dexbot bot` → 2) Modify** migrates persisted state (orders,
> credit, triggers, fund registry, adapter state/overrides, caches, logs,
> exports, PM2 entry) to the new name/key; occupied or locked targets are
> reported and left alone. Stop the bot first, start it under the new name and
> regenerate PM2 apps with `dexbot pm2`. The traded pair comes from
> `assetA`/`assetB`, not the name.

## NPM Scripts for Branch Synchronization

The following npm scripts provide safe, automated branch synchronization:

```bash
# Sync local test to origin/test (safe, no branch switching)
npm run ptest

# Sync test to dev with safe remote push
npm run pdev

# Promote dev to main (full release)
npm run pmain
```

### Script Details

> ⚠️ **Scripts use `--force`, not `--no-ff` merges.** The manual merge flow
> (steps 3–5 above) creates real merge commits and preserves history. The
> sync scripts instead **force-push** `test` to downstream branches, which
> rewrites `dev`/`main` to exactly match `test`. This deliberately bypasses
> the "never force push to dev/main" guard rail (see Key Rules below), so
> **only run them when you explicitly intend a fast-forward release** and
> `test == dev == main` is the desired end state. Prefer the manual merge
> flow for normal promotion; reach for the scripts only when you want
> zero-divergence sync.

| Script | Purpose | What It Does | When to Use |
|--------|---------|-------------|-----------|
| `npm run ptest` | Push test to origin | Checks out `test` (if not on it) and pushes local commits to `origin/test`. Does **not** touch `dev`/`main`. | Daily development; ensures `origin/test` is up-to-date |
| `npm run pdev` | Mirror test onto dev | Pushes `origin/test`, then `git push origin test:dev --force` and updates the local `dev` pointer. No merge commit. | When test is stable and you want `dev` to exactly equal `test` |
| `npm run pmain` | Mirror test onto dev and main | Pushes `origin/test`, then force-pushes `test` to both `dev` and `main` in one `--atomic` push and updates local pointers. **No tagging.** | Full release where `test == dev == main` is intended. Tag manually afterward (see step 5) |

All three scripts run a shared preflight before touching anything
(`scripts/lib/git_preflight.sh`): a read-only `git ls-remote` against `origin`.
An unreachable remote or a rejected SSH key now fails up front instead of
mid-script, and `pmain`'s `--atomic` push keeps `dev`/`main` together — a
refusal moves neither. Bypass the check with `DEXBOT_SKIP_GIT_PREFLIGHT=1`.

Note: `pmain` does **not** create a release tag. Run `git tag -a v0.X.Y -m "..."` manually after `pmain` if you need a tagged release point.

## Troubleshooting

### If you accidentally merged dev into test:
```bash
# Undo the merge on test
git checkout test
git reset --hard HEAD~1

# Verify
git log --oneline -5

# Push to fix remote
git push origin test --force-with-lease
```

### If test is missing commits from dev:
```bash
# This shouldn't happen in normal workflow
# But if it does, identify and cherry-pick missing commits
git checkout test
git log --oneline main..dev  # See what dev has
git log --oneline main..test # See what test has

# Cherry-pick missing commits
git cherry-pick <commit-hash>
git push origin test
```

### If you committed directly to dev (should not happen):
```bash
# Revert from dev
git checkout dev
git revert <commit-hash>
git push origin dev

# Cherry-pick to test if needed
git checkout test
git cherry-pick <commit-hash>
git push origin test

# Fix dev via merge
git checkout dev
git merge test
git push origin dev
```
