# Modules

This is the core runtime of DEXBot2 — the part that actually places orders, tracks fills, and manages the grid on the BitShares blockchain. Entrypoint files (`dexbot.ts`, `bot.ts`, `pm2.ts`, `unlock.ts`, `credential-daemon.ts` in the repo root) launch and orchestrate what lives here.

Everything below covers bot lifecycle, order management, blockchain connectivity, fill processing, grid maintenance, credential security, and MPA/credit workflows — all the code that isn't an entrypoint, adapter, analysis tool, or bridge.

## Where to Start

If you're new to the codebase, read these files in order (~20 minutes):

1. **`constants.ts`** — all tuning parameters and defaults live here; gives you a map of the system's knobs, and `buildDefaultGeneralSettings()` builds the canonical default `general.settings.json` document (first-run, editor fallback, local-overrides merge all share it)
2. **`dexbot_class.ts`** — the top-level orchestrator; shows how bot startup, fill processing, and maintenance connect
3. **`order/manager.ts`** — the central controller for the grid; read the constructor and `_applySafeRebalanceCOW()`
4. **`order/grid.ts`** — how the geometric grid is generated and sized

After those four, branch out into `order/accounting.ts` (fund tracking), `order/strategy.ts` (rebalancing logic), and `dexbot_fill_runtime.ts` (fill processing pipeline).

## Layout

