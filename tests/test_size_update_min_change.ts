/**
 * Regression test for SIZE_UPDATE_MIN_CHANGE_PERCENT.
 *
 * The funds/divergence resize used to emit a limit_order_update for any
 * one-satoshi size difference. On shared accounts the funds-ratio trigger
 * fires every tick, so a sub-0.1% drift produced a full batch of updates that
 * the 0.1% commit equality gate then refused after the ops had landed.
 *
 * These tests pin both the helper semantics and the resize emission gate:
 * a 0.04% drift emits nothing; a 4% drift emits exactly one UPDATE. The
 * emission gate is clamped to the commit-time tolerance so a config override
 * can never re-create the refused-commit fee bleed.
 *
 * SIZE-UPDATE-006/007 pin the sibling invariant: a working-grid change that
 * commit cannot see (a sub-tolerance virtual re-ladder, or a boundary override
 * that changes no role) must NOT be claimed as a working change. Otherwise the
 * local-only COW result is refused as "Delta empty at commit" on every pass
 * and the ladder never converges.
 */

const assert = require('assert');
const { OrderManager } = require('../modules/order/manager');
const { _recalculateGridOrderSizesFromBlockchain, checkAndUpdateGridIfNeeded, updateGridFromBlockchainSnapshot } = require('../modules/order/grid');
const { WorkingGrid } = require('../modules/order/working_grid');
const {
    isSignificantSizeChange,
    resolveSizeUpdateMinChangePercent,
    ordersEqual
} = require('../modules/order/utils/order');
const { ORDER_TYPES, ORDER_STATES } = require('../modules/constants');

async function testHelperSemantics() {
    console.log('\n[SIZE-UPDATE-001] helper semantics...');

    assert.strictEqual(isSignificantSizeChange(1000, 1000.4, 3), false, '0.04% change is below the 3% gate');
    assert.strictEqual(isSignificantSizeChange(1000, 1029.99, 3), false, '2.99% change is below the 3% gate');
    assert.strictEqual(isSignificantSizeChange(1000, 1031, 3), true, '3.1% growth is significant');
    assert.strictEqual(isSignificantSizeChange(1000, 960, 3), true, '4% shrink is significant');
    assert.strictEqual(isSignificantSizeChange(0, 5, 3), true, 'zero-size slot with positive target is significant');
    assert.strictEqual(isSignificantSizeChange(0, 0, 3), false, 'zero to zero is never significant');
    assert.strictEqual(isSignificantSizeChange(1000, 1000.00001, 0), true, 'threshold 0 keeps every integer change');
    // Knife-edge: the commit gate uses max(current, proposed) as its scale, so
    // a 0.1% growth relative to `current` is only 0.0999% relative to `proposed`
    // and is treated as equal at commit. Emission must skip the same change.
    assert.strictEqual(isSignificantSizeChange(1000, 1001, 0.1), false, 'commit-equal 0.1% growth is not emitted');
    assert.strictEqual(isSignificantSizeChange(1000, 1001.1, 0.1), true, 'just above the commit-equal boundary is emitted');
    // Precision floor: commit's nearlyEqualRelative uses max(scale*relative,
    // quantum). Emission must skip a change of one quantum or less, including
    // from a zero-size slot.
    assert.strictEqual(isSignificantSizeChange(0.00001, 0.00002, 3, 5), false, 'one quantum at precision 5 is commit-equal');
    assert.strictEqual(isSignificantSizeChange(0.0001, 0.00011, 3, 5), false, 'one quantum on a larger tiny order is commit-equal');
    assert.strictEqual(isSignificantSizeChange(0, 0.00001, 3, 5), false, 'zero-size slot with a one-quantum target is commit-equal');
    assert.strictEqual(isSignificantSizeChange(0, 0.00002, 3, 5), true, 'zero-size slot above the quantum floor is emitted');

    assert.strictEqual(resolveSizeUpdateMinChangePercent({}), 3, 'default is 3%');
    assert.strictEqual(
        resolveSizeUpdateMinChangePercent({ gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 0 } }),
        0.1,
        'configured 0 is clamped to the commit-time tolerance, never one-satoshi'
    );
    assert.strictEqual(
        resolveSizeUpdateMinChangePercent({ gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 0.05 } }),
        0.1,
        'emission gate can never be weaker than the commit gate'
    );
    assert.strictEqual(
        resolveSizeUpdateMinChangePercent({ gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 0, RELATIVE_ORDER_UPDATE_THRESHOLD_PERCENT: 0.01 } }),
        0.01,
        'a lower configured commit tolerance lowers the safe emission floor'
    );
    assert.strictEqual(resolveSizeUpdateMinChangePercent({ gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 1.5 } }), 1.5, 'configured value wins');
    assert.strictEqual(resolveSizeUpdateMinChangePercent({ gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 'nope' } }), 3, 'invalid config falls back to default');

    console.log('✓ SIZE-UPDATE-001 passed');
}

