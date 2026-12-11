'use strict';
/**
 * modules/constants.ts - Configuration and Constants
 *
 * Global configuration, constants, and defaults for DEXBot2.
 * Most exported objects are frozen at module load to prevent accidental runtime modifications.
 * Local overrides can be loaded from profiles/general.settings.json
 *
 * ===============================================================================
 * EXPORTED CONSTANTS
 * ===============================================================================
 *
 * ENUM DEFINITIONS:
 *   1. ORDER_TYPES - Grid entry categories
 *      { SELL: 'sell', BUY: 'buy', SPREAD: 'spread' }
 *      - SELL: Orders above market price, size in base asset (assetA)
 *      - BUY: Orders below market price, size in quote asset (assetB)
 *      - SPREAD: Placeholder orders in spread zone around market price
 *
 *   2. ORDER_STATES - Order lifecycle states (affects fund tracking)
 *      { VIRTUAL: 'virtual', ACTIVE: 'active', PARTIAL: 'partial' }
 *      - VIRTUAL: Not yet on-chain, size in funds.virtual (reserved)
 *                 Also used for filled orders converted to SPREAD placeholders
 *      - ACTIVE: Placed on-chain, size in funds.committed
 *      - PARTIAL: Partially filled on-chain, mixed state
 *
 * DEFAULT CONFIGURATION (applied when not explicitly set):
 *   3. DEFAULT_CONFIG - Bot configuration defaults
 *      Price: startPrice, minPrice, maxPrice, incrementPercent, targetSpreadPercent
 *      Control: active, dryRun
 *      Trading pair: assetA, assetB
 *      Allocation: weightDistribution, botFunds, coreOrders
 *
 * TIMING PARAMETERS:
 *   4. TIMING - Operational timing constants
 *      SYNC_DELAY_MS, ACCOUNT_TOTALS_TIMEOUT_MS, MILLISECONDS_PER_SECOND
 *      BLOCKCHAIN_FETCH_INTERVAL_MIN, FILL_DEDUPE_WINDOW_MS
 *      FILL_RECORD_RETENTION_MS
 *      LOCK_TIMEOUT_MS, SYNC_LOCK_TIMEOUT_MS
 *      CONNECTION_TIMEOUT_MS, DAEMON_STARTUP_TIMEOUT_MS
 *      RUN_LOOP_DEFAULT_MS, OPEN_ORDERS_SYNC_LOOP_ENABLED, CHECK_INTERVAL_MS
 *      CREDENTIAL_BROADCAST_TIMEOUT_MS, CREDENTIAL_DAEMON_INNER_DEADLINE_MS
 *
 * GRID & ORDER LIMITS:
 *   5. GRID_LIMITS - Grid sizing and scaling constraints
 *      MIN_SPREAD_FACTOR, MIN_ORDER_SIZE_FACTOR, MIN_SPREAD_ORDERS
 *      FUND_INVARIANT_PERCENT_TOLERANCE, GRID_REGENERATION_PERCENTAGE
 *      PARTIAL_DUST_THRESHOLD_PERCENTAGE, PRICE_TOLERANCE_MAX_PERCENT
 *      Includes GRID_COMPARISON sub-object for grid divergence metrics
 *
 *   6. INCREMENT_BOUNDS - Price increment percentage validation
 *      MIN_PERCENT, MAX_PERCENT
 *
 * FEE CONFIGURATION:
 *   7. FEE_PARAMETERS - Fee calculation and reservation parameters
 *      BTS_RESERVATION_MULTIPLIER, BTS_FALLBACK_FEE
 *      MAKER_FEE_PERCENT, MAKER_REFUND_PERCENT, TAKER_FEE_PERCENT
 *      GRAPHENE_FEE_RATE_DENOM, GRAPHENE_COLLATERAL_RATIO_DENOM
 *      BTS_ACQUIRE_THRESHOLD, BTS_ACQUIRE_TARGET_MULTIPLIER, POOL_SLIPPAGE_TOLERANCE
 *
 * API & BLOCKCHAIN:
 *   8. API_LIMITS - Blockchain API call constraints
 *      POOL_BATCH_SIZE, MAX_POOL_SCAN_BATCHES, ORDERBOOK_DEPTH, LP_API_MAX_PAGE
 *
 * FILL PROCESSING:
 *   9. FILL_PROCESSING - Fill event handling configuration
 *      MODE, OPERATION_TYPE,
 *      MAX_CONSECUTIVE_CONSUMER_FAILURES, CONSUMER_BACKOFF_INITIAL_MS, CONSUMER_BACKOFF_MAX_MS
 *      (Fill/broadcast batch sizing is derived from the grid gap-slot count;
 *       see DEXBot._getGapSlotBatchSize.)
 *
 * MARKET ADAPTER CONFIGURATION:
 *   10. MARKET_ADAPTER - Price tracking and grid recalculation trigger settings
 *       AMA_DELTA_THRESHOLD_PERCENT: % change in AMA center price that triggers grid reset
 *       DEFAULT_AMA_KEY: Default AMA profile used for `gridPrice: "ama"`
 *       AMAS: Built-in AMA1..AMA4 presets for market adapter defaults
 *       Related to bot AMA configuration (profiles/bots.json: gridPrice keyword, ama.erPeriod, etc.)
 *       Stored in: profiles/general.settings.json
 *
 * MAINTENANCE & MONITORING:
 *   11. MAINTENANCE - Background maintenance task configuration
 *       CLEANUP_PROBABILITY: Probability of running cleanup on each fill cycle
 *       Note: HEALTH_CHECK_INTERVAL_MS lives under NODE_MANAGEMENT (12)
 *
 *   12. NODE_MANAGEMENT - Multi-node health checking and failover configuration
 *       DEFAULT_NODES: List of BitShares nodes for redundancy
 *       HEALTH_CHECK_INTERVAL_MS, HEALTH_CHECK_TIMEOUT_MS, MAX_PING_MS
 *       BLACKLIST_THRESHOLD: Failures before node is blacklisted
 *       FAILURE_STRIKE_DECAY_MS: How long a live-transport strike lasts
 *       FLAP_WINDOW_MS / FLAP_HALF_LIFE_MS / FLAP_PENALTY_MS_PER_DROP /
 *       FLAP_PENALTY_MAX_MS: time-decayed connection-churn penalty
 *       EXPECTED_CHAIN_ID: BitShares mainnet chain ID validation
 *       SELECTION_STRATEGY: Node selection algorithm (latency + churn penalty)
 *
 *   13. UPDATER - Version checking and update notification
 *       ACTIVE, REPOSITORY_URL, BRANCH, SCHEDULE
 *
 * LOGGING CONFIGURATION:
 *   14. LOGGING_CONFIG - Structured logging configuration
 *       changeTracking: Smart change detection
 *       display.colors: TTY color support
 *       display.fundStatus, display.statusSummary
 *       Categories for enabling/disabling log types
 *
 *   15. LOG_LEVEL - Current logging verbosity level
 *       Affects which messages are displayed: 'debug', 'info', 'warn', 'error'
 *
 *   16. PIPELINE_TIMING - Pipeline execution timing thresholds
 *   17. COW_PERFORMANCE - Copy-on-write grid performance settings
 *   18. REBALANCE_STATES - Rebalance lifecycle state enum
 *   19. COW_ACTIONS - Copy-on-write action type enum
 *       COW_ORIGINS - Copy-on-write action origin/source enum
 *   20. CR_ZONES - Credit ratio zone constants
 *   21. DEFAULT_TARGET_CR - Default target collateral ratio
 *   22. NATIVE_CLIENT - Native blockchain client configuration
 *   23. LAUNCHER - Launcher configuration (PM2, Docker)
 *   24. BUILD_DIR - Build directory path
 *   25. BTS_PRECISION - BTS asset precision
 *   26. DAEMON_ERRORS - Credential daemon error codes
 *   27. DAEMON_CODES - Credential daemon codes
 *   28. CREDENTIAL_PROMPTS - Credential prompt configuration
 *   29. RANGE_QUALITY - Bot-editor pre-entry price-range legend thresholds
 *   30. buildDefaultGeneralSettings() - Build the canonical default
 *       general.settings.json document (first-run seed, editor fallback,
 *       and local-overrides merge all share it)
 *
 * ===============================================================================
 *
 * LOCAL SETTINGS OVERRIDE:
 * Read from profiles/general.settings.json if it exists.
 * Supports overriding any exported constant with custom values.
 * Useful for development, testing, and performance tuning.
 *
 * FREEZING:
 * Most exported objects are frozen at module load to prevent accidental runtime modifications.
 * This ensures constants remain truly constant throughout bot lifetime.
 *
 * ===============================================================================
 */

// Order categories used by the OrderManager when classifying grid entries.

import { BUILD_DIR } from './utils/build_dir.js';
import { readGeneralSettings } from './general_settings.js';
import { mergeSettings, buildNodesView } from './settings_merge.js';
import { getErrorMessage } from './utils/errors.js';
import {
    DEFAULT_FLAP_HALF_LIFE_MS,
    DEFAULT_FLAP_PENALTY_MAX_MS,
    DEFAULT_FLAP_PENALTY_MS_PER_DROP,
    DEFAULT_FLAP_WINDOW_MS,
} from './node_flap_score.js';
const ORDER_TYPES = Object.freeze({
    SELL: 'sell',
    BUY: 'buy',
    SPREAD: 'spread'
});

// Life-cycle states assigned to generated or active orders.
// State transitions affect fund calculations in manager.recalculateFunds()
const ORDER_STATES = Object.freeze({
    VIRTUAL: 'virtual',   // Not on-chain, size in funds.virtual; also used for fully filled orders converted to SPREAD
    ACTIVE: 'active',     // On-chain, size in funds.committed.grid (and .chain if has orderId)
    PARTIAL: 'partial'    // On-chain, partially filled order, size in funds.committed.grid (and .chain if has orderId)
});

// Rebalance lifecycle states used by COW planning/broadcast/commit pipeline.
const REBALANCE_STATES = Object.freeze({
    NORMAL: 'NORMAL',
    REBALANCING: 'REBALANCING',
    BROADCASTING: 'BROADCASTING'
});

// Persistent bootstrap fund drift remains CREATE-blocked; this many observed
// CREATE-blocking checks triggers escalation observability only.
export const BOOTSTRAP_FUND_DRIFT_ESCALATE_CYCLES = 12;

/** Normalize runtime counters without allowing negative, NaN, or infinite values. */
export function normalizeNonNegativeFiniteNumber(value: unknown): number {
    let numericValue: number;
    try {
        numericValue = Number(value);
    } catch {
        return 0;
    }
    return Number.isFinite(numericValue) ? Math.max(0, numericValue) : 0;
}

// Canonical action labels used by grid reconciliation and batch broadcasting.
const COW_ACTIONS = Object.freeze({
    CREATE: 'create',
    CANCEL: 'cancel',
    UPDATE: 'update'
});

// Canonical plan/action ORIGIN labels. A plan stamps `origin` so the execution
// guard can scope a bypass to one producer (never to the whole batch by
// accident). Kept here so the planner that writes the tag and the guard that
// reads it can never drift on the spelling.
//   - SPREAD_CORRECTION: gap-repair creates (may close the spread on the
//     market side); LAST-FILL-GUARD bypasses these CREATEs per-action.
//   - GAP_EVACUATION: in-band rotation UPDATEs proven violation-reducing at
//     plan-build (B-stamp) or re-proven live; LAST-FILL-GUARD bypasses only
//     stamped/validated ones.
const COW_ORIGINS = Object.freeze({
    SPREAD_CORRECTION: 'spread-correction',
    GAP_EVACUATION: 'gap-evacuation'
});

// Defaults applied when instantiating an OrderManager with minimal configuration.
// These values are used when a parameter is not explicitly provided in the bot config.
let DEFAULT_CONFIG = {
    // Price configuration
    startPrice: "pool",          // Market price source: "pool" (liquidity pool), "book" (order book), or numeric value
    minPrice: "2x",               // Lower price bound: "Nx" = N times below startPrice, or numeric value
    maxPrice: "2x",               // Upper price bound: "Nx" = N times above startPrice, or numeric value
    gridPrice: "ama3",            // Reference price for x-factor bounds calculation (default: AMA3 preset).
                                  // "pool"    = use the live pool price for the pair
                                  // "book"    = use the live order book price for the pair
                                  // "ama"/"ama1".."ama4" = use the effective center snapshot from profiles/orders/<botKey>.dynamicgrid.json
                                  // numeric   = fixed numeric value
                                  // null      = use startPrice
    incrementPercent: 0.5,        // Price step between grid levels (0.5 = 0.5% geometric spacing)
    targetSpreadPercent: 2,       // Target spread width between best buy and best sell (2 = 2%)

    // Bot control
    active: true,                 // Whether bot should actively place/manage orders
    dryRun: false,                // If true, simulate operations without blockchain transactions
    creditOnly: false,            // If true, skip grid trading and only run credit operations

    // Trading pair
    assetA: null,                 // Base asset symbol (e.g., "BTS")
    assetB: null,                 // Quote asset symbol (e.g., "USD")

    // Fund allocation
    weightDistribution: { sell: 1, buy: 1 },  // Geometric weight for order sizing (1 = ~1:2 center/outer split, 0.5 = linear)
    botFunds: { sell: "100%", buy: "100%" },      // Percentage of wallet balance to allocate ("100%" or numeric value)
    coreOrders: { sell: 20, buy: 20 },          // Number of window orders to maintain closest to market on each side
    edgeOrders: { buy: 0, sell: 0 },             // Edge-pinned insurance orders resting live outside the window (buy: grid floor, sell: grid ceiling; 0 disables)

    // BTS fee management for non-BTS pairs
    min_BTS_value: null,          // Minimum BTS balance to maintain (null = auto from coreOrders × fees × multiplier)
};

// Range quality zones for price bounds (minPrice/maxPrice multipliers).
// Used for pre-entry legend in the bot editor (mountain-style).
// Thresholds per user spec: green >=2x, yellow >=1.55x, orange 1.4x–1.55x, red <1.4x.
let RANGE_QUALITY = {
    GREEN_MIN: 2.0,   // >=2.0x → green (wide)
    YELLOW_MIN: 1.55, // >=1.55x → yellow (effeciant)
    ORANGE_MIN: 1.4,  // >=1.4x → orange (tight)
    RED_MAX: 1.4,     // <1.4x → red (suizidal) — exclusive upper bound for red
};

