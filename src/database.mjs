import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { readFile, readdir, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HOUR_MS, USAGE_COUNTER, countUsageRecord, emptyUsageCounters, validInstallationId } from './leaderboard_stats.mjs';
import { calendarFor, inStatisticsTimeZone, RETENTION_DAYS } from './personal_stats.mjs';
import { harnessFamily as channelProvider, normalizeComparePath } from './harnesses.mjs';
import { openReadonlyDatabase, withTransaction } from './sqlite.mjs';

export const DETAIL_DAYS = 32;
export const TOKENS_ROOT = process.env.ORCA_TPS_TOKENS_ROOT || path.join(homedir(), '.orca', 'tpsplugin');
export const SYNC_TABLES = Object.freeze(['settings', 'scan_progress', 'buckets', 'seen', 'details', 'detail_channels']);
const DATABASE_VERSION = 5;
const LEGACY_DATABASE_VERSION = 3;
const CHANNEL_DETAILS = 100;
const MAIN_DATABASE = 'tpslugin.db';
const DAILY_DATABASE = 'daily.db';
const LEGACY_MANAGER_MARKERS = Object.freeze([
  'release-bundle.json', 'bundle-version', 'socket-key', 'tokens-manager.sock', '.bundle-install.sock'
]);
const LEGACY_MANAGER_ENTRIES = Object.freeze([
  'bundles', 'bin', ...LEGACY_MANAGER_MARKERS
]);
const DAY_MS = 24 * HOUR_MS;
const MAX_CHANGE_LOG = 256;
const MAX_PINNED_CHANGE_LOG = 4096;
const MAX_CHANGE_ROWS = 2000;
const MAX_PINNED_CHANGE_ROWS = 32_000;
const MAX_SYNC_BATCH_BYTES = 512 * 1024;
export const PRUNE_DETAILS_SQL = `DELETE FROM details WHERE id>=? AND id<? AND day < ? AND (day < ? OR id NOT IN (
    SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY cwd ORDER BY at DESC, id) AS n FROM detail_channels WHERE cwd IS NOT NULL)
    WHERE n <= ${CHANNEL_DETAILS}
    UNION ALL SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY session ORDER BY at DESC, id) AS n FROM detail_channels
    WHERE session IS NOT NULL) WHERE n <= ${CHANNEL_DETAILS}))`;
const validTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
const sessionKey = ({ provider, sessionId }) => provider && sessionId ? JSON.stringify([channelProvider(provider), sessionId]) : null;
const keyPrefix = guid => guid + '\x1f';
const scoped = (prefix, key) => key === null ? null : prefix + key;

