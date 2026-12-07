import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFile, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { openRemoteCollector, transferId } from '../src/collection-transport.mjs';
import { legacyDatabasePath, openPluginDatabase, openTokensManagerDb, pluginDatabasePath } from '../src/database.mjs';
import { makeLeaderboardPacket } from '../src/leaderboard_stats.mjs';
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
  const db = openTokensManagerDb(root, { timeZone });
  try {
    db.commitSource('fixture', 'base', [row], now);
    db.saveSetting('lastPublishedAt', now);
    return { guid: db.deviceGuid, personal: makePersonalPacket(db, now), leaderboard: makeLeaderboardPacket(db, 47, now) };
  } finally { db.close(); }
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

test('plugin migrates both devices, preserves an interrupted replica and uploads both original identities', async t => {
  const root = await directory(t);
  const local = path.join(root, 'local'), remote = path.join(root, 'remote');
  const a = seed(local, request(150)), b = seed(remote, request(350));
  const archived = seed(path.join(root, 'offline'), { ...request(720), id: 'archived-request' });
  const archivedDirectory = path.join(local, 'remote_device', archived.guid);
  await mkdir(archivedDirectory, { recursive: true });
  await writeFile(path.join(archivedDirectory, 'personal.json'), JSON.stringify(archived.personal));
  await writeFile(path.join(archivedDirectory, 'leaderboard.json'), JSON.stringify({ 47: archived.leaderboard }));
  const store = new Map(), packets = [], errors = [];
  const selected = { id: 'ssh:fixture', name: 'fixture', aliases: ['runtime:fixture'], destination: { host: 'fixture', port: 22, username: 'test' } };
  const orca = {
    storage: { get: async key => store.get(key), set: async (key, value) => store.set(key, value) },
    settings: { get: async key => key === 'replicaHosts' ? 'fixture' : undefined },
    log: message => errors.push(message)
  };
  let copies = 0, interrupt = false;
  const plugin = await createPluginCollection(orca, {
    root: local, initialZone: 'UTC', endpoint: 'https://example.invalid', releaseVersion: '1.6.8.1',
    lookup: async () => [selected], scanEvery: 35, replicaEvery: 70,
    parser: { async *readSince() {} },
    openRemote: route => openRemoteCollector(route, { launch: launchFixture(remote, { USERPROFILE: remote, HOME: remote }) }),
    copy: async (_route, direction, from, to) => {
      if (direction === 'get') return copyFile(to, from);
      copies++;
      if (interrupt) {
        await writeFile(to, 'partial data');
        throw new Error('Simulated disconnect');
      }
      await copyFile(from, to);
    },
    fetcher: async (url, options) => {
      if (url.endsWith('/config')) return Response.json({ speedSampleWindowMs: 90_000_000 });
      const packet = validatePacket(options.body, 47, Date.now(), 1_000_000);
      assert.ok(packet);
      packets.push(packet);
      return Response.json({ ok: true });
    }
  });
  try {
    plugin.start();
    await waitFor(() => plugin.summary().progress.done === 3);
    await waitFor(() => replicaRevision(pluginDatabasePath(remote)));
    const saved = await replicaRevision(pluginDatabasePath(remote));
    interrupt = true;
    assert.equal(plugin.setTimeZone('Asia/Shanghai').ok, true);
    await waitFor(() => errors.some(message => message.includes('Simulated disconnect'))).catch(async error => {
      const here = await replicaRevision(pluginDatabasePath(local));
      throw new Error(JSON.stringify({ recent: errors.slice(-5), here, saved, copies }), { cause: error });
    });
    assert.deepEqual(await replicaRevision(pluginDatabasePath(remote), true), saved);
    interrupt = false;
    await waitFor(async () => (await replicaRevision(pluginDatabasePath(remote)))?.revision > saved.revision);
    assert.ok(copies >= 3);
    plugin.setTimeZone('UTC');
    plugin.setCredential({ accountId: 47, token: randomBytes(32).toString('base64url') });
    await waitFor(() => packets.some(packet => packet.deviceGuid === a.guid) && packets.some(packet => packet.deviceGuid === b.guid));
    assert.deepEqual(packets.find(packet => packet.deviceGuid === b.guid).samples, b.leaderboard.samples);
    const archivedPacket = await waitFor(() => packets.find(packet => packet.deviceGuid === archived.guid));
    assert.deepEqual(archivedPacket.samples, archived.leaderboard.samples);
    const { session } = await plugin.read({ executionHostId: 'runtime:fixture', worktreeId: 'fixture', worktreePath: '/project',
      sessions: [{ provider: 'codex', sessionId: 'session' }] });
    assert.equal(session.records[0].freshInputTokens, 350);
  } finally { await plugin.close(); }
});