// Timing constants used by OrderManager and helpers
let TIMING = {
    SYNC_DELAY_MS: 500,
    ACCOUNT_TOTALS_TIMEOUT_MS: 10000,
    // Conversion factor: milliseconds per second
    MILLISECONDS_PER_SECOND: 1000,
    // Blockchain fetch interval: how often to refresh blockchain account values (in minutes)
    // Default: 240 minutes (4 hours). Set to 0 or non-number to disable periodic fetches.
    BLOCKCHAIN_FETCH_INTERVAL_MIN: 240,

    // Override interval for shared accounts (multiple bots on same account).
    // When the fund registry detects multiple bots on the same account, the fetch
    // interval drops to this value to reduce stale balance window.
    SHARED_ACCOUNT_FETCH_INTERVAL_MIN: 5,

    // BTS acquisition for non-BTS pairs: min cooldown between acquisition attempts (minutes)
    BTS_ACQUIRE_COOLDOWN_MIN: 60,

    // Fill processing timing
    // Claim LEASE for a fill accepted into the queue but not yet booked
    // (deferral, crash). It is NOT the dedupe authority: the processed-fill
    // store refuses a booked key while it is retained, regardless of age;
    // FILL_RECORD_RETENTION_MS bounds that retention, it is not an expiry
    // (docs/FILL_PIPELINE.md stage 2).
    FILL_DEDUPE_WINDOW_MS: 5000,
    FILL_RECORD_RETENTION_MS: 7 * 24 * 60 * 60 * 1000, // 7 days - how long to keep persisted fill records (was 1h, increased to close double-credit window on restarts >1h apart)
    PROCESSED_FILL_PERSIST_BATCH_MS: 250, // 250ms - coalesce processed-fill persistence writes under burst load
    PROCESSED_FILL_PERSIST_BATCH_SIZE: 25, // Flush immediately once this many processed fills are queued
    AUDIT_LOG_MAX_SIZE: 100 * 1024 * 1024,  // 100 MB total disk budget for audit logs (current + rotated)
    AUDIT_LOG_MAX_FILES: 5,                 // number of rotated audit log files to retain

    // Order locking timing
    // Reduced from 30s to 10s to prevent lock-based starvation under high fill rates.
    // Locks that exceed this timeout are auto-expired by _cleanExpiredLocks() to ensure
    // orders are never permanently blocked if a process crashes while holding the lock.
    // This self-healing mechanism prevents deadlocks while still protecting against races.
    LOCK_TIMEOUT_MS: 10000,  // 10 seconds - balances transaction latency with lock starvation prevention

    // Sync lock acquisition timeout - prevents indefinite lock hangs
    // Uses Promise.race() to enforce timeout on lock acquisition attempts
    SYNC_LOCK_TIMEOUT_MS: 20000,  // 20 seconds - prevents deadlocks while allowing slow operations

    // Suspect-empty-read guard (Fix C): an empty open-orders read while the
    // grid still holds placed orders is usually a lagging/partial node, not a
    // genuinely emptied account. Reconciliation is refused for this many
    // consecutive empty reads; only after the limit is confirmed does the
    // sync accept the empty account (virtualize everything). Any non-empty
    // read resets the counter.
    SYNC_SUSPECT_EMPTY_READ_LIMIT: 3,

    // Delay before the confirming re-read when a grid resync observes an EMPTY
    // open-order read. A trigger reset that wipes a live grid on a single
    // 0-order read is the phantom-reset failure mode; the resync demands one
    // confirming re-read (after this delay) before treating the account as
    // genuinely empty. A contradicted re-read (non-empty) aborts acceptance
    // and feeds the fresh snapshot to the resync instead.
    SYNC_EMPTY_READ_CONFIRM_DELAY_MS: 2000,

    // Surplus-cancel grace for freshly placed orders. Spread correction and
    // surplus sweeps run on different count snapshots within one cycle, so a
    // fill landing between them makes the second controller cancel what the
    // first just placed (observed: 4 placed, 3 cancelled seconds later).
    // Orders younger than this are skipped by surplus cancellation and
    // re-evaluated next cycle. Time-bounded by design: genuine misplacements
    // are only delayed, never protected forever.
    SURPLUS_CANCEL_GRACE_MS: 15 * 60 * 1000,

    // Connection and initialization timeouts
    CONNECTION_TIMEOUT_MS: 30000,  // 30 seconds - BitShares client connection establishment timeout
    DAEMON_STARTUP_TIMEOUT_MS: 60000,  // 60 seconds - Private key daemon startup timeout
    RETRY_BACKOFF_CAP_MS: 30000,  // 30 seconds - Max exponential backoff delay for connection retries
    DAEMON_PING_TIMEOUT_MS: 5000,      // 5 seconds - Private key daemon ping/healthcheck timeout
    CREDENTIAL_DAEMON_WATCHDOG_MS: 60000,  // 60 seconds - Credential daemon watchdog polling interval
    // Consecutive failed watchdog probes before the daemon is declared down and
    // grid persistence is suspended. 2 tolerates a single transient timeout
    // (daemon busy signing a large batch) without pausing writes; a genuinely
    // dead daemon still trips on the very next probe (~60s later).
    CREDENTIAL_DAEMON_WATCHDOG_FAILURE_THRESHOLD: 2,

    // Main loop and polling defaults
    RUN_LOOP_DEFAULT_MS: 300000,  // 5 minutes - default open-orders sync cycle delay (env override: OPEN_ORDERS_SYNC_LOOP_MS)
    OPEN_ORDERS_SYNC_LOOP_ENABLED: false,   // Preferred flag: continuous open-order watchdog sync loop (default false — react to fills only)
    CHECK_INTERVAL_MS: 100,  // 100 milliseconds - polling interval for connection/daemon readiness checks

    // Dust health check interval: periodic detection of partials below the dust
    // threshold that were missed by the post-fill pipeline (e.g. from prior
    // bot lifetime after crash/restart).
    DUST_HEALTH_CHECK_INTERVAL_MS: 5 * 60 * 1000,  // 5 minutes
    // DUST_CANCEL_TIMEOUT_MS: Max time to wait for the fill-processing lock
    // before skipping a dust-cancel cycle.  Must be short enough to not starve
    // the timer (5 min / 5 s = 60 slots per interval), but long enough to
    // survive moderate fill-processing bursts.
    DUST_CANCEL_TIMEOUT_MS: 5 * 1000,  // 5 seconds

    // BROADCAST_STALE_CLEAR_MS: a leaked/hung broadcast flag is hard-cleared
    // after this long so it cannot permanently block rebalancing
    // (see manager._clearStaleBroadcastFlag). This is the SINGLE authority on
    // "when is a broadcast region stale": both the maintenance-tick deferral
    // (shouldDeferMaintenanceForBroadcast) and the fill-consumer deferral
    // bound (FILL_BROADCAST_DEFER_MAX_MS, derived below) are expressed in
    // terms of it, so they cannot be tuned out of agreement.
    BROADCAST_STALE_CLEAR_MS: 120000,  // 120 seconds

    // PENDING_BROADCAST_TTL_MS: a CREATE recorded as pending (uncertain
    // broadcast) protects its slot/price from a duplicate CREATE. The entry is
    // normally cleared when the batch resolves; if that resolution is lost
    // (crash, hung poll) a stale entry must not block creates forever. After
    // this TTL it is dropped and the next caught-up read re-verifies the level
    // against the chain instead.
    PENDING_BROADCAST_TTL_MS: 30 * 60 * 1000,  // 30 minutes

    // BATCH_INFLIGHT_STALE_MS / RECOVERY_INFLIGHT_STALE_MS: leak watchdogs for
    // the bot-level pipeline counters. A parked fill queue for minutes with no
    // progress (2026-11-03: _batchInFlight stuck ~2.5 min, queue depth 10) must
    // be surfaced and, when nothing actually holds placement, cleared so the
    // pipeline can recover. Generous: a legitimate create-group reconcile can
    // take minutes. Never force-clear while placement is still held (a live
    // batch owns it).
    BATCH_INFLIGHT_STALE_MS: 10 * 60 * 1000,
    RECOVERY_INFLIGHT_STALE_MS: 10 * 60 * 1000,

    // PLACEMENT_STALE_CLEAR_MS: a placement lease (COW / reconcile / drain)
    // has no natural deadline — a hung chain call or a missed release can hold
    // the exclusive region forever. Fills and rebalances defer while it is
    // held, so the watchdog force-releases a region held far longer than any
    // legitimate path. Sized above the longest observed reconcile (~8 min) and
    // the COW batch ceiling; unlike the broadcast refcount there is no
    // "re-arm on progress" signal, so err generous.
    PLACEMENT_STALE_CLEAR_MS: 15 * 60 * 1000,

    // CHAIN_SIZE_APPLIED_MARKER_TTL_MS: a sync-pass-1 "size already applied"
    // marker is only meaningful until the matching fill history arrives. Stale
    // markers are ignored/dropped so they cannot suppress an unrelated later
    // fill of the same order.
    CHAIN_SIZE_APPLIED_MARKER_TTL_MS: 5 * 60 * 1000,

    // STRUCTURAL_REBUILD_DEFER_MAX_MS: fill-driven rebalances defer while a
    // structural rebuild runs. A hung rebuild (e.g. a 10-minute reconcile) must
    // not defer them silently for its whole duration: after this bound, log at
    // warn every tick so the stall is visible to operators. The deferral
    // itself is kept (correctness beats availability: planning mid-rebuild is
    // exactly the duplicate class), but it is no longer silent.
    STRUCTURAL_REBUILD_DEFER_MAX_MS: 3 * 60 * 1000,

    // BROADCAST_DEFER_SAFETY_MARGIN_MS: headroom added to
    // BROADCAST_STALE_CLEAR_MS when deriving FILL_BROADCAST_DEFER_MAX_MS, so a
    // region that is still considered live by the stale-clear watchdog cannot
    // first trip the fill-consumer deferral bound (which would drop the
    // consumer into the in-lock wait the deferral exists to avoid).
    BROADCAST_DEFER_SAFETY_MARGIN_MS: 30000,  // 30 seconds

    // FILL_BROADCAST_DEFER_MAX_MS: Bound on fill-consumer deferral while a
    // broadcast region is active. The consumer defers (instead of acquiring
    // the fill lock and sleeping up to 30s inside it) so concurrent consumers
    // never queue as lock waiters and time out. Past this bound a stuck flag
    // falls through to the legacy in-lock wait, which still caps at 30s and
    // proceeds — a leaked flag can delay fills, never starve them.
    // Derived after override merge from BROADCAST_STALE_CLEAR_MS +
    // BROADCAST_DEFER_SAFETY_MARGIN_MS (see end of this module), so the
    // ordering invariant holds by construction. The value below is only a
    // floor for that derivation.
    FILL_BROADCAST_DEFER_MAX_MS: 120000,  // 120 seconds (raised after merge to stale-clear + margin)

    // FILL_TOTALS_RETRY_BASE_MS / MAX_MS: Backoff for re-processing fills
    // parked when the accountTotals refresh failed (stale snapshot). The
    // deferred fills are held OUTSIDE the live queue and re-queued on a
    // timer — never dropped, never hot-spun. Delay doubles per consecutive
    // parked cycle (10s, 20s, 40s) capped at 60s; the attempt counter resets
    // on the first cycle with no deferrals.
    FILL_TOTALS_RETRY_BASE_MS: 10 * 1000,  // 10 seconds
    FILL_TOTALS_RETRY_MAX_MS: 60 * 1000,  // 60 seconds

    // SPREAD_STALE_WARN_MS / ESCALATE_MS: Out-of-spread persistence watchdog.
    // The spread check retries every pipeline-empty tick (level-triggered),
    // but a correction can keep producing zero candidates (no funds side, no
    // correctable slots) while the grid sits stale. Past the warn threshold
    // each tick is surfaced; past the escalate threshold maintenance requests
    // a structural resync that re-centers the grid (existing resync guards
    // dedupe concurrent requests; re-center clears any held-plan signature
    // by moving the boundary). Time-based so it holds for any tick cadence.
    SPREAD_STALE_WARN_MS: 10 * 60 * 1000,  // 10 minutes
    SPREAD_STALE_ESCALATE_MS: 30 * 60 * 1000,  // 30 minutes
    // SPREAD_STALE_IN_TOLERANCE_RESET_MS: how long the spread must stay
    // continuously within tolerance before the persistence clock is cleared.
    // A single in-tolerance reading between refusals must NOT clear it: the
    // measured spread oscillates around the threshold, and resetting on each
    // good glance let a live bot sit out of tolerance for 84 minutes while
    // every individual cycle looked recoverable. A placed correction always
    // clears the clock immediately.
    SPREAD_STALE_IN_TOLERANCE_RESET_MS: 10 * 60 * 1000,  // 10 minutes
    // SPREAD_STALE_FUND_ESCALATE_MS: escalated window used when the correction
    // reports a RAIL-OVERSUBSCRIBED fund stall (virtual reservation > chain
    // free on the corrected side, e.g. free 454560 vs virtual 456046). That is
    // not "wait for a fill" — the rail itself must be re-sized from chain
    // truth, which the structural re-center does. A shorter window keeps the
    // side dead for minutes instead of the 84 minutes observed live.
    SPREAD_STALE_FUND_ESCALATE_MS: 5 * 60 * 1000,  // 5 minutes
    // SPREAD_STALE_GEOMETRY_ESCALATE_MS: escalated window used when the
    // correction reports the geometry bind 'last-fill-blocked' — every
    // tightening slot on the corrected side sits at/through the last fill, i.e.
    // the window itself is behind the last fill (boundary/crawl lag). No
    // amount of waiting fixes that; a re-center does, because it re-derives the
    // center AROUND that same pivot. Waiting the structural 30 minutes just
    // leaves the side unquoted. Capped at ONE re-center per pivot value
    // (`_lastGeometryResyncPivotKey`): the pivot does not move with the grid, so
    // a second attempt re-derives the identical veto.
    SPREAD_STALE_GEOMETRY_ESCALATE_MS: 10 * 60 * 1000,  // 10 minutes
    // SPREAD_STALE_PIVOT_EXPIRE_MS: how long after the ONE geometry re-center
    // per pivot the out-of-spread watchdog waits before clearing the
    // LAST-FILL-GUARD pivot (and the bot-scoped last-market-fill reference)
    // outright. Previously that state escalated to NOTHING ("a fill or the
    // pivot TTL is the only heal") — live, a single off-market pivot buy
    // stranded the grid out of spread for the full 24h TTL because every
    // rebuild re-armed the same pivot. Clearing both references lets spread
    // correction trade around the live market again; both re-arm on the next
    // real fill. 0 disables the expiry (legacy behavior).
    SPREAD_STALE_PIVOT_EXPIRE_MS: 20 * 60 * 1000,  // 20 minutes
    // SPREAD_CORRECTION_MAX_ATTEMPTS: bounded attempts for one spread-correction
    // cycle (initial broadcast + fresh-master re-plan retries). Kept next to the
    // other SPREAD_* tunables so the retry budget is centralized; a value < 1
    // falls back to 2. Overridable per deployment under TIMING in
    // profiles/general.settings.json (TIMING is a shallow-merged section).
    SPREAD_CORRECTION_MAX_ATTEMPTS: 2,
    // SPREAD_STALE_TRANSIENT_GRACE: consecutive TRANSIENT spread-correction
    // refusals (stale plan / duplicate CREATE / unclassified non-execution)
    // tolerated before the out-of-spread watchdog stops treating them as
    // retryable and lets the persistent-stale clock escalate to a structural
    // re-center. checkSpreadCondition's bounded re-plan heals most transient
    // refusals in-cycle; the grace keeps a genuinely deadlocked transient from
    // hiding behind the retry path forever.
    SPREAD_STALE_TRANSIENT_GRACE: 3,
    // SPREAD_CORRECTION_SYNC_FRESH_MS: how old the last completed open-orders
    // sync may be before a spread-correction CREATE loses its LAST-FILL-GUARD
    // bypass. A stale local snapshot (old sync or known-unmatched chain
    // orders) can hide the real window edge, so the bypass is withheld and the
    // guard applies instead of trusting the stale anchor. Fail-open when no
    // sync timestamp exists yet.
    SPREAD_CORRECTION_SYNC_FRESH_MS: 10 * 60 * 1000,  // 10 minutes
    // Dedicated escalation cooldown for the spread-stale watchdog. Deliberately
    // separate from BOUNDARY_HOLD_RESYNC_COOLDOWN_MS so tuning boundary-hold
    // behavior never silently changes the spread watchdog cadence.
    SPREAD_STALE_RESYNC_COOLDOWN_MS: 5 * 60 * 1000,  // 5 minutes
    // SPREAD_STALE_RECHECK_MS: level-triggered retry cadence for the spread
    // watchdog. Every clock above (5/10/20/30 min) assumes the spread check is
    // EVALUATED, but with OPEN_ORDERS_SYNC_LOOP_ENABLED=false the only driver
    // is the post-fill path plus the BLOCKCHAIN_FETCH_INTERVAL_MIN (240 min)
    // tick — so an out-of-tolerance grid was re-checked once per 4h and every
    // window above was dead code (live: 86 minutes with no check at all, a
    // second identical batch accepted only when the mid finally moved). While
    // the spread is out of tolerance the watchdog now arms a one-shot recheck
    // at this cadence, so the documented clocks are reachable at any base
    // cadence. 0 disables the retry (legacy cadence-only behavior).
    SPREAD_STALE_RECHECK_MS: 60 * 1000,  // 1 minute

    // BOUNDARY_HOLD_RESYNC_THRESHOLD / COOLDOWN: consecutive boundary-hold
    // batches (each carrying fresh fills) after which the COW executor asks
    // for a guard-aware structural re-center. A hold is correct maker
    // discipline when a guard vetoes stale-priced refills, but a growing run
    // means the grid is trailing the market and fill-less replans cannot heal
    // it (they re-derive the identical veto). At the threshold the executor
    // requests a structural resync that re-derives centers on the live pivot;
    // the cooldown prevents resync storms.
    BOUNDARY_HOLD_RESYNC_THRESHOLD: 4,
    BOUNDARY_HOLD_RESYNC_COOLDOWN_MS: 5 * 60 * 1000,  // 5 minutes

    // GRID_PRICE_INVARIANT_RESYNC_THRESHOLD / COOLDOWN: consecutive COW batches
    // that reject the SAME slot's emission as off-grid, after which the guard
    // asks for a structural resync. Without this an in-process corrupted
    // slot.price is rejected forever: every cycle re-plans from that same slot
    // object (the spread-correction planner carries candidate.price straight
    // from manager.orders), is rejected again, and warns. Nothing heals it
    // short of a restart, so the slot is dead while the bot is alive and the
    // repeated warns train operators to ignore them.
    //
    // The structural resync is the right healer because loadGrid now repairs
    // slot prices from the genesis ladder on reload (both 'log' and 'enforce'
    // modes), and the full-reset fallback rebuilds clean geometry. Auto-healing
    // in place at rejection time is deliberately NOT done: silently overwriting
    // slot.price would erase the diagnostic signal that distinguishes the four
    // corruption sources (legacy persisted state, migration fallback,
    // genesis-identity mismatch, unknown live writer). Count first, escalate on
    // persistence.
    GRID_PRICE_INVARIANT_RESYNC_THRESHOLD: 3,
    GRID_PRICE_INVARIANT_RESYNC_COOLDOWN_MS: 15 * 60 * 1000,  // 15 minutes

    // DEFERRED_HOLD_ESCALATE_MS: how long an unchanged deferred-hold signature
    // (same chain order ids/prices/sizes/reasons) may persist before the hold
    // is escalated to a structural resync. Out-of-rail orphans hold locked
    // funds and are never auto-cancelled per cycle (by design -- cancelling on
    // ambiguous evidence is irreversible), so "held indefinitely" had no exit.
    // The resync is that exit: the full reset's reconcile is update-first
    // (unmatched chain orders are price-updated onto rail slots, cancelling
    // only true surplus), so funds are released without inventing a new
    // cancellation policy.
    DEFERRED_HOLD_ESCALATE_MS: 24 * 60 * 60 * 1000,  // 24 hours
    DEFERRED_HOLD_RESYNC_COOLDOWN_MS: 6 * 60 * 60 * 1000,  // 6 hours

    // Blockchain settle delay before follow-up structural work after a scheduled maintenance action.
    // Gives maintenance-triggered cancels/rebalances time to acquire locks, broadcast, and settle
    // before a deferred grid resync attempts more on-chain changes.
    BLOCKCHAIN_SETTLE_DELAY_MS: 6000,

    // Credit deal proactive renewal timing
    CREDIT_DEAL_CHECK_INTERVAL_MIN: 60,      // How often to check credit deal expiry (minutes)
    CREDIT_DEAL_EXPIRY_THRESHOLD_HOURS: 12,  // Proactively renew deals expiring within this window
    CREDIT_DEAL_SPLIT_MAX_PIECES: 48,        // Max pieces per _splitOversizedCreditDeals cycle (~4.8min at 6s/piece)
    CREDIT_REBORROW_MAX_ATTEMPTS: 6,         // Drop a deferred reborrow after this many failed build/broadcast attempts

    // LOCK_REFRESH_MIN_MS: Minimum interval for refreshing order lock leases during long operations.
    // Prevents lock expiration during extended reconciliations or batch operations.
    // Default: 250ms (4 refreshes per second minimum during long operations).
    LOCK_REFRESH_MIN_MS: 250,

    // LOG_THROTTLE_INTERVAL_MS: Default throttle interval for _logThrottled
    // in accounting.ts et al. Prevents repeated identical log messages from
    // flooding the log during sustained error conditions.
    LOG_THROTTLE_INTERVAL_MS: 30000,

    // BOTS_CONFIG_POLL_INTERVAL_MS: How often to poll bots.json for changes
    // (semantic fingerprint check via adapter_requirement). Guarantees that
    // new/updated active bot entries are detected within this window.
    // Decoupled from the heavy BLOCKCHAIN_FETCH_INTERVAL_MIN (240min) so
    // config changes are visible quickly even on single-bot accounts. This is
    // the single shared interval for both the unlock-wrapper market-adapter
    // watchdog and the per-bot fallback poll in wrapper-less modes.
    BOTS_CONFIG_POLL_INTERVAL_MS: 60 * 1000,

    // CREDENTIAL_BROADCAST_TIMEOUT_MS: Outer timeout for a credential-daemon broadcast
    // request, enforced by the bot socket client (modules/dexbot_credential_client.ts).
    // Rationale: Broadcasts can take much longer than read-only daemon calls because the
    // daemon must sign locally, then push the signed transaction to a BitShares node and
    //   wait for chain inclusion. 30s gives slow mainnet nodes enough headroom on cold
    //   start while still bounding bot-side wait time.
    // If this outer timer fires before the daemon responds, the bot raises a typed
    // BroadcastUncertainError and enters the recovery path (chain may or may not have
    // accepted the operations).
    CREDENTIAL_BROADCAST_TIMEOUT_MS: 30000,

    // CREDENTIAL_DAEMON_INNER_DEADLINE_MS: Inner deadline enforced inside the credential
    // daemon's broadcastWithDeadline (credential-daemon.ts). Must be strictly less than
    // CREDENTIAL_BROADCAST_TIMEOUT_MS so the daemon can report a typed
    // { success:false, code:'BROADCAST_DEADLINE' } failure before the bot-side
    // socket timer fires. 5s of slack is enough for the bot to receive and
    // process the typed reply on a slow connection. 25s gives slow mainnet
    // nodes most of the outer window for a successful broadcast; the recovery
    // path handles whatever takes longer. The deadline caps the TOTAL wall
    // time across all daemon broadcast attempts, so retries can never hang
    // the bot.
    CREDENTIAL_DAEMON_INNER_DEADLINE_MS: 25000,

    // CREDENTIAL_DAEMON_BROADCAST_RETRIES: Number of broadcast attempts pinned
    // to a SINGLE node in the credential daemon's broadcastWithDeadline
    // (attempts total, not retries after the first). All attempts use the
    // same node — only when they ALL fail with failures that provably never
    // reached the chain (pre-transmit: connection setup, WebSocket not open,
    // frame send errors) does the daemon report the node failure to the node
    // health ledger and rotate to the next best node. Uncertain failures (RPC
    // timeout, connection dropped with a response pending) are NEVER retried —
    // the transaction may have landed and a re-sign would duplicate it — they
    // are reported to the bot as BROADCAST_DEADLINE for verify-before-retry.
    // Total wall time across all nodes/attempts stays capped by
    // CREDENTIAL_DAEMON_INNER_DEADLINE_MS.
    CREDENTIAL_DAEMON_BROADCAST_RETRIES: 3,

    // CREDENTIAL_DAEMON_BROADCAST_BACKOFF_MS: Delay between pinned-node
    // attempts in the credential daemon. Pre-transmit failures are fast (no
    // RPC wait), so a short backoff keeps the retry burst well inside the
    // inner deadline.
    CREDENTIAL_DAEMON_BROADCAST_BACKOFF_MS: 1000,

    // CREDENTIAL_DAEMON_SOCKET_TIMEOUT_MS: Idle timeout for credential daemon
    // Unix socket client connections. If a client connects but sends no complete
    // request (no newline-delimited JSON) within this window, the connection is
    // closed. Prevents idle connections from accumulating in the daemon.
    CREDENTIAL_DAEMON_SOCKET_TIMEOUT_MS: 30000,

    // CREDENTIAL_DAEMON_MAX_BUFFER_SIZE: Maximum per-connection buffer size for
    // partial (non-newline-terminated) data. If a client sends more data than
    // this without a newline, the connection is terminated with an error.
    // Prevents OOM from a single malicious or broken client connection.
    CREDENTIAL_DAEMON_MAX_BUFFER_SIZE: 1024 * 1024,

    // SAFETY_NET_SYNC_TIMEOUT_MS: Cap on the post-reconnect safety-net sync
    // in dexbot_class.ts. Must stay below the 20s shutdown lock timeout so
    // it never holds _fillProcessingLock longer than the shutdown deadline.
    SAFETY_NET_SYNC_TIMEOUT_MS: 25000,

    // TARGETED_DRIFT_SYNC_COOLDOWN_MS: Minimum interval between targeted drift
    // reconciliation cycles. Prevents rapid re-triggering when the grid is
    // oscillating around the drift threshold.
    TARGETED_DRIFT_SYNC_COOLDOWN_MS: 60000,

    // LIGHTWEIGHT_SYNC_CHECK_INTERVAL_MS: Interval for the lightweight open-orders consistency
    // check in the maintenance loop. Fetches on-chain order count and compares to grid active
    // order count without a full sync. Catches silent divergence early (e.g., orders that were
    // cancelled externally or never placed).
    // Default: 900000 (15 min) — balances detection speed with blockchain query load.
    LIGHTWEIGHT_SYNC_CHECK_INTERVAL_MS: 900000,

    // SYNC_LOCK_FORCE_RELEASE_AGE_MS: Maximum age for a sync lock before it is force-released.
    // If a sync operation holds the lock longer than this, the lock is released so subsequent
    // syncs are not permanently blocked. The sync that timed out continues running but the lock
    // is detached from it.
    // Derived as SYNC_LOCK_TIMEOUT_MS * 2 after override merge (see end of this module).
    SYNC_LOCK_FORCE_RELEASE_AGE_MS: 40000, // overridden by derivation after merge

    // GRID_LOCK_HOLD_WARN_MS: observability threshold for _gridLock hold
    // duration. That lock has no acquisition timeout and its callers cannot
    // safely recover from a rejected acquire, so an over-long critical
    // section is surfaced (warn + metric) by the maintenance tick rather than
    // timed out or force-released. A hold crossing this threshold means a
    // section is running unbounded and should be bounded at the source.
    GRID_LOCK_HOLD_WARN_MS: 15000,

    // GRID_BLOAT_RESYNC_GRACE_MS: Grace period before the maintenance runtime
    // re-triggers a structural resync for a previously detected grid bloat.
    // Prevents immediate re-triggering when Grid.loadGrid already scheduled one
    // but requestStructuralGridResync was not yet wired (startup path).
    // Default: 300000 (5min) — gives the initial resync time to resolve.
    GRID_BLOAT_RESYNC_GRACE_MS: 300000,

    // MAX_ACCOUNT_TOTALS_AGE_MS: Maximum age of cached accountTotals before
    // optimistic deductions are refused and a fresh chain fetch is required.
    // Prevents optimistic balance drift from diverging too far from chain reality
    // between periodic blockchain fetches.
    // Default: 120000 (2 min) — 2x the shared-account fetch interval so single-bot
    // setups always have a recent-enough baseline.
    MAX_ACCOUNT_TOTALS_AGE_MS: 120000,

    // STALE_TOTALS_WARN_RATE_LIMIT_MS: How often an accountTotals-staleness
    // warning may be repeated for a given manager. Repeated identical warnings
    // per fill batch (when the chain is unreachable) flood the logs; one per
    // interval keeps the signal alive without drowning out other messages.
    STALE_TOTALS_WARN_RATE_LIMIT_MS: 60000,

    // SAFETY_PAUSE_TIMEOUT_MS: Maximum duration a fund recalculation pause may
    // remain active. If pauseFundRecalc is not resumed within this window, a
    // safety watchdog force-resets the counter to prevent permanent fund recalc
    // suppression from a missed finally block.
    // Default: 30000 (30s) — ample for any bulk operation that pauses recalc.
    SAFETY_PAUSE_TIMEOUT_MS: 30000,

    // LOGGER_DRAIN_TIMEOUT_MS: Per-cycle timeout for logger _drainQueue.
    // If a single drain cycle exceeds this, remaining lines are discarded and
    // the flush promise is force-resolved to prevent hanging shutdown.
    // Default: 10000 (10s) — generous for file I/O.
    LOGGER_DRAIN_TIMEOUT_MS: 10000,

    // SLOW_RECONNECT_INTERVAL_MS: Interval for perpetual reconnect polling
    // after all standard exponential-backoff attempts are exhausted.
    // Default: 60000 (60s) — slow but ensures eventual reconnection.
    SLOW_RECONNECT_INTERVAL_MS: 60000,

    // FETCH_HISTORY_PAGE_TIMEOUT_MS: Per-page timeout inside
    // fetchFillHistoryEntries. Prevents a single slow page from blocking
    // the entire history scan for RPC_TIMEOUT_MS.
    // Default: 10000 (10s).
    FETCH_HISTORY_PAGE_TIMEOUT_MS: 10000,

    // FETCH_HISTORY_TOTAL_DEADLINE_MS: Outer deadline for the entire
    // fetchFillHistoryEntries loop. If the scan takes longer than this,
    // it returns partial results rather than blocking notice processing.
    // Default: 60000 (60s).
    FETCH_HISTORY_TOTAL_DEADLINE_MS: 60000,

    // OFFER_CACHE_TTL_MS: TTL for the credit runtime's _objectCache entry
    // for credit offers. After this age, _getOfferById re-fetches from chain.
    // Default: 600000 (10 min) — offers rarely change, so a moderate cache is safe.
    OFFER_CACHE_TTL_MS: 600000,

    // MPA_FEED_MAX_AGE_MS: Maximum age for a cached MPA feed price fallback.
    // If the last known feed price is older than this, it is considered stale
    // and unavailable rather than silently using an outdated value.
    // Default: 1800000 (30 min).
    MPA_FEED_MAX_AGE_MS: 1800000,

    // CREDIT_RATE_MAX_AGE_MS: Maximum age for a cached credit conversion rate
    // fallback. Same rationale as MPA_FEED_MAX_AGE_MS.
    // Default: 900000 (15 min).
    CREDIT_RATE_MAX_AGE_MS: 900000,
};

