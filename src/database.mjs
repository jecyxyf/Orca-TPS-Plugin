import { randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HOUR_MS, USAGE_COUNTER, countUsageRecord, emptyUsageCounters, validInstallationId } from './leaderboard_stats.mjs';
import { calendarFor, RETENTION_DAYS } from './personal_stats.mjs';
import { harnessFamily as channelProvider, normalizeComparePath } from './harnesses.mjs';
import { openReadonlyDatabase, withTransaction } from './sqlite.mjs';
export { channelProvider };

export const DETAIL_DAYS = 32;
const DATABASE_VERSION = 5;
const CHANNEL_DETAILS = 100;
const LEGACY_DATABASE_VERSION = 3;
const MERGED_DAILY_GENERATION = 'mergedDailyGeneration';
const MAIN_DATABASE = 'tpslugin.db';
const DAILY_DATABASE = 'daily.db';
const DAY_MS = 24 * HOUR_MS;
const validTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
const sessionKey = ({ provider, sessionId }) => provider && sessionId ? JSON.stringify([channelProvider(provider), sessionId]) : null;
const keyPrefix = guid => guid + '\x1f';
const scoped = (prefix, key) => key === null ? null : prefix + key;

function openDatabase(filename) {
  const db = new DatabaseSync(filename, { enableExtensionLoading: false });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;');
  return db;
}

function checkpointDatabase(db, name) {
  db.exec('PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;');
  const { busy } = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
  if (busy || db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') {
    throw new Error(`Database is busy: ${name}`);
  }
}

function migrateDatabases(root, directory) {
  const moves = [];
  for (const name of [MAIN_DATABASE, DAILY_DATABASE]) {
    const source = path.join(root, name);
    const original = lstatSync(source, { throwIfNoEntry: false });
    if (!original) continue;
    const target = path.join(directory, name);
    if (!original.isFile() || lstatSync(target, { throwIfNoEntry: false })) {
      throw new Error(`Cannot migrate ${name}: invalid source or target already exists`);
    }
    moves.push({ source, target, name });
  }

  // Close the WAL and put committed changes in the main file before it moves.
  for (const { source, name } of moves) {
    const db = new DatabaseSync(source, { enableExtensionLoading: false });
    try { checkpointDatabase(db, name); }
    finally { db.close(); }
  }

  // Each rename is atomic. A restart can continue if one file already moved.
  for (const { source, target } of moves) renameSync(source, target);
}