async function testResizeEmissionGate() {
    console.log('\n[SIZE-UPDATE-002] resize emits only >= 3% size changes...');

    const manager = new OrderManager({
        assetA: 'TESTA',
        assetB: 'TESTB',
        startPrice: 100,
        incrementPercent: 1,
        targetSpreadPercent: 2,
        coreOrders: { buy: 3, sell: 3 },
        botFunds: { buy: 1000, sell: 1000 },
        gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 }
    });

    manager.assets = {
        assetA: { id: '1.3.1', symbol: 'TESTA', precision: 5 },
        assetB: { id: '1.3.2', symbol: 'TESTB', precision: 5 }
    };
    manager.boundaryIdx = 2; // slots 0-2 are BUY
    manager.outOfSpread = 0;
    manager._gridVersion = 1;

    for (let i = 0; i < 3; i++) {
        await manager._updateOrder({
            id: `slot-${i}`,
            price: 100 + i,
            type: ORDER_TYPES.BUY,
            state: ORDER_STATES.ACTIVE,
            size: 100,
            orderId: `chain-${i}`
        });
    }

    await manager.setAccountTotals({ buy: 1000, sell: 1000, buyFree: 1000, sellFree: 1000 });
    await manager.recalculateFunds();

    const setSize = async (id: string, size: number) => {
        const current = manager.orders.get(id);
        await manager._updateOrder({ ...current, size });
        // _updateOrder books the size delta against the optimistic free balance.
        // Reset the chain view so the resize derives the same budget on every
        // pass (this fixture is about size gating only).
        await manager.setAccountTotals({ buy: 1000, sell: 1000, buyFree: 1000, sellFree: 1000 });
        await manager.recalculateFunds();
    };

    // Capture the exact ideal sizes the resize derives, with the gate disabled.
    manager.config.gridLimits = { ...manager.config.gridLimits, SIZE_UPDATE_MIN_CHANGE_PERCENT: 0 };
    let baselineGrid = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    const baseline = await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid: baselineGrid });
    assert(baseline && baseline.actions.length === 3, 'baseline emits one UPDATE per slot');
    const ideal = new Map<string, number>();
    for (const action of baseline!.actions) ideal.set(String(action.id), Number(action.newSize));
    assert.strictEqual(ideal.size, 3, 'baseline covers all three slots');
    assert([...ideal.values()].every((s: number) => s > 0), 'all ideal sizes are positive');

    // 1) Every slot is 0.04% away from its ideal -> no UPDATE at all.
    manager.config.gridLimits = { ...manager.config.gridLimits, SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 };
    for (let i = 0; i < 3; i++) await setSize(`slot-${i}`, ideal.get(`slot-${i}`)! * 1.0004);

    let workingGrid = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    let result = await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid });
    assert(result, 'resize result exists');
    assert.strictEqual(result!.actions.length, 0, 'sub-threshold drift emits no UPDATE');
    assert.strictEqual(result!.changed, false, 'sub-threshold drift is not a working-grid change');

    // 2) One slot is 4% below its ideal -> exactly that slot gets an UPDATE.
    await setSize('slot-1', ideal.get('slot-1')! * 0.96);

    workingGrid = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    result = await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid });
    assert(result, 'resize result exists');
    assert.strictEqual(result!.actions.length, 1, 'only the significant slot is updated');
    assert.strictEqual(result!.actions[0].id, 'slot-1', 'the significant slot is slot-1');
    assert.strictEqual(result!.actions[0].orderId, 'chain-1', 'the chain order id is preserved');

    // 3) Lowering BOTH the emission gate and the commit tolerance emits the
    //    same 0.04% drift. Lowering only the emission gate is refused by the
    //    clamp, so the test must move the commit knob too.
    await setSize('slot-1', ideal.get('slot-1')! * 1.0004);
    manager.config.gridLimits = {
        ...manager.config.gridLimits,
        SIZE_UPDATE_MIN_CHANGE_PERCENT: 0,
        RELATIVE_ORDER_UPDATE_THRESHOLD_PERCENT: 0.01,
    };

    workingGrid = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    result = await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid });
    assert(result, 'resize result exists');
    assert.strictEqual(result!.actions.length, 3, 'a lowered commit floor allows the sub-0.1% drift to emit');

    console.log('✓ SIZE-UPDATE-002 passed');
}