// Grid limits and scaling constants
let GRID_LIMITS = {
    // MISSING_GENESIS_POLICY: what to do when a persisted grid cannot be tied
    // to a price ladder ("no genesis" -- the genesis-less state analysed in
    // docs/GRID_PRICE_INVARIANT.md). A genesis-less grid is NOT repairable in
    // place: every consumer (nearest-slot adoption, the materialize
    // descriptor-price fallback, edge anchoring) has no authority for a
    // slot's price, which is exactly how an off-grid price became grid evidence
    // and was re-emitted. The load and sync gates refuse that state outright —
    // no tolerance matcher remains.
    //   'rebuild' (default) -- refuse the snapshot and rebuild a clean ladder
    //                         through the existing resync machinery
    //                         (initializeGrid/recalculateGrid, which re-derive
    //                          prices and reconcile update-first, so only true
    //                          surplus is cancelled). Deterministic, but the
    //                          live orders are re-slotted -- the same net effect
    //                          as a manual `dexbot reset`.
    //   'halt'              -- refuse to start and require the operator to run a
    //                         manual grid reset. Strongest fund safety (nothing
    //                         is cancelled without consent); the bot stays down
    //                         until a human acts, so it is opt-in, not default.
    // Read as `config.gridLimits.MISSING_GENESIS_POLICY` (see
    // modules/order/genesis_policy.ts); any other value falls back to 'rebuild'.
    MISSING_GENESIS_POLICY: 'rebuild',

    // MISSING_GENESIS_MISMATCH_RATIO: share of persisted slots that must match
    // the config-derived rail before a migrated (genesis-less) snapshot may
    // adopt that rail as its genesis. Above it, the config was edited since the
    // snapshot, so the config-derived ladder is a DIFFERENT generation:
    // adopting it would mass-virtualize live order tracking in 'enforce' mode
    // (or flood the log in 'log' mode) and persist a genesis the live grid does
    // not match. Treated as a missing genesis instead -- refused, never adopted.
    MISSING_GENESIS_MISMATCH_RATIO: 0.5,

    // LIVE_RECENTER_NEAR_SIDE_SHARE: fixed share (fraction) of the bot's own
    // total relative range assigned to the NEAR side when an AMA-relative
    // generation is retried around the live market (the
    // `_recenteredOnLiveMarket` retry in initializeGrid). The share is fixed
    // here and applied to the bot's configured range: total log width
    // W = ln(minMult) + ln(maxMult) from its `Nx` bounds, split in log space
    // around the live price — NEAR_SIDE_SHARE (default 1/3) toward the trend
    // direction the market moved, the remainder (2/3) on the far side back
    // toward the lagging AMA center. So a market above the AMA gets a 1:2
    // (sell:buy) window instead of the 1:1 symmetric rebase: the bounds move
    // less than the full AMA→market jump and the grid keeps more room on the
    // side price would travel back to. This is the opposite tilt to AMA
    // range scaling (which shifts the band toward the trend); on the retry
    // it replaces any slope tilt rather than stacking on it. Both-relative
    // bounds only (a numeric hard bound is never moved); a side is widened
    // past its share only when the orders that actually need slots (open
    // orders capped by the configured window) would not fit. 0.5 restores
    // the symmetric 1:1 rebase; values outside (0, 1)
    // fall back to 1/3. Read via `config.gridLimits` when present, else here.
    LIVE_RECENTER_NEAR_SIDE_SHARE: 1 / 3,

    // MIN_SPREAD_FACTOR: Ensures spread is at least (incrementPercent × MIN_SPREAD_FACTOR) slots wide.
    // Rationale: Spread must be sufficiently wide to:
    //   1. Avoid order collision (orders too close get rejected by blockchain)
    //   2. Allow bid-ask arbitrage room (market makers profit from the spread)
    //   3. Scale proportionally to grid spacing (tighter increments need tighter spread buffer)
    //
    // Example Calculation (incrementPercent = 0.5%, targetSpread = 2%):
    //   - MIN_SPREAD_FACTOR = 2.1 → minSpread = 0.5% × 2.1 = 1.05%
    //   - But target is 2%, so final spread = max(1.05%, 2%) = 2% (target wins)
    //   - This ensures spread is at least (0.5% × 2.1) but respects user's targetSpread
    //
    // Default: 2.1 ensures 3-slot minimum gap even with tight increment (see modules/order/utils/math.ts::calculateGapSlots)
    MIN_SPREAD_FACTOR: 2.1,

    // MIN_ORDER_SIZE_FACTOR: Minimum order size = blockchain_minimum × this factor.
    // Rationale: Orders smaller than blockchain minimum are rejected.
    //   - Blockchain minimum ≈ 1 satoshi (10^-8 per unit)
    //   - Float arithmetic and fee deductions can round amounts down
    //   - Safety factor = 50× ensures orders survive rounding
    // Example: If blockchainMin = 1 BTS, then minSize = 50 BTS (very conservative for mainnet)
    // This trades off efficiency (larger minimum) for reliability (never hits rounding floor)
    MIN_ORDER_SIZE_FACTOR: 50,

    // PRICE_TOLERANCE_MAX_PERCENT: Maximum price tolerance as fraction of grid price.
    // Clamps calculatePriceTolerance so tiny dust-sized orders never produce tolerances
    // larger than this fraction. 0.01 = 1% of price.
    PRICE_TOLERANCE_MAX_PERCENT: 0.01,

    // PRICE_TOLERANCE_MIN_ABSOLUTE: Floor for the price tolerance cap in price units.
    // Ensures the cap is non-zero even for extremely cheap assets.
    PRICE_TOLERANCE_MIN_ABSOLUTE: 0.0001,

    // GRID_REGENERATION_PERCENTAGE: Trigger threshold for automatic grid size recalculation.
    // Works in BOTH directions (bidirectional), sharing one threshold:
    //   GROW: IF (availableFunds / allocatedCapital) x 100 >= threshold -> regenerate
    //     After fills, free balance rises relative to allocated grid capital.
    //   SHRINK: IF (gridTracked - allocatedCapital) / allocatedCapital x 100 >= threshold
    //     -> regenerate. After external fund removal the grid-tracked size
    //     (ACTIVE + PARTIAL + VIRTUAL) stays put while the allocation sinks, so
    //     affected orders are resized down (limit_order_update to a smaller size,
    //     which releases funds back on chain). Deliberately NOT based on per-side
    //     chain-total drops: a normal fill moves value across sides (pays one
    //     asset, receives the other), so fill handling owns that resize.
    // Rationale: After fills, free balance rises relative to allocated grid capital.
    //   - 3% = regen triggered when available funds represent ≥3% of side allocation
    //   - This allows gradual accumulation while preventing lag during high-fill periods
    //   - If threshold too low: constant regeneration (churn, fees)
    //   - If threshold too high: capital remains underutilized, grid undersized
    // Example: 20 active orders × 100 BTS each = 2000 BTS grid
    //   - availableFunds ≥ 60 BTS → (60/2000 = 3%) triggers regeneration
    //   - Allows ~3 fill-proceeds before resize (reduces churn)
    // Checked independently per side, allowing asymmetric fill patterns.
    GRID_REGENERATION_PERCENTAGE: 3,



    // PARTIAL_DUST_THRESHOLD_PERCENTAGE: Threshold for treating partially-filled orders as "dust".
    // Formula: IF (actualSize / idealSize) × 100 < threshold → dust
    // Rationale: Partially-filled orders become progressively smaller.
    //   - 5% = orders below 5% of ideal size are rotated (to restore grid symmetry)
    //   - Dust orders waste grid slots (they should be closed or brought back to ideal size)
    //   - Rotation replaces dust order with a fresh one at proper size
    //   - Detects both accidental low fills and normal fill-chain truncation
    // Example: idealSize = 100 BTS, but actual = 3 BTS → (3/100 = 3%) < 5% → dust
    //   - This order would be rotated to free the slot
    PARTIAL_DUST_THRESHOLD_PERCENTAGE: 5,

    // Allowed drift fraction before triggering fund-invariant recovery (0.1% = 0.001).
    FUND_INVARIANT_PERCENT_TOLERANCE: 0.1,

    // FUND_INVARIANT_HEAL_ON_RECOVERY_FAIL: guarded "trust-chain" free-balance
    // seeding on recovery failure. When recovery keeps failing on the SAME
    // one-sided drift (e.g. SELL tracked-free is consistently short of the
    // chain total after a fill/broadcast chaos window), re-seed the tracked
    // FREE balance for that side from the freshly fetched chain total minus
    // the (already chain-reconciled) committed grid sizes, instead of looping
    // recovery attempts and eventually blocking new orders. Default off —
    // free-balance derivation can absorb third-party locked funds on SHARED
    // accounts, so this is opt-in and (unless the allow-shared switch below is
    // also set) refused when more than one bot is registered on the account.
    FUND_INVARIANT_HEAL_ON_RECOVERY_FAIL: false,

    // FUND_INVARIANT_HEAL_ALLOW_SHARED: permit the trust-chain heal even when
    // multiple bots are registered on the same account. total = free + grid is
    // then only an approximation of this bot's share (other bots' committed
    // orders are part of the chain total); only enable when the account is
    // exclusively managed by one bot at a time.
    FUND_INVARIANT_HEAL_ALLOW_SHARED: false,

    // FUND_INVARIANT_HEAL_MIN_PERSISTENT_CHECKS: consecutive fund-invariant
    // checks that must report the same one-sided drift (same side, same
    // direction) before the trust-chain heal may seed the free balance. Keeps
    // a single transient mismatch from triggering a heal.
    FUND_INVARIANT_HEAL_MIN_PERSISTENT_CHECKS: 2,

    // FUND_INVARIANT_HEAL_MIN_PERSIST_MS: minimum wall-clock span between the
    // first and last recorded drift check before the trust-chain heal may
    // apply. A single busy fill cycle can run two quick recalculateFunds
    // calls back-to-back; the duration gate keeps a sub-second double-recalc
    // from satisfying the persistence requirement. 0 disables the gate.
    FUND_INVARIANT_HEAL_MIN_PERSIST_MS: 30 * 1000,

    // MIN_SPREAD_ORDERS: Minimum number of empty slots in spread zone (between best buy and best sell).
    // Rationale: Spread must be sufficiently wide to:
    //   1. Prevent order collision (blockchain rejects orders with identical price)
    //   2. Ensure market makers profit from the bid-ask difference
    //   3. Allow price movement without orders crossing each other
    // Default: 2 (at least 2 empty slots between buy and sell sides)
    // Example: Buy @ 99.9, empty, empty, Sell @ 100.1 → 2-slot spread (acceptable)
    //         Buy @ 99.9, empty, Sell @ 100.0 → 1-slot spread (too tight, rebalance triggered)
    MIN_SPREAD_ORDERS: 2,

    // GAP_EVACUATION_STREAK_THRESHOLD: Consecutive rebalance cycles a live
    // on-chain order may sit inside the gap band (by slot-index geometry)
    // before it is treated as a stuck gap-evacuation candidate. The streak
    // is in-memory on the manager and resets on restart (a restart re-plans
    // evacuation from scratch anyway).
    GAP_EVACUATION_STREAK_THRESHOLD: 2,

    // GAP_EVACUATION_CANCEL_THRESHOLD: Consecutive cycles after which the
    // manager queues a cancel-only evacuation correction for a stuck in-band
    // order (detected by GAP_EVACUATION_STREAK_THRESHOLD, which acts as the
    // warn threshold one cycle earlier). Cancel settles the slot back to a
    // spread placeholder — no re-placement, fee-light.
    GAP_EVACUATION_CANCEL_THRESHOLD: 3,

    // LAST_FILL_PIVOT_TTL_MS: Maximum age of a persisted LAST-FILL-GUARD
    // pivot for it to be re-armed at startup. The pivot is a "latest fill"
    // fact, not a permanent ratchet: after long downtime (dormant bot, stale
    // market regime) a restored pivot would veto legitimate placements
    // indefinitely, so it expires instead. In-memory pivots acquired at
    // runtime are NOT expired — the guard has no clock there and the pivot
    // is refreshed by every fresh fill.
    LAST_FILL_PIVOT_TTL_MS: 24 * 60 * 60 * 1000,  // 24 hours

    // LAST_FILL_REFUSED_LEVEL_TTL_MS is retained: analysis/grid_correction_check.ts
    // still uses it to bucket historical refusal events when replaying old logs.
    // It has no runtime reader — every fill arms the guard now.
    LAST_FILL_REFUSED_LEVEL_TTL_MS: 30 * 60 * 1000,  // 30 minutes

    // Fill authority note: the pivot's wrong-side/distance/market-freshness
    // bounds were removed with the fill-authoritative policy. Generated per-bot
    // profiles may still carry those legacy keys; the merge keeps them as inert
    // data and no code reads them.

    // Grid comparison metrics
    // Detects significant divergence between calculated (in-memory) and persisted grid state
    // after order fills and rotations
    // NOTE: Independent from MARKET_ADAPTER.AMA_DELTA_THRESHOLD_PERCENT
    //   - RMS_PERCENTAGE: Triggers grid reset when calculated grid diverges from blockchain state
    //   - AMA_DELTA_THRESHOLD_PERCENT: Triggers grid reset when AMA center price moves significantly
    //   Both can be configured independently in profiles/general.settings.json
    GRID_COMPARISON: {
        // Metric calculation: RMS (Root Mean Square) of relative order size differences
        // Formula: RMS = √(mean of ((calculated - persisted) / persisted)²)
        // Represents the quadratic mean of relative size errors

        // Divergence threshold for automatic grid regeneration (RMS as percentage)
        // When compareGrids() metric exceeds this threshold, updateGridOrderSizes will be triggered
        // Set to 0 to completely disable RMS divergence checks (Issue #5: RMS Divergence Check Disabling)
        //
        // RMS Threshold Reference Table (for 5% distribution: 5% outliers, 95% perfect):
        // ┌────────────────────────────────────────────────────────┐
        // │ RMS %       │ Avg Error │ Description                 │
        // ├────────────────────────────────────────────────────────┤
        // │ 0           │ N/A       │ Disabled (no checks)        │
        // │ 4.5%        │ ~1.0%     │ Very strict                 │
        // │ 9.8%        │ ~2.2%     │ Strict                      │
        // │ 14.3%       │ ~3.2%     │ Default (balanced)          │
        // │ 20.1%       │ ~4.5%     │ Lenient                     │
        // │ 31.7%       │ ~7.1%     │ Very lenient                │
        // │ 44.7%       │ ~10%      │ Extremely lenient           │
        // └────────────────────────────────────────────────────────┘
        RMS_PERCENTAGE: 14.3
    },

    // RELATIVE_ORDER_UPDATE_THRESHOLD_PERCENT: Relative threshold for in-memory
    // order equality checks in COW delta planning.
    // Example: 0.1 means two values are considered equal when diff < 0.1% of magnitude.
    // This value is config-aware: it is passed to buildDelta via
    // manager._getCowComparePrecisions(). Integer asset precision is an
    // additional (finer) floor, not the only filter.
    RELATIVE_ORDER_UPDATE_THRESHOLD_PERCENT: 0.1,

    // SIZE_UPDATE_MIN_CHANGE_PERCENT: Minimum relative size change before the
    // funds/divergence resize emits a limit_order_update for a slot. The resize
    // used to emit an UPDATE for any one-satoshi difference, so on shared
    // accounts (where the funds-ratio trigger fires every tick) a 0.04% drift
    // produced a full 20-order update batch that was then refused at commit.
    // The resolved value is clamped to at least RELATIVE_ORDER_UPDATE_THRESHOLD_PERCENT:
    // a value of 0 means "smallest safe threshold", not one-satoshi emission.
    SIZE_UPDATE_MIN_CHANGE_PERCENT: 3,

};