export function readDeviceGuid(root, fallback) {
  const file = path.join(root, 'device-guid');
  try {
    writeFileSync(file, validInstallationId(fallback) ? fallback : randomUUID(), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const guid = readFileSync(file, 'utf8').trim();
  if (!validInstallationId(guid)) throw new Error('Invalid Tokens manager device GUID');
  return guid;
}

function prepare(store, sql) {
  return Object.fromEntries(Object.entries(sql).map(([name, query]) => [name, store.prepare(query)]));
}

function addBucket(buckets, calendar, record, direction, prefix = '') {
  const day = calendar.day(record.completedAt);
  const counters = countUsageRecord(emptyUsageCounters(), record);
  for (const [kind, at] of [[0, 0], [1, calendar.hour(record.completedAt)]]) {
    const dimensions = [kind, day, at, prefix + (record.cwd ?? record.project ?? ''), record.provider, record.model ?? ''];
    const key = JSON.stringify(dimensions);
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = { dimensions, counters: emptyUsageCounters() };
      buckets.set(key, bucket);
    }
    for (let i = 0; i < counters.length; i++) bucket.counters[i] += direction * counters[i];
  }
}

function writeBucket(queries, dimensions, delta) {
  const row = queries.bucket.get(...dimensions);
  const before = row ? JSON.parse(row.counters) : emptyUsageCounters();
  const counters = before.map((value, index) => value + delta[index]);
  if (counters[USAGE_COUNTER.requests] > 0) queries.saveBucket.run(...dimensions, JSON.stringify(counters));
  else queries.deleteBucket.run(...dimensions);
}

export function openTokensManagerDb(root, { deviceGuid, timeZone, now = Date.now } = {}) {
  const directory = path.join(root, 'database');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  migrateDatabases(root, directory);
  const guid = readDeviceGuid(root, deviceGuid);
  const main = openDatabase(path.join(directory, MAIN_DATABASE));
  try {
    return initializeDatabase(main, path.join(directory, DAILY_DATABASE), guid, timeZone, now);
  } catch (error) {
    main.close();
    throw error;
  }
}

export function pluginDatabasePath(root) {
  return path.join(root, 'sync', MAIN_DATABASE);
}

export function legacyDatabasePath(root, name = MAIN_DATABASE) {
  const modern = path.join(root, 'database', name);
  return lstatSync(modern, { throwIfNoEntry: false }) ? modern : path.join(root, name);
}

export function openPluginDatabase(root, { owner, deviceGuid, timeZone, now = Date.now } = {}) {
  if (!validInstallationId(owner)) throw new Error('Invalid plugin database owner');
  const filename = pluginDatabasePath(root);
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  if (lstatSync(filename, { throwIfNoEntry: false })) {
    const previous = openReadonlyDatabase(filename);
    try {
      if (previous.prepare("SELECT value FROM settings WHERE key = 'primaryId'").get()?.value !== JSON.stringify(owner)) {
        throw new Error('This database belongs to another plugin instance');
      }
    } finally { previous.close(); }
  }
  const main = openDatabase(filename);
  try {
    const guid = readDeviceGuid(root, deviceGuid);
    return initializeDatabase(main, null, guid, timeZone, now, owner);
  } catch (error) {
    main.close();
    throw error;
  }
}

function createSchema(main) {
  main.exec(`
    CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS scan_progress (source TEXT PRIMARY KEY, stamp TEXT NOT NULL, scanned_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, day TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS seen_day ON seen(day);
    CREATE TABLE IF NOT EXISTS details (id TEXT PRIMARY KEY, day TEXT NOT NULL, at INTEGER NOT NULL, record TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS details_at ON details(at);
    CREATE INDEX IF NOT EXISTS details_day ON details(day);
    CREATE TABLE IF NOT EXISTS detail_channels (id TEXT PRIMARY KEY, cwd TEXT, session TEXT, at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS detail_channels_cwd ON detail_channels(cwd, at DESC, id);
    CREATE INDEX IF NOT EXISTS detail_channels_session ON detail_channels(session, at DESC, id);
    CREATE TRIGGER IF NOT EXISTS detail_channels_delete AFTER DELETE ON details BEGIN
      DELETE FROM detail_channels WHERE id = OLD.id;
    END;
    CREATE TRIGGER IF NOT EXISTS detail_channels_insert AFTER INSERT ON details BEGIN
      DELETE FROM detail_channels WHERE id = NEW.id;
    END;
    CREATE TABLE IF NOT EXISTS buckets (
      kind INTEGER NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, project TEXT NOT NULL,
      provider TEXT NOT NULL, model TEXT NOT NULL, counters TEXT NOT NULL,
      PRIMARY KEY (kind, day, at, project, provider, model)
    ) WITHOUT ROWID;
  `);
}

const usageQueries = {
  setting: 'SELECT value FROM settings WHERE key = ?',
  save: 'INSERT OR REPLACE INTO settings VALUES (?, ?)',
  deleteSetting: 'DELETE FROM settings WHERE key = ?',
  source: 'SELECT stamp FROM scan_progress WHERE source = ?',
  cursor: 'INSERT OR REPLACE INTO scan_progress VALUES (?, ?, ?)',
  seen: 'SELECT day FROM seen WHERE id = ?',
  remember: 'INSERT OR REPLACE INTO seen VALUES (?, ?)',
  detail: 'SELECT record FROM details WHERE id = ?',
  addDetail: 'INSERT OR REPLACE INTO details VALUES (?, ?, ?, ?)',
  channelDetail: 'INSERT INTO detail_channels VALUES (?, ?, ?, ?)',
  channelBackfill: `SELECT d.id, d.at, d.record FROM details AS d
    WHERE NOT EXISTS (SELECT 1 FROM detail_channels AS c WHERE c.id = d.id)`,
  channelByCwd: `SELECT c.id, c.at, d.record FROM detail_channels AS c JOIN details AS d USING (id)
    WHERE c.cwd = ? ORDER BY c.at DESC, c.id LIMIT 100`,
  channelBySession: `SELECT c.id, c.at, d.record FROM detail_channels AS c JOIN details AS d USING (id)
    WHERE c.session = ? ORDER BY c.at DESC, c.id LIMIT 100`,
  details: 'SELECT record FROM details WHERE at >= ? ORDER BY at DESC, id',
  // Older details stay only while they are among the newest requests of a folder or session.
  pruneDetails: `DELETE FROM details WHERE day < ? AND (day < ? OR id NOT IN (
    SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY cwd ORDER BY at DESC, id) AS n FROM detail_channels WHERE cwd IS NOT NULL)
    WHERE n <= ${CHANNEL_DETAILS}
    UNION ALL SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY session ORDER BY at DESC, id) AS n FROM detail_channels
    WHERE session IS NOT NULL) WHERE n <= ${CHANNEL_DETAILS}))`,
  pruneSeen: 'DELETE FROM seen WHERE day < ?',
  pruneProgress: 'DELETE FROM scan_progress WHERE scanned_at < ?',
  bucket: 'SELECT counters FROM buckets WHERE kind=? AND day=? AND at=? AND project=? AND provider=? AND model=?',
  saveBucket: 'INSERT OR REPLACE INTO buckets VALUES (?, ?, ?, ?, ?, ?, ?)',
  deleteBucket: 'DELETE FROM buckets WHERE kind=? AND day=? AND at=? AND project=? AND provider=? AND model=?',
  buckets: 'SELECT * FROM buckets WHERE kind=? AND day>=? ORDER BY day, at, project, provider, model',
  pruneBuckets: 'DELETE FROM buckets WHERE day < ?'
};

function mergeDaily(main, legacyDaily, m, saveSetting, generation) {
  if (!lstatSync(legacyDaily, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Missing legacy daily database');
  }
  const daily = openReadonlyDatabase(legacyDaily, 0);
  try {
    daily.exec('BEGIN');
    const readSetting = daily.prepare('SELECT value FROM settings WHERE key = ?');
    const applied = Number(readSetting.get('applied')?.value);
    if (readSetting.get('generation')?.value !== generation || !Number.isSafeInteger(applied) || applied < 0) {
      throw new Error('Invalid legacy daily database state');
    }
    const rows = daily.prepare('SELECT kind, day, at, project, provider, model, counters FROM buckets');
    const pending = main.prepare('SELECT buckets FROM pending WHERE id > ? ORDER BY id');
    withTransaction(main, () => {
      for (const { kind, day, at, project, provider, model, counters } of rows.iterate()) {
        m.saveBucket.run(kind, day, at, project, provider, model, counters);
      }
      // A batch can already be in the daily database even if the main database still lists it.
      for (const row of pending.iterate(applied)) {
        for (const [key, delta] of JSON.parse(row.buckets)) writeBucket(m, JSON.parse(key), delta);
      }
      main.exec('DROP TABLE pending');
      saveSetting(MERGED_DAILY_GENERATION, generation);
      saveSetting('version', DATABASE_VERSION);
    });
  } finally { daily.close(); }
}

function removeMergedDaily(legacyDaily, m, setting) {
  const generation = setting(MERGED_DAILY_GENERATION);
  if (!generation) return;
  const file = lstatSync(legacyDaily, { throwIfNoEntry: false });
  if (file) {
    if (!file.isFile()) throw new Error('Invalid legacy daily database path');
    const daily = new DatabaseSync(legacyDaily, { enableExtensionLoading: false });
    try {
      const previous = daily.prepare("SELECT value FROM settings WHERE key = 'generation'").get()?.value;
      if (previous !== generation) throw new Error('Legacy daily database was replaced after merging');
      checkpointDatabase(daily, DAILY_DATABASE);
    } finally { daily.close(); }
    unlinkSync(legacyDaily);
  }
  m.deleteSetting.run(MERGED_DAILY_GENERATION);
}

function initializeDatabase(main, legacyDaily, guid, timeZone, now, owner) {
  createSchema(main);
  const m = prepare(main, usageQueries);
  const setting = (key, fallback) => {
    const row = m.setting.get(key);
    return row ? JSON.parse(row.value) : fallback;
  };
  const saveSetting = (key, value) => m.save.run(key, JSON.stringify(value));
  let calendar = calendarFor(setting('timeZone', timeZone));

  function indexDetail(id, at, record, prefix = '', platform) {
    m.channelDetail.run(id, scoped(prefix, normalizeComparePath(record.cwd, platform)), scoped(prefix, sessionKey(record)), at);
  }

  function reset(next) {
    withTransaction(main, () => {
      main.exec('DELETE FROM scan_progress; DELETE FROM seen; DELETE FROM details; DELETE FROM buckets;');
      saveSetting('timeZone', next.timeZone);
      saveSetting('generation', randomUUID());
      saveSetting('version', DATABASE_VERSION);
      saveSetting('lastScanAt', 0);
    });
    calendar = next;
  }

  const generation = setting('generation');
  const version = setting('version');
  if (owner) {
    withTransaction(main, () => {
      if (version === undefined && !generation && setting('primaryId') === undefined) {
        saveSetting('timeZone', calendar.timeZone);
        saveSetting('generation', randomUUID());
        saveSetting('version', DATABASE_VERSION);
        saveSetting('primaryId', owner);
        saveSetting('revision', 0);
      } else if (setting('primaryId') !== owner || version !== DATABASE_VERSION) {
        throw new Error('This database belongs to another plugin instance');
      }
    });
  } else if (version === LEGACY_DATABASE_VERSION && generation) mergeDaily(main, legacyDaily, m, saveSetting, generation);
  else if (version === undefined && !generation && !lstatSync(legacyDaily, { throwIfNoEntry: false })) {
    reset(calendar);
  } else if (version === 4 && generation) {
    // Version 5 keeps older request details per channel. One rescan restores them; the seen table prevents recounting.
    withTransaction(main, () => {
      main.exec('DELETE FROM scan_progress');
      saveSetting('version', DATABASE_VERSION);
    });
  } else if (version !== DATABASE_VERSION || !generation) throw new Error('Invalid Tokens manager database version');

  // The merged database is ready even if a reader is still holding the old file open.
  // Keep the marker to retry cleanup on the next startup.
  if (!owner) try { removeMergedDaily(legacyDaily, m, setting); } catch {}
  saveSetting('deviceGuid', guid);
  withTransaction(main, () => {
    if (!owner) for (const { id, at, record } of m.channelBackfill.iterate()) indexDetail(id, at, JSON.parse(record));
  });

  function setTimeZone(timeZone) {
    const next = calendarFor(timeZone);
    if (next.timeZone === calendar.timeZone) return false;
    if (owner) {
      withTransaction(main, () => {
        saveSetting('timeZone', next.timeZone);
        bumpRevision();
      });
      calendar = next;
    } else reset(next);
    return true;
  }

  function saveDetail(id, day, record, body, prefix, platform) {
    m.addDetail.run(id, day, record.completedAt, body);
    indexDetail(id, record.completedAt, record, prefix, platform);
  }

  function bumpRevision() {
    if (owner) saveSetting('revision', setting('revision', 0) + 1);
  }

  function commitSource(source, stamp, records, at = now(), prefix = '', sourceCalendar = calendar, platform) {
    const firstDay = sourceCalendar.dayAgo(at, RETENTION_DAYS - 1);
    const today = sourceCalendar.day(at);
    withTransaction(main, () => {
      const buckets = new Map();
      let changed = false;
      for (const sourceRecord of records) {
        let record = sourceRecord;
        if (!record || !validTime(record.completedAt) || typeof record.id !== 'string' || !record.id ||
            typeof record.provider !== 'string' || !record.provider) continue;
        const day = sourceCalendar.day(record.completedAt);
        if (day < firstDay || day > today) continue;
        let id = prefix + JSON.stringify([record.provider, ...(record.provider === 'antigravity' ? [record.sessionId ?? ''] : []), record.id]);
        let previous = m.detail.get(id);
        if (typeof record.alternateId === 'string' && record.alternateId && record.alternateId !== record.id) {
          const { alternateId, ...details } = record;
          const alternateKey = prefix + JSON.stringify([record.provider, ...(record.provider === 'antigravity' ? [record.sessionId ?? ''] : []), alternateId]);
          const priorAlternate = m.detail.get(alternateKey);
          let other = alternateKey;
          record = details;
          // Remember both source IDs in the same transaction as the usage; '~' marks the alias.
          if (!previous && (priorAlternate || (!m.seen.get(id) && m.seen.get(alternateKey)))) {
            other = id;
            id = alternateKey;
            previous = priorAlternate;
            record.id = alternateId;
          }
          if (!m.seen.get(other)) {
            m.remember.run(other, day + '~');
            changed = true;
          }
        }
        const body = JSON.stringify(record);
        if (previous?.record === body) continue;
        const priorRecord = previous ? JSON.parse(previous.record) : null;
        if (record.dataSource === 'claude_desktop_ledger' && priorRecord?.dataSource === 'claude_desktop_audit') continue;
        // A counted request whose detail was pruned only gets its detail back; an alias stays hidden.
        const seen = previous ? null : m.seen.get(id);
        if (seen) {
          if (!seen.day.endsWith('~')) {
            saveDetail(id, day, record, body, prefix, platform);
            changed = true;
          }
          continue;
        }
        if (priorRecord) addBucket(buckets, sourceCalendar, priorRecord, -1, prefix);
        m.remember.run(id, day);
        saveDetail(id, day, record, body, prefix, platform);
        addBucket(buckets, sourceCalendar, record, 1, prefix);
        changed = true;
      }
      for (const { dimensions, counters } of buckets.values()) writeBucket(m, dimensions, counters);
      const sourceKey = prefix + source;
      if (stamp !== null && (!owner || m.source.get(sourceKey)?.stamp !== stamp)) {
        m.cursor.run(sourceKey, stamp, at);
        changed = true;
      }
      if (changed) bumpRevision();
    });
  }

  function finishScan(at = now()) {
    if (owner) return db.pruneDevices(at);
    const firstDay = calendar.dayAgo(at, RETENTION_DAYS - 1);
    withTransaction(main, () => {
      const removedBuckets = m.pruneBuckets.run(firstDay).changes;
      const removedSeen = m.pruneSeen.run(firstDay).changes;
      let removedDetails = 0;
      if (setting('detailsPrunedDay') !== calendar.day(at)) {
        removedDetails = m.pruneDetails.run(calendar.dayAgo(at, DETAIL_DAYS - 1), firstDay).changes;
        saveSetting('detailsPrunedDay', calendar.day(at));
      }
      const removedProgress = m.pruneProgress.run(Date.parse(firstDay + 'T00:00:00Z') - DAY_MS).changes;
      if (removedBuckets || removedSeen || removedDetails || removedProgress) bumpRevision();
      saveSetting('lastScanAt', at);
      saveSetting('lastScanError', null);
    });
  }

  function channelDetails(cwd, sessions, prefix = '') {
    const rows = new Map();
    if (cwd) for (const row of m.channelByCwd.all(prefix + cwd)) rows.set(row.id, row);
    const keys = new Set(sessions.map(sessionKey).filter(Boolean));
    for (const key of keys) for (const row of m.channelBySession.all(prefix + key)) rows.set(row.id, row);
    return [...rows.values()].sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1)).slice(0, 100)
      .map(row => JSON.parse(row.record));
  }

  const db = {
    deviceGuid: guid, get calendar() { return calendar; }, setting, saveSetting, setTimeZone,
    sourceStamp: source => m.source.get(source)?.stamp,
    commitSource, finishScan, channelDetails,
    details: (from = 0) => m.details.all(from).map(row => JSON.parse(row.record)),
    buckets: (kind, from = '') => m.buckets.all(kind, from).map(({ kind, counters, ...dimensions }) => ({
      ...dimensions, counters: JSON.parse(counters)
    })),
    close() { main.close(); }
  };
  if (owner) Object.assign(db, pluginDatabaseViews(main, m, db, { commitSource, indexDetail, bumpRevision, channelDetails }));
  return db;
}

