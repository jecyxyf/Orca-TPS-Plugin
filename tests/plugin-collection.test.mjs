import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openRemoteCollector } from '../src/collection-transport.mjs';
import {
  cleanupLegacyManager, createSchema, openPluginDatabase, PluginDatabaseReinitialized,
  pluginDatabasePath, readDeviceGuid, replicaDatabasePath
} from '../src/database.mjs';
import { makeLeaderboardPacket } from '../src/leaderboard_stats.mjs';
import { calendarFor, inStatisticsTimeZone, makePersonalPacket } from '../src/personal_stats.mjs';
import { createPluginCollection } from '../src/plugin-collection.mjs';
import { createRemoteOperations, replicaRevision } from '../src/remote-collector.mjs';
import { createReplicaSync } from '../src/sqlite-replica.mjs';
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

async function writeCodexLog(root, { sessionId = 'session', cwd = '/project', input = 350, output = 600, at = now } = {}) {
  const session = path.join(root, '.codex', 'sessions', '2026', '12', '08', `rollout-${sessionId}.jsonl`);
  await mkdir(path.dirname(session), { recursive: true });
  await writeFile(session, [
    { type: 'session_meta', payload: { id: sessionId, cwd } },
    { type: 'turn_context', payload: { model: 'fixture' } },
    { type: 'event_msg', timestamp: new Date(at).toISOString(), payload: {
      type: 'token_count', info: { last_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output } }
    } }
  ].map(JSON.stringify).join('\n') + '\n');
  return session;
}

async function seedLegacyManagerFiles(root) {
  await mkdir(path.join(root, 'bundles', 'old-bundle'), { recursive: true });
  await mkdir(path.join(root, 'bin'), { recursive: true });
  await mkdir(path.join(root, 'database'), { recursive: true });
  await writeFile(path.join(root, 'bundles', 'old-bundle', 'token_manager.mjs'), '// legacy');
  await writeFile(path.join(root, 'bin', 'token_manager.mjs'), '// legacy');
  await writeFile(path.join(root, 'release-bundle.json'), '{}');
  await writeFile(path.join(root, 'bundle-version'), 'legacy');
  await writeFile(path.join(root, 'socket-key'), 'k'.repeat(32));
  await writeFile(path.join(root, 'tokens-manager.sock'), '');
  await writeFile(path.join(root, '.bundle-install.sock'), '');
  await writeFile(path.join(root, 'database', 'tpslugin.db'), 'legacy-db-placeholder');
}

function launchFixture(root, extra = {}) {
  return (_route, _token, script) => spawn(process.execPath, ['--input-type=module', '-e', script], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, CODEX_HOME: path.join(root, '.codex'), ORCA_USER_DATA_PATH: path.join(root, '.config', 'orca'),
      ORCA_TPS_TOKENS_ROOT: root, ...extra }
  });
}