```
modules/
├── dexbot_class.ts                bot lifecycle orchestration
├── dexbot_cow_runtime.ts          COW rebalance runtime
├── dexbot_credential_client.ts    credential daemon client
├── dexbot_fill_runtime.ts         fill processing pipeline
├── dexbot_maintenance_runtime.ts  sync loops, grid maintenance, triggers
├── dexbot_startup_runtime.ts      bot startup runtime
├── dexbot_state_recovery.ts       state recovery after restart
├── bitshares_client.ts            blockchain connection manager
├── node_manager.ts                multi-node health and failover
├── node_connect_policy.ts         node connection/failover policy
├── chain_orders.ts                blockchain order operations
├── account_orders.ts              account order queries
├── credit_runtime.ts              MPA/credit deal workflow executor
├── credit_pricing.ts              credit/debt pricing helpers
├── cr_planner.ts                  collateral-ratio planning
├── version_notice.ts              passive npm-registry version check + status line
├── git_remote_url.ts              git remote-URL parse/redact (shared by version notice + updater)
├── cli_start_onboarding.ts        first-run setup routing for `dexbot start`
├── cli_start_output.ts            launcher notice formatting
├── cli_colors.ts                  shared CLI color palette + `colorize()`
├── cli_progress.ts                shared `[Tag]` lines: progress, section, warnings, summary, saved link
├── liquidity_pool_ref.ts          pool id / pool token resolution (shared by liq/tv/dw/vol)
├── chain_scan.ts                  batched object-id walk for list-less types (1.13/1.15)
├── asset_lookup.ts                case-insensitive asset refs (symbol/id) for every CLI
├── credential_runtime.ts          daemon socket/path helpers + private-path security
├── credential_policy.ts           signing policy validation
├── credential_session_cache.ts    encrypted session cache
├── constants.ts                   central config and tuning params
├── bot_defaults.ts                bot defaults seeder (draft/entry/runtime-config modes)
├── config.ts                      load-time process.env snapshot
├── env.ts                         isBrowser/hasProcess detection
├── runtime.ts                     process abstraction singleton
├── lazy_shim.ts                   lazy named-export passthrough (require-on-call)
├── runtime_settings.ts            per-bot runtime settings resolver
├── paths.ts                       guarded path resolution
├── path_api.ts                    portable path abstraction for ESM/browser
├── settings_merge.ts              consolidated settings merge
├── fund_registry.ts               shared-account fund registry
├── authority_resolver.ts          signing key resolution
├── key_store.ts                   key storage (node-only)
├── process_discovery.ts           Linux /proc/* filesystem reads
├── grid_price_source.ts           grid center price source resolution
├── validate_profiles.ts           profile validation
├── general_settings.ts            global settings loader
├── bot_settings.ts                per-bot settings loader
├── graceful_shutdown.ts           signal handling and cleanup
├── bots_file_lock.ts              profile write serialization
├── account_bots.ts                bots.json read/write
├── bot_rename_migration.ts        persisted state migration on bot rename
├── broadcast_failure.ts           broadcast failure classification
├── chain_keys.ts                  master-password vault + signing-key retrieval
├── daemon_node_health.ts          daemon-side node failure ledger (shared rules)
├── node_failure_ledger.ts         node failure counting shared by bot + daemon
├── node_flap_score.ts            time-decayed connection-churn score used for node ranking
├── node_health_cache.ts           shared node-health cache file I/O + ordering
├── socket_json_client.ts          newline-delimited JSON Unix-socket client
├── market_adapter_whitelist.ts    adapter whitelist I/O
├── outcome.ts                     three-valued Outcome construction (applied/rejected/unknown)
├── timing_policy.ts               timing-window audit: EXTERNAL/BOUND/POLICY/SELF_HEALING classification
├── types.ts                       shared type definitions
│
├── crypto/                        cross-environment crypto providers
│   ├── index.ts                   barrel export
│   ├── provider.ts                abstract crypto provider interface
│   ├── browser_provider.ts        Web Crypto based provider
│   ├── node_provider.ts           Node crypto based provider
│   ├── sync.ts                    crypto provider lazy loader
│   ├── pure_ripemd160.ts          pure-JS ripemd160 fallback
│   ├── pure_scrypt.ts             pure-JS scrypt fallback
│   └── pure_secp256k1.ts          pure-JS secp256k1 fallback
│
├── storage/                       portable storage abstraction
│   ├── index.ts                   barrel export
│   ├── types.ts                   storage adapter interface
│   ├── browser_adapter.ts         in-memory Map backed by IndexedDB
│   └── node_adapter.ts            fs.*Sync based adapter
│
├── order/                         order lifecycle and grid management
│   ├── manager.ts                 OrderManager — central controller, COW rebalance
│   ├── grid.ts                    grid generation, sizing, spread correction, health
│   ├── working_grid.ts            COW grid wrapper for safe mutations
│   ├── strategy.ts                grid rebalancing, consolidation, rotation
│   ├── accounting.ts              fund tracking, fee accounting
│   ├── sync_engine.ts             blockchain sync, fill detection, reconciliation
│   ├── lifecycle.ts               one record per slot: chain existence, phase, evidence, clocks (docs/ORDER_LIFECYCLE.md)
│   ├── fill_ledger.ts             fill identity, traded-side resolution, booked membership (docs/FILL_PIPELINE.md)
│   ├── genesis_policy.ts          missing-ladder refusal + rebuild policy (docs/GRID_PRICE_INVARIANT.md)
│   ├── grid_reconcile.ts          startup grid reconciliation (docs/GRID_RECONCILE.md)
│   ├── grid_reconcile_internal.ts internal grid reconciliation helpers
│   ├── placement_lock.ts          exclusive chain-mutating region: FIFO lease, non-reentrant, bounded wait
│   ├── recovery_broadcast_mutex.ts synchronous fence between COW broadcasts and structural recovery
│   ├── index.ts                   barrel export
│   ├── logger.ts                  order-scoped logging
│   ├── logger_state.ts            logger state management
│   ├── processed_fill_store.ts    fill deduplication persistence
│   ├── async_lock.ts              async mutex
│   ├── format.ts                  numeric formatting helpers
│   ├── export.ts                  trade history export
│   └── utils/                     math, order predicates, validation, system helpers
│       ├── math.ts                precision conversion, RMS divergence, rail geometry
│       ├── counter_debt.ts        single in-memory owner of the one-counter-per-fill obligation ledger
│       ├── order.ts               order state predicates, grid indexing, reconciliation helpers
│       ├── slot.ts                slot/price-level helpers
│       ├── system.ts              system utilities, price derivation, fill deduplication
│       ├── timeout.ts             bounded wait helpers
│       ├── validate.ts            order validation, grid reconciliation, COW action building
│       └── withPoolRef.ts         startPrice mode + poolRef resolution
│
├── launcher/                      process lifecycle (PM2, unlock, isolated)
│   ├── adapter_requirement.ts     canonical market-adapter requirement (single source of truth)
│   ├── bot_supervisor.ts          per-bot process supervision
│   ├── child_env.ts               child process environment
│   ├── credential_bootstrap.ts    daemon startup
│   ├── credential_daemon.ts       daemon launch controller
│   ├── credential_secret.ts       secret management
│   ├── foreign_cred_daemon.ts     external daemon client
│   ├── headless_password.ts       headless password storage
│   ├── instance_lock.ts           per-account single-controller lock
│   ├── launch_modes.ts            monolithic vs isolated routing
│   ├── market_adapter_runtime.ts  adapter process lifecycle
│   ├── market_adapter_watchdog.ts adapter process watchdog
│   ├── monolithic_runtime.ts      monolithic bot runtime
│   ├── monolithic_conflict.ts     monolithic-vs-PM2 controller conflict probe (exit 73)
│   ├── runtime_entry.ts           bot process entry
│   ├── runtime_mode.ts            runtime mode detection and status routing
│   ├── status_reporting.ts        process status reporter
│   └── supervisor_control.ts      supervisor orchestration
│
├── bitshares-native/              native blockchain client
│   ├── chain_client.ts            blockchain read API
│   ├── index.ts                   barrel export
│   ├── lru_cache.ts               LRU cache for blockchain reads
│   ├── signing_client.ts          transaction signing
│   ├── transport.ts               WebSocket transport
│   ├── subscriptions.ts           event subscriptions
│   ├── resolvers.ts               operation/object resolvers
│   ├── tx/                        transaction building
│   │   ├── builder.ts             transaction builder
│   │   └── tx_cache.ts            builder fee/tx cache
│   ├── serial/                    serialization
│   │   ├── index.ts               barrel export
│   │   ├── chain_constants.ts     chain id / address prefix / precision constants
│   │   ├── lazy_buffer.ts         lazy Node Buffer accessor (keeps node:buffer out of browser bundles)
│   │   ├── operations.ts          operation serializers
│   │   ├── serializer.ts          serializer core
│   │   └── types.ts               protocol type codecs
│   └── crypto/                    cryptographic primitives
│       ├── ecc.ts                 Node ECC (sync, Buffer)
│       ├── ecc.browser.ts         browser ECC (async, Uint8Array)
│       ├── ecc_core.ts            platform-neutral ECC core shared by ecc.ts / ecc.browser.ts
│       └── ecc_selector.ts        platform ECC selector
│
└── utils/
    ├── asset_symbols.ts           asset symbol/object-id canonicalization helpers
    ├── base58check.ts             Base58Check encoding
    ├── build_dir.ts               BUILD_DIR constant helper
    ├── chain_logs.ts              shared chain log helpers
    ├── errors.ts                  getErrorMessage helper
    ├── sanitize_key.ts            shared sanitizeKey helper
    ├── text_width.ts              display-width-aware text measurement (CJK/emoji tables)
    └── time_range.ts              month→hour lookback conversion (analysis range flags)
```

