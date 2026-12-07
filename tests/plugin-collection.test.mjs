import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openRemoteCollector, transferId } from '../src/collection-transport.mjs';
import { createSchema, legacyDatabasePath, openPluginDatabase, pluginDatabasePath, readDeviceGuid } from '../src/database.mjs';
import { harnessFamily, normalizeComparePath } from '../src/harnesses.mjs';
import { countUsageRecord, emptyUsageCounters, makeLeaderboardPacket } from '../src/leaderboard_stats.mjs';
import { calendarFor, inStatisticsTimeZone, makePersonalPacket } from '../src/personal_stats.mjs';
import { createPluginCollection } from '../src/plugin-collection.mjs';
import { replicaRevision } from '../src/remote-collector.mjs';
import { openReadonlyDatabase } from '../src/sqlite.mjs';
import { validatePacket } from '../server/tokens-manager-rankings.mjs';

const now = Date.now();
const request = (tokens, at = now) => ({
  id: 'the-same-request', completedAt: at, provider: 'codex', model: 'fixture', cwd: '/project', sessionId: 'session',
  freshInputTokens: tokens, outputTokens: 600, tokensPerSecond: 30
});

async function directory(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'orca-plugin-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function seed(root, row, timeZone = 'UTC') {
  const directory = path.join(root, 'database');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const guid = readDeviceGuid(root);
  const calendar = calendarFor(timeZone);
  const day = calendar.day(row.completedAt);
  const hour = calendar.hour(row.completedAt);
  const counters = countUsageRecord(emptyUsageCounters(), row);
  const id = JSON.stringify([row.provider, row.id]);
  const db = new DatabaseSync(path.join(directory, 'tpslugin.db'));
  try {
    createSchema(db);
    const saveSetting = db.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)');
    for (const [key, value] of [
      ['timeZone', calendar.timeZone], ['generation', randomUUID()], ['version', 5],
      ['deviceGuid', guid], ['lastPublishedAt', now]
    ]) saveSetting.run(key, JSON.stringify(value));
    db.prepare('INSERT INTO scan_progress VALUES (?, ?, ?)').run('fixture', 'base', now);
    db.prepare('INSERT INTO seen VALUES (?, ?)').run(id, day);
    db.prepare('INSERT INTO details VALUES (?, ?, ?, ?)').run(id, day, row.completedAt, JSON.stringify(row));
    db.prepare('INSERT INTO detail_channels VALUES (?, ?, ?, ?)').run(
      id, normalizeComparePath(row.cwd, 'linux'), JSON.stringify([harnessFamily(row.provider), row.sessionId]), row.completedAt
    );
    const saveBucket = db.prepare('INSERT INTO buckets VALUES (?, ?, ?, ?, ?, ?, ?)');
    saveBucket.run(0, day, 0, row.cwd, row.provider, row.model, JSON.stringify(counters));
    saveBucket.run(1, day, hour, row.cwd, row.provider, row.model, JSON.stringify(counters));
  } finally { db.close(); }
  const view = {
    deviceGuid: guid, calendar,
    details: (from = 0) => row.completedAt >= from ? [row] : [],
    buckets: (kind, from = '') => day >= from
      ? [{ day, at: kind === 0 ? 0 : hour, project: row.cwd, provider: row.provider, model: row.model, counters }]
      : []
  };
  return { guid, personal: makePersonalPacket(view, now), leaderboard: makeLeaderboardPacket(view, 47, now) };
}

function schema(filename) {
  const db = openReadonlyDatabase(filename);
  try { return db.prepare('SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY name').all(); }
  finally { db.close(); }
}

function launchFixture(root, extra = {}) {
  return (_route, _token, script) => spawn(process.execPath, ['--input-type=module', '-e', script], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, ORCA_TPS_TOKENS_ROOT: root, ...extra }
  });
}

