/** Maintenance runtime - periodic sync loops, grid health checks, rebalance */
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { dirname as _esmDirname } from 'node:path';
const __filename = fileURLToPath(import.meta.url);
const __dirname = _esmDirname(__filename);
const require = createRequire(import.meta.url);
import { lazyShim } from './lazy_shim.js';

import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { nowIso, fireStructuralResync, resolveGuardGenerationKey, hasUnsettledFills, resolveGridUpdateBlockers, noteGridUpdateBlockers, expireLastFillGuardReferences, readBotInFlightFlags } from './order/utils/system.js';
import { withPlacement } from './order/placement_lock.js';
import { applyPricingKeyReloadToContext } from './order/genesis_policy.js';
import { resolveTradedSide } from './order/fill_ledger.js';
import { path } from './path_api.js';
import * as chainOrders from './chain_orders.js';
import * as grid from './order/grid.js';
import {
    BOOTSTRAP_FUND_DRIFT_ESCALATE_CYCLES,
    ORDER_STATES,
    ORDER_TYPES,
    TIMING,
    BTS_PRECISION,
    NATIVE_CLIENT,
    normalizeNonNegativeFiniteNumber,
} from './constants.js';
import { BOT_LIVE_CONFIG_KEYS } from './runtime_settings.js';
import { migrateLegacyOrderKeys } from './bot_defaults.js';
import { acquireIfNotHeld } from './order/async_lock.js';
const { readOpenOrdersGuarded } = chainOrders;
import { PATHS, MANUAL_GRID_FULL_RESET_SOURCE } from './paths.js';
import * as Format from './order/format.js';
import { getStorage } from './storage/index.js';
const storage = getStorage();
const { ensureDir, unlink: safeUnlink } = storage;
import * as fundRegistry from './fund_registry.js';

import * as bitsharesModule from './bitshares_client.js';
const { BitShares } = bitsharesModule;
import { BroadcastUncertainError } from './dexbot_credential_client.js';
import * as configModule from './config.js';
const { Config } = configModule;
import { getErrorField, getErrorMessage } from './utils/errors.js';
import type { BotLike, OrderManagerLike, ManagedOrder, OrderType, SpreadCorrectionStall, BotMetrics, PipelineSignals, InFlightFields, InFlightCounterCheck } from './types.js';

/**
 * Gap-evac stranding sweep (lazy import: the recovery module pulls the
 * bitshares client into the graph, which this runtime loads on demand already).
 */
const scheduleGapEvacRepair = lazyShim('./dexbot_state_recovery', 'scheduleGapEvacRepair') as (
    bot: BotLike,
    context?: string
) => { stranded: string[]; scheduled: boolean };

/** Loose JSON-object view used across the maintenance runtime. */
type JsonObj = Record<string, unknown>;

// A real fence holder may legitimately hold the mutex for a long recovery;
// retry indefinitely for release, but make a persistent stall visibly escalated
// instead of leaving only a stream of per-retry logs. At LOCK_REFRESH_MIN_MS
// pacing this is roughly 30 seconds; tests can drive the counted branch directly.
export const STRUCTURAL_RESYNC_FENCE_RETRY_ESCALATE_COUNT = 120;

/** A ranked BTS-acquisition pool candidate. */
interface PoolCandidate {
    asset: { id?: unknown; precision?: number; symbol?: unknown; free?: number; [key: string]: unknown };
    poolId?: unknown;
    sellAmount: number;
    expectedReceive: number;
    priceImpact: number;
    [key: string]: unknown;
}

/** Minimal bot-context surface used by the idle/defer schedulers. */
interface MaintenanceCtx {
    _shuttingDown?: unknown;
    _maintenanceIdleTimer?: unknown;
    _deferredGridResyncTimer?: unknown;
    _deferredGridResyncPendingOptions?: JsonObj | null;
    _deferredGridResyncPendingTrigger?: boolean;
    _maintenanceIdlePending?: { context: string; options: JsonObj } | null;
    _incomingFillQueue?: unknown[];
    _lastGridActivityAt?: unknown;
    _runGridMaintenance?: (context: string, options: JsonObj) => Promise<unknown>;
    _warn?: (message: string) => void;
    _performGridResync?: (options: JsonObj) => Promise<unknown>;
    triggerFile?: string;
    manager?: {
        _fillProcessingLock?: { acquire: (fn: () => Promise<void>) => Promise<unknown> };
        _recoveryState?: JsonObj;
        [key: string]: unknown;
    };
    [key: string]: unknown;
}

/** A stranded/held chain order as seen by the deferred-hold helpers. */
interface HeldChainOrder {
    type?: unknown;
    price?: unknown;
    size?: unknown;
    reason?: unknown;
    chainOrderId?: unknown;
    [key: string]: unknown;
}
import { isSameBotName } from './utils/sanitize_key.js';
import { usesAmaGridPrice } from './grid_price_source.js';
const hasOpenOrdersSyncLoopMsSet = lazyShim('./config', 'hasOpenOrdersSyncLoopMsSet');
const getOpenOrdersSyncLoopMs = lazyShim('./config', 'getOpenOrdersSyncLoopMs');
function isGridBloated(...args: unknown[]) { return (grid.isGridBloated as (...a: unknown[]) => { bloated?: boolean; details?: { gridSize?: number; maxAllowed?: number } })(...args); }
function isGridBloatGraceActive(...args: unknown[]) { return (grid.isGridBloatGraceActive as (...a: unknown[]) => { active?: boolean; graceMs?: number })(...args); }
function clearGridBloatFlag(...args: unknown[]) { return (grid.clearGridBloatFlag as (...a: unknown[]) => unknown)(...args); }
function recalculateGrid(...args: unknown[]) { return (grid.recalculateGrid as (...a: unknown[]) => unknown)(...args); }
const buildRuntimeScriptPath = lazyShim('./launcher/runtime_entry', 'buildRuntimeScriptPath');
const applyGridDivergenceCorrections = lazyShim('./order/utils/system', 'applyGridDivergenceCorrections');
const updateGridFromBlockchainSnapshot = lazyShim('./order/grid', 'updateGridFromBlockchainSnapshot');
const loadAmaCenterSnapshot = lazyShim('./order/utils/system', 'loadAmaCenterSnapshot');
const sleep = lazyShim('./order/utils/system', 'sleep');
const getPipelineInFlightAgeMs = lazyShim('./order/utils/system', 'getPipelineInFlightAgeMs');
const parseJsonWithComments = lazyShim('./order/utils/system', 'parseJsonWithComments');
const isPm2Runtime = lazyShim('./order/logger', 'isPm2Runtime');
const isWrapperAdapterOwner = lazyShim('./launcher/adapter_requirement', 'isWrapperAdapterOwner');
const readAdapterRequirement = lazyShim('./launcher/adapter_requirement', 'readAdapterRequirement');
const getSharedMarketAdapterRuntime = lazyShim('./launcher/market_adapter_runtime', 'getSharedMarketAdapterRuntime');
const resetMarketAdapterWhitelistCache = lazyShim('./market_adapter_whitelist', 'resetMarketAdapterWhitelistCache');
const isBotDynamicWeightWhitelisted = lazyShim('./market_adapter_whitelist', 'isBotDynamicWeightWhitelisted');
function getRuntimeSettingsKeys() { return require('./runtime_settings').RUNTIME_SETTINGS_KEYS; }
const cloneWeightDistribution = lazyShim('./order/utils/math', 'cloneWeightDistribution');
const calculateOrderCreationFees = lazyShim('./order/utils/math', 'calculateOrderCreationFees');
const calculateSwapInAmount = lazyShim('./order/utils/math', 'calculateSwapInAmount');
const floatToBlockchainInt = lazyShim('./order/utils/math', 'floatToBlockchainInt');
const blockchainToFloat = lazyShim('./order/utils/math', 'blockchainToFloat');
const resolveGapSlots = lazyShim('./order/utils/math', 'resolveGapSlots');
const getSellStartIdx = lazyShim('./order/utils/math', 'getSellStartIdx');
const updateDynamicGridSnapshotSync = lazyShim('../market_adapter/utils/dynamic_grid_snapshot', 'updateDynamicGridSnapshotSync');
// Lazy require: dexbot_fill_runtime imports this module, so a static import
// would be circular; at call time both modules are fully loaded.
const scheduleFillConsumerRestartFn = lazyShim('./dexbot_fill_runtime', 'scheduleFillConsumerRestart');
const settleFillPipelineIfQueueEmptyFn = lazyShim('./dexbot_fill_runtime', 'settleFillPipelineIfQueueEmpty');
const reconcileGridOrders = lazyShim('./order/grid_reconcile', 'reconcileGridOrders');
const resolveEdgeCount = lazyShim('./order/utils/order', 'resolveEdgeCount');
const edgeOrderIdSet = lazyShim('./order/utils/order', 'edgeOrderIdSet');
const liveWindowIdSet = lazyShim('./order/utils/order', 'liveWindowIdSet');
const resolveLiveEdgeAnchorPrice = lazyShim('./order/utils/order', 'resolveLiveEdgeAnchorPrice');
const formatUnmatchedChainOrder = lazyShim('./order/utils/order', 'formatUnmatchedChainOrder');
const isNonBlockingUnmatchedOrder = lazyShim('./order/utils/order', 'isNonBlockingUnmatchedOrder');
const isStrandedHoldOrder = lazyShim('./order/utils/order', 'isStrandedHoldOrder');
const getSideBudget = lazyShim('./order/utils/order', 'getSideBudget');
function getCoreOrdersTotal(config: unknown) { return require('./order/utils/order').getCoreOrdersTotal(config); }
const correctAllPriceMismatches = lazyShim('./order/utils/order', 'correctAllPriceMismatches');
const getLivePendingBroadcasts = lazyShim('./order/utils/order', 'getLivePendingBroadcasts');
const isOrderOnChain = lazyShim('./order/utils/order', 'isOrderOnChain');
const parseChainOrder = lazyShim('./order/utils/order', 'parseChainOrder');
const parseSlotIndex = lazyShim('./order/utils/slot', 'parseSlotIndex');

const CODE_ROOT = path.join(__dirname, '..');
const PROFILES_DIR = PATHS.PROFILES_DIR;
const PROFILES_BOTS_FILE = PATHS.PROFILES.BOTS_JSON;
const LOGS_DIR = PATHS.LOGS_DIR;
const MARKET_ADAPTER_APP_NAME = 'dexbot-adapter';
const MARKET_ADAPTER_SCRIPT = buildRuntimeScriptPath(CODE_ROOT, ['market_adapter', 'market_adapter']);
const MARKET_ADAPTER_ERROR_FILE = path.join(LOGS_DIR, 'dexbot-adapter-error.log');
const MARKET_ADAPTER_OUT_FILE = path.join(LOGS_DIR, 'dexbot-adapter.log');
const MARKET_ADAPTER_TRIGGER_SOURCE = 'market_adapter/market_adapter.js';
const MANUAL_TRIGGER_METADATA = {
    shouldRefreshCenterPrice: true,
    centerRefreshContext: 'manual grid resync',
    centerRefreshLabel: 'manual grid reset',
    resetSource: 'manual_grid_resync',
    // Legacy/manual triggers intentionally re-anchor (retrospective §2.6 #1):
    // a stale AMA center must not pull the rebuild back when the live pool
    // has left the AMA-relative bounds or the AMA generation is one-sided.
    recenterOnLiveMarket: true,
};
const MARKET_ADAPTER_TRIGGER_RESETS = Object.freeze({
    market_adapter_bootstrap: {
        shouldRefreshCenterPrice: true,
        centerRefreshContext: 'AMA bootstrap grid resync',
        centerRefreshLabel: 'AMA bootstrap grid reset',
        recenterOnLiveMarket: true,
    },
    market_adapter_ama_slope_delta_threshold: {
        shouldRefreshCenterPrice: true,
        centerRefreshContext: 'AMA slope grid resync',
        centerRefreshLabel: 'AMA slope grid reset',
        recenterOnLiveMarket: true,
    },
    market_adapter_delta_threshold: {
        shouldRefreshCenterPrice: true,
        centerRefreshContext: 'AMA center grid resync',
        centerRefreshLabel: 'AMA center grid reset',
        recenterOnLiveMarket: true,
    },
});
const GRID_RESYNC_REASONS = Object.freeze({
    ...MARKET_ADAPTER_TRIGGER_RESETS,
    manual_grid_resync: MANUAL_TRIGGER_METADATA,
    // Explicit operator clean slate: unlike every automatic resync source,
    // this one drops the last-fill guard references (live and persisted) and
    // rebuilds geometry without anchoring it to the old last fill.
    [MANUAL_GRID_FULL_RESET_SOURCE]: {
        shouldRefreshCenterPrice: true,
        centerRefreshContext: 'manual full grid reset',
        centerRefreshLabel: 'manual full grid reset',
        clearLastFillGuards: true,
        resetSource: MANUAL_GRID_FULL_RESET_SOURCE,
        recenterOnLiveMarket: true,
    },
    rms_structural_grid_resync: {
        shouldRefreshCenterPrice: false,
        centerRefreshContext: 'RMS structural grid resync',
        centerRefreshLabel: 'RMS structural grid resync',
    },
    // Whole-side ladder drift built up over several fill batches (boundary
    // crawl + budget changes). A gate-driven resize only fixes the rungs past
    // SIZE_UPDATE_MIN_CHANGE_PERCENT, so re-ladder from one budget unconditionally.
    funds_ladder_grid_resync: {
        shouldRefreshCenterPrice: false,
        centerRefreshContext: 'funds ladder grid resync',
        centerRefreshLabel: 'funds ladder grid resync',
    },
});

/**
 * Check if a bot configuration uses an AMA grid price source.
 *
 * Canonical implementation lives in ./grid_price_source.js (browser-safe,
 * shared with the market adapter service) — re-exported here so existing
 * Node-side consumers keep their import path.
 */

/**
 * Find a bot entry in the bots config snapshot that matches a runtime config.
 * Matches by botKey or name.
 * @param {unknown} snapshot - Bots configuration snapshot
 * @param {Object} config - Runtime bot configuration
 * @returns {Object|null} Matched bot entry or null
 */
function findSnapshotBotForRuntimeConfig(snapshot: { activeBots?: BotLike[] }, config: JsonObj) {
    if (!snapshot || !Array.isArray(snapshot.activeBots) || !config) {
        return null;
    }

    const botKey = config.botKey ? String(config.botKey) : null;
    const name = config.name ? String(config.name) : null;
    return snapshot.activeBots.find((bot: BotLike) => {
        if (!bot) return false;
        if (botKey && String(bot.botKey || '') === botKey) return true;
        if (name && String(bot.name || '') === name) return true;
        return false;
    }) || null;
}

/**
 * Check if a runtime bot configuration requires the market adapter.
 * @param {unknown} snapshot - Bots configuration snapshot
 * @param {Object} config - Runtime bot configuration
 * @returns {boolean} True if the bot uses AMA grid pricing
 */
function runtimeConfigNeedsMarketAdapter(snapshot: { activeBots?: BotLike[] }, config: JsonObj) {
    const snapshotBot = findSnapshotBotForRuntimeConfig(snapshot, config);
    if (snapshotBot) {
        return usesAmaGridPrice(snapshotBot as unknown as Record<string, unknown>);
    }
    return usesAmaGridPrice(config);
}

/**
 * Live bot-config allowlist (BOT_LIVE_CONFIG_KEYS) is defined once in
 * runtime_settings.ts (shared with the `dexbot bot` editor hint) and
 * statically imported above. Everything outside it is hint-only:
 * geometry needs `dexbot reset <bot>`, identity needs a restart.
 */

/**
 * Top-level entry keys excluded from the live bot-config fingerprint.
 * botKey/botIndex are runtime-assigned, accountId is auto-saved next to
 * preferredAccount after the first chain resolution (not a user edit).
 */
const BOT_CONFIG_FINGERPRINT_IGNORED_KEYS = Object.freeze([
    'botKey',
    'botIndex',
    'accountId',
]);

/**
 * Deterministic JSON stringify with recursively sorted object keys.
 * Key order in bots.json must not count as a config change.
 * @param {unknown} value - Value to stringify
 * @returns {string} Stable string representation
 */
function stableStringifyForBotConfig(value: unknown): string {
    if (value === null || value === undefined) return 'null';
    if (Array.isArray(value)) {
        return `[${value.map((v) => stableStringifyForBotConfig(v)).join(',')}]`;
    }
    if (typeof value === 'object') {
        const obj = value as Record<string, unknown>;
        const keys = Object.keys(obj).filter((k: string) => obj[k] !== undefined).sort();
        return `{${keys.map((k: string) => `${JSON.stringify(k)}:${stableStringifyForBotConfig(obj[k])}`).join(',')}}`;
    }
    const serialized = JSON.stringify(value);
    return serialized === undefined ? 'null' : serialized;
}

/**
 * Normalize a raw bots.json entry for fingerprinting: drop volatile keys.
 * @param {unknown} entry - Raw bot entry from bots.json
 * @returns {unknown} Normalized plain object ({} when entry is missing)
 */
function normalizeBotEntryForFingerprint(entry: unknown): Record<string, unknown> {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return {};
    const out: Record<string, unknown> = {};
    const e = entry as Record<string, unknown>;
    for (const key of Object.keys(e)) {
        if ((BOT_CONFIG_FINGERPRINT_IGNORED_KEYS as readonly string[]).includes(key)) continue;
        out[key] = e[key];
    }
    // Canonicalize legacy order-count keys so the fingerprint and the merged
    // entry agree with the allowlist (`coreOrders`/`edgeOrders`) even when the
    // on-disk bots.json still carries `activeOrders`/`reserveOrders`.
    return migrateLegacyOrderKeys(out);
}

/**
 * Build the full-entry fingerprint for one bot (stable across key order and
 * comment/whitespace edits, since those never reach the parsed entry).
 * @param {unknown} entry - Raw bot entry from bots.json
 * @returns {string} Fingerprint ('' when entry is missing)
 */
function buildBotConfigFingerprint(entry: unknown): string {
    if (!entry || typeof entry !== 'object') return '';
    return stableStringifyForBotConfig(normalizeBotEntryForFingerprint(entry));
}

/**
 * Plain-data deep clone (bots.json entries are JSON-parsed, always
 * serializable; the fallback only guards exotic test doubles).
 * Single helper replacing the previously triplicated inline clones.
 * @param {unknown} value - Value to clone
 * @returns {unknown} Deep clone (or the original when unserializable)
 */
function cloneJsonValue<T>(value: T): T {
    if (value === undefined) return undefined as T;
    try {
        return JSON.parse(JSON.stringify(value)) as T;
    } catch {
        return value;
    }
}

/**
 * Merge the given entry keys into the live runtime (bot.config +
 * manager.config) and refresh the derived weight base when included.
 * Shared by the live bot-config check (allowlisted keys) — the full
 * grid-resync path uses replaceBotConfigFromEntryPreservingRuntime below.
 * Synchronous in-memory merge only: no chain I/O, no fill-lock (assignments
 * are atomic; maintenance / targeted-reconcile ticks heal shortfalls/excess).
 * @param {unknown} bot - DEXBot instance
 * @param {unknown} entry - Raw bot entry from bots.json
 * @param {string[]} keys - Entry keys to merge
 * @returns {string[]} Merged key names
 */
function mergeBotConfigKeysIntoRuntime(bot: BotLike, entry: unknown, keys: string[]): string[] {
    const applied: string[] = [];
    if (!bot?.config || !entry || typeof entry !== 'object') return applied;
    const e = migrateLegacyOrderKeys({ ...(entry as Record<string, unknown>) });
    for (const key of keys) {
        // A deleted key applies as null (mirrors the former ?? null diff
        // semantics) so the running config can never keep a stale value.
        // Cloned twice: bot.config and manager.config must never alias the
        // same nested object, or a future in-place mutation of one would
        // silently corrupt the other.
        const cloned = cloneJsonValue(e[key] ?? null);
        bot.config[key] = cloned;
        if (bot.manager?.config) {
            bot.manager.config[key] = cloneJsonValue(e[key] ?? null);
        }
        if (key === 'weightDistribution') {
            bot._baseWeightDistribution = (cloned && typeof cloned === 'object' ? { ...(cloned as JsonObj) } : cloned) as BotLike['_baseWeightDistribution'];
        }
        applied.push(key);
    }
    return applied;
}

/**
 * Full config replace preserving runtime identity (botKey/botIndex) and the
 * constructor-resolved runtime settings (timing, gridLimits, feeParams,
 * etc.). Shared single implementation for performGridResync (previously an
 * inline block duplicating the merge/weights/refresh steps).
 * @param {unknown} bot - DEXBot instance
 * @param {unknown} updatedBot - Raw bot entry from bots.json
 * @param {string} contextLabel - Label for the weights-refresh log context
 */
function replaceBotConfigFromEntryPreservingRuntime(bot: BotLike, updatedBot: unknown, contextLabel: string) {
    const oldKey = bot.config.botKey;
    const oldIndex = bot.config.botIndex;
    const u = migrateLegacyOrderKeys({ ...(updatedBot as Record<string, unknown>) });
    // Preserve runtime-only properties set by the constructor
    // (timing, gridLimits, feeParams, etc.) that are not present
    // in the raw profile from bots.json.
    const runtimeProps: Record<string, unknown> = {};
    for (const key of getRuntimeSettingsKeys()) {
        if (bot.config[key] !== undefined) {
            runtimeProps[key] = bot.config[key];
        }
    }
    bot._log(`Reloaded configuration for bot '${bot.config.name}'`);
    bot.config = { ...u, botKey: oldKey, botIndex: oldIndex, ...runtimeProps } as BotLike['config'];
    if (bot.manager?.config) {
        bot.manager.config = { ...bot.manager.config, ...bot.config };
        // A reloaded bots.json is authoritative for the pricing inputs it
        // actually defines: update the recovery hint PER KEY, or a later call
        // could restore the old raw mode/bounds over the freshly loaded
        // config. Keys the entry OMITS keep their context fields (the spread
        // above retains the runtime-resolved numerics for them, so the hint
        // stays valid for those keys). Clearing the whole hint when ANY key
        // is defined would strand omitted keys: e.g. an entry defining only
        // minPrice left a live-derived ("pool") bot with a derived-numeric
        // startPrice and no hint, mistaking it for a fixed numeric pin.
        applyPricingKeyReloadToContext(
            bot.manager._lastGridPricingContext as Record<string, unknown> | null | undefined,
            u as Record<string, unknown>
        );
    }
    // bot.config is a new object now: re-point the credit runtime (its getter
    // reads this.config) so the resync path can't leave it on the stale copy.
    // The live-merge path mutates in place and never needs this.
    if (bot._creditRuntime) {
        bot._creditRuntime.config = bot.config;
    }
    bot._baseWeightDistribution = cloneWeightDistribution(
        u.weightDistribution,
        bot._baseWeightDistribution
    );
    refreshDynamicWeightDistribution(bot, contextLabel);
}

/**
 * Structural gate for live debtPolicy merges (mirrors the credit runtime's
 * isEnabled gate plus the startup validator's required string fields in
 * bot_settings.ts). Full numeric validation stays where it belongs:
 * the `dexbot bot` editor at save time and per-offer at runtime.
 * null/undefined (policy removal) is safe — it takes the disable path.
 * @param {unknown} value - New debtPolicy value from bots.json
 * @returns {boolean} True when safe to merge live
 */
function isDebtPolicyLiveApplySafe(value: unknown): boolean {
    if (value === null || value === undefined) return true;
    if (typeof value !== 'object' || Array.isArray(value)) return false;
    const lending = (value as { lending?: unknown }).lending;
    if (!Array.isArray(lending) || lending.length === 0) return false;
    return lending.every((item: unknown) => {
        if (!item || typeof item !== 'object') return false;
        const it = item as { type?: unknown; asset?: unknown; collateralAsset?: unknown };
        return typeof it.type === 'string' && it.type.length > 0
            && typeof it.asset === 'string' && it.asset.length > 0
            && typeof it.collateralAsset === 'string' && it.collateralAsset.length > 0;
    });
}

/**
 * Reconcile the credit runtime after a live debtPolicy merge: (re)create +
 * load state when newly enabled, rebind the watchdog interval to the
 * current runtime, stop the interval when disabled. loadState is a no-op on
 * an already-loaded runtime and both maintenance entry points bail while
 * disabled or in-flight, so this is safe on any tick (bot-level seams
 * guarded for stripped test doubles).
 * @param {unknown} bot - DEXBot instance
 */
async function reconcileCreditRuntimeAfterPolicyChange(bot: BotLike) {
    try {
        if (typeof bot._setupCreditRuntime === 'function') {
            await bot._setupCreditRuntime();
        }
    } catch (err) {
        bot._warn?.(`Credit runtime setup failed after debtPolicy change: ${getErrorMessage(err)}`);
        return;
    }
    try {
        if (bot._creditRuntime) {
            if (typeof bot._setupCreditWatchdogInterval === 'function') {
                bot._setupCreditWatchdogInterval();
            }
        } else if (typeof bot._stopCreditWatchdogInterval === 'function') {
            bot._stopCreditWatchdogInterval();
        }
    } catch (err) {
        bot._warn?.(`Credit watchdog reconcile failed after debtPolicy change: ${getErrorMessage(err)}`);
    }
}

/**
 * Diff two normalized entries in a single pass over the key union.
 * Replaces the former twin-loop diffLiveBotConfig +
 * detectNonLiveBotConfigChanges pair.
 * @param {unknown} oldNormalized - Previously seen normalized entry
 * @param {unknown} newNormalized - New normalized entry
 * @returns {{liveChanges: Array<{key: string, oldValue: any, newValue: any}>, otherKeys: string[]}} Split changes
 */
function diffBotConfigEntries(oldNormalized: unknown, newNormalized: unknown): {
    liveChanges: Array<{ key: string; oldValue: unknown; newValue: unknown }>;
    otherKeys: string[];
} {
    const prev = (oldNormalized && typeof oldNormalized === 'object' ? oldNormalized : {}) as Record<string, unknown>;
    const next = (newNormalized && typeof newNormalized === 'object' ? newNormalized : {}) as Record<string, unknown>;
    const liveChanges: Array<{ key: string; oldValue: unknown; newValue: unknown }> = [];
    const otherKeys: string[] = [];
    for (const key of new Set([...Object.keys(prev), ...Object.keys(next)])) {
        const before = stableStringifyForBotConfig(prev[key] ?? null);
        const after = stableStringifyForBotConfig(next[key] ?? null);
        if (before === after) continue;
        if ((BOT_LIVE_CONFIG_KEYS as readonly string[]).includes(key)) {
            liveChanges.push({ key, oldValue: prev[key] ?? null, newValue: next[key] ?? null });
        } else {
            otherKeys.push(key);
        }
    }
    return { liveChanges, otherKeys };
}

/**
 * Check bots.json for this bot's entry and live-apply allowlisted keys
 * (BOT_LIVE_CONFIG_KEYS; debtPolicy additionally reconciles the credit
 * runtime, malformed debtPolicy is hinted instead of merged).
 * Best-effort and idempotent: synchronous in-memory merge only, no chain
 * I/O, no fill-lock (assignments are atomic; the existing maintenance /
 * targeted-reconcile ticks heal shortfalls/excess on the next cycle).
 * Geometry changes are NOT applied (need `dexbot reset <bot>`), identity
 * changes are NOT applied (need restart) — on the steady-state path both
 * produce a one-time hint per fingerprint (the fingerprint advances past
 * hinted keys, malformed debtPolicy included, so a persistently-broken file
 * warns once until the file changes again). The first-check baseline only
 * converges the race-safe keys and stays silent on the rest: a geometry
 * edit landing in the process-load → first-tick window is absorbed into
 * the baseline with no hint. Corrupt/unreadable files and missing entries
 * never touch the stored fingerprint (except the missing-entry hint
 * throttle) so the next tick re-evaluates.
 * @param {unknown} bot - DEXBot instance
 * @param {string} [context='bots-config poll'] - Context label for logging
 * @param {unknown} [preloadedSnapshot=null] - Reuse an already-loaded snapshot
 * @returns {Promise<any>} Result with applied/liveChanges/otherKeys or skipped
 */
