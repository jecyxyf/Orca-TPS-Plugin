import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, copyFile, mkdir, mkdtemp, readFile, rename, rm, unlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openRemoteCollector } from '../src/collection-transport.mjs';
import {
  cleanupLegacyManager, createCatchUpGate, createSchema, exportDatabaseDeviceBatch, mergeFromDatabaseFile, openPluginDatabase, planDeviceSync,
  PluginDatabaseReinitialized, pluginDatabasePath, readDatabaseSyncManifest, readDeviceGuid,
  readSyncPeersConfig, refreshSyncStateConfig, replicaDatabasePath, syncFromSource, syncPeersPath, syncStatePath
} from '../src/database.mjs';
import { makeLeaderboardPacket } from '../src/leaderboard_stats.mjs';
import { HarnessParser } from '../src/harness_parser.mjs';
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
      ORCA_TPS_TOKENS_ROOT: root, APPDATA: root, LOCALAPPDATA: root, ...extra }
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

test('empty or old-only scans cannot replace a score, and live records upload before scan completion', async t => {
  for (const existing of [true, false]) {
    const root = await directory(t);
    const record = request(250, now - 1000);
    if (existing) seedLocalDeviceData(root, randomUUID(), [record]);
    const packets = [], startLive = Promise.withResolvers(), finish = Promise.withResolvers();
    const client = await makeTestCollection(root, {
      scanEvery: 0, replicaEvery: 0, syncEnabled: false,
      parser: { async *readSince() {
        yield { key: 'empty', stamp: '0', records: [] };
        yield { key: 'old', stamp: '1', records: [{ ...request(1, now - 45 * 86400000), id: 'old' }] };
        await startLive.promise;
        yield { key: 'session', stamp: '2', records: [record] };
        await finish.promise;
      } },
      fetcher: async (url, options) => {
        if (url.endsWith('/packets')) packets.push(JSON.parse(options.body));
        return Response.json({ ok: true });
      }
    });
    try {
      client.setCredential({ accountId: 47, token: randomBytes(32).toString('base64url') });
      client.start();
      if (existing) await waitFor(() => client.lastUploaded());
      else {
        await waitFor(() => client.summary().windows);
        client.upload();
        assert.equal(packets.length, 0);
      }
      startLive.resolve();
      await waitFor(() => client.lastUploaded());
      assert.equal(packets[0].hours.reduce((sum, row) => sum + row[1], 0), 850);
      finish.resolve();
      await waitFor(() => client.summary().windows.past365.requests === 2);
      assert.equal(client.summary().windows.past365.tokens, 1451);
    } finally {
      startLive.resolve();
      finish.resolve();
      await client.close();
    }
  }
});

test('a slow history scan yields to the focused session, new requests and a workspace switch', async t => {
  const root = await directory(t);
  const environment = {
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root, ORCA_USER_DATA_PATH: root,
    CODEX_HOME: path.join(root, '.codex'), CLAUDE_CONFIG_DIR: root, HERMES_HOME: root, XDG_DATA_HOME: root
  };
  for (const [key, value] of Object.entries(environment)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => { if (previous == null) delete process.env[key]; else process.env[key] = previous; });
  }
  const target = id => ({ key: id, worktreeId: id, worktreePath: '/' + id, sessions: [{ provider: 'codex', sessionId: id }] });
  const a = target('focus'), b = target('other');
  const log = async (id, age) => {
    const file = await writeCodexLog(root, { sessionId: id, cwd: '/' + id, at: now - age });
    await utimes(file, new Date(now - age), new Date(now - age));
    return file;
  };
  const file = await log('focus', 60000);
  await log('other', 30000);
  await log('recent', 10000);
  const resume = Promise.withResolvers(), order = [], packets = [];
  let waiting = false;
  class SlowParser extends HarnessParser {
    async *readSince(cutoff, options) {
      const waitForHistory = async () => {
        await options.waitForHistory();
        if (!waiting) {
          waiting = true;
          await resume.promise;
        }
      };
      for await (const unit of super.readSince(cutoff, { ...options, waitForHistory })) {
        order.push(unit.records[0]?.sessionId);
        yield unit;
      }
    }
  }
  const client = await makeTestCollection(path.join(root, 'live'), {
    scanEvery: 0, replicaEvery: 0, syncEnabled: false, parser: new SlowParser(),
    fetcher: async (url, options) => {
      if (url.endsWith('/packets')) packets.push(JSON.parse(options.body));
      return Response.json({ ok: true });
    }
  });
  try {
    client.setTargets([b, a], a);
    client.setCredential({ accountId: 47, token: randomBytes(32).toString('base64url') });
    client.start();
    await waitFor(() => waiting && client.lastUploaded());
    assert.deepEqual(order, ['focus'], 'the focused conversation bypasses the history gate');
    assert.equal(client.summary().windows.past365.requests, 1);
    await appendFile(file, JSON.stringify({ type: 'event_msg', timestamp: new Date(now).toISOString(),
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 300, output_tokens: 600 } } }
    }) + '\n');
    client.tick();
    await waitFor(() => client.summary().windows.past365.requests === 2);
    assert.equal((await client.read(a)).session.records.length, 2);
    client.setTargets([a, b], b);
    await log('created', 5000);
    client.tick();
    await waitFor(() => client.summary().windows.past365.requests === 4);
    assert.equal((await client.read(b)).session.records.length, 1);
    resume.resolve();
    await waitFor(() => client.summary().windows.past365.requests === 5);
    assert.equal(client.summary().windows.past365.tokens, 4700);
    assert.equal(packets.at(-1).hours.reduce((sum, row) => sum + row[1], 0), 4700);
    assert.deepEqual(order, ['focus', 'recent'], 'the queued older copy was skipped');
  } finally { resume.resolve(); await client.close(); }
});

test('initialization pauses after 128 records and cancellation wakes every waiting importer', async t => {
  const db = openPluginDatabase(await directory(t), { owner: randomUUID(), timeZone: 'UTC' });
  const stop = new AbortController();
  const waitForHistory = createCatchUpGate(stop.signal);
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  try {
    db.register(db.deviceGuid, process.platform);
    const view = db.view(db.deviceGuid);
    const records = Array.from({ length: 300 }, (_, i) => ({ ...request(150, now - i), id: String(i) }));
    const job = view.commitSourceInBatches('large', 'end', records, now, stop.signal, {
      waitForHistory, onFirstBatch: () => { elapsed = 1500; }
    });
    await delay(30);
    assert.equal(view.details().length, 128);
    assert.equal(view.sourceStamp('large'), undefined);
    const other = waitForHistory();
    stop.abort();
    await Promise.all([job, other].map(p => assert.rejects(p, { name: 'AbortError' })));
  } finally { stop.abort(); db.close(); }
});

test('an interrupted large log is visible between batches and resumes without duplicate usage', async t => {
  const db = openPluginDatabase(await directory(t), { owner: randomUUID(), timeZone: 'UTC' });
  try {
    db.register(db.deviceGuid, process.platform);
    const view = db.view(db.deviceGuid);
    const records = Array.from({ length: 1000 }, (_, i) => ({ ...request(150, now - i), id: String(i) }));
    const stop = new AbortController();
    const job = view.commitSourceInBatches('large', 'v1', records, now, stop.signal);
    await new Promise(resolve => setImmediate(resolve));
    const count = view.details().length;
    assert(count > 0 && count < records.length);
    assert.equal(view.sourceStamp('large'), undefined);
    stop.abort();
    await assert.rejects(job, { name: 'AbortError' });
    await view.commitSourceInBatches('large', 'v1', records, now, new AbortController().signal);
    assert.equal(view.sourceStamp('large'), 'v1');
    assert.equal(view.details().length, 1000);
    assert.equal(view.buckets(0).reduce((total, row) => total + row.counters[0], 0), 1000);
  } finally { db.close(); }
});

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

  // Switching to a half-hour timezone updates the reporting calendar without rewriting stored device rows.
  const halfRoot = await directory(t);
  const halfDb = openPluginDatabase(halfRoot, { owner: randomUUID(), timeZone: 'UTC' });
  try {
    const guid = halfDb.deviceGuid;
    halfDb.register(guid, 'linux');
    const view = halfDb.view(guid);
    const startDay = Date.parse('2026-12-01T00:00:00Z');
    const recAt = Date.parse('2026-12-01T18:45:00Z'); // 2026-12-02 00:15 in Asia/Kolkata
    view.commitSource('s1', 'v1', [{ ...request(200, recAt), id: 'half-1', cwd: null, sessionId: null }], startDay + 86_400_000);
    assert.equal(halfDb.setTimeZone('Asia/Kolkata'), true);
    assert.equal(halfDb.calendar.timeZone, calendarFor('Asia/Kolkata').timeZone);
    assert.equal(halfDb.view(guid).calendar.timeZone, 'UTC', 'stored device timezone remains untouched');
    assert.equal(halfDb.view(guid).buckets(1)[0].at, Date.parse('2026-12-01T18:00:00Z'));
    const projected = inStatisticsTimeZone(halfDb.view(guid), halfDb.calendar);
    assert.ok(projected);
    assert.equal(projected.buckets(1)[0].at, Date.parse('2026-12-01T18:30:00Z'));
    const report = makeLeaderboardPacket(halfDb.view(guid), 1, startDay + 86_400_000, halfDb.calendar);
    assert.equal(report.timeZone, calendarFor('Asia/Kolkata').timeZone);
    assert.deepEqual(report.daily, [['2026-12-02', 800]]);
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
  const store = new Map(), packets = [], errors = [], syncLog = [], configCalls = [], uploadVersions = [];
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
      uploadVersions.push(options.headers['X-TPS-Release-Version']);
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
    assert.deepEqual([...new Set(uploadVersions)], ['1.6.9']);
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

    const rebuilt = await waitFor(async () => {
      const current = state(local);
      if (current?.requests.length !== 3) return null;
      // Reconnecting and publishing the remote device can advance the revision
      // after the last row arrives. Compare both live revisions on each poll.
      const replica = await completedReplica(remote, primaryOwner);
      return replica?.revision === current.revision && current;
    });
    assert.ok(rebuilt.requests.includes(before.id) && rebuilt.requests.includes(after.id));
    assert.deepEqual(state(moved), initial);
    assert.equal(rebuilt.deviceGuid, initial.deviceGuid);
    assert.equal(rebuilt.timeZone, initial.timeZone);
    assert.ok(rebuilt.revision > initial.revision);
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

test('idle scans stay live in memory, coalesce across devices and persist on a clean restart', async t => {
  const root = await directory(t);
  let at = now;
  const options = { owner: randomUUID(), timeZone: 'UTC', now: () => at };
  const db = openPluginDatabase(root, options);
  const observer = openReadonlyDatabase(pluginDatabasePath(root));
  const local = db.deviceGuid, peer = randomUUID();
  const read = observer.prepare('SELECT value FROM settings WHERE key=?');
  const version = observer.prepare('PRAGMA data_version');
  const saved = guid => JSON.parse(read.get('published:' + guid)?.value ?? 'null');
  try {
    db.register(local, 'linux');
    db.register(peer, 'darwin');
    const rev = db.setting('revision');
    for (const guid of [local, peer]) {
      db.recordScan(guid, db.generation);
      assert.equal(saved(guid), at, 'first publication is immediately durable');
    }
    assert.equal(db.setting('revision'), rev + 2);
    let writes = 0, last = version.get().data_version;
    for (let i = 1; i <= 120; i++) {
      at += 1000;
      for (const guid of [local, peer]) {
        db.recordScan(guid, db.generation);
        assert.equal(db.setting('published:' + guid), at);
      }
      const current = version.get().data_version;
      if (current !== last) writes++;
      last = current;
    }
    assert.ok(writes > 0 && writes <= 4, 'two minutes of idle scans need at most four commits');
    assert.equal(db.setting('revision'), rev + 2, 'idle scans must not create sync revisions');
    for (const guid of [local, peer]) assert.ok(at - saved(guid) <= 30_000);

    // Data and the buffered timestamps go into the same revision, with no delay.
    db.view(local).commitSource('live', '1', [request(140, at + 1)], at + 1);
    assert.equal(saved(local), at + 1, 'a pending heartbeat must not move newer usage backwards');
    assert.equal(saved(peer), at);
    assert.equal(observer.prepare('SELECT count(*) AS n FROM details').get().n, 1);
    const changes = db.changesSince(rev + 2);
    assert.equal(changes.length, 1);
    assert.equal(new Map(changes[0].settings).get('published:' + peer), JSON.stringify(at));
    at += 1000;
    db.recordScan(peer, db.generation);
    db.retireDevice(peer);
    assert.equal(saved(peer), null);
    at += 1000;
    db.recordScan(local, db.generation);
    assert.ok(saved(local) < at);
  } finally { observer.close(); db.close(); }
  const reopened = openPluginDatabase(root, options);
  try {
    assert.equal(reopened.setting('published:' + local), at);
    assert.equal(reopened.setting('published:' + peer), undefined);
    at -= 5000;
    reopened.recordScan(local, reopened.generation);
    assert.equal(reopened.setting('published:' + local), at + 5001);
  } finally { reopened.close(); }
});

test('idle scans refresh personal stats and upload times before the next disk flush', async t => {
  const root = await directory(t);
  seedLocalDeviceData(root, randomUUID(), [request(10, now - 1000)]);
  let at = now, scans = 0;
  const packets = [], store = new Map();
  const plugin = await createPluginCollection({
    storage: { get: async key => store.get(key), set: async (key, value) => store.set(key, value) }
  }, {
    root, initialZone: 'UTC', clock: () => at, endpoint: 'https://example.invalid',
    lookup: async () => [], scanEvery: 0, replicaEvery: 0,
    parser: { async *readSince() { scans++; } },
    fetcher: async (url, options) => {
      if (url.endsWith('/packets')) packets.push(JSON.parse(options.body));
      return Response.json({ ok: true });
    }
  });
  const observer = openReadonlyDatabase(pluginDatabasePath(root));
  try {
    plugin.start();
    await waitFor(() => plugin.summary()?.windows);
    plugin.setCredential({ accountId: 47, token: randomBytes(32).toString('base64url') });
    await waitFor(() => plugin.lastUploaded());
    const saved = () => observer.prepare("SELECT value FROM settings WHERE key LIKE 'published:%'").get().value;
    const previous = saved();
    at += 5000;
    plugin.tick();
    await waitFor(() => scans === 2);
    await new Promise(resolve => setImmediate(resolve));
    plugin.upload();
    await waitFor(() => plugin.lastUploaded() === at);
    assert.equal(plugin.summary().updatedAt, at);
    assert.equal(plugin.summary().windows.past365.requests, 1);
    assert.equal(packets.at(-1).publishedAt, at);
    assert.equal(saved(), previous, 'the scan did not force a disk write');
  } finally { observer.close(); await plugin.close(); }
});

test('a rolled-back write retains pending scan times for the next successful commit', async t => {
  const root = await directory(t);
  let at = now;
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC', now: () => at });
  const observer = new DatabaseSync(pluginDatabasePath(root));
  const guid = db.deviceGuid, key = 'published:' + guid;
  try {
    db.register(guid, 'linux');
    db.recordScan(guid);
    at += 100;
    db.recordScan(guid);
    const read = () => JSON.parse(observer.prepare('SELECT value FROM settings WHERE key=?').get(key).value);
    observer.exec("CREATE TRIGGER fail_revision BEFORE UPDATE OF value ON settings " +
      "WHEN NEW.key='revision' BEGIN SELECT RAISE(ABORT, 'forced test rollback'); END");
    const save = () => db.view(guid).commitSource('log', 'stamp', [request(10, now)], at);
    assert.throws(save, /forced test rollback/);
    assert.equal(read(), now);
    assert.equal(db.setting(key), at);
    assert.equal(db.view(guid).details().length, 0);
    observer.exec('DROP TRIGGER fail_revision');
    save();
    assert.equal(read(), at);
    assert.equal(db.view(guid).details().length, 1);
  } finally { observer.close(); db.close(); }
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
    db.register(db.deviceGuid, process.platform);
    db.recordScan(db.deviceGuid, staleGeneration);
    db.recordScan(db.deviceGuid, staleGeneration);
    const snapshot = db.openSyncSnapshot(staleGeneration);
    assert.equal(snapshot.closed, false);

    await unlink(pluginDatabasePath(root));
    assert.throws(() => db.register(db.deviceGuid, process.platform, undefined, staleGeneration), PluginDatabaseReinitialized);
    assert.equal(snapshot.closed, true);
    assert.throws(() => db.saveSetting('k', 1, staleGeneration), PluginDatabaseReinitialized);
    assert.throws(() => db.finishScan(now, staleGeneration), PluginDatabaseReinitialized);
    assert.throws(() => db.recordScan(db.deviceGuid, staleGeneration), PluginDatabaseReinitialized);
    assert.equal(db.setting('published:' + db.deviceGuid), undefined);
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

function createInProcessCollector(remoteRoot, onCall) {
  const ops = createRemoteOperations(remoteRoot, { parser: { async *readSince() {} } });
  return {
    closed: false,
    async request(method, data, onEvent) {
      onCall?.(method, data);
      return ops.execute({ method, data }, onEvent);
    },
    async close() {
      this.closed = true;
      await ops.close();
    }
  };
}

function makeTestCollection(root, { routes = [], hosts = {}, syncEnabled = true, scanEvery = 40, replicaEvery = 60, onRemoteCall, store, parser, fetcher, removeRemote } = {}) {
  const mem = store ?? new Map([['tps:replica-sync-enabled', syncEnabled]]);
  const collectors = [];
  return createPluginCollection({
    storage: { get: async key => mem.get(key), set: async (key, value) => mem.set(key, value) },
    settings: { get: async () => '' },
    log: () => {}
  }, {
    root, initialZone: 'UTC', endpoint: 'https://example.invalid',
    lookup: async () => typeof routes === 'function' ? routes() : routes,
    scanEvery, replicaEvery, replicaBatchSize: 100,
    parser: parser ?? { async *readSince() {} },
    ...(fetcher ? { fetcher } : {}),
    ...(removeRemote ? { removeRemote } : {}),
    openRemote: async dest => {
      const targetRoot = hosts[dest.host];
      if (!targetRoot) throw new Error('Unknown test host: ' + dest.host);
      const col = createInProcessCollector(targetRoot, (method, data) => onRemoteCall?.(dest.host, method, data));
      collectors.push(col);
      return col;
    }
  });
}

function seedLocalDeviceData(root, owner, records, { at = now, timeZone = 'UTC', platform = 'linux' } = {}) {
  const db = openPluginDatabase(root, { owner, timeZone, now: () => at });
  try {
    db.register(db.deviceGuid, platform, timeZone);
    db.view(db.deviceGuid).commitSource('seed-source', 'v-' + records.length, records, at);
    db.saveSetting('published:' + db.deviceGuid, at, undefined, { sync: true });
    return { guid: db.deviceGuid, owner };
  } finally { db.close(); }
}

test('three-machine bidirectional sync converges PC-1, Mini, and MAC with persisted sync-state.json and sync-peers.json', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini'), mac = path.join(base, 'mac');
  const owner1 = randomUUID(), ownerMini = randomUUID(), ownerMac = randomUUID();
  const s1 = new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]);
  const sMini = new Map([['tps:database-primary', ownerMini], ['tps:replica-sync-enabled', false]]);
  const sMac = new Map([['tps:database-primary', ownerMac], ['tps:replica-sync-enabled', false]]);

  seedLocalDeviceData(pc1, owner1, [{ ...request(100, now - 3000), id: 'pc1-req-1' }]);
  seedLocalDeviceData(mini, ownerMini, [{ ...request(200, now - 2000), id: 'mini-req-1' }]);
  seedLocalDeviceData(mac, ownerMac, [{ ...request(300, now - 1000), id: 'mac-req-1' }]);

  const routes = [
    { id: 'ssh:mini', name: 'mini', aliases: [], destination: { host: 'mini.local', port: 22, username: 'u' } },
    { id: 'ssh:mac', name: 'mac', aliases: [], destination: { host: 'mac.local', port: 22, username: 'u' } }
  ];
  const p1 = await makeTestCollection(pc1, { routes, hosts: { 'mini.local': mini, 'mac.local': mac }, store: s1 });
  const pMini = await makeTestCollection(mini, { store: sMini, replicaEvery: 50 });
  const pMac = await makeTestCollection(mac, { store: sMac, replicaEvery: 50 });
  try {
    p1.start();
    pMini.start();
    pMac.start();
    // 100+600=700, 200+600=800, 300+600=900 => 3 requests, 2400 tokens on ALL THREE hosts!
    await waitFor(() =>
      p1.summary()?.windows?.past365?.requests === 3 &&
      pMini.summary()?.windows?.past365?.requests === 3 &&
      pMac.summary()?.windows?.past365?.requests === 3
    );
    for (const p of [p1, pMini, pMac]) {
      assert.equal(p.summary().windows.past365.requests, 3);
      assert.equal(p.summary().windows.past365.tokens, 2400);
    }
    // Verify both sync-state.json and sync-peers.json are written and record size + mtime + latestAt.
    for (const dir of [pc1, mini, mac]) {
      assert.equal(existsSync(syncStatePath(dir)), true, `sync-state.json must exist in ${dir}`);
      assert.equal(existsSync(syncPeersPath(dir)), true, `sync-peers.json must exist in ${dir}`);
      const st = JSON.parse(await readFile(syncStatePath(dir), 'utf8'));
      assert.ok(st.files.primary.totalSize > 0 && st.files.primary.mtimeMs > 0 && st.files.primary.latestAt > 0);
    }
    const pc1Peers = await readSyncPeersConfig(pc1);
    const peerEntries = Object.entries(pc1Peers.peers).filter(([k]) => k !== 'local-replicas');
    assert.equal(peerEntries.length, 2, 'PC-1 must persist sync state for both Mini and MAC');
    for (const [, entry] of peerEntries) {
      assert.ok(entry.writtenFile?.totalSize > 0 && entry.writtenFile?.mtimeMs > 0, 'must save remote replica size and mtime after write');
    }
  } finally {
    await Promise.all([p1.close(), pMini.close(), pMac.close()]);
  }
});

