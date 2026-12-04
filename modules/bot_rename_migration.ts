/**
 * modules/bot_rename_migration.ts - Seamless persisted-state migration on bot rename.
 *
 * A bot's identity is its sanitized `botKey` (and, for a few artifacts, its raw
 * `name`). The `dexbot bot` editor changes both in `bots.json`; without a
 * migration every persisted file stays under the old key, so the "renamed" bot
 * starts with an empty grid/credit state while the old state is orphaned.
 *
 * This module is the single place that knows which artifacts are keyed by the
 * bot key and which by the raw name. All paths come from `PATHS` / its helpers
 * so relocated profiles and env overrides are honoured. It is called by the
 * editor ONLY after the `bots.json` save succeeded (same rule as the adapter
 * whitelist commit hook), and it is collision-safe: an occupied target is
 * reported and the source is left untouched.
 *
 * Migrated (keyed by sanitized botKey):
 *   orders/<key>.json (+ meta.key/meta.name), <key>.dynamicgrid.json,
 *   <key>.json.<tag>-<ISO-timestamp> backups, credit_runtime/<key>.json
 *   (+ botKey), recalculate.<key>.trigger (+ botName/botKey),
 *   market_adapter_<key>_<interval>.json candle caches,
 *   exports/<key>_trades.csv and exports/<key>_settings.json (+ bot_name),
 *   fund_registry.json bots[<key>] across all accounts,
 *   market_adapter_state.json / market_adapter_centers.json bots[<key>].
 *
 * Migrated (keyed by raw bot name):
 *   logs/<name>.log, -error.log, rotations and compressed rotations,
 *   profiles/ecosystem.config.cjs app entries and <name>.config.cjs symlinks,
 *   market_adapter_settings.json pairs[].botOverrides[<name>],
 *   monolithic-bot.json botName/botNames diagnostics.
 *
 * NOT migrated (no bot-name key): instance locks (account-keyed), keys.json,
 * daemon-policies.json, fee_cache.json, claw state, pair-keyed caches.
 * The adapter whitelist is already migrated by `renameWhitelistEntry()` in the
 * editor's own commit hook and is deliberately not touched here.
 *
 * Shared JSON documents (fund registry, adapter state/centers and bot
 * overrides) are read-modify-written under the same file locks their writers
 * use, so a concurrent process cannot silently undo the key move. The per-bot
 * files (order/credit snapshots, triggers, candle caches, exports, logs, PM2
 * artifacts) are moved without a lock — the editor requires the bot to be
 * stopped first, so no live writer can race them.
 */

import { path } from './path_api.js';
import { getStorage } from './storage/index.js';
import { PATHS, getRecalculateTriggerFile } from './paths.js';
import { isSameBotName } from './utils/sanitize_key.js';
import { getErrorMessage } from './utils/errors.js';
import { acquireFileLockSync, acquirePathLockSync, releaseFileLockSync } from '../market_adapter/utils/file_lock.js';
import type { UnknownRecord } from './types.js';

const storage = getStorage();

type Obj = UnknownRecord;
type Lock = ReturnType<typeof acquirePathLockSync>;

export interface BotRenameIdentity {
  /** Old sanitized key (source of key-keyed state). */
  oldKey: string;
  /** New sanitized key (target of key-keyed state). */
  newKey: string;
  /** Old raw name (source of name-keyed state). */
  oldName: string;
  /** New raw name (target of name-keyed state). */
  newName: string;
  /** Other configured bot names, used to disambiguate `-error` log files. */
  otherBotNames?: string[];
}

export interface BotRenameReport {
  /** Human-readable descriptions of successful moves. */
  moved: string[];
  /** Nothing to do (source absent, or key/name unchanged). */
  skipped: string[];
  /** Refused because the target key/file is occupied or locked — source preserved. */
  conflicts: string[];
  /** I/O or parse failures; source state is unchanged for that item. */
  errors: string[];
}

function emptyReport(): BotRenameReport {
  return { moved: [], skipped: [], conflicts: [], errors: [] };
}

