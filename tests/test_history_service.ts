const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

console.log('Running history service tests');

const { HistoryStore } = require('../history_service/store');
const { executeSearch, parseDateMath, EsQueryError } = require('../history_service/es_engine');
const { ingestBlock, normalizeResult } = require('../history_service/follow_blocks');
const { exportFromKibana, __test: exportInternals } = require('../history_service/export_kibana');
const { createHistoryServer } = require('../history_service/server');
const { cutoffForOpType, recordExport, __test: scopeInternals } = require('../history_service/scope');
const { getLpCandlesForPool } = require('../market_adapter/inputs/kibana_source');
const { getMarketCandles } = require('../market_adapter/core/kibana_market_candles');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-history-test-'));
let dbCounter = 0;

function freshStore() {
    dbCounter += 1;
    return new HistoryStore(path.join(TMP_DIR, `history-${dbCounter}.sqlite`));
}

function toMs(time) {
    return Date.parse(time.endsWith('Z') ? time : `${time}Z`);
}

function op({ id, blockNum = 1, time = '2026-01-01T00:00:00', opType = 63, opObject = {}, result = undefined, extra = {} }) {
    const operationHistory: any = { op_object: opObject };
    if (result !== undefined) operationHistory.operation_result_object = { data_object: result };
    return {
        docId: id,
        blockNum,
        blockTime: time,
        blockTimeMs: toMs(time),
        opType,
        source: {
            block_data: { block_time: time, block_num: blockNum },
            operation_type: opType,
            operation_history: operationHistory,
            ...extra,
        },
    };
}

function lpSwap(id, time, { pool = '1.19.1', sold = '1.3.0', received = '1.3.9', soldAmount = 1000, receivedAmount = 900 } = {}) {
    return op({
        id,
        time,
        opType: 63,
        opObject: {
            pool,
            amount_to_sell: { amount: soldAmount, asset_id: sold },
            min_to_receive: { asset_id: received },
        },
        result: { received: { amount: receivedAmount, asset_id: received } },
    });
}