test('fourth computer connects only to Mini while PC-1 and MAC are offline and inherits all three machines without double counting', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini'), mac = path.join(base, 'mac'), pc2 = path.join(base, 'pc2');
  const owner1 = randomUUID(), ownerMini = randomUUID(), ownerMac = randomUUID(), owner2 = randomUUID();
  const s1 = new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]);
  const s2 = new Map([['tps:database-primary', owner2], ['tps:replica-sync-enabled', true]]);

  seedLocalDeviceData(pc1, owner1, [{ ...request(150, now - 4000), id: 'pc1-day1' }]);
  seedLocalDeviceData(mini, ownerMini, [{ ...request(250, now - 3000), id: 'mini-day1' }]);
  seedLocalDeviceData(mac, ownerMac, [{ ...request(350, now - 2000), id: 'mac-day1' }]);
  seedLocalDeviceData(pc2, owner2, [{ ...request(450, now - 1000), id: 'pc2-day2' }]);

  // Day 1: PC-1 syncs with Mini and MAC, then PC-1 and MAC go completely offline.
  const routes1 = [
    { id: 'ssh:mini', name: 'mini', aliases: [], destination: { host: 'mini.local', port: 22, username: 'u' } },
    { id: 'ssh:mac', name: 'mac', aliases: [], destination: { host: 'mac.local', port: 22, username: 'u' } }
  ];
  const p1 = await makeTestCollection(pc1, { routes: routes1, hosts: { 'mini.local': mini, 'mac.local': mac }, store: s1 });
  try {
    p1.start();
    await waitFor(async () => {
      if (p1.summary()?.windows?.past365?.requests !== 3) return false;
      const rep = await replicaRevision(replicaDatabasePath(mini, owner1));
      return rep && rep.revision >= 1;
    });
  } finally { await p1.close(); }

  // Day 2: PC-2 connects ONLY to Mini (PC-1 and MAC are offline and unreachable!).
  const routes2 = [{ id: 'ssh:mini', name: 'mini', aliases: [], destination: { host: 'mini.local', port: 22, username: 'u' } }];
  const p2 = await makeTestCollection(pc2, { routes: routes2, hosts: { 'mini.local': mini }, store: s2 });
  const pMini = await makeTestCollection(mini, { store: new Map([['tps:database-primary', ownerMini], ['tps:replica-sync-enabled', false]]), replicaEvery: 50 });
  try {
    p2.start();
    pMini.start();
    // 4 machines: (150+600)+(250+600)+(350+600)+(450+600) = 750+850+950+1050 = 3600 tokens, 4 requests!
    await waitFor(() =>
      p2.summary()?.windows?.past365?.requests === 4 &&
      pMini.summary()?.windows?.past365?.requests === 4
    );
    assert.equal(p2.summary().windows.past365.tokens, 3600);
    assert.equal(pMini.summary().windows.past365.tokens, 3600);
    await delay(150);
    assert.equal(p2.summary().windows.past365.requests, 4, 'repeated sync ticks must never double-count');
    assert.equal(p2.summary().windows.past365.tokens, 3600);
  } finally {
    await Promise.all([p2.close(), pMini.close()]);
  }
});

test('always-on PC-1 stays connected to Mini without restarting and pulls PC-2 new data within the periodic sync cycle', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini'), pc2 = path.join(base, 'pc2');
  const owner1 = randomUUID(), ownerMini = randomUUID(), owner2 = randomUUID();
  const s1 = new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]);
  const s2 = new Map([['tps:database-primary', owner2], ['tps:replica-sync-enabled', true]]);

  seedLocalDeviceData(pc1, owner1, [{ ...request(100, now - 5000), id: 'pc1-live' }]);
  seedLocalDeviceData(mini, ownerMini, [{ ...request(200, now - 4000), id: 'mini-live' }]);

  let pc1ConnectCount = 0;
  const routes = [{ id: 'ssh:mini', name: 'mini', aliases: [], destination: { host: 'mini.local', port: 22, username: 'u' } }];
  const p1 = await makeTestCollection(pc1, {
    routes, hosts: { 'mini.local': mini }, store: s1, replicaEvery: 60,
    onRemoteCall: (_, method) => { if (method === 'identify') pc1ConnectCount += 1; }
  });
  let p2;
  try {
    p1.start();
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 2);
    assert.equal(pc1ConnectCount, 1);

    // While PC-1 stays continuously connected to Mini, PC-2 comes online and pushes a new device to Mini.
    seedLocalDeviceData(pc2, owner2, [{ ...request(500, now - 1000), id: 'pc2-arrived-later' }]);
    p2 = await makeTestCollection(pc2, { routes, hosts: { 'mini.local': mini }, store: s2, replicaEvery: 60 });
    p2.start();
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 3);
    // 700 + 800 + 1100 = 2600 tokens, with ZERO reconnects on PC-1!
    assert.equal(p1.summary().windows.past365.tokens, 2600);
    assert.equal(pc1ConnectCount, 1, 'PC-1 must pull new data on its live connection without reconnecting');
  } finally {
    await Promise.all([p1.close(), p2?.close()]);
  }
});

test('timestamp-based sync backfills middle missing day gaps and >32-day historical buckets without double counting', async t => {
  const base = await directory(t);
  const srcRoot = path.join(base, 'source'), dstRoot = path.join(base, 'target');
  const cal = calendarFor('UTC');
  const day45At = now - 45 * 86_400_000;
  const day45 = cal.day(day45At);
  const day5At = now - 5 * 86_400_000;
  const day5Early = day5At - 3_600_000;
  const day5Mid = day5At - 1_800_000;
  const day5Late = day5At;
  const todayEarly = now - 2_000;
  const todayLate = now - 1_000;

  const sharedDevice = randomUUID();
  const dbSrc = openPluginDatabase(srcRoot, { owner: randomUUID(), deviceGuid: sharedDevice, timeZone: 'UTC', now: () => now });
  const dbDst = openPluginDatabase(dstRoot, { owner: randomUUID(), deviceGuid: randomUUID(), timeZone: 'UTC', now: () => now });
  try {
    // Source has: Day-45 (older than 32d, details pruned leaving buckets+seen), Day-5 (3 requests), Today (2 requests).
    dbSrc.register(sharedDevice, 'linux', 'UTC');
    dbSrc.view(sharedDevice).commitSource('old', 'v1', [{ ...request(100, day45At), id: 'old-45' }], day45At);
    dbSrc.view(sharedDevice).commitSource('mid', 'v1', [
      { ...request(100, day5Early), id: 'd5-early' },
      { ...request(200, day5Mid), id: 'd5-mid' },
      { ...request(300, day5Late), id: 'd5-late' }
    ], now);
    dbSrc.view(sharedDevice).commitSource('now', 'v1', [
      { ...request(100, todayEarly), id: 'today-1' },
      { ...request(400, todayLate), id: 'today-2' }
    ], now);
    // Prune Day-45 details on source to simulate >32-day history without detail rows.
    dbSrc.finishScan(now);
    const srcRaw = new DatabaseSync(pluginDatabasePath(srcRoot));
    try { srcRaw.prepare('DELETE FROM details WHERE day = ?').run(day45); }
    finally { srcRaw.close(); }

    // Destination already has sharedDevice, but is missing:
    // - entire Day-45 (>32d buckets+seen)
    // - middle request 'd5-mid' BEFORE maxAt on Day-5 (it already has d5-early and d5-late!)
    // - tail request 'today-2' AFTER maxAt on Today (it only has today-1!)
    dbDst.register(sharedDevice, 'linux', 'UTC');
    dbDst.view(sharedDevice).commitSource('mid', 'v1', [
      { ...request(100, day5Early), id: 'd5-early' },
      { ...request(300, day5Late), id: 'd5-late' }
    ], now);
    dbDst.view(sharedDevice).commitSource('now', 'v1', [
      { ...request(100, todayEarly), id: 'today-1' }
    ], now);

    const plans = planDeviceSync(dbDst.syncManifest().devices, readDatabaseSyncManifest(pluginDatabasePath(srcRoot)).devices);
    assert.equal(plans.length, 1);
    assert.equal(plans[0].mode, 'incremental');
    assert.deepEqual(plans[0].replaceDays, [day45]);
    assert.equal(plans[0].detailSlices.length, 2);

    const merged = await mergeFromDatabaseFile(dbDst, pluginDatabasePath(srcRoot), { localGuid: dbDst.deviceGuid });
    assert.equal(merged.changed, true);

    // All 6 requests must now exist in destination with exact token totals!
    // Tokens: old-45(700) + d5-early(700) + d5-mid(800) + d5-late(900) + today-1(700) + today-2(1000) = 4800
    const dstPacket = makePersonalPacket(inStatisticsTimeZone(dbDst.view(sharedDevice), dbDst.calendar), now);
    const totalReqs = dstPacket.days.reduce((sum, d) => sum + d.counters[0], 0);
    const totalTokens = dstPacket.days.reduce((sum, d) => sum + d.counters[1] + d.counters[2], 0);
    assert.equal(totalReqs, 6);
    assert.equal(totalTokens, 4800);
    const dstIds = new Set(dbDst.view(sharedDevice).details().map(r => r.id));
    assert.equal(dstIds.has('d5-mid'), true, 'middle gap before local maxAt must be backfilled');
    assert.equal(dstIds.has('today-2'), true, 'tail request after local maxAt must be pulled');

    // Second diff must be completely empty (idempotent, zero transfer!).
    const secondPlans = planDeviceSync(dbDst.syncManifest().devices, readDatabaseSyncManifest(pluginDatabasePath(srcRoot)).devices);
    assert.deepEqual(secondPlans, []);
  } finally {
    dbSrc.close();
    dbDst.close();
  }
});

test('idle sync cycles and plugin restart skip manifest and export RPCs using persisted sync-peers.json', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini');
  const owner1 = randomUUID(), ownerMini = randomUUID();
  const s1 = new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]);
  seedLocalDeviceData(pc1, owner1, [{ ...request(100, now - 2000), id: 'p1-idle' }]);
  seedLocalDeviceData(mini, ownerMini, [{ ...request(200, now - 1000), id: 'm1-idle' }]);

  let manifestCalls = 0, exportCalls = 0, statusCalls = 0;
  const routes = [{ id: 'ssh:mini', name: 'mini', aliases: [], destination: { host: 'mini.local', port: 22, username: 'u' } }];
  const startPc1 = () => makeTestCollection(pc1, {
    routes, hosts: { 'mini.local': mini }, store: s1, replicaEvery: 40,
    onRemoteCall: (_, method) => {
      if (method === 'syncManifest') manifestCalls += 1;
      if (method === 'syncExport') exportCalls += 1;
      if (method === 'replicaStatus') statusCalls += 1;
    }
  });

  let p1 = await startPc1();
  try {
    p1.start();
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 2 && statusCalls >= 2);
    const mAfterSync = manifestCalls, eAfterSync = exportCalls, sAfterSync = statusCalls;
    await waitFor(() => statusCalls >= sAfterSync + 4);
    assert.equal(manifestCalls, mAfterSync, 'idle 3s ticks must not call syncManifest when remote config is unchanged');
    assert.equal(exportCalls, eAfterSync, 'idle 3s ticks must not call syncExport when remote config is unchanged');
  } finally { await p1.close(); }

  // Restart PC-1: sync-peers.json is persisted on disk, so reconnect must still make ZERO manifest/export calls!
  const mBeforeRestart = manifestCalls, eBeforeRestart = exportCalls, sBeforeRestart = statusCalls;
  p1 = await startPc1();
  try {
    p1.start();
    await waitFor(() => statusCalls >= sBeforeRestart + 3);
    assert.equal(manifestCalls, mBeforeRestart, 'restarted plugin must reuse sync-peers.json and skip syncManifest');
    assert.equal(exportCalls, eBeforeRestart, 'restarted plugin must reuse sync-peers.json and skip syncExport');
  } finally { await p1.close(); }
});