async function checkAndApplyBotConfigChanges(bot: BotLike, context: string = 'bots-config poll', preloadedSnapshot: JsonObj | null = null): Promise<unknown> {
    try {
        if (!bot || !bot.config) {
            return { skipped: true, reason: 'missing-config' };
        }
        const snapshot = preloadedSnapshot
            ?? (typeof bot._loadBotsConfigSnapshot === 'function'
                ? await bot._loadBotsConfigSnapshot()
                : loadBotsConfigSnapshot());
        if (!snapshot || snapshot.corrupt || snapshot.readError) {
            return {
                skipped: true,
                reason: snapshot?.corrupt ? 'corrupt-config' : snapshot?.readError ? 'unreadable-config' : 'missing-snapshot',
            };
        }
        const entry = findSnapshotBotForRuntimeConfig(snapshot, bot.config);
        const botName = String(bot.config?.name || bot.config?.botKey || 'bot');
        if (!entry) {
            const missingMarker = `missing:${String(bot.config?.botKey || bot.config?.name || '')}`;
            if (bot._lastBotConfigHintFingerprint !== missingMarker) {
                bot._lastBotConfigHintFingerprint = missingMarker;
                bot._warn?.(
                    `bots.json no longer contains an active entry for '${botName}' during ${context}; ` +
                    `roster changes need a stop/start.`
                );
            }
            return { skipped: true, reason: 'bot-not-found' };
        }
        const normalized = normalizeBotEntryForFingerprint(entry);
        const fingerprint = stableStringifyForBotConfig(normalized);
        if (bot._appliedBotConfigFingerprint === null || bot._appliedBotConfigFingerprint === undefined) {
            bot._appliedBotConfigFingerprint = fingerprint;
            bot._appliedBotConfigEntry = normalized;
            // Startup race: the file may have changed between process config
            // load and this first check. Converge the race-safe keys so the
            // running bot can never sit on a value the file no longer
            // contains. weightDistribution is excluded —
            // refreshDynamicWeightDistribution owns the live value at runtime.
            const racePrev: Record<string, unknown> = {};
            for (const key of (BOT_LIVE_CONFIG_KEYS as readonly string[])) {
                if (key === 'weightDistribution') continue;
                racePrev[key] = bot.config?.[key];
            }
            const raceDiff = diffBotConfigEntries(racePrev, normalized);
            // Same invariant as the steady-state path: a malformed debtPolicy
            // never reaches the runtime (warn once; the next save re-evaluates).
            const raceLive = raceDiff.liveChanges.filter((c) =>
                c.key !== 'debtPolicy' || isDebtPolicyLiveApplySafe(c.newValue));
            if (raceLive.length !== raceDiff.liveChanges.length) {
                bot._warn?.(
                    `bots.json debtPolicy for '${botName}' failed validation at startup check; ` +
                    `keeping startup policy — fix the shape or run 'dexbot reset ${botName}'.`
                );
            }
            const raceApplied = mergeBotConfigKeysIntoRuntime(bot, entry, raceLive.map((c) => c.key));
            if (raceApplied.includes('debtPolicy')) {
                await reconcileCreditRuntimeAfterPolicyChange(bot);
            }
            if (raceApplied.length > 0) {
                bot._log?.(
                    `Picked up bots.json changes for '${botName}' at startup check (no restart needed): ${raceApplied.join(', ')}.`,
                    'info'
                );
            }
            return { applied: raceApplied.length > 0, reason: 'baseline', fingerprint, liveChanges: raceApplied };
        }
        if (fingerprint === bot._appliedBotConfigFingerprint) {
            return { applied: false, reason: 'unchanged', fingerprint };
        }
        const { liveChanges: rawLiveChanges, otherKeys: rawOtherKeys } = diffBotConfigEntries(bot._appliedBotConfigEntry, normalized);
        // Malformed debtPolicy never reaches the runtime: hint reset/restart
        // instead of merging garbage the credit cycle would choke on.
        const liveChanges = rawLiveChanges.filter((c) =>
            c.key !== 'debtPolicy' || isDebtPolicyLiveApplySafe(c.newValue));
        const otherKeys = [...rawOtherKeys];
        for (const c of rawLiveChanges) {
            if (c.key === 'debtPolicy' && !isDebtPolicyLiveApplySafe(c.newValue) && !otherKeys.includes('debtPolicy')) {
                otherKeys.push('debtPolicy');
            }
        }
        const appliedKeys = mergeBotConfigKeysIntoRuntime(bot, entry, liveChanges.map((c) => c.key));
        if (appliedKeys.includes('debtPolicy')) {
            await reconcileCreditRuntimeAfterPolicyChange(bot);
        }
        if (appliedKeys.includes('weightDistribution')) {
            // Same as the resync path: the file value is the base, the live
            // effective weights (when whitelisted/ready) take precedence in
            // bot/manager config immediately instead of next tick.
            refreshDynamicWeightDistribution(bot, context);
        }
        bot._appliedBotConfigFingerprint = fingerprint;
        bot._appliedBotConfigEntry = normalized;
        if (liveChanges.length > 0) {
            const summary = liveChanges
                .map((c) => `${c.key} ${stableStringifyForBotConfig(c.oldValue)}->${stableStringifyForBotConfig(c.newValue)}`)
                .join('; ');
            bot._log?.(
                `Applied bots.json changes for '${botName}' live during ${context} (no restart needed): ${summary}. ` +
                `Targeted maintenance will place missing / cancel excess orders.`,
                'info'
            );
            // Deliver the promise above instead of waiting for the next fill
            // or the 240-min fetch: run the targeted drift reconciliation
            // right away (same fire-and-forget shape as the poll tick). The
            // callee owns the cooldown; the periodic call site additionally
            // gates on an empty pipeline, which this config-pickup path does
            // not — it retries on the next maintenance tick either way.
            try {
                const driftRun = maybeRunTargetedDriftReconciliation(bot, `${context} config pickup`);
                driftRun?.catch?.((err: unknown) => {
                    bot._log?.(`[TARGETED-SYNC] Config-pickup reconciliation failed: ${getErrorMessage(err)}`, 'debug');
                });
            } catch { /* never break the poll tick */ }
        }
        if (otherKeys.length > 0) {
            const shown = otherKeys.slice(0, 8).join(', ');
            const suffix = otherKeys.length > 8 ? ` (+${otherKeys.length - 8} more)` : '';
            bot._warn?.(
                `bots.json changed ${shown}${suffix} for '${botName}' during ${context}; ` +
                `these were NOT applied live — run 'dexbot reset ${botName}' for grid geometry ` +
                `or restart for market/account identity.`
            );
        }
        if (liveChanges.length === 0 && otherKeys.length === 0) {
            bot._log?.(
                `Detected bots.json bookkeeping change for '${botName}' during ${context}; no tradable setting changed.`,
                'debug'
            );
        }
        return { applied: liveChanges.length > 0, liveChanges: liveChanges.map((c) => c.key), otherKeys, fingerprint };
    } catch (err) {
        try {
            bot?._warn?.(`Bot-config live check failed during ${context}: ${getErrorMessage(err)}`);
        } catch { /* logging must never break the tick */ }
        return { skipped: true, reason: 'error', error: getErrorMessage(err) };
    }
}

function countLiveGridOrders(manager: OrderManagerLike, type: unknown) {
    if (!manager) return 0;
    const active = manager.getOrdersByTypeAndState?.(type as OrderType | null | undefined, ORDER_STATES.ACTIVE) || [];
    const partial = manager.getOrdersByTypeAndState?.(type as OrderType | null | undefined, ORDER_STATES.PARTIAL) || [];
    // Slot-N gated: fork-kept shelf/manual orders (non-slot-N ids, e.g.
    // deep-*) sit outside window accounting — same gate as edge
    // classification and startup cancel candidates (issue #27 follow-up).
    // Without this, a live shelf inflates the live window+edges count and
    // masks a real window/edge shortfall, so targeted sync never fires.
    // No-op on grids that only mint slot-N ids.
    return active.concat(partial).filter((o) => o?.orderId && parseSlotIndex(o?.id) !== null).length;
}

function getTargetCoreOrders(config: JsonObj, side: unknown) {
    const configured = Number((config?.coreOrders as JsonObj | undefined)?.[side as string]);
    // Edge ladder rests live on-chain: countLiveGridOrders sees window +
    // edge orders, so the shortfall target must include edge orders too —
    // otherwise live edge orders mask window shortfalls and a filled/cancelled
    // edge order never triggers targeted reconciliation.
    const edgeCount = resolveEdgeCount(config, side);
    return Math.max(0, Number.isFinite(configured) ? configured : 1) + edgeCount;
}

/**
 * Count live on-chain edge orders for one side (issue #27 follow-up).
 *
 * The window shortfall check above compares live window+edges against
 * window+edges, so a pre-existing window surplus masks an edge deficit
 * (e.g. target 6+2=8 vs 12 live after edgeOrders 0→2: no shortfall, no
 * sync, zero edge placements). Edge orders get their own independent reason
 * below — the mirror of the masking case getTargetCoreOrders handles.
 *
 * Classification reuses the single source of truth (edgeOrderIdSet +
 * resolveLiveEdgeAnchorPrice, same anchor the placement pickers use)
 * over the full master grid, intersected with live ACTIVE/PARTIAL orderIds
 * (same live definition as countLiveGridOrders). The edge pick excludes the
 * window (liveWindowIdSet — the same exclusion every placement picker
 * applies): window + edge are additive in targets/fees/hold-back, but
 * without the exclusion a window that reaches the grid edge (keep-low
 * window = bottom slots = floor edge) makes the edge pick land on window
 * members and the count reads N/N with zero dedicated edge orders, so the
 * deficit never fires (issue #27 follow-up).
 * @param {unknown} manager - OrderManager
 * @param {unknown} config - Bot configuration (edge count source)
 * @param {unknown} type - ORDER_TYPES.BUY or ORDER_TYPES.SELL
 * @returns {number|null} Live edge count, or null when unclassifiable
 */
function countLiveEdgeOrders(manager: OrderManagerLike, config: JsonObj, type: unknown): number | null {
    try {
        const side = type === ORDER_TYPES.SELL ? 'sell' : 'buy';
        const required = resolveEdgeCount(config, side);
        if (!(required > 0)) return 0;
        if (!manager) return null;
        // Full master grid only: classifying from live-only indexed lookups
        // would pick the "edge" of the live subset, not the grid edge, and
        // mis-fire on stripped test doubles. Fail closed (null) without it.
        if (!manager.orders || typeof manager.orders.values !== 'function') return null;
        const allSlots: ManagedOrder[] = Array.from(manager.orders.values());
        if (allSlots.length === 0) return null;
        const anchor = resolveLiveEdgeAnchorPrice(manager, side);
        // Fail open on unknown window geometry (null): without a boundary the
        // pickers cannot place edge orders either, so keep the previous
        // (exclusion-free) classification instead of guessing.
        const windowIds = liveWindowIdSet(manager, type);
        const edgeIds = edgeOrderIdSet(allSlots, config, type, anchor, windowIds);
        if (!edgeIds || edgeIds.size === 0) return 0;
        const liveIds = new Set<string>();
        if (typeof manager.getOrdersByTypeAndState === 'function') {
            for (const state of [ORDER_STATES.ACTIVE, ORDER_STATES.PARTIAL]) {
                for (const o of manager.getOrdersByTypeAndState(type as OrderType | null | undefined, state) || []) {
                    if (o?.id != null && o?.orderId) liveIds.add(String(o.id));
                }
            }
        } else {
            for (const s of allSlots) {
                if (s?.id != null && s?.orderId) liveIds.add(String(s.id));
            }
        }
        let live = 0;
        for (const id of edgeIds) {
            if (liveIds.has(String(id))) live++;
        }
        return live;
    } catch { return null; }
}

function _hasBudgetForSide(manager: OrderManagerLike, config: JsonObj, side: unknown) {
    try {
        const funds = manager?.getChainFundsSnapshot?.();
        if (!funds) return true;
        const allocated = side === 'buy' ? (funds.allocatedBuy || 0) : (funds.allocatedSell || 0);
        if (allocated <= 0) return false;
        const totalTarget = getCoreOrdersTotal(config);
        const budget = getSideBudget(side, funds, config, totalTarget);
        return budget > 0;
    } catch { return true; }
}

/**
 * Mirror a spread-check stall into the flags the targeted-sync gate reads.
 *
 * ANY stall — fund, batch, or structural — arms the refresh. When the
 * correction cannot act on the local snapshot, that snapshot may simply be
 * stale relative to the chain: a missed fill leaves an ACTIVE slot occupying
 * the window edge, so `isSlotAvailable` hides every tightening slot and the
 * check reports 'no-candidates' even though real geometry exists. A refresh is
 * the only way to tell a genuinely structural stall from a stale one, so we
 * sync rather than wait for the out-of-spread staleness watchdog to re-center.
 * The stall cause is kept alongside the flag so the log states the truth.
 * Exported for tests.
 * @param {BotLike} bot
 * @param {SpreadCorrectionStall|null|undefined} stall
 */
export function mirrorSpreadStall(bot: BotLike, stall: SpreadCorrectionStall | null | undefined) {
    bot._spreadCorrectionStall = stall ?? null;
    bot._spreadStallArmed = stall != null;
}

function getTargetedSyncReason(bot: BotLike) {
    if (!bot.manager || bot.config?.dryRun) return null;

    const targetBuy = getTargetCoreOrders(bot.config, 'buy');
    const targetSell = getTargetCoreOrders(bot.config, 'sell');
    const liveBuy = countLiveGridOrders(bot.manager, ORDER_TYPES.BUY);
    const liveSell = countLiveGridOrders(bot.manager, ORDER_TYPES.SELL);
    const shortfalls: string[] = [];

    if (liveBuy < targetBuy) {
        if (_hasBudgetForSide(bot.manager, bot.config, 'buy')) {
            shortfalls.push(`buy ${liveBuy}/${targetBuy}`);
        }
    }
    if (liveSell < targetSell) {
        if (_hasBudgetForSide(bot.manager, bot.config, 'sell')) {
            shortfalls.push(`sell ${liveSell}/${targetSell}`);
        }
    }

    // Edge deficit is independent of window surplus: a bot carrying extra
    // rail/stranded orders can sit above target while its edge order is
    // empty (live-applied edgeOrders 0→N, filled/cancelled edge order).
    // Without this, placement waits for fills or the 4h fetch (issue #27).
    for (const [type, side] of [[ORDER_TYPES.BUY, 'buy'], [ORDER_TYPES.SELL, 'sell']] as const) {
        const required = resolveEdgeCount(bot.config, side);
        if (!(required > 0)) continue;
        const liveEdges = countLiveEdgeOrders(bot.manager, bot.config, type);
        // countLiveEdgeOrders returns null when it cannot read the full master
        // grid. Treating that as "no shortfall" is fail-OPEN: the one case the
        // edge check exists for (an otherwise full window with a missing edge
        // order) would never trigger a reconcile. Unknown => ask for the
        // reconcile (bounded by its cooldown), never silently skip.
        if ((liveEdges === null || liveEdges < required) && _hasBudgetForSide(bot.manager, bot.config, side)) {
            shortfalls.push(liveEdges === null
                ? `${side} edges unknown/${required}`
                : `${side} edges ${liveEdges}/${required}`);
        }
    }

    const drift = bot.manager.checkFundDriftAfterFills?.();
    if (drift && drift.isValid === false) {
        return { reason: `fund drift: ${drift.reason}`, targetBuy, targetSell, liveBuy, liveSell, drift };
    }

    // Spread correction placed no effective order for ANY cause. The local
    // snapshot the check reasoned over may be stale relative to the chain —
    // balances/holds can be a stale read (the grid does not lose funds, it
    // holds them in resting/virtual slots), and a missed fill can leave an
    // ACTIVE slot occupying the window edge so no tightening slot appears to
    // exist ('no-candidates'). Only a chain sync can tell a genuinely
    // structural stall from a stale one, so arm the refresh for every cause
    // instead of waiting up to SPREAD_STALE_ESCALATE_MS for the watchdog.
    // Never recycle resting inventory.
    if (bot._spreadStallArmed === true) {
        const cause = bot._spreadCorrectionStall || 'funds-exhausted';
        return { reason: `spread correction stalled (${cause})`, targetBuy, targetSell, liveBuy, liveSell, drift };
    }

    if (shortfalls.length > 0) {
        return { reason: `active order shortfall: ${shortfalls.join(', ')}`, targetBuy, targetSell, liveBuy, liveSell, drift };
    }

    return null;
}

async function maybeRunTargetedDriftReconciliation(bot: BotLike, context: string) {
    const trigger = getTargetedSyncReason(bot);
    if (!trigger) {
        // CONSECUTIVE means consecutive: a tick that never evaluates the gate
        // must clear the counter. Without this reset a counter parked at
        // GRID_BLOCKED_ESCALATE_CYCLES survives an arbitrarily long
        // trigger-less stretch, and the first unreadable cycle afterwards fires
        // a structural resync instead of waiting the full window.
        // (docs/FILL_PIPELINE.md B1; pinned by test_targeted_drift_reconcile.)
        // Guarded: without a manager there is no counter to clear, and the
        // helper would otherwise park a stray field on the bot.
        if (bot.manager) noteGridUpdateBlockers(bot, []);
        return false;
    }

    // UNSETTLED-FILL GATE: a startup-style reconcile derives its window from the
    // master grid. While fills are still queued / draining / in flight / owed a
    // crawl, that master still holds the filled slots as ACTIVE and the boundary
    // has not crawled — the top-up would restore the EXPENSIVE end of the rail
    // (live incident: 8 BUYs at 1282.78 -> 1310.04 re-created from a stale
    // "buy 12/20" shortfall and filled within seconds). Defer to the next tick:
    // the crawl commits in the same fill cycle, after which the same shortfall
    // resolves against the crawled rail. No cooldown stamp, so the retry is
    // immediate once the fills settle.
    const unsettled = hasUnsettledFills(bot);
    const gridBlockers = resolveGridUpdateBlockers(bot);
    // Escalation: only an UNREADABLE pipeline state escalates, and only after
    // GRID_BLOCKED_ESCALATE_CYCLES consecutive attempts. A busy pipeline is
    // normal work; the placement/broadcast watchdogs own their own bounds.
    const blockedGate = noteGridUpdateBlockers(bot, gridBlockers);
    if (blockedGate.escalate) {
        const codes = gridBlockers.map((b) => b.code).join(',');
        bot._log(
            `[GRID-BLOCKED] ${blockedGate.cycles} consecutive blocked cycle(s) with unreadable pipeline state ` +
            `(${codes}); requesting a structural resync`,
            'error'
        );
        fireStructuralResync(
            bot,
            'grid update blocked by unreadable pipeline state',
            { cycles: blockedGate.cycles, codes },
            '[GRID-BLOCKED]'
        );
    }
    if (gridBlockers.length > 0) {
        // Any blocker defers the reconcile: it is a chain-mutating update, and
        // mutating while a fill batch, a broadcast or a placement region is
        // unresolved is what built the stale-master plans this gate exists for.
        const codes = gridBlockers.map((b) => b.code).join(',');
        const reason = unsettled.reason || gridBlockers[0].detail;
        bot._log(
            `[TARGETED-SYNC] Deferring ${context} reconciliation: ${reason} ` +
            `[${codes}] — the rail must absorb the fills before it is topped up`,
            'debug'
        );
        return false;
    }

    const now = Date.now();
    const cooldownMs = Number.isFinite(Number(bot._targetedDriftSyncCooldownMs))
        ? Number(bot._targetedDriftSyncCooldownMs)
        : TIMING.TARGETED_DRIFT_SYNC_COOLDOWN_MS;
    const lastSyncAt = Number(bot._lastTargetedDriftSyncAt || 0);
    if (lastSyncAt > 0 && now - lastSyncAt < cooldownMs) {
        bot._log(
            `[TARGETED-SYNC] Deferring ${context} reconciliation for ${Math.ceil((cooldownMs - (now - lastSyncAt)) / TIMING.MILLISECONDS_PER_SECOND)}s: ${trigger.reason}`,
            'debug'
        );
        return false;
    }

    if (!bot.accountId || typeof chainOrders.readOpenOrders !== 'function') {
        bot._warn(`[TARGETED-SYNC] Cannot reconcile ${context}: missing account id or readOpenOrders`);
        return false;
    }

    bot._log(`[TARGETED-SYNC] Fetching open orders during ${context}: ${trigger.reason}`, 'warn');

    try {
        await bot.manager.fetchAccountTotals?.(bot.accountId);
        const { syncResult, openOrders, aborted } = await bot._syncOpenOrdersAndProcessFills(`targeted ${context} reconciliation`);
        if (aborted) {
            bot._warn(`[TARGETED-SYNC] Chain sync failed during ${context}, skipping reconciliation`);
            return false;
        }

        // The point of a funds-exhausted trigger is the REFRESH itself: it
        // exists to correct a stale balance/reservation read, not to force a
        // reconcile. Clear the flag now so the re-check below (and the next
        // tick's gate) treats "funds appeared after the refresh" as resolved and
        // only reconciles on a still-concrete signal — fund drift or a counted
        // order shortfall. The spread check later this tick re-derives the flag
        // from fresh state, so a genuinely empty balance re-arms it for the next
        // tick (subject to the cooldown below).
        // Clear the companion cause WITH the flag so the two never drift apart
        // (a leftover cause would mislabel the next tick's reason).
        mirrorSpreadStall(bot, null);

        const remaining = getTargetedSyncReason(bot);
        const unmatchedCount = Number(syncResult?.unmatchedChainOrders?.length || 0);
        if (remaining || unmatchedCount > 0) {
            bot._log(
                `[TARGETED-SYNC] Running startup-style reconcile during ${context}: ` +
                `${remaining ? remaining.reason : `${unmatchedCount} unmatched chain order(s)`}`,
                'warn'
            );
            const reconcileResult = await reconcileGridOrders({
                manager: bot.manager,
                config: bot.config,
                account: bot.account,
                privateKey: bot.privateKey,
                chainOrders,
                chainOpenOrders: openOrders,
                options: { pipelineSource: bot },
            });
            await bot._executeBatchIfNeeded(reconcileResult, `targeted ${context} reconcile`);
        }

        // Advance cooldown only after the sync (and optional reconcile) succeeds.
        // Previously this was set before the work, which meant a network blip
        // would lock out the next drift for the full cooldown even though no
        // useful work happened. With post-sync stamping, transient failures
        // retry on the next maintenance tick.
        bot._lastTargetedDriftSyncAt = Date.now();
        await bot.manager.persistGrid?.();
        return true;
    } catch (err) {
        bot._warn(`[TARGETED-SYNC] Failed during ${context}: ${getErrorMessage(err)}`);
        return false;
    }
}

/**
 * Load and fingerprint the bots.json configuration file.
 * Delegates to the canonical launcher/adapter_requirement helper so the
 * fingerprint is semantic (AMA-relevant changes only) and identical to the
 * unlock wrapper watchdog's view of the same file.
 * @returns {unknown} Snapshot with exists flag, fingerprint, active bots list, and adapter requirement
 */
function loadBotsConfigSnapshot() {
    return readAdapterRequirement(PROFILES_BOTS_FILE);
}

/**
 * Parse PM2 jlist command output to extract process names.
 * @param {string} stdout - Raw stdout from pm2 jlist
 * @returns {string[]} Array of process names
 * @throws {Error} If output cannot be parsed
 */
function parsePm2JlistOutput(stdout: string) {
    const output = String(stdout || '').trim();
    if (!output) return [];

    const jsonStart = output.indexOf('[');
    if (jsonStart === -1) {
        throw new Error('pm2 jlist output did not contain JSON');
    }

    const parsed = JSON.parse(output.slice(jsonStart));
    if (!Array.isArray(parsed)) {
        throw new Error('pm2 jlist output was not an array');
    }

    return parsed.map((proc) => String(proc?.name || '')).filter(Boolean);
}

/**
 * Run a PM2 CLI command and return stdout/stderr.
 * @param {string[]} args - PM2 command arguments
 * @returns {Promise<{stdout: string, stderr: string}>} Command output
 * @throws {Error} If the command exits with non-zero code
 */
function runPm2Command(args: string[]): Promise<{ stdout: string; stderr: string }> {
    return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn('pm2', args, {
            stdio: 'pipe',
            shell: Config.PLATFORM === 'win32',
        });

        let stdout = '';
        let stderr = '';

        child.stdout.on('data', (data: Buffer) => {
            stdout += data.toString();
        });

        child.stderr.on('data', (data: Buffer) => {
            stderr += data.toString();
        });

        child.on('close', (code: number) => {
            if (code === 0) {
                resolve({ stdout, stderr });
                return;
            }
            reject(new Error(stderr || stdout || `pm2 exited with code ${code}`));
        });

        child.on('error', reject);
    });
}

/**
 * Get list of running PM2 process names.
 * @returns {Promise<string[]>} Array of process names
 */
async function getPm2ProcessNames() {
    const { stdout } = await runPm2Command(['jlist']);
    return parsePm2JlistOutput(stdout);
}

/**
 * Start the market adapter process under PM2.
 * @returns {Promise<void>}
 */
async function startMarketAdapterPm2() {
    if (!storage.exists(LOGS_DIR)) {
        ensureDir(LOGS_DIR);
    }

    const pm2Args = [
        'start',
        MARKET_ADAPTER_SCRIPT,
    ];
    pm2Args.push(
        '--name',
        MARKET_ADAPTER_APP_NAME,
        '--cwd',
        PATHS.PROJECT_ROOT,
        '--output',
        MARKET_ADAPTER_OUT_FILE,
        '--error',
        MARKET_ADAPTER_ERROR_FILE,
        '--max-memory-restart',
        '150M',
        '--log-date-format',
        'YY-MM-DD HH:mm:ss.SSS',
    );
    await runPm2Command(pm2Args);
}

/**
 * Stop and delete the market adapter process from PM2.
 * @returns {Promise<void>}
 */
async function stopMarketAdapterPm2() {
    await runPm2Command(['delete', MARKET_ADAPTER_APP_NAME]);
}

/**
 * Synchronize market adapter state based on periodic config checks.
 * Starts or stops the market adapter based on whether any active bot uses AMA grid pricing.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {string} [context='periodic'] - Context label for logging
 * @returns {Promise<any>}
 */
async function syncMarketAdapterOnPeriodicConfigCheck(bot: BotLike, context: string = 'periodic') {
    // Test seam: compiled ESM exports cannot be monkey-patched.
    if (typeof bot._syncMarketAdapterHook === 'function') {
        return await bot._syncMarketAdapterHook(context);
    }
    // Single bots.json read shared by the live bot-config check and the
    // adapter drive below (one read per tick, not two). Throwing reads
    // (transient I/O) behave like corrupt: skip everything, keep stored
    // fingerprints, retry next tick.
    let snapshot: JsonObj | null = null;
    try {
        snapshot = (typeof bot._loadBotsConfigSnapshot === 'function'
            ? await bot._loadBotsConfigSnapshot()
            : loadBotsConfigSnapshot()) as JsonObj;
    } catch (err) {
        bot._warn(`Ignoring unreadable bots.json during ${context}; keeping previous market adapter state.`);
        return { skipped: true, reason: 'unreadable-config' };
    }
    // Live bot-config check runs on EVERY path (including wrapper-owned):
    // no adapter driving, best-effort. It live-applies allowlisted keys
    // (BOT_LIVE_CONFIG_KEYS) and hints
    // reset/restart for everything else (Issue #27 follow-up).
    try {
        await checkAndApplyBotConfigChanges(bot, context, snapshot);
    } catch { /* checkAndApply never throws; belt-and-suspenders */ }
    // Centralized ownership: in monolithic mode the unlock wrapper watchdog
    // (shared 1min tick) is the sole market-adapter spawner. A per-bot drive here would
    // re-drive the adapter N times (once per bot) and fight the wrapper over
    // the adapter child, so bots skip the adapter drive entirely and act as
    // pure adapter-output consumers. The live bot-config check above still
    // ran. Wrapper-less modes (the one-shot runner, isolated supervisor,
    // PM2) keep the in-bot fallback below.
    if (!isPm2Runtime() && isWrapperAdapterOwner()) {
        return { skipped: true, reason: 'wrapper-owned' };
    }
    if (bot._marketAdapterWatchdogInFlight) {
        return { skipped: true, reason: 'in-flight' };
    }

    bot._marketAdapterWatchdogInFlight = true;

    try {
        // Corrupt/unreadable bots.json must not move the adapter: previously
        // the parse/read throw aborted the check and left the adapter alone.
        // Keep that behavior by skipping the sync without touching the stored
        // fingerprint, so the next tick re-evaluates once the file is valid.
        if (snapshot.corrupt || snapshot.readError) {
            const reason = snapshot.corrupt ? 'corrupt-config' : 'unreadable-config';
            const detail = snapshot.corrupt ? 'corrupt' : 'unreadable';
            bot._warn(`Ignoring ${detail} bots.json during ${context}; keeping previous market adapter state.`);
            return { skipped: true, reason };
        }
        // ?? (not ||): the semantic fingerprint is legitimately '' when no
        // active AMA bot exists, and '' must compare equal to a stored ''.
        const previousFingerprint = bot._marketAdapterWatchdogFingerprint ?? null;
        const fingerprint = snapshot.fingerprint as string | null;
        const changed = fingerprint !== previousFingerprint;
        bot._marketAdapterWatchdogFingerprint = fingerprint;

        if (changed) {
            bot._log(`Detected bots.json changes during ${context}; re-evaluating market adapter requirements.`);
        }

        if (!isPm2Runtime()) {
            const runtime = getSharedMarketAdapterRuntime({ root: PATHS.PROJECT_ROOT });
            const botId = String(bot.config?.botKey || bot.config?.name || bot.config?.preferredAccount || bot.config?.assetA || 'dexbot');
            const botNeedsMarketAdapter = !!snapshot.exists && runtimeConfigNeedsMarketAdapter(snapshot, bot.config);
            const required = !!snapshot.needsMarketAdapter || botNeedsMarketAdapter;
            const result = await runtime.syncBot(botId, botNeedsMarketAdapter);

            if (!snapshot.exists || !required) {
                if (result?.stopped) {
                    bot._log(`Stopped ${MARKET_ADAPTER_APP_NAME} because no AMA grid bots are active.`, 'info');
                }
                return {
                    changed,
                    required: false,
                    running: !!result?.running,
                    started: false,
                    stopped: !!result?.stopped,
                    mode: 'direct',
                };
            }

            if (result?.started) {
                bot._log(`Started ${MARKET_ADAPTER_APP_NAME} because AMA grid pricing is active.`, 'info');
            }

            return {
                changed,
                required,
                running: !!result?.running,
                started: !!result?.started,
                stopped: false,
                mode: 'direct',
            };
        }

        const getPm2ProcessNamesFn = typeof bot._getPm2ProcessNames === 'function'
            ? bot._getPm2ProcessNames.bind(bot)
            : getPm2ProcessNames;
        const startMarketAdapterFn = typeof bot._startMarketAdapterPm2 === 'function'
            ? bot._startMarketAdapterPm2.bind(bot)
            : startMarketAdapterPm2;
        const stopMarketAdapterFn = typeof bot._stopMarketAdapterPm2 === 'function'
            ? bot._stopMarketAdapterPm2.bind(bot)
            : stopMarketAdapterPm2;

        let processNames: string[] = [];
        let pm2QueryFailed = false;
        try {
            processNames = await getPm2ProcessNamesFn();
        } catch (err) {
            pm2QueryFailed = true;
            bot._warn(`Could not query PM2 for ${MARKET_ADAPTER_APP_NAME}: ${getErrorMessage(err)}. Using a direct PM2 action.`);
        }

        // Cross-reference config-active bots against actually running PM2 processes
        // so we don't start the adapter for configured AMA bots that aren't running.
        const activeBots = (snapshot.activeBots ?? []) as Array<{ name?: unknown }>;
        const runningActiveBots = pm2QueryFailed
            ? activeBots
            : activeBots.filter((b) => processNames.includes(String(b.name)));
        const needsAdapterForRunningBots = runningActiveBots.some(usesAmaGridPrice);

        if (!snapshot.exists || !needsAdapterForRunningBots) {
            const shouldStop = pm2QueryFailed || processNames.includes(MARKET_ADAPTER_APP_NAME);
            if (!shouldStop) {
                return {
                    changed,
                    required: false,
                    running: false,
                    started: false,
                    stopped: false,
                    mode: 'pm2',
                };
            }

            await stopMarketAdapterFn();
            bot._log(`Stopped ${MARKET_ADAPTER_APP_NAME} because no AMA grid bots are running.`, 'info');
            return {
                changed,
                required: false,
                running: false,
                started: false,
                stopped: true,
                mode: 'pm2',
            };
        }

        if (processNames.includes(MARKET_ADAPTER_APP_NAME)) {
            return {
                changed,
                required: true,
                running: true,
                started: false,
                stopped: false,
                mode: 'pm2',
            };
        }

        await startMarketAdapterFn();
        bot._log(`Started ${MARKET_ADAPTER_APP_NAME} because AMA grid pricing is active.`, 'info');

        return {
            changed,
            required: true,
            running: false,
            started: true,
            stopped: false,
            mode: 'pm2',
        };
    } catch (err) {
        bot._warn(`Market adapter watchdog failed during ${context}: ${getErrorMessage(err)}`);
        return {
            changed: false,
            required: false,
            running: false,
            started: false,
            stopped: false,
            error: getErrorMessage(err),
        };
    } finally {
        bot._marketAdapterWatchdogInFlight = false;
    }
}

/**
 * Refresh the dynamic weight distribution from the AMA center snapshot.
 * Applies live dynamic weights if the bot is whitelisted and weights are ready.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {string} [context='runtime'] - Context label for logging
 * @returns {unknown}
 */
