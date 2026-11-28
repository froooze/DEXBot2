'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { MARKET_ADAPTER } = require('../modules/constants');

console.log('Running benchmark EMA alpha normalization tests');

const tmpDir = fs.mkdtempSync(path.join('/tmp/opencode', 'dexbot-bench-alpha-'));
try {
    function makeChart(name: string, alpha: number) {
        const prices: number[] = [];
        const ama: number[] = [];
        for (let i = 0; i < 130; i++) {
            const v = 100 * Math.pow(1.0005, i);
            prices.push(v);
            ama.push(v);
        }
        const payload = { prices, ama3Prices: ama, lookbackBars: 8, amaSlopeEmaAlpha: alpha };
        const file = path.join(tmpDir, `${name}.html`);
        fs.writeFileSync(file,
            `<html><body><script id="payload" type="application/json">${JSON.stringify(payload)}</script></body></html>`);
        return file;
    }

    const highChart = makeChart('high-alpha', 5);
    const lowChart = makeChart('low-alpha', 0.01);
    const outPath = path.join(tmpDir, 'results.json');
    const stdout = execFileSync(process.execPath, [
        path.resolve('dist/analysis/trend_detection/benchmark_ama_slope_smoothing.js'),
        '--chart', highChart,
        '--chart', lowChart,
        '--out', outPath,
    ], { encoding: 'utf8', timeout: 120000 });

    assert.ok(stdout.includes('current EMA a=1'),
        'the console report must show the applied (clamped) alpha, not the raw payload value');
    const results = JSON.parse(fs.readFileSync(outPath, 'utf8'));
    const high = results.gridResets['high-alpha'];
    const low = results.gridResets['low-alpha'];
    assert.strictEqual(high[0].emaAlpha, MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA_MAX,
        'an out-of-range high alpha must be reported as the normalizer maximum');
    assert.strictEqual(low[0].emaAlpha, MARKET_ADAPTER.DYNAMIC_WEIGHT_AMA_SLOPE_EMA_ALPHA_MIN,
        'an out-of-range low alpha must be reported as the normalizer minimum');
} finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
}

console.log('benchmark EMA alpha normalization tests passed');