test('corrupted sync configs rebuild automatically, incomplete replicas are ignored, and deleted local DB recovers from Mini', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini');
  const owner1 = randomUUID(), ownerMini = randomUUID(), halfOwner = randomUUID();
  const s1 = new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]);

  seedLocalDeviceData(pc1, owner1, [{ ...request(120, now - 3000), id: 'pc1-recover' }]);
  seedLocalDeviceData(mini, ownerMini, [{ ...request(220, now - 2000), id: 'mini-recover' }]);

  // Put an incomplete replica (syncCursor != null) AND corrupt sync-state.json on Mini.
  const halfFile = replicaDatabasePath(mini, halfOwner);
  await mkdir(path.dirname(halfFile), { recursive: true });
  const halfDb = new DatabaseSync(halfFile);
  try {
    createSchema(halfDb);
    halfDb.prepare('INSERT INTO settings VALUES (?, ?)').run('version', '5');
    halfDb.prepare('INSERT INTO settings VALUES (?, ?)').run('primaryId', JSON.stringify(halfOwner));
    halfDb.prepare('INSERT INTO settings VALUES (?, ?)').run('syncCursor', JSON.stringify({ table: 'buckets', cursor: null }));
  } finally { halfDb.close(); }
  await writeFile(syncStatePath(mini), '{broken-json', 'utf8');

  const rebuilt = await refreshSyncStateConfig(mini);
  assert.equal(rebuilt.files['replica:' + halfOwner].complete, false, 'incomplete replica must be marked complete=false');
  assert.equal(rebuilt.files.primary.complete, true, 'valid primary must be marked complete=true');

  // Step 1: PC-1 syncs with Mini so Mini holds PC-1's completed replica.
  const routes = [{ id: 'ssh:mini', name: 'mini', aliases: [], destination: { host: 'mini.local', port: 22, username: 'u' } }];
  let p1 = await makeTestCollection(pc1, { routes, hosts: { 'mini.local': mini }, store: s1, replicaEvery: 40 });
  const pMini = await makeTestCollection(mini, { store: new Map([['tps:database-primary', ownerMini], ['tps:replica-sync-enabled', false]]), replicaEvery: 40 });
  try {
    p1.start();
    pMini.start();
    await waitFor(() =>
      p1.summary()?.windows?.past365?.requests === 2 &&
      pMini.summary()?.windows?.past365?.requests === 2
    );
  } finally { await p1.close(); }

  // Step 2: Wipe PC-1's local primary DB (while keeping sync-peers.json stale AND corrupting it!).
  for (const suffix of ['', '-wal', '-shm']) await rm(pluginDatabasePath(pc1) + suffix, { force: true });
  await writeFile(syncPeersPath(pc1), '{corrupt-peers', 'utf8');

  // Step 3: Restart PC-1 -> detects new localGeneration / missing config and recovers BOTH PC-1 and Mini history from Mini!
  p1 = await makeTestCollection(pc1, { routes, hosts: { 'mini.local': mini }, store: s1, replicaEvery: 40 });
  try {
    p1.start();
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 2);
    // (120+600) + (220+600) = 1540 tokens fully recovered from Mini!
    assert.equal(p1.summary().windows.past365.tokens, 1540);
  } finally {
    await Promise.all([p1.close(), pMini.close()]);
  }
});

test('sync skips stale duplicate replaced device GUIDs and empty devices while keeping distinct offline machines', async t => {
  const base = await directory(t);
  const localRoot = path.join(base, 'local'), remoteRoot = path.join(base, 'remote');
  const activeMiniGuid = randomUUID(), staleMiniGuid = randomUUID(), winGuid = randomUUID(), emptyGuid = randomUUID();
  const dbLocal = openPluginDatabase(localRoot, { owner: randomUUID(), timeZone: 'UTC', now: () => now });
  const dbRemote = openPluginDatabase(remoteRoot, { owner: randomUUID(), timeZone: 'UTC', now: () => now });
  try {
    // Local already has activeMiniGuid with 3 requests.
    dbLocal.register(activeMiniGuid, 'linux', 'UTC');
    dbLocal.view(activeMiniGuid).commitSource('m', 'v1', [
      { ...request(100, now - 3000), id: 'mini-1' },
      { ...request(100, now - 2000), id: 'mini-2' },
      { ...request(100, now - 1000), id: 'mini-3' }
    ], now);

    // Remote has:
    // 1. staleMiniGuid (same linux machine before device-guid reset, overlapping mini-1 and mini-2)
    // 2. winGuid (genuinely different Windows PC with unique request win-1)
    // 3. emptyGuid (registered with 0 requests)
    dbRemote.register(staleMiniGuid, 'linux', 'UTC');
    dbRemote.view(staleMiniGuid).commitSource('m-old', 'v1', [
      { ...request(100, now - 3000), id: 'mini-1' },
      { ...request(100, now - 2000), id: 'mini-2' }
    ], now);
    dbRemote.register(winGuid, 'win32', 'UTC');
    dbRemote.view(winGuid).commitSource('w', 'v1', [
      { ...request(400, now - 1500), id: 'win-1' }
    ], now);
    dbRemote.register(emptyGuid, 'linux', 'UTC');

    const res = await mergeFromDatabaseFile(dbLocal, pluginDatabasePath(remoteRoot), { localGuid: dbLocal.deviceGuid });
    assert.equal(res.changed, true);
    assert.equal(res.devicesMerged, 1, 'must import only winGuid and skip staleMiniGuid and emptyGuid');
    assert.deepEqual(dbLocal.devices().sort(), [activeMiniGuid, winGuid].sort());

    // Even if staleMiniGuid and emptyGuid were somehow already present locally, pruneDuplicateDevices cleans them up!
    dbLocal.register(staleMiniGuid, 'linux', 'UTC');
    dbLocal.view(staleMiniGuid).commitSource('m-old', 'v1', [
      { ...request(100, now - 3000), id: 'mini-1' },
      { ...request(100, now - 2000), id: 'mini-2' }
    ], now);
    dbLocal.register(emptyGuid, 'linux', 'UTC');
    const retired = dbLocal.pruneDuplicateDevices(new Set([activeMiniGuid]));
    assert.deepEqual(retired.sort(), [emptyGuid, staleMiniGuid].sort());
    assert.deepEqual(dbLocal.devices().sort(), [activeMiniGuid, winGuid].sort());
  } finally {
    dbLocal.close();
    dbRemote.close();
  }
});

const syncDay = at => new Date(at).toISOString().slice(0, 10);
const syncRecord = (id, at, tokens = 100) => ({ ...request(tokens, at), id });
const miniOnlyRoute = [{ id: 'ssh:mini', name: 'mini', aliases: [], destination: { host: 'mini.local', port: 22, username: 'u' } }];

test('each SSH host checks for old storage once per activation, not on a reconnect or switch toggle', async t => {
  const base = await directory(t);
  const local = path.join(base, 'desktop'), mini = path.join(base, 'mini'), mac = path.join(base, 'mac');
  const requests = [];
  const store = new Map([['tps:replica-sync-enabled', true]]);
  const launch = () => makeTestCollection(local, {
    store, routes: [...miniOnlyRoute, { id: 'ssh:mac', name: 'mac', aliases: [],
      destination: { host: 'mac.local', port: 22, username: 'u' } }],
    hosts: { 'mini.local': mini, 'mac.local': mac }, replicaEvery: 0,
    onRemoteCall(host, method, data) {
      if (method === 'identify') requests.push([host, data.checkStorage]);
    }
  });
  const first = await launch();
  try {
    first.start();
    await waitFor(() => requests.length === 2);
    await first.setReplicaSyncEnabled(false);
    await first.setReplicaSyncEnabled(true);
    await waitFor(() => requests.length === 4);
  } finally { await first.close(); }
  const second = await launch();
  try {
    second.start();
    await waitFor(() => requests.length === 6);
    for (const host of ['mini.local', 'mac.local']) {
      assert.deepEqual(requests.filter(([name]) => name === host).map(([, check]) => check), [true, false, true]);
    }
  } finally { await second.close(); }
});

function deviceSeenIds(root, guid) {
  const raw = new DatabaseSync(pluginDatabasePath(root), { readOnly: true });
  try {
    return raw.prepare('SELECT id FROM seen WHERE id >= ? AND id < ?').all(guid + '\x1f', guid + '\x20')
      .map(row => JSON.parse(row.id.slice(guid.length + 1)).at(-1)).sort();
  } finally { raw.close(); }
}

function dropDetailsForDay(root, day) {
  const raw = new DatabaseSync(pluginDatabasePath(root));
  try { raw.prepare('DELETE FROM details WHERE day = ?').run(day); } finally { raw.close(); }
}

function openSyncPair(base) {
  const srcRoot = path.join(base, 'src'), dstRoot = path.join(base, 'dst');
  const src = openPluginDatabase(srcRoot, { owner: randomUUID(), deviceGuid: randomUUID(), timeZone: 'UTC', now: () => now });
  const dst = openPluginDatabase(dstRoot, { owner: randomUUID(), deviceGuid: randomUUID(), timeZone: 'UTC', now: () => now });
  return { srcRoot, dstRoot, src, dst, close() { src.close(); dst.close(); } };
}

test('replacing an old day keeps the local day when it holds requests the remote copy lacks', async t => {
  const pair = openSyncPair(await directory(t));
  const guid = randomUUID();
  const oldAt = now - 45 * 86_400_000;
  try {
    pair.src.register(guid, 'linux', 'UTC');
    pair.src.view(guid).commitSource('s', 'v1', [syncRecord('r1', oldAt), syncRecord('r2', oldAt + 1), syncRecord('r3', oldAt + 2)], now);
    pair.dst.register(guid, 'linux', 'UTC');
    pair.dst.view(guid).commitSource('s', 'v1', [syncRecord('r1', oldAt), syncRecord('r4-local-only', oldAt + 3)], now);
    dropDetailsForDay(pair.srcRoot, syncDay(oldAt));
    dropDetailsForDay(pair.dstRoot, syncDay(oldAt));
    await mergeFromDatabaseFile(pair.dst, pluginDatabasePath(pair.srcRoot), { localGuid: pair.dst.deviceGuid });
    assert.deepEqual(deviceSeenIds(pair.dstRoot, guid), ['r1', 'r4-local-only']);
  } finally { pair.close(); }
});

test('details already pruned beyond 32 days are never pulled back from a remote copy', async t => {
  const pair = openSyncPair(await directory(t));
  const guid = randomUUID();
  const oldAt = now - 40 * 86_400_000;
  try {
    for (const db of [pair.src, pair.dst]) {
      db.register(guid, 'linux', 'UTC');
      db.view(guid).commitSource('s', 'v1', [syncRecord('o1', oldAt), syncRecord('o2', oldAt + 1)], now);
    }
    dropDetailsForDay(pair.dstRoot, syncDay(oldAt));
    const plans = planDeviceSync(pair.dst.syncManifest().devices, readDatabaseSyncManifest(pluginDatabasePath(pair.srcRoot)).devices, { now });
    assert.deepEqual(plans, []);
    await mergeFromDatabaseFile(pair.dst, pluginDatabasePath(pair.srcRoot), { localGuid: pair.dst.deviceGuid });
    assert.equal(pair.dst.dayDetailCount(guid, syncDay(oldAt)), 0);
  } finally { pair.close(); }
});

test('a failed pull followed by a successful push still pulls the peer on the next cycle', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini');
  const owner1 = randomUUID();
  seedLocalDeviceData(pc1, owner1, [syncRecord('pc1-a', now - 3000)]);
  seedLocalDeviceData(mini, randomUUID(), [syncRecord('mini-a', now - 2000)]);
  let failures = 0;
  const p1 = await makeTestCollection(pc1, {
    routes: miniOnlyRoute, hosts: { 'mini.local': mini },
    store: new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]),
    onRemoteCall: (_, method) => {
      if (method === 'syncManifest' && failures < 2) { failures += 1; throw new Error('transient ssh hiccup'); }
    }
  });
  try {
    p1.start();
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 2);
    assert.equal(failures, 2);
    assert.equal(p1.summary().windows.past365.tokens, 1400);
  } finally { await p1.close(); }
});

test('equal request counts with different request IDs on the same day are detected and merged', async t => {
  const pair = openSyncPair(await directory(t));
  const guid = randomUUID();
  const at = now - 2 * 86_400_000;
  try {
    pair.src.register(guid, 'linux', 'UTC');
    pair.src.view(guid).commitSource('projA', 'v1', [syncRecord('shared', at + 100), syncRecord('only-remote', at)], now);
    pair.dst.register(guid, 'linux', 'UTC');
    pair.dst.view(guid).commitSource('projB', 'v1', [syncRecord('shared', at + 100), syncRecord('only-local', at + 50)], now);
    const plans = planDeviceSync(pair.dst.syncManifest().devices, readDatabaseSyncManifest(pluginDatabasePath(pair.srcRoot)).devices, { now });
    assert.equal(plans.length, 1);
    await mergeFromDatabaseFile(pair.dst, pluginDatabasePath(pair.srcRoot), { localGuid: pair.dst.deviceGuid });
    assert.deepEqual(deviceSeenIds(pair.dstRoot, guid), ['only-local', 'only-remote', 'shared']);
  } finally { pair.close(); }
});

test('a peer re-merging our pushes costs only a device digest, with no day or row fetches', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini');
  const owner1 = randomUUID(), ownerMini = randomUUID();
  seedLocalDeviceData(pc1, owner1, [syncRecord('pc1-a', now - 5000)]);
  seedLocalDeviceData(mini, ownerMini, [syncRecord('mini-a', now - 4000)]);
  let scans = 0;
  const liveParser = {
    async *readSince() {
      scans += 1;
      yield { key: 'live', stamp: 'v' + scans, records: Array.from({ length: scans }, (_, i) => syncRecord('live-' + i, now - 60_000 + i)) };
    }
  };
  const calls = new Map();
  const p1 = await makeTestCollection(pc1, {
    routes: miniOnlyRoute, hosts: { 'mini.local': mini }, parser: liveParser,
    store: new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]),
    onRemoteCall: (_, method) => calls.set(method, (calls.get(method) ?? 0) + 1)
  });
  const pMini = await makeTestCollection(mini, { store: new Map([['tps:database-primary', ownerMini], ['tps:replica-sync-enabled', false]]) });
  try {
    p1.start();
    pMini.start();
    await waitFor(() => (calls.get('replicaEnd') ?? 0) >= 2 && p1.summary()?.windows?.past365?.requests >= 2);
    const before = { days: calls.get('syncDeviceDays') ?? 0, rows: calls.get('syncExport') ?? 0, pushes: calls.get('replicaEnd') ?? 0, digests: calls.get('syncManifest') ?? 0 };
    await delay(1200);
    assert.ok((calls.get('replicaEnd') ?? 0) - before.pushes >= 3, 'pushes continue while local data grows');
    assert.ok((calls.get('syncManifest') ?? 0) - before.digests >= 1, 'Mini re-merged our pushes, so digests were requested');
    assert.equal((calls.get('syncDeviceDays') ?? 0) - before.days, 0, 'no per-day fetch for our own echoed device');
    assert.equal((calls.get('syncExport') ?? 0) - before.rows, 0, 'no row fetch for our own echoed device');
  } finally { await Promise.all([p1.close(), pMini.close()]); }
});

test('a device with unique history is imported even when half of its samples overlap another device', async t => {
  const pair = openSyncPair(await directory(t));
  const active = randomUUID(), old = randomUUID();
  const at = now - 3 * 86_400_000;
  const overlap = Array.from({ length: 20 }, (_, i) => syncRecord('a' + String(i).padStart(2, '0'), at + i));
  const unique = Array.from({ length: 20 }, (_, i) => syncRecord('z' + String(i).padStart(2, '0'), at + 100 + i));
  try {
    pair.src.register(old, 'linux', 'UTC');
    pair.src.view(old).commitSource('s', 'v1', [...overlap, ...unique], now);
    pair.dst.register(active, 'linux', 'UTC');
    pair.dst.view(active).commitSource('s', 'v1', overlap, now);
    const result = await mergeFromDatabaseFile(pair.dst, pluginDatabasePath(pair.srcRoot), { localGuid: pair.dst.deviceGuid });
    assert.equal(result.devicesMerged, 1);
    assert.equal(deviceSeenIds(pair.dstRoot, old).length, 40);
    assert.deepEqual(pair.dst.pruneDuplicateDevices(new Set([active])), []);
  } finally { pair.close(); }
});

async function copyDatabaseAsReplica(fromRoot, toRoot, owner, settings = {}) {
  const target = replicaDatabasePath(toRoot, owner);
  await mkdir(path.dirname(target), { recursive: true });
  const src = new DatabaseSync(pluginDatabasePath(fromRoot), { readOnly: true });
  try { src.prepare('VACUUM INTO ?').run(target); } finally { src.close(); }
  const out = new DatabaseSync(target);
  try {
    for (const [key, value] of Object.entries(settings)) out.prepare('INSERT OR REPLACE INTO settings VALUES (?, ?)').run(key, JSON.stringify(value));
  } finally { out.close(); }
}

test('synced devices reach the leaderboard only when they name the signed-in account', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), pc2 = path.join(base, 'pc2'), pc3 = path.join(base, 'pc3'), mini = path.join(base, 'mini');
  const owner1 = randomUUID(), owner2 = randomUUID(), owner3 = randomUUID();
  const { guid: pc1Guid } = seedLocalDeviceData(pc1, owner1, [syncRecord('pc1-a', now - 4000)]);
  const { guid: strangerGuid } = seedLocalDeviceData(pc2, owner2, [syncRecord('stranger-a', now - 3000)]);
  const { guid: ownGuid } = seedLocalDeviceData(pc3, owner3, [syncRecord('own-a', now - 2500)]);
  const { guid: miniGuid } = seedLocalDeviceData(mini, randomUUID(), [syncRecord('mini-a', now - 2000)]);
  await copyDatabaseAsReplica(pc2, mini, owner2);
  await copyDatabaseAsReplica(pc3, mini, owner3, { ['account:' + ownGuid]: 47 });
  const uploads = [];
  const p1 = await makeTestCollection(pc1, {
    routes: miniOnlyRoute, hosts: { 'mini.local': mini },
    store: new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]),
    fetcher: async (url, options) => {
      if (url.endsWith('/packets')) uploads.push(JSON.parse(options.body));
      return Response.json({ ok: true });
    }
  });
  try {
    p1.start();
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 4);
    p1.setCredential({ accountId: 47, token: randomBytes(32).toString('base64url') });
    await waitFor(() => [pc1Guid, miniGuid, ownGuid].every(g => uploads.some(u => u.deviceGuid === g)));
    await delay(300);
    const relayed = new Set(uploads.map(u => u.deviceGuid));
    assert.ok(relayed.has(pc1Guid) && relayed.has(miniGuid) && relayed.has(ownGuid));
    assert.equal(relayed.has(strangerGuid), false, 'a synced device without our account is never uploaded');
    assert.equal(p1.summary().windows.past365.requests, 4, 'personal stats still include every device');
    const ownedReplica = await waitFor(() => {
      try {
        const raw = new DatabaseSync(replicaDatabasePath(mini, owner1), { readOnly: true });
        try { return raw.prepare('SELECT value FROM settings WHERE key = ?').get('account:' + pc1Guid)?.value === '47'; }
        finally { raw.close(); }
      } catch { return false; }
    });
    assert.ok(ownedReplica, 'our replica carries our account so peers can tell whose usage it is');
  } finally { await p1.close(); }
});

