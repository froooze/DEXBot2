const assert = require('assert');
const { wireStructuralGridResyncRequest } = require('../modules/dexbot_maintenance_runtime');

async function main() {
    const scheduled: Array<() => Promise<void>> = [];
    const originalSetTimeout = global.setTimeout;
    (global as any).setTimeout = (fn: () => Promise<void>) => {
        scheduled.push(fn);
        return scheduled.length;
    };

    function makeBot(overrides: any = {}) {
        const orders = overrides.orders || new Map([
            ['slot-0', { id: 'slot-0', type: 'buy', state: 'active', size: 1, price: 100, orderId: '1.7.1' }],
            ['slot-1', { id: 'slot-1', type: 'sell', state: 'active', size: 1, price: 101, orderId: '1.7.2' }],
        ]);
        const resetCalls: any[] = [];
        const bot: any = {
            manager: {
                outOfSpread: overrides.outOfSpread ?? 0,
                orders,
                config: overrides.config || { targetSpreadPercent: 1.5, incrementPercent: 0.3 },
                getOrdersByTypeAndState: (type: string, state: string) => {
                    return Array.from(orders.values()).filter((o: any) => o.type === type && o.state === state);
                },
                _lastUnmatchedChainOrders: overrides.unmatched || [],
                _recoveryState: {},
                _recoveryBroadcastMutex: {
                    tryAcquire: () => ({ token: 1 }),
                    owner: () => null,
                    isHeld: () => false,
                    release() {},
                },
                logger: { log: () => {} },
                requestStructuralGridResync: null,
            },
            _warn: () => {},
            _log: () => {},
            _shuttingDown: false,
            _structuralGridResyncRunning: 0,
            _structuralGridResyncTimer: null,
            _batchInFlight: 0,
            _recoverySyncInFlight: 0,
            requestGridReset: async (reason: string, options: any) => {
                resetCalls.push({ reason, options });
                return { ok: true };
            },
            _recoverFromPersistedGrid: async () => ({ success: true }),
        };
        return { bot, resetCalls };
    }

    try {
        // Stale spread after reload (measured): escalate with recenter.
        {
            const { bot, resetCalls } = makeBot({
                outOfSpread: 0, // stale field wrong on purpose; measurement must drive decision
                orders: new Map([
                    ['slot-0', { id: 'slot-0', type: 'buy', state: 'active', size: 1, price: 100, orderId: '1.7.1' }],
                ]),
                config: { targetSpreadPercent: 1.5, incrementPercent: 0.3 },
            });
            wireStructuralGridResyncRequest(bot);
            await bot.manager.requestStructuralGridResync('spread-stale-persistent');
            while (scheduled.length > 0) { const fn = scheduled.shift(); if (fn) await fn(); }
            assert.strictEqual(resetCalls.length, 1, 'reload that leaves spread stale (measured) must escalate to full reset');
            assert.strictEqual(resetCalls[0].options.recenterOnLiveMarket, true, 'spread-stale escalation should request live recenter');
        }

        // Stale field says bad, but measured healthy spread after reload: do NOT escalate.
        {
            const { bot, resetCalls } = makeBot({
                outOfSpread: 2,
                orders: new Map([
                    ['slot-0', { id: 'slot-0', type: 'buy', state: 'active', size: 1, price: 100, orderId: '1.7.1' }],
                    ['slot-1', { id: 'slot-1', type: 'sell', state: 'active', size: 1, price: 101.6, orderId: '1.7.2' }],
                ]),
                config: { targetSpreadPercent: 2.0, incrementPercent: 0.5 },
            });
            wireStructuralGridResyncRequest(bot);
            await bot.manager.requestStructuralGridResync('spread-stale-persistent');
            while (scheduled.length > 0) { const fn = scheduled.shift(); if (fn) await fn(); }
            assert.strictEqual(resetCalls.length, 0, 'healthy post-reload spread must not force full reset even if stale field was set');
        }

        // Deferred-hold-stale: stranded hold remains after reload -> escalate.
        {
            const { bot, resetCalls } = makeBot({
                unmatched: [{ orderId: '1.7.9', reason: 'out-of-grid-deferred' }],
            });
            wireStructuralGridResyncRequest(bot);
            await bot.manager.requestStructuralGridResync('deferred-hold-stale');
            while (scheduled.length > 0) { const fn = scheduled.shift(); if (fn) await fn(); }
            assert.strictEqual(resetCalls.length, 1, 'stranded hold remaining after reload must escalate');
            assert.notStrictEqual(resetCalls[0].options.recenterOnLiveMarket, true, 'deferred-hold escalation must NOT recenter on live pool (update-first onto existing rail)');
        }

        // Deferred-hold-stale: only transient hold remains -> do not escalate.
        {
            const { bot, resetCalls } = makeBot({
                unmatched: [{ orderId: '1.7.9', reason: 'broadcast-active-deferred' }],
            });
            wireStructuralGridResyncRequest(bot);
            await bot.manager.requestStructuralGridResync('deferred-hold-stale');
            while (scheduled.length > 0) { const fn = scheduled.shift(); if (fn) await fn(); }
            assert.strictEqual(resetCalls.length, 0, 'transient hold must not trigger structural reset');
        }

        // Boundary-at-rail-edge: reload still leaves a rail side too small -> escalate.
        {
            const { bot, resetCalls } = makeBot({
                outOfSpread: 0,
                orders: new Map([
                    ['slot-0', { id: 'slot-0', type: 'buy', state: 'active', size: 1, price: 100, orderId: '1.7.1' }],
                    ['slot-1', { id: 'slot-1', type: 'buy', state: 'active', size: 1, price: 101, orderId: '1.7.2' }],
                    ['slot-2', { id: 'slot-2', type: 'spread', state: 'virtual', size: 0, price: 102, orderId: null }],
                ]),
                config: { targetSpreadPercent: 1.5, incrementPercent: 0.3 },
            });
            bot.manager.boundaryIdx = 2; // all slots on buy side, no sell room
            bot.manager._genesis = { gapSlots: 0 };
            wireStructuralGridResyncRequest(bot);
            await bot.manager.requestStructuralGridResync('boundary-at-rail-edge');
            while (scheduled.length > 0) { const fn = scheduled.shift(); if (fn) await fn(); }
            assert.strictEqual(resetCalls.length, 1, 'rail-edge condition remaining after reload must escalate');
            assert.strictEqual(resetCalls[0].options.recenterOnLiveMarket, true, 'rail-edge escalation (reload still one-sided) should permit live recenter');
        }

        // Boundary-at-rail-edge: one side empty but geometry still has room -> do not escalate.
        {
            const { bot, resetCalls } = makeBot({
                outOfSpread: 0,
                orders: new Map([
                    ['slot-0', { id: 'slot-0', type: 'buy', state: 'active', size: 1, price: 100, orderId: '1.7.1' }],
                    ['slot-1', { id: 'slot-1', type: 'buy', state: 'active', size: 1, price: 101, orderId: '1.7.2' }],
                    ['slot-2', { id: 'slot-2', type: 'spread', state: 'virtual', size: 0, price: 102, orderId: null }],
                    ['slot-3', { id: 'slot-3', type: 'sell', state: 'virtual', size: 0, price: 103, orderId: null }],
                    ['slot-4', { id: 'slot-4', type: 'sell', state: 'virtual', size: 0, price: 104, orderId: null }],
                ]),
                config: { targetSpreadPercent: 1.5, incrementPercent: 0.3 },
            });
            bot.manager.boundaryIdx = 1; // buy side has 2 slots, sell side has 2 slots
            bot.manager._genesis = { gapSlots: 0 };
            wireStructuralGridResyncRequest(bot);
            await bot.manager.requestStructuralGridResync('boundary-at-rail-edge');
            while (scheduled.length > 0) { const fn = scheduled.shift(); if (fn) await fn(); }
            assert.strictEqual(resetCalls.length, 0, 'one-side-empty but rail geometry healthy should not escalate');
        }

        console.log('test_structural_resync_spread_stale_reload: ok');
    } finally {
        (global as any).setTimeout = originalSetTimeout;
    }
}

main().catch((e) => { console.error(e); process.exit(1); });
