import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync,
  symlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createSchema, openPluginDatabase, pluginDatabasePath, readDeviceGuid,
  refreshSyncStateConfig, replicaDatabasePath, serializedMerge, syncPeersPath, syncStatePath
} from '../src/database.mjs';
import { localUsageDatabasePath, storageRoots } from '../src/harnesses.mjs';
import { openLocalUsageDb } from '../src/local-usage-db.mjs';
import { localStorageMigration, prepareStorageMigration } from '../src/storage-migration.mjs';
import { restoreLegacyRequestStore } from '../src/restore-legacy-database.mjs';
import { openRemoteCollector } from '../src/collection-transport.mjs';
import { createPluginCollection } from '../src/plugin-collection.mjs';

function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'tps-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { root, previous } = storageRoots({ home: dir, env: {} });
  const legacyCache = path.join(dir, 'old-orca', 'tps-plugin', 'usage.sqlite');
  const owner = randomUUID(), deviceGuid = randomUUID();
  const warnings = [];
  const start = () => prepareStorageMigration(root, { previous, legacyCache, log: msg => warnings.push(msg) });
  const open = (location, identity = owner) => openPluginDatabase(location, { owner: identity, deviceGuid, timeZone: 'UTC' });
  const create = (location, ids) => {
    const db = open(location);
    db.register(deviceGuid, 'linux');
    add(db, ids);
    return db;
  };
  const add = (db, ids) => db.view(deviceGuid).commitSource('fixture', ids.join(','), ids.map(id => ({
    id, provider: 'codex', completedAt: Date.UTC(2026, 9, 8, 12), model: 'test', sessionId: 'example',
    cwd: '/test', outputTokens: 85, freshInputTokens: 15
  })), Date.UTC(2026, 9, 8, 13));
  const check = (db, ids) => {
    const view = db.view(deviceGuid);
    assert.deepEqual(view.details().map(r => r.id).sort(), [...ids].sort());
    for (const kind of [0, 1]) {
      const rows = view.buckets(kind);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].counters[0], ids.length);
      assert.equal(rows[0].counters[2], 85 * ids.length);
    }
  };
  return { dir, root, previous, legacyCache, owner, deviceGuid, warnings, start, create, open, add, check };
}

test('the primary keeps its fixed name, caches share otter/live and custom data roots stay isolated', async t => {
  const { dir, root, previous } = fixture(t);
  assert.equal(pluginDatabasePath(root), path.join(dir, '.local/share/orca-tps-tests/otter/live/sync/tpslugin.db'));
  assert.equal(localUsageDatabasePath({ home: dir, env: {} }), path.join(root, 'panel-cache.sqlite'));
  assert.equal(previous, path.join(dir, '.orca/tpsplugin'));
  const home = 'C:\\Users\\test';
  assert.equal(storageRoots({ home, env: {}, platform: 'win32' }).root,
    home + '\\.local\\share\\orca-tps-tests\\otter\\live');
  assert.deepEqual(storageRoots({ home: dir, env: { ORCA_TPS_TOKENS_ROOT: dir } }), { root: dir, previous: null });
  assert.equal(await prepareStorageMigration(dir), null);
  assert.equal(await prepareStorageMigration(root, { previous, legacyCache: null }), null);
  assert.equal(existsSync(root), false);
});

test('stages the main database, panel, replica and sync metadata before one verified cleanup', async t => {
  const f = fixture(t);
  const { root, previous, deviceGuid } = f;
  const original = f.create(previous, ['a', 'b']);
  original.close();
  const cacheFile = path.join(previous, 'panel-cache.sqlite');
  const cache = openLocalUsageDb(cacheFile);
  cache.publishPanel('current-data', 'demo', { id: 'before' });
  cache.close();
  const replica = replicaDatabasePath(previous, f.owner);
  mkdirSync(path.dirname(replica));
  copyFileSync(pluginDatabasePath(previous), replica);
  const peers = JSON.stringify({ version: 1, peers: { remote: { pushedRevision: 49 } } });
  writeFileSync(syncPeersPath(previous), peers);
  await refreshSyncStateConfig(previous);
  const unrelated = path.join(previous, 'sync', 'keep.db');
  writeFileSync(unrelated, 'unrelated');
  const migration = await f.start();
  assert.equal(migration.deviceGuid, deviceGuid);
  const db = f.open(root);
  try {
    await migration.apply(db);
    await refreshSyncStateConfig(root);
    f.check(db, ['a', 'b']);
    assert(existsSync(pluginDatabasePath(previous)));
    assert(existsSync(cacheFile));
    migration.finish();
    assert.deepEqual(f.warnings, []);
    for (const file of [pluginDatabasePath(previous), cacheFile, replica, syncPeersPath(previous),
      syncStatePath(previous), path.join(previous, 'device-guid')]) assert(!existsSync(file), path.basename(file));
    assert.equal(readFileSync(unrelated, 'utf8'), 'unrelated');
    assert.equal(readFileSync(syncPeersPath(root), 'utf8'), peers);
    assert.equal(readDeviceGuid(root), deviceGuid);
    assert(existsSync(replicaDatabasePath(root, f.owner)));
    const panel = openLocalUsageDb(path.join(root, 'panel-cache.sqlite'));
    try { assert.deepEqual(panel.readPanel('current-data', 'demo').value, { id: 'before' }); }
    finally { panel.close(); }
    f.check(db, ['a', 'b']);
  } finally { db.close(); }
});