test('concurrent merges of the same missing device keep rollups equal to requests', async t => {
  const base = await directory(t);
  const a = path.join(base, 'a'), b = path.join(base, 'b'), dst = path.join(base, 'dst');
  const x = randomUUID();
  const at = now - 3_600_000;
  for (const [root, count] of [[a, 30], [b, 40]]) {
    const db = openPluginDatabase(root, { owner: randomUUID(), deviceGuid: x, timeZone: 'UTC', now: () => now });
    try {
      db.register(x, 'linux', 'UTC');
      db.view(x).commitSource('seed', 'v1', Array.from({ length: count }, (_, i) => syncRecord('r' + i, at + i)), now);
    } finally { db.close(); }
  }
  const db = openPluginDatabase(dst, { owner: randomUUID(), deviceGuid: randomUUID(), timeZone: 'UTC', now: () => now });
  try {
    await Promise.all([
      mergeFromDatabaseFile(db, pluginDatabasePath(b), { localGuid: db.deviceGuid, batchSize: 5 }),
      mergeFromDatabaseFile(db, pluginDatabasePath(a), { localGuid: db.deviceGuid, batchSize: 5 })
    ]);
    const raw = new DatabaseSync(pluginDatabasePath(dst), { readOnly: true });
    try {
      const seen = raw.prepare('SELECT COUNT(*) AS n FROM seen WHERE id>=? AND id<?').get(x + '\x1f', x + '\x20').n;
      const rollup = raw.prepare('SELECT counters FROM buckets WHERE kind=0 AND project>=? AND project<?').all(x + '\x1f', x + '\x20')
        .reduce((sum, row) => sum + JSON.parse(row.counters)[0], 0);
      assert.equal(seen, 40);
      assert.equal(rollup, 40);
    } finally { raw.close(); }
  } finally { db.close(); }
});

test('merging a new device sends peers a delta instead of rebuilding the whole replica', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), pc2 = path.join(base, 'pc2'), mini = path.join(base, 'mini');
  const owner1 = randomUUID(), owner2 = randomUUID();
  seedLocalDeviceData(pc1, owner1, [syncRecord('pc1-a', now - 3000)]);
  seedLocalDeviceData(pc2, owner2, Array.from({ length: 30 }, (_, i) => syncRecord('pc2-' + i, now - 60_000 + i)));
  seedLocalDeviceData(mini, randomUUID(), [syncRecord('mini-a', now - 1000)]);
  const modes = [];
  const p1 = await makeTestCollection(pc1, {
    routes: miniOnlyRoute, hosts: { 'mini.local': mini },
    store: new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]),
    onRemoteCall: (_, method, data) => { if (method === 'replicaBegin') modes.push(data.mode); }
  });
  try {
    p1.start();
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 2 && modes.length >= 1);
    await delay(200);
    const before = modes.length;
    await copyDatabaseAsReplica(pc2, pc1, owner2);
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 32);
    await waitFor(() => modes.length > before);
    const replicaDevices = await waitFor(() => {
      const raw = new DatabaseSync(replicaDatabasePath(mini, owner1), { readOnly: true });
      try { return Object.keys(JSON.parse(raw.prepare("SELECT value FROM settings WHERE key='sources'").get().value)).length === 3; }
      finally { raw.close(); }
    });
    assert.ok(replicaDevices, 'the new device reached the peer replica');
    assert.deepEqual([...new Set(modes.slice(before))], ['delta']);
  } finally { await p1.close(); }
});

test('a stale device GUID is still recognised when a newer parser rewrote fields of the same requests', async t => {
  const pair = openSyncPair(await directory(t));
  const active = randomUUID(), stale = randomUUID();
  const at = now - 2 * 86_400_000;
  const ids = Array.from({ length: 20 }, (_, i) => 'req-' + String(i).padStart(2, '0'));
  try {
    pair.src.register(stale, 'linux', 'UTC');
    pair.src.view(stale).commitSource('old-parser', 'v1', ids.map((id, i) => syncRecord(id, at + i, 90)), now);
    pair.dst.register(active, 'linux', 'UTC');
    pair.dst.view(active).commitSource('new-parser', 'v1', [...ids.map((id, i) => syncRecord(id, at + i + 5, 100)), syncRecord('req-new', at + 99)], now);
    const result = await mergeFromDatabaseFile(pair.dst, pluginDatabasePath(pair.srcRoot), { localGuid: pair.dst.deviceGuid });
    assert.equal(result.devicesMerged, 0, 'the old copy of the same machine is not imported again');
    assert.deepEqual(pair.dst.devices(), [active]);
    pair.dst.register(stale, 'linux', 'UTC');
    pair.dst.view(stale).commitSource('old-parser', 'v1', ids.map((id, i) => syncRecord(id, at + i, 90)), now);
    assert.deepEqual(pair.dst.pruneDuplicateDevices(new Set()), [stale]);
  } finally { pair.close(); }
});

test('a lost local database is recovered from our own backup on the peer, and the backup is never overwritten first', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini');
  const owner1 = randomUUID();
  seedLocalDeviceData(pc1, owner1, [syncRecord('pc1-old-1', now - 5000), syncRecord('pc1-old-2', now - 4000)]);
  seedLocalDeviceData(mini, randomUUID(), [syncRecord('mini-a', now - 3000)]);
  const backupRequests = () => {
    try {
      const raw = new DatabaseSync(replicaDatabasePath(mini, owner1), { readOnly: true });
      try { return raw.prepare("SELECT COUNT(*) AS n FROM seen WHERE substr(day,-1)<>'~'").get().n; } finally { raw.close(); }
    } catch { return null; }
  };
  const store = new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]);
  let p1 = await makeTestCollection(pc1, { routes: miniOnlyRoute, hosts: { 'mini.local': mini }, store });
  try {
    p1.start();
    await waitFor(() => backupRequests() === 3);
  } finally { await p1.close(); }
  for (const suffix of ['', '-wal', '-shm']) await rm(pluginDatabasePath(pc1) + suffix, { force: true });
  let lowest = Infinity;
  p1 = await makeTestCollection(pc1, {
    routes: miniOnlyRoute, hosts: { 'mini.local': mini }, store,
    onRemoteCall: () => { const n = backupRequests(); if (n !== null) lowest = Math.min(lowest, n); }
  });
  try {
    p1.start();
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 3);
    assert.equal(p1.summary().windows.past365.tokens, 2100, 'PC-1 history and the Mini device are both recovered');
    await waitFor(() => backupRequests() === 3 && lowest !== Infinity);
    await delay(300);
    assert.equal(lowest, 3, 'the backup on Mini never shrank while recovering');
    assert.equal(backupRequests(), 3);
  } finally { await p1.close(); }
});

test('startup does not wait for a large first merge of replicas pushed to this machine', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), other = path.join(base, 'other');
  const owner1 = randomUUID(), owner2 = randomUUID();
  seedLocalDeviceData(pc1, owner1, [syncRecord('pc1-a', now - 5000)]);
  seedLocalDeviceData(other, owner2, Array.from({ length: 20000 }, (_, i) => syncRecord('big-' + i, now - 20 * 86_400_000 + i * 1000)));
  await copyDatabaseAsReplica(other, pc1, owner2);
  const startedAt = Date.now();
  const p1 = await makeTestCollection(pc1, { store: new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', false]]) });
  const startupMs = Date.now() - startedAt;
  try {
    p1.start();
    assert.ok(startupMs < 500, `startup took ${startupMs} ms`);
    assert.ok(await waitFor(() => p1.summary()?.windows?.past365?.requests === 20001, 15000), 'the merge finishes in the background');
  } finally { await p1.close(); }
});

test('disjoint history days and same-day earlier gaps merge accurately while subsets transfer zero details', async t => {
  const pair = openSyncPair(await directory(t));
  const day1 = now - 2 * 86_400_000;
  const day2 = now - 86_400_000;
  const devDisjoint = randomUUID(), devSmaller = randomUUID(), devGap = randomUUID(), devSubset = randomUUID();
  try {
    // Disjoint days: dst has Day 2 (10 reqs), src has Day 1 (5 reqs).
    pair.dst.register(devDisjoint, 'linux', 'UTC');
    pair.dst.view(devDisjoint).commitSource('s2', 'v1', Array.from({ length: 10 }, (_, i) => syncRecord('d2-' + i, day2 + i * 1000)), now);
    pair.src.register(devDisjoint, 'linux', 'UTC');
    pair.src.view(devDisjoint).commitSource('s1', 'v1', Array.from({ length: 5 }, (_, i) => syncRecord('d1-' + i, day1 + i * 1000)), now);

    // Same day where src has fewer and older requests than dst, but holds R1 missing from dst.
    pair.dst.register(devSmaller, 'linux', 'UTC');
    pair.dst.view(devSmaller).commitSource('s', 'v1', [syncRecord('R2', day2 + 2000), syncRecord('R3', day2 + 3000), syncRecord('R4', day2 + 4000)], now);
    pair.src.register(devSmaller, 'linux', 'UTC');
    pair.src.view(devSmaller).commitSource('s', 'v1', [syncRecord('R1', day2 + 1000), syncRecord('R2', day2 + 2000)], now);

    // Same day where src has both an earlier missing request R3 and a newer request R5.
    pair.dst.register(devGap, 'linux', 'UTC');
    pair.dst.view(devGap).commitSource('s', 'v1', [syncRecord('R1', day2 + 1000), syncRecord('R2', day2 + 2000), syncRecord('R4', day2 + 4000)], now);
    pair.src.register(devGap, 'linux', 'UTC');
    pair.src.view(devGap).commitSource('s', 'v1', [syncRecord('R1', day2 + 1000), syncRecord('R3', day2 + 3000), syncRecord('R4', day2 + 4000), syncRecord('R5', day2 + 5000)], now);

    // Strict subset: dst has 5 reqs, src has only 3 of the same reqs.
    pair.dst.register(devSubset, 'linux', 'UTC');
    pair.dst.view(devSubset).commitSource('s', 'v1', Array.from({ length: 5 }, (_, i) => syncRecord('sub-' + i, day2 + i * 1000)), now);
    pair.src.register(devSubset, 'linux', 'UTC');
    pair.src.view(devSubset).commitSource('s', 'v1', Array.from({ length: 3 }, (_, i) => syncRecord('sub-' + i, day2 + i * 1000)), now);

    const fileSrc = pluginDatabasePath(pair.srcRoot);
    const subsetExports = [];
    await syncFromSource(pair.dst, readDatabaseSyncManifest(fileSrc, { includeDays: false }), {
      fetchDeviceDays: guid => readDatabaseSyncManifest(fileSrc, { guids: [guid] })?.devices?.[guid] ?? null,
      fetchBatch: req => {
        if (req.guid === devSubset) subsetExports.push(req.kind);
        return exportDatabaseDeviceBatch(fileSrc, req);
      },
      localGuid: pair.dst.deviceGuid, allowLocal: true, now
    });

    assert.equal(deviceSeenIds(pair.dstRoot, devDisjoint).length, 15);
    assert.deepEqual(deviceSeenIds(pair.dstRoot, devSmaller), ['R1', 'R2', 'R3', 'R4']);
    assert.deepEqual(deviceSeenIds(pair.dstRoot, devGap), ['R1', 'R2', 'R3', 'R4', 'R5']);
    assert.deepEqual(subsetExports, ['day_seen'], 'strict subset checks IDs only and transfers zero details');
  } finally { pair.close(); }
});

test('an interrupted full import never double-counts when the device registers directly later', async t => {
  const pair = openSyncPair(await directory(t));
  const remoteGuid = randomUUID();
  const at = now - 5000;
  try {
    pair.src.register(remoteGuid, 'darwin', 'UTC');
    pair.src.view(remoteGuid).commitSource('s1', 'v1', [syncRecord('M1', at), syncRecord('M2', at + 1000)], now);
    const fileSrc = pluginDatabasePath(pair.srcRoot);
    await assert.rejects(() => syncFromSource(pair.dst, readDatabaseSyncManifest(fileSrc, { includeDays: false }), {
      fetchDeviceDays: guid => readDatabaseSyncManifest(fileSrc, { guids: [guid] })?.devices?.[guid] ?? null,
      fetchBatch: req => {
        if (req.kind === 'full_seen') throw new Error('network dropped');
        return exportDatabaseDeviceBatch(fileSrc, req);
      },
      localGuid: pair.dst.deviceGuid, allowLocal: true, now
    }));
    pair.dst.register(remoteGuid, 'darwin', 'UTC');
    pair.dst.view(remoteGuid).commitSource('s1', 'v1', [syncRecord('M1', at), syncRecord('M2', at + 1000)], now);
    const total = pair.dst.view(remoteGuid).buckets(0).reduce((sum, b) => sum + b.counters[0], 0);
    assert.equal(total, 2, 'orphan buckets from the interrupted import were cleared before direct registration');
  } finally { pair.close(); }
});

test('incomplete sync-state headers and transient remote read errors are retried instead of cached', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini');
  const owner1 = randomUUID(), ownerMini = randomUUID();
  seedLocalDeviceData(pc1, owner1, [syncRecord('p1', now - 5000)]);
  seedLocalDeviceData(mini, ownerMini, [syncRecord('m1', now - 4000)]);

  // Simulate a transient lock that recorded complete:false in sync-state.json without changing file stats.
  const state1 = await refreshSyncStateConfig(mini);
  state1.files.primary.complete = false;
  state1.files.primary.owner = null;
  await writeFile(syncStatePath(mini), JSON.stringify(state1, null, 2));
  const state2 = await refreshSyncStateConfig(mini);
  assert.equal(state2.files.primary.complete, true, 'incomplete header cache is re-checked on next refresh');

  // A transient syncManifest failure must fail the pull so sync-peers.json is not poisoned.
  let failManifest = true;
  const p1 = await makeTestCollection(pc1, {
    routes: miniOnlyRoute, hosts: { 'mini.local': mini },
    store: new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]),
    onRemoteCall: (_, method) => {
      if (method === 'syncManifest' && failManifest) {
        failManifest = false;
        throw new Error('Source database temporarily unavailable');
      }
    }
  });
  try {
    p1.start();
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 2, 10000);
    assert.equal(p1.summary().windows.past365.requests, 2);
  } finally { await p1.close(); }
});

test('replaceDeviceDay keeps local details and mergeDeviceDetails never downgrades a richer record', async t => {
  const pair = openSyncPair(await directory(t));
  const guid = randomUUID();
  const at = now - 5000;
  const day = calendarFor('UTC').day(at);
  try {
    pair.dst.register(guid, 'linux', 'UTC');
    pair.dst.view(guid).commitSource('s1', 'v1', [
      { ...syncRecord('R1', at, 300), durationMs: 800, firstTokenMs: 120 },
      { ...syncRecord('R3', at + 1000, 500), model: 'claude-opus-4-6', durationMs: 900, firstTokenMs: 150 }
    ], now);
    const prefix = guid + '\x1f';
    const keyOf = id => prefix + JSON.stringify(['codex', id]);
    pair.dst.replaceDeviceDay(guid, day, {
      seen: [[keyOf('R1'), day], [keyOf('R2'), day], [keyOf('R3'), day]],
      details: [],
      buckets: []
    }, { platform: 'linux', timeZone: 'UTC', publishedAt: now });
    assert.equal(pair.dst.view(guid).details().length, 2, 'existing local details survive a day replace with fewer details');

    // Poorer remote record must not downgrade R3, while a richer record still upgrades it.
    const poorer = { ...syncRecord('R3', at + 1000, 100), model: 'claude-opus' };
    pair.dst.mergeDeviceDetails(guid, [[keyOf('R3'), day, at + 1000, JSON.stringify(poorer)]], { platform: 'linux', timeZone: 'UTC' });
    assert.equal(pair.dst.view(guid).details().find(r => r.id === 'R3').freshInputTokens, 500);

    const richer = { ...syncRecord('R3', at + 1000, 800), model: 'claude-opus-4-6', durationMs: 1100, firstTokenMs: 150 };
    pair.dst.mergeDeviceDetails(guid, [[keyOf('R3'), day, at + 1000, JSON.stringify(richer)]], { platform: 'linux', timeZone: 'UTC' });
    assert.equal(pair.dst.view(guid).details().find(r => r.id === 'R3').freshInputTokens, 800);
  } finally { pair.close(); }
});

