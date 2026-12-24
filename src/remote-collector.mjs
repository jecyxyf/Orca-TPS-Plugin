import { createHash, randomBytes } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, readdir, rename, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import {
  CHANNEL_DETAILS, cleanupLegacyManager, createSchema, exportConnectionDeviceBatch, exportDatabaseDeviceBatch,
  legacyDatabasePath, pluginDatabasePath, PRUNE_DETAILS_SQL, readConnectionSyncManifest,
  readDatabaseSyncManifest, readDeviceGuid, refreshSyncStateConfig, replicaDatabasePath,
  SYNC_TABLES, syncStateFingerprint, TOKENS_ROOT
} from './database.mjs';
import { prepareStorageMigration } from './storage-migration.mjs';
import { HarnessParser, enrichChannelRecords, usageSourceChanged } from './harness_parser.mjs';
import { prepareDetailPruning } from './request-store.mjs';
import { validInstallationId } from './leaderboard_stats.mjs';
import {
  checkpointWithoutWaiting, openReadonlyDatabase, openWalDatabase, sealSnapshot, snapshotDatabase, withTransaction
} from './sqlite.mjs';

const missing = error => error.code === 'ENOENT' ? null : Promise.reject(error);
const RESERVED_SETTINGS = new Set(['primaryId', 'version', 'revision', 'syncCursor', 'syncBase', 'generation']);
const VALID_TABLES = new Set(SYNC_TABLES);
const STALE_STAGE_MS = 30 * 60_000;
const DATABASE_VERSION = 5;
const MAX_DECOMPRESS_BYTES = 16 * 1024 * 1024;
const MAX_READ_SNAPSHOTS = 4;
const READ_SNAPSHOT_TTL_MS = 120_000;

function sqliteBusy(error) {
  const code = error?.errcode & 0xff;
  return code === 5 || code === 6;
}

// Let other operations release their locks between attempts. Only retry opens,
// reads and complete rollback-safe transactions, never a committed transfer.
async function retryReplicaBusy(operation) {
  const deadline = performance.now() + 1000;
  for (let wait = 20; ; wait = Math.min(wait * 2, 150)) {
    try { return operation(); }
    catch (error) {
      const remaining = deadline - performance.now();
      if (!sqliteBusy(error) || remaining <= 0) throw error;
      await delay(Math.min(remaining, wait));
    }
  }
}

const openWritableReplica = filename => retryReplicaBusy(() => openWalDatabase(filename, 0));
const writeReplica = (db, operation) => retryReplicaBusy(() => withTransaction(db, operation));

function isCorruptReplicaError(error) {
  const code = error?.errcode;
  if (sqliteBusy(error)) return false;
  const message = error?.message ?? '';
  if (/database is locked|database is busy/i.test(message)) return false;
  return code === 11 || code === 26 ||
    /database disk image is malformed|file is not a database|Invalid snapshot|Unknown database owner|no such table: settings/i.test(message);
}

function replicaState(db) {
  const get = db.prepare('SELECT value FROM settings WHERE key=?');
  const version = JSON.parse(get.get('version')?.value ?? 'null');
  const owner = JSON.parse(get.get('primaryId')?.value ?? 'null');
  const dbGeneration = JSON.parse(get.get('generation')?.value ?? 'null');
  const revision = JSON.parse(get.get('revision')?.value ?? 'null');
  const savedCursor = JSON.parse(get.get('syncCursor')?.value ?? 'null');
  const syncCursor = savedCursor?.compact ?? savedCursor;
  const syncBase = JSON.parse(get.get('syncBase')?.value ?? 'null');
  if (version !== DATABASE_VERSION || typeof owner !== 'string' || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error('Unknown database owner');
  }
  return {
    owner,
    generation: typeof dbGeneration === 'string' && dbGeneration ? dbGeneration : null,
    revision, syncCursor, syncBase
  };
}

// A competing collector may have committed during a lock wait or a long transfer.
// Re-check under the write lock before applying a batch or replacing a replica.
function verifyReplicaBase(db, base) {
  const state = replicaState(db);
  if (state.owner !== base.owner || state.generation !== base.generation ||
      state.revision !== base.revision || state.syncBase !== base.syncBase ||
      JSON.stringify(state.syncCursor) !== JSON.stringify(base.syncCursor)) {
    throw new Error('Remote database revision mismatch');
  }
}