async function testPostCapEmissionGate() {
    console.log('\n[SIZE-UPDATE-003] funding cap cannot create a sub-threshold UPDATE...');

    const manager = new OrderManager({
        assetA: 'TESTA',
        assetB: 'TESTB',
        startPrice: 100,
        incrementPercent: 1,
        targetSpreadPercent: 2,
        coreOrders: { buy: 3, sell: 3 },
        botFunds: { buy: 1000, sell: 1000 },
        gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 }
    });
    manager.assets = {
        assetA: { id: '1.3.1', symbol: 'TESTA', precision: 5 },
        assetB: { id: '1.3.2', symbol: 'TESTB', precision: 5 }
    };
    manager.boundaryIdx = 2;
    manager.outOfSpread = 0;
    manager._gridVersion = 1;

    for (let i = 0; i < 3; i++) {
        await manager._updateOrder({
            id: `slot-${i}`,
            price: 100 + i,
            type: ORDER_TYPES.BUY,
            state: ORDER_STATES.ACTIVE,
            size: 100,
            orderId: `chain-${i}`
        });
    }

    // Ideal sizes are well above the current 100, but only 0.05 units of free
    // funds are available: the growth cap clips every slot to a ~0.05% change.
    await manager.setAccountTotals({ buy: 1000, sell: 1000, buyFree: 0.05, sellFree: 1000 });
    await manager.recalculateFunds();

    const workingGrid = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    const result = await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid });
    assert(result, 'resize result exists');
    assert.strictEqual(result!.actions.length, 0, 'a capped sub-threshold change must not emit an UPDATE');
    assert.strictEqual(result!.changed, false, 'the working grid must stay unchanged');

    const drift = checkAndUpdateGridIfNeeded(manager);
    assert.strictEqual(drift.buyUpdated, false, 'the mirrored drift gate must not flag a capped no-op');

    console.log('✓ SIZE-UPDATE-003 passed');
}

async function testSkippedSlotKeepsBudgetForLaterSlots() {
    console.log('\n[SIZE-UPDATE-004] skipped capped slot leaves its budget for later slots...');

    const manager = new OrderManager({
        assetA: 'TESTA',
        assetB: 'TESTB',
        startPrice: 100,
        incrementPercent: 1,
        targetSpreadPercent: 2,
        coreOrders: { buy: 2, sell: 2 },
        botFunds: { buy: 20620, sell: 1000 },
        gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 }
    });
    manager.assets = {
        assetA: { id: '1.3.1', symbol: 'TESTA', precision: 5 },
        assetB: { id: '1.3.2', symbol: 'TESTB', precision: 5 }
    };
    manager.boundaryIdx = 2;
    manager.outOfSpread = 0;
    manager._gridVersion = 1;

    // slot-0 is large: its ideal growth is clipped by the 200-unit budget to a
    // sub-threshold change, so it must be skipped WITHOUT consuming the budget.
    await manager._updateOrder({ id: 'slot-0', price: 100, type: ORDER_TYPES.BUY, state: ORDER_STATES.ACTIVE, size: 10000, orderId: 'chain-0' });
    // slot-1 is small: the same budget produces a significant growth and must
    // still be funded after slot-0 was skipped.
    await manager._updateOrder({ id: 'slot-1', price: 101, type: ORDER_TYPES.BUY, state: ORDER_STATES.ACTIVE, size: 100, orderId: 'chain-1' });

    await manager.setAccountTotals({ buy: 20620, sell: 1000, buyFree: 200, sellFree: 1000 });
    await manager.recalculateFunds();

    const workingGrid = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    const result = await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid });
    assert(result, 'resize result exists');
    const actions = result!.actions.filter((a) => a.type === 'update');
    assert.strictEqual(actions.length, 1, 'only the later, significant slot is updated');
    assert.strictEqual(actions[0].id, 'slot-1', 'slot-0 must not emit a capped no-op UPDATE');
    assert.ok(actions[0].newSize > 100, 'the skipped slot must leave its free budget for slot-1');

    // The mirrored drift metric must use the same post-cap values: the counted
    // growth is slot-1's applied 200 units, not slot-0's clipped 200.
    const drift = checkAndUpdateGridIfNeeded(manager);
    assert.strictEqual(drift.buyUpdated, false, 'capped sub-threshold drift must not re-trigger');

    console.log('✓ SIZE-UPDATE-004 passed');
}