test('a same-generation rollback never overwrites a newer peer backup if merging that backup fails', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini');
  const owner1 = randomUUID();
  seedLocalDeviceData(pc1, owner1, [syncRecord('old-1', now - 8000)]);
  seedLocalDeviceData(mini, randomUUID(), [syncRecord('mini-1', now - 7000)]);
  const store = new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]);

  // Snapshot an older revision of PC-1's primary DB, then grow PC-1 and sync to Mini.
  const olderSnapshot = path.join(base, 'older.db');
  const backupReqs = () => {
    try {
      const raw = new DatabaseSync(replicaDatabasePath(mini, owner1), { readOnly: true });
      try { return raw.prepare("SELECT COUNT(*) AS n FROM seen WHERE substr(day,-1)<>'~'").get().n; } finally { raw.close(); }
    } catch { return null; }
  };
  let p1 = await makeTestCollection(pc1, { routes: miniOnlyRoute, hosts: { 'mini.local': mini }, store });
  try {
    p1.start();
    await waitFor(() => backupReqs() === 2);
  } finally { await p1.close(); }
  // Save the revision-after-first-sync copy (same generation, 2 requests).
  const snapConn = new DatabaseSync(pluginDatabasePath(pc1), { readOnly: true });
  try { snapConn.prepare('VACUUM INTO ?').run(olderSnapshot); } finally { snapConn.close(); }
  // Add a 3rd request on PC-1 and sync to Mini so Mini's backup is ahead (3 requests, same generation).
  const growDb = openPluginDatabase(pc1, { owner: owner1, timeZone: 'UTC', now: () => now });
  try { growDb.view(growDb.deviceGuid).commitSource('grow', 'v2', [syncRecord('newer-2', now - 2000)], now); }
  finally { growDb.close(); }
  p1 = await makeTestCollection(pc1, { routes: miniOnlyRoute, hosts: { 'mini.local': mini }, store });
  try {
    p1.start();
    await waitFor(() => backupReqs() === 3);
  } finally { await p1.close(); }

  // Roll PC-1 back to the older snapshot of the SAME generation while blocking syncManifest at first.
  for (const suffix of ['', '-wal', '-shm']) await rm(pluginDatabasePath(pc1) + suffix, { force: true });
  await copyFile(olderSnapshot, pluginDatabasePath(pc1));
  let blockPull = true;
  let stageWhileBlocked = false;
  p1 = await makeTestCollection(pc1, {
    routes: miniOnlyRoute, hosts: { 'mini.local': mini }, store,
    onRemoteCall: (_, method, data) => {
      if (method === 'syncManifest' && blockPull) throw new Error('temporary pull failure');
      if (method === 'replicaBegin' && data?.mode === 'stage' && blockPull) stageWhileBlocked = true;
    }
  });
  try {
    p1.start();
    await delay(500);
    assert.equal(stageWhileBlocked, false, 'refuses to replace newer same-generation backup while pull fails');
    assert.equal(backupReqs(), 3, 'peer backup stays intact');
    blockPull = false;
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 3, 10000);
    assert.equal(backupReqs(), 3, 'newer request recovered from same-generation backup');
  } finally { await p1.close(); }
});

test('a same-generation ahead replica still rebuilds via stage even if backup recovery bumps local revision past it', async t => {
  const dir = await directory(t);
  const owner = randomUUID(), dev = randomUUID();
  const db = openPluginDatabase(dir, { owner, deviceGuid: dev, timeZone: 'UTC', now: () => now });
  try {
    const gen = db.setting('generation');
    db.register(dev, 'linux', 'UTC');
    const modes = [];
    const sync = createReplicaSync({
      db, every: 0,
      targets: () => [{ id: 'peer-1', collector: {} }],
      send: async (_c, method, data) => {
        if (method === 'replicaStatus') {
          return {
            exists: true, owner, generation: gen, revision: 2, syncCursor: null, syncBase: null,
            syncState: { fingerprint: 'x', files: {} }
          };
        }
        if (method === 'replicaBegin') {
          modes.push({ mode: data.mode, replace: data.replace });
          return { alreadyReady: true, revision: db.setting('revision', 0) };
        }
        return {};
      },
      onRemoteSyncState: async () => {
        // Recovery bumps local revision from 1 to 4 (past remote.revision=2).
        for (let i = 0; i < 3; i++) db.view(dev).commitSource('r' + i, 'v1', [syncRecord('rec-' + i, now - 1000 + i)], now);
      },
      canReplace: async () => true
    });
    sync.tick();
    await waitFor(() => modes.length > 0);
    await sync.close();
    assert.deepEqual(modes[0], { mode: 'stage', replace: true });
  } finally { db.close(); }
});

test('an initially empty replicas folder never disables recovering local history from a later peer replica', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), other = path.join(base, 'other');
  const owner1 = randomUUID(), owner2 = randomUUID();
  const { guid: guid1 } = seedLocalDeviceData(pc1, owner1, [syncRecord('lost-local-1', now - 8000), syncRecord('lost-local-2', now - 7000)]);
  seedLocalDeviceData(other, owner2, [syncRecord('other-1', now - 6000)]);
  // Merge pc1 into other so other holds pc1's lost history, then wipe pc1's DB.
  const otherDb = openPluginDatabase(other, { owner: owner2, timeZone: 'UTC', now: () => now });
  try { await mergeFromDatabaseFile(otherDb, pluginDatabasePath(pc1), { localGuid: otherDb.deviceGuid, now }); }
  finally { otherDb.close(); }
  for (const suffix of ['', '-wal', '-shm']) await rm(pluginDatabasePath(pc1) + suffix, { force: true });

  // Start pc1 with an empty replicas/ folder first so sync-peers.json writes local-replicas with {}.
  const p1 = await makeTestCollection(pc1, { store: new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', false]]) });
  try {
    p1.start();
    await waitFor(async () => (await readSyncPeersConfig(pc1)).peers['local-replicas']?.fingerprint === '{}');
    // Now peer pushes its replica containing pc1's lost local history.
    await copyDatabaseAsReplica(other, pc1, owner2);
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 3, 10000);
    assert.deepEqual(deviceSeenIds(pc1, guid1), ['lost-local-1', 'lost-local-2']);
  } finally { await p1.close(); }
});

test('setTimeZone leaves stored device rows untouched while projecting reports, and cross-timezone old pruned days never double-count', async t => {
  const base = await directory(t);
  const rootA = path.join(base, 'a'), rootB = path.join(base, 'b');
  const shared = randomUUID();
  // 20:00Z on day-2 is day-2 in UTC and day-1 in Asia/Shanghai.
  const recentMidnight = Date.UTC(2026, 11, 6, 20, 0, 0);
  const oldMidnight = Date.UTC(2026, 9, 24, 20, 0, 0);
  const testNow = Date.UTC(2026, 11, 8, 12, 0, 0);

  const dbA = openPluginDatabase(rootA, { owner: randomUUID(), deviceGuid: randomUUID(), timeZone: 'UTC', now: () => testNow });
  const dbB = openPluginDatabase(rootB, { owner: randomUUID(), deviceGuid: randomUUID(), timeZone: 'Asia/Shanghai', now: () => testNow });
  try {
    dbA.register(shared, 'linux', 'UTC');
    dbA.view(shared).commitSource('s1', 'v1', [syncRecord('tz-recent', recentMidnight, 200)], testNow);
    assert.equal(dbA.setTimeZone('Asia/Shanghai'), true);
    assert.equal(dbA.calendar.timeZone, 'Asia/Shanghai');
    const rawA = new DatabaseSync(pluginDatabasePath(rootA), { readOnly: true });
    try {
      const prefix = shared + '\x1f';
      const det = rawA.prepare('SELECT day FROM details WHERE id>=? AND id<?').get(prefix, shared + '\x20');
      const seen = rawA.prepare('SELECT day FROM seen WHERE id>=? AND id<?').get(prefix, shared + '\x20');
      assert.equal(det.day, '2026-12-06', 'details.day stays in original device timezone without rewriting DB');
      assert.equal(seen.day, '2026-12-06', 'seen.day stays in original device timezone without rewriting DB');
    } finally { rawA.close(); }
    const reportA = makeLeaderboardPacket(dbA.view(shared), 1, testNow, dbA.calendar);
    assert.equal(reportA.timeZone, 'Asia/Shanghai');
    assert.deepEqual(reportA.daily, [['2026-12-07', 800]]);

    // Cross-timezone old pruned day (>32d) with 0 details must not double-count across adjacent days.
    const oldDev = randomUUID();
    dbA.register(oldDev, 'linux', 'UTC');
    dbA.view(oldDev).commitSource('o', 'v1', [syncRecord('old-1', oldMidnight, 100)], testNow);
    const fixA = new DatabaseSync(pluginDatabasePath(rootA));
    try { fixA.prepare('DELETE FROM details WHERE id>=? AND id<?').run(oldDev + '\x1f', oldDev + '\x20'); } finally { fixA.close(); }
    dbB.register(oldDev, 'linux', 'Asia/Shanghai');
    dbB.view(oldDev).commitSource('o', 'v1', [syncRecord('old-1', oldMidnight, 100), syncRecord('old-2', oldMidnight + 3600_000, 100)], testNow);
    const fixB = new DatabaseSync(pluginDatabasePath(rootB));
    try { fixB.prepare('DELETE FROM details WHERE id>=? AND id<?').run(oldDev + '\x1f', oldDev + '\x20'); } finally { fixB.close(); }
    await mergeFromDatabaseFile(dbA, pluginDatabasePath(rootB), { localGuid: dbA.deviceGuid, now: testNow });
    const reqs = dbA.view(oldDev).buckets(0).reduce((s, b) => s + b.counters[0], 0);
    assert.equal(reqs, 1, 'refuses un-reprojected cross-timezone old day buckets that would double-count');
  } finally { dbA.close(); dbB.close(); }
});

test('3-node triangle sync propagates streaming token upgrades, aliases, and account metadata to a fixed point', async t => {
  const base = await directory(t);
  const roots = ['a', 'b', 'c'].map(n => path.join(base, n));
  const guids = [randomUUID(), randomUUID(), randomUUID()];
  const dev4 = randomUUID();
  const d1 = now - 3 * 86_400_000, d3 = now - 86_400_000;
  const dbs = roots.map((r, i) => openPluginDatabase(r, { owner: randomUUID(), deviceGuid: guids[i], timeZone: 'UTC', now: () => now }));
  try {
    for (let i = 0; i < 3; i++) dbs[i].register(guids[i], 'linux', 'UTC');
    dbs[0].register(dev4, 'win32', 'UTC');
    dbs[0].view(dev4).commitSource('w', '1', [
      { ...syncRecord('w4', d3 + 4000, 200), alternateId: 'w4-alt' }
    ], now);
    dbs[1].register(dev4, 'win32', 'UTC');
    dbs[1].view(dev4).commitSource('w', '1', [
      syncRecord('w2', d1 + 2000, 100),
      { ...syncRecord('w4', d3 + 4000, 500), alternateId: 'w4-alt' }
    ], now);
    dbs[1].saveSetting('account:' + dev4, 99, undefined, { sync: true });
    dbs[1].saveSetting('published:' + dev4, now + 5000, undefined, { sync: true });
    dbs[2].register(dev4, 'win32', 'UTC');
    dbs[2].view(dev4).commitSource('w', '1', [syncRecord('w5', d3 + 1000, 100)], now);

    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 3; i++) {
        await mergeFromDatabaseFile(dbs[i], pluginDatabasePath(roots[(i + 1) % 3]), { localGuid: guids[i], allowLocal: false, now });
      }
    }
    for (let i = 0; i < 3; i++) {
      const raw = new DatabaseSync(pluginDatabasePath(roots[i]), { readOnly: true });
      try {
        const primary = raw.prepare("SELECT id FROM seen WHERE id>=? AND id<? AND substr(day,-1)<>'~'").all(dev4 + '\x1f', dev4 + '\x20')
          .map(r => JSON.parse(r.id.slice(dev4.length + 1)).at(-1)).sort();
        const aliases = raw.prepare("SELECT id FROM seen WHERE id>=? AND id<? AND substr(day,-1)='~'").all(dev4 + '\x1f', dev4 + '\x20')
          .map(r => JSON.parse(r.id.slice(dev4.length + 1)).at(-1)).sort();
        assert.deepEqual(primary, ['w2', 'w4', 'w5']);
        assert.deepEqual(aliases, ['w4-alt'], 'alias propagated incrementally to all nodes');
      } finally { raw.close(); }
      assert.equal(dbs[i].view(dev4).details().find(r => r.id === 'w4').freshInputTokens, 500, 'richer w4 converged on all nodes');
      assert.equal(dbs[i].setting('account:' + dev4), 99, 'account metadata propagated to all nodes');
      // Alias propagated incrementally so scanning w4-alt does not double-count.
      dbs[i].view(dev4).commitSource('w-alt', '2', [{ ...syncRecord('w4-alt', d3 + 4000, 500), alternateId: 'w4' }], now);
      assert.equal(dbs[i].view(dev4).buckets(0).reduce((s, b) => s + b.counters[0], 0), 3);
    }
    for (let i = 0; i < 3; i++) {
      const res = await mergeFromDatabaseFile(dbs[i], pluginDatabasePath(roots[(i + 1) % 3]), { localGuid: guids[i], allowLocal: false, now });
      assert.equal(res.changed, false, 'reached exact fixed point with no ping-pong');
    }
  } finally { for (const db of dbs) db.close(); }
});

test('sync rejects malformed rows, invalid export limits/IDs, reserved settings, and never retires non-subset duplicates', async t => {
  const pair = openSyncPair(await directory(t));
  const guid = randomUUID();
  const day = calendarFor('UTC').day(now - 5000);
  try {
    pair.src.register(guid, 'linux', 'UTC');
    pair.src.view(guid).commitSource('s', '1', [syncRecord('r1', now - 5000, 100)], now);
    const fileSrc = pluginDatabasePath(pair.srcRoot);

    // limit <= 0 is clamped safely (never infinite loop / LIMIT -1), and huge ids list is rejected.
    const clamped = exportDatabaseDeviceBatch(fileSrc, { guid, kind: 'full_seen', limit: -1 });
    assert.equal(clamped.rows.length, 1);
    assert.throws(() => exportDatabaseDeviceBatch(fileSrc, { guid, kind: 'day_details_by_ids', ids: Array(2001).fill(guid + '\x1fx') }), /Too many/);

    // Malformed counters and wrong day are rejected without crashing view.buckets().
    const prefix = guid + '\x1f';
    pair.dst.replaceDeviceDay(guid, day, {
      seen: [[prefix + '["codex","r1"]', day], [prefix + '["codex","wrong-day"]', '2020-01-01']],
      buckets: [[0, day, 0, prefix + '/p', 'codex', 'm', 'NOT_JSON'], [0, '2020-01-01', 0, prefix + '/p', 'codex', 'm', '[1,1,1,0,0,0,0,0]']],
      details: []
    }, { platform: 'linux', timeZone: 'UTC', publishedAt: now });
    assert.deepEqual(pair.dst.view(guid).buckets(0), [], 'malformed and wrong-day buckets were dropped');

    // pruneDuplicateDevices verifies exact SQL subset: even 1 unique middle request prevents retiring old GUID!
    const oldGuid = randomUUID(), newGuid = randomUUID();
    const sharedIds = Array.from({ length: 40 }, (_, i) => 'k' + String(i).padStart(3, '0'));
    pair.dst.register(oldGuid, 'linux', 'UTC');
    pair.dst.view(oldGuid).commitSource('old', '1', [
      ...sharedIds.map((id, i) => syncRecord(id, now - 60_000 + i)),
      syncRecord('k020-unique-middle', now - 30_000)
    ], now);
    pair.dst.register(newGuid, 'linux', 'UTC');
    pair.dst.view(newGuid).commitSource('new', '1', [
      ...sharedIds.map((id, i) => syncRecord(id, now - 60_000 + i)),
      syncRecord('k999-extra-1', now - 20_000),
      syncRecord('k999-extra-2', now - 10_000)
    ], now);
    assert.deepEqual(pair.dst.pruneDuplicateDevices(new Set([newGuid])), [], 'unique middle request prevented retiring oldGuid');
  } finally { pair.close(); }
});

