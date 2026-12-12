const assert = require('assert');

console.log('Running tv refresh button + serve tests');

const { generateHTML } = require('../analysis/tradingview/tradingview_uplot_chart_generator');
const { extractServe, pickChartFile, isLocalServeHost, isAllowedServeOrigin, handleRequest, REFRESH_PATH, VERSION_PATH, DEFAULT_SERVE_PORT, regenIntervalMs, nextRefreshAtMs, refreshDelayMs, SERVE_PORT_ENV, servePortFromEnv } = require('../scripts/tv_serve');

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
    assert.strictEqual(VERSION_PATH, '/__version');
    assert.ok(Number.isInteger(DEFAULT_SERVE_PORT) && DEFAULT_SERVE_PORT > 0);
});

check('serve: auto-regeneration hourly by default, env override, 0 disables', () => {
    const prev = process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS;
    try {
        delete process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS;
        assert.strictEqual(regenIntervalMs(), 60 * 60 * 1000);
        process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS = '0';
        assert.strictEqual(regenIntervalMs(), 0);
        process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS = '5000';
        assert.strictEqual(regenIntervalMs(), 5000);
        process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS = 'bogus';
        assert.strictEqual(regenIntervalMs(), 60 * 60 * 1000);
        process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS = '';
        assert.strictEqual(regenIntervalMs(), 60 * 60 * 1000, 'empty env is not 0/disable');
        process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS = '2500.9';
        assert.strictEqual(regenIntervalMs(), 2500, 'floored to whole ms');
        process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS = '5';
        assert.strictEqual(regenIntervalMs(), 1000, 'tiny cadence clamped to 1s');
        process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS = '999999999999';
        assert.strictEqual(regenIntervalMs(), 7 * 24 * 60 * 60 * 1000, 'huge cadence clamped below the Node timer overflow limit');
    } finally {
        if (prev === undefined) delete process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS;
        else process.env.DEXBOT_TV_SERVE_REFRESH_INTERVAL_MS = prev;
    }
});

check('serve: auto-refresh due exactly when the chart reaches interval age', () => {
    assert.strictEqual(nextRefreshAtMs(1000, 3600000), 3601000);
    assert.strictEqual(nextRefreshAtMs(0, 3600000), 0, 'unknown last success is never due');
    assert.strictEqual(nextRefreshAtMs(1000, 0), 0, 'disabled interval is never due');
    assert.strictEqual(refreshDelayMs(2000, 1000, 3600000), 3599000);
    assert.strictEqual(refreshDelayMs(3601000, 1000, 3600000), 0, 'due now');
    assert.strictEqual(refreshDelayMs(9999999, 1000, 3600000), 0, 'overdue clamps to 0, never negative');
    assert.strictEqual(refreshDelayMs(2000, 0, 3600000), 0);
    assert.strictEqual(refreshDelayMs(2000, 1000, 0), 0);
});