async function waitFor(predicate) {
  const deadline = Date.now() + 10_000;
  do {
    const result = await predicate();
    if (result) return result;
    await delay(30);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the plugin');
}

test('combined schema, imported counters and per-device rank packets match the old stores', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remote = path.join(root, 'remote');
  const a = seed(local, request(150));
  const b = seed(remote, request(350));
  const owner = randomUUID();
  const db = openPluginDatabase(local, { owner, timeZone: 'UTC' });
  try {
    for (const [device, original] of [[a, local], [b, remote]]) {
      assert.equal(db.importHistory(device.guid, legacyDatabasePath(original), 'linux'), true);
      const view = db.view(device.guid);
      assert.equal(view.sourceStamp('fixture'), 'base');
      assert.deepEqual(makePersonalPacket(view, now), device.personal);
      assert.deepEqual(makeLeaderboardPacket(view, 47, now), device.leaderboard);
      view.commitSource('fixture', 'base', view.details(), now);
      assert.deepEqual(makeLeaderboardPacket(view, 47, now), device.leaderboard);
      assert.equal(view.channelDetails('/project', []).length, 1);
    }
    assert.deepEqual(schema(pluginDatabasePath(local)), schema(legacyDatabasePath(local)));
    assert.throws(() => openPluginDatabase(local, { owner: randomUUID() }), /another plugin/);
    assert.throws(() => db.importHistory(randomUUID(), legacyDatabasePath(remote), 'linux'), /Invalid source database/);
  } finally { db.close(); }
});

test('projecting personal statistics keeps exact totals and declines unprovable old offsets', async t => {
  const root = await directory(t);
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC' });
  try {
    const guid = db.deviceGuid;
    db.register(guid, 'linux');
    const view = db.view(guid);
    const day = Date.parse('2026-12-01T00:00:00Z');
    const date = Date.parse('2026-12-01T06:45:00Z');
    view.commitSource('fixture', 'a', [request(200, date)], day + 86_400_000);
    const halfHour = inStatisticsTimeZone(view, calendarFor('Asia/Kolkata'));
    assert.equal(halfHour.buckets(1)[0].at, Date.parse('2026-12-01T06:30:00Z'));
    for (let i = 0; i < 105; i++) {
      view.commitSource('history', null, [{ ...request(200, date - i * 86_400_000), id: 'old-' + i }], day + 78 * 86_400_000);
    }
    db.finishScan(day + 78 * 86_400_000);
    assert.equal(inStatisticsTimeZone(view, calendarFor('Asia/Kolkata')), undefined);
    assert.equal(inStatisticsTimeZone(view, calendarFor('Asia/Shanghai')).buckets(0).length, view.buckets(0).length);
  } finally { db.close(); }
});

test('imports a split legacy store with pending buckets only once and leaves the original files', async t => {
  const root = await directory(t);
  const { guid, personal } = seed(root, request(30));
  const oldFile = legacyDatabasePath(root);
  const dailyFile = path.join(root, 'daily.db');
  const original = new DatabaseSync(oldFile), daily = new DatabaseSync(dailyFile);
  try {
    const table = original.prepare("SELECT sql FROM sqlite_schema WHERE name='buckets'").get().sql;
    const generation = JSON.parse(original.prepare("SELECT value FROM settings WHERE key='generation'").get().value);
    daily.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);');
    daily.exec(table);
    const set = daily.prepare('INSERT INTO settings VALUES (?, ?)');
    set.run('generation', generation);
    set.run('applied', '1');
    original.exec("DROP TABLE buckets; CREATE TABLE pending (id INTEGER PRIMARY KEY AUTOINCREMENT,buckets TEXT NOT NULL); UPDATE settings SET value='3' WHERE key='version';");
    const dailyRow = daily.prepare('INSERT INTO buckets VALUES (?,?,?,?,?,?,?)');
    const pending = [];
    for (const [kind, rows] of [personal.days, personal.hours].entries()) for (const { day, at, project, provider, model, counters } of rows) {
      const dimensions = [kind, day, at, project, provider, model];
      dailyRow.run(...dimensions, JSON.stringify(counters));
      pending.push([JSON.stringify(dimensions), counters]);
    }
    const insert = original.prepare('INSERT INTO pending (buckets) VALUES (?)');
    insert.run(JSON.stringify(pending));
    insert.run(JSON.stringify(pending));
  } finally { daily.close(); original.close(); }
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC' });
  try {
    assert.equal(db.importHistory(guid, oldFile, 'linux', dailyFile), true);
    assert.equal(db.importHistory(guid, oldFile, 'linux', dailyFile), true);
    assert.equal(db.view(guid).buckets(0)[0].counters[0], 2);
    assert.equal(db.view(guid).buckets(1)[0].counters[0], 2);
    assert.ok(schema(oldFile).some(row => row.name === 'pending'));
    assert.ok(schema(dailyFile).some(row => row.name === 'buckets'));
  } finally { db.close(); }
});