function refreshDynamicWeightDistribution(bot: BotLike, context: string = 'runtime') {
    const baseWeights = cloneWeightDistribution(
        bot._baseWeightDistribution,
        bot.config?.weightDistribution || bot.manager?.config?.weightDistribution
    );

    if (!bot.config || !bot.manager || !bot.config.botKey || !baseWeights) {
        return {
            applied: false,
            source: 'static',
            weightDistribution: baseWeights,
        };
    }

    const botKey = bot.config.botKey;
    let nextWeights = baseWeights;
    let source = 'static';
    let snapshot: JsonObj | null = null;

    // Re-read the shared whitelist on every refresh so live flag changes apply
    // without requiring a bot restart.
    resetMarketAdapterWhitelistCache();
    if (isBotDynamicWeightWhitelisted(botKey)) {
        snapshot = loadAmaCenterSnapshot(botKey) as JsonObj | null;
        const dw = snapshot?.dynamicWeights as JsonObj | undefined;
        const liveWeights = cloneWeightDistribution(dw?.effectiveWeights);
        if (dw?.isReady && liveWeights) {
            const snapshotBase = cloneWeightDistribution(dw?.baseWeights);
            const baseChanged = !snapshotBase
                || snapshotBase.sell !== baseWeights.sell
                || snapshotBase.buy !== baseWeights.buy;
            if (baseChanged) {
                bot._log(
                    `Skipping stale dynamic weights (${context}): ` +
                    `snapshot base (sell=${snapshotBase?.sell}, buy=${snapshotBase?.buy}) ` +
                    `!= config (sell=${baseWeights.sell}, buy=${baseWeights.buy})`,
                    'warn'
                );
            } else {
                nextWeights = liveWeights;
                source = 'dynamic';
            }
        }
    }

    bot.config.weightDistribution = { ...nextWeights };
    if (bot.manager?.config) {
        bot.manager.config.weightDistribution = { ...nextWeights };
    }

    if (source === 'dynamic') {
        bot._log(
            `Applied live dynamic weights (${context}): sell=${nextWeights.sell} buy=${nextWeights.buy}`,
            'info'
        );
    }

    return {
        applied: source === 'dynamic',
        source,
        weightDistribution: nextWeights,
        snapshotUpdatedAt: snapshot?.updatedAt || null,
    };
}

/**
 * Read and parse a trigger file's metadata payload.
 * Determines whether the trigger originated from the market adapter or was manual.
 * @param {string} triggerFile - Path to the trigger file
 * @returns {unknown} Parsed trigger metadata
 */
function readTriggerMetadata(triggerFile: string) {
    const manualTriggerMetadata = (payload: JsonObj | null = null) => ({
        ...buildGridResyncMetadata('manual_grid_resync'),
        payload,
    });

    const marketAdapterTriggerMetadata = (payload: JsonObj) => {
        const reason = String(payload?.reason || '').trim();
        return {
            ...buildGridResyncMetadata(reason || 'market_adapter_grid_resync'),
            payload,
        };
    };

    try {
        const raw = storage.readFile(triggerFile).trim();
        if (!raw) {
            // An empty trigger is the legacy/manual CLI reset signal.
            return manualTriggerMetadata();
        }

        const payload = JSON.parse(raw);
        const source = String(payload?.source || '').trim();
        if (source === MARKET_ADAPTER_TRIGGER_SOURCE) return marketAdapterTriggerMetadata(payload);
        // ONLY the CLI's clean-slate source gets special handling: hand-written
        // or foreign sources keep the legacy/manual interpretation, so a stray
        // `rms_structural_grid_resync` payload cannot silently skip the AMA
        // center refresh or clear the guards.
        if (source === MANUAL_GRID_FULL_RESET_SOURCE) {
            return { ...buildGridResyncMetadata(source), payload };
        }
        return manualTriggerMetadata(payload);
    } catch (_) {
        return manualTriggerMetadata();
    }
}

/**
 * Build grid resync metadata from a reason string.
 * Maps known reason strings to structured metadata with refresh flags.
 * @param {string} reason - Resync reason identifier (e.g. 'manual_grid_resync', 'rms_structural_grid_resync')
 * @returns {unknown}
 */
function buildGridResyncMetadata(reason: string) {
    const resetSource = String(reason || '').trim() || 'dexbot_grid_resync';
    const defaults = {
        shouldRefreshCenterPrice: false,
        centerRefreshContext: 'grid resync',
        centerRefreshLabel: 'grid resync',
    };
    const marketAdapterUnknown = resetSource === 'market_adapter_grid_resync'
        ? {
            centerRefreshContext: 'market adapter grid resync',
            centerRefreshLabel: 'market adapter grid reset',
        }
        : null;
    return {
        ...defaults,
        ...marketAdapterUnknown,
        ...((GRID_RESYNC_REASONS as Record<string, unknown>)[resetSource] || {}),
        resetSource,
    };
}

/**
 * Build grid resync options from a reason string or metadata object.
 * @param {string|any} reasonOrMetadata - Reason string or metadata object
 * @returns {unknown}
 */
function buildGridResyncOptions(reasonOrMetadata: unknown): {
    refreshCenterPrice?: boolean;
    centerRefreshContext?: string;
    centerRefreshLabel?: string;
    resetSource?: string;
    clearLastFillGuards?: boolean;
    recenterOnLiveMarket?: boolean;
} {
    const metadata = (typeof reasonOrMetadata === 'string'
        ? buildGridResyncMetadata(reasonOrMetadata)
        : reasonOrMetadata) as JsonObj | null | undefined;
    return {
        refreshCenterPrice: !!metadata?.shouldRefreshCenterPrice,
        centerRefreshContext: metadata?.centerRefreshContext as string | undefined,
        centerRefreshLabel: metadata?.centerRefreshLabel as string | undefined,
        resetSource: metadata?.resetSource as string | undefined,
        clearLastFillGuards: metadata?.clearLastFillGuards === true,
        recenterOnLiveMarket: metadata?.recenterOnLiveMarket === true,
    };
}

/**
 * Promote the AMA center price to the grid center price in the dynamic grid snapshot.
 * Used during grid resets to align the grid center with the latest AMA calculation.
 * @param {string} botKey - Bot identifier key
 * @returns {boolean} True if promotion succeeded
 */
function promoteAmaCenterSnapshotForGridReset(botKey: string | undefined) {
    if (!botKey) return false;

    // Full grid resets rebuild from the latest AMA center. The active grid
    // baseline is promoted to that value before recalculation, while the raw
    // AMA output remains intact in amaCenterPrice for diagnostics.
    const snapshotPath = path.join(PATHS.ORDERS_DIR, `${botKey}.dynamicgrid.json`);
    try {
        const result = updateDynamicGridSnapshotSync(snapshotPath, (snapshot: unknown) => {
            const snap = snapshot as JsonObj | null | undefined;
            const amaCenterPrice = Number(snap?.amaCenterPrice);
            if (!Number.isFinite(amaCenterPrice) || amaCenterPrice <= 0) {
                return { ok: false, write: false };
            }

            const currentCenterPrice = Number(snap?.gridCenterPrice ?? snap?.centerPrice);
            if (Number.isFinite(currentCenterPrice) && currentCenterPrice === amaCenterPrice) {
                return { write: false };
            }

            return {
                ...snap,
                gridCenterPrice: amaCenterPrice,
                centerPrice: amaCenterPrice,
                updatedAt: nowIso(),
            };
        });
        return result.ok;
    } catch (_) {
        return false;
    }
}

/**
 * Update the grid reset metadata (last reset timestamp and source) in the dynamic grid snapshot.
 * @param {string} botKey - Bot identifier key
 * @param {Object} [options] - Reset metadata options
 * @param {string} [options.resetAt] - ISO timestamp for the reset (defaults to now)
 * @param {string} [options.resetSource] - Source label for the reset (defaults to 'dexbot_grid_resync')
 * @returns {boolean} True if metadata was written
 */
function updateBotGridResetMetadata(botKey: string | undefined, options: { resetAt?: string; resetSource?: string } = {}) {
    if (!botKey) return false;

    const resetAt = options.resetAt || nowIso();
    const resetSource = options.resetSource || 'dexbot_grid_resync';
    const snapshotPath = path.join(PATHS.ORDERS_DIR, `${botKey}.dynamicgrid.json`);

    try {
        const result = updateDynamicGridSnapshotSync(snapshotPath, (snapshot: unknown) => {
            const snap = snapshot as JsonObj;
            const gridCenterPrice = Number(snap?.gridCenterPrice ?? snap?.centerPrice);
            if (!Number.isFinite(gridCenterPrice) || gridCenterPrice <= 0) {
                return { ok: false, write: false };
            }
            return {
                ...snap,
                gridCenterPrice,
                centerPrice: gridCenterPrice,
                lastGridResetAt: resetAt,
                lastGridResetSource: resetSource,
                updatedAt: resetAt,
            };
        });
        return result.ok && result.written;
    } catch (_) {
        return false;
    }
}

/**
 * Perform a full grid resync: reload config, optionally refresh center price,
 * recalculate the grid, persist, and record reset metadata.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {unknown} [options] - Grid resync options
 * @param {boolean} [options.skipIdle=false] - Skip the idle-cooldown deferral
 * @param {boolean} [options.clearLastFillGuards=false] - Clean-slate manual reset: drop both
 *   guard references (live + persisted) and skip the rebuild's re-arm/fill anchor
 * @returns {Promise<boolean>} True if resync succeeded
 */
function performGridResync(bot: BotLike, options: {
    refreshCenterPrice?: boolean;
    centerRefreshContext?: string;
    centerRefreshLabel?: string;
    resetSource?: string;
    skipIdle?: boolean;
    clearLastFillGuards?: boolean;
    recenterOnLiveMarket?: boolean;
} = {}) {
    const self = bot;
    let success = false;
    const refreshCenterPrice = !!options.refreshCenterPrice;
    const centerRefreshContext = options.centerRefreshContext || (refreshCenterPrice ? 'grid reset recenter' : 'grid resync');
    const centerRefreshLabel = options.centerRefreshLabel || (refreshCenterPrice ? 'grid reset' : 'grid resync');
    const resetSource = options.resetSource || (refreshCenterPrice ? 'manual_grid_resync' : 'dexbot_grid_resync');
    const skipIdle = options.skipIdle === true;
    const clearLastFillGuards = options.clearLastFillGuards === true;
    const idleDelayMs = getMaintenanceIdleDelayMs(self as unknown as MaintenanceCtx);
    if (!skipIdle && idleDelayMs > 0) {
        self._log(
            `[MAINT-IDLE] Deferring grid resync until bot is idle` +
            ` (next check in ${Math.ceil(idleDelayMs / TIMING.MILLISECONDS_PER_SECOND)}s)`,
            'info'
        );
        scheduleDeferredGridResync(self as unknown as MaintenanceCtx, options);
        return Promise.resolve(false);
    }

    self.manager.startBootstrap();
    // Set BEFORE the async work so a fill-driven COW that starts while the
    // resync reloads config/re-derives the centre already sees the rebuild and
    // defers. recalculateGrid adds a second (balanced) level for its own body.
    self.manager.beginStructuralRebuild?.('trigger-file resync');
    self._log('Grid regeneration triggered. Performing full grid resync...');
    return (async () => {
        // A full reset commits only after the rebuild succeeds. Until then keep
        // a rollback closure: a truncated read or an exception must not leave a
        // running bot on the old grid with a permanently cold guard.
        let rollbackGuard: (() => Promise<void>) | null = null;
        try {
            if (clearLastFillGuards) {
                const mgr = self.manager;
                // Prefer the same accountOrders instance the manager persists
                // through; warn instead of silently no-op-ing on a stub.
                const acct = mgr?.accountOrders ?? self.accountOrders;
                if (!acct || typeof acct.clearLastFillGuardRows !== 'function'
                    || typeof acct.restoreLastFillGuardRows !== 'function'
                    || typeof acct.loadLastFillPivot !== 'function'
                    || typeof acct.loadLastMarketFill !== 'function') {
                    self._warn('[FULL-RESET] Guard persistence API unavailable; refusing to clear guard state.');
                    return false;
                }
                const liveFields = [
                    '_lastFilledPrice', '_lastFilledType', '_lastFilledAt', 'lastFillPivotSource',
                    '_lastFilledBuyPrice', '_lastFilledSellPrice',
                    '_lastMarketFillPrice', '_lastMarketFillType', '_lastMarketFillAt',
                ];
                const liveSnapshot: Record<string, unknown> = {};
                for (const key of liveFields) liveSnapshot[key] = (mgr as unknown as Record<string, unknown>)[key];
                // Load-time validated rows, kept in memory only until commit.
                const restoreRows = acct.restoreLastFillGuardRows;
                const persistedPivot = (await acct.loadLastFillPivot?.(true)) ?? null;
                const persistedMarket = (await acct.loadLastMarketFill?.(true)) ?? null;
                // Live-only clear: the shared helper's fire-and-forget deletes
                // are skipped so the disk rows remain our rollback evidence.
                expireLastFillGuardReferences(mgr, 'manual full grid reset', { skipPersistedClear: true });
                rollbackGuard = async () => {
                    for (const key of liveFields) (mgr as unknown as Record<string, unknown>)[key] = liveSnapshot[key];
                    // A failed rebuild may already have published a new genesis.
                    // Restoring a pivot bound to the OLD ladder would be dead on
                    // the next restart (restoreLastFillPivot genesis gate), so
                    // drop that row and keep only the bot-scoped market fill.
                    const newGenesisHash = (mgr as unknown as { _genesis?: { priceLevelsHash?: unknown } })._genesis?.priceLevelsHash;
                    // No new genesis means no generation changed, so keep the
                    // original row; only a KNOWN new hash invalidates it.
                    const pivotRow = typeof newGenesisHash !== 'string'
                        ? persistedPivot
                        : (persistedPivot && typeof persistedPivot === 'object'
                            && (persistedPivot as { genesisHash?: unknown }).genesisHash === newGenesisHash
                            ? persistedPivot
                            : null);
                    await restoreRows.call(acct, pivotRow, persistedMarket);
                    self._log('[FULL-RESET] Guard state rolled back; trigger retained for retry.', 'info');
                    if (pivotRow === null && persistedPivot !== null) {
                        self._warn('[FULL-RESET] Rolled back guard without the persisted pivot: genesis changed during the failed rebuild.');
                    }
                };
                self._log('[FULL-RESET] Live last-fill references cleared; disk rows and watchdog memory clear after a successful rebuild.', 'info');
            }
            try {
                const content = storage.readFile(PROFILES_BOTS_FILE);
                const allBotsConfig = parseJsonWithComments(content).bots || [];
                const myName = self.config.name;
                const updatedBot = allBotsConfig.find((b: { name?: unknown }) => isSameBotName(b.name, myName));

                if (updatedBot) {
                    replaceBotConfigFromEntryPreservingRuntime(self, updatedBot, 'grid resync');
                }
            } catch (e) {
                self._warn(`Failed to reload config during resync (using current settings): ${getErrorMessage(e)}`);
            }

            if (refreshCenterPrice) {
                if (promoteAmaCenterSnapshotForGridReset(self.config?.botKey)) {
                    self._log(`Refreshed AMA center snapshot for ${centerRefreshLabel}.`, 'info');
                    refreshDynamicWeightDistribution(self, centerRefreshContext);
                } else {
                    self._warn(`${centerRefreshLabel} requested but AMA center snapshot could not be refreshed.`);
                }
            } else {
                // Config was reloaded above but center price didn't change — still need
                // fresh weights so cancelDustOrders uses live distribution (Issue M).
                refreshDynamicWeightDistribution(self, 'grid resync');
            }

            // Truncated-read guard: recalculateGrid's readOpenOrdersFn drives
            // syncFromOpenOrders absence decisions (pass-1 phantom cleanup).
            // A partial get_full_accounts window must abort the resync instead
            // of virtualizing live ACTIVE slots; the trigger file is retained
            // so the resync retries on a clean read.
            let resyncReadAmbiguous = false;
            const readOpenOrdersForResync = (label: string) => readOpenOrdersGuarded(chainOrders, self.accountId, {
                log: (message: string, level?: string) => self._log(message, level),
                label,
                detail: 'trigger-file resync',
            });
            // Empty-read confirm guard: an EMPTY read during a trigger reset is
            // only accepted after one confirming re-read. A single 0-order
            // snapshot from a lagging/partial node must never wipe a live grid
            // and rebuild over existing orders (phantom reset — duplicated
            // price levels and mis-tracked orders). A contradicted re-read
            // (non-empty) feeds the fresh snapshot to the resync so the rebuild
            // reconciles against the real chain state instead of overwriting it.
            const readFn = async () => {
                const orders = await readOpenOrdersForResync('GRID-RESYNC');
                if (orders === null) {
                    resyncReadAmbiguous = true;
                    return orders;
                }
                if (orders.length > 0) return orders;
                await sleep(TIMING.SYNC_EMPTY_READ_CONFIRM_DELAY_MS);
                const confirmed = await readOpenOrdersForResync('GRID-RESYNC-CONFIRM');
                if (confirmed === null) {
                    resyncReadAmbiguous = true;
                    // MUST return null: an ambiguous confirm must abort
                    // recalculateGrid BEFORE it syncs/rebuilds over an empty
                    // snapshot (phantom reset). The post-rebuild flag check
                    // alone was too late once a new generation existed.
                    return null;
                }
                if (confirmed.length > 0) {
                    self._log(
                        `[GRID-RESYNC] Empty open-order read contradicted by confirm re-read ` +
                        `(${confirmed.length} order(s) present) — using fresh non-empty snapshot`,
                        'warn'
                    );
                    return confirmed;
                }
                self._log('[GRID-RESYNC] Empty open-order read confirmed by re-read — accepting empty account', 'info');
                return orders;
            };
            await recalculateGrid(self.manager, {
                readOpenOrdersFn: readFn,
                chainOrders,
                account: self.account,
                privateKey: self.privateKey,
                config: self.config,
                clearLastFillGuards,
                recenterOnLiveMarket: options.recenterOnLiveMarket === true
                    || resetSource === MANUAL_GRID_FULL_RESET_SOURCE,
            });

            if (resyncReadAmbiguous) {
                if (rollbackGuard) {
                    try { await rollbackGuard(); } catch (err) {
                        self._warn(`[FULL-RESET] Failed to roll back guard state: ${getErrorMessage(err)}`);
                    }
                    rollbackGuard = null;
                }
                self._warn('[GRID-RESYNC] Aborted trigger-file resync: open-order read ambiguous (truncated); retaining trigger file for retry.');
                return false;
            }

            if (clearLastFillGuards && rollbackGuard) {
                const acct = self.manager?.accountOrders ?? self.accountOrders;
                if (!acct || typeof acct.clearLastFillGuardRows !== 'function') {
                    self._warn('[FULL-RESET] Guard persistence API unavailable at commit; retaining trigger file for retry.');
                    try { await rollbackGuard(); } catch (err) {
                        self._warn(`[FULL-RESET] Failed to roll back guard state: ${getErrorMessage(err)}`);
                    }
                    rollbackGuard = null;
                    return false;
                }
                try {
                    // One locked reload+write for BOTH rows — no half-cleared pair.
                    await acct.clearLastFillGuardRows();
                } catch (err) {
                    self._warn(`[FULL-RESET] Failed to clear persisted guard rows: ${getErrorMessage(err)}; retaining trigger file for retry.`);
                    try { await rollbackGuard(); } catch (rollbackErr) {
                        self._warn(`[FULL-RESET] Failed to roll back guard state: ${getErrorMessage(rollbackErr)}`);
                    }
                    rollbackGuard = null;
                    return false;
                }
                // Only now, after the rebuild is known good, clear the whole
                // watchdog family through the shared helper (no half-armed stall).
                clearSpreadWatchdogMemory(self);
                self._log('[FULL-RESET] Cleared persisted guard rows and spread watchdog memory.', 'info');
            }

            await self.manager._fundLock.acquire(async () => {
                self.manager.funds.btsFeesOwed = 0;
            });
            try {
                await self.manager.persistGrid();
            } catch (err) {
                // The guard rows are already erased but the new grid has NOT
                // been durably written. Keep the rollback alive until this
                // point, restore the guards and retain the trigger for retry:
                // committing half a reset would leave a cold guard on the old
                // grid with no way to recover it.
                self._warn(`[FULL-RESET] Failed to persist grid after clearing guards: ${getErrorMessage(err)}; retaining trigger file for retry.`);
                if (rollbackGuard) {
                    try { await rollbackGuard(); } catch (rollbackErr) {
                        self._warn(`[FULL-RESET] Failed to roll back guard state: ${getErrorMessage(rollbackErr)}`);
                    }
                    rollbackGuard = null;
                }
                return false;
            }
            // Grid persisted: the rollback evidence is no longer needed.
            rollbackGuard = null;
            success = true;
            if (updateBotGridResetMetadata(self.config?.botKey, {
                resetAt: nowIso(),
                resetSource,
            })) {
                self._log('Recorded grid reset metadata for dynamic grid state.', 'info');
            }

            // A failed unlink is benign: the reset is idempotent, so a leftover
            // trigger simply re-runs it next boot. Both the grid and the guard
            // clear are already committed here — do NOT roll those back over a
            // cleanup-only failure.
            try {
                safeUnlink(self.triggerFile);
                self._log('Removed trigger file.');
            } catch (err) {
                self._warn(`[FULL-RESET] Failed to remove trigger file; it will be retried next boot: ${getErrorMessage(err)}`);
            }

            // Re-detect and cancel dust immediately after full resync.
            if (!self._shuttingDown) {
                try {
                    const resyncHealth = await self.manager.checkGridHealth();
                    await cancelDustOrders(self, {
                        buy: resyncHealth.buyDustOrders as ManagedOrder[] | undefined,
                        sell: resyncHealth.sellDustOrders as ManagedOrder[] | undefined,
                    });
                } catch (_dustErr) {
                    self._warn(`[DUST] Post-resync dust cancel failed: ${getErrorMessage(_dustErr)}`);
                }
            }

            // Clear unmatched chain orders after a successful rebuild.
            // The recalculateGrid call above runs syncFromOpenOrders which
            // sets _lastUnmatchedChainOrders from the chain perspective.
            // Forcing a clean slate here ensures the COW guard does not
            // hold stale unmatched entries from before the resync.
            if (self.manager) {
                self.manager._lastUnmatchedChainOrders = [];
                self.manager._lastUnmatchedChainOrdersAt = 0;
            }
        } catch (err) {
            if (rollbackGuard) {
                try { await rollbackGuard(); } catch (rollbackErr) {
                    self._warn(`[FULL-RESET] Failed to roll back guard state: ${getErrorMessage(rollbackErr)}`);
                }
                rollbackGuard = null;
            }
            self._log(`Error during triggered resync: ${getErrorMessage(err)}`, 'error');
        } finally {
            self.manager.finishBootstrap();
            self.manager.endStructuralRebuild?.();
        }

        return success;
    })();
}

/**
 * Handle a pending trigger file detected at startup or during runtime.
 * Processes the trigger and performs a grid resync if the trigger file exists.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @returns {Promise<boolean>} True if reset was handled successfully
 */
async function handlePendingTriggerReset(bot: BotLike) {
    if (!storage.exists(bot.triggerFile)) {
        return false;
    }

    bot._log('Pending trigger file detected. Processing reset before startup...');
    const triggerInfo = readTriggerMetadata(bot.triggerFile);

    let resetSucceeded = false;
    // skipIdle: a pending trigger is an explicit reset command that must run
    // before the startup sequence. The idle gate can block it indefinitely
    // when the fill queue never drains, which would silently drop the reset.
    await bot.manager._fillProcessingLock.acquire(async () => {
        resetSucceeded = await performGridResync(bot, { ...buildGridResyncOptions(triggerInfo), skipIdle: true });
    });

    if (!resetSucceeded) {
        bot._warn('Pending trigger reset failed. Continuing with normal startup path.');
    }

    return resetSucceeded;
}

/**
 * Set up a file watcher on the profiles directory to detect trigger file creation.
 * When a trigger file appears, debounces and processes the grid resync.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @returns {Promise<void>}
 */
async function setupTriggerFileDetection(bot: BotLike) {
    if (bot._triggerWatcher && typeof bot._triggerWatcher.close === 'function') {
        bot._triggerWatcher.close();
        bot._triggerWatcher = null;
    }

    if (bot._triggerDebounceTimer) {
        clearTimeout(bot._triggerDebounceTimer);
        bot._triggerDebounceTimer = null;
    }

    try {
        bot._triggerWatcher = fs.watch(PROFILES_DIR, (eventType: string, filename: string | null) => {
            try {
                if (bot._shuttingDown) return;

                if (filename === path.basename(bot.triggerFile)) {
                    if ((eventType === 'rename' || eventType === 'change') && storage.exists(bot.triggerFile)) {
                        if (bot._triggerDebounceTimer) clearTimeout(bot._triggerDebounceTimer);
                        bot._triggerDebounceTimer = setTimeout(() => {
                            bot._triggerDebounceTimer = null;
                            // Re-check shutdown: the fs.watch callback checked
                            // _shuttingDown at debounce-schedule time, but the
                            // 200ms delay can outlive the start of shutdown.
                            // Acquiring the fill lock with a torn-down manager
                            // would be a no-op-or-error at best and a use-after-
                            // free at worst.
                            if (bot._shuttingDown || !bot.manager?._fillProcessingLock) return;
                            const triggerInfo = readTriggerMetadata(bot.triggerFile);
                            bot.manager._fillProcessingLock.acquire(async () => {
                                if (bot._shuttingDown) return;
                                // skipIdle: a trigger file is an explicit reset command.
                                // Deferring it behind the idle cooldown can loop forever
                                // when grid activity is continuous (fills arriving during
                                // placement batches refresh the settle window); the fill
                                // lock below already serializes the reset with in-flight
                                // batches.
                                const ok = await performGridResync(bot, { ...buildGridResyncOptions(triggerInfo), skipIdle: true });
                                if (!ok) {
                                    bot._warn('Runtime trigger reset failed; retaining existing grid state.');
                                }
                            }).catch((err: unknown) => {
                                bot._warn(`Trigger reset lock error: ${getErrorMessage(err)}`);
                                bot.manager._recoveryState = { ...bot.manager._recoveryState, lastFailureAt: Date.now() };
                            });
                        }, 200);
                    }
                }
            } catch (err) {
                bot._warn(`fs.watch handler error: ${err && getErrorMessage(err) ? getErrorMessage(err) : err}`);
            }
        });
    } catch (err) {
        bot._warn(`Failed to setup file watcher: ${getErrorMessage(err)}`);
    }
}

/**
 * Perform periodic grid health checks (divergence, spread condition, dust detection).
 * Called as part of the periodic blockchain fetch interval.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @returns {Promise<void>}
 */
async function performPeriodicGridChecks(bot: BotLike) {
    if (typeof bot._runGridMaintenance === 'function') {
        await bot._runGridMaintenance('periodic');
    } else {
        await runGridMaintenance(bot, 'periodic');
    }
    logDeferredHoldSummary(bot);
}

/**
 * Summarize deliberate deferred holds once per count change. The per-order
 * sync logs report each hold when it first appears; this surfaces the running
 * total (funds stay locked until an operator clears them) without re-logging
 * the same count every tick.
 *
 * The detail line names WHY each hold is held and how far it sits from the
 * grid, because "held" alone is ambiguous between deliberate deferral and a
 * stuck bot. A slow re-warn (rate-limited) additionally distinguishes a hold
 * that is still being actioned from one that has been static for a long time.
 *
 * @param {import('./dexbot_class.js').DEXBot} bot
 */
function logDeferredHoldSummary(bot: BotLike) {
    const unmatched = Array.isArray(bot.manager?._lastUnmatchedChainOrders)
        ? bot.manager._lastUnmatchedChainOrders
        : [];
    const heldOrders = unmatched.filter((u) => isNonBlockingUnmatchedOrder(u));
    const held = heldOrders.length;
    if (held === 0) {
        bot._lastHeldChainOrderSignature = '';
        bot._lastHeldChainOrderWarnAt = 0;
        bot._lastHeldChainOrderSignatureSince = 0;
        bot._strandedHoldSince = new Map();
        return;
    }

    // Per-order age tracking for the stranded subset.
    //
    // The whole-set signature below includes every entry's reason, so an
    // UNRELATED hold flapping in and out (e.g. a per-sync
    // `broadcast-active-deferred`) changes the signature and restarts the age
    // clock every cycle. A genuinely stranded order then never reaches the
    // escalation age -- it is starved forever by churn it has nothing to do
    // with. Verified by simulation: with the whole-set clock, a stranded
    // order plus a 6-hourly flap reported `CLOCK RESET` on every single tick
    // and never accumulated age.
    //
    // So age is tracked per stranded order identity (id@price/size), keyed off
    // when THAT order was first seen stranded. Unrelated churn cannot touch it.
    if (!(bot._strandedHoldSince instanceof Map)) bot._strandedHoldSince = new Map();
    const strandedHoldSince: Map<string, number> = bot._strandedHoldSince;
    const stranded = heldOrders.filter((u) => isStrandedHoldOrder(u));
    const seenKeys = new Set<string>();
    const now = Date.now();
    let oldestStrandedMs = 0;
    for (const u of stranded) {
        const key = `${u?.chainOrderId ?? '?'}@${u?.price ?? '?'}/${u?.size ?? '?'}:${u?.reason ?? '?'}`;
        seenKeys.add(key);
        if (!strandedHoldSince.has(key)) strandedHoldSince.set(key, now);
        oldestStrandedMs = Math.max(oldestStrandedMs, now - Number(strandedHoldSince.get(key)));
    }
    // Drop entries that are no longer stranded, so a slot that clears and is
    // later re-held starts a fresh age rather than inheriting the old one.
    for (const key of Array.from(strandedHoldSince.keys())) {
        if (!seenKeys.has(key)) strandedHoldSince.delete(key);
    }

    const signature = heldOrders
        .map((u) => `${u?.chainOrderId ?? '?'}@${u?.price ?? '?'}/${u?.size ?? '?'}:${u?.reason ?? '?'}`)
        .sort()
        .join(',');

    // A count-only change gate hid same-count churn (one hold clearing while
    // another appeared looked like "no change" and was never logged). The
    // signature covers membership and terms, so any real change re-logs once.
    if (signature !== bot._lastHeldChainOrderSignature) {
        bot._lastHeldChainOrderSignature = signature;
        bot._lastHeldChainOrderWarnAt = Date.now();
        // Restart the whole-set logging clock: the signature changed, so this
        // is a new hold situation and the running total is worth re-logging.
        // NOTE: this clock drives LOGGING ONLY. Escalation below uses the
        // per-order stranded ages, because a signature change caused by
        // unrelated churn must not suppress escalation -- returning early here
        // (as an earlier revision did) meant any flapping hold skipped the
        // escalation call entirely, so a genuinely stranded order never
        // escalated at all.
        bot._lastHeldChainOrderSignatureSince = Date.now();
        bot._log?.(
            `[HOLD] ${held} deferred chain order(s) held outside the active pipeline ` +
            `(funds stay locked until cleared): ${describeDeferredHolds(bot, heldOrders)}`,
            'warn'
        );
        // Escalation is NOT gated on an unchanged signature: a stranded order
        // whose age has crossed the threshold must escalate even if an
        // unrelated transient hold is flapping in and out alongside it.
        considerDeferredHoldEscalation(bot, stranded, oldestStrandedMs);
        return;
    }

    // The signature is unchanged.
    if (!(Number(bot._lastHeldChainOrderSignatureSince) > 0)) {
        bot._lastHeldChainOrderSignatureSince = Date.now();
    }
    // Escalate on the STRANDED subset's own age, not the whole held set's.
    considerDeferredHoldEscalation(bot, stranded, oldestStrandedMs);

    // Unchanged set: re-warn slowly so an indefinitely-held order is visibly
    // still held rather than silently indistinguishable from a stalled loop.
    const warnEvery = Number(TIMING.STALE_TOTALS_WARN_RATE_LIMIT_MS) || 60000;
    const sinceWarn = Date.now() - (Number(bot._lastHeldChainOrderWarnAt) || 0);
    if (sinceWarn >= warnEvery) {
        bot._lastHeldChainOrderWarnAt = Date.now();
        // Age from the SIGNATURE-STABLE clock, not `_lastUnmatchedChainOrdersAt`
        // (which refresh on every observing sync and would report "~0m" for a
        // hold that has really been stuck for hours).
        const heldSince = Number(bot._lastHeldChainOrderSignatureSince) || 0;
        const ageMin = heldSince > 0 ? Math.round((Date.now() - heldSince) / 60000) : 0;
        bot._log?.(
            `[HOLD] still holding ${held} deferred chain order(s) for ~${ageMin}m ` +
            `with no change (funds stay locked until cleared): ${describeDeferredHolds(bot, heldOrders)}`,
            'warn'
        );
    }
}

