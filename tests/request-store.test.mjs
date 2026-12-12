import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { createSchema, openPluginDatabase, pluginDatabasePath } from '../src/database.mjs';
import { prepareDetailPruning, prepareRequestWriter } from '../src/request-store.mjs';
import { restoreLegacyRequestStore } from '../src/restore-legacy-database.mjs';

function open(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA trusted_schema=OFF');
  return db;
}

function legacy(t) {
  const db = open(t);
  db.exec(`
    CREATE TABLE seen (id TEXT PRIMARY KEY, day TEXT NOT NULL);
    CREATE TABLE details (id TEXT PRIMARY KEY, day TEXT NOT NULL, at INTEGER NOT NULL, record TEXT NOT NULL);
    CREATE TABLE detail_channels (id TEXT PRIMARY KEY, cwd TEXT, session TEXT, at INTEGER NOT NULL);
    CREATE TRIGGER detail_channels_insert AFTER INSERT ON details BEGIN
      DELETE FROM detail_channels WHERE id = NEW.id;
    END;
    INSERT INTO seen VALUES ('one', '2026-01-02'), ('alias', '2026-01-02~'), ('old', '2025-11-20');
    INSERT INTO details VALUES ('one', '2026-01-03', 23, ' { "extra": [1,2] } '), ('two', '2026-01-04', 24, '{}');
    INSERT INTO detail_channels VALUES ('one', '/家', 'session', 32), ('two', '', NULL, 24), ('partial', NULL, NULL, 0);
  `);
  return db;
}

const type = db => db.prepare("SELECT type FROM sqlite_schema WHERE name='seen'").get().type;
const dump = db => ['seen', 'details', 'detail_channels'].map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY id').all());

test('v5 migration and downgrade preserve all fields, partial transfers, aliases and newer writes', t => {
  const db = legacy(t);
  const original = dump(db);
  assert.equal(createSchema(db), true);
  assert.equal(createSchema(db), false);
  assert.equal(type(db), 'view');
  assert.deepEqual(dump(db), original);
  prepareRequestWriter(db)('three', 'day', 'day', 33, '{"unknown":"测试"}', '/家', 'session');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM channel_keys').get().n, 3);
  const after = dump(db);
  assert.equal(restoreLegacyRequestStore(db), true);
  assert.equal(restoreLegacyRequestStore(db), false);
  assert.equal(type(db), 'table');
  assert.deepEqual(dump(db), after);
  db.exec("INSERT OR REPLACE INTO details VALUES ('one', 'day', 22, '{}')");
  assert.equal(db.prepare("SELECT 1 FROM detail_channels WHERE id='one'").get(), undefined);
  assert.equal(createSchema(db), true);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});

test('disk-full and interrupted conversions keep the three original tables usable for retry', t => {
  const db = legacy(t);
  db.exec(`WITH RECURSIVE nums(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM nums WHERE i<512)
    INSERT INTO details SELECT 'row-'||i, 'day', i, hex(zeroblob(300)) FROM nums`);
  const before = dump(db);
  db.exec('PRAGMA max_page_count=' + (db.prepare('PRAGMA page_count').get().page_count + 24));
  assert.throws(() => createSchema(db), error => error.errcode === 13);
  assert.equal(type(db), 'table');
  assert.deepEqual(dump(db), before);
  db.exec('PRAGMA max_page_count=100000');
  assert.throws(() => createSchema(db, () => {
    assert.equal(type(db), 'view');
    throw new Error('cancel');
  }), /cancel/);
  assert.equal(type(db), 'table');
  assert.deepEqual(dump(db), before);
  createSchema(db);
  assert.deepEqual(dump(db), before);
});

test('v5 replica writes can arrive in batches and old channel keys disappear only after their last use', t => {
  const db = open(t);
  createSchema(db);
  db.exec(`
    INSERT OR REPLACE INTO seen VALUES ('a', 'day');
    INSERT OR REPLACE INTO details VALUES ('a', 'day', 2, '{}');
    INSERT OR REPLACE INTO detail_channels VALUES ('a', 'shared', 's', 4);
    INSERT OR REPLACE INTO details VALUES ('b', 'day', 3, '{}');
    INSERT OR REPLACE INTO detail_channels VALUES ('b', 'other', 'shared', 4);
    INSERT OR REPLACE INTO seen VALUES ('a', 'new-day');
  `);
  const keys = () => db.prepare('SELECT value FROM channel_keys ORDER BY value').all().map(row => row.value);
  assert.deepEqual(keys(), ['other', 's', 'shared']);
  assert.equal(db.prepare("SELECT at FROM detail_channels WHERE id='a'").get().at, 4);
  db.exec("INSERT OR REPLACE INTO details VALUES ('a', 'day', 5, '{}')");
  assert.deepEqual(keys(), ['other', 'shared']);
  assert.equal(db.prepare("SELECT day FROM seen WHERE id='a'").get().day, 'new-day');
  db.exec('DELETE FROM seen');
  assert.equal(db.prepare('SELECT count(*) AS n FROM details').get().n, 2);
  db.exec('DELETE FROM details');
  assert.deepEqual(keys(), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM request_rows').get().n, 0);
});

test('detail retention uses both per-device channels, text tie breaks and the hard expiry', t => {
  const db = open(t);
  createSchema(db);
  const write = prepareRequestWriter(db);
  for (const prefix of ['a', 'b']) {
    for (let i = 0; i < 104; i++) {
      const id = prefix + String(i).padStart(3, '0');
      write(id, '2026-01-01', '2026-01-01', 1, '{}', prefix + 'cwd', i === 102 ? prefix + 'other' : prefix + 's');
    }
  }
  write('a999', '2024-01-01', '2024-01-01', 2, '{}', null, 'expired');
  const prune = prepareDetailPruning(db, 100);
  const result = prune.run({ lo: 'a', hi: 'b', firstDay: '2025-12-01', detailDay: '2026-02-01' });
  assert.equal(result.changes, 4);
  assert.deepEqual(db.prepare('SELECT id FROM seen EXCEPT SELECT id FROM details ORDER BY id').all().map(r => r.id),
    ['a100', 'a101', 'a103', 'a999']);
  assert.equal(db.prepare('SELECT count(*) AS n FROM detail_channels').get().n, 205);
});

test('offline rollback refuses a live database and retains post-upgrade requests', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'orca-rollback-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const script = fileURLToPath(new URL('../src/restore-legacy-database.mjs', import.meta.url));
  const run = () => spawnSync(process.execPath, [script], {
    encoding: 'utf8', env: { ...process.env, ORCA_TPS_TOKENS_ROOT: root }
  });
  assert.notEqual(run().status, 0);
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC' });
  try {
    db.register(db.deviceGuid, 'linux');
    const record = { id: 'added', completedAt: Date.now(), provider: 'codex', outputTokens: 11 };
    db.view(db.deviceGuid).commitSource('cli', 'test', [record]);
    assert.notEqual(run().status, 0);
    assert.deepEqual(db.view(db.deviceGuid).details(), [record]);
  } finally { db.close(); }
  assert.equal(run().status, 0);
  assert.equal(run().status, 0);
  const legacyDb = new DatabaseSync(pluginDatabasePath(root), { readOnly: true });
  try {
    assert.equal(type(legacyDb), 'table');
    assert.equal(JSON.parse(legacyDb.prepare('SELECT record FROM details').get().record).id, 'added');
  } finally { legacyDb.close(); }
});