check('serve: port env stamped by tv_serve parent parses strictly', () => {
    assert.strictEqual(servePortFromEnv({ [SERVE_PORT_ENV]: '4174' }), 4174);
    assert.strictEqual(servePortFromEnv({}), null);
    assert.strictEqual(servePortFromEnv({ [SERVE_PORT_ENV]: '' }), null);
    assert.strictEqual(servePortFromEnv({ [SERVE_PORT_ENV]: 'abc' }), null);
    assert.strictEqual(servePortFromEnv({ [SERVE_PORT_ENV]: '0' }), null);
    assert.strictEqual(servePortFromEnv({ [SERVE_PORT_ENV]: '65536' }), null);
    assert.strictEqual(servePortFromEnv({ [SERVE_PORT_ENV]: '41x74' }), null);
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
    // no JavaScript required for the manual refresh trigger (the only JS
    // reload in the page is the served-only /__version poll, checked below)
    assert.ok(!/fetch\(/.test(html.slice(html.indexOf('id="refresh-btn"'), html.indexOf('id="refresh-btn"') + 400)), 'no JS fetch for manual refresh');
});

check('button: file:// guard intercepts submit instead of navigating to file:///__refresh', () => {
    const html = render();
    // The served path stays a plain no-JS form POST (see check above); the
    // guard only fires on file:, where /__refresh would be a missing file.
    assert.ok(/window\.location\.protocol === 'file:'/.test(html), 'guards on file: protocol');
    assert.ok(/refreshForm\.addEventListener\('submit'/.test(html), 'intercepts the form submit');
    assert.ok(/event\.preventDefault\(\)/.test(html), 'prevents navigation to /__refresh');
    assert.ok(/triggerFileRefresh = async/.test(html), 'file:// refresh triggers the discovered serve server');
    assert.ok(/fetch\(base \+ '\/__refresh', \{ method: 'POST'/.test(html), 'file:// refresh POSTs the discovered server /__refresh');
    assert.ok(/if \(refreshed\) \{ window\.location\.reload\(\); return; \}/.test(html), 'file:// tab reloads once server regeneration completes');
    assert.ok(/id="refresh-hint"/.test(html), 'inline hint element present');
    assert.ok(/dexbot tv 1\.19\.133 --serve/.test(html), 'suggested --serve command from pool meta');
    assert.ok(/--serve/.test(html), 'explains the --serve requirement in-page');
    // Command gets its own monospace line (display:block) at larger type, click to copy.
    assert.ok(/\.refresh-hint \{[^}]*font-size: 15px/.test(html), 'hint text enlarged');
    assert.ok(/\.refresh-cmd \{[^}]*display: block[^}]*monospace[^}]*font-size: 15px/.test(html), 'command on its own monospace line, enlarged');
    assert.ok(/id="refresh-cmd"[^>]*title="Click to copy"/.test(html), 'command button advertises click-to-copy');
    assert.ok(/navigator\.clipboard\.writeText/.test(html), 'click copies via Clipboard API');
    assert.ok(/document\.execCommand\('copy'\)/.test(html), 'textarea fallback for file:// clipboard');
    assert.ok(/<a href="http:\/\/127\.0\.0\.1:4173\/" target="_blank" rel="noopener">http:\/\/127\.0\.0\.1:4173\/<\/a>/.test(html), 'serve URL is a clickable link opening in a new tab');
});

check('page: /__version poll reloads onto age-limit regeneration, also from file://', () => {
    const html = render();
    assert.ok(/fetch\(base \+ '\/__version'/.test(html), 'polls the generation counter');
    assert.ok(/setInterval\(pollServeGeneration, 60000\)/.test(html), 'polls every minute');
    assert.ok(/gen > serveGeneration && claimReload\(updatedAtMs\)\) window\.location\.reload\(\)/.test(html), 'reloads when generation moves');
    assert.ok(/"generatedAtMs":\d+/.test(html), 'payload stamps generation time');
    assert.ok(/updatedAtMs > pageGeneratedAtMs \+ 5000/.test(html), 'first-poll race: file rewritten after render reloads instead of baselining');
    assert.ok(/dexbot-tv-reloaded-updated-at/.test(html), 'counted reload guard prevents touch-induced reload loops');
    assert.ok(/attempts >= 2/.test(html), 'reload attempts capped per chart-file update');
    assert.ok(/isFilePage/.test(html) && /discoverServe/.test(html), 'file:// copy discovers its serve process on localhost');
    assert.ok(/data\.chartFile === ownPath/.test(html), 'discovery matches the server serving this very chart file');
    assert.ok(/4173 \+ 20/.test(html), 'discovery scans the default-port range a bare --serve can land on');
    assert.ok(/visibilitychange/.test(html) && /addEventListener\('focus'/.test(html), 're-checks immediately when a frozen/hidden tab wakes');
    assert.ok(/id="refresh-hint"[^>]*aria-live="polite"/.test(html), 'hint announced to assistive tech');
    assert.ok(/http:\/\/127\.0\.0\.1:4173\/<\/a> \(default\)/.test(html), 'hint link labeled as the default port');
});

check('page: charts re-fit on toolbar/layout changes, not only window resize (AMA-Slope row overlay)', () => {
    const html = render();
    assert.ok(/new ResizeObserver\(\(\) => fitCharts\(\)\)/.test(html), 'ResizeObserver on the chart shell re-fits uPlot sizes');
    assert.ok(/getElementById\('chart-shell'\)/.test(html), 'observer watches the shell that toolbar growth shrinks');
    assert.ok(/function fitCharts\(\)/.test(html), 'shared fit used by observer, window resize, and volume toggle');
    assert.ok(/window\.addEventListener\('resize', fitCharts\)/.test(html), 'window resize fallback retained');
    assert.ok(/#price-chart \{[^}]*overflow: hidden/.test(html), 'price container clips any transient root overflow');
    assert.ok(/#volume-chart \{[^}]*overflow: hidden/.test(html), 'volume container clips any transient root overflow');
});

check('page: file:// hint URL names the generating serve port when known', () => {
    const html = generateHTML({
        candles: [[1_700_000_000_000, 1, 2, 0.5, 1.5, 10], [1_700_003_600_000, 1.5, 2.5, 1, 2, 12]],
        meta: { pool: '1.19.133', servePort: 4199, assetA: { id: '1.3.0', symbol: 'BTS' }, assetB: { id: '1.3.5537', symbol: 'IOB.XRP' }, intervalSeconds: 3600 },
    }, 'Pool 133 · 1h · TradingView');
    assert.ok(/<a href="http:\/\/127\.0\.0\.1:4199\/"[^>]*>http:\/\/127\.0\.0\.1:4199\/<\/a>(?! \(default\))/.test(html), 'hint link uses the generating serve port, unlabeled as default');
    assert.ok(/then open ' \+ "http:\/\/127\.0\.0\.1:4199\/"/.test(html), 'guard explain text uses the generating serve port');
    assert.ok(!/href="http:\/\/127\.0\.0\.1:4173\//.test(html), 'no stale default-port link when a serve port is stamped');
});

check('button: honest about needing the local server', () => {
    const html = render();
    const btn = html.slice(html.indexOf('id="refresh-btn"'), html.indexOf('id="refresh-btn"') + 400);
    assert.ok(/--serve/.test(btn) || /--serve/.test(html), 'documents --serve requirement');
});

// ── live HTTP: CORS / Private-Network-Access headers ─────────────
// Regression: a file:// chart polling http://127.0.0.1:<port>/__version was
// blocked in Chrome/Firefox ("CORS request failed, status null") because the
// preflight response lacked Access-Control-Allow-Private-Network and error
// responses carried no ACAO at all.
async function checkHttp(name: string, fn: () => Promise<void>) {
    try {
        await fn();
        passed++;
    } catch (err: any) {
        failed++;
        console.error(`  FAIL: ${name}`);
        console.error(`    ${err && err.message ? err.message : err}`);
    }
}

async function httpChecks() {
    const http = require('http');
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-tv-serve-'));
    const chartFile = path.join(dir, 'chart.html');
    fs.writeFileSync(chartFile, '<html>chart-body</html>', 'utf8');
    const ctx = {
        chartFile,
        scheduleRefresh: async () => undefined,
        getGeneration: () => 7,
        getNextRefreshAtMs: () => null,
    };
    const server = http.createServer((req: any, res: any) => { void handleRequest(req, res, ctx); });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const request = (method: string, pathname: string, headers: Record<string, string> = {}) => new Promise<any>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: pathname, method, headers }, (res: any) => {
            let body = '';
            res.setEncoding('utf8');
            res.on('data', (chunk: string) => { body += chunk; });
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        });
        req.on('error', reject);
        req.end();
    });
    try {
        await checkHttp('http: file:// origin poll gets ACAO * + PNA allow on /__version', async () => {
            const res = await request('GET', '/__version', { Origin: 'null' });
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.headers['access-control-allow-origin'], '*', 'null origin answered with *');
            assert.strictEqual(res.headers['access-control-allow-private-network'], 'true', 'PNA allow header present');
            assert.strictEqual(JSON.parse(res.body).generation, 7);
        });

        await checkHttp('http: Private-Network preflight answered 204 with ACAPN true', async () => {
            const res = await request('OPTIONS', '/__version', {
                Origin: 'null',
                'Access-Control-Request-Method': 'GET',
                'Access-Control-Request-Private-Network': 'true',
            });
            assert.strictEqual(res.status, 204);
            assert.strictEqual(res.headers['access-control-allow-origin'], '*');
            assert.strictEqual(res.headers['access-control-allow-private-network'], 'true',
                'preflight must allow the private-network request or the browser blocks the poll');
            assert.ok(String(res.headers['access-control-allow-methods']).includes('POST'));
        });

        await checkHttp('http: loopback page origin is echoed, cross-site origin gets no ACAO', async () => {
            const okRes = await request('GET', '/__version', { Origin: 'http://127.0.0.1:4173' });
            assert.strictEqual(okRes.status, 200);
            assert.strictEqual(okRes.headers['access-control-allow-origin'], 'http://127.0.0.1:4173');
            const evil = await request('GET', '/__version', { Origin: 'https://evil.example' });
            assert.strictEqual(evil.status, 403);
            assert.strictEqual(evil.headers['access-control-allow-origin'], undefined, 'no ACAO grant for cross-site origins');
        });

        await checkHttp('http: forbidden-host error stays readable (ACAO present, not CORS-masked)', async () => {
            const res = await request('GET', '/__version', { Origin: 'null', Host: 'evil.example:9999' });
            assert.strictEqual(res.status, 403);
            assert.strictEqual(res.headers['access-control-allow-origin'], '*',
                'allowed-origin error responses carry ACAO so the page sees 403 instead of a CORS failure');
        });
    } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

httpChecks().then(() => {
    console.log(`\ntv refresh tests: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
}, (err) => {
    console.error(err);
    process.exit(1);
});