/**
 * Escalate an INDEFINITELY-HELD deferred hold to a structural resync.
 *
 * Out-of-rail orphans hold locked funds and are never auto-cancelled per cycle.
 * That default is correct -- cancelling on ambiguous evidence is irreversible --
 * but it left "held indefinitely" with no exit. A hold that survives unchanged
 * for `DEFERRED_HOLD_ESCALATE_MS` is no longer ambiguous evidence: the grid has
 * had ample opportunity to resolve it and has not.
 *
 * The structural resync is the appropriate exit because the full reset's
 * reconcile is update-first: unmatched chain orders are price-updated onto rail
 * slots (emitting the rail's genesis level, so the reconcile-update guard does
 * not block it) and only true surplus is cancelled. Funds are released without
 * introducing any new cancellation policy.
 *
 * Fire-and-forget; the resync is itself debounced and batch-in-flight aware.
 */
function considerDeferredHoldEscalation(bot: BotLike, strandedOrders: HeldChainOrder[], strandedMs: number) {
    const escalateMs = Number(TIMING?.DEFERRED_HOLD_ESCALATE_MS) > 0
        ? Number(TIMING.DEFERRED_HOLD_ESCALATE_MS)
        : 24 * 60 * 60 * 1000;
    const held = strandedOrders.length;
    if (held === 0) return;
    // Age is supplied by the caller: the oldest STRANDED order's age, measured
    // from when that order was first seen stranded (per-order clock). It is
    // deliberately NOT the whole held-set signature age, which unrelated
    // flapping holds reset every cycle and which would starve escalation.
    const heldMs = Number(strandedMs) || 0;
    if (heldMs < escalateMs) return;

    if (typeof bot?.manager?.requestStructuralGridResync !== 'function') {
        bot?._log?.(
            `[HOLD] ${held} deferred chain order(s) held unchanged for ${Math.round(heldMs / 3600000)}h ` +
            `but requestStructuralGridResync is unavailable; funds stay locked`,
            'error'
        );
        return;
    }

    const cooldownMs = Number(TIMING?.DEFERRED_HOLD_RESYNC_COOLDOWN_MS) > 0
        ? Number(TIMING.DEFERRED_HOLD_RESYNC_COOLDOWN_MS)
        : 6 * 60 * 60 * 1000;
    const now = Date.now();
    const lastAt = Number(bot._lastDeferredHoldResyncAt) || 0;
    if (now - lastAt < cooldownMs) return;
    bot._lastDeferredHoldResyncAt = now;

    const heldHours = Math.round(heldMs / 3600000);
    bot?._log?.(
        `[HOLD] ${held} deferred chain order(s) held unchanged for ~${heldHours}h; ` +
        `requesting structural resync to resolve the hold (reconcile is update-first, ` +
        `so funds are released by price-updating onto rail slots) — ` +
        `${describeDeferredHolds(bot, strandedOrders)}`,
        'error'
    );
    const fired = fireStructuralResync(bot, 'deferred-hold-stale', {
        reason: `${held} deferred chain order(s) held unchanged for ~${heldHours}h`,
        heldCount: held,
        heldMs,
    }, '[HOLD] Structural resync for stale hold failed');
    // The cooldown stamp above is consumed at fire time; if the handler
    // dropped the request outright (skipped, not requeued into a follow-up),
    // un-consume it so the next maintenance cycle retries instead of
    // stranding the holds for the whole cooldown.
    void Promise.resolve(fired as unknown).then((result: any) => {
        if (result?.skipped && !result?.requeued && bot._lastDeferredHoldResyncAt === now) {
            bot._lastDeferredHoldResyncAt = lastAt;
        }
    }).catch(() => { /* fireStructuralResync already logs scheduling failures */ });
}

/**
 * Render the per-order detail for a deferred-hold summary: side, price, size,
 * why it is held, and distance from the nearest grid bound when known.
 *
 * Distance is expressed as a percentage of the bound so the operator can tell
 * a near-miss (a few bps outside, likely a rounding/drift artifact) from a
 * deliberately-placed far order (dip protection after a grid reset).
 */
function describeDeferredHolds(bot: BotLike, heldOrders: HeldChainOrder[]): string {
    const genesis = bot.manager?._genesis;
    const levels: number[] = Array.isArray(genesis?.priceLevels) ? genesis.priceLevels as number[] : [];
    const lower = levels.length > 0 ? Number(levels[0]) : NaN;
    const upper = levels.length > 0 ? Number(levels[levels.length - 1]) : NaN;

    return heldOrders
        .map((u) => {
            const side = u?.type === ORDER_TYPES.SELL ? 'sell' : u?.type === ORDER_TYPES.BUY ? 'buy' : 'unknown';
            const price = Number(u?.price);
            const size = u?.size != null ? u.size : '?';
            const reason = u?.reason || 'unspecified';
            const parts = [`${u?.chainOrderId ?? '?'} ${side} price=${Number.isFinite(price) ? price : '?'} size=${size} reason=${reason}`];
            if (Number.isFinite(price)) {
                if (Number.isFinite(lower) && price < lower) {
                    parts.push(`below-grid by ${(((lower - price) / lower) * 100).toFixed(4)}% (bound ${lower})`);
                } else if (Number.isFinite(upper) && price > upper) {
                    parts.push(`above-grid by ${(((price - upper) / upper) * 100).toFixed(4)}% (bound ${upper})`);
                }
            }
            return parts.join(' ');
        })
        .join(' | ');
}

/**
 * Check if the continuous open-orders sync loop is enabled.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @returns {boolean} True if the sync loop is enabled in TIMING config
 */
function isOpenOrdersSyncLoopEnabled(bot: BotLike) {
    if (bot.config?.timing?.openOrdersSyncLoopEnabled !== undefined) {
        return !!bot.config.timing.openOrdersSyncLoopEnabled;
    }
    return !!TIMING.OPEN_ORDERS_SYNC_LOOP_ENABLED;
}

/**
 * Start the continuous open-orders sync loop.
 * Periodically reads on-chain orders and synchronizes with the grid manager.
 * @param {import('./dexbot_class.js').DEXBot} bot
 */
function startOpenOrdersSyncLoop(bot: BotLike) {
    if (bot._mainLoopPromise) return;

    const hasEnvLoopDelay = hasOpenOrdersSyncLoopMsSet();
    const loopDelayRaw = getOpenOrdersSyncLoopMs();
    const configuredLoopDelayMs = hasEnvLoopDelay && loopDelayRaw !== undefined ? loopDelayRaw : Number(TIMING.RUN_LOOP_DEFAULT_MS);
    const loopDelayMs = Number.isFinite(configuredLoopDelayMs) && configuredLoopDelayMs > 0
        ? configuredLoopDelayMs
        : Number(TIMING.RUN_LOOP_DEFAULT_MS);

    if (hasEnvLoopDelay && loopDelayMs !== configuredLoopDelayMs) {
        bot._warn(`Invalid OPEN_ORDERS_SYNC_LOOP_MS='${Config._OPEN_ORDERS_SYNC_LOOP_MS_RAW}'. Falling back to default ${TIMING.RUN_LOOP_DEFAULT_MS}ms.`);
    }

    bot._mainLoopActive = true;
    bot._log(`Open-orders sync loop started (every ${loopDelayMs}ms, dryRun=${!!bot.config.dryRun})`);

    bot._mainLoopPromise = (async () => {
        while (bot._mainLoopActive && !bot._shuttingDown) {
            try {
                if (bot.manager && bot.accountId && !bot.config.dryRun) {
                    // Skip while a structural recovery reload is in flight:
                    // _recoverFromPersistedGrid runs WITHOUT the fill lock, so
                    // the lock gate alone would let this loop synchronizeWithChain
                    // (and even fire a rebalance broadcast) into a half-rebuilt
                    // grid. Same isolation the fill consumer gets via
                    // _recoverySyncInFlight. Read it through the one owner
                    // (INV-FILL-003): a raw `!counter` treats an unreadable
                    // counter as idle and lets this loop sync into a half-rebuilt
                    // grid. `ok: false` skips this tick; the next loop tick
                    // re-evaluates it.
                    const inFlight = readBotInFlightFlags(bot);
                    if (inFlight.ok &&
                        !inFlight.recoveryInFlight &&
                        !shouldDeferMaintenanceForBroadcast(bot) &&
                        !bot.manager._fillProcessingLock.isLocked() &&
                        bot.manager._fillProcessingLock.getQueueLength() === 0) {
                        await bot.manager._fillProcessingLock.acquire(async () => {
                            // Truncated-read guard: syncing on a partial
                            // get_full_accounts window would virtualize live
                            // ACTIVE slots (pass-1 phantom cleanup) and
                            // re-create them as duplicates. Defer to a clean
                            // read — fill subscription events keep the bot
                            // responsive in the meantime.
                            const chainOpenOrders = (typeof bot._readOpenOrdersHook === 'function')
                                ? await bot._readOpenOrdersHook()
                                : await readOpenOrdersGuarded(chainOrders, bot.accountId, {
                                    log: (message: string, level?: string) => bot._log(message, level),
                                    label: 'OPEN-ORDERS-SYNC',
                                });
                            if (chainOpenOrders !== null) {
                                const syncResult = await bot.manager.synchronizeWithChain(chainOpenOrders, 'readOpenOrders');

                                if (syncResult?.filledOrders && syncResult.filledOrders.length > 0) {
                                    bot._log(`Open-orders sync loop: ${syncResult.filledOrders.length} grid order(s) found filled on-chain. Triggering rebalance.`, 'info');
                                    bot._markGridActivity?.('open-orders sync fill');
                                    const batchResult = await bot._processFillsWithBatching(
                                        syncResult.filledOrders, new Set(), 'open-orders sync fill rebalance', { isReplay: true }
                                    );
                                    if (!batchResult?.aborted) {
                                        await bot.manager.persistGrid();
                                    }
                                }
                            }
                            // Run grid health / dust detection after every sync tick so
                            // partial-only fills that reduced an order below the dust
                            // threshold (but did not trigger the full-fill gate in the
                            // main processFills path) are caught promptly instead of
                            // waiting up to BLOCKCHAIN_FETCH_INTERVAL_MIN.
                            await performPeriodicGridChecks(bot);
                        });
                    }
                }
            } catch (err) {
                bot._warn(`Order manager loop error: ${getErrorMessage(err)}`);
            }

            await sleep(loopDelayMs);
        }
    })().catch((err: unknown) => {
        bot._warn(`Open-orders sync loop failed: ${err && getErrorMessage(err) ? getErrorMessage(err) : err}`);
    }).finally(() => {
        bot._mainLoopPromise = null;
    });
}

/**
 * Stop the continuous open-orders sync loop.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @returns {Promise<void>}
 */
async function stopOpenOrdersSyncLoop(bot: BotLike) {
    bot._mainLoopActive = false;
    if (bot._mainLoopPromise) {
        await bot._mainLoopPromise;
    }
}

/**
 * Set up the periodic blockchain fetch interval.
 * Periodically fetches account totals and syncs open orders from the blockchain.
 * @param {import('./dexbot_class.js').DEXBot} bot
 */
function setupBlockchainFetchInterval(bot: BotLike) {
    let intervalMin = bot.config?.timing?.BLOCKCHAIN_FETCH_INTERVAL_MIN as number;

    // Use the per-instance override if set (e.g., from fund registry shared-account detection)
    if (typeof bot._blockchainFetchIntervalMin === 'number' && Number.isFinite(bot._blockchainFetchIntervalMin) && bot._blockchainFetchIntervalMin > 0) {
        intervalMin = bot._blockchainFetchIntervalMin;
    } else {
        // Same resolver as every other fund path: startup can wire the account
        // directly onto bot.account without a config preferredAccount. Keying
        // off config alone skipped the shared-account poll cadence entirely.
        const wiredAccount = bot.account;
        const account = bot.config?.preferredAccount
            || (typeof wiredAccount === 'string' && wiredAccount ? wiredAccount : undefined);
        if (account) {
            try {
                if (fundRegistry.isSharedAccount(account)) {
                    intervalMin = TIMING.SHARED_ACCOUNT_FETCH_INTERVAL_MIN;
                    bot._blockchainFetchIntervalMin = intervalMin;
                }
            } catch (_err) {
                bot?._warn?.(`Registry unavailable for shared-account interval check: ${getErrorMessage(_err)}`);
            }
        }
    }

    syncMarketAdapterOnPeriodicConfigCheck(bot, 'startup blockchain fetch setup')
        .catch((err: unknown) => {
            bot._warn(`Market adapter watchdog failed during startup blockchain fetch setup: ${getErrorMessage(err)}`);
        });

    if (bot._blockchainFetchInterval !== null && bot._blockchainFetchInterval !== undefined) {
        stopBlockchainFetchInterval(bot);
    }

    if (!Number.isFinite(intervalMin) || intervalMin <= 0) {
        bot._log(`Blockchain fetch interval disabled (value: ${intervalMin}). Periodic blockchain updates will not run.`);
        return;
    }

    if (!bot.manager || typeof bot.manager.fetchAccountTotals !== 'function') {
        bot._warn('Cannot start blockchain fetch interval: manager or fetchAccountTotals method missing');
        return;
    }

    if (!bot.accountId) {
        bot._warn('Cannot start blockchain fetch interval: account ID not available');
        return;
    }

    const intervalMs = intervalMin * 60 * TIMING.MILLISECONDS_PER_SECOND;
    bot._blockchainFetchInterval = setInterval(async () => {
        // Skip if shutdown has begun between the previous tick and now:
        // there is no point acquiring _fillProcessingLock or making
        // chain / daemon calls once we are tearing down. The lock would
        // serialize correctly, but we would still do wasted work
        // (syncMarketAdapter, fetchAccountTotals, readOpenOrders)
        // during shutdown.
        if (bot._shuttingDown) return;
        // 7a: never queue on _fillProcessingLock while a broadcast/placement
        // region is active. The fill consumer pre-defers on the same signal;
        // the timer retries next interval once the region ends.
        if (shouldDeferMaintenanceForBroadcast(bot)) return;
        // Guard against overlapping ticks: if the previous tick is still in
        // flight (slow chain / stall), skip rather than queue a second
        // periodic fetch. The fill lock below would still serialize the
        // work, but the second tick would waste a syncMarketAdapter call
        // and a fetchAccountTotals call while waiting.
        if (bot._blockchainFetchInFlight) return;
        bot._blockchainFetchInFlight++;
        try {
            try {
                await syncMarketAdapterOnPeriodicConfigCheck(bot, 'periodic blockchain fetch');

                await bot.manager._fillProcessingLock.acquire(async () => {
                    if (bot.manager.accountant && typeof bot.manager.accountant.resetRecoveryState === 'function') {
                        bot.manager.accountant.resetRecoveryState();
                    } else {
                        bot.manager._recoveryAttempted = false;
                    }
                    refreshDynamicWeightDistribution(bot, 'periodic blockchain fetch');
                    bot._log(`Fetching blockchain account values (interval: every ${intervalMin}min)`);
                    await bot.manager.fetchAccountTotals(bot.accountId);

                    let chainOpenOrders: unknown[] | null = [];
                    if (!bot.config.dryRun) {
                        try {
                            // Truncated-read guard: a partial get_full_accounts
                            // window would make synchronizeWithChain's pass-1
                            // virtualize live ACTIVE slots that are simply missing
                            // from the window (then re-create them as duplicates).
                            // Defer the sync to a clean read; fills are still
                            // caught by subscription events and the next cycle.
                            chainOpenOrders = ((typeof bot._readOpenOrdersHook === 'function')
                                ? await bot._readOpenOrdersHook()
                                : await readOpenOrdersGuarded(chainOrders, bot.accountId, {
                                    log: (message: string, level?: string) => bot._log(message, level),
                                    label: 'PERIODIC-SYNC',
                                })) as unknown[];
                            if (chainOpenOrders !== null) {
                                const syncResult = await bot.manager.synchronizeWithChain(chainOpenOrders, 'periodicBlockchainFetch');

                                if (syncResult.filledOrders && syncResult.filledOrders.length > 0) {
                                    bot._log(`Periodic sync: ${syncResult.filledOrders.length} grid order(s) found filled on-chain. Triggering rebalance.`, 'info');
                                    bot._markGridActivity?.('periodic sync fill rebalance');
                                    const batchResult = await bot._processFillsWithBatching(
                                        syncResult.filledOrders, new Set(), 'periodic sync fill rebalance', { isReplay: true }
                                    );
                                    if (!batchResult?.aborted) {
                                        await bot.manager.persistGrid();
                                    }
                                }

                                if (syncResult.unmatchedChainOrders && syncResult.unmatchedChainOrders.length > 0) {
                                    const sample = syncResult.unmatchedChainOrders
                                        .slice(0, 3)
                                        .map(formatUnmatchedChainOrder)
                                        .join(' | ');
                                    bot._log(
                                        `Periodic sync: ${syncResult.unmatchedChainOrders.length} chain order(s) not in grid ` +
                                        `(surplus/divergence)${sample ? `: ${sample}` : ''}`,
                                        'warn'
                                    );
                                }
                            }
                        } catch (err) {
                            bot._warn(`Error reading open orders during periodic fetch: ${getErrorMessage(err)}`);
                        }
                    }

                    await performPeriodicGridChecks(bot);
                });
            } catch (err) {
                bot._warn(`Error during periodic blockchain fetch: ${err && getErrorMessage(err) ? getErrorMessage(err) : err}`);
            }
        } finally {
            bot._blockchainFetchInFlight--;
        }
    }, intervalMs);
    if (typeof bot._blockchainFetchInterval.unref === 'function') {
        bot._blockchainFetchInterval.unref();
    }

    bot._log(`Started periodic blockchain fetch interval: every ${intervalMin} minute(s)`);
}

/**
 * Stop the periodic blockchain fetch interval.
 * @param {import('./dexbot_class.js').DEXBot} bot
 */
function stopBlockchainFetchInterval(bot: BotLike) {
    if (bot._blockchainFetchInterval !== null && bot._blockchainFetchInterval !== undefined) {
        clearInterval(bot._blockchainFetchInterval);
        bot._blockchainFetchInterval = null;
        bot._log('Stopped periodic blockchain fetch interval');
    }
}

/**
 * Set up the periodic bots.json poll interval.
 * Runs in ALL modes (including wrapper-owned monolithic): the tick drives
 * syncMarketAdapterOnPeriodicConfigCheck, which always runs the live
 * bot-config check (allowlisted keys applied without restart, Issue #27
 * follow-up) and additionally drives the market adapter only in
 * wrapper-less modes (the one-shot runner, isolated supervisor, PM2).
 * Decoupled from the heavy blockchain fetch interval (default 240min) so
 * config changes are visible within BOTS_CONFIG_POLL_INTERVAL_MS
 * (default 1min, shared with the wrapper watchdog interval).
 * @param {import('./dexbot_class.js').DEXBot} bot
 */
function setupBotsConfigPollInterval(bot: BotLike) {
    // Allow per-bot timing override (e.g. tests or per-bot tuning)
    let intervalMs = bot.config?.timing?.BOTS_CONFIG_POLL_INTERVAL_MS as number;
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
        intervalMs = Number(TIMING.BOTS_CONFIG_POLL_INTERVAL_MS);
    }
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
        bot._log(`Bots-config poll interval disabled (value: ${intervalMs}). Adapter and live bot-config changes will only be seen on blockchain fetch ticks.`);
        return;
    }

    // NOTE: no wrapper-owned early return here on purpose. The adapter drive
    // inside syncMarketAdapterOnPeriodicConfigCheck still skips when the
    // wrapper owns it, but the live bot-config check at the top of that
    // function must run for every bot (otherwise monolithic bots would never
    // pick up bots.json edits until the 240min blockchain fetch tick).

    // Ensure the fingerprint exists before the first interval fires.
    // setupBlockchainFetchInterval already fires syncMarketAdapterOnPeriodicConfigCheck
    // at startup, so this is a fallback for bots that never run the blockchain interval
    // (e.g. dryRun or accountId missing). Gate on === null (never checked):
    // '' is a valid checked steady-state and must not re-trigger the pre-seed.
    if (bot._marketAdapterWatchdogFingerprint === null || bot._marketAdapterWatchdogFingerprint === undefined) {
        syncMarketAdapterOnPeriodicConfigCheck(bot, 'startup bots-config poll setup').catch((err: unknown) => {
            bot._warn(`Bots-config poll setup failed: ${getErrorMessage(err)}`);
        });
    }

    if (bot._botsConfigPollInterval !== null && bot._botsConfigPollInterval !== undefined) {
        stopBotsConfigPollInterval(bot);
    }

    bot._botsConfigPollInterval = setInterval(async () => {
        if (bot._shuttingDown) return;
        // Coalesce with the blockchain-fetch tick: if its tick is already
        // driving the watchdog, skip to avoid double PM2 queries.
        if (bot._marketAdapterWatchdogInFlight) return;
        if (bot._botsConfigPollInFlight) return;
        bot._botsConfigPollInFlight = true;
        try {
            await syncMarketAdapterOnPeriodicConfigCheck(bot, 'bots-config poll');
        } catch (err) {
            bot._warn(`Bots-config poll failed: ${getErrorMessage(err)}`);
        } finally {
            bot._botsConfigPollInFlight = false;
        }
    }, intervalMs);
    if (typeof bot._botsConfigPollInterval.unref === 'function') {
        bot._botsConfigPollInterval.unref();
    }

    bot._log(`Started bots-config poll interval: every ${Math.round(intervalMs / 1000)}s (adapter fingerprint + live bot-config check)`);
}

/**
 * Stop the periodic bots.json fingerprint poll interval.
 * @param {import('./dexbot_class.js').DEXBot} bot
 */
function stopBotsConfigPollInterval(bot: BotLike) {
    if (bot._botsConfigPollInterval !== null && bot._botsConfigPollInterval !== undefined) {
        clearInterval(bot._botsConfigPollInterval);
        bot._botsConfigPollInterval = null;
        bot._log('Stopped bots-config poll interval');
    }
}

/**
 * Release the market adapter runtime for a bot.
 * In PM2 mode this is a no-op; in direct mode it calls the shared runtime's releaseBot.
 * @param {unknown} _bot - Unused; release is keyed by botId.
 * @param {string} botId - Bot identifier
 * @param {string} [context='shutdown'] - Context label for logging
 * @returns {Promise<any>}
 */
async function releaseMarketAdapterRuntime(_bot: unknown, botId: string, context: string = 'shutdown') {
    if (isPm2Runtime()) {
        return { released: false, mode: 'pm2' };
    }

    if (!botId) {
        return { released: false, mode: 'direct', reason: 'missing-bot-id' };
    }

    const runtime = getSharedMarketAdapterRuntime({ root: PATHS.PROJECT_ROOT });
    const result = await runtime.releaseBot(botId);
    return {
        released: true,
        context,
        mode: 'direct',
        ...result,
    };
}

// Dust is detected immediately on fills, and a periodic dust health check
// (setupDustHealthCheckInterval / runDustHealthCheck) catches partials below
// the threshold that were missed after crashes/restarts.

/**
 * Check if an error message indicates that an order does not exist on the blockchain.
 * Delegates to the canonical implementation in order/utils/order.ts (single source
 * of truth shared with the correction/reconcile-cancel paths).
 * @param {string} message - Error message to check
 * @param {string} [orderId] - Optional order ID for context-aware matching
 * @returns {boolean} True if the message indicates a nonexistent order
 */
function isOrderDoesNotExistError(message: unknown, orderId: string) {
    return require('./order/utils/order').isOrderGoneErrorMessage(message, orderId);
}

/**
 * 7a: pre-acquire broadcast deferral for timer-driven lock waiters.
 *
 * The fill consumer already defers before acquiring _fillProcessingLock (see
 * shouldDeferFillForBroadcast in dexbot_fill_runtime); the maintenance timer
 * loops do not. While a long broadcast/placement region holds work on the
 * lock (or holds the broadcasting flag between per-op acquisitions), they
 * queue behind it and can die at the 20s acquisition timeout. These loops
 * are timer-driven, so skipping a tick is safe: the next tick retries once
 * the region ends.
 *
 * Deadlock guard: these loops also run the periodic maintenance that calls
 * _clearStaleBroadcastFlag, so deferring on a genuinely STALE (leaked) flag
 * would prevent the only watchdog that clears it — the flag would never
 * clear and every tick would defer forever. A live region refreshes
 * manager._broadcastingStartedAt on every holder, so its age stays small;
 * a frozen timestamp ages past BROADCAST_STALE_CLEAR_MS and we let the tick
 * through so maintenance can hard-reset the flag.
 * @param {unknown} bot
 * @returns {boolean} true when the caller should skip this tick
 */
function shouldDeferMaintenanceForBroadcast(bot: BotLike): boolean {
    try {
        if (bot?.manager?.isBroadcastingActive?.() !== true) return false;
        const startedAt = Number(bot?.manager?._broadcastingStartedAt) || 0;
        if (!startedAt) return false;
        const staleMs = Number(TIMING?.BROADCAST_STALE_CLEAR_MS) > 0
            ? Number(TIMING.BROADCAST_STALE_CLEAR_MS)
            : 120000;
        return (Date.now() - startedAt) < staleMs;
    } catch {
        return false;
    }
}

/**
 * Observability watchdog for _gridLock hold duration. _gridLock has no
 * acquisition timeout and its callers cannot safely recover from a rejected
 * acquire (grid mutations are not idempotent, and forceRelease would let a new
 * acquirer run alongside the orphaned callback), so an over-long critical
 * section cannot be timed out — it must be bounded at the source. This makes
 * any such section visible: when the live hold crosses
 * TIMING.GRID_LOCK_HOLD_WARN_MS it emits a rate-limited warn. Called from the
 * maintenance tick so holds outside a broadcast region are observed too.
 * @param {unknown} bot
 * @returns {number} Observed hold duration in ms (0 when not held)
 */
function checkGridLockHoldDuration(bot: BotLike): number {
    try {
        const lock = bot?.manager?._gridLock;
        if (!lock || typeof lock.heldForMs !== 'function') return 0;
        const heldMs = Number(lock.heldForMs()) || 0;
        if (heldMs <= 0) return 0;
        const warnMs = Number(TIMING?.GRID_LOCK_HOLD_WARN_MS) > 0
            ? Number(TIMING.GRID_LOCK_HOLD_WARN_MS)
            : 15000;
        if (heldMs >= warnMs) {
            const now = Date.now();
            const rateLimitMs = Number(TIMING?.STALE_TOTALS_WARN_RATE_LIMIT_MS) > 0
                ? Number(TIMING.STALE_TOTALS_WARN_RATE_LIMIT_MS)
                : 60000;
            const lastWarnAt = Number(bot?._gridLockHoldWarnAt) || 0;
            if (now - lastWarnAt >= rateLimitMs) {
                bot._gridLockHoldWarnAt = now;
                bot?._warn?.(
                    `[GRID-LOCK] _gridLock held for ${Math.round(heldMs)}ms (threshold ${warnMs}ms). ` +
                    `A critical section is running long and may starve lock waiters; bound the holder ` +
                    `at the source rather than force-releasing a mutating lock.`
                );
            }
        }
        return heldMs;
    } catch {
        return 0;
    }
}

/**
 * Calculate the remaining idle delay (ms) before grid maintenance can proceed.
 * Waits for fill queue to drain and for recent grid activity to settle.
 * @param {Object} ctx - Bot context with _lastGridActivityAt and _incomingFillQueue
 * @returns {number} Remaining idle delay in ms (0 if bot is idle)
 */
function getMaintenanceIdleDelayMs(ctx: MaintenanceCtx | null | undefined) {
    const settleDelayMs = Number.isFinite(TIMING.BLOCKCHAIN_SETTLE_DELAY_MS)
        ? Math.max(0, TIMING.BLOCKCHAIN_SETTLE_DELAY_MS)
        : TIMING.BLOCKCHAIN_SETTLE_DELAY_MS;
    if (settleDelayMs <= 0) return 0;

    if ((ctx?._incomingFillQueue?.length ?? 0) > 0) return settleDelayMs;

    const lastActivityAt = Number(ctx?._lastGridActivityAt || 0);
    if (!Number.isFinite(lastActivityAt) || lastActivityAt <= 0) return 0;

    return Math.max(0, settleDelayMs - (Date.now() - lastActivityAt));
}

/**
 * Schedule grid maintenance to run after the bot becomes idle.
 * @param {Object} ctx - Bot context
 * @param {string} context - Context label for logging
 * @param {Object} [options] - Maintenance options forwarded to runGridMaintenance
 */
