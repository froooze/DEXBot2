/**
 * tests/test_fill_pipeline_contract.ts
 *
 * The growth gate for the fill pipeline (docs/FILL_PIPELINE.md, P0).
 *
 * The fill path's bug family is not missing safeguards — it is the same
 * question answered in more than one place. This test pins the CURRENT
 * spelling of every such answer so that adding a fourth caller, a second
 * pivot writer, a third dedupe layer or a second fill-key implementation
 * fails the build instead of silently re-introducing the split.
 *
 * It is a RATCHET, not a spec:
 *   - these lists may SHRINK when a phase removes a duplicate,
 *   - they may only GROW by editing this file, which is the review.
 *
 * Baseline: `bc20d574` (2026-11-04), the last production-code commit before the
 * documentation integration. The ratchet itself was introduced in `b2f43d8a`.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const ROOT = process.cwd();
const SCAN_ROOTS = ['modules'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'tests', '.git']);

function collectTsFiles(dir: string, out: string[]): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            if (SKIP_DIRS.has(entry.name)) continue;
            collectTsFiles(full, out);
            continue;
        }
        if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
    }
}

const files: string[] = [];
assert.ok(fs.existsSync(path.join(ROOT, 'modules')), 'run from the repo root (modules/ not found)');
for (const dir of SCAN_ROOTS) collectTsFiles(path.join(ROOT, dir), files);
assert.ok(files.length > 100, `expected to scan the source tree, found ${files.length} files`);

const sources = new Map<string, string>();
for (const file of files) sources.set(path.relative(ROOT, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8'));

// The [1]-[7] ratchets pin the modules/ tree only. The new single-owner gates
// below scan EVERY TypeScript source file so a duplicate placed outside
// modules/ (analysis, scripts, a new adapter dir) is still caught.
const allFiles: string[] = [];
collectTsFiles(ROOT, allFiles);
const allSources = new Map<string, string>();
for (const file of allFiles) allSources.set(path.relative(ROOT, file).split(path.sep).join('/'), fs.readFileSync(file, 'utf8'));

let failures = 0;
function check(name: string, actual: unknown, expected: unknown) {
    try {
        assert.deepStrictEqual(actual, expected);
        console.log(`   ✓ ${name}`);
    } catch {
        failures += 1;
        console.error(`   ✗ ${name}\n      actual:   ${JSON.stringify(actual)}\n      expected: ${JSON.stringify(expected)}`);
    }
}

/** file -> occurrence count, for files that mention `token` at all. */
function countByFile(token: RegExp, map: Map<string, string> = sources): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [rel, text] of map) {
        const hits = (text.match(token) || []).length;
        if (hits > 0) out[rel] = hits;
    }
    return out;
}

/** Every file that has an ASSIGNMENT (not a read) to one of the named fields. */
function assignmentFiles(fields: string[]): string[] {
    const re = new RegExp(`\\b(${fields.join('|')})\\s*=[^=]`);
    const out: string[] = [];
    for (const [rel, text] of sources) if (re.test(text)) out.push(rel);
    return out.sort();
}