function pluginDatabaseViews(main, m, db, ops) {
  const sources = new Map(Object.entries(db.setting('sources', {})));
  const archives = db.setting('archivedDevices', []);
  const range = guid => [keyPrefix(guid), guid + '\x20'];
  const details = main.prepare('SELECT record FROM details WHERE at >= ? AND id >= ? AND id < ? ORDER BY at DESC, id');
  const buckets = main.prepare(`SELECT day, at, project, provider, model, counters FROM buckets
    WHERE kind=? AND day>=? AND project>=? AND project<? ORDER BY day, at, project, provider, model`);
  const cursors = main.prepare('SELECT source, stamp FROM scan_progress WHERE source>=? AND source<?');
  const pruneDetails = main.prepare(usageQueries.pruneDetails.replace('WHERE day < ?', 'WHERE id>=? AND id<? AND day < ?'));
  const pruneBuckets = main.prepare('DELETE FROM buckets WHERE kind=? AND day<? AND project>=? AND project<?');
  const pruneSeen = main.prepare('DELETE FROM seen WHERE day<? AND id>=? AND id<?');
  const pruneCursors = main.prepare('DELETE FROM scan_progress WHERE scanned_at<? AND source>=? AND source<?');
  const pruned = new Map();

  function pruneDevices(at) {
    for (const [guid, source] of sources) {
      const calendar = calendarFor(source.timeZone);
      const today = calendar.day(at);
      if (pruned.get(guid) === today) continue;
      const limits = range(guid);
      const firstDay = calendar.dayAgo(at, RETENTION_DAYS - 1);
      withTransaction(main, () => {
        const count = pruneBuckets.run(0, firstDay, ...limits).changes + pruneBuckets.run(1, firstDay, ...limits).changes +
          pruneSeen.run(firstDay, ...limits).changes +
          pruneDetails.run(...limits, calendar.dayAgo(at, DETAIL_DAYS - 1), firstDay).changes +
          pruneCursors.run(Date.parse(firstDay + 'T00:00:00Z') - DAY_MS, ...limits).changes;
        if (count) ops.bumpRevision();
      });
      pruned.set(guid, today);
    }
  }

  function register(guid, platform, timeZone = db.calendar.timeZone) {
    if (!validInstallationId(guid)) throw new Error('Invalid source device GUID');
    if (sources.has(guid)) return;
    const next = { platform, timeZone: calendarFor(timeZone).timeZone };
    withTransaction(main, () => {
      db.saveSetting('sources', { ...Object.fromEntries(sources), [guid]: next });
      ops.bumpRevision();
    });
    sources.set(guid, next);
  }

  function view(guid) {
    const source = sources.get(guid);
    if (!source) return;
    const prefix = keyPrefix(guid);
    const limits = range(guid);
    const calendar = calendarFor(source.timeZone);
    const rowValues = (kind, from) => buckets.all(kind, from, ...limits).map(({ project, counters, ...row }) => ({
      ...row, project: project.slice(prefix.length), counters: JSON.parse(counters)
    }));
    return {
      deviceGuid: guid, calendar,
      sourceStamp: key => m.source.get(prefix + key)?.stamp,
      cursors: () => cursors.all(...limits).map(({ source, stamp }) => [source.slice(prefix.length), stamp]),
      commitSource: (key, stamp, records, at) => ops.commitSource(key, stamp, records, at, prefix, calendar, source.platform),
      details: (from = 0) => details.all(from, ...limits).map(row => JSON.parse(row.record)),
      buckets: (kind, from = '') => rowValues(kind, from),
      channelDetails: (cwd, sessions) => ops.channelDetails(normalizeComparePath(cwd, source.platform), sessions, prefix)
    };
  }

  function importHistory(guid, filename, platform, dailyFile = path.join(path.dirname(filename), DAILY_DATABASE)) {
    if (!lstatSync(filename, { throwIfNoEntry: false })) return false;
    if (db.setting(`imported:${guid}`)) return true;
    const old = openReadonlyDatabase(filename, 5000);
    let daily, unapplied;
    try {
      old.exec('BEGIN');
      const read = old.prepare('SELECT value FROM settings WHERE key=?');
      const setting = (key, fallback) => JSON.parse(read.get(key)?.value ?? 'null') ?? fallback;
      const version = setting('version');
      if (![LEGACY_DATABASE_VERSION, 4, DATABASE_VERSION].includes(version) || setting('deviceGuid', guid) !== guid) {
        throw new Error('Invalid source database');
      }
      if (version === LEGACY_DATABASE_VERSION) {
        daily = openReadonlyDatabase(dailyFile, 5000);
        daily.exec('BEGIN');
        const state = daily.prepare('SELECT value FROM settings WHERE key=?');
        const applied = Number(state.get('applied')?.value);
        const latest = old.prepare("SELECT seq FROM sqlite_sequence WHERE name='pending'").get()?.seq ?? 0;
        if (state.get('generation')?.value !== setting('generation') || !Number.isSafeInteger(applied) || applied < 0 || applied > latest) {
          throw new Error('Legacy database snapshots do not match');
        }
        unapplied = old.prepare('SELECT buckets FROM pending WHERE id>? ORDER BY id').iterate(applied);
      }
      const prefix = keyPrefix(guid);
      const metadata = { platform, timeZone: calendarFor(setting('timeZone', db.calendar.timeZone)).timeZone };
      const detailsRows = old.prepare('SELECT id, day, at, record FROM details');
      const seenRows = old.prepare('SELECT id, day FROM seen');
      const bucketRows = (daily ?? old).prepare('SELECT kind, day, at, project, provider, model, counters FROM buckets');
      const cursorRows = old.prepare('SELECT source, stamp, scanned_at FROM scan_progress');
      withTransaction(main, () => {
        for (const { id, day } of seenRows.iterate()) m.remember.run(prefix + id, day);
        for (const { id, day, at, record } of detailsRows.iterate()) {
          m.addDetail.run(prefix + id, day, at, record);
          ops.indexDetail(prefix + id, at, JSON.parse(record), prefix, platform);
        }
        for (const { kind, day, at, project, provider, model, counters } of bucketRows.iterate()) {
          m.saveBucket.run(kind, day, at, prefix + project, provider, model, counters);
        }
        for (const { buckets: updates } of unapplied ?? []) for (const [key, delta] of JSON.parse(updates)) {
          const dimensions = JSON.parse(key);
          dimensions[3] = prefix + dimensions[3];
          writeBucket(m, dimensions, delta);
        }
        // A v4 scan has to refill missing channel details, as it does in the old manager.
        if (version !== 4) for (const row of cursorRows.iterate()) {
          m.cursor.run(prefix + row.source, row.stamp, row.scanned_at);
        }
        db.saveSetting('sources', { ...Object.fromEntries(sources), [guid]: metadata });
        db.saveSetting(`imported:${guid}`, true);
        db.saveSetting(`published:${guid}`, setting('lastPublishedAt', 0));
        db.saveSetting(`account:${guid}`, setting('githubAccountId', null));
        ops.bumpRevision();
      });
      sources.set(guid, metadata);
      return true;
    } finally { daily?.close(); old.close(); }
  }

  function retainArchive(packet, relays = new Map()) {
    const guid = packet?.deviceGuid;
    const key = `archive:${guid}`;
    if (!validPersonal(packet) || db.setting(`imported:${guid}`)) return;
    const previous = db.setting(key);
    if (previous?.publishedAt > packet.publishedAt) return;
    const relayKey = `archiveRelays:${guid}`;
    const known = db.setting(relayKey, {});
    let changed = previous?.publishedAt !== packet.publishedAt;
    for (const [accountId, relay] of relays) {
      if (!validRelay(relay) || relay.deviceGuid !== guid || relay.accountId !== accountId ||
          known[accountId]?.publishedAt >= relay.publishedAt) continue;
      known[accountId] = relay;
      changed = true;
    }
    if (!changed) return;
    const next = [...new Set([...archives, guid])];
    withTransaction(main, () => {
      db.saveSetting(key, packet);
      db.saveSetting(relayKey, known);
      db.saveSetting('archivedDevices', next);
      ops.bumpRevision();
    });
    archives.splice(0, archives.length, ...next);
  }

  return {
    register, view, importHistory, retainArchive, pruneDevices,
    devices: () => [...sources.keys()],
    archiveRelays: guid => db.setting(`archiveRelays:${guid}`, {}),
    archived: () => archives.filter(guid => !db.setting(`imported:${guid}`)).map(guid => db.setting(`archive:${guid}`))
  };
}

