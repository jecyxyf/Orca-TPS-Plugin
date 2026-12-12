import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { openPluginDatabase, pluginDatabasePath, replicaDatabasePath } from '../src/database.mjs';
import { createRemoteOperations, replicaRevision } from '../src/remote-collector.mjs';
import { openReadonlyDatabase, sealSnapshot } from '../src/sqlite.mjs';

const encode = rows => zstdCompressSync(Buffer.from(JSON.stringify(rows))).toString('base64');
const value = (db, key) => JSON.parse(db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value ?? 'null');

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'tps-locked-replica-'));
  const owner = randomUUID(), dbGeneration = randomUUID();
  const file = replicaDatabasePath(root, owner);
  const remote = createRemoteOperations(root);
  t.after(async () => {
    await remote.close();
    await rm(root, { recursive: true, force: true });
  });

  const call = (method, data) => remote.execute({ method, data });
  const begin = async (mode, baseRevision, { replace = false } = {}) => {
    const key = randomBytes(12).toString('hex');
    await call('replicaBegin', { key, owner, dbGeneration, mode, baseRevision, replace });
    return key;
  };
  const end = (key, revision) => call('replicaEnd', { key, revision });
  const batch = (key, revision) => call('replicaBatch', {
    key, delta: true, data: encode([{ revision, settings: [['fixture', JSON.stringify(revision)]] }])
  });
  const install = async (mode, revision) => {
    const key = await begin(mode, revision);
    await call('replicaBatch', { key, table: 'settings', data: encode([['fixture', JSON.stringify(revision)]]) });
    return end(key, revision);
  };
  const pin = () => {
    const reader = openReadonlyDatabase(file);
    reader.exec('BEGIN');
    value(reader, 'fixture');
    return reader;
  };
  const verify = async revision => {
    assert.deepEqual(await replicaRevision(file, true), { owner, generation: dbGeneration, revision });
    const db = openReadonlyDatabase(file);
    try {
      assert.equal(value(db, 'fixture'), revision);
      assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { db.close(); }
  };
  await install('create', 1);
  return { file, begin, batch, end, install, pin, verify, call };
}

test('first delta after staged rebuild commits while another reader keeps the previous snapshot', async t => {
  const f = await fixture(t);
  await f.install('stage', 2);
  const reader = f.pin();
  try {
    const key = await f.begin('delta', 2);
    await f.batch(key, 3);
    const result = await f.end(key, 3);
    assert.equal(result.revision, 3);
    assert.equal(result.writtenFile.revision, 3);
    assert.equal(value(reader, 'fixture'), 2);
    await f.verify(3);
  } finally { reader.close(); }
});

test('publishing a delta never waits for an existing WAL reader to finish', async t => {
  const f = await fixture(t);
  const reader = f.pin();
  try {
    const key = await f.begin('delta', 1);
    await f.batch(key, 2);
    const start = performance.now();
    await f.end(key, 2);
    assert.ok(performance.now() - start < 2500, 'checkpoint should not consume the 5s SQLite lock timeout');
    assert.equal(value(reader, 'fixture'), 1);
    await f.verify(2);
  } finally { reader.close(); }
});

test('closing a primary sync snapshot defers WAL truncation only while another reader needs it', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tps-primary-reader-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC' });
  const file = pluginDatabasePath(root);
  const reader = openReadonlyDatabase(file);
  try {
    reader.exec('BEGIN');
    assert.equal(value(reader, 'fixture'), null);
    const snapshot = db.openSyncSnapshot();
    db.saveSetting('fixture', 1, undefined, { sync: true });
    const start = performance.now();
    snapshot.close();
    assert.ok(performance.now() - start < 2500, 'the reader should not stall the primary');
    assert.equal(value(reader, 'fixture'), null);
    assert.ok((await stat(file + '-wal')).size > 0);
    reader.exec('COMMIT');
    db.openSyncSnapshot().close();
    assert.equal((await stat(file + '-wal')).size, 0);
    assert.equal(value(reader, 'fixture'), 1);
  } finally { reader.close(); db.close(); }
});

test('an older sealed replica waits for a short reader lock and accepts the first delta', async t => {
  const f = await fixture(t);
  sealSnapshot(f.file);
  const reader = f.pin();
  const timer = setTimeout(() => reader.exec('COMMIT'), 100);
  try {
    const key = await f.begin('delta', 1);
    await f.batch(key, 2);
    await f.end(key, 2);
    await f.verify(2);
  } finally { clearTimeout(timer); reader.close(); }
});

test('a transient competing writer can finish without blocking the collector event loop', async t => {
  const f = await fixture(t);
  const key = await f.begin('delta', 1);
  const writer = new DatabaseSync(f.file);
  writer.exec('BEGIN IMMEDIATE');
  const timer = setTimeout(() => writer.exec('COMMIT'), 100);
  try {
    await f.batch(key, 2);
    await f.end(key, 2);
    await f.verify(2);
  } finally { clearTimeout(timer); writer.close(); }
});

test('a locked destination is not replaced or stripped of its WAL by a staged rebuild', async t => {
  const f = await fixture(t);
  const reader = f.pin(), writer = new DatabaseSync(f.file);
  try {
    writer.exec("UPDATE settings SET value='2' WHERE key IN ('revision','fixture')");
    await assert.rejects(f.install('stage', 3), /locked|busy/i);
    assert.equal(value(reader, 'fixture'), 1);
    await f.verify(2);
    assert.deepEqual(await readdir(path.dirname(f.file)).then(names => names.filter(n => n.startsWith('.orca-tps-'))), []);
  } finally { writer.close(); reader.close(); }
  await f.install('stage', 3);
  await f.verify(3);
});

test('a waiting delta cannot overwrite a newer commit and tracks its own consecutive batches', async t => {
  const f = await fixture(t);
  const key = await f.begin('delta', 1);
  const writer = new DatabaseSync(f.file);
  writer.exec("BEGIN IMMEDIATE; UPDATE settings SET value='3' WHERE key IN ('revision','fixture')");
  const timer = setTimeout(() => writer.exec('COMMIT'), 80);
  try {
    await assert.rejects(f.batch(key, 2), /revision mismatch/);
    await f.call('replicaEnd', { key, abort: true });
    await f.verify(3);
  } finally { clearTimeout(timer); writer.close(); }
  const fresh = await f.begin('delta', 3);
  await f.batch(fresh, 4);
  await f.batch(fresh, 5);
  await f.end(fresh, 5);
  await f.verify(5);
});

test('a staged replacement cannot overwrite a concurrent commit even when replacing a divergent backup', async t => {
  const f = await fixture(t);
  for (const replace of [false, true]) {
    const key = await f.begin('stage', 2, { replace });
    const revision = replace ? 5 : 4;
    const writer = new DatabaseSync(f.file);
    try {
      writer.prepare("UPDATE settings SET value=? WHERE key IN ('revision','fixture')").run(String(revision));
    } finally { writer.close(); }
    // A newer completed replica wins automatically. An explicit replacement
    // must first re-merge the newer backup before it can be authorized again.
    if (replace) await assert.rejects(f.end(key, 2), /revision mismatch/);
    else assert.equal((await f.end(key, 2)).revision, revision);
    await f.verify(revision);
  }
});