async function completedReplica(root, owner) {
  const filename = owner ? replicaDatabasePath(root, owner) : pluginDatabasePath(root);
  try { return await replicaRevision(filename, true); }
  catch (error) {
    // Creation can make the file visible before SQLite commits its schema.
    if (error.code === 'ERR_SQLITE_ERROR' && error.message === 'no such table: settings') return null;
    throw error;
  }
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

test('combined database isolates per-device counters, channel lookups, and rank packets', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local');
  const owner = randomUUID();
  const db = openPluginDatabase(local, { owner, timeZone: 'UTC' });
  try {
    const a = db.deviceGuid, b = randomUUID();
    db.register(a, 'linux');
    db.register(b, 'linux');
    for (const [guid, tokens] of [[a, 150], [b, 350]]) {
      const view = db.view(guid);
      view.commitSource('fixture', 'base', [request(tokens)], now);
      assert.equal(view.sourceStamp('fixture'), 'base');
      const personal = makePersonalPacket(view, now);
      const leaderboard = makeLeaderboardPacket(view, 47, now);
      assert.equal(personal.days[0].counters[1], tokens);
      assert.equal(leaderboard.hours[0][1], tokens + 600);
      view.commitSource('fixture', 'base', view.details(), now);
      assert.deepEqual(makeLeaderboardPacket(view, 47, now), leaderboard);
      assert.equal(view.channelDetails('/project', []).length, 1);
    }
    assert.throws(() => openPluginDatabase(local, { owner: randomUUID() }), /another plugin/);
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

  // Switching to a half-hour timezone re-buckets existing data so the device stays intact after 32-day detail pruning.
  const halfRoot = await directory(t);
  const halfDb = openPluginDatabase(halfRoot, { owner: randomUUID(), timeZone: 'UTC' });
  try {
    const guid = halfDb.deviceGuid;
    halfDb.register(guid, 'linux');
    const view = halfDb.view(guid);
    const startDay = Date.parse('2026-12-01T00:00:00Z');
    const recAt = Date.parse('2026-12-01T06:45:00Z');
    view.commitSource('s1', 'v1', [{ ...request(200, recAt), id: 'half-1', cwd: null, sessionId: null }], startDay + 86_400_000);
    assert.equal(halfDb.setTimeZone('Asia/Kolkata'), true);
    assert.equal(halfDb.view(guid).calendar.timeZone, calendarFor('Asia/Kolkata').timeZone);
    assert.equal(halfDb.view(guid).buckets(1)[0].at, Date.parse('2026-12-01T06:30:00Z'));
    // 45 days later, details are pruned while buckets remain valid in Asia/Kolkata.
    halfDb.finishScan(startDay + 45 * 86_400_000);
    assert.equal(halfDb.view(guid).details().length, 0);
    const projected = inStatisticsTimeZone(halfDb.view(guid), halfDb.calendar);
    assert.ok(projected);
    assert.equal(projected.buckets(1).length, 1);
  } finally { halfDb.close(); }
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
    assert.ok(identity.guid);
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

test('plugin removes legacy manager files while keeping old databases, collects local and remote logs, syncs replicas, and uploads both devices', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remote = path.join(root, 'remote');
  await mkdir(local, { recursive: true });
  await mkdir(remote, { recursive: true });
  const localGuid = readDeviceGuid(local);
  const remoteGuid = readDeviceGuid(remote);
  await seedLegacyManagerFiles(local);
  await seedLegacyManagerFiles(remote);
  await writeCodexLog(remote, { sessionId: 'session', cwd: '/project', input: 350, output: 600, at: now });
  const localRecord = { ...request(150), id: 'local-request' };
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
    parser: {
      async *readSince(_cutoff, { needsRead }) {
        const unit = { key: 'local-fixture', stamp: 'v1', records: [localRecord] };
        if (needsRead(unit)) yield unit;
      }
    },
    openRemote: route => openRemoteCollector(route, { launch: launchFixture(remote, { USERPROFILE: remote, HOME: remote }) }),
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
    // Local legacy manager files are removed on startup while old database directories stay intact.
    for (const name of ['bundles', 'bin', 'release-bundle.json', 'bundle-version', 'socket-key', 'tokens-manager.sock', '.bundle-install.sock']) {
      assert.equal(existsSync(path.join(local, name)), false, `local legacy manager artifact ${name} must be deleted`);
    }
    assert.equal(existsSync(path.join(local, 'database', 'tpslugin.db')), true, 'old database directory must be left untouched');

    assert.equal(plugin.replicaSyncEnabled(), false);
    plugin.start();
    // While SSH data sync is off, local logs are scanned with zero SSH connections or remote touches.
    await waitFor(() => plugin.summary().progress.done === 1);
    const primaryOwner = store.get('tps:database-primary');
    const remoteReplica = replicaDatabasePath(remote, primaryOwner);
    await delay(160);
    assert.equal(existsSync(path.join(remote, 'bin')), true,
      'SSH hosts must not be contacted while SSH data sync is off');
    assert.equal(await replicaRevision(remoteReplica), null,
      'remote database must not be created while SSH data sync is off');
    assert.equal(syncLog.length, 0);
    assert.equal(configCalls.length, 0, 'signed-out plugin must not fetch leaderboard /config');

    // Turning on SSH data sync enables SSH collection (cleaning remote legacy manager) and chunked replica sync.
    assert.deepEqual(await plugin.setReplicaSyncEnabled(true), { enabled: true, saved: true });
    await waitFor(() => plugin.summary().progress.done === 2);
    for (const name of ['bundles', 'bin', 'release-bundle.json', 'bundle-version', 'socket-key', 'tokens-manager.sock', '.bundle-install.sock']) {
      assert.equal(existsSync(path.join(remote, name)), false, `remote legacy manager artifact ${name} must be deleted`);
    }
    assert.equal(existsSync(path.join(remote, 'database', 'tpslugin.db')), true, 'remote old database directory must be left untouched');
    await waitFor(async () => {
      const localRev = (await replicaRevision(pluginDatabasePath(local)))?.revision;
      const remoteRev = (await completedReplica(remote, primaryOwner))?.revision;
      return localRev > 0 && remoteRev === localRev;
    });
    const saved = await replicaRevision(remoteReplica, true);
    assert.ok(saved.revision > 0);
    assert.equal(existsSync(pluginDatabasePath(remote)), false, 'remote replica must not occupy the remote primary DB path');
    assert.ok(syncLog.filter(entry => entry.method === 'replicaBatch' && !entry.delta).length > 6,
      'initial creation should transfer rows across multiple batches');

    // Delta sync after timezone change (keeps existing replica and syncs incrementally).
    interruptBatch = true;
    assert.equal(plugin.setTimeZone('Asia/Shanghai').ok, true);
    await waitFor(() => errors.some(message => message.includes('Simulated disconnect')));
    assert.deepEqual(await replicaRevision(remoteReplica, true), saved);
    interruptBatch = false;
    await waitFor(async () => (await replicaRevision(remoteReplica))?.revision > saved.revision);
    assert.ok(syncLog.some(entry => entry.method === 'replicaBegin' && entry.mode === 'delta'));

    // Deleting the remote replica triggers automatic re-creation and chunked resume even without new local writes.
    const currentRevision = (await replicaRevision(remoteReplica)).revision;
    interruptedOnce = false;
    interruptBatch = true;
    await waitFor(async () => {
      for (const suffix of ['', '-wal', '-shm']) await unlink(remoteReplica + suffix).catch(() => {});
      return !existsSync(remoteReplica) || interruptedOnce;
    });
    await waitFor(() => interruptedOnce);
    interruptBatch = false;
    await waitFor(async () => (await completedReplica(remote, primaryOwner))?.revision === currentRevision);
    assert.ok(syncLog.some(entry => entry.method === 'replicaBegin' && entry.mode === 'create' && entry.reset === false),
      'recreating after an interrupted batch should resume from the saved cursor when primary revision is unchanged');

    plugin.setTimeZone('UTC');
    plugin.setCredential({ accountId: 47, token: randomBytes(32).toString('base64url') });
    await waitFor(() => packets.some(packet => packet.deviceGuid === localGuid) && packets.some(packet => packet.deviceGuid === remoteGuid));
    assert.ok(configCalls.length >= 1, 'signing in should fetch leaderboard /config');
    const { session } = await plugin.read({ executionHostId: 'runtime:fixture', worktreeId: 'fixture', worktreePath: '/project',
      sessions: [{ provider: 'codex', sessionId: 'session' }] });
    assert.equal(session.records[0].freshInputTokens, 350);

    // Verify all tables in the remote replica match the local primary database after chunked create + delta sync.
    await waitFor(async () => {
      const localRev = (await replicaRevision(pluginDatabasePath(local)))?.revision;
      const remoteRev = (await replicaRevision(remoteReplica, true))?.revision;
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
    assert.deepEqual(dumpTables(remoteReplica), dumpTables(pluginDatabasePath(local)));

    // Turning Remote DB sync back off stops syncing even if the remote database is removed.
    assert.deepEqual(await plugin.setReplicaSyncEnabled(false), { enabled: false, saved: true });
    await waitFor(async () => {
      for (const suffix of ['', '-wal', '-shm']) await unlink(remoteReplica + suffix).catch(() => {});
      return !existsSync(remoteReplica);
    });
    const before = syncLog.length;
    await delay(160);
    assert.equal(await replicaRevision(remoteReplica), null);
    assert.equal(syncLog.length, before);
  } finally { await plugin.close(); }
});

test('GitHub sign-in filters leaderboard uploads without changing local personal statistics', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local');
  const at = now - 24 * 60 * 60 * 1000;
  const otherGuid = randomUUID();
  const owner = randomUUID();
  const db = openPluginDatabase(local, { owner, timeZone: 'UTC', now: () => now });
  const ownGuid = db.deviceGuid;
  try {
    db.register(ownGuid, 'linux');
    db.view(ownGuid).commitSource('own', 'v1', [request(150, at)], now);
    db.saveSetting('published:' + ownGuid, now, undefined, { sync: true });
    db.register(otherGuid, 'linux');
    db.view(otherGuid).commitSource('other', 'v1', [request(350, at)], now);
    db.saveSetting('published:' + otherGuid, now, undefined, { sync: true });
    db.saveSetting('account:' + otherGuid, 71);
  } finally { db.close(); }

  const store = new Map(), uploads = [];
  const plugin = await createPluginCollection({
    storage: { get: async key => store.get(key), set: async (key, value) => store.set(key, value) }
  }, {
    root: local, initialZone: 'UTC', clock: () => now, endpoint: 'https://example.invalid',
    lookup: async () => [], scanEvery: 0, replicaEvery: 0,
    parser: { async *readSince() {} },
    fetcher: async (url, options) => {
      if (url.endsWith('/packets')) uploads.push(JSON.parse(options.body));
      return Response.json({ ok: true });
    }
  });
  try {
    plugin.start();
    const signedOut = await waitFor(() => {
      const summary = plugin.summary();
      return summary?.windows && summary;
    });
    assert.equal(signedOut.windows.past365.requests, 2);
    assert.equal(signedOut.hourly.windows.past365.requests, 2);
    assert.equal(signedOut.daily[0].requests, 2);

    plugin.setCredential({ accountId: 47, token: randomBytes(32).toString('base64url') });
    await waitFor(() => plugin.lastUploaded());
    assert.deepEqual(plugin.summary(), signedOut);
    assert.deepEqual(uploads.map(({ accountId, deviceGuid }) => ({ accountId, deviceGuid })), [
      { accountId: 47, deviceGuid: ownGuid }
    ]);

    plugin.setCredential({ accountId: 47, token: null });
    assert.deepEqual(plugin.summary(), signedOut);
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

  // Fresh storage (such as after reinstalling the plugin or clearing storage) adopts this machine's own primaryId.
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

test('a write initializes the primary again if only its database file was removed', {
  skip: process.platform === 'win32' && 'Windows can prevent unlinking an open SQLite file'
}, async t => {
  const root = await directory(t);
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'Asia/Shanghai' });
  try {
    const { deviceGuid } = db;
    db.register(deviceGuid, process.platform);
    db.saveSetting('previous', true);
    const before = db.setting('revision');

    await unlink(pluginDatabasePath(root));
    db.saveSetting('after', true);

    assert.equal(db.deviceGuid, deviceGuid);
    assert.equal(db.calendar.timeZone, 'Asia/Shanghai');
    assert.ok(db.setting('revision') > before);
    assert.equal(db.setting('previous'), undefined);
    assert.equal(db.setting('after'), true);
    assert.deepEqual(db.devices(), []);
  } finally { db.close(); }
});

test('moving the primary during a scan rebuilds local data and refreshes an enabled remote replica', {
  skip: process.platform === 'win32' && 'Windows can prevent moving an open SQLite file'
}, async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remote = path.join(root, 'remote'), moved = path.join(root, 'moved');
  await writeCodexLog(remote, { sessionId: 'remote-move', cwd: '/project', input: 350, output: 600, at: now });
  const before = { ...request(150), id: 'before-move' };
  const after = { ...request(250), id: 'after-move' };
  const scanPaused = Promise.withResolvers(), resumeScan = Promise.withResolvers();
  let source = { key: 'fixture', stamp: 'before', records: [before] };
  const store = new Map([['tps:replica-sync-enabled', true]]);
  const route = { id: 'ssh:fixture', name: 'fixture', aliases: [], destination: { host: 'fixture', port: 22, username: 'test' } };
  const plugin = await createPluginCollection({
    storage: { get: async key => store.get(key), set: async (key, value) => store.set(key, value) }
  }, {
    root: local, initialZone: 'Asia/Shanghai', lookup: async () => [route], scanEvery: 35, replicaEvery: 70,
    openRemote: target => openRemoteCollector(target, { launch: launchFixture(remote, { USERPROFILE: remote, HOME: remote }) }),
    parser: {
      async *readSince(_cutoff, { needsRead }) {
        const unit = source;
        if (!needsRead(unit)) return;
        if (unit.stamp === 'after') {
          scanPaused.resolve();
          await resumeScan.promise;
        }
        yield unit;
      }
    }
  });
  function state(location, owner) {
    const filename = owner ? replicaDatabasePath(location, owner) : pluginDatabasePath(location);
    if (!existsSync(filename)) return;
    const db = openReadonlyDatabase(filename);
    try {
      const keys = db.prepare('SELECT value FROM settings WHERE key = ?');
      return {
        deviceGuid: JSON.parse(keys.get('deviceGuid')?.value ?? 'null'),
        timeZone: JSON.parse(keys.get('timeZone')?.value ?? 'null'),
        revision: JSON.parse(keys.get('revision')?.value ?? 'null'),
        requests: db.prepare('SELECT record FROM details').all().map(row => JSON.parse(row.record).id).sort()
      };
    } finally { db.close(); }
  }
  try {
    const primaryOwner = store.get('tps:database-primary');
    plugin.start();
    await waitFor(() => state(local)?.requests.length === 1);
    assert.equal(state(remote, primaryOwner), undefined);
    await plugin.setReplicaSyncEnabled(true);
    const initial = await waitFor(() => {
      if (plugin.summary().progress?.done !== 2) return null;
      const current = state(local);
      return current?.requests.length === 2 && current;
    });
    assert.ok(initial.requests.includes(before.id));
    await waitFor(async () => (await completedReplica(remote, primaryOwner))?.revision === initial.revision);

    source = { key: 'fixture', stamp: 'after', records: [before, after] };
    await waitFor(() => Promise.race([scanPaused.promise.then(() => true), delay(20, false)]));
    await rename(local, moved);
    resumeScan.resolve();

    const rebuilt = await waitFor(() => {
      const current = state(local);
      return current?.requests.length === 3 && current;
    });
    assert.ok(rebuilt.requests.includes(before.id) && rebuilt.requests.includes(after.id));
    assert.deepEqual(state(moved), initial);
    assert.equal(rebuilt.deviceGuid, initial.deviceGuid);
    assert.equal(rebuilt.timeZone, initial.timeZone);
    assert.ok(rebuilt.revision > initial.revision);
    await waitFor(async () => (await completedReplica(remote, primaryOwner))?.revision === rebuilt.revision);
    assert.deepEqual(state(remote, primaryOwner), rebuilt);
  } finally {
    resumeScan.resolve();
    await plugin.close();
  }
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
    let failStage = false, failedOnce = false, errorCount = 0, modes = [], stageErrors = [];
    sync = createReplicaSync({
      db, every: 0, batchSize: 100,
      targets: () => [{ id: 'r1', collector }],
      onError: (_, error) => {
        errorCount += 1;
        if (!failStage) stageErrors.push(error?.message ?? String(error));
      },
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
    await waitFor(() => {
      sync.tick();
      return completedReplica(remote, owner);
    });
    const remoteFile = replicaDatabasePath(remote, owner);
    const initial = await replicaRevision(remoteFile, true);

    // Exceed MAX_CHANGE_ROWS in one commit so deltaBase resets and forces a staged full rebuild.
    view.commitSource('bulk', 'v2', Array.from({ length: 700 }, (_, i) => ({ ...request(200 + i), id: 'bulk-' + i })), now);
    const targetRev = db.setting('revision');
    assert.equal(db.changesSince(initial.revision), null);

    // Interrupt staged rebuild and verify previous replica stays intact and readable.
    failStage = true;
    await waitFor(() => {
      sync.tick();
      return failedOnce && errorCount >= 1;
    });
    assert.deepEqual(await replicaRevision(remoteFile, true), initial);

    // Resume succeeds via stage mode and reaches latest revision.
    failStage = false;
    await waitFor(async () => {
      sync.tick();
      assert.deepEqual(stageErrors, []);
      return (await replicaRevision(remoteFile, true))?.revision === targetRev;
    });
    assert.ok(modes.includes('stage'));
  } finally {
    await sync?.close();
    await collector?.close();
    db.close();
  }
});

test('recreating the primary database across restarts triggers a staged rebuild instead of applying deltas onto the old generation', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remote = path.join(root, 'remote');
  const owner = randomUUID();
  const { createReplicaSync } = await import('../src/sqlite-replica.mjs');
  const collector = await openRemoteCollector({}, { launch: launchFixture(remote, { USERPROFILE: remote, HOME: remote }) });
  let db, sync;
  try {
    // Initial primary commits 5 revisions and syncs them to remote.
    db = openPluginDatabase(local, { owner, timeZone: 'UTC' });
    const deviceGuid = db.deviceGuid;
    db.register(deviceGuid, 'linux');
    for (let i = 1; i <= 5; i++) {
      db.view(deviceGuid).commitSource('old-' + i, 'v' + i, [{ ...request(100 + i), id: 'old-' + i }], now);
    }
    const oldRev = db.setting('revision');
    const oldGen = db.setting('generation');
    sync = createReplicaSync({ db, every: 0, targets: () => [{ id: 'r1', collector }] });
    sync.tick();
    await waitFor(async () => (await completedReplica(remote, owner))?.revision === oldRev);
    assert.equal((await completedReplica(remote, owner)).generation, oldGen);
    await sync.close();
    sync = undefined;
    db.close();
    db = undefined;

    // Remove the local primary while stopped, then start a new primary with the same owner but lower revision.
    for (const suffix of ['', '-wal', '-shm']) {
      await rm(pluginDatabasePath(local) + suffix, { force: true });
    }
    db = openPluginDatabase(local, { owner, timeZone: 'UTC' });
    db.register(deviceGuid, 'linux');
    db.view(deviceGuid).commitSource('new-1', 'n1', [{ ...request(500), id: 'new-1' }], now);
    const newRev = db.setting('revision');
    const newGen = db.setting('generation');
    assert.ok(newRev < oldRev);
    assert.notEqual(newGen, oldGen);

    const modes = [], rebuildErrors = [];
    sync = createReplicaSync({
      db, every: 0, targets: () => [{ id: 'r1', collector }],
      onError: (_, error) => rebuildErrors.push(error?.message ?? String(error)),
      send: async (c, method, data) => {
        if (method === 'replicaBegin') modes.push(data.mode);
        return c.request(method, data);
      }
    });
    await waitFor(async () => {
      sync.tick();
      assert.deepEqual(rebuildErrors, []);
      const state = await completedReplica(remote, owner);
      return state?.generation === newGen && state?.revision === newRev;
    });
    assert.deepEqual(modes, ['stage']);

    // Verify remote contains ONLY the new primary's records and zero leftover rows from the deleted DB.
    const rdb = openReadonlyDatabase(replicaDatabasePath(remote, owner));
    try {
      const ids = rdb.prepare('SELECT record FROM details').all().map(row => JSON.parse(row.record).id);
      assert.deepEqual(ids, ['new-1']);
    } finally { rdb.close(); }
  } finally {
    await sync?.close();
    await collector.close();
    db?.close();
  }
});

test('resuming an interrupted create rebuilds cleanly if the remote file vanished or the primary advanced', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remoteA = path.join(root, 'remoteA'), remoteB = path.join(root, 'remoteB');
  const owner = randomUUID();
  const db = openPluginDatabase(local, { owner, timeZone: 'UTC', now: () => now });
  const opsA = createRemoteOperations(remoteA), opsB = createRemoteOperations(remoteB);
  const collectorA = { request: (method, data) => opsA.execute({ method, data }) };
  const collectorB = { request: (method, data) => opsB.execute({ method, data }) };
  try {
    db.register(db.deviceGuid, 'linux');
    const view = db.view(db.deviceGuid);
    view.commitSource('s1', 'v1', [{ ...request(100), id: 'r1' }], now);

    // Case A: interrupt create before details, delete remote file right after replicaStatus, verify full rebuild.
    let dropDetails = true;
    const s1 = createReplicaSync({
      db, every: 0, batchSize: 10, targets: () => [{ id: 'a', collector: collectorA }],
      send: async (c, method, data) => {
        if (dropDetails && method === 'replicaBatch' && data.table === 'details') {
          dropDetails = false;
          throw new Error('drop');
        }
        return c.request(method, data);
      }
    });
    s1.tick();
    await waitFor(() => !dropDetails);
    await delay(40);
    await s1.close();

    const remoteFileA = replicaDatabasePath(remoteA, owner);
    let unlinkedOnce = false, finishedA = false;
    const s2 = createReplicaSync({
      db, every: 0, batchSize: 10, targets: () => [{ id: 'a', collector: collectorA }],
      send: async (c, method, data) => {
        const result = await c.request(method, data);
        if (method === 'replicaStatus' && !unlinkedOnce) {
          unlinkedOnce = true;
          for (const suffix of ['', '-wal', '-shm']) await unlink(remoteFileA + suffix).catch(() => {});
        }
        if (method === 'replicaEnd' && !data?.abort) finishedA = true;
        return result;
      }
    });
    s2.tick();
    await waitFor(() => finishedA);
    await s2.close();
    assert.equal((await completedReplica(remoteA, owner))?.revision, db.setting('revision'));
    const rdbA = openReadonlyDatabase(remoteFileA);
    try {
      assert.equal(rdbA.prepare('SELECT count(*) AS n FROM buckets').get().n, 2);
      assert.equal(rdbA.prepare('SELECT count(*) AS n FROM seen').get().n, 1);
      assert.equal(rdbA.prepare('SELECT count(*) AS n FROM details').get().n, 1);
      assert.ok(rdbA.prepare("SELECT value FROM settings WHERE key = 'sources'").get());
    } finally { rdbA.close(); }

    // Case B: interrupt create before details, commit r2 on primary while changeLog still holds r2 ->
    // resumes without resetting and applies the delta atomically inside the create session before replicaEnd.
    let dropB = true;
    const s3 = createReplicaSync({
      db, every: 0, batchSize: 10, targets: () => [{ id: 'b', collector: collectorB }],
      send: async (c, method, data) => {
        if (dropB && method === 'replicaBatch' && data.table === 'details') {
          dropB = false;
          throw new Error('drop');
        }
        return c.request(method, data);
      }
    });
    s3.tick();
    await waitFor(() => !dropB);
    await delay(40);
    await s3.close();

    view.commitSource('s2', 'v2', [{ ...request(200), id: 'r2' }], now + 1000);
    const beginCalls = [];
    let sawInSessionDelta = false, finishedB = false;
    const s4 = createReplicaSync({
      db, every: 0, batchSize: 10, targets: () => [{ id: 'b', collector: collectorB }],
      send: async (c, method, data) => {
        if (method === 'replicaBegin') beginCalls.push({ mode: data.mode, reset: data.reset });
        if (method === 'replicaBatch' && data.delta) sawInSessionDelta = true;
        const result = await c.request(method, data);
        if (method === 'replicaEnd' && !data?.abort) finishedB = true;
        return result;
      }
    });
    s4.tick();
    await waitFor(() => finishedB);
    await s4.close();
    assert.equal((await completedReplica(remoteB, owner))?.revision, db.setting('revision'));
    assert.deepEqual(beginCalls, [{ mode: 'create', reset: false }]);
    assert.equal(sawInSessionDelta, true);
    const rdbB = openReadonlyDatabase(replicaDatabasePath(remoteB, owner));
    try {
      assert.equal(JSON.parse(rdbB.prepare('SELECT counters FROM buckets WHERE kind=0').get().counters)[0], 2);
      assert.equal(rdbB.prepare('SELECT count(*) AS n FROM details').get().n, 2);
    } finally { rdbB.close(); }
  } finally {
    await opsA.close();
    await opsB.close();
    db.close();
  }
});

test('remote statusCache tracks WAL updates and first device publish bumps revision for replica sync', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remote = path.join(root, 'remote');
  const owner = randomUUID();
  const db = openPluginDatabase(local, { owner, timeZone: 'UTC', now: () => now });
  const ops = createRemoteOperations(remote);
  const collector = { request: (method, data) => ops.execute({ method, data }) };
  let reader, sync;
  try {
    db.register(db.deviceGuid, 'linux');
    const revAfterRegister = db.setting('revision');
    // First published timestamp with sync: true bumps revision even when the device has 0 records.
    db.saveSetting('published:' + db.deviceGuid, now, undefined, { sync: true });
    assert.equal(db.setting('revision'), revAfterRegister + 1);

    sync = createReplicaSync({ db, every: 0, targets: () => [{ id: 'r', collector }] });
    sync.tick();
    await waitFor(async () => (await completedReplica(remote, owner))?.revision === revAfterRegister + 1);
    const remoteFile = replicaDatabasePath(remote, owner);

    // Populate statusCache, then hold a reader open so an external WAL write leaves main DB mtime/size unchanged.
    const before = await ops.execute({ method: 'replicaStatus', data: { owner } });
    assert.equal(before.revision, revAfterRegister + 1);
    reader = openReadonlyDatabase(remoteFile, 5000);
    reader.exec('BEGIN');
    reader.prepare('SELECT value FROM settings LIMIT 1').get();
    const writer = new DatabaseSync(remoteFile);
    try {
      writer.exec('PRAGMA journal_mode=WAL;');
      writer.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run('revision', JSON.stringify(before.revision + 5));
    } finally { writer.close(); }

    const after = await ops.execute({ method: 'replicaStatus', data: { owner } });
    assert.equal(after.revision, before.revision + 5);
  } finally {
    reader?.close();
    await sync?.close();
    await ops.close();
    db.close();
  }
});