const json = async file => JSON.parse(await readFile(file, 'utf8'));
const remoteDeviceDirectory = root => path.join(root, 'remote_device');
const cacheFilename = (root, deviceGuid, name) => path.join(remoteDeviceDirectory(root), deviceGuid, name + '.json');

async function savePacket(filename, packet) {
  await mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  const next = filename + '.' + randomBytes(6).toString('hex') + '.next';
  try {
    await writeFile(next, JSON.stringify(packet), { flag: 'wx', mode: 0o600 });
    await rename(next, filename);
  } finally {
    await unlink(next).catch(() => {});
  }
}

export const validPersonal = packet => packet && validInstallationId(packet.deviceGuid) &&
  typeof packet.timeZone === 'string' && Number.isSafeInteger(packet.publishedAt) && packet.publishedAt >= 0 &&
  [packet.days, packet.hours, packet.maxima].every(Array.isArray) &&
  [packet.days, packet.hours].every(rows => rows.every(row => Array.isArray(row?.counters))) &&
  packet.maxima.every(row => row && typeof row === 'object') &&
  (packet.ranking === undefined || (packet.ranking?.deviceGuid === packet.deviceGuid &&
    packet.ranking.publishedAt === packet.publishedAt && packet.ranking.timeZone === packet.timeZone &&
    [packet.ranking.hours, packet.ranking.daily, packet.ranking.samples].every(Array.isArray) &&
    (packet.ranking.accountId === undefined || Number.isSafeInteger(packet.ranking.accountId) && packet.ranking.accountId > 0)));