/**
 * Pivot-mid verification knobs retired with the fill-authoritative policy.
 * They are no longer read by any runtime path, so per-bot order snapshots must
 * neither persist nor expose them as operator-tunable config. TTL stays live.
 */
const LEGACY_INERT_GRID_LIMIT_KEYS = [
    'LAST_FILL_PIVOT_WRONG_SIDE_TOLERANCE_STEPS',
    'LAST_FILL_PIVOT_MAX_MID_DISTANCE_STEPS',
    'LAST_FILL_PIVOT_MARKET_FRESH_MS',
] as const;

// Increment percentage bounds for grid configuration
let INCREMENT_BOUNDS = {
    // Minimum increment percentage allowed (0.01%)
    MIN_PERCENT: 0.01,
    // Maximum increment percentage allowed (10%)
    MAX_PERCENT: 10
};

// Fee-related parameters for order operations
let FEE_PARAMETERS = {
    // BTS_RESERVATION_MULTIPLIER: Factor applied to totalTargetOrders to reserve BTS fee budget.
    // Formula: BTS reserved = totalTargetOrders × BTS_RESERVATION_MULTIPLIER
    // Rationale: Each order can be updated/cancelled during rebalancing, and each operation incurs a fee.
    //   - Conservative estimate: each order may be touched ~5 times during its lifetime
    //   - Orders get: created (1 fee), rotated (2 fees: cancel + place), updated (1 fee), cancelled (1 fee)
    //   - So ~5 fees per order is safe buffer to prevent fee starvation
    // Example: 20 active orders → 20 × 5 = 100 BTS reserved for fee operations
    // Set to 0 to disable fee reservation (not recommended for production).
    BTS_RESERVATION_MULTIPLIER: 5,
    
    // Fallback BTS fee (satoshis) when dynamic fee calculation fails.
    // Rationale: During startup or when fee API is unavailable, use this conservative estimate.
    //   - 100 satoshis = 0.001 BTS (BTS_PRECISION = 5)
    //   - Using satoshi precision prevents integer division errors
    //   - Actual fees are calculated and deducted once fee API responds
    BTS_FALLBACK_FEE: 100,
    
    // MAKER_FEE_PERCENT: Percentage of base fee charged for maker orders (orders that rest in book).
    // Rationale: BitShares incentivizes providing liquidity (making orders) with lower fees.
    //   - 0.1 = 10% of the base order creation fee
    //   - Typical: 2 BTS base fee × 0.1 = 0.2 BTS charged (maker)
    //   - vs. 2 BTS for taker orders (taker: 100% of base fee)
    //   - This 10× discount encourages grid bots (primarily makers) to place orders
    MAKER_FEE_PERCENT: 0.1,
    
    // MAKER_REFUND_PERCENT: Percentage of maker fee refunded after order execution/cancellation.
    // Rationale: BitShares refunds unused maker fees when order is cancelled or fills.
    //   - 0.9 = 90% refund of the maker fee paid
    //   - Typical: Paid 0.2 BTS, get 0.18 BTS refund, net cost 0.02 BTS
    //   - Refund arrives in a separate transaction after cancellation
    //   - This incentive structure encourages taker participation (market efficiency)
    MAKER_REFUND_PERCENT: 0.9,
    
    // TAKER_FEE_PERCENT: Percentage of base fee charged for taker orders (orders that cross spread).
    // Rationale: Takers (who immediately fill) pay full fee; they consume liquidity.
    //   - 1.0 = 100% of the base order creation fee
    //   - Typical: 2 BTS base fee × 1.0 = 2 BTS charged (no refund)
    //   - Full fee covers order broadcast and execution costs
    TAKER_FEE_PERCENT: 1.0,

    // GRAPHENE_FEE_RATE_DENOM: BitShares credit-offer fee-rate denominator.
    // The on-chain fee_rate is an integer; fee percent = fee_rate / DENOM.
    // Example: fee_rate 30000 → 30000 / 1000000 = 3% flat fee at repayment.
    GRAPHENE_FEE_RATE_DENOM: 1000000,

    // DEFAULT_MAX_FEE_RATE_PER_DAY: Default maximum daily fee rate for credit offers.
    // 1/2900 ≈ 0.0003448 = 0.03448% per day = ~1.034% per month.
    // This provides a reasonable default cap so short-duration high-flat-fee offers
    // are rejected while long-duration low-flat-fee offers are accepted.
    DEFAULT_MAX_FEE_RATE_PER_DAY: 1 / 2900,

    // GRAPHENE_COLLATERAL_RATIO_DENOM: Denominator for target_collateral_ratio in call_order_update operations.
    // Matches the protocol constant in bitshares-core (libraries/protocol/include/graphene/protocol/config.hpp).
    // On-chain value = human_CR * DENOM. Example: 2.0 CR → 2000 on chain.
    GRAPHENE_COLLATERAL_RATIO_DENOM: 1000,

    // BTS_ACQUIRE_THRESHOLD: Trigger acquisition when BTS free drops below min_BTS_value × this factor.
    // At 1.0, acquisition fires exactly when BTS hits min_BTS_value.
    BTS_ACQUIRE_THRESHOLD: 1,

    // BTS_ACQUIRE_TARGET_MULTIPLIER: Target BTS after acquisition = min_BTS_value × this factor.
    // At 3.0, fills to 3× min_BTS_value, creating a hysteresis band.
    // The bot won't re-acquire until it burns through 2× min_BTS_value in fees.
    BTS_ACQUIRE_TARGET_MULTIPLIER: 3,

    // POOL_SLIPPAGE_TOLERANCE: Max slippage for pool swaps (decimal fraction).
    // min_to_receive = expectedAmount × (1 - tolerance).
    POOL_SLIPPAGE_TOLERANCE: 0.02,

    // FEE_CACHE_RETRY_ATTEMPTS: Number of retry attempts for fee cache initialization per asset.
    // Each failed asset is retried with linear backoff (delay × attempt number).
    // The sleep fires only between attempts, not after the final one, so 3 attempts
    // produce 2 delays (1s + 2s = 3s worst-case wait per asset).
    FEE_CACHE_RETRY_ATTEMPTS: 3,

    // FEE_CACHE_RETRY_DELAY_MS: Base delay in ms between fee cache retry attempts.
    // Actual delay = FEE_CACHE_RETRY_DELAY_MS × attempt_number (linear backoff).
    FEE_CACHE_RETRY_DELAY_MS: 1000,

};

// Collateral ratio health zones for MPA position management.
// Only the red boundaries are stored; everything between is green (acceptable).
let CR_ZONES = Object.freeze({
    RED_HIGH: 3.0,
    RED_LOW:  1.7,
});

// Default target collateral ratio when returning to green zone.
// Computed as the midpoint of the green band.
const DEFAULT_TARGET_CR = (CR_ZONES.RED_LOW + CR_ZONES.RED_HIGH) / 2;

// Build output directory name (relative to project root).
// Centralized in modules/utils/build_dir.ts to avoid circular dependency with
// general_settings.ts (both constants.ts and general_settings.ts import it).

const DAEMON_ERRORS = Object.freeze({
    SESSION_EXPIRED: 'invalid or expired session',
    SOURCE_AUTH_DENIED: 'invalid source authentication',
});

// DAEMON_CODES: Canonical error-code constants shared between the credential
// daemon, the bot client, and tests. Every code value is identical to its
// property name so that a receiver comparing against e.g.
// err.code === DAEMON_CODES.BROADCAST_DEADLINE stays in sync with
// senders that assign the same symbol.
const DAEMON_CODES = Object.freeze({
    BROADCAST_DEADLINE: 'BROADCAST_DEADLINE',
    CREDENTIAL_DAEMON_UNAVAILABLE: 'CREDENTIAL_DAEMON_UNAVAILABLE',
});

// Interactive credential-prompt limits
// (modules/chain_keys.ts master-password authentication, etc.).
// Capped to prevent infinite stdin loops on a corrupted vault or a forgotten
// password without requiring Ctrl+C.
let CREDENTIAL_PROMPTS = {
    // MAX_MASTER_PASSWORD_ATTEMPTS: Hard upper bound on master-password
    // retries. The vault unlock throws MasterPasswordError after this many
    // failed attempts. The check is enforced both in _promptPassword and at
    // the top of the authenticate() loop as defense-in-depth.
    // 3 attempts: scrypt N=2^17 makes each guess expensive (~1s), so 3
    // attempts absorbs legitimate typos without meaningfully weakening
    // brute-force resistance.
    MAX_MASTER_PASSWORD_ATTEMPTS: 3,
};

// BTS blockchain precision constant.
// Number of decimal places for BTS on BitShares (5 decimals → 1 satoshi = 0.00001 BTS).
// Used for converting raw chain deferred_fee to float BTS in sync/reconcile paths.
let BTS_PRECISION = 5;

// API request limits and batch sizes for blockchain operations
let API_LIMITS = {
    // Maximum number of liquidity pools per batch request during pool scanning
    POOL_BATCH_SIZE: 100,
    // Maximum number of batch iterations for pool scanning (~10k total pools)
    MAX_POOL_SCAN_BATCHES: 100,
    // Depth of order book to fetch for market price derivation
    ORDERBOOK_DEPTH: 5,
    // Maximum page for LP history API queries (market adapter)
    LP_API_MAX_PAGE: 101,
};

// Fill processing configuration
let FILL_PROCESSING = {
    // Mode for fill processing: 'history' reads from historical fills
    MODE: 'history',
    // Operation type for fill_order blockchain operations
    OPERATION_TYPE: 4,

    // NOTE: fill/broadcast batch sizing is derived from the grid gap-slot
    // count (DEXBot._getGapSlotBatchSize). There is deliberately no fixed
    // fill-batch or ops-per-broadcast constant here.

    // COALESCE_BACKLOG_REPLAY: when true, a fill backlog larger than the
    // gap-slot batch size is planned as ONE reconcile instead of the default
    // chunked replay (each chunk mutating the boundary before broadcasting).
    // Reuses the existing unified-plan path; the boundary-shift budget and
    // _getMaxOpsPerBroadcast still bound the shift and split the broadcast
    // into gapSlots+1-op transactions, so this only removes the intermediate
    // plan/broadcast cycles (Stale-Restart #5). Default OFF: opt-in rollout
    // for the live boundary engine, overridable per bot via
    // `fillProcessing.COALESCE_BACKLOG_REPLAY` in bots.json (or globally via
    // FILL_PROCESSING in general.settings.json).
    COALESCE_BACKLOG_REPLAY: false,

    // GRID_BLOCKED_ESCALATE_CYCLES: how many consecutive UNREADABLE pipeline
    // readings a guard tolerates before it escalates. Shared by two consumers:
    //  1. `noteGridUpdateBlockers` — escalates `unknown-blocker` to a structural
    //     resync (busy states — fills in flight, unresolved broadcasts, held
    //     placement regions — are normal work and never escalate);
    //  2. `Accountant._verifyFundInvariants` — forces the fund-invariant CRITICAL
    //     check instead of deferring forever on a malformed manager field.
    // Tuning it changes BOTH. A cycle count, not a timing window: deliberately
    // not a TIMING entry (see modules/timing_policy.ts) and must not become one.
    GRID_BLOCKED_ESCALATE_CYCLES: 12,

    // MAX_CONSECUTIVE_CONSUMER_FAILURES: Threshold for the _consumeFillQueue
    // watchdog. Below this count, the consumer re-schedules on every failure
    // via setImmediate. At or above this count, the consumer switches to
    // exponential backoff (see CONSUMER_BACKOFF_* below) instead of stopping
    // permanently. The counter is reset on the consumer's success path and on
    // shutdown, so transient failure bursts (e.g., a credential daemon outage
    // that self-resolves) recover automatically once a cycle succeeds.
    MAX_CONSECUTIVE_CONSUMER_FAILURES: 5,

    // CONSUMER_BACKOFF_INITIAL_MS: First backoff delay after the consumer
    // has hit MAX_CONSECUTIVE_CONSUMER_FAILURES. Each subsequent failure
    // doubles the delay up to CONSUMER_BACKOFF_MAX_MS.
    CONSUMER_BACKOFF_INITIAL_MS: 15000,

    // CONSUMER_BACKOFF_MAX_MS: Upper bound on the consumer's backoff delay
    // between retries once the failure budget is exhausted. With defaults
    // (5 failures, 15s initial, 60s cap) the worst-case retry interval
    // after a sustained outage is 60 seconds. The consumer NEVER stops
    // re-scheduling entirely — the original infinite setImmediate loop was
    // changed to slow-but-persistent retries.
    // Reduced from 300s to 60s per tuning review: time-sensitive fills (e.g.,
    // credential daemon recovery) should not wait 5 minutes between retries.
    CONSUMER_BACKOFF_MAX_MS: 60000,

    // CORRECTION_LOCK_HOLD_BUDGET_MS: wall-clock budget for the sequential
    // price-update drain in correctAllPriceMismatches. That drain holds
    // _gridLock (no acquisition timeout), so the invariant to protect is
    // *lock-hold duration*, not update count: each update costs SYNC_DELAY_MS
    // plus its RPC round-trip, and that round-trip grows with chain
    // congestion. The drain stops pulling new updates once this much time has
    // elapsed, so a slow chain drains fewer per cycle instead of holding the
    // lock past the 20s fill-lock timeout (the "Lock acquisition timeout"
    // cascade). Cancel-class entries (duplicate orphans / surplus / type
    // mismatch) are ALWAYS fully drained — they are batched with no inter-op
    // delay and are fund-safety-critical — and are never charged against this
    // budget. Only the sequential price-update loop is budgeted; the
    // remainder stays queued durably and re-drains on the next cycle.
    CORRECTION_LOCK_HOLD_BUDGET_MS: 4000,

    // CORRECTION_MAX_UPDATES_PER_CYCLE: optional hard cap on price updates
    // drained per cycle, layered on top of CORRECTION_LOCK_HOLD_BUDGET_MS.
    // Default null = no count cap (the hold-time budget alone governs, so the
    // bound adapts to real RPC latency); a positive integer pins the count;
    // 0 drains no price updates this cycle. Cancel-class entries are never
    // budgeted by either knob.
    CORRECTION_MAX_UPDATES_PER_CYCLE: null,

    // CORRECTION_INTER_OP_DELAY_MS: spacing between successive correction
    // broadcasts (one update/cancel RPC per iteration). Default null inherits
    // TIMING.SYNC_DELAY_MS (500ms) — the production pacing that keeps a burst
    // of corrections from looking like a flood to the node. Exposed as a
    // config knob so tests can drive the drain at 0ms without wall-clock
    // sleeps; 0 is honored verbatim.
    CORRECTION_INTER_OP_DELAY_MS: null,

    // CORRECTION_QUEUE_WARN_THRESHOLD: emit a rate-limited warn when the
    // persisted correction queue reaches this size, so a growing backlog is
    // surfaced instead of silently starving placements.
    CORRECTION_QUEUE_WARN_THRESHOLD: 10,

    // CORRECTION_QUEUE_WARN_RATE_LIMIT_MS: minimum spacing between
    // correction-backlog warns (the drain runs every maintenance tick; the
    // alarm must not spam).
    CORRECTION_QUEUE_WARN_RATE_LIMIT_MS: 5 * 60 * 1000,
};

