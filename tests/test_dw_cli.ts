const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { getErrorMessage } = require('../modules/utils/errors');

console.log('Running dw cli tests');

// `dexbot dw` (scripts/dw.ts) is a thin entry over the shared chart pipeline
// (scripts/chart_command.ts, run('dw')): only the renderer differs. These
// tests cover the dw-specific command labeling (usage/errors/logs) and the
// offline entry-point behavior (help / missing target / bad flag must not
// touch the network).

const { parseArgs } = require('../scripts/chart_command');
require('../scripts/dw'); // entry must load WITHOUT auto-invoking the pipeline

const DW_SCRIPT = path.join(__dirname, '..', 'scripts', 'dw.js');
const DW_ANALYZER = path.join(__dirname, '..', 'analysis', 'analyze_dynamic_weight.js');

function testParseArgsLabelsDw() {
    assert.throws(() => parseArgs(['--bogus'], 'dw'), /Usage: dexbot dw /);
    assert.throws(() => parseArgs(['A/B', 'extra'], 'dw'), /Only one target is supported\. Usage: dexbot dw /);
    // Flags parse identically to tv — only the usage text differs.
    const parsed = parseArgs(['BTS/HONEST.USD', '--feed', '--month', '2', '--chart', 'out.html'], 'dw');
    assert.strictEqual(parsed.target, 'BTS/HONEST.USD');
    assert.strictEqual(parsed.source, 'feed');
    assert.strictEqual(parsed.months, 2);
    assert.strictEqual(parsed.chart, 'out.html');
    // Default command stays tv for callers that omit it (legacy test usage).
    assert.throws(() => parseArgs(['--bogus']), /Usage: dexbot tv /);
}

function testMonthFlagCanonicalWithAlias() {
    // `--month` is canonical, `--months` is a pure alias — both spellings and
    // both forms (space / `=`) parse to the same value.
    assert.strictEqual(parseArgs(['A/B', '--month', '2']).months, 2);
    assert.strictEqual(parseArgs(['A/B', '--months', '4']).months, 4);
    assert.strictEqual(parseArgs(['A/B', '--month=6']).months, 6);
    assert.strictEqual(parseArgs(['A/B', '--months=5']).months, 5);
    // No flag → the --month default (3 months).
    assert.strictEqual(parseArgs(['A/B']).months, 3);
    // Invalid values always report the canonical `--month` label.
    assert.throws(() => parseArgs(['A/B', '--months', '0']), /--month: invalid value/);
    assert.throws(() => parseArgs(['A/B', '--months=abc']), /--month: invalid value/);
    assert.throws(() => parseArgs(['A/B', '--month=-1']), /--month: invalid value/);
}