test('replaceDeviceDay bucket adjustment and alias detail deletion sync cleanly to peer replicas without double-counting', async t => {
  const base = await directory(t);
  const primaryDir = path.join(base, 'primary'), peerDir = path.join(base, 'peer');
  const owner = randomUUID(), dev = randomUUID();
  const at = now - 5000;
  const day = calendarFor('UTC').day(at);
  const db = openPluginDatabase(primaryDir, { owner, deviceGuid: dev, timeZone: 'UTC', now: () => now });
  const remoteOps = createRemoteOperations(peerDir, { parser: { async *readSince() {} } });
  const collector = { request: (method, data) => remoteOps.execute({ method, data }) };
  const sync = createReplicaSync({ db, every: 0, targets: () => [{ id: 'p', collector }] });
  try {
    db.register(dev, 'linux', 'UTC');
    // Local has richer detail R1 (model='claude-opus-4-6', 500 tokens) and a detail under R2-alt.
    const r1Rich = { ...syncRecord('R1', at, 500), model: 'claude-opus-4-6', dataSource: 'claude_desktop_audit' };
    db.view(dev).commitSource('s1', '1', [r1Rich], now);
    sync.tick();
    await waitFor(async () => (await replicaRevision(replicaDatabasePath(peerDir, owner)))?.revision === db.setting('revision', 0));

    // Incoming day replace has superset [R1, R2] with poorer R1 (empty model, 100 tokens, ledger) in its bucket!
    const prefix = dev + '\x1f';
    const keyOf = id => prefix + JSON.stringify(['codex', id]);
    const r1Poor = { ...syncRecord('R1', at, 100), model: '', dataSource: 'claude_desktop_ledger' };
    const r2 = { ...syncRecord('R2', at + 100, 200), model: 'gpt-5' };
    const hourAt = calendarFor('UTC').hour(at);
    const poorCounters = JSON.stringify([1, 100, 600, 0, 0, 1, 30, 0]);
    const r2Counters = JSON.stringify([1, 200, 600, 0, 0, 1, 30, 0]);
    db.replaceDeviceDay(dev, day, {
      seen: [[keyOf('R1'), day], [keyOf('R2'), day], [keyOf('R1-alias'), day + '~']],
      details: [
        [keyOf('R1'), day, at, JSON.stringify(r1Poor)],
        [keyOf('R2'), day, at + 100, JSON.stringify(r2)]
      ],
      buckets: [
        [0, day, 0, prefix + '/project', 'codex', '', poorCounters],
        [1, day, hourAt, prefix + '/project', 'codex', '', poorCounters],
        [0, day, 0, prefix + '/project', 'codex', 'gpt-5', r2Counters],
        [1, day, hourAt, prefix + '/project', 'codex', 'gpt-5', r2Counters]
      ]
    }, { platform: 'linux', timeZone: 'UTC', publishedAt: now });

    // Push delta to peer replica and verify replica has exact same buckets as primary (2 reqs, NOT 3!).
    sync.tick();
    await waitFor(async () => (await replicaRevision(replicaDatabasePath(peerDir, owner)))?.revision === db.setting('revision', 0));
    const repConn = new DatabaseSync(replicaDatabasePath(peerDir, owner), { readOnly: true });
    try {
      const repReqs = repConn.prepare('SELECT counters FROM buckets WHERE kind=0 AND project>=? AND project<?').all(prefix, dev + '\x20')
        .reduce((s, r) => s + JSON.parse(r.counters)[0], 0);
      assert.equal(repReqs, 2, 'peer replica must not re-insert deleted incoming bucket');
      const models = repConn.prepare('SELECT model FROM buckets WHERE kind=0 AND project>=? AND project<? ORDER BY model').all(prefix, dev + '\x20')
        .map(r => r.model);
      assert.deepEqual(models, ['claude-opus-4-6', 'gpt-5']);
    } finally { repConn.close(); }
  } finally {
    await sync.close();
    await remoteOps.close();
    db.close();
  }
});

test('importHistory never overwrites a device already learned via sync, and pruneDuplicateDevices retires identical offline copies', async t => {
  const base = await directory(t);
  const dstDir = path.join(base, 'dst'), legacyDir = path.join(base, 'legacy');
  const dev = randomUUID();
  const dst = openPluginDatabase(dstDir, { owner: randomUUID(), deviceGuid: randomUUID(), timeZone: 'UTC', now: () => now });
  const legacy = openPluginDatabase(legacyDir, { owner: randomUUID(), deviceGuid: dev, timeZone: 'UTC', now: () => now });
  try {
    // Legacy DB has only 1 old request; dst already has dev with 2 modern requests.
    legacy.register(dev, 'linux', 'UTC');
    legacy.view(dev).commitSource('old', '1', [syncRecord('old-1', now - 9000, 50)], now);
    dst.register(dev, 'linux', 'UTC');
    dst.view(dev).commitSource('new', '1', [syncRecord('new-1', now - 3000, 200), syncRecord('new-2', now - 2000, 300)], now);
    assert.equal(dst.importHistory(dev, pluginDatabasePath(legacyDir), 'linux'), false);
    assert.equal(dst.view(dev).details().length, 2, 'modern device data untouched by stale legacy file');

    // Two identical offline duplicate GUIDs (same seen, same latestAt, same publishedAt): deterministic tie-break retires one.
    const dupA = randomUUID(), dupB = randomUUID();
    const recs = [syncRecord('same-1', now - 5000), syncRecord('same-2', now - 4000)];
    for (const g of [dupA, dupB]) {
      dst.register(g, 'darwin', 'UTC');
      dst.view(g).commitSource('s', '1', recs, now);
    }
    const retired = dst.pruneDuplicateDevices(new Set());
    assert.equal(retired.length, 1, 'exactly one identical offline duplicate is retired');
    assert.equal(dst.devices().includes(dupA) !== dst.devices().includes(dupB), true);
  } finally { dst.close(); legacy.close(); }
});

test('mixed-timezone peers converge streaming token upgrades to exact ground truth across midnight boundaries', async t => {
  const base = await directory(t);
  const roots = ['u', 's', 'n'].map(n => path.join(base, n));
  const zones = ['UTC', 'Asia/Shanghai', 'America/New_York'];
  const shared = randomUUID();
  const testNow = Date.UTC(2026, 11, 8, 15, 0, 0);
  const at1 = Date.UTC(2026, 11, 5, 20, 0, 0); // Dec 5 in UTC/NY, Dec 6 in Shanghai
  const at2 = Date.UTC(2026, 11, 6, 3, 0, 0);  // Dec 5 in NY, Dec 6 in UTC/Shanghai
  const dbs = roots.map((r, i) => openPluginDatabase(r, { owner: randomUUID(), deviceGuid: randomUUID(), timeZone: zones[i], now: () => testNow }));
  try {
    for (let i = 0; i < 3; i++) dbs[i].register(shared, 'linux', zones[i]);
    dbs[0].view(shared).commitSource('a', '1', [syncRecord('m1', at1, 500), syncRecord('m2', at2, 200)], testNow);
    dbs[1].view(shared).commitSource('b', '1', [syncRecord('m1', at1, 200), syncRecord('m2', at2, 200)], testNow);
    dbs[2].view(shared).commitSource('c', '1', [syncRecord('m1', at1, 200), syncRecord('m2', at2, 450)], testNow);

    for (let round = 0; round < 3; round++) {
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
          if (i !== j) await mergeFromDatabaseFile(dbs[i], pluginDatabasePath(roots[j]), { localGuid: dbs[i].deviceGuid, now: testNow });
        }
      }
    }
    for (let i = 0; i < 3; i++) {
      const m1 = dbs[i].view(shared).details().find(r => r.id === 'm1');
      const m2 = dbs[i].view(shared).details().find(r => r.id === 'm2');
      assert.equal(m1.freshInputTokens, 500, `node ${i} converged m1`);
      assert.equal(m2.freshInputTokens, 450, `node ${i} converged m2`);
    }
  } finally { for (const db of dbs) db.close(); }
});

test('same-generation rollback rotates generation permanently so a failed stage retry never sends a diverged delta', async t => {
  const dir = await directory(t);
  const owner = randomUUID(), dev = randomUUID();
  const db = openPluginDatabase(dir, { owner, deviceGuid: dev, timeZone: 'UTC', now: () => now });
  try {
    const oldGen = db.setting('generation');
    db.register(dev, 'linux', 'UTC');
    let failFirstStage = true;
    const modes = [];
    const sync = createReplicaSync({
      db, every: 0,
      targets: () => [{ id: 'peer-1', collector: {} }],
      send: async (_c, method, data) => {
        if (method === 'replicaStatus') {
          return {
            exists: true, owner, generation: oldGen, revision: 2, syncCursor: null, syncBase: null,
            syncState: { fingerprint: 'x', files: {} }
          };
        }
        if (method === 'replicaBegin') {
          modes.push(data.mode);
          if (failFirstStage) {
            failFirstStage = false;
            throw new Error('transient stage failure');
          }
          return { alreadyReady: true, revision: db.setting('revision', 0) };
        }
        return {};
      },
      onRemoteSyncState: async () => {
        // Bump local revision well past remote.revision=2 during first tick.
        if (db.view(dev).details().length === 0) {
          for (let i = 0; i < 3; i++) db.view(dev).commitSource('r' + i, 'v1', [syncRecord('rec-' + i, now - 1000 + i)], now);
        }
      },
      canReplace: async () => true
    });
    // Tick 1: detects remoteAhead, rotates generation, attempts stage -> fails transiently.
    sync.tick();
    await waitFor(() => modes.length === 1);
    assert.notEqual(db.setting('generation'), oldGen, 'generation rotated permanently on rollback detection');
    // Tick 2: local revision is now > 2, yet retry MUST still use stage (never delta!).
    await waitFor(() => { sync.tick(); return modes.length >= 2; });
    await sync.close();
    assert.deepEqual(modes, ['stage', 'stage']);
  } finally { db.close(); }
});

test('normal incremental growth transfers only the new request IDs without full-day detail scans', async t => {
  const pair = openSyncPair(await directory(t));
  const shared = randomUUID();
  const dayAt = now - 86_400_000;
  try {
    const existing = Array.from({ length: 100 }, (_, i) => syncRecord('base-' + String(i).padStart(3, '0'), dayAt + i * 1000, 100));
    pair.src.register(shared, 'linux', 'UTC');
    pair.src.view(shared).commitSource('s1', 'v1', existing, now);
    pair.dst.register(shared, 'linux', 'UTC');
    pair.dst.view(shared).commitSource('s1', 'v1', existing, now);
    // Add 1 new earlier request on src (so afterAt=0 and r.tokens > l.tokens!).
    pair.src.view(shared).commitSource('s2', 'v2', [syncRecord('new-early', dayAt - 1000, 250)], now);

    const fileSrc = pluginDatabasePath(pair.srcRoot);
    const exports = [];
    await syncFromSource(pair.dst, readDatabaseSyncManifest(fileSrc, { includeDays: false }), {
      fetchDeviceDays: guid => readDatabaseSyncManifest(fileSrc, { guids: [guid] })?.devices?.[guid] ?? null,
      fetchBatch: req => {
        exports.push({ kind: req.kind, afterAt: req.afterAt ?? null, idCount: req.ids?.length ?? null });
        return exportDatabaseDeviceBatch(fileSrc, req);
      },
      localGuid: pair.dst.deviceGuid, allowLocal: true, now
    });
    assert.equal(pair.dst.view(shared).details().length, 101);
    assert.equal(exports.some(e => e.kind === 'day_details' && e.afterAt === 0), false, 'must not scan full day details on normal 1-request growth');
    assert.ok(exports.some(e => e.kind === 'day_details_by_ids' && e.idCount === 1), 'fetched only the 1 missing ID');
  } finally { pair.close(); }
});

test('a concurrently retired device is never resurrected during incremental sync, and idle ticks do not rewrite sync-peers.json', async t => {
  const pair = openSyncPair(await directory(t));
  const doomed = randomUUID();
  const at = now - 5000;
  try {
    pair.src.register(doomed, 'linux', 'UTC');
    pair.src.view(doomed).commitSource('s', '1', [syncRecord('a', at), syncRecord('b', at + 1000)], now);
    pair.dst.register(doomed, 'linux', 'UTC');
    pair.dst.view(doomed).commitSource('s', '1', [syncRecord('a', at)], now);
    const fileSrc = pluginDatabasePath(pair.srcRoot);
    await syncFromSource(pair.dst, readDatabaseSyncManifest(fileSrc, { includeDays: false }), {
      fetchDeviceDays: guid => readDatabaseSyncManifest(fileSrc, { guids: [guid] })?.devices?.[guid] ?? null,
      fetchBatch: req => {
        // Retire doomed right while incremental sync is fetching batches.
        if (req.kind === 'day_details_by_ids') pair.dst.retireDevice(doomed);
        return exportDatabaseDeviceBatch(fileSrc, req);
      },
      localGuid: pair.dst.deviceGuid, allowLocal: true, now
    });
    assert.equal(pair.dst.view(doomed), undefined, 'retired device must stay retired');
  } finally { pair.close(); }

  // Idle replicaSync ticks must not churn sync-peers.json on disk.
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini');
  const owner1 = randomUUID();
  seedLocalDeviceData(pc1, owner1, [syncRecord('idle-1', now - 5000)]);
  seedLocalDeviceData(mini, randomUUID(), [syncRecord('mini-1', now - 4000)]);
  const p1 = await makeTestCollection(pc1, {
    routes: miniOnlyRoute, hosts: { 'mini.local': mini },
    store: new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]])
  });
  try {
    p1.start();
    await waitFor(async () => (await readSyncPeersConfig(pc1)).peers && Object.keys((await readSyncPeersConfig(pc1)).peers).length >= 2);
    await delay(300);
    const before = await readFile(syncPeersPath(pc1), 'utf8');
    await delay(500);
    const after = await readFile(syncPeersPath(pc1), 'utf8');
    assert.equal(after, before, 'idle ticks must not rewrite sync-peers.json');
  } finally { await p1.close(); }
});

test('pullRemoteSync never carries a prior generation pushedRevision onto a new generation across restarts', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini');
  const owner1 = randomUUID();
  seedLocalDeviceData(pc1, owner1, [syncRecord('p1', now - 5000)]);
  seedLocalDeviceData(mini, randomUUID(), [syncRecord('m1', now - 4000)]);
  const store = new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]);
  // Pre-seed sync-peers.json with an older generation G1 that had a high pushedRevision=999.
  const miniGuid = readDeviceGuid(mini);
  await mkdir(path.join(pc1, 'sync'), { recursive: true });
  await writeFile(syncPeersPath(pc1), JSON.stringify({
    version: 1, updatedAt: now,
    peers: { [miniGuid]: { localGeneration: '00000000-0000-4000-8000-000000000001', fingerprint: 'old', files: {}, pushedRevision: 999 } }
  }));

  // Start pc1 with replica push blocked so pullRemoteSync saves the new generation before onSynced runs.
  let p1 = await makeTestCollection(pc1, {
    routes: miniOnlyRoute, hosts: { 'mini.local': mini }, store,
    onRemoteCall: (_, method) => { if (method === 'replicaBegin') throw new Error('push paused'); }
  });
  let genBeforeRestart;
  try {
    p1.start();
    await waitFor(() => p1.summary()?.windows?.past365?.requests === 2, 10000);
    const peers = (await readSyncPeersConfig(pc1)).peers[miniGuid];
    assert.equal(peers.pushedRevision, undefined, 'old generation pushedRevision must not leak onto new generation');
    const raw = new DatabaseSync(pluginDatabasePath(pc1), { readOnly: true });
    try { genBeforeRestart = JSON.parse(raw.prepare("SELECT value FROM settings WHERE key='generation'").get().value); }
    finally { raw.close(); }
  } finally { await p1.close(); }

  // Restart pc1: generation must NOT rotate falsely!
  p1 = await makeTestCollection(pc1, { store: new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', false]]) });
  try {
    const raw = new DatabaseSync(pluginDatabasePath(pc1), { readOnly: true });
    try {
      const genAfterRestart = JSON.parse(raw.prepare("SELECT value FROM settings WHERE key='generation'").get().value);
      assert.equal(genAfterRestart, genBeforeRestart, 'restart must not trigger false rollback rotation');
    } finally { raw.close(); }
  } finally { await p1.close(); }
});

test('an interrupted delta push resumes cleanly via attemptedRevision without falsely rotating generation', async t => {
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini');
  const owner1 = randomUUID();
  seedLocalDeviceData(pc1, owner1, [syncRecord('p1', now - 8000)]);
  seedLocalDeviceData(mini, randomUUID(), [syncRecord('m1', now - 7000)]);
  const store = new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]);
  let dropNextDeltaEnd = false;
  let extraBatch = null;
  const modes = [];
  const liveParser = {
    async *readSince() {
      if (extraBatch) yield extraBatch;
    }
  };
  const p1 = await makeTestCollection(pc1, {
    routes: miniOnlyRoute, hosts: { 'mini.local': mini }, store, parser: liveParser,
    onRemoteCall: (_, method, data) => {
      if (method === 'replicaBegin') modes.push(data.mode);
      if (method === 'replicaEnd' && !data?.abort && dropNextDeltaEnd) {
        dropNextDeltaEnd = false;
        throw new Error('SSH dropped after remote committed delta');
      }
    }
  });
  try {
    p1.start();
    await waitFor(async () => (await replicaRevision(replicaDatabasePath(mini, owner1)))?.revision > 0);
    await delay(250);
    let genBefore;
    const raw1 = new DatabaseSync(pluginDatabasePath(pc1), { readOnly: true });
    try { genBefore = JSON.parse(raw1.prepare("SELECT value FROM settings WHERE key='generation'").get().value); }
    finally { raw1.close(); }

    // Now emit a new local record while running (in-memory changeLog has the delta) and drop replicaEnd after remote commits it.
    modes.length = 0;
    dropNextDeltaEnd = true;
    extraBatch = { key: 'live-delta', stamp: 'v2', records: [syncRecord('p2', now - 3000), syncRecord('p3', now - 2000)] };
    await waitFor(() => !dropNextDeltaEnd, 10000);
    await delay(400);
    const raw2 = new DatabaseSync(pluginDatabasePath(pc1), { readOnly: true });
    try {
      const genAfter = JSON.parse(raw2.prepare("SELECT value FROM settings WHERE key='generation'").get().value);
      assert.equal(genAfter, genBefore, 'interrupted delta push must NOT falsely rotate generation');
    } finally { raw2.close(); }
    assert.ok(modes.includes('delta'), 'delta push ran');
    assert.equal(modes.includes('stage'), false, 'no unnecessary staged rebuild after interrupted delta');
  } finally { await p1.close(); }
});