test('full replica sync reads a point-in-time snapshot that excludes concurrent writes until delta catch-up', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remote = path.join(root, 'remote');
  const owner = randomUUID();
  const db = openPluginDatabase(local, { owner, timeZone: 'UTC' });
  const collector = await openRemoteCollector({}, { launch: launchFixture(remote, { USERPROFILE: remote, HOME: remote }) });
  let sync;
  try {
    db.register(db.deviceGuid, 'linux');
    const view = db.view(db.deviceGuid);
    view.commitSource('s1', 'v1', [{ ...request(100), id: 'before-snapshot' }], now);

    let injectedConcurrent = false;
    const seenInCreateDetails = [];
    sync = createReplicaSync({
      db, every: 0, batchSize: 1,
      targets: () => [{ id: 'r1', collector }],
      send: async (c, method, data) => {
        // Inject a brand new write mid-way through full sync before details/detail_channels are read.
        if (method === 'replicaBatch' && data.table === 'settings' && !injectedConcurrent) {
          injectedConcurrent = true;
          view.commitSource('s2', 'v2', [{ ...request(200), id: 'during-snapshot' }], now);
        }
        if (method === 'replicaBatch' && data.table === 'details') {
          const { zstdDecompressSync } = await import('node:zlib');
          const rows = JSON.parse(zstdDecompressSync(Buffer.from(data.data, 'base64')).toString('utf8'));
          for (const row of rows) seenInCreateDetails.push(JSON.parse(row[3]).id);
        }
        return c.request(method, data);
      }
    });
    sync.tick();
    await waitFor(async () => (await completedReplica(remote, owner))?.revision === db.setting('revision'));
    assert.equal(injectedConcurrent, true);
    // The full-sync snapshot must only see records committed before the snapshot started.
    assert.deepEqual(seenInCreateDetails, ['before-snapshot']);

    // After delta catch-up finishes, the remote DB has both records cleanly.
    const rdb = openReadonlyDatabase(replicaDatabasePath(remote, owner));
    try {
      const ids = rdb.prepare('SELECT record FROM details').all().map(row => JSON.parse(row.record).id).sort();
      assert.deepEqual(ids, ['before-snapshot', 'during-snapshot']);
    } finally { rdb.close(); }
  } finally {
    await sync?.close();
    await collector.close();
    db.close();
  }
});