function testStoreAndEngine() {
    const store = freshStore();
    try {
        store.insertMany([
            lpSwap('a', '2026-01-01T00:00:00'),
            lpSwap('b', '2026-01-01T01:00:00', { sold: '1.3.9', received: '1.3.0', soldAmount: 500, receivedAmount: 600 }),
            lpSwap('c', '2026-01-02T00:00:00', { pool: '1.19.2' }),
        ]);
        assert.strictEqual(store.stats().docs, 3, 'three documents stored');
        assert.strictEqual(store.insertMany([lpSwap('a', '2026-01-01T00:00:00')]), 0, 'duplicate doc id is ignored');

        const baseQuery = {
            size: 10,
            _source: ['block_data.block_time', 'operation_history.op_object.amount_to_sell'],
            query: {
                bool: {
                    filter: [
                        { term: { operation_type: 63 } },
                        { term: { 'operation_history.op_object.pool.keyword': '1.19.1' } },
                        { range: { 'block_data.block_time': { gte: '2026-01-01T00:00:00Z', lte: '2026-01-01T02:00:00Z' } } },
                    ],
                },
            },
            sort: [
                { 'block_data.block_time': { order: 'asc' } },
                { operation_id_num: { order: 'asc' } },
            ],
        };

        const result = executeSearch(store, baseQuery);
        assert.strictEqual(result.hits.hits.length, 2, 'pool + time filter narrows to two docs');
        assert.strictEqual(result.hits.total.value, 2, 'total hits counted');
        const first = result.hits.hits[0];
        assert.deepStrictEqual(Object.keys(first._source).sort(), ['block_data', 'operation_history'], '_source projection keeps requested branches only');
        assert.ok(first._source.operation_history.op_object.amount_to_sell, 'projected branch carries the requested leaf');
        assert.strictEqual(typeof first.sort[0], 'string', 'time sort value is returned as a string');
        assert.strictEqual(typeof first.sort[1], 'number', 'tie-breaker sort value is numeric');

        const page1 = executeSearch(store, { ...baseQuery, size: 1 });
        assert.strictEqual(page1.hits.hits.length, 1);
        const page2 = executeSearch(store, { ...baseQuery, size: 1, search_after: page1.hits.hits[0].sort });
        assert.strictEqual(page2.hits.hits.length, 1);
        assert.notStrictEqual(page2.hits.hits[0]._id, page1.hits.hits[0]._id, 'search_after advances to the next doc');

        const desc = executeSearch(store, {
            ...baseQuery,
            sort: [{ 'block_data.block_time': { order: 'desc' } }],
        });
        assert.strictEqual(desc.hits.hits[0]._id, 'b', 'descending time order');
        const descPage2 = executeSearch(store, {
            ...baseQuery,
            size: 1,
            sort: [{ 'block_data.block_time': { order: 'desc' } }],
            search_after: desc.hits.hits[0].sort,
        });
        assert.strictEqual(descPage2.hits.hits[0]._id, 'a', 'descending search_after skips the consumed doc');

        const agg = executeSearch(store, {
            size: 0,
            query: { bool: { filter: [{ term: { operation_type: 63 } }] } },
            aggs: {
                sold: {
                    terms: { field: 'operation_history.op_object.amount_to_sell.asset_id.keyword', size: 5, min_doc_count: 2 },
                },
            },
        });
        assert.deepStrictEqual(agg.aggregations.sold.buckets, [{ key: '1.3.0', doc_count: 2 }], 'terms agg with min_doc_count');

        const termsQuery = executeSearch(store, {
            size: 10,
            query: { bool: { filter: [{ terms: { operation_type: ['4', 63] } }] } },
        });
        assert.strictEqual(termsQuery.hits.hits.length, 3, 'terms filter supported, values coerced');

        assert.throws(
            () => executeSearch(store, {
                sort: [{ 'block_data.block_time': { order: 'asc' } }],
                search_after: ['2026-01-01T00:00:00Z', 'not-a-number'],
            }),
            (err) => err instanceof EsQueryError && /search_after/.test(err.message),
            'bad search_after values are a 400, not a crash'
        );

        const existsQuery = executeSearch(store, {
            size: 10,
            query: { bool: { filter: [{ exists: { field: 'operation_history.operation_result_object.data_object.received' } }] } },
        });
        assert.strictEqual(existsQuery.hits.hits.length, 3, 'exists filter supported');

        assert.throws(
            () => executeSearch(store, { from: 9999, size: 2 }),
            (err) => err instanceof EsQueryError && /Result window is too large/.test(err.message),
            'deep offsets are rejected like ES'
        );

        assert.throws(
            () => executeSearch(store, { query: { wildcard: { foo: 'bar*' } } }),
            (err) => err instanceof EsQueryError && /Unsupported query clause/.test(err.message),
            'unsupported clauses are rejected loudly'
        );
    } finally {
        store.close();
    }
}

function testDateMath() {
    const now = Date.parse('2026-06-01T12:34:56Z');
    assert.strictEqual(parseDateMath('now-1h', now), now - 3600 * 1000);
    assert.strictEqual(parseDateMath('now/d', now), Date.parse('2026-06-01T00:00:00Z'));
    assert.strictEqual(parseDateMath('now-1d/d', now), Date.parse('2026-05-31T00:00:00Z'));
    assert.strictEqual(parseDateMath('2026-01-01T00:00:00', now), Date.parse('2026-01-01T00:00:00Z'), 'zoneless chain time parses as UTC');
    assert.strictEqual(parseDateMath('2026-01-01T00:00:00.000Z', now), Date.parse('2026-01-01T00:00:00Z'));
    assert.strictEqual(parseDateMath(1767225600000, now), 1767225600000);
    assert.strictEqual(parseDateMath('1767225600', now), 1767225600000);
}

function testRelativeRange() {
    const store = freshStore();
    try {
        const nowIso = new Date().toISOString();
        const oldIso = new Date(Date.now() - 1000 * 3600 * 1000).toISOString();
        store.insertMany([lpSwap('old', oldIso), lpSwap('new', nowIso)]);
        const result = executeSearch(store, {
            query: { bool: { filter: [{ range: { 'block_data.block_time': { gte: 'now-2h', lte: 'now' } } }] } },
            sort: [{ 'block_data.block_time': { order: 'asc' } }],
        });
        assert.strictEqual(result.hits.hits.length, 1, 'relative now- range filters old docs');
        assert.strictEqual(result.hits.hits[0]._id, 'new');
    } finally {
        store.close();
    }
}

