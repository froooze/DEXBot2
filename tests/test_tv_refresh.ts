const assert = require('assert');

console.log('Running tv refresh button + serve tests');

const { generateHTML } = require('../analysis/tradingview/tradingview_uplot_chart_generator');
const { extractServe, pickChartFile, isLocalServeHost, isAllowedServeOrigin, REFRESH_PATH, DEFAULT_SERVE_PORT } = require('../scripts/tv_serve');

let passed = 0;
let failed = 0;

function check(name: string, fn: () => void) {
    try {
        fn();
        passed++;
    } catch (err: any) {
        failed++;
        console.error(`  FAIL: ${name}`);
        console.error(`    ${err && err.message ? err.message : err}`);
    }
}

// ── extractServe ─────────────────────────────────────────────────
check('serve: not enabled by default; argv untouched', () => {
    const r = extractServe(['133', '--month', '3', '--feed']);
    assert.strictEqual(r.enabled, false);
    assert.strictEqual(r.port, null);
    assert.deepStrictEqual(r.rest, ['133', '--month', '3', '--feed']);
});

check('serve: bare --serve enables, keeps other args', () => {
    const r = extractServe(['133', '--serve', '--month', '1']);
    assert.strictEqual(r.enabled, true);
    assert.strictEqual(r.port, null);
    assert.deepStrictEqual(r.rest, ['133', '--month', '1']);
});

check('serve: --serve=PORT and --serve PORT', () => {
    assert.strictEqual(extractServe(['133', '--serve=5000']).port, 5000);
    assert.strictEqual(extractServe(['133', '--serve', '5001']).port, 5001);
    // a following flag is not consumed as a port
    const r = extractServe(['133', '--serve', '--month', '1']);
    assert.strictEqual(r.port, null);
    assert.deepStrictEqual(r.rest, ['133', '--month', '1']);
});

check('serve: --port N / --port=N', () => {
    assert.strictEqual(extractServe(['133', '--serve', '--port', '6000']).port, 6000);
    assert.strictEqual(extractServe(['133', '--serve', '--port=6001']).port, 6001);
});

check('serve: invalid port rejected instead of silently defaulting', () => {
    assert.throws(() => extractServe(['133', '--serve=abc']), /--serve: invalid port "abc"/);
    assert.throws(() => extractServe(['133', '--serve=']), /invalid port ""/);
    assert.throws(() => extractServe(['133', '--serve=0']), /invalid port "0"/);
    assert.throws(() => extractServe(['133', '--serve=65536']), /invalid port "65536"/);
    assert.throws(() => extractServe(['133', '--port', 'x']), /--port: invalid port "x"/);
    assert.throws(() => extractServe(['133', '--port=99999']), /invalid port "99999"/);
});

check('serve: --port without a value rejected, following flag not swallowed', () => {
    assert.throws(() => extractServe(['133', '--serve', '--port']), /--port: missing port value/);
    assert.throws(() => extractServe(['133', '--serve', '--port', '--month', '1']), /--port: missing port value/);
});

check('serve: bare --serve leaves a non-numeric target positional intact', () => {
    const r = extractServe(['--serve', 'BTS/HONEST.USD']);
    assert.strictEqual(r.enabled, true);
    assert.strictEqual(r.port, null);
    assert.deepStrictEqual(r.rest, ['BTS/HONEST.USD']);
});

check('serve: localhost host / origin guards accept local, reject cross-site', () => {
    assert.strictEqual(isLocalServeHost(undefined), true);
    assert.strictEqual(isLocalServeHost('127.0.0.1:4173'), true);
    assert.strictEqual(isLocalServeHost('localhost:4173'), true);
    assert.strictEqual(isLocalServeHost('evil.example:4173'), false);

    assert.strictEqual(isAllowedServeOrigin(undefined), true);
    assert.strictEqual(isAllowedServeOrigin('null'), true); // file:// chart
    assert.strictEqual(isAllowedServeOrigin('http://127.0.0.1:4173'), true);
    assert.strictEqual(isAllowedServeOrigin('http://localhost:4173'), true);
    assert.strictEqual(isAllowedServeOrigin('https://evil.example'), false);
    assert.strictEqual(isAllowedServeOrigin('http://127.0.0.1.evil.example:4173'), false);
});