test('reinitializing the primary closes open sync snapshots and rejects stale-generation writes', {
  skip: process.platform === 'win32' && 'Windows can prevent unlinking an open SQLite file'
}, async t => {
  const root = await directory(t);
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC' });
  try {
    const staleGeneration = db.generation;
    const snapshot = db.openSyncSnapshot(staleGeneration);
    assert.equal(snapshot.closed, false);

    await unlink(pluginDatabasePath(root));
    assert.throws(() => db.register(db.deviceGuid, process.platform, undefined, staleGeneration), PluginDatabaseReinitialized);
    assert.equal(snapshot.closed, true);
    assert.throws(() => db.saveSetting('k', 1, staleGeneration), PluginDatabaseReinitialized);
    assert.throws(() => db.finishScan(now, staleGeneration), PluginDatabaseReinitialized);
  } finally {
    db.close();
  }
});

test('remote replica coexists with a remote primary DB, checks delta baseRevision, cleans stale stage dirs, and replaces divergent-ahead replicas', async t => {
  const root = await directory(t);
  const hostA = path.join(root, 'hostA'), hostB = path.join(root, 'hostB');
  const ownerA = randomUUID(), ownerB = randomUUID();
  const dbA = openPluginDatabase(hostA, { owner: ownerA, timeZone: 'UTC', now: () => now });
  const dbB = openPluginDatabase(hostB, { owner: ownerB, timeZone: 'UTC', now: () => now });
  const opsB = createRemoteOperations(hostB, { staleStageMs: 100 });
  const collectorB = { request: (method, data) => opsB.execute({ method, data }) };
  let sync;
  try {
    dbA.register(dbA.deviceGuid, 'linux');
    dbA.view(dbA.deviceGuid).commitSource('a1', 'v1', [{ ...request(100), id: 'a-1' }], now);
    dbB.register(dbB.deviceGuid, 'linux');
    dbB.view(dbB.deviceGuid).commitSource('b1', 'v1', [{ ...request(200), id: 'b-1' }], now);

    // Seed a stale stage directory on host B.
    const staleDir = path.join(hostB, 'sync', 'replicas', '.orca-tps-stale');
    await mkdir(staleDir, { recursive: true });
    await writeFile(path.join(staleDir, 'tpslugin.db'), 'stale');
    const oldTime = new Date(Date.now() - 10_000);
    await utimes(staleDir, oldTime, oldTime);

    sync = createReplicaSync({ db: dbA, every: 0, targets: () => [{ id: 'b', collector: collectorB }] });
    await waitFor(async () => {
      sync.tick();
      return (await completedReplica(hostB, ownerA))?.revision === dbA.setting('revision');
    });
    assert.equal(existsSync(staleDir), false, 'stale stage folder must be cleaned automatically');

    // Host B's own primary database is completely untouched and operational.
    assert.deepEqual(dbB.view(dbB.deviceGuid).details().map(r => r.id), ['b-1']);
    assert.equal(dbB.setting('primaryId'), ownerB);

    // Delta begin rejects mismatched baseRevision.
    await assert.rejects(() => opsB.execute({
      method: 'replicaBegin',
      data: { key: 'a'.repeat(24), owner: ownerA, dbGeneration: dbA.setting('generation'), mode: 'delta', baseRevision: 999 }
    }), /revision mismatch/);

    // If the remote replica is somehow ahead of the primary in the same generation, sync replaces it cleanly via stage.
    const replicaFile = replicaDatabasePath(hostB, ownerA);
    const w = new DatabaseSync(replicaFile);
    try {
      w.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run('revision', JSON.stringify(dbA.setting('revision') + 10));
    } finally { w.close(); }
    await waitFor(async () => {
      sync.tick();
      return (await completedReplica(hostB, ownerA))?.revision === dbA.setting('revision');
    });
  } finally {
    await sync?.close();
    await opsB.close();
    dbA.close();
    dbB.close();
  }
});

