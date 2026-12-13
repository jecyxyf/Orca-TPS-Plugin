// Run offline, before replacing this plugin with a build that creates indexes on v5 tables.
import { lstatSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { pluginDatabasePath, TOKENS_ROOT } from './database.mjs';
import { verifyRequestCopy } from './request-store.mjs';
import { withTransaction } from './sqlite.mjs';

// An older desktop worker creates indexes directly on the v5 tables at startup.
// Restore physical tables before downgrading, preserving writes made since the upgrade.
export function restoreLegacyRequestStore(db) {
  return withTransaction(db, () => {
    if (db.prepare("SELECT type FROM sqlite_schema WHERE name='seen'").get()?.type !== 'view') return false;
    db.exec(`
      CREATE TABLE old_seen (id TEXT PRIMARY KEY, day TEXT NOT NULL);
      CREATE TABLE old_details (id TEXT PRIMARY KEY, day TEXT NOT NULL, at INTEGER NOT NULL, record TEXT NOT NULL);
      CREATE TABLE old_detail_channels (id TEXT PRIMARY KEY, cwd TEXT, session TEXT, at INTEGER NOT NULL);
      INSERT INTO old_seen SELECT * FROM seen;
      INSERT INTO old_details SELECT * FROM details;
      INSERT INTO old_detail_channels SELECT * FROM detail_channels;
    `);
    verifyRequestCopy(db);
    db.exec(`
      DROP VIEW detail_channels; DROP VIEW details; DROP VIEW seen;
      DROP TABLE request_rows; DROP TABLE channel_keys;
      ALTER TABLE old_seen RENAME TO seen;
      ALTER TABLE old_details RENAME TO details;
      ALTER TABLE old_detail_channels RENAME TO detail_channels;
      CREATE INDEX seen_day ON seen(day);
      CREATE INDEX seen_day_id ON seen(day, id);
      CREATE INDEX details_at ON details(at);
      CREATE INDEX details_day ON details(day);
      CREATE INDEX details_day_id ON details(day, id, at);
      CREATE INDEX detail_channels_cwd ON detail_channels(cwd, at DESC, id);
      CREATE INDEX detail_channels_session ON detail_channels(session, at DESC, id);
      CREATE TRIGGER detail_channels_delete AFTER DELETE ON details BEGIN
        DELETE FROM detail_channels WHERE id = OLD.id;
      END;
      CREATE TRIGGER detail_channels_insert AFTER INSERT ON details BEGIN
        DELETE FROM detail_channels WHERE id = NEW.id;
      END;
    `);
    return true;
  });
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const filename = process.argv[2] ?? pluginDatabasePath(TOKENS_ROOT);
  if (process.argv.length > 3 || !lstatSync(filename, { throwIfNoEntry: false })?.isFile()) {
    throw new Error('Expected an existing TPS database file');
  }

  const db = new DatabaseSync(filename, { enableExtensionLoading: false });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL');
    const get = db.prepare('SELECT value FROM settings WHERE key=?');
    if (get.get('version')?.value !== '5' || !get.get('primaryId') || get.get('syncCursor')) {
      throw new Error('Expected a complete TPS v5 database');
    }
    if (db.prepare('PRAGMA quick_check(1)').get().quick_check !== 'ok') throw new Error('Database check failed');
    const changed = restoreLegacyRequestStore(db);
    console.log(changed ? 'Restored v5 tables. All requests verified.' : 'Already using v5 tables.');
  } finally { db.close(); }
}
