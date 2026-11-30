/**
 * TFE: a tracked fill whose credit throws must be retried, not silently
 * dropped. The orphan path was pinned in test_grid_fill_discipline (GD-12);
 * the two TRACKED drains (bootstrap and post-reset) used to treat `error`
 * exactly like `duplicate`: `continue`, no claim release, no park and no
 * open-orders sync. Both drains splice the fill out of their queue first, so
 * a transient accounting failure lost its proceeds and its counter.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { handleErroredTrackedFill, processFillsWithBootstrapMode } = require('../modules/dexbot_fill_runtime');

let passed = 0;
let failed = 0;
function run(name: string, fn: () => void) {
    try {
        fn();
        passed++;
        console.log(`  ✓ ${name}`);
    } catch (err) {
        failed++;
        console.error(`  ✗ ${name}`);
        console.error(`    ${err instanceof Error ? err.message : String(err)}`);
    }
}
async function runAsync(name: string, fn: () => Promise<void>) {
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
function source(rel: string): string {
    return fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
}

function makeParkBot() {
    return {
        _fillTotalsParkedFills: [] as any[],
        _fillTotalsRetryTimer: {}, // suppress the timer; this test checks the park bookkeeping
        _recentlyQueuedFills: new Map<string, number>(),
        manager: { logger: { log: () => {} } },
    };
}

async function main() {
    console.log('=== TFE: errored tracked fills are released, parked and re-synced ===');

    run('TFE-1 an errored tracked fill releases both claims and is parked', () => {
        const bot: any = makeParkBot();
        bot._recentlyQueuedFills.set('K', Date.now());
        bot._fillTotalsParkedFills = Array.from({ length: 1000 }, (_, i) => ({ id: `old-${i}`, op: [4, { order_id: `1.7.${i}` }] }));
        const logs: string[] = [];
        bot.manager.logger.log = (m: string) => logs.push(String(m));
        const claimed = new Set(['K']);
        const fill = { id: 'h1', block_num: 500, op: [4, { order_id: '1.7.9' }] };
        const needsSync = handleErroredTrackedFill(bot, null, fill, 'K', claimed, true);
        assert.strictEqual(needsSync, true, 'the caller must request an open-orders sync');
        assert.strictEqual(claimed.has('K'), false, 'the cycle claim must be released for the retry');
        assert.strictEqual(bot._recentlyQueuedFills.has('K'), false, 'the lease claim must be released too');
        const parked = bot._fillTotalsParkedFills[bot._fillTotalsParkedFills.length - 1];
        assert.strictEqual(parked.id, fill.id, 'the raw fill must be parked for retry');
        assert.strictEqual((parked.op[1] as { order_id?: string }).order_id,
            (fill.op[1] as { order_id?: string }).order_id, 'the chain order id must survive the park');
        assert.strictEqual(parked.isPartial, true, 'the retained residual verdict must travel with the retry');
        assert.strictEqual(bot._fillTotalsParkedFills.length, 1001,
            'an uncredited fill must be kept even when the park is at its cap');
        assert.ok(logs.some((m) => m.includes('parked for retry')));
    });

    run('TFE-2 bootstrap routes an accounting error through the park helper', () => {
        const fillSrc = source('modules/dexbot_fill_runtime.ts');
        assert.ok(/status === 'error'[\s\S]{0,600}?handleErroredTrackedFill\(/.test(fillSrc),
            'the bootstrap drain must route an accounting error through handleErroredTrackedFill');
    });

    run('TFE-3 post-reset routes an accounting error through the park helper', () => {
        const startupSrc = source('modules/dexbot_startup_runtime.ts');
        assert.ok(/status === 'error'[\s\S]{0,600}?handleErroredTrackedFill\(/.test(startupSrc),
            'the one-shot POST-RESET drain must route an accounting error through handleErroredTrackedFill');
    });

    run('TFE-4 a missing key still parks (never silently drops)', () => {
        const bot: any = makeParkBot();
        const claimed = new Set<string>();
        const fill = { op: [4, { order_id: '1.7.10' }] };
        const needsSync = handleErroredTrackedFill(bot, null, fill, null, claimed, false);
        assert.strictEqual(needsSync, true, 'even a keyless error asks for the open-orders sync');
        assert.strictEqual(bot._fillTotalsParkedFills.length, 1,
            'the raw fill is still retried when no dedupe key could be built');
    });

    await runAsync('TFE-5 a bootstrap tracked fill with a failing credit is parked and re-synced', async () => {
        const logs: string[] = [];
        const fillKey = '1.7.77:500:h77';
        let internalClaimed: Set<string> | null = null;
        const fill = {
            id: 'h77', block_num: 500,
            op: [4, { order_id: '1.7.77', pays: { asset_id: '1.3.0', amount: 100 }, receives: { asset_id: '1.3.1', amount: 100 } }],
        };
        const gridOrder = { id: 'slot-7', orderId: '1.7.77', type: 'SELL', price: 100, size: 10, state: 'ACTIVE' };
        const bot: any = {
            _shuttingDown: false,
            accountId: null,
            _incomingFillQueue: [fill],
            _log: (m: string) => logs.push(String(m)),
            _warn: (m: string) => logs.push(String(m)),
            _recentlyQueuedFills: new Map([[fillKey, Date.now()]]),
            _fillTotalsParkedFills: [],
            _fillTotalsRetryTimer: {},
            _isNewFillKey: (key: string, set: Set<string>) => { internalClaimed = set; set.add(key); return true; },
            _applyReplaySafeTrackedFillAccounting: async () => ({ status: 'error', fillKey }),
            _flushProcessedFillPersistence: async () => {},
            manager: {
                orders: new Map([['slot-7', gridOrder]]),
                logger: { log: (m: string) => logs.push(String(m)) },
                lockOrders() {}, unlockOrders() {},
                syncFromOpenOrders: async () => ({ filledOrders: [] }),
            },
        };
        const chainOrders: any = { readOpenOrders: async () => [] };
        await processFillsWithBootstrapMode(bot, chainOrders);
        assert.ok(internalClaimed, 'the fill must have been claimed by the bootstrap drain');
        assert.strictEqual((internalClaimed as Set<string>).has(fillKey), false, 'the cycle claim must be released');
        assert.strictEqual(bot._recentlyQueuedFills.has(fillKey), false, 'the lease claim must be released');
        assert.strictEqual(bot._fillTotalsParkedFills.length, 1, 'the errored fill must be parked, not dropped');
        assert.ok(logs.some((m) => m.includes('parked for retry')));
    });

    console.log(`\nTFE summary: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
