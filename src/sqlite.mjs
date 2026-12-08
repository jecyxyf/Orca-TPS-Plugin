import * as sqlite from 'node:sqlite';
const { DatabaseSync } = sqlite;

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

export function withTransaction(db, operation) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = operation();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    db.exec('ROLLBACK');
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

export function sealSnapshot(destination) {
  const snapshot = new DatabaseSync(destination, { enableExtensionLoading: false });
  try {
    snapshot.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000');
    try { snapshot.exec('PRAGMA wal_checkpoint(TRUNCATE)'); } catch {}
    if (snapshot.prepare('PRAGMA journal_mode=DELETE').get().journal_mode !== 'delete') {
      throw new Error('Could not close the snapshot journal');
    }
  } finally { snapshot.close(); }
}