function blockFixture(overrides = {}) {
    return {
        block_num: 100,
        block_id: '00000064aaaaaaaa',
        timestamp: '2026-02-01T00:00:00',
        transactions: [
            {
                operations: [
                    [63, { pool: '1.19.1', amount_to_sell: { amount: 1000, asset_id: '1.3.0' }, min_to_receive: { asset_id: '1.3.9' } }],
                    [4, { account_id: '1.2.5', pays: { amount: 10, asset_id: '1.3.0' }, receives: { amount: 20, asset_id: '1.3.9' }, order_id: '1.7.1', is_maker: true, fee: { amount: 1, asset_id: '1.3.0' } }],
                    [19, { asset_id: '1.3.9', feed: { settlement_price: { base: { amount: 1, asset_id: '1.3.9' }, quote: { amount: 2, asset_id: '1.3.0' } } } }],
                ],
                operation_results: [
                    [2, { amount: 900, asset_id: '1.3.9' }],
                    [0, {}],
                    [0, {}],
                ],
            },
            {
                operations: [[1, { seller: '1.2.5', amount_to_sell: { amount: 5, asset_id: '1.3.0' }, min_to_receive: { amount: 6, asset_id: '1.3.9' }, expiration: '2026-03-01T00:00:00' }]],
                operation_results: [[1, '1.7.99']],
            },
        ],
        ...overrides,
    };
}

function testBlockIngest() {
    const store = freshStore();
    try {
        const filters = { opTypes: new Set([4, 19, 63]), accounts: new Set(), minTimeByType: new Map() };
        const first = ingestBlock(store, blockFixture(), filters);
        assert.strictEqual(first.stored, 3, 'only the three requested op types are stored');
        assert.strictEqual(store.stats().docs, 3);

        const again = ingestBlock(store, blockFixture(), filters);
        assert.strictEqual(again.stored, 0, 're-processing the same block is a no-op');
        assert.strictEqual(again.skipped, true);

        const lpDoc = executeSearch(store, {
            query: { bool: { filter: [{ term: { operation_type: 63 } }] } },
            _source: true,
        }).hits.hits[0]._source;
        assert.deepStrictEqual(lpDoc.operation_history.operation_result_object.data_object.received, { amount: 900, asset_id: '1.3.9' }, 'LP result is normalized into received');
        assert.strictEqual(lpDoc.block_data.block_num, 100);
        assert.strictEqual(lpDoc.operation_history.op_object.pool, '1.19.1');

        const feedDoc = executeSearch(store, {
            query: { bool: { filter: [{ term: { operation_type: 19 } }] } },
            _source: true,
        }).hits.hits[0]._source;
        assert.strictEqual(feedDoc.operation_history.op_object.feed.settlement_price.quote.amount, 2, 'feed payload preserved');

        const reorged = ingestBlock(store, blockFixture({ block_id: '00000064bbbbbbbb' }), filters);
        assert.strictEqual(reorged.stored, 3, 'changed block id replaces the old ops');
        assert.strictEqual(store.stats().docs, 3, 'no duplicates after replacement');
        assert.strictEqual(store.getBlockId(100), '00000064bbbbbbbb');

        const accountBlock = blockFixture({
            block_num: 101,
            block_id: '00000065aaaaaaaa',
            transactions: [{
                operations: [
                    [1, { seller: '1.2.5' }],
                    [2, { fee_paying_account: '1.2.6' }],
                    [1, { seller: '1.2.7' }],
                ],
            }],
        });
        const accountFiltered = ingestBlock(store, accountBlock, { opTypes: new Set([1, 2]), accounts: new Set(['1.2.5', '1.2.6']), minTimeByType: new Map() });
        assert.strictEqual(accountFiltered.stored, 2, 'account filter keeps matching order ops');

        const scopedBlock = (height) => blockFixture({ block_num: height, block_id: `000000${height}aaaaaaaa`, timestamp: '2026-02-03T00:00:00' });
        const poolFiltered = ingestBlock(store, scopedBlock(103), { opTypes: new Set([4, 19, 63]), accounts: new Set(), minTimeByType: new Map(), pools: new Set(['1.19.2']) });
        assert.strictEqual(poolFiltered.stored, 2, 'pool scope drops the LP op but keeps fills/feeds');
        const assetFiltered = ingestBlock(store, scopedBlock(104), { opTypes: new Set([4, 19, 63]), accounts: new Set(), minTimeByType: new Map(), assetIds: new Set(['1.3.999']) });
        assert.strictEqual(assetFiltered.stored, 2, 'asset scope drops the feed op but keeps fills/LP');
        const lpWithAccounts = ingestBlock(store, scopedBlock(105), { opTypes: new Set([4, 19, 63]), accounts: new Set(['1.2.999']), minTimeByType: new Map() });
        assert.strictEqual(lpWithAccounts.stored, 2, 'account filter leaves op types without account fields intact (LP + feed)');

        const cutoff = toMs('2026-02-02T00:00:00');        const futureBlock = blockFixture({ block_num: 102, block_id: '00000066aaaaaaaa', timestamp: '2026-02-01T00:00:00' });
        const cutoffResult = ingestBlock(store, futureBlock, { opTypes: new Set([4, 19, 63]), accounts: new Set(), minTimeByType: new Map([[63, cutoff], [4, cutoff], [19, cutoff]]) });
        assert.strictEqual(cutoffResult.stored, 0, 'ops at or before the export cutoff are skipped');
        assert.strictEqual(store.getBlockId(102), '00000066aaaaaaaa', 'the block is still marked processed so the follower advances');
    } finally {
        store.close();
    }
}

