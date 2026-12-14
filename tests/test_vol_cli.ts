const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { getErrorMessage } = require('../modules/utils/errors');

console.log('Running vol cli tests');

// `dexbot vol` (scripts/vol.ts) is a thin entry over the shared chart pipeline
// (scripts/chart_command.ts, run('vol')): only the renderer differs from tv/dw.
// These tests cover the vol-specific command labeling (usage/errors/logs), the
// shared month/source flags, and offline entry-point behavior (help / missing
// target / bad flag must not touch the network).

const { parseArgs } = require('../scripts/chart_command');
require('../scripts/vol'); // entry must load WITHOUT auto-invoking the pipeline

const VOL_SCRIPT = path.join(__dirname, '..', 'scripts', 'vol.js');
const DEXBOT_ENTRY = path.join(__dirname, '..', 'dexbot.js');
const VOL_ANALYZER = path.join(__dirname, '..', 'analysis', 'analyze_volatility.js');

function testParseArgsLabelsVol() {
    assert.throws(() => parseArgs(['--bogus'], 'vol'), /Usage: dexbot vol /);
    assert.throws(() => parseArgs(['A/B', 'extra'], 'vol'), /Only one target is supported\. Usage: dexbot vol /);
    // Flags parse identically to tv/dw — only the usage text differs.
    const parsed = parseArgs(['BTS/HONEST.USD', '--feed', '--month', '2', '--chart', 'out.html'], 'vol');
    assert.strictEqual(parsed.target, 'BTS/HONEST.USD');
    assert.strictEqual(parsed.source, 'feed');
    assert.strictEqual(parsed.months, 2);
    assert.strictEqual(parsed.chart, 'out.html');
    // Default command stays tv for callers that omit it (legacy test usage).
    assert.throws(() => parseArgs(['--bogus']), /Usage: dexbot tv /);
}

function testMonthFlagCanonicalWithAlias() {
    assert.strictEqual(parseArgs(['A/B', '--month', '2'], 'vol').months, 2);
    assert.strictEqual(parseArgs(['A/B', '--months', '4'], 'vol').months, 4);
    assert.strictEqual(parseArgs(['A/B', '--month=6'], 'vol').months, 6);
    assert.strictEqual(parseArgs(['A/B', '--months=5'], 'vol').months, 5);
    assert.strictEqual(parseArgs(['A/B'], 'vol').months, 3);
    assert.throws(() => parseArgs(['A/B', '--months', '0'], 'vol'), /--month: invalid value/);
    assert.throws(() => parseArgs(['A/B', '--months=abc'], 'vol'), /--month: invalid value/);
    assert.throws(() => parseArgs(['A/B', '--month=-1'], 'vol'), /--month: invalid value/);
}

function testVolComputeOrientation() {
    // The live adapter computes AMA + ATR in bot units (weightVariance =
    // atr/amaPrice). When a bot is attached to pool-orientation candles the
    // vol chart must compute there too: the payload carries the compute AMA
    // and the inverted ATR candle rows, and the in-page recomputation must
    // source from them (ama3Prices/candles stay display-only).
    const { generateHTML } = require('../analysis/trend_detection/volatility_chart_generator');
    const rows = [];
    const displayCandles = [];
    const atrCandles = [];
    for (let i = 0; i < 12; i++) {
        const display = 0.001 - i * 0.00005;
        rows.push({
            timestamp: 1700000000000 + i * 3600000,
            price: display,
            ama3Price: display,
            amaComputePrice: 1 / display,
            atr: 2,
            weightVariance: 0.01,
        });
        displayCandles.push([1700000000000 + i * 3600000, display, display * 1.01, display * 0.99, display, 100]);
        atrCandles.push([1700000000000 + i * 3600000, 1 / display, 1 / (display * 0.99), 1 / (display * 1.01), 1 / display, 100]);
    }
    const html = generateHTML({
        allResults: rows,
        candles: displayCandles,
        amaComputeMode: 'inverse',
        atrCandles,
    }, 'Orientation Test');
    const payload = JSON.parse(html.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)[1]);
    assert.strictEqual(payload.amaComputeMode, 'inverse');
    assert.deepStrictEqual(
        payload.amaComputePrices.slice(0, rows.length),
        rows.map((r: { amaComputePrice: number }) => r.amaComputePrice),
        'payload carries the compute-orientation AMA series',
    );
    assert.deepStrictEqual(payload.atrCandles, atrCandles, 'payload carries the compute-orientation ATR rows');
    assert.deepStrictEqual(payload.candles, displayCandles, 'display candles stay in payload orientation');
    assert.match(html, /data\.amaComputePrices \|\| data\.ama3Prices/, 'in-page variance source prefers the compute AMA');
    assert.match(html, /data\.atrCandles/, 'in-page ATR recompute prefers the compute candle rows');

    const normalHtml = generateHTML({ allResults: rows, candles: displayCandles }, 'Orientation Test');
    const normalPayload = JSON.parse(normalHtml.match(/<script id="payload" type="application\/json">([\s\S]*?)<\/script>/)[1]);
    assert.strictEqual(normalPayload.amaComputeMode, 'normal');
    assert.strictEqual(normalPayload.amaComputePrices, null, 'normal mode embeds no duplicate compute series');
    assert.strictEqual(normalPayload.atrCandles, null, 'normal mode embeds no duplicate ATR rows');
}

