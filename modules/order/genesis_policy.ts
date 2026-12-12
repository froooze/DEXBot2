/**
 * modules/order/genesis_policy.ts - Genesis (price-ladder) establishment policy
 *
 * The genesis ladder is the ONLY authoritative price for a slot
 * (docs/GRID_PRICE_INVARIANT.md, INV-GRID-004). A grid whose genesis is
 * missing is therefore not a degraded grid -- it is an undefined one: every
 * consumer that reads `priceForSlot(idx, genesis)` has no authority for a
 * slot's price (nearest-slot adoption, the materialize descriptor-price
 * fallback, edge anchoring, the `isSlotInRail` fail-open), and that is
 * precisely the state on which an off-grid price became grid evidence and got
 * re-emitted. The tolerance matcher that used to cover it has been removed:
 * E2 refuses to sync such a grid and asks for the resync that re-derives the
 * ladder.
 *
 * This module owns the single decision "can this snapshot have a ladder?",
 * used by:
 *   - `grid.loadGrid`            (E1, source choke point)
 *   - `dexbot_startup_runtime`   (E3, startup gate before the first sync)
 *   - `order/sync_engine`        (E2, defence-in-depth at the sync entry)
 * plus the persisted pricing-row readers (`scripts/analyze-orders` reads
 * the generation basis via `resolvePersistedGridBasis`).
 *
 * See docs/GRID_PRICE_INVARIANT.md for the trigger taxonomy (T1-T4) and the
 * option analysis that produced the fail-closed policy implemented here.
 *
 * Policy (GRID_LIMITS.MISSING_GENESIS_POLICY, default 'rebuild'):
 *   'rebuild' - refuse the genesis-less snapshot and rebuild a clean ladder
 *               through the existing resync machinery (initializeGrid /
 *               recalculateGrid, which re-derive prices and reconcile
 *               update-first so only true surplus is cancelled).
 *   'halt'    - refuse to start; a human must run a manual grid reset.
 *
 * Deliberately NOT implemented (rejected in the analysis): adopting the
 * config-derived ladder despite a >50% slot mismatch. That mass-virtualizes
 * live order tracking and persists a genesis the live grid does not match --
 * Option D ("always accept") in the paper, rejected as corruption risk.
 */

import { GRID_LIMITS } from '../constants.js';
import type { GridConfig } from '../types.js';
import { isUnknownRecord } from '../types.js';
import type { GridGenesis } from './utils/math.js';
import { getErrorMessage } from '../utils/errors.js';
import type { OrderManagerLike } from '../types.js';
import {
    assertSlotPriceInvariant,
    buildGenesisFromPriceLevels,
    calculateGapSlots,
    derivePriceLevels
} from './utils/math.js';

/** Why no ladder could be attached to a snapshot (paper T2-T4). */
export const MISSING_GENESIS_REASON = {
    /** T2: the config-derived rail disagrees with >MISSING_GENESIS_MISMATCH_RATIO of the slots. */
    SLOT_MISMATCH: 'slot_mismatch',
    /** T3: startPrice/minPrice/maxPrice/incrementPercent are not finite numbers. */
    NON_FINITE_CONFIG: 'non_finite_config',
    /** T4: the migration ladder build threw. */
    MIGRATION_FAILED: 'migration_failed'
} as const;

export const ON_MISSING_GENESIS = {
    REBUILD: 'rebuild',
    HALT: 'halt'
} as const;

type OnMissingGenesisPolicy = (typeof ON_MISSING_GENESIS)[keyof typeof ON_MISSING_GENESIS];

/**
 * Thrown by `loadGrid` (and the startup gate) when a snapshot carries orders
 * but no usable ladder. Carries the policy so each caller can route the same
 * fault to the right response without re-deciding it:
 *   - 'rebuild' -> caller rebuilds (startup regenerates, recovery reload
 *                  fails closed into the structural resync, price-match resume
 *                  reports "not resumed" and the caller regenerates)
 *   - 'halt'    -> caller aborts startup
 */
export class MissingGenesisError extends Error {
    public readonly reason: string;
    public readonly detail: string;
    public readonly policy: OnMissingGenesisPolicy;
    public readonly mismatchRatio: number | null;

    constructor(
        reason: string,
        detail: string,
        policy: OnMissingGenesisPolicy,
        mismatchRatio: number | null = null
    ) {
        super(
            `[GENESIS] Persisted grid has no usable price ladder (${reason}: ${detail}); ` +
            `missing-genesis policy='${policy}'`
        );
        this.name = 'MissingGenesisError';
        this.reason = reason;
        this.detail = detail;
        this.policy = policy;
        this.mismatchRatio = mismatchRatio;
    }
}

/** True for a MissingGenesisError, including across module/realm duplication. */
export function isMissingGenesisError(err: unknown): err is MissingGenesisError {
    if (err instanceof MissingGenesisError) return true;
    if (!err || typeof err !== 'object') return false;
    const candidate = err as { name?: unknown; reason?: unknown };
    return candidate.name === 'MissingGenesisError' && typeof candidate.reason === 'string';
}