test('cleanupLegacyManager preserves unrelated bin folders without legacy markers and open snapshots pin changeLog', async t => {
  const root = await directory(t);
  const unrelated = path.join(root, 'unrelated');
  await mkdir(path.join(unrelated, 'bin'), { recursive: true });
  await mkdir(path.join(unrelated, 'bundles'), { recursive: true });
  await writeFile(path.join(unrelated, 'bin', 'my-tool'), '#!/bin/sh\n');
  await cleanupLegacyManager(unrelated);
  assert.equal(existsSync(path.join(unrelated, 'bin', 'my-tool')), true, 'must not delete unrelated bin without legacy markers');
  assert.equal(existsSync(path.join(unrelated, 'bundles')), true, 'must not delete unrelated bundles without legacy markers');

  // Holding an open snapshot pins changeLog past 256 revisions so tail deltas stay available.
  const dbRoot = path.join(root, 'pin');
  const db = openPluginDatabase(dbRoot, { owner: randomUUID(), timeZone: 'UTC', now: () => now });
  try {
    db.register(db.deviceGuid, 'linux');
    const snap = db.openSyncSnapshot(db.generation);
    try {
      for (let i = 0; i < 300; i++) db.saveSetting('k' + i, i, undefined, { sync: true });
      const changes = db.changesSince(snap.revision);
      assert.ok(Array.isArray(changes) && changes.length === 300);
    } finally { snap.close(); }
  } finally { db.close(); }
});