function testRunIsSharedPipeline() {
    const chartCommand = require('../scripts/chart_command');
    assert.strictEqual(typeof chartCommand.run, 'function', 'scripts/chart_command exports the shared run() pipeline');
}

function testVolRendersThroughVolatilityAnalyzer() {
    // Guard the registry row that points `vol` at the volatility renderer.
    const chartSource = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'chart_command.js'), 'utf8');
    assert.match(chartSource, /analyzerRel:\s*\['analyze_volatility\.js'\]/);
    assert.match(chartSource, /titleLabel:\s*'Volatility'/);
    // Quiet output is centralized: the saved-chart line carries the vol tag
    // and there is no tv-only quiet gate left.
    assert.match(chartSource, /cliTag:\s*CLI_TAGS\.volatility/);
    assert.doesNotMatch(chartSource, /quiet[^;]*cmd\s*===\s*'tv'/);
}

// Offline child probes: help, missing target, unknown flag, CLI registration
// and the --title handoff are independent, so run them concurrently instead of
// paying node startup + module load once per probe.
function node(scriptPath: string, argv: string[]) {
    return new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [scriptPath, ...argv], { stdio: ['ignore', 'pipe', 'pipe'] });
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`${path.basename(scriptPath)} timed out`)); }, 30000);
        child.stdout.on('data', (d) => { stdout += String(d); });
        child.stderr.on('data', (d) => { stderr += String(d); });
        child.on('error', (err) => { clearTimeout(timer); reject(err); });
        child.on('close', (status) => {
            clearTimeout(timer);
            resolve({ status, stdout, stderr });
        });
    });
}

function script(argv: string[]) {
    return node(VOL_SCRIPT, argv);
}

async function testHelpPrintsVolUsageOffline() {
    const res = await script(['--help']);
    assert.strictEqual(res.status, 0, `--help should exit 0, got ${res.status}: ${res.stderr}`);
    assert.match(res.stdout, /Usage: dexbot vol /);
    assert.match(res.stdout, /--month N/);
    assert.match(res.stdout, /ATR-driven symmetric weight shift/);
}

async function testNoTargetPrintsUsageAndFails() {
    const res = await script([]);
    assert.strictEqual(res.status, 1, 'missing target should exit 1');
    assert.match(res.stdout, /Usage: dexbot vol /);
}

async function testUnknownFlagFailsWithVolUsage() {
    const res = await script(['--bogus']);
    assert.strictEqual(res.status, 1, 'unknown flag should exit 1');
    assert.match(res.stderr, /\[vol\] Error: Unknown flag "--bogus"\. Usage: dexbot vol /);
}

async function testMainCliRegistersVol() {
    // The script-level probes above never load dexbot.ts. These two exercise
    // its five registration points: command allowlist + help row, and the
    // help-owning check + SCRIPT_COMMANDS + switch dispatch through to vol.
    const help = await node(DEXBOT_ENTRY, ['--help']);
    assert.strictEqual(help.status, 0, `dexbot --help should exit 0, got ${help.status}: ${help.stderr}`);
    assert.match(help.stdout, /vol <target>\s+ATR volatility research chart/);

    const forwarded = await node(DEXBOT_ENTRY, ['vol', '--help']);
    assert.strictEqual(forwarded.status, 0, `dexbot vol --help should exit 0, got ${forwarded.status}: ${forwarded.stderr}`);
    assert.match(forwarded.stdout, /Usage: dexbot vol /);
}

async function testAnalyzerHonorsPipelineTitle() {
    // The shared pipeline always forwards --title. A source grep cannot prove
    // the analyzer uses it, so render a tiny synthetic series and check the
    // generated HTML end to end (no chain access).
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-vol-cli-'));
    try {
        const candles: number[][] = [];
        for (let i = 0; i < 40; i++) {
            const base = 100 + i * 0.2;
            candles.push([1700000000000 + i * 3600000, base, base + 1, base - 1, base + 0.5, 100]);
        }
        const input = path.join(dir, 'candles.json');
        const chart = path.join(dir, 'chart.html');
        fs.writeFileSync(input, JSON.stringify({ meta: { intervalSeconds: 3600 }, candles }));

        const res = await node(VOL_ANALYZER, ['--file', input, '--chart', chart, '--title', 'Smoke Test Title', '--quiet']);
        assert.strictEqual(res.status, 0, `analyzer should exit 0, got ${res.status}: ${res.stderr}`);
        assert.strictEqual(res.stdout.trim(), '', `--quiet must suppress analyzer output, got: ${res.stdout}`);
        assert.match(fs.readFileSync(chart, 'utf8'), /<title>Smoke Test Title<\/title>/);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

async function run() {
    testParseArgsLabelsVol();
    testMonthFlagCanonicalWithAlias();
    testVolComputeOrientation();
    testRunIsSharedPipeline();
    testVolRendersThroughVolatilityAnalyzer();
    await Promise.all([
        testHelpPrintsVolUsageOffline(),
        testNoTargetPrintsUsageAndFails(),
        testUnknownFlagFailsWithVolUsage(),
        testMainCliRegistersVol(),
        testAnalyzerHonorsPipelineTitle(),
    ]);
}

run()
    .then(() => {
        console.log('vol cli tests passed');
    })
    .catch((err) => {
        console.error(getErrorMessage(err));
        process.exit(1);
    });