test('live restore of an older same-generation snapshot rotates generation, and a device retired before fetchDeviceDays is never resurrected', async t => {
  await t.test('live restore of an older same-generation snapshot rotates generation', {
    skip: process.platform === 'win32' && 'Windows can prevent unlinking an open SQLite file'
  }, async st => {
    const base = await directory(st);
    const root = path.join(base, 'live');
    const owner = randomUUID();
    const db = openPluginDatabase(root, { owner, timeZone: 'UTC', now: () => now });
    const olderSnap = path.join(base, 'older.db');
    try {
      db.register(db.deviceGuid, 'linux', 'UTC');
      db.view(db.deviceGuid).commitSource('s1', 'v1', [syncRecord('r1', now - 6000)], now);
      const gen1 = db.setting('generation');
      // Save older snapshot of G1.
      const snap = new DatabaseSync(pluginDatabasePath(root), { readOnly: true });
      try { snap.prepare('VACUUM INTO ?').run(olderSnap); } finally { snap.close(); }
      // Advance live DB by 3 revisions.
      for (let i = 0; i < 3; i++) db.view(db.deviceGuid).commitSource('s' + (i + 2), 'v1', [syncRecord('r' + (i + 2), now - 5000 + i)], now);
      // Replace live DB file with older snapshot (new inode, same generation G1, lower revision).
      for (const suf of ['', '-wal', '-shm']) await rm(pluginDatabasePath(root) + suf, { force: true });
      await copyFile(olderSnap, pluginDatabasePath(root));
      db.ensureCurrent();
      assert.notEqual(db.setting('generation'), gen1, 'live rollback rotated generation instead of masking it behind revisionFloor');
    } finally { db.close(); }
  });

  // Device retired while syncFromSourceNow is awaiting fetchDeviceDays must NOT be resurrected via mode: full.
  const pair = openSyncPair(await directory(t));
  const retiring = randomUUID();
  try {
    pair.src.register(retiring, 'linux', 'UTC');
    pair.src.view(retiring).commitSource('s', '1', [syncRecord('x1', now - 4000), syncRecord('x2', now - 3000)], now);
    pair.dst.register(retiring, 'linux', 'UTC');
    pair.dst.view(retiring).commitSource('s', '1', [syncRecord('x1', now - 4000)], now);
    const fileSrc = pluginDatabasePath(pair.srcRoot);
    await syncFromSource(pair.dst, readDatabaseSyncManifest(fileSrc, { includeDays: false }), {
      fetchDeviceDays: guid => {
        pair.dst.retireDevice(retiring);
        return readDatabaseSyncManifest(fileSrc, { guids: [guid] })?.devices?.[guid] ?? null;
      },
      fetchBatch: req => exportDatabaseDeviceBatch(fileSrc, req),
      localGuid: pair.dst.deviceGuid, allowLocal: true, now
    });
    assert.equal(pair.dst.view(retiring), undefined, 'retired device was skipped instead of resurrected as full import');
  } finally { pair.close(); }
});

test('rollback detection catches diverged syncBase and unverified in-changeLog revisions while keeping normal upgrades delta-only', async t => {
  // Case 1: unverified remote.revision > deltaBase (lastPushed=null after rollback) rotates generation instead of sending delta.
  const dir1 = await directory(t);
  const owner1 = randomUUID(), dev1 = randomUUID();
  const db1 = openPluginDatabase(dir1, { owner: owner1, deviceGuid: dev1, timeZone: 'UTC', now: () => now });
  try {
    const g1 = db1.setting('generation');
    db1.register(dev1, 'linux', 'UTC');
    for (let i = 0; i < 5; i++) db1.view(dev1).commitSource('s' + i, '1', [syncRecord('r' + i, now - 5000 + i)], now);
    // deltaBase is 0, localRev is 6, remote claims rev=3 with lastPushed=null -> unverified rollback!
    const modes1 = [];
    const sync1 = createReplicaSync({
      db: db1, every: 0,
      targets: () => [{ id: 'p', collector: {} }],
      lastPushedRevision: () => null,
      send: async (_c, method, data) => {
        if (method === 'replicaStatus') return { exists: true, owner: owner1, generation: g1, revision: 3, syncCursor: null, syncBase: null };
        if (method === 'replicaBegin') { modes1.push(data.mode); return { alreadyReady: true, revision: db1.setting('revision', 0) }; }
        return {};
      }
    });
    sync1.tick();
    await waitFor(() => modes1.length > 0);
    await sync1.close();
    assert.notEqual(db1.setting('generation'), g1, 'unverified in-changeLog replica rotated generation');
    assert.deepEqual(modes1, ['stage']);
  } finally { db1.close(); }

  // Case 2: an unverified same-generation replica at rev === deltaBase (lastPushed=null) rotates and rebuilds via stage,
  // while a verified peer (lastPushed === preUpgradeRev) sends delta WITHOUT rotating!
  const dir2 = await directory(t);
  const owner2 = randomUUID(), dev2 = randomUUID();
  let db2 = openPluginDatabase(dir2, { owner: owner2, deviceGuid: dev2, timeZone: 'UTC', now: () => now });
  db2.register(dev2, 'linux', 'UTC');
  db2.view(dev2).commitSource('s0', '1', [syncRecord('r0', now - 6000)], now);
  const preUpgradeRev = db2.setting('revision', 0);
  const g2 = db2.setting('generation');
  db2.close();
  // Reopen fresh process: deltaBase === preUpgradeRev; commit 1 new request -> rev = preUpgradeRev + 1.
  db2 = openPluginDatabase(dir2, { owner: owner2, deviceGuid: dev2, timeZone: 'UTC', now: () => now });
  try {
    db2.view(dev2).commitSource('s1', '1', [syncRecord('r1', now - 5000)], now);
    const modesVerified = [];
    const syncVerified = createReplicaSync({
      db: db2, every: 0,
      targets: () => [{ id: 'p', collector: {} }],
      lastPushedRevision: () => preUpgradeRev,
      send: async (_c, method, data) => {
        if (method === 'replicaStatus') return { exists: true, owner: owner2, generation: g2, revision: preUpgradeRev, syncCursor: null, syncBase: null };
        if (method === 'replicaBegin') { modesVerified.push(data.mode); return { ok: true }; }
        if (method === 'replicaEnd') return { revision: data.revision };
        return { ok: true };
      }
    });
    syncVerified.tick();
    await waitFor(() => modesVerified.length > 0);
    await syncVerified.close();
    assert.equal(db2.setting('generation'), g2, 'verified peer must NOT rotate generation');
    assert.deepEqual(modesVerified, ['delta']);

    const modesUnverified = [];
    const syncUnverified = createReplicaSync({
      db: db2, every: 0,
      targets: () => [{ id: 'p2', collector: {} }],
      lastPushedRevision: () => null,
      send: async (_c, method, data) => {
        if (method === 'replicaStatus') return { exists: true, owner: owner2, generation: g2, revision: preUpgradeRev, syncCursor: null, syncBase: null };
        if (method === 'replicaBegin') { modesUnverified.push(data.mode); return { alreadyReady: true, revision: db2.setting('revision', 0) }; }
        return {};
      }
    });
    syncUnverified.tick();
    await waitFor(() => modesUnverified.length > 0);
    await syncUnverified.close();
    assert.notEqual(db2.setting('generation'), g2, 'unverified peer at rev === deltaBase must rotate generation');
    assert.deepEqual(modesUnverified, ['stage']);
  } finally { db2.close(); }

  // Case 3: interrupted create with diverged syncBase > lastPushed rotates generation and resets create instead of resuming.
  const dir3 = await directory(t);
  const owner3 = randomUUID(), dev3 = randomUUID();
  const db3 = openPluginDatabase(dir3, { owner: owner3, deviceGuid: dev3, timeZone: 'UTC', now: () => now });
  try {
    const g3 = db3.setting('generation');
    db3.register(dev3, 'linux', 'UTC');
    for (let i = 0; i < 4; i++) db3.view(dev3).commitSource('c' + i, '1', [syncRecord('c' + i, now - 4000 + i)], now);
    const begins = [];
    const sync3 = createReplicaSync({
      db: db3, every: 0,
      targets: () => [{ id: 'p', collector: {} }],
      lastPushedRevision: () => 1,
      send: async (_c, method, data) => {
        if (method === 'replicaStatus') return { exists: true, owner: owner3, generation: g3, revision: 0, syncCursor: { table: 'seen', cursor: null }, syncBase: 3 };
        if (method === 'replicaBegin') { begins.push({ mode: data.mode, reset: data.reset }); return { alreadyReady: true, revision: db3.setting('revision', 0) }; }
        return {};
      }
    });
    sync3.tick();
    await waitFor(() => begins.length > 0);
    await sync3.close();
    assert.notEqual(db3.setting('generation'), g3, 'diverged partial create rotated generation');
    assert.deepEqual(begins, [{ mode: 'create', reset: true }]);
  } finally { db3.close(); }
});

test('replaceDeviceDay refuses to promote a local alias (~) back to a primary request', async t => {
  const pair = openSyncPair(await directory(t));
  const guid = randomUUID();
  const at = now - 5000;
  const day = calendarFor('UTC').day(at);
  try {
    pair.dst.register(guid, 'linux', 'UTC');
    pair.dst.view(guid).commitSource('s', '1', [{ ...syncRecord('idA', at, 200), alternateId: 'idB' }], now);
    const prefix = guid + '\x1f';
    const keyOf = id => prefix + JSON.stringify(['codex', id]);
    const applied = pair.dst.replaceDeviceDay(guid, day, {
      seen: [[keyOf('idA'), day], [keyOf('idB'), day]],
      buckets: [[0, day, 0, prefix + '/project', 'codex', 'fixture', JSON.stringify([2, 400, 1200, 0, 0, 2, 60, 0])]],
      details: []
    }, { platform: 'linux', timeZone: 'UTC', publishedAt: now });
    assert.equal(applied, 0, 'refuses to promote local ~ alias to primary and double-count');
    assert.equal(pair.dst.view(guid).buckets(0).reduce((s, b) => s + b.counters[0], 0), 1);
  } finally { pair.close(); }
});

test('syncFull aborts mid-transfer on concurrent generation rotation, and removeRemoteData preserves offline peer records', async t => {
  // Part 1: syncFull aborts cleanly without committing if generation rotates during table batches.
  const dir = await directory(t);
  const owner = randomUUID(), dev = randomUUID();
  const db = openPluginDatabase(dir, { owner, deviceGuid: dev, timeZone: 'UTC', now: () => now });
  try {
    db.register(dev, 'linux', 'UTC');
    db.view(dev).commitSource('s', '1', [syncRecord('x1', now - 4000)], now);
    let aborted = false, committed = false;
    let rotated = false;
    const sync = createReplicaSync({
      db, every: 0,
      targets: () => [{ id: 'p', collector: {} }],
      send: async (_c, method, data) => {
        if (method === 'replicaStatus') return { exists: false };
        if (method === 'replicaBegin') return { ok: true, reset: true };
        if (method === 'replicaBatch' && !rotated) {
          rotated = true;
          db.rotateGeneration();
          return { ok: true };
        }
        if (method === 'replicaEnd') {
          if (data?.abort) aborted = true;
          else committed = true;
          return {};
        }
        return { ok: true };
      }
    });
    sync.tick();
    await waitFor(() => aborted || committed);
    await sync.close();
    assert.equal(aborted, true, 'syncFull aborted obsolete generation transfer');
    assert.equal(committed, false, 'syncFull did NOT commit stale generation');
  } finally { db.close(); }

  // Part 2: removeRemoteData removes only cleaned hosts from sync-peers.json, keeping offline peers intact.
  const base = await directory(t);
  const pc1 = path.join(base, 'pc1'), mini = path.join(base, 'mini'), offline = path.join(base, 'offline');
  const owner1 = randomUUID();
  seedLocalDeviceData(pc1, owner1, [syncRecord('p1', now - 5000)]);
  const { guid: miniGuid } = seedLocalDeviceData(mini, randomUUID(), [syncRecord('m1', now - 4000)]);
  const { guid: offlineGuid } = seedLocalDeviceData(offline, randomUUID(), [syncRecord('o1', now - 3000)]);
  const offlineRoute = { id: 'ssh:offline', name: 'offline', aliases: [], destination: { host: 'offline.local', port: 22, username: 'u' } };
  let onlineRoutes = [...miniOnlyRoute, offlineRoute];
  const store = new Map([['tps:database-primary', owner1], ['tps:replica-sync-enabled', true]]);
  const p1 = await makeTestCollection(pc1, {
    routes: () => onlineRoutes,
    hosts: { 'mini.local': mini, 'offline.local': offline },
    store,
    removeRemote: async dest => { if (dest.host === 'offline.local') throw new Error('offline'); }
  });
  try {
    p1.start();
    await waitFor(async () => {
      const peers = (await readSyncPeersConfig(pc1)).peers;
      return peers[miniGuid]?.pushedRevision > 0 && peers[offlineGuid]?.pushedRevision > 0;
    }, 10000);
    // Take offline.local offline, then run removeRemoteData (cleans mini.local only).
    onlineRoutes = miniOnlyRoute;
    const res = await p1.removeRemoteData();
    assert.equal(res.removed, 1);
    const peersAfter = (await readSyncPeersConfig(pc1)).peers;
    assert.equal(peersAfter[miniGuid], undefined, 'cleaned host removed from sync-peers.json');
    assert.ok(peersAfter[offlineGuid]?.pushedRevision > 0, 'offline host push history preserved for rollback detection');
  } finally { await p1.close(); }
});

test('calendarFor caches formatters and makeLeaderboardPacket uses hourly buckets without scanning 30d details', async t => {
  assert.strictEqual(calendarFor('Asia/Shanghai'), calendarFor('Asia/Shanghai'));
  assert.strictEqual(calendarFor(), calendarFor(undefined));
  assert.throws(() => calendarFor(''), RangeError);

  const root = await directory(t);
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'Asia/Shanghai' });
  try {
    const guid = db.deviceGuid;
    db.register(guid, 'linux');
    const view = db.view(guid);
    assert.strictEqual(view.calendar, view.calendar);

    const publishedAt = Date.parse('2026-12-09T02:30:00Z'); // 10:30+08:00
    const records = [
      // Just before 720h cutoff (must be excluded)
      { ...request(111, Date.parse('2026-11-09T01:59:59Z')), id: 'r-before-720h' },
      // Exactly at 720h cutoff mid-day (must be included)
      { ...request(222, Date.parse('2026-11-09T02:00:00Z')), id: 'r-at-720h' },
      // Mid-month completed hour
      { ...request(333, Date.parse('2026-11-25T16:15:00Z')), id: 'r-mid' },
      // Within 25h speed sample window, completed hour
      { ...request(444, Date.parse('2026-12-08T17:10:00Z')), id: 'r-recent-done' },
      // Current hour before publishedAt (must be included)
      { ...request(555, Date.parse('2026-12-09T02:15:00Z')), id: 'r-cur-ok' },
      // Current hour AFTER publishedAt (must be excluded when publishedAt is 02:30Z)
      { ...request(666, Date.parse('2026-12-09T02:45:00Z')), id: 'r-cur-future' }
    ];
    view.commitSource('fixture', 's1', records, Date.parse('2026-12-09T03:00:00Z'));

    let fastDetailFrom = null;
    const trackedView = {
      deviceGuid: view.deviceGuid,
      get calendar() { return view.calendar; },
      buckets: (kind, from) => view.buckets(kind, from),
      details: from => { fastDetailFrom = from; return view.details(from); }
    };
    const fastPacket = makeLeaderboardPacket(trackedView, 99, publishedAt);
    const detailsOnlyPacket = makeLeaderboardPacket({
      deviceGuid: view.deviceGuid,
      calendar: view.calendar,
      details: from => view.details(from)
    }, 99, publishedAt);

    assert.deepEqual(fastPacket, detailsOnlyPacket);
    assert.equal(fastDetailFrom, publishedAt - 25 * 3_600_000, 'fast path must only query 25h details');
    assert.equal(fastPacket.hours.find(([at]) => at === Date.parse('2026-11-09T01:00:00Z')), undefined);
    assert.equal(fastPacket.hours.find(([at]) => at === Date.parse('2026-12-09T02:00:00Z'))?.[1], 555 + 600);

    // Half-hour timezone (Asia/Kolkata) must cleanly fall back to full details scan and stay exact.
    const kolkataView = inStatisticsTimeZone(view, calendarFor('Asia/Kolkata'));
    assert.ok(kolkataView);
    let kolkataDetailFrom = null;
    const kolkataPacket = makeLeaderboardPacket({
      deviceGuid: kolkataView.deviceGuid,
      calendar: kolkataView.calendar,
      buckets: (kind, from) => kolkataView.buckets(kind, from),
      details: from => { kolkataDetailFrom = from; return kolkataView.details(from); }
    }, 99, publishedAt);
    const kolkataReference = makeLeaderboardPacket({
      deviceGuid: kolkataView.deviceGuid,
      calendar: kolkataView.calendar,
      details: from => kolkataView.details(from)
    }, 99, publishedAt);
    assert.deepEqual(kolkataPacket, kolkataReference);
    assert.equal(kolkataDetailFrom, Date.parse('2026-11-09T02:00:00Z'));

    // Cross-timezone makeLeaderboardPacket projects directly into targetCalendar without mutating stored DB timezone.
    const laGuid = randomUUID();
    db.register(laGuid, 'darwin', 'America/Los_Angeles');
    const laView = db.view(laGuid);
    const laRecords = [
      { ...request(150, Date.parse('2026-12-08T17:15:00Z')), id: 'la-1' }, // Dec 8 in LA, Dec 9 in Shanghai
      { ...request(250, Date.parse('2026-12-09T02:10:00Z')), id: 'la-2' }  // Dec 8 in LA, Dec 9 in Shanghai
    ];
    const verBefore = db.deviceVersion(guid);
    const laVerBefore = db.deviceVersion(laGuid);
    laView.commitSource('la-src', 'v1', laRecords, publishedAt);
    assert.equal(db.deviceVersion(guid), verBefore, 'unrelated device version stays unchanged');
    assert.equal(db.deviceVersion(laGuid), laVerBefore + 1, 'written device version increments');
    const laDirectPacket = makeLeaderboardPacket(laView, 99, publishedAt, calendarFor('Asia/Shanghai'));
    const laRefPacket = makeLeaderboardPacket({
      deviceGuid: laView.deviceGuid,
      calendar: calendarFor('Asia/Shanghai'),
      details: from => laView.details(from)
    }, 99, publishedAt);
    assert.deepEqual(laDirectPacket, laRefPacket);
    assert.deepEqual(laDirectPacket.daily, [['2026-12-09', 150 + 600 + 250 + 600]]);
  } finally { db.close(); }
});