function testNormalizeResult() {
    assert.deepStrictEqual(normalizeResult(63, [2, { amount: 5, asset_id: '1.3.9' }]), { received: { amount: 5, asset_id: '1.3.9' } });
    assert.deepStrictEqual(normalizeResult(63, [1, { received: { amount: 7 } }]), { received: { amount: 7 } });
    assert.deepStrictEqual(normalizeResult(63, [1, [{ amount: 8, asset_id: '1.3.9' }]]), { received: { amount: 8, asset_id: '1.3.9' } });
    assert.strictEqual(normalizeResult(1, [1, '1.7.5']), '1.7.5');
    assert.strictEqual(normalizeResult(4, undefined), undefined);
}

function testExportInternals() {
    const query = exportInternals.buildExportQuery({
        opTypes: [4, 19, 63],
        accounts: ['1.2.5'],
        pools: ['1.19.1'],
        assetIds: ['1.3.9'],
        from: '2026-01-01T00:00:00Z',
        to: '2026-02-01T00:00:00Z',
        size: 100,
        searchAfter: ['2026-01-15T00:00:00Z', 42],
    });
    assert.deepStrictEqual(query.query.bool.filter[0], { terms: { operation_type: [4, 19, 63] } });
    assert.deepStrictEqual(query.query.bool.filter[1], { range: { 'block_data.block_time': { gte: '2026-01-01T00:00:00Z', lte: '2026-02-01T00:00:00Z' } } });
    assert.ok(query.query.bool.filter[2].bool.should.some((clause) => clause.terms['operation_history.op_object.account_id.keyword']), 'account filter covers fill account_id');
    assert.deepStrictEqual(query.query.bool.filter[3], { terms: { 'operation_history.op_object.pool.keyword': ['1.19.1'] } }, 'pool scope filter');
    assert.deepStrictEqual(query.query.bool.filter[4], { terms: { 'operation_history.op_object.asset_id.keyword': ['1.3.9'] } }, 'asset scope filter');
    assert.deepStrictEqual(query.search_after, ['2026-01-15T00:00:00Z', 42]);
    assert.deepStrictEqual(query.sort[0], { 'block_data.block_time': { order: 'asc' } });
    assert.strictEqual(query.size, 100);

    const stored = exportInternals.hitToStoredOp({
        _id: 'es-doc-1',
        _source: {
            block_data: { block_time: '2026-01-01T00:00:00', block_num: 7 },
            operation_type: 63,
            operation_history: { op_object: { pool: '1.19.1' } },
        },
    }, () => {});
    assert.strictEqual(stored.docId, 'es-doc-1');
    assert.strictEqual(stored.blockNum, 7);
    assert.strictEqual(stored.opType, 63);
    assert.strictEqual(stored.blockTimeMs, toMs('2026-01-01T00:00:00'));

    const malformed = exportInternals.hitToStoredOp({ _id: 'bad', _source: { block_data: {} } }, () => {});
    assert.strictEqual(malformed, null, 'malformed hits are skipped, not stored');
}

