'use strict';
/**
 * Pool/pair charts must be able to show a bot's open-orders/grid overlay:
 * `dexbot tv <pool>` alone renders no Orders button (no bot key), so the
 * chart pipeline auto-attaches the bot trading the resolved pair — the
 * largest-funded one when several do (there is deliberately no forcing
 * flag; chart a bot directly for a specific bot). These tests pin the
 * pair matching and the deployed-funds ranking behind that.
 */
const assert = require('assert');

console.log('Running tv bot-overlay target tests');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { parseArgs } = require('../scripts/chart_command');
const { matchBotsByPairIn, botDeployedFundsInChartB, pickLargestFundedBot } = require('../scripts/chart_targets');

// ── No forcing flag: --bot is not a chart-command option ──
assert.throws(() => parseArgs(['133', '--bot', 'some-bot'], 'tv'), /Unknown flag "--bot"/);
assert.throws(() => parseArgs(['133', '--bot=some-bot'], 'tv'), /Unknown flag "--bot=some-bot"/);
{
    const parsed = parseArgs(['some-bot', '--month', '6'], 'tv');
    assert.strictEqual(parsed.target, 'some-bot');
    assert.strictEqual(parsed.months, 6);
}

// ── Pair matching in either orientation (reversed flagged) ──
const entries = [
    { name: 'BOT-ALPHA', assetA: 'TOKENA', assetB: 'TOKENB' },
    { name: 'BOT-BETA', assetA: 'TOKENA', assetB: 'TOKENB' },
    { name: 'BOT-REV', assetA: 'TOKENB', assetB: 'TOKENA' },
    { name: 'BOT-OTHER', assetA: 'OTHER', assetB: 'TOKENB' },
    { name: 'BOT-IDLE', assetA: 'TOKENA', assetB: 'TOKENB', active: false },
    { assetA: 'TOKENA', assetB: 'TOKENB' },
];
{
    const hits = matchBotsByPairIn(entries, 'TOKENA', 'TOKENB');
    // Two named bots + the unnamed fallback bot (pair+index key), all
    // same-orientation, plus BOT-REV reversed; the other-pair and the
    // inactive bots are excluded (an inactive bot's grid file is stale).
    assert.deepStrictEqual(hits.map((h: { botKey: string }) => h.botKey), ['bot-alpha', 'bot-beta', 'bot-rev', hits[3].botKey]);
    assert.ok(hits[3].botKey.startsWith('tokena-tokenb-'));
    assert.deepStrictEqual(hits.map((h: { reversed?: boolean }) => h.reversed), [false, false, true, false]);
}
{
    // Case-insensitive on both the query and the entries.
    const hits = matchBotsByPairIn(entries, 'tokena', 'tokenb');
    assert.strictEqual(hits.length, 4);
}
{
    // Pool-ordered chart pair (TOKENB/TOKENA): the same-orientation BOT-REV
    // bot plus the three reversed bots, each flagged for price inversion.
    const hits = matchBotsByPairIn(entries, 'TOKENB', 'TOKENA');
    assert.deepStrictEqual(hits.map((h: { botKey: string }) => h.botKey).slice(0, 3), ['bot-alpha', 'bot-beta', 'bot-rev']);
    assert.strictEqual(hits[0].reversed, true);
    assert.strictEqual(hits[2].reversed, false);
    assert.strictEqual(hits.length, 4);
}
{
    assert.deepStrictEqual(matchBotsByPairIn(entries, 'OTHER', 'TOKENA'), []);
    assert.deepStrictEqual(matchBotsByPairIn(null, 'A', 'B'), []);
    assert.deepStrictEqual(matchBotsByPairIn(entries, '', 'TOKENB'), []);
}

// ── Deployed-funds metric + largest-funded default ──
{
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dexbot-tv-overlay-'));
    try {
        const writeGrid = (key: string, grid: unknown[]) => fs.writeFileSync(path.join(dir, `${key}.json`), JSON.stringify({ grid }));
        // Same orientation: buys already in assetB (size), sells size*price.
        // 100 (buy) + 2*50 (sell) = 200; virtual/spread slots excluded.
        writeGrid('same-bot', [
            { type: 'buy', state: 'active', price: 50, size: 100 },
            { type: 'sell', state: 'partial', price: 50, size: 2 },
            { type: 'buy', state: 'virtual', price: 50, size: 9999 },
            { type: 'spread', state: 'active', price: 50, size: 9999 },
        ]);
        // Reversed: chart assetB is the bot's assetA, so buys contribute
        // size/price (100/50=2) and sells contribute size (2) = 4.
        writeGrid('rev-bot', [
            { type: 'buy', state: 'active', price: 50, size: 100 },
            { type: 'sell', state: 'active', price: 50, size: 2 },
        ]);
        writeGrid('empty-bot', [] as unknown[]);
        assert.strictEqual(botDeployedFundsInChartB('same-bot', false, dir), 200);
        assert.strictEqual(botDeployedFundsInChartB('rev-bot', true, dir), 4);
        assert.strictEqual(botDeployedFundsInChartB('empty-bot', false, dir), null);
        assert.strictEqual(botDeployedFundsInChartB('missing-bot', false, dir), null);

        const mk = (botKey: string, buyPct: string, sellPct: string) => ({
            botKey,
            meta: { name: botKey, botFunds: { buy: buyPct, sell: sellPct } },
            reversed: false,
        });
        const candidates = [mk('small', '100%', '100%'), mk('big', '10%', '10%'), mk('mid', '50%', '50%')];
        // Largest deployed wins even with the smallest configured percentages.
        assert.strictEqual(pickLargestFundedBot(candidates, { small: 10, big: 500, mid: 100 })?.botKey, 'big');
        // Deployed tie breaks on configured botFunds percentages.
        assert.strictEqual(pickLargestFundedBot(candidates, { small: 100, big: 100, mid: 100 })?.botKey, 'small');
        // Unrankable candidates (no live grid) never win; none rankable -> null.
        assert.strictEqual(pickLargestFundedBot(candidates, { small: null, big: 5, mid: null })?.botKey, 'big');
        assert.strictEqual(pickLargestFundedBot(candidates, { small: null, big: null, mid: null }), null);
        assert.strictEqual(pickLargestFundedBot([], {}), null);
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

console.log('test_tv_bot_overlay: all checks passed');