/**
 * True when `genesis` is a usable ladder: a non-empty priceLevels array. The
 * hash is deliberately not required here -- a tampered hash is warned about
 * and the ladder is still used for validation (the pre-existing contract), and
 * the persisted-row schema check lives at the source (`AccountOrders.loadGenesis`).
 */
export function hasGenesisLadder(genesis: unknown): genesis is GridGenesis {
    return !!genesis && isUnknownRecord(genesis) && Array.isArray(genesis.priceLevels) && genesis.priceLevels.length > 0;
}

/**
 * Resolve the configured missing-genesis policy.
 * Unknown/absent values fall back to the default ('rebuild'); only an explicit
 * 'halt' opts into manual intervention.
 * @param {unknown} config - Bot/manager config (reads `gridLimits.MISSING_GENESIS_POLICY`).
 * @returns {OnMissingGenesisPolicy}
 */
export function resolveOnMissingGenesisPolicy(config: GridConfig | null | undefined): OnMissingGenesisPolicy {
    const raw = config?.gridLimits?.MISSING_GENESIS_POLICY ?? GRID_LIMITS.MISSING_GENESIS_POLICY;
    const normalized = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    return normalized === ON_MISSING_GENESIS.HALT ? ON_MISSING_GENESIS.HALT : ON_MISSING_GENESIS.REBUILD;
}