test('changing a remote host device GUID retires the old GUID instead of double counting, and legacy SQLite history is imported', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remote = path.join(root, 'remote');
  await mkdir(path.join(local, 'database'), { recursive: true });
  await mkdir(remote, { recursive: true });
  const localGuid = readDeviceGuid(local);

  // Seed a genuine legacy v5 database on local whose raw log is gone.
  const legacyFile = path.join(local, 'database', 'tpslugin.db');
  const legacyDb = new DatabaseSync(legacyFile);
  try {
    createSchema(legacyDb);
    const oldAt = now - 5 * 86_400_000;
    const oldDay = calendarFor('UTC').day(oldAt);
    const oldHour = calendarFor('UTC').hour(oldAt);
    const save = legacyDb.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)');
    save.run('version', '5');
    save.run('deviceGuid', JSON.stringify(localGuid));
    save.run('timeZone', JSON.stringify('UTC'));
    save.run('lastPublishedAt', JSON.stringify(oldAt));
    const rec = { ...request(400, oldAt), id: 'legacy-only-request' };
    legacyDb.prepare('INSERT INTO seen VALUES (?, ?)').run(JSON.stringify(['codex', 'legacy-only-request']), oldDay);
    legacyDb.prepare('INSERT INTO details VALUES (?, ?, ?, ?)').run(JSON.stringify(['codex', 'legacy-only-request']), oldDay, oldAt, JSON.stringify(rec));
    const counters = JSON.stringify([1, 400, 600, 0, 0, 1, 30, 0]);
    legacyDb.prepare('INSERT INTO buckets VALUES (?, ?, ?, ?, ?, ?, ?)').run(0, oldDay, 0, '/project', 'codex', 'fixture', counters);
    legacyDb.prepare('INSERT INTO buckets VALUES (?, ?, ?, ?, ?, ?, ?)').run(1, oldDay, oldHour, '/project', 'codex', 'fixture', counters);
  } finally { legacyDb.close(); }

  // Write a Codex log on remote.
  await writeCodexLog(remote, { sessionId: 'guid-swap', cwd: '/project', input: 350, output: 600, at: now });
  const store = new Map([['tps:replica-sync-enabled', true]]);
  const route = { id: 'ssh:swap', name: 'swap', aliases: [], destination: { host: 'swap.example', port: 22, username: 'u' } };
  const makePlugin = () => createPluginCollection({
    storage: { get: async key => store.get(key), set: async (key, value) => store.set(key, value) },
    settings: { get: async () => '' },
    log: () => {}
  }, {
    root: local, initialZone: 'UTC', endpoint: 'https://example.invalid',
    lookup: async () => [route], scanEvery: 35, replicaEvery: 0,
    parser: { async *readSince() {} },
    openRemote: target => openRemoteCollector(target, { launch: launchFixture(remote, { USERPROFILE: remote, HOME: remote }) })
  });

  let plugin = await makePlugin();
  try {
    plugin.start();
    const first = await waitFor(() => {
      const s = plugin.summary();
      return s?.windows?.past365?.requests === 2 ? s : null;
    });
    // 1 legacy local request (1000 tokens) + 1 remote request (950 tokens) = 1950 tokens.
    assert.equal(first.windows.past365.tokens, 1950);
  } finally { await plugin.close(); }

  // Wipe remote device-guid so remote reports a brand new GUID on reconnect.
  await unlink(path.join(remote, 'device-guid'));
  plugin = await makePlugin();
  try {
    plugin.start();
    const afterSwap = await waitFor(() => {
      const s = plugin.summary();
      return s?.windows?.past365?.requests === 2 && s.updatedAt ? s : null;
    });
    await delay(120);
    // Must stay 2 requests / 1950 tokens (NOT 3 requests / 2900 double-counted!).
    assert.equal(plugin.summary().windows.past365.requests, 2);
    assert.equal(plugin.summary().windows.past365.tokens, 1950);
    assert.equal(afterSwap.windows.past365.tokens, 1950);
  } finally { await plugin.close(); }
});