## Key Relationships

```
dexbot.ts / bot.ts / pm2.ts / unlock.ts  (entrypoints)
    │
    ├── launcher/           process lifecycle, credential daemon
    │
    └── dexbot_class.ts     orchestrates:
         ├── dexbot_fill_runtime.ts        order/ (manager, accounting, grid, sync)
         ├── dexbot_maintenance_runtime.ts order/ (sync engine, grid reconcile)
         ├── credit_runtime.ts             cr_planner.ts
         ├── bitshares_client.ts           node_manager.ts
         │                                  └── bitshares-native/ (chain_client, signing_client)
         └── credential_runtime.ts         credential_policy.ts
```

In plain terms: the **entrypoints** (in the repo root) start processes and hand off to the **launcher**, which boots the credential daemon and bot supervisor. **`dexbot_class.ts`** is the main orchestrator — it wires together the fill runtime (reacts to fills as they happen), the maintenance runtime (periodic sync and grid health checks), and the credit runtime (MPA/debt workflows). The **order subsystem** (`order/`) owns the grid: generating it, syncing it with the blockchain, tracking funds, and rebalancing. The **native client** (`bitshares-native/`) handles all direct blockchain communication so no external trading libraries are needed.

External consumers — other parts of DEXBot2 interact with modules through these touchpoints:

