'use strict';

const assert = require('assert');
const {
    STRUCTURAL_RESYNC_FENCE_RETRY_ESCALATE_COUNT,
    wireStructuralGridResyncRequest,
} = require('../modules/dexbot_maintenance_runtime');

async function main() {
    const scheduled: Array<() => Promise<void>> = [];
    const originalSetTimeout = global.setTimeout;
    (global as any).setTimeout = (fn: () => Promise<void>) => {
        scheduled.push(fn);
        return scheduled.length;
    };

    const warnings: string[] = [];
    const debugLogs: string[] = [];
    const bot: any = {
        manager: {
            _recoveryBroadcastMutex: {
                tryAcquire: () => null,
                owner: () => 'test-holder',
                isHeld: () => false,
                release() {},
            },
            _unmappedStartupOrderIds: [],
            logger: { log: (msg: string) => { debugLogs.push(String(msg)); } },
        },
        _warn: (msg: string) => { warnings.push(String(msg)); },
        _shuttingDown: false,
        _structuralGridResyncRunning: 0,
        _structuralGridResyncTimer: null,
        _batchInFlight: 0,
        _recoverySyncInFlight: 0,
    };

    try {
        wireStructuralGridResyncRequest(bot);
        await bot.manager.requestStructuralGridResync('fence escalation test');
        let callback = scheduled.shift();
        assert.ok(callback, 'initial structural resync callback scheduled');

        for (let cycle = 1; cycle <= STRUCTURAL_RESYNC_FENCE_RETRY_ESCALATE_COUNT; cycle++) {
            scheduled.length = 0;
            await callback!();
            callback = scheduled.shift();
            assert.ok(callback, `retry ${cycle} rescheduled`);
        }

        assert.strictEqual(bot._structuralGridResyncFenceRetryCount, STRUCTURAL_RESYNC_FENCE_RETRY_ESCALATE_COUNT);
    } finally {
        (global as any).setTimeout = originalSetTimeout;
    }

    assert.ok(warnings.some((msg) => msg.includes('ESCALATION') && msg.includes(String(STRUCTURAL_RESYNC_FENCE_RETRY_ESCALATE_COUNT))));
    assert.ok(Number.isFinite(bot._structuralGridResyncFenceRetryEscalatedAt));
    assert.ok(warnings.length >= 2, 'first occurrence plus escalation');
    assert.ok(debugLogs.some((msg) => msg.includes('retry=1')) || warnings.length > 0);
}

main().catch((err) => { console.error(err); process.exit(1); });