function asObj(value: unknown): Obj | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Obj : null;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface TextSpan {
  /** Index of the opening `[`. */
  start: number;
  /** Index just past the matching `]`. */
  end: number;
}

/**
 * Locate the array literal assigned to `key` in a JS/JSON-ish source text.
 *
 * Used to rewrite `module.exports = { apps: [...] }` without depending on the
 * exact spacing, trailing `;`, surrounding properties or comments pm2.ts emits.
 * Bracket matching is string-aware so a `]` inside a path/string cannot end the
 * scan early. Returns the `[...]` span, or null when the key/array is absent.
 */
function findKeyValueArraySpan(text: string, key: string): TextSpan | null {
  const keyRe = new RegExp(`(^|[^A-Za-z0-9_])${escapeRegExp(key)}\\s*:\\s*`);
  const match = keyRe.exec(text);
  if (!match) return null;
  const open = text.indexOf('[', match.index + match[0].length - 1);
  if (open < 0) return null;
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue; }
    if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0) return { start: open, end: i + 1 };
    }
  }
  return null;
}

function listDir(dir: string): string[] {
  try {
    return storage.exists(dir) ? storage.readdir(dir) : [];
  } catch {
    return [];
  }
}

/** Recursive file listing so names containing `/` are handled (logs, symlinks). */
function listFilesRecursive(dir: string): string[] {
  const out: string[] = [];
  for (const entry of listDir(dir)) {
    const full = path.join(dir, entry);
    let isDir = false;
    try {
      isDir = storage.stat(full).isDirectory();
    } catch {
      continue;
    }
    if (isDir) out.push(...listFilesRecursive(full));
    else out.push(full);
  }
  return out;
}

/** Run a mutation under the same per-file lock the regular writers use. */
function withPathLock<T>(file: string, label: string, report: BotRenameReport, fn: () => T): T | null {
  let lock: Lock;
  try {
    lock = acquirePathLockSync(file, { staleMs: 30_000, timeoutMs: 10_000 });
  } catch (err) {
    report.conflicts.push(`${label}: could not acquire file lock (${getErrorMessage(err)})`);
    return null;
  }
  try {
    return fn();
  } catch (err) {
    report.errors.push(`${label}: ${getErrorMessage(err)}`);
    return null;
  } finally {
    releaseFileLockSync(lock);
  }
}

/** Run a mutation under the market adapter's lifecycle lock. */
function withAdapterLock<T>(label: string, report: BotRenameReport, fn: () => T): T | null {
  let lock: Lock;
  try {
    lock = acquireFileLockSync(PATHS.MARKET_ADAPTER.LOCK_FILE, { staleMs: 60_000 });
  } catch (err) {
    report.conflicts.push(`${label}: adapter lock held (${getErrorMessage(err)})`);
    return null;
  }
  try {
    return fn();
  } catch (err) {
    report.errors.push(`${label}: ${getErrorMessage(err)}`);
    return null;
  } finally {
    releaseFileLockSync(lock);
  }
}

function readJsonFile(file: string, label: string, report: BotRenameReport): Obj | null {
  if (!storage.exists(file)) return null;
  try {
    return storage.readJSON<Obj>(file);
  } catch (err) {
    report.errors.push(`${label}: ${getErrorMessage(err)}`);
    return null;
  }
}

function writeJsonFile(file: string, doc: unknown, label: string, report: BotRenameReport): boolean {
  try {
    storage.writeJSON(file, doc, { fsync: true });
    return true;
  } catch (err) {
    report.errors.push(`${label}: ${getErrorMessage(err)}`);
    return false;
  }
}

/** Refresh embedded identity fields, but only ones that were already present. */
function patchIdentityFields(entry: unknown, id: BotRenameIdentity): void {
  const obj = asObj(entry);
  if (!obj) return;
  if ('botKey' in obj) obj.botKey = id.newKey;
  if ('botName' in obj) obj.botName = id.newName;
  if ('bot_name' in obj) obj.bot_name = id.newName;
  const meta = asObj(obj.meta);
  if (meta) {
    if ('key' in meta) meta.key = id.newKey;
    if ('name' in meta) meta.name = id.newName;
  }
}

