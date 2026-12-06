/**
 * Finding 3 / 6 regression: `_unmappedStartupOrderIds` recompute.
 *
 * `_unmappedStartupOrderIds` was assigned ONLY inside `reconcileGridOrders`.
 * A persisted-grid reload (`recoverFromPersistedGrid`) adopts every live
 * chain order via `syncFromOpenOrders` and returns WITHOUT reconciling, so a
 * stale non-empty array kept blocking every CREATE for the process lifetime.
 *
 * The shared helper `applyUnmappedStartupOrderSnapshot` recomputes by
 * identity and clears the bounded retry flags when nothing remains unmapped.
 * `collectOwnedOrderIds` returns ONLY ids with registered grid-slot ownership
 * (`manager.orders[*].orderId`), NOT the broader cancel-protection superset:
 * a live order whose ownership was never registered is cancel-protected yet
 * unmapped and must still block CREATEs.
 */
const assert = require('assert');
const {
    collectUnmappedStartupOrderIds,
    collectOwnedOrderIds,
    recomputeUnmappedStartupOrderIds,
    applyUnmappedStartupOrderSnapshot,
} = require('../modules/order/grid_reconcile');

function makeManager(orders) {
    return {
        orders: new Map(orders.map((o) => [o.id, o])),
        _unmappedStartupOrderIds: [],
        _startupOwnershipResyncRetryUsed: false,
        _startupOwnershipResyncRetryPending: false,
    };
}

// ── finding 6: ownedIds vs cancel-protection ────────────────────────────
{
    const manager = makeManager([
        { id: 'slot-1', orderId: '1.7.1', state: 'ACTIVE' },
        { id: 'slot-2', orderId: null, state: 'VIRTUAL' }, // not registered
    ]);
    const owned = collectOwnedOrderIds(manager);
    assert.deepStrictEqual(owned, ['1.7.1'], 'only registered orderIds are owned');

    // A live chain order with no registered owner is unmapped even if a
    // separate cancel-protection set would shield it from cancellation.
    const unmapped = recomputeUnmappedStartupOrderIds(
        manager,
        [{ id: '1.7.1' }, { id: '1.7.orphan' }]
    );
    assert.deepStrictEqual(unmapped, ['1.7.orphan'], 'unregistered live order stays unmapped');
}

// collectUnmappedStartupOrderIds itself is unchanged + still accepts raw ids.
{
    const ids = collectUnmappedStartupOrderIds(
        [{ id: 'a' }, { id: 'b' }, { id: 'c' }],
        ['a'],
        new Set(['c'])
    );
    assert.deepStrictEqual(ids, ['b']);
}

// ── finding 3: stale array cleared on reload-style recompute ────────────
{
    const manager = makeManager([
        { id: 'slot-1', orderId: '1.7.X', state: 'ACTIVE' },
    ]);
    // Stale pre-reload gate: order X was previously unmapped.
    manager._unmappedStartupOrderIds = ['1.7.X'];
    manager._startupOwnershipResyncRetryUsed = true;

    // Reload adopts X into a grid slot; recompute now sees every live order
    // mapped. Chain snapshot contains only X.
    const unmapped = applyUnmappedStartupOrderSnapshot(manager, [{ id: '1.7.X' }]);
    assert.deepStrictEqual(unmapped, [], 'nothing remains unmapped after adoption');
    assert.deepStrictEqual(manager._unmappedStartupOrderIds, [], 'stale array cleared');
    assert.strictEqual(manager._startupOwnershipResyncRetryUsed, false, 'retry budget reset when clear');
}

// ── finding 3: still-unmapped orders keep the gate + retry state ────────
{
    const manager = makeManager([
        { id: 'slot-1', orderId: '1.7.1', state: 'ACTIVE' },
    ]);
    manager._startupOwnershipResyncRetryUsed = true;

    const unmapped = applyUnmappedStartupOrderSnapshot(
        manager,
        [{ id: '1.7.1' }, { id: '1.7.still-unmapped' }]
    );
    assert.deepStrictEqual(unmapped, ['1.7.still-unmapped']);
    assert.deepStrictEqual(manager._unmappedStartupOrderIds, ['1.7.still-unmapped'], 'gate keeps unmapped id');
    assert.strictEqual(manager._startupOwnershipResyncRetryUsed, true, 'retry state untouched while unmapped');
}

// ── finding 3: confirmed-cancelled ids are excluded ─────────────────────
{
    const manager = makeManager([]);
    const unmapped = applyUnmappedStartupOrderSnapshot(
        manager,
        [{ id: '1.7.cancelled' }, { id: '1.7.live' }],
        new Set(['1.7.cancelled'])
    );
    assert.deepStrictEqual(unmapped, ['1.7.live'], 'confirmed-cancelled order not retained in gate');
    assert.deepStrictEqual(manager._unmappedStartupOrderIds, ['1.7.live']);
}

console.log('✅ unmapped-startup reload recompute + owned/cancel-protection split passed');