function testAmaComputeOrientation() {
    // The live adapter runs AMA/Kalman on the bot's own pair orientation.
    // When a bot is attached to candles in the opposite (pool) orientation,
    // the DW analyzer must compute there (inverse) and reciprocate the AMA
    // back for display; AMA on 1/price bends differently than on price, so
    // pool-orientation computation lagged the live AMA badly.
    const { resolveAmaComputeMode } = require('../analysis/bot_key_utils');
    const chartMeta = { assetA: { symbol: 'TOKENA' }, assetB: { symbol: 'TOKENB' } };
    assert.strictEqual(
        resolveAmaComputeMode({ assetA: 'TOKENB', assetB: 'TOKENA' }, chartMeta),
        'inverse',
        'reversed bot orientation computes inverse',
    );
    assert.strictEqual(
        resolveAmaComputeMode({ assetA: 'TOKENA', assetB: 'TOKENB' }, chartMeta),
        'normal',
        'same bot orientation computes normal',
    );
    assert.strictEqual(
        resolveAmaComputeMode({ assetA: 'TOKENB', assetB: 'TOKENA' }, { assetA: 'TOKENA', assetB: 'TOKENB' }),
        'inverse',
        'bare-string asset meta also detects the reversed orientation',
    );
    assert.strictEqual(resolveAmaComputeMode(null, chartMeta), 'normal', 'no bot: payload orientation');
    assert.strictEqual(
        resolveAmaComputeMode({ assetA: 'TOKENB', assetB: 'TOKENA' }, null),
        'normal',
        'no chart meta: payload orientation',
    );

    // Generator payload: inverse mode embeds the compute-orientation AMA
    // beside the display series, and the in-page slope/weight recomputation
    // must source from the compute series (ama3Prices is display-only then).
    const { generateHTML } = require('../analysis/trend_detection/dynamic_weight_chart_generator');
    const rows = [];
    for (let i = 0; i < 12; i++) {
        const display = 0.001 - i * 0.00005;
        rows.push({
            timestamp: 1700000000000 + i * 3600000,
            price: display,
            ama3Price: display,
            amaComputePrice: 1 / display,
        });
    }
    const html = generateHTML({
        allResults: rows,
        amaConfig: { erPeriod: 781, fastPeriod: 5.2, slowPeriod: 71.5 },
        amaComputeMode: 'inverse',
    }, 'Orientation Test');
    const payload = JSON.parse(html.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)[1]);
    assert.strictEqual(payload.amaComputeMode, 'inverse');
    assert.deepStrictEqual(
        payload.amaComputePrices.slice(0, rows.length),
        rows.map((r: { amaComputePrice: number }) => r.amaComputePrice),
        'payload carries the compute-orientation AMA series',
    );
    assert.deepStrictEqual(
        payload.ama3Prices.slice(0, rows.length),
        rows.map((r: { ama3Price: number }) => r.ama3Price),
        'display AMA series stays in payload price units',
    );
    assert.match(html, /data\.amaComputePrices \|\| data\.ama3Prices/, 'in-page slope source prefers the compute series');

    // Seed SMA line in inverse mode is the reciprocated compute-orientation
    // SMA (mean of 1/price over the ER window), not the display-price SMA.
    const expectedSeed = 1 / (rows.reduce((s: number, r: { price: number }) => s + 1 / r.price, 0) / rows.length);
    assert.ok(
        Math.abs(payload.amaSeedSmaLine[0] - expectedSeed) / expectedSeed < 1e-12,
        'inverse seed SMA reciprocates the compute-orientation SMA',
    );

    // Inverse mode without compute rows must not embed an all-null compute
    // series (truthy in-page, would blank the slope recomputation).
    const bareRows = rows.map((r: { timestamp: number; price: number; ama3Price: number }) => ({
        timestamp: r.timestamp, price: r.price, ama3Price: r.ama3Price,
    }));
    const bareHtml = generateHTML({
        allResults: bareRows,
        amaConfig: { erPeriod: 781, fastPeriod: 5.2, slowPeriod: 71.5 },
        amaComputeMode: 'inverse',
    }, 'Orientation Test');
    const barePayload = JSON.parse(bareHtml.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)[1]);
    assert.strictEqual(barePayload.amaComputePrices, null, 'inverse mode without compute rows embeds no compute series');

    const normalHtml = generateHTML({ allResults: rows, amaConfig: { erPeriod: 781, fastPeriod: 5.2, slowPeriod: 71.5 } }, 'Orientation Test');
    const normalPayload = JSON.parse(normalHtml.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)[1]);
    assert.strictEqual(normalPayload.amaComputeMode, 'normal');
    assert.strictEqual(normalPayload.amaComputePrices, null, 'normal mode embeds no duplicate compute series');
}

function testPoolPairBotAttachIncludesDw() {
    // Pool/pair dw charts auto-attach the largest-funded bot trading the
    // pair (like tv) so the DW AMA preset + compute orientation are the
    // bot's, not the AMA3-on-pool-orientation fallback. vol attaches too.
    const chartSource = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'chart_command.js'), 'utf8');
    assert.match(chartSource, /cmd === 'tv' \|\| cmd === 'dw' \|\| cmd === 'vol'/, 'pool/pair bot attach covers tv/dw/vol');
}

function testRunIsSharedPipeline() {
    const chartCommand = require('../scripts/chart_command');
    assert.strictEqual(typeof chartCommand.run, 'function', 'scripts/chart_command exports the shared run() pipeline');
}

function testPipelineRunsQuietForAllChartCommands() {
    // The reduced (quiet) terminal output is centralized in the shared
    // pipeline: every chart command — tv, dw and vol — fetches with
    // quiet+shortWindows and renders through a `--quiet` analyzer, then
    // prints the single saved-chart line with its own renderer tag. There
    // must be no tv-only gate left.
    const chartSource = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'chart_command.js'), 'utf8');
    assert.doesNotMatch(chartSource, /quiet[^;]*cmd\s*===\s*'tv'/, 'quiet mode must not be gated on tv');
    assert.match(chartSource, /cliTag:\s*CLI_TAGS\.tradingView/);
    assert.match(chartSource, /cliTag:\s*CLI_TAGS\.dynamicWeight/);
    assert.match(chartSource, /cliTag:\s*CLI_TAGS\.volatility/);
    assert.match(chartSource, /analyzerArgs\.push\('--quiet'\)/, 'every renderer is invoked quiet');
    assert.doesNotMatch(chartSource, /if \(quiet\) analyzerArgs\.push/, '--quiet must be unconditional');
    // Paired at each fetch site: counting the two flags separately would
    // not catch a fetcher that kept one and dropped the other.
    const pairedFetchOpts = chartSource.match(/quiet:\s*true,\s*\n\s*shortWindows:\s*true/g) || [];
    assert.ok(pairedFetchOpts.length >= 4, 'feed/pool/book/cross fetches all run quiet+shortWindows');
}

