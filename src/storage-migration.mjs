import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, unlinkSync, writeFileSync
} from 'node:fs';
import path from 'node:path';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import {
  addBucket, adoptLocalPrimaryId, CATCH_UP_BATCH_SIZE, cleanupLegacyManager, createCatchUpGate,
  openPluginDatabase, pluginDatabasePath, readRemoteDeviceCache, replicaDatabasePath,
  serializedMerge, syncPeersPath, syncStatePath, whenMergesIdle
} from './database.mjs';
import { legacyLocalUsageDatabasePath, storageRoots } from './harnesses.mjs';
import { HOUR_MS, RANKING_HOURS, USAGE_COUNTER, validInstallationId } from './leaderboard_stats.mjs';
import { calendarFor } from './personal_stats.mjs';
import { openReadonlyDatabase, openWalDatabase, sealSnapshot, snapshotDatabase } from './sqlite.mjs';

const stat = file => lstatSync(file, { bigint: true, throwIfNoEntry: false });
const regular = file => stat(file)?.isFile() === true;
const exists = file => Boolean(stat(file));
const makeDir = dir => mkdirSync(dir, { recursive: true, mode: 0o700 });
const sidecars = ['-wal', '-shm', '-journal'];
const setting = (db, key) => JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? 'null');

function plainPath(file) {
  for (let p = path.resolve(file); p !== path.dirname(p); p = path.dirname(p)) {
    if (stat(p)?.isSymbolicLink()) return false;
  }
  return true;
}

function stamp(file) {
  const s = stat(file);
  if (!s) return null;
  if (!s.isFile() || s.nlink !== 1n || !plainPath(file)) throw new Error('Not a standalone TPS file');
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');
}

// WAL frames are committed data. Never remove a database that changed after we took its snapshot.
function fingerprint(file) {
  const main = stamp(file);
  if (!main) throw new Error('Source database disappeared');
  for (const suffix of sidecars) {
    const entry = stat(file + suffix);
    if (entry && (!entry.isFile() || entry.nlink !== 1n)) throw new Error('Unsafe SQLite sidecar');
  }
  if (stat(file + '-journal')?.size) throw new Error('Source database has an active journal');
  const wal = file + '-wal';
  return main + '/' + (stat(wal)?.size ? stamp(wal) : '');
}

function read(file, fn, busyMs = 250) {
  if (!regular(file)) throw new Error('Database unavailable');
  const db = openReadonlyDatabase(file, busyMs);
  try { return fn(db); }
  finally { db.close(); }
}

function check(db) {
  if (db.prepare('PRAGMA integrity_check(1)').get().integrity_check !== 'ok') {
    throw new Error('Database integrity check failed');
  }
}

function inspect(db, type, owner) {
  check(db);
  if (type === 'cache') {
    const version = db.prepare('PRAGMA user_version').get().user_version;
    if (version < 1 || version > 3) throw new Error('Unsupported panel cache');
    db.prepare('SELECT panel,current_scope,current_at,previous_scope,previous_snapshot,previous_at FROM panel_cache LIMIT 0');
    const row = db.prepare("SELECT current_snapshot FROM panel_cache WHERE panel='usage-collection'").get();
    return { guid: row && JSON.parse(row.current_snapshot)?.deviceGuid };
  }
  const version = setting(db, 'version'), guid = setting(db, 'deviceGuid');
  const primary = setting(db, 'primaryId');
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
  const known = new Set(['settings', 'scan_progress', 'buckets', 'seen', 'details', 'detail_channels', 'request_rows', 'channel_keys']);
  if (type === 'manager' && version === 3) known.add('pending');
  if (tables.some(({ name }) => !known.has(name))) throw new Error('Unexpected tables in the old database');
  db.prepare('SELECT id, day, at, record FROM details LIMIT 0');
  db.prepare('SELECT id, day FROM seen LIMIT 0');
  db.prepare('SELECT source, stamp, scanned_at FROM scan_progress LIMIT 0');
  if (version !== 3) db.prepare('SELECT kind, day, at, project, provider, model, counters FROM buckets LIMIT 0');
  if (type === 'manager') {
    if (primary || ![3, 4, 5].includes(version)) throw new Error('Unknown manager database');
  } else if (version !== 5 || !validInstallationId(primary) || (owner && owner !== primary) ||
      (!owner && (!validInstallationId(guid) || setting(db, 'syncCursor')))) {
    throw new Error('Invalid TPS database identity');
  }
  if (type === 'replica') {
    // An interrupted transfer reports revision 0 until its final batch commits.
    const partial = setting(db, 'syncCursor') !== null;
    const revision = setting(db, partial ? 'syncBase' : 'revision');
    if (!Number.isSafeInteger(revision) || revision < 0) throw new Error('Unknown replica revision');
    return { guid, version, primary, generation: setting(db, 'generation'), revision, partial };
  }
  return { guid, version, primary };
}