test('the temporary collector reads remote log deltas and skips unchanged sources', async t => {
  const root = await directory(t);
  const codex = path.join(root, 'codex');
  const session = path.join(codex, 'sessions', 'rollout-fixture.jsonl');
  await mkdir(path.dirname(session), { recursive: true });
  await writeFile(session, [
    { type: 'session_meta', payload: { id: 'remote-fixture', cwd: '/project' } },
    { type: 'event_msg', timestamp: new Date(now).toISOString(), payload: {
      type: 'token_count', info: { total_token_usage: { input_tokens: 42, cached_input_tokens: 12, output_tokens: 220 } }
    } }
  ].map(JSON.stringify).join('\n') + '\n');
  const collector = await openRemoteCollector({}, { launch: launchFixture(root, { CODEX_HOME: codex, USERPROFILE: root, HOME: root }) });
  try {
    const identity = await collector.request('identify');
    assert.equal(identity.hasHistory, false);
    await collector.request('seed', { entries: [] });
    const first = [], second = [], third = [];
    const params = { cutoff: now - 3600_000 };
    await collector.request('scan', params, event => first.push(...event.records ?? []));
    await collector.request('scan', params, event => second.push(...event.records ?? []));
    assert.equal(first.length, 1);
    assert.equal(first[0].outputTokens, 220);
    assert.equal(second.length, 0);
    await appendFile(session, JSON.stringify({ type: 'event_msg', timestamp: new Date(now + 10).toISOString(), payload: {
      type: 'token_count', info: { total_token_usage: { input_tokens: 86, cached_input_tokens: 12, output_tokens: 450 } }
    } }) + '\n');
    await collector.request('scan', params, event => third.push(...event.records ?? []));
    assert.equal(third.length, 1);
    assert.equal(third[0].outputTokens, 230);
  } finally { await collector.close(); }
});