// Cleanup and maintenance parameters
let MAINTENANCE = {
    // Probability of running cleanup operation on any cycle (0.1 = 10%)
    CLEANUP_PROBABILITY: 0.1
};

// Node management and health checking configuration
let NODE_MANAGEMENT = {
    // Whether node failover is enabled when no explicit setting is present.
    DEFAULT_ENABLED: true,

    // Startup retry/backoff for transient BitShares connection failures.
    STARTUP_RETRY_INITIAL_DELAY_MS: 500,
    STARTUP_RETRY_MAX_DELAY_MS: 5000,
    STARTUP_REFRESH_INTERVAL_MS: 30000,

    // Cooldown window between successive failover assessments (ms).
    // Kept above the native transport close-coalesce window so cascading
    // close events normally collapse into one node-health assessment.
    FAILOVER_ASSESSMENT_COOLDOWN_MS: 500,

    // Default node list (used if no config file)
    DEFAULT_NODES: [
        'wss://cloud.xbts.io/ws',
        'wss://node.xbts.io/ws',
        'wss://public.xbts.io/ws',
        'wss://dex.iobanker.com/ws',
        'wss://api.dex.trading/',
        'wss://api.bts.mobi/ws',
        'wss://api.bitshares.dev/ws'
    ],

    // Health check defaults
    HEALTH_CHECK_INTERVAL_MS: 4 * 60 * 60 * 1000,  // 4 hours
    CREDENTIAL_DAEMON_NODE_REFRESH_INTERVAL_MS: 60 * 60 * 1000,  // 1 hour - lightweight health-cache reread by credential daemon
    HEALTH_CHECK_TIMEOUT_MS: 5000,      // 5 seconds per check
    MAX_PING_MS: 3000,                  // Max acceptable latency
    BLACKLIST_THRESHOLD: 3,             // Failures before blacklist
    BLACKLIST_COOLDOWN_MS: 24 * 60 * 60 * 1000,  // 24 hours before retrying blacklisted nodes
    FAILURE_REPORT_COOLDOWN_MS: 1000,   // Min ms between failure count increments (prevents rapid-fire blacklisting)

    // Strike decay: a live-transport failure counts as a strike, and strikes
    // fade out over this window instead of being erased by a successful health
    // probe. With a 4h probe interval and a once-a-day flapper, the old
    // success-streak reset wiped every strike before it could reach
    // BLACKLIST_THRESHOLD (every failure logged "attempt 1/3"), so a node that
    // drops its socket daily was selected forever. A strike is fully forgiven
    // only after this long without a new failure.
    FAILURE_STRIKE_DECAY_MS: 24 * 60 * 60 * 1000,  // 24 hours

    // Flapping (connection-churn) scoring used by node selection: a node ranks
    // on `latency + penalty`, where the penalty is the time-decayed weight of
    // its recent transport drops. Zero recent drops means ping alone decides.
    // Values come from modules/node_flap_score.ts so the ranking maths and the
    // defaults here can never drift apart.
    FLAP_WINDOW_MS: DEFAULT_FLAP_WINDOW_MS,          // only the trailing day counts
    FLAP_HALF_LIFE_MS: DEFAULT_FLAP_HALF_LIFE_MS,    // a drop's weight halves every 12h
    FLAP_PENALTY_MS_PER_DROP: DEFAULT_FLAP_PENALTY_MS_PER_DROP,  // +5s effective latency per fresh drop
    FLAP_PENALTY_MAX_MS: DEFAULT_FLAP_PENALTY_MAX_MS,            // cap so a degraded node stays a last resort

    // Expected chain ID (BitShares mainnet)
    EXPECTED_CHAIN_ID: '4018d7844c78f6a6c41c6a552b898022310fc5dec06da467ee7905a8dad512c8',

    // Selection strategy. 'latency' means latency + the time-decayed flap
    // penalty (see FLAP_* above): the fastest node wins only while it is also
    // stable, which is what stops a cheap Cloudflare endpoint that drops every
    // few hours from outranking a slightly slower endpoint that never drops.
    SELECTION_STRATEGY: 'latency'
};

// Pipeline timeout configuration
let PIPELINE_TIMING = {
    // TIMEOUT_MS: Maximum duration for pipeline operations before forcing maintenance.
    // Rationale: If pipeline hangs (stuck in lock, slow blockchain, etc), force a maintenance cycle.
    //   - 300000 ms = 5 minutes
    //   - Prevents infinite hangs; ensures bot recovers or logs the problem
    //   - Typical pipeline cycle completes in <100ms (unless blockchain is slow)
    //   - 5 minute timeout allows for slow network periods while still being responsive
    // When timeout is exceeded, pipeline triggers maintenance (logs, cleanup, state check).
    TIMEOUT_MS: 300000,

    // RECOVERY_RETRY_INTERVAL_MS: Minimum cooldown time between fund invariant recovery attempts.
    // Rationale: When a fund tracking invariant violation is detected:
    //   - First attempt: immediate (no wait) — try to fix quickly
    //   - Subsequent attempts: wait at least this duration — prevent tight retry loops
    //   - Prevents blockchain query spam while allowing eventual convergence
    //
    // Backoff Timeline Example (defaults):
    //   - T=0s: Violation detected → immediate recovery attempt #1
    //   - T=45s: Next violation check → still in cooldown, skip retry
    //   - T=65s: Next violation check → cooldown expired, attempt #2
    //   - T=125s: Attempt #3 (another 60s)
    //   - T=180s: Attempt #4
    //   - T=240s: Attempt #5 (max reached)
    //   - T=300s: Fill arrives → counter resets, ready for new recovery episode
    //
    // Default: 60000 ms (60 seconds) balances responsiveness with resource efficiency.
    //   - Too low (e.g., 5s): constant recovery attempts, high blockchain load
    //   - Too high (e.g., 600s): slow detection of new invariant drift, bad UX
    RECOVERY_RETRY_INTERVAL_MS: 60000,

    // MAX_RECOVERY_ATTEMPTS: Maximum recovery retry attempts before giving up.
    // Rationale: Limit total recovery effort to prevent runaway loop.
    //   - After N failed attempts, bot stops recovery until next fill/sync
    //   - This allows bot to stabilize when recovery is impossible
    //   - Example: if funds are impossible to recover, don't keep trying indefinitely
    //
    // Retry Lifecycle (defaults, MAX = 5):
    //   - Attempts 1-5: Each spaced RECOVERY_RETRY_INTERVAL_MS apart (~60s each)
    //   - Attempt 5 fails: stop retrying
    //   - Next fill or blockchain fetch (after ~1 minute): counter resets, new episode starts
    //   - Total time blocked per episode: ~5 × 60s = 5 minutes before giving up
    //
    // Special Cases:
    //   - Set to 0: unlimited retries (not recommended; can cause infinite recovery loops)
    //   - Set to 1: one-shot only (minimal recovery effort; original patch15 behavior)
    //   - Set to 5: balanced (typical value; ~5 min of effort)
    MAX_RECOVERY_ATTEMPTS: 5,

    // RECOVERY_DECAY_FALLBACK_MS: Default decay window for recovery attempt counter (milliseconds).
    // Used when RECOVERY_RETRY_INTERVAL_MS is not configured.
    // After this idle time, recovery attempt count resets to prevent permanent exhaustion.
    // Default: 3 minutes (180000 ms).
    RECOVERY_DECAY_FALLBACK_MS: 3 * 60 * 1000,

    // CANCEL_VERIFY_*: bounds for the by-id proof that a queued duplicate-orphan
    // cancel actually removed the chain order. The correction drain holds the
    // grid lock and placement region, so an unresponsive node must not turn a
    // verification into minutes of RPC waits (the generic by-id default is
    // TIMING.CONNECTION_TIMEOUT_MS = 30s). Attempts/backoff are deliberately
    // shorter than the COW adoption reads that run outside this lock.
    // READ_TIMEOUT_MS clamps 0 to 1 ms (a 0 timeout would fail every read and
    // surface permanent lagging errors); MAX_ATTEMPTS clamps 0 to 1. BACKOFF_MS
    // accepts 0 (used by the test harness to keep drains synchronous).
    CANCEL_VERIFY_READ_TIMEOUT_MS: 3000,
    CANCEL_VERIFY_MAX_ATTEMPTS: 2,
    CANCEL_VERIFY_BACKOFF_MS: 250,
    // Total wall-clock budget for verification inside one drain; entries left
    // over defer with their queue entry intact instead of stalling the drain.
    CANCEL_VERIFY_DRAIN_BUDGET_MS: 10000,

    // RETRY defaults for generic withRetry() utility and similar patterns.
    RETRY_MAX_ATTEMPTS: 3,
    RETRY_BASE_DELAY_MS: 1000,
    RETRY_MAX_DELAY_MS: 10000,
};