check('serve: refresh path + default port constants', () => {
    assert.strictEqual(REFRESH_PATH, '/__refresh');
    assert.ok(Number.isInteger(DEFAULT_SERVE_PORT) && DEFAULT_SERVE_PORT > 0);
});

// ── pickChartFile ────────────────────────────────────────────────
check('chart: explicit --chart honored, stripped from rest', () => {
    const r = pickChartFile(['133', '--chart', '/tmp/x.html', '--month', '1']);
    assert.strictEqual(r.chartFile, require('path').resolve('/tmp/x.html'));
    assert.deepStrictEqual(r.rest, ['133', '--month', '1']);
});

check('chart: --chart= honored', () => {
    const r = pickChartFile(['133', '--chart=/tmp/y.html']);
    assert.strictEqual(r.chartFile, require('path').resolve('/tmp/y.html'));
    assert.deepStrictEqual(r.rest, ['133']);
});

check('chart: default stable serve output under charts dir', () => {
    const a = pickChartFile(['133', '--month', '1']);
    const b = pickChartFile(['133', '--month', '1']);
    assert.strictEqual(a.chartFile, b.chartFile);
    assert.ok(a.chartFile.endsWith('.html'));
    assert.ok(/tv_serve_/.test(a.chartFile));
});

check('chart: --chart without a usable value rejected', () => {
    assert.throws(() => pickChartFile(['133', '--chart']), /--chart: missing path/);
    assert.throws(() => pickChartFile(['133', '--chart', '--month', '1']), /--chart: missing path/);
    assert.throws(() => pickChartFile(['133', '--chart=']), /--chart: missing path/);
});

check('chart: default output differs across lookback/source, same for same args', () => {
    const base = pickChartFile(['133', '--month', '1']).chartFile;
    assert.notStrictEqual(pickChartFile(['133', '--month', '6']).chartFile, base);
    assert.notStrictEqual(pickChartFile(['133', '--month=1', '--feed']).chartFile, base);
    assert.strictEqual(pickChartFile(['133', '--month=1']).chartFile, base);
    assert.notStrictEqual(
        pickChartFile(['BTS/HONEST.USD', '--book']).chartFile,
        pickChartFile(['BTS/HONEST.USD']).chartFile,
    );
});

// ── generated page: refresh button ───────────────────────────────
function render(): string {
    return generateHTML({
        candles: [[1_700_000_000_000, 1, 2, 0.5, 1.5, 10], [1_700_003_600_000, 1.5, 2.5, 1, 2, 12]],
        meta: { pool: '1.19.133', assetA: { id: '1.3.0', symbol: 'BTS' }, assetB: { id: '1.3.5537', symbol: 'IOB.XRP' }, intervalSeconds: 3600 },
    }, 'Pool 133 · 1h · TradingView');
}

check('button: rendered at top-left in #title-row', () => {
    const html = render();
    const titleRow = html.slice(html.indexOf('id="title-row"'));
    const btnIdx = titleRow.indexOf('id="refresh-btn"');
    const titleIdx = titleRow.indexOf('id="title"');
    assert.ok(btnIdx >= 0, 'refresh button present');
    assert.ok(titleIdx >= 0, 'title present');
    assert.ok(btnIdx < titleIdx, 'refresh button precedes title (top-left)');
    assert.ok(/class="refresh-btn"/.test(html));
    assert.ok(/Refresh/.test(html));
});

check('button: no-JS form POSTs /__refresh (server 303-reloads the tab)', () => {
    const html = render();
    assert.ok(/<form[^>]*method="post"[^>]*action="\/__refresh"/.test(html) || /<form[^>]*action="\/__refresh"[^>]*method="post"/.test(html), 'form posts /__refresh');
    assert.ok(/<button type="submit"/.test(html), 'submit button');
    // no JavaScript required for the refresh trigger
    assert.ok(!/window\.location\.reload\(\)/.test(html), 'no JS reload');
    assert.ok(!/fetch\(/.test(html.slice(html.indexOf('id="refresh-btn"'), html.indexOf('id="refresh-btn"') + 400)), 'no JS fetch for refresh');
});

check('button: honest about needing the local server', () => {
    const html = render();
    const btn = html.slice(html.indexOf('id="refresh-btn"'), html.indexOf('id="refresh-btn"') + 400);
    assert.ok(/--serve/.test(btn) || /--serve/.test(html), 'documents --serve requirement');
});

console.log(`\ntv refresh tests: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