test('plugin migrates both devices, auto-creates and batches remote replica, resumes and recreates after deletion, and uploads both original identities', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remote = path.join(root, 'remote');
  const a = seed(local, request(150)), b = seed(remote, request(350));
  const archived = seed(path.join(root, 'offline'), { ...request(720), id: 'archived-request' });
  const archivedDirectory = path.join(local, 'remote_device', archived.guid);
  await mkdir(archivedDirectory, { recursive: true });
  await writeFile(path.join(archivedDirectory, 'personal.json'), JSON.stringify(archived.personal));
  await writeFile(path.join(archivedDirectory, 'leaderboard.json'), JSON.stringify({ 47: archived.leaderboard }));
  const store = new Map(), packets = [], errors = [], syncLog = [], configCalls = [];
  const selected = { id: 'ssh:fixture', name: 'fixture', aliases: ['runtime:fixture'], destination: { host: 'fixture', port: 22, username: 'test' } };
  const orca = {
    storage: { get: async key => store.get(key), set: async (key, value) => store.set(key, value) },
    // Leave replicaHosts empty to verify connected SSH hosts sync when Remote DB sync is enabled.
    settings: { get: async () => '' },
    log: message => errors.push(message)
  };
  let interruptBatch = false, interruptedOnce = false;
  const plugin = await createPluginCollection(orca, {
    root: local, initialZone: 'UTC', endpoint: 'https://example.invalid', releaseVersion: '1.6.9',
    lookup: async () => [selected], scanEvery: 35, replicaEvery: 70, replicaBatchSize: 2,
    parser: { async *readSince() {} },
    openRemote: route => openRemoteCollector(route, { launch: launchFixture(remote, { USERPROFILE: remote, HOME: remote }) }),
    copy: async (_route, direction, from, to) => {
      if (direction === 'get') return copyFile(to, from);
      throw new Error('Unexpected SFTP upload');
    },
    replicaSend: async (collector, method, data) => {
      syncLog.push({ method, mode: data?.mode, table: data?.table, delta: Boolean(data?.delta), reset: data?.reset });
      if (interruptBatch && method === 'replicaBatch' && !interruptedOnce) {
        interruptedOnce = true;
        throw new Error('Simulated disconnect');
      }
      return collector.request(method, data);
    },
    fetcher: async (url, options) => {
      if (url.endsWith('/config')) {
        configCalls.push(url);
        return Response.json({ speedSampleWindowMs: 90_000_000 });
      }
      const packet = validatePacket(options.body, 47, Date.now(), 1_000_000);
      assert.ok(packet);
      packets.push(packet);
      return Response.json({ ok: true });
    }
  });
  try {
    assert.equal(plugin.replicaSyncEnabled(), false);
    plugin.start();
    // Remote token data is still collected into the local database even while remote DB sync is off.
    await waitFor(() => plugin.summary().progress.done === 3);
    await delay(160);
    assert.equal(await replicaRevision(pluginDatabasePath(remote)), null,
      'remote database must not be created while Remote DB sync is off');
    assert.equal(syncLog.length, 0);
    assert.equal(configCalls.length, 0, 'signed-out plugin must not fetch leaderboard /config');

    // Turning on Remote DB sync creates the remote replica and syncs in batches.
    assert.deepEqual(await plugin.setReplicaSyncEnabled(true), { enabled: true, saved: true });
    await waitFor(async () => {
      const localRev = (await replicaRevision(pluginDatabasePath(local)))?.revision;
      const remoteRev = (await replicaRevision(pluginDatabasePath(remote), true))?.revision;
      return localRev > 0 && remoteRev === localRev;
    });
    const saved = await replicaRevision(pluginDatabasePath(remote), true);
    assert.ok(saved.revision > 0);
    assert.ok(syncLog.filter(entry => entry.method === 'replicaBatch' && !entry.delta).length > 6,
      'initial creation should transfer rows across multiple batches');

    // Delta sync after timezone change (keeps existing replica and syncs incrementally).
    interruptBatch = true;
    assert.equal(plugin.setTimeZone('Asia/Shanghai').ok, true);
    await waitFor(() => errors.some(message => message.includes('Simulated disconnect')));
    assert.deepEqual(await replicaRevision(pluginDatabasePath(remote), true), saved);
    interruptBatch = false;
    await waitFor(async () => (await replicaRevision(pluginDatabasePath(remote)))?.revision > saved.revision);
    assert.ok(syncLog.some(entry => entry.method === 'replicaBegin' && entry.mode === 'delta'));

    // Deleting the remote database triggers automatic re-creation and chunked resume even without new local writes.
    const currentRevision = (await replicaRevision(pluginDatabasePath(remote))).revision;
    for (const suffix of ['', '-wal', '-shm']) await unlink(pluginDatabasePath(remote) + suffix).catch(() => {});
    interruptedOnce = false;
    interruptBatch = true;
    await waitFor(() => interruptedOnce);
    interruptBatch = false;
    await waitFor(async () => (await replicaRevision(pluginDatabasePath(remote), true))?.revision === currentRevision);
    assert.ok(syncLog.some(entry => entry.method === 'replicaBegin' && entry.mode === 'create' && entry.reset === false),
      'recreating after an interrupted batch should resume from the saved cursor');

    plugin.setTimeZone('UTC');
    plugin.setCredential({ accountId: 47, token: randomBytes(32).toString('base64url') });
    await waitFor(() => packets.some(packet => packet.deviceGuid === a.guid) && packets.some(packet => packet.deviceGuid === b.guid));
    assert.ok(configCalls.length >= 1, 'signing in should fetch leaderboard /config');
    assert.deepEqual(packets.find(packet => packet.deviceGuid === b.guid).samples, b.leaderboard.samples);
    const archivedPacket = await waitFor(() => packets.find(packet => packet.deviceGuid === archived.guid));
    assert.deepEqual(archivedPacket.samples, archived.leaderboard.samples);
    const { session } = await plugin.read({ executionHostId: 'runtime:fixture', worktreeId: 'fixture', worktreePath: '/project',
      sessions: [{ provider: 'codex', sessionId: 'session' }] });
    assert.equal(session.records[0].freshInputTokens, 350);

    // Verify all tables in the remote replica match the local primary database after chunked create + delta sync.
    await waitFor(async () => {
      const localRev = (await replicaRevision(pluginDatabasePath(local)))?.revision;
      const remoteRev = (await replicaRevision(pluginDatabasePath(remote), true))?.revision;
      return localRev && remoteRev === localRev;
    });
    const dumpTables = filename => {
      const conn = openReadonlyDatabase(filename);
      try {
        return {
          scan_progress: conn.prepare('SELECT * FROM scan_progress ORDER BY source').all(),
          buckets: conn.prepare('SELECT * FROM buckets ORDER BY kind, day, at, project, provider, model').all(),
          seen: conn.prepare('SELECT * FROM seen ORDER BY id').all(),
          details: conn.prepare('SELECT * FROM details ORDER BY id').all(),
          detail_channels: conn.prepare('SELECT * FROM detail_channels ORDER BY id').all()
        };
      } finally { conn.close(); }
    };
    assert.deepEqual(dumpTables(pluginDatabasePath(remote)), dumpTables(pluginDatabasePath(local)));

    // Turning Remote DB sync back off stops syncing even if the remote database is removed.
    assert.deepEqual(await plugin.setReplicaSyncEnabled(false), { enabled: false, saved: true });
    for (const suffix of ['', '-wal', '-shm']) await unlink(pluginDatabasePath(remote) + suffix).catch(() => {});
    const before = syncLog.length;
    await delay(160);
    assert.equal(await replicaRevision(pluginDatabasePath(remote)), null);
    assert.equal(syncLog.length, before);
  } finally { await plugin.close(); }
});