// Market Adapter Configuration
// Controls price tracking and grid recalculation triggers.
// See: market_adapter/market_adapter.ts, modules/account_bots.ts
let MARKET_ADAPTER = {
    // Default candle/runtime cadence for the standalone market adapter.
    // Keep these centralized so the adapter, logs, and tests do not drift from
    // the production 1h candle workflow.
    RUNTIME_DEFAULTS: {
        intervalSeconds: 3600,
        intervalLabel: '1h',
        pollSeconds: 3600,
        bootstrapLookbackHours: 720,
        nativeBackfillHours: 6,
        maxStaleHours: 6,
        sourceRetries: 4,
        retryDelayMs: 800,
        maxPages: 80,
        pageLimit: 100,
        minRequiredCandles: 80,
    },

    // Watchdog defaults for launchers that supervise the standalone adapter.
    // The tick interval is the shared TIMING.BOTS_CONFIG_POLL_INTERVAL_MS so
    // the wrapper watchdog and the per-bot fallback poll stay aligned on one
    // constant; restart/stability windows reuse the recovery timings below.
    WATCHDOG_DEFAULTS: {
        staleLockGraceMs: 30 * 60 * 1000,
        // Tick every BOTS_CONFIG_POLL_INTERVAL_MS (1min) and allow 13 retries:
        // enough to ride out transient launch failures without retrying
        // forever. Note the cadence: at 1min/tick the restart budget spans
        // ~13min of no-adapter time before the watchdog gives up.
        intervalMs: TIMING.BOTS_CONFIG_POLL_INTERVAL_MS,
        maxRestarts: 13,
        minUptimeMs: PIPELINE_TIMING.RECOVERY_RETRY_INTERVAL_MS,
        restartExhaustionResetMs: PIPELINE_TIMING.RECOVERY_DECAY_FALLBACK_MS,
    },

    // FILE_LOCK_HEARTBEAT_*_MS: Bounds for the lock-heartbeat interval derived
    // in market_adapter/utils/file_lock.ts. The beat is clamp(staleMs / 2) so it
    // always fires strictly inside the holder's staleness window; without it a
    // live-held lock would look stale between beats and be stealable.
    FILE_LOCK_HEARTBEAT_MIN_MS: 1000,
    FILE_LOCK_HEARTBEAT_MAX_MS: 30000,

    // KIBANA_REQUEST_TIMEOUT_MS: Shared per-request timeout for Kibana-backed candle fetches.
    // Used by both the standalone LP history fetcher and the live market adapter's
    // bootstrap / repair / backfill calls so long-running scans share one ceiling.
    KIBANA_REQUEST_TIMEOUT_MS: 3 * 60 * 1000,

    // KIBANA_FETCH_CHUNK_MONTHS: Default historical window size for the standalone
    // LP fetcher when it splits long requests into sequential sub-requests.
    KIBANA_FETCH_CHUNK_MONTHS: 3,

    // LP_FETCH_RETRY_BACKOFF_BASE_MS: Linear backoff base for the standalone LP
    // fetcher's per-chunk retries (delay before attempt N = base × (N - 1)), so
    // consecutive failures do not hammer Kibana back-to-back.
    LP_FETCH_RETRY_BACKOFF_BASE_MS: 1000,

    // CEX_API_DELAY_MS: Minimum delay between paginated CEX API requests to avoid
    // rate limiting. Applied between candle-fetch pages during synthetic data seeding.
    CEX_API_DELAY_MS: 500,

    // CEX_PAGE_LIMIT_CAPS: Hard per-request kline page caps enforced by each
    // exchange's API. The synthetic-data seeder clamps its effective page limit
    // to these so requests are not rejected mid-backfill.
    CEX_PAGE_LIMIT_CAPS: {
        okx: 300,   // /api/v5/market/candles
        mexc: 500,  // /api/v3/klines
    },

    // AMA_DELTA_THRESHOLD_PERCENT: Percentage change in AMA center price that triggers a grid reset.
    //   - When AMA price moves ±AMA_DELTA_THRESHOLD_PERCENT from the last recorded center,
    //     a recalculate.<botKey>.trigger file is written to signal grid regeneration.
    //   - Configurable per deployment via profiles/general.settings.json under MARKET_ADAPTER.
    //   - Range: 0.1 to 50.0 (enforced in account_bots.ts)
    //   - Default: 1.00 (slightly more responsive than the 1.21% sigma calibration baseline)
    AMA_DELTA_THRESHOLD_PERCENT: 1.00,

    // AMA_SLOPE_DELTA_THRESHOLD_PERCENT: Percentage of max slope used as the slope trigger
    // threshold. Used as (AMA_SLOPE_DELTA_THRESHOLD_PERCENT / 100) in the computation:
    //   threshold = (AMA_SLOPE_DELTA_THRESHOLD_PERCENT / 100) × maxSlopePct
    //   - Default: 8 (meaning 8% of max slope)
    AMA_SLOPE_DELTA_THRESHOLD_PERCENT: 8,

    // DYNAMIC_WEIGHT_ASYMMETRIC_TREND_THRESHOLD: Minimum blended trend strength required
    // before the bot applies a directional weight shift in the asymmetrical path.
    // Higher values ignore weaker trend signals and keep weights closer to the static baseline.
    // Lower values allow smaller trend signals to affect buy/sell weighting.
    // Default is 0 so the gate stays disabled unless a market/bot override enables it.
    // nob: th% (Min Output Threshold)
    DYNAMIC_WEIGHT_ASYMMETRIC_TREND_THRESHOLD: 0,

    // DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_THRESHOLD: Minimum volatility shift required before the
    // symmetric ATR dampening actually changes the output weights.
    // Higher values ignore smaller ATR-driven adjustments.
    // Lower values let volatility influence the symmetric shift sooner.
    // (used by the volatility research tool)
    // ⚠ Mirrored inline in market_adapter/core/strategies/volatility_shift.ts (browser-embedded
    //   copies stay import-free); update BOTH when changing this value.
    DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_THRESHOLD: 0.15,

    // DYNAMIC_WEIGHT_CLIP_PERCENTILE: Outlier filter for unusually large AMA/Kalman moves
    // in the dynamic-weight *series* channels only. Higher values suppress more extreme
    // spikes before they influence dynamic weights. 0 disables clipping. The slope-offset
    // path (computeAmaSlopeWeights -> range scaling / grid price offset) is deliberately
    // NOT clipped: its saturation clamp at maxSlopePct is the magnitude bound.
    // Configurable per market or per bot via market_profiles.json or botOverrides.
    // nob: clip%
    DYNAMIC_WEIGHT_CLIP_PERCENTILE: 10,

    // DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS: Lookback window for measuring AMA trend.
    // Lower values react faster to recent price changes.
    // Higher values smooth the signal and require a more sustained move.
    // Default LB=1: canonical two-point window (no Huber robustness), raw
    // per-bar log slope-of-AMA, still EMA-smoothed. The measured-sweet-spot
    // note for LB=16 (was 20): the shorter window's slope is ~8% noisier
    // (bar-to-bar wobble and zero-crossings), which by itself would add slope
    // resets; the persistence gate absorbs that, so resets/day stay matched —
    // 962 vs 960 on the sample, 0.95/day either way. It buys a cleaner signal
    // where it matters: AMA group delay 10→8 bars, reversal lag 22→20, and
    // range-tilt wrong-way 13.7%→12.6%. Measured on the real 1h pools; see
    // docs/AMA_SLOPE_WINDOW.md.
    // nob: lb (Lookback Bars). Editable in dexbot bot → 7) AMA-Slope
    // or per bot in bots.json (amaSlope.lookbackBars); the bot entry wins.
    DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS: 1,
    // Slider range shared with the DW research chart and the bot editor's
    // AMA-Slope line, so both surfaces accept exactly the same lookback values.
    // DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS_MIN: 1 allows a two-point Huber window;
    // canonical LB=1 collapses to raw per-bar log slope (no robustness), still
    // EMA-smoothed. LB=0 is invalid (rejected / clamped up to LB=1). Explicit
    // no-Huber is exactly LB=1; it is NOT EMA applied to raw price/AMA.
    DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS_MIN: 1,
    DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS_MAX: 24,

    // DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT: Average per-bar trend size that counts as "full strength" for AMA.
    // Lower values make the AMA channel reach maximum influence more easily.
    // Higher values require a stronger price move before AMA reaches full effect.
    // nob: amaS% (AMA Max Slope %). Editable in dexbot bot → 7) AMA-Slope
    // or per bot in bots.json (amaSlope.maxSlopePct); the bot entry wins.
    DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT: 0.1,
    // Lower bound of the DW research chart's amaMaxSlopePct slider. The bot
    // editor checks only this minimum (no upper cap) for the global setting.
    DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT_MIN: 0.05,

    // DYNAMIC_WEIGHT_KALMAN_MAX_SLOPE_PCT: Trend size that counts as "full strength" for
    // the Kalman composite branch. Kept separate from the AMA slope knob so the two
    // channels can saturate independently.
    // Lower values make the Kalman channel reach maximum influence more easily.
    // Higher values require a stronger move before the Kalman branch reaches full effect.
    // nob: kalS% (Kalman Max Slope %)
    DYNAMIC_WEIGHT_KALMAN_MAX_SLOPE_PCT: 1.2,

    // DYNAMIC_WEIGHT_AMA_NEUTRAL_ZONE_PCT: Ignore small AMA moves around flat price action.
    // Higher values create a larger neutral zone and reduce small trend reactions.
    // Lower values make the AMA channel react to smaller moves.
    // nob: nz% (Neutral Zone %)
    DYNAMIC_WEIGHT_AMA_NEUTRAL_ZONE_PCT: 0,

    // DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA: Recursive EMA applied to the per-bar
    // Huber AMA slope (not to price). 1 = off (raw Huber), lower = heavier
    // smoothing; mean lag is (1-alpha)/alpha bars. Default 0.077 (~12 bars
    // mean lag) vs previous 0.25 (~3 bars). The range matches the DW
    // research slider: MIN is the 96-bar variance-equivalent alpha 2/(96+1),
    // MAX 1 disables the EMA.
    // Overridable per deployment in `profiles/general.settings.json`
    // (`MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA`),
    // per market/bot via `amaSlope.emaAlpha`, or per bot in bots.json; the bot
    // entry wins. Edit a bot in `dexbot bot` → `7) AMA-Slope`.
    DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA: 0.077,
    DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA_MIN: 2 / 97,
    DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA_MAX: 1,

    // DYNAMIC_WEIGHT_AMA_HUBER: Single source of truth for the canonical AMA-slope
    // estimator (computeHuberWindowSlopePct in
    // market_adapter/core/strategies/dynamic_weight_series.ts).
    // Every consumer — live market adapter, grid-reset replay, bot-fitting
    // backtests, both browser-embedded research charts — reads these values:
    // Node callers via the module import, generated HTML via an injected
    // `const AMA_SLOPE_HUBER = {...}` literal. Change a value here and every
    // slope computation follows; do not re-declare them per caller.
    //   C            Huber tuning constant. Nominal 1.345 ~= 95% Gaussian
    //                efficiency, but the plug-in 1.4826*MAD scale is biased low
    //                (residual degrees of freedom), so the EFFECTIVE C is
    //                ~1.25 at the 16-bar window — more robust, less efficient
    //                than nominal. The detune grows ~1/(bars-1) at short
    //                windows and vanishes at long ones; deliberately NOT
    //                compensated (the bias points the robust way, and a
    //                sqrt(n/(n-2)) correction is decision-neutral). See
    //                analysis/trend_detection/huber_scale_variants.ts.
    //   ITERATIONS   IRLS passes (converges in a few at the ~16-bar window)
    //   SCALE_FLOOR  Floor for the 1.4826*MAD robust scale, in log units
    //   ZERO_EPSILON Slopes below this (%/bar) snap to exactly 0
    // nob: n/a (algorithm-internal)
    DYNAMIC_WEIGHT_AMA_HUBER: {
        C: 1.345,
        ITERATIONS: 5,
        SCALE_FLOOR: 1e-6,
        ZERO_EPSILON: 1e-9,
    },

    // AMA_SLOPE_PERSIST_ENABLED: slope-delta persistence gate (trigger B).
    // When true, the slope reset requires AMA_SLOPE_PERSIST_BARS consecutive
    // confirming bars, filtering short-lived excursions. Enabled by default
    // (was legacy fire-on-first-crossing): measured over the real 1h pools it
    // cuts resets ~35% and whipsaw ~52%→~17%, leaving lag and range-tilt
    // unchanged. Per bot/market override via `amaSlope.persistBars` (>= 1 gate
    // length, 0 disables, 1 = legacy) or `amaSlope.persistEnabled: false`
    // (disables even while the global flag is on). See docs/AMA_SLOPE_WINDOW.md.
    AMA_SLOPE_PERSIST_ENABLED: true,

    // AMA_SLOPE_PERSIST_BARS: consecutive confirming bars required before the
    // slope-delta grid reset (trigger B) fires once enabled. 1 = legacy behavior
    // (no persistence). Filters short-lived slope excursions without adding trend
    // latency. Default 5; previously raised 3 -> 4 after fill-model sweeps
    // showed fewer slope resets and lower churn with the slope signal itself
    // unchanged.
    AMA_SLOPE_PERSIST_BARS: 5,

    // AMA_SLOPE_PERSIST_BARS_MIN/MAX: bounds for the per-bot `persist` prompt
    // in `dexbot bot` → 7) AMA-Slope. 0 disables the gate and 1 is the same
    // effective behavior (legacy fire-on-first-crossing); >= 2 is the
    // confirmation length. Cap at 10 — beyond that a 1h pool waits well over
    // half a day to commit a reversal, and K=5 already scored worse on LP
    // than K=4. The prompt itself checks integer and range.
    AMA_SLOPE_PERSIST_BARS_MIN: 0,
    AMA_SLOPE_PERSIST_BARS_MAX: 10,

    // DYNAMIC_WEIGHT_ALPHA: Blend between AMA trend and Kalman trend.
    // 0 = pure Kalman, 1 = pure AMA.
    // Higher values trust AMA more, lower values trust Kalman more.
    // nob: alpha
    DYNAMIC_WEIGHT_ALPHA: 0.5,

    // DYNAMIC_WEIGHT_DW: Blend inside the Kalman signal between velocity and displacement.
    // Lower values emphasize momentum/velocity.
    // Higher values emphasize how far price has moved away from the modal baseline.
    // Default 0.5 balances velocity and displacement.
    // nob: dw (Displacement Weight)
    DYNAMIC_WEIGHT_DW: 0.5,

    // DYNAMIC_WEIGHT_GAIN: Overall strength (scale) of the blended dynamic-weight signal.
    // Also scales the asymmetric offset cap: effective cap = base * gain, clamped to
    // [0, DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP_MAX]. Base defaults to
    // DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP and can be overridden by maxSlopeOffset
    // (market_adapter_settings.json / bot overrides). With the default base, gain=1 -> 0.5 and gain=2 -> 1.0.
    // 0 disables the asymmetric dynamic-weight offset; symmetric volatility uses DYNAMIC_WEIGHT_SYM_GAIN.
    // nob: gain
    DYNAMIC_WEIGHT_GAIN: 1.0,
    DYNAMIC_WEIGHT_GAIN_MIN: 0,
    DYNAMIC_WEIGHT_GAIN_MAX: 2,

    // DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP: Base maximum directional offset away from neutral at gain=1.
    // The effective cap is bonded to DYNAMIC_WEIGHT_GAIN (scale): base * gain, capped at
    // DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP_MAX. Overridable as a base via market_adapter_settings.json.
    DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP: 0.5,
    DYNAMIC_WEIGHT_ASYMMETRIC_OFFSET_CLAMP_MAX: 1.0,

    // DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP: Base maximum symmetric downward shift from volatility at symGain=1.
    // Effective cap is bonded to DYNAMIC_WEIGHT_SYM_GAIN (scale): base * symGain, capped at
    // DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP_MAX. Base defaults to this constant and can be overridden by
    // maxVolatilityOffset (market_adapter_settings.json / bot overrides); with the default base,
    // symGain=1 -> 0.5 and symGain=2 -> 1.0.
    // ⚠ Mirrored inline in market_adapter/core/strategies/volatility_shift.ts (browser-embedded
    //   copies stay import-free); update BOTH when changing this value.
    DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP: 0.5,
    DYNAMIC_WEIGHT_SYMMETRIC_SHIFT_CLAMP_MAX: 1.0,
    DYNAMIC_WEIGHT_SYM_GAIN: 1.0,
    DYNAMIC_WEIGHT_SYM_GAIN_MIN: 0,
    DYNAMIC_WEIGHT_SYM_GAIN_MAX: 2,

    // DYNAMIC_WEIGHT_ATR_PERIOD_DEFAULT: ATR lookback used by the live volatility penalty
    // and the volatility research chart. The raw true range is EMA-smoothed (alpha = 2/(period+1),
    // SMA-seeded). 14 is a common ATR window; 24 is the tuned default.
    // Overridable per market pair or per bot via market_adapter_settings.json.
    DYNAMIC_WEIGHT_ATR_PERIOD_DEFAULT: 24,

    // DYNAMIC_WEIGHT_ATR_PERIOD_MIN / MAX: Hard bounds for the ATR lookback, applied by
    // normalizeAtrPeriod and the volatility research chart slider.
    DYNAMIC_WEIGHT_ATR_PERIOD_MIN: 8,
    DYNAMIC_WEIGHT_ATR_PERIOD_MAX: 72,

    // DYNAMIC_WEIGHT_MIN_WEIGHT / MAX_WEIGHT: Final weight clamp after all adjustments.
    // ⚠ Mirrored inline in market_adapter/core/strategies/volatility_shift.ts (browser-embedded
    //   copies stay import-free); update BOTH when changing these values.
    DYNAMIC_WEIGHT_MIN_WEIGHT: -1,
    DYNAMIC_WEIGHT_MAX_WEIGHT: 2,

    // DYNAMIC_WEIGHT_REGIME_SENSITIVITY: How strongly the regime filter dampens or preserves
    // the dynamic-weight signal.
    // 0 ignores regime filtering, 1 uses the table as-is, and higher values make bad regimes
    // suppress the signal more aggressively.
    // nob: regime
    DYNAMIC_WEIGHT_REGIME_SENSITIVITY: 1,

    // Shared Kalman tuning defaults used by both the research HTML and the live dynamic-weight
    // market adapter so both paths start from the same smoothing and echo behavior.
    DYNAMIC_WEIGHT_KALMAN_R_NOISE_DEFAULT: 0.05,
    DYNAMIC_WEIGHT_KALMAN_Q_TACTICAL_DEFAULT: 0.01,
    DYNAMIC_WEIGHT_KALMAN_Q_MODAL_DEFAULT: 0.0001,
    // Warmup bars before the Kalman trend analyzer reports isReady.
    DYNAMIC_WEIGHT_KALMAN_WARMUP_BARS_DEFAULT: 20,
    DYNAMIC_WEIGHT_KALMAN_BEAM_COUNT_DEFAULT: 100,
    DYNAMIC_WEIGHT_KALMAN_SMOOTH_PCT_DEFAULT: 100,
    DYNAMIC_WEIGHT_KALMAN_DISP_SCALE_MULT_DEFAULT: 1.8,
    DYNAMIC_WEIGHT_KALMAN_DISP_THRESHOLD_MULT_DEFAULT: 1.5,
    DYNAMIC_WEIGHT_KALMAN_SMOOTH_SPAN_PCT_DEFAULT: 100,
    DYNAMIC_WEIGHT_SIGNAL_CONFIRM_BARS_DEFAULT: 0,

    // Adaptive Kalman velocity smoothing budget (0-1.0)
    DYNAMIC_WEIGHT_KALMAN_SMOOTHING_BUDGET: 0.60,
    DYNAMIC_WEIGHT_KALMAN_SMOOTHING_FLOOR: 0,

    // DYNAMIC_WEIGHT_ABSOLUTE_THRESHOLD_DEFAULT: Minimum raw regime multiplier deviation before
    // the dampening branch is allowed to reduce the output.
    DYNAMIC_WEIGHT_ABSOLUTE_THRESHOLD_DEFAULT: 0.05,

    // DYNAMIC_WEIGHT_DISP_SCALE_MIN_PCT: Minimum Kalman displacement scale in percent.
    // This is the active Kalman displacement scale in both the HTML research tool and the
    // live directional signal path.
    // The live smoother clamps this to at least 1.0 so 0.5% displacements do not saturate
    // confidence too early.
    // Exposed in the research chart as the `dsp` control.
    DYNAMIC_WEIGHT_DISP_SCALE_MIN_PCT: 1.0,

    // DYNAMIC_WEIGHT_VOLATILITY_EXPONENT: Controls how quickly the volatility penalty ramps up.
    // Higher values delay the penalty in calm markets and make it matter more in higher volatility.
    // Lower values make the penalty start affecting weights earlier.
    // Effective range is clamped to [1.0, 1.5]; values outside are normalized to the
    // nearest bound before use so config and applied values always agree.
    // Overridable per market pair or per bot via market_adapter_settings.json.
    // ⚠ Mirrored inline in market_adapter/core/strategies/volatility_shift.ts (browser-embedded
    //   copies stay import-free); update BOTH when changing this value.
    DYNAMIC_WEIGHT_VOLATILITY_EXPONENT: 1.25,
    DYNAMIC_WEIGHT_VOLATILITY_EXPONENT_MIN: 1.0,
    DYNAMIC_WEIGHT_VOLATILITY_EXPONENT_MAX: 1.5,

    // DYNAMIC_WEIGHT_VOLATILITY_SCALE_X_DEFAULT: Overall strength multiplier of the ATR-based
    // volatility penalty. Higher = more aggressive shrinking of unused inventory.
    // Effective range is clamped to [10, 200]; values outside are normalized to the
    // nearest bound before use so config and applied values always agree.
    // Overridable per market pair or per bot via market_adapter_settings.json.
    // ⚠ Mirrored inline in market_adapter/core/strategies/volatility_shift.ts (browser-embedded
    //   copies stay import-free); update BOTH when changing this value.
    DYNAMIC_WEIGHT_VOLATILITY_SCALE_X_DEFAULT: 40.0,
    DYNAMIC_WEIGHT_VOLATILITY_SCALE_X_MIN: 10.0,
    DYNAMIC_WEIGHT_VOLATILITY_SCALE_X_MAX: 200.0,

    // ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR: Maximum ratio tilt applied to min/max
    // grid bounds when the AMA slope indicates a strong trend. Reciprocal /
    // log-symmetric tilt scales BOTH bounds by the same factor, so total log width
    // (and slot count) is preserved and only the geometric center translates:
    //   Downtrend: both bounds ÷ (1+factor)   Uptrend: both bounds × (1+factor)
    // This widens the bound in the trend direction and tightens the opposite side,
    // giving the grid more room when the AMA center trails price in a trend.
    // 0 disables asymmetry. Recommended range: 0.15–0.35; editor ceiling 0.65.
    // Overridable per bot via market_adapter_settings.json or bots.json.
    ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR: 0.33,
    // Hard ceiling for the editor prompts; the shipped default is 0.33.
    ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR_MAX: 0.65,

    // ASYMMETRIC_BOUNDS_MIN_SCALE_SLOTS: Minimum number of price levels the
    // narrowed/tightened side of a range-scaled grid must keep between the grid
    // center and its bound. Prevents range scaling from collapsing one side to
    // a near-center sliver with little or no active orders. Overspecified in
    // multiples of incrementPercent. 0 disables the guard.
    // Overridable per bot via market_adapter_settings.json.
    ASYMMETRIC_BOUNDS_MIN_SCALE_SLOTS: 10,

    // STALE_TAIL_THRESHOLD_CANDLES: Number of consecutive candles with an identical close
    // price that triggers pruning of the trailing tail. Prevents gap-filled synthetic candles
    // from carrying a frozen price forward indefinitely when the pool has no activity.
    // At 1h intervals, 24 = 24 hours. Overridable via cfg.staleTailThreshold.
    STALE_TAIL_THRESHOLD_CANDLES: 24,

    // HURST_CONFIG: Standard window and scales for Hurst exponent calculation.
    HURST_CONFIG: {
        window: 256,
        scales: [8, 16, 32, 64],
    },

    // HURST_STRENGTH_NORMALIZER: Divisor that maps Hurst distance beyond the
    // zone band to a 0..1 regime strength (|H ∓ (0.5 ± band)| / normalizer).
    HURST_STRENGTH_NORMALIZER: 0.25,

    // PE_CONFIG: Standard parameters for Permutation Entropy calculation.
    PE_CONFIG: {
        m:      5,
        delay:  1,
        window: 54,
    },

    // PE_ANALYZER_LIMITS: Validation bounds for PermutationEntropyAnalyzer
    // constructor arguments. Outside these ranges output degrades silently:
    // m ≥ 8 makes digit-concatenation ordinal keys ambiguous; delay = 0
    // collapses all patterns into one key (permanent STRUCTURED); tiny windows
    // have too few pattern samples for a meaningful entropy estimate.
    PE_ANALYZER_LIMITS: {
        M_MIN:      3,
        M_MAX:      7,
        DELAY_MIN:  1,
        WINDOW_MIN: 10,
    },

    // HURST_ZONE_BAND: Width of the neutral Hurst zone between trending and mean-reverting regimes.
    // Higher values classify more markets as "random/unclear".
    // Lower values switch more quickly into trending or mean-reverting states.
    // ⚠ Mirrored inline in market_adapter/core/strategies/regime_interp.ts (browser-embedded
    //   copies stay import-free); update BOTH when changing this value.
    HURST_ZONE_BAND: 0.05,

    // PE_NODES: Signal-quality bands for permutation entropy.
    // Lower entropy means cleaner, more structured price action.
    // Higher entropy means noisier price action, where the bot should trust signals less.
    // ⚠ Mirrored inline in market_adapter/core/strategies/regime_interp.ts (browser-embedded
    //   copies stay import-free); update BOTH when changing these values.
    PE_NODES: [0.60, 0.725, 0.85],

    // REGIME_TABLE: Signal-strength table for combinations of market structure and noise.
    // Rows are Hurst regimes [trending, random, mean-reverting].
    // Columns are entropy regimes [structured, mixed, noisy].
    // Higher values preserve more of the dynamic-weight signal.
    // Lower values dampen the signal in unclear or hostile conditions.
    // ⚠ Mirrored inline in market_adapter/core/strategies/regime_interp.ts (browser-embedded
    //   copies stay import-free); update BOTH when changing this table.
    REGIME_TABLE: [
        [1.0, 0.7, 0.3],  // Trending (H > 0.5 + HURST_ZONE_BAND)
        [0.6, 0.4, 0.15], // Random
        [0.3, 0.2, 0.05], // Mean-reverting (H < 0.5 - HURST_ZONE_BAND)
    ],

    // DEFAULT_AMA_KEY: Built-in default profile for `gridPrice: "ama"` when no
    // pair-specific market_profiles entry exists.
    DEFAULT_AMA_KEY: 'AMA3',

    // AMAS: Built-in AMA presets. AMA1 is the fitted winner (λ=0.0031) on 1h candles
    // (2023-07 → 2026-07, SMA-warmup-aligned optimizer, ER=781 fixed, Fast=5.2 fixed).
    // AMA2–AMA4 are spaced from AMA1 on an exact −9%-per-step effective-smoothing
    // ladder evaluated at AMA_CONVERGENCE_ER_AVG (0.151):
    //   smooth = (ER·(fastSC−slowSC) + slowSC)², fastSC = 2/(fastPeriod+1),
    //   slowSC = 2/(slowPeriod+1).
    // Unrounded targets are 62.10 / 71.48 / 83.46 / 99.27; the values below are
    // rounded to one decimal (the optimizer's 0.1 quantum). Re-derive if
    // fastPeriod or AMA_CONVERGENCE_ER_AVG changes.
    // These serve as stable defaults for the market adapter and can be overridden by
    // pair-specific profiles in profiles/market_profiles.json.
    AMAS: {
        AMA1: {
            name: 'AMA1',
            erPeriod: 781,
            fastPeriod: 5.2,
            slowPeriod: 62.1,
        },
        AMA2: {
            name: 'AMA2',
            erPeriod: 781,
            fastPeriod: 5.2,
            slowPeriod: 71.5,
        },
        AMA3: {
            name: 'AMA3',
            erPeriod: 781,
            fastPeriod: 5.2,
            slowPeriod: 83.5,
        },
        AMA4: {
            name: 'AMA4',
            erPeriod: 781,
            fastPeriod: 5.2,
            slowPeriod: 99.3,
        },
    },

    // AMA_CONVERGENCE_ER_AVG: Typical market Efficiency Ratio used to estimate
    // average AMA convergence rate from cold start. Lower = more conservative
    // (assumes more noise → slower convergence → more candles needed).
    // Calibrated against pool 133 1h (2023-05-07 -> 2026-05-06) — implied ER corrects for
    // Jensen's inequality (E[f(ER)] ≠ f(E[ER]) for convex f = x²).
    AMA_CONVERGENCE_ER_AVG: 0.151,

    // AMA_CONVERGENCE_EPSILON: Target fraction of initialization bias remaining
    // after convergence. 0.01 = 99 % of the initial bias has decayed.
    AMA_CONVERGENCE_EPSILON: 0.01,
};