function scheduleMaintenanceAfterIdle(ctx: MaintenanceCtx, context: string, options: JsonObj = {}) {
    if (!ctx || ctx._shuttingDown || !ctx.manager?._fillProcessingLock) return;

    if (ctx._maintenanceIdleTimer) {
        // Coalesce into the pending run instead of dropping this call: merge
        // options (latest wins per key) and adopt the latest context label,
        // so a second caller's options are never silently lost.
        ctx._maintenanceIdlePending = {
            context,
            options: { ...(ctx._maintenanceIdlePending?.options || {}), ...(options || {}) },
        };
        return;
    }

    const delayMs = getMaintenanceIdleDelayMs(ctx);
    if (!(delayMs > 0)) return;

    ctx._maintenanceIdlePending = {
        context,
        options: { ...(options || {}) },
    };

    ctx._maintenanceIdleTimer = setTimeout(() => {
        ctx._maintenanceIdleTimer = null;
        const pending = ctx._maintenanceIdlePending;
        ctx._maintenanceIdlePending = null;
        if (ctx._shuttingDown) return;
        const pendingContext = pending?.context || context;
        const pendingOptions = pending?.options || {};
        ctx._runGridMaintenance?.(pendingContext, pendingOptions)
            ?.catch((err: unknown) => {
                ctx._warn?.(`Deferred ${pendingContext} grid maintenance failed: ${getErrorMessage(err)}`);
                if (ctx.manager) {
                    ctx.manager._recoveryState = { ...ctx.manager._recoveryState, lastFailureAt: Date.now() };
                }
            });
    }, delayMs);
}

/**
 * Schedule a deferred grid resync after idle delay elapses.
 * @param {Object} ctx - Bot context
 * @param {unknown} [options] - Grid resync options
 */
function scheduleDeferredGridResync(ctx: MaintenanceCtx, options: JsonObj = {}) {
    if (
        !ctx ||
        ctx._shuttingDown ||
        !ctx.manager?._fillProcessingLock
    ) {
        return;
    }

    const triggerFileWasPresent = !!(ctx.triggerFile && storage.exists(ctx.triggerFile));

    if (ctx._deferredGridResyncTimer) {
        // Coalesce into the pending run instead of dropping this call: merge
        // options (latest wins per key) so e.g. a manual clean-slate reset
        // cannot degrade into the earlier plain resync, and keep the
        // trigger-file presence sticky across the merged calls.
        ctx._deferredGridResyncPendingOptions = {
            ...(ctx._deferredGridResyncPendingOptions || {}),
            ...(options || {}),
        };
        ctx._deferredGridResyncPendingTrigger = ctx._deferredGridResyncPendingTrigger === true || triggerFileWasPresent;
        return;
    }

    const idleDelayMs = getMaintenanceIdleDelayMs(ctx);
    const settleDelayMs = Number.isFinite(TIMING.BLOCKCHAIN_SETTLE_DELAY_MS)
        ? Math.max(0, TIMING.BLOCKCHAIN_SETTLE_DELAY_MS)
        : TIMING.BLOCKCHAIN_SETTLE_DELAY_MS;
    const delayMs = idleDelayMs + settleDelayMs;
    if (!(delayMs > 0)) return;

    ctx._deferredGridResyncPendingOptions = { ...(options || {}) };
    ctx._deferredGridResyncPendingTrigger = triggerFileWasPresent;

    ctx._deferredGridResyncTimer = setTimeout(() => {
        ctx._deferredGridResyncTimer = null;
        const pendingOptions = ctx._deferredGridResyncPendingOptions || {};
        const pendingTrigger = ctx._deferredGridResyncPendingTrigger === true;
        ctx._deferredGridResyncPendingOptions = null;
        ctx._deferredGridResyncPendingTrigger = false;
        if (ctx._shuttingDown) return;
        if (pendingTrigger && ctx.triggerFile && !storage.exists(ctx.triggerFile as string)) {
            ctx._warn?.(`[MAINT-IDLE] Deferred grid resync cancelled: trigger file already consumed; merged options dropped (${Object.keys(pendingOptions).join(', ') || 'none'})`);
            return;
        }

        ctx.manager?._fillProcessingLock?.acquire?.(async () => {
            const ok = await ctx._performGridResync?.(pendingOptions);
            if (!ok && !ctx._shuttingDown) {
                const curIdleMs = getMaintenanceIdleDelayMs(ctx);
                const reason = curIdleMs > 0
                    ? `idle cooldown (${Math.ceil(curIdleMs / TIMING.MILLISECONDS_PER_SECOND)}s)`
                    : 'grid resync rejected or failed';
                ctx._warn?.(`Deferred trigger reset blocked: ${reason}; retaining existing grid state.`);
            }
        })?.catch((err: unknown) => {
            ctx._warn?.(`Deferred trigger reset lock error: ${getErrorMessage(err)}`);
            if (ctx.manager) {
                ctx.manager._recoveryState = { ...ctx.manager._recoveryState, lastFailureAt: Date.now() };
            }
        });
    }, delayMs);
}

/**
 * Raise/lower the recovery-sync in-flight counter as a pair that also
 * maintains `_recoverySyncInFlightStartedAt`. The leak watchdog keys off the
 * timestamp: incrementing without it makes the watchdog skip the window (or
 * use a stale timestamp and force-clear a live recovery).
 * @param {import('./dexbot_class.js').DEXBot} bot
 */
function raiseRecoveryInFlight(bot: BotLike) {
    bot._recoverySyncInFlight = (bot._recoverySyncInFlight || 0) + 1;
    (bot as unknown as { _recoverySyncInFlightStartedAt?: number })._recoverySyncInFlightStartedAt = Date.now();
}

/** @param {import('./dexbot_class.js').DEXBot} bot */
function lowerRecoveryInFlight(bot: BotLike) {
    bot._recoverySyncInFlight = Math.max(0, (bot._recoverySyncInFlight || 0) - 1);
    if ((bot._recoverySyncInFlight || 0) === 0) {
        (bot as unknown as { _recoverySyncInFlightStartedAt?: number })._recoverySyncInFlightStartedAt = 0;
        drainFillQueueAfterPipelineClear(bot);
    }
}

/**
 * Leak watchdog for the bot-level pipeline counters. A missed decrement parks
 * the fill queue indefinitely; there is no stale-clear equivalent for
 * _batchInFlight / _recoverySyncInFlight. Surface the age every tick, and only
 * force-clear a STALE FINITE counter when nothing actually holds the placement
 * region (a live batch owns it, so resetting there would allow a second
 * concurrent broadcast). A NON-FINITE counter has no coherent live holder — it
 * can never be decremented to zero — so it is cleared at once; so is a non-finite
 * manager `_deferredRebalanceAt` stamp, which makes `readBotInFlightFlags.ok`
 * false without being a counter. Both are the wake the fail-closed gates rely on.
 *
 * Maintenance is idle-gated by a non-empty queue, so the fill retry path calls
 * this too. `wakeDrain: false` there avoids scheduling a second drain: the
 * retry re-consumes immediately after the clear.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {{wakeDrain?: boolean}} [options] - default true; false when the caller re-consumes itself
 */
function checkPipelineInFlightWatchdogs(bot: BotLike, options: { wakeDrain?: boolean } = {}) {
    const wakeDrain = options.wakeDrain !== false;
    const now = Date.now();
    const placementHeld = typeof bot.manager?.isPlacementActive === 'function'
        && bot.manager.isPlacementActive() === true;
    // Keyof-union pairs (not bare strings): a misspelled or swapped
    // counter/stamp fails to compile instead of silently reading undefined.
    const checks: InFlightCounterCheck[] = [
        {
            countKey: '_batchInFlight',
            startedKey: '_batchInFlightStartedAt',
            label: 'batch',
            staleMs: Number(TIMING.BATCH_INFLIGHT_STALE_MS) > 0 ? Number(TIMING.BATCH_INFLIGHT_STALE_MS) : 10 * 60 * 1000,
        },
        {
            countKey: '_recoverySyncInFlight',
            startedKey: '_recoverySyncInFlightStartedAt',
            label: 'recovery sync',
            staleMs: Number(TIMING.RECOVERY_INFLIGHT_STALE_MS) > 0 ? Number(TIMING.RECOVERY_INFLIGHT_STALE_MS) : 10 * 60 * 1000,
        },
    ];
    const botAny = bot as unknown as InFlightFields;
    for (const check of checks) {
        const rawCount = botAny[check.countKey];
        const count = Number(rawCount);
        // `Number(x) || 0` mapped NaN (and other non-numeric garbage) to 0 and
        // skipped it, so a counter unreadable to `readBotInFlightFlags`
        // (ok:false) was NEVER cleared and its fail-closed gates had no wake.
        // No live holder can be represented by a malformed value, so clear it
        // immediately — the placement-region veto applies only to stale FINITE
        // counts, where a genuine batch may still own the region.
        if (rawCount != null && rawCount !== '' && !Number.isFinite(count)) {
            bot._warn?.(
                `[WATCHDOG] Force-clearing malformed ${check.label} counter (${String(rawCount)}); ` +
                `it cannot be decremented to zero and would park the pipeline`
            );
            botAny[check.countKey] = 0;
            botAny[check.startedKey] = 0;
            // Wake the same drain the stale-counter path wakes: a gate that
            // deferred on ok:false must not stay parked after the clear.
            if (wakeDrain) drainFillQueueAfterPipelineClear(bot);
            continue;
        }
        if (!Number.isFinite(count) || count <= 0) continue;
        const startedAt = Number(botAny[check.startedKey]) || 0;
        if (!startedAt) continue;
        const ageMs = now - startedAt;
        if (ageMs < check.staleMs) continue;
        if (placementHeld) {
            bot._warn(
                `[WATCHDOG] ${check.label} counter (${count}) has been in flight for ${Math.round(ageMs / 1000)}s ` +
                `but the placement region is still held by ${bot.manager.placementKind?.() || 'unknown'}; not force-clearing`
            );
            continue;
        }
        bot._warn(
            `[WATCHDOG] Force-clearing leaked ${check.label} counter (${count}) after ${Math.round(ageMs / 1000)}s ` +
            `with no placement holder; the pipeline must not stay parked`
        );
        botAny[check.countKey] = 0;
        botAny[check.startedKey] = 0;
        // Wake the fill consumer: the deferred branch gates on this counter
        // without rescheduling, so a force-clear that does not drain would
        // leave the queue parked until an unrelated event.
        if (wakeDrain) drainFillQueueAfterPipelineClear(bot);
    }
    // `readBotInFlightFlags.ok` also covers the manager-scoped deferred-rebalance
    // stamp (system.ts). It is not a counter, so the stale-age rules above do
    // not apply: a non-finite value is unusable and wedges EVERY ok:false gate
    // with no wake. 0 is the established "none pending" value.
    const mgrAny = bot.manager as unknown as InFlightFields | null | undefined;
    if (mgrAny) {
        const rawDeferred = mgrAny._deferredRebalanceAt;
        const deferred = Number(rawDeferred);
        if (rawDeferred != null && rawDeferred !== '' && !Number.isFinite(deferred)) {
            mgrAny._deferredRebalanceAt = 0;
            bot._warn?.(
                '[WATCHDOG] Force-clearing malformed deferred-rebalance stamp; ' +
                'it cannot be read by the liveness gates'
            );
            if (wakeDrain) drainFillQueueAfterPipelineClear(bot);
        }
    }
}

/**
 * Execute the core maintenance logic: recalculate funds, check pipeline,
 * refresh dynamic weights, check grid health, cancel dust orders,
 * apply divergence corrections, and fix spread conditions.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {string} context - Context label for logging (e.g. 'periodic', 'dust-timer')
 * @returns {Promise<void>}
 */
async function executeMaintenanceLogic(bot: BotLike, context: string) {
    // Surface any over-long _gridLock hold first — observational only, and it
    // must run even when the rest of the tick defers on a broadcast region.
    checkGridLockHoldDuration(bot);
    // Placement leak watchdog first: it is the authoritative mutex and the one
    // authority that may tear a hung region down (it also drops that region's
    // stale broadcast refcount atomically). A live pipeline counter younger than
    // the bound keeps the region alive, so a slow create-group reconcile is not
    // cut out from under its own leases.
    try {
        bot.manager?._clearStalePlacementRegion?.(undefined, {
            batchInFlightMs: getPipelineInFlightAgeMs(bot),
        });
    } catch { /* observational */ }
    // Broadcast-flag watchdog: it refuses to act while a placement lease is
    // held, so it only clears regions that never took the exclusive region.
    bot.manager._clearStaleBroadcastFlag();
    checkPipelineInFlightWatchdogs(bot);

    await bot.manager.recalculateFunds();
    await checkBtsBalanceAndAcquire(bot);
    bot.manager.clearStalePipelineOperations();

    // Clear divergence flags at the top of every tick so _gridSidesUpdated only
    // carries flags set within the current tick's divergence detection. This replaces
    // the old conditional stale-clear with an unconditional reset — clearing an empty
    // Set is a no-op, and stale flags from aborted ticks never cross boundaries.
    bot.manager._gridSidesUpdated?.clear();

    if (bot._maintenanceCooldownCycles > 0) {
        bot._maintenanceCooldownCycles--;
        bot._log(
            `[MAINT-COOLDOWN] Skipping ${context} maintenance after hard-abort recovery sync (remaining=${bot._maintenanceCooldownCycles})`,
            'warn'
        );
        return;
    }

    // Grid bloat re-check: if a previous loadGrid detected bloat and set
    // _gridBloatDetectedAt, verify the grid is still oversized after a grace
    // period. If it hasn't resolved and no structural resync is in flight,
    // trigger one. This catches bloat that occurred during startup (before
    // requestStructuralGridResync was wired) or bloat that survived a prior
    // resync attempt.
    if (bot.manager._gridBloatDetectedAt && typeof bot.manager.requestStructuralGridResync === 'function') {
        const grace = isGridBloatGraceActive(bot.manager);
        if (!grace.active) {
            const bloatResult = isGridBloated(bot.manager, bot.manager.orders);
            if (bloatResult.bloated) {
                const d = bloatResult.details as { gridSize: number; maxAllowed: number };
                bot._log(
                    `[GRID-BLOAT] Grid size ${d.gridSize} still exceeds expected maximum ${d.maxAllowed} ` +
                    `after grace period (${grace.graceMs}ms). Triggering structural resync.`,
                    'warn'
                );
                bot.manager.requestStructuralGridResync(
                    'grid-bloat-persistent',
                    { reason: `Grid size ${d.gridSize} still exceeds max ${d.maxAllowed} after grace` }
                ).catch((err: unknown) => {
                    bot.manager?.logger?.log?.(
                        `[GRID-BLOAT] Structural resync request failed: ${getErrorMessage(err)}`,
                        'error'
                    );
                });
            } else {
                clearGridBloatFlag(bot.manager);
                bot._log('[GRID-BLOAT] Grid size returned to normal. Clearing bloat flag.', 'info');
            }
        }
    }

    // Gap 4: Periodic lightweight consistency check. Fetches open order count
    // from chain and compares to grid active order count. Triggers a targeted
    // sync when significant divergence is detected. Runs at most once per
    // LIGHTWEIGHT_SYNC_CHECK_INTERVAL_MS to limit blockchain query load.
    // Skip if the COW pipeline has active CREATEs in flight to avoid racing
    // with batch broadcasts — transient mismatches are expected during a COW cycle.
    // Also skip while a structural recovery reload is in flight (it runs without
    // the fill lock, so this check must gate on the recovery flag explicitly).
    // Liveness count from the single authority. If it cannot be read the count
    // is UNKNOWN, not zero: falling back to raw `_pendingBroadcasts.size` would
    // impose a second liveness policy (no TTL/GC) and could open the gate on a
    // live broadcast. Unknown defers this lightweight sync to a later tick —
    // the fail-closed direction (INV-FILL-003, INV-BROADCAST-005).
    let pendingBroadcastCount = 0;
    let pendingBroadcastKnown = true;
    try {
        pendingBroadcastCount = Number(getLivePendingBroadcasts(bot.manager)?.length) || 0;
        // A later, different break deserves its own warning: the latch records
        // an ACTIVE outage, not a permanent "this was once broken" fact.
        bot._lightweightSyncLivenessWarned = false;
    } catch (err) {
        pendingBroadcastKnown = false;
        // A lazyShim export failure throws on EVERY tick. The gate must stay
        // shut (unknown != zero), but an unbounded silent deferral hides a
        // broken module: report it once and keep the fail-closed behaviour.
        if (bot._lightweightSyncLivenessWarned !== true) {
            bot._lightweightSyncLivenessWarned = true;
            bot._warn?.(
                `[SYNC] Lightweight sync deferred: pending-broadcast liveness is unreadable ` +
                `(${getErrorMessage(err)}); the gate stays closed until it can be read`
            );
        }
    }
    // One owner for pipeline liveness (INV-FILL-003): a raw `!counter` reads an
    // unreadable counter as "idle" and opens a sync gate on bad evidence. The
    // gate stays shut on `ok:false`; the next maintenance tick re-evaluates it.
    const lightweightInFlight = readBotInFlightFlags(bot);
    if (
        lightweightInFlight.ok &&
        !lightweightInFlight.recoveryInFlight &&
        !lightweightInFlight.batchInFlight &&
        pendingBroadcastKnown &&
        pendingBroadcastCount === 0 &&
        (bot._lightweightSyncCheckAt == null || Date.now() - bot._lightweightSyncCheckAt >= TIMING.LIGHTWEIGHT_SYNC_CHECK_INTERVAL_MS)
    ) {
        bot._lightweightSyncCheckAt = Date.now();
        try {
            // Truncated-read guard: a partial window undercounts the chain
            // order count, which would fabricate a divergence and trigger a
            // full synchronizeWithChain on a partial snapshot (pass-1 phantom
            // virtualization). Defer to a clean read.
            const chainOpenOrdersResult = await readOpenOrdersGuarded(chainOrders, bot.accountId, {
                log: (message: string, level?: string) => bot._log(message, level),
                label: 'LIGHTWEIGHT-SYNC',
                skipMessage: (kind: string) =>
                    `[LIGHTWEIGHT-SYNC] Open-order read ${kind}; skipping consistency check (partial snapshot cannot drive count comparisons)`,
            });
            if (chainOpenOrdersResult !== null) {
                const assets = bot.manager?.assets;
                if (!assets) {
                    bot._log('[LIGHTWEIGHT-SYNC] Skipped: manager assets not available', 'debug');
                } else {
                    const chainOrdersCount = chainOpenOrdersResult.filter((o) => parseChainOrder(o, assets) !== null).length;
                    const gridActive = Array.from(bot.manager.orders.values()).filter(
                        (o) => isOrderOnChain(o)
                    ).length;
                    const diff = Math.abs(chainOrdersCount - gridActive);
                    if (diff > 2) {
                        bot._log(
                            `[LIGHTWEIGHT-SYNC] Order count mismatch: chain=${chainOrdersCount}, grid=${gridActive} ` +
                            `(diff=${diff}). Triggering targeted sync to reconcile.`,
                            'warn'
                        );
                        if (bot.manager?.synchronizeWithChain) {
                            await bot.manager.synchronizeWithChain(chainOpenOrdersResult, 'readOpenOrders');
                        }
                    } else if (diff > 0) {
                        bot._log(
                            `[LIGHTWEIGHT-SYNC] Order count mismatch: chain=${chainOrdersCount}, grid=${gridActive} ` +
                            `(diff=${diff}). Minor divergence — expected during normal operation.`,
                            'debug'
                        );
                    }
                }
            }
        } catch (e) {
            bot._log(`[LIGHTWEIGHT-SYNC] Check failed: ${getErrorMessage(e)}`, 'debug');
        }
    }

    // GAP-EVAC stranding sweep: a boundary commit that moved away from a live
    // order strands it inside the spread band, and plans are fill-driven — so a
    // quiet market never heals it (the band keeps live orders and the real
    // spread stays collapsed). The sweep re-derives the streak ledger against
    // the COMMITTED geometry, queues the cancel-only teeth for anything past
    // the threshold, and schedules a fill-less re-plan (the preferred repair:
    // one in-place price update). It early-returns on a healthy band, so it is
    // cheap enough to run every tick, and it also covers commits made by paths
    // that hold no bot reference (divergence/sync) plus a restart that loads an
    // already-stranded snapshot.
    try {
        scheduleGapEvacRepair(bot, `maintenance ${context}`);
    } catch (gapEvacErr) {
        bot._log(`[GAP-EVAC] Stranding sweep failed (non-fatal): ${getErrorMessage(gapEvacErr)}`, 'debug');
    }

    // Process any price corrections queued by prior sync operations before
    // the pipeline gate. Pending corrections block isPipelineEmpty, and no
    // other code path clears them outside of _consumeFillQueue (which only
    // runs when new fills arrive). Without this, a single correction queued
    // during startup or periodic sync can stall the pipeline indefinitely.
    const pendingCorrections = bot.manager.ordersNeedingPriceCorrection?.length || 0;
    if (pendingCorrections > 0) {
        // The drain cancels/updates chain orders directly, so it must own the
        // exclusive placement region. `correctAllPriceMismatches` acquires it
        // internally (single entry point); this call uses a short bound because
        // this is a background repair and must not block the maintenance tick
        // behind a long broadcast. A busy region leaves the queue for the next
        // tick (or the region-end wake-up).
        try {
            const correctionResult = await correctAllPriceMismatches(
                bot.manager, bot.account, bot.privateKey, chainOrders, { timeoutMs: 250 }
            );
            if (correctionResult?.deferred === true) {
                bot._log('[MAINT] Deferring price-correction drain: exclusive placement region busy or shutting down', 'info');
            } else if (correctionResult.failed > 0) {
                const failedDetails = (correctionResult.results || [])
                    .filter((r: { result?: { success?: unknown; skipped?: unknown; deferred?: unknown } }) =>
                        !(r.result && r.result.success) &&
                        !(r.result && (r.result.skipped === true || r.result.deferred === true)))
                    .slice(0, 3)
                    .map((r: { chainOrderId?: unknown; result?: { error?: unknown } }) => `${r.chainOrderId ?? '?'}: ${r.result?.error ?? 'unknown'}`)
                    .join(' | ');
                bot._warn(
                    `[MAINT] ${correctionResult.failed}/${pendingCorrections} price correction(s) failed` +
                    (failedDetails ? ` — ${failedDetails}` : '') +
                    (correctionResult.staleDropped > 0 ? ` (${correctionResult.staleDropped} stale dropped)` : '')
                );
            } else if (correctionResult.staleDropped > 0) {
                bot._log(
                    `[MAINT] ${correctionResult.corrected}/${pendingCorrections} price correction(s) resolved, ` +
                    `${correctionResult.staleDropped} stale dropped (resync moved the slot; re-queued by next sync if still off-target)`,
                    'info'
                );
            }
        } catch (correctionErr) {
            bot._warn(`[MAINT] Price-correction drain failed: ${getErrorMessage(correctionErr)}`);
            const correctionStack = getErrorField<string>(correctionErr, 'stack');
            if (correctionStack) bot.manager?.logger?.log?.(`[MAINT] Price-correction drain stack: ${correctionStack}`, 'debug');
        }
    }

    // Dust detection runs before the pipeline gate. Cancellation is immediate
    // (no 30s delay) and stays inside the empty-pipeline branch to avoid racing.
    let healthResult = await bot.manager.checkGridHealth();
    if (await bot._abortFlowIfIllegalState(`${context} health check`)) return;

    const pipelineStatus = bot.manager.isPipelineEmpty(bot._getPipelineSignals());
    if (pipelineStatus.isEmpty) {
        const repairedFromTarget = await maybeRunTargetedDriftReconciliation(bot, context);
        if (repairedFromTarget) {
            const freshHealth = await bot.manager.checkGridHealth();
            if (await bot._abortFlowIfIllegalState(`${context} post-reconcile health check`)) return;
            healthResult = freshHealth;
        }

        // NOTE: no unmatched-orphan auto-cancel here any more. The
        // price-drift-orphan tag came from the legacy tolerance band, which no
        // longer exists: an off-grid chain order is HELD (out-of-grid-deferred)
        // and resolved structurally, never cancelled off a fuzzy price diff.

        refreshDynamicWeightDistribution(bot, context);

        const dustCancelResult = await cancelDustOrders(bot, {
            buy: healthResult.buyDustOrders as ManagedOrder[] | undefined,
            sell: healthResult.sellDustOrders as ManagedOrder[] | undefined,
        });
        if (dustCancelResult?.batchResult?.aborted) {
            return;
        }

        try {
            const persistedGridData = bot.accountOrders.loadGrid(true) || [];
            const calculatedGrid = Array.from(bot.manager.orders.values());

            // Clear divergence flags immediately before detection so _gridSidesUpdated
            // only reflects sides flagged by monitorDivergence in this tick. The top-of-tick
            // clear already handles stale flags from prior ticks; this second clear is a
            // belt-and-suspenders guard against anything accidentally setting the flag
            // between the top clear and here (nothing currently does).
            bot.manager._gridSidesUpdated?.clear();

            // Re-check the fill queue immediately before divergence detection. Fills
            // can arrive during this tick's earlier phases (health check, dust cancels,
            // targeted drift reconciliation) AFTER the pipeline gate above passed.
            // Divergence sizing/corrections read the persisted grid snapshot and side
            // budgets, so running them on pre-fill state would size a repair from stale
            // funds. Fills are priority 1: defer so the fill consumer drains the
            // queue on its next wake (next fill event, broadcast/COW region end or
            // pipeline-clear drain), using the same rule the spread check applies
            // below.
            const queuedFillsBeforeDivergence = Array.isArray(bot?._incomingFillQueue)
                ? bot._incomingFillQueue.length
                : 0;
            if (queuedFillsBeforeDivergence > 0) {
                bot._log(
                    `[DIVERGENCE] Deferring divergence check: ${queuedFillsBeforeDivergence} fill(s) queued since pipeline gate; ` +
                    `processing fills first for fresh funds`,
                    'debug'
                );
            } else {
                const divergence = await grid.monitorDivergence(bot.manager, calculatedGrid, persistedGridData);

                if (divergence.needsUpdate) {
                    // A stepped ladder (many rungs past the per-slot gate plus
                    // residual sub-gate rungs) cannot be made monotone by the
                    // gate-driven resize — it would only move the tall rungs
                    // and leave the plateaus. Rebuild the whole side from one
                    // budget instead, with no on-chain size churn per rung.
                    const hasLadderRebuild = !!(divergence.buy.rebuild || divergence.sell.rebuild);
                    if (hasLadderRebuild) {
                        const rebuildSides = [
                            divergence.buy.rebuild ? 'buy' : null,
                            divergence.sell.rebuild ? 'sell' : null,
                        ].filter(Boolean).join('+') || 'none';
                        bot._log(
                            `[LADDER] Whole-side size ladder rebuild during ${context} sides=${rebuildSides} ` +
                            `→ TRIGGER-RESYNC (funds_ladder_grid_resync)`
                        );
                        let ok;
                        if (typeof bot._performGridResync === 'function') {
                            ok = await bot._performGridResync(buildGridResyncOptions('funds_ladder_grid_resync'));
                        } else {
                            ok = await performGridResync(bot, buildGridResyncOptions('funds_ladder_grid_resync'));
                        }
                        if (!ok) {
                            bot._warn(`[LADDER] Funds ladder grid resync failed during ${context}; retaining existing grid state.`);
                        }
                        return;
                    }
                    const hasRmsDivergence = !!(divergence.buy.rms || divergence.sell.rms);
                    if (divergence.buy.ratio || divergence.sell.ratio) {
                        const buyDir = divergence.buy.shrink ? '/shrink' : '';
                        const sellDir = divergence.sell.shrink ? '/shrink' : '';
                        bot._log(`Grid update triggered by funds during ${context} (buy: ${divergence.buy.ratio}${buyDir}, sell: ${divergence.sell.ratio}${sellDir})`);
                    }
                    if (hasRmsDivergence) {
                        const rmsThresholdPct = divergence?.thresholdPct ?? grid.resolveRmsThresholdPct(bot.manager);
                        const rmsTriggeredSides = [
                            divergence.buy.rms ? 'buy' : null,
                            divergence.sell.rms ? 'sell' : null,
                        ].filter(Boolean).join('+') || 'none';
                        bot._log(`[RMS] Grid update triggered by structural divergence during ${context}: buy=${Format.formatPercent(Number(divergence.buy.metric) * 100, 2)}% sell=${Format.formatPercent(Number(divergence.sell.metric) * 100, 2)}% (threshold=${rmsThresholdPct}%) sides=${rmsTriggeredSides} → TRIGGER-RESYNC (rms_structural_grid_resync)`);
                        let ok;
                        if (typeof bot._performGridResync === 'function') {
                            ok = await bot._performGridResync(buildGridResyncOptions('rms_structural_grid_resync'));
                        } else {
                            ok = await performGridResync(bot, buildGridResyncOptions('rms_structural_grid_resync'));
                        }
                        if (!ok) {
                            bot._warn(`[RMS] Structural divergence full grid resync failed during ${context}; retaining existing grid state.`);
                        }
                        return;
                    }

                    let dcResult;
                    try {
                        dcResult = await applyGridDivergenceCorrections(
                            bot.manager,
                            bot.accountOrders,
                            bot.config.botKey,
                            bot.updateOrdersOnChainBatch.bind(bot),
                            updateGridFromBlockchainSnapshot
                        );
                        if (await bot._abortFlowIfIllegalState(`${context} divergence correction`)) return;
                        // A local-only resize can be refused at commit (empty
                        // precision-aware delta). Only claim corrections were
                        // applied when the commit actually succeeded; the
                        // failed case is warned below with its reason.
                        if (dcResult?.committed) {
                            bot._log(`Grid divergence corrections applied during ${context}`);
                        }
                    } catch (err) {
                        bot._warn(`Error applying divergence corrections during ${context}: ${getErrorMessage(err)}`);
                    }

                    // Divergence never shifts the boundary (fills move it via
                    // deriveTargetBoundary; spread promotion shifts only onto
                    // same-batch placements), so a failed commit has no pending
                    // geometry to retry — the next fill/sync cycle re-plans from
                    // the unchanged committed state.
                    if (dcResult && !dcResult.committed) {
                        bot._log(
                            `[DIVERGENCE-COW] Divergence corrections not executed (reason=${dcResult.reason ?? 'unknown'}); ` +
                            `deferring to next fill/sync cycle`,
                            'warn'
                        );
                    }
                }
            }

            // Independent spread check — intentionally NOT gated behind divergence
            // detection. Divergence measures internal grid-vs-ideal structure (fund
            // ratio / RMS drift); a wide realized spread can exist even when the
            // grid looks internally consistent — e.g. after a stale-order cleanup
            // zeroed boundary-adjacent sell slots and a reconcile backfilled far-end
            // slots instead (order count restored 20/20, so divergence never flags).
            // Running the spread check here every pipeline-empty tick catches that
            // case via prepareSpreadCorrectionOrders' orphaned-virtual candidates.
            //
            // checkSpreadCondition holds _gridLock, uses the committed boundary,
            // and re-plans on fund change, so this tick is race-safe whenever
            // it runs.
            // Re-check the fill queue: fills may have arrived during this
            // tick's earlier phases (health check, dust cancels, divergence
            // corrections), after the pipeline gate above passed. Sizing a
            // correction from pre-fill budgets would under/over-fund the
            // repair — defer to the next tick so the fill cycle runs first
            // and side choice + sizing read fresh funds.
            const queuedFills = Array.isArray(bot?._incomingFillQueue)
                ? bot._incomingFillQueue.length
                : 0;
            if (queuedFills > 0) {
                bot._log(
                    `[SPREAD] Deferring spread check: ${queuedFills} fill(s) queued since pipeline gate; ` +
                    `processing fills first for fresh funds`,
                    'debug'
                );
            } else {
                const spreadResult = await bot.manager.checkSpreadCondition(BitShares, bot.updateOrdersOnChainPlan.bind(bot));
                const spreadExcessAfter = Number(spreadResult?.excessAfter);
                if (await bot._abortFlowIfIllegalState(`${context} spread check`)) return;
                // Mirror the stall cause and arm the targeted-sync refresh for
                // every cause. The check can report 'no-candidates' on a stale
                // local snapshot (a missed fill leaves an ACTIVE slot hiding the
                // tightening slot), so the refresh must fire here too rather than
                // wait for trackOutOfSpreadStaleness to re-center. The stall cause
                // is kept so the next tick's reason names the truth.
                mirrorSpreadStall(bot, spreadResult?.stall ?? null);
                const spreadPlaced = Number(spreadResult?.ordersPlaced) || 0;
                if (spreadPlaced > 0) {
                    bot._log(`✓ Spread correction during ${context}: ${spreadResult.ordersPlaced} order(s) placed`);
                    await bot._persistAndRecoverIfNeeded();
                }
                // Persistence watchdog: a correction that keeps placing nothing
                // while the spread stays wide is a stale grid, not patience.
                // `excessAfter` is the post-placement violation, so a placement
                // that did not reduce it no longer counts as progress.
                trackOutOfSpreadStaleness(bot, true, spreadPlaced, spreadResult?.transient === true,
                    (spreadResult?.excessAfter !== undefined && Number.isFinite(spreadExcessAfter)) ? spreadExcessAfter : undefined);
            }
        } catch (err) {
            bot._warn(`Error running divergence check during ${context}: ${getErrorMessage(err)}`);
        }
    } else {
        const totalDust = (healthResult.buyDustOrders?.length || 0) + (healthResult.sellDustOrders?.length || 0);
        if (totalDust > 0 && bot._lastDeferredDustCount !== totalDust) {
            bot._log(`[MAINT] ${totalDust} dust order(s) deferred — pipeline non-empty (${pipelineStatus.reasons?.join(', ') ?? '(unknown)'})`);
            bot._lastDeferredDustCount = totalDust;
        }
    }
}

