# System Invariants (Stable Theory Contract)

This document defines the non-negotiable behavioral invariants for the DEXBot2 system. It is a contract for code review and release safety, not a design tutorial.

## Scope

- **COW Pipeline**: planning, projection, reconciliation, commit, and fund accounting flows.
- **Sync Engine**: fill history sync, open-order sync, orphan detection, cache vs chain consistency.
- **Maintenance Runtime**: pipeline gating, illegal-state handling, cooldown semantics, dust ordering.
- **Grid & Reconcile**: price-level uniqueness, dust detection scope, reconcile cancel semantics.
- **Batch & Pipeline**: stale handling, retry gating, stale-flag cleanup.
- **Fund Registry**: cross-bot allocation invariants.
- **Subscriptions**: health watchdog, silent-death detection.
- **Broadcast**: uncertain-broadcast recovery, retry, deadlock-free reconcile.

## Invariant Prefixes

| Prefix | Subsystem |
|--------|-----------|
| `INV-COW` | COW pipeline |
| `INV-PROJ` | Projection |
| `INV-ID` | Order identity |
| `INV-LIFE` | Order lifecycle (chain existence) |
| `INV-ACC` | Accounting / fund tracking |
| `INV-SYNC` | Sync engine |
| `INV-MAINT` | Maintenance runtime |
| `INV-GRID` | Grid structure |
| `INV-RECON` | Reconcile |
| `INV-BATCH` | Batch / pipeline |
| `INV-STATE` | State / lifecycle |
| `INV-REG` | Fund registry |
| `INV-SUB` | Subscriptions |
| `INV-BROADCAST` | Broadcast |
| `INV-TIME` | Timing windows |
| `INV-FILL` | Fill pipeline contracts (defined in [FILL_PIPELINE.md](FILL_PIPELINE.md) §2) |

---

## COW Pipeline

- `INV-COW-001` Master immutability until commit
  - The master grid must not be mutated during planning/execution prep.
  - All intermediate mutations happen in `WorkingGrid`.
  - Master updates occur only during commit after guard checks pass.

- `INV-COW-002` Commit atomicity
  - Commit swaps working state to master atomically.
  - On failed/aborted execution, working state is discarded and master remains unchanged.

- `INV-COW-003` Pre-broadcast staleness guard + bounded re-plan
  - A plan whose working grid went stale before broadcast (master mutated mid-planning: fills, syncs) must never be broadcast as-is.
  - Re-plan ONCE from fresh master with the same fills (`replanStaleBatch`, bounded by `STALE_PLAN_REPLAN_LIMIT` in `dexbot_cow_runtime.ts`); restore the boundary-shift budget consumed by the abandoned plan; clear only the abandoned batch's OWN pending-broadcast entries (earlier unresolved batches' entries are kept — the recursion guard then aborts + reconciles instead of re-creating possibly-landed slots).
  - Still stale or no fill context → proceed + structural resync (never a silent abort that drops the fill set); commit-time guard + chain adoption close residual divergence.

- `INV-COW-004` Working-grid stack exactly-once push/pop
  - Pushes go through the single `_pushWorkingGridRef` (sets `_workingGridPushed` marker); releases go through `_popWorkingGridRef` (marker-guarded, early-return sites) or `_releaseWorkingGridRef` (identity-checked, commit sites).
  - A result that was never pushed must never pop — that would underflow or steal a nested grid's stack entry. `_commitWorkingGrid` releases the entry exactly once on every settle path (return or throw).

- `INV-COW-005` Grid regeneration bumps `_gridVersion`
  - `_clearOrderCachesLogic` must bump `_gridVersion` so an in-flight COW plan (baseVersion from the pre-swap grid) is refused at commit instead of committing over a regenerated zero-slot grid.

- `INV-COW-006` Boundary moves only on fills and same-batch spread promotion
  - Fund changes never move the boundary. Only boundary crawl (`deriveTargetBoundary`, `order/utils/order.ts`), spread promotion, and the fill-driven rail clamp move it. Promotion shifts it onto orders placed in the same atomic batch **and may absorb a same-side order already placed inside the band** (that order is rail-typed by construction — a placed SPREAD slot is `ILLEGAL_SPREAD_STATE` in `validateOrder`, so "same-side" needs no extra resolution); it becomes a legal rail member once the boundary slides past it. Only the empty band slot is a CREATE target, and the absorption still counts against the reserve/stranding depth caps.
  - Funds drive order sizing/budget allocation only; `syncBoundaryToFunds`/`calculateFundDrivenBoundary` are deleted (1.5.3).
  - `deriveRailBoundary` (`dexbot_cow_runtime.ts`, pre-broadcast) clamps the committed boundary to the batch's resulting rails: `maxBuyIdx <= boundary <= minSellIdx - gapSlots - 1`. A fill's counter order is the rail fact, so it decides the boundary; an empty refill hole never outvotes it. Rail membership = the batch's own op destinations + master rail orders on their own side of the planned boundary (BUY at/below, SELL at/above the implied sellStart); a master order parked on the wrong side is a STRAY (refused-commit adoption, SPREAD-GUARD straggler, stranded hold) and is skipped, because clamping onto it would self-legalize the corrupt state (live: one stray sell clamped 138 → 115). Rail indices are the orders' LIVE chain price (`resolveLiveOrderLadderPosition`), not stale slot ids. A crossed/over-ceiling rail fails closed (`rail-crossed` / `rail-exceeds-grid`) and keeps the previous value instead of legalizing it; the result then passes the shared `validatePersistedBoundary` gate (with cancel/rotation sources allow-listed), so the rail clamp and the fill re-anchor end in one validator. The gate accepts a **violation-reducing repair**: a candidate that strands strictly fewer placed orders than the committed boundary is allowed (the fill-driven retreat case), while an equal count stays refused. The comparison uses the validator's own in-band count (`countInBandPlacements` / `boundaryMoveReducesStrands`), never a second stranding predicate.
  - **Boundary-coherence sweep** (`dropOpsLandingInCommittedBand`, pre-broadcast, after the rail gate): when the effective boundary differs from the boundary the plan was built against (refill hold, rail clamp, or the committed fallback on a refused clamp), built CREATE/rotation ops whose destination sits strictly inside the *committed* spread band are dropped before broadcast — they were legal only under the planned boundary, and shipping them under the held boundary strands them in-band (the executor's stale-stamp skip of the paired evacuation is what makes the rail gate refuse the planned boundary in the first place). Dropped rotations restore source+dest from master; dropped creates lose their pending entry and feed the skipped-create set. Coherent batches are untouched by construction (counter destinations are rail slots under the boundary the rail clamp commits). Cancel and size-update ops never move an order onto a slot and are never dropped here; unknown boundary/gap fails open (no band to judge).
  - Every full fill owes exactly one counter order on the opposite rail — SELL at slot `s` ⇒ counter BUY at `s − gapSlots`, BUY at `s` ⇒ counter SELL at `s + gapSlots` (nearest free rail slot). The obligation is an in-memory quota ledger keyed by fill key on the order manager, not reserved proceeds; sizes stay fund-driven from the side budget (`INV-ACC-002`). At most `gapSlots + 1` new counter orders are stacked into the grid per cycle (oldest debt first); the remainder stays owed with a batch-cap reason. Observability is three in-memory metrics (`counterOrdersOwedCount`, `counterOrdersPlacedCount`, `counterDebtSlotsCount`) plus one batch-summary line. Dust-cancel synthetic fills and partial residuals owe no counter; a dust residue is cancelled and the normal rotation path re-fills the freed slot. Debt clears only on confirmed placement of its stamped op; ambiguous adoption leaves it owed.

- `INV-COW-007` Boundary hold on guard-skipped refills
  - When a slot on the plan's refill wire (`collectRefillSlotIds`: the plan's CREATE ids minus edge-ladder edge ids) was guard-skipped at broadcast (`skippedUpdateSlotIds` ∪ `clampedUpdateSlotIds` ∪ `skippedCreateSlotIds`), `resolveRefillBoundaryHold` keeps the COMMITTED boundary instead of committing the plan's shifted one over the stranded rail hole; the grid still commits. The hold is scoped to the **promotion direction** (the move advances toward the band holes): a fill-driven retreat moves away from them, so its skipped refills must not pin the old boundary. `resolveRefillSide` supplies the plan's rail side; an unknown side keeps the legacy hold (fail safe).
  - Edge-ladder CREATEs are excluded because reserves are static edge insurance whose fills never crawl — a skipped reserve must not pin geometry.
  - The hold is intersected with `deriveRailBoundary`: when the batch actually placed a counter order above the committed boundary, the rail clamp advances the boundary (the hold becomes a no-op and the counter stays live). The hold still applies when nothing was placed on the promoted rail. `boundaryHeld` is `effectiveBoundary !== workingBoundary`, so crawl consumption follows the value actually committed.
  - The hold rides to the commit as `options.boundaryHeld`, which suppresses the pending-crawl clear.
  - `trackBoundaryHold` counts consecutive hold batches (`manager._consecutiveBoundaryHolds`, cleared on the first clean batch) with a last-hold snapshot (`manager._lastBoundaryHoldInfo`); runs of 3+ escalate visibly. It also records a hold signature (`manager._repairRetry.heldSignature`: committed boundary + guard pivot + `_lastFilledAt` + held wire) so a fill-less re-plan of an unchanged state defers instead of re-broadcasting the identical vetoed plan.
  - Fill-driven rebalances never sleep on `_broadcastingFlag` inside `_fillProcessingLock`: `performSafeRebalance({deferIfBroadcasting:true})` returns a `deferred` result and the region-end hook schedules one no-fill rebalance (`schedulePostRecoveryRebalance`). This prevents the 20s lock-acquisition-timeout cascade when a broadcast region outlives the 30s `_awaitBroadcastIdle` wait. The stale-flag watchdog (`_clearStaleBroadcastFlag`, 120s) fires the same region-end hook when it hard-clears a leaked flag, so deferred fills are woken even when the region never ends through `stopBroadcasting()`.
  - A hold run carrying fresh fills (>= `TIMING.BOUNDARY_HOLD_RESYNC_THRESHOLD`) requests a guard-aware structural re-center (`requestStructuralGridResync`, cooldown `TIMING.BOUNDARY_HOLD_RESYNC_COOLDOWN_MS`) instead of holding forever — the heal path when the grid is trailing the market.

