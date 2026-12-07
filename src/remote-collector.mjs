import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, mkdtemp, rename, rm, unlink } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdDecompressSync } from 'node:zlib';
import { createSchema, legacyDatabasePath, pluginDatabasePath, PRUNE_DETAILS_SQL, readDeviceGuid, SYNC_TABLES } from './database.mjs';
import { HarnessParser, enrichChannelRecords } from './harness_parser.mjs';
import { openReadonlyDatabase, sealSnapshot, snapshotDatabase, withTransaction } from './sqlite.mjs';

const root = () => process.env.ORCA_TPS_TOKENS_ROOT || path.join(homedir(), '.orca', 'tpsplugin');
const missing = error => error.code === 'ENOENT' ? null : Promise.reject(error);
const RESERVED_SETTINGS = new Set(['revision', 'syncCursor', 'syncBase']);
const VALID_TABLES = new Set(SYNC_TABLES);

function openWritableReplica(filename) {
  const db = new DatabaseSync(filename, { enableExtensionLoading: false });
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA trusted_schema=OFF;');
  return db;
}

function readReplicaState(filename, check = false) {
  const db = openReadonlyDatabase(filename, 5000);
  try {
    const get = db.prepare('SELECT value FROM settings WHERE key=?');
    const owner = JSON.parse(get.get('primaryId')?.value ?? 'null');
    const revision = JSON.parse(get.get('revision')?.value ?? 'null');
    const syncCursor = JSON.parse(get.get('syncCursor')?.value ?? 'null');
    const syncBase = JSON.parse(get.get('syncBase')?.value ?? 'null');
    if (typeof owner !== 'string' || !Number.isSafeInteger(revision) || revision < 0) throw new Error('Unknown database owner');
    if (check && db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error('Invalid snapshot');
    return { owner, revision, syncCursor, syncBase };
  } finally { db.close(); }
}

export async function replicaRevision(filename, check = false) {
  const info = await lstat(filename).catch(missing);
  if (!info) return null;
  if (!info.isFile()) throw new Error('Not a database file');
  const state = readReplicaState(filename, check);
  if (state.syncCursor !== null) return null;
  return { owner: state.owner, revision: state.revision };
}

function prepareReplicaStatements(db) {
  return {
    settings: db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)'),
    deleteSetting: db.prepare('DELETE FROM settings WHERE key = ?'),
    scan_progress: db.prepare('INSERT OR REPLACE INTO scan_progress VALUES (?, ?, ?)'),
    buckets: db.prepare('INSERT OR REPLACE INTO buckets VALUES (?, ?, ?, ?, ?, ?, ?)'),
    deleteBucket: db.prepare('DELETE FROM buckets WHERE kind=? AND day=? AND at=? AND project=? AND provider=? AND model=?'),
    seen: db.prepare('INSERT OR REPLACE INTO seen VALUES (?, ?)'),
    details: db.prepare('INSERT OR REPLACE INTO details VALUES (?, ?, ?, ?)'),
    detail_channels: db.prepare('INSERT OR REPLACE INTO detail_channels VALUES (?, ?, ?, ?)'),
    pruneBuckets: db.prepare('DELETE FROM buckets WHERE kind=? AND day<? AND project>=? AND project<?'),
    pruneSeen: db.prepare('DELETE FROM seen WHERE day<? AND id>=? AND id<?'),
    pruneDetails: db.prepare(PRUNE_DETAILS_SQL),
    pruneCursors: db.prepare('DELETE FROM scan_progress WHERE scanned_at<? AND source>=? AND source<?')
  };
}

async function removeDatabaseFiles(filename) {
  for (const suffix of ['', '-wal', '-shm']) await unlink(filename + suffix).catch(missing);
}

