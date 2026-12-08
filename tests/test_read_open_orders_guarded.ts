'use strict';

const assert = require('assert');
const { readOpenOrdersGuarded } = require('../modules/chain_orders');

async function main() {
    const run = async (read: Record<string, unknown>, deferEmpty = true) => {
        let kind: string | null = null;
        const result = await readOpenOrdersGuarded(
            { readOpenOrdersWithMeta: async () => read },
            'account',
            { deferEmpty, onDeferred: (value: string) => { kind = value; } },
        );
        return { result, kind };
    };

    assert.deepStrictEqual(await run({ orders: [], truncated: false }), { result: null, kind: 'EMPTY' });
    assert.deepStrictEqual(await run({ orders: [{ id: '1.7.1' }], truncated: true }), { result: null, kind: 'TRUNCATED' });
    assert.deepStrictEqual(await run({ orders: [], truncated: true }), { result: null, kind: 'TRUNCATED' });
    assert.deepStrictEqual(await run({ orders: [], truncated: false }, false), { result: [], kind: null });
    assert.deepStrictEqual(await run({ orders: [{ id: '1.7.1' }], truncated: false }), {
        result: [{ id: '1.7.1' }], kind: null,
    });
    assert.deepStrictEqual(await run({ orders: null, truncated: false }), { result: null, kind: 'TRUNCATED' });
    assert.deepStrictEqual(await run({ orders: null, truncated: false }, false), { result: null, kind: 'TRUNCATED' });
    assert.deepStrictEqual(await run({ orders: {}, truncated: false }), { result: null, kind: 'TRUNCATED' });
    assert.deepStrictEqual(await run({ orders: [], truncated: 'false' }), { result: null, kind: 'TRUNCATED' });
    assert.deepStrictEqual(await run({ orders: [], truncated: null }), { result: null, kind: 'TRUNCATED' });
    assert.deepStrictEqual(await run({ orders: [], truncated: false, extra: true }), { result: null, kind: 'EMPTY' });

    // A legacy readOpenOrders result cannot prove complete EMPTY; empty reads remain UNKNOWN.
    let legacyKind: string | null = null;
    const legacyResult = await readOpenOrdersGuarded(
        { readOpenOrders: async () => [] },
        'account',
        { deferEmpty: true, onDeferred: (value: string) => { legacyKind = value; } },
    );
    assert.strictEqual(legacyResult, null);
    assert.strictEqual(legacyKind, 'TRUNCATED');

    let legacyCompleteKind: string | null = null;
    const legacyCompleteResult = await readOpenOrdersGuarded(
        { readOpenOrders: async () => [] },
        'account',
        { deferEmpty: false, onDeferred: (value: string) => { legacyCompleteKind = value; } },
    );
    assert.strictEqual(legacyCompleteResult, null);
    assert.strictEqual(legacyCompleteKind, 'TRUNCATED');

    console.log('readOpenOrdersGuarded deferral tests passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
