'use strict';

import fs from 'node:fs';
import path from 'node:path';
import { fillCandleGaps } from '../market_adapter/candle_utils.js';
import { getCandleClose, getCandleTimestamp, loadCandleFile } from './math_utils.js';
import { getErrorMessage } from '../modules/utils/errors.js';

/**
 * Price Source Abstraction
 *
 * Unified interface for fetching market prices from candle files (the
 * market adapter's per-bot candle cache reaches this layer as a JSON
 * source — see resolve_source.ts). Each source returns candles whose
 * entries expose { marketPrice, timestamp } via extractMarketPrice.
 */


interface JsonFileConfig {
    filePath: string;
}

class JsonFileSource {
    filePath: string;
    name: string;

    constructor(config: JsonFileConfig) {
        this.filePath = config.filePath;
        this.name = `json:${path.basename(this.filePath)}`;
        if (!fs.existsSync(this.filePath)) {
            throw new Error(`[JsonFileSource] File not found: ${this.filePath}`);
        }
    }

    async fetchCandles(): Promise<Record<string, unknown>[]> {
        try {
            const { candles, meta } = loadCandleFile(this.filePath);
            if (!Array.isArray(candles) || candles.length === 0) {
                throw new Error('Expected JSON array or object with .candles or .data property');
            }

            const intervalSeconds = Number(meta?.intervalSeconds) || 3600;
            const lookbackHours = Number(meta?.lookbackHours) || 0;

            if (lookbackHours && candles.length > 0) {
                const nowMs = new Date(Number(meta?.fetchedAt) || Date.now()).getTime();
                const startTs = nowMs - (lookbackHours * 3600 * 1000);
                return fillCandleGaps(candles, intervalSeconds, startTs, nowMs) as unknown as Record<string, unknown>[];
            }

            return candles;
        } catch (err) {
            throw new Error(`[JsonFileSource] Failed to read ${this.filePath}: ${getErrorMessage(err)}`);
        }
    }

    extractMarketPrice(candle: unknown): { marketPrice: number; timestamp: number } {
        return { marketPrice: getCandleClose(candle) as number, timestamp: getCandleTimestamp(candle) as number };
    }
}

interface InlineConfig {
    candles: Record<string, unknown>[];
    meta?: Record<string, unknown> | null;
    name?: string;
}

/**
 * In-memory candle series (no backing file). Used when discovery assembles a
 * series across month shards, where there is no single whole-history file to
 * hand JsonFileSource.
 */
class InlineCandleSource {
    candles: Record<string, unknown>[];
    meta: Record<string, unknown> | null;
    name: string;

    constructor(config: InlineConfig) {
        this.candles = config.candles || [];
        this.meta = config.meta || null;
        this.name = `inline:${config.name || 'lp-series'}`;
    }

    async fetchCandles(): Promise<Record<string, unknown>[]> {
        return this.candles;
    }

    extractMarketPrice(candle: unknown): { marketPrice: number; timestamp: number } {
        return { marketPrice: getCandleClose(candle) as number, timestamp: getCandleTimestamp(candle) as number };
    }
}

function createSource(type: string, config: JsonFileConfig | InlineConfig): JsonFileSource | InlineCandleSource {
    switch (type.toLowerCase()) {
        case 'json':
            return new JsonFileSource(config as JsonFileConfig);
        case 'inline':
            return new InlineCandleSource(config as InlineConfig);
        default:
            throw new Error(`[PriceSource] Unknown type: ${type}`);
    }
}

export { createSource }