async function testVirtualSlotsReladderWithoutGate() {
    console.log('\n[SIZE-UPDATE-005] virtual slots re-ladder to exact ideals without chain updates...');

    const manager = new OrderManager({
        assetA: 'TESTA',
        assetB: 'TESTB',
        startPrice: 100,
        incrementPercent: 1,
        targetSpreadPercent: 2,
        coreOrders: { buy: 4, sell: 4 },
        botFunds: { buy: 1000, sell: 1000 },
        gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 }
    });
    manager.assets = {
        assetA: { id: '1.3.1', symbol: 'TESTA', precision: 5 },
        assetB: { id: '1.3.2', symbol: 'TESTB', precision: 5 }
    };
    manager.boundaryIdx = 4; // all four slots are BUY
    manager.outOfSpread = 0;
    manager._gridVersion = 1;

    for (let i = 0; i < 4; i++) {
        await manager._updateOrder({
            id: `slot-${i}`,
            price: 100 + i,
            type: ORDER_TYPES.BUY,
            state: i < 2 ? ORDER_STATES.ACTIVE : ORDER_STATES.VIRTUAL,
            size: 100,
            orderId: i < 2 ? `chain-${i}` : '',
        });
    }
    await manager.setAccountTotals({ buy: 1000, sell: 1000, buyFree: 1000, sellFree: 1000 });
    await manager.recalculateFunds();

    // Capture the exact ideals with the gate disabled (reference ladder).
    manager.config.gridLimits = { ...manager.config.gridLimits, SIZE_UPDATE_MIN_CHANGE_PERCENT: 0 };
    const baselineGrid = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    const baseline = await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid: baselineGrid });
    assert(baseline, 'baseline resize result exists');
    const ideal = new Map<string, number>();
    for (const slot of baselineGrid.values()) ideal.set(String(slot.id), Number(slot.size));
    assert.strictEqual(ideal.size, 4, 'baseline covers all four slots');

    // Every rung is 1% off its ideal — below the 3% emission gate. Committed
    // slots must keep that stale size; VIRTUAL rungs must snap to the ideal
    // because they never go on chain and a frozen sub-gate rung is what makes a
    // ladder stepped across successive fill batches.
    for (const slot of manager.orders.values()) {
        await manager._updateOrder({ ...slot, size: ideal.get(String(slot.id))! * 1.01 });
    }
    // _updateOrder books the size delta against optimistic free balance; reset
    // the chain view so the resize derives the same budget on every pass.
    await manager.setAccountTotals({ buy: 1000, sell: 1000, buyFree: 1000, sellFree: 1000 });
    await manager.recalculateFunds();

    manager.config.gridLimits = { ...manager.config.gridLimits, SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 };
    const workingGrid = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    const result = await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid });
    assert(result, 'resize result exists');
    assert.strictEqual(result!.actions.length, 0, 'committed sub-threshold rungs still emit no UPDATE');
    assert.strictEqual(result!.changed, true, 'virtual rungs must be re-laddered in the working grid');

    for (let i = 0; i < 4; i++) {
        const id = `slot-${i}`;
        const after = Number(workingGrid.get(id)?.size);
        if (i < 2) {
            assert(Math.abs(after - ideal.get(id)! * 1.01) < 1e-5, `committed ${id} keeps its sub-threshold size`);
        } else {
            assert(Math.abs(after - ideal.get(id)!) < 1e-5, `virtual ${id} snaps to the exact ideal`);
        }
    }

    console.log('✓ SIZE-UPDATE-005 passed');
}