/**
 * Move one state file. For JSON files with embedded identity, write the
 * rewritten document to the new path first, then unlink the source, so a
 * failed write can never leave a half-migrated target behind.
 */
function moveFile(
  report: BotRenameReport,
  src: string,
  dst: string,
  label: string,
  rewrite?: (doc: Obj) => Obj,
): void {
  // A case/format-only name change leaves the sanitized key identical — the
  // keyed file is already at its target, so it is a no-op, never a conflict.
  if (src === dst) {
    report.skipped.push(`${label} (same path)`);
    return;
  }
  if (!storage.exists(src)) {
    report.skipped.push(label);
    return;
  }
  if (storage.exists(dst)) {
    // Case-insensitive filesystems resolve a case-only rename to the same
    // file — there is nothing to move and it is not a collision.
    if (src.toLowerCase() === dst.toLowerCase()) {
      try {
        if (storage.realpath(src) === storage.realpath(dst)) {
          report.skipped.push(`${label} (same file, case-only rename)`);
          return;
        }
      } catch { /* distinct files on a case-sensitive filesystem */ }
    }
    report.conflicts.push(`${label}: target already exists`);
    return;
  }
  try {
    storage.ensureDir(path.dirname(dst));
    if (rewrite) {
      // Legacy manual triggers are empty files — move them verbatim rather
      // than trying to parse them as JSON.
      const raw = storage.readFile(src, 'utf8');
      if (!raw.trim()) {
        storage.rename(src, dst);
      } else {
        const doc = asObj(JSON.parse(raw));
        if (!doc) throw new Error('state file is not a JSON object');
        storage.writeJSON(dst, rewrite(doc), { fsync: true });
        try {
          storage.unlink(src);
        } catch (err) {
          // The target is written but the source survives: roll the target back
          // so a retry cannot hit "target already exists" and orphan the source.
          try { storage.unlink(dst); } catch { /* best effort */ }
          throw err;
        }
      }
    } else {
      storage.rename(src, dst);
    }
    report.moved.push(label);
  } catch (err) {
    report.errors.push(`${label}: ${getErrorMessage(err)}`);
  }
}

/** Move one entry of a top-level (or nested) keyed JSON map. */
function moveMapKey(
  report: BotRenameReport,
  file: string,
  holders: string[],
  sourceKey: string,
  targetKey: string,
  label: string,
  patch?: (entry: unknown) => void,
): void {
  if (sourceKey === targetKey) {
    report.skipped.push(`${label} (same key)`);
    return;
  }
  const doc = readJsonFile(file, label, report);
  if (!doc) {
    report.skipped.push(`${label} (no file)`);
    return;
  }
  let current: unknown = doc;
  for (const holder of holders) {
    current = asObj(current)?.[holder];
  }
  const map = asObj(current);
  if (!map) {
    report.skipped.push(`${label} (no keyed map)`);
    return;
  }
  if (!(sourceKey in map)) {
    report.skipped.push(`${label} (no source key)`);
    return;
  }
  if (targetKey in map) {
    report.conflicts.push(`${label}: target key already exists`);
    return;
  }
  const entry = map[sourceKey];
  delete map[sourceKey];
  if (patch) patch(entry);
  map[targetKey] = entry;
  if (writeJsonFile(file, doc, label, report)) report.moved.push(label);
}

