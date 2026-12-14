import { once } from 'node:events';
import { statSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { parentPort, Worker, workerData } from 'node:worker_threads';

// A request can have a deduplication marker long after its detail expires. Full sync also
// delivers markers, details and channel associations in separate, resumable batches.
const requestTables = `
  CREATE TABLE channel_keys (
    key_id INTEGER PRIMARY KEY,
    value TEXT NOT NULL UNIQUE
  );
  CREATE TABLE request_rows (
    id TEXT PRIMARY KEY NOT NULL,
    seen_day TEXT, detail_day TEXT, at INTEGER, channel_at INTEGER,
    cwd_id INTEGER, session_id INTEGER, record TEXT,
    CHECK ((detail_day IS NULL) = (record IS NULL) AND (detail_day IS NULL) = (at IS NULL))
  );
`;

const requestIndexes = `
  CREATE INDEX request_seen_day ON request_rows(seen_day, id) WHERE seen_day IS NOT NULL;
  CREATE INDEX request_detail_day ON request_rows(detail_day, id, at) WHERE detail_day IS NOT NULL;
  CREATE INDEX request_device_at ON request_rows(substr(id, 1, 4), at) WHERE detail_day IS NOT NULL;
  CREATE INDEX request_cwd ON request_rows(cwd_id, channel_at DESC) WHERE cwd_id IS NOT NULL;
  CREATE INDEX request_session ON request_rows(session_id, channel_at DESC) WHERE session_id IS NOT NULL;
`;

// The v5 wire format and queries used by older SSH collectors remain valid. These views
// need only built-in SQLite operations, including when opened with trusted_schema=OFF.
const requestViews = `
  CREATE VIEW seen AS
    SELECT id, seen_day AS day FROM request_rows WHERE seen_day IS NOT NULL;
  CREATE VIEW details AS
    SELECT id, detail_day AS day, at, record FROM request_rows WHERE detail_day IS NOT NULL;
  CREATE VIEW detail_channels AS
    SELECT r.id, cwd.value AS cwd, session.value AS session, r.channel_at AS at
      FROM request_rows r
      LEFT JOIN channel_keys cwd ON cwd.key_id = r.cwd_id
      LEFT JOIN channel_keys session ON session.key_id = r.session_id
      WHERE r.channel_at IS NOT NULL;
`;

const clearDetail = 'detail_day=NULL, at=NULL, record=NULL, channel_at=NULL, cwd_id=NULL, session_id=NULL';

const forgetUnusedKeys = `
  DELETE FROM channel_keys WHERE key_id IN (OLD.cwd_id, OLD.session_id)
    AND NOT EXISTS (SELECT 1 FROM request_rows WHERE cwd_id=channel_keys.key_id)
    AND NOT EXISTS (SELECT 1 FROM request_rows WHERE session_id=channel_keys.key_id);
`;

// Replicas (including an older collector applying a delta) can write the three logical
// tables in their original order. A replacement detail invalidates its old channel entry.
const requestTriggers = `
  CREATE TRIGGER seen_insert INSTEAD OF INSERT ON seen BEGIN
    INSERT INTO request_rows(id, seen_day) VALUES (NEW.id, NEW.day)
      ON CONFLICT(id) DO UPDATE SET seen_day=excluded.seen_day;
  END;
  CREATE TRIGGER seen_delete INSTEAD OF DELETE ON seen BEGIN
    UPDATE request_rows SET seen_day=NULL WHERE id=OLD.id;
  END;
  CREATE TRIGGER details_insert INSTEAD OF INSERT ON details BEGIN
    INSERT INTO request_rows(id, detail_day, at, record) VALUES (NEW.id, NEW.day, NEW.at, NEW.record)
      ON CONFLICT(id) DO UPDATE SET detail_day=excluded.detail_day, at=excluded.at, record=excluded.record,
        channel_at=NULL, cwd_id=NULL, session_id=NULL;
  END;
  CREATE TRIGGER details_delete INSTEAD OF DELETE ON details BEGIN
    UPDATE request_rows SET ${clearDetail} WHERE id=OLD.id;
  END;
  CREATE TRIGGER channels_insert INSTEAD OF INSERT ON detail_channels BEGIN
    INSERT INTO channel_keys(value) SELECT NEW.cwd WHERE NEW.cwd IS NOT NULL ON CONFLICT(value) DO NOTHING;
    INSERT INTO channel_keys(value) SELECT NEW.session WHERE NEW.session IS NOT NULL ON CONFLICT(value) DO NOTHING;
    INSERT INTO request_rows(id, channel_at, cwd_id, session_id) VALUES (
      NEW.id, NEW.at, (SELECT key_id FROM channel_keys WHERE value=NEW.cwd),
      (SELECT key_id FROM channel_keys WHERE value=NEW.session)
    ) ON CONFLICT(id) DO UPDATE SET channel_at=excluded.channel_at, cwd_id=excluded.cwd_id, session_id=excluded.session_id;
  END;
  CREATE TRIGGER channels_delete INSTEAD OF DELETE ON detail_channels BEGIN
    UPDATE request_rows SET channel_at=NULL, cwd_id=NULL, session_id=NULL WHERE id=OLD.id;
  END;
  CREATE TRIGGER request_keys_changed AFTER UPDATE OF cwd_id, session_id ON request_rows
    WHEN (OLD.cwd_id IS NOT NULL AND OLD.cwd_id IS NOT NEW.cwd_id)
      OR (OLD.session_id IS NOT NULL AND OLD.session_id IS NOT NEW.session_id) BEGIN
    ${forgetUnusedKeys}
  END;
  CREATE TRIGGER request_keys_deleted AFTER DELETE ON request_rows
    WHEN OLD.cwd_id IS NOT NULL OR OLD.session_id IS NOT NULL BEGIN
    ${forgetUnusedKeys}
  END;
  CREATE TRIGGER requests_empty AFTER UPDATE ON request_rows
    WHEN NEW.seen_day IS NULL AND NEW.detail_day IS NULL AND NEW.channel_at IS NULL BEGIN
    DELETE FROM request_rows WHERE rowid=NEW.rowid;
  END;
`;

export function verifyRequestCopy(db) {
  for (const [table, fields] of [
    ['seen', ['day']], ['details', ['day', 'at', 'record']], ['detail_channels', ['cwd', 'session', 'at']]
  ]) {
    const differs = fields.map(name => `a.${name} IS NOT b.${name}`).join(' OR ');
    const mismatch = db.prepare(`SELECT
      (SELECT count(*) FROM old_${table}) <> (SELECT count(*) FROM ${table})
      OR EXISTS (SELECT 1 FROM old_${table} a LEFT JOIN ${table} b ON b.id=a.id
        WHERE b.id IS NULL OR ${differs}) AS mismatch`).get();
    if (mismatch.mismatch) throw new Error('Request database conversion failed: ' + table);
  }
}

// Called inside the same write transaction as owner/version validation. A failure at
// any point, including SQLITE_FULL, rolls back the rename and all copied data together.
export function createRequestStore(db) {
  const type = db.prepare("SELECT type FROM sqlite_schema WHERE name='seen'").get()?.type;
  if (type === 'view') return false;
  const migrate = type === 'table';
  if (migrate) db.exec(`
    ALTER TABLE seen RENAME TO old_seen;
    ALTER TABLE details RENAME TO old_details;
    ALTER TABLE detail_channels RENAME TO old_detail_channels;
  `);
  db.exec(requestTables);
  if (migrate) db.exec(`
    INSERT INTO channel_keys(value)
      SELECT cwd FROM old_detail_channels WHERE cwd IS NOT NULL
      UNION SELECT session FROM old_detail_channels WHERE session IS NOT NULL;
    INSERT INTO request_rows(id, seen_day, detail_day, at, channel_at, cwd_id, session_id, record)
      SELECT ids.id, s.day, d.day, d.at, ch.at, cwd.key_id, session.key_id, d.record FROM (
        SELECT id FROM old_seen UNION SELECT id FROM old_details UNION SELECT id FROM old_detail_channels
      ) ids
      LEFT JOIN old_seen s ON s.id=ids.id LEFT JOIN old_details d ON d.id=ids.id
      LEFT JOIN old_detail_channels ch ON ch.id=ids.id
      LEFT JOIN channel_keys cwd ON cwd.value=ch.cwd
      LEFT JOIN channel_keys session ON session.value=ch.session
      ORDER BY ids.id;
  `);
  db.exec(requestIndexes + requestViews + requestTriggers);
  if (migrate) {
    verifyRequestCopy(db);
    db.exec('DROP TABLE old_details; DROP TABLE old_detail_channels; DROP TABLE old_seen;');
  }
  return migrate;
}

export function prepareRequestWriter(db) {
  const getKey = db.prepare('SELECT key_id FROM channel_keys WHERE value=?');
  const addKey = db.prepare('INSERT INTO channel_keys(value) VALUES (?)');
  function keyId(value) {
    if (value === null) return null;
    return getKey.get(value)?.key_id ?? addKey.run(value).lastInsertRowid;
  }
  const write = db.prepare(`INSERT INTO request_rows
    (id, seen_day, detail_day, at, record, channel_at, cwd_id, session_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET seen_day=coalesce(excluded.seen_day,request_rows.seen_day),
      detail_day=excluded.detail_day, at=excluded.at, record=excluded.record, channel_at=excluded.channel_at,
      cwd_id=excluded.cwd_id, session_id=excluded.session_id`);
  return (id, seenDay, day, at, record, cwd, session, previous) => {
    // The immediately preceding row still holds both keys in this transaction.
    // Never carry IDs across transactions: pruning and rollback can free them.
    const keys = previous && previous.cwd === cwd && previous.session === session
      ? previous : { cwd, session, cwdId: keyId(cwd), sessionId: keyId(session) };
    write.run(id, seenDay, day, at, record, at, keys.cwdId, keys.sessionId);
    return keys;
  };
}

// Rank only the channels of this device. Channel keys include the device prefix.
// Retain the original text ID as the tie-breaker for equal timestamps.
export function prepareDetailPruning(db, limit) {
  const latest = field => `SELECT rid FROM (
    SELECT rowid AS rid, row_number() OVER (PARTITION BY ${field} ORDER BY channel_at DESC, id) AS n
    FROM request_rows WHERE ${field} IS NOT NULL AND id>=:lo AND id<:hi
  ) WHERE n<=${limit}`;
  return db.prepare(`UPDATE request_rows INDEXED BY request_detail_day SET ${clearDetail}
    WHERE id>=:lo AND id<:hi AND detail_day<:detailDay
      AND (detail_day<:firstDay OR rowid NOT IN (${latest('cwd_id')} UNION ALL ${latest('session_id')}))`);
}

// Ranking a large group of tied timestamps can require sorting the entire group.
// The live collector uses a separate connection for these reads and WAL checkpoints.
function prepareChannelFilter(db) {
  const latest = field => db.prepare(`SELECT rowid FROM request_rows INDEXED BY request_${field} WHERE ${field}_id=?
    AND id>=? AND id<? ORDER BY channel_at DESC, id LIMIT ?`);
  const byCwd = latest('cwd'), bySession = latest('session');

  const folders = new Map(), sessions = new Map();
  return ({ lo, hi, limit, rows, reset }) => {
    if (reset) { folders.clear(); sessions.clear(); }
    function kept(cache, query, key, rowid) {
      if (key === null) return false;
      let ids = cache.get(key);
      if (!ids) {
        if (cache.size >= 256) cache.clear();
        ids = new Set(query.all(key, lo, hi, limit).map(row => row.rowid));
        cache.set(key, ids);
      }
      return ids.has(rowid);
    }
    return rows.filter(row => kept(folders, byCwd, row.cwd_id, row.rowid) ||
      kept(sessions, bySession, row.session_id, row.rowid)).map(row => row.rowid);
  };
}

export function startPruneReader(filename, { dev, ino }) {
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { tpsPrune: { filename, dev, ino } }, execArgv: []
  });
  const closed = new Promise(resolve => worker.once('exit', resolve));
  return {
    async read(query, checkpoint) {
      const reply = once(worker, 'message');
      worker.postMessage({ query, checkpoint });
      return (await reply)[0];
    },
    close() { worker.postMessage(null); return closed; }
  };
}

