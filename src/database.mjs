import { randomBytes, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setImmediate as yieldToLoop, setTimeout as delay } from 'node:timers/promises';
import { HOUR_MS, USAGE_COUNTER, countUsageRecord, emptyUsageCounters, requestTokens, usageCounterTokens, validInstallationId } from './leaderboard_stats.mjs';
import { computeSpeedMetrics } from './harness_parser.mjs';
import { calendarFor, createTimingIndex, RETENTION_DAYS } from './personal_stats.mjs';
import { harnessFamily as channelProvider, normalizeComparePath, storageRoots } from './harnesses.mjs';
import { checkpointWithoutWaiting, openReadonlyDatabase, openWalDatabase, withTransaction } from './sqlite.mjs';
import { createRequestStore, prepareRequestWriter, prepareRequestPruning, startPruneReader } from './request-store.mjs';

export const DETAIL_DAYS = 32;
export const TOKENS_ROOT = storageRoots().root;
// The first column is the resume cursor, except for the six-column bucket key.
const syncLayout = [
  ['settings', 'key, value'],
  ['scan_progress', 'source, stamp, scanned_at'],
  ['buckets', 'kind, day, at, project, provider, model, counters', 6],
  ['seen', 'id, day'],
  ['details', 'id, day, at, record'],
  ['detail_channels', 'id, cwd, session, at']
];
export const SYNC_TABLES = Object.freeze(syncLayout.map(([table]) => table));
const DATABASE_VERSION = 5;
const LEGACY_DATABASE_VERSION = 3;
export const CHANNEL_DETAILS = 100;
export const CATCH_UP_BATCH_SIZE = 128;
const CATCH_UP_INTERVAL_MS = 3000;
const CATCH_UP_BUDGET_MS = 1500;
const PRUNE_BATCH = 128;
const PRUNE_CHECKPOINT_BATCHES = 16;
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
const MAX_CHANGE_LOG_BYTES = 16 * 1024 * 1024;
const MAX_SINGLE_CHANGE_BYTES = 12 * 1024 * 1024;
const MAX_SYNC_BATCH_BYTES = 512 * 1024;
const MAX_EXPORT_LIMIT = 500;
const MAX_EXPORT_IDS = 2000;
const HEARTBEAT_FLUSH_MS = 30_000;
export const PRUNE_DETAILS_SQL = `DELETE FROM details WHERE id>=? AND id<? AND day < ? AND (day < ? OR id NOT IN (
    SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY cwd ORDER BY at DESC, id) AS n FROM detail_channels WHERE cwd IS NOT NULL)
    WHERE n <= ${CHANNEL_DETAILS}
    UNION ALL SELECT id FROM (SELECT id, row_number() OVER (PARTITION BY session ORDER BY at DESC, id) AS n FROM detail_channels
    WHERE session IS NOT NULL) WHERE n <= ${CHANNEL_DETAILS}))`;
const validTime = value => Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
const sessionKey = ({ provider, sessionId }) => provider && sessionId ? JSON.stringify([channelProvider(provider), sessionId]) : null;
const keyPrefix = guid => guid + '\x1f';
const scoped = (prefix, key) => key === null ? null : prefix + key;

