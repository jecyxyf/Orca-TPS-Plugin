import * as sqlite from 'node:sqlite';
const { DatabaseSync } = sqlite;

export function openWalDatabase(filename, busyMs = 5000) {
  const db = new DatabaseSync(filename, { enableExtensionLoading: false });
  try {
    // Changing the journal mode may itself need an exclusive lock.
    db.exec('PRAGMA busy_timeout=' + busyMs + '; PRAGMA trusted_schema=OFF;');
    if (db.prepare('PRAGMA journal_mode=WAL').get().journal_mode !== 'wal') {
      throw new Error('Could not enable the database write-ahead log');
    }
    db.exec('PRAGMA synchronous=FULL; PRAGMA journal_size_limit=16777216;');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openReadonlyDatabase(filename, busyMs = 100) {
  const db = new DatabaseSync(filename, { readOnly: true, enableExtensionLoading: false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=' + busyMs);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

// Reclaim the WAL when possible without blocking the worker behind a reader.
// A busy result leaves the frames intact for the next checkpoint.
export function checkpointWithoutWaiting(db) {
  const { timeout } = db.prepare('PRAGMA busy_timeout').get();
  if (timeout) db.exec('PRAGMA busy_timeout=0');
  try { return db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get(); }
  finally { if (timeout) db.exec('PRAGMA busy_timeout=' + timeout); }
}

export function withTransaction(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = operation();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    // SQLITE_FULL and some I/O failures already roll back the transaction.
    // Preserve the original error even on Node versions without isTransaction.
    try { db.exec('ROLLBACK'); } catch (rollback) {
      if (!/no transaction is active/i.test(rollback.message)) throw new AggregateError([error, rollback], 'SQLite rollback failed');
    }
    throw error;
  }
}

export async function snapshotDatabase(source, destination) {
  const db = new DatabaseSync(source, { readOnly: true, enableExtensionLoading: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=5000');
    if (sqlite.backup) {
      db.exec('BEGIN');
      db.prepare('SELECT name FROM sqlite_schema LIMIT 1').get();
      await sqlite.backup(db, destination);
      db.exec('COMMIT');
    } else db.prepare('VACUUM INTO ?').run(destination);
  } finally { db.close(); }
  sealSnapshot(destination);
}

export function sealSnapshot(destination, { busyMs = 5000, verify } = {}) {
  const snapshot = new DatabaseSync(destination, { enableExtensionLoading: false });
  try {
    snapshot.exec('PRAGMA busy_timeout=' + busyMs + '; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
    if (verify) {
      // Keep the lock across verification and the journal change. A rollback
      // journal already in DELETE mode would otherwise need no exclusive lock.
      snapshot.exec('PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE');
      verify(snapshot);
      snapshot.exec('COMMIT');
    }
    // Switching to DELETE checkpoints the WAL and fails if another connection
    // still needs it. Never discard a sidecar after a failed mode change.
    if (snapshot.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') {
      throw new Error('Could not close the snapshot journal');
    }
  } finally { snapshot.close(); }
}
