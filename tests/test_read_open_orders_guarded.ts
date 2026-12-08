'use strict';

const assert = require('assert');
const { readOpenOrdersGuarded, readOpenOrdersWithMetaSafe } = require('../modules/chain_orders');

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

    // Malformed reads and read errors become deferred TRUNCATED, never EMPTY.
    let readErrorKind: string | null = null;
    const readErrorResult = await readOpenOrdersGuarded(
        { readOpenOrdersWithMeta: async () => { throw new Error('malformed limit_orders'); } },
        'account',
        { deferEmpty: true, onDeferred: (value: string) => { readErrorKind = value; } },
    );
    assert.strictEqual(readErrorResult, null);
    assert.strictEqual(readErrorKind, 'TRUNCATED');

    // A legacy readOpenOrders result cannot prove complete EMPTY; empty reads remain UNKNOWN.
    let legacyKind: string | null = null;
    const legacyResult = await readOpenOrdersGuarded(
        { readOpenOrders: async () => [] },
        'account',
        { deferEmpty: true, onDeferred: (value: string) => { legacyKind = value; } },
    );
    assert.strictEqual(legacyResult, null);
    assert.strictEqual(legacyKind, 'TRUNCATED');
    const legacySafeRead = await readOpenOrdersWithMetaSafe(
        { readOpenOrders: async () => [] },
        'account',
    );
    assert.strictEqual(legacySafeRead.truncated, true);
    assert.strictEqual(legacySafeRead.unknown, true, 'legacy empty reads must carry explicit UNKNOWN metadata');
    assert.deepStrictEqual(legacySafeRead.orders, []);

    let legacyCompleteKind: string | null = null;
    const legacyCompleteResult = await readOpenOrdersGuarded(
        { readOpenOrders: async () => [] },
        'account',
        { deferEmpty: false, onDeferred: (value: string) => { legacyCompleteKind = value; } },
    );
    assert.strictEqual(legacyCompleteResult, null);
    assert.strictEqual(legacyCompleteKind, 'TRUNCATED');

    // Preserve legacy non-empty reads, but do not claim complete-empty proof.
    let legacyNonEmptyKind: string | null = null;
    const legacyOrders = [{ id: '1.7.1' }];
    const legacyNonEmptyResult = await readOpenOrdersGuarded(
        { readOpenOrders: async () => legacyOrders },
        'account',
        { deferEmpty: true, onDeferred: (value: string) => { legacyNonEmptyKind = value; } },
    );
    assert.deepStrictEqual(legacyNonEmptyResult, legacyOrders);
    assert.strictEqual(legacyNonEmptyKind, null);

    console.log('readOpenOrdersGuarded deferral tests passed');
}

main().catch((err) => { console.error(err); process.exit(1); });