test('adopts local primaryId after plugin ID migration while refusing a remote replica owned by another machine', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), foreign = path.join(root, 'foreign');
  const firstStore = new Map();
  const makeOrca = store => ({
    storage: { get: async key => store.get(key), set: async (key, value) => store.set(key, value) },
    settings: { get: async () => '' },
    log: () => {}
  });
  const first = await createPluginCollection(makeOrca(firstStore), {
    root: local, initialZone: 'UTC', endpoint: 'https://example.invalid', lookup: async () => [], scanEvery: 0, replicaEvery: 0
  });
  await first.close();
  const savedPrimary = firstStore.get('tps:database-primary');
  assert.ok(savedPrimary);

  // Fresh storage (as when switching plugin ID back to tps-stats) adopts this machine's own primaryId.
  const migratedStore = new Map();
  const second = await createPluginCollection(makeOrca(migratedStore), {
    root: local, initialZone: 'UTC', endpoint: 'https://example.invalid', lookup: async () => [], scanEvery: 0, replicaEvery: 0
  });
  await second.close();
  assert.equal(migratedStore.get('tps:database-primary'), savedPrimary);

  // A database copied from another machine (different deviceGuid) must not be adopted.
  await mkdir(path.dirname(pluginDatabasePath(foreign)), { recursive: true });
  await copyFile(pluginDatabasePath(local), pluginDatabasePath(foreign));
  await writeFile(path.join(foreign, 'device-guid'), randomUUID());
  await assert.rejects(() => createPluginCollection(makeOrca(new Map()), {
    root: foreign, initialZone: 'UTC', endpoint: 'https://example.invalid', lookup: async () => [], scanEvery: 0, replicaEvery: 0
  }), /another plugin/);
});

test('staged full rebuild preserves the existing readable replica across an interrupted transfer', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remote = path.join(root, 'remote');
  const owner = randomUUID();
  const db = openPluginDatabase(local, { owner, timeZone: 'UTC' });
  let collector, sync;
  try {
    db.register(db.deviceGuid, 'linux');
    const view = db.view(db.deviceGuid);
    view.commitSource('s1', 'v1', Array.from({ length: 5 }, (_, i) => ({ ...request(100 + i), id: 'req-' + i })), now);

    collector = await openRemoteCollector({}, { launch: launchFixture(remote, { USERPROFILE: remote, HOME: remote }) });
    const { createReplicaSync } = await import('../src/sqlite-replica.mjs');
    let failStage = false, failedOnce = false, modes = [];
    sync = createReplicaSync({
      db, every: 0, batchSize: 2,
      targets: () => [{ id: 'r1', collector }],
      send: async (c, method, data) => {
        if (method === 'replicaBegin') modes.push(data.mode);
        if (failStage && method === 'replicaBatch' && !failedOnce) {
          failedOnce = true;
          throw new Error('Stage link lost');
        }
        return c.request(method, data);
      }
    });

    // Initial create
    sync.tick();
    await waitFor(() => replicaRevision(pluginDatabasePath(remote), true));
    const initial = await replicaRevision(pluginDatabasePath(remote), true);

    // Force full-sync requirement via importHistory so delta cannot bridge the gap.
    const extra = seed(path.join(root, 'extra'), { ...request(500), id: 'imported-1' });
    db.importHistory(extra.guid, legacyDatabasePath(path.join(root, 'extra')), 'linux');
    const targetRev = db.setting('revision');

    // Interrupt staged rebuild and verify previous replica stays intact and readable.
    failStage = true;
    sync.tick();
    await waitFor(() => failedOnce);
    await delay(80);
    assert.deepEqual(await replicaRevision(pluginDatabasePath(remote), true), initial);

    // Resume succeeds via stage mode and reaches latest revision.
    failStage = false;
    sync.tick();
    await waitFor(async () => (await replicaRevision(pluginDatabasePath(remote), true))?.revision === targetRev);
    assert.ok(modes.includes('stage'));
  } finally {
    await sync?.close();
    await collector?.close();
    db.close();
  }
});