- `INV-COW-008` Owed fill crawls survive unapplied commits
  - `order/strategy.ts` records a crawl per shift-eligible fill at intake (slot-level dedupe, capped at 500); `deriveTargetBoundary` folds still-owed `_pendingFillCrawls` into the next derivation, excluding the current batch's slots, edge slots, and window members — a window that reaches the grid edge is not an edge order, using the same window exclusion every placement picker and `countLiveEdgeOrders` apply.
  - `_commitWorkingGrid` clears them only when the plan's boundary was actually applied — a held boundary (`boundaryHeld`), a gate-rejected boundary, and a null boundary all leave them owed.
  - A window that lands BEHIND the newest real fill is repaired by `reanchorBoundaryFromLastFill` (called from `calculateTargetGrid` right after the derivation): the fill anchors the geometry — `SELL fill at f => boundary ≥ f − gapSlots`, `BUY fill at f => boundary ≤ f − 1` — because a ±1 crawl can never catch up. The anchor index is the current fill batch's EXTREMUM for the fill side (max slot for SELL, min slot for BUY), not the mutable last-processed pivot: a sweep processed in chunks overwrites the pivot per chunk (live: 1366 → 1349 → 1361), and anchoring on a non-extremum leaves the furthest fill's counter order in-band. Prices come from the fill record (the real execution price, `INV-COW-011`) with the slot id as a legacy fallback. Fill-authoritative precondition: every fill is fill-provenanced (`lastFillPivotSource` is `fill`; the bot-scoped last-market-fill row is the fallback); the startup book seed is a proxy and never vetoes or excludes a real fill, and there is no off-market classification. Other preconditions stay fail-closed: on-ladder price within one increment, a post-clamp target that actually puts the fill outside the window, and `validatePersistedBoundary` — a strand refuses the re-anchor unless the candidate strands **strictly fewer** placed orders than the committed boundary (the violation-reducing repair, measured with the validator's own count; an equal count still refuses). ELIGIBILITY matches the crawl: EDGE-pinned insurance fills are the one documented exception — they never arm the pivot (`recordLastFilledPrices` skips them, shared classifier `collectEdgePinnedFillIds`) and so can never anchor, because an absolute anchor at a rail-edge price would teleport the window there. Every other fill arms the guard and contributes to the crawl and the extremum; the gap-band residual skip and the market-bound predicate are removed. PARTIAL fills still anchor (real trade) because the fill's OWN PARTIAL residual at the anchor slot is explicitly allow-listed (it is inside the band by construction). Startup/recovery load paths tolerate that pure in-band state (`tolerateTransientStranding`) so a restart does not rebuild the boundary before GAP-EVAC clears the residual. A successful re-anchor is absolute: it consumes the whole pending-crawl snapshot taken at plan time, so no older delta can be applied on top.
  - Consumption is SCOPED to what the derivation applied: `deriveTargetBoundary` returns `consumedCrawlIds` (the owed records whose shift it folded, plus the records it deliberately never counts — current-batch slots, edge-classified slots, malformed records), the plan carries it (`buildSuccessResult` → `CowResult` → `_commitWorkingGrid` options), and `_consumePendingFillCrawls` drops exactly those, logging `Dropped N … kept=M`. A capped fold consumes only the entries it actually applied (same-side prefix up to the applied magnitude), so the remainder stays owed exactly once. `_clearPendingFillCrawls` remains the explicit allowed-loss path (rebuild, rejected snapshot, restart replay) and drops everything.
  - A commit **without** the wire consumes nothing (a create-only plan never derived a boundary): clearing it would be the old silent-loss bug (2026-10-25: 7 slots 147–153 swept, every record dropped, boundary ending 7 levels behind).
  - `consumePendingFillCrawls` applies them onto a restored finite boundary; `applyPersistedPendingCrawls` is the shared startup/recovery wrapper used before sync/reconcile; `_clearPendingFillCrawls` drops them when the boundary is re-anchored (grid rebuild via `initializeGrid`, rejected snapshot via `rejectCorruptedGridSnapshot`, persisted snapshot wipe via `AccountOrders.clearGrid`).

- `INV-COW-009` LAST-FILL-GUARD pivot survives restarts with the snapshot, and only as a fill fact
  - Single source of truth: the manager's in-memory pivot is authoritative at runtime; the disk row is a mirror that rides the grid snapshot (`persistGridSnapshot` → `storeMasterGrid` 10th param → `lastFillPivot`), so it invalidates in lockstep with the boundary/genesis instead of forming a second ledger (the `_pendingFillCrawls` lockstep contract).
  - Provenance gate: only a pivot written through the shared `setLastFillPivot(type, price, 'fill')` writer is persist-eligible. A book-seeded pivot (`seedLastFilledPricesFromBook`, provenance `'book'`) is a heuristic — max resting buy / min resting sell is not market truth — and is never fossilized into the snapshot. The fill-batch and queued-fill refresh sites funnel through one implementation (free function in `utils/system.ts`; `OrderManager._setLastFillPivot` delegates to it), so value, timestamp, and provenance cannot drift apart; the queued-fill refresh and the restore path call the same free function directly, with the legacy-stub fallback built into the shared writer rather than copy-pasted. A single-sided book arms through the same writer with provenance `'book'`; the two-sided midpoint and per-side mirror seeds stay direct writes by design, because they carry no pivot provenance and must not be persist-eligible.
  - The row carries `{price, type, fillsAt, genesisHash}` validated by one shared gate (`normalizeLastFillPivot`) used by BOTH the `storeMasterGrid` sanitizer and the loader — the two shape checks cannot drift. `null` from the payload builder always clears the stored row (consumed pivot / cold manager / no live genesis), `undefined` stays a legacy no-op for old callers, and a malformed shape also clears.
  - Restore ordering: `grid.loadGrid` restores the pivot right after `_restoreBoundary` — with the persisted genesis applied and the grid re-typed, BEFORE the first reconcile/broadcast — so a restart cannot re-open the cold window where evacuation stamps get applied against a boundary still being rebuilt. All `loadGrid` callers (startup resume, price-match resume, recovery reload) inherit it; there is no second restore call site to drift.
  - Validation chain (`restoreLastFillPivot`): TTL expiry (`GRID_LIMITS.LAST_FILL_PIVOT_TTL_MS`, 24h; the pivot is a "latest fill" fact, not a permanent ratchet; expired pivots hand over to the startup book seed) and genesis binding (mismatched hash = dead generation) erase the row through one shared drop path (`clearPersistedLastFillPivot` under the bot's persistence lock, best-effort). The SAME TTL bounds the in-memory reference at READ time (`resolveLastFillGuardReference` / `resolveFillProvenancedRow`), because the geometry-bind watchdog re-centers at most once per pivot and reports that a fill or the TTL restores the side — that promise must not depend on a restart. Off-grid refusal (`resolveOnGridPivot` — the runtime's own ladder validator, imported lazily from the restore site so ONE implementation serves both the per-probe live guard and the restore; the restorer can never accept a value the runtime would refuse per probe) is a no-op that falls back to the book seed and leaves the row for the next snapshot flush to clear (the cold in-memory pivot makes the payload builder return null). The snapped ladder level is restored, never the raw float, and the ORIGINAL `fillsAt` is preserved through `setLastFillPivot`'s `atMs` param so the TTL keeps meaning "age of the last fill", not "time since this restart".
  - Generation invalidation mirrors the pending-crawl ledger: `initializeGrid` and `rejectCorruptedGridSnapshot` clear the in-memory pivot via `resetLastFillPivot` (exposed as `OrderManager._resetLastFillPivot`), which clears the FULL scalar family — per-side mirrors included — so `seedLastFilledPricesFromBook`'s cold gate cannot be silently suppressed by stale per-side values after a grid rebuild, and `AccountOrders.clearGrid` wipes the persisted row with the snapshot.
  - A rebuild then RE-ARMS explicitly (`rearmLastFillPivotFromMarketFill`) from the bot-scoped last-market-fill row, through the same writer, at the original timestamp (taken from the same row that supplied the price, so a book-seeded live pivot never lends its clock) and with provenance `'fill'`. The guard must not go cold while the account's last trade price is known (pre-1.6.14 behaviour: a rebuild let a fresh grid sell below the last sale), and the re-arm must be a logged, persisted write rather than an accident of the read-time fallback — the rebuild site's comment and the runtime behaviour were allowed to differ before this. Consequence, pinned by test: the pivot SURVIVES a rebuild, bounded by the same 24h TTL (enforced at restore AND at read time; an expired row is neither used as a fallback nor re-armed). If the market has moved away from that price, the same-side rail reads `last-fill-blocked` and only a fill (or TTL expiry) restores it; the geometry-bind watchdog therefore re-centers at most ONCE per pivot (`_lastGeometryResyncPivotKey`) — a re-center cannot move the pivot, so a second attempt would only churn the new generation — and then reports that fact instead of escalating.
  - EXPLICIT EXCEPTION — manual full reset: `dexbot reset <bot>` writes a `manual_grid_full_reset` trigger. `performGridResync` snapshots the live and persisted guard rows, clears only the LIVE references (`expireLastFillGuardReferences` with `skipPersistedClear`), and passes `clearLastFillGuards` into `recalculateGrid`/`initializeGrid` so the rebuild neither re-arms the pivot nor anchors the new boundary to the old fill. Because the live pivot is cold up front, `recalculateGrid`'s own pre-rebuild snapshot flush already clears the genesis-bound pivot row; the bot-scoped market-fill row survives until commit. Rollback therefore uses the in-memory snapshot as its evidence, NOT the disk row. Only AFTER the rebuild succeeds does it erase both disk rows in one locked write (`AccountOrders.clearLastFillGuardRows`) and clear the FULL spread watchdog family via `clearSpreadWatchdogMemory` (geometry keys, `_spreadStallArmed` + cause via `mirrorSpreadStall`, resync cooldown, out-of-spread clock/warn counters). A truncated read or any exception rolls the live rows back through `restoreLastFillGuardRows` and keeps the trigger for retry, so a failed reset never leaves a running bot on the old grid with a cold guard; if the failed rebuild already published a new genesis, the old pivot row is deliberately NOT restored (it would be dead on the next restart) and only the market-fill row is kept. Automatic resync sources (AMA drift, RMS structural, spread-stale, CR) never set this flag and keep the invariant above. The blank slate is not durable across a later restart: the trigger-reset startup path returns before the book seed (so no book-derived pivot is injected at that moment), but a subsequent ordinary restart may book-seed the guard; until then it arms on the first fresh fill, not on the account's last historical trade.
  - EDGE-PINNED fills never arm the pivot: `recordLastFilledPrices` skips the ids returned by `collectEdgePinnedFillIds` (the same window/edge classifier the placement pickers use). An edge order is static fat-finger insurance, not market movement; letting a wick on one arm the pivot at a rail-edge price would veto that whole side of the book AND, because the pivot doubles as the re-anchor's absolute geometry anchor, teleport the window to the edge.
  - The relocation side is guarded at the rail: startup/rebuild reconcile derives the boundary range the *resting chain rails* allow (`deriveChainRailBoundary` — chain prices mapped onto the genesis ladder, in-rail and within one increment; a minority across the boundary line are strays and do not vote (§9.10/P3), only a strict majority resting across the line bounds that side, at the extreme of its largest contiguous slot cluster so an isolated far stray cannot cite itself as the rail) and clamps the boundary into it before positional pairing re-prices chain orders onto desired slots, retyping virtual slots between the geometries, gated by the same `validatePersistedBoundary` final gate (dense ladders, violation-reducing allowance) as `deriveRailBoundary`; crossed rails or missing evidence fail soft to the current boundary. When the clamp fires it also clears the last-fill pivot that anchored the contradicted geometry (its picker skip would otherwise fall through to the pre-correction levels). Live chain money outranks a stale pivot as geometry evidence — a 1-raw-unit taker fill against a fresh counter order had armed the pivot ~23% below the live market, teleported a rebuild boundary ~64 slots, and positional pairing then relocated every resting buy by that error while the cross-guard refused every sell relocation.
  - Every fill is market evidence: no market-bound classifier, verifier, pacing knob or refused-level helper is exported at all — no cached-mid veto, no forced book re-read and no marker branch exists on the fill path. Fill provenance always arms the last-fill guard, always contributes to the boundary crawl and always participates in the re-anchor extremum (edge-pinned fills excepted, above); the gap-band residual skip is removed. The direction rule blocks same-level re-placement (equal counts as blocked). Fill side and price come from the single `fillEvidenceFromEconomics` helper (`fill_ledger.resolveTradedSide` + `order.resolveExecutionPrice`), so the writer records the same evidence the guard judges. `tests/test_fill_pivot_verification_contract.ts` ratchets the absence of that compatibility surface and the synchronous writer chain.

- `INV-COW-010` Grid-layer spread-correction cycle is atomic and bounded
  - `checkSpreadCondition` holds the refcounted broadcast region (`startBroadcasting` / `stopBroadcasting`, released in `finally`) across its whole attempt loop, so a fill-driven rebalance defers rather than committing a master-version bump between the initial plan and its broadcast. This narrows the race; the COW commit guard remains the backstop.
  - Before broadcasting, `resolveOccupiedCorrection` re-derives a plan whose CREATE destination became a live order since planning (`getOccupiedCorrectionSlots`), or withholds it — a known-taken slot is never shipped. The COW build layer stays authoritative against a detector false positive.
  - A transient refusal re-plans ONCE from fresh master (`replanSpreadCorrectionFromFreshMaster`, bounded by `TIMING.SPREAD_CORRECTION_MAX_ATTEMPTS`); a non-transient refusal (`commit-refused` / `update-target-missing` / `unmatched-chain-orders` / `shutdown`) is not retried and counts toward the out-of-spread stale clock.
  - Candidates are tightening-edge-only on real grid slots (`tightensSpread` + distance-to-edge ordering + `doesNotCrossMarket`) AND last-fill consistent: the planner applies the guard's own direction rule (`passesLastFill`, same pivot, same predicate) before the quota slice, so a batch is never built from ops the broadcast guard would drop. An unplaceable side reports the geometry bind `last-fill-blocked` instead of a wasted "prepared but not executed" cycle.
  - The budget spent by the loop is chain-truth for a known candidate set: `available = chainFree − virtualReservation` is circular when the reservation describes the very slots being funded, so an over-sized projection (rail sized from a larger balance or from inventory locked in resting orders) would read 0 forever (`planned 3, placing 0`, 84 minutes live). `deriveChainTruthFundBudget` re-derives it as `min(chainFree, min(virtualReservation, Σ candidate ideals))` when `available` is 0 **and** the reservation exceeds chain free (a zero caused by fees or an empty balance is a real constraint and is honoured); the chain stays the final arbiter.
  - Terminal stalls are named and escalated on their own windows rather than the structural 30 minutes: rail oversubscription (`availableFund = chainFree − virtual` reads 0 while the side still holds inventory) on `SPREAD_STALE_FUND_ESCALATE_MS`, the `last-fill-blocked` geometry bind on `SPREAD_STALE_GEOMETRY_ESCALATE_MS` (capped at ONE re-center per fill pivot — `_lastGeometryResyncPivotKey` — because a re-center cannot move the pivot, and the skip is explained once instead of rebuilt every cooldown), and the persistence clock clears only after sustained tolerance (`SPREAD_STALE_IN_TOLERANCE_RESET_MS`) or a placement.
  - This is the grid layer's counterpart to `INV-COW-003` (COW-layer pre-broadcast re-plan) and to `INV-COW-007`'s broadcast-flag deferral contract.

- `INV-COW-011` Live-price provenance for fill, gap and crossing decisions
  - A fill record carries the chain execution price (`sync_engine._computeFillTransitionResult` / pass-1 full-fill / pass-2 adoption), computed from paid/received amounts when only the history is available; the slot's generation price is a fallback, never the first choice. The queued-fill pivot refresh (`refreshLastFillPivotFromQueue`) likewise prefers fill economics over the slot price. The slot's identity price is NOT rewritten (`GRID-PRICE-INVARIANT`); only the transient fill/pivot fact uses the chain price.
  - Gap-evacuation geometry maps an on-chain order's LIVE price onto the genesis ladder (`resolveLiveOrderLadderPosition`) before falling back to `parseSlotIndex(slot.id)`. Detection (`detectGapEvacuationCandidates`), the drain-time validation (`_validatePriceCorrectionEntry`), and the teeth (`_processGapEvacuationTeeth`) all use it, so a refused-commit adoption that leaves an order keyed at an in-rail slot cannot hide an in-band order.
  - A price mismatch whose live chain price maps inside the gap band queues a cancel-only `gapEvacuation` correction and drops any opposite-kind (plain re-price) entry for the same chain order. Evacuation takes precedence over correcting the order back to a stale slot price.
   - **Gap-source policy split (coupling to watch).** Drain-time geometry (`order.ts` / `manager.ts`) resolves the gap from the live published `_gapSlots` / config and deliberately does NOT prefer `_genesis.gapSlots`; plan-side detection (`strategy.ts`, `sync_engine.ts`) passes `_genesis.gapSlots` as the preferred value, matching the frozen grid generation. They agree today because both derive from the same generation. If a plan-level `gapSlots` override ever becomes authoritative for the plan, detection and drain-time liveness could classify the same order on different bands — re-check both sides together when changing gap resolution.
  - **Stale-stamp refusal vs. forced retreat.** A gap-evacuation rotation is B-stamped with its plan-build boundary/gap and re-proven against the LIVE geometry at execution (`isEvacuationStampStillValid`): a boundary commit landing mid-batch must not grant a bypass for a move that no longer makes grid sense (the 2026-10-30 bid-edge incident). That refusal assumes the live boundary survives the commit. When the live rails ALREADY conflict — `maxBuy > minSell − gap − 1`, i.e. no boundary can host both rails with the band (`liveRailsConflictWithGap`, reached through the single decision point `forcedRetreatJustifiesEvacuation`, which also refuses to override a stamp whose source/dest ids are unparseable — an unprovable stamp is never overridden) — the batch's retreat is forced, the plan's boundary is the only consistent geometry, and refusing the evacuation is what permanently strands the order inside the band (spread collapse: 4-slot band, real spread 1.21% vs 2.0% target). Both the build loop and the final pivot gate therefore keep the evacuation in that case.
  - **Committed-geometry sweep.** Because the in-batch refusal is fail-closed by design, the writer of the stranding must repair it: after a commit, and on every maintenance tick, `scheduleGapEvacRepair` re-derives the in-band set against the COMMITTED geometry, ticks the per-slot streak ledger (the sweep is its SINGLE owner; plan-build no longer ticks it, because the two ticks per cycle armed the cancel-only teeth in the very cycle whose rotation evacuated the order), queues the cancel-only teeth past the threshold, and schedules a fill-less COW re-plan (rate-limited 60s per bot). Streaks are in-memory only and reset on restart. A queued cancel-only evacuation whose chain order the SAME batch rotates is held out of the pre-batch correction drain (`splitEvacuationCancelsSupersededByRotations`): the rotation IS the evacuation, and cancelling first destroyed the batch's own source (live: `2 target(s) missing on chain` → structural resync + full grid reload instead of two in-place price updates). Plans are fill-driven, so without this a quiet market never heals a collapsed spread.
  - The crossing guard's candidate set (`buildCrossingCheckCandidates`) uses the live chain price for master and pending orders, so an emission cannot print onto a live opposite-side order that was adopted at a stale slot price.

- `INV-PROJ-001` New projected orders remain virtual
  - Orders projected into empty slots must be `VIRTUAL` with no `orderId` until chain confirmation.

- `INV-PROJ-002` Preserve on-chain PARTIAL size in projection
  - If identity is retained (`keepOrderId=true`) and current state is `PARTIAL`, projected size must preserve current on-chain remaining size.
  - It must not be overwritten by ideal geometric `targetSize`.
  - Exception: a `PARTIAL` with a rotation/size-update action targeting its `orderId` does use `targetSize` (the explicit-UPDATE path in `projectTargetToWorkingGrid`, `modules/order/utils/validate.ts`).
  - Preserve-path size must be normalized to finite, non-negative value.

- `INV-PROJ-003` ACTIVE on-chain projection preserves current size (same as PARTIAL)
  - If identity is retained and state is `ACTIVE`, projection preserves current on-chain size via the same `shouldPreserveSize` path as `PARTIAL` (`validate.ts`, `projectTargetToWorkingGrid`).
  - An explicit UPDATE action targeting the `orderId` is required to apply `targetSize`.

- `INV-ID-001` Order identity retention rule
  - `orderId` and on-chain state are retained only when order is on-chain and side/type is unchanged.
  - Otherwise projected order becomes `VIRTUAL` with `orderId=null`.

- `INV-ACC-001` Committed accounting source of truth
  - Committed chain/grid totals derive only from on-chain orders (`ACTIVE`/`PARTIAL` with `orderId`) and their projected sizes.
  - Virtual orders contribute only to virtual pools, not committed chain totals.

- `INV-ACC-002` Fund invariant consistency (INVARIANT 1)
  - Tracked totals must remain consistent with blockchain totals within `FUND_INVARIANT_PERCENT_TOLERANCE`.
  - `Total = Free + Committed` must hold per side.
  - Shared accounts skip the account-wide equality (siblings' committed sizes are unknown) and enforce only the over-allocation bound below; the share falls back to active `bots.json` entries when the registry is empty or partial.
  - False violations due to ideal-size projection overstatement are prohibited.

- `INV-ACC-003` Cross-bot fund registry invariant (INVARIANT 3)
  - Shared-account per-bot commitment must not exceed `account total × share`, where share is registry-derived per asset (`buy`→assetB, `sell`→assetA) with a `bots.json` fallback.
  - Checked with widened tolerance `max(PERCENT_TOLERANCE * 3, 0.15)`.
  - Registry failure logs an error (`order/accounting.ts`, cross-bot registry invariant block), not a silent skip.

---

## Order Lifecycle ([ORDER_LIFECYCLE.md](ORDER_LIFECYCLE.md))

Chain existence is answered by ONE record per slot (`modules/order/lifecycle.ts`),
not by the seven per-site structures that used to disagree
(`_pendingBroadcasts`, `createUncertain`, `_committedOrderIds`,
`_orderIdAssignedAt`, `_placedAt`, `_chainSizeAppliedFills`,
`_lastUnmatchedChainOrders`). Those now exist only as live views onto the record.

- `INV-LIFE-001` Unknown is never gone
  - `phase === 'unknown'` (lost receipt, ambiguous read, unparseable chain entry) implies `mayExistOnChain === true` and `isConfirmedGone === false`.
  - Only a chain-observed absence sets `phase === 'gone'`. A consumer must never coerce `unknown` into "absent" via a default.

- `INV-LIFE-002` One record per slot
  - A slot is the identity across its order incarnations. A chain-id change (rotation, re-place, adoption) updates the existing record; it must not start a parallel one.
  - Writers funnel through `_applyOrderUpdate` → `_syncLifecycleFromMutation`; no call site maintains its own chain-existence bookkeeping (that includes the stamps: `assignedAt`/`placedAt` are written by the funnel only).
  - The one mutation that does not call `_applyOrderUpdate` is the COW whole-map commit (`_commitWorkingGrid`): it projects every slot of the committed map through the same funnel before swapping, so the primary placement path stamps `placedAt`/`assignedAt` too. Without it the surplus-cancel grace is inert for every COW-created order.

- `INV-LIFE-003` One definition per guard
  - Absence decisions ("is this order's absence trustworthy yet?") use `isInFlight()`, read through the slot (`readSlotLifecycle`) so a persisted `createUncertain` marker participates.
  - The committed-but-missing guard uses `isRecentlyCommitted()`.
  - The fresh-id guard uses `isRecentlyAssigned()`.
  - A read site must not re-derive a window from a raw map, and must not consult a subset of `isInFlight()`: that is how four sites ended up with four answers.

- `INV-LIFE-004` A LIVE unresolved record is never evicted or downgraded
  - Registry pruning skips `unknown` and `broadcasting` while their uncertainty is inside the bound; past it no decision consults them, so they become evictable (the registry keeps a ceiling).
  - `markIntentIfResolved` likewise refuses to downgrade a live uncertainty, and resolves one whose bound has expired instead of leaving an un-honoured suppression behind.
  - A pending CREATE has two distinct exits: *resolved* (`deletePending` → `intent`) and *abandoned* (`_expirePendingBroadcast` → `unknown`). Collapsing them turns a lost receipt into a clean hole that gets re-CREATEd.

- `INV-LIFE-005` Unparseable chain entries make absence unknown, not absent
  - A chain order that was returned but could not be decoded puts its slot's absence in the UNKNOWN bucket (`sync_engine` pass-1 guard 0, mirroring the accounting recovery sweep's `malformedOrderIds`); the slot is not virtualized.

- `INV-LIFE-006` Evidence is monotonic; clocks cannot be refreshed for free
  - Within a phase the evidence rank may only rise (`local` < `broadcast-receipt` < `adoption` < `chain-snapshot` < `fill-history`), so a local write cannot overwrite what the chain said.
  - `observedAt` advances only for chain-backed evidence.
  - `recordedAt` (the anchor of the unresolved bound) advances only on a phase change or chain-backed evidence: re-asserting `unknown` is not new information.

- `INV-LIFE-007` The unresolved bound is measured from when the uncertainty was RECORDED
  - `isInFlight()` is bounded (2× `PENDING_BROADCAST_TTL_MS`) from `recordedAt`, so a lagging node cannot park the grid and a bot that re-asserts `unknown` every cycle cannot extend its own suppression.
  - An explicit decision (`markIntent`) or chain evidence resolves the phase sooner; age alone never extends it.

## Sync Engine

- `INV-SYNC-001` Drift-refetch for partial fill correctness
  - `isEffectivelyFull` must not unconditionally trust cached `rawOnChain.for_sale`.
  - When cached `for_sale` is smaller than the grid's own size (drift signal), refetch from chain via `readSingleOrder`.
  - `isEffectivelyFull` requires either: chain-confirmed empty (refetch returned null), grid also at 0, or the other side rounding to 0.
  - The legacy `newSizeInt <= 0` fast-path is forbidden.

- `INV-SYNC-002` No TTL-based chain refetch
  - Chain is only consulted on a drift signal (cache < grid size).
  - Time-based TTL refetches are prohibited — a stale-but-consistent cache is still correct.

- `INV-SYNC-003` Drift refetch null = chain-confirmed empty
  - When drift refetch returns null from `readSingleOrder`, the order is authoritatively gone.
  - The sync engine must treat this as a chain-confirmed empty, not a connection failure.

- `INV-SYNC-004` Orphan adoption rejects duplicate price levels
  - Pass-2 adoption must check whether an active grid order of the same type already maps to the same ladder level (`chainPriceOnSameLevel` → `pricesOnSameLevel`: the chain price and the grid level resolve to one slot, so equality is by level, not by a tuned band).
  - `calculatePriceTolerance` is NOT the duplicate rule; it survives only inside helpers that need a representable-price tolerance, and the old `findMatchingGridOrderByOpenOrder` matcher is gone (see [GRID_PRICE_INVARIANT.md](GRID_PRICE_INVARIANT.md#the-tolerance-matcher-is-gone)).
  - If a duplicate exists, the orphan is NOT adopted; it is pushed to `unmatchedChainOrders` as `duplicate-price-level` for chain cancel.
  - Size is irrelevant — any duplicate violates the one-order-per-price-level invariant.

- `INV-SYNC-005` Fill queue back-pressure
  - Subscription callbacks must not push fills beyond `MAX_INCOMING_FILL_QUEUE`.
  - Rejected fills must leave subscription cursors retryable; the queue must remain unchanged.
  - Back-pressure must not start a consumer for rejected fills.

- `INV-SYNC-006` syncFromOpenOrders acquires fill-processing lock
  - `syncFromOpenOrders` acquires `_fillProcessingLock` by default.
  - `AsyncLock` is re-entrant — callers already inside the lock rely on the intrinsic `isReentrant()` check instead of a `fillLockAlreadyHeld` parameter.
  - Direct call sites without the lock contract are prohibited.

- `INV-SYNC-007` Authoritative sync preserves fetched free balances
  - Free-balance values fetched during a sync must not be silently discarded; they seed the optimistic balance model.
  - If fetched balances are unavailable (failure/error), the optimistic model remains untouched rather than zeroed.
  - `synchronizeWithChain` must not double-deduct already-locked funds from fetched `buyFree`/`sellFree`.
  - After authoritative open-order sync, `checkFundDriftAfterFills` is expected to return `isValid=true` as a design consequence (no enforcement code exists — this sub-clause expresses the intended post-condition, not an assertion).

- `INV-SYNC-008` SPREAD-typed fills resolve the real side
  - A SPREAD slot can carry an on-chain order (spread-correction activation). Fill processing must resolve the real BUY/SELL side (chain order type, pays asset, or price-vs-startPrice convention) before pushing the fill or computing the transition.
  - A SPREAD-typed fill would silently drop the `deriveTargetBoundary` shift and produce an illegal SPREAD+on-chain state rejected by `validateOrder`.
  - The pays-asset mapping has ONE implementation (`order/fill_ledger.ts` `resolveTradedSide`, used by `_computeFillContext`, the unmatched-fill attribution and the queued pivot refresh). The SPREAD price fallback stays with the caller that owns the ladder (`resolveSpreadOrderSide`).
  - `slot.type` is the ACCOUNTING side and is retagged to the traded side by a partial-fill transition (so `size` stays dimensionally consistent for `recalculateFunds`). It is NOT rail identity: a repair proof must also read the level's geometry (`geometryTypeForSlotIndex`), and a fill-retagged slot on the opposite rail is still wrong-side. See `docs/FILL_PIPELINE.md` INV-FILL-002/INV-FILL-006.

---

## Maintenance Runtime

- `INV-MAINT-001` Pipeline in-flight defers maintenance
  - When `isPipelineEmpty` returns `isEmpty=false` (batch in-flight, recovery-in-flight, or broadcasting active), `checkSpreadCondition` and divergence corrections must be skipped.
  - Dust cancels mutate the chain, so they take the **exclusive placement region** (`withPlacement('dust-cancel')`) and defer to the next cycle when it is busy or the bot is shutting down — they are NOT "safe regardless of pipeline state". The rotation batch that follows the cancels runs after the region is released and acquires its own lease.
  - Pipeline signals (`batchInFlight`, `recoveryInFlight`, `broadcasting`) must be passed to `isPipelineEmpty`.

- `INV-MAINT-002` Illegal state abort
  - When `consumeIllegalStateSignal` returns a non-null signal, the maintenance cycle must:
    - Trigger immediate recovery sync (`_triggerStateRecoverySync`).
    - Skip persistence (`_persistAndRecoverIfNeeded`) in the same cycle.
    - Skip remaining maintenance steps (spread checks).
    - Arm one maintenance cooldown cycle (`_maintenanceCooldownCycles = 1`).

- `INV-MAINT-003` Maintenance cooldown
  - After a hard-abort (illegal state), the next maintenance cycle must skip all checks (spread, health, etc.).
  - Cooldown is exactly one cycle; normal checks resume on the subsequent cycle.
  - Cooldown must not stack or compound.

- `INV-MAINT-004` Maintenance idle gate
  - Maintenance must wait for a quiet window with no fill queue, sync, or batch activity (`BLOCKCHAIN_SETTLE_DELAY_MS`).
  - Recent activity tracking covers: fill queueing, fill processing completion, COW batch start/end, open-order sync, periodic fetches.

- `INV-MAINT-005` Dust-first ordering
  - Dust partials are cancelled immediately on detection — no delay, no timer.
  - Grid resync and structural maintenance wait only for the idle settle delay.

- `INV-MAINT-006` One re-center per armed guard generation
  - The spread-stale watchdog keys its one-re-center watermark on `resolveGuardGenerationKey`: the armed fill pivot. Every fill arms the guard (§9.16), so the refused-level generation leg is gone; one sweep gets one re-center per generation and the bounded `SPREAD_STALE_PIVOT_EXPIRE_MS` exit stays reachable.
  - Deferral and scheduling gates read pipeline liveness only through `readBotInFlightFlags` (all seven: the four destructive/scheduling gates, the fill consumer, the open-orders sync loop and the broadcast region-end drain); an unreadable counter is `ok: false` and defers (INV-FILL-003), never "idle". The leak watchdog force-clears non-finite counters and the deferred-rebalance stamp and re-invokes the drain; because a non-empty queue idle-gates maintenance, the fill retry path also calls it (without a second drain wake) and re-consumes, so a fail-closed gate still has a wake even while the queue is parked. Both liveness readers use declared field/keyof-union types (a typo cannot silently read `undefined`), and the unreadable answer is surfaced as `pipelineLivenessOk` in the metrics snapshot and the shutdown log.

---

## Grid Structure

- `INV-GRID-001` One-to-one order mapping
  - One grid slot = at most one on-chain order. No two chain orders may map to the same grid slot.
  - Sync engine tracks `matchedGridOrderIds` through both sync passes and skips already-matched slots.
  - Surplus orders (matched count above the per-side `coreOrders` + `edgeOrders` targets) are flagged for cancellation.

- `INV-GRID-002` One order per price level
  - The active grid must have at most one on-chain order per (type, price) pair.
  - Duplicate price levels are a structural violation — the sync engine must reject orphan adoption at a duplicate price, and the reconcile layer must cancel offenders on chain.
  - Size is irrelevant; any duplicate violates this invariant.

- `INV-GRID-003` Interior dust detection at duplicate price levels
  - Interior partials (not top-of-window) are eligible for dust detection if they share a price level with an ACTIVE sibling.
  - Top-of-window partials remain always eligible.
  - Two PARTIALs sharing a price with no active sibling do not qualify (left to rebalancer).

- `INV-GRID-004` Slot price equals its genesis level ([GRID_PRICE_INVARIANT.md](GRID_PRICE_INVARIANT.md))
  - `order.price` for a slot-`idx` order must equal `priceForSlot(idx, genesis)`; the genesis ladder is the only authoritative price for a slot.
  - Enforced at all six emission sites (CREATE / UPDATE / CREATE-FALLBACK, RECONCILE-CREATE / RECONCILE-UPDATE, STARTUP-CREATE): an off-grid emission is blocked, never broadcast.
  - Range guards (`isChainPriceOutOfGrid`) are bounds checks, not membership checks — they cannot substitute for this invariant.
  - Adoption keeps the slot's own level (a fill/chain price is metadata, not the slot's price); `loadGrid` repairs a pre-existing off-grid slot price at load.
  - A snapshot carrying orders but no usable ladder is **refused** before any mutation (`loadGrid`, before the startup resume decision, and at the persisted-row schema), and the sync entry refuses to reconcile a ladder-less grid at all — without a ladder no consumer has authority for a slot's price, which is what this invariant exists to prevent. The tolerance matcher that used to cover that state has been removed. `config.gridLimits.MISSING_GENESIS_POLICY` picks the response: `'rebuild'` (default, structural resync) or `'halt'` (manual reset). One decision, one module: `modules/order/genesis_policy.ts`.
  - Tests: GPI-001..015 (`tests/test_grid_price_invariant_guard.ts`), GPI-WIRE-001..009 (`tests/test_grid_price_invariant_wiring.ts`), LEGACY-ADOPT/MATERIALIZE/ADOPT-NAME (`tests/test_sync_out_of_grid_defer.ts`), GEN-01..17 + GEN-20/21 (19 cases, `tests/test_missing_genesis_policy.ts`).

---

<a id="reconcile"></a>
## Reconcile ([GRID_RECONCILE.md](GRID_RECONCILE.md))

- `INV-RECON-001` Rotation-only size updates in reconcile
  - `reconcileGrid` does not emit generic in-place size UPDATEs for active slot diffs.
  - Size-changing UPDATE actions are rotation updates (`newGridId` path).
  - Non-rotation size correction is handled by dedicated maintenance flows.

- `INV-RECON-002` Dust health gating parity
  - Dust health thresholding applies consistently to both CREATE and rotation destination holes.

- `INV-RECON-003` Reconcile cancels duplicate chain orders unconditionally
  - An unmatched chain order whose price equals an active same-type grid slot's price (exact slot-price equality via `priceSlotEqual` at the asset precision) is a suspected duplicate and must be cancelled on chain via `_cancelChainOrder` with `releaseUntrackedFunds: true`.
  - Cancelled IDs are filtered out of `unmatchedParsed` to prevent reprocessing.
  - No size guard — any duplicate at the same price is a violation.
  - The earlier fuzzy `SUSPECTED_DUPLICATE_TOLERANCE_MULTIPLIER` (5× `calculatePriceTolerance`) and `SUSPECTED_DUPLICATE_TOLERANCE_FLOOR` are removed; only exact price-level equality triggers a reconcile cancel.
  - Cancel deferral under `INV-RECON-006` applies before submission.

- `INV-RECON-004` Rebalance must not convert on-chain slots to SPREAD via CREATE
  - `performSafeRebalance` must not emit `CREATE` actions that convert existing on-chain slots into SPREAD orders.
  - On-chain mid-slot must keep its BUY/SELL type before commit.

- `INV-RECON-005` Extreme placement ordering
  - BUY placements must use nearest available free slots first (descending price, so the nearest-to-center slots fill first — `order/utils/order.ts` `buildOutsideInPairGroups`).
  - SELL placements must use nearest available free slots first (ascending price).

- `INV-RECON-006` Fresh-placement cancels are deferred for a grace window
  - A CANCEL action targeting an `orderId` placed within `TIMING.SURPLUS_CANCEL_GRACE_MS` (15 min) is deferred. The timestamp is written only by the lifecycle write funnel into `manager._placedAt`, and tested by `isFreshlyPlacedOrder`.
  - **Exemption (chain-observed wrong side).** A CANCEL for an order the correction queue holds as a chain-observed `typeMismatch` (`entry.typeMismatch === true` with a `chainOrderId`) is exempt: the chain already proved the side is wrong, so parking it adds a second 15-minute wait after the pre-batch drain deferred (active region) or failed. A plan-shaped CANCEL whose reason is `type-mismatch` is NOT exempt — it only proves master ≠ target, which is the stale-target lag this grace exists for. The exemption is a queue-provenance fact, not a grid blocker: see `docs/FILL_PIPELINE.md` INV-FILL-004.
  - A queued `typeMismatch` entry stays valid while the level's stored type OR its rail geometry still disagrees with the chain side; a retagged `slot.type` alone is not a repair (INV-SYNC-008 / `docs/FILL_PIPELINE.md` INV-FILL-006).
  - `COWRebalanceEngine.execute` drops the whole slot's action group for a deferred cancel (dropping only the CANCEL would let a paired CREATE fold back into an UPDATE and re-materialize the placement), then re-syncs the deferred slots from master via `workingGrid.syncFromMaster` so the commit does not virtualize a still-live order.
  - Divergence correction (`applyGridDivergenceCorrections`) applies the same guard after dropping any queued committed-size UPDATE for the not-desired/size-0 slot.
  - `grid-load`/`grid-init` load contexts are excluded so restarts do not suppress the sweep.

---

## Batch / Pipeline

- `INV-BATCH-001` Illegal state batch abort
  - `executeBatch` throws `ILLEGAL_SPREAD_STATE` on an illegal grid layout (emitted at `modules/order/utils/validate.ts`, propagated via `modules/order/manager.ts` `_throwOnIllegalState`).
  - `DEXBot._handleBatchHardAbort` (`dexbot_class.ts`) delegates to `handleBatchHardAbort` in `modules/dexbot_state_recovery.ts`: on `consumeIllegalStateSignal()` it **immediately** triggers `_triggerStateRecoverySync`, arms one maintenance cooldown cycle (`_maintenanceCooldownCycles = Math.max(current, 1)`), and returns `abortedForIllegalState: true`. The COW catch (`dexbot_cow_runtime.ts`) calls it, and `_processFillsWithBatching` returns immediately — recovery does not wait for the next maintenance tick.
  - `_abortFlowIfIllegalState` is the separate maintenance-tick path (`INV-MAINT-002`), not the batch-abort path.

- `INV-BATCH-002` Stale-only cancel fast path
  - When a cancel-only batch fails with "order does not exist" (stale), the handler must:
    - Virtualize the slot (`state = VIRTUAL`, `orderId = null`, `size = 0`, `rawOnChain = null`).
    - Return `stale: true`.
    - NOT trigger a recovery sync.
    - Track the stale order id in `_staleCleanedOrderIds` to prevent double-credit.
    - Preserve manager index validity.

- `INV-BATCH-003` "Cannot deduct" → recovery sync
  - When `executeBatch` throws "Cannot deduct all or more from order than order contains", the handler must:
    - Return `recoveredBySync: true`, `reason: 'ORDER_SIZE_DRIFT'`.
    - Trigger one recovery sync.
    - NOT virtualize the slot.
    - Preserve `orderId` until sync reconciles it.
    - NOT mark the order as stale-cleaned.
  - Fast path: if the batch result indicates `ORDER_SIZE_DRIFT_TARGETED` (`dexbot_state_recovery.ts`), a targeted repair applies the correction directly and skips `_triggerStateRecoverySync`.

---

## State / Lifecycle

- `INV-STATE-001` Bootstrap suppresses invariant checks
  - While `isBootstrapping()` is true, `_verifyFundInvariants` must be suppressed.
  - Suppression covers `recalculateFunds` and `_updateOrder` trigger paths.

- `INV-STATE-002` Recovery validation not masked by bootstrap
  - `_performStateRecovery` must detect drift even when `isBootstrapping()` is true.
  - Bootstrap suppression of invariant checks must not also suppress recovery validation.

- `INV-STATE-003` Grid resize respects budget after capping
  - BUY allocation must not exceed calculated budget after `_recalculateGridOrderSizesFromBlockchain` capping.

---

## Fund Registry

- `INV-REG-001` Cross-bot allocation ≤ proportional share
  - Per-bot committed amounts (sum of on-chain orders) must not exceed `totalChainBalance × allocatedPercent`.
  - Violation triggers an error-level log entry (not silent), with tolerance `max(PERCENT_TOLERANCE * 3, 0.15)`.
  - Registration is idempotent: the launcher pre-registers shared-account bots and each bot re-registers at startup (covers PM2), with allocations scoped by asset.
  - Release happens in `DEXBot.shutdown`; an entry is kept while siblings remain, and startup prunes entries for inactive bots.

- `INV-REG-002` Async-locked registry writes
  - All `fund_registry` mutations (register, update, release) hold an in-process async lock and a cross-process file lock.
  - Registry writes are atomic (tmp + rename); reads never see a partial file.

---

## Subscriptions

- `INV-SUB-001` Fill discovery via periodic polling
  - `startFillPolling` invokes `processObjects` per active subscription every `FILL_POLL_INTERVAL_MS` (default 60s).
  - `entry.active` and `entry.reconnecting` flags gate per-subscription work.
  - `fillPollInProgress` flag prevents overlapping poll ticks.

---

## Broadcast

- `INV-BROADCAST-001` BROADCAST_DEADLINE graceful recovery
  - On `BroadcastUncertainError`, the bot must:
    - Retry once with a fresh deadline window (`_executeWithRetryOnUncertain`).
    - Skip retry when `err.partialOnChainState` is true (pair-mode grouped execution).
    - After retry expiry, reconcile — `AsyncLock` is re-entrant so no special `fillLockAlreadyHeld` parameter is needed.
  - Daemon broadcast (`broadcastWithDeadline`) pins all
    `CREDENTIAL_DAEMON_BROADCAST_RETRIES` attempts to one node; only when they
    all fail with provably untransmitted failures (pre-send errors only) does
    it report the node to the health ledger (threshold → blacklist + shared
    health-cache exclusion, logged) and rotate to the next best node. Re-signing
    an uncertain broadcast would duplicate a landed transaction on chain (new
    tx ID per signature), so BROADCAST_DEADLINE is reported to the bot and
    retries happen only after chain verification.

- `INV-BROADCAST-002` Deadlock-free reconcile after uncertain broadcast
  - `_reconcileAfterUncertainBroadcast` does not need a `fillLockAlreadyHeld` flag because `AsyncLock` is re-entrant — a second `acquire()` from within the same execution context runs the callback directly instead of queueing.
  - The lock hierarchy requires `_syncLock(2)` to be acquired before `_gridLock(3)` in all paths; no `gridLockAlreadyHeld` bypass flag exists.

- `INV-BROADCAST-003` Verify-before-retry; never re-sign an uncertain broadcast
  - An uncertain outcome (RPC timeout, connection dropped with a response pending, unknown code) must never be re-signed — a re-sign would land a duplicate transaction on chain (new tx ID per signature).
  - Retries are limited to provably-untransmitted failures (pre-send connection/frame errors) and re-broadcast happens only after an AUTHORITATIVE absence read (non-empty, non-truncated chain read containing none of the batch's CREATEs).
  - Direct-key and claw broadcast paths classify failures via `modules/broadcast_failure.ts` and surface typed `BroadcastUncertainError` so the COW machinery engages instead of a blind error.

- `INV-BROADCAST-004` Truncated/empty reads are ambiguous, not authoritative absence
  - A `get_full_accounts` window capped at the order limit omits the freshest orders (by_account index = seller,id ascending — fresh creates sort last), so absence on a truncated/empty read can never free slots/capital, confirm a cancel, discard a batch, or clear pending-broadcast protection.
  - All absence decisions use `readOpenOrdersWithMeta`; truncated/empty snapshots defer (keep protection + request structural resync) instead of acting.

- `INV-BROADCAST-005` One exclusive placement region; one lease-liveness predicate
  - Every chain-mutating path (COW broadcast, reconcile Phase 1+2, correction drain, dust/residual cancel, pool swap) runs inside the exclusive placement region (`modules/order/placement_lock.ts`). The broadcast refcount only defers fills; it is not mutual exclusion.
  - The region is NOT reentrant. Nested work receives the holder's lease and verifies it with `manager.isPlacementLeaseCurrent(lease)` — `isPlacementActive()` is true for ANY holder and must never stand in for ownership.
  - Non-token holders must use `manager.withPlacement()` (single acquire/release contract, bounded wait, shutdown probe). `correctAllPriceMismatches` is the only nested consumer and takes the inherited lease explicitly.
  - Pending-broadcast liveness has ONE policy (`getLivePendingBroadcasts`): TTL, or TTL + a sync completed after the record, or 2× TTL hard cap. Every reader (COW guard, reconcile CREATE, reconcile surplus sweep, crossing candidates, maintenance lightweight-sync gate) uses it.
  - A PLACEMENT-BACKED hung region is torn down by ONE authority: `_clearStalePlacementRegion()` after `PLACEMENT_STALE_CLEAR_MS`, and it also clears that region's stale broadcast refcount atomically. The teardown's refcount clear is sound only because a refcount raised by a placement holder belongs to that same region; a refcount raised OUTSIDE any placement region (the spread-correction pre-broadcast hold in `order/grid.ts`) is not touched by it and is still cleared by its own watchdog. The broadcast watchdog refuses to act while a placement lease is held (so it only clears a refcount leaked without a lease), and the placement watchdog refuses a teardown while a bot-level pipeline counter younger than the bound proves progress.
  - The owner of a region must re-verify its own lease (`isPlacementLeaseCurrent`) before it BROADCASTS a CREATE/UPDATE batch: a watchdog teardown turns the lease into a stale token, and a resumed holder must abort instead of broadcasting unprotected (COW body: `PLACEMENT_LEASE_LOST`; reconcile Phase 1+2: the plan is discarded and the cycle defers). Pure cancel paths are exempt — a cancel carries its own order id and cannot duplicate a CREATE.


- `INV-TIME-001` Every timing window is classified, and self-healing windows are removal targets
  - `modules/timing_policy.ts` classifies every `TIMING` window as `external`, `bound`, `policy` or `self-healing`, each with a rationale; a `self-healing` window must also name the evidence that replaces it.
  - `tests/test_timing_policy.ts` fails on an unclassified window, so the inventory can only shrink by decision.
  - A wait that compensates for our own lost state is a bug with a timer attached; the fix is a lifecycle phase, not patience. See [TIMING_INVENTORY.md](TIMING_INVENTORY.md).

## Change Policy

- Any intentional invariant change must:
  - Update this document in the same PR/commit.
  - Include explicit rationale and risk note.
  - Add or update regression tests in the relevant test files.