function migrateOrderState(report: BotRenameReport, id: BotRenameIdentity): void {
  const dir = PATHS.ORDERS_DIR;
  moveFile(
    report,
    path.join(dir, `${id.oldKey}.json`),
    path.join(dir, `${id.newKey}.json`),
    'order snapshot',
    (doc) => {
      patchIdentityFields(doc, id);
      return doc;
    },
  );
  moveFile(
    report,
    path.join(dir, `${id.oldKey}.dynamicgrid.json`),
    path.join(dir, `${id.newKey}.dynamicgrid.json`),
    'dynamic-grid snapshot',
  );
  // Real forensic backups are <key>.json.<tag>-<ISO-timestamp>. An in-flight
  // atomic-write temp file ends in `.tmp` and must never be treated as one.
  const backupRe = new RegExp(`^${escapeRegExp(id.oldKey)}\\.json\\.[a-z0-9-]+-\\d{4}-\\d{2}-\\d{2}T[0-9-]+Z$`);
  for (const name of listDir(dir)) {
    if (!backupRe.test(name) || name.endsWith('.tmp')) continue;
    moveFile(
      report,
      path.join(dir, name),
      path.join(dir, `${id.newKey}${name.slice(id.oldKey.length)}`),
      `order backup ${name}`,
    );
  }
}

function migrateCreditState(report: BotRenameReport, id: BotRenameIdentity): void {
  moveFile(
    report,
    path.join(PATHS.CREDIT_RUNTIME_DIR, `${id.oldKey}.json`),
    path.join(PATHS.CREDIT_RUNTIME_DIR, `${id.newKey}.json`),
    'credit-runtime state',
    (doc) => {
      patchIdentityFields(doc, id);
      return doc;
    },
  );
}

function migrateResetTrigger(report: BotRenameReport, id: BotRenameIdentity): void {
  moveFile(
    report,
    getRecalculateTriggerFile(id.oldKey),
    getRecalculateTriggerFile(id.newKey),
    'recalculate trigger',
    (doc) => {
      patchIdentityFields(doc, id);
      return doc;
    },
  );
}

function migrateCandleCaches(report: BotRenameReport, id: BotRenameIdentity): void {
  if (id.oldKey === id.newKey) return;
  const re = new RegExp(`^market_adapter_${escapeRegExp(id.oldKey)}_(.+)\\.json$`);
  const dir = PATHS.MARKET_ADAPTER.DATA_DIR;
  for (const name of listDir(dir)) {
    const match = re.exec(name);
    if (!match) continue;
    moveFile(
      report,
      path.join(dir, name),
      path.join(dir, `market_adapter_${id.newKey}_${match[1]}.json`),
      `candle cache ${name}`,
    );
  }
}

function migrateExports(report: BotRenameReport, id: BotRenameIdentity): void {
  if (id.oldKey === id.newKey) return;
  const dir = path.join(PATHS.PROFILES_DIR, 'exports');
  // Only the two artifacts export.ts actually writes — a generic `<key>_*`
  // pattern would also capture a sibling bot whose key starts with this one.
  const re = new RegExp(`^${escapeRegExp(id.oldKey)}_(trades\\.csv|settings\\.json)$`);
  for (const name of listDir(dir)) {
    if (!re.test(name)) continue;
    const rewrite = name.endsWith('_settings.json')
      ? (doc: Obj) => {
          // writeSettingsJSON embeds bot_name; keep the export self-consistent.
          if ('bot_name' in doc) doc.bot_name = id.newName;
          return doc;
        }
      : undefined;
    moveFile(
      report,
      path.join(dir, name),
      path.join(dir, `${id.newKey}${name.slice(id.oldKey.length)}`),
      `export ${name}`,
      rewrite,
    );
  }
}

function migrateFundRegistry(report: BotRenameReport, id: BotRenameIdentity): void {
  const label = 'fund registry';
  if (id.oldKey === id.newKey) {
    report.skipped.push(`${label} (same key)`);
    return;
  }
  const file = PATHS.PROFILES.FUND_REGISTRY_JSON;
  if (!storage.exists(file)) {
    report.skipped.push(`${label} (no file)`);
    return;
  }
  withPathLock(file, label, report, () => {
    // Read inside the lock: another process may have written an allocation
    // since the editor started, and a stale read would drop it.
    const doc = storage.readJSON<Obj>(file);
    let moved = 0;
    let conflicts = 0;
    for (const account of Object.values(doc)) {
      const bots = asObj(asObj(account)?.bots);
      if (!bots || !(id.oldKey in bots)) continue;
      if (id.newKey in bots) {
        conflicts += 1;
        continue;
      }
      const entry = bots[id.oldKey];
      delete bots[id.oldKey];
      bots[id.newKey] = entry;
      moved += 1;
    }
    if (conflicts) report.conflicts.push(`${label}: ${conflicts} account(s) already have the new key`);
    if (moved) {
      storage.writeJSON(file, doc, { fsync: true });
      report.moved.push(`${label} (${moved} account(s))`);
    } else if (!conflicts) {
      report.skipped.push(`${label} (no source entry)`);
    }
  });
}