/**
 * Clear the geometry-bind re-center memory (one re-center per fill pivot).
 * Called whenever the spread actually heals — a placement or a sustained
 * in-tolerance run — so a later geometry bind on a *different* pivot starts
 * with a fresh budget.
 * @param {Object} bot - DEXBot instance
 */
function clearGeometryResyncMemory(bot: BotLike) {
    if (!bot) return;
    bot._lastGeometryResyncPivotKey = '';
    bot._geometryResyncWarnedPivotKey = '';
}

/**
 * Clear the ENTIRE spread watchdog memory after a clean-slate full reset.
 *
 * The single-field reset drifted from the heal path: `_spreadCorrectionStall`
 * was cleared without `_spreadStallArmed`, so the targeted-sync gate still
 * forced a reconciliation; `_outOfSpreadSince` was zeroed while
 * `_outOfSpreadStaleWarned` stayed armed, suppressing the next warning. This
 * helper mirrors every flag the normal heal path clears (plus the resync
 * cooldown), so a reset cannot leave a half-armed watchdog behind.
 * @param {Object} bot - DEXBot instance
 */
function clearSpreadWatchdogMemory(bot: BotLike) {
    if (!bot) return;
    clearGeometryResyncMemory(bot);
    mirrorSpreadStall(bot, null);
    bot._lastSpreadStaleResyncAt = 0;
    bot._outOfSpreadSince = 0;
    bot._outOfSpreadStaleWarned = false;
    bot._outOfSpreadTransientCount = 0;
    bot._outOfSpreadToleranceSince = 0;
    bot._outOfSpreadNoProgressWarned = false;
    try { if (bot.manager) bot.manager._spreadRailOversubscribed = null; } catch { /* best-effort */ }
}

/**
 * Arm a one-shot, level-triggered spread recheck (TIMING.SPREAD_STALE_RECHECK_MS).
 *
 * Retrospective R5.5: "Make deferred work level-triggered — never let a retry
 * depend on a future event." The spread check has no driver of its own: it runs
 * post-fill and on the blockchain-fetch tick (240 min by default, and the
 * open-orders loop that would shorten it is OFF by default). Every watchdog
 * window (warn 10 min, geometry 10 min, fund 5 min, pivot-expiry 20 min) is
 * therefore unreachable while the grid sits out of tolerance, which is how a
 * live bot went 86 minutes without a single check. While out of tolerance the
 * watchdog now schedules its own retry, so the clocks run at any base cadence.
 *
 * Deduped and shutdown-safe: one timer at a time, never while a recheck is in
 * flight, never while shutting down. `performPeriodicGridChecks` keeps its own
 * pipeline/broadcast deferrals, so this cannot interleave with a fill cycle.
 *
 * @param {Object} bot - DEXBot instance
 * @param {number} [delayOverrideMs] - Injectable delay (tests); production reads TIMING
 * @returns {boolean} True when a recheck was armed (or already pending)
 */
export function scheduleSpreadRecheck(bot: BotLike, delayOverrideMs?: number): boolean {
    const configured = Number.isFinite(Number(delayOverrideMs)) && Number(delayOverrideMs) > 0
        ? Number(delayOverrideMs)
        : (Number(TIMING?.SPREAD_STALE_RECHECK_MS) > 0 ? Number(TIMING.SPREAD_STALE_RECHECK_MS) : 0);
    const ms = configured > 0 ? configured : 0;
    if (!(ms > 0)) return false;
    if (!bot || bot._shuttingDown) return false;
    if (bot._spreadRecheckTimer || bot._spreadRecheckInFlight) return true;
    try {
        bot._spreadRecheckTimer = setTimeout(async () => {
            bot._spreadRecheckTimer = null;
            if (bot._shuttingDown || bot._spreadRecheckInFlight) return;
            bot._spreadRecheckInFlight = true;
            try {
                bot._log(
                    `[SPREAD-STALE] Level-triggered recheck (${Math.round(ms / 1000)}s cadence while out of tolerance)`,
                    'debug'
                );
                await performPeriodicGridChecks(bot);
            } catch (err) {
                try { bot._warn(`Spread recheck failed: ${getErrorMessage(err)}`); } catch { /* logging is best-effort */ }
            } finally {
                bot._spreadRecheckInFlight = false;
                // `trackOutOfSpreadStaleness` runs inside the maintenance call,
                // while this flag is true, so its dedupe check intentionally
                // does not arm the next timer. Re-arm after the region ends when
                // the level is still active; otherwise a single retry would be
                // falsely documented as a recurring level-triggered repair.
                if (!bot._shuttingDown && Number(bot.manager?.outOfSpread) > 0) {
                    scheduleSpreadRecheck(bot, ms);
                }
            }
        }, ms);
        const timer = bot._spreadRecheckTimer as unknown as { unref?: () => void };
        if (typeof timer?.unref === 'function') timer.unref();
        return true;
    } catch {
        bot._spreadRecheckTimer = null;
        return false;
    }
}

/**
 * Out-of-spread persistence watchdog: the never-run-stale backstop.
 *
 * The spread check retries every pipeline-empty tick (level-triggered), but a
 * correction can keep producing zero candidates indefinitely (no funded side,
 * no correctable slots) while the grid sits stale — and the identical-held-
 * plan suppression blocks fill-less replans until a fresh fill that a stale
 * grid cannot produce. Time-based (not tick-counted) so it holds for any
 * maintenance cadence: warn once past SPREAD_STALE_WARN_MS, then request a
 * structural re-center past SPREAD_STALE_ESCALATE_MS (existing resync guards
 * dedupe concurrent requests; the re-center moves the boundary, which clears
 * any held-plan signature). Resets whenever the spread heals or a correction
 * places orders.
 * @param {unknown} bot
 * @param {boolean} spreadChecked - Whether the spread check ran this tick
 * @param {number} ordersPlaced - Correction orders placed this tick
 * @param {boolean} [transient=false] - True when the correction was refused for
 *   a retryable reason (stale plan / duplicate CREATE / unclassified non-execution)
 * @param {number} [excessAfter] - Out-of-spread violation (grid steps) MEASURED
 *   after the placement, or undefined when the correction placed nothing /
 *   could not be measured
 * @returns {{staleMs: number, escalated: boolean}}
 */
export function trackOutOfSpreadStaleness(bot: BotLike, spreadChecked: boolean, ordersPlaced: number, transient = false, excessAfter?: number) {
    const outOfSpread = Number(bot?.manager?.outOfSpread) || 0;
    const nowMs = Date.now();
    const inToleranceResetMs = Number(TIMING?.SPREAD_STALE_IN_TOLERANCE_RESET_MS) > 0
        ? Number(TIMING.SPREAD_STALE_IN_TOLERANCE_RESET_MS)
        : 10 * 60 * 1000;
    // PLACED IS NOT PROGRESS (retrospective §9.11.3, "a repair must reduce the
    // violation"). Clearing the clock on ANY placement let a correction that
    // only rotated the side that was not blocking report a heal every cycle:
    // live, 6 buy rotations at a still-3.0% spread reset the clock AND the
    // geometry-recenter memory, so the pivot expiry and the one-recenter-per-pivot
    // budget could never fire while the sell side stayed unquoted for 86 minutes.
    // A placement now clears the clock only when the measured violation actually
    // shrank (excessAfter < outOfSpread, or 0). Unmeasurable => legacy behavior
    // (a placement counts), so a broken measurement can never churn a re-center.
    const measured = Number(excessAfter);
    const excessKnown = excessAfter !== undefined && excessAfter !== null && Number.isFinite(measured);
    const placedReducedViolation = ordersPlaced > 0 && (!excessKnown || measured < outOfSpread);
    if (ordersPlaced > 0 && !placedReducedViolation) {
        if (!bot._outOfSpreadNoProgressWarned) {
            bot._outOfSpreadNoProgressWarned = true;
            bot._log(
                `[SPREAD-STALE] ${ordersPlaced} order(s) placed but the spread is still ${measured} step(s) `
                + `out of tolerance (was ${outOfSpread}) — counting as no progress, the stale clock keeps running`,
                'warn'
            );
        }
        // Fall through: the clock is NOT cleared, so the documented windows
        // (warn / geometry / fund / pivot-expiry) stay reachable.
    }
    if (placedReducedViolation) {
        // PARTIAL PROGRESS IS NOT A HEAL (live 2026-11-17: 14 slots out, 2
        // placed, excess 14 -> 12; the book stayed at 5.2% for 63 minutes).
        // The old rule cleared the clock on ANY reduction, which also skipped
        // the level-triggered recheck below and made every watchdog window
        // unreachable. Clear only when the measured violation is actually gone;
        // otherwise keep the ORIGINAL clock (do not restart it — escalation is
        // based on how long the book has been broken) and fall through so the
        // recheck is re-armed. Unmeasurable keeps the compatibility path.
        const fullyHealed = !excessKnown || measured <= 0;
        bot._outOfSpreadTransientCount = 0;
        bot._outOfSpreadNoProgressWarned = false;
        if (fullyHealed) {
            bot._outOfSpreadSince = 0;
            bot._outOfSpreadStaleWarned = false;
            bot._outOfSpreadToleranceSince = 0;
            clearGeometryResyncMemory(bot);
            try { bot.manager._spreadRailOversubscribed = null; } catch { /* best-effort */ }
            return { staleMs: 0, escalated: false };
        }
    }
    if (outOfSpread === 0) {
        // ONE good reading must not clear the clock. The measured spread
        // oscillates around the tolerance edge, so resetting on each
        // in-tolerance cycle let a live bot stay out of tolerance for 84
        // minutes while every individual glance looked recoverable (the
        // correction placed nothing in that whole window). Clear only after
        // tolerance has held for the reset window; a placement clears it
        // immediately (handled above).
        const toleranceSince = Number(bot._outOfSpreadToleranceSince) || 0;
        if (toleranceSince === 0) {
            bot._outOfSpreadToleranceSince = nowMs;
            return { staleMs: 0, escalated: false };
        }
        if (nowMs - toleranceSince < inToleranceResetMs) return { staleMs: 0, escalated: false };
        bot._outOfSpreadSince = 0;
        bot._outOfSpreadStaleWarned = false;
        bot._outOfSpreadTransientCount = 0;
        bot._outOfSpreadToleranceSince = 0;
        bot._outOfSpreadNoProgressWarned = false;
        clearGeometryResyncMemory(bot);
        try { bot.manager._spreadRailOversubscribed = null; } catch { /* best-effort */ }
        return { staleMs: 0, escalated: false };
    }
    bot._outOfSpreadToleranceSince = 0;
    // LEVEL-TRIGGERED RECHECK. Every watchdog clock below assumes the spread
    // check is EVALUATED, but the base cadence is the blockchain fetch interval
    // (240 min by default) plus the post-fill path — so a grid that is out of
    // tolerance waits hours for the next look and every window becomes dead
    // code (live: 86 minutes with no check at all). While out of tolerance, arm
    // one short recheck; it re-arms itself until the spread heals.
    scheduleSpreadRecheck(bot);
    if (!spreadChecked) {
        const since = Number(bot._outOfSpreadSince) || 0;
        return { staleMs: since > 0 ? Date.now() - since : 0, escalated: false };
    }
    const now = Date.now();
    // Transient refusals (stale plan / duplicate CREATE / unclassified
    // non-execution) are retried by checkSpreadCondition's bounded re-plan, so
    // they must not immediately count toward the persistent-stale clock — a
    // single concurrent commit would otherwise force a structural re-center.
    // Count them and restart the clock while under the grace budget; past it,
    // fall through so a genuinely deadlocked transient still heals.
    if (transient) {
        const transientCount = (Number(bot._outOfSpreadTransientCount) || 0) + 1;
        bot._outOfSpreadTransientCount = transientCount;
        const grace = Number(TIMING?.SPREAD_STALE_TRANSIENT_GRACE) > 0
            ? Number(TIMING.SPREAD_STALE_TRANSIENT_GRACE)
            : 3;
        if (transientCount <= grace) {
            // A refused correction is NOT progress: keep the original clock so
            // the warn/escalate windows still measure how long the book has
            // actually been broken (the 5a703297 "a heal is zero excess" rule).
            // The grace still bounds the deferral — it must not restart the
            // watchdog itself.
            bot._log(
                `[SPREAD-STALE] Transient spread-correction refusal ${transientCount}/${grace} ` +
                `(outOfSpread=${outOfSpread}); retrying before any structural re-center`,
                'warn'
            );
            return { staleMs: 0, escalated: false };
        }
    } else {
        bot._outOfSpreadTransientCount = 0;
    }
    if (!Number(bot._outOfSpreadSince)) bot._outOfSpreadSince = now;
    const staleMs = now - Number(bot._outOfSpreadSince);
    const staleMin = Math.round(staleMs / 60000);
    const warnMs = Number(TIMING?.SPREAD_STALE_WARN_MS) > 0
        ? Number(TIMING.SPREAD_STALE_WARN_MS)
        : 10 * 60 * 1000;
    // An oversubscribed rail is a fund-structure stall, not "wait for a fill":
    // escalate on the short fund window so the side is not dead for half an hour.
    const railOversubscribed = bot.manager?._spreadRailOversubscribed;
    const oversubscribedFresh = !!railOversubscribed && typeof railOversubscribed === 'object'
        && (now - Number(railOversubscribed.at || 0)) < 5 * 60 * 1000;
    const fundEscalateMs = Number(TIMING?.SPREAD_STALE_FUND_ESCALATE_MS) > 0
        ? Number(TIMING.SPREAD_STALE_FUND_ESCALATE_MS)
        : 5 * 60 * 1000;
    // The geometry bind has its own (longer than funds, shorter than structural)
    // window: the window is behind the last fill, which a re-center repairs by
    // re-deriving the center AROUND that same fill. Capped at ONE re-center per
    // pivot value: the re-center does not move the pivot, so a second attempt on
    // the same fill re-derives the same veto (the pivot can sit outside the new
    // grid's placeable side when the market has moved far away) and would only
    // cancel/re-place the new generation every cooldown. Until a fill refreshes
    // the pivot (or it expires), the honest repair is a fill — so report once
    // and stop.
    const geometryBlocked = bot._spreadCorrectionStall === 'last-fill-blocked';
    let geometryPivotKey = '';
    if (geometryBlocked) {
        try {
            // One owner for the generation identity: the armed fill pivot.
            // Every fill arms the guard, so no refused-level fallback exists.
            geometryPivotKey = resolveGuardGenerationKey(bot.manager);
        } catch { geometryPivotKey = ''; }
    }
    const geometryAlreadyRecentered = geometryBlocked && !!geometryPivotKey
        && bot._lastGeometryResyncPivotKey === geometryPivotKey;
    // Every fill arms the guard, so the generation key is always the armed
    // fill pivot (or '' while cold). No refused-level label exists any more.
    const geometryBindLabel = `fill pivot ${geometryPivotKey.split('|')[0]}`;
    const geometryEscalateMs = Number(TIMING?.SPREAD_STALE_GEOMETRY_ESCALATE_MS) > 0
        ? Number(TIMING.SPREAD_STALE_GEOMETRY_ESCALATE_MS)
        : 10 * 60 * 1000;
    // After the one re-center per pivot, the pivot gets a BOUNDED extra window
    // (SPREAD_STALE_PIVOT_EXPIRE_MS) instead of escalating to NOTHING ("a fill
    // or the pivot TTL is the only heal"). Live, a single off-market pivot buy
    // stranded the grid out of spread for the full 24h TTL because every
    // rebuild re-armed the same pivot. Past the window the guard references
    // are expired outright (expireLastFillGuardReferences) so spread
    // correction trades around the live market again; both re-arm on the next
    // real fill. 0 disables the expiry (legacy behavior).
    const pivotExpireConfigured = Number(TIMING?.SPREAD_STALE_PIVOT_EXPIRE_MS);
    const pivotExpireMs = pivotExpireConfigured > 0
        ? pivotExpireConfigured
        : pivotExpireConfigured === 0
            ? Number.POSITIVE_INFINITY
            : 20 * 60 * 1000;
    const escalateMs = oversubscribedFresh
        ? fundEscalateMs
        : geometryAlreadyRecentered
            // Do not re-center again for the same fill. Bounded pivot-expiry
            // window instead of Infinity: past it the guard references are
            // cleared and the market is traded around (see pivotExpireMs).
            ? pivotExpireMs
            : geometryBlocked
                ? geometryEscalateMs
                : (Number(TIMING?.SPREAD_STALE_ESCALATE_MS) > 0
                    ? Number(TIMING.SPREAD_STALE_ESCALATE_MS)
                    : 30 * 60 * 1000);
    if (geometryAlreadyRecentered && staleMs >= warnMs && bot._geometryResyncWarnedPivotKey !== geometryPivotKey) {
        bot._geometryResyncWarnedPivotKey = geometryPivotKey;
        bot._log(
            `[SPREAD-STALE] Still out of tolerance ${staleMin}min after re-centering on ${geometryBindLabel}: ` +
            `the guard bind is outside this generation's placeable side, so a re-center ` +
            `cannot clear it. A fill or pivot expiry restores the side; ` +
            `no further re-center will be requested for this guard generation.`,
            'warn'
        );
    }
    if (staleMs >= warnMs && !bot._outOfSpreadStaleWarned) {
        bot._outOfSpreadStaleWarned = true;
        const stall = bot._spreadCorrectionStall ? `, stall=${bot._spreadCorrectionStall}` : '';
        bot._log(
            `[SPREAD-STALE] Spread out of tolerance for ${staleMin}min with no correction placed ` +
            `(outOfSpread=${outOfSpread}${stall}); structural re-center follows if unhealed`,
            'warn'
        );
    }
    if (staleMs >= escalateMs && typeof bot.manager?.requestStructuralGridResync === 'function') {
        // Dedicated spread-stale cooldown (NOT BOUNDARY_HOLD_RESYNC_COOLDOWN_MS:
        // the two watchdogs must tune independently). Falls back to the legacy
        // boundary-hold key only for operators who overrode it before the split,
        // then to the 5min default.
        const cooldownMs = Number(TIMING?.SPREAD_STALE_RESYNC_COOLDOWN_MS) > 0
            ? Number(TIMING.SPREAD_STALE_RESYNC_COOLDOWN_MS)
            : Number(TIMING?.BOUNDARY_HOLD_RESYNC_COOLDOWN_MS) > 0
                ? Number(TIMING.BOUNDARY_HOLD_RESYNC_COOLDOWN_MS)
                : 5 * 60 * 1000;
        const lastAt = Number(bot._lastSpreadStaleResyncAt) || 0;
        if (now - lastAt >= cooldownMs) {
            bot._lastSpreadStaleResyncAt = now;
            if (geometryAlreadyRecentered) {
                // The re-center for this pivot already ran and cannot clear the
                // veto; the bounded pivot-expiry window is up. Clear the guard
                // references (live + persisted) so the market is traded around
                // again instead of staying stranded until the 24h TTL.
                expireLastFillGuardReferences(
                    bot.manager,
                    `out of tolerance ${staleMin}min after re-centering on ${geometryBindLabel}`
                );
                clearGeometryResyncMemory(bot);
                bot._outOfSpreadSince = 0;
                bot._outOfSpreadStaleWarned = false;
                bot._outOfSpreadTransientCount = 0;
                bot._outOfSpreadToleranceSince = 0;
                return { staleMs, escalated: true };
            }
            if (geometryBlocked && geometryPivotKey) bot._lastGeometryResyncPivotKey = geometryPivotKey;
            bot._log(
                `[SPREAD-STALE] Spread out of tolerance for ${staleMin}min despite corrections` +
                `${oversubscribedFresh ? ' (rail oversubscribed — re-sizing from chain truth)' : ''}` +
                `${geometryBlocked ? ' (sell window behind the last fill — re-centering)' : ''}` +
                `${bot._spreadCorrectionStall ? ` (stall=${bot._spreadCorrectionStall})` : ''}; ` +
                `requesting structural re-center`,
                'warn'
            );
            fireStructuralResync(bot, 'spread-stale-persistent', {
                reason: `Spread out of tolerance for ${staleMin}min with no effective correction (outOfSpread=${outOfSpread})`
            }, '[SPREAD-STALE] Structural re-center request failed');
            return { staleMs, escalated: true };
        }
    }
    return { staleMs, escalated: false };
}

/**
 * Cancel a single order, deferring on an uncertain daemon broadcast.
 * The credential daemon retries internally only failures that provably never
 * reached the chain (pre-transmit connect/send errors); on BROADCAST_DEADLINE
 * (or any uncertain outcome) it never re-signs, and the credential client
 * propagates a BroadcastUncertainError — the outcome is unknown and re-sending
 * could duplicate a landed cancel. No node is blacklisted here: without an
 * explicit nodeUrl the daemon chose the node, so there is no single node to
 * blame. The next dust-detection cycle re-attempts.
 *
 * The daemon's session is validated early in processRequest (before the
 * broadcast), so a BROADCAST_DEADLINE reply cannot be caused by an expired
 * session — re-using the original signing token is correct.
 *
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {import('./types.js').Order} order
 * @returns {Promise<*>} Result from chainOrders.cancelOrder
 */
async function cancelOrderDeferredOnUncertain(bot: BotLike, order: { orderId?: string | null; id?: unknown }) {
    try {
        // Test seam: compiled ESM exports cannot be monkey-patched, so tests
        // may override cancellation through this bot-level hook.
        if (typeof bot._submitCancelOrder === 'function') {
            return await bot._submitCancelOrder(String(order.orderId));
        }
        return await chainOrders.cancelOrder(bot.account, bot.privateKey, String(order.orderId));
    } catch (err) {
        if (err instanceof BroadcastUncertainError) {
            bot._warn(`[DUST] Broadcast uncertain for ${order.id} (${order.orderId}); outcome deferred to chain verification`);
        }
        throw err;
    }
}

async function runWithPlacement<T>(
    bot: BotLike,
    kind: string,
    fn: (lease: { kind: string; release(): void }) => Promise<T>,
    options: { timeoutMs?: number; isShuttingDown?: () => boolean } = {}
): Promise<T | null> {
    // Bot-first adapter over the ONE acquire/release contract
    // (modules/order/placement_lock.ts): it owns the bounded wait, the shutdown
    // probe, the NOOP fallback for manager-less fakes and the release. Do not
    // re-implement that here — a local copy already drifted once (it could not
    // take a lease and skipped the lease-liveness check).
    return await withPlacement(bot.manager, kind, fn, options);
}

/**
 * Cancel dust orders immediately — no delay, no timer, no maps.
 * Each dust order is cancelled on chain and its slot is rotated through
 * the normal synthetic-fill pipeline. Failures are logged and retried on
 * the next detection cycle (next fill batch or 5-min health check).
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {Object} [options] - Dust cancellation options
 * @param {import('./types.js').Order[]} [options.buy=[]] - Buy-side dust orders
 * @param {import('./types.js').Order[]} [options.sell=[]] - Sell-side dust orders
 * @returns {Promise<{cancelledCount: number, batchResult: {aborted: boolean}|null}>}
 */
async function cancelDustOrders(bot: BotLike, { buy: buyDust = [], sell: sellDust = [] }: { buy?: ManagedOrder[]; sell?: ManagedOrder[] } = {}) {
    const allDust = [...buyDust, ...sellDust];
    if (allDust.length === 0) return { cancelledCount: 0, batchResult: null };

    const syntheticFills: unknown[] = [];
    // Hold the exclusive placement region across the whole cancel pass: each
    // cancel mutates the chain and the following synchronizeWithChain mutates
    // the master. A COW batch / reconcile must not interleave between them.
    // The rotation batch below runs after release (it acquires its own lease).
    const placementOk = await runWithPlacement(bot, 'dust-cancel', async () => {
    for (const order of allDust) {
        if (!order.orderId) continue;
        try {
            const cancelResult = await cancelOrderDeferredOnUncertain(bot, order);
            try {
                if ((cancelResult as { verifiedAfterFailure?: boolean } | null)?.verifiedAfterFailure) {
                    const accountRef = bot.accountId || bot.account;
                    // The cancel was verified absent on an authoritative
                    // (non-empty, non-truncated) read inside cancelOrder, so an
                    // ambiguous refetch must not run the full sync: the snapshot
                    // omits the freshest orders and pass-1 phantom cleanup could
                    // virtualize live slots. Fall back to the local cancel sync.
                    const freshOrders = await readOpenOrdersGuarded(chainOrders, accountRef, {
                        log: (message: string) => bot._warn(message),
                        label: 'DUST',
                        deferEmpty: true,
                        skipMessage: (kind: string) =>
                            `[DUST] Chain refetch after verified cancel is ${kind}; applying local cancel sync for ${order.id}`,
                    });
                    if (freshOrders === null) {
                        await bot.manager.synchronizeWithChain({ orderId: order.orderId, clearSize: true }, 'cancelOrder');
                    } else {
                        await bot.manager.synchronizeWithChain(freshOrders, 'readOpenOrders');
                    }
                } else {
                    await bot.manager.synchronizeWithChain({ orderId: order.orderId, clearSize: true }, 'cancelOrder');
                }
            } catch (refetchErr) {
                bot._warn(`[DUST] Cancel succeeded but refetch failed for ${order.id} (${order.orderId}): ${getErrorMessage(refetchErr)}`);
            }
            syntheticFills.push({ ...order, isPartial: true, isDelayedRotationTrigger: true });
            bot._log(`[DUST] Cancelled ${order.id} (${order.orderId}) size=${order.size}`, 'debug');
        } catch (err) {
            const errMsg = getErrorMessage(err) || '';
            if (isOrderDoesNotExistError(errMsg, order.orderId)) {
                syntheticFills.push({ ...order, isPartial: true, isDelayedRotationTrigger: true });
                bot._log(`[DUST] Order ${order.id} (${order.orderId}) already gone from chain`, 'debug');
            } else {
                bot._warn(`[DUST] Failed to cancel ${order.id} (${order.orderId}): ${errMsg}`);
            }
        }
    }
    return true;
    }, { timeoutMs: 10000, isShuttingDown: () => bot._shuttingDown === true });
    if (placementOk !== true) {
        bot._log('[DUST] Deferring dust cancels: exclusive placement region busy or shutting down', 'info');
        return { cancelledCount: 0, batchResult: null };
    }

    if (syntheticFills.length === 0) return { cancelledCount: 0, batchResult: null };
    const result = await bot._processFillsWithBatching(
        syntheticFills, new Set(), `dust cancel [${syntheticFills.map((o) => (o as { id?: unknown }).id).join(', ')}]`, { skipAnchorUpdate: true }
    );
    if (!result.aborted) {
        await bot.manager.persistGrid();
    }
    return { cancelledCount: syntheticFills.length, batchResult: { aborted: result.aborted } };
}

/**
 * Run grid maintenance with idle detection and lock acquisition.
 * Checks if the bot is idle before proceeding, and acquires the fill processing lock.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {string} [context='periodic'] - Context label for logging
 * @param {Object} [options] - Maintenance options
 * @param {boolean} [options.skipIdle=false] - Skip idle delay check
 * @returns {Promise<void>}
 */
async function runGridMaintenance(
    bot: BotLike,
    context: string = 'periodic',
    options: { skipIdle?: boolean } = {}
) {
    const skipIdle = options.skipIdle === true;
    if (!skipIdle) {
        const idleDelayMs = getMaintenanceIdleDelayMs(bot as unknown as MaintenanceCtx);
        if (idleDelayMs > 0) {
            bot._log(
                `[MAINT-IDLE] Deferring ${context} grid maintenance until ` +
                `${Math.ceil(idleDelayMs / TIMING.MILLISECONDS_PER_SECOND)}s of inactivity has passed`,
                'debug'
            );
            scheduleMaintenanceAfterIdle(bot as unknown as MaintenanceCtx, context, options);
            return;
        }
    }

    try {
        if (!bot.manager) return;

        const runWithDivergenceLock = async () => {
            // Re-check orders size under the divergence lock to avoid a TOCTOU
            // race with concurrent order mutations. The previous placement
            // (before any lock acquisition) could observe a stale empty
            // grid and silently skip maintenance while fills were in flight.
            if (!bot.manager.orders || bot.manager.orders.size === 0) return;
            await executeMaintenanceLogic(bot, context);
        };

        await bot.manager._fillProcessingLock.acquire(async () => {
            await bot.manager._divergenceLock.acquire(runWithDivergenceLock);
        });
    } catch (err) {
        bot._warn(`Error during ${context} grid maintenance: ${getErrorMessage(err)}`);
        throw err;
    }
}