// The three CLI invocations below are offline and independent (help, missing
// target, unknown flag), so run them concurrently instead of paying node
// startup + module load three times in series.
function script(argv, scriptPath = DW_SCRIPT) {
    return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [scriptPath, ...argv], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('dw.js timed out')); }, 30000);
        child.stdout.on('data', (d) => { stdout += String(d); });
        child.stderr.on('data', (d) => { stderr += String(d); });
        child.on('error', (err) => { clearTimeout(timer); reject(err); });
        child.on('close', (status) => {
            clearTimeout(timer);
            resolve({ status, stdout, stderr });
        });
    });
}

async function testHelpPrintsDwUsageOffline() {
    const res = await script(['--help']);
    assert.strictEqual(res.status, 0, `--help should exit 0, got ${res.status}: ${res.stderr}`);
    assert.match(res.stdout, /Usage: dexbot dw /);
    assert.match(res.stdout, /--month N/);
}

async function testNoTargetPrintsUsageAndFails() {
    const res = await script([]);
    assert.strictEqual(res.status, 1, 'missing target should exit 1');
    assert.match(res.stdout, /Usage: dexbot dw /);
}

async function testDwAnalyzerHonorsQuiet() {
    // The pipeline invokes the dw analyzer with `--quiet`; pin that the
    // analyzer itself honors it (silent stdout, chart still written) and
    // that a direct run without the flag keeps its progress lines.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-dw-cli-'));
    try {
        const candles: number[][] = [];
        for (let i = 0; i < 40; i++) {
            const base = 100 + i * 0.2;
            candles.push([1700000000000 + i * 3600000, base, base + 1, base - 1, base + 0.5, 100]);
        }
        const input = path.join(dir, 'candles.json');
        const chart = path.join(dir, 'chart.html');
        fs.writeFileSync(input, JSON.stringify({ meta: { intervalSeconds: 3600 }, candles }));

        const quietRun = await script(['--file', input, '--chart', chart, '--title', 'Smoke Test Title', '--quiet'], DW_ANALYZER);
        assert.strictEqual(quietRun.status, 0, `analyzer --quiet should exit 0, got ${quietRun.stderr}`);
        assert.strictEqual(quietRun.stdout.trim(), '', `--quiet must suppress analyzer output, got: ${quietRun.stdout}`);
        assert.ok(fs.existsSync(chart), '--quiet still writes the chart');

        const verboseRun = await script(['--file', input, '--chart', chart, '--title', 'Smoke Test Title'], DW_ANALYZER);
        assert.strictEqual(verboseRun.status, 0, `analyzer should exit 0, got ${verboseRun.stderr}`);
        assert.match(verboseRun.stdout, /\[DynamicWeight\] Loading candles/);
        assert.match(verboseRun.stdout, /\[DynamicWeight\] ✓ Chart saved/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function testUnknownFlagFailsWithDwUsage() {
    const res = await script(['--bogus']);
    assert.strictEqual(res.status, 1, 'unknown flag should exit 1');
    assert.match(res.stderr, /\[dw\] Error: Unknown flag "--bogus"\. Usage: dexbot dw /);
}

async function run() {
    testParseArgsLabelsDw();
    testMonthFlagCanonicalWithAlias();
    testAmaComputeOrientation();
    testPoolPairBotAttachIncludesDw();
    testRunIsSharedPipeline();
    testPipelineRunsQuietForAllChartCommands();
    await Promise.all([
        testHelpPrintsDwUsageOffline(),
        testNoTargetPrintsUsageAndFails(),
        testUnknownFlagFailsWithDwUsage(),
        testDwAnalyzerHonorsQuiet(),
    ]);
}

run()
    .then(() => {
        console.log('dw cli tests passed');
    })
    .catch((err) => {
        console.error(getErrorMessage(err));
        process.exit(1);
    });