function openDatabase(filename) {
  const db = new DatabaseSync(filename, { enableExtensionLoading: false });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF; PRAGMA journal_size_limit=16777216;');
  return db;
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

function writeBucket(queries, dimensions, delta, record) {
  const row = queries.bucket.get(...dimensions);
  const before = row ? JSON.parse(row.counters) : emptyUsageCounters();
  const counters = before.map((value, index) => value + delta[index]);
  if (counters[USAGE_COUNTER.requests] > 0) {
    const encoded = JSON.stringify(counters);
    queries.saveBucket.run(...dimensions, encoded);
    record?.buckets.push([...dimensions, encoded]);
  } else {
    queries.deleteBucket.run(...dimensions);
    record?.deleteBuckets.push(dimensions);
  }
}

export function pluginDatabasePath(root) {
  return path.join(root, 'sync', MAIN_DATABASE);
}

export function replicaDatabasePath(root, owner) {
  if (!validInstallationId(owner)) throw new Error('Invalid primary owner');
  return path.join(root, 'sync', 'replicas', owner + '.db');
}

export function legacyDatabasePath(root, name = MAIN_DATABASE) {
  const modern = path.join(root, 'database', name);
  return lstatSync(modern, { throwIfNoEntry: false }) ? modern : path.join(root, name);
}

export async function cleanupLegacyManager(root) {
  const resolved = path.resolve(root);
  if (resolved === path.parse(resolved).root || resolved === path.resolve(tmpdir())) return;
  const hasFileMarker = LEGACY_MANAGER_MARKERS.some(name => Boolean(lstatSync(path.join(resolved, name), { throwIfNoEntry: false })));
  const hasLegacyBin = Boolean(lstatSync(path.join(resolved, 'bin', 'token_manager.mjs'), { throwIfNoEntry: false }));
  if (!hasFileMarker && !hasLegacyBin) return;
  const isHome = resolved === path.resolve(homedir());
  const targets = [];
  for (const name of LEGACY_MANAGER_ENTRIES) {
    if (name === 'bin') {
      if (!hasLegacyBin) continue;
      const entries = await readdir(path.join(resolved, 'bin'), { withFileTypes: true }).catch(() => null);
      if (!entries || entries.some(entry => !entry.isFile() || !/^[a-z0-9_.-]+\.mjs$/i.test(entry.name))) continue;
    } else if (name === 'bundles') {
      if (!lstatSync(path.join(resolved, 'release-bundle.json'), { throwIfNoEntry: false }) &&
          !lstatSync(path.join(resolved, 'bundle-version'), { throwIfNoEntry: false })) continue;
      if (isHome) {
        const entries = await readdir(path.join(resolved, 'bundles'), { withFileTypes: true }).catch(() => null);
        if (!entries || !entries.some(entry => entry.isDirectory() &&
            Boolean(lstatSync(path.join(resolved, 'bundles', entry.name, 'token_manager.mjs'), { throwIfNoEntry: false })))) continue;
      }
    }
    targets.push(name);
  }
  await Promise.all(targets.map(name =>
    rm(path.join(resolved, name), { recursive: true, force: true }).catch(() => {})));
}

export function adoptLocalPrimaryId(root, fallbackDeviceGuid) {
  const filename = pluginDatabasePath(root);
  if (!lstatSync(filename, { throwIfNoEntry: false })?.isFile()) return null;
  let localGuid = validInstallationId(fallbackDeviceGuid) ? fallbackDeviceGuid : null;
  try {
    const saved = readFileSync(path.join(root, 'device-guid'), 'utf8').trim();
    if (validInstallationId(saved)) localGuid = saved;
  } catch {}
  if (!localGuid) return null;
  let db;
  try {
    db = openReadonlyDatabase(filename, 5000);
    const get = db.prepare('SELECT value FROM settings WHERE key = ?');
    const owner = JSON.parse(get.get('primaryId')?.value ?? 'null');
    const guid = JSON.parse(get.get('deviceGuid')?.value ?? 'null');
    return guid === localGuid && validInstallationId(owner) ? owner : null;
  } catch { return null; }
  finally { db?.close(); }
}

export class PluginDatabaseReinitialized extends Error {
  constructor() {
    super('The local usage database was reinitialized');
  }
}

export function openPluginDatabase(root, { owner, deviceGuid, timeZone, now = Date.now } = {}) {
  if (!validInstallationId(owner)) throw new Error('Invalid plugin database owner');
  const filename = pluginDatabasePath(root);
  const fileIdentity = () => statSync(filename, { bigint: true, throwIfNoEntry: false });
  const snapshots = new Set();
  const minSnapshotRevision = () => {
    let lowest = null;
    for (const entry of snapshots) {
      if (lowest === null || entry.revision < lowest) lowest = entry.revision;
    }
    return lowest;
  };
  let database, identity, closed = false, generation = 0, revisionFloor = 0;

  function ensureCurrent(expectedGeneration) {
    if (closed) throw new Error('The local usage database is closed');
    const file = fileIdentity();
    if (!database || !file || file.dev !== identity.dev || file.ino !== identity.ino) {
      if (database) {
        deviceGuid = database.deviceGuid;
        timeZone = database.calendar.timeZone;
        // A rebuilt primary must supersede every replica of the previous database.
        revisionFloor = database.revision + 1;
        for (const entry of [...snapshots]) entry.close();
        database.close();
        database = undefined;
      }
      const reopened = initializePrimary(root, filename, { owner, deviceGuid, timeZone, now, revisionFloor, minSnapshotRevision });
      try {
        identity = fileIdentity();
        if (!identity) throw new Error('The local usage database disappeared during initialization');
      } catch (error) {
        reopened.close();
        throw error;
      }
      database = reopened;
      generation++;
    }
    if (expectedGeneration !== undefined && expectedGeneration !== generation) throw new PluginDatabaseReinitialized();
    return generation;
  }

  function current() {
    if (!database) ensureCurrent();
    return database;
  }

  function forWrite() {
    ensureCurrent();
    return database;
  }

  ensureCurrent();
  return {
    get deviceGuid() { return current().deviceGuid; },
    get calendar() { return current().calendar; },
    get generation() { return generation; },
    ensureCurrent,
    setting: (...args) => current().setting(...args),
    saveSetting(key, value, expectedGeneration, options) {
      ensureCurrent(expectedGeneration);
      database.saveSetting(key, value, options);
    },
    setTimeZone: (...args) => forWrite().setTimeZone(...args),
    finishScan(at, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      database.finishScan(at);
    },
    register(guid, platform, zone, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.register(guid, platform, zone);
    },
    retireDevice(guid, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.retireDevice(guid);
    },
    importHistory(guid, sourceFile, platform, dailyFile, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.importHistory(guid, sourceFile, platform, dailyFile);
    },
    retainArchive: (...args) => forWrite().retainArchive(...args),
    archived: () => current().archived(),
    archiveRelays: guid => current().archiveRelays(guid),
    devices: () => current().devices(),
    readSyncBatch: (...args) => current().readSyncBatch(...args),
    openSyncSnapshot(expectedGeneration) {
      ensureCurrent(expectedGeneration);
      const expectedDbGeneration = database.setting('generation');
      const snapshotDb = openReadonlyDatabase(filename, 5000);
      try {
        snapshotDb.exec('BEGIN');
        const get = snapshotDb.prepare('SELECT value FROM settings WHERE key = ?');
        const snapshotOwner = JSON.parse(get.get('primaryId')?.value ?? 'null');
        const snapshotGeneration = JSON.parse(get.get('generation')?.value ?? 'null');
        const snapshotRevision = JSON.parse(get.get('revision')?.value ?? '0');
        ensureCurrent(expectedGeneration);
        if (snapshotOwner !== owner || typeof snapshotGeneration !== 'string' || !snapshotGeneration ||
            snapshotGeneration !== expectedDbGeneration || !Number.isSafeInteger(snapshotRevision) || snapshotRevision < 0) {
          throw new Error('The local usage database snapshot is invalid');
        }
        const readBatch = prepareSyncReader(snapshotDb);
        let snapClosed = false;
        const entry = {
          revision: snapshotRevision,
          close() {
            if (snapClosed) return;
            snapClosed = true;
            snapshots.delete(entry);
            try { if (snapshotDb.isTransaction) snapshotDb.exec('COMMIT'); } catch {}
            snapshotDb.close();
            if (snapshots.size === 0 && database && !closed) {
              try { database.checkpoint(); } catch {}
            }
          }
        };
        snapshots.add(entry);
        return {
          owner: snapshotOwner,
          dbGeneration: snapshotGeneration,
          revision: snapshotRevision,
          get closed() { return snapClosed; },
          readSyncBatch: (...args) => readBatch(...args),
          close: entry.close
        };
      } catch (error) {
        try { if (snapshotDb.isTransaction) snapshotDb.exec('ROLLBACK'); } catch {}
        snapshotDb.close();
        throw error;
      }
    },
    changesSince: revision => current().changesSince(revision),
    view(guid) {
      const view = current().view(guid);
      if (!view) return;
      const openedAt = generation;
      return {
        ...view,
        get calendar() { return view.calendar; },
        commitSource(...args) {
          ensureCurrent(openedAt);
          return view.commitSource(...args);
        }
      };
    },
    close() {
      closed = true;
      for (const entry of [...snapshots]) entry.close();
      database?.close();
      database = undefined;
    }
  };
}

function initializePrimary(root, filename, { owner, deviceGuid, timeZone, now, revisionFloor, minSnapshotRevision }) {
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  if (lstatSync(filename, { throwIfNoEntry: false })) {
    const previous = openReadonlyDatabase(filename);
    try {
      const hasSchema = previous.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
      if (hasSchema && previous.prepare("SELECT value FROM settings WHERE key = 'primaryId'").get()?.value !== JSON.stringify(owner)) {
        throw new Error('This database belongs to another plugin instance');
      }
    } finally { previous.close(); }
  }
  const main = openDatabase(filename);
  try {
    const guid = readDeviceGuid(root, deviceGuid);
    return initializeDatabase(main, guid, timeZone, now, owner, revisionFloor, minSnapshotRevision);
  } catch (error) {
    main.close();
    throw error;
  }
}

export function createSchema(main) {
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
  source: 'SELECT stamp FROM scan_progress WHERE source = ?',
  cursor: 'INSERT OR REPLACE INTO scan_progress VALUES (?, ?, ?)',
  seen: 'SELECT day FROM seen WHERE id = ?',
  remember: 'INSERT OR REPLACE INTO seen VALUES (?, ?)',
  detail: 'SELECT record FROM details WHERE id = ?',
  addDetail: 'INSERT OR REPLACE INTO details VALUES (?, ?, ?, ?)',
  channelDetail: 'INSERT INTO detail_channels VALUES (?, ?, ?, ?)',
  channelByCwd: `SELECT c.id, c.at, d.record FROM detail_channels AS c JOIN details AS d USING (id)
    WHERE c.cwd = ? ORDER BY c.at DESC, c.id LIMIT 100`,
  channelBySession: `SELECT c.id, c.at, d.record FROM detail_channels AS c JOIN details AS d USING (id)
    WHERE c.session = ? ORDER BY c.at DESC, c.id LIMIT 100`,
  bucket: 'SELECT counters FROM buckets WHERE kind=? AND day=? AND at=? AND project=? AND provider=? AND model=?',
  saveBucket: 'INSERT OR REPLACE INTO buckets VALUES (?, ?, ?, ?, ?, ?, ?)',
  deleteBucket: 'DELETE FROM buckets WHERE kind=? AND day=? AND at=? AND project=? AND provider=? AND model=?'
};

function initializeDatabase(main, guid, timeZone, now, owner, revisionFloor, minSnapshotRevision = () => null) {
  let m, calendar, priorLocalGuid = null;
  const setting = (key, fallback) => {
    const row = m.setting.get(key);
    return row ? JSON.parse(row.value) : fallback;
  };
  let activeSettings = null;
  const pendingSettings = new Map();
  const saveSetting = (key, value, { sync = false } = {}) => {
    if (sync && !activeSettings) {
      runChangeTransaction(() => {
        saveSetting(key, value);
        return true;
      });
      return;
    }
    const encoded = JSON.stringify(value);
    m.save.run(key, encoded);
    if (key !== 'revision') (activeSettings ?? pendingSettings).set(key, encoded);
  };

  function indexDetail(id, at, record, prefix = '', platform, change) {
    const cwd = scoped(prefix, normalizeComparePath(record.cwd, platform));
    const session = scoped(prefix, sessionKey(record));
    m.channelDetail.run(id, cwd, session, at);
    change?.detail_channels.push([id, cwd, session, at]);
  }

  withTransaction(main, () => {
    createSchema(main);
    m = prepare(main, usageQueries);
    calendar = calendarFor(setting('timeZone', timeZone));
    const generation = setting('generation');
    const version = setting('version');
    if (version === undefined && !generation && setting('primaryId') === undefined) {
      saveSetting('timeZone', calendar.timeZone);
      saveSetting('generation', randomUUID());
      saveSetting('version', DATABASE_VERSION);
      saveSetting('primaryId', owner);
    } else if (setting('primaryId') !== owner || version !== DATABASE_VERSION) {
      throw new Error('This database belongs to another plugin instance');
    }
    if (setting('revision', -1) < revisionFloor) saveSetting('revision', revisionFloor);
    const previousGuid = setting('deviceGuid');
    if (validInstallationId(previousGuid) && previousGuid !== guid) priorLocalGuid = previousGuid;
    saveSetting('deviceGuid', guid);
  });

  let revision = setting('revision', 0);
  let deltaBase = revision;
  const changeLog = [];

  function runChangeTransaction(body, { fullSync = false } = {}) {
    const change = {
      settings: [], scan_progress: [], seen: [], details: [], detail_channels: [],
      buckets: [], deleteBuckets: [], prunes: [], retires: []
    };
    const txSettings = new Map();
    let nextRevision = null;
    activeSettings = txSettings;
    try {
      withTransaction(main, () => {
        const bumped = body(change);
        if (bumped) {
          nextRevision = setting('revision', 0) + 1;
          m.save.run('revision', JSON.stringify(nextRevision));
        }
      });
    } finally {
      activeSettings = null;
    }
    if (nextRevision === null) {
      for (const [key, value] of txSettings) pendingSettings.set(key, value);
      return;
    }
    revision = nextRevision;
    const mergedSettings = new Map(pendingSettings);
    for (const [key, value] of txSettings) mergedSettings.set(key, value);
    pendingSettings.clear();
    if (fullSync) {
      changeLog.length = 0;
      deltaBase = nextRevision;
      return;
    }
    change.settings = [...mergedSettings.entries()];
    const rowCount = change.settings.length + change.scan_progress.length + change.seen.length +
      change.details.length + change.detail_channels.length + change.buckets.length + change.deleteBuckets.length;
    const pinnedRevision = minSnapshotRevision();
    const maxRows = pinnedRevision !== null ? MAX_PINNED_CHANGE_ROWS : MAX_CHANGE_ROWS;
    if (rowCount > maxRows) {
      changeLog.length = 0;
      deltaBase = nextRevision;
      return;
    }
    changeLog.push({ revision: nextRevision, ...change });
    const maxEntries = pinnedRevision !== null ? MAX_PINNED_CHANGE_LOG : MAX_CHANGE_LOG;
    while (changeLog.length > MAX_CHANGE_LOG) {
      if (pinnedRevision !== null && changeLog.length <= maxEntries && changeLog[0].revision > pinnedRevision) break;
      changeLog.shift();
      deltaBase = changeLog[0].revision - 1;
    }
  }

  function setTimeZone(timeZone) {
    const next = calendarFor(timeZone);
    if (next.timeZone === calendar.timeZone) return false;
    const plan = views.planReprojection(next);
    if (!plan) return false;
    runChangeTransaction(change => {
      plan.apply(change);
      saveSetting('timeZone', next.timeZone);
      return true;
    });
    plan.commit();
    calendar = next;
    return true;
  }

  function saveDetail(id, day, record, body, prefix, platform, change) {
    m.addDetail.run(id, day, record.completedAt, body);
    change?.details.push([id, day, record.completedAt, body]);
    indexDetail(id, record.completedAt, record, prefix, platform, change);
  }

  function commitSource(source, stamp, records, at = now(), prefix = '', sourceCalendar = calendar, platform) {
    const firstDay = sourceCalendar.dayAgo(at, RETENTION_DAYS - 1);
    const today = sourceCalendar.day(at);
    runChangeTransaction(change => {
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
            change.seen.push([other, day + '~']);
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
            saveDetail(id, day, record, body, prefix, platform, change);
            changed = true;
          }
          continue;
        }
        if (priorRecord) addBucket(buckets, sourceCalendar, priorRecord, -1, prefix);
        m.remember.run(id, day);
        change.seen.push([id, day]);
        saveDetail(id, day, record, body, prefix, platform, change);
        addBucket(buckets, sourceCalendar, record, 1, prefix);
        changed = true;
      }
      for (const { dimensions, counters } of buckets.values()) writeBucket(m, dimensions, counters, change);
      const sourceKey = prefix + source;
      if (stamp !== null && m.source.get(sourceKey)?.stamp !== stamp) {
        m.cursor.run(sourceKey, stamp, at);
        change.scan_progress.push([sourceKey, stamp, at]);
        changed = true;
      }
      return changed;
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

  const readSyncBatch = prepareSyncReader(main);

  function changesSince(fromRevision) {
    const current = setting('revision', 0);
    if (fromRevision === current) return [];
    if (!Number.isSafeInteger(fromRevision) || fromRevision < deltaBase || fromRevision > current) return null;
    return changeLog.filter(item => item.revision > fromRevision);
  }

  const db = {
    deviceGuid: guid, get calendar() { return calendar; }, setting, saveSetting, setTimeZone,
    get revision() { return revision; },
    finishScan: (at = now()) => db.pruneDevices(at),
    readSyncBatch, changesSince,
    checkpoint() { main.exec('PRAGMA wal_checkpoint(TRUNCATE)'); },
    close() { main.close(); }
  };
  const views = pluginDatabaseViews(main, m, db, { commitSource, indexDetail, runChangeTransaction, channelDetails });
  Object.assign(db, views);
  if (priorLocalGuid) db.retireDevice(priorLocalGuid);
  return db;
}

function prepareSyncReader(connection) {
  const syncQueries = {
    settings: {
      first: connection.prepare("SELECT key, value FROM settings WHERE key <> 'revision' ORDER BY key LIMIT ?"),
      next: connection.prepare("SELECT key, value FROM settings WHERE key <> 'revision' AND key > ? ORDER BY key LIMIT ?"),
      row: r => [r.key, r.value], cursor: r => r.key
    },
    scan_progress: {
      first: connection.prepare('SELECT source, stamp, scanned_at FROM scan_progress ORDER BY source LIMIT ?'),
      next: connection.prepare('SELECT source, stamp, scanned_at FROM scan_progress WHERE source > ? ORDER BY source LIMIT ?'),
      row: r => [r.source, r.stamp, r.scanned_at], cursor: r => r.source
    },
    buckets: {
      first: connection.prepare('SELECT kind, day, at, project, provider, model, counters FROM buckets ORDER BY kind, day, at, project, provider, model LIMIT ?'),
      next: connection.prepare('SELECT kind, day, at, project, provider, model, counters FROM buckets WHERE (kind, day, at, project, provider, model) > (?, ?, ?, ?, ?, ?) ORDER BY kind, day, at, project, provider, model LIMIT ?'),
      row: r => [r.kind, r.day, r.at, r.project, r.provider, r.model, r.counters],
      cursor: r => [r.kind, r.day, r.at, r.project, r.provider, r.model]
    },
    seen: {
      first: connection.prepare('SELECT id, day FROM seen ORDER BY id LIMIT ?'),
      next: connection.prepare('SELECT id, day FROM seen WHERE id > ? ORDER BY id LIMIT ?'),
      row: r => [r.id, r.day], cursor: r => r.id
    },
    details: {
      first: connection.prepare('SELECT id, day, at, record FROM details ORDER BY id LIMIT ?'),
      next: connection.prepare('SELECT id, day, at, record FROM details WHERE id > ? ORDER BY id LIMIT ?'),
      row: r => [r.id, r.day, r.at, r.record], cursor: r => r.id
    },
    detail_channels: {
      first: connection.prepare('SELECT id, cwd, session, at FROM detail_channels ORDER BY id LIMIT ?'),
      next: connection.prepare('SELECT id, cwd, session, at FROM detail_channels WHERE id > ? ORDER BY id LIMIT ?'),
      row: r => [r.id, r.cwd, r.session, r.at], cursor: r => r.id
    }
  };
  return function readSyncBatch(table, cursor = null, limit = 500, maxBytes = MAX_SYNC_BATCH_BYTES) {
    const query = syncQueries[table];
    if (!query) throw new Error('Unknown sync table');
    const fetched = cursor === null
      ? query.first.all(limit)
      : Array.isArray(cursor) ? query.next.all(...cursor, limit) : query.next.all(cursor, limit);
    const rows = [];
    let bytes = 0, last = null, truncated = false;
    for (const item of fetched) {
      const tuple = query.row(item);
      const size = JSON.stringify(tuple).length;
      if (rows.length && bytes + size > maxBytes) {
        truncated = true;
        break;
      }
      rows.push(tuple);
      bytes += size;
      last = item;
    }
    return { rows, nextCursor: last ? query.cursor(last) : cursor, done: !truncated && fetched.length < limit };
  };
}

function pluginDatabaseViews(main, m, db, ops) {
  const sources = new Map(Object.entries(db.setting('sources', {})));
  const archives = db.setting('archivedDevices', []);
  const range = guid => [keyPrefix(guid), guid + '\x20'];
  const details = main.prepare('SELECT record FROM details WHERE at >= ? AND id >= ? AND id < ? ORDER BY at DESC, id');
  const buckets = main.prepare(`SELECT day, at, project, provider, model, counters FROM buckets
    WHERE kind=? AND day>=? AND project>=? AND project<? ORDER BY day, at, project, provider, model`);
  const cursors = main.prepare('SELECT source, stamp FROM scan_progress WHERE source>=? AND source<?');
  // Older details stay only while they are among the newest requests of a folder or session.
  const pruneDetails = main.prepare(PRUNE_DETAILS_SQL);
  const pruneBuckets = main.prepare('DELETE FROM buckets WHERE kind=? AND day<? AND project>=? AND project<?');
  const pruneSeen = main.prepare('DELETE FROM seen WHERE day<? AND id>=? AND id<?');
  const pruneCursors = main.prepare('DELETE FROM scan_progress WHERE scanned_at<? AND source>=? AND source<?');
  const retireBuckets = main.prepare('DELETE FROM buckets WHERE project>=? AND project<?');
  const retireSeen = main.prepare('DELETE FROM seen WHERE id>=? AND id<?');
  const retireDetails = main.prepare('DELETE FROM details WHERE id>=? AND id<?');
  const retireCursors = main.prepare('DELETE FROM scan_progress WHERE source>=? AND source<?');
  const deleteSetting = main.prepare('DELETE FROM settings WHERE key = ?');
  const deviceBuckets = main.prepare('SELECT kind, day, at, project, provider, model FROM buckets WHERE project>=? AND project<?');
  const pruned = new Map();

  function planReprojection(nextCalendar) {
    const updates = [];
    for (const [guid, source] of sources) {
      if (source.timeZone === nextCalendar.timeZone) continue;
      const projected = inStatisticsTimeZone(view(guid), nextCalendar);
      if (!projected) return null;
      updates.push({
        guid,
        nextSource: { ...source, timeZone: nextCalendar.timeZone },
        days: projected.buckets(0),
        hours: projected.buckets(1)
      });
    }
    return {
      apply(change) {
        if (!updates.length) return;
        const nextSources = Object.fromEntries(sources);
        for (const { guid, nextSource, days, hours } of updates) {
          const limits = range(guid);
          const prefix = keyPrefix(guid);
          for (const row of deviceBuckets.all(...limits)) {
            const dims = [row.kind, row.day, row.at, row.project, row.provider, row.model];
            m.deleteBucket.run(...dims);
            change.deleteBuckets.push(dims);
          }
          for (const [kind, rows] of [[0, days], [1, hours]]) {
            for (const row of rows) {
              const encoded = JSON.stringify(row.counters);
              const project = prefix + row.project;
              m.saveBucket.run(kind, row.day, row.at, project, row.provider, row.model, encoded);
              change.buckets.push([kind, row.day, row.at, project, row.provider, row.model, encoded]);
            }
          }
          nextSources[guid] = nextSource;
        }
        db.saveSetting('sources', nextSources);
      },
      commit() {
        for (const { guid, nextSource } of updates) {
          sources.set(guid, nextSource);
          pruned.delete(guid);
        }
      }
    };
  }

  function pruneDevices(at) {
    for (const [guid, source] of sources) {
      const calendar = calendarFor(source.timeZone);
      const today = calendar.day(at);
      if (pruned.get(guid) === today) continue;
      const limits = range(guid);
      const firstDay = calendar.dayAgo(at, RETENTION_DAYS - 1);
      const detailDay = calendar.dayAgo(at, DETAIL_DAYS - 1);
      const cursorCutoff = Date.parse(firstDay + 'T00:00:00Z') - DAY_MS;
      ops.runChangeTransaction(change => {
        const count = pruneBuckets.run(0, firstDay, ...limits).changes + pruneBuckets.run(1, firstDay, ...limits).changes +
          pruneSeen.run(firstDay, ...limits).changes +
          pruneDetails.run(...limits, detailDay, firstDay).changes +
          pruneCursors.run(cursorCutoff, ...limits).changes;
        if (count) {
          change.prunes.push({ guid, firstDay, detailDay, cursorCutoff });
          return true;
        }
        return false;
      });
      pruned.set(guid, today);
    }
  }

  function register(guid, platform, timeZone = db.calendar.timeZone) {
    if (!validInstallationId(guid)) throw new Error('Invalid source device GUID');
    if (sources.has(guid)) return;
    const next = { platform, timeZone: calendarFor(timeZone).timeZone };
    ops.runChangeTransaction(() => {
      db.saveSetting('sources', { ...Object.fromEntries(sources), [guid]: next });
      return true;
    });
    sources.set(guid, next);
  }

  function view(guid) {
    const source = sources.get(guid);
    if (!source) return;
    const prefix = keyPrefix(guid);
    const limits = range(guid);
    const currentSource = () => sources.get(guid) ?? source;
    const currentCalendar = () => calendarFor(currentSource().timeZone);
    const rowValues = (kind, from) => buckets.all(kind, from, ...limits).map(({ project, counters, ...row }) => ({
      ...row, project: project.slice(prefix.length), counters: JSON.parse(counters)
    }));
    return {
      deviceGuid: guid,
      get calendar() { return currentCalendar(); },
      sourceStamp: key => m.source.get(prefix + key)?.stamp,
      cursors: () => cursors.all(...limits).map(({ source, stamp }) => [source.slice(prefix.length), stamp]),
      commitSource: (key, stamp, records, at) => ops.commitSource(key, stamp, records, at, prefix, currentCalendar(), currentSource().platform),
      details: (from = 0) => details.all(from, ...limits).map(row => JSON.parse(row.record)),
      buckets: (kind, from = '') => rowValues(kind, from),
      channelDetails: (cwd, sessions) => ops.channelDetails(normalizeComparePath(cwd, currentSource().platform), sessions, prefix)
    };
  }

  function retireDevice(guid) {
    if (!validInstallationId(guid) || !sources.has(guid)) return false;
    const limits = range(guid);
    const nextSources = Object.fromEntries([...sources].filter(([id]) => id !== guid));
    ops.runChangeTransaction(change => {
      retireBuckets.run(...limits);
      retireSeen.run(...limits);
      retireDetails.run(...limits);
      retireCursors.run(...limits);
      deleteSetting.run('published:' + guid);
      deleteSetting.run('account:' + guid);
      db.saveSetting('sources', nextSources);
      change.retires.push(guid);
      return true;
    });
    sources.delete(guid);
    pruned.delete(guid);
    return true;
  }

  function importHistory(guid, filename, platform, dailyFile = path.join(path.dirname(filename), DAILY_DATABASE)) {
    if (!lstatSync(filename, { throwIfNoEntry: false })?.isFile()) return false;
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
      ops.runChangeTransaction(() => {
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
        return true;
      }, { fullSync: true });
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
    ops.runChangeTransaction(() => {
      db.saveSetting(key, packet);
      db.saveSetting(relayKey, known);
      db.saveSetting('archivedDevices', next);
      return true;
    });
    archives.splice(0, archives.length, ...next);
  }

  return {
    register, retireDevice, view, importHistory, retainArchive, pruneDevices, planReprojection,
    devices: () => [...sources.keys()],
    archiveRelays: guid => db.setting(`archiveRelays:${guid}`, {}),
    archived: () => archives.filter(guid => !db.setting(`imported:${guid}`)).map(guid => db.setting(`archive:${guid}`))
  };
}

const json = async file => JSON.parse(await readFile(file, 'utf8'));
const remoteDeviceDirectory = root => path.join(root, 'remote_device');
const cacheFilename = (root, deviceGuid, name) => path.join(remoteDeviceDirectory(root), deviceGuid, name + '.json');

const validPersonal = packet => packet && validInstallationId(packet.deviceGuid) &&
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

function keepLatest(packets, key, packet) {
  if ((packets.get(key)?.publishedAt ?? -1) >= packet.publishedAt) return false;
  packets.set(key, packet);
  return true;
}

function rememberRelay(relays, packet) {
  let accounts = relays.get(packet.deviceGuid);
  if (!accounts) relays.set(packet.deviceGuid, accounts = new Map());
  return keepLatest(accounts, packet.accountId, packet);
}

export async function readRemoteDeviceCache(root) {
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
    const packet = await json(path.join(root, file.name)).catch(() => null);
    if (packet?.deviceGuid !== deviceGuid) continue;
    if (account === undefined && validPersonal(packet)) keepLatest(personal, deviceGuid, packet);
    else if (validRelay(packet) && account === String(packet.accountId)) rememberRelay(relays, packet);
  }
  return { personal, relays };
}