// Pre-merge snapshot of the shipped AMA-Slope defaults. MARKET_ADAPTER is
// replaced later by the profiles/general.settings.json merge, so consumers
// that must show the *code* defaults (e.g. the chart's blue default markers)
// read this frozen view instead of the deployment-overridden object.
const MARKET_ADAPTER_CODE_DEFAULTS = Object.freeze({
    DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS: MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_LOOKBACK_BARS,
    DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA: MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA,
    AMA_SLOPE_PERSIST_BARS: MARKET_ADAPTER.AMA_SLOPE_PERSIST_BARS,
    DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT: MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_MAX_SLOPE_PCT,
    ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR: MARKET_ADAPTER.ASYMMETRIC_BOUNDS_MAX_ASYMMETRY_FACTOR,
});

// Logging Level Configuration
// Options:
// - 'debug': Verbose output including calculation details, API calls, and flow tracing.
// - 'info':  Standard production output. State changes (Active/Filled), keys confirmations, and errors.
// - 'warn':  Warnings (non-critical issues) and errors only.
// - 'error': Critical errors only.
// - 'critical': Sustained critical failures (fill consumer cascade, permanent faults).
let LOG_LEVEL = 'info';

// Fine-grained Logging Configuration
// Controls what gets logged at each level and which categories are enabled
// Can be overridden in profiles/general.settings.json via LOGGING_CONFIG
let LOGGING_CONFIG = {
    changeTracking: {
        enabled: true,
        ignoreMinor: {
            fundPrecision: 8,      // Ignore fund changes smaller than 0.00000001
            pricePrecision: 4      // Ignore price changes smaller than 0.0001
        }
    },
    categories: {
        fundChanges: {
            enabled: true,
            level: "debug",
            options: {
                onlyChanges: true,
                aggregateSmall: true,
                hideComponentBreakdown: true
            }
        },
        orderStateChanges: {
            enabled: true,
            level: "info",
            options: {
                onlyChanges: true,
                compactFormat: true
            }
        },
        fillEvents: {
            enabled: true,
            level: "info",
            options: {
                onlyChanges: true,
                aggregateFees: true
            }
        },
        boundaryEvents: {
            enabled: true,
            level: "info",
            options: {
                onlyChanges: true
            }
        },
        errorWarnings: {
            enabled: true,
            level: "warn",
            options: {
                alwaysLog: true
            }
        },
        edgeCases: {
            enabled: true,
            level: "warn",
            options: {
                alwaysLog: true
            }
        }
    },
    // Rotation config: maxSize is the total disk budget for all log files (current + rotated).
    // Per-file limit = maxSize / (maxFiles + 1). Oldest rotated files are pruned beyond maxFiles.
    rotation: {
        enabled: true,
        maxSize: 1181116007, // 1.1 GB total log budget
        maxFiles: 10
    },
    json: {
        enabled: false
    },
    display: {
        fundStatus: {
            enabled: false,
            showDetailed: false,
            compactFormat: true
        },
        statusSummary: {
            enabled: false
        },
        colors: {
            enabled: "auto"
        }
    }
};

// Updater Configuration
let UPDATER = {
    // Whether the automated updater is enabled
    ACTIVE: false,
    // Hardcoded repository URL
    REPOSITORY_URL: "https://github.com/froooze/DEXBot2.git",
    // Default branch policy: 'auto' (track current), 'main', 'dev', 'test'
    BRANCH: "auto",
    // Automated update schedule using Cron format:
    // ┌────────────── minute (0 - 59)
    // │ ┌──────────── hour (0 - 23)
    // │ │ ┌────────── day of month (1 - 31)
    // │ │ │ ┌──────── month (1 - 12)
    // │ │ │ │ ┌────── day of week (0 - 6) (0 is Sunday)
    // │ │ │ │ │
    // 0 0 * * *  (Default: Daily at midnight)
    SCHEDULE: "0 0 * * *",

    // ── Passive version NOTICE (modules/version_notice.ts) ──────────
    // Deliberately independent of ACTIVE: the notice never changes code, it
    // only tells the operator a newer release exists. Keeping it on a separate
    // switch means the default-off auto-updater does not also silence the
    // "you are running an outdated build" warning.
    NOTICE_ENABLED: true,
    // Minimum gap between probes AFTER A SUCCESSFUL observation (12h). A
    // successful answer is stable, so it is cached and costs no request on
    // every run that consults it. Half a day rather than a full day: the
    // published version does not move under us, but `dexbot stat` is the
    // command an operator runs to ask "am I current?", and 24h let that answer
    // come from an observation taken the previous morning. Set 0 to probe on
    // every run (an explicit opt-in to always-check, which disables the
    // failure backoff too).
    NOTICE_INTERVAL_MS: 43_200_000,
    // Backoff after a FAILED probe. A failure is the one observation that
    // decays fastest: throttling it for the full NOTICE_INTERVAL_MS turned a
    // 5s network hiccup into a permanent gray "?" for a day, with no retry to
    // disprove it. A failure is therefore re-tried after 15 minutes while the
    // last good answer is still served from the cache in the meantime.
    NOTICE_RETRY_MS: 900_000,
    // Total network budget for one probe, shared evenly across the configured
    // sources. The check never blocks startup, but a hung socket must not keep
    // the launcher alive either.
    NOTICE_TIMEOUT_MS: 4_000,
    // Budget for the final re-probe in `dexbot stat`. That command gives the
    // probe 1s at the top of the report, 1s more at the end, and then this
    // budget for a forced second attempt; when even that answers nothing the
    // verdict says "no current version information" instead of leaving the
    // operator to infer it from a missing line. Kept at 3s so the whole
    // escalation costs ~4s of waiting, all of it at the bottom of the report.
    NOTICE_STATUS_TIMEOUT_MS: 3_000,
    // How long `dexbot stat` waits for an answer before printing the rest of
    // the report. A valid cache or a quick registry answer lands inside this
    // and the command never notices the wait.
    NOTICE_STAGE_GRACE_MS: 1_000,
    // Source 1 — the npm dist-tag document. Empty disables the source.
    REGISTRY_URL: "https://registry.npmjs.org/dexbot/latest",
    // Source 2 — the GitHub "latest release" document, the fallback for a host
    // that cannot reach registry.npmjs.org. Empty DERIVES the URL from
    // REPOSITORY_URL (so a fork/self-hosted mirror is honoured); set it to a
    // non-GitHub value to pin the endpoint, or to 'off' to disable the source.
    GITHUB_RELEASE_URL: "",
    // Base for the derived GitHub source. Split out so a GitHub Enterprise
    // mirror is a config change, not a code change.
    GITHUB_API_BASE: "https://api.github.com"
};

let LAUNCHER = {
    MONOLITHIC: {
        maxRestarts: 13,
        minUptimeMs: 24 * 60 * 60 * 1000,
        restartDelayMs: 3000,
        controlStopTimeoutMs: 12000,

        // SUPERVISOR_POLL_TIMEOUT_MS: Maximum wall-clock duration the
        // `dexbot start <bot>` (or monolithic wrapper) waits for the
        // supervisor to report that all supervised bots have stopped. If a
        // bot is stuck in a PM2 restart loop and reports `restarting`
        // indefinitely, the launcher's setInterval poll would never clear.
        // After this timeout the launcher rejects the runIsolated promise
        // with a descriptive error so the user can intervene.
        SUPERVISOR_POLL_TIMEOUT_MS: 60000,

        // DAEMON_SIGKILL_DEADLINE_MS: Maximum time the credential-daemon
        // stop path will wait for a SIGKILL to take effect before giving up
        // and warning that the process may be in uninterruptible sleep.
        // Most credential daemons exit within ~100ms of SIGKILL on healthy
        // systems; 10s is a generous upper bound for slow disks or heavy
        // process state.
        DAEMON_SIGKILL_DEADLINE_MS: 10000,

        // SHUTDOWN_GRACE_MS: Maximum time to wait for a child process to exit
        // after sending SIGTERM during shutdown/cleanup. Covers bot processes
        // and credential daemons; distinct from DAEMON_SIGKILL_DEADLINE_MS
        // which is specific to the credential-daemon SIGKILL fallback path.
        SHUTDOWN_GRACE_MS: 10000,
    },

    // SUPERVISOR: Centralized defaults for bot_supervisor.ts.
    // Previously hardcoded locally in the supervisor module.
    SUPERVISOR: {
        MAX_RESTARTS: 13,
        MIN_UPTIME_MS: 24 * 60 * 60 * 1000,
        RESTART_DELAY_MS: 3000,
        SHUTDOWN_TIMEOUT_MS: 5000,
        STAGGER_DELAY_MS: 500,
        MEMORY_CHECK_INTERVAL_MS: 60000,
        STATUS_LOG_INTERVAL_MS: 300000,
        MAX_CRON_LOOKAHEAD_MINUTES: 366 * 24 * 60,
    },
};

// Copy-on-Write (COW) Grid performance thresholds
let COW_PERFORMANCE = {
    // MAX_REBALANCE_PLANNING_MS: Planning-phase duration (ms) above which a
    // "rebalance planning took N ms" warning is logged (manager.ts).
    MAX_REBALANCE_PLANNING_MS: 100,

    // GRID_MEMORY_WARNING: Size (bytes) of the working grid that triggers a
    // memory warning log during COW commit.
    GRID_MEMORY_WARNING: 5000,

    // WORKING_GRID_BYTES_PER_ORDER: Estimated memory usage per order in working grid (bytes).
    // Used for memory profiling and warning thresholds.
    // Default: 500 bytes (includes order object, metadata, and overhead).
    WORKING_GRID_BYTES_PER_ORDER: 500,

    // NOTE: the per-broadcast operation cap is derived from the grid
    // gap-slot count (DEXBot._getGapSlotBatchSize, surfaced via
    // _getMaxOpsPerBroadcast for backward compatibility). One fill batch can
    // expand into many more order operations (e.g. 4 fills -> 12 creates +
    // 4 updates = 16 ops), so batches larger than gapSlots + 1 are
    // split into sequential broadcasts of at most gapSlots + 1 ops each,
    // bounding per-transaction stress on the chain.

    // MAX_CANCELS_PER_BROADCAST: Maximum number of limit_order_cancel ops in a
    // single batched orphan/surplus cancellation transaction
    // (correctAllPriceMismatches). Cancels are zero-fee and carry no balance
    // state, so they can be far denser than gap-slot-sized create broadcasts.
    // This replaces the old serial path (one cancel tx + sleep per orphan,
    // ~1 order per 3s block) that let a 50-orphan duplicate backlog starve
    // CREATES for minutes.
    MAX_CANCELS_PER_BROADCAST: 20,

    // ADOPTION_READ_MAX_ATTEMPTS: Total by-id read attempts (initial + retries)
    // when adopting freshly broadcast CREATEs after a refused/uncertain commit.
    // A fresh create id absent from the first read is a lagging node, not a
    // missing order; retrying closes that window instead of deferring to a
    // structural resync (the open fix #6 in the orphan root-cause doc).
    ADOPTION_READ_MAX_ATTEMPTS: 3,

    // ADOPTION_READ_BACKOFF_MS: Base backoff between by-id adoption read
    // retries (doubled per retry: 2s, 4s for the default 3 attempts).
    ADOPTION_READ_BACKOFF_MS: 2000
};

