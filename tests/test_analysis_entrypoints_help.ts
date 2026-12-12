const assert = require('assert');
const { spawnSync } = require('child_process');
const path = require('path');

console.log('Running analysis entrypoint --help smoke tests');

// Every wired analysis entrypoint must answer --help with exit 0 and a usage
// banner, without touching the network or candle sources. This guards the
// manual-only research tools against silent import/CLI rot: if an entrypoint
// breaks, this test fails instead of the tool dying undiscovered.
const entries = [
    'analysis/analyze_kalman.js',
    'analysis/analyze_trade_heatmap.js',
    'analysis/analyze_regime_windows.js',
    'analysis/analyze_risk_profile.js',
    'analysis/compare_cex_dex_cross.js',
    'analysis/ama_fitting/calibrate_convergence_er.js',
    'analysis/bot_fitting/backtest_lookback_drawdown.js',
    'analysis/trend_detection/backtest_ama_slope_huber.js',
    'analysis/bot_usage/discover_bot_accounts.js',
];

for (const entry of entries) {
    const script = path.join(process.cwd(), 'dist', entry);
    const r = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', timeout: 60000 });
    assert.strictEqual(
        r.status, 0,
        `${entry} --help must exit 0 (got ${r.status}, signal ${r.signal}): ${(r.stderr || '').slice(0, 500)}`,
    );
    const out = `${r.stdout || ''}\n${r.stderr || ''}`;
    assert.ok(/usage:/i.test(out), `${entry} --help must print a usage banner, got: ${out.slice(0, 300)}`);
}

console.log('Analysis entrypoint --help smoke tests passed');