async function testLpClientAgainstShim() {
    const store = freshStore();
    try {
        store.insertMany([
            lpSwap('lp1', '2026-01-01T00:00:00'),
            lpSwap('lp2', '2026-01-01T01:00:00', { sold: '1.3.9', received: '1.3.0', soldAmount: 900, receivedAmount: 1000 }),
            lpSwap('lp3', '2026-01-01T02:00:00', { soldAmount: 1200, receivedAmount: 1100 }),
        ]);
        const candles = await getLpCandlesForPool(
            '1.19.1',
            { id: '1.3.0', precision: 0, symbol: 'A' },
            { id: '1.3.9', precision: 0, symbol: 'B' },
            {
                kibanaSearch: (_cfg, query) => executeSearch(store, query),
                intervalSeconds: 3600,
                lookbackHours: 200000,
                fillGaps: false,
            },
        );
        assert.strictEqual(candles.length, 3, 'LP client reads both swap directions through the shim');
        assert.ok(candles.every((c) => Number.isFinite(c[4]) && c[4] > 0), 'LP candles have positive closes');
    } finally {
        store.close();
    }
}

async function testMarketClientAgainstShim() {
    const store = freshStore();
    try {
        const fill = (id, time, paysAmount, receivesAmount) => op({
            id,
            time,
            opType: 4,
            opObject: {
                account_id: '1.2.5',
                order_id: '1.7.1',
                is_maker: false,
                fee: { amount: 1, asset_id: '1.3.0' },
                pays: { amount: paysAmount, asset_id: '1.3.0' },
                receives: { amount: receivesAmount, asset_id: '1.3.9' },
            },
        });
        store.insertMany([
            fill('f1', '2026-01-01T00:00:00', 1000, 2000),
            fill('f2', '2026-01-01T01:00:00', 500, 900),
        ]);
        const candles = await getMarketCandles(
            { id: '1.3.0', precision: 0, symbol: 'A' },
            { id: '1.3.9', precision: 0, symbol: 'B' },
            {
                kibanaSearch: (_cfg, query) => executeSearch(store, query),
                intervalSeconds: 3600,
                timeRange: { gte: '2026-01-01T00:00:00Z', lte: '2026-01-02T00:00:00Z' },
                fillGaps: false,
            },
        );
        assert.strictEqual(candles.length, 2, 'fill client reads order-book candles through the shim');
        assert.strictEqual(candles[0][4], 2, 'price is received/sold in B per A');
    } finally {
        store.close();
    }
}

function testExportCoverage() {
    const store = freshStore();
    try {
        recordExport(store, { opTypes: [63], accounts: [], pools: ['1.19.1'], assetIds: [], to: '2026-01-01T00:00:00Z' });
        assert.strictEqual(cutoffForOpType(store, 63, { pools: ['1.19.1'] }), Date.parse('2026-01-01T00:00:00Z'));
        assert.strictEqual(cutoffForOpType(store, 63, { pools: ['1.19.2'] }), null, 'different pool is not covered');
        assert.strictEqual(cutoffForOpType(store, 63, {}), null, 'broader follow scope is not covered');
        assert.strictEqual(cutoffForOpType(store, 4, {}), null, 'other op type is not covered');
        assert.strictEqual(cutoffForOpType(store, 63, { pools: ['1.19.1'], accounts: ['1.2.5'] }), Date.parse('2026-01-01T00:00:00Z'), 'accounts do not narrow LP coverage');

        recordExport(store, { opTypes: [19], accounts: [], pools: [], assetIds: [], to: '2026-02-01T00:00:00Z' });
        assert.strictEqual(cutoffForOpType(store, 19, { assetIds: ['1.3.9'] }), Date.parse('2026-02-01T00:00:00Z'), 'unfiltered export covers a filtered follow');

        recordExport(store, { opTypes: [4], accounts: ['1.2.5'], pools: [], assetIds: [], to: '2026-03-01T00:00:00Z' });
        assert.strictEqual(cutoffForOpType(store, 4, { accounts: ['1.2.5'] }), Date.parse('2026-03-01T00:00:00Z'));
        assert.strictEqual(cutoffForOpType(store, 4, { accounts: ['1.2.5', '1.2.6'] }), null, 'follow accounts must be a subset of exported ones');
        assert.strictEqual(cutoffForOpType(store, 4, {}), null);

        recordExport(store, { opTypes: [4], accounts: ['1.2.5'], pools: [], assetIds: [], to: '2026-04-01T00:00:00Z' });
        assert.strictEqual(cutoffForOpType(store, 4, { accounts: ['1.2.5'] }), Date.parse('2026-04-01T00:00:00Z'), 'same scope keeps the latest record');
        assert.strictEqual(scopeInternals.loadExports(store).length, 3, 'same scope does not duplicate records');
    } finally {
        store.close();
    }
}