// One clock and one cancellable timer per collection. Never wait in a transaction
// or the merge queue, so foreground work can run during the quiet half of a round.
export function createCatchUpGate(signal) {
  let started, pause;
  return async function waitForHistory() {
    for (;;) {
      signal?.throwIfAborted();
      const now = performance.now();
      started ??= now;
      const elapsed = (now - started) % CATCH_UP_INTERVAL_MS;
      if (elapsed < CATCH_UP_BUDGET_MS) return;
      pause ??= delay(Math.ceil(CATCH_UP_INTERVAL_MS - elapsed), undefined, { signal })
        .finally(() => { pause = undefined; });
      await pause;
    }
  };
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

export function addBucket(buckets, calendar, record, direction, prefix = '') {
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

export function syncStatePath(root) {
  return path.join(root, 'sync', 'sync-state.json');
}

export function syncPeersPath(root) {
  return path.join(root, 'sync', 'sync-peers.json');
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
  const targets = [];
  for (const name of LEGACY_MANAGER_ENTRIES) {
    const candidate = path.join(resolved, name);
    const info = lstatSync(candidate, { throwIfNoEntry: false });
    if (!info || info.isSymbolicLink()) continue;
    if (name === 'bin') {
      if (!hasLegacyBin || !info.isDirectory()) continue;
      const entries = await readdir(path.join(resolved, 'bin'), { withFileTypes: true }).catch(() => null);
      if (!entries || entries.some(entry => !entry.isFile() || !/^[a-z0-9_.-]+\.mjs$/i.test(entry.name))) continue;
    } else if (name === 'bundles') {
      if (!lstatSync(path.join(resolved, 'release-bundle.json'), { throwIfNoEntry: false }) &&
          !lstatSync(path.join(resolved, 'bundle-version'), { throwIfNoEntry: false })) continue;
      // Only remove known manager bundles. A marker file must never authorize deleting
      // an unrelated database (or a directory named like a socket) at startup.
      const entries = await readdir(candidate, { withFileTypes: true }).catch(() => null);
      if (!entries?.length || entries.some(entry => !entry.isDirectory())) continue;
      let recognized = true;
      for (const entry of entries) {
        const files = await readdir(path.join(candidate, entry.name), { withFileTypes: true }).catch(() => null);
        if (!files?.some(file => file.name === 'token_manager.mjs') ||
            files.some(file => !file.isFile() || !/^(?:[a-z0-9_.-]+\.mjs|release-bundle\.json)$/i.test(file.name))) {
          recognized = false;
          break;
        }
      }
      if (!recognized) continue;
    } else if (!info.isFile() && !info.isSocket()) continue;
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
  const api = {
    get deviceGuid() { return current().deviceGuid; },
    get calendar() { return current().calendar; },
    get generation() { return generation; },
    get deltaBase() { return current().deltaBase; },
    ensureCurrent,
    setting: (...args) => current().setting(...args),
    saveSetting(key, value, expectedGeneration, options) {
      ensureCurrent(expectedGeneration);
      database.saveSetting(key, value, options);
    },
    recordScan(guid, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      database.recordScan(guid);
    },
    rotateGeneration(expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.rotateGeneration();
    },
    setTimeZone: (...args) => forWrite().setTimeZone(...args),
    finishScan(at, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      for (const _ of database.pruneDevices(at ?? now())) { /* synchronous callers drain all batches */ }
    },
    async finishScanInBackground(at, expectedGeneration = generation, signal) {
      ensureCurrent(expectedGeneration);
      const batches = database.pruneDevices(at ?? now());
      let reader, restore, result, writes = 0;
      try {
        for (;;) {
          await yieldToLoop(undefined, { signal });
          const step = await serializedMerge(api, () => {
            signal?.throwIfAborted();
            ensureCurrent(expectedGeneration);
            const before = database.revision;
            const step = batches.next(result);
            if (database.revision !== before) writes++;
            return step;
          });
          if (step.done) {
            if (reader && writes) await reader.read(null, true);
            return step.value;
          }
          result = undefined;
          // A normal scan needs no helper. On sustained writes checkpoint between
          // batches so SQLite doesn't have to flush a large WAL in a UI request.
          if (writes >= 2) restore ??= database.deferHistoryCheckpoints();
          const checkpoint = writes >= PRUNE_CHECKPOINT_BATCHES;
          if (step.value || checkpoint) {
            reader ??= startPruneReader(filename, identity);
            result = await reader.read(step.value, checkpoint);
            if (checkpoint) writes = 0;
          }
        }
      } finally {
        restore?.();
        await reader?.close();
      }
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
    dataVersion: () => current().dataVersion(),
    deviceVersion: guid => current().deviceVersion(guid),
    deviceMaxAt: guid => current().deviceMaxAt(guid),
    syncManifest: options => current().syncManifest(options),
    isSyncedDevice: guid => current().isSyncedDevice(guid),
    markDirectDevice(guid, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.markDirectDevice(guid);
    },
    dayDetailCount: (guid, day) => current().dayDetailCount(guid, day),
    dayTokens: (guid, day) => current().dayTokens(guid, day),
    deviceTokens: guid => current().deviceTokens(guid),
    missingDetailIds: (guid, ids) => current().missingDetailIds(guid, ids),
    findDuplicateDevice: remote => current().findDuplicateDevice(remote),
    pruneDuplicateDevices(activeGuids, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.pruneDuplicateDevices(activeGuids);
    },
    beginDeviceFullImport(guid, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.beginDeviceFullImport(guid);
    },
    cancelDeviceFullImport(guid) {
      database?.cancelDeviceFullImport(guid);
    },
    applyDeviceFullBatch(guid, table, rows, platform, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.applyDeviceFullBatch(guid, table, rows, platform);
    },
    finishDeviceFullImport(guid, metadata, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.finishDeviceFullImport(guid, metadata);
    },
    replaceDeviceDay(guid, day, data, metadata, expectedGeneration, options) {
      ensureCurrent(expectedGeneration);
      return database.replaceDeviceDay(guid, day, data, metadata, options);
    },
    mergeDeviceDetails(guid, rows, metadata, expectedGeneration, options) {
      ensureCurrent(expectedGeneration);
      return database.mergeDeviceDetails(guid, rows, metadata, options);
    },
    mergeHistoryBatch(batch, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.mergeHistoryBatch(batch);
    },
    deferHistoryCheckpoints: () => current().deferHistoryCheckpoints(),
    mergeDeviceAliases(guid, rows, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.mergeDeviceAliases(guid, rows);
    },
    syncDeviceMetadata(guid, metadata, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.syncDeviceMetadata(guid, metadata);
    },
    mergeDeviceCursors(guid, rows, options, expectedGeneration) {
      ensureCurrent(expectedGeneration);
      return database.mergeDeviceCursors(guid, rows, options);
    },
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
    view(guid, options) {
      const view = current().view(guid, options);
      if (!view) return;
      const openedAt = generation;
      return {
        ...view,
        get calendar() { return view.calendar; },
        commitSource(...args) {
          ensureCurrent(openedAt);
          return view.commitSource(...args);
        },
        async commitSourceInBatches(key, stamp, records, at, signal, { onFirstBatch, waitForHistory, excluded = [] } = {}) {
          // Only the final transaction advances the cursor. Replaying after
          // cancellation is safe because each request and its totals commit together.
          let changed = false;
          for (let offset = 0; ; offset += CATCH_UP_BATCH_SIZE) {
            if (waitForHistory) await waitForHistory();
            signal.throwIfAborted();
            ensureCurrent(openedAt);
            const last = offset + CATCH_UP_BATCH_SIZE >= Math.max(records.length, excluded.length);
            const batch = offset === 0 && last ? records : records.slice(offset, offset + CATCH_UP_BATCH_SIZE);
            const corrections = excluded.slice(offset, offset + CATCH_UP_BATCH_SIZE);
            if (view.commitSource(key, last ? stamp : null, batch, at, corrections)) changed = true;
            if (last) return changed;
            if (offset === 0 && changed) onFirstBatch?.();
            await yieldToLoop();
          }
        }
      };
    },
    close() {
      closed = true;
      for (const entry of [...snapshots]) entry.close();
      if (!database) return;
      try {
        // Do not reopen a missing primary or flush timestamps into a replacement.
        const file = fileIdentity();
        if (file && file.dev === identity.dev && file.ino === identity.ino) database.flushHeartbeats();
      } finally {
        database.close();
        database = undefined;
      }
    }
  };
  return api;
}

function initializePrimary(root, filename, { owner, deviceGuid, timeZone, now, revisionFloor, minSnapshotRevision }) {
  mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  if (lstatSync(filename, { throwIfNoEntry: false })) {
    const previous = openReadonlyDatabase(filename, 5000);
    try {
      const hasSchema = previous.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
      if (hasSchema) {
        const read = previous.prepare('SELECT value FROM settings WHERE key=?');
        if (read.get('primaryId')?.value !== JSON.stringify(owner) || JSON.parse(read.get('version')?.value ?? 'null') !== DATABASE_VERSION) {
          throw new Error('This database belongs to another plugin instance');
        }
      }
    } finally { previous.close(); }
  }
  const main = openWalDatabase(filename);
  try {
    const guid = readDeviceGuid(root, deviceGuid);
    return initializeDatabase(main, guid, timeZone, now, owner, revisionFloor, minSnapshotRevision);
  } catch (error) {
    main.close();
    throw error;
  }
}

// Keep schema conversion, validation and initial settings in a single transaction.
// Node 22.15 cannot report whether a database is already in a transaction.
export function createSchema(main, initialize) {
  return withTransaction(main, () => {
    main.exec(`
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS scan_progress (source TEXT PRIMARY KEY, stamp TEXT NOT NULL, scanned_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS buckets (
        kind INTEGER NOT NULL, day TEXT NOT NULL, at INTEGER NOT NULL, project TEXT NOT NULL,
        provider TEXT NOT NULL, model TEXT NOT NULL, counters TEXT NOT NULL,
        PRIMARY KEY (kind, day, at, project, provider, model)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS buckets_device_day ON buckets(kind, project, day);
    `);
    const migrated = createRequestStore(main);
    initialize?.();
    return migrated;
  });
}

const usageQueries = {
  setting: 'SELECT value FROM settings WHERE key = ?',
  // Update in place so a heartbeat does not rewrite the settings key index.
  save: `INSERT INTO settings VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value IS NOT excluded.value`,
  source: 'SELECT stamp FROM scan_progress WHERE source = ?',
  cursor: `INSERT INTO scan_progress VALUES (?, ?, ?)
    ON CONFLICT(source) DO UPDATE SET stamp=excluded.stamp, scanned_at=excluded.scanned_at`,
  seen: 'SELECT day FROM seen WHERE id = ?',
  remember: `INSERT INTO request_rows(id, seen_day) VALUES (?, ?)
    ON CONFLICT(id) DO UPDATE SET seen_day=excluded.seen_day WHERE seen_day IS NOT excluded.seen_day`,
  detail: 'SELECT record FROM details WHERE id = ?',
  request: 'SELECT seen_day AS day, record FROM request_rows WHERE id=?',
  removeDetail: 'DELETE FROM details WHERE id=?',
  openCodeDetails: 'SELECT record FROM request_rows WHERE detail_day=? AND id>=? AND id<?',
  openCodeBuckets: `SELECT kind, at, project, provider, model, counters FROM buckets
    WHERE kind IN (0,1) AND day=? AND project>=? AND project<? AND provider IN ('opencode','opencode2')`,
  requestState: 'SELECT seen_day AS day, detail_day IS NOT NULL AS present FROM request_rows WHERE id=?',
  channelByCwd: `SELECT id, channel_at AS at, record FROM request_rows
    WHERE cwd_id = (SELECT key_id FROM channel_keys WHERE value=?) AND detail_day IS NOT NULL
    ORDER BY channel_at DESC, id LIMIT 100`,
  channelBySession: `SELECT id, channel_at AS at, record FROM request_rows
    WHERE session_id = (SELECT key_id FROM channel_keys WHERE value=?) AND detail_day IS NOT NULL
    ORDER BY channel_at DESC, id LIMIT 100`,
  bucket: 'SELECT counters FROM buckets WHERE kind=? AND day=? AND at=? AND project=? AND provider=? AND model=?',
  saveBucket: 'INSERT OR REPLACE INTO buckets VALUES (?, ?, ?, ?, ?, ?, ?)',
  deleteBucket: 'DELETE FROM buckets WHERE kind=? AND day=? AND at=? AND project=? AND provider=? AND model=?'
};

function initializeDatabase(main, guid, timeZone, now, owner, revisionFloor, minSnapshotRevision = () => null) {
  let m, calendar, priorLocalGuid = null;
  // Each open primary owns its timestamps. A rebuild must never inherit pending
  // publications from the old file. Readers still see every successful scan.
  const heartbeats = new Map();
  let firstHeartbeatAt;
  const storedSetting = (key, fallback) => {
    const row = m.setting.get(key);
    return row ? JSON.parse(row.value) : fallback;
  };
  const setting = (key, fallback) => {
    const value = storedSetting(key, fallback);
    const pending = heartbeats.get(key);
    return pending !== undefined && value ? Math.max(value, pending) : value;
  };
  let activeTransaction = null;
  const pendingSettings = new Map();
  const saveSetting = (key, value, { sync = false } = {}) => {
    if (sync && !activeTransaction) {
      runChangeTransaction(() => {
        saveSetting(key, value);
        return true;
      });
      return;
    }
    const encoded = JSON.stringify(value);
    m.save.run(key, encoded);
    if (key !== 'revision') (activeTransaction?.settings ?? pendingSettings).set(key, encoded);
  };

  const migrated = createSchema(main, () => {
    m = prepare(main, usageQueries);
    calendar = calendarFor(setting('timeZone', timeZone));
    const generation = setting('generation');
    const version = setting('version');
    const existed = version !== undefined || Boolean(generation) || setting('primaryId') !== undefined;
    if (!existed) {
      saveSetting('timeZone', calendar.timeZone);
      saveSetting('generation', randomUUID());
      saveSetting('version', DATABASE_VERSION);
      saveSetting('primaryId', owner);
    } else if (setting('primaryId') !== owner || version !== DATABASE_VERSION) {
      throw new Error('This database belongs to another plugin instance');
    }
    if (setting('revision', -1) < revisionFloor) {
      // Reopening an existing database whose revision is behind the prior in-process revisionFloor means
      // the file was replaced with an older backup; rotate generation so peers merge back their newer replica first.
      if (existed) saveSetting('generation', randomUUID());
      saveSetting('revision', revisionFloor);
    }
    const previousGuid = setting('deviceGuid');
    if (validInstallationId(previousGuid) && previousGuid !== guid) priorLocalGuid = previousGuid;
    saveSetting('deviceGuid', guid);
  });

  // Opening an already-current primary must not rewrite the whole database.
  // Free pages are reused by subsequent inserts.
  if (migrated) {
    try { main.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);'); }
    catch (error) {
      if (![5, 6, 13].includes(error.errcode & 0xff)) throw error;
    }
  }
  const writeRequest = prepareRequestWriter(main);
  let revision = setting('revision', 0);
  let deltaBase = revision;
  const changeLog = [];
  const changeSizes = [];
  let changeLogBytes = 0;

  function clearChangeLog(nextBase) {
    changeLog.length = 0;
    changeSizes.length = 0;
    changeLogBytes = 0;
    deltaBase = nextBase;
  }

  function recordScan(deviceGuid) {
    const key = 'published:' + deviceGuid;
    const previous = setting(key, 0);
    const at = now();
    const stamp = Math.max(at, previous + 1);
    if (!previous) {
      // First publication makes this device visible and must reach replicas immediately.
      saveSetting(key, stamp, { sync: true });
      return;
    }
    if (!heartbeats.size) firstHeartbeatAt = at;
    heartbeats.set(key, stamp);
    if (at - firstHeartbeatAt >= HEARTBEAT_FLUSH_MS || at < firstHeartbeatAt) flushHeartbeats();
  }

  function writeHeartbeats() {
    for (const [key, stamp] of heartbeats) {
      // A concurrent merge may have advanced this clock or retired the device.
      const saved = storedSetting(key, 0);
      if (saved && stamp > saved) saveSetting(key, stamp);
    }
  }

  function flushHeartbeats() {
    if (!heartbeats.size) return;
    // One transaction for all devices. An idle heartbeat is not a usage revision.
    runChangeTransaction(() => { writeHeartbeats(); return false; });
    heartbeats.clear();
  }

  function runChangeTransaction(body, { fullSync = false } = {}) {
    const change = {
      settings: [], scan_progress: [], seen: [], details: [], detail_channels: [], deleteDetails: [], dayDeletes: [],
      buckets: [], deleteBuckets: [], prunes: [], retires: []
    };
    const pinnedRevision = minSnapshotRevision();
    const maxRows = pinnedRevision !== null ? MAX_PINNED_CHANGE_ROWS : MAX_CHANGE_ROWS;
    const transaction = { settings: new Map(), maxRows, fullSync, detailChars: 0, channel: null };
    let nextRevision = null;
    activeTransaction = transaction;
    try {
      withTransaction(main, () => {
        const bumped = body(change);
        if (bumped) {
          writeHeartbeats();
          nextRevision = setting('revision', 0) + 1;
          m.save.run('revision', JSON.stringify(nextRevision));
        }
      });
    } finally {
      activeTransaction = null;
    }
    if (nextRevision === null) {
      for (const [key, value] of transaction.settings) pendingSettings.set(key, value);
      return;
    }
    // Clear only after COMMIT. A rolled-back transaction must not lose a scan.
    heartbeats.clear();
    revision = nextRevision;
    const mergedSettings = new Map(pendingSettings);
    for (const [key, value] of transaction.settings) mergedSettings.set(key, value);
    pendingSettings.clear();
    if (transaction.fullSync) {
      clearChangeLog(nextRevision);
      return;
    }
    change.settings = [...mergedSettings.entries()];
    const rowCount = change.settings.length + change.scan_progress.length + change.seen.length +
      change.details.length + change.detail_channels.length + change.deleteDetails.length +
      change.buckets.length + change.deleteBuckets.length;
    if (rowCount > maxRows) {
      clearChangeLog(nextRevision);
      return;
    }
    const entry = { revision: nextRevision, ...change };
    const entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
    if (entryBytes > MAX_SINGLE_CHANGE_BYTES) {
      clearChangeLog(nextRevision);
      return;
    }
    // Consecutive batches of one prune describe the same operation on a replica.
    // Keep its newest revision without evicting the history needed for live sync.
    const last = changeLog.at(-1);
    if (entry.prunes.length && last?.prunes[0] === entry.prunes[0] &&
        !last.settings.length && !entry.settings.length) {
      changeLog.pop();
      changeLogBytes -= changeSizes.pop();
    }
    changeLog.push(entry);
    changeSizes.push(entryBytes);
    changeLogBytes += entryBytes;
    const maxEntries = pinnedRevision !== null ? MAX_PINNED_CHANGE_LOG : MAX_CHANGE_LOG;
    while (changeLog.length > 1 && (changeLogBytes > MAX_CHANGE_LOG_BYTES || changeLog.length > MAX_CHANGE_LOG)) {
      if (changeLogBytes <= MAX_CHANGE_LOG_BYTES && pinnedRevision !== null &&
          deltaBase <= pinnedRevision && changeLog.length <= maxEntries && changeLog[0].revision > pinnedRevision) break;
      changeLog.shift();
      changeLogBytes -= changeSizes.shift();
      deltaBase = changeLog[0].revision - 1;
    }
  }

  function setTimeZone(timeZone) {
    const next = calendarFor(timeZone);
    if (next.timeZone === calendar.timeZone) return false;
    runChangeTransaction(() => {
      saveSetting('timeZone', next.timeZone);
      return true;
    });
    calendar = next;
    return true;
  }

  function saveDetail(row, record, prefix, platform, change, remember = false) {
    const [id, day, at, body] = row;
    const cwd = scoped(prefix, normalizeComparePath(record.cwd, platform));
    const session = scoped(prefix, sessionKey(record));
    activeTransaction.channel = writeRequest(id, remember ? day : null, day, at, body, cwd, session, activeTransaction.channel);
    if (!change || activeTransaction.fullSync) return;
    // Stop retaining duplicate payloads as soon as this commit cannot fit in the
    // delta log. The database still receives every row. A pinned snapshot keeps
    // its larger limit, and the final byte check includes escaping and metadata.
    activeTransaction.detailChars += body.length;
    if (change.seen.length + change.details.length * 2 + (remember ? 3 : 2) > activeTransaction.maxRows ||
        activeTransaction.detailChars > MAX_SINGLE_CHANGE_BYTES) {
      activeTransaction.fullSync = true;
      change.seen.length = change.details.length = change.detail_channels.length = 0;
      return;
    }
    if (remember) change.seen.push([id, day]);
    change.details.push(row);
    change.detail_channels.push([id, cwd, session, at]);
  }

  // Older OpenCode totals used completion time. When an import restores
  // pruned rows, their original hour can differ from the new start time.
  // Only rebuild hours for a group whose whole day is accounted for.
  function alignOpenCodeHours(day, prefix, sourceCalendar, deltas) {
    const expected = new Map(), stored = new Map();
    const start = prefix + '["opencode';
    for (const { record } of m.openCodeDetails.iterate(day, start, start + '\uffff')) {
      const row = JSON.parse(record);
      if (row.provider === 'opencode' || row.provider === 'opencode2') addBucket(expected, sourceCalendar, row, 1, prefix);
    }
    for (const row of m.openCodeBuckets.iterate(day, prefix, prefix + '\uffff')) {
      const dims = [row.kind, day, row.at, row.project, row.provider, row.model];
      stored.set(JSON.stringify(dims), { dimensions: dims, counters: JSON.parse(row.counters) });
    }
    const zero = emptyUsageCounters();
    for (const key of new Set([...stored.keys(), ...expected.keys(), ...deltas.keys()])) {
      const { dimensions } = stored.get(key) ?? expected.get(key) ?? deltas.get(key);
      const [kind, date, , project, provider, model] = dimensions;
      if (!kind || date !== day || (provider !== 'opencode' && provider !== 'opencode2')) continue;
      const daily = JSON.stringify([0, day, 0, project, provider, model]);
      const before = stored.get(daily)?.counters ?? zero, pending = deltas.get(daily)?.counters ?? zero;
      const complete = expected.get(daily)?.counters ?? zero;
      if (complete.slice(0, 5).some((value, i) => before[i] + pending[i] !== value)) continue;
      const prior = stored.get(key)?.counters ?? zero, target = expected.get(key)?.counters ?? zero;
      const counters = target.map((value, i) => value - prior[i]);
      if (counters.some(value => Math.abs(value) > 1e-7)) deltas.set(key, { dimensions, counters });
      else deltas.delete(key);
    }
  }

  function commitSource(source, stamp, records, at = now(), prefix = '', sourceCalendar = calendar, platform, excluded = [], timingChanges) {
    const firstDay = sourceCalendar.dayAgo(at, RETENTION_DAYS - 1);
    const today = sourceCalendar.day(at);
    let dataChanged = false;
    runChangeTransaction(change => {
      const buckets = new Map();
      let changed = false;
      let maxCompletedAt = 0;
      const migratedDays = new Set();
      // Preserve a non-counting alias so a stale replica cannot resurrect a
      // rejected step or the frozen v1 copy of a migrated OpenCode request.
      function retract(id, provider, sessionId, fallback) {
        const prior = m.request.get(id);
        if (!prior?.day || prior.day.endsWith('~')) return;
        const original = prior.record ? JSON.parse(prior.record) : fallback;
        if (original?.provider !== provider || original.sessionId !== sessionId) return;
        if (!prior.record) {
          // For pruned details the frozen v1 row is the only possible evidence.
          // Check both corresponding aggregates before subtracting any counters.
          if (!validTime(original.completedAt) || sourceCalendar.day(original.completedAt) !== prior.day) return;
          const deduction = new Map();
          addBucket(deduction, sourceCalendar, original, 1, prefix);
          for (const [key, { dimensions, counters }] of deduction) {
            const stored = m.bucket.get(...dimensions);
            if (!stored) return;
            const existing = JSON.parse(stored.counters), pending = buckets.get(key)?.counters;
            if (counters.some((value, i) => existing[i] + (pending?.[i] ?? 0) + 1e-7 < value)) return;
          }
        }
        addBucket(buckets, sourceCalendar, original, -1, prefix);
        if (prior.record) {
          timingChanges?.push([original, -1]);
          m.removeDetail.run(id);
          change.deleteDetails.push(id);
        }
        if (fallback) migratedDays.add(prior.day);
        m.remember.run(id, prior.day + '~');
        change.seen.push([id, prior.day + '~']);
        changed = dataChanged = true;
      }
      for (const { sessionId, step } of excluded) {
        if (!sessionId || typeof sessionId !== 'string' || !Number.isSafeInteger(step) || step < 0) continue;
        const id = prefix + JSON.stringify(['antigravity', sessionId, 'antigravity_session:' + step]);
        retract(id, 'antigravity', sessionId);
      }
      for (const sourceRecord of records) {
        let record = sourceRecord;
        if (!record || !validTime(record.completedAt) || typeof record.id !== 'string' || !record.id ||
            typeof record.provider !== 'string' || !record.provider) continue;
        const day = sourceCalendar.day(record.completedAt);
        if (day < firstDay || day > today) continue;
        if (record.provider === 'opencode2' && record.openCodeV1) {
          const { openCodeV1: old, ...current } = record;
          if (old.id === current.id && old.sessionId === current.sessionId && old.createdAtSec === current.createdAtSec) {
            retract(prefix + JSON.stringify(['opencode', old.id]), 'opencode', current.sessionId, old);
          }
          record = current;
        }
        let id = prefix + JSON.stringify([record.provider, ...(record.provider === 'antigravity' ? [record.sessionId ?? ''] : []), record.id]);
        let previous = m.request.get(id);
        // A later DONE update may legitimately replace an earlier rejected step.
        if (record.provider === 'antigravity' && previous?.day?.endsWith('~')) previous = undefined;
        if (typeof record.alternateId === 'string' && record.alternateId && record.alternateId !== record.id) {
          const { alternateId, ...details } = record;
          const alternateKey = prefix + JSON.stringify([record.provider, ...(record.provider === 'antigravity' ? [record.sessionId ?? ''] : []), alternateId]);
          let otherRequest = m.request.get(alternateKey);
          let other = alternateKey;
          record = details;
          // Remember both source IDs in the same transaction as the usage; '~' marks the alias.
          if (previous?.record == null && (otherRequest?.record != null || (previous?.day == null && otherRequest?.day != null))) {
            other = id;
            id = alternateKey;
            [previous, otherRequest] = [otherRequest, previous];
            record.id = alternateId;
          }
          if (otherRequest?.day == null) {
            m.remember.run(other, day + '~');
            if (!activeTransaction.fullSync) change.seen.push([other, day + '~']);
            changed = true;
            dataChanged = true;
          }
        }
        let body = JSON.stringify(record);
        if (previous?.record === body) continue;
        const priorRecord = previous?.record != null ? JSON.parse(previous.record) : null;
        if (record.provider === 'antigravity' && priorRecord) {
          // A temporarily unavailable native store must not erase known timings or a known model.
          if (!record.model && priorRecord.model) record = { ...record, model: priorRecord.model };
          if (!record.durationMs && priorRecord.durationMs) {
            record = { ...record, durationMs: priorRecord.durationMs, firstTokenMs: priorRecord.firstTokenMs };
            Object.assign(record, computeSpeedMetrics(record));
          }
          body = JSON.stringify(record);
          if (previous.record === body) continue;
        }
        if (record.dataSource === 'claude_desktop_ledger' && priorRecord?.dataSource === 'claude_desktop_audit') continue;
        if (record.completedAt > maxCompletedAt) maxCompletedAt = record.completedAt;
        // A counted request whose detail was pruned only gets its detail back; an alias stays hidden.
        if (previous?.record == null && previous?.day != null) {
          if (!previous.day.endsWith('~')) {
            saveDetail([id, day, record.completedAt, body], record, prefix, platform, change);
            timingChanges?.push([record, 1]);
            changed = true;
            dataChanged = true;
          }
          continue;
        }
        if (priorRecord) {
          addBucket(buckets, sourceCalendar, priorRecord, -1, prefix);
          timingChanges?.push([priorRecord, -1]);
        }
        timingChanges?.push([record, 1]);
        saveDetail([id, day, record.completedAt, body], record, prefix, platform, change, true);
        addBucket(buckets, sourceCalendar, record, 1, prefix);
        changed = true;
        dataChanged = true;
      }
      for (const day of migratedDays) alignOpenCodeHours(day, prefix, sourceCalendar, buckets);
      for (const { dimensions, counters } of buckets.values()) writeBucket(m, dimensions, counters, change);
      const sourceKey = prefix + source;
      if (stamp !== null && m.source.get(sourceKey)?.stamp !== stamp) {
        m.cursor.run(sourceKey, stamp, at);
        change.scan_progress.push([sourceKey, stamp, at]);
        changed = true;
      }
      // Keep published:<guid> at least as new as the latest committed request in the same transaction
      // so replicas never receive rows newer than published:<guid>, without adding an extra revision bump.
      if (changed && prefix && maxCompletedAt > 0) {
        const deviceGuid = prefix.slice(0, -1);
        const prevPub = setting('published:' + deviceGuid, 0);
        if (prevPub > 0 && maxCompletedAt > prevPub) saveSetting('published:' + deviceGuid, maxCompletedAt);
      }
      return changed;
    });
    return dataChanged;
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

  function rotateGeneration() {
    const next = randomUUID();
    runChangeTransaction(() => {
      saveSetting('generation', next);
      return true;
    }, { fullSync: true });
    return next;
  }

  const db = {
    deviceGuid: guid, get calendar() { return calendar; }, setting, saveSetting, recordScan, flushHeartbeats,
    rotateGeneration, setTimeZone,
    get revision() { return revision; },
    get deltaBase() { return deltaBase; },
    readSyncBatch, changesSince,
    deferHistoryCheckpoints() {
      // The history reader runs passive checkpoints between batches. Keep a
      // finite fallback limit if another reader pins the WAL.
      const { wal_autocheckpoint } = main.prepare('PRAGMA wal_autocheckpoint').get();
      main.exec('PRAGMA wal_autocheckpoint=16384');
      return () => { if (main.isOpen) main.exec('PRAGMA wal_autocheckpoint=' + wal_autocheckpoint); };
    },
    checkpoint() { checkpointWithoutWaiting(main); },
    close() { main.close(); }
  };
  const views = pluginDatabaseViews(main, m, db, { commitSource, saveDetail, runChangeTransaction, channelDetails });
  Object.assign(db, views);
  if (priorLocalGuid) db.retireDevice(priorLocalGuid);
  return db;
}

// Select in wire order. Older Node builds return objects in SELECT column order.
function prepareTuples(db, sql) {
  const statement = db.prepare(sql);
  statement.setReturnArrays?.(true);
  return statement;
}

function prepareSyncReader(connection) {
  const syncQueries = new Map();
  for (const [table, columns, keyCount = 1] of syncLayout) {
    const keys = columns.split(', ').slice(0, keyCount);
    const order = keys.join(', ');
    const after = keyCount > 1 ? `(${order}) > (${keys.map(() => '?').join(', ')})` : order + ' > ?';
    const select = `SELECT ${columns} FROM ${table}`;
    const condition = table === 'settings' ? " WHERE key <> 'revision'" : '';
    const limit = ` ORDER BY ${order} LIMIT ?`;
    syncQueries.set(table, {
      first: prepareTuples(connection, select + condition + limit),
      next: prepareTuples(connection, select + condition + (condition ? ' AND ' : ' WHERE ') + after + limit),
      keyCount
    });
  }
  return function readSyncBatch(table, cursor = null, limit = 500, maxBytes = MAX_SYNC_BATCH_BYTES) {
    const query = syncQueries.get(table);
    if (!query) throw new Error('Unknown sync table');
    const fetched = cursor === null
      ? query.first.all(limit)
      : Array.isArray(cursor) ? query.next.all(...cursor, limit) : query.next.all(cursor, limit);
    const rows = [];
    let bytes = 0, last = null, truncated = false;
    for (const item of fetched) {
      const tuple = Array.isArray(item) ? item : Object.values(item);
      const size = JSON.stringify(tuple).length;
      if (rows.length && bytes + size > maxBytes) {
        truncated = true;
        break;
      }
      rows.push(tuple);
      bytes += size;
      last = tuple;
    }
    const nextCursor = last ? (query.keyCount === 1 ? last[0] : last.slice(0, query.keyCount)) : cursor;
    return { rows, nextCursor, done: !truncated && fetched.length < limit };
  };
}

// The short prefix narrows the timestamp index without repeating a whole GUID per
// request. The full range always decides membership, even on a prefix collision.
const deviceDetails = 'substr(id, 1, 4) = substr(?, 1, 4) AND id >= ? AND id < ?';
const maxDetailSql = 'SELECT MAX(at) AS maxAt FROM details WHERE ' + deviceDetails;

function pluginDatabaseViews(main, m, db, ops) {
  const sources = new Map(Object.entries(db.setting('sources', {})));
  const archives = db.setting('archivedDevices', []);
  const range = guid => [keyPrefix(guid), guid + '\x20'];
  const details = prepareTuples(main, `SELECT record FROM details WHERE at >= ? AND ${deviceDetails} ORDER BY at DESC, id`);
  const buckets = main.prepare(`SELECT day, at, project, provider, model, counters FROM buckets
    WHERE kind=? AND project>=? AND project<? AND +day>=?`);
  const cursors = main.prepare('SELECT source, stamp FROM scan_progress WHERE source>=? AND source<?');
  const pruneRequests = prepareRequestPruning(main, CHANNEL_DETAILS, PRUNE_BATCH);
  const pruneBuckets = main.prepare(`DELETE FROM buckets WHERE (kind, day, at, project, provider, model) IN (
    SELECT kind, day, at, project, provider, model FROM buckets
    WHERE kind=? AND day<? AND project>=? AND project<? ORDER BY day, at, project, provider, model LIMIT ?)`);
  const cursorPage = main.prepare('SELECT source, scanned_at FROM scan_progress WHERE source>? AND source<? ORDER BY source LIMIT ?');
  const pruneCursor = main.prepare('DELETE FROM scan_progress WHERE source=?');
  const retireBuckets = main.prepare('DELETE FROM buckets WHERE project>=? AND project<?');
  const retireRequests = main.prepare('DELETE FROM request_rows WHERE id>=? AND id<?');
  const retireCursors = main.prepare('DELETE FROM scan_progress WHERE source>=? AND source<?');
  const deleteSetting = main.prepare('DELETE FROM settings WHERE key = ?');
  const hasDeviceBucket = main.prepare('SELECT 1 FROM buckets WHERE kind IN (0, 1) AND project>=? AND project<? LIMIT 1');
  const maxDetail = main.prepare(maxDetailSql);
  const deviceMaxAt = guid => validInstallationId(guid) ? (maxDetail.get(guid, ...range(guid))?.maxAt ?? 0) : 0;
  const sampleFirstQuery = main.prepare("SELECT s.id, d.at FROM seen AS s LEFT JOIN details AS d ON d.id = s.id WHERE s.id>=? AND s.id<? AND substr(s.day,-1)<>'~' ORDER BY s.id ASC LIMIT 16");
  const sampleLastQuery = main.prepare("SELECT s.id, d.at FROM seen AS s LEFT JOIN details AS d ON d.id = s.id WHERE s.id>=? AND s.id<? AND substr(s.day,-1)<>'~' ORDER BY s.id DESC LIMIT 16");
  const deleteDetailById = main.prepare('DELETE FROM details WHERE id = ?');
  const isSeenSubset = main.prepare(`SELECT 1 FROM seen AS s1
    WHERE s1.id >= ? AND s1.id < ? AND substr(s1.day, -1) <> '~'
    AND NOT EXISTS (SELECT 1 FROM seen AS s2 WHERE s2.id = ? || substr(s1.id, ?)) LIMIT 1`);
  const activeFullImports = new Set();
  const pruned = new Map();
  const deviceVersions = new Map();
  const dataVersion = main.prepare('PRAGMA data_version');
  const manifestDigestCache = new Map();
  const timings = new Map();
  const bumpDevice = (guid, changes) => {
    if (changes) {
      const index = timings.get(guid);
      for (const [record, direction] of changes) index?.update(record, direction);
    } else timings.delete(guid);
    deviceVersions.set(guid, (deviceVersions.get(guid) ?? 0) + 1);
    manifestDigestCache.delete(guid);
  };

  function* pruneDevices(at) {
    let changed = false;
    for (const [guid, source] of sources) {
      const calendar = calendarFor(source.timeZone);
      const today = calendar.day(at);
      if (pruned.get(guid) === today) continue;
      const limits = range(guid);
      const firstDay = calendar.dayAgo(at, RETENTION_DAYS - 1);
      const detailDay = calendar.dayAgo(at, DETAIL_DAYS - 1);
      const cursorCutoff = Date.parse(firstDay + 'T00:00:00Z') - DAY_MS;
      const plan = { guid, firstDay, detailDay, cursorCutoff };
      pruned.set(guid, plan);
      function commit(remove) {
        // A replacement, retirement or new import invalidates this device's cursor.
        if (pruned.get(guid) !== plan) return 0;
        let count;
        ops.runChangeTransaction(change => {
          count = remove();
          if (count) change.prunes.push(plan);
          return count;
        });
        if (count) {
          changed = true;
          bumpDevice(guid);
        }
        return count;
      }
      for (const kind of [0, 1]) {
        while (commit(() => pruneBuckets.run(kind, firstDay, ...limits, PRUNE_BATCH).changes) === PRUNE_BATCH) yield;
      }
      yield* pruneRequests(limits, plan, commit, () =>
        pruned.get(guid) === plan ? (deviceVersions.get(guid) ?? 0) + ':' + db.dataVersion() : null);
      let after = guid;
      for (;;) {
        let more;
        commit(() => {
          const rows = cursorPage.all(after, limits[1], PRUNE_BATCH);
          more = rows.length === PRUNE_BATCH;
          let count = 0;
          for (const row of rows) {
            after = row.source;
            if (after >= limits[0] && row.scanned_at < cursorCutoff) count += pruneCursor.run(after).changes;
          }
          return count;
        });
        if (!more) break;
        yield;
      }
      if (pruned.get(guid) === plan) pruned.set(guid, today);
      yield;
    }
    return changed;
  }

  function register(guid, platform, timeZone = db.calendar.timeZone) {
    if (!validInstallationId(guid)) throw new Error('Invalid source device GUID');
    if (sources.has(guid)) return;
    if (activeFullImports.has(guid)) throw new Error('Device full import is in progress');
    const limits = range(guid);
    const next = { platform, timeZone: calendarFor(timeZone).timeZone };
    ops.runChangeTransaction(change => {
      // Clear any leftover rows from an interrupted full import before registering the device.
      const removed = retireBuckets.run(...limits).changes + retireRequests.run(...limits).changes + retireCursors.run(...limits).changes;
      if (removed) change.retires.push(guid);
      db.saveSetting('sources', { ...Object.fromEntries(sources), [guid]: next });
      return true;
    });
    sources.set(guid, next);
    bumpDevice(guid);
  }

  function view(guid, { streamDetails = false } = {}) {
    const source = sources.get(guid);
    if (!source) return;
    const prefix = keyPrefix(guid);
    const limits = range(guid);
    const currentSource = () => sources.get(guid) ?? source;
    const currentCalendar = () => calendarFor(currentSource().timeZone);
    function* readDetails(from = 0) {
      for (const row of details.iterate(from, guid, ...limits)) yield JSON.parse(row[0] ?? row.record);
    }
    const rowValues = (kind, from) => buckets.all(kind, ...limits, from).map(({ project, counters, ...row }) => ({
      ...row, project: project.slice(prefix.length), counters: JSON.parse(counters)
    }));
    return {
      deviceGuid: guid,
      get calendar() { return currentCalendar(); },
      sourceStamp: key => m.source.get(prefix + key)?.stamp,
      cursors: () => cursors.all(...limits).map(({ source, stamp }) => [source.slice(prefix.length), stamp]),
      commitSource: (key, stamp, records, at, excluded) => {
        const changes = timings.has(guid) ? [] : null;
        const changed = ops.commitSource(key, stamp, records, at, prefix, currentCalendar(), currentSource().platform, excluded, changes);
        if (changed) bumpDevice(guid, changes);
        return changed;
      },
      timingIndex(calendar) {
        if (timings.get(guid)?.timeZone !== calendar.timeZone) timings.set(guid, createTimingIndex(calendar, readDetails()));
        return timings.get(guid);
      },
      details: streamDetails ? readDetails : from => [...readDetails(from)],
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
      retireRequests.run(...limits);
      retireCursors.run(...limits);
      deleteSetting.run('published:' + guid);
      deleteSetting.run('account:' + guid);
      db.saveSetting('sources', nextSources);
      change.retires.push(guid);
      return true;
    });
    sources.delete(guid);
    pruned.delete(guid);
    bumpDevice(guid);
    return true;
  }

  function importHistory(guid, filename, platform, dailyFile = path.join(path.dirname(filename), DAILY_DATABASE)) {
    if (!lstatSync(filename, { throwIfNoEntry: false })?.isFile()) return false;
    if (db.setting(`imported:${guid}`)) return true;
    if (sources.has(guid) || activeFullImports.has(guid)) return false;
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
      const limits = range(guid);
      const metadata = { platform, timeZone: calendarFor(setting('timeZone', db.calendar.timeZone)).timeZone };
      const detailsRows = old.prepare('SELECT id, day, at, record FROM details');
      const seenRows = old.prepare('SELECT id, day FROM seen');
      const bucketRows = (daily ?? old).prepare('SELECT kind, day, at, project, provider, model, counters FROM buckets');
      const cursorRows = old.prepare('SELECT source, stamp, scanned_at FROM scan_progress');
      ops.runChangeTransaction(() => {
        retireBuckets.run(...limits);
        retireRequests.run(...limits);
        retireCursors.run(...limits);
        for (const { id, day } of seenRows.iterate()) m.remember.run(prefix + id, day);
        for (const { id, day, at, record } of detailsRows.iterate()) {
          ops.saveDetail([prefix + id, day, at, record], JSON.parse(record), prefix, platform);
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
      bumpDevice(guid);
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

  const cursorWithTime = main.prepare('SELECT stamp, scanned_at FROM scan_progress WHERE source = ?');
  const dayDetailCountQuery = main.prepare('SELECT COUNT(*) AS n FROM details WHERE id>=? AND id<? AND day=?');
  const daySeenIdsQuery = main.prepare("SELECT id FROM seen WHERE day=? AND id>=? AND id<?");
  const deviceSeenCountQuery = main.prepare("SELECT COUNT(*) AS n FROM seen WHERE id>=? AND id<? AND substr(day,-1)<>'~'");
  const dayBucketsQuery = main.prepare('SELECT kind, day, at, project, provider, model FROM buckets WHERE kind IN (0, 1) AND day=? AND project>=? AND project<?');
  const dayBucketCountersQuery = main.prepare('SELECT counters FROM buckets WHERE kind=0 AND day=? AND project>=? AND project<?');
  const deviceBucketCountersQuery = main.prepare('SELECT counters FROM buckets WHERE kind=0 AND project>=? AND project<?');
  const deleteDayBuckets = main.prepare('DELETE FROM buckets WHERE kind IN (0, 1) AND day=? AND project>=? AND project<?');
  // Delete only primary seen rows on a replaced day so ~ alias rows left on oldDay by timezone reprojection survive.
  const deleteDaySeen = main.prepare('UPDATE request_rows SET seen_day=NULL WHERE seen_day=? AND id>=? AND id<?');

  function dayTokens(guid, day) {
    if (!validInstallationId(guid) || typeof day !== 'string') return 0;
    let total = 0;
    for (const row of dayBucketCountersQuery.iterate(day, ...range(guid))) {
      try { total += usageCounterTokens(JSON.parse(row.counters)); } catch {}
    }
    return total;
  }

  function deviceTokens(guid) {
    if (!validInstallationId(guid)) return 0;
    let total = 0;
    for (const row of deviceBucketCountersQuery.iterate(...range(guid))) {
      try { total += usageCounterTokens(JSON.parse(row.counters)); } catch {}
    }
    return total;
  }

  function missingDetailIds(guid, ids) {
    if (!validInstallationId(guid) || !Array.isArray(ids) || !ids.length) return [];
    const prefix = keyPrefix(guid);
    const missing = [];
    for (const id of ids) {
      if (typeof id !== 'string' || !id.startsWith(prefix)) continue;
      const state = m.requestState.get(id);
      if (!state?.present && !state?.day?.endsWith('~')) missing.push(id);
    }
    return missing;
  }

  function markSynced(guid) {
    if (guid === db.deviceGuid) return;
    const synced = db.setting('syncedDevices', []);
    if (!synced.includes(guid)) db.saveSetting('syncedDevices', [...synced, guid]);
  }

  // Devices first learned from another machine's database rather than scanned here.
  function isSyncedDevice(guid) {
    return db.setting('syncedDevices', []).includes(guid);
  }

  function markDirectDevice(guid) {
    const synced = db.setting('syncedDevices', []);
    if (!synced.includes(guid)) return false;
    ops.runChangeTransaction(() => {
      db.saveSetting('syncedDevices', synced.filter(id => id !== guid));
      return true;
    });
    return true;
  }

  function ensureSourceRegistered(guid, metadata) {
    if (!validInstallationId(guid)) throw new Error('Invalid source device GUID');
    if (sources.has(guid)) return sources.get(guid);
    const platform = ['linux', 'darwin', 'win32'].includes(metadata?.platform) ? metadata.platform : process.platform;
    let timeZone;
    try { timeZone = calendarFor(metadata?.timeZone || db.calendar.timeZone).timeZone; }
    catch { timeZone = db.calendar.timeZone; }
    const next = { platform, timeZone };
    ops.runChangeTransaction(() => {
      db.saveSetting('sources', { ...Object.fromEntries(sources), [guid]: next });
      if (!metadata?.direct) markSynced(guid);
      return true;
    });
    sources.set(guid, next);
    bumpDevice(guid);
    return next;
  }

  function syncManifest(options) {
    if (options?.includeDays === false && !options?.guids) {
      if (db.setting('version') !== DATABASE_VERSION) return null;
      if (db.setting('syncCursor', null) !== null) return null;
      for (const cachedGuid of [...manifestDigestCache.keys()]) {
        if (!sources.has(cachedGuid)) manifestDigestCache.delete(cachedGuid);
      }
      const stale = [];
      for (const guid of sources.keys()) {
        if (!validInstallationId(guid)) continue;
        const ver = deviceVersions.get(guid) ?? 0;
        if (manifestDigestCache.get(guid)?.version !== ver) stale.push(guid);
      }
      if (stale.length) {
        const fresh = readConnectionSyncManifest(main, { guids: stale, includeDays: false });
        if (!fresh) return null;
        for (const guid of stale) {
          const entry = fresh.devices[guid];
          if (entry) manifestDigestCache.set(guid, { version: deviceVersions.get(guid) ?? 0, entry });
        }
      }
      const devices = {};
      let latestAt = 0;
      for (const guid of sources.keys()) {
        const cached = manifestDigestCache.get(guid)?.entry;
        if (!cached) continue;
        const publishedAt = db.setting('published:' + guid, 0) || 0;
        const accountId = db.setting('account:' + guid, null);
        devices[guid] = (cached.publishedAt === publishedAt && cached.accountId === accountId)
          ? cached
          : { ...cached, publishedAt, accountId };
        if (cached.latestAt > latestAt) latestAt = cached.latestAt;
      }
      const owner = db.setting('primaryId');
      const generation = db.setting('generation');
      const revision = db.setting('revision', 0);
      return {
        owner: validInstallationId(owner) ? owner : null,
        generation: typeof generation === 'string' && generation ? generation : null,
        revision: Number.isSafeInteger(revision) ? revision : 0,
        latestAt,
        devices
      };
    }
    return readConnectionSyncManifest(main, options);
  }

  function dayDetailCount(guid, day) {
    if (!validInstallationId(guid) || typeof day !== 'string') return 0;
    const limits = range(guid);
    return dayDetailCountQuery.get(...limits, day)?.n ?? 0;
  }

  function validBucketRow(row, prefix, expectedDay = null) {
    if (!Array.isArray(row) || row.length !== 7) return false;
    const [kind, rowDay, at, project, provider, model, counters] = row;
    if ((kind !== 0 && kind !== 1) || typeof rowDay !== 'string' || !rowDay ||
        (expectedDay !== null && rowDay !== expectedDay) ||
        !Number.isSafeInteger(at) || at < 0 ||
        typeof project !== 'string' || !project.startsWith(prefix) ||
        typeof provider !== 'string' || typeof model !== 'string' ||
        typeof counters !== 'string') return false;
    try {
      const parsed = JSON.parse(counters);
      return Array.isArray(parsed) && parsed.length === 8 && parsed.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0);
    } catch { return false; }
  }

  function applySyncedMetadata(guid, metadata, maxMergedAt = 0) {
    const prevPub = db.setting('published:' + guid, 0);
    const metaPub = Number.isSafeInteger(metadata?.publishedAt) ? metadata.publishedAt : 0;
    const nextPub = Math.max(prevPub, metaPub, Number.isSafeInteger(maxMergedAt) ? maxMergedAt : 0, 1);
    let updated = false;
    if (nextPub > prevPub) {
      db.saveSetting('published:' + guid, nextPub);
      updated = true;
    }
    if (Number.isSafeInteger(metadata?.accountId) && metadata.accountId > 0) {
      const prevAccount = db.setting('account:' + guid);
      if (prevAccount !== metadata.accountId && (!prevAccount || metaPub >= prevPub)) {
        db.saveSetting('account:' + guid, metadata.accountId);
        updated = true;
      }
    }
    return updated;
  }

  // Imported rows go through the change log like scanned rows, so peers receive a delta instead of a
  // full rebuild. Leftovers of an interrupted import are retired first, on peers too.
  function beginDeviceFullImport(guid) {
    if (!validInstallationId(guid)) throw new Error('Invalid source device GUID');
    if (sources.has(guid) || activeFullImports.has(guid)) return false;
    const limits = range(guid);
    ops.runChangeTransaction(change => {
      const removed = retireBuckets.run(...limits).changes + retireRequests.run(...limits).changes + retireCursors.run(...limits).changes;
      if (!removed) return false;
      change.retires.push(guid);
      return true;
    });
    activeFullImports.add(guid);
    return true;
  }

  function cancelDeviceFullImport(guid) {
    activeFullImports.delete(guid);
  }

  function applyDeviceFullBatch(guid, table, rows, platform) {
    if (!validInstallationId(guid) || !Array.isArray(rows) || !rows.length) return 0;
    if (sources.has(guid)) return 0;
    const prefix = keyPrefix(guid);
    const resolvedPlatform = ['linux', 'darwin', 'win32'].includes(platform) ? platform : process.platform;
    let count = 0;
    ops.runChangeTransaction(change => {
      for (const row of rows) {
        if (!Array.isArray(row)) continue;
        if (table === 'buckets') {
          if (!validBucketRow(row, prefix)) continue;
          m.saveBucket.run(...row);
          change.buckets.push(row);
          count++;
        } else if (table === 'seen') {
          if (row.length !== 2 || typeof row[0] !== 'string' || !row[0].startsWith(prefix) || typeof row[1] !== 'string' || !row[1]) continue;
          m.remember.run(...row);
          change.seen.push(row);
          count++;
        } else if (table === 'details') {
          if (row.length !== 4 || typeof row[0] !== 'string' || !row[0].startsWith(prefix) ||
              typeof row[1] !== 'string' || !row[1] || !validTime(row[2]) || typeof row[3] !== 'string') continue;
          let record;
          try { record = JSON.parse(row[3]); } catch { continue; }
          if (!record || typeof record !== 'object') continue;
          ops.saveDetail(row, record, prefix, resolvedPlatform, change);
          count++;
        } else if (table === 'scan_progress') {
          if (row.length !== 3 || typeof row[0] !== 'string' || !row[0].startsWith(prefix) ||
              typeof row[1] !== 'string' || !Number.isSafeInteger(row[2])) continue;
          m.cursor.run(...row);
          change.scan_progress.push(row);
          count++;
        }
      }
      return count > 0;
    });
    return count;
  }

  function finishDeviceFullImport(guid, metadata) {
    activeFullImports.delete(guid);
    if (!validInstallationId(guid)) throw new Error('Invalid source device GUID');
    if (sources.has(guid)) return false;
    const platform = ['linux', 'darwin', 'win32'].includes(metadata?.platform) ? metadata.platform : process.platform;
    let timeZone;
    try { timeZone = calendarFor(metadata?.timeZone || db.calendar.timeZone).timeZone; }
    catch { timeZone = db.calendar.timeZone; }
    const next = { platform, timeZone };
    const maxAt = deviceMaxAt(guid);
    ops.runChangeTransaction(() => {
      db.saveSetting('sources', { ...Object.fromEntries(sources), [guid]: next });
      if (!metadata?.direct) markSynced(guid);
      applySyncedMetadata(guid, metadata, maxAt);
      return true;
    });
    sources.set(guid, next);
    pruned.delete(guid);
    bumpDevice(guid);
    return true;
  }

  function replaceDeviceDay(guid, day, { buckets: bucketRows = [], seen: seenRows = [], details: detailRows = [] } = {}, metadata, { requireRegistered = false } = {}) {
    if (!validInstallationId(guid) || typeof day !== 'string' || !day) return 0;
    if (requireRegistered && !sources.has(guid)) return 0;
    const source = ensureSourceRegistered(guid, metadata);
    // Reject stale-timezone day replacements if setTimeZone changed the local device timezone concurrently.
    if (metadata?.timeZone && source.timeZone !== metadata.timeZone) return 0;
    const sourceCalendar = calendarFor(source.timeZone);
    const prefix = keyPrefix(guid);
    const limits = range(guid);
    const existingBuckets = dayBucketsQuery.all(day, ...limits);
    const hadExisting = existingBuckets.length > 0 ||
      Boolean(main.prepare('SELECT 1 FROM seen WHERE day=? AND id>=? AND id<? LIMIT 1').get(day, ...limits));
    const validSeen = seenRows.filter(row =>
      Array.isArray(row) && row.length === 2 && typeof row[0] === 'string' && row[0].startsWith(prefix) &&
      (row[1] === day || row[1] === day + '~')
    );
    const validBuckets = bucketRows.filter(row => validBucketRow(row, prefix, day));
    const validDetails = detailRows.filter(row =>
      Array.isArray(row) && row.length === 4 && typeof row[0] === 'string' && row[0].startsWith(prefix) &&
      row[1] === day && validTime(row[2]) && typeof row[3] === 'string'
    );
    const totalRows = validBuckets.length + validSeen.length + validDetails.length;
    if (!totalRows && !hadExisting) return 0;
    const incomingPrimary = new Set();
    const incomingAliases = new Set();
    for (const [id, seenDay] of validSeen) {
      if (seenDay.endsWith('~')) incomingAliases.add(id);
      else incomingPrimary.add(id);
    }
    if (hadExisting) {
      // Replacing a day is only safe when every primary request counted locally is also primary in incoming.
      if (daySeenIdsQuery.all(day, ...limits).some(row => !incomingPrimary.has(row.id))) return 0;
    }
    // Never insert a day's buckets or aliases if any incoming primary ID is already a local alias (~)
    // or already lives as a primary on a different day.
    for (const id of incomingPrimary) {
      const existing = m.seen.get(id);
      if (existing && (existing.day.endsWith('~') || existing.day !== day)) return 0;
    }
    for (const id of incomingAliases) {
      if (incomingPrimary.has(id)) continue;
      const existing = m.seen.get(id);
      if (existing && existing.day !== day && !existing.day.endsWith('~')) return 0;
    }
    let applied = 0;
    ops.runChangeTransaction(change => {
      if (hadExisting) {
        deleteDayBuckets.run(day, ...limits);
        deleteDaySeen.run(day, ...limits);
        // Existing local details belong to seen IDs proven present in incoming, so keep them.
        change.dayDeletes.push({ guid, day });
      }
      for (const row of validSeen) {
        m.remember.run(...row);
        change.seen.push(row);
        applied++;
      }
      for (const aliasId of incomingAliases) {
        if (!incomingPrimary.has(aliasId) && m.detail.get(aliasId)) {
          deleteDetailById.run(aliasId);
          change.deleteDetails.push(aliasId);
        }
      }
      const bucketAdjustments = new Map();
      let maxMergedAt = 0;
      for (const row of validDetails) {
        let record;
        try { record = JSON.parse(row[3]); } catch { continue; }
        if (!record || typeof record !== 'object' || !validTime(record.completedAt)) continue;
        if (row[2] > maxMergedAt) maxMergedAt = row[2];
        const previous = m.detail.get(row[0]);
        if (previous) {
          if (previous.record === row[3]) continue;
          let priorRecord = null;
          try { priorRecord = JSON.parse(previous.record); } catch {}
          if (priorRecord && validTime(priorRecord.completedAt) && !shouldReplaceRecord(priorRecord, record)) {
            // Local detail is richer than incoming: adjust the replaced bucket so rollups stay consistent.
            addBucket(bucketAdjustments, sourceCalendar, record, -1, prefix);
            addBucket(bucketAdjustments, sourceCalendar, priorRecord, 1, prefix);
            continue;
          }
        }
        ops.saveDetail(row, record, prefix, source.platform, change);
        applied++;
      }
      // Write buckets and adjustments locally first, then emit only the final surviving bucket state to
      // change.buckets / change.deleteBuckets so a bucket never appears in both (replicaBatch deletes first).
      const touchedDims = new Map();
      for (const row of validBuckets) {
        m.saveBucket.run(...row);
        const dims = row.slice(0, 6);
        touchedDims.set(JSON.stringify(dims), dims);
        applied++;
      }
      for (const { dimensions, counters } of bucketAdjustments.values()) {
        writeBucket(m, dimensions, counters);
        touchedDims.set(JSON.stringify(dimensions), dimensions);
      }
      for (const dims of touchedDims.values()) {
        const finalRow = m.bucket.get(...dims);
        if (finalRow) change.buckets.push([...dims, finalRow.counters]);
        else if (!hadExisting || dims[1] !== day) change.deleteBuckets.push(dims);
      }
      applySyncedMetadata(guid, metadata, maxMergedAt);
      return true;
    });
    pruned.delete(guid);
    if (applied > 0) bumpDevice(guid);
    return applied;
  }

  function mergeDeviceDetails(guid, detailRows, metadata, { requireRegistered = false, preserveExisting = false } = {}) {
    if (!validInstallationId(guid) || !Array.isArray(detailRows) || !detailRows.length) return { applied: 0 };
    if (requireRegistered && !sources.has(guid)) return { applied: 0 };
    const source = ensureSourceRegistered(guid, metadata);
    const sourceCalendar = calendarFor(source.timeZone);
    const prefix = keyPrefix(guid);
    let applied = 0;
    ops.runChangeTransaction(change => {
      const bucketsMap = new Map();
      let changed = false;
      let maxMergedAt = 0;
      for (const row of detailRows) {
        if (!Array.isArray(row)) continue;
        const [rawId, , , body] = row;
        if (typeof rawId !== 'string' || !rawId.startsWith(prefix) || typeof body !== 'string') continue;
        let record;
        try { record = JSON.parse(body); } catch { continue; }
        if (!record || !validTime(record.completedAt) || typeof record.id !== 'string' || !record.id ||
            typeof record.provider !== 'string' || !record.provider) continue;
        const day = sourceCalendar.day(record.completedAt);
        const previous = m.request.get(rawId);
        if (previous?.record === body || (preserveExisting && previous?.record != null)) continue;
        const priorRecord = previous?.record != null ? JSON.parse(previous.record) : null;
        if (priorRecord && !shouldReplaceRecord(priorRecord, record)) continue;
        if (record.completedAt > maxMergedAt) maxMergedAt = record.completedAt;
        if (previous?.record == null && previous?.day != null) {
          if (!previous.day.endsWith('~')) {
            ops.saveDetail([rawId, day, record.completedAt, body], record, prefix, source.platform, change);
            changed = true;
            applied++;
          }
          continue;
        }
        if (priorRecord) addBucket(bucketsMap, sourceCalendar, priorRecord, -1, prefix);
        ops.saveDetail([rawId, day, record.completedAt, body], record, prefix, source.platform, change, true);
        addBucket(bucketsMap, sourceCalendar, record, 1, prefix);
        changed = true;
        applied++;
      }
      for (const { dimensions, counters } of bucketsMap.values()) writeBucket(m, dimensions, counters, change);
      if (changed) applySyncedMetadata(guid, metadata, maxMergedAt);
      return changed;
    });
    if (applied > 0) bumpDevice(guid);
    return { applied };
  }

  // The reader works on a different thread. Keep writes on the same connection as live
  // scans so request deduplication, publication, and replica revisions stay atomic.
  function mergeHistoryBatch({ kind, guid, metadata, rows }) {
    ensureSourceRegistered(guid, metadata);
    if (kind === 'details') return mergeDeviceDetails(guid, rows, metadata, { preserveExisting: true });
    if (kind === 'cursors') return mergeDeviceCursors(guid, rows, { preserveExisting: true });
    if (kind === 'metadata') return syncDeviceMetadata(guid, metadata);
    const prefix = keyPrefix(guid);
    ops.runChangeTransaction(change => {
      if (kind === 'markers') {
        for (const [id, day] of rows) {
          if (!id.startsWith(prefix) || m.seen.get(id)) continue;
          m.remember.run(id, day);
          change.seen.push([id, day]);
        }
      } else if (kind === 'totals') {
        for (const [row, expected] of rows) {
          if (!validBucketRow(row, prefix)) throw new Error('Invalid historical totals');
          const current = m.bucket.get(...row.slice(0, 6))?.counters ?? null;
          if (current === row[6]) continue;
          if (current !== expected) throw new Error('Totals changed during migration');
          m.saveBucket.run(...row);
          change.buckets.push(row);
        }
      } else throw new Error('Invalid history batch');
      return change.seen.length + change.buckets.length > 0;
    });
    bumpDevice(guid);
  }

  function mergeDeviceAliases(guid, aliasRows) {
    if (!validInstallationId(guid) || !sources.has(guid) || !Array.isArray(aliasRows) || !aliasRows.length) return 0;
    const prefix = keyPrefix(guid);
    let applied = 0;
    ops.runChangeTransaction(change => {
      let changed = false;
      for (const row of aliasRows) {
        if (!Array.isArray(row) || row.length !== 2) continue;
        const [rawId, aliasDay] = row;
        if (typeof rawId !== 'string' || !rawId.startsWith(prefix) || typeof aliasDay !== 'string' || !aliasDay.endsWith('~')) continue;
        if (m.seen.get(rawId)) continue;
        m.remember.run(rawId, aliasDay);
        change.seen.push([rawId, aliasDay]);
        changed = true;
        applied++;
      }
      return changed;
    });
    if (applied > 0) bumpDevice(guid);
    return applied;
  }

  function syncDeviceMetadata(guid, metadata) {
    if (!validInstallationId(guid) || !sources.has(guid)) return false;
    let updated = false;
    ops.runChangeTransaction(() => {
      updated = applySyncedMetadata(guid, metadata, 0);
      return updated;
    });
    if (updated) manifestDigestCache.delete(guid);
    return updated;
  }

  function mergeDeviceCursors(guid, cursorRows, { isLocal = false, preserveExisting = isLocal } = {}) {
    if (!validInstallationId(guid) || !sources.has(guid) || !Array.isArray(cursorRows) || !cursorRows.length) return 0;
    const prefix = keyPrefix(guid);
    let applied = 0;
    ops.runChangeTransaction(change => {
      let changed = false;
      for (const row of cursorRows) {
        if (!Array.isArray(row)) continue;
        const [sourceKey, stamp, scannedAt] = row;
        if (typeof sourceKey !== 'string' || !sourceKey.startsWith(prefix) || typeof stamp !== 'string') continue;
        const existing = cursorWithTime.get(sourceKey);
        const ts = Number.isSafeInteger(scannedAt) ? scannedAt : 0;
        if (preserveExisting) {
          if (existing) continue;
        } else if (existing && existing.scanned_at >= ts) {
          continue;
        }
        m.cursor.run(sourceKey, stamp, ts);
        change.scan_progress.push([sourceKey, stamp, ts]);
        changed = true;
        applied++;
      }
      return changed;
    });
    return applied;
  }

  // A remote device counts as a stale copy only when every sampled request is already held by one local
  // device of the same platform and the remote copy has no more requests than that device.
  function findDuplicateDevice(remote) {
    const sampleIds = Array.isArray(remote?.sampleIds) ? remote.sampleIds : [];
    if (sampleIds.length < 2) return null;
    const remoteSeen = Number.isSafeInteger(remote?.seen) ? remote.seen
      : Object.values(remote?.days ?? {}).reduce((sum, d) => sum + (d?.seen ?? 0), 0);
    for (const [otherGuid, otherSource] of sources) {
      if (otherGuid === remote.guid) continue;
      if (remote.platform && otherSource.platform !== remote.platform) continue;
      if (remoteSeen > (deviceSeenCountQuery.get(...range(otherGuid))?.n ?? 0)) continue;
      const prefix = keyPrefix(otherGuid);
      // Request IDs carry session IDs, so a full match means the same machine even if a newer parser
      // rewrote some fields of those requests.
      const allHit = sampleIds.every(item => Boolean(m.seen.get(prefix + (Array.isArray(item) ? item[0] : item))));
      if (allHit) return otherGuid;
    }
    return null;
  }

  function pruneDuplicateDevices(activeGuids = new Set()) {
    if (sources.size <= 1) return [];
    const protectedSet = new Set(activeGuids);
    protectedSet.add(db.deviceGuid);
    const entries = [];
    for (const [guid, source] of sources) {
      if (!validInstallationId(guid) || !source || typeof source.platform !== 'string') continue;
      const limits = range(guid);
      const lo = limits[0];
      const seen = deviceSeenCountQuery.get(...limits)?.n ?? 0;
      const hasBuckets = Boolean(hasDeviceBucket.get(...limits));
      const latestAt = deviceMaxAt(guid);
      const publishedAt = db.setting('published:' + guid, 0) || 0;
      let sampleIds = [];
      if (seen >= 2) {
        const sampleMap = new Map();
        for (const row of sampleFirstQuery.all(...limits)) sampleMap.set(row.id.slice(lo.length), row.at ?? null);
        for (const row of sampleLastQuery.all(...limits)) sampleMap.set(row.id.slice(lo.length), row.at ?? null);
        sampleIds = [...sampleMap.entries()];
      }
      entries.push({ guid, platform: source.platform, seen, hasBuckets, latestAt, publishedAt, sampleIds });
    }
    const retired = [];
    for (const entry of entries) {
      if (protectedSet.has(entry.guid)) continue;
      if (entry.seen === 0 && !entry.hasBuckets) {
        if (retireDevice(entry.guid)) retired.push(entry.guid);
        continue;
      }
      const sampleIds = entry.sampleIds;
      if (sampleIds.length < 2) continue;
      const entryLimits = range(entry.guid);
      const suffixStart = entryLimits[0].length + 1;
      for (const other of entries) {
        if (other.guid === entry.guid || retired.includes(other.guid)) continue;
        if (other.platform !== entry.platform) continue;
        // Never retire a device holding more requests than the one it would collapse into.
        if (other.seen < entry.seen) continue;
        const otherPreferred = protectedSet.has(other.guid) ||
          other.seen > entry.seen ||
          (other.seen === entry.seen && (
            other.latestAt > entry.latestAt ||
            (other.latestAt === entry.latestAt && (
              other.publishedAt > entry.publishedAt ||
              (other.publishedAt === entry.publishedAt && other.guid < entry.guid)
            ))
          ));
        if (!otherPreferred) continue;
        const prefix = keyPrefix(other.guid);
        const allHit = sampleIds.every(item => Boolean(m.seen.get(prefix + (Array.isArray(item) ? item[0] : item))));
        // Verify exact full subset in SQL so no unique unrotated historical request is ever retired.
        if (allHit && !isSeenSubset.get(...entryLimits, prefix, suffixStart)) {
          if (retireDevice(entry.guid)) retired.push(entry.guid);
          break;
        }
      }
    }
    return retired;
  }

  return {
    register, retireDevice, view, importHistory, retainArchive, pruneDevices,
    syncManifest, dayDetailCount, dayTokens, deviceTokens, missingDetailIds, findDuplicateDevice, pruneDuplicateDevices,
    isSyncedDevice, markDirectDevice,
    beginDeviceFullImport, cancelDeviceFullImport, applyDeviceFullBatch, finishDeviceFullImport,
    replaceDeviceDay, mergeDeviceDetails, mergeHistoryBatch, mergeDeviceAliases, syncDeviceMetadata, mergeDeviceCursors,
    devices: () => [...sources.keys()],
    dataVersion: () => dataVersion.get().data_version,
    deviceVersion: guid => deviceVersions.get(guid) ?? 0,
    deviceMaxAt,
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

const TRANSIENT_FS_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function retryFsOp(operation, attempts = 15) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || !TRANSIENT_FS_ERRORS.has(error?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(100, 20 * (attempt + 1))));
    }
  }
}

async function readJsonSafe(filename, fallback) {
  try {
    return JSON.parse(await readFile(filename, 'utf8'));
  } catch {
    return fallback;
  }
}

async function writeJsonAtomic(filename, value) {
  const dir = path.dirname(filename);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.${path.basename(filename)}.tmp-${randomBytes(6).toString('hex')}`);
  const payload = JSON.stringify(value, null, 2) + '\n';
  try {
    await writeFile(tmp, payload, { mode: 0o600 });
    await retryFsOp(() => rename(tmp, filename));
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

export async function statDatabaseFile(filename) {
  const missing = error => error?.code === 'ENOENT' ? null : Promise.reject(error);
  const [info, wal] = await Promise.all([
    lstat(filename, { bigint: true }).catch(missing),
    lstat(filename + '-wal', { bigint: true }).catch(missing)
  ]);
  if (!info || !info.isFile()) return null;
  const size = Number(info.size);
  const walSize = wal?.isFile() ? Number(wal.size) : 0;
  const mtimeNs = String(info.mtimeNs);
  const ctimeNs = String(info.ctimeNs);
  const walMtimeNs = wal?.isFile() ? String(wal.mtimeNs) : '0';
  return {
    size,
    walSize,
    totalSize: size + walSize,
    mtimeMs: Number(info.mtimeNs / 1_000_000n),
    ctimeMs: Number(info.ctimeNs / 1_000_000n),
    walMtimeMs: wal?.isFile() ? Number(wal.mtimeNs / 1_000_000n) : 0,
    mtimeNs,
    ctimeNs,
    walMtimeNs,
    ino: String(info.ino)
  };
}

function sameFileStats(a, b) {
  return Boolean(a && b &&
    a.size === b.size && a.walSize === b.walSize &&
    a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs &&
    a.walMtimeMs === b.walMtimeMs &&
    a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs &&
    a.walMtimeNs === b.walMtimeNs && a.ino === b.ino);
}

function inspectDatabaseHeader(filename) {
  let conn;
  try {
    conn = openReadonlyDatabase(filename, 2000);
    conn.exec('BEGIN');
    const get = conn.prepare('SELECT value FROM settings WHERE key = ?');
    const read = (key, fallback = null) => {
      const row = get.get(key);
      return row ? JSON.parse(row.value) : fallback;
    };
    const version = read('version');
    const owner = read('primaryId');
    const generation = read('generation');
    const revision = read('revision', 0);
    const syncCursor = read('syncCursor', null);
    const complete = version === DATABASE_VERSION && validInstallationId(owner) && syncCursor === null;
    const latestAt = complete ? (conn.prepare('SELECT MAX(at) AS maxAt FROM details').get()?.maxAt ?? 0) : 0;
    conn.exec('COMMIT');
    return {
      complete,
      owner: validInstallationId(owner) ? owner : null,
      generation: typeof generation === 'string' && generation ? generation : null,
      revision: Number.isSafeInteger(revision) ? revision : 0,
      latestAt: Number.isSafeInteger(latestAt) ? latestAt : 0
    };
  } catch {
    return { complete: false, owner: null, generation: null, revision: 0, latestAt: 0 };
  } finally {
    conn?.close();
  }
}

export async function refreshSyncStateConfig(root) {
  const syncDir = path.join(root, 'sync');
  const syncEntries = await readdir(syncDir, { withFileTypes: true }).catch(() => []);
  const tmpCutoff = Date.now() - 30_000;
  for (const entry of syncEntries) {
    if (!entry.isFile() || !/^\.sync-(?:state|peers)\.json\.tmp-[a-f0-9]+$/i.test(entry.name)) continue;
    const full = path.join(syncDir, entry.name);
    const info = await lstat(full).catch(() => null);
    if (info && info.mtimeMs <= tmpCutoff) await unlink(full).catch(() => {});
  }
  const stateFile = syncStatePath(root);
  const existing = await readJsonSafe(stateFile, null);
  const prevFiles = existing?.files && typeof existing.files === 'object' ? existing.files : {};
  const candidates = [];
  const primaryFile = pluginDatabasePath(root);
  const primaryStats = await statDatabaseFile(primaryFile);
  if (primaryStats) candidates.push({ key: 'primary', filename: primaryFile, stats: primaryStats });

  const replicasDir = path.join(root, 'sync', 'replicas');
  const entries = await readdir(replicasDir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.db')) continue;
    const ownerId = entry.name.slice(0, -3);
    if (!validInstallationId(ownerId)) continue;
    const filename = path.join(replicasDir, entry.name);
    const stats = await statDatabaseFile(filename);
    if (stats) candidates.push({ key: 'replica:' + ownerId, filename, stats });
  }
  candidates.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  const nextFiles = {};
  let changed = !existing || existing.version !== 1 || Object.keys(prevFiles).length !== candidates.length;
  for (const { key, filename, stats } of candidates) {
    const prev = prevFiles[key];
    // Never cache an incomplete header read: a transient lock must be re-checked on the next refresh.
    if (prev && sameFileStats(prev, stats) && prev.complete === true) {
      nextFiles[key] = prev;
      continue;
    }
    const header = inspectDatabaseHeader(filename);
    nextFiles[key] = { ...stats, ...header };
    changed = true;
  }
  const state = {
    version: 1,
    updatedAt: changed ? Date.now() : (Number.isSafeInteger(existing?.updatedAt) ? existing.updatedAt : Date.now()),
    files: nextFiles
  };
  if (changed && Object.keys(nextFiles).length > 0) {
    await writeJsonAtomic(stateFile, state);
  } else if (changed && existing) {
    await writeJsonAtomic(stateFile, state);
  }
  return state;
}

export function syncStateFingerprint(state, { excludeOwner = null, includePrimary = true } = {}) {
  const sourceFiles = state?.files && typeof state.files === 'object' ? state.files : {};
  const filtered = {};
  for (const key of Object.keys(sourceFiles).sort()) {
    const entry = sourceFiles[key];
    if (!entry || entry.complete !== true) continue;
    if (key === 'primary' && !includePrimary) continue;
    if (excludeOwner && (key === 'replica:' + excludeOwner || entry.owner === excludeOwner)) continue;
    filtered[key] = {
      owner: entry.owner ?? null,
      generation: entry.generation ?? null,
      revision: entry.revision ?? 0,
      size: entry.size ?? 0,
      walSize: entry.walSize ?? 0,
      totalSize: entry.totalSize ?? 0,
      mtimeMs: entry.mtimeMs ?? 0,
      ctimeMs: entry.ctimeMs ?? 0,
      walMtimeMs: entry.walMtimeMs ?? 0,
      mtimeNs: entry.mtimeNs ?? '',
      walMtimeNs: entry.walMtimeNs ?? '',
      ino: entry.ino ?? '',
      latestAt: entry.latestAt ?? 0
    };
  }
  return { fingerprint: JSON.stringify(filtered), files: filtered };
}

export async function readSyncPeersConfig(root) {
  const loaded = await readJsonSafe(syncPeersPath(root), null);
  if (loaded?.version === 1 && loaded.peers && typeof loaded.peers === 'object') {
    return loaded;
  }
  return { version: 1, updatedAt: 0, peers: {} };
}

export async function saveSyncPeersConfig(root, config) {
  const next = {
    version: 1,
    updatedAt: Date.now(),
    peers: config?.peers && typeof config.peers === 'object' ? config.peers : {}
  };
  await writeJsonAtomic(syncPeersPath(root), next);
  return next;
}

function requestIdHash(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

// Per device, per day: request count, an order-independent hash of the request IDs, detail count, newest
// request time and rollup rows. Device totals let a peer skip unchanged devices before asking for days.
export function readConnectionSyncManifest(connection, { guids = null, includeDays = true } = {}) {
  const get = connection.prepare('SELECT value FROM settings WHERE key = ?');
  const read = (key, fallback = null) => {
    const row = get.get(key);
    return row ? JSON.parse(row.value) : fallback;
  };
  if (read('version') !== DATABASE_VERSION) return null;
  if (read('syncCursor', null) !== null) return null;
  const owner = read('primaryId');
  const generation = read('generation');
  const revision = read('revision', 0);
  const sourcesMap = read('sources', {});
  const wanted = Array.isArray(guids) ? new Set(guids) : null;
  const seenQuery = prepareTuples(connection, 'SELECT id, day FROM seen WHERE id>=? AND id<?');
  const detailQuery = includeDays
    ? connection.prepare('SELECT day, COUNT(*) AS n, MAX(at) AS maxAt FROM details WHERE id>=? AND id<? GROUP BY day')
    : connection.prepare(maxDetailSql);
  const bucketQuery = includeDays
    ? connection.prepare('SELECT day, counters FROM buckets WHERE kind=0 AND project>=? AND project<?')
    : connection.prepare('SELECT counters FROM buckets WHERE kind=0 AND project>=? AND project<?');
  const sampleFirstQuery = connection.prepare("SELECT s.id, d.at FROM seen AS s LEFT JOIN details AS d ON d.id = s.id WHERE s.id>=? AND s.id<? AND substr(s.day,-1)<>'~' ORDER BY s.id ASC LIMIT 16");
  const sampleLastQuery = connection.prepare("SELECT s.id, d.at FROM seen AS s LEFT JOIN details AS d ON d.id = s.id WHERE s.id>=? AND s.id<? AND substr(s.day,-1)<>'~' ORDER BY s.id DESC LIMIT 16");
  const devices = {};
  let overallLatestAt = 0;
  for (const [guid, source] of Object.entries(sourcesMap ?? {})) {
    if (!validInstallationId(guid) || !source || typeof source.platform !== 'string') continue;
    if (wanted && !wanted.has(guid)) continue;
    const lo = keyPrefix(guid), hi = guid + '\x20';
    const days = includeDays ? {} : null;
    const ensureDay = includeDays ? (d => (days[d] ??= { seen: 0, hash: 0, details: 0, maxAt: 0, buckets: 0, tokens: 0 })) : null;
    let seenTotal = 0, hashTotal = 0, bucketTotal = 0, tokenTotal = 0;
    for (const row of seenQuery.iterate(lo, hi)) {
      const day = row[1] ?? row.day;
      if (day.endsWith('~')) continue;
      const h = requestIdHash(row[0] ?? row.id);
      if (includeDays) {
        const entry = ensureDay(day);
        entry.seen++;
        entry.hash = (entry.hash + h) >>> 0;
      }
      seenTotal++;
      hashTotal = (hashTotal + h) >>> 0;
    }
    let deviceLatestAt = 0;
    if (includeDays) {
      for (const row of detailQuery.all(lo, hi)) {
        const entry = ensureDay(row.day);
        entry.details = row.n;
        entry.maxAt = row.maxAt ?? 0;
        if (entry.maxAt > deviceLatestAt) deviceLatestAt = entry.maxAt;
      }
    } else {
      deviceLatestAt = detailQuery.get(guid, lo, hi)?.maxAt ?? 0;
    }
    for (const row of bucketQuery.iterate(lo, hi)) {
      bucketTotal++;
      let rowTokens = 0;
      try { rowTokens = usageCounterTokens(JSON.parse(row.counters)); } catch {}
      if (includeDays) {
        const entry = ensureDay(row.day);
        entry.buckets++;
        entry.tokens += rowTokens;
      }
      tokenTotal += rowTokens;
    }
    if (deviceLatestAt > overallLatestAt) overallLatestAt = deviceLatestAt;
    const sampleMap = new Map();
    for (const row of sampleFirstQuery.all(lo, hi)) sampleMap.set(row.id.slice(lo.length), row.at ?? null);
    for (const row of sampleLastQuery.all(lo, hi)) sampleMap.set(row.id.slice(lo.length), row.at ?? null);
    devices[guid] = {
      guid,
      platform: source.platform,
      timeZone: source.timeZone,
      publishedAt: read('published:' + guid, 0) || 0,
      accountId: read('account:' + guid, null),
      latestAt: deviceLatestAt,
      seen: seenTotal,
      hash: hashTotal,
      buckets: bucketTotal,
      tokens: tokenTotal,
      sampleIds: [...sampleMap.entries()],
      ...(includeDays ? { days } : {})
    };
  }
  return {
    owner: validInstallationId(owner) ? owner : null,
    generation: typeof generation === 'string' && generation ? generation : null,
    revision: Number.isSafeInteger(revision) ? revision : 0,
    latestAt: overallLatestAt,
    devices
  };
}

export function readDatabaseSyncManifest(filename, options) {
  let conn;
  try {
    conn = openReadonlyDatabase(filename, 5000);
    conn.exec('BEGIN');
    const manifest = readConnectionSyncManifest(conn, options);
    conn.exec('COMMIT');
    return manifest;
  } catch {
    return null;
  } finally {
    conn?.close();
  }
}

// Strict partial order on two parsed copies of the same request: prevents older parsers from downgrading
// richer local records and guarantees two machines can never ping-pong updates back and forth.
function recordRichness(record) {
  return (record.model ? 8 : 0) +
    (record.durationMs != null ? 4 : 0) +
    (record.firstTokenMs != null ? 2 : 0) +
    (record.cwd ? 1 : 0);
}

function shouldReplaceRecord(prior, incoming) {
  if (!prior) return true;
  if (incoming.dataSource === 'claude_desktop_ledger' && prior.dataSource === 'claude_desktop_audit') return false;
  if (incoming.dataSource === 'claude_desktop_audit' && prior.dataSource === 'claude_desktop_ledger') return true;
  const priorTokens = requestTokens(prior);
  const incomingTokens = requestTokens(incoming);
  if (incomingTokens !== priorTokens) return incomingTokens > priorTokens;
  if ((incoming.outputTokens ?? 0) !== (prior.outputTokens ?? 0)) {
    return (incoming.outputTokens ?? 0) > (prior.outputTokens ?? 0);
  }
  const priorSpeed = Number.isFinite(prior.tokensPerSecond) && prior.tokensPerSecond > 0;
  const incomingSpeed = Number.isFinite(incoming.tokensPerSecond) && incoming.tokensPerSecond > 0;
  if (priorSpeed !== incomingSpeed) return incomingSpeed;
  if (priorSpeed && incomingSpeed && Boolean(prior.isEstimatedSpeed) !== Boolean(incoming.isEstimatedSpeed)) {
    return !incoming.isEstimatedSpeed;
  }
  return recordRichness(incoming) > recordRichness(prior);
}

// Device-level pass over two digests: which remote devices are missing locally (full import) and which differ
// from local (fetch their days). Only an exact match or our own echoed device is skipped.
export function selectSyncDevices(localDevices = {}, remoteDevices = {}, { localGuid = null, allowLocal = true, findDuplicateDevice } = {}) {
  const full = [], days = [];
  for (const [guid, remote] of Object.entries(remoteDevices ?? {})) {
    if (!validInstallationId(guid) || !remote || !(remote.seen > 0 || remote.buckets > 0)) continue;
    const local = localDevices[guid];
    if (!local) {
      if (findDuplicateDevice?.(remote)) continue;
      full.push({
        guid, mode: 'full',
        metadata: { platform: remote.platform, timeZone: remote.timeZone, publishedAt: remote.publishedAt || 0, accountId: remote.accountId ?? null }
      });
      continue;
    }
    // This machine is the source of its own requests; only a rebuilt local database pulls them back.
    if (guid === localGuid && !allowLocal) continue;
    const exactMatch = remote.seen === local.seen &&
      (remote.hash ?? 0) === (local.hash ?? 0) &&
      remote.buckets === local.buckets &&
      (remote.tokens ?? 0) === (local.tokens ?? 0) &&
      remote.latestAt === local.latestAt;
    if (!exactMatch) days.push(guid);
  }
  return { full, days };
}

export function planDeviceSync(localDevices = {}, remoteDevices = {}, { findDuplicateDevice, now = Date.now() } = {}) {
  const plans = [];
  for (const [guid, remote] of Object.entries(remoteDevices ?? {})) {
    if (!validInstallationId(guid) || !remote) continue;
    const remoteDays = remote.days && typeof remote.days === 'object' ? remote.days : {};
    const dayKeys = Object.keys(remoteDays).sort();
    const hasAnyData = dayKeys.some(d => {
      const r = remoteDays[d];
      return r && (r.seen > 0 || r.details > 0 || r.buckets > 0);
    });
    if (!hasAnyData) continue;
    const metadata = {
      platform: remote.platform,
      timeZone: remote.timeZone,
      publishedAt: remote.publishedAt || 0,
      accountId: remote.accountId ?? null
    };
    const local = localDevices[guid];
    if (!local) {
      if (findDuplicateDevice?.(remote)) continue;
      plans.push({ guid, mode: 'full', metadata });
      continue;
    }
    const localDays = local.days && typeof local.days === 'object' ? local.days : {};
    const replaceDays = [];
    const detailSlices = [];
    const sameZone = remote.timeZone === local.timeZone;
    const remoteDeviceTokensDiff = (remote.tokens ?? 0) !== (local.tokens ?? 0);
    let calendar;
    try { calendar = calendarFor(local.timeZone || remote.timeZone); } catch { calendar = calendarFor(); }
    // Match the local pruning windows so pruned rows are never pulled back in.
    const retentionFirstDay = calendar.dayAgo(now, RETENTION_DAYS - 1);
    const detailFirstDay = calendar.dayAgo(now, DETAIL_DAYS - 1);
    for (const day of dayKeys) {
      if (day < retentionFirstDay) continue;
      const r = remoteDays[day];
      if (!r) continue;
      const l = localDays[day] ?? { seen: 0, hash: 0, details: 0, maxAt: 0, buckets: 0, tokens: 0 };
      const localEmpty = l.seen === 0 && l.details === 0 && l.buckets === 0;
      const remoteHasAny = r.seen > 0 || r.details > 0 || r.buckets > 0;
      if (!remoteHasAny) continue;
      if (localEmpty) {
        if (r.details > 0 && r.details >= r.seen) {
          detailSlices.push({
            day, afterAt: 0, expectedDetails: r.details, expectedTokens: r.tokens ?? 0,
            diffIds: true, sameZone
          });
        } else if (sameZone) {
          replaceDays.push(day);
        } else if (r.details > 0) {
          detailSlices.push({
            day, afterAt: 0, expectedDetails: r.details, expectedTokens: r.tokens ?? 0,
            diffIds: true, sameZone: false
          });
        }
        continue;
      }
      if (day < detailFirstDay) {
        // Older days keep only rollups locally: replace when the remote day is a superset, never re-add details.
        if (sameZone && r.seen > l.seen) replaceDays.push(day);
        continue;
      }
      const sameRequests = r.seen === l.seen && (r.hash ?? 0) === (l.hash ?? 0);
      const dayTokensHigher = (r.tokens ?? 0) > (l.tokens ?? 0);
      if (sameZone) {
        if (sameRequests && r.details <= l.details && r.maxAt <= l.maxAt && !dayTokensHigher) continue;
        if (r.details > 0) {
          if (!sameRequests || r.details > l.details) {
            // Diff request IDs first so normal incremental growth transfers only new IDs (O(delta)),
            // falling back to a full day scan only if day tokens remain below expectedTokens afterward.
            detailSlices.push({
              day,
              afterAt: r.maxAt > l.maxAt && l.maxAt > 0 ? l.maxAt : 0,
              expectedDetails: r.details,
              expectedTokens: r.tokens ?? 0,
              diffIds: true,
              sameZone: true
            });
            if (r.details < r.seen && r.seen > l.seen) replaceDays.push(day);
          } else {
            detailSlices.push({
              day,
              afterAt: dayTokensHigher ? 0 : l.maxAt,
              expectedDetails: r.details,
              expectedTokens: r.tokens ?? 0,
              diffIds: false,
              sameZone: true
            });
          }
        } else if (r.seen > l.seen) {
          replaceDays.push(day);
        }
      } else {
        // Across different timezones, skip days with identical IDs and equal day tokens; only scan differing days
        // by ID first, and refresh existing details only if device-level token totals still disagree afterward.
        if (sameRequests && (r.tokens ?? 0) === (l.tokens ?? 0) && r.details <= l.details && r.maxAt <= l.maxAt) continue;
        if (r.details > 0 && (!sameRequests || r.details > l.details || r.maxAt > l.maxAt || remoteDeviceTokensDiff)) {
          detailSlices.push({
            day,
            afterAt: r.maxAt > l.maxAt && l.maxAt > 0 ? l.maxAt : 0,
            expectedDetails: r.details,
            expectedTokens: r.tokens ?? 0,
            diffIds: true,
            sameZone: false
          });
        }
      }
    }
    if (replaceDays.length || detailSlices.length) {
      plans.push({
        guid, mode: 'incremental', replaceDays, detailSlices, metadata,
        sameZone, remoteTokens: remote.tokens ?? 0, checkMixedZoneTokens: !sameZone && remoteDeviceTokensDiff
      });
    }
  }
  return plans;
}

export function exportConnectionDeviceBatch(conn, {
  guid, kind, day = null, afterAt = 0, ids = null, cursor = null, limit = 500, maxBytes = MAX_SYNC_BATCH_BYTES
}) {
  if (!validInstallationId(guid)) throw new Error('Invalid device GUID');
  const safeLimit = Math.max(1, Math.min(MAX_EXPORT_LIMIT, Math.trunc(Number(limit) || MAX_EXPORT_LIMIT)));
  const safeMaxBytes = Math.max(4096, Math.min(4 * 1024 * 1024, Math.trunc(Number(maxBytes) || MAX_SYNC_BATCH_BYTES)));
  const lo = keyPrefix(guid), hi = guid + '\x20';
  const validBucketCursor = value => Array.isArray(value) && value.length === 6 &&
    Number.isSafeInteger(value[0]) && typeof value[1] === 'string' && Number.isSafeInteger(value[2]) &&
    typeof value[3] === 'string' && typeof value[4] === 'string' && typeof value[5] === 'string';
  const validStringCursor = value => typeof value === 'string';
  let fetched = [];
  let rowFn, cursorFn;
  let hasMoreIds = false, lastIdChunkEnd = null;
  if (kind === 'full_buckets') {
    if (cursor !== null && !validBucketCursor(cursor)) throw new Error('Invalid bucket cursor');
    fetched = cursor === null
      ? conn.prepare('SELECT kind, day, at, project, provider, model, counters FROM buckets WHERE project>=? AND project<? ORDER BY kind, day, at, project, provider, model LIMIT ?').all(lo, hi, safeLimit)
      : conn.prepare('SELECT kind, day, at, project, provider, model, counters FROM buckets WHERE project>=? AND project<? AND (kind, day, at, project, provider, model) > (?, ?, ?, ?, ?, ?) ORDER BY kind, day, at, project, provider, model LIMIT ?').all(lo, hi, ...cursor, safeLimit);
    rowFn = r => [r.kind, r.day, r.at, r.project, r.provider, r.model, r.counters];
    cursorFn = r => [r.kind, r.day, r.at, r.project, r.provider, r.model];
  } else if (kind === 'full_seen') {
    if (cursor !== null && !validStringCursor(cursor)) throw new Error('Invalid sync cursor');
    fetched = cursor === null
      ? conn.prepare('SELECT id, day FROM seen WHERE id>=? AND id<? ORDER BY id LIMIT ?').all(lo, hi, safeLimit)
      : conn.prepare('SELECT id, day FROM seen WHERE id>=? AND id<? AND id>? ORDER BY id LIMIT ?').all(lo, hi, cursor, safeLimit);
    rowFn = r => [r.id, r.day];
    cursorFn = r => r.id;
  } else if (kind === 'full_details') {
    if (cursor !== null && !validStringCursor(cursor)) throw new Error('Invalid sync cursor');
    fetched = cursor === null
      ? conn.prepare('SELECT id, day, at, record FROM details WHERE id>=? AND id<? ORDER BY id LIMIT ?').all(lo, hi, safeLimit)
      : conn.prepare('SELECT id, day, at, record FROM details WHERE id>=? AND id<? AND id>? ORDER BY id LIMIT ?').all(lo, hi, cursor, safeLimit);
    rowFn = r => [r.id, r.day, r.at, r.record];
    cursorFn = r => r.id;
  } else if (kind === 'scan_progress') {
    if (cursor !== null && !validStringCursor(cursor)) throw new Error('Invalid sync cursor');
    fetched = cursor === null
      ? conn.prepare('SELECT source, stamp, scanned_at FROM scan_progress WHERE source>=? AND source<? ORDER BY source LIMIT ?').all(lo, hi, safeLimit)
      : conn.prepare('SELECT source, stamp, scanned_at FROM scan_progress WHERE source>=? AND source<? AND source>? ORDER BY source LIMIT ?').all(lo, hi, cursor, safeLimit);
    rowFn = r => [r.source, r.stamp, r.scanned_at];
    cursorFn = r => r.source;
  } else if (kind === 'day_buckets') {
    if (typeof day !== 'string' || !day) throw new Error('Invalid sync day');
    if (cursor !== null && !validBucketCursor(cursor)) throw new Error('Invalid bucket cursor');
    fetched = cursor === null
      ? conn.prepare('SELECT kind, day, at, project, provider, model, counters FROM buckets WHERE kind IN (0, 1) AND day=? AND project>=? AND project<? ORDER BY kind, day, at, project, provider, model LIMIT ?').all(day, lo, hi, safeLimit)
      : conn.prepare('SELECT kind, day, at, project, provider, model, counters FROM buckets WHERE kind IN (0, 1) AND day=? AND project>=? AND project<? AND (kind, day, at, project, provider, model) > (?, ?, ?, ?, ?, ?) ORDER BY kind, day, at, project, provider, model LIMIT ?').all(day, lo, hi, ...cursor, safeLimit);
    rowFn = r => [r.kind, r.day, r.at, r.project, r.provider, r.model, r.counters];
    cursorFn = r => [r.kind, r.day, r.at, r.project, r.provider, r.model];
  } else if (kind === 'day_seen') {
    if (typeof day !== 'string' || !day) throw new Error('Invalid sync day');
    if (cursor !== null && !validStringCursor(cursor)) throw new Error('Invalid sync cursor');
    fetched = cursor === null
      ? conn.prepare('SELECT id, day FROM seen WHERE (day=? OR day=?) AND id>=? AND id<? ORDER BY id LIMIT ?').all(day, day + '~', lo, hi, safeLimit)
      : conn.prepare('SELECT id, day FROM seen WHERE (day=? OR day=?) AND id>=? AND id<? AND id>? ORDER BY id LIMIT ?').all(day, day + '~', lo, hi, cursor, safeLimit);
    rowFn = r => [r.id, r.day];
    cursorFn = r => r.id;
  } else if (kind === 'day_details') {
    if (typeof day !== 'string' || !day) throw new Error('Invalid sync day');
    if (cursor !== null && !validStringCursor(cursor)) throw new Error('Invalid sync cursor');
    const minAt = Number.isSafeInteger(afterAt) && afterAt > 0 ? afterAt : 0;
    fetched = cursor === null
      ? conn.prepare('SELECT id, day, at, record FROM details WHERE day=? AND at>=? AND id>=? AND id<? ORDER BY id LIMIT ?').all(day, minAt, lo, hi, safeLimit)
      : conn.prepare('SELECT id, day, at, record FROM details WHERE day=? AND at>=? AND id>=? AND id<? AND id>? ORDER BY id LIMIT ?').all(day, minAt, lo, hi, cursor, safeLimit);
    rowFn = r => [r.id, r.day, r.at, r.record];
    cursorFn = r => r.id;
  } else if (kind === 'day_details_by_ids') {
    if (cursor !== null && !validStringCursor(cursor)) throw new Error('Invalid sync cursor');
    if (Array.isArray(ids) && ids.length > MAX_EXPORT_IDS) throw new Error('Too many requested IDs');
    const wanted = Array.isArray(ids)
      ? [...new Set(ids.filter(id => typeof id === 'string' && id.startsWith(lo) && id < hi))].sort()
      : [];
    const remaining = cursor === null ? wanted : wanted.filter(id => id > cursor);
    const chunk = remaining.slice(0, safeLimit);
    hasMoreIds = remaining.length > chunk.length;
    lastIdChunkEnd = chunk.length ? chunk[chunk.length - 1] : cursor;
    if (chunk.length) {
      const placeholders = chunk.map(() => '?').join(',');
      fetched = conn.prepare(`SELECT id, day, at, record FROM details WHERE id IN (${placeholders}) ORDER BY id`).all(...chunk);
    }
    rowFn = r => [r.id, r.day, r.at, r.record];
    cursorFn = r => r.id;
  } else {
    throw new Error('Unknown sync export kind');
  }
  const rows = [];
  let bytes = 0, last = null, truncated = false;
  for (const item of fetched) {
    const tuple = rowFn(item);
    const size = JSON.stringify(tuple).length;
    if (rows.length && bytes + size > safeMaxBytes) {
      truncated = true;
      break;
    }
    rows.push(tuple);
    bytes += size;
    last = item;
  }
  if (kind === 'day_details_by_ids') {
    const nextCursor = truncated ? (last ? cursorFn(last) : cursor) : lastIdChunkEnd;
    return { rows, nextCursor, done: !truncated && !hasMoreIds };
  }
  return { rows, nextCursor: last ? cursorFn(last) : cursor, done: !truncated && fetched.length < safeLimit };
}

export function exportDatabaseDeviceBatch(filename, options) {
  const conn = openReadonlyDatabase(filename, 5000);
  try {
    conn.exec('BEGIN');
    const get = conn.prepare('SELECT value FROM settings WHERE key = ?');
    const version = JSON.parse(get.get('version')?.value ?? 'null');
    const syncCursor = JSON.parse(get.get('syncCursor')?.value ?? 'null');
    if (version !== DATABASE_VERSION || syncCursor !== null) {
      throw new Error('Source database temporarily unavailable');
    }
    const result = exportConnectionDeviceBatch(conn, options);
    conn.exec('COMMIT');
    return result;
  } finally {
    try { if (conn.isTransaction) conn.exec('COMMIT'); } catch {}
    conn.close();
  }
}

export async function applyDeviceSyncPlans(db, plans, fetchBatch, { localGuid, generation, batchSize = 500, maxDurationMs = 0 } = {}) {
  let changed = false, devicesMerged = 0, rowsApplied = 0, partial = false;
  const startedAt = maxDurationMs > 0 ? performance.now() : 0;
  const overBudget = () => maxDurationMs > 0 && (devicesMerged > 0 || rowsApplied > 0) && (performance.now() - startedAt) >= maxDurationMs;

  async function readAllBatches(request) {
    const all = [];
    let cursor = null;
    while (true) {
      const { rows, nextCursor, done } = await fetchBatch({ ...request, cursor, limit: batchSize });
      if (rows?.length) all.push(...rows);
      if (done) break;
      cursor = nextCursor;
    }
    return all;
  }

  for (const plan of plans) {
    if (overBudget()) {
      partial = true;
      break;
    }
    if (plan.mode === 'full') {
      if (!db.beginDeviceFullImport(plan.guid, generation)) continue;
      try {
        for (const [kind, table] of [
          ['full_buckets', 'buckets'],
          ['full_seen', 'seen'],
          ['full_details', 'details'],
          ['scan_progress', 'scan_progress']
        ]) {
          let cursor = null;
          while (true) {
            const { rows, nextCursor, done } = await fetchBatch({ guid: plan.guid, kind, cursor, limit: batchSize });
            if (rows?.length) {
              rowsApplied += db.applyDeviceFullBatch(plan.guid, table, rows, plan.metadata.platform, generation);
            }
            if (done) break;
            cursor = nextCursor;
          }
        }
        if (db.finishDeviceFullImport(plan.guid, plan.metadata, generation)) {
          changed = true;
          devicesMerged++;
        }
      } finally {
        db.cancelDeviceFullImport(plan.guid);
      }
      continue;
    }

    let deviceChanged = false;
    let retiredMidPlan = false;
    let planPartial = false;
    const replacedDays = new Set();
    const fetchDayDetails = async (day, afterAt) => {
      let appliedTotal = 0;
      let cursor = null;
      while (true) {
        const { rows, nextCursor, done } = await fetchBatch({
          guid: plan.guid, kind: 'day_details', day, afterAt, cursor, limit: batchSize
        });
        if (rows?.length) {
          if (!db.view(plan.guid)) { retiredMidPlan = true; return appliedTotal; }
          const { applied } = db.mergeDeviceDetails(plan.guid, rows, plan.metadata, generation, { requireRegistered: true });
          appliedTotal += applied;
        }
        if (done) break;
        cursor = nextCursor;
      }
      return appliedTotal;
    };
    for (const day of plan.replaceDays ?? []) {
      if (overBudget()) { planPartial = true; break; }
      if (!db.view(plan.guid)) { retiredMidPlan = true; break; }
      const [buckets, seen, details] = await Promise.all([
        readAllBatches({ guid: plan.guid, kind: 'day_buckets', day }),
        readAllBatches({ guid: plan.guid, kind: 'day_seen', day }),
        readAllBatches({ guid: plan.guid, kind: 'day_details', day, afterAt: 0 })
      ]);
      if (!db.view(plan.guid)) { retiredMidPlan = true; break; }
      const count = db.replaceDeviceDay(plan.guid, day, { buckets, seen, details }, plan.metadata, generation, { requireRegistered: true });
      if (count > 0) {
        rowsApplied += count;
        deviceChanged = true;
        replacedDays.add(day);
      }
    }
    const mixedZoneDaysToCheck = [];
    for (const slice of plan.detailSlices ?? []) {
      if (planPartial || overBudget()) { planPartial = true; break; }
      if (retiredMidPlan || !db.view(plan.guid)) { retiredMidPlan = true; break; }
      if (replacedDays.has(slice.day)) continue;
      let sliceApplied = 0;
      if (slice.diffIds) {
        const seenRows = await readAllBatches({ guid: plan.guid, kind: 'day_seen', day: slice.day });
        if (!db.view(plan.guid)) { retiredMidPlan = true; break; }
        const remoteIds = [];
        const aliasRows = [];
        for (const row of seenRows) {
          if (!Array.isArray(row) || typeof row[0] !== 'string') continue;
          if (String(row[1] ?? '').endsWith('~')) aliasRows.push(row);
          else remoteIds.push(row[0]);
        }
        if (aliasRows.length) {
          sliceApplied += db.mergeDeviceAliases(plan.guid, aliasRows, generation);
        }
        const missing = db.missingDetailIds(plan.guid, remoteIds);
        if (missing.length) {
          const idChunkSize = Math.max(1, Math.min(batchSize, MAX_EXPORT_LIMIT));
          for (let offset = 0; offset < missing.length; offset += idChunkSize) {
            const chunk = missing.slice(offset, offset + idChunkSize);
            let cursor = null;
            while (true) {
              const { rows, nextCursor, done } = await fetchBatch({
                guid: plan.guid, kind: 'day_details_by_ids', day: slice.day, ids: chunk, cursor, limit: idChunkSize
              });
              if (rows?.length) {
                if (!db.view(plan.guid)) { retiredMidPlan = true; break; }
                const { applied } = db.mergeDeviceDetails(plan.guid, rows, plan.metadata, generation, { requireRegistered: true });
                sliceApplied += applied;
              }
              if (done) break;
              cursor = nextCursor;
            }
            if (retiredMidPlan) break;
          }
        }
        if (retiredMidPlan) break;
        if (slice.afterAt > 0) {
          sliceApplied += await fetchDayDetails(slice.day, slice.afterAt);
          if (retiredMidPlan) break;
        }
        // Only fall back to scanning all details of the day if same-zone day tokens still lag behind
        // after merging missing IDs (an in-place streaming completion or audit upgrade on an earlier ID).
        if (slice.sameZone !== false && (slice.expectedTokens ?? 0) > 0 &&
            db.dayTokens(plan.guid, slice.day) < slice.expectedTokens) {
          sliceApplied += await fetchDayDetails(slice.day, 0);
        } else if (slice.sameZone === false) {
          mixedZoneDaysToCheck.push(slice.day);
        }
      } else {
        sliceApplied += await fetchDayDetails(slice.day, slice.afterAt);
        if (!retiredMidPlan && slice.afterAt > 0 && db.dayDetailCount(plan.guid, slice.day) < slice.expectedDetails) {
          sliceApplied += await fetchDayDetails(slice.day, 0);
        }
      }
      if (sliceApplied > 0) {
        rowsApplied += sliceApplied;
        deviceChanged = true;
      }
    }
    // Across different timezones, only scan full details for in-place token upgrades if device-level
    // totals still disagree AFTER all missing IDs have been merged.
    if (!retiredMidPlan && !planPartial && plan.checkMixedZoneTokens && mixedZoneDaysToCheck.length &&
        db.view(plan.guid) && db.deviceTokens(plan.guid) !== plan.remoteTokens) {
      for (const day of mixedZoneDaysToCheck) {
        if (overBudget()) { planPartial = true; break; }
        if (retiredMidPlan || !db.view(plan.guid)) { retiredMidPlan = true; break; }
        const applied = await fetchDayDetails(day, 0);
        if (applied > 0) {
          rowsApplied += applied;
          deviceChanged = true;
        }
      }
    }
    if (!retiredMidPlan && deviceChanged && db.view(plan.guid)) {
      if (!planPartial) {
        const cursors = await readAllBatches({ guid: plan.guid, kind: 'scan_progress' });
        if (cursors.length && db.view(plan.guid)) {
          const preserveExisting = plan.guid === localGuid || !db.isSyncedDevice(plan.guid);
          db.mergeDeviceCursors(plan.guid, cursors, { preserveExisting }, generation);
        }
      }
      changed = true;
      devicesMerged++;
    }
    if (planPartial) {
      partial = true;
      break;
    }
  }
  return { changed, devicesMerged, rowsApplied, partial };
}

// Merges into one database run one at a time: two concurrent imports of the same device would interleave
// rows from different snapshots and leave rollups out of step with requests.
const mergeQueues = new WeakMap();
export function serializedMerge(db, operation) {
  const job = (mergeQueues.get(db) ?? Promise.resolve()).then(operation);
  mergeQueues.set(db, job.catch(() => {}));
  return job;
}

export async function whenMergesIdle(db) {
  while (true) {
    const pending = mergeQueues.get(db);
    if (!pending) return;
    await pending;
    if (mergeQueues.get(db) === pending) return;
  }
}

// One source (a peer's primary or replica): compare device digests, fetch days only for devices that may
// hold more, plan per day, then apply. Shared by local replica files and remote SSH peers.
export function syncFromSource(db, source, options = {}) {
  return serializedMerge(db, () => syncFromSourceNow(db, source, options));
}

async function syncFromSourceNow(db, source, {
  fetchDeviceDays, fetchBatch, beginSnapshot = null, endSnapshot = null,
  localGuid = null, allowLocal = true, directGuids = null, generation, batchSize = 500, maxDurationMs = 0, now = Date.now()
} = {}) {
  const startedAt = maxDurationMs > 0 ? performance.now() : 0;
  const findDuplicateDevice = remote => db.findDuplicateDevice(remote);
  const localDigest = db.syncManifest({ includeDays: false });
  const localDevices = localDigest?.devices ?? {};
  const remoteDevices = source?.devices ?? {};
  let metadataChanged = false;
  for (const [guid, remote] of Object.entries(remoteDevices)) {
    const local = localDevices[guid];
    if (!local || (guid === localGuid && !allowLocal)) continue;
    if (Number.isSafeInteger(remote?.accountId) && remote.accountId > 0 && remote.accountId !== local.accountId &&
        (!local.accountId || (remote.publishedAt ?? 0) >= (local.publishedAt ?? 0))) {
      if (db.syncDeviceMetadata(guid, { publishedAt: remote.publishedAt || 0, accountId: remote.accountId }, generation)) {
        metadataChanged = true;
      }
    }
  }
  const { full, days } = selectSyncDevices(localDevices, remoteDevices, { localGuid, allowLocal, findDuplicateDevice });
  if (!full.length && !days.length) {
    return { changed: metadataChanged, devicesMerged: 0, rowsApplied: 0, devicesChecked: 0, partial: false };
  }
  const snap = beginSnapshot ? await beginSnapshot() : null;
  const snapshotId = typeof snap === 'string' ? snap : (snap?.snapshotId ?? null);
  const snapshotDevices = snap && typeof snap === 'object' ? (snap.devices ?? null) : null;
  try {
    const plans = [];
    const daysToCheck = [...days];
    const daySet = new Set(daysToCheck);
    for (const plan of full) {
      if (db.view(plan.guid)) {
        // Device became registered while awaiting beginSnapshot; merge incrementally instead of dropping it.
        if (!daySet.has(plan.guid)) {
          daysToCheck.push(plan.guid);
          daySet.add(plan.guid);
        }
        continue;
      }
      if (snapshotDevices) {
        const fresh = snapshotDevices[plan.guid];
        if (!fresh || !(fresh.seen > 0 || fresh.buckets > 0)) continue;
        plans.push({
          ...plan,
          metadata: {
            platform: fresh.platform,
            timeZone: fresh.timeZone,
            publishedAt: fresh.publishedAt || 0,
            accountId: fresh.accountId ?? null
          }
        });
      } else {
        plans.push(plan);
      }
    }
    let partialDays = false;
    for (const guid of daysToCheck) {
      if (maxDurationMs > 0 && plans.length > 0 && (performance.now() - startedAt) >= maxDurationMs) {
        partialDays = true;
        break;
      }
      const remoteDevice = await fetchDeviceDays(guid, snapshotId);
      if (!remoteDevice?.days) continue;
      const localDevice = db.syncManifest({ guids: [guid] })?.devices?.[guid];
      // If the device was retired while awaiting the snapshot/days fetch, skip instead of resurrecting it.
      if (!localDevice) continue;
      plans.push(...planDeviceSync({ [guid]: localDevice }, { [guid]: remoteDevice }, { findDuplicateDevice, now }));
    }
    if (!plans.length) return { changed: metadataChanged, devicesMerged: 0, rowsApplied: 0, devicesChecked: daysToCheck.length, partial: partialDays };
    if (directGuids?.size) {
      for (const plan of plans) {
        if (directGuids.has(plan.guid) && plan.metadata) plan.metadata = { ...plan.metadata, direct: true };
      }
    }
    const remainingMs = maxDurationMs > 0 ? Math.max(1, maxDurationMs - (performance.now() - startedAt)) : 0;
    const batchFn = snapshotId !== null ? request => fetchBatch({ ...request, snapshotId }) : fetchBatch;
    const result = await applyDeviceSyncPlans(db, plans, batchFn, { localGuid, generation, batchSize, maxDurationMs: remainingMs });
    return {
      ...result,
      changed: result.changed || metadataChanged,
      devicesChecked: daysToCheck.length,
      partial: Boolean(result.partial || partialDays)
    };
  } finally {
    if (snapshotId !== null && endSnapshot) await endSnapshot(snapshotId).catch(() => {});
  }
}

const yieldEventLoop = () => new Promise(resolve => setImmediate(resolve));

export function mergeFromDatabaseFile(db, filename, { localGuid, allowLocal = true, directGuids = null, generation, batchSize = 500, maxDurationMs = 0, now } = {}) {
  // Open the source database inside serializedMerge so no file handle or read lock is held while waiting in queue.
  return serializedMerge(db, async () => {
    let conn;
    try {
      conn = openReadonlyDatabase(filename, 5000);
      conn.exec('BEGIN');
    } catch {
      conn?.close();
      throw new Error('Source database temporarily unavailable');
    }
    try {
      const source = readConnectionSyncManifest(conn, { includeDays: false });
      if (!source) throw new Error('Source database temporarily unavailable');
      return await syncFromSourceNow(db, source, {
        fetchDeviceDays: async guid => {
          await yieldEventLoop();
          const manifest = readConnectionSyncManifest(conn, { guids: [guid] });
          if (!manifest) throw new Error('Source database temporarily unavailable');
          return manifest.devices?.[guid] ?? null;
        },
        fetchBatch: async request => {
          await yieldEventLoop();
          return exportConnectionDeviceBatch(conn, request);
        },
        localGuid, allowLocal, directGuids, generation, batchSize, maxDurationMs, now
      });
    } finally {
      try { if (conn.isTransaction) conn.exec('COMMIT'); } catch {}
      conn.close();
    }
  });
}