export function createRemoteOperations(directory = root()) {
  const parser = new HarnessParser();
  const filename = pluginDatabasePath(directory);
  const temporary = new Map();
  const syncSessions = new Map();
  const sentUnits = new Map();
  let statusCache = null;
  let retained = 0;
  let stamps = new Map();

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

  async function closeSyncSession(key, cleanupStage = true) {
    const session = syncSessions.get(key);
    if (!session) return;
    syncSessions.delete(key);
    try {
      try { session.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
      session.db.close();
    } catch {}
    if (cleanupStage && session.workDir) await rm(session.workDir, { recursive: true, force: true }).catch(() => {});
  }

  async function inspectReplica(owner) {
    const info = await lstat(filename).catch(missing);
    if (!info) {
      statusCache = null;
      return { exists: false };
    }
    if (!info.isFile()) throw new Error('Not a database file');
    if (statusCache && statusCache.mtimeMs === info.mtimeMs && statusCache.size === info.size) {
      if (statusCache.owner !== owner) throw new Error('Remote database belongs to another primary');
      return {
        exists: true, owner: statusCache.owner, revision: statusCache.revision,
        syncCursor: statusCache.syncCursor, syncBase: statusCache.syncBase
      };
    }
    let state;
    try { state = readReplicaState(filename); }
    catch {
      statusCache = null;
      return { exists: false, corrupt: true };
    }
    if (state.owner !== owner) throw new Error('Remote database belongs to another primary');
    statusCache = { mtimeMs: info.mtimeMs, size: info.size, ...state };
    return { exists: true, ...state };
  }

  const handlers = {
    async identify() {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const old = legacyDatabasePath(directory);
      const exists = (await lstat(old).catch(missing))?.isFile() === true;
      let legacyGuid;
      if (exists) {
        const db = openReadonlyDatabase(old, 5000);
        try { legacyGuid = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='deviceGuid'").get()?.value ?? 'null'); }
        finally { db.close(); }
      }
      return { guid: readDeviceGuid(directory, legacyGuid), platform: process.platform, hasHistory: exists };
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
    seed({ entries }) {
      stamps = new Map(entries);
      sentUnits.clear();
      retained = 0;
      return {};
    },
    async scan({ cutoff, roots }, emit) {
      for await (const unit of parser.readSince(cutoff, {
        roots, needsRead: source => stamps.get(source.key) !== source.stamp,
        progress: progress => emit({ progress })
      })) {
        const changes = newRecords(unit);
        for (let offset = 0; offset < changes.length; offset += 128) {
          await emit({ records: changes.slice(offset, offset + 128) });
        }
        await emit({ unit: { key: unit.key, stamp: unit.stamp } });
        if (unit.stamp !== null) stamps.set(unit.key, unit.stamp);
      }
      return {};
    },
    async enrich({ records, sessions }) {
      return enrichChannelRecords(records, sessions);
    },
    async replicaStatus({ owner }) {
      if (typeof owner !== 'string' || !owner) throw new Error('Invalid primary owner');
      return inspectReplica(owner);
    },
    async replicaBegin({ key, owner, mode, baseRevision = 0, reset = false }) {
      if (typeof key !== 'string' || !/^[a-f0-9]{24}$/.test(key) || syncSessions.has(key)) throw new Error('Invalid sync session');
      if (typeof owner !== 'string' || !owner) throw new Error('Invalid primary owner');
      if (!['create', 'stage', 'delta'].includes(mode)) throw new Error('Invalid sync mode');
      const parent = path.dirname(filename);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      statusCache = null;

      if (mode === 'create') {
        const current = await inspectReplica(owner);
        if (current.exists && current.syncCursor === null) {
          return { alreadyReady: true, revision: current.revision };
        }
        if (reset || current.corrupt || !current.exists) await removeDatabaseFiles(filename);
        const db = openWritableReplica(filename);
        try {
          createSchema(db);
          const stmt = prepareReplicaStatements(db);
          if (reset || current.corrupt || !current.exists) {
            withTransaction(db, () => {
              stmt.settings.run('primaryId', JSON.stringify(owner));
              stmt.settings.run('version', JSON.stringify(5));
              stmt.settings.run('revision', JSON.stringify(0));
              stmt.settings.run('syncBase', JSON.stringify(baseRevision));
              stmt.settings.run('syncCursor', JSON.stringify({ table: SYNC_TABLES[0], cursor: null }));
            });
          }
          syncSessions.set(key, { mode, owner, db, stmt, target: filename });
          await chmod(filename, 0o600).catch(() => {});
          return { ok: true };
        } catch (error) {
          db.close();
          throw error;
        }
      }

      if (mode === 'stage') {
        await inspectReplica(owner);
        const workDir = await mkdtemp(path.join(parent, '.orca-tps-'));
        const pending = path.join(workDir, 'tpslugin.db');
        const db = openWritableReplica(pending);
        try {
          createSchema(db);
          const stmt = prepareReplicaStatements(db);
          withTransaction(db, () => {
            stmt.settings.run('primaryId', JSON.stringify(owner));
            stmt.settings.run('version', JSON.stringify(5));
            stmt.settings.run('revision', JSON.stringify(0));
          });
          syncSessions.set(key, { mode, owner, db, stmt, target: pending, workDir });
          return { ok: true };
        } catch (error) {
          db.close();
          await rm(workDir, { recursive: true, force: true }).catch(() => {});
          throw error;
        }
      }

      // mode === 'delta'
      const current = await inspectReplica(owner);
      if (!current.exists || current.syncCursor !== null) throw new Error('Remote database is not ready for delta sync');
      const db = openWritableReplica(filename);
      try {
        const stmt = prepareReplicaStatements(db);
        syncSessions.set(key, { mode, owner, db, stmt, target: filename });
        return { ok: true, revision: current.revision };
      } catch (error) {
        db.close();
        throw error;
      }
    },
    async replicaBatch({ key, table, data, nextCursor, delta }) {
      const session = syncSessions.get(key);
      if (!session) throw new Error('Unknown sync session');
      const payload = JSON.parse(zstdDecompressSync(Buffer.from(data, 'base64')).toString('utf8'));
      const { db, stmt, mode } = session;

      if (delta) {
        withTransaction(db, () => {
          let lastRevision = null;
          for (const change of payload) {
            for (const [k, v] of change.settings ?? []) {
              if (!RESERVED_SETTINGS.has(k)) stmt.settings.run(k, v);
            }
            for (const row of change.scan_progress ?? []) stmt.scan_progress.run(...row);
            for (const row of change.seen ?? []) stmt.seen.run(...row);
            for (const row of change.details ?? []) stmt.details.run(...row);
            // detail_channels must be written after details because details insert trigger clears detail_channels.
            for (const row of change.detail_channels ?? []) stmt.detail_channels.run(...row);
            for (const row of change.buckets ?? []) stmt.buckets.run(...row);
            for (const dims of change.deleteBuckets ?? []) stmt.deleteBucket.run(...dims);
            for (const prune of change.prunes ?? []) {
              const limits = [prune.guid + '\x1f', prune.guid + '\x20'];
              stmt.pruneBuckets.run(0, prune.firstDay, ...limits);
              stmt.pruneBuckets.run(1, prune.firstDay, ...limits);
              stmt.pruneSeen.run(prune.firstDay, ...limits);
              stmt.pruneDetails.run(...limits, prune.detailDay, prune.firstDay);
              stmt.pruneCursors.run(prune.cursorCutoff, ...limits);
            }
            if (Number.isSafeInteger(change.revision)) lastRevision = change.revision;
          }
          if (lastRevision !== null) stmt.settings.run('revision', JSON.stringify(lastRevision));
        });
        return { ok: true };
      }

      if (!VALID_TABLES.has(table)) throw new Error('Invalid sync table');
      const writer = stmt[table];
      withTransaction(db, () => {
        for (const row of payload) {
          if (table === 'settings' && RESERVED_SETTINGS.has(row[0])) continue;
          writer.run(...row);
        }
        if (mode === 'create' && nextCursor !== undefined) {
          stmt.settings.run('syncCursor', JSON.stringify(nextCursor));
        }
      });
      return { ok: true };
    },
    async replicaEnd({ key, revision, abort = false }) {
      const session = syncSessions.get(key);
      if (!session) return {};
      const { mode, owner, db, stmt, target, workDir } = session;
      statusCache = null;

      if (abort) {
        await closeSyncSession(key, mode === 'stage');
        return {};
      }

      try {
        if (mode === 'create' || mode === 'stage') {
          withTransaction(db, () => {
            stmt.settings.run('primaryId', JSON.stringify(owner));
            stmt.settings.run('revision', JSON.stringify(revision));
            stmt.deleteSetting.run('syncCursor');
            stmt.deleteSetting.run('syncBase');
          });
          if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error('Invalid snapshot');
        }
        await closeSyncSession(key, false);

        if (mode === 'stage') {
          sealSnapshot(target);
          const state = await replicaRevision(target, true);
          if (state?.owner !== owner || state?.revision !== revision) throw new Error('Snapshot batch mismatch');
          const current = await inspectReplica(owner);
          if (!current.exists || current.syncCursor !== null || current.revision < revision) {
            await chmod(target, 0o600);
            for (const suffix of ['-wal', '-shm']) await unlink(filename + suffix).catch(missing);
            await rename(target, filename);
          }
          await rm(workDir, { recursive: true, force: true }).catch(() => {});
        }
        const final = await inspectReplica(owner);
        return { revision: final.revision ?? revision };
      } catch (error) {
        await closeSyncSession(key, mode === 'stage');
        throw error;
      }
    },
    async release({ key }) {
      await release(key);
      return {};
    }
  };

  return {
    execute(request, emit) {
      if (!Object.hasOwn(handlers, request.method)) throw new Error('Unknown collection request');
      return handlers[request.method](request.data ?? {}, emit);
    },
    async close() {
      await Promise.allSettled([
        ...[...temporary.keys()].map(release),
        ...[...syncSessions.keys()].map(key => closeSyncSession(key, true))
      ]);
    }
  };
}