async function testExportValidation() {
    const store = freshStore();
    try {
        await assert.rejects(() => exportFromKibana({ store, opTypes: [4], pools: ['1.19.1'] }), /--pools requires --op-types 63/);
        await assert.rejects(() => exportFromKibana({ store, opTypes: [63], assetIds: ['1.3.9'] }), /--asset-ids requires --op-types 19/);
        await assert.rejects(() => exportFromKibana({ store, opTypes: [19], accounts: ['1.2.5'] }), /--accounts requires/);
    } finally {
        store.close();
    }
}

async function testBackup() {
    const store = freshStore();
    try {
        store.insertMany([lpSwap('backup-1', '2026-01-01T00:00:00')]);
        const out = path.join(TMP_DIR, 'backup-copy.sqlite');
        const written = store.backup(out);
        assert.strictEqual(written, path.resolve(out));
        const copy = new HistoryStore(out);
        try {
            assert.strictEqual(copy.stats().docs, 1, 'backup is a consistent copy');
        } finally {
            copy.close();
        }
        // A second backup to the same path replaces the old copy.
        store.backup(out);
        assert.throws(() => store.backup(store.dbPath), /Refusing to back up over the live database/, 'backup cannot clobber the live DB');
    } finally {
        store.close();
    }
}

async function testHttpShim() {    const store = freshStore();
    try {
        store.insertMany([
            lpSwap('a', '2026-01-01T00:00:00'),
            lpSwap('b', '2026-01-01T01:00:00'),
        ]);
        const server = createHistoryServer(store, { apiKey: 'sekret' });
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        const url = `http://127.0.0.1:${port}/api/console/proxy?path=${encodeURIComponent('bitshares-*/_search')}&method=POST`;
        const body = JSON.stringify({
            size: 5,
            query: { bool: { filter: [{ term: { operation_type: 63 } }] } },
            sort: [{ 'block_data.block_time': { order: 'asc' } }],
        });

        const unauth = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
        assert.strictEqual(unauth.status, 401, 'API key is enforced when configured');

        const ok = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'ApiKey sekret' }, body });
        assert.strictEqual(ok.status, 200);
        const json = await ok.json() as any;
        assert.strictEqual(json.hits.hits.length, 2);
        assert.strictEqual(json.hits.hits[0]._source.operation_history.op_object.pool, '1.19.1', 'shim returns ES-shaped docs');

        const bad = await fetch(url, {
            method: 'POST',
            headers: { 'content-type': 'application/json', authorization: 'ApiKey sekret' },
            body: JSON.stringify({ query: { wildcard: { foo: 'bar*' } } }),
        });
        assert.strictEqual(bad.status, 400, 'unsupported query returns 400');

        const health = await fetch(`http://127.0.0.1:${port}/health`);
        assert.strictEqual(health.status, 200);
        const healthJson = await health.json() as any;
        assert.strictEqual(healthJson.ok, true);
        assert.strictEqual(typeof healthJson.memory.rss, 'number', 'health exposes memory without scanning the store');

        const statsUnauth = await fetch(`http://127.0.0.1:${port}/api/stats`);
        assert.strictEqual(statsUnauth.status, 401, 'API key also protects non-search data routes');
        const statsAuth = await fetch(`http://127.0.0.1:${port}/api/stats`, { headers: { authorization: 'ApiKey sekret' } });
        assert.strictEqual(statsAuth.status, 200);
        assert.strictEqual((await statsAuth.json() as any).docs, 2);

        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    } finally {
        store.close();
    }
}

async function run() {
    testStoreAndEngine();
    testDateMath();
    testRelativeRange();
    testBlockIngest();
    testNormalizeResult();
    testExportInternals();
    testExportCoverage();
    await testExportValidation();
    await testLpClientAgainstShim();
    await testMarketClientAgainstShim();
    await testBackup();
    await testHttpShim();
}

run()
    .then(() => {
        console.log('history service tests passed');
    })
    .catch((err) => {
        console.error(err);
        process.exit(1);
    });