// Publish the finished snapshot without replacing a target created by another worker.
async function copyDatabase(entry) {
  const { file, target, type, owner } = entry;
  if (exists(target)) {
    if (!regular(target) || !plainPath(target)) throw new Error('Unsafe migration destination');
    return;
  }
  if (!plainPath(target) || sidecars.some(s => exists(target + s))) throw new Error('Destination not empty');
  makeDir(path.dirname(target));
  const dir = mkdtempSync(path.join(path.dirname(target), '.orca-tps-'));
  const temp = path.join(dir, 'copy.db');
  try {
    await snapshotDatabase(file, temp);
    chmodSync(temp, 0o600);
    read(temp, db => inspect(db, type, owner));
    if (fingerprint(file) !== entry.signature) throw new Error('Source changed during copy');
    linkSync(temp, target);
    entry.copied = true;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

function validateIdentity(entry, deviceGuid, owner) {
  if (entry.type === 'manager') {
    if (entry.guid && entry.guid !== deviceGuid) throw new Error('Different manager device');
    entry.guid = deviceGuid;
  } else if (entry.primary !== owner || entry.guid !== deviceGuid) {
    throw new Error('Different primary database');
  }
}

function includesCounters(value, before) {
  if (!value) return false;
  const after = JSON.parse(value);
  if (!Array.isArray(before) || !Array.isArray(after) || before.length !== after.length) return false;
  return before.every((count, i) => {
    if (!Number.isFinite(count) || !Number.isFinite(after[i])) return false;
    // Re-batching can change the order of floating point speed additions. Counts
    // and tokens still have to match exactly unless live requests were added.
    const tolerance = i === USAGE_COUNTER.speedSum ? Math.abs(count) * 1e-10 : 0;
    return after[0] > before[0] ? after[i] + tolerance >= count : Math.abs(after[i] - count) <= tolerance;
  });
}

// In a split (v3) store daily.db can be behind its pending journal. Verify the
// committed totals including those deltas, even if an earlier import already ran.
function splitTotals(old) {
  const state = old.prepare('SELECT value FROM daily.settings WHERE key=?');
  const applied = Number(state.get('applied')?.value);
  const latest = old.prepare("SELECT seq FROM main.sqlite_sequence WHERE name='pending'").get()?.seq ?? 0;
  if (state.get('generation')?.value !== setting(old, 'generation') ||
      !Number.isSafeInteger(applied) || applied < 0 || applied > latest) throw new Error('Invalid daily journal');
  const totals = new Map();
  for (const row of old.prepare('SELECT kind,day,at,project,provider,model,counters FROM daily.buckets').iterate()) {
    totals.set(JSON.stringify([row.kind, row.day, row.at, row.project, row.provider, row.model]), JSON.parse(row.counters));
  }
  for (const { buckets } of old.prepare('SELECT buckets FROM main.pending WHERE id>? ORDER BY id').iterate(applied)) {
    for (const [key, delta] of JSON.parse(buckets)) {
      const values = totals.get(key) ?? delta.map(() => 0);
      totals.set(key, values.map((v, i) => v + delta[i]));
    }
  }
  return totals;
}

function checkSplitTotals(old, prefix) {
  const find = old.prepare('SELECT counters FROM newer.buckets WHERE kind=? AND day=? AND at=? AND project=? AND provider=? AND model=?');
  for (const [key, expected] of splitTotals(old)) {
    const fields = JSON.parse(key);
    fields[3] = prefix + fields[3];
    if (expected[0] > 0 && !includesCounters(find.get(...fields)?.counters, expected)) return false;
  }
  return true;
}

// Keep at most one batch outstanding. Reading/verification never blocks Orca's event
// loop and the reader cannot build a queue ahead of scans or interactive requests.
async function runMigration(db, paths, {
  signal, log = () => {}, rankingHour, onLocalChange, waitForHistory = createCatchUpGate(signal)
} = {}) {
  signal?.throwIfAborted();
  const generation = db.ensureCurrent();
  const identity = { deviceGuid: db.deviceGuid, owner: db.setting('primaryId') };
  const reader = new Worker(new URL(import.meta.url), {
    workerData: { tpsMigration: { ...paths, identity, rankingHour } }, execArgv: []
  });
  const restore = db.deferHistoryCheckpoints();
  const stop = () => { void reader.terminate(); };
  signal?.addEventListener('abort', stop, { once: true });
  let failure, receivedDetails = false;
  async function applyBatch(batch) {
    // The reader waits for the acknowledgement, so at most one batch is pending.
    // A busy merge can consume the remainder of the current round.
    await whenMergesIdle(db);
    await waitForHistory();
    await serializedMerge(db, () => {
      signal?.throwIfAborted();
      db.ensureCurrent(generation);
      if (batch.kind === 'archive') db.retainArchive(batch.packet, batch.relays);
      else db.mergeHistoryBatch(batch, generation);
      // Publish the first rows immediately and the completed local totals before
      // acknowledging the last batch. The worker may remove the old file next.
      if (batch.guid === db.deviceGuid && (batch.kind === 'metadata' || (!receivedDetails && batch.kind === 'details'))) {
        if (batch.kind === 'details') receivedDetails = true;
        onLocalChange?.();
      }
      reader.postMessage(true);
    });
  }
  reader.on('message', batch => {
    if (signal?.aborted) return;
    if (batch.warning) return log(batch.warning);
    void applyBatch(batch).catch(error => { failure = error; stop(); });
  });
  try {
    const [code] = await once(reader, 'exit');
    signal?.throwIfAborted();
    if (failure) throw failure;
    if (code !== 0) throw new Error('History reader stopped before completion');
  } finally {
    signal?.removeEventListener('abort', stop);
    restore();
  }
}

async function sendBatch(batch) {
  parentPort.postMessage(batch);
  await once(parentPort, 'message');
}

async function streamHistory(entry, rankingHour) {
  const old = openReadonlyDatabase(entry.file);
  let checkpoint;
  try {
    if (!regular(entry.target)) throw new Error('Migration target unavailable');
    checkpoint = openWalDatabase(entry.target, 0);
    let batches = 0;
    old.prepare('ATTACH DATABASE ? AS newer').run(entry.target);
    if (entry.daily) old.prepare('ATTACH DATABASE ? AS daily').run(entry.daily);
    const manager = entry.type === 'manager';
    const sources = manager ? { [entry.guid]: { platform: process.platform, timeZone: setting(old, 'timeZone') } }
      : setting(old, 'sources') ?? {};
    const synced = setting(old, 'syncedDevices') ?? [];
    for (const id of setting(old, 'archivedDevices') ?? []) {
      if (!validInstallationId(id) || setting(old, 'imported:' + id)) continue;
      const packet = setting(old, 'archive:' + id);
      const relays = new Map(Object.entries(setting(old, 'archiveRelays:' + id) ?? {}));
      if (packet) await sendBatch({ kind: 'archive', packet, relays });
    }
    const compact = old.prepare("SELECT type FROM sqlite_schema WHERE name='details'").get().type === 'view';
    const table = compact ? 'request_rows' : 'details';
    const day = compact ? 'detail_day' : 'day';
    const devices = Object.entries(sources).sort(([a], [b]) => Number(b === entry.guid) - Number(a === entry.guid));
    for (const [guid, source] of devices) {
      if (!validInstallationId(guid)) continue;
      const metadata = {
        ...source, direct: !synced.includes(guid),
        publishedAt: setting(old, manager ? 'lastPublishedAt' : 'published:' + guid),
        accountId: setting(old, manager ? 'githubAccountId' : 'account:' + guid)
      };
      const prefix = manager ? guid + '\x1f' : '';
      const range = manager ? ['', '\u{10ffff}'] : [guid + '\x1f', guid + '\x20'];
      const send = async (kind, rows) => {
        await sendBatch({ kind, guid, metadata, rows });
        if (++batches % 16 === 0) checkpoint.exec('PRAGMA wal_checkpoint(PASSIVE)');
      };
      // Keyset reads end each SQLite statement before yielding, so a live WAL
      // checkpoint is never held back by the entire import. Committed IDs are
      // the resume point even when the previous process was killed mid-batch.
      async function stream(kind, sql, tuple, byRowId = false, extra = []) {
        const query = old.prepare(sql);
        let cursor = byRowId ? 0 : range[0];
        const bounds = byRowId ? range : [range[1]];
        for (;;) {
          const rows = query.all(cursor, ...bounds, ...extra, prefix, CATCH_UP_BATCH_SIZE);
          if (!rows.length) break;
          await send(kind, rows.map(tuple));
          cursor = rows.at(-1).cursor ?? rows.at(-1).id;
          if (rows.length < CATCH_UP_BATCH_SIZE) break;
        }
      }
      // Physical order keeps adjacent turns of the same session together. Sorting
      // random request IDs dirties most time and channel index pages on every batch.
      const details = (condition = '', args = []) => stream('details',
        `SELECT rowid AS cursor, id, ${day} AS day, at, record FROM main.${table} o
        WHERE rowid>? AND +id>=? AND +id<? AND ${day} IS NOT NULL ${condition} AND
          NOT EXISTS (SELECT 1 FROM newer.details n WHERE n.id=(? || o.id)) ORDER BY rowid LIMIT ?`,
        row => [prefix + row.id, row.day, row.at, row.record], true, args);
      if (guid === entry.guid && Number.isSafeInteger(rankingHour)) {
        // Fill the default one-day view first, then the rest of each longer
        // window. Keep the boundaries fixed across pauses and separate batches.
        let until;
        for (const hours of RANKING_HOURS) {
          const from = rankingHour - hours * HOUR_MS;
          if (until === undefined) await details('AND +at>=?', [from]);
          else await details('AND +at>=? AND +at<?', [from, until]);
          until = from;
        }
        await details('AND +at<?', [until]);
      } else await details();
      await stream('markers', 'SELECT id, day FROM main.seen o WHERE id>? AND id<? AND ' +
        'NOT EXISTS (SELECT 1 FROM newer.seen n WHERE n.id=(? || o.id)) ORDER BY id LIMIT ?',
        row => [prefix + row.id, row.day]);
      await streamTotals(old, entry, guid, metadata, prefix, range, send);
      if (entry.version !== 4) await stream('cursors',
        'SELECT source AS id, stamp, scanned_at FROM main.scan_progress o WHERE source>? AND source<? AND ' +
        'NOT EXISTS (SELECT 1 FROM newer.scan_progress n WHERE n.source=(? || o.source)) ORDER BY source LIMIT ?',
        row => [prefix + row.id, row.stamp, row.scanned_at]);
      await send('metadata');
    }
    checkpoint.exec('PRAGMA wal_checkpoint(PASSIVE)');
  } finally { old.close(); checkpoint?.close(); }
}

// Detailed requests already updated both rollups. Only days with expired details
// need the old totals. Include live requests absent from the source, and never
// overwrite a counter that changed between this read and the foreground commit.
async function streamTotals(old, entry, guid, metadata, prefix, range, send) {
  const days = new Set(old.prepare("SELECT DISTINCT day FROM main.seen s WHERE id>=? AND id<? AND day NOT LIKE '%~' " +
    'AND NOT EXISTS (SELECT 1 FROM main.details d WHERE d.id=s.id)').all(...range).map(row => row.day));
  if (!days.size) return;
  const live = [guid + '\x1f', guid + '\x20'];
  const extra = old.prepare("SELECT d.record FROM newer.seen n LEFT JOIN newer.details d ON n.id=d.id " +
    "WHERE n.day=? AND n.id>=? AND n.id<? AND NOT EXISTS (SELECT 1 FROM main.seen o WHERE o.id=substr(n.id,?))");
  const current = old.prepare('SELECT counters FROM newer.buckets WHERE kind=? AND day=? AND at=? AND project=? AND provider=? AND model=?');
  const calendar = calendarFor(metadata.timeZone || undefined);
  const daily = entry.daily && splitTotals(old);
  const totals = !daily && old.prepare('SELECT kind,day,at,project,provider,model,counters FROM main.buckets ' +
    'WHERE kind IN (0,1) AND day=? AND project>=? AND project<?');
  let batch = [];
  for (const day of days) {
    const additional = new Map();
    for (const row of extra.iterate(day, ...live, prefix.length + 1)) {
      if (!row.record) throw new Error('Cannot combine two partial historical days');
      addBucket(additional, calendar, JSON.parse(row.record), 1, live[0]);
    }
    const rows = daily ? [...daily].map(([key, values]) => [...JSON.parse(key), JSON.stringify(values)])
      .filter(row => row[1] === day) : totals.all(day, ...range).map(row => Object.values(row));
    for (const row of rows) {
      row[3] = prefix + row[3];
      const dims = row.slice(0, 6);
      const delta = additional.get(JSON.stringify(dims))?.counters;
      const counts = JSON.parse(row[6]);
      if (delta) row[6] = JSON.stringify(counts.map((n, i) => n + delta[i]));
      const before = current.get(...dims)?.counters ?? null;
      if (before === row[6] || !counts[0]) continue;
      if (before && !includesCounters(row[6], JSON.parse(before))) throw new Error('Conflicting historical totals');
      batch.push([row, before]);
      if (batch.length === CATCH_UP_BATCH_SIZE) { await send('totals', batch); batch = []; }
    }
  }
  if (batch.length) await send('totals', batch);
}

// The old manager used unscoped keys. New primary files already contain the device prefix.
function covered(entry, target) {
  const prefix = entry.type === 'manager' ? entry.guid + '\x1f' : '';
  return read(entry.file, old => {
    old.prepare('ATTACH DATABASE ? AS newer').run(target);
    old.exec('BEGIN');
    // An SSH host can also store a primary written by a different installation.
    // Only an unchanged copy can stand in for that installation's private state.
    if (entry.readOnly && entry.type === 'primary') {
      if (old.prepare('SELECT key,value FROM main.settings EXCEPT SELECT key,value FROM newer.settings LIMIT 1').get() ||
          old.prepare('SELECT source,stamp,scanned_at FROM main.scan_progress EXCEPT ' +
            'SELECT source,stamp,scanned_at FROM newer.scan_progress LIMIT 1').get()) return false;
    }
    for (const [table, fields] of [['seen', 'day'], ['details', 'day at record'], ['detail_channels', 'cwd session at']]) {
      if (prefix && table === 'detail_channels') continue; // Rebuilt from the old manager's request bodies.
      const match = fields.split(' ').map(field => 'n.' + field + ' IS o.' + field).join(' AND ');
      if (old.prepare('SELECT 1 FROM main.' + table + ' o WHERE NOT EXISTS (SELECT 1 FROM newer.' + table +
          ' n WHERE n.id=(? || o.id) AND ' + match + ') LIMIT 1').get(prefix)) return false;
    }
    if (entry.daily) {
      old.prepare('ATTACH DATABASE ? AS daily').run(entry.daily);
      return checkSplitTotals(old, prefix);
    }
    const differences = old.prepare('SELECT o.counters AS prior, n.counters AS current FROM main.buckets o ' +
      'LEFT JOIN newer.buckets n ON n.project=(? || o.project) AND n.kind=o.kind AND n.day=o.day ' +
      'AND n.at=o.at AND n.provider=o.provider AND n.model=o.model WHERE n.counters IS NOT o.counters');
    for (const row of differences.iterate(prefix)) {
      if (!includesCounters(row.current, JSON.parse(row.prior))) return false;
    }
    return true;
  });
}

// A whole older day may only have totals and deduplication markers left. Never add
// its totals on top of a day already present in the new database.
function restoreEmptyDays(old, db, guid, metadata, prefix, range) {
  const local = [guid + '\x1f', guid + '\x20'];
  const days = old.prepare('SELECT DISTINCT day FROM main.buckets WHERE kind=0 AND project>=? AND project<? ' +
    'EXCEPT SELECT day FROM newer.buckets WHERE kind=0 AND project>=? AND project<? ' +
    'EXCEPT SELECT day FROM newer.seen WHERE id>=? AND id<?').all(...range, ...local, ...local);
  for (const { day } of days) {
    const seen = old.prepare('SELECT id,day FROM main.seen WHERE day IN (?,?) AND id>=? AND id<?')
      .all(day, day + '~', ...range).map(row => [prefix + row.id, row.day]);
    const buckets = old.prepare('SELECT kind,day,at,project,provider,model,counters FROM main.buckets ' +
      'WHERE day=? AND project>=? AND project<?').all(day, ...range)
      .map(row => [row.kind, day, row.at, prefix + row.project, row.provider, row.model, row.counters]);
    db.replaceDeviceDay(guid, day, { seen, buckets }, metadata, db.generation);
  }
}

// A second database can exist after an interrupted upgrade. Add missing IDs through the
// normal accounting code, without replacing newer rows or adding an entire daily total twice.
function fillGaps(entry, db, target) {
  const manager = entry.type === 'manager';
  read(entry.file, old => {
    old.prepare('ATTACH DATABASE ? AS newer').run(target);
    const sources = manager ? { [entry.guid]: { platform: process.platform, timeZone: setting(old, 'timeZone') } }
      : setting(old, 'sources') ?? {};
    const missing = old.prepare('SELECT o.id, o.day, o.at, o.record FROM main.details o ' +
      'WHERE o.id>=? AND o.id<? AND NOT EXISTS (SELECT 1 FROM newer.details n WHERE n.id=(? || o.id))');
    const aliases = old.prepare("SELECT id, day FROM main.seen WHERE id>=? AND id<? AND day LIKE '%~'");
    for (const [guid, metadata] of Object.entries(sources)) {
      if (!validInstallationId(guid)) continue;
      const prefix = manager ? guid + '\x1f' : '';
      const range = manager ? ['', '\u{10ffff}'] : [guid + '\x1f', guid + '\x20'];
      if (!entry.daily) restoreEmptyDays(old, db, guid, metadata, prefix, range);
      const batch = [];
      for (const row of missing.iterate(...range, prefix)) {
        batch.push([prefix + row.id, row.day, row.at, row.record]);
        if (batch.length >= 500) db.mergeDeviceDetails(guid, batch.splice(0), metadata, db.generation);
      }
      if (batch.length) db.mergeDeviceDetails(guid, batch, metadata, db.generation);
      const rows = aliases.all(...range).map(row => [prefix + row.id, row.day]);
      if (rows.length) db.mergeDeviceAliases(guid, rows, db.generation);
    }
  });
}

function verifyCache(entry, deviceGuid, primary, discardSnapshots = false) {
  return read(entry.file, old => {
    if (entry.guid && entry.guid !== deviceGuid) return false;
    // The oldest caches also held a copy of usage records. Never discard an unverified
    // history or a pending upload together with a disposable panel snapshot.
    let attached = false;
    for (const { name } of old.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
      if (name === 'panel_cache') continue;
      if (!['usage_records', 'usage_records_v1', 'upload_queue'].includes(name)) return false;
      if (!old.prepare('SELECT 1 FROM ' + name + ' LIMIT 1').get()) continue;
      if (name === 'upload_queue' || !regular(primary)) return false;
      if (!attached) {
        old.prepare('ATTACH DATABASE ? AS usage').run(primary);
        attached = true;
      }
      if (old.prepare('SELECT 1 FROM main.' + name + ' o LEFT JOIN usage.details d ' +
          'ON d.id=o.device_guid || char(31) || json_array(o.harness,o.record_id) ' +
          "WHERE d.id IS NULL OR d.at IS NOT o.completed_at OR json_extract(d.record,'$.outputTokens') IS NOT o.output_tokens " +
          "OR json_extract(d.record,'$.freshInputTokens') IS NOT o.input_tokens " +
          "OR json_extract(d.record,'$.cacheReadTokens') IS NOT o.cache_read_tokens " +
          "OR json_extract(d.record,'$.cacheCreationTokens') IS NOT o.cache_write_tokens LIMIT 1").get()) return false;
    }
    // Local panels are populated from the live database, never from the old snapshot.
    if (discardSnapshots) return true;
    old.prepare('ATTACH DATABASE ? AS newer').run(entry.target);
    return !old.prepare("SELECT 1 FROM main.panel_cache o LEFT JOIN newer.panel_cache n USING(panel) " +
      "WHERE o.panel IN ('current-data','leaderboard') AND (n.current_at IS NULL OR n.current_at<o.current_at " +
      "OR (n.current_at=o.current_at AND (n.current_scope IS NOT o.current_scope OR n.current_snapshot IS NOT o.current_snapshot))) LIMIT 1").get();
  });
}

function prepareRemoval(file, signature) {
  if (fingerprint(file) !== signature) throw new Error('Source changed before cleanup');
  // An idle WAL reader also blocks changing the journal mode. Let SQLite checkpoint and
  // release its own sidecars; never unlink a live WAL or retry a busy source in a loop.
  const before = stat(file);
  sealSnapshot(file, { busyMs: 0, verify() {
    if (fingerprint(file) !== signature) throw new Error('Source changed while locking');
  } });
  const after = stat(file);
  if (!after?.isFile() || after.ino !== before.ino || after.dev !== before.dev ||
      after.nlink !== 1n || sidecars.some(s => exists(file + s))) throw new Error('Source still in use');
  const sealed = fingerprint(file);
  return destination => {
    if (fingerprint(file) !== sealed || sidecars.some(s => exists(file + s))) throw new Error('Source reopened');
    if (destination) {
      if (exists(destination) || sidecars.some(s => exists(destination + s))) throw new Error('Migration source already exists');
      renameSync(file, destination);
    } else unlinkSync(file);
  };
}

function copyMetadata(file, target, validate, pending) {
  if (!regular(file)) return;
  const signature = stamp(file);
  const data = readFileSync(file, 'utf8');
  if (!validate(data) || !plainPath(target)) throw new Error('Invalid old metadata');
  if (!exists(target)) {
    makeDir(path.dirname(target));
    writeFileSync(target, data, { flag: 'wx', mode: 0o600 });
  }
  if (regular(target) && readFileSync(target, 'utf8') === data) {
    pending.push(() => {
      if (stamp(file) === signature && regular(target) && readFileSync(target, 'utf8') === data) unlinkSync(file);
    });
  }
}

const pendingPrimary = root => pluginDatabasePath(root) + '.migrating';
const managerFiles = root => [path.join(root, 'database', 'tpslugin.db'), path.join(root, 'tpslugin.db')];

// During activation only look up the identity needed to open the live store. In particular,
// don't scan tables, run integrity_check or wait for a lock on an old database here.
export function localStorageMigration(root, {
  owner, previous = root === storageRoots().root ? storageRoots().previous : null,
  legacyCache = previous ? legacyLocalUsageDatabasePath() : null
} = {}) {
  if (!plainPath(root)) return null;
  if (previous && (path.resolve(previous) === path.resolve(root) || !plainPath(previous))) previous = null;
  const primary = pluginDatabasePath(root);
  const pending = pendingPrimary(root);
  // A timed-out 1.7.0 upgrade may already have placed the old three-table store at
  // the live path. Move that file once, without copying, so startup creates empty views.
  if (regular(primary)) {
    const legacy = read(primary, db => {
      if (db.prepare("SELECT type FROM sqlite_schema WHERE name='seen'").get()?.type !== 'table') return false;
      const id = setting(db, 'primaryId');
      return setting(db, 'version') === 5 && validInstallationId(id) && (!validInstallationId(owner) || id === owner)
        && validInstallationId(setting(db, 'deviceGuid')) && !setting(db, 'syncCursor');
    }, 0);
    if (legacy) prepareRemoval(primary, fingerprint(primary))(pending);
  }
  const candidates = [pending, ...(previous ? [pluginDatabasePath(previous), ...managerFiles(previous)] : []),
    ...managerFiles(root)];
  const oldFiles = previous && ['device-guid', 'panel-cache.sqlite', 'sync/replicas', 'sync/sync-peers.json',
    'sync/sync-state.json', 'remote_device'].some(file => exists(path.join(previous, file)));
  if (!candidates.some(regular) && !(legacyCache && regular(legacyCache)) && !oldFiles) return null;
  let deviceGuid, timeZone, sourceZone, primaryId;
  for (const dir of [root, previous]) {
    if (!dir) continue;
    const file = path.join(dir, 'device-guid');
    if (!regular(file)) continue;
    try {
      const saved = readFileSync(file, 'utf8').trim();
      if (validInstallationId(saved)) { deviceGuid = saved; break; }
    } catch { /* The primary also records this identity. */ }
  }
  for (const file of candidates) {
    if (!regular(file) || !plainPath(file)) continue;
    try {
      read(file, db => {
        const guid = setting(db, 'deviceGuid');
        if (!validInstallationId(guid) || (deviceGuid && deviceGuid !== guid)) return;
        const id = setting(db, 'primaryId');
        if (id && (setting(db, 'version') !== 5 || !validInstallationId(id) || setting(db, 'syncCursor'))) return;
        deviceGuid ??= guid;
        primaryId ??= id;
        timeZone ??= setting(db, 'timeZone');
        const zone = setting(db, 'sources')?.[guid]?.timeZone ?? timeZone;
        if (zone) sourceZone ??= calendarFor(zone).timeZone;
      }, 0);
    } catch { /* A locked or unreadable source is handled by the background job. */ }
    if (primaryId) break;
  }
  return {
    deviceGuid, timeZone, sourceZone, owner: primaryId,
    run: (db, options) => runMigration(db, { root, previous, legacyCache }, options)
  };
}

// One object per activation, never per scan. No writes until the old file has been recognized.
// Deployment overrides and injected fixture roots are independent of the user's default store.
export async function prepareStorageMigration(root, {
  previous = root === storageRoots().root ? storageRoots().previous : null,
  legacyCache = previous ? legacyLocalUsageDatabasePath() : null,
  log = () => {}, local = false
} = {}) {
  if (!local && (!previous || (!exists(previous) && !(legacyCache && regular(legacyCache))))) return null;
  if (previous && (path.resolve(previous) === path.resolve(root) || !plainPath(previous))) return null;
  if (!plainPath(root)) return null;
  const entries = [], metadata = [];
  const primary = pluginDatabasePath(root);
  const cache = path.join(root, 'panel-cache.sqlite');
  let failed = false, finished = false, applied = false;
  let deviceGuid;
  const warn = error => {
    failed = true;
    log('TPS migration deferred: ' + error.message);
  };
  const attempt = fn => { try { fn(); } catch (error) { warn(error); } };
  const add = async (file, target, type, owner) => {
    try {
      if (!exists(file)) return;
      const signature = fingerprint(file);
      const info = read(file, db => inspect(db, type, owner));
      const entry = { file, target, type, owner, signature, ...info };
      if (type === 'manager') {
        if (info.version === 3) {
          entry.daily = path.join(path.dirname(file), 'daily.db');
          entry.dailySignature = fingerprint(entry.daily);
          read(entry.daily, check);
        }
      } else if (!local || type === 'replica') await copyDatabase(entry);
      entries.push(entry);
      if (!owner && validInstallationId(info.guid)) deviceGuid ??= info.guid;
    } catch (error) { warn(error); }
  };

  const guidFile = path.join(root, 'device-guid');
  if (previous) {
    await cleanupLegacyManager(previous).catch(warn);
    attempt(() => copyMetadata(path.join(previous, 'device-guid'), guidFile,
      text => validInstallationId(text.trim()), metadata));
  }
  attempt(() => {
    const saved = regular(guidFile) && readFileSync(guidFile, 'utf8').trim();
    if (validInstallationId(saved)) deviceGuid = saved;
  });
  if (local) await add(pendingPrimary(root), primary, 'primary');
  if (previous) {
    attempt(() => copyMetadata(syncPeersPath(previous), syncPeersPath(root), text => {
      const data = JSON.parse(text);
      return data?.version === 1 && data.peers && typeof data.peers === 'object';
    }, metadata));
    await add(pluginDatabasePath(previous), primary, 'primary');
    for (const file of managerFiles(previous)) await add(file, primary, 'manager');
    const replicas = path.join(previous, 'sync', 'replicas');
    let replicaNames = [];
    attempt(() => {
      if (stat(replicas)?.isDirectory() && plainPath(replicas)) replicaNames = readdirSync(replicas);
    });
    for (const name of replicaNames) {
      const owner = name.slice(0, -3);
      if (name.endsWith('.db') && validInstallationId(owner)) {
        await add(path.join(replicas, name), replicaDatabasePath(root, owner), 'replica', owner);
      }
    }
    await add(path.join(previous, 'panel-cache.sqlite'), cache, 'cache');
    const oldState = syncStatePath(previous);
    attempt(() => {
      if (!regular(oldState)) return;
      const signature = stamp(oldState);
      const data = JSON.parse(readFileSync(oldState, 'utf8'));
      if (data?.version === 1 && data.files) metadata.push(() => {
        if (regular(syncStatePath(root)) && stamp(oldState) === signature) unlinkSync(oldState);
      });
    });
  }
  if (local) for (const file of managerFiles(root)) await add(file, primary, 'manager');
  if (legacyCache && legacyCache !== cache) await add(legacyCache, cache, 'cache');

  return {
    deviceGuid,
    async apply(db, rankingHour) {
      if (applied) return;
      applied = true;
      if (db) {
        const cached = previous && await readRemoteDeviceCache(previous).catch(warn);
        if (cached) for (const packet of cached.personal.values()) {
          const relays = cached.relays.get(packet.deviceGuid);
          if (local) await sendBatch({ kind: 'archive', packet, relays });
          else db.retainArchive(packet, relays);
        }
      }
      for (const entry of entries) try {
        if (!entry.readOnly && (entry.type === 'primary' || entry.type === 'manager')) {
          if (!db) throw new Error('Local primary unavailable');
          validateIdentity(entry, db.deviceGuid, local ? db.owner : db.setting('primaryId'));
          if (local) {
            await streamHistory(entry, rankingHour);
          } else {
            if (entry.type === 'manager' && !db.view(entry.guid)) {
              db.importHistory(entry.guid, entry.file, process.platform, entry.daily, db.generation);
            }
            if (!entry.copied && !covered(entry, primary)) fillGaps(entry, db, primary);
          }
        }
        entry.applied = true;
      } catch (error) { warn(error); }
    },
    async applyRemote() {
      let db;
      try {
        const history = entries.filter(e => e.type === 'primary' || e.type === 'manager');
        if (history.length) attempt(() => {
          const owner = adoptLocalPrimaryId(root, deviceGuid);
          if (!owner && exists(primary)) {
            // Never claim or write to a different machine's primary. Its verified
            // copy still serves as a sync source, independently of each replica.
            const foreign = read(primary, db => setting(db, 'deviceGuid'));
            if (!validInstallationId(foreign) || foreign === deviceGuid) throw new Error('Unknown primary');
            for (const entry of history) entry.readOnly = true;
          } else db = openPluginDatabase(root, { owner: owner ?? randomUUID(), deviceGuid });
        });
        await this.apply(db);
      } finally { db?.close(); }
    },
    finish() {
      if (finished || !applied) return;
      finished = true;
      if (!regular(guidFile)) return;
      let guid;
      attempt(() => { guid = readFileSync(guidFile, 'utf8').trim(); });
      if (!validInstallationId(guid)) return;
      const checked = new Map();
      for (const entry of entries) attempt(() => {
        if (!entry.applied) return;
        const { target, type } = entry;
        if (!regular(target) || !plainPath(target)) throw new Error('Migration target unavailable');
        const live = local && (type === 'primary' || type === 'manager');
        const verified = fingerprint(target);
        const original = stat(target);
        let generation;
        if (checked.get(target) !== verified) {
          read(target, check);
          checked.set(target, verified);
        }
        if (type === 'cache') {
          if (!verifyCache(entry, guid, primary, local)) throw new Error('Unverified panel cache');
        } else {
          const match = read(target, db => {
            if (setting(db, 'version') !== 5) return false;
            if (live) generation = setting(db, 'generation');
            if (type === 'replica') {
              const revision = setting(db, 'revision');
              if (setting(db, 'syncCursor') !== null || !Number.isSafeInteger(revision) || revision < entry.revision) {
                throw new Error('The destination replica has not caught up');
              }
              return setting(db, 'primaryId') === entry.owner && setting(db, 'generation') === entry.generation &&
                ((entry.partial && entry.guid === null) || setting(db, 'deviceGuid') === entry.guid);
            }
            if (setting(db, 'syncCursor')) return false;
            if (entry.readOnly) {
              if (type === 'manager') return entry.guid === guid && validInstallationId(setting(db, 'primaryId')) &&
                Object.hasOwn(setting(db, 'sources') ?? {}, guid);
              return setting(db, 'deviceGuid') === entry.guid && setting(db, 'primaryId') === entry.primary;
            }
            return setting(db, 'deviceGuid') === guid && entry.guid === guid &&
              (!entry.primary || setting(db, 'primaryId') === entry.primary);
          });
          if (!match || !covered(entry, target)) throw new Error('Target does not contain every source row');
        }
        // A split manager store needs both files available before either can be removed.
        const remove = prepareRemoval(entry.file, entry.signature);
        const removeDaily = entry.daily && prepareRemoval(entry.daily, entry.dailySignature);
        // covered() verified one consistent SQLite snapshot. Normal writes can
        // keep advancing its WAL. A reset or replaced database must never pass.
        if (fingerprint(target) !== verified) {
          const current = stat(target);
          if (!live || original.ino !== current.ino || original.dev !== current.dev || !generation ||
              !read(target, db => setting(db, 'generation') === generation && setting(db, 'deviceGuid') === guid)) {
            throw new Error('Target changed during verification');
          }
        }
        remove();
        removeDaily?.();
      });
      if (!failed) for (const remove of metadata) attempt(remove);
    }
  };
}

if (workerData?.tpsMigration) {
  const { root, previous, legacyCache, identity, rankingHour } = workerData.tpsMigration;
  const migration = await prepareStorageMigration(root, {
    previous, legacyCache, local: true, log: warning => parentPort.postMessage({ warning })
  });
  await migration?.apply(identity, rankingHour);
  migration?.finish();
}