// Native BitShares Client Configuration
// Constants from the native integration (modules/bitshares-native/).
// Documents chain-level constants, transport tuning, cache sizing, and serialization
// parameters. The underlying native module is self-contained; these mirror its
// defaults and serve as the canonical reference for DEXBot2 runtime behavior.
//
// Structure:
//   NATIVE_CLIENT.CHAIN          - Graphene chain parameters
//   NATIVE_CLIENT.OPERATIONS     - Operation type IDs
//   NATIVE_CLIENT.TRANSACTION    - Transaction builder limits
//   NATIVE_CLIENT.TRANSPORT      - WebSocket transport tuning
//   NATIVE_CLIENT.SUBSCRIPTIONS  - Fill-detection subscription settings
//   NATIVE_CLIENT.RESOLVERS      - Asset/account cache configuration
//   NATIVE_CLIENT.ECC            - Cryptographic constants (reference only)
//
// Source files:
//   modules/bitshares-native/serial/chain_constants.ts  (CHAIN, OPERATIONS)
//   modules/bitshares-native/tx/builder.ts               (TRANSACTION)
//   modules/bitshares-native/transport.ts                (TRANSPORT)
//   modules/bitshares-native/subscriptions.ts             (SUBSCRIPTIONS)
//   modules/bitshares-native/resolvers.ts                 (RESOLVERS)
//   modules/bitshares-native/crypto/ecc.ts                (ECC)
//   modules/bitshares-native/serial/types.ts              (object_id encoding)
//   modules/bitshares-native/serial/operations.ts         (operation serializers)
//   modules/bitshares-native/chain_client.ts              (API registration, core asset)
//   modules/bitshares_client.ts                           (connection proxy, event wiring)
//
let NATIVE_CLIENT = {

    // -------------------------------------------------------------------------
    // CHAIN — Graphene blockchain parameters
    // -------------------------------------------------------------------------
    CHAIN: {
        // Precision divisor for blockchain amounts (e.g. 100000 = 5 decimal places).
        // All on-chain amounts are integers; divide by this for human-readable display.
        PRECISION: 100000,

        // Human-readable address prefix for public keys (BTS = BitShares mainnet).
        ADDRESS_PREFIX: 'BTS',

        // BitShares mainnet chain ID.
        // References NODE_MANAGEMENT.EXPECTED_CHAIN_ID (defined above) to avoid
        // duplicating the same hex literal across two locations.
        CHAIN_ID: NODE_MANAGEMENT.EXPECTED_CHAIN_ID,

        // 100% in Graphene basis points (bps).
        // Used for fee calculations, credit-offer rates, and collateral ratio checks.
        PERCENT_100: 10000,

        // Core (fee) asset object ID. Always BTS on mainnet (1.3.0).
        // Used as default fee payment asset for transaction preparation.
        CORE_ASSET_ID: '1.3.0',
        // Canonical symbol of the core asset, used to collapse the id/symbol
        // alias when comparing market pairs (BTS and 1.3.0 are one asset).
        CORE_ASSET_SYMBOL: 'BTS',
    },

    // -------------------------------------------------------------------------
    // OPERATIONS — Graphene operation type IDs
    // -------------------------------------------------------------------------
    // Corresponds to OP_* constants in serial/chain_constants.ts.
    // FILL_PROCESSING.OPERATION_TYPE (4) references OP_FILL_ORDER.
    OPERATIONS: {
        TRANSFER:             0,
        LIMIT_ORDER_CREATE:   1,
        LIMIT_ORDER_CANCEL:   2,
        CALL_ORDER_UPDATE:    3,
        FILL_ORDER:           4,
        ASSET_SETTLE:         17,
        CREDIT_OFFER_ACCEPT:  72,
        CREDIT_DEAL_REPAY:    73,
        CREDIT_DEAL_UPDATE:   76,
        LIMIT_ORDER_UPDATE:   77,
        LIQUIDITY_POOL_EXCHANGE: 63,
    },

    // -------------------------------------------------------------------------
    // TRANSACTION — Transaction builder limits (tx/builder.js)
    // -------------------------------------------------------------------------
    TRANSACTION: {
        // Soft limit: maximum serialized transaction size (bytes).
        // Transactions larger than this are rejected by the builder before broadcast.
        // Must be ≤ CHAIN.MAX_TRANSACTION_SIZE (262144).
        MAX_SIZE_BYTES: 64000,

        // Maximum number of operations per single transaction.
        // Batching above this limit requires multiple transactions.
        MAX_OPS_PER_TX: 200,

        // Default transaction expiration time (seconds, 5 minutes).
        // After signing, the transaction must be broadcast and confirmed within this window.
        DEFAULT_EXPIRE_SEC: 300,

        // Hard cap on transaction expiration (seconds, 24 hours).
        // Enforced by the builder; values above this are clamped down.
        MAX_EXPIRE_SEC: 86400,
    },

    // -------------------------------------------------------------------------
    // TRANSPORT — WebSocket connection tuning (transport.js)
    // -------------------------------------------------------------------------
    TRANSPORT: {
        // Maximum time for WebSocket handshake to complete (ms).
        // If the handshake does not complete within this window, the node is skipped.
        CONNECT_TIMEOUT_MS: 10000,

        // Outer bound on a full _nativeClient.connect() operation (ms).
        // The native transport sweeps all configured nodes sequentially, each
        // bounded by CONNECT_TIMEOUT_MS, before giving up. With 10 default
        // nodes × 10s handshake = 100s worst case, which exceeds this outer
        // bound; the wrapper therefore rejects cleanly at 90s without a hard
        // tail-latency cliff, and fast-responding nodes connect well before
        // then. The native's connect() cannot be cancelled, so this is a
        // "stop waiting" signal only — the underlying sweep continues in
        // the background even after the outer bound fires.
        CONNECT_TOTAL_TIMEOUT_MS: 90000,

        // Maximum time waiting for an RPC response before timing out (ms).
        // Applies to all native JSON-RPC calls (database, history, broadcast).
        RPC_TIMEOUT_MS: 15000,

        // Interval between keepalive pings during idle periods (ms).
        // Uses a lightweight `login` call to detect severed connections early.
        KEEPALIVE_INTERVAL_MS: 45000,

        // Coalesce duplicate close events from the same active socket (ms).
        // Some WebSocket implementations can emit close/error cascades for one
        // underlying connection failure; this window prevents redundant failover work.
        CLOSE_COALESCE_MS: 250,

        // Escalation for a login session that keeps rejecting cached api ids
        // (`_local_apis.size() > api_id`) even after the in-place recovery
        // re-registers them. The retry-once path in callWithApiRecovery handles
        // the normal reconnect case; a node/session that keeps replying stale is
        // wedged, and only a fresh socket (preferably on another node) clears it.
        // After STALE_API_FORCE_RECONNECT_AFTER stale errors within
        // STALE_API_WINDOW_MS the client forces a reconnect that reports the
        // active node as failed so the transport deprioritizes it.
        STALE_API_FORCE_RECONNECT_AFTER: 3,
        STALE_API_WINDOW_MS: 60000,

        // Debounce for forced reconnects (transport.forceReconnect), enforced
        // once per chain client so every escalation source shares it: the
        // stale api_id window above and the subscriptions fill-channel watchdog.
        // A wedged session trips both counters in the same tick, so without a
        // shared window they would stack two reconnects on top of each other.
        // Once recovery is failing repeatedly this is the floor on how often the
        // transport is allowed to be torn down; the transport's own exponential
        // backoff still applies on top of it.
        FORCED_RECONNECT_COOLDOWN_MS: 30000,

        // WebSocket close codes treated as benign — they do NOT count as a
        // node failure. 1000 = normal closure, 1001 = going away (server
        // shutdown/deploy). Any other code, or wasClean === false, is abnormal.
        BENIGN_CLOSE_CODES: [1000, 1001],
    },

    // -------------------------------------------------------------------------
    // SUBSCRIPTIONS — Fill-detection subscription settings (subscriptions.js)
    // -------------------------------------------------------------------------
    SUBSCRIPTIONS: {
        // Graphene callback ID used for set_subscribe_callback.
        // Fixed value; must match the ID registered with the API.
        CALLBACK_ID: 1,

        // Object space/type prefix for operation history objects (1.11.x).
        // Fill_order virtual operations produce 1.11.x operation history objects.
        // Notice handlers filter incoming object-change notifications by this prefix
        // to isolate fill events from other blockchain activity.
        OPERATION_HISTORY_PREFIX: '1.11',

        // Default operation history object ID used as a fallback starting point
        // when the account's most_recent_op cannot be resolved.
        HISTORY_API_OBJECT: '1.11.0',

        // Maximum number of history entries to fetch per page when scanning for
        // fills after a subscription notice. The scan pages until it catches up
        // to the per-subscription cursor (lastDeliveredHistoryId).
        // This is used as an upper bound; at runtime the actual page limit is
        // capped at min(HISTORY_LOOKBACK_MAX, node's api_limit_get_account_history)
        // to avoid FC_ASSERT on nodes with a lower configured limit.
        HISTORY_LOOKBACK_MAX: 50,

        // HISTORY_GAP_LOOKBACK_OPS: Number of per-account operation-history slots
        // (1.11.x for that account, NOT global ops) BELOW the per-subscription
        // cursor (lastDeliveredHistoryId) that fetchFillHistoryEntries re-scans
        // after a gap is suspected. This recovers fills the live subscription feed
        // dropped: handleNotice advances the cursor to the highest op id delivered
        // to that account, so any fill op stranded between the old cursor and that
        // max id is skipped by the strict "newer-than-cursor" scan and would
        // otherwise be lost forever (causing inventory drift / oversell).
        // Re-delivering already-seen fills in this window is safe: downstream
        // dedups by history id. 2000 per-account ops is generous — even a hot
        // bot does <<100 ops/hour, so this covers hours of missed fills, far
        // beyond the 24-38 fills lost in the 2026-08-28 17-18h burst.
        HISTORY_GAP_LOOKBACK_OPS: 2000,

        // HISTORY_MAX_PAGES: Default cap on pages fetched by
        // fetchFillHistoryEntries in modules/bitshares-native/subscriptions.ts
        // when the caller does not pass `options.maxPages`. Bounds the loop in
        // case the history API keeps returning full pages (which would otherwise
        // run unbounded). At HISTORY_LOOKBACK_MAX=50 entries per page this caps
        // the per-call scan at 5k history entries by default.
        HISTORY_MAX_PAGES: 100,

        // SUBSCRIBE_TIMEOUT_MS: Outer bound on a single BitShares.subscribe
        // operation. subscribe() chains several RPCs (get_full_accounts,
        // primeLastDeliveredHistoryId, refreshSubscriptions), each individually
        // capped by TRANSPORT.RPC_TIMEOUT_MS (15s). The total can therefore
        // legitimately take 4× that on a deep-history account. 60s covers
        // the typical case with headroom; the native per-RPC timeout still
        // fires earlier on a hard hang.
        SUBSCRIBE_TIMEOUT_MS: 75000,

        // Delay before retrying a failed reconnect catch-up for a subscription.
        RECONNECT_RETRY_DELAY_MS: 5000,

        // Maximum fill events accepted into the in-memory processing queue.
        // Subscription callbacks throw before acknowledging history when this
        // limit would be exceeded, so the cursor remains retryable.
        MAX_INCOMING_FILL_QUEUE: 1000,

        // Coalesce window (ms) for the no-fill fallback scan in handleNotice.
        // Back-to-back non-fill notices that arrive within this window share a
        // single history scan per subscription instead of triggering one RPC
        // per notice. Set to 0 to disable coalescing.
        NOTICE_COALESCE_MS: 250,

        // Fill polling interval (ms): how often to scan account history for
        // fills via get_account_history instead of relying on push notifications.
        // Push notifications (handleNotice) are still received when available,
        // but the poller ensures fills are discovered within this interval even
        // if the server-side subscription silently stops delivering notices.
        // Default: 60 seconds.
        FILL_POLL_INTERVAL_MS: 60000,

        // CHANNEL_DEGRADED_FAILURE_THRESHOLD: Consecutive processObjects
        // failures for one account before the fill channel is considered
        // degraded. The 2026-09-25 incident had every history call rejected
        // for hours (stale api id) while the process stayed "connected", so
        // the bot silently missed fills until a manual restart. Crossing this
        // threshold forces a reconnect (which re-establishes the session and
        // fires the post-reconnect safety-net sync).
        CHANNEL_DEGRADED_FAILURE_THRESHOLD: 3,

        // Minimum gap (ms) between fill-channel error logs for the same account.
        // Without this, a dead channel logs one warn per poll per account and
        // floods the error log (95k lines in ~3h during the incident).
        CHANNEL_ERROR_LOG_INTERVAL_MS: 60000,

        // CHANNEL_RETRY_LADDER_MS: escalating re-scan delays (ms) used after a
        // channel failure, instead of waiting for the next 60s fill-poll tick.
        // One failed scan proves nothing, but a channel still failing seconds
        // later is wedged — and waiting out the poll cadence costs 3 ticks
        // (3 min of blind fills) per escalation. The ladder verifies a recovery
        // attempt quickly, then hands back to the regular poll so a permanently
        // dead channel cannot become a tight scan loop.
        //
        // This does NOT raise the reconnect rate: TRANSPORT.FORCED_RECONNECT_
        // COOLDOWN_MS still floors that. The ladder's job is to find out within
        // seconds whether a reconnect actually worked, so the next permitted
        // reconnect fires immediately instead of idling until the next poll.
        // Set to [] to disable fast retries entirely.
        CHANNEL_RETRY_LADDER_MS: [5000, 10000, 15000],

        // CHANNEL_RETRY_MAX_REFILLS: how many times one continuous failure run
        // may restart the ladder after a reconnect was issued. Without this bound
        // the ladder would chain forever whenever reconnects are issued faster
        // than the ladder completes (which is exactly what happens if
        // FORCED_RECONNECT_COOLDOWN_MS is ever tuned below the ladder total) —
        // a permanently dead channel would then scan every 5s indefinitely
        // instead of settling back to the 60s poll. The operator alert fires
        // within this many recovery cycles, so once the cap is hit the fast
        // path has already done its job.
        CHANNEL_RETRY_MAX_REFILLS: 3,

        // CHANNEL_RECOVERY_ALERT_AFTER: how many forced-reconnect cycles an
        // account may go through without the channel recovering before the
        // watchdog escalates to a distinct operator-facing alert. Purely
        // informational reconnect looping is invisible; this makes "recovery is
        // not working, consider a restart" a log line an operator can act on.
        CHANNEL_RECOVERY_ALERT_AFTER: 3,

    },

    // -------------------------------------------------------------------------
    // ORDER_EVENTS — Local order-event correlation settings (chain_orders.js)
    // -------------------------------------------------------------------------
    ORDER_EVENTS: {
        // Time window (ms) for remembering order ids this process just cancelled.
        // Used only to discard malformed non-economic fill artifacts that are
        // actually local cancel propagation; real fills with economics are kept.
        RECENT_OWN_CANCEL_TTL_MS: 5000,

        // Lazy-GC threshold for the recent-own-cancel map.
        RECENT_OWN_CANCEL_MAX_ENTRIES: 256,
    },

    // -------------------------------------------------------------------------
    // RESOLVERS — Asset/account resolution cache (resolvers.js)
    // -------------------------------------------------------------------------
    RESOLVERS: {
        // Time-to-live for cached asset and account lookups (ms, 1 hour).
        // After expiry, the next lookup re-fetches from the blockchain.
        ASSET_TTL_MS:   3600000,
        ACCOUNT_TTL_MS: 3600000,

        // Maximum number of cached assets / accounts.
        // Least-recently-used entries are evicted when the limit is reached.
        MAX_ASSETS:   2000,
        MAX_ACCOUNTS: 1000,

        // Default LRU cache capacity when no explicit maxSize is provided.
        LRU_DEFAULT_SIZE: 1000,
    },

    // -------------------------------------------------------------------------
    // TX_BUILDER — Transaction builder RPC cache (tx/builder.js, tx/tx_cache.js)
    // -------------------------------------------------------------------------
    TX_BUILDER: {
        // TTL for cached get_required_fees results (ms).
        // Fee parameters change only via governance proposals (rare).
        // Stale cache → node rejects tx → retry with fresh fetch.
        FEE_CACHE_TTL_MS: 86_400_000,     // 24 hours
    },

};

// --- LOCAL SETTINGS OVERRIDES ---
/**
 * Canonical default general.settings.json document — the single source for
 * first-run creation (dexbot.ts), the editor settings fallback
 * (account_bots.loadGeneralSettings), and the local-overrides merge below.
 * Key order matches the editor-saved file (NODE_MANAGEMENT in place, NODES
 * derived last) so all three producers emit byte-compatible documents.
 * Sections are cloned — callers may mutate the result freely.
 */
function buildDefaultGeneralSettings() {
    return {
        LOG_LEVEL,
        GRID_LIMITS: { ...GRID_LIMITS, GRID_COMPARISON: { ...GRID_LIMITS.GRID_COMPARISON } },
        TIMING: { ...TIMING },
        UPDATER: { ...UPDATER },
        MARKET_ADAPTER: { ...MARKET_ADAPTER },
        NODE_MANAGEMENT: { ...NODE_MANAGEMENT },
        DEFAULT_CONFIG: { ...DEFAULT_CONFIG },
        FILL_PROCESSING: { ...FILL_PROCESSING },
        PIPELINE_TIMING: { ...PIPELINE_TIMING },
        CREDENTIAL_PROMPTS: { ...CREDENTIAL_PROMPTS },
        MAINTENANCE: { ...MAINTENANCE },
        COW_PERFORMANCE: { ...COW_PERFORMANCE },
        INCREMENT_BOUNDS: { ...INCREMENT_BOUNDS },
        FEE_PARAMETERS: { ...FEE_PARAMETERS },
        API_LIMITS: { ...API_LIMITS },
        LOGGING_CONFIG: { ...LOGGING_CONFIG },
        NATIVE_CLIENT: { ...NATIVE_CLIENT },
        LAUNCHER: { ...LAUNCHER },
        NODES: buildNodesView(NODE_MANAGEMENT),
    };
}

// Load user-defined settings from profiles/general.settings.json if it exists.
// This allows preserving settings during updates without git stashing.
// Lazy require breaks the circular dependency: constants → general_settings → constants
const settings = readGeneralSettings({
    fallback: null,
    onError: (err: unknown, filePath: string) => {
        console.warn(`[WARN] Failed to load local settings from ${filePath}: ${getErrorMessage(err)}`);
    }
});

if (settings) {
    const merged = mergeSettings(settings, buildDefaultGeneralSettings());
    LOG_LEVEL = merged.LOG_LEVEL;
    TIMING = merged.TIMING;
    GRID_LIMITS = merged.GRID_LIMITS;
    FILL_PROCESSING = merged.FILL_PROCESSING;
    PIPELINE_TIMING = merged.PIPELINE_TIMING;
    DEFAULT_CONFIG = merged.DEFAULT_CONFIG;
    UPDATER = merged.UPDATER;
    CREDENTIAL_PROMPTS = merged.CREDENTIAL_PROMPTS;
    MAINTENANCE = merged.MAINTENANCE;
    COW_PERFORMANCE = merged.COW_PERFORMANCE;
    INCREMENT_BOUNDS = merged.INCREMENT_BOUNDS;
    FEE_PARAMETERS = merged.FEE_PARAMETERS;
    API_LIMITS = merged.API_LIMITS;
    LOGGING_CONFIG = merged.LOGGING_CONFIG;
    NATIVE_CLIENT = merged.NATIVE_CLIENT;
    LAUNCHER = merged.LAUNCHER;
    NODE_MANAGEMENT = merged.NODE_MANAGEMENT;
    MARKET_ADAPTER = merged.MARKET_ADAPTER;
}

// Post-merge derivations: compute values from their documented relationships
// so that user overrides to base constants propagate automatically.
TIMING.SYNC_LOCK_FORCE_RELEASE_AGE_MS = TIMING.SYNC_LOCK_TIMEOUT_MS * 2;

// Broadcast deferral bounds are all expressed in terms of the single stale
// authority (BROADCAST_STALE_CLEAR_MS): the maintenance-tick deferral uses it
// directly (shouldDeferMaintenanceForBroadcast) and the fill-consumer bound is
// staleClear + a named safety margin. Deriving rather than declaring keeps the
// ordering invariant true by construction; the check below catches a future
// edit or override that breaks it at load time instead of silently at runtime.
const _broadcastStaleClearMs = Number(TIMING.BROADCAST_STALE_CLEAR_MS) > 0
    ? Number(TIMING.BROADCAST_STALE_CLEAR_MS)
    : 120000;
const _broadcastDeferSafetyMarginMs = Number(TIMING.BROADCAST_DEFER_SAFETY_MARGIN_MS) > 0
    ? Number(TIMING.BROADCAST_DEFER_SAFETY_MARGIN_MS)
    : 30000;
TIMING.FILL_BROADCAST_DEFER_MAX_MS = Math.max(
    Number(TIMING.FILL_BROADCAST_DEFER_MAX_MS) > 0 ? Number(TIMING.FILL_BROADCAST_DEFER_MAX_MS) : 0,
    _broadcastStaleClearMs + _broadcastDeferSafetyMarginMs
);
if (!(Number(TIMING.FILL_BROADCAST_DEFER_MAX_MS) > _broadcastStaleClearMs)) {
    throw new Error(
        `[constants] invariant violated: FILL_BROADCAST_DEFER_MAX_MS (${TIMING.FILL_BROADCAST_DEFER_MAX_MS}) ` +
        `must exceed BROADCAST_STALE_CLEAR_MS (${_broadcastStaleClearMs}) — the fill-consumer deferral bound ` +
        `must outlast the stale-broadcast watchdog.`
    );
}

// Freeze objects to prevent accidental runtime modifications
Object.freeze(ORDER_TYPES);
Object.freeze(ORDER_STATES);
Object.freeze(REBALANCE_STATES);
Object.freeze(COW_ACTIONS);
Object.freeze(COW_ORIGINS);
Object.freeze(TIMING);
Object.freeze(GRID_LIMITS);
Object.freeze(GRID_LIMITS.GRID_COMPARISON);
Object.freeze(INCREMENT_BOUNDS);
Object.freeze(FEE_PARAMETERS);
Object.freeze(CR_ZONES);
Object.freeze(API_LIMITS);
Object.freeze(FILL_PROCESSING);
Object.freeze(MAINTENANCE);
Object.freeze(NODE_MANAGEMENT);
Object.freeze(PIPELINE_TIMING);
Object.freeze(UPDATER);
Object.freeze(LAUNCHER.MONOLITHIC);
Object.freeze(LAUNCHER.SUPERVISOR);
Object.freeze(LAUNCHER);
Object.freeze(COW_PERFORMANCE);
Object.freeze(LOGGING_CONFIG);
Object.freeze(NATIVE_CLIENT.CHAIN);
Object.freeze(NATIVE_CLIENT.OPERATIONS);
Object.freeze(NATIVE_CLIENT.TRANSACTION);
Object.freeze(NATIVE_CLIENT.TRANSPORT);
Object.freeze(NATIVE_CLIENT.SUBSCRIPTIONS);
Object.freeze(NATIVE_CLIENT.RESOLVERS);
Object.freeze(NATIVE_CLIENT.TX_BUILDER);
Object.freeze(NATIVE_CLIENT);
Object.freeze(MARKET_ADAPTER.RUNTIME_DEFAULTS);
Object.freeze(MARKET_ADAPTER.WATCHDOG_DEFAULTS);
Object.freeze(MARKET_ADAPTER.AMAS.AMA1);
Object.freeze(MARKET_ADAPTER.AMAS.AMA2);
Object.freeze(MARKET_ADAPTER.AMAS.AMA3);
Object.freeze(MARKET_ADAPTER.AMAS.AMA4);
Object.freeze(MARKET_ADAPTER.AMAS);
Object.freeze(MARKET_ADAPTER);
Object.freeze(CREDENTIAL_PROMPTS);

export { ORDER_TYPES, ORDER_STATES, REBALANCE_STATES, COW_ACTIONS, COW_ORIGINS, DEFAULT_CONFIG, TIMING, RANGE_QUALITY, GRID_LIMITS, LEGACY_INERT_GRID_LIMIT_KEYS, LOG_LEVEL, LOGGING_CONFIG, INCREMENT_BOUNDS, FEE_PARAMETERS, CR_ZONES, DEFAULT_TARGET_CR, API_LIMITS, FILL_PROCESSING, MAINTENANCE, NODE_MANAGEMENT, PIPELINE_TIMING, UPDATER, LAUNCHER, COW_PERFORMANCE, NATIVE_CLIENT, MARKET_ADAPTER, MARKET_ADAPTER_CODE_DEFAULTS, BUILD_DIR, BTS_PRECISION, DAEMON_ERRORS, DAEMON_CODES, CREDENTIAL_PROMPTS, buildDefaultGeneralSettings }