function readReplicaState(filename, check = false, busyMs = 5000) {
  const db = openReadonlyDatabase(filename, busyMs);
  try {
    db.exec('BEGIN');
    const state = replicaState(db);
    if (check && db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error('Invalid snapshot');
    return state;
  } finally { db.close(); }
}

export async function replicaRevision(filename, check = false) {
  const info = await lstat(filename).catch(missing);
  if (!info) return null;
  if (!info.isFile()) throw new Error('Not a database file');
  const state = readReplicaState(filename, check);
  if (state.syncCursor !== null) return null;
  return { owner: state.owner, generation: state.generation, revision: state.revision };
}

function prepareReplicaStatements(db) {
  const settings = db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)');
  const compact = db.prepare("SELECT type FROM sqlite_schema WHERE name='seen'").get()?.type === 'view';
  const pruneDetails = compact ? prepareDetailPruning(db, CHANNEL_DETAILS) : db.prepare(PRUNE_DETAILS_SQL);
  return {
    settings,
    // Older collectors try to create indexes on the physical v5 tables when
    // resuming. Make them restart only an unfinished compact transfer instead.
    saveCursor(cursor) {
      settings.run('syncCursor', JSON.stringify(compact ? { compact: cursor } : cursor));
    },
    deleteSetting: db.prepare('DELETE FROM settings WHERE key = ?'),
    scan_progress: db.prepare('INSERT OR REPLACE INTO scan_progress VALUES (?, ?, ?)'),
    buckets: db.prepare('INSERT OR REPLACE INTO buckets VALUES (?, ?, ?, ?, ?, ?, ?)'),
    deleteBucket: db.prepare('DELETE FROM buckets WHERE kind=? AND day=? AND at=? AND project=? AND provider=? AND model=?'),
    seen: db.prepare('INSERT OR REPLACE INTO seen VALUES (?, ?)'),
    details: db.prepare('INSERT OR REPLACE INTO details VALUES (?, ?, ?, ?)'),
    detail_channels: db.prepare('INSERT OR REPLACE INTO detail_channels VALUES (?, ?, ?, ?)'),
    pruneBuckets: db.prepare('DELETE FROM buckets WHERE kind=? AND day<? AND project>=? AND project<?'),
    pruneSeen: db.prepare(compact ? 'UPDATE request_rows SET seen_day=NULL WHERE seen_day<? AND id>=? AND id<?'
      : 'DELETE FROM seen WHERE day<? AND id>=? AND id<?'),
    pruneDetails(lo, hi, detailDay, firstDay) {
      if (compact) pruneDetails.run({ lo, hi, detailDay, firstDay });
      else pruneDetails.run(lo, hi, detailDay, firstDay);
    },
    pruneCursors: db.prepare('DELETE FROM scan_progress WHERE scanned_at<? AND source>=? AND source<?'),
    retireBuckets: db.prepare('DELETE FROM buckets WHERE project>=? AND project<?'),
    retireRequests: compact ? [db.prepare('DELETE FROM request_rows WHERE id>=? AND id<?')]
      : [db.prepare('DELETE FROM seen WHERE id>=? AND id<?'), db.prepare('DELETE FROM details WHERE id>=? AND id<?')],
    retireCursors: db.prepare('DELETE FROM scan_progress WHERE source>=? AND source<?'),
    deleteDayBuckets: db.prepare('DELETE FROM buckets WHERE kind IN (0, 1) AND day=? AND project>=? AND project<?'),
    deleteDaySeen: db.prepare('DELETE FROM seen WHERE day=? AND id>=? AND id<?'),
    deleteDetail: db.prepare('DELETE FROM details WHERE id = ?')
  };
}

const TRANSIENT_FS_ERRORS = new Set(['EPERM', 'EBUSY', 'EACCES']);

async function retryFs(operation, attempts = 15) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (attempt >= attempts || !TRANSIENT_FS_ERRORS.has(error?.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, Math.min(100, 20 * (attempt + 1))));
    }
  }
}