async function testCommitInvisibleVirtualDeltaIsNotAWorkingChange() {
    console.log('\n[SIZE-UPDATE-006] commit-invisible virtual delta is not a working change...');

    const manager = new OrderManager({
        assetA: 'TESTA',
        assetB: 'TESTB',
        startPrice: 100,
        incrementPercent: 1,
        targetSpreadPercent: 2,
        coreOrders: { buy: 4, sell: 4 },
        botFunds: { buy: 1000, sell: 1000 },
        gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 }
    });
    manager.assets = {
        assetA: { id: '1.3.1', symbol: 'TESTA', precision: 5 },
        assetB: { id: '1.3.2', symbol: 'TESTB', precision: 5 }
    };
    manager.boundaryIdx = 4; // all four slots are BUY
    manager._gapSlots = 4;
    manager.outOfSpread = 0;
    manager._gridVersion = 1;

    for (let i = 0; i < 4; i++) {
        await manager._updateOrder({
            id: `slot-${i}`,
            price: 100 + i,
            type: ORDER_TYPES.BUY,
            state: i < 2 ? ORDER_STATES.ACTIVE : ORDER_STATES.VIRTUAL,
            size: 100,
            orderId: i < 2 ? `chain-${i}` : null,
        });
    }
    const resetChainView = async () => {
        await manager.setAccountTotals({ buy: 1000, sell: 1000, buyFree: 1000, sellFree: 1000 });
        await manager.recalculateFunds();
    };
    await resetChainView();

    // Freeze the sizing budget: a VIRTUAL rung's stored size would otherwise
    // shift the ideal it is compared against, hiding the delta under test.
    const frozen = manager.getChainFundsSnapshot();
    manager.getChainFundsSnapshot = () => ({ ...frozen });

    // Exact geometric ideals (emission gate lowered to its clamped floor).
    manager.config.gridLimits = { ...manager.config.gridLimits, SIZE_UPDATE_MIN_CHANGE_PERCENT: 0 };
    const baselineGrid = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid: baselineGrid });
    const ideal = new Map<string, number>();
    for (const slot of baselineGrid.values()) ideal.set(String(slot.id), Number(slot.size));
    assert.strictEqual(ideal.size, 4, 'baseline covers all four slots');
    manager.config.gridLimits = { ...manager.config.gridLimits, SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 };

    const commitPrecisions = manager._getCowComparePrecisions();
    // Put the committed rungs exactly at their ideals so only the virtual
    // rungs can produce a delta in this fixture.
    for (const id of ['slot-0', 'slot-1']) {
        await manager._updateOrder({ ...manager.orders.get(id)!, size: ideal.get(id)! });
    }
    const setVirtualSizes = (factor: number) => {
        for (const id of ['slot-2', 'slot-3']) {
            // _updateOrder books a virtual size only as a reservation; replace
            // the frozen master value to model a stale persisted rung.
            manager.orders.set(id, { ...manager.orders.get(id)!, size: ideal.get(id)! * factor });
        }
    };

    // 0.05% off ideal: above one quantum, but commit's 0.1% relative tolerance
    // treats it as EQUAL. A working change here would be discarded at commit.
    setVirtualSizes(1.0005);
    let workingGrid = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    let result = await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid });
    assert(result, 'resize result exists');
    assert.strictEqual(result!.actions.length, 0, 'no on-chain UPDATE for a sub-tolerance drift');
    assert.strictEqual(result!.changed, false, 'commit-equal virtual drift is not a working change');
    for (const id of ['slot-2', 'slot-3']) {
        assert(ordersEqual(manager.orders.get(id), workingGrid.get(id), { precisions: commitPrecisions }),
            `${id} is commit-equal, so claiming a working change would livelock`);
    }

    // The high-level COW entry must not manufacture a local-only result from it.
    const cow = await updateGridFromBlockchainSnapshot(manager, ORDER_TYPES.BUY, true);
    assert.strictEqual(cow, null, 'commit-invisible virtual drift produces no local-only COW result');

    // 0.5% off ideal is commit-visible: virtual rungs must still re-ladder.
    setVirtualSizes(1.005);
    workingGrid = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    result = await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid });
    assert(result, 'resize result exists');
    assert.strictEqual(result!.changed, true, 'commit-visible virtual drift is re-laddered');
    for (const id of ['slot-2', 'slot-3']) {
        assert(!ordersEqual(manager.orders.get(id), workingGrid.get(id), { precisions: commitPrecisions }),
            `${id} is a real commit-visible change`);
        assert(Math.abs(Number(workingGrid.get(id)!.size) - ideal.get(id)!) < 1e-5,
            `${id} snaps to the exact ideal`);
    }

    console.log('✓ SIZE-UPDATE-006 passed');
}