const validRelay = packet => packet && validInstallationId(packet.deviceGuid) &&
  Number.isSafeInteger(packet.accountId) && packet.accountId > 0 &&
  Number.isSafeInteger(packet.publishedAt) && packet.publishedAt >= 0;

export function keepLatest(packets, key, packet) {
  if ((packets.get(key)?.publishedAt ?? -1) >= packet.publishedAt) return false;
  packets.set(key, packet);
  return true;
}

function rememberRelay(relays, packet) {
  let accounts = relays.get(packet.deviceGuid);
  if (!accounts) relays.set(packet.deviceGuid, accounts = new Map());
  return keepLatest(accounts, packet.accountId, packet);
}

export async function readRemoteDeviceCache(root, { migrate = true } = {}) {
  if (migrate) await mkdir(root, { recursive: true, mode: 0o700 });
  const personal = new Map(), relays = new Map();
  const devices = await readdir(remoteDeviceDirectory(root), { withFileTypes: true }).catch(() => []);
  for (const device of devices) {
    if (!device.isDirectory() || !validInstallationId(device.name)) continue;
    const [statistics, leaderboard] = await Promise.all([
      json(cacheFilename(root, device.name, 'personal')).catch(() => null),
      json(cacheFilename(root, device.name, 'leaderboard')).catch(() => null)
    ]);
    if (validPersonal(statistics) && statistics.deviceGuid === device.name) {
      keepLatest(personal, device.name, statistics);
    }
    for (const [account, packet] of Object.entries(leaderboard ?? {})) {
      if (validRelay(packet) && packet.deviceGuid === device.name && String(packet.accountId) === account) {
        rememberRelay(relays, packet);
      }
    }
  }

  for (const file of await readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  })) {
    const legacy = /^(?:personal|leaderboard-(\d+))-([a-f0-9-]+)\.json$/.exec(file.name);
    if (!file.isFile() || !legacy || !validInstallationId(legacy[2])) continue;
    const [, account, deviceGuid] = legacy;
    const filename = path.join(root, file.name);
    const packet = await json(filename).catch(() => null);
    if (packet?.deviceGuid !== deviceGuid) continue;
    let name, data;
    if (account === undefined && validPersonal(packet)) {
      keepLatest(personal, deviceGuid, packet);
      name = 'personal';
      data = personal.get(deviceGuid);
    } else if (validRelay(packet) && account === String(packet.accountId)) {
      rememberRelay(relays, packet);
      name = 'leaderboard';
      data = Object.fromEntries(relays.get(deviceGuid));
    } else continue;

    if (migrate) try {
      await savePacket(cacheFilename(root, deviceGuid, name), data);
      await unlink(filename);
    } catch { /* A failed migration leaves the old cache available for the next startup. */ }
  }
  return { personal, relays };
}

export async function openRemoteDeviceCache(root) {
  const { personal, relays } = await readRemoteDeviceCache(root);
  const writes = new Map();

  function persist(deviceGuid, name, packet) {
    const filename = cacheFilename(root, deviceGuid, name);
    const pending = (writes.get(filename) ?? Promise.resolve())
      .then(() => savePacket(filename, packet))
      .catch(() => {})
      .finally(() => { if (writes.get(filename) === pending) writes.delete(filename); });
    writes.set(filename, pending);
  }

  return {
    personal, relays,
    acceptPersonal(packet, ownDevice) {
      if (!validPersonal(packet) || packet.deviceGuid === ownDevice ||
          !keepLatest(personal, packet.deviceGuid, packet)) return false;
      persist(packet.deviceGuid, 'personal', packet);
      return true;
    },
    acceptLeaderboard(packet, ownDevice) {
      if (!validRelay(packet) || packet.deviceGuid === ownDevice ||
          !rememberRelay(relays, packet)) return false;
      persist(packet.deviceGuid, 'leaderboard', Object.fromEntries(relays.get(packet.deviceGuid)));
      return true;
    },
    flush: () => Promise.all(writes.values())
  };
}