async function unlinkIfPresent(filename) {
  try {
    await retryFs(() => unlink(filename));
  } catch (error) {
    if (error?.code === 'ENOENT') return;
    throw error;
  }
}

async function removeDatabaseFiles(filename) {
  for (const suffix of ['', '-wal', '-shm']) await unlinkIfPresent(filename + suffix);
}

export function createRemoteOperations(directory = TOKENS_ROOT, { staleStageMs = STALE_STAGE_MS, parser = new HarnessParser() } = {}) {
  const temporary = new Map();
  const syncSessions = new Map();
  const readSnapshots = new Map();
  const statusCaches = new Map();
  const sentUnits = new Map();
  let retained = 0;
  let stamps = new Map();
  let checkedStorage = false;
  const replicaPath = owner => replicaDatabasePath(directory, owner);

  function newRecords(unit) {
    const previous = sentUnits.get(unit.key);
    if (previous) {
      retained -= previous.size;
      sentUnits.delete(unit.key);
    }
    if (unit.records.length > 8192) return unit.records;
    const signatures = new Map();
    const changes = unit.records.filter(record => {
      const key = JSON.stringify([record.provider, record.sessionId, record.id]);
      const digest = createHash('sha256').update(JSON.stringify(record)).digest('hex');
      signatures.set(key, digest);
      return previous?.get(key) !== digest;
    });
    sentUnits.set(unit.key, signatures);
    retained += signatures.size;
    while (retained > 8192 || sentUnits.size > 64) {
      const oldest = sentUnits.keys().next().value;
      retained -= sentUnits.get(oldest).size;
      sentUnits.delete(oldest);
    }
    return changes;
  }

  async function release(key) {
    const work = temporary.get(key);
    if (!work) return;
    temporary.delete(key);
    await rm(work, { recursive: true, force: true });
  }

  async function allocate(key, parent) {
    if (typeof key !== 'string' || !/^[a-f0-9]{24}$/.test(key) || temporary.has(key)) throw new Error('Invalid transfer');
    const work = await mkdtemp(path.join(parent, '.orca-tps-'));
    temporary.set(key, work);
    return path.join(work, 'tpslugin.db');
  }

  async function cleanupStaleStages(parent) {
    const entries = await readdir(parent, { withFileTypes: true }).catch(() => []);
    const activeDirs = new Set([...syncSessions.values()].map(session => session.workDir).filter(Boolean));
    const cutoff = Date.now() - staleStageMs;
    await Promise.all(entries.map(async entry => {
      if (!entry.isDirectory() || !entry.name.startsWith('.orca-tps-')) return;
      const fullPath = path.join(parent, entry.name);
      if (activeDirs.has(fullPath)) return;
      const info = await lstat(fullPath).catch(missing);
      if (info && info.mtimeMs <= cutoff) await rm(fullPath, { recursive: true, force: true }).catch(() => {});
    }));
  }

  async function closeSyncSession(key, cleanupStage = true) {
    const session = syncSessions.get(key);
    if (!session) return;
    syncSessions.delete(key);
    // A live reader can keep using its WAL snapshot. Only a private stage must
    // have all frames in the main file before that file is published.
    try {
      if (session.mode !== 'stage' || !cleanupStage) {
        const result = checkpointWithoutWaiting(session.db);
        if (session.mode === 'stage' && (result.busy || result.log !== 0)) {
          throw new Error('Could not checkpoint staged replica');
        }
      }
    } finally { session.db.close(); }
    if (cleanupStage && session.workDir) await rm(session.workDir, { recursive: true, force: true }).catch(() => {});
  }

  function closeReadSnapshot(snapshotId) {
    const snap = readSnapshots.get(snapshotId);
    if (!snap) return;
    readSnapshots.delete(snapshotId);
    clearTimeout(snap.timer);
    try { if (snap.db.isTransaction) snap.db.exec('COMMIT'); } catch {}
    try { snap.db.close(); } catch {}
  }

  function touchReadSnapshot(snapshotId, sourceId) {
    const snap = readSnapshots.get(snapshotId);
    if (!snap || snap.sourceId !== sourceId) throw new Error('Sync snapshot expired');
    clearTimeout(snap.timer);
    snap.timer = setTimeout(() => closeReadSnapshot(snapshotId), READ_SNAPSHOT_TTL_MS);
    snap.timer.unref?.();
    return snap.db;
  }

  function refreshAllReadSnapshots() {
    for (const [id, snap] of readSnapshots) {
      clearTimeout(snap.timer);
      snap.timer = setTimeout(() => closeReadSnapshot(id), READ_SNAPSHOT_TTL_MS);
      snap.timer.unref?.();
    }
  }

  async function inspectReplica(owner) {
    const filename = replicaPath(owner);
    const [info, walInfo] = await Promise.all([
      lstat(filename, { bigint: true }).catch(missing),
      lstat(filename + '-wal', { bigint: true }).catch(missing)
    ]);
    if (!info) {
      statusCaches.delete(owner);
      return { exists: false };
    }
    if (!info.isFile()) throw new Error('Not a database file');
    const walMtimeNs = walInfo?.isFile() ? walInfo.mtimeNs : null;
    const walSize = walInfo?.isFile() ? walInfo.size : null;
    const cached = statusCaches.get(owner);
    if (cached && cached.ino === info.ino && cached.ctimeNs === info.ctimeNs &&
        cached.mtimeNs === info.mtimeNs && cached.size === info.size &&
        cached.walMtimeNs === walMtimeNs && cached.walSize === walSize) {
      if (cached.owner !== owner) throw new Error('Remote database belongs to another primary');
      return {
        exists: true, owner: cached.owner, generation: cached.generation, revision: cached.revision,
        syncCursor: cached.syncCursor, syncBase: cached.syncBase
      };
    }
    let state;
    try { state = await retryReplicaBusy(() => readReplicaState(filename, false, 0)); }
    catch (error) {
      statusCaches.delete(owner);
      if (isCorruptReplicaError(error)) return { exists: false, corrupt: true };
      throw error;
    }
    if (state.owner !== owner) throw new Error('Remote database belongs to another primary');
    statusCaches.set(owner, {
      ino: info.ino, ctimeNs: info.ctimeNs, mtimeNs: info.mtimeNs, size: info.size,
      walMtimeNs, walSize, ...state
    });
    return { exists: true, ...state };
  }

  function resolveSyncSourcePath(sourceId) {
    if (sourceId === 'primary') return pluginDatabasePath(directory);
    if (typeof sourceId === 'string' && sourceId.startsWith('replica:')) {
      return replicaPath(sourceId.slice('replica:'.length));
    }
    throw new Error('Invalid sync source');
  }

  async function remoteSyncSummary(excludeOwner = null) {
    const state = await refreshSyncStateConfig(directory);
    const { fingerprint, files } = syncStateFingerprint(state, { excludeOwner, includePrimary: true });
    return { fingerprint, files, updatedAt: state.updatedAt };
  }

  // Device digests per source file, reused until that file's size or modification time changes.
  const digestCache = new Map();
  function sourceDigest(sourceId, fileInfo) {
    const signature = JSON.stringify(fileInfo);
    const cached = digestCache.get(sourceId);
    if (cached?.signature === signature) return cached.manifest;
    const manifest = readDatabaseSyncManifest(resolveSyncSourcePath(sourceId), { includeDays: false });
    if (!manifest) throw new Error('Source database temporarily unavailable');
    digestCache.set(sourceId, { signature, manifest });
    return manifest;
  }

  const handlers = {
    async identify({ owner = null, checkStorage = true } = {}) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const first = checkStorage && !checkedStorage;
      checkedStorage = true;
      let migration, deferred = false;
      if (first) {
        await cleanupLegacyManager(directory);
        migration = await prepareStorageMigration(directory, { log() { deferred = true; } });
        await migration?.applyRemote();
      }
      await cleanupStaleStages(path.join(directory, 'sync'));
      await cleanupStaleStages(path.join(directory, 'sync', 'replicas'));
      const old = first && legacyDatabasePath(directory);
      const exists = old && (await lstat(old).catch(missing))?.isFile() === true;
      let legacyGuid, hasHistory = false;
      if (exists) {
        let db;
        try {
          db = openReadonlyDatabase(old, 5000);
          const get = db.prepare('SELECT value FROM settings WHERE key=?');
          const version = JSON.parse(get.get('version')?.value ?? 'null');
          if ([3, 4, 5].includes(version)) {
            hasHistory = true;
            legacyGuid = JSON.parse(get.get('deviceGuid')?.value ?? 'null');
          }
        } catch {}
        finally { db?.close(); }
      }
      const syncState = await remoteSyncSummary(owner);
      const guid = readDeviceGuid(directory, migration?.deviceGuid ?? legacyGuid);
      migration?.finish();
      return { guid, platform: process.platform, hasHistory, syncState, ...(deferred && { storageDeferred: true }) };
    },
    async history({ key }) {
      const destination = await allocate(key, tmpdir());
      await snapshotDatabase(legacyDatabasePath(directory), destination);
      const db = openReadonlyDatabase(destination);
      let split;
      try { split = db.prepare("SELECT value FROM settings WHERE key='version'").get()?.value === '3'; }
      finally { db.close(); }
      if (!split) return { filename: destination };
      const daily = path.join(path.dirname(destination), 'daily.db');
      await snapshotDatabase(legacyDatabasePath(directory, 'daily.db'), daily);
      return { filename: destination, daily };
    },
    async release({ key }) {
      await release(key);
      return {};
    },
    seed({ entries }) {
      stamps = new Map(entries);
      sentUnits.clear();
      retained = 0;
      return {};
    },
    async scan({ cutoff, roots }, emit) {
      for await (const unit of parser.readSince(cutoff, {
        roots, needsRead: source => usageSourceChanged(source, stamps.get(source.key)),
        progress: progress => emit({ progress })
      })) {
        const changes = newRecords(unit);
        for (let offset = 0; offset < changes.length; offset += 128) {
          await emit({ records: changes.slice(offset, offset + 128) });
        }
        await emit({ unit: { key: unit.key, stamp: unit.stamp, ...(unit.excluded ? { excluded: unit.excluded } : {}) } });
        if (unit.stamp !== null) stamps.set(unit.key, unit.stamp);
      }
      return {};
    },
    async enrich({ records, sessions }) {
      return enrichChannelRecords(records, sessions);
    },
    async replicaStatus({ owner }) {
      replicaPath(owner);
      const [status, syncState] = await Promise.all([
        inspectReplica(owner),
        remoteSyncSummary(owner)
      ]);
      return { ...status, syncState };
    },
    async syncManifest({ excludeOwner = null } = {}) {
      const state = await refreshSyncStateConfig(directory);
      const { fingerprint, files } = syncStateFingerprint(state, { excludeOwner, includePrimary: true });
      const sources = [];
      for (const [sourceId, fileInfo] of Object.entries(files)) {
        const manifest = sourceDigest(sourceId, fileInfo);
        sources.push({
          sourceId,
          owner: manifest.owner,
          generation: manifest.generation,
          revision: manifest.revision,
          latestAt: manifest.latestAt,
          devices: manifest.devices
        });
      }
      for (const sourceId of digestCache.keys()) if (!Object.hasOwn(files, sourceId)) digestCache.delete(sourceId);
      return { fingerprint, files, updatedAt: state.updatedAt, sources };
    },
    async syncSnapshotBegin({ sourceId }) {
      const filename = resolveSyncSourcePath(sourceId);
      while (readSnapshots.size >= MAX_READ_SNAPSHOTS) {
        closeReadSnapshot(readSnapshots.keys().next().value);
      }
      const db = openReadonlyDatabase(filename, 5000);
      let manifest;
      try {
        db.exec('BEGIN');
        // Execute a read immediately so SQLite pins the WAL snapshot right now and rejects incomplete DBs.
        manifest = readConnectionSyncManifest(db, { includeDays: false });
        if (!manifest) throw new Error('Source database temporarily unavailable');
      } catch (error) {
        try { if (db.isTransaction) db.exec('COMMIT'); } catch {}
        db.close();
        throw error;
      }
      const snapshotId = randomBytes(12).toString('hex');
      const timer = setTimeout(() => closeReadSnapshot(snapshotId), READ_SNAPSHOT_TTL_MS);
      timer.unref?.();
      readSnapshots.set(snapshotId, { db, sourceId, timer });
      return { snapshotId, devices: manifest.devices };
    },
    async syncSnapshotEnd({ snapshotId }) {
      if (typeof snapshotId === 'string') closeReadSnapshot(snapshotId);
      return {};
    },
    async syncDeviceDays({ sourceId, guid, snapshotId = null }) {
      const manifest = snapshotId !== null
        ? readConnectionSyncManifest(touchReadSnapshot(snapshotId, sourceId), { guids: [guid] })
        : readDatabaseSyncManifest(resolveSyncSourcePath(sourceId), { guids: [guid] });
      if (!manifest) throw new Error('Source database temporarily unavailable');
      return { device: manifest.devices?.[guid] ?? null };
    },
    async syncExport({ sourceId, guid, kind, day = null, afterAt = 0, ids = null, cursor = null, limit = 500, snapshotId = null }) {
      const options = { guid, kind, day, afterAt, ids, cursor, limit };
      const { rows, nextCursor, done } = snapshotId !== null
        ? exportConnectionDeviceBatch(touchReadSnapshot(snapshotId, sourceId), options)
        : exportDatabaseDeviceBatch(resolveSyncSourcePath(sourceId), options);
      const data = zstdCompressSync(Buffer.from(JSON.stringify(rows))).toString('base64');
      return { data, nextCursor, done };
    },
    async replicaBegin({ key, owner, dbGeneration = null, mode, baseRevision, reset = false, replace = false }) {
      if (typeof key !== 'string' || !/^[a-f0-9]{24}$/.test(key) || syncSessions.has(key)) throw new Error('Invalid sync session');
      const filename = replicaPath(owner);
      if (dbGeneration !== null && (typeof dbGeneration !== 'string' || !dbGeneration)) throw new Error('Invalid primary generation');
      if (!['create', 'stage', 'delta'].includes(mode)) throw new Error('Invalid sync mode');
      // Close any stale in-flight session for the same owner before opening a new transfer.
      for (const [existingKey, existingSession] of [...syncSessions.entries()]) {
        if (existingSession.owner === owner) await closeSyncSession(existingKey, existingSession.mode === 'stage');
      }
      const parent = path.dirname(filename);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      await cleanupStaleStages(parent);
      statusCaches.delete(owner);

      if (mode === 'create') {
        const initialBase = Number.isSafeInteger(baseRevision) && baseRevision >= 0 ? baseRevision : 0;
        const current = await inspectReplica(owner);
        const sameGeneration = dbGeneration === null || current.generation === dbGeneration;
        if (current.exists && current.syncCursor === null && sameGeneration) {
          return { alreadyReady: true, revision: current.revision, generation: current.generation };
        }
        const shouldReset = reset || current.corrupt || !current.exists || !sameGeneration;
        if (shouldReset) await removeDatabaseFiles(filename);
        const db = await openWritableReplica(filename);
        try {
          let stmt;
          if (shouldReset) {
            createSchema(db, () => {
              stmt = prepareReplicaStatements(db);
              stmt.settings.run('primaryId', JSON.stringify(owner));
              if (dbGeneration) stmt.settings.run('generation', JSON.stringify(dbGeneration));
              stmt.settings.run('version', JSON.stringify(5));
              stmt.settings.run('revision', JSON.stringify(0));
              stmt.settings.run('syncBase', JSON.stringify(initialBase));
              stmt.saveCursor({ table: SYNC_TABLES[0], cursor: null });
            });
          } else {
            // Continue an interrupted v5 transfer in its original physical layout.
            stmt = prepareReplicaStatements(db);
          }
          syncSessions.set(key, { mode, owner, dbGeneration, db, stmt, target: filename, destination: filename });
          await chmod(filename, 0o600).catch(() => {});
          return { ok: true, reset: shouldReset };
        } catch (error) {
          db.close();
          throw error;
        }
      }

      if (mode === 'stage') {
        const base = await inspectReplica(owner);
        const workDir = await mkdtemp(path.join(parent, '.orca-tps-'));
        const pending = path.join(workDir, 'tpslugin.db');
        let db;
        try {
          db = await openWritableReplica(pending);
          let stmt;
          createSchema(db, () => {
            stmt = prepareReplicaStatements(db);
            stmt.settings.run('primaryId', JSON.stringify(owner));
            if (dbGeneration) stmt.settings.run('generation', JSON.stringify(dbGeneration));
            stmt.settings.run('version', JSON.stringify(5));
            stmt.settings.run('revision', JSON.stringify(0));
          });
          syncSessions.set(key, {
            mode, owner, dbGeneration, db, stmt, target: pending, destination: filename, workDir, base, replace: Boolean(replace)
          });
          return { ok: true };
        } catch (error) {
          db?.close();
          await rm(workDir, { recursive: true, force: true }).catch(() => {});
          throw error;
        }
      }

      // mode === 'delta'
      const current = await inspectReplica(owner);
      if (!current.exists || current.syncCursor !== null) throw new Error('Remote database is not ready for delta sync');
      if (dbGeneration !== null && current.generation !== dbGeneration) throw new Error('Remote database generation mismatch');
      if (baseRevision !== undefined && baseRevision !== null) {
        if (!Number.isSafeInteger(baseRevision) || current.revision !== baseRevision) {
          throw new Error('Remote database revision mismatch');
        }
      }
      const db = await openWritableReplica(filename);
      try {
        const stmt = prepareReplicaStatements(db);
        syncSessions.set(key, { mode, owner, dbGeneration, db, stmt, target: filename, destination: filename, base: current });
        return { ok: true, revision: current.revision };
      } catch (error) {
        db.close();
        throw error;
      }
    },
    async replicaBatch({ key, table, data, nextCursor, delta }) {
      const session = syncSessions.get(key);
      if (!session) throw new Error('Unknown sync session');
      const payload = JSON.parse(zstdDecompressSync(Buffer.from(data, 'base64'), { maxOutputLength: MAX_DECOMPRESS_BYTES }).toString('utf8'));
      if (!Array.isArray(payload)) throw new Error('Invalid sync batch');
      const { db, stmt, mode } = session;

      if (delta) {
        const committed = await writeReplica(db, () => {
          if (mode === 'delta') verifyReplicaBase(db, session.base);
          let lastRevision = null;
          for (const change of payload) {
            if (!change || typeof change !== 'object') continue;
            // A replaced day clears its buckets and primary seen rows before re-inserting; existing details and aliases survive.
            for (const { guid, day } of change.dayDeletes ?? []) {
              if (!validInstallationId(guid) || typeof day !== 'string' || !day) continue;
              const limits = [guid + '\x1f', guid + '\x20'];
              stmt.deleteDayBuckets.run(day, ...limits);
              stmt.deleteDaySeen.run(day, ...limits);
            }
            for (const [k, v] of change.settings ?? []) {
              if (typeof k === 'string' && typeof v === 'string' && !RESERVED_SETTINGS.has(k)) stmt.settings.run(k, v);
            }
            for (const row of change.scan_progress ?? []) stmt.scan_progress.run(...row);
            for (const row of change.seen ?? []) stmt.seen.run(...row);
            for (const id of change.deleteDetails ?? []) {
              if (typeof id === 'string') stmt.deleteDetail.run(id);
            }
            for (const row of change.details ?? []) stmt.details.run(...row);
            // detail_channels must be written after details because details insert trigger clears detail_channels.
            for (const row of change.detail_channels ?? []) stmt.detail_channels.run(...row);
            for (const dims of change.deleteBuckets ?? []) stmt.deleteBucket.run(...dims);
            for (const row of change.buckets ?? []) stmt.buckets.run(...row);
            for (const prune of change.prunes ?? []) {
              if (!validInstallationId(prune?.guid)) continue;
              const limits = [prune.guid + '\x1f', prune.guid + '\x20'];
              stmt.pruneBuckets.run(0, prune.firstDay, ...limits);
              stmt.pruneBuckets.run(1, prune.firstDay, ...limits);
              stmt.pruneSeen.run(prune.firstDay, ...limits);
              stmt.pruneDetails(...limits, prune.detailDay, prune.firstDay);
              stmt.pruneCursors.run(prune.cursorCutoff, ...limits);
            }
            for (const guid of change.retires ?? []) {
              if (!validInstallationId(guid)) continue;
              const limits = [guid + '\x1f', guid + '\x20'];
              stmt.retireBuckets.run(...limits);
              for (const remove of stmt.retireRequests) remove.run(...limits);
              stmt.retireCursors.run(...limits);
              stmt.deleteSetting.run('published:' + guid);
              stmt.deleteSetting.run('account:' + guid);
            }
            if (Number.isSafeInteger(change.revision)) lastRevision = change.revision;
          }
          if (mode === 'delta' && lastRevision !== null) stmt.settings.run('revision', JSON.stringify(lastRevision));
          return lastRevision;
        });
        if (mode === 'delta' && committed !== null) session.base.revision = committed;
        return { ok: true };
      }

      if (!VALID_TABLES.has(table)) throw new Error('Invalid sync table');
      const writer = stmt[table];
      await writeReplica(db, () => {
        for (const row of payload) {
          if (table === 'settings' && RESERVED_SETTINGS.has(row[0])) continue;
          writer.run(...row);
        }
        if (mode === 'create' && nextCursor !== undefined) {
          stmt.saveCursor(nextCursor);
        }
      });
      return { ok: true };
    },
    async replicaEnd({ key, revision, abort = false }) {
      const session = syncSessions.get(key);
      if (!session) return {};
      const { mode, owner, dbGeneration, db, stmt, target, destination, workDir, replace } = session;
      statusCaches.delete(owner);

      if (abort) {
        await closeSyncSession(key, mode === 'stage');
        return {};
      }

      try {
        if (mode === 'create' || mode === 'stage') {
          await writeReplica(db, () => {
            stmt.settings.run('primaryId', JSON.stringify(owner));
            if (dbGeneration) stmt.settings.run('generation', JSON.stringify(dbGeneration));
            stmt.settings.run('revision', JSON.stringify(revision));
            stmt.deleteSetting.run('syncCursor');
            stmt.deleteSetting.run('syncBase');
          });
          if (mode === 'create' && db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') {
            throw new Error('Invalid snapshot');
          }
        }
        await closeSyncSession(key, false);

        if (mode === 'stage') {
          // Keep the verified stage in WAL mode. Reopening a DELETE-mode
          // snapshot for the first delta would require evicting every reader.
          const state = await replicaRevision(target, true);
          if (state?.owner !== owner || state?.revision !== revision || (dbGeneration && state?.generation !== dbGeneration)) {
            throw new Error('Snapshot batch mismatch');
          }
          const current = await inspectReplica(owner);
          if (replace || !current.exists || current.syncCursor !== null || (dbGeneration && current.generation !== dbGeneration) || current.revision < revision) {
            await chmod(target, 0o600);
            if (current.exists) {
              await retryReplicaBusy(() => sealSnapshot(destination, {
                busyMs: 0, verify: existing => verifyReplicaBase(existing, session.base)
              }));
            }
            await retryFs(() => rename(target, destination));
          }
          await rm(workDir, { recursive: true, force: true }).catch(() => {});
        }
        const final = await inspectReplica(owner);
        const state = await refreshSyncStateConfig(directory);
        const syncState = syncStateFingerprint(state, { excludeOwner: owner, includePrimary: true });
        return {
          revision: final.revision ?? revision,
          generation: final.generation ?? dbGeneration ?? null,
          syncState: { ...syncState, updatedAt: state.updatedAt },
          writtenFile: state.files['replica:' + owner] ?? null
        };
      } catch (error) {
        await closeSyncSession(key, mode === 'stage');
        if (mode === 'stage' && workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
        throw error;
      }
    }
  };

  return {
    execute(request, emit) {
      if (!Object.hasOwn(handlers, request.method)) throw new Error('Unknown collection request');
      refreshAllReadSnapshots();
      const wrappedEmit = emit ? event => { refreshAllReadSnapshots(); return emit(event); } : emit;
      return handlers[request.method](request.data ?? {}, wrappedEmit);
    },
    async close() {
      for (const snapshotId of [...readSnapshots.keys()]) closeReadSnapshot(snapshotId);
      await Promise.allSettled([
        ...[...temporary.keys()].map(release),
        ...[...syncSessions.keys()].map(key => closeSyncSession(key, true))
      ]);
    }
  };
}