function testFillBatchCallSites() {
    console.log('\n[1] The batch processor has a pinned number of call sites');
    // 4 maintenance + 2 fill runtime + 4 startup call sites, plus the
    // definition (dexbot_class) and the interface declaration (types).
    check('call sites per file (no new adapter, no lost caller)', countByFile(/_processFillsWithBatching\(/g), {
        'modules/dexbot_maintenance_runtime.ts': 4,
        'modules/dexbot_fill_runtime.ts': 2,
        'modules/dexbot_startup_runtime.ts': 4,
        'modules/dexbot_class.ts': 1,
        'modules/types.ts': 1,
    });
}

function testPivotWriters() {
    console.log('\n[2] The LAST-FILL pivot has exactly two writers (the funnel + cold state)');
    check('assignment files', assignmentFiles(['_lastFilledPrice', '_lastFilledType', '_lastFilledAt', 'lastFillPivotSource']), [
        'modules/order/manager.ts',
        'modules/order/utils/system.ts',
    ]);
    check('no module outside the funnel sets a pivot scalar via a writable alias', (() => {
        const allowed = new Set(['modules/order/manager.ts', 'modules/order/utils/system.ts']);
        const offenders: string[] = [];
        for (const [rel, text] of sources) {
            if (allowed.has(rel)) continue;
            if (/(_lastFilledPrice|_lastFilledType|_lastFilledAt|lastFillPivotSource)\s*=[^=]/.test(text)) offenders.push(rel);
        }
        return offenders;
    })(), []);
}

function testCounterDebtOwners() {
    console.log('\n[3] The in-memory counter debt has exactly one writer and one consumer');
    // OrderManager constructs the Map; the single counter_debt helper creates
    // and replaces entries on fill intake. No other module may write it.
    const owners = Array.from(sources.keys()).filter((rel) =>
        /_counterDebt\s*=|\bdebt\.set\(/.test(sources.get(rel) || '')).sort();
    check('counter-debt assignment files', owners, [
        'modules/order/manager.ts',
        'modules/order/utils/counter_debt.ts',
    ]);
    check('no foreign counter-debt writer', owners.filter((rel) =>
        !['modules/order/manager.ts', 'modules/order/utils/counter_debt.ts'].includes(rel)), []);
}

function testBoundaryBudgets() {
    console.log('\n[3] Only the two crawl budgets remain; the re-anchor budget is gone');
    check('crawl budget assignment files', assignmentFiles(['_boundaryShiftBudget', '_boundaryShiftBudgetBase']), [
        'modules/dexbot_class.ts',
        'modules/dexbot_cow_runtime.ts',
        'modules/order/strategy.ts',
    ]);
    check('removed re-anchor budget has no writer', assignmentFiles(['_boundaryReanchorBudget']), []);
}

function testDedupeLayers() {
    console.log('\n[4] Dedupe layers are the known set (removal moves this list down)');
    // The surviving layers: the chain-size marker map, its per-fill amount
    // channel (`__chainSizeAppliedInt`), and the claim lease. The pre-P2
    // `alreadyAppliedChainSize` boolean is gone, and the OLD pattern missed
    // `accounting.ts` — the writer of the amount — entirely.
    const re = /_chainSizeAppliedFills|__chainSizeAppliedInt|_recentlyQueuedFills/g;
    check('files referencing a dedupe layer', Object.keys(countByFile(re)).sort(), [
        'modules/dexbot_class.ts',
        'modules/dexbot_fill_runtime.ts',
        'modules/dexbot_startup_runtime.ts',
        'modules/dexbot_state_recovery.ts',
        'modules/order/accounting.ts',
        'modules/order/grid.ts',
        'modules/order/lifecycle.ts',
        'modules/order/manager.ts',
        'modules/order/sync_engine.ts',
        'modules/types.ts',
    ]);
}

function testFillIdentityOwner() {
    console.log('\n[5] Fill identity and side resolution have one owner');
    check('fillKeyOf defined once', countByFile(/\bfunction fillKeyOf\b/g), {
        'modules/order/fill_ledger.ts': 1,
    });
    check('resolveTradedSide defined once', countByFile(/\bfunction resolveTradedSide\b/g), {
        'modules/order/fill_ledger.ts': 1,
    });
    check('no local buildFillKey definition remains', countByFile(/\bfunction buildFillKey\b/g), {});
    check('utils/order delegates through the ledger', /import \{ fillKeyOf, resolveTradedSide \} from '\.\.\/fill_ledger\.js'/.test(
        sources.get('modules/order/utils/order.ts') || ''
    ), true);
}

function testBlockerProjection() {
    console.log('\n[6] The blocker resolver composes; it does not add evidence');
    const system = sources.get('modules/order/utils/system.ts') || '';
    check('hasUnsettledFills is a projection over the fill-state codes', /fillStateBlockers\(readFillPipelineState\(source\)\)/.test(system), true);
    check('the fail-open catch is gone', /catch\s*(\(err\))?\s*\{\s*return \{ unsettled: false/.test(system), false);
    const codeUnion = system.slice(system.indexOf('export type GridUpdateBlockerCode'), system.indexOf('export interface GridUpdateBlocker'));
    check('the blocker code list is closed at eight codes', (codeUnion.match(/'[a-z-]+'/g) || []).length, 8);
    check('no declared code is unused (each one is produced)', (() => {
        const declared = (codeUnion.match(/'([a-z-]+)'/g) || []).map((c) => c.replace(/'/g, ''));
        return declared.filter((code) => !new RegExp(`code: '${code}'`).test(system));
    })(), []);
    check('escalation is a cycle counter, not a timing window', (() => {
        const constants = sources.get('modules/constants.ts') || '';
        return /GRID_BLOCKED_ESCALATE_CYCLES/.test(constants);
    })(), true);
}

function testRepairProof() {
    console.log('\n[7] The type-mismatch repair proof reads rail geometry, not only the label');
    const order = sources.get('modules/order/utils/order.ts') || '';
    check('the repair proof derives geometry from the live ladder position',
        /resolveLiveOrderLadderPosition\(slot[\s\S]{0,200}geometryTypeForSlotIndex\(/.test(order), true);
    check('the accept condition consults the rail contradiction',
        /geometryContradicts = geometryType !== null && geometryType !== targetType/.test(order), true);
}

function testDrainedBatchClassification() {
    console.log('\n[8] A drained batch is classified once, never re-asked after an await');
    // Pin TOTAL token counts, not `function NAME` declarations: a const-arrow,
    // a class method or a second call all add a token and fail the gate.
    check('classifier has one definition and two calls', countByFile(/\bclassifyDrainedFills\b/g, allSources), {
        'modules/dexbot_fill_runtime.ts': 3,
    });
    // wasRecentlyOwnCancelled prunes TTL entries and new cancels can be
    // recorded between fills; asking it again in the loop could disagree with
    // the verdict computed at the top of the drain. The owner file is excluded
    // (declaration + doc mention); every OTHER caller in the whole tree is
    // pinned, regardless of the argument spelling it uses.
    const predicateCallers = countByFile(/wasRecentlyOwnCancelled\(/g, allSources);
    delete predicateCallers['modules/chain_orders.ts'];
    check('stateful self-cancel predicate callers', predicateCallers, {
        'modules/dexbot_fill_runtime.ts': 1,
        'modules/order/grid_reconcile.ts': 2,
    });
    const fill = allSources.get('modules/dexbot_fill_runtime.ts') || '';
    check('live drain classifies before the loop', /const decisions = classifyDrainedFills\(allFills, bot, chainOrders, 'live'\)/.test(fill), true);
    check('live loop reuses that decision', /const decision = decisionByIndex\.get\(i\)/.test(fill), true);
    check('live loop honours the decision', /decision\?\.selfCancelArtifact/.test(fill), true);
    const startup = allSources.get('modules/dexbot_startup_runtime.ts') || '';
    check('startup reuses the shared classifier', /import \{[^}]*\bprocessableDrainedFills\b/.test(startup), true);
}

function testDebtStampIdentity() {
    console.log('\n[9] Counter-debt stamp identity has one resolver');
    check('alias resolver token count', countByFile(/\bfindCounterDebtKeyByStamp\b/g, allSources), {
        'modules/dexbot_cow_runtime.ts': 2,
        'modules/order/utils/counter_debt.ts': 2,
    });
    const cow = allSources.get('modules/dexbot_cow_runtime.ts') || '';
    check('confirmation settles through the resolver', /findCounterDebtKeyByStamp\(debt, key\)/.test(cow), true);
    // Pin every mention of the plan stamp, not just `name =` — a compound
    // write, an increment or a destructured assignment all add a mention.
    check('plan stamp writers', countByFile(/\bselectedPlanSeq\b/g, allSources), {
        'modules/order/strategy.ts': 7,
        // The restart loader's reset lives in the owning module too: a
        // restored debt must not inherit an in-flight stamp.
        'modules/order/utils/counter_debt.ts': 4,
        'modules/types.ts': 1,
    });
    check('stamp-time owners', countByFile(/\bselectedAt\b/g, allSources), {
        'modules/order/strategy.ts': 1,
        'modules/order/utils/counter_debt.ts': 4,
        'modules/types.ts': 1,
    });
    check('price disambiguation has one owner', countByFile(/\bsameFillPrice\b/g, allSources), {
        'modules/order/utils/counter_debt.ts': 3,
    });
    check('degraded price decoder has one owner', countByFile(/\bpriceFromDegradedKey\b/g, allSources), {
        'modules/order/utils/counter_debt.ts': 2,
    });
}

function testResidualVerdictConsumer() {
    console.log('\n[10] The drained residual verdict has one owner and one matched consumer');
    check('batch verdict builder token count', countByFile(/\bpartialFillIndexes\b/g, allSources), {
        'modules/dexbot_fill_runtime.ts': 2,
    });
    // The live, bootstrap and post-reset drains must all map their residual
    // verdict through the one exported helper, not three inline copies.
    check('drained verdict mapper token count', countByFile(/\bdrainedBatchPartialIndexes\b/g, allSources), {
        'modules/dexbot_fill_runtime.ts': 3,
        'modules/dexbot_startup_runtime.ts': 2,
    });
    check('fullness decision has one owner', countByFile(/\blet isEffectivelyFull\b/g, allSources), {
        'modules/order/sync_engine.ts': 1,
    });
    const sync = allSources.get('modules/order/sync_engine.ts') || '';
    check('matched writer carries the drain stamp', /isPartial === true \? \{ isPartial: true \} : \{\}/.test(sync), true);
    check('a reclassified partial never cancels its live order', /residualCancel = null;/.test(sync), true);
    check('residual cancels are gated on a full transition', /residualCancels: result\.isFull && result\.residualCancel/.test(sync), true);
}

function testAdoptionPark() {
    console.log('\n[11] An adoption-deferred fill survives the parked-queue cap');
    check('park helper token count', countByFile(/\bparkFillsForTotalsRetry\b/g, allSources), {
        // The fourth call is the accounting-error retry for an orphan; the
        // fifth is the shared tracked-fill error helper: a tracked drain that
        // spliced the fill out of its queue must also park it, not drop it.
        'modules/dexbot_fill_runtime.ts': 5,
    });
    const fill = allSources.get('modules/dexbot_fill_runtime.ts') || '';
    const startup = allSources.get('modules/dexbot_startup_runtime.ts') || '';
    check('both tracked drains route an accounting error through the park helper',
        /handleErroredTrackedFill\(/.test(fill) && /handleErroredTrackedFill\(/.test(startup), true);
    // Scope the flag to the ADOPTION handoff so it cannot be moved to an
    // unrelated park call while this one silently drops its fill.
    check('adoption handoff opts into overflow preservation',
        /parkFillsForTotalsRetry\(bot, opts\.chainOrders,[\s\S]{0,300}?preserveOnOverflow: true/.test(fill), true);
    check('the helper honours it', /parked\.length \+ fills\.length > maxParked && options\.preserveOnOverflow === true/.test(fill), true);
}

function testDurabilityHandoffGates() {
    console.log('\n[12] No credited fill escapes the cycle durability set');
    const fill = allSources.get('modules/dexbot_fill_runtime.ts') || '';
    check('orphan credits register their key for the cycle flush',
        /bookedFillKeys: pendingFillKeysForCurrentCycle/.test(fill), true);
    check('batch-committed flush fails closed',
        /'fill-batch-committed', \{ throwOnError: true \}/.test(fill), true);
    const maint = allSources.get('modules/dexbot_maintenance_runtime.ts') || '';
    check('shared fetch cadence resolves the wired account too',
        /const account = bot\.config\?\.preferredAccount[\s\S]{0,240}?isSharedAccount\(account\)/.test(maint), true);
}

function run() {
    console.log('Fill pipeline contract (ratchet) tests');
    testFillBatchCallSites();
    testPivotWriters();
    testCounterDebtOwners();
    testBoundaryBudgets();
    testDedupeLayers();
    testFillIdentityOwner();
    testBlockerProjection();
    testRepairProof();
    testDrainedBatchClassification();
    testDebtStampIdentity();
    testResidualVerdictConsumer();
    testAdoptionPark();
    testDurabilityHandoffGates();
    if (failures > 0) {
        console.error(`\n❌ ${failures} fill-pipeline contract assertion(s) failed`);
        console.error('   A new caller/writer/duplicate appeared. Edit this ratchet deliberately or remove the duplicate.');
        process.exit(1);
    }
    console.log('\n✅ Fill pipeline contract holds');
}

run();