test('retention yields to live writes, preserves both channel limits and reaches the replica by delta', async t => {
  const root = await directory(t), owner = randomUUID();
  const local = path.join(root, 'local'), remote = path.join(root, 'peer');
  const db = openPluginDatabase(local, { owner, timeZone: 'UTC' });
  const modes = [], errors = [];
  const collector = createInProcessCollector(remote, (method, data) => {
    if (method === 'replicaBegin') modes.push(data.mode);
  });
  const sync = createReplicaSync({
    db, every: 0, targets: () => [{ id: 'peer', collector }], onError: (_, error) => errors.push(error)
  });
  const catchUp = () => waitFor(async () => {
    if (errors.length) throw errors[0];
    if ((await completedReplica(remote, owner))?.revision === db.setting('revision')) return true;
    sync.tick();
  });
  try {
    const guid = db.deviceGuid;
    db.register(guid, 'linux');
    const view = db.view(guid);
    const expired = now - 371 * 86_400_000, old = now - 32 * 86_400_000;
    view.commitSource('expired', '1', Array.from({ length: 400 }, (_, i) => syncRecord('expired-' + i, expired)), expired);
    const history = Array.from({ length: 500 }, (_, i) => syncRecord('old-' + String(i).padStart(3, '0'), old));
    history[498].cwd = '/separate';
    history[499].sessionId = 'separate';
    view.commitSource('retained', '1', history, now);
    await catchUp();
    const revision = db.setting('revision');
    const task = db.finishScanInBackground(now, db.generation);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(db.setting('revision') > revision);
    const partial = db.readSyncBatch('seen', null, 1000).rows.length;
    assert.ok(partial > 500 && partial < 900);
    assert.ok(view.details().length > 102, 'cleanup still in progress');
    view.commitSource('live', '1', [syncRecord('live', now)], now);
    assert.equal(view.channelDetails('/project', [])[0].id, 'live');
    assert.equal(await task, true);
    const expected = ['live', ...history.slice(0, 99).map(row => row.id), 'old-498', 'old-499'];
    assert.deepEqual(view.details().map(row => row.id).sort(), expected);
    assert.equal(view.sourceStamp('expired'), undefined);
    assert.equal(view.sourceStamp('retained'), '1');
    assert.equal(view.buckets(0).reduce((sum, row) => sum + row.counters[0], 0), 501);
    const changes = db.changesSince(revision);
    assert.ok(changes.length <= 4, 'consecutive cleanup batches share a single prune per sequence');
    assert.equal(changes.at(-1).revision, db.setting('revision'));
    assert.equal(await db.finishScanInBackground(now), false);
    await catchUp();
    assert.equal(modes[0], 'create');
    assert.ok(modes.length > 1 && modes.slice(1).every(mode => mode === 'delta'));
    const rows = file => {
      const sql = openReadonlyDatabase(file);
      try {
        return ['seen', 'details', 'detail_channels', 'buckets', 'scan_progress'].map(table =>
          sql.prepare('SELECT * FROM ' + table + ' ORDER BY 1,2').all());
      } finally { sql.close(); }
    };
    assert.deepEqual(rows(replicaDatabasePath(remote, owner)), rows(pluginDatabasePath(local)));
  } finally {
    await sync.close();
    await collector.close();
    db.close();
  }
});

test('interrupted cleanup resumes on the same day without discarding newly collected records', async t => {
  const root = await directory(t);
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC' });
  try {
    db.register(db.deviceGuid, 'linux');
    const view = db.view(db.deviceGuid), old = now - 40 * 86_400_000;
    view.commitSource('old', '1', Array.from({ length: 500 }, (_, i) => syncRecord('old-' + i, old + i)), now);
    const abort = new AbortController(), revision = db.setting('revision');
    let pending = true;
    const task = db.finishScanInBackground(now, db.generation, abort.signal).finally(() => { pending = false; });
    const aborted = assert.rejects(task, { name: 'AbortError' });
    while (pending && db.setting('revision') === revision) await new Promise(resolve => setImmediate(resolve));
    abort.abort();
    await aborted;
    const partial = view.details().length;
    assert.ok(partial > 100 && partial < 500);
    view.commitSource('new', '1', [syncRecord('new', now)], now);
    assert.equal(await db.finishScanInBackground(now), true);
    assert.equal(view.details().length, 100);
    assert.equal(view.channelDetails('/project', [])[0].id, 'new');
    assert.equal(await db.finishScanInBackground(now), false);
  } finally { db.close(); }
});

test('a live rewrite during the retention lookup supersedes the pending delete', async t => {
  const root = await directory(t);
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC' });
  try {
    db.register(db.deviceGuid, 'linux');
    const view = db.view(db.deviceGuid), old = now - 40 * 86_400_000;
    view.commitSource('old', '1', Array.from({ length: 200 }, (_, i) => syncRecord('id-' + i, old + i)), now);
    const pruning = db.finishScanInBackground(now);
    await new Promise(resolve => setImmediate(resolve));
    view.commitSource('old', '2', [syncRecord('id-0', now, 500)], now);
    assert.equal(await pruning, true);
    assert.equal(view.details().length, 100);
    const latest = view.channelDetails('/project', [])[0];
    assert.equal(latest.id, 'id-0');
    assert.equal(latest.freshInputTokens, 500);
  } finally { db.close(); }
});

test('a slow completed pull still permits outgoing batches, while a partial pull blocks them', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remote = path.join(root, 'peer');
  const owner = randomUUID();
  seedLocalDeviceData(local, owner, [syncRecord('first', now)]);
  const db = openPluginDatabase(local, { owner, timeZone: 'UTC' });
  const file = replicaDatabasePath(remote, owner);
  const calls = [], errors = [];
  let pulls = 0, partial = true, syncedRevision;
  const collector = createInProcessCollector(remote, (method, data) => {
    if (method === 'replicaBegin') calls.push(data.mode);
  });
  const sync = createReplicaSync({
    db, every: 0, maxDurationMs: 1, batchSize: 10,
    targets: () => [{ id: 'peer', collector }],
    onRemoteSyncState: async () => {
      await delay(5);
      pulls++;
      return { partial };
    },
    onSynced: (_peer, result) => { syncedRevision = result.revision; },
    onError: (_id, error) => errors.push(error)
  });
  const catchUp = async () => {
    const revision = db.setting('revision');
    await waitFor(() => {
      if (errors.length) throw errors[0];
      if (syncedRevision === revision) return true;
      sync.tick();
    });
    assert.equal((await completedReplica(remote, owner))?.revision, revision);
  };
  try {
    sync.tick();
    await waitFor(() => pulls === 1);
    assert.deepEqual(calls, [], 'a partial pull cannot authorize a write');
    partial = false;
    await catchUp();
    assert.ok(calls.filter(mode => mode === 'create').length > 1, 'resumed across ticks');
    db.view(db.deviceGuid).commitSource('live', '2', [syncRecord('second', now + 1)], now + 1);
    await catchUp();
    assert.equal(calls.at(-1), 'delta');
    const copy = openReadonlyDatabase(file);
    try {
      assert.equal(copy.prepare('SELECT count(*) AS n FROM details').get().n, 2);
      assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
    } finally { copy.close(); }
    assert.deepEqual(errors, []);
  } finally {
    await sync.close();
    await collector.close();
    db.close();
  }
});

test('per-tick sync budget splits large local merges and replica creates across ticks until caught up', async t => {
  const base = await directory(t);
  const srcDir = path.join(base, 'src'), dstDir = path.join(base, 'dst'), remoteDir = path.join(base, 'remote');
  const srcOwner = randomUUID(), dstOwner = randomUUID();
  const srcDb = openPluginDatabase(srcDir, { owner: srcOwner, timeZone: 'UTC', now: () => now });
  const dstDb = openPluginDatabase(dstDir, { owner: dstOwner, timeZone: 'UTC', now: () => now });
  try {
    // Seed 3 distinct devices into srcDb.
    const devGuids = [srcDb.deviceGuid, randomUUID(), randomUUID()];
    for (let i = 0; i < devGuids.length; i++) {
      srcDb.register(devGuids[i], 'linux', 'UTC');
      srcDb.view(devGuids[i]).commitSource('s', 'v1', Array.from({ length: 15 }, (_, j) =>
        syncRecord(`d${i}-r${j}`, now - 10_000 + j * 10, 100 + i * 10)
      ), now);
      srcDb.saveSetting('published:' + devGuids[i], now);
    }

    // 1. mergeFromDatabaseFile with tiny 0.001ms budget splits 3 devices across multiple partial ticks and catches up.
    const srcFile = pluginDatabasePath(srcDir);
    const rounds = [];
    for (let attempt = 0; attempt < 10; attempt++) {
      const res = await mergeFromDatabaseFile(dstDb, srcFile, { localGuid: dstDb.deviceGuid, maxDurationMs: 0.001, now });
      rounds.push(res);
      if (!res.partial) break;
    }
    assert.ok(rounds.length >= 2, 'tiny per-tick budget must split multi-device merge across ticks');
    assert.equal(rounds[0].partial, true, 'first tick returns partial=true');
    assert.equal(rounds.at(-1).partial, false, 'final tick finishes with partial=false');
    for (const g of devGuids) {
      assert.equal(dstDb.view(g)?.buckets(0).reduce((s, b) => s + b.counters[0], 0), 15);
    }

    // 2. createReplicaSync with tiny budget splits initial create across ticks via syncCursor resume.
    const collector = createInProcessCollector(remoteDir);
    const begins = [];
    const sync = createReplicaSync({
      db: srcDb, every: 0, batchSize: 10, maxDurationMs: 0.001,
      targets: () => [{ id: 'p', collector }],
      send: async (col, method, data) => {
        if (method === 'replicaBegin') begins.push(data.mode);
        return col.request(method, data);
      }
    });
    try {
      for (let step = 0; step < 30; step++) {
        sync.tick();
        await delay(40);
        const rev = await replicaRevision(replicaDatabasePath(remoteDir, srcOwner));
        if (rev && rev.revision === srcDb.setting('revision', 0)) break;
      }
      const finalRep = await replicaRevision(replicaDatabasePath(remoteDir, srcOwner));
      assert.ok(begins.filter(m => m === 'create').length >= 2, 'create mode resumed across multiple ticks');
      assert.ok(finalRep, 'replica completed with syncCursor cleared');
      assert.equal(finalRep.revision, srcDb.setting('revision', 0));
    } finally {
      await sync.close();
      await collector.close();
    }
  } finally {
    srcDb.close();
    dstDb.close();
  }
});

test('timestamp index keeps colliding device prefixes separate and streamed rows keep the same order', async t => {
  const root = await directory(t);
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC' });
  try {
    const left = db.deviceGuid, right = left.slice(0, 5) + randomUUID().slice(5);
    for (const [guid, at] of [[left, now - 2000], [right, now]]) {
      db.register(guid, 'linux');
      const view = db.view(guid);
      view.commitSource('logs', 'one', [syncRecord('b', at), syncRecord('a', at), syncRecord('c', at - 500)], now);
      assert.deepEqual([...db.view(guid, { streamDetails: true }).details(at)], view.details(at));
    }
    const devices = db.syncManifest({ includeDays: false }).devices;
    assert.equal(devices[left].latestAt, now - 2000);
    assert.equal(devices[right].latestAt, now);
    assert.deepEqual(db.view(left).details(now - 1000), []);
    assert.deepEqual(db.view(right).details(now).map(r => r.id), ['a', 'b']);
    assert.equal(db.deviceMaxAt(left), now - 2000);
  } finally { db.close(); }
});

test('channel reads invalidate cached rows on path, session and concurrent database changes', async t => {
  const root = await directory(t);
  const owner = randomUUID();
  const { guid } = seedLocalDeviceData(root, owner, [syncRecord('first', now - 1000)]);
  const collection = await makeTestCollection(root, { store: new Map([['tps:database-primary', owner]]) });
  const target = { key: 'same', worktreeId: 'one', worktreePath: '/project' };
  const ids = async opts => (await collection.read({ ...target, ...opts })).session.records.map(r => r.id);
  try {
    assert.deepEqual(await ids(), ['first']);
    assert.deepEqual(await ids({ worktreePath: '/other' }), []);
    assert.deepEqual(await ids({ worktreePath: '/other', sessions: [{ provider: 'codex', sessionId: 'session' }] }), ['first']);
    assert.deepEqual(await ids(), ['first']);
    const concurrent = openPluginDatabase(root, { owner, deviceGuid: guid, timeZone: 'UTC' });
    try { concurrent.view(guid).commitSource('extra', 'two', [syncRecord('second', now)], now); }
    finally { concurrent.close(); }
    assert.deepEqual(await ids(), ['second', 'first']);
  } finally { await collection.close(); }
});

test('adding a local replica skips unchanged files but a new primary must recover from them again', async t => {
  const base = await directory(t);
  const local = path.join(base, 'local'), owner = randomUUID();
  const store = new Map([['tps:database-primary', owner]]);
  const add = async (name, age) => {
    const root = path.join(base, name), source = randomUUID();
    seedLocalDeviceData(root, source, [syncRecord(name, now - age)]);
    const file = replicaDatabasePath(local, source);
    await mkdir(path.dirname(file), { recursive: true });
    await copyFile(pluginDatabasePath(root), file);
    return file;
  };
  const first = await add('first', 3000);
  const exec = DatabaseSync.prototype.exec;
  let firstReads = 0;
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    if (sql === 'BEGIN' && path.basename(this.prepare('PRAGMA database_list').get().file) === path.basename(first)) firstReads++;
    return exec.call(this, sql);
  });
  let plugin = await makeTestCollection(local, { store });
  try {
    plugin.start();
    await waitFor(() => plugin.summary()?.windows?.past365.requests === 1);
    assert.ok(firstReads > 0);
    const before = firstReads;
    await add('second', 2000);
    await waitFor(() => plugin.summary()?.windows?.past365.requests === 2);
    assert.equal(firstReads, before);
  } finally { await plugin.close(); }
  const before = firstReads;
  await unlink(pluginDatabasePath(local));
  plugin = await makeTestCollection(local, { store });
  try {
    plugin.start();
    await waitFor(() => plugin.summary()?.windows?.past365.requests === 2);
    assert.ok(firstReads > before);
  } finally { await plugin.close(); }
});

test('an oversized commit writes all rows and keeps the larger delta allowance while a sync snapshot is pinned', async t => {
  const root = await directory(t);
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC' });
  try {
    const guid = db.deviceGuid;
    db.register(guid, 'linux');
    const view = db.view(guid);
    const records = prefix => Array.from({ length: 1000 }, (_, i) => syncRecord(prefix + i, now - i));
    const initial = db.setting('revision');
    view.commitSource('bulk', '1', records('first'), now);
    assert.equal(db.changesSince(initial), null);
    assert.equal(view.details().length, 1000);
    const snapshot = db.openSyncSnapshot();
    try {
      view.commitSource('bulk', '2', records('second'), now);
      const changes = db.changesSince(snapshot.revision);
      assert.equal(changes.length, 1);
      assert.equal(changes[0].details.length, 1000);
      assert.equal(changes[0].seen.length, 1000);
      assert.equal(changes[0].detail_channels.length, 1000);
      assert.equal(view.details().length, 2000);
    } finally { snapshot.close(); }
    const after = db.setting('revision');
    view.commitSource('bulk', '3', records('third'), now);
    assert.equal(db.changesSince(after), null);
    assert.equal(view.details().length, 3000);
    assert.equal(view.channelDetails('/project', []).length, 100);
  } finally { db.close(); }
});

test('an unfinished compact replica exposes its original cursor only to compatible collectors', async t => {
  const root = await directory(t), owner = randomUUID(), key = randomBytes(12).toString('hex');
  const operations = createRemoteOperations(root);
  const request = (method, data) => operations.execute({ method, data }, () => {});
  try {
    await request('replicaBegin', { key, mode: 'create', owner, dbGeneration: randomUUID(), reset: true, baseRevision: 6 });
    await request('replicaEnd', { key, abort: true });
    const state = await request('replicaStatus', { owner });
    assert.deepEqual(state.syncCursor, { table: 'settings', cursor: null });
    assert.equal(state.syncBase, 6);
    const db = openReadonlyDatabase(replicaDatabasePath(root, owner));
    try {
      const saved = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='syncCursor'").get().value);
      assert.equal(saved.table, undefined, 'older clients restart instead of indexing views');
      assert.deepEqual(saved.compact, state.syncCursor);
    } finally { db.close(); }
  } finally { await operations.close(); }
});
