/**
 * CDP: a counter debt was the only fill fact that died on restart. The credit
 * and its dedup key survived, but a counter CREATE broadcast before the crash
 * left no in-memory obligation, so the consumed rail was refilled same-side.
 * These pins cover the snapshot roundtrip and the conservative restore gate.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { PATHS } = require('../modules/paths');
const { AccountOrders } = require('../modules/account_orders');
const { persistGridSnapshot, restorePersistedCounterDebts } = require('../modules/order/utils/system');
const { ORDER_TYPES } = require('../modules/constants');

let passed = 0;
let failed = 0;
async function run(name: string, fn: () => void | Promise<void>) {
    try {
        await fn();
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failed++;
        console.error(`  ✗ ${name}`);
        console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    }
}

function makeManager() {
    return {
        orders: new Map([
            ['slot-4', { id: 'slot-4', price: 100, type: ORDER_TYPES.BUY }],
            ['slot-8', { id: 'slot-8', price: 104, type: ORDER_TYPES.SELL }],
        ]),
        config: {},
        funds: { btsFeesOwed: 0 },
        accountTotals: {},
        boundaryIdx: 5,
        assets: null,
        _genesis: null,
        _gapEvacStreaks: new Map(),
        _pendingFillCrawls: [],
        _counterDebt: new Map(),
    };
}

function debt(over: Record<string, unknown> = {}) {
    return {
        fillKey: '1.7.9:500:h9', fillSide: ORDER_TYPES.SELL, fillSlotId: 'slot-4',
        counterSide: ORDER_TYPES.BUY, counterSlotId: 'slot-8', at: Date.now(),
        attempts: 0, price: 100, aliases: ['degraded|1.7.9|500|100'],
        selectedInCycle: true, selectedPlanSeq: 3, selectedAt: Date.now(),
        ...over,
    };
}

async function main() {
    console.log('=== CDP: owed counters survive a restart ===');

    await run('CDP-1 persistGridSnapshot serializes debts without process stamps', async () => {
        const mgr: any = makeManager();
        mgr._counterDebt.set('1.7.9:500:h9', debt());
        let args: unknown[] = [];
        const store: any = { storeMasterGrid: async (...a: unknown[]) => { args = a; } };
        assert.strictEqual(await persistGridSnapshot(mgr, store), true);
        const rows = args[11] as Record<string, unknown>[];
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].fillKey, '1.7.9:500:h9');
        assert.strictEqual(rows[0].selectedInCycle, undefined, 'in-flight flags are process-local');
        assert.strictEqual(rows[0].selectedPlanSeq, undefined);
        assert.strictEqual(rows[0].selectedAt, undefined);
        assert.deepStrictEqual(rows[0].aliases, ['degraded|1.7.9|500|100']);
    });

    await run('CDP-2 empty ledger persists an explicit clear', async () => {
        const mgr: any = makeManager();
        let args: unknown[] = [];
        const store: any = { storeMasterGrid: async (...a: unknown[]) => { args = a; } };
        assert.strictEqual(await persistGridSnapshot(mgr, store), true);
        assert.deepStrictEqual(args[11], [], 'settled debts must not resurrect on restart');
    });

    await run('CDP-3 restore keeps valid debts, drops stale slots and process stamps', () => {
        const bot: any = {
            manager: makeManager(),
            accountOrders: { loadCounterDebts: () => [
                debt({ fillKey: 'valid', fillSlotId: 'slot-4', counterSlotId: 'slot-8' }),
                debt({ fillKey: 'stale-slot', fillSlotId: 'slot-99', counterSlotId: 'slot-8' }),
                debt({ fillKey: 'expired', at: Date.now() - 5 * 60 * 60 * 1000 }),
                { fillKey: 'malformed', fillSide: 'SPREAD' },
            ] },
        };
        const logs: string[] = [];
        const result = restorePersistedCounterDebts(bot, { log: (m: string) => logs.push(m) });
        assert.strictEqual(result.restored, 1);
        assert.strictEqual(result.dropped, 3);
        const restored = bot.manager._counterDebt.get('valid');
        assert.ok(restored);
        assert.strictEqual(restored.selectedInCycle, false);
        assert.strictEqual(restored.selectedPlanSeq, 0);
        assert.strictEqual(restored.selectedAt, undefined);
        assert.deepStrictEqual(restored.aliases, ['degraded|1.7.9|500|100']);
        assert.ok(logs.some((m) => m.includes('Restored 1 owed counter')));
    });

    await run('CDP-4 an in-memory debt wins over the restored row', () => {
        const bot: any = {
            manager: makeManager(),
            accountOrders: { loadCounterDebts: () => [debt({ fillKey: 'same-key', price: 999 })] },
        };
        bot.manager._counterDebt.set('same-key', debt({ price: 100 }));
        const result = restorePersistedCounterDebts(bot, { log: () => {} });
        assert.strictEqual(result.restored, 0);
        assert.strictEqual(bot.manager._counterDebt.get('same-key').price, 100);
    });

    await run('CDP-5 AccountOrders roundtrip, explicit clear and rebuild wipe', async () => {
        const botKey = `cdp-test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const file = path.join(PATHS.ORDERS_DIR, `${botKey}.json`);
        const store = new AccountOrders({ botKey });
        try {
            await store.storeMasterGrid([], 0, 5, null, null, null, null, undefined, undefined,
                undefined, undefined, [debt({ fillKey: 'roundtrip', price: 100 })]);
            const loaded = store.loadCounterDebts(true);
            assert.strictEqual(loaded.length, 1);
            assert.strictEqual(loaded[0].fillKey, 'roundtrip');
            assert.strictEqual(loaded[0].price, 100);
            assert.ok(JSON.parse(fs.readFileSync(file, 'utf8')).counterDebts,
                'the row must be on disk, not only in the load cache');
            await store.storeMasterGrid([], 0, 5, null, null, null, null, undefined, undefined,
                undefined, undefined, []);
            assert.strictEqual(store.loadCounterDebts(true).length, 0, 'an empty array clears the row');
            await store.storeMasterGrid([], 0, 5, null, null, null, null, undefined, undefined,
                undefined, undefined, [debt({ fillKey: 'again' })]);
            await store.clearGrid();
            assert.strictEqual(store.loadCounterDebts(true).length, 0, 'a rebuilt grid wipes generation-scoped debts');
        } finally {
            try { fs.unlinkSync(file); } catch { /* already gone */ }
        }
    });

    await run('CDP-6 restore precedes the crawl apply (which persists and clears)', () => {
        for (const rel of ['modules/dexbot_startup_runtime.ts', 'modules/dexbot_state_recovery.ts']) {
            const src = fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
            const restoreAt = src.indexOf('restorePersistedCounterDebts(bot');
            const crawlAt = src.indexOf('applyPersistedPendingCrawls(bot');
            assert.ok(restoreAt >= 0 && crawlAt >= 0, `${rel}: both restore points must exist`);
            assert.ok(restoreAt < crawlAt,
                `${rel}: restoring after the crawl apply would be wiped by its persistGrid`);
        }
    });

    console.log(`\nCDP summary: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