test('existing current and old data are combined without duplicates, then the old file is removed', async t => {
  const f = fixture(t);
  f.create(f.previous, ['common', 'old']).close();
  const db = f.create(f.root, ['common', 'new']);
  try {
    const migration = await f.start();
    await migration.apply(db);
    f.check(db, ['old', 'common', 'new']);
    migration.finish();
    assert.deepEqual(f.warnings, []);
    assert(!existsSync(pluginDatabasePath(f.previous)));
    f.check(db, ['old', 'common', 'new']);
  } finally { db.close(); }
});

test('local history yields between small commits, permits live writes and resumes without replaying committed IDs', async t => {
  const f = fixture(t);
  const ids = Array.from({ length: 1250 }, (_, i) => 'old-' + i);
  f.create(f.previous, ids).close();
  const source = pluginDatabasePath(f.previous);
  const plan = () => localStorageMigration(f.root, f);
  const migration = plan();
  assert.equal(migration.owner, f.owner);
  assert.equal(migration.deviceGuid, f.deviceGuid);
  assert(!existsSync(pluginDatabasePath(f.root)), 'no snapshot or initial copy');
  const stop = new AbortController();
  const first = f.create(f.root, ['live']);
  let committed;
  try {
    f.check(first, ['live']);
    const write = first.mergeHistoryBatch;
    first.mergeHistoryBatch = (batch, generation) => {
      write(batch, generation);
      if (batch.kind !== 'details') return;
      committed = batch.rows.length;
      assert(committed > 0 && committed <= 500);
      assert.equal(first.view(f.deviceGuid).details().length, committed + 1);
      f.add(first, ['during', ids.at(-1)]);
      stop.abort();
    };
    await assert.rejects(migration.run(first, { signal: stop.signal }), { name: 'AbortError' });
    assert(existsSync(source));
  } finally { first.close(); }
  const second = f.open(f.root);
  try {
    const write = second.mergeHistoryBatch;
    let resumed = 0;
    second.mergeHistoryBatch = (batch, generation) => {
      if (batch.kind === 'details') {
        assert(batch.rows.length <= 500);
        resumed += batch.rows.length;
      }
      write(batch, generation);
    };
    await plan().run(second, { log: msg => f.warnings.push(msg) });
    assert.deepEqual(f.warnings, []);
    assert.equal(resumed, ids.length - committed - 1);
    f.check(second, [...ids, 'live', 'during']);
    assert(!existsSync(source));
    assert.equal(second.view(f.deviceGuid).sourceStamp('fixture'), 'during,' + ids.at(-1));
  } finally { second.close(); }
});