function migrateMarketAdapterBotMaps(report: BotRenameReport, id: BotRenameIdentity): void {
  if (id.oldKey === id.newKey) return;
  // Don't touch (or lock) the adapter state dir when there is nothing to move.
  if (!storage.exists(PATHS.MARKET_ADAPTER.STATE_FILE)
      && !storage.exists(PATHS.MARKET_ADAPTER.CENTERS_FILE)) {
    report.skipped.push('adapter state (no file)');
    return;
  }
  const patch = (entry: unknown) => patchIdentityFields(entry, id);
  withAdapterLock('adapter state', report, () => {
    moveMapKey(report, PATHS.MARKET_ADAPTER.STATE_FILE, ['bots'], id.oldKey, id.newKey, 'adapter state', patch);
    moveMapKey(report, PATHS.MARKET_ADAPTER.CENTERS_FILE, ['bots'], id.oldKey, id.newKey, 'adapter centers', patch);
  });
}

function migrateBotOverrides(report: BotRenameReport, id: BotRenameIdentity): void {
  const label = 'adapter bot overrides';
  if (!id.oldName || id.oldName === id.newName) {
    report.skipped.push(`${label} (same name)`);
    return;
  }
  const file = PATHS.PROFILES.MARKET_ADAPTER_SETTINGS_JSON;
  if (!storage.exists(file)) {
    report.skipped.push(`${label} (no file)`);
    return;
  }
  withPathLock(file, label, report, () => {
    const doc = storage.readJSON<Obj>(file);
    const pairs = Array.isArray(doc.pairs) ? (doc.pairs as unknown[]) : [];
    let moved = 0;
    let conflicts = 0;
    for (const pair of pairs) {
      const overrides = asObj(asObj(pair)?.botOverrides);
      if (!overrides) continue;
      const sourceKey = Object.keys(overrides).find((key) => key === id.oldName || isSameBotName(key, id.oldName));
      if (!sourceKey || sourceKey === id.newName) continue;
      if (id.newName in overrides) {
        conflicts += 1;
        continue;
      }
      const entry = overrides[sourceKey];
      delete overrides[sourceKey];
      overrides[id.newName] = entry;
      moved += 1;
    }
    if (conflicts) report.conflicts.push(`${label}: ${conflicts} pair(s) already have the new name`);
    if (moved) {
      storage.writeJSON(file, doc, { fsync: true });
      report.moved.push(`${label} (${moved} pair(s))`);
    } else if (!conflicts) {
      report.skipped.push(`${label} (no source entry)`);
    }
  });
}

/**
 * `<oldName>-error.log` doubles as bot `<oldName>-error`'s out log, and
 * `<oldName>.log` doubles as bot `<oldName minus -error>`'s error log. Skip
 * an ambiguous file so the other bot keeps its history in both directions.
 */
function isAmbiguousLog(rel: string, id: BotRenameIdentity): boolean {
  const suffix = /^(\.log|-error\.log)(\.\d+)?(\.gz)?$/.exec(rel.slice(id.oldName.length));
  if (!suffix) return false;
  const others = id.otherBotNames || [];
  if (suffix[1] === '-error.log') {
    return others.some((name) => isSameBotName(name, `${id.oldName}-error`));
  }
  if (id.oldName.endsWith('-error')) {
    const sibling = id.oldName.slice(0, -'-error'.length);
    return others.some((name) => isSameBotName(name, sibling));
  }
  return false;
}