/** Ratio of persisted slots above which a config-derived rail is refused. */
export function resolveMismatchRatioLimit(config: GridConfig | null | undefined): number {
    const raw = Number(config?.gridLimits?.MISSING_GENESIS_MISMATCH_RATIO);
    if (Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
    return Number(GRID_LIMITS.MISSING_GENESIS_MISMATCH_RATIO);
}

/**
 * Build the migration ladder from the LIVE geometric rail
 * (startPrice/minPrice/maxPrice/incrementPercent). The geometry itself comes
 * from `derivePriceLevels` (modules/order/utils/math.ts), the same function
 * `createOrderGrid` uses, so a migrated ladder cannot drift from a fresh build
 * of the same config.
 *
 * Persisted slot prices are deliberately NOT used as the source: a truncated
 * persisted array would permanently shrink the ladder.
 * @returns {{ok: true, genesis: any} | {ok: false, reason: string, detail: string}}
 */
export function buildGenesisFromLiveRail(config: GridConfig | null | undefined): { ok: true; genesis: GridGenesis } | { ok: false; reason: string; detail: string } {
    const startPrice = Number(config?.startPrice);
    const minPrice = Number(config?.minPrice);
    const maxPrice = Number(config?.maxPrice);
    const incPct = Number(config?.incrementPercent);

    const nonFinite = ([
        ['startPrice', config?.startPrice],
        ['minPrice', config?.minPrice],
        ['maxPrice', config?.maxPrice],
        ['incrementPercent', config?.incrementPercent]
    ] as Array<[string, unknown]>).filter(([, v]) => !Number.isFinite(Number(v)))
        .map(([k, v]) => `${k}=${JSON.stringify(v)}`);

    if (nonFinite.length > 0) {
        return {
            ok: false,
            reason: MISSING_GENESIS_REASON.NON_FINITE_CONFIG,
            detail: `grid rail config is not numeric (${nonFinite.join(', ')}); ` +
                `an unresolved price mode (e.g. "pool") must be derived by initializeGrid before a ladder can be built`
        };
    }

    try {
        // Same geometry as createOrderGrid (one shared source), so the migrated
        // ladder matches what a fresh build would produce for this config.
        const priceLevels = derivePriceLevels(startPrice, minPrice, maxPrice, incPct);
        const gapSlotsForGenesis = calculateGapSlots(incPct, config?.targetSpreadPercent, config?.gridLimits);
        return { ok: true, genesis: buildGenesisFromPriceLevels(startPrice, incPct, gapSlotsForGenesis, priceLevels) };
    } catch (e) {
        return {
            ok: false,
            reason: MISSING_GENESIS_REASON.MIGRATION_FAILED,
            detail: `ladder build threw: ${getErrorMessage(e)}`
        };
    }
}

type GenesisResolution =
    | { ok: true; genesis: GridGenesis | null; source: 'persisted' | 'in_memory' | 'migration' }
    | { ok: false; reason: string; detail: string; mismatchRatio: number | null };

/**
 * The single "can this snapshot have a ladder?" decision.
 *
 * Resolution order:
 *   1. explicit `genesisInput` (persisted snapshot row)  -> T1 path
 *   2. `managerGenesis` (an in-process rebuild)            -> adopted as-is
 *   3. migration: build from the live config rail, then CROSS-CHECK it
 *      against the persisted slots. Adopt only while the mismatch ratio stays
 *      at or below `MISSING_GENESIS_MISMATCH_RATIO` (T1); above it the config
 *      was edited since the snapshot and the derived rail is a different
 *      generation (T2) -> refused.
 *
 * Non-numeric config (T3) and a throwing build (T4) are refused too. Nothing
 * here mutates the manager or the grid -- callers decide what to do with a
 * refusal (log + throw), which is what lets the startup gate evaluate the same
 * verdict before it commits to a resume.
 *
 * @param {Object} params
 * @param {unknown} params.config - Live bot/manager config.
 * @param {unknown[]} params.grid - Persisted grid array (may be empty).
 * @param {unknown} [params.genesisInput] - Genesis supplied by the caller (snapshot row).
 * @param {unknown} [params.managerGenesis] - In-memory `manager._genesis`.
 * @param {(msg: string, level?: string) => void} [params.log] - Logger sink for the cross-check verdict.
 * @param {string} [params.validationMode] - 'log' | 'enforce', for the warning text only.
 * @returns {GenesisResolution}
 */
export function resolvePersistedGenesis({
    config,
    grid,
    genesisInput = null,
    managerGenesis = null,
    log,
    validationMode = 'log'
}: {
    config: GridConfig | null;
    grid: unknown;
    genesisInput?: unknown;
    managerGenesis?: unknown;
    log?: (msg: string, level?: string) => void;
    validationMode?: string;
}): GenesisResolution {
    const slots: unknown[] = Array.isArray(grid) ? grid : [];
    const emit = (msg: string, level: string = 'warn') => { try { log?.(msg, level); } catch { /* logging must never fail the load */ } };

    if (hasGenesisLadder(genesisInput)) {
        return { ok: true, genesis: genesisInput, source: 'persisted' };
    }
    if (hasGenesisLadder(managerGenesis)) {
        return { ok: true, genesis: managerGenesis, source: 'in_memory' };
    }
    // No orders on the snapshot: there is nothing to price-match, so a missing
    // ladder is not a fault (the fresh grid build establishes it).
    if (slots.length === 0) {
        return { ok: true, genesis: null, source: 'migration' };
    }

    const built = buildGenesisFromLiveRail(config);
    if (!built.ok) {
        // strictNullChecks:false (tests build) does not discriminate this union,
        // so name the failure shape explicitly.
        const failure = built as { reason: string; detail: string };
        emit(
            `[GENESIS] Cannot migrate the persisted grid: ${failure.detail} — ` +
            `no ladder available, refusing to load the snapshot without one`,
            'error'
        );
        return { ok: false, reason: failure.reason, detail: failure.detail, mismatchRatio: null };
    }

    // Cross-check the derived rail against the persisted slots. A user who
    // edited startPrice/min/max/increment across restarts gets a rail the live
    // grid does not match: adopting it would mass-virtualize tracking (enforce)
    // or flood the log (log) and persist a mismatched genesis.
    let mismatchCount = 0;
    for (const slot of slots) {
        try { assertSlotPriceInvariant(slot, built.genesis); } catch { mismatchCount++; }
    }
    const mismatchRatio = slots.length > 0 ? mismatchCount / slots.length : 0;
    const ratioLimit = resolveMismatchRatioLimit(config);
    if (mismatchRatio > ratioLimit) {
        emit(
            `[GENESIS] Migration: ${mismatchCount}/${slots.length} slots mismatch new-config rail ` +
            `(ratio ${mismatchRatio.toFixed(2)} > ${ratioLimit}) — config may have changed since snapshot; ` +
            `NOT adopting migration genesis (validation would ${validationMode === 'enforce' ? 'mass-virtualize' : 'be noisy'})`,
            'warn'
        );
        return {
            ok: false,
            reason: MISSING_GENESIS_REASON.SLOT_MISMATCH,
            detail: `${mismatchCount}/${slots.length} slots mismatch the config-derived rail ` +
                `(ratio ${mismatchRatio.toFixed(2)} > ${ratioLimit}) — the config was edited since the snapshot, ` +
                `so the derived rail is a different generation`,
            mismatchRatio
        };
    }

    if (mismatchCount > 0) {
        emit(
            `[GENESIS] Migration: ${mismatchCount}/${slots.length} slots mismatch new-config rail — ` +
            `will be logged${validationMode === 'enforce' ? '/virtualized' : ''} on next load`,
            'warn'
        );
    }
    return { ok: true, genesis: built.genesis, source: 'migration' };
}

/**
 * Build the fault object for a refused snapshot, recording the policy and the
 * reason on the manager for observability (the soft half of the enforcement:
 * a counter/log is what tells an operator T2-T4 ever fire in the wild).
 * @param {unknown} manager
 * @param {{reason: string, detail: string, mismatchRatio: number | null}} fault
 * @returns {MissingGenesisError}
 */
export function recordMissingGenesisFault(manager: OrderManagerLike, fault: { reason: string; detail: string; mismatchRatio: number | null }): MissingGenesisError {
    const policy = resolveOnMissingGenesisPolicy(manager?.config);
    try {
        manager._missingGenesis = {
            reason: fault.reason,
            detail: fault.detail,
            mismatchRatio: fault.mismatchRatio ?? null,
            policy,
            at: Date.now()
        };
    } catch { /* frozen/absent manager field must not mask the refusal */ }
    const guidance = policy === ON_MISSING_GENESIS.HALT
        ? 'refusing to load the snapshot — run a manual grid reset for this bot ' +
          '(or set gridLimits.MISSING_GENESIS_POLICY=rebuild to auto-rebuild instead)'
        : 'refusing to load the snapshot — the caller must rebuild a clean price ladder ' +
          'from live config before syncing';
    manager?.logger?.log?.(
        `[GENESIS] No usable price ladder for the persisted grid (${fault.reason}: ${fault.detail}); ${guidance}`,
        'error'
    );
    return new MissingGenesisError(fault.reason, fault.detail, policy, fault.mismatchRatio ?? null);
}

// =============================================================================
// Pricing-geometry signature (mode-transition detection)
//
// The persisted snapshot historically carried slots + genesis ladder but no
// record of the OPERATOR pricing inputs the generation was built from.
// Switching startPrice live<->numeric, gridPrice source/preset, bounds, or
// the range-scaling whitelist across a restart was therefore invisible: the
// startup resume matched order ids, maintenance RMS compared sizes of the
// loaded grid against itself, and the old rail kept trading until an
// unrelated trigger regenerated it (docs/ORDER_ENGINE_POST_1.0_RETROSPECTIVE
// §9.17 Stages 0-2).
//
// The signature is deliberately OPERATOR-INPUT ONLY: canonical raw
// startPrice/gridPrice/min/max/increment/spread/core/edge inputs plus the
// generation-time range-scaling whitelist flag. Market-varying values (AMA
// center, pool price, slope factor, offset, resolved bounds) are excluded by
// design — including them would rebuild on every restart. One pure builder
// serves generation stamping, the startup gate, and the recovery reload, so
// the three callers cannot drift (retrospective R3.5).
// =============================================================================

export interface PricingSignature {
    v: 1;
    /** Canonical startPrice: `n:<value>` for a numeric pin, `live:<mode>` otherwise (grid predicate). */
    start: string;
    /** Canonical gridPrice: `n:<value>`, `s:<mode>`, or `__start__` when unset (falls back to startPrice). */
    gridPrice: string;
    /** Canonical raw minPrice input (`n:<value>` / `s:<text>` / `__unset__`). */
    minPrice: string;
    /** Canonical raw maxPrice input (`n:<value>` / `s:<text>` / `__unset__`). */
    maxPrice: string;
    incrementPercent: number | null;
    targetSpreadPercent: number | null;
    /** Canonical JSON of the raw coreOrders input, or `__unset__`. */
    coreOrders: string;
    /** Canonical JSON of the raw edgeOrders input, or `__unset__`. */
    edgeOrders: string;
    /** Range-scaling whitelist flag at generation time. */
    asymmetricBounds: boolean;
}

const PRICING_SIGNATURE_FIELDS = [
    'start', 'gridPrice', 'minPrice', 'maxPrice',
    'incrementPercent', 'targetSpreadPercent', 'coreOrders', 'edgeOrders', 'asymmetricBounds'
] as const;

function stableSignatureJson(value: unknown): string {
    if (value === null || value === undefined) return '__unset__';
    if (typeof value === 'number') return Number.isFinite(value) ? String(Object.is(value, -0) ? 0 : value) : 'null';
    if (typeof value === 'string') return JSON.stringify(value.trim().toLowerCase());
    if (Array.isArray(value)) return `[${value.map((entry) => stableSignatureJson(entry)).join(',')}]`;
    if (typeof value === 'object') {
        const keys = Object.keys(value as Record<string, unknown>).sort();
        return `{${keys.map((key) => `${JSON.stringify(key)}:${stableSignatureJson((value as Record<string, unknown>)[key])}`).join(',')}}`;
    }
    return JSON.stringify(String(value));
}

function canonicalPriceInput(value: unknown): string {
    if (typeof value === 'number' && !Number.isNaN(value)) {
        return `n:${Object.is(value, -0) ? '0' : String(value)}`;
    }
    if (typeof value === 'string') {
        const text = value.trim().toLowerCase();
        return text.length > 0 ? `s:${text}` : '__unset__';
    }
    if (value === null || value === undefined) return '__unset__';
    return stableSignatureJson(value);
}

function canonicalStartInput(config: Record<string, unknown> | null | undefined): string {
    const raw = config?.startPrice;
    // Same predicate initializeGrid uses: anything that is not a number
    // (or is NaN) is live-derived; the derivation mode then governs.
    if (typeof raw === 'number' && !Number.isNaN(raw)) {
        return `n:${Object.is(raw, -0) ? '0' : String(raw)}`;
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
        return `live:${raw.trim().toLowerCase()}`;
    }
    const fallback = typeof config?.priceMode === 'string' && config.priceMode.trim().length > 0
        ? config.priceMode.trim().toLowerCase()
        : 'auto';
    return `live:${fallback}`;
}

function canonicalGridPriceInput(config: Record<string, unknown> | null | undefined): string {
    const raw = config?.gridPrice;
    if (typeof raw === 'number' && !Number.isNaN(raw)) {
        return `n:${Object.is(raw, -0) ? '0' : String(raw)}`;
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
        return `s:${raw.trim().toLowerCase()}`;
    }
    if (raw === null || raw === undefined) return '__start__';
    return stableSignatureJson(raw);
}

function canonicalPercentInput(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const num = Number(value);
    return Number.isFinite(num) ? (Object.is(num, -0) ? 0 : num) : null;
}

/**
 * Build the pricing-geometry signature for one config view. `config` must be
 * the RAW operator view (see resolveLivePricingConfigView): after a grid
 * generation, manager.config.startPrice/minPrice/maxPrice hold resolved
 * numerics and would signature-match neither the stamp nor a fresh start.
 * @param {unknown} config - Raw bot/manager config (or a generation-time view).
 * @param {{ asymmetricBoundsWhitelisted?: unknown }} [options] - Whitelist flag read by the (node-side) caller.
 */
export function buildPricingSignature(
    config: Record<string, unknown> | null | undefined,
    options: { asymmetricBoundsWhitelisted?: unknown } = {}
): PricingSignature {
    const cfg = config ?? {};
    return {
        v: 1,
        start: canonicalStartInput(cfg),
        gridPrice: canonicalGridPriceInput(cfg),
        minPrice: canonicalPriceInput(cfg.minPrice),
        maxPrice: canonicalPriceInput(cfg.maxPrice),
        incrementPercent: canonicalPercentInput(cfg.incrementPercent),
        targetSpreadPercent: canonicalPercentInput(cfg.targetSpreadPercent),
        coreOrders: stableSignatureJson(cfg.coreOrders),
        edgeOrders: stableSignatureJson(cfg.edgeOrders),
        asymmetricBounds: options.asymmetricBoundsWhitelisted === true
    };
}

/**
 * Validate/normalize a persisted signature row. Returns null for anything
 * malformed or from an unknown version — callers treat null as UNKNOWN
 * (legacy snapshot: resume + warn), never as a mismatch.
 */
export function normalizePricingSignature(raw: unknown): PricingSignature | null {
    if (!raw || typeof raw !== 'object') return null;
    const rec = raw as Record<string, unknown>;
    if (rec.v !== 1) return null;
    for (const field of ['start', 'gridPrice', 'minPrice', 'maxPrice', 'coreOrders', 'edgeOrders'] as const) {
        if (typeof rec[field] !== 'string') return null;
    }
    for (const field of ['incrementPercent', 'targetSpreadPercent'] as const) {
        if (rec[field] !== null && rec[field] !== undefined && !Number.isFinite(Number(rec[field]))) return null;
    }
    if (typeof rec.asymmetricBounds !== 'boolean') return null;
    return {
        v: 1,
        start: rec.start as string,
        gridPrice: rec.gridPrice as string,
        minPrice: rec.minPrice as string,
        maxPrice: rec.maxPrice as string,
        incrementPercent: rec.incrementPercent === null || rec.incrementPercent === undefined ? null : Number(rec.incrementPercent),
        targetSpreadPercent: rec.targetSpreadPercent === null || rec.targetSpreadPercent === undefined ? null : Number(rec.targetSpreadPercent),
        coreOrders: rec.coreOrders as string,
        edgeOrders: rec.edgeOrders as string,
        asymmetricBounds: rec.asymmetricBounds as boolean
    };
}

/**
 * Was a persisted grid generation market-based (the live-market retry
 * pass) rather than the normal AMA-based first pass? Reads the persisted
 * debug-config view written by persistGridSnapshot (system.ts), the
 * writer-side counterpart of this reader.
 *
 * The explicit `recenteredOnLiveMarket` basis flag (recorded in the
 * pricing context at generation time) is authoritative when present.
 * Legacy snapshots predate the flag: for a range-scaling-whitelisted bot
 * they are recognized by the pricing-context fields being present while
 * `rangeScalingFactor` is null — the AMA first pass always records its
 * applied tilt factor, and only the retry (tilt removed) records null.
 * The whitelist scope keeps plain AMA grids of non-whitelisted bots
 * (factor null by design) from being mislabeled market-based. Callers
 * pass the flag (same pattern as buildLivePricingSignature) so this
 * stays a pure, IO-free predicate over the persisted row.
 * `resolvePersistedGridBasis` below is the tri-state form: rows with no
 * usable basis evidence (junk flag, or the pricing fields absent entirely
 * — a restore-persist that never recorded them) are `unknown`, never
 * guessed into the AMA bucket. Boolean callers derive
 * `basis === 'market'` from the one tri-state result.
 */
/** Generation basis of a persisted grid snapshot. `unknown` means the row
 * carries no usable basis evidence (e.g. persisted by a restore path that
 * never recorded it) — displays must not present it as AMA-based. */
export type PersistedGridBasis = 'ama' | 'market' | 'unknown';

export function resolvePersistedGridBasis(persistedConfig: unknown, asymmetricBoundsWhitelisted: boolean): PersistedGridBasis {
    if (!isUnknownRecord(persistedConfig)) return 'unknown';
    const flag = persistedConfig.recenteredOnLiveMarket;
    if (flag !== undefined) {
        if (flag === true) return 'market';
        if (flag === false) return 'ama';
        return 'unknown';
    }
    const factor = persistedConfig.rangeScalingFactor;
    if (factor === undefined) return 'unknown';
    if (typeof factor === 'number' && Number.isFinite(factor)) return 'ama';
    if (factor !== null) return 'unknown';
    // Null tilt factor: the retry records null, but so does every plain AMA
    // generation of a non-whitelisted bot. The configured bounds are only
    // persisted together with the factor by a generation-time pricing
    // context, so their absence means this row never recorded a basis.
    if (persistedConfig.configuredMinPrice === undefined
        || persistedConfig.configuredMaxPrice === undefined) {
        return 'unknown';
    }
    return asymmetricBoundsWhitelisted === true ? 'market' : 'ama';
}

/**
 * Does a recorded pricing context describe the CURRENT config's resolved
 * startPrice? The one recovery predicate shared by initializeGrid's entry
 * (grid.ts) and `resolveLivePricingConfigView` below: initializeGrid
 * replaces config.startPrice with the derived number, so a second call
 * without a config reload would look fixed-numeric unless the context's
 * raw operator inputs are restored — but only when the numeric now in
 * config is exactly the number that context resolved to.
 */
export function pricingHintApplies(
    pricingContext: unknown,
    currentStartPrice: unknown
): boolean {
    if (!pricingContext || typeof pricingContext !== 'object') return false;
    if (!('startPriceRaw' in pricingContext)) return false;
    if (typeof currentStartPrice !== 'number') return false;
    const pricing = pricingContext as { startPriceResolved?: unknown };
    return Number(currentStartPrice) === Number(pricing.startPriceResolved);
}

/**
 * Fold a reloaded bots.json entry into a recorded pricing context, PER
 * KEY: keys the entry defines replace their context fields; keys it omits
 * keep theirs (the merged config retains runtime-resolved numerics for
 * omitted keys, so their hint fields remain the valid recovery source).
 * Clearing the whole hint when ANY pricing key is present would strand
 * the omitted ones — a live-derived bot whose entry redefined only
 * minPrice would read as a fixed numeric pin at its derived startPrice.
 * For a redefined startPrice the resolved value is recorded only when
 * the entry value is itself numeric (a string mode never matches the
 * numeric recovery predicate, by construction).
 */
export function applyPricingKeyReloadToContext(
    pricingContext: Record<string, unknown> | null | undefined,
    entry: Record<string, unknown> | null | undefined
): void {
    if (!pricingContext || !entry || typeof entry !== 'object') return;
    const has = (key: string) => Object.prototype.hasOwnProperty.call(entry, key);
    if (has('minPrice')) {
        pricingContext.configuredMinPrice = entry.minPrice;
        // Per-key resolved marker (mirrors startPriceResolved): a numeric
        // redefinition records itself, a string mode records no numeric
        // resolved value so it can never match a retained numeric config.
        pricingContext.minPriceResolved = typeof entry.minPrice === 'number' ? entry.minPrice : Number.NaN;
    }
    if (has('maxPrice')) {
        pricingContext.configuredMaxPrice = entry.maxPrice;
        pricingContext.maxPriceResolved = typeof entry.maxPrice === 'number' ? entry.maxPrice : Number.NaN;
    }
    if (has('startPrice')) {
        pricingContext.startPriceRaw = entry.startPrice;
        pricingContext.startPriceResolved = typeof entry.startPrice === 'number' ? entry.startPrice : Number.NaN;
    }
}

/**
 * Per-key recovery values a recorded pricing context can restore into a
 * config, keyed by which raw operator inputs the current config values
 * still are the resolved forms of. startPrice recovers only under the
 * numeric-match predicate above (`pricingHintApplies`); min/max recover
 * independently when the config still holds exactly the numeric bound
 * the context resolved to (`minPriceResolved`/`maxPriceResolved`,
 * recorded at generation) — so a reload that redefines startPrice as a
 * string mode does not strand omitted bounds at their stale resolved
 * numerics. Legacy contexts recorded before the per-bound resolved
 * fields existed keep the historical all-or-nothing recovery: when the
 * startPrice hint applies, min/max restore from the configured fields
 * as before.
 */
export function pricingRecoveryForConfig(
    pricingContext: unknown,
    config: { startPrice?: unknown; minPrice?: unknown; maxPrice?: unknown } | null | undefined
): { startPrice?: unknown; minPrice?: unknown; maxPrice?: unknown } {
    const recovered: { startPrice?: unknown; minPrice?: unknown; maxPrice?: unknown } = {};
    if (!pricingContext || typeof pricingContext !== 'object' || !config) return recovered;
    const pricing = pricingContext as Record<string, unknown>;
    const startApplies = pricingHintApplies(pricing, config.startPrice);
    if (startApplies) recovered.startPrice = pricing.startPriceRaw;
    const boundMatches = (resolvedKey: string, current: unknown): boolean =>
        typeof current === 'number'
        && resolvedKey in pricing
        && Number.isFinite(Number(pricing[resolvedKey]))
        && Number(current) === Number(pricing[resolvedKey]);
    if ('configuredMinPrice' in pricing && (startApplies || boundMatches('minPriceResolved', config.minPrice))) {
        recovered.minPrice = pricing.configuredMinPrice;
    }
    if ('configuredMaxPrice' in pricing && (startApplies || boundMatches('maxPriceResolved', config.maxPrice))) {
        recovered.maxPrice = pricing.configuredMaxPrice;
    }
    return recovered;
}

/**
 * Required slot levels one side of a (re)generation must hold: the OPEN
 * orders on that side capped by the configured core+edge target (the
 * window is a ceiling, not a demand), plus any gap-band levels the caller
 * folds in. When the open-order state is unknown (`openCountsKnown`
 * false — no grid loaded yet, or an uncertain chain read), the full
 * configured window is required instead, so a short rail can never
 * strand orders whose state was merely uncounted.
 */
export function requiredSlotLevels(params: {
    openCount: unknown;
    targetCount: unknown;
    openCountsKnown: boolean;
    gapLevels?: unknown;
}): number {
    const target = Math.max(0, Math.floor(Number(params?.targetCount) || 0));
    const gap = Math.max(0, Math.floor(Number(params?.gapLevels) || 0));
    if (!params?.openCountsKnown) return target + gap;
    const open = Math.max(0, Math.floor(Number(params?.openCount) || 0));
    return Math.min(open, target) + gap;
}

/**
 * May a live-market recenter move the relative side(s) to the market
 * price? A numeric hard bound blocks only when the live market sits
 * outside it; relative sides and unparseable bounds never block. The one
 * predicate shared by generation (initializeGrid) and its startup-gate
 * mirror (resolveLiveMarketExpectedBounds).
 */
export function numericBoundAllowsMarket(params: {
    minMultiplier: unknown;
    maxMultiplier: unknown;
    minBound: unknown;
    maxBound: unknown;
    marketPrice: unknown;
}): { minOk: boolean; maxOk: boolean } {
    const market = Number(params?.marketPrice);
    const minOk = params?.minMultiplier != null
        || !Number.isFinite(Number(params?.minBound))
        || market >= Number(params?.minBound);
    const maxOk = params?.maxMultiplier != null
        || !Number.isFinite(Number(params?.maxBound))
        || market <= Number(params?.maxBound);
    return { minOk, maxOk };
}

/** Field names whose canonical values differ between two signatures (for logs). */
export function diffPricingSignatures(a: PricingSignature, b: PricingSignature): string[] {
    return PRICING_SIGNATURE_FIELDS.filter((field) => a[field] !== b[field]);
}

/**
 * The live RAW pricing view of a manager config. initializeGrid overwrites
 * config.startPrice/minPrice/maxPrice with resolved numerics, so on a running
 * manager those fields no longer describe the operator configuration; the
 * recorded pricing context recovers the raw inputs (same recovery rule as
 * the initializeGrid entry, grid.ts). A config reload that redefines a
 * pricing key updates that key's context fields (omitted keys keep the
 * hint). Used by the startup gate (fresh seeded config, no context)
 * and the recovery reload (running manager, context present).
 */
export function resolveLivePricingConfigView(
    manager: { config?: Record<string, unknown> | null; _lastGridPricingContext?: Record<string, unknown> | null } | null | undefined
): Record<string, unknown> {
    const config = (manager?.config ?? {}) as Record<string, unknown>;
    const recovered = pricingRecoveryForConfig(manager?._lastGridPricingContext, config);
    return Object.keys(recovered).length > 0 ? { ...config, ...recovered } : config;
}

/**
 * Build the LIVE pricing signature for a manager, or null when the
 * range-scaling whitelist flag is UNKNOWN (unreadable whitelist document —
 * getWhitelistFlags collapses that to all-off defaults, which must not be
 * compared as if they were a real `false`). Callers pass `null` for the flag
 * exactly when the whitelist could not be read; every other caller passes
 * the boolean from getWhitelistFlags.
 * @param {unknown} manager - Order manager (config + pricing context).
 * @param {boolean|null} asymmetricBoundsWhitelisted - Whitelist flag, or null when unreadable.
 */
export function buildLivePricingSignature(
    manager: { config?: Record<string, unknown> | null; _lastGridPricingContext?: Record<string, unknown> | null } | null | undefined,
    asymmetricBoundsWhitelisted: boolean | null
): PricingSignature | null {
    if (asymmetricBoundsWhitelisted === null) return null;
    return buildPricingSignature(resolveLivePricingConfigView(manager), { asymmetricBoundsWhitelisted });
}

/**
 * The single mismatch verdict shared by the startup gate and the recovery
 * reload. UNKNOWN (either side missing/malformed/unreadable) defers — the
 * caller resumes/loads the snapshot and warns; only two KNOWN signatures
 * that differ produce a mismatch (retrospective §9.1: uncertainty is
 * deferral, not destruction; §9.17 Stage 1/2).
 * @returns {{ verdict: 'match' | 'mismatch' | 'unknown', fields: string[] }}
 */
export function evaluatePricingSignature(
    persisted: PricingSignature | null | undefined,
    live: PricingSignature | null | undefined
): { verdict: 'match' | 'mismatch' | 'unknown'; fields: string[] } {
    if (!persisted || !live) return { verdict: 'unknown', fields: [] };
    const fields = diffPricingSignatures(persisted, live);
    return fields.length > 0
        ? { verdict: 'mismatch', fields }
        : { verdict: 'match', fields: [] };
}

/**
 * Stale-geometry verdict for a persisted genesis at startup: does the
 * generation the bot would produce NOW (live pool + current AMA snapshot,
 * resolved by the caller via grid.resolveLiveMarketExpectedBounds) differ
 * materially from the bounds the persisted ladder was actually built with?
 *
 * The pricing signature cannot answer this — it is operator-input-only by
 * design, so a restart after the market/AMA moved (or after a deploy that
 * changed generation behavior) signature-matches and resumes the old rail
 * indefinitely until an external adapter trigger or a reactive watchdog
 * regenerates it. This verdict closes that gap for the resume decision:
 *
 *   - STALE when either expected bound sits more than one grid step (in
 *     log space, per side) away from the persisted bound AND no supplied
 *     candidate geometry (see `expectedBoundsCandidates`) matches. The per-side
 *     step thresholds (up: ln(1+inc), down: -ln(1-inc)) absorb the fact
 *     that a genesis bound is read from its extreme LEVELS, which sit up
 *     to one step inside the resolved bound they were generated from —
 *     a just-generated grid therefore always verdicts MATCH.
 *   - MATCH when both bounds are within one step.
 *   - UNKNOWN for any unusable input (missing/non-finite/inverted bounds,
 *     unusable increment) — the caller resumes, same defer-on-uncertainty
 *     rule as the signature gate (§9.1).
 */
export function evaluateStalePersistedGeometry(params: {
    genesisMinPrice?: unknown;
    genesisMaxPrice?: unknown;
    expectedMinPrice?: unknown;
    expectedMaxPrice?: unknown;
    /**
     * Alternative bound pairs a generation under the CURRENT inputs could
     * also have produced (retry-pass split/rebase, narrowing-guard hold,
     * slot-fit widenings at other required-level estimates). Generation
     * has several legitimate geometries for the same inputs (first pass
     * vs live-market retry vs guard); the persisted ladder matching ANY
     * of them within one step is current, not stale. Without candidates
     * the verdict would fire on every restart for bots whose last
     * generation took a retry/guard path the primary prediction does
     * not mirror exactly — regenerating the identical geometry forever.
     */
    expectedBoundsCandidates?: Array<{ minPrice?: unknown; maxPrice?: unknown }> | null;
    incrementPercent?: unknown;
}): { verdict: 'stale' | 'match' | 'unknown'; fields: string[] } {
    const genesisMin = Number(params?.genesisMinPrice);
    const genesisMax = Number(params?.genesisMaxPrice);
    const expectedMin = Number(params?.expectedMinPrice);
    const expectedMax = Number(params?.expectedMaxPrice);
    const inc = Number(params?.incrementPercent);
    const usable = (v: number) => Number.isFinite(v) && v > 0;
    if (!usable(genesisMin) || !usable(genesisMax) || !usable(expectedMin) || !usable(expectedMax)
        || !(genesisMin < genesisMax) || !(expectedMin < expectedMax)
        || !Number.isFinite(inc) || inc <= 0 || inc >= 100) {
        return { verdict: 'unknown', fields: [] };
    }
    const upStepLog = Math.log(1 + inc / 100);
    const downStepLog = -Math.log(1 - inc / 100);
    const diffFields = (expMin: number, expMax: number): string[] => {
        const fields: string[] = [];
        if (Math.abs(Math.log(expMin / genesisMin)) > downStepLog) fields.push('minPrice');
        if (Math.abs(Math.log(expMax / genesisMax)) > upStepLog) fields.push('maxPrice');
        return fields;
    };
    const primaryFields = diffFields(expectedMin, expectedMax);
    if (primaryFields.length === 0) return { verdict: 'match', fields: [] };
    for (const candidate of params?.expectedBoundsCandidates ?? []) {
        const candMin = Number(candidate?.minPrice);
        const candMax = Number(candidate?.maxPrice);
        if (!usable(candMin) || !usable(candMax) || !(candMin < candMax)) continue;
        if (diffFields(candMin, candMax).length === 0) return { verdict: 'match', fields: [] };
    }
    return { verdict: 'stale', fields: primaryFields };
}