test('Orca activation exposes the empty live database and event handlers before history starts', async t => {
  const f = fixture(t);
  const original = f.open(f.previous);
  try {
    original.register(f.deviceGuid, process.platform);
    const completedAt = Date.now() - 5000;
    original.view(f.deviceGuid).commitSource('test', '1', Array.from({ length: 650 }, (_, i) => ({
      id: 'id-' + i, provider: 'codex', completedAt, model: 'test', outputTokens: 15
    })));
  } finally { original.close(); }
  const env = { ...process.env, HOME: f.dir, USERPROFILE: f.dir, APPDATA: f.dir, LOCALAPPDATA: f.dir,
    ORCA_USER_DATA_PATH: f.dir, XDG_DATA_HOME: f.dir, XDG_CONFIG_HOME: f.dir,
    ORCA_TPS_LEADERBOARD_URL: 'https://test.itps8.com' };
  for (const key of ['ORCA_TPS_TOKENS_ROOT', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'CC_SWITCH_DB_PATH',
    'OPENCODE_DB', 'PI_CODING_AGENT_DIR', 'HERMES_HOME']) delete env[key];
  const worker = new URL('../src/worker.mjs', import.meta.url).href;
  await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { existsSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    import { setTimeout as delay } from 'node:timers/promises';
    import activate, { deactivate } from '${worker}';
    globalThis.fetch = async () => { throw new Error('offline'); };
    const handlers = new Map(), store = new Map();
    const register = (key, handler) => { handlers.set(key, handler); return { dispose() {} }; };
    const host = {
      storage: { get: async k => store.get(k), set: async (k, v) => store.set(k, v) },
      settings: { get: async () => '', onDidChange: register },
      events: { on: register }, commands: { register }, panels: { handle: register, post() {} },
      host: { has: () => false, call: async () => [] }, grantedCapabilities: [], log: console.warn
    };
    const old = ${JSON.stringify(pluginDatabasePath(f.previous))};
    const live = ${JSON.stringify(pluginDatabasePath(f.root))};
    const start = performance.now();
    try {
      await activate(host);
      assert(performance.now() - start < 10000);
      assert(existsSync(old));
      assert.equal(store.get('tps:database-primary'), '${f.owner}');
      const db = new DatabaseSync(live, { readOnly: true });
      try { assert.equal(db.prepare('SELECT count(*) AS n FROM details').get().n, 0); }
      finally { db.close(); }
      assert.equal(handlers.get('tps.summary')().updatedAt, null);
      assert.equal(typeof handlers.get('tps.state'), 'function');
      assert.equal(typeof handlers.get('tps.refresh'), 'function');
      handlers.get('agent.status.changed')({});
      handlers.get('workspace.changed')({});
      while (existsSync(old) || !handlers.get('tps.summary')()?.windows?.past365?.requests) await delay(25);
      assert.equal(handlers.get('tps.summary')().windows.past365.requests, 650);
    } finally { await deactivate(); }
  `], { env, windowsHide: true, timeout: 20000 });
});

test('an existing live database is visible without waiting for the first log scan', async t => {
  const f = fixture(t);
  const now = Date.UTC(2026, 9, 8, 13);
  const initial = f.create(f.root, ['visible']);
  initial.close();
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  const client = await createPluginCollection({
    storage: { get: async () => undefined, set: async () => {} },
    settings: { get: async () => '' }
  }, {
    root: f.root, endpoint: 'https://example.invalid', clock: () => now,
    parser: { async *readSince() { await wait; } }
  });
  try {
    client.start();
    assert.equal(client.summary().windows.past365.requests, 1);
  } finally {
    release();
    await client.close();
  }
});

test('catch-up fills the default day, week and month before older rows and counts each boundary once', async t => {
  const f = fixture(t);
  const at = Date.UTC(2026, 9, 8, 13);
  const old = f.create(f.previous, []);
  const ages = [721, 720, 169, 168, 25, 24, 0];
  try {
    old.view(f.deviceGuid).commitSource('ages', 'v1', ages.map(hours => ({
      id: String(hours), provider: 'codex', completedAt: at - hours * 3600000, outputTokens: 25
    })), at);
  } finally { old.close(); }
  const live = f.create(f.root, []);
  const merge = live.mergeHistoryBatch;
  const batches = [];
  live.mergeHistoryBatch = (batch, generation) => {
    if (batch.kind === 'details') batches.push(batch.rows.map(row => (at - row[2]) / 3600000));
    return merge(batch, generation);
  };
  try {
    await localStorageMigration(f.root, f).run(live, { rankingHour: at });
    assert.deepEqual(batches, [[24, 0], [168, 25], [720, 169], [721]]);
    assert.equal(live.view(f.deviceGuid).details().length, ages.length);
    assert(!existsSync(pluginDatabasePath(f.previous)));
  } finally { live.close(); }
});

test('catch-up pauses at the batch boundary without holding the merge queue or blocking a live request', async t => {
  const f = fixture(t);
  const ids = Array.from({ length: 400 }, (_, i) => 'old-' + i);
  f.create(f.previous, ids).close();
  const live = f.create(f.root, []);
  const times = [];
  const merge = live.mergeHistoryBatch;
  live.mergeHistoryBatch = (batch, generation) => {
    merge(batch, generation);
    if (batch.kind !== 'details') return;
    assert(batch.rows.length <= 128);
    times.push(performance.now());
    if (times.length === 1) {
      // Simulate another merge using up this round, without blocking the event loop.
      void serializedMerge(live, () => new Promise(resolve => setTimeout(resolve, 1600)));
    }
    if (times.length === 2) {
      void serializedMerge(live, () => f.add(live, ['during-pause']));
    }
    if (times.length === 3) assert.equal(live.view(f.deviceGuid).sourceStamp('fixture'), 'during-pause');
  };
  try {
    await localStorageMigration(f.root, f).run(live);
    assert.equal(times.length, 4);
    assert(times[1] - times[0] >= 2900, 'the next batch must wait for the next 3-second round');
    f.check(live, [...ids, 'during-pause']);
  } finally { live.close(); }
});

test('initialization and migration share a quiet half-round while live collection continues', async t => {
  const f = fixture(t);
  const at = Date.UTC(2026, 9, 8, 13);
  const previous = f.open(f.root);
  previous.register(f.deviceGuid, process.platform);
  f.add(previous, ['migrated']);
  previous.close();
  const file = pluginDatabasePath(f.root);
  const legacy = new DatabaseSync(file);
  try { assert(restoreLegacyRequestStore(legacy)); }
  finally { legacy.close(); }
  const unit = id => ({ key: id, stamp: id, records: [{
    id, provider: 'codex', completedAt: at, model: 'test', sessionId: id, cwd: '/test', outputTokens: 100
  }] });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const client = await createPluginCollection({
    storage: { get: async () => undefined, set: async () => {} }
  }, {
    root: f.root, endpoint: 'https://example.invalid', clock: () => at, scanEvery: 0, replicaEvery: 0,
    parser: {
      async *readSince(cutoff, { waitForHistory }) {
        await waitForHistory();
        elapsed = 1500; // Parsing used the first half of this round.
        yield unit('initialized');
      },
      async *readActive() { yield unit('live'); }
    }
  });
  const count = () => client.summary().windows?.past365.requests;
  try {
    client.start();
    await new Promise(resolve => setTimeout(resolve, 250));
    client.tick();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(count(), 1);
    assert(existsSync(file + '.migrating'));
    elapsed = 3000;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && (existsSync(file + '.migrating') || count() !== 3)) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(count(), 3);
    assert.equal(client.summary().windows.past365.tokens, 300);
    assert(!existsSync(file + '.migrating'));
  } finally { await client.close(); }
});

test('the first live request uploads immediately and committed migration batches replace it without duplicates', async t => {
  const f = fixture(t);
  const at = Date.UTC(2026, 9, 8, 13);
  const old = f.open(f.root);
  old.register(f.deviceGuid, process.platform);
  const view = old.view(f.deviceGuid);
  const make = (id, age) => ({ id, provider: 'codex', sessionId: 'work', cwd: '/project',
    completedAt: at - age, model: 'test', freshInputTokens: 100, outputTokens: 400 });
  const recent = Array.from({ length: 300 }, (_, i) => make(String(i), i + 1));
  view.commitSource('mixed', 'v1', [make('older', 45 * 86400000), ...recent], at);
  old.recordScan(f.deviceGuid, old.generation);
  old.close();
  const file = pluginDatabasePath(f.root);
  const legacy = new DatabaseSync(file);
  try { assert(restoreLegacyRequestStore(legacy)); }
  finally { legacy.close(); }
  const packets = [], resume = Promise.withResolvers();
  const client = await createPluginCollection({
    storage: { get: async () => undefined, set: async () => {} }
  }, {
    root: f.root, endpoint: 'https://example.invalid', clock: () => at, scanEvery: 0, replicaEvery: 0,
    parser: { async *readSince() {
      yield { key: 'live', stamp: 'new', records: [recent[0], make('live', 0)] };
      await resume.promise;
    } },
    fetcher: async (url, options) => {
      if (url.endsWith('/packets')) packets.push({
        packet: JSON.parse(options.body), count: client.summary().windows.past365.requests,
        migrating: existsSync(file + '.migrating')
      });
      return Response.json({ ok: true });
    }
  });
  try {
    client.setCredential({ accountId: 47, token: 'x'.repeat(43) });
    client.start();
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && (existsSync(file + '.migrating') ||
      client.summary().windows?.past365.requests !== 302)) await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(client.summary().windows.past365.requests, 302);
    assert.equal(client.summary().windows.past365.tokens, 151000);
    assert.equal(packets[0].migrating, true);
    assert.equal(packets[0].count, 2);
    assert(packets.some(({ count, migrating }) => migrating && count > 2 && count < 301));
    assert.equal(packets.at(-1).count, 302);
    for (const { packet, count } of packets) {
      assert.equal(packet.deviceGuid, f.deviceGuid);
      assert.equal(packet.hours.reduce((n, [, tokens]) => n + tokens, 0), Math.min(count, 301) * 500);
    }
    assert(!existsSync(file + '.migrating'));
  } finally { resume.resolve(); await client.close(); }
});

test('an interrupted 1.7.0 copy at the live path becomes a background source, not a blocking schema conversion', async t => {
  const f = fixture(t);
  f.create(f.root, ['old']).close();
  const file = pluginDatabasePath(f.root);
  const old = new DatabaseSync(file);
  try { assert(restoreLegacyRequestStore(old)); }
  finally { old.close(); }
  const migration = localStorageMigration(f.root, f);
  assert.equal(migration.deviceGuid, f.deviceGuid);
  assert.equal(migration.owner, f.owner);
  assert(existsSync(file + '.migrating'));
  const current = f.create(f.root, ['live']);
  try {
    f.check(current, ['live']);
    await migration.run(current, { log: msg => f.warnings.push(msg) });
    assert.deepEqual(f.warnings, []);
    f.check(current, ['old', 'live']);
    assert(!existsSync(file + '.migrating'));
  } finally { current.close(); }
});

test('background import keeps pruned totals alongside live requests and duplicate markers', async t => {
  const f = fixture(t);
  f.create(f.previous, ['pruned', 'kept']).close();
  const file = pluginDatabasePath(f.previous);
  const old = new DatabaseSync(file);
  try { old.exec("DELETE FROM details WHERE id LIKE '%pruned%'"); }
  finally { old.close(); }
  const db = f.create(f.root, ['live']);
  try {
    await localStorageMigration(f.root, f).run(db, { log: msg => f.warnings.push(msg) });
    assert.deepEqual(f.warnings, []);
    assert(!existsSync(file));
    assert.equal(db.view(f.deviceGuid).buckets(0)[0].counters[0], 3);
    f.add(db, ['pruned', 'live']);
    f.check(db, ['pruned', 'live', 'kept']);
  } finally { db.close(); }
});

test('a failed background write keeps the source, rolls back its batch and leaves live collection usable', async t => {
  const f = fixture(t);
  f.create(f.previous, ['first', 'rejected']).close();
  const source = pluginDatabasePath(f.previous);
  const db = f.create(f.root, ['live']);
  const inspector = new DatabaseSync(pluginDatabasePath(f.root));
  try {
    inspector.exec(`CREATE TRIGGER fail_history BEFORE INSERT ON request_rows
      WHEN NEW.id LIKE '%rejected%' BEGIN SELECT RAISE(ABORT, 'test interrupted write'); END`);
    await assert.rejects(localStorageMigration(f.root, f).run(db), /test interrupted write/);
    assert(existsSync(source));
    f.check(db, ['live']);
    f.add(db, ['later']);
    inspector.exec('DROP TRIGGER fail_history');
    await localStorageMigration(f.root, f).run(db);
    f.check(db, ['first', 'rejected', 'live', 'later']);
    assert(!existsSync(source));
  } finally { inspector.close(); db.close(); }
});

test('unreadable history and a conflicting older record never overwrite new data or get deleted', async t => {
  for (const damaged of [true, false]) {
    const f = fixture(t);
    f.create(f.previous, ['same']).close();
    const file = pluginDatabasePath(f.previous);
    if (damaged) writeFileSync(file, 'invalid SQLite file');
    const db = f.create(f.root, ['same']);
    try {
      db.view(f.deviceGuid).commitSource('fresh', '1', [{
        id: 'same', provider: 'codex', completedAt: Date.UTC(2026, 9, 8, 12), outputTokens: 999
      }], Date.UTC(2026, 9, 8, 13));
      await localStorageMigration(f.root, f).run(db, { log: msg => f.warnings.push(msg) });
      assert.equal(db.view(f.deviceGuid).details()[0].outputTokens, 999);
      assert(existsSync(file));
      assert(f.warnings.length);
    } finally { db.close(); }
  }
});

test('an active WAL is copied, but the old store is only retired on the next activation after unlocking', async t => {
  const f = fixture(t);
  const active = f.create(f.previous, ['wal']);
  const file = pluginDatabasePath(f.previous);
  t.after(() => active.close());
  assert(existsSync(file + '-wal'));
  const migration = await f.start();
  const db = f.open(f.root);
  try {
    await migration.apply(db);
    f.check(db, ['wal']);
    migration.finish();
    assert(existsSync(file));
    assert(f.warnings.length > 0);
    f.add(active, ['late']);
    active.close();
    migration.finish();
    assert(existsSync(file), 'no second attempt in the same activation');
    const again = await f.start();
    await again.apply(db);
    again.finish();
    f.check(db, ['wal', 'late']);
    assert(!existsSync(file));
  } finally { db.close(); }
});

test('a changed or replaced source is never deleted, even if its contents are identical', async t => {
  const f = fixture(t);
  f.create(f.previous, ['old']).close();
  const migration = await f.start();
  const db = f.open(f.root);
  try {
    await migration.apply(db);
    const file = pluginDatabasePath(f.previous);
    renameSync(file, file + '.previous');
    copyFileSync(file + '.previous', file);
    migration.finish();
    assert(existsSync(file));
    assert(f.warnings.some(msg => msg.includes('changed')));
  } finally { db.close(); }
});


test('a genuine old manager file is verified by its unscoped request IDs before cleanup', async t => {
  const f = fixture(t);
  const dir = path.join(f.previous, 'database');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'tpslugin.db');
  const src = new DatabaseSync(file);
  try {
    createSchema(src);
    const save = src.prepare('INSERT INTO settings VALUES (?, ?)');
    for (const [key, value] of Object.entries({ deviceGuid: f.deviceGuid, version: 5, timeZone: 'UTC' })) {
      save.run(key, JSON.stringify(value));
    }
    const key = JSON.stringify(['codex', 'only']);
    const day = '2026-10-08', at = Date.UTC(2026, 9, 8, 12);
    src.prepare('INSERT INTO seen VALUES (?, ?)').run(key, day);
    src.prepare('INSERT INTO details VALUES (?, ?, ?, ?)').run(key, day, at, JSON.stringify({
      id: 'only', provider: 'codex', completedAt: at, outputTokens: 85, freshInputTokens: 15, model: 'test', cwd: '/test'
    }));
    for (const kind of [0, 1]) src.prepare('INSERT INTO buckets VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(kind, day, kind ? at : 0, '/test', 'codex', 'test', '[1,15,85,0,0,0,0,0]');
  } finally { src.close(); }
  const sibling = path.join(dir, 'daily.db');
  writeFileSync(sibling, 'unrelated file with a similar name');
  const migration = await f.start();
  const db = f.open(f.root);
  try {
    await migration.apply(db);
    f.check(db, ['only']);
    migration.finish();
    assert.deepEqual(f.warnings, []);
    assert(!existsSync(file));
    assert(existsSync(sibling));
  } finally { db.close(); }
});

test('an unsupported or unreadable cache never causes its parent or a sibling database to be removed', async t => {
  for (const kind of ['future', 'corrupt', 'current']) {
    const f = fixture(t);
    const dir = path.dirname(f.legacyCache);
    mkdirSync(dir, { recursive: true });
    const sibling = path.join(dir, 'unrelated.sqlite');
    writeFileSync(sibling, 'keep');
    if (kind === 'corrupt') writeFileSync(f.legacyCache, 'not SQLite');
    else {
      const cache = openLocalUsageDb(f.legacyCache);
      cache.publishPanel('current-data', 'scope', { n: 9 });
      cache.close();
      if (kind === 'future') {
        const db = new DatabaseSync(f.legacyCache);
        db.exec('PRAGMA user_version=99');
        db.close();
      }
    }
    const migration = await f.start();
    const db = f.open(f.root);
    try {
      await migration.apply(db);
      migration.finish();
      assert.equal(readFileSync(sibling, 'utf8'), 'keep');
      assert.equal(existsSync(f.legacyCache), kind !== 'current');
      assert.equal(f.warnings.length > 0, kind !== 'current');
    } finally { db.close(); }
  }
});

test('a different owner, divergent statistics or damaged target keeps the source', async t => {
  for (const kind of ['different owner', 'different counters', 'invalid target']) {
    const f = fixture(t);
    f.create(f.previous, ['same']).close();
    const owner = kind === 'different owner' ? randomUUID() : f.owner;
    const destination = f.open(f.root, owner);
    destination.register(f.deviceGuid, 'linux');
    f.add(destination, ['same']);
    destination.close();
    if (kind === 'different counters') {
      const db = new DatabaseSync(pluginDatabasePath(f.root));
      db.exec("UPDATE buckets SET counters='[1,1,1,0,0,0,0,0]'");
      db.close();
    }
    const migration = await f.start();
    const db = f.open(f.root, owner);
    try { await migration.apply(db); }
    finally { db.close(); }
    if (kind === 'invalid target') writeFileSync(pluginDatabasePath(f.root), 'broken');
    migration.finish();
    assert(existsSync(pluginDatabasePath(f.previous)), kind);
    assert(f.warnings.length > 0, kind);
  }
});

test('symbolic links are not treated as old TPS data', { skip: process.platform === 'win32' }, async t => {
  const f = fixture(t);
  const outside = path.join(f.dir, 'outside');
  f.create(outside, ['external']).close();
  mkdirSync(f.previous, { recursive: true });
  symlinkSync(path.join(outside, 'sync'), path.join(f.previous, 'sync'));
  const migration = await f.start();
  const db = f.open(f.root);
  try {
    await migration.apply(db);
    migration.finish();
    assert(existsSync(pluginDatabasePath(outside)));
    assert(existsSync(pluginDatabasePath(f.previous)));
    assert.equal(db.view(f.deviceGuid), undefined);
  } finally { db.close(); }
});


test('the bundled SSH collector migrates on its first identify only, including across reconnects', async t => {
  const f = fixture(t);
  f.create(f.previous, ['unique']).close();
  const file = pluginDatabasePath(f.previous);
  const env = { ...process.env, HOME: f.dir, USERPROFILE: f.dir, CODEX_HOME: path.join(f.dir, '.codex'),
    ORCA_USER_DATA_PATH: path.join(f.dir, 'orca') };
  delete env.ORCA_TPS_TOKENS_ROOT;
  const connect = () => openRemoteCollector({}, {
    launch: (_route, _token, script) => spawn(process.execPath, ['--input-type=module', '-e', script], {
      windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env
    })
  });
  for (const checkStorage of [true, false, true]) {
    const collector = await connect();
    try {
      const result = await collector.request('identify', { checkStorage });
      assert.equal(result.guid, f.deviceGuid);
      assert.equal(existsSync(file), !checkStorage);
      assert.equal(result.syncState.files.primary.owner, f.owner);
      const db = f.open(f.root);
      try { f.check(db, ['unique']); }
      finally { db.close(); }
      if (!existsSync(file)) copyFileSync(pluginDatabasePath(f.root), file);
      await collector.request('identify');
      assert(existsSync(file), 'a second identify cannot initiate a second cleanup');
    } finally { await collector.close(); }
  }
});

test('already upgraded databases can recover a whole day with only old rollups and markers', async t => {
  const f = fixture(t);
  f.create(f.previous, ['pruned']).close();
  const source = new DatabaseSync(pluginDatabasePath(f.previous));
  try { source.exec('DELETE FROM details'); }
  finally { source.close(); }
  const db = f.open(f.root);
  try {
    db.register(f.deviceGuid, 'linux');
    const migration = await f.start();
    await migration.apply(db);
    migration.finish();
    assert.deepEqual(f.warnings, []);
    assert(!existsSync(pluginDatabasePath(f.previous)));
    const view = db.view(f.deviceGuid);
    assert.equal(view.buckets(0)[0].counters[0], 1);
    assert.equal(view.buckets(1)[0].counters[2], 85);
    assert.deepEqual(view.details(), []);
    f.add(db, ['pruned']);
    f.check(db, ['pruned']);
  } finally { db.close(); }
});

test('split manager history includes pending totals and cannot be retired while daily.db is locked', async t => {
  const f = fixture(t);
  mkdirSync(f.previous, { recursive: true });
  const file = path.join(f.previous, 'tpslugin.db'), daily = path.join(f.previous, 'daily.db');
  const source = new DatabaseSync(file), days = new DatabaseSync(daily);
  const day = '2026-10-08';
  const counters = [1, 15, 85, 0, 0, 0, 0, 0];
  const key = JSON.stringify([0, day, 0, '/test', 'codex', 'test']);
  try {
    createSchema(source);
    source.exec('CREATE TABLE pending(id INTEGER PRIMARY KEY AUTOINCREMENT, buckets TEXT)');
    const save = source.prepare('INSERT INTO settings VALUES (?,?)');
    for (const [name, value] of Object.entries({ generation: 'sample', version: 3, timeZone: 'UTC', deviceGuid: f.deviceGuid })) {
      save.run(name, JSON.stringify(value));
    }
    source.prepare('INSERT INTO pending(buckets) VALUES (?)').run(JSON.stringify([[key, counters]]));
    source.prepare('INSERT INTO seen VALUES (?,?)').run('marker', day);
    days.exec("PRAGMA journal_mode=WAL; CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT);" +
      "INSERT INTO settings VALUES ('generation','sample'),('applied','0');" +
      'CREATE TABLE buckets(kind INTEGER,day TEXT,at INTEGER,project TEXT,provider TEXT,model TEXT,counters TEXT)');
  } finally { source.close(); days.close(); }
  const active = new DatabaseSync(daily);
  active.exec('BEGIN; SELECT * FROM settings');
  const db = f.open(f.root);
  try {
    const first = await f.start();
    await first.apply(db);
    assert.deepEqual(db.view(f.deviceGuid).buckets(0)[0].counters, counters);
    first.finish();
    assert(existsSync(file));
    assert(existsSync(daily));
    active.close();
    const again = await f.start();
    await again.apply(db);
    again.finish();
    assert(!existsSync(file));
    assert(!existsSync(daily));
    assert.deepEqual(db.view(f.deviceGuid).buckets(0)[0].counters, counters);
  } finally {
    if (active.isOpen) active.close();
    db.close();
  }
});


test('legacy program markers cannot delete an adjacent database or an unrelated folder', async t => {
  const f = fixture(t);
  const bundle = path.join(f.previous, 'bundles', 'old');
  const folder = path.join(f.previous, 'tokens-manager.sock');
  mkdirSync(bundle, { recursive: true });
  mkdirSync(folder);
  writeFileSync(path.join(f.previous, 'bundle-version'), 'old');
  writeFileSync(path.join(bundle, 'token_manager.mjs'), '// old manager');
  for (const dir of [bundle, folder]) writeFileSync(path.join(dir, 'personal.db'), 'unrelated');
  await f.start();
  for (const dir of [bundle, folder]) assert.equal(readFileSync(path.join(dir, 'personal.db'), 'utf8'), 'unrelated');
});

test('usage in the early panel database must also be verified against the new primary', async t => {
  for (const known of [true, false]) {
    const f = fixture(t);
    f.create(f.previous, ['counted']).close();
    openLocalUsageDb(f.legacyCache).close();
    const legacy = new DatabaseSync(f.legacyCache);
    try {
      legacy.exec('PRAGMA user_version=2; CREATE TABLE usage_records(device_guid,record_id,harness,' +
        'completed_at,output_tokens,input_tokens,cache_read_tokens,cache_write_tokens)');
      legacy.prepare('INSERT INTO usage_records VALUES(?,?,?,?,?,?,NULL,NULL)').run(f.deviceGuid,
        known ? 'counted' : 'missing', 'codex', Date.UTC(2026, 9, 8, 12), 85, 15);
    } finally { legacy.close(); }
    const migration = await f.start();
    const db = f.open(f.root);
    try {
      await migration.apply(db);
      migration.finish();
      assert.equal(existsSync(f.legacyCache), !known);
      f.check(db, ['counted']);
    } finally { db.close(); }
  }
});


test('SSH verifies an older shared primary without claiming its identity or blocking independent replicas', async t => {
  for (const mode of ['fresh', 'resumed', 'changed progress', 'changed totals', 'different generation']) {
    const f = fixture(t);
    const otherGuid = randomUUID();
    const db = f.create(f.previous, ['one', 'two']);
    db.register(otherGuid, 'darwin');
    db.saveSetting('deviceGuid', otherGuid);
    db.close();
    const old = pluginDatabasePath(f.previous), current = pluginDatabasePath(f.root);
    const replica = replicaDatabasePath(f.previous, f.owner);
    mkdirSync(path.dirname(replica));
    copyFileSync(old, replica);

    // Earlier managers stored this host's data without a device prefix.
    const manager = path.join(f.previous, 'database', 'tpslugin.db');
    mkdirSync(path.dirname(manager));
    const legacy = new DatabaseSync(manager);
    try {
      createSchema(legacy);
      legacy.prepare('ATTACH DATABASE ? AS src').run(old);
      legacy.prepare("INSERT INTO settings VALUES ('deviceGuid',?),('version','5')").run(JSON.stringify(f.deviceGuid));
      const start = f.deviceGuid.length + 2;
      legacy.prepare('INSERT INTO seen SELECT substr(id,?),day FROM src.seen').run(start);
      legacy.prepare('INSERT INTO details SELECT substr(id,?),day,at,record FROM src.details').run(start);
      legacy.prepare('INSERT INTO buckets SELECT kind,day,at,substr(project,?),provider,model,counters FROM src.buckets').run(start);
      if (mode === 'changed totals') legacy.exec("UPDATE buckets SET counters='[4,60,340,0,0,0,0,0]'");
    } finally { legacy.close(); }

    if (mode !== 'fresh') {
      mkdirSync(path.dirname(current), { recursive: true });
      copyFileSync(old, current);
    }
    if (mode === 'changed progress') {
      const newer = new DatabaseSync(current);
      newer.exec('DELETE FROM scan_progress');
      newer.close();
    }
    if (mode === 'different generation') {
      const target = replicaDatabasePath(f.root, f.owner);
      mkdirSync(path.dirname(target));
      copyFileSync(replica, target);
      const newer = new DatabaseSync(target);
      newer.prepare("UPDATE settings SET value=? WHERE key='generation'").run(JSON.stringify(randomUUID()));
      newer.close();
    }
    const migration = await f.start();
    assert.equal(migration.deviceGuid, f.deviceGuid);
    await migration.applyRemote();
    await refreshSyncStateConfig(f.root);
    migration.finish();
    assert.equal(existsSync(old), mode === 'changed progress', mode);
    assert.equal(existsSync(replica), mode === 'different generation', mode);
    assert.equal(existsSync(manager), mode === 'changed totals', mode);
    assert.equal(f.warnings.length, ['fresh', 'resumed'].includes(mode) ? 0 : 1, f.warnings.join('\n'));
    assert.equal(readDeviceGuid(f.root), f.deviceGuid);
    const verify = new DatabaseSync(current, { readOnly: true });
    try {
      const get = key => JSON.parse(verify.prepare('SELECT value FROM settings WHERE key=?').get(key).value);
      assert.equal(get('deviceGuid'), otherGuid);
      assert.equal(get('primaryId'), f.owner);
      assert.equal(verify.prepare('SELECT count(*) AS n FROM details').get().n, 2);
    } finally { verify.close(); }
  }
});

test('an unusable primary cannot make SSH fail or prevent verification of a separate replica', async t => {
  const f = fixture(t);
  const old = pluginDatabasePath(f.previous);
  f.create(f.previous, ['one']).close();
  const replica = replicaDatabasePath(f.previous, f.owner);
  mkdirSync(path.dirname(replica));
  copyFileSync(old, replica);
  const target = pluginDatabasePath(f.root);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, 'unrelated data');
  const migration = await f.start();
  await migration.applyRemote();
  migration.finish();
  assert(f.warnings.length);
  assert(existsSync(old));
  assert(!existsSync(replica));
  assert(existsSync(replicaDatabasePath(f.root, f.owner)));
  assert.equal(readFileSync(target, 'utf8'), 'unrelated data');
});

test('a replica with identical requests stays until the destination has finished and caught up', async t => {
  const f = fixture(t);
  const old = replicaDatabasePath(f.previous, f.owner), current = replicaDatabasePath(f.root, f.owner);
  const db = f.create(f.root, ['done']);
  db.close();
  for (const file of [old, current]) {
    mkdirSync(path.dirname(file), { recursive: true });
    copyFileSync(pluginDatabasePath(f.root), file);
  }
  const progress = (file, revision, pending = false) => {
    const conn = new DatabaseSync(file);
    try {
      const save = conn.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)');
      save.run('revision', JSON.stringify(revision));
      if (pending) {
        save.run('syncCursor', '{"table":"details","cursor":null}');
        save.run('syncBase', '12');
      } else conn.exec("DELETE FROM settings WHERE key IN ('syncCursor','syncBase')");
    } finally { conn.close(); }
  };
  progress(old, 12);
  progress(current, 11);
  const first = await f.start();
  await first.applyRemote();
  first.finish();
  assert(existsSync(old), 'a newer revision at the old path is still needed');
  progress(current, 12);
  first.finish();
  assert(existsSync(old), 'catching up must not trigger a second cleanup in this session');
  progress(old, 0, true);
  progress(current, 0, true);
  const second = await f.start();
  await second.applyRemote();
  second.finish();
  assert(existsSync(old), 'a matching partial copy is not a completed backup');
  progress(current, 13);
  const third = await f.start();
  await third.applyRemote();
  third.finish();
  assert(!existsSync(old));
  assert(existsSync(current));
});