test('SSH discovery never runs while SSH data sync is off, disconnects on off, and removeRemoteData cleans unique hosts', async t => {
  const local = await directory(t);
  let lookupCalls = 0, closedCollectors = 0, peerChangeEvents = 0;
  const removedHosts = [];
  const routes = [
    { id: 'ssh:a', name: 'box-a', aliases: ['runtime:env-a'], destination: { host: '10.0.0.1', port: 22, username: 'u' } },
    { id: 'ssh:a-dup', name: 'box-a-alias', aliases: [], destination: { host: '10.0.0.1', port: 22, username: 'u' } },
    { id: 'ssh:b', name: 'box-b', aliases: ['runtime:env-b'], destination: { host: '10.0.0.2', port: 22, username: 'u' } }
  ];
  const store = new Map();
  const plugin = await createPluginCollection({
    storage: { get: async key => store.get(key), set: async (key, value) => store.set(key, value) },
    settings: { get: async () => '' },
    log: () => {}
  }, {
    root: local, initialZone: 'UTC', endpoint: 'https://example.invalid',
    lookup: async () => { lookupCalls += 1; return routes; },
    scanEvery: 30, replicaEvery: 0,
    onPeersChanged: () => { peerChangeEvents += 1; },
    parser: { async *readSince() {} },
    openRemote: async dest => ({
      closed: false,
      async request(method) {
        if (method === 'identify') return { guid: dest.host === '10.0.0.1' ? '11111111-1111-4111-8111-111111111111' : '22222222-2222-4222-8222-222222222222', platform: 'linux', hasHistory: false };
        return {};
      },
      async close() { this.closed = true; closedCollectors += 1; }
    }),
    removeRemote: async dest => { removedHosts.push(dest.host); }
  });
  try {
    plugin.start();
    await delay(120);
    assert.equal(lookupCalls, 0, 'SSH lookup must not run while SSH data sync is off');

    await plugin.setReplicaSyncEnabled(true);
    await waitFor(() => lookupCalls >= 1);
    await waitFor(() => plugin.connectedEnvironments().length === 2);
    assert.deepEqual(plugin.connectedEnvironments().sort(), ['env-a', 'env-b']);
    assert.ok(peerChangeEvents >= 1, 'onPeersChanged must fire when peers are discovered');
    await delay(80);
    await plugin.setReplicaSyncEnabled(false);
    assert.deepEqual(plugin.connectedEnvironments(), [], 'connectedEnvironments must be empty when SSH sync is off');
    assert.ok(closedCollectors >= 1, 'turning SSH data sync off must close active SSH collectors');
    const callsAfterOff = lookupCalls;
    await delay(120);
    assert.equal(lookupCalls, callsAfterOff, 'SSH lookup must remain stopped after turning off');

    await plugin.setReplicaSyncEnabled(true);
    await waitFor(() => lookupCalls > callsAfterOff);
    await delay(80);
    const closedBeforeCleanup = closedCollectors;
    const cleaned = await plugin.removeRemoteData();
    assert.deepEqual(cleaned, { removed: 2, failed: 0, total: 2 });
    assert.deepEqual(removedHosts.sort(), ['10.0.0.1', '10.0.0.2']);
    assert.equal(plugin.replicaSyncEnabled(), false, 'removeRemoteData must disable SSH data sync');
    assert.equal(store.get('tps:replica-sync-enabled'), false, 'removeRemoteData must persist SSH data sync disabled');
    assert.ok(closedCollectors > closedBeforeCleanup, 'removeRemoteData must close active collectors before deleting');
    const callsAfterCleanup = lookupCalls;
    await delay(120);
    assert.equal(lookupCalls, callsAfterCleanup, 'SSH discovery must not reconnect after removeRemoteData');
  } finally { await plugin.close(); }
});