const _lastBtsAcquisitionTimestamps = new Map();

/**
 * Thin adapter over the single registry share resolver. accountTotals.*Free is
 * account-wide, so a BTS-acquisition swap must not spend a sibling's asset.
 */
function btsAcquireAssetShare(bot: BotLike, side: 'buy' | 'sell'): number {
    return fundRegistry.getBotSideSharesSync(bot.config, bot.account)[side];
}

/**
 * Check if the bot's BTS balance is below the minimum threshold and trigger acquisition.
 * Only applies to non-BTS pairs. Uses hysteresis: triggers at 1× min_BTS_value,
 * fills to BTS_ACQUIRE_TARGET_MULTIPLIER × min_BTS_value.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @returns {Promise<void>}
 */
async function checkBtsBalanceAndAcquire(bot: BotLike) {
    if (bot.config.dryRun) return;
    if (bot.config.assetA === 'BTS' || bot.config.assetB === 'BTS') return;

    const cooldownMin = bot.config?.timing?.BTS_ACQUIRE_COOLDOWN_MIN as number;
    const cooldownMs = cooldownMin * 60 * 1000;
    const now = Date.now();

    // Prune every expired entry in the map, not just the current bot's.
    // Otherwise entries for bots that acquired BTS and then stopped calling
    // (removed from bots.json, supervisor restart with a different roster)
    // would persist forever. The map is bounded by the number of unique bot
    // keys that ever acquired BTS, so this O(n) sweep is cheap.
    for (const [key, ts] of _lastBtsAcquisitionTimestamps) {
        if ((now - ts) >= cooldownMs) {
            _lastBtsAcquisitionTimestamps.delete(key);
        }
    }

    const botKey = bot.config.botKey || bot.config.name;
    const lastAcq = _lastBtsAcquisitionTimestamps.get(botKey);
    if (lastAcq && (now - lastAcq) < cooldownMs) return;

    if (!bot.manager || !bot.manager.btsBalance) return;

    const totalTarget = getCoreOrdersTotal(bot.config);

    const btsReservationMultiplier = bot.config?.feeParams?.BTS_RESERVATION_MULTIPLIER;
    const minBtsVal = calculateOrderCreationFees(
        bot.config.assetA, bot.config.assetB, totalTarget,
        btsReservationMultiplier
    );
    if (minBtsVal <= 0) return;

    const effectiveMin = ((bot.config.min_BTS_value ?? 0) > 0) ? (bot.config.min_BTS_value as number) : minBtsVal;
    const btsFree = bot.manager.btsBalance.free || 0;
    const btsAcquireThreshold = bot.config?.feeParams?.BTS_ACQUIRE_THRESHOLD as number;
    const triggerAt = effectiveMin * btsAcquireThreshold;
    if (btsFree >= triggerAt) return;

    const btsAcquireTargetMultiplier = bot.config?.feeParams?.BTS_ACQUIRE_TARGET_MULTIPLIER as number;
    const target = effectiveMin * btsAcquireTargetMultiplier;
    const deficit = Math.max(0, target - btsFree);
    bot._log(
        `[BTS-ACQ] BTS balance ${Format.formatAmount8(btsFree)} below threshold ${Format.formatAmount8(triggerAt)}. ` +
        `Acquiring ${Format.formatAmount8(deficit)} BTS (target: ${Format.formatAmount8(target)})`,
        'info'
    );
    _lastBtsAcquisitionTimestamps.set(botKey, Date.now());
    await acquireBts(bot, deficit);
}

/**
 * Acquire BTS by swapping one of the trading pair assets through an AMM pool.
 * Tries both assets for a BTS pool, picks the best (lowest price impact).
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {number} deficit - Amount of BTS needed (float)
 * @returns {Promise<void>}
 */
async function acquireBts(bot: BotLike, deficit: number) {
    if (deficit <= 0) return;
    const { BitShares } = require('./bitshares_client');
    if (!BitShares || !BitShares.db) return;

    const coreAssetId = NATIVE_CLIENT.CHAIN.CORE_ASSET_ID;
    // accountTotals.*Free is account-wide on a shared account. Cap the swap
    // funding to this bot's registered share so a BTS top-up cannot consume a
    // sibling bot's asset balance.
    const assets = [
        { id: bot.assets?.assetA?.id, free: (bot.manager.accountTotals?.sellFree || 0) * btsAcquireAssetShare(bot, 'sell'), precision: bot.assets?.assetA?.precision, symbol: bot.config.assetA },
        { id: bot.assets?.assetB?.id, free: (bot.manager.accountTotals?.buyFree || 0) * btsAcquireAssetShare(bot, 'buy'), precision: bot.assets?.assetB?.precision, symbol: bot.config.assetB }
    ];

    const candidates: PoolCandidate[] = [];
    for (const asset of assets) {
        if (!asset.id || asset.free <= 0) continue;
        try {
            const pools = await BitShares.db.get_liquidity_pools_by_both_assets(asset.id, coreAssetId);
            const validPools = Array.isArray(pools) ? pools.filter((p) => p?.id) : [];
            const poolData = validPools.length
                ? validPools.sort((a, b) => {
                    const getBtsBal = (p: JsonObj) => {
                        const isBts = String(p.asset_a ?? (p.asset_ids as unknown[] | undefined)?.[0] ?? '') === String(coreAssetId);
                        return Number(isBts ? (p.balance_a ?? 0) : (p.balance_b ?? 0));
                    };
                    return getBtsBal(b) - getBtsBal(a);
                })[0]
                : null;
            if (!poolData) continue;

            const isAssetA = String(poolData.asset_a) === String(asset.id) || String(poolData.asset_ids?.[0]) === String(asset.id);
            const assetReserveRaw = isAssetA ? (poolData.balance_a || poolData.reserves?.[0]?.amount) : (poolData.balance_b || poolData.reserves?.[1]?.amount);
            const btsReserveRaw = isAssetA ? (poolData.balance_b || poolData.reserves?.[1]?.amount) : (poolData.balance_a || poolData.reserves?.[0]?.amount);
            if (!assetReserveRaw || !btsReserveRaw) continue;

            const assetReserve = blockchainToFloat(assetReserveRaw, asset.precision);
            const btsReserve = blockchainToFloat(btsReserveRaw, BTS_PRECISION);
            const expectedReceive = Math.min(deficit, btsReserve * 0.5);
            const sellAmount = calculateSwapInAmount(deficit, btsReserve, assetReserve);
            if (sellAmount <= 0 || sellAmount > asset.free) continue;

            candidates.push({ asset, poolId: poolData.id, sellAmount, expectedReceive, priceImpact: sellAmount / assetReserve });
        } catch (e) {
            bot._log(`[BTS-ACQ] Pool lookup failed for ${asset?.symbol}: ${getErrorMessage(e)}`, 'debug');
        }
    }

    if (candidates.length === 0) {
        bot._log(`[BTS-ACQ] CRITICAL: No BTS pool with sufficient liquidity for ${bot.config.assetA} or ${bot.config.assetB}`, 'error');
        return;
    }

    candidates.sort((a, b) => a.priceImpact - b.priceImpact);
    const best = candidates[0];

    const poolSlippageTolerance = bot.config?.feeParams?.POOL_SLIPPAGE_TOLERANCE as number;
    const minReceive = best.expectedReceive * (1 - poolSlippageTolerance);
    const sellInt = floatToBlockchainInt(best.sellAmount, best.asset.precision);
    const minReceiveInt = floatToBlockchainInt(minReceive, BTS_PRECISION);
    const op = chainOrders.buildLiquidityPoolExchangeOp(bot.accountId, best.poolId as string, sellInt, best.asset.id as string, minReceiveInt, coreAssetId);

    const swapOk = await runWithPlacement(bot, 'bts-acquisition-swap', async () => {
        try {
            if (!bot.privateKey) {
                bot._log('[BTS-ACQ] CRITICAL: No signing method available', 'error');
                return false;
            }
            await chainOrders.executeBatch(bot.account, bot.privateKey, [op]);
            return true;
        } catch (err) {
            bot._log(`[BTS-ACQ] Swap broadcast failed: ${getErrorMessage(err)}`, 'error');
            return false;
        }
    }, { timeoutMs: 10000, isShuttingDown: () => bot._shuttingDown === true });
    if (swapOk !== true) return;

    // One pays-asset side rule (INV-FILL-002): selling the base asset is a
    // SELL, selling the quote asset is a BUY. Unknown/unrecognised asset now
    // yields null rather than being guessed as a BUY.
    const orderType = resolveTradedSide(best.asset.id, {
        assetA: { id: bot.assets?.assetA?.id },
        assetB: { id: bot.assets?.assetB?.id },
    });
    if (orderType && bot.manager.accountant) {
        await bot.manager.accountant.adjustTotalBalance(orderType, -best.sellAmount, 'bts-acquisition-swap-sell');
    } else if (!orderType) {
        // Skipping is safer than guessing a bucket, but the local total is now
        // overstated for a swap that DID broadcast. Make that observable rather
        // than silently drifting until the next chain-truth refresh.
        bot._warn?.(
            `[BTS-ACQ] Balance adjustment skipped: asset ${best.asset.id} is neither configured side; ` +
            `chain-truth refresh must reconcile the swap`
        );
    }
    // Do NOT optimistically bump btsBalance.free/total here. expectedReceive is
    // a pre-swap estimate and may diverge from the actual fill (slippage, fees,
    // partial fills, broadcast/confirm failures). The next periodic
    // fetchAccountTotals() reconciles from chain truth. The bts-acquisition
    // cooldown in checkBtsBalanceAndAcquire prevents immediate re-trigger even
    // if the chain balance is still below the trigger threshold.

    bot._log(`[BTS-ACQ] Acquired ~${Format.formatAmount8(best.expectedReceive)} BTS: sold ${Format.formatAmount8(best.sellAmount)} ${best.asset.symbol} via pool ${best.poolId}`, 'info');
}

/**
 * Run a single dust health check cycle.
 * @param {import('./dexbot_class.js').DEXBot} bot
 */
async function runDustHealthCheck(bot: BotLike) {
    if (bot._shuttingDown || !bot.manager) return;
    try {
        const health = await bot.manager.checkGridHealth();
        const buyDust = health.buyDustOrders || [];
        const sellDust = health.sellDustOrders || [];
        const totalDust = buyDust.length + sellDust.length;
        if (totalDust > 0) {
            bot._log(`[DUST] Health check: ${totalDust} dust order(s) (buy=${buyDust.length}, sell=${sellDust.length})`);
            const lock = bot.manager._fillProcessingLock;
            if (lock && typeof lock.acquire === 'function') {
                await lock.acquire(async () => {
                    await bot._cancelDustOrders({
                        buy: health.buyDustOrders,
                        sell: health.sellDustOrders,
                    });
                }, { timeout: TIMING.DUST_CANCEL_TIMEOUT_MS });
            } else {
                // Lock-bypass guard: never cancel dust without the fill lock.
                // _cancelDustOrders rotates slots through the synthetic-fill
                // pipeline (mutating grid + broadcasting), which races the fill
                // consumer if run concurrently. When the lock is unavailable
                // (shutdown/teardown or a partial manager), defer instead — the
                // dust orders stay on the book and are picked up by the next
                // periodic maintenance tick or fill batch, both of which run
                // under the lock.
                bot._warn('[DUST] Fill lock unavailable — deferring dust cancel to the next locked maintenance cycle (skipped this tick to avoid racing fill processing)');
            }
        }
    } catch (err) {
        if (getErrorMessage(err).includes('Lock acquisition timeout')) {
            bot._warn('[DUST] Lock busy, skipping dust cancel this cycle (retry in 5 min)');
        } else {
            bot._warn(`[DUST] Health check error (retry in 5 min): ${getErrorMessage(err)}`);
        }
    }
}

/**
 * Set up the periodic dust health check interval.
 * @param {import('./dexbot_class.js').DEXBot} bot
 */
function setupDustHealthCheckInterval(bot: BotLike) {
    bot._dustHealthCheckTimer = setInterval(() => {
        runDustHealthCheck(bot);
    }, TIMING.DUST_HEALTH_CHECK_INTERVAL_MS);
    if (typeof bot._dustHealthCheckTimer?.unref === 'function') {
        bot._dustHealthCheckTimer.unref();
    }
}

/**
 * Retrigger the fill consumer once the recovery/pipeline window has fully
 * cleared. The consumer's defer branch (batchInFlight / recoverySyncInFlight /
 * broadcasting) returns WITHOUT rescheduling, so fills enqueued during a long
 * window would otherwise sit in the queue forever — which also keeps the
 * maintenance idle gate shut (queue-length check returns the full settle
 * delay) and blocks deferred grid resyncs and periodic maintenance.
 * @param {import('./dexbot_class.js').DEXBot} bot
 */
function drainFillQueueAfterPipelineClear(bot: BotLike) {
    try {
        if (!bot || bot._shuttingDown) return;
        // Same owner as the destructive gates (INV-FILL-003): `(x || 0) > 0`
        // read an unreadable counter as "cleared". `ok:false` defers; the leak
        // watchdog force-clears non-finite counters/stamps and calls this drain
        // again, or the fill retry path calls the watchdog with wakeDrain:false
        // and re-consumes itself — so the fail-closed answer always has a wake.
        const inFlight = readBotInFlightFlags(bot);
        if (!inFlight.ok || inFlight.recoveryInFlight || inFlight.batchInFlight) return;
        if (bot.manager?.isBroadcastingActive?.()) return;
        if (!bot._incomingFillQueue || bot._incomingFillQueue.length === 0) {
            settleFillPipelineIfQueueEmptyFn(bot);
            return;
        }
        bot._log(`[FILL-QUEUE] Pipeline cleared; draining ${bot._incomingFillQueue.length} deferred fill(s).`, 'info');
        bot._deferredFillsPending = true;
        if (bot.manager) bot.manager._deferredFillsPending = true;
        scheduleFillConsumerRestartFn(bot, chainOrders);
    } catch {}
}

/**
 * Request a full grid reset from fresh on-chain state.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {string} [reason='structural change']
 * @param {{refreshCenterPrice?: boolean, skipIdle?: boolean; skipFillLock?: boolean; recenterOnLiveMarket?: boolean}} [options={}]
 * @returns {Promise<Object>}
 */
async function requestGridReset(bot: BotLike, reason: string = 'structural change', options: { refreshCenterPrice?: boolean; skipIdle?: boolean; skipFillLock?: boolean; recenterOnLiveMarket?: boolean } = {}) {
    if (!bot.manager || typeof bot._performGridResync !== 'function') {
        return { skipped: true, reason: 'grid resync unavailable' };
    }

    const message = reason ? `[CR-RESET] ${reason}` : '[CR-RESET] grid reset requested';
    bot._log(`${message}; rebuilding grid from fresh on-chain state`, 'info');
    const resetOptions = {
        ...options,
        refreshCenterPrice: options.refreshCenterPrice !== false,
    };

    // Structural recovery resyncs are chain-read/rebuild operations that do not
    // mutate order state in place; running them behind the fill-processing lock
    // lets a fill storm starve recovery indefinitely. Skip the lock when the
    // caller explicitly requests it (structural resync wiring), when there is
    // no lock, or when re-entrant (already under the fill lock — acquire()
    // would just re-run the callback and we want the in-flight guard active
    // so the fill consumer defers fills entirely). While the rebuild runs
    // unlocked, raise _recoverySyncInFlight so the fill consumer defers fills
    // entirely (no concurrent mutation race) instead of racing them behind a
    // lock.
    if (options.skipFillLock === true || !bot.manager._fillProcessingLock || bot.manager._fillProcessingLock.isReentrant()) {
        raiseRecoveryInFlight(bot);
        try {
            return await performGridResync(bot, resetOptions);
        } finally {
            lowerRecoveryInFlight(bot);
        }
    }

    return bot.manager._fillProcessingLock.acquire(async () => performGridResync(bot, resetOptions));
}

/**
 * Wire the structural grid resync request handler on the manager.
 * @param {import('./dexbot_class.js').DEXBot} bot
 */
/**
 * Stable `details.source` values that mark a structural-resync request as an
 * ownership-conflict request eligible for the single bounded follow-up.
 * Keyed on `source`, NOT the human-readable `reason`, so a wording edit
 * cannot silently disable the retry.
 */
const OWNERSHIP_RESYNC_SOURCES = new Set<string>([
    'startup-reconcile-ownership-conflict',
    'startup-ownership-follow-up',
]);