function migrateLogs(report: BotRenameReport, id: BotRenameIdentity): void {
  if (!id.oldName || id.oldName === id.newName) return;
  const re = new RegExp(`^${escapeRegExp(id.oldName)}(-error)?\\.log(\\.\\d+)?(\\.gz)?$`);
  for (const file of listFilesRecursive(PATHS.LOGS_DIR)) {
    // Match the path relative to the log root, always with `/` separators:
    // raw names may contain `/`, and Windows returns `\` from path.relative.
    const rel = path.relative(PATHS.LOGS_DIR, file).split(path.sep).join('/');
    if (!re.test(rel)) continue;
    if (isAmbiguousLog(rel, id)) {
      report.skipped.push(`log ${rel} (shared -error name)`);
      continue;
    }
    const suffix = rel.slice(id.oldName.length);
    moveFile(report, file, path.join(PATHS.LOGS_DIR, `${id.newName}${suffix}`), `log ${rel}`);
  }
}

/** Update the generated PM2 ecosystem config and any per-bot config symlink. */
function migratePm2Artifacts(report: BotRenameReport, id: BotRenameIdentity): void {
  if (!id.oldName || id.oldName === id.newName) return;
  const dir = PATHS.PROFILES_DIR;
  moveFile(
    report,
    path.join(dir, `${id.oldName}.config.cjs`),
    path.join(dir, `${id.newName}.config.cjs`),
    'bot ecosystem symlink',
  );

  const file = PATHS.PROFILES.ECOSYSTEM_CONFIG_JS;
  if (!storage.exists(file)) {
    report.skipped.push('ecosystem config (no file)');
    return;
  }
  withPathLock(file, 'ecosystem config', report, () => {
    let text: string;
    try {
      text = storage.readFile(file, 'utf8');
    } catch (err) {
      report.errors.push(`ecosystem config: ${getErrorMessage(err)}`);
      return;
    }
    // Parse and rewrite only the matching app object. A global string replace
    // would also rewrite a sibling bot's `error_file` when the renamed bot's
    // out log is that sibling's error log (`AAA-error` vs `AAA`).
    const span = findKeyValueArraySpan(text, 'apps');
    if (!span) {
      report.skipped.push('ecosystem config (no apps array)');
      return;
    }
    let apps: unknown;
    try {
      apps = JSON.parse(text.slice(span.start, span.end));
    } catch (err) {
      report.errors.push(`ecosystem config: ${getErrorMessage(err)}`);
      return;
    }
    if (!Array.isArray(apps)) {
      report.errors.push('ecosystem config: apps is not an array');
      return;
    }
    const oldErrorLog = path.join(PATHS.LOGS_DIR, `${id.oldName}-error.log`);
    const newErrorLog = path.join(PATHS.LOGS_DIR, `${id.newName}-error.log`);
    const oldOutLog = path.join(PATHS.LOGS_DIR, `${id.oldName}.log`);
    const newOutLog = path.join(PATHS.LOGS_DIR, `${id.newName}.log`);
    let changed = 0;
    for (const app of apps) {
      const obj = asObj(app);
      if (!obj || typeof obj.name !== 'string' || !isSameBotName(obj.name, id.oldName)) continue;
      obj.name = id.newName;
      if (typeof obj.args === 'string' && isSameBotName(obj.args, id.oldName)) obj.args = id.newName;
      if (obj.error_file === oldErrorLog) obj.error_file = newErrorLog;
      if (obj.out_file === oldOutLog) obj.out_file = newOutLog;
      changed += 1;
    }
    if (!changed) {
      report.skipped.push('ecosystem config (no matching app)');
      return;
    }
    // Splice the rewritten array back into the original text so spacing,
    // trailing `;`, comments and any sibling properties are preserved.
    const updated = text.slice(0, span.start) + JSON.stringify(apps, null, 2) + text.slice(span.end);
    const tmp = `${file}.${Date.now()}.rename.tmp`;
    try {
      storage.writeFile(tmp, updated, 'utf8');
      storage.rename(tmp, file);
      report.moved.push(`ecosystem config (${changed} app(s))`);
    } catch (err) {
      try { storage.unlink(tmp); } catch { /* best effort */ }
      report.errors.push(`ecosystem config: ${getErrorMessage(err)}`);
    }
  });
}