- **`market_adapter/`** — the price adapter reads tuning constants from `constants.ts` and writes trigger files that `dexbot_maintenance_runtime.ts` picks up to decide when to regenerate the grid
- **`claw/`** — the AI bridge layer reads bot profiles and uses the credential client to sign transactions on behalf of the decision loop
- **`analysis/`** — research scripts and operational tools: AMA parameter fitting, trend/volatility/regime charting, bot parameter sweep backtests, bot activity queries, and FIFO-based trade PnL analysis

## Design Principles

- **Zero runtime dependencies** — no npm trading/blockchain libraries; the native client and serialization live in `bitshares-native/`, and the cross-environment crypto providers (Web Crypto / Node crypto plus pure-JS fallbacks) in `crypto/`. `package.json` declares no `dependencies`, which eliminates supply-chain risk and keeps the bot fully self-contained.
- **Copy-on-write** — `order/working_grid.ts` provides isolated COW mutations; master grid is immutable during rebalance. The grid is never modified in-place; a working copy is built, mutated, and committed atomically only after blockchain operations succeed.
- **Fund-driven sizing, fill-driven boundary** — available funds set order sizing and budget allocation, not the boundary position; no forced allocations. The boundary moves only through boundary crawl on fills or spread promotion onto orders placed in the same atomic batch.
- **Replay-safe accounting** — `dexbot_class.ts` constructs `order/processed_fill_store.ts`, `dexbot_fill_runtime.ts` configures it and hands it to the `OrderManager`, and `order/accounting.ts` consults it before counting a fill. If the bot restarts mid-fill, it can safely replay without creating duplicate orders.
- **Daemon-backed signing** — the credential daemon holds decrypted keys; modules never handle raw private keys. If the main bot crashes, keys stay encrypted on disk — only the small daemon process sees them.
- **Gap-slot batch processing** — each fill batch and broadcast is capped at the current grid's gap-slot count + 1. A queue at or below that depth is processed as one unified batch; deeper queues are chunked at the same deterministic cap.

## Related

- [Architecture overview](../docs/architecture.md) — high-level system design and data flows
- [Developer guide](../docs/developer_guide.md) — glossary, code reading roadmap, and common tasks
- [Copy-on-write master plan](../docs/COPY_ON_WRITE_MASTER_PLAN.md) — COW grid architecture rationale
- [COW invariants](../docs/COW_INVARIANTS.md) — safety guarantees for grid mutations
- [Fund movement & accounting](../docs/FUND_MOVEMENT_AND_ACCOUNTING.md) — fund tracking algorithms and formulas
- [Credential security](../docs/CREDENTIAL_SECURITY.md) — key handling and daemon-backed signing details
- [Grid recalculation](../docs/GRID_RECALCULATION.md) — when and how the grid resets or regenerates
- [Grid price invariant](../docs/GRID_PRICE_INVARIANT.md) — genesis ladder as the only authoritative slot price
- [Grid reconcile](../docs/GRID_RECONCILE.md) — startup reconciliation of the persisted grid
- [Market adapter](../market_adapter/README.md) — AMA pricing, dynamic weights, and signal pipeline
- [Claw bridge](../claw/README.md) — AI layer integration and command dispatch