function wireStructuralGridResyncRequest(bot: BotLike) {
    if (!bot.manager || bot.manager.requestStructuralGridResync) return;

    bot.manager.requestStructuralGridResync = async (reason: string = 'structural recovery', details: { unmatchedChainOrders?: unknown[]; [key: string]: unknown } = {}) => {
        if (bot._shuttingDown) {
            bot._warn(`[RECOVERY] Structural resync skip (shutting down): ${reason}`);
            return { skipped: true, reason: 'shutting down' };
        }

        if (bot._structuralGridResyncRunning || bot._structuralGridResyncTimer) {
            const why = bot._structuralGridResyncRunning ? 'already running' : 'already scheduled';
            // Key on the stable `details.source`, not the exact human-readable
            // `reason` string: a one-word wording edit must not silently
            // disable the bounded ownership follow-up. Both call sites pass a
            // stable source. Both a first conflict and the queued follow-up
            // itself qualify.
            const isOwnershipResyncRequest = OWNERSHIP_RESYNC_SOURCES.has(String(details?.source ?? ''));
            const ownershipRetry = isOwnershipResyncRequest
                && bot._structuralGridResyncRunning > 0
                && Array.isArray(bot.manager._unmappedStartupOrderIds)
                && bot.manager._unmappedStartupOrderIds.length > 0
                && bot.manager._startupOwnershipResyncRetryUsed !== true
                && bot.manager._startupOwnershipResyncRetryPending !== true;
            let followUpQueued = false;
            if (ownershipRetry) {
                // The current structural resync may itself have discovered the
                // ownership conflict. Queue exactly one follow-up so the request
                // is not lost inside its own running guard; the manager's
                // persistent CREATE gate remains until a later snapshot proves
                // ownership. A single retry avoids an endless rebuild loop if
                // the conflict is not automatically resolvable.
                //
                // `_startupOwnershipResyncRetryUsed` is NOT set here at queue
                // time: it is consumed only when the retry actually reaches a
                // reconcile (see the `retryOwnershipResync` scheduling in
                // `runStructuralResync`'s finally). `_startupOwnershipResyncRetryPending`
                // blocks a second queue while this one is outstanding.
                bot.manager._startupOwnershipResyncRetryPending = true;
            } else if (!isOwnershipResyncRequest && reason !== bot._structuralGridResyncActiveReason
                && (bot._structuralGridResyncFollowUpChain || 0) < 1
                && (bot._structuralGridResyncRunning > 0
                    || (bot._structuralGridResyncDeferCount || 0) > 0
                    || (bot._structuralGridResyncFenceRetryCount || 0) > 0)) {
                // Distinct request swallowed by a resync episode that has
                // actually begun (running, or parked in a defer/fence retry
                // loop): queue ONE bounded follow-up (latest request wins
                // the slot) so condition-specific work — the post-reload
                // unhealed checks keyed on `reason`, the deferred-hold
                // escalation, fund-drift details — is not lost merely
                // because another resync owned the slot for minutes. The
                // follow-up fires from `runStructuralResync`'s finally,
                // after the running count drops, mirroring the ownership
                // retry above. Same-reason repeats stay dropped: the active
                // resync already carries that exact condition. A request
                // landing in the same tick that merely SCHEDULED the run
                // (0ms timer not yet fired, no episode begun) also stays
                // dropped — simultaneous triggers are one event, and the
                // imminent run covers them. (Begun-episode requests land in
                // this slot; the remaining scheduled-only window stays
                // deduped, and cooldown-stamping callers — deferred-hold,
                // grid-price-invariant — un-consume their stamp when the
                // outcome is skipped-not-requeued. The chain counter above
                // bounds this to ONE generic follow-up per episode,
                // mirroring the ownership retry budget, so alternating
                // periodic callers cannot ping-pong rebuilds indefinitely.)
                const superseded = bot._structuralGridResyncFollowUp;
                bot._structuralGridResyncFollowUp = { reason, details: { ...(details || {}) } };
                followUpQueued = true;
                if (superseded && superseded.reason !== reason) {
                    bot.manager?.logger?.log?.(
                        `[RECOVERY] Structural resync follow-up superseded (${superseded.reason} -> ${reason}); latest request wins the single follow-up slot`,
                        'debug'
                    );
                }
            }
            // Throttle repeat skip warns per reason: stamp-restoring callers
            // (grid-price-invariant) legitimately re-fire on every rejecting
            // batch while a resync episode runs, and the first warn per
            // reason per minute carries the signal; repeats go to debug.
            const skipWarnMsg = `[RECOVERY] Structural resync skip (${why}): ${reason}${ownershipRetry ? ' — one ownership follow-up queued' : ''}${followUpQueued ? ' — follow-up queued' : ''}`;
            const skipWarnNow = Date.now();
            if (bot._structuralGridResyncSkipWarnReason === reason
                && skipWarnNow - (bot._structuralGridResyncSkipWarnAt || 0) < 60_000) {
                bot.manager?.logger?.log?.(`${skipWarnMsg} (duplicate warn suppressed)`, 'debug');
            } else {
                bot._structuralGridResyncSkipWarnReason = reason;
                bot._structuralGridResyncSkipWarnAt = skipWarnNow;
                bot._warn(skipWarnMsg);
            }
            return { skipped: true, reason: `structural grid resync ${why}`, requeued: ownershipRetry || followUpQueued };
        }

        const unmatchedCount = Array.isArray(details?.unmatchedChainOrders)
            ? details.unmatchedChainOrders.length
            : 0;
        // P5 max-defer: cap batchInFlight re-arm so a fill storm cannot starve
        // the resync forever (a fill-storm defer loop once kept the flag armed
        // indefinitely). After the cap, the resync forces instead of re-arming.
        const STRUCTURAL_RESYNC_MAX_DEFER_MS = 30000;
        // An unsettled fill pipeline is not a benign "wait a tick" cause: the
        // on-disk snapshot can still describe pre-fill sizes, so forcing at 30 s
        // rolls applied fills back (the 2026-11-18 cascade forced after 121
        // defers). Give that cause its own longer bound; it still cannot park
        // the resync forever, and every other cause keeps the 30 s cap.
        const UNSETTLED_FILL_DEFER_MAX_MS = 5 * 60 * 1000;
        // Fire a request coalesced into the follow-up slot during a begun
        // episode. Consumes the one-follow-up chain budget for the episode;
        // the `_followUpResync` marker keeps the schedule path from resetting
        // that budget. Scheduled via a microtask so the handler observes the
        // released running count; if another retry claimed the slot first,
        // the handler drops this call (nothing has begun yet) and the slot
        // is restored below so the active run's finally fires it instead of
        // silently losing a request already reported as requeued.
        const scheduleFollowUp = (followUp: { reason: string; details: Record<string, unknown> }) => {
            bot._structuralGridResyncFollowUpChain = (bot._structuralGridResyncFollowUpChain || 0) + 1;
            void Promise.resolve().then(() => bot.manager!.requestStructuralGridResync!(
                followUp.reason,
                { ...followUp.details, _followUpResync: true }
            )).then((result) => {
                if (result?.skipped && !result?.requeued) {
                    if (!bot._shuttingDown && !bot._structuralGridResyncFollowUp) {
                        bot._structuralGridResyncFollowUp = followUp;
                        bot._warn(`[RECOVERY] Structural follow-up resync deferred behind the active resync; it will fire when that completes: ${followUp.reason}`);
                    } else {
                        bot._warn(`[RECOVERY] Structural follow-up resync was not scheduled (${result.reason || 'request skipped'}): ${followUp.reason}`);
                    }
                }
            }).catch((retryErr) => {
                bot._warn(`[RECOVERY] Structural follow-up resync scheduling failed: ${getErrorMessage(retryErr)}: ${followUp.reason}`);
            });
        };

        // Guard for failures BEFORE the try/finally region of
        // runStructuralResync (pipeline reads, manager callbacks, fence
        // acquire): without this the rejection escapes the timer callback
        // and strands the active-reason stamp plus any queued follow-up.
        // The identity check keeps a late failure from disturbing a newer
        // episode that already replaced this one. Inside the guard we also
        // mirror the finally's accounting-latch release (a stuck latch
        // would suppress accounting's re-fire while drift persists) and
        // fire — not drop — a follow-up stranded by the failure: its caller
        // was already told `requeued:true`, and stamped callers (deferred-
        // hold) cannot un-consume their stamp after the fact.
        const handleRunFailure = (err: unknown) => {
            bot._warn(`[RECOVERY] Structural resync run failed before completion (${reason}): ${getErrorMessage(err)}`);
            if (bot._structuralGridResyncActiveReason === reason) {
                bot._structuralGridResyncActiveReason = null;
                if (bot.manager?._recoveryState) {
                    bot.manager._recoveryState = { ...bot.manager._recoveryState, structuralResyncRequested: false };
                }
                const stranded = bot._structuralGridResyncFollowUp;
                bot._structuralGridResyncFollowUp = null;
                if (stranded && !bot._shuttingDown && typeof bot.manager?.requestStructuralGridResync === 'function') {
                    bot._warn(`[RECOVERY] Scheduling coalesced follow-up after run failure: ${stranded.reason}`);
                    scheduleFollowUp(stranded);
                } else if (stranded) {
                    bot._warn(`[RECOVERY] Dropping coalesced structural follow-up after run failure: ${stranded.reason}`);
                }
            }
        };

        const runStructuralResync = async () => {
            bot._structuralGridResyncTimer = null;
            if (bot._shuttingDown) {
                if (bot._structuralGridResyncActiveReason === reason) bot._structuralGridResyncActiveReason = null;
                bot._structuralGridResyncFollowUp = null;
                return;
            }

            // A COW batch can be mid-broadcast (its broadcast phase holds no
            // grid lock, only the commit does). Reloading the persisted grid
            // underneath it would race the commit and force an avoidable
            // commit refusal + re-adoption cycle. Defer until the batch
            // completes; the fill consumer is already gated on _batchInFlight,
            // so this only blocks the recovery itself, never new fills.
            //
            // SAME DEFER FOR AN UNSETTLED FILL PIPELINE: a fill batch mutates
            // the grid in memory long before its persistence flush reaches
            // disk, so the on-disk snapshot can still describe the PRE-fill
            // slot sizes. Reloading it rolls an applied fill back, and the next
            // fill for the same order is then subtracted from that rolled-back
            // baseline — leaving a phantom residual plus an orderId the chain
            // no longer has. Observed live: two partial fills of one order in
            // consecutive blocks; the reload between them turned a completed
            // order into a phantom parked in the gap band, which froze the
            // boundary crawl so the spread could not be closed.
            //
            // `hasUnsettledFills` is the same predicate the destructive
            // snapshot-reject gate uses: only a settled fill pipeline makes the
            // on-disk snapshot a safe base.
            const fillPipeline = hasUnsettledFills(bot);
            // A placement region is as dirty an in-memory master as an
            // unsettled fill: the holder is building ops from the CURRENT grid
            // and a snapshot reload swaps that master out from under it (the
            // plan-from-master-X / commit-on-master-Y class). The destructive
            // snapshot-reject gate already asks isPlacementActive(); this gate
            // must ask the same question before reloading (§9.6 "uncertainty
            // defers, it does not rebuild"). The 0-ms retry after region end
            // re-derives from the freshly reloaded grid.
            const inFlight = readBotInFlightFlags(bot);
            const placementKind = bot.manager?.isPlacementActive?.() === true
                ? (bot.manager?.placementKind?.() || 'unknown')
                : null;
            // The same hard recovery/broadcast fence used by COW. If a COW
            // batch owns it, defer; the `tryAcquire` below is still required
            // because the fence may be released after this read.
            const recoveryFenceHeld = bot.manager?._recoveryBroadcastMutex?.isHeld?.() === true;
            // Same four deferrals as the snapshot-reject gate (batch, recovery,
            // deferred rebalance, pipeline) plus the placement region. Each
            // cause class has its own max-defer cap and the whole episode is
            // bounded by a global ceiling, so this symmetry cannot park a
            // resync forever even when causes alternate.
            const deferCause = !inFlight.ok
                ? 'pipeline activity unreadable'
                : (inFlight.batchInFlight ? `batch in flight`
                    : (inFlight.recoveryInFlight ? 'recovery sync in flight'
                        : (recoveryFenceHeld ? 'recovery broadcast fence held'
                            : (inFlight.deferredRebalance ? 'deferred rebalance pending'
                                : (fillPipeline.unsettled ? `fill pipeline not settled: ${fillPipeline.reason}`
                                    : (placementKind ? `placement region held by ${placementKind}` : null))))));
            const clearDeferBookkeeping = () => {
                bot._structuralGridResyncDeferStartedAt = null;
                bot._structuralGridResyncDeferCount = 0;
                bot._structuralGridResyncDeferGlobalStartedAt = 0;
                bot._structuralGridResyncDeferClass = null;
                const clocks = bot._structuralGridResyncDeferClocks;
                if (clocks) {
                    clocks.short = { startedAt: 0, count: 0 };
                    clocks.long = { startedAt: 0, count: 0 };
                }
            };
            if (deferCause) {
                // "pipeline activity unreadable" is the one cause where we
                // cannot tell whether fills are unsettled — forcing a reload
                // on uncertainty is the rollback this gate prevents, so it
                // gets the long cap too.
                const longCapCause = deferCause.startsWith('fill pipeline not settled')
                    || deferCause === 'pipeline activity unreadable';
                const maxDeferMs = longCapCause ? UNSETTLED_FILL_DEFER_MAX_MS : STRUCTURAL_RESYNC_MAX_DEFER_MS;
                const now = Date.now();
                const causeClass = longCapCause ? 'long' : 'short';
                // Keep one clock PER CLASS plus one global ceiling. A cause
                // that alternates (batch in flight <-> fill pipeline) would
                // otherwise reset a single clock every tick and never reach
                // either cap, parking the resync forever under sustained
                // activity. Switching classes saves/restores progress instead,
                // and the global ceiling bounds the whole episode.
                const clocks = bot._structuralGridResyncDeferClocks ??= {
                    short: { startedAt: 0, count: 0 },
                    long: { startedAt: 0, count: 0 },
                };
                if (!bot._structuralGridResyncDeferGlobalStartedAt) {
                    bot._structuralGridResyncDeferGlobalStartedAt = now;
                }
                const previousClass = bot._structuralGridResyncDeferClass;
                if (previousClass !== causeClass) {
                    if (previousClass && clocks[previousClass]) {
                        clocks[previousClass].startedAt = bot._structuralGridResyncDeferStartedAt || 0;
                        clocks[previousClass].count = bot._structuralGridResyncDeferCount || 0;
                    }
                    const saved = clocks[causeClass];
                    bot._structuralGridResyncDeferStartedAt = saved.startedAt || now;
                    bot._structuralGridResyncDeferCount = saved.count || 0;
                    bot._structuralGridResyncDeferClass = causeClass;
                }
                if (!bot._structuralGridResyncDeferStartedAt) {
                    bot._structuralGridResyncDeferStartedAt = now;
                    bot._structuralGridResyncDeferCount = 0;
                }
                bot._structuralGridResyncDeferCount = (bot._structuralGridResyncDeferCount || 0) + 1;
                const deferredMs = now - bot._structuralGridResyncDeferStartedAt;
                const globalMs = now - (bot._structuralGridResyncDeferGlobalStartedAt ?? now);
                const globalCeiling = Math.max(STRUCTURAL_RESYNC_MAX_DEFER_MS, UNSETTLED_FILL_DEFER_MAX_MS);
                if (deferredMs >= maxDeferMs || globalMs >= globalCeiling) {
                    bot._warn(
                        `[RECOVERY] Structural resync max-defer reached (${deferredMs}ms, cap ${maxDeferMs}ms, ` +
                        `global ${globalMs}ms/${globalCeiling}ms, deferred ${bot._structuralGridResyncDeferCount}x) — ` +
                        `forcing despite ${deferCause}: ${reason}`
                    );
                    clearDeferBookkeeping();
                } else {
                    // Fix #7 (docs/ORDER_ENGINE_POST_1.0_RETROSPECTIVE.md §2): throttle the defer log to the
                    // first occurrence per cap window (a fill storm can emit hundreds of
                    // defer lines in seconds); count the rest and surface them only in
                    // the final forced message.
                    if (bot._structuralGridResyncDeferCount === 1) {
                        bot._warn(
                            `[RECOVERY] Structural resync defer (${deferCause}, deferred ${deferredMs}ms/${maxDeferMs}ms): ${reason}`
                        );
                    } else {
                        bot.manager?.logger?.log?.(
                            `[RECOVERY] Structural resync defer (suppressed; ${deferCause}, count=${bot._structuralGridResyncDeferCount}, deferred ${deferredMs}ms/${maxDeferMs}ms): ${reason}`,
                            'debug'
                        );
                    }
                    bot._structuralGridResyncTimer = setTimeout(() => { void runStructuralResync().catch(handleRunFailure); }, TIMING.LOCK_REFRESH_MIN_MS);
                    return;
                }
            } else {
                clearDeferBookkeeping();
            }

            // Non-reentrant hard mutex with COW broadcast. No `await` between
            // `isHeld()`/`tryAcquire` and raising `_structuralGridResyncRunning`;
            // COW checks the fence + recovery flags and raises `_batchInFlight`.
            const recoveryBroadcastMutex = bot.manager?._recoveryBroadcastMutex;
            const recoveryBroadcastToken = recoveryBroadcastMutex?.tryAcquire('structural-resync') ?? null;
            if (recoveryBroadcastMutex && !recoveryBroadcastToken) {
                // Fence lost to a current holder; retry every
                // `LOCK_REFRESH_MIN_MS`. Previously this was a forever-silent
                // 250 ms loop: no log, no count, no diagnostic, and (with the
                // scheduled timer no longer gating COW) nothing would signal a
                // leaked fence. A single leaked holder would otherwise brick
                // placement invisibly. Count + log once + report owner/age,
                // mirroring the placement watchdog. We do NOT force-release
                // the fence: mutual exclusion with the (possibly still-active)
                // holder is the whole point; the holder releases in `finally`.
                const now = Date.now();
                bot._structuralGridResyncFenceRetryStartedAt ??= now;
                const fenceRetryCount = (bot._structuralGridResyncFenceRetryCount ?? 0) + 1;
                bot._structuralGridResyncFenceRetryCount = fenceRetryCount;
                const fenceHeldMs = now - (bot._structuralGridResyncFenceRetryStartedAt ?? now);
                const fenceOwner = recoveryBroadcastMutex.owner() ?? 'unknown';
                const fenceMsg =
                    `[RECOVERY] Structural resync fence busy ` +
                    `(owner=${fenceOwner}, retry=${fenceRetryCount}, fenceHeldMs=${fenceHeldMs}); ` +
                    `retrying in ${TIMING.LOCK_REFRESH_MIN_MS}ms: ${reason}`;
                // First occurrence loudly; other retries at debug; a persistent
                // holder gets a warn-level escalation. Retry stays
                // unbounded because bailing out would lose a required resync,
                // but the stall can no longer hide behind debug-only output.
                if (fenceRetryCount === 1) bot._warn(fenceMsg);
                else if (fenceRetryCount === STRUCTURAL_RESYNC_FENCE_RETRY_ESCALATE_COUNT) {
                    bot._structuralGridResyncFenceRetryEscalatedAt = Date.now();
                    bot._warn(
                        `[RECOVERY] ESCALATION: structural resync fence still busy after ` +
                        `${fenceRetryCount} retries (owner=${fenceOwner}, fenceHeldMs=${fenceHeldMs}); ` +
                        `still retrying; operator inspection of fence holder is advised: ${reason}`
                    );
                } else bot.manager?.logger?.log?.(fenceMsg, 'debug');
                bot._structuralGridResyncTimer = setTimeout(() => { void runStructuralResync().catch(handleRunFailure); }, TIMING.LOCK_REFRESH_MIN_MS);
                return;
            }
            // Fence acquired: clear fence-loss retry bookkeeping.
            bot._structuralGridResyncFenceRetryCount = 0;
            bot._structuralGridResyncFenceRetryStartedAt = null;
            bot._structuralGridResyncFenceRetryEscalatedAt = null;
            bot._structuralGridResyncRunning++;
            try {
                // The reload runs without the fill lock, so raise the
                // recovery-in-flight flag for its whole duration: the fill
                // consumer defers (dexbot_fill_runtime gates on it), which
                // prevents a fill arriving mid-reload from starting a new COW
                // batch whose broadcast would overlap the reload and force an
                // avoidable commit refusal + re-adoption cycle.
                raiseRecoveryInFlight(bot);
                let persistedResult: JsonObj;
                try {
                    persistedResult = await bot._recoverFromPersistedGrid() as JsonObj;
                } finally {
                    lowerRecoveryInFlight(bot);
                }
                if (persistedResult.success) {
                    if (bot.manager?._recoveryState) {
                        bot.manager._recoveryState = { ...bot.manager._recoveryState, attemptCount: 0, lastAttemptAt: 0, lastFailureAt: 0 };
                    }
                    // A recoverable snapshot is not proof that the triggering
                    // structural condition healed. Recompute/inspect post-reload
                    // state for reasons where reload can return success while the
                    // condition remains.
                    let reloadLeftUnhealedCondition = false;
                    if (reason === 'spread-stale-persistent') {
                        try {
                            const { measureSpreadExcess } = require('./order/grid');
                            const measured = measureSpreadExcess(bot.manager);
                            bot.manager.outOfSpread = measured.excess;
                            reloadLeftUnhealedCondition = measured.excess > 0;
                            if (reloadLeftUnhealedCondition) {
                                bot._warn(
                                    `[RECOVERY] Reload left persistent spread violation ` +
                                    `(outOfSpread=${Number(bot.manager?.outOfSpread || 0)}); escalating to full re-center`
                                );
                            }
                        } catch {
                            // If measurement fails, fall back to stale field rather than masking.
                            reloadLeftUnhealedCondition = Number(bot.manager?.outOfSpread || 0) > 0;
                        }
                    } else if (reason === 'deferred-hold-stale') {
                        const remaining = Array.isArray(bot.manager?._lastUnmatchedChainOrders)
                            ? bot.manager._lastUnmatchedChainOrders
                            : [];
                        // Only escalate for stranded holds (out-of-rail/out-of-grid/no-genesis
                        // deferred) which reload intentionally keeps. Transient holds are excluded.
                        reloadLeftUnhealedCondition = remaining.some((u: any) => isStrandedHoldOrder(u));
                        if (reloadLeftUnhealedCondition) {
                            bot._warn(`[RECOVERY] Reload left ${remaining.length} deferred hold(s) (stranded); escalating to full reset`);
                        }
                    } else if (reason === 'boundary-at-rail-edge') {
                        const orders = bot.manager?.orders instanceof Map ? Array.from(bot.manager.orders.values()) : [];
                        const boundaryIdx = Number(bot.manager?.boundaryIdx);
                        const gapSlots = resolveGapSlots(bot.manager, bot.manager?._genesis?.gapSlots);
                        const isOnChain = (o: any) => (o?.state === 'active' || o?.state === 'partial')
                            && Number(o?.size) > 0
                            && typeof o?.id === 'string' && o.id.startsWith('slot-')
                            && Boolean(o?.orderId);
                        const activeBuys = orders.filter((o: any) => isOnChain(o) && o?.type === 'buy').length;
                        const activeSells = orders.filter((o: any) => isOnChain(o) && o?.type === 'sell').length;
                        const oneSideEmpty = activeBuys === 0 || activeSells === 0;
                        const slotPrices = orders
                            .map((o: any) => Number(o?.price))
                            .filter((p: number) => Number.isFinite(p))
                            .sort((a: number, b: number) => a - b);
                        if (oneSideEmpty && Number.isFinite(boundaryIdx) && Number.isFinite(gapSlots) && slotPrices.length > 0) {
                            const railLen = slotPrices.length;
                            const buySideCount = Math.max(0, Math.min(railLen, boundaryIdx + 1));
                            const sellStartIdx = getSellStartIdx(boundaryIdx, gapSlots);
                            const sellSideCount = Math.max(0, railLen - sellStartIdx);
                            reloadLeftUnhealedCondition = buySideCount < 2 || sellSideCount < 2;
                        } else {
                            reloadLeftUnhealedCondition = oneSideEmpty && !Number.isFinite(boundaryIdx);
                        }
                        if (reloadLeftUnhealedCondition) {
                            bot._warn('[RECOVERY] Reload left boundary-at-rail-edge condition; escalating to full reset');
                        }
                    } else if (OWNERSHIP_RESYNC_SOURCES.has(String(details?.source ?? ''))) {
                        // Ownership conflict (startup reconcile left live chain
                        // orders unmapped): a successful reload is NOT proof
                        // the conflict healed. When the persisted snapshot is
                        // a stale generation, sync classifies the live orders
                        // as out-of-grid holds and the reload reports success —
                        // returning here re-schedules the same reload forever
                        // (2026-12-09: a live market-pair bot looped every
                        // ~60s after reboot with gridActive sell=0 and a full
                        // side of chain sells unmapped, orders never
                        // updated). Escalate to the full reset
                        // below when a full rail side is still unowned with
                        // zero active grid orders on that side — the
                        // stale-rail signature. A few genuine holds on an
                        // otherwise active rail stay untouched (the
                        // deferred-hold-stale path owns permanent holds).
                        try {
                            const triggerIds = (Array.isArray(details?.orderIds) ? details.orderIds : [])
                                .map((id: unknown) => String(id))
                                .filter((id: string) => id.length > 0);
                            if (triggerIds.length > 0) {
                                // Owned = live chain order id registered on a
                                // grid slot (collectOwnedOrderIds contract,
                                // inlined to avoid a new cross-module shim).
                                const gridOrders = bot.manager?.orders instanceof Map
                                    ? Array.from(bot.manager.orders.values())
                                    : [];
                                const ownedIds = new Set<string>();
                                for (const o of gridOrders) {
                                    if (o?.orderId) ownedIds.add(String(o.orderId));
                                }
                                const stillUnowned = new Set(triggerIds.filter((id) => !ownedIds.has(id)));
                                if (stillUnowned.size > 0) {
                                    const unmatched = (Array.isArray(bot.manager?._lastUnmatchedChainOrders)
                                        ? bot.manager._lastUnmatchedChainOrders
                                        : []) as Array<Record<string, unknown>>;
                                    const cfg = (bot.manager?.config ?? {}) as Record<string, unknown>;
                                    const core = (cfg.coreOrders ?? {}) as Record<string, unknown>;
                                    for (const [type, side] of [[ORDER_TYPES.SELL, 'sell'], [ORDER_TYPES.BUY, 'buy']] as const) {
                                        const unownedOnSide = unmatched.filter(
                                            (u) => u?.type === type && stillUnowned.has(String(u?.chainOrderId ?? ''))
                                        ).length;
                                        if (unownedOnSide === 0) continue;
                                        const coreVal = Number(core[side]);
                                        const target = (Number.isFinite(coreVal) ? Math.max(0, coreVal) : 1)
                                            + (Number(resolveEdgeCount(cfg, side)) || 0);
                                        const activeOnSide = gridOrders.filter(
                                            (o) => o?.type === type
                                                && (o.state === ORDER_STATES.ACTIVE || o.state === ORDER_STATES.PARTIAL)
                                                && o.orderId
                                                && Number(o?.size) > 0
                                        ).length;
                                        if (target > 0 && unownedOnSide >= target && activeOnSide === 0) {
                                            reloadLeftUnhealedCondition = true;
                                            bot._warn(
                                                `[RECOVERY] Reload left startup ownership conflict unhealed ` +
                                                `(${unownedOnSide} live ${side} order(s) still unowned, ` +
                                                `0 active ${side} on grid, target ${target}); escalating to full reset`
                                            );
                                            break;
                                        }
                                    }
                                }
                            }
                        } catch {
                            // Fall back to reload-success semantics; never mask the resync.
                        }
                    }
                    if (!reloadLeftUnhealedCondition) return;
                } else if (persistedResult.halt) {
                    // Missing-genesis policy 'halt': the operator must reset the
                    // grid manually. Do not fall through to the automatic
                    // structural resync below (docs/GRID_PRICE_INVARIANT.md).
                    bot._warn(
                        `[RECOVERY] Missing-genesis policy='halt' — suppressing the automatic structural ` +
                        `resync for ${reason}. Run a manual grid reset for this bot.`
                    );
                    return;
                }

                const suffix = unmatchedCount > 0 ? ` (${unmatchedCount} unmatched chain order(s))` : '';
                bot._warn(`[RECOVERY] Running structural full grid resync for ${reason}${suffix}`);
                // Same protection as the persisted-grid reload above: the
                // reset's reconcile Phase-2 placement runs for minutes; a
                // fill arriving mid-reset must not start a COW batch whose
                // broadcast overlaps it (commit refusal + duplicate
                // generation orphans). _recoverFromPersistedGrid already
                // incremented and released the counter; increment again
                // for the full-resync branch.
                raiseRecoveryInFlight(bot);
                let resetResult: JsonObj;
                try {
                    // Pool recenter is permission, not a mandate: initializeGrid
                    // only retries when the AMA-relative generation is outside
                    // bounds or cannot produce a two-sided rail at core size.
                    // 'boundary-at-rail-edge' passes it because its preserved
                    // geometry is provably one-sided. 'deferred-hold-stale'
                    // deliberately does not pass the flag: its remedy is the
                    // update-first reconcile onto the existing rail
                    // (retrospective §2.6 #1). If the AMA band cannot generate
                    // any two-sided rail, the containment safety inside
                    // initializeGrid still re-bases on the live pool for a
                    // live-derived startPrice — there is no rail to preserve.
                    const recenterOnLiveMarket = reason === 'spread-stale-persistent'
                        || reason === 'boundary-at-rail-edge';
                    resetResult = await (bot.requestGridReset('rms_structural_grid_resync', {
                        refreshCenterPrice: false,
                        // Structural resync is a chain-read/rebuild; do not let a
                        // fill storm starve it behind the idle cooldown or the
                        // fill-processing lock.
                        skipIdle: true,
                        skipFillLock: true,
                        recenterOnLiveMarket,
                    })) as JsonObj;
                } finally {
                    lowerRecoveryInFlight(bot);
                }
                if (resetResult && bot.manager?._recoveryState) {
                    bot.manager._recoveryState = { ...bot.manager._recoveryState, attemptCount: 0, lastAttemptAt: 0, lastFailureAt: 0 };
                }
            } catch (err) {
                bot._warn(`[RECOVERY] Structural full grid resync failed: ${getErrorMessage(err)}`);
            } finally {
                bot._structuralGridResyncRunning--;
                // Capture/clear the coalesced follow-up before any retry
                // scheduling below re-enters the handler (which would
                // otherwise see this run's stale slot state).
                const followUpResync = !bot._shuttingDown ? bot._structuralGridResyncFollowUp : null;
                bot._structuralGridResyncFollowUp = null;
                if (bot._structuralGridResyncActiveReason === reason) bot._structuralGridResyncActiveReason = null;
                recoveryBroadcastMutex?.release(recoveryBroadcastToken);
                if (bot.manager?._recoveryState) {
                    bot.manager._recoveryState = { ...bot.manager._recoveryState, structuralResyncRequested: false };
                }
                const retryOwnershipResync = bot.manager?._startupOwnershipResyncRetryPending === true
                    && Array.isArray(bot.manager._unmappedStartupOrderIds)
                    && bot.manager._unmappedStartupOrderIds.length > 0
                    && !bot._shuttingDown;
                if (bot.manager) bot.manager._startupOwnershipResyncRetryPending = false;
                if (retryOwnershipResync && typeof bot.manager?.requestStructuralGridResync === 'function') {
                    // Consume the single bounded retry only now that it is
                    // actually scheduled (not at queue time). `applyUnmappedStartupOrderSnapshot`
                    // resets this when a later snapshot proves ownership.
                    if (bot.manager) bot.manager._startupOwnershipResyncRetryUsed = true;
                    void Promise.resolve().then(() => bot.manager!.requestStructuralGridResync!(
                        'startup reconcile left live chain orders unmapped',
                        { orderIds: bot.manager?._unmappedStartupOrderIds || [], source: 'startup-ownership-follow-up' }
                    )).then((result) => {
                        if (result?.skipped) {
                            bot._warn(`[RECOVERY] Ownership follow-up resync was not scheduled (${result.reason || 'request skipped'}); CREATEs remain gated pending a later reconcile.`);
                        }
                    }).catch((retryErr) => {
                        bot._warn(`[RECOVERY] Ownership follow-up resync scheduling failed: ${getErrorMessage(retryErr)}; CREATEs remain gated.`);
                    });
                }
                if (followUpResync && typeof bot.manager?.requestStructuralGridResync === 'function') {
                    scheduleFollowUp(followUpResync);
                }
            }
        };
        // A fresh primary schedule resets the follow-up chain budget; a
        // follow-up schedule (generic marker, or the ownership follow-up's
        // source) does not — preserving the budget across the ownership run
        // also protects a restored generic slot from being overwritten by a
        // newer distinct request during that run. Timer first, then the
        // active-reason stamp, so a throwing setTimeout cannot strand a
        // stale stamp.
        if ((details as Record<string, unknown>)?._followUpResync !== true
            && String(details?.source ?? '') !== 'startup-ownership-follow-up') {
            bot._structuralGridResyncFollowUpChain = 0;
        }
        bot._structuralGridResyncTimer = setTimeout(() => { void runStructuralResync().catch(handleRunFailure); }, 0);
        bot._structuralGridResyncActiveReason = reason;

        return { scheduled: true };
    };
}

/**
 * Get current pipeline signal state for congestion checks.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @returns {PipelineSignals}
 */
function getPipelineSignals(bot: BotLike): PipelineSignals {
    bot.manager?._cleanExpiredLocks?.();
    // Same owner as the gates (INV-FILL-003): raw `> 0` reads an unreadable
    // counter as idle, so telemetry disagreed with every fail-closed gate.
    // Expose the unreadable answer alongside the known flags for diagnosis.
    const inFlight = readBotInFlightFlags(bot);
    return {
        incomingFillQueueLength: bot._incomingFillQueue.length,
        shadowLocks: bot.manager?.getActiveShadowLockCount?.() || 0,
        batchInFlight: inFlight.batchInFlight,
        recoveryInFlight: inFlight.recoveryInFlight,
        livenessOk: inFlight.ok,
        broadcasting: bot.manager?.isBroadcastingActive?.() || false
    };
}

/**
 * Mark that grid activity occurred (updates idle timer).
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {string} [reason='activity']
 */
function markGridActivity(bot: BotLike, reason: string = 'activity') {
    bot._lastGridActivityAt = Date.now();
    bot.manager?.logger?.log?.(`[MAINT-IDLE] Activity observed: ${reason}`, 'debug');
}

/**
 * Manager-owned counters overlaid onto the bot's metrics snapshot. The
 * grid/strategy engines write these on the MANAGER because they have no bot
 * reference. Kept in one function so wiring a new engine-owned counter does not
 * mean copying the `manager ?? bot` fallback again.
 * @param {Object} bot - DEXBot instance
 * @returns {Object} The manager-owned counters, or {} when the manager has none
 */
function managerOwnedCounters(bot: BotLike): Partial<BotMetrics> {
    const mgr = bot.manager?._metrics;
    if (!mgr) return {};
    return {
        boundaryDriftExceedsWindowCount: mgr.boundaryDriftExceedsWindowCount ?? bot._metrics.boundaryDriftExceedsWindowCount,
        spreadCorrectionRefusedCount: mgr.spreadCorrectionRefusedCount ?? bot._metrics.spreadCorrectionRefusedCount,
        spreadCorrectionRefusalCauses: mgr.spreadCorrectionRefusalCauses ?? bot._metrics.spreadCorrectionRefusalCauses,
        spreadCorrectionRetryCount: mgr.spreadCorrectionRetryCount ?? bot._metrics.spreadCorrectionRetryCount,
        duplicateOrphanCancelUnverifiedCount: mgr.duplicateOrphanCancelUnverifiedCount ?? bot._metrics.duplicateOrphanCancelUnverifiedCount,
        counterOrdersOwedCount: mgr.counterOrdersOwedCount ?? bot._metrics.counterOrdersOwedCount,
        counterOrdersPlacedCount: mgr.counterOrdersPlacedCount ?? bot._metrics.counterOrdersPlacedCount,
        counterDebtSlotsCount: mgr.counterDebtSlotsCount ?? bot._metrics.counterDebtSlotsCount,
        foreignFillSkippedCount: mgr.foreignFillSkippedCount ?? bot._metrics.foreignFillSkippedCount,
        unmatchedResolvedInSamePassCount: mgr.unmatchedResolvedInSamePassCount ?? bot._metrics.unmatchedResolvedInSamePassCount
    };
}

/**
 * Get current metrics for monitoring and debugging.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @returns {Object}
 */
function getMetrics(bot: BotLike) {
    bot.manager?._cleanExpiredLocks?.();
    const unmatched = Array.isArray(bot.manager?._lastUnmatchedChainOrders)
        ? bot.manager._lastUnmatchedChainOrders
        : [];
    const bootstrapFundDrift = bot.manager?._bootstrapFundDrift;
    const blockedCycles = normalizeNonNegativeFiniteNumber(bootstrapFundDrift?.blockedCycles);
    const rawEscalatedAt = bootstrapFundDrift?.escalatedAt;
    const escalatedAt = typeof rawEscalatedAt === 'number' && Number.isFinite(rawEscalatedAt)
        ? rawEscalatedAt
        : null;
    const escalated = blockedCycles >= BOOTSTRAP_FUND_DRIFT_ESCALATE_CYCLES && escalatedAt !== null;
    // Deliberate holds (reason suffixed `-deferred`) never block the pipeline,
    // but they DO lock funds until an operator clears them. Surface the split
    // so the permanent holds are visible in status/metrics instead of only in
    // per-order sync logs.
    const heldUnmatched = unmatched.filter((u) => isNonBlockingUnmatchedOrder(u));
    return {
        ...bot._metrics,
        // Counters written by the grid/strategy engines on the MANAGER's metrics
        // object (those engines have no bot reference). Overlay them here so
        // they are actually surfaced by getMetrics(). Single wiring point: add
        // a new engine-owned counter here, not as another inline fallback.
        ...managerOwnedCounters(bot),
        queueDepth: bot._incomingFillQueue.length,
        // Unreadable liveness is NOT a quiet pipeline (INV-FILL-003): surface
        // the owner's answer so the metrics snapshot / shutdown log cannot
        // report an idle bot while gates defer on `ok: false`.
        pipelineLivenessOk: readBotInFlightFlags(bot).ok,
        fillProcessingLockActive: bot.manager?._fillProcessingLock?.isLocked() || false,
        divergenceLockActive: bot.manager?._divergenceLock?.isLocked() || false,
        shadowLocksActive: bot.manager?.getActiveShadowLockCount?.() || 0,
        recoveryExhaustedAt: bot.manager?._recoveryExhaustedAt || null,
        bootstrapFundDrift: bootstrapFundDrift
            ? {
                reason: bootstrapFundDrift.reason,
                detectedAt: normalizeNonNegativeFiniteNumber(bootstrapFundDrift.detectedAt),
                blockedCycles,
                escalated,
                escalatedAt,
            }
            : null,
        recentFillsTracked: bot._recentlyProcessedFills.size,
        unmatchedChainOrders: unmatched.length,
        heldChainOrders: heldUnmatched.length,
        blockingChainOrders: unmatched.length - heldUnmatched.length
    };
}

/**
 * Read open orders from chain, sync with local state, and process any fills found.
 * Self-guarding wrapper: every path here mutates grid state and can broadcast a
 * rebalance (via _processFillsWithBatching), so it must never run concurrently
 * with the fill consumer. acquireIfNotHeld serializes an unlocked caller through
 * _fillProcessingLock while letting a caller that already holds the lock (e.g.
 * the fill pipeline or grid maintenance) run the impl directly — a future caller
 * that forgets to take the lock is serialized instead of silently bypassing it.
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {string} tag - Context label for logging
 * @returns {Promise<Object>}
 */
async function syncOpenOrdersAndProcessFills(bot: BotLike, tag: string) {
    return acquireIfNotHeld(bot.manager?._fillProcessingLock, () =>
        syncOpenOrdersAndProcessFillsImpl(bot, tag)
    );
}

/**
 * Read open orders from chain, sync with local state, and process any fills found.
 * Implementation — callers MUST already hold _fillProcessingLock (see wrapper).
 * @param {import('./dexbot_class.js').DEXBot} bot
 * @param {string} tag - Context label for logging
 * @returns {Promise<Object>}
 */
async function syncOpenOrdersAndProcessFillsImpl(bot: BotLike, tag: string) {
    if (!bot.accountId || bot.config?.dryRun) {
        return { syncResult: null, aborted: false, hasUnmatched: 0, openOrders: null };
    }
    try {
        // Truncated-read guard: syncing on a partial get_full_accounts window
        // would virtualize live ACTIVE slots (pass-1 phantom cleanup) and
        // re-create them as duplicates. Defer to a clean read — fill
        // subscription events keep the bot responsive in the meantime.
        const firstRead = await readOpenOrdersGuarded(chainOrders, bot.accountId, {
            log: (message: string, level?: string) => bot._log(message, level),
            label: 'SYNC-CHAIN',
            detail: `during ${tag}`,
        });
        if (firstRead === null) {
            return { syncResult: null, aborted: false, hasUnmatched: 0, openOrders: null };
        }
        let openOrders = firstRead;
        const syncResult = await bot.manager.synchronizeWithChain(
            openOrders,
            'readOpenOrders'
        );
        let aborted = false;
        if (syncResult?.filledOrders?.length > 0) {
            bot._refreshDynamicWeightDistribution(`${tag} sync-fill`);
            bot._log(`[SYNC-CHAIN] ${syncResult.filledOrders.length} filled order(s) found during ${tag}`, 'info');
            const batchResult = await bot._processFillsWithBatching(
                syncResult.filledOrders,
                new Set(),
                `${tag} sync-fill`,
                { isReplay: true }
            );
            if (!batchResult?.aborted) {
                // Reassign the returned snapshot to the post-fill re-read: the
                // caller feeds openOrders into reconcileGridOrders, which must
                // see the freshest chain state, not the pre-fill first read.
                const reReadOrders = await readOpenOrdersGuarded(chainOrders, bot.accountId, {
                    log: (message: string, level?: string) => bot._log(message, level),
                    label: 'SYNC-CHAIN',
                    detail: `post-fill re-read during ${tag}`,
                });
                if (reReadOrders !== null) {
                    openOrders = reReadOrders;
                    await bot.manager.synchronizeWithChain(openOrders, 'readOpenOrders');
                }
            } else {
                aborted = true;
            }
        }
        const hasUnmatched = syncResult?.unmatchedChainOrders?.length || 0;
        return { syncResult, aborted, hasUnmatched, openOrders };
    } catch (err) {
        bot._warn(`[SYNC-CHAIN] Open-orders sync failed during ${tag}: ${getErrorMessage(err)}`);
        return { syncResult: null, aborted: true, hasUnmatched: -1, openOrders: null };
    }
}
export { loadBotsConfigSnapshot, isWrapperAdapterOwner, checkAndApplyBotConfigChanges, buildBotConfigFingerprint, refreshDynamicWeightDistribution, performGridResync, scheduleDeferredGridResync, scheduleMaintenanceAfterIdle, updateBotGridResetMetadata, handlePendingTriggerReset, setupTriggerFileDetection, performPeriodicGridChecks, isOpenOrdersSyncLoopEnabled, startOpenOrdersSyncLoop, stopOpenOrdersSyncLoop, setupBlockchainFetchInterval, stopBlockchainFetchInterval, setupBotsConfigPollInterval, stopBotsConfigPollInterval, executeMaintenanceLogic, getTargetedSyncReason, maybeRunTargetedDriftReconciliation, countLiveEdgeOrders, cancelDustOrders, isOrderDoesNotExistError, runGridMaintenance, releaseMarketAdapterRuntime, syncMarketAdapterOnPeriodicConfigCheck, usesAmaGridPrice, runDustHealthCheck, setupDustHealthCheckInterval, requestGridReset, wireStructuralGridResyncRequest, getPipelineSignals, markGridActivity, getMetrics, syncOpenOrdersAndProcessFills, shouldDeferMaintenanceForBroadcast, checkGridLockHoldDuration, checkPipelineInFlightWatchdogs };


export default {
    refreshDynamicWeightDistribution,
    performGridResync,
    handlePendingTriggerReset,
    setupTriggerFileDetection,
    performPeriodicGridChecks,
    scheduleSpreadRecheck,
    isOpenOrdersSyncLoopEnabled,
    startOpenOrdersSyncLoop,
    stopOpenOrdersSyncLoop,
    setupBlockchainFetchInterval,
    stopBlockchainFetchInterval,
    setupBotsConfigPollInterval,
    stopBotsConfigPollInterval,
    executeMaintenanceLogic,
    cancelDustOrders,
    runGridMaintenance,
    releaseMarketAdapterRuntime,
    runDustHealthCheck,
    setupDustHealthCheckInterval,
    requestGridReset,
    wireStructuralGridResyncRequest,
    getPipelineSignals,
    markGridActivity,
    getMetrics,
    syncOpenOrdersAndProcessFills,
    checkPipelineInFlightWatchdogs,
    _internalDeferredHold: { logDeferredHoldSummary, describeDeferredHolds, considerDeferredHoldEscalation },
};