function migrateMonolithicInfo(report: BotRenameReport, id: BotRenameIdentity): void {
  const label = 'monolithic process info';
  if (!id.oldName || id.oldName === id.newName) {
    report.skipped.push(`${label} (same name)`);
    return;
  }
  const file = PATHS.PROFILES.MONOLITHIC_BOT_INFO;
  if (!storage.exists(file)) {
    report.skipped.push(`${label} (no file)`);
    return;
  }
  withPathLock(file, label, report, () => {
    const doc = storage.readJSON<Obj>(file);
    let changed = false;
    if (typeof doc.botName === 'string' && isSameBotName(doc.botName, id.oldName)) {
      doc.botName = id.newName;
      changed = true;
    }
    if (Array.isArray(doc.botNames)) {
      let arrayChanged = false;
      const mapped: unknown[] = [];
      let insertedNew = false;
      for (const name of doc.botNames) {
        const isOld = typeof name === 'string' && isSameBotName(name, id.oldName);
        const isNew = typeof name === 'string' && isSameBotName(name, id.newName);
        if (isOld) {
          arrayChanged = true;
          if (!insertedNew) { mapped.push(id.newName); insertedNew = true; }
          continue;
        }
        if (isNew) {
          // Keep the first newName; drop any duplicate.
          if (insertedNew) { arrayChanged = true; continue; }
          mapped.push(name);
          insertedNew = true;
          continue;
        }
        mapped.push(name);
      }
      if (arrayChanged) {
        doc.botNames = mapped;
        changed = true;
      }
    }
    if (!changed) {
      report.skipped.push(`${label} (no source name)`);
      return;
    }
    storage.writeJSON(file, doc, { fsync: true });
    report.moved.push(label);
  });
}

/**
 * Migrate every persisted artifact from the old bot identity to the new one.
 * Safe to call when nothing needs migration: absent sources are skipped, and
 * occupied targets are never overwritten.
 */
export function migrateBotStateOnRename(id: BotRenameIdentity): BotRenameReport {
  const report = emptyReport();
  if (!id || !id.newKey || !id.newName) {
    report.errors.push('invalid rename target');
    return report;
  }
  migrateOrderState(report, id);
  migrateCreditState(report, id);
  migrateResetTrigger(report, id);
  migrateCandleCaches(report, id);
  migrateExports(report, id);
  migrateFundRegistry(report, id);
  migrateMarketAdapterBotMaps(report, id);
  migrateBotOverrides(report, id);
  migrateLogs(report, id);
  migratePm2Artifacts(report, id);
  migrateMonolithicInfo(report, id);
  return report;
}

/**
 * Build the migration identity for an editor save. Pure so the new/copy/modify
 * semantics are unit-testable: only a modify that changes the raw name or its
 * sanitized key arms a migration; new and copy never move existing state.
 */
export function buildRenameIdentity(
  oldEntry: { name?: unknown } | null | undefined,
  oldKey: string,
  newName: string,
  newKey: string,
  mode: 'new' | 'modify' | 'copy',
  otherBotNames: string[] = [],
): BotRenameIdentity | null {
  if (!oldEntry || mode !== 'modify' || !newName) return null;
  const oldName = typeof oldEntry.name === 'string' ? oldEntry.name : '';
  if (oldName === newName && oldKey === newKey) return null;
  return { oldKey, newKey, oldName, newName, otherBotNames };
}

/** Compact one-line summary for the editor's save status. */
export function summarizeRenameMigration(report: BotRenameReport): string {
  const parts = [`${report.moved.length} migrated`];
  if (report.conflicts.length) parts.push(`${report.conflicts.length} skipped (occupied/locked)`);
  if (report.errors.length) parts.push(`${report.errors.length} failed`);
  return parts.join(', ');
}