async function testNoOpBoundaryOverrideIsNotAWorkingChange() {
    console.log('\n[SIZE-UPDATE-007] boundary override with no role change is not a working change...');

    const manager = new OrderManager({
        assetA: 'TESTA',
        assetB: 'TESTB',
        startPrice: 100,
        incrementPercent: 1,
        targetSpreadPercent: 2,
        coreOrders: { buy: 3, sell: 3 },
        botFunds: { buy: 1000, sell: 1000 }
    });
    manager.boundaryIdx = 2;
    manager._gapSlots = 4;
    manager._gridVersion = 1;
    // Sizing cannot produce a delta in this fixture: the test isolates the
    // role-assignment claim, not the resize gate (covered by SIZE-UPDATE-006).
    manager.assets = undefined;

    for (let i = 0; i < 10; i++) {
        const live = i <= 2 || i >= 6;
        await manager._updateOrder({
            id: `slot-${i}`,
            price: 100 + i,
            type: live ? (i <= 2 ? ORDER_TYPES.BUY : ORDER_TYPES.SELL) : ORDER_TYPES.SPREAD,
            state: live ? ORDER_STATES.ACTIVE : ORDER_STATES.VIRTUAL,
            size: live ? 100 : 0,
            orderId: live ? `chain-${i}` : null,
        });
    }

    // Boundary 2 -> 1 stays inside the gap band: the on-chain BUY at slot-2 is
    // kept by the SPREAD guard and every other role is unchanged.
    const noOp = await updateGridFromBlockchainSnapshot(manager, 'both', false, 1);
    assert.strictEqual(noOp, null, 'a role-neutral boundary override must not claim a working change');

    // Boundary 2 -> 4 really re-types gap slots onto the buy rail.
    const real = await updateGridFromBlockchainSnapshot(manager, 'both', false, 4);
    assert(real, 'a role-changing boundary override returns a COW result');
    assert.strictEqual(real!.hasWorkingChanges, true, 'real role changes stay commit-visible');

    console.log('✓ SIZE-UPDATE-007 passed');
}

async function testVirtualGrowthIsNotBudgetCappedInLadderDrift() {
    console.log('\n[SIZE-UPDATE-008] virtual growth is not capped by free balance in ladder drift...');

    const manager = new OrderManager({
        assetA: 'TESTA', assetB: 'TESTB', startPrice: 100, incrementPercent: 1,
        targetSpreadPercent: 2, coreOrders: { buy: 4, sell: 4 },
        botFunds: { buy: 1000, sell: 1000 },
        gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 }
    });
    manager.assets = {
        assetA: { id: '1.3.1', symbol: 'TESTA', precision: 5 },
        assetB: { id: '1.3.2', symbol: 'TESTB', precision: 5 }
    };
    manager.boundaryIdx = 4;
    manager._gapSlots = 4;
    manager.outOfSpread = 0;
    manager._gridVersion = 1;

    // All four rungs VIRTUAL; every rung is far below its geometric ideal.
    for (let i = 0; i < 4; i++) {
        await manager._updateOrder({
            id: `slot-${i}`, price: 100 + i, type: ORDER_TYPES.BUY,
            state: ORDER_STATES.VIRTUAL, size: 100, orderId: null
        });
    }

    // Freeze the snapshot so the fund-ratio leg cannot fire; zero free balance
    // must NOT gate VIRTUAL rungs — the resize leaves them uncapped and only
    // constrains them when they are actually placed.
    const frozen = manager.getChainFundsSnapshot();
    manager.getChainFundsSnapshot = () => ({ ...frozen });
    await manager.setAccountTotals({ buy: 1000, sell: 1000, buyFree: 0, sellFree: 0 });
    await manager.recalculateFunds();

    // Reference: capture the ideals the resize actually writes (gate disabled).
    manager.config.gridLimits = { ...manager.config.gridLimits, SIZE_UPDATE_MIN_CHANGE_PERCENT: 0 };
    const baseline = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid: baseline });
    const ideal = new Map<string, number>();
    for (const slot of baseline.values()) ideal.set(String(slot.id), Number(slot.size));
    manager.config.gridLimits = { ...manager.config.gridLimits, SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 };
    let resizeGrowth = 0;
    for (const target of ideal.values()) resizeGrowth += Math.max(0, target - 100);
    assert(resizeGrowth > 400, 'fixture must produce a large virtual growth');

    // The divergence ladder leg must see the SAME growth the resize applies.
    // ff8cd7e3 capped VIRTUAL growth against the zero free balance here and
    // falsely reported no drift, so a stale ladder never converged.
    const drift = checkAndUpdateGridIfNeeded(manager);
    assert.strictEqual(drift.buyUpdated, true,
        'tight free balance must not hide a large virtual re-ladder from divergence');

    console.log('✓ SIZE-UPDATE-008 passed');
}