if (workerData?.tpsPrune) {
  const { filename, dev, ino } = workerData.tpsPrune;
  const file = statSync(filename, { bigint: true });
  if (file.dev !== dev || file.ino !== ino) throw new Error('Usage database changed before cleanup');
  const db = new DatabaseSync(filename, { enableExtensionLoading: false });
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0');
  const filter = prepareChannelFilter(db);
  parentPort.on('message', task => {
    if (!task) { db.close(); parentPort.close(); return; }
    if (task.checkpoint) db.exec('PRAGMA wal_checkpoint(PASSIVE)');
    parentPort.postMessage(task.query ? filter(task.query) : null);
  });
}

// Seek by date, including across retained rows, so protected details cannot
// stall the next page. Never keep a transaction open while waiting on the reader.
export function prepareRequestPruning(db, limit, batchSize) {
  const seen = db.prepare(`UPDATE request_rows SET seen_day=NULL WHERE rowid IN (
    SELECT rowid FROM request_rows INDEXED BY request_seen_day
    WHERE seen_day<? AND id>=? AND id<? LIMIT ?)`);
  const page = db.prepare(`SELECT rowid, detail_day, seen_day, id, cwd_id, session_id FROM request_rows
    INDEXED BY request_detail_day WHERE (detail_day,id)>(?,?) AND detail_day<? AND id>=? AND id<?
    ORDER BY detail_day,id LIMIT ?`);
  const remove = db.prepare('DELETE FROM request_rows WHERE rowid=?');
  const clear = db.prepare(`UPDATE request_rows SET ${clearDetail} WHERE rowid=?`);
  return function* requests([lo, hi], { firstDay, detailDay }, commit, version) {
    let day = '', id = '', lastVersion, filter;
    for (;;) {
      const before = version();
      if (before === null) return;
      const rows = page.all(day, id, detailDay, lo, hi, batchSize);
      if (!rows.length) break;
      const candidates = rows.filter(row => row.detail_day >= firstDay && (row.cwd_id !== null || row.session_id !== null));
      let protectedRows;
      if (candidates.length) {
        const query = { lo, hi, limit, reset: before !== lastVersion,
          rows: candidates.map(({ rowid, cwd_id, session_id }) => ({ rowid, cwd_id, session_id })) };
        let kept = yield query;
        if (kept === undefined) {
          // Direct finishScan callers run the same selection synchronously.
          filter ??= prepareChannelFilter(db);
          kept = filter(query);
        }
        // A scan or merge can move a row or reuse a freed channel key while we wait.
        if (version() !== before) { lastVersion = undefined; continue; }
        protectedRows = new Set(kept);
      }
      if (protectedRows?.size !== rows.length) commit(() => {
        let count = 0;
        for (const row of rows) {
          if (protectedRows?.has(row.rowid)) continue;
          const expired = row.detail_day < firstDay && (row.seen_day === null || row.seen_day < firstDay);
          count += (expired ? remove : clear).run(row.rowid).changes;
        }
        return count;
      });
      lastVersion = version();
      if (rows.length < batchSize) break;
      day = rows.at(-1).detail_day;
      id = rows.at(-1).id;
      yield;
    }
    // Details and their expired markers were removed in one pass. Clear any
    // remaining old markers, including aliases and rows with a newer detail.
    while (commit(() => seen.run(firstDay, lo, hi, batchSize).changes) === batchSize) yield;
  };
}