async function testCapClippedRungsDoNotTriggerRebuild() {
    console.log('\n[SIZE-UPDATE-009] cap-clipped no-ops cannot satisfy the rebuild preconditions');

    const manager = new OrderManager({
        assetA: 'TESTA', assetB: 'TESTB', startPrice: 100, incrementPercent: 1,
        targetSpreadPercent: 2, coreOrders: { buy: 8, sell: 8 },
        botFunds: { buy: 20620, sell: 20620 },
        gridLimits: { SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 }
    });
    manager.assets = {
        assetA: { id: '1.3.1', symbol: 'TESTA', precision: 5 },
        assetB: { id: '1.3.2', symbol: 'TESTB', precision: 5 }
    };
    manager.boundaryIdx = 8;
    manager._gapSlots = 4;
    manager.outOfSpread = 0;
    manager._gridVersion = 1;

    // Eight COMMITTED rungs, starting far below their geometric ideals.
    for (let i = 0; i < 8; i++) {
        await manager._updateOrder({
            id: `slot-${i}`, price: 100 + i, type: ORDER_TYPES.BUY,
            state: ORDER_STATES.ACTIVE, size: 10, orderId: `1.7.${900 + i}`
        });
    }

    const frozen = manager.getChainFundsSnapshot();
    manager.getChainFundsSnapshot = () => ({ ...frozen });
    // Capture uncapped ideals while the resize has spendable balance.
    await manager.setAccountTotals({ buy: 20620, sell: 20620, buyFree: 20000, sellFree: 20000 });

    // The COW resize collects actions but does NOT mutate `baseline`, so read
    // the ideals from the actions' newSize — the values the write path emits.
    manager.config.gridLimits = { ...manager.config.gridLimits, SIZE_UPDATE_MIN_CHANGE_PERCENT: 0.1 };
    const baseline = new WorkingGrid(manager.orders, { baseVersion: manager._gridVersion });
    const resize = await _recalculateGridOrderSizesFromBlockchain(manager, ORDER_TYPES.BUY, { workingGrid: baseline });
    const ideal = new Map<string, number>();
    for (const action of resize?.actions ?? []) ideal.set(String(action.id), Number((action as any).newSize));
    assert.ok((ideal.get('slot-3') ?? 0) > 1000, 'fixture must produce a real geometric ideal');
    manager.config.gridLimits = { ...manager.config.gridLimits, SIZE_UPDATE_MIN_CHANGE_PERCENT: 3 };

    // Three badly-stale rungs (growth impossible with zero free) plus five
    // committed sub-gate residuals. Pre-fix the capped rungs still bumped
    // significantCount/committedMaxDeviationPct and combined with the residuals
    // into a full rebuild even though the resize emits zero UPDATEs.
    for (let i = 0; i < 8; i++) {
        const slot = manager.orders.get(`slot-${i}`);
        const target = i < 3 ? 10 : (ideal.get(`slot-${i}`) as number) * 0.98;
        await manager._updateOrder({ ...slot, size: target });
    }
    // Zero the free balance AFTER the sizes are set so the residual rungs do
    // not release spendable funds back to the capped ones.
    await manager.setAccountTotals({ buy: 20620, sell: 20620, buyFree: 0, sellFree: 0 });

    const drift = checkAndUpdateGridIfNeeded(manager);
    assert.strictEqual(drift.buyRebuild, false,
        'cap-clipped rungs must not combine with sub-gate residuals into a full resync');
    console.log('✓ SIZE-UPDATE-009 passed');
}

async function main() {
    await testHelperSemantics();
    await testResizeEmissionGate();
    await testPostCapEmissionGate();
    await testSkippedSlotKeepsBudgetForLaterSlots();
    await testVirtualSlotsReladderWithoutGate();
    await testCommitInvisibleVirtualDeltaIsNotAWorkingChange();
    await testNoOpBoundaryOverrideIsNotAWorkingChange();
    await testVirtualGrowthIsNotBudgetCappedInLadderDrift();
    await testCapClippedRungsDoNotTriggerRebuild();
    console.log('\nAll size-update min-change tests passed.');
}

main().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
});
