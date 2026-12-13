import test from 'node:test';
import assert from 'node:assert/strict';
import { CHANNEL_RESETS_KEY, createTpsController, publicChannelId } from '../src/controller.mjs';
import { createChannelCache } from '../src/channel-cache.mjs';
import { openLocalUsageDb } from '../src/local-usage-db.mjs';
import { createLocalePreferences } from '../src/locales.mjs';

function fakeHost(saved = null) {
  const handlers = new Map(), hostCalls = [], posts = [];
  const register = (name, fn) => { handlers.set(name, fn); return { dispose: () => handlers.delete(name) }; };
  return { handlers, hostCalls, posts, orca: {
    panels: { handle: register, post: (event, data) => posts.push({ event, data }) },
    commands: { register }, storage: { get: async () => saved },
    host: { call: async (method, params) => { hostCalls.push({ method, params }); } },
    log() {}
  } };
}
const target = id => ({ key: `pane:${id}`, provider: 'codex', sessionId: id, transcriptPath: `/private/${id}.jsonl` });
const result = (id, speed = 10, cache = 0.75, estimated = true) => ({ session: {
  id: `codex:${id}`, title: id, provider: 'codex', path: `/private/${id}.jsonl`,
  records: [{ id: `req-${id}-${speed}`, completedAt: 100, outputTokens: 250, durationMs: 25000,
    tokensPerSecond: speed, isEstimatedSpeed: estimated, cacheHitRate: cache }]
}, warnings: [] });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const settle = () => new Promise(resolve => setImmediate(resolve));

const clearTarget = ({ instanceId, generation, activeSession }) => ({ instanceId, generation, channelId: activeSession.id });
const emptyStats = { requests: 0, tokens: 0, durationMs: 0, averageTps: 0, averageCacheHitRate: 0, estimated: false };

function channelFixture(t) {
  const db = openLocalUsageDb(':memory:');
  t.after(() => db.close());
  const saved = new Map();
  const fixture = {
    saved, now: 1000, channel: 'a', rows: [],
    async start() {
      const host = fakeHost();
      host.orca.storage = {
        get: async key => structuredClone(saved.get(key)),
        set: async (key, value) => { saved.set(key, structuredClone(value)); }
      };
      const clock = () => fixture.now;
      const controller = createTpsController(host.orca, {
        now: clock, focusPollMs: 0, cache: createChannelCache(db, { now: clock }),
        readActive: async () => ({ target: {
          key: fixture.channel, worktreeId: fixture.channel, worktreePath: '/private/repo', sessions: []
        } }),
        readSession: async target => ({ session: {
          id: 'channel:' + target.worktreeId, provider: 'channel', records: await fixture.rows
        } })
      });
      t.after(controller.stop);
      await controller.start();
      return { ...controller, ...host, clear: (state = controller.state()) =>
        host.handlers.get('tps.clear-channel')(clearTarget(state)) };
    }
  };
  return fixture;
}

test('channel stats follow the 100 visible requests, including cache tokens and only valid speeds', async t => {
  const f = channelFixture(t);
  const row = i => ({ id: String(i), provider: 'codex', completedAt: i,
    freshInputTokens: i, outputTokens: 10, cacheReadTokens: 20, cacheCreationTokens: 5 });
  f.rows = Array.from({ length: 100 }, (_, i) => row(i + 1));
  Object.assign(f.rows[0], { tokensPerSecond: 120, durationMs: 2175, cacheHitRate: 0 });
  Object.assign(f.rows[1], { tokensPerSecond: 80, isEstimatedSpeed: true, durationMs: 2020, cacheHitRate: 0.75 });
  Object.assign(f.rows[2], { tokensPerSecond: 0 });
  Object.assign(f.rows[3], { tokensPerSecond: NaN });
  const c = await f.start();
  assert.deepEqual(c.state().channelStats, {
    requests: 100, tokens: 8550, durationMs: 4195, averageTps: 100, averageCacheHitRate: 0.375, estimated: true
  });
  f.rows.push({ ...row(101), tokensPerSecond: 101, durationMs: 3400, cacheHitRate: 1 });
  const next = await c.refresh();
  assert.equal(next.records.at(-1).completedAt, 2);
  assert.deepEqual(next.channelStats, {
    requests: 100, tokens: 8650, durationMs: 5420, averageTps: 90.5, averageCacheHitRate: 0.875, estimated: true
  });
  assert.equal(f.saved.size, 0, 'ordinary refreshes must not persist counters');
  assert.deepEqual((await c.clear()).channelStats, emptyStats);
  f.rows.push(...Array.from({ length: 101 }, (_, i) => row(1001 + i)));
  const rolled = await c.refresh();
  assert.equal(rolled.records.at(-1).completedAt, 1002);
  assert.deepEqual(rolled.channelStats, { ...emptyStats, requests: 100, tokens: 108650, averageCacheHitRate: null });
});

test('channel duration adds parallel requests and the mean counts zero hits but skips missing or invalid rates', async t => {
  const f = channelFixture(t);
  const row = (id, durationMs, cacheHitRate) => ({ id, provider: 'codex', completedAt: 999, durationMs, cacheHitRate });
  f.rows = [row('a', 110, 0), row('b', 800, 0.25), row('c', 5000, undefined),
    row('d', null, 1.1), row('e', -5, -0.5), row('f', NaN, NaN)];
  const c = await f.start();
  assert.deepEqual(c.state().channelStats, { ...emptyStats, requests: 6, durationMs: 5910, averageCacheHitRate: 0.125 });
  f.rows[1] = row('b', 1000, 0.5);
  assert.deepEqual((await c.refresh()).channelStats,
    { ...emptyStats, requests: 6, durationMs: 6110, averageCacheHitRate: 0.25 });
  assert.deepEqual((await c.clear()).channelStats, emptyStats);
});

test('clearing one channel survives cached reads, late scans and a restart without changing another channel', async t => {
  const f = channelFixture(t);
  const row = i => ({ id: String(i), provider: 'codex', completedAt: i, outputTokens: 23, tokensPerSecond: 91,
    durationMs: 350, cacheHitRate: 0.5 });
  const old = [row(100), row(1000)];
  f.rows = old;
  const c = await f.start();
  const before = c.state(), pending = deferred();
  f.rows = pending.promise;
  const reading = c.refresh();
  await settle();
  const cleared = await c.clear();
  assert.deepEqual(cleared.channelStats, emptyStats);
  assert.deepEqual(cleared.records, []);
  assert.deepEqual(c.posts.at(-1).data.channelStats, emptyStats);
  assert.deepEqual(f.saved.get(CHANNEL_RESETS_KEY), { [before.activeSession.id]: 1000 });
  pending.resolve([...old, row(999)]);
  await reading;
  assert.deepEqual(c.state().records, []);
  f.rows = old;
  f.channel = 'b';
  const second = await c.refresh();
  assert.equal(second.records.length, 2);
  await c.clear(before);
  assert.equal(c.state().channelStats.requests, 2, 'stale clicks cannot clear another channel');
  f.channel = 'a';
  await c.refresh();
  assert.deepEqual(c.state().channelStats, emptyStats);
  f.now++;
  f.rows = [...old, row(f.now)];
  const next = await c.refresh();
  assert.deepEqual(next.channelStats, { ...emptyStats, requests: 1, tokens: 23, durationMs: 350, averageTps: 91, averageCacheHitRate: 0.5 });
  await c.clear(before);
  assert.equal(c.state().records.length, 1, 'old generations must be ignored even on the same channel');
  await c.stop();
  const restarted = await f.start();
  assert.equal(restarted.state().records.length, 1);
  assert.deepEqual(restarted.state().channelStats, next.channelStats);
  assert.ok(restarted.posts.every(p => p.data.records.every(r => r.completedAt > 1000)));
  await restarted.clear(next);
  assert.equal(restarted.state().records.length, 1, 'stale plugin instances must be ignored');
  f.channel = 'b';
  assert.equal((await restarted.refresh()).channelStats.requests, 3);
  await restarted.clear();
  f.channel = 'a';
  assert.equal((await restarted.refresh()).channelStats.requests, 1);
  assert.equal(Object.keys(f.saved.get(CHANNEL_RESETS_KEY)).length, 2);
});

test('a failed reset keeps the cards and a slow reset cannot erase later completions', async t => {
  const f = channelFixture(t);
  f.rows = [{ id: 'old', provider: 'codex', completedAt: 1000, outputTokens: 5 }];
  const c = await f.start();
  const original = c.state();
  c.orca.storage.set = async () => { throw new Error('storage busy'); };
  await assert.rejects(c.clear(), /storage busy/);
  assert.deepEqual(c.state(), original);
  const write = deferred();
  c.orca.storage.set = () => write.promise;
  const clearing = c.clear();
  f.now++;
  f.rows.push({ id: 'new', provider: 'codex', completedAt: f.now, outputTokens: 7 });
  await c.refresh();
  write.resolve();
  assert.deepEqual((await clearing).channelStats, { ...emptyStats, requests: 1, tokens: 7, averageCacheHitRate: null });
});

test('follows the active target, publishes panel records, and never updates a status bar', async () => {
  const host = fakeHost();
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: target('old-open-conversation') }),
    readSession: async active => {
      assert.equal(active.sessionId, 'old-open-conversation');
      return result(active.sessionId, 26.4, 0.75, true);
    }, focusPollMs: 0
  });
  await controller.start();
  assert.equal(controller.state().activeSession.id, 'codex:old-open-conversation');
  assert.equal(controller.state().records[0].tokensPerSecond, 26.4);
  assert.equal(controller.state().records[0].cacheHitRate, 0.75);
  assert.equal(host.posts.at(-1).data.records[0].tokensPerSecond, 26.4);
  assert.deepEqual(host.hostCalls, []);
  assert.ok(!JSON.stringify(controller.state()).includes('/private'));
  assert.ok(!host.handlers.has('tps.select') && !host.handlers.has('tps.configure'));
  controller.stop();
});

test('exact proxy record keeps non-estimated speed and high cache hit rate in state', async () => {
  const host = fakeHost();
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: target('proxy-session') }),
    readSession: async () => ({
      session: {
        id: 'codex:proxy-session', title: 'proxy', provider: 'codex', path: '/private/p.jsonl',
        records: [
          { id: 'newest', completedAt: 200, outputTokens: 300, durationMs: 4000, firstTokenMs: 1000, generationMs: 3000,
            dataSource: 'proxy', tokensPerSecond: 85.7, isEstimatedSpeed: false, cacheHitRate: 0.9996 },
          { id: 'older', completedAt: 100, outputTokens: 200, durationMs: 10000,
            dataSource: 'codex_session', tokensPerSecond: 20, isEstimatedSpeed: true, cacheHitRate: 0.5 }
        ]
      }, warnings: []
    }),
    focusPollMs: 0
  });
  await controller.start();
  assert.equal(controller.state().records[0].tokensPerSecond, 85.7);
  assert.equal(controller.state().records[0].isEstimatedSpeed, false);
  assert.equal(controller.state().records[0].cacheHitRate, 0.9996);
  assert.deepEqual(host.hostCalls, []);
  controller.stop();
});

test('switch clears records and timestamp before the next file finishes loading', async () => {
  const host = fakeHost(), pendingB = deferred();
  let active = target('a');
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: active }),
    readSession: async value => value.sessionId === 'b' ? pendingB.promise : result('a'), focusPollMs: 0
  });
  await controller.start();
  active = target('b');
  const refreshing = controller.refresh();
  await settle();
  assert.equal(controller.state().activeSession.id, 'codex:b');
  assert.deepEqual(controller.state().records, []);
  assert.equal(controller.state().updatedAt, null);
  assert.deepEqual(host.posts.at(-1).data.records, []);
  pendingB.resolve(result('b', 20, 0));
  await refreshing;
  assert.equal(controller.state().records[0].tokensPerSecond, 20);
  assert.equal(controller.state().records[0].cacheHitRate, 0);
  assert.equal(host.posts.at(-1).data.records[0].tokensPerSecond, 20);
  controller.stop();
});

test('a slow previous conversation cannot block or replace the new one', async () => {
  const host = fakeHost(), pendingA = deferred();
  let active = target('a');
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: active }),
    readSession: async value => value.sessionId === 'a' ? pendingA.promise : result('b', 20), focusPollMs: 0
  });
  const starting = controller.start();
  await settle();
  active = target('b');
  await controller.refresh();
  pendingA.resolve(result('a', 99));
  await starting;
  assert.equal(controller.state().activeSession.id, 'codex:b');
  assert.equal(controller.state().records[0].tokensPerSecond, 20);
  assert.ok(!host.posts.some(item => item.data.records.some(record => record.tokensPerSecond === 99)));
  controller.stop();
});

test('A to B to A rejects the first A even when the target identity returns', async () => {
  const host = fakeHost(), reads = [deferred(), deferred(), deferred()];
  let active = target('a'), count = 0;
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: active }), readSession: async () => reads[count++].promise, focusPollMs: 0
  });
  const first = controller.start(); await settle();
  active = target('b'); const second = controller.refresh(); await settle();
  active = target('a'); const third = controller.refresh(); await settle();
  reads[2].resolve(result('a', 30)); await third;
  reads[1].resolve(result('b', 20)); await second;
  reads[0].resolve(result('a', 10)); await first;
  assert.equal(controller.state().generation, 3);
  assert.equal(controller.state().records[0].tokensPerSecond, 30);
  assert.equal(host.posts.at(-1).data.records[0].tokensPerSecond, 30);
  controller.stop();
});

test('unknown target and read errors never retain another conversation', async () => {
  const host = fakeHost(); let active = target('a');
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: active, message: active ? '' : '当前页面不是对话。' }),
    readSession: async value => { if (value.sessionId === 'b') throw new Error('/private/file'); return result('a'); }, focusPollMs: 0
  });
  await controller.start();
  // A real conversation switch (no transient busy-state) clears everything immediately,
  // even though the target is momentarily unknown.
  active = null; await controller.refresh();
  assert.equal(controller.state().activeSession, null);
  assert.deepEqual(controller.state().records, []);
  assert.equal(controller.state().updatedAt, null);
  assert.equal(controller.state().emptyMessage, '当前页面不是对话。');
  active = target('b'); await controller.refresh();
  assert.deepEqual(controller.state().records, []);
  assert.match(controller.state().warnings[0], /读取失败/);
  assert.ok(!JSON.stringify(controller.state()).includes('/private'));
  controller.stop();
});

test('wrong session returned by a reader is rejected and missing numeric data stays unknown', async () => {
  const host = fakeHost(); let wrong = true;
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: target('a') }),
    readSession: async () => wrong ? result('b') : result('a', null, NaN), focusPollMs: 0
  });
  await controller.start();
  assert.deepEqual(controller.state().records, []);
  wrong = false; await controller.refresh();
  assert.equal(controller.state().records[0].tokensPerSecond, null);
  assert.ok(Number.isNaN(controller.state().records[0].cacheHitRate));
  controller.stop();
});

test('frequent focus checks do not rescan unchanged data before the refresh interval', async () => {
  const host = fakeHost(); let time = 0, reads = 0, active = target('a');
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: active }),
    readSession: async value => { reads++; return result(value.sessionId); },
    now: () => time, pollMs: 5000, focusPollMs: 0
  });
  await controller.start();
  time = 1000; await controller.checkActive(); assert.equal(reads, 1);
  active = target('b'); await controller.checkActive(); assert.equal(reads, 2);
  time = 6001; await controller.checkActive(); assert.equal(reads, 3);
  controller.stop();
});

test('rapid conversation switch publishes only the newly active conversation without host status-bar calls', async () => {
  const host = fakeHost();
  let active = target('a');
  const reads = [];
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: active }),
    readSession: async value => { reads.push(value.sessionId); return result(value.sessionId, value.sessionId === 'a' ? 10 : 20); },
    focusPollMs: 0
  });
  await controller.start(); await settle();
  const refreshingA = controller.refresh(); await settle();
  active = target('b');
  const refreshingB = controller.refresh(); await settle();
  assert.equal(reads.at(-1), 'b');
  assert.equal(controller.state().records[0].tokensPerSecond, 20);
  assert.equal(host.posts.at(-1).data.activeSession.id, 'codex:b');
  await Promise.all([refreshingA, refreshingB]); await settle();
  assert.equal(host.posts.at(-1).data.records[0].tokensPerSecond, 20);
  assert.deepEqual(host.hostCalls, []);
  controller.stop();
});

test('stop unregisters handlers and ignores in-flight file reads', async () => {
  const host = fakeHost(), pending = deferred();
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: target('a') }), readSession: async () => pending.promise, focusPollMs: 0
  });
  const starting = controller.start(); await settle();
  controller.stop(); const count = host.posts.length;
  pending.resolve(result('a')); await starting;
  assert.equal(host.handlers.size, 0);
  assert.equal(host.posts.length, count);
  assert.deepEqual(controller.state().records, []);
});

test('routine limits stay hidden while actual read problems remain visible', async () => {
  const host = fakeHost(); let actualError = false;
  const locales = await createLocalePreferences({ get: async () => 'zh-CN', set: async () => {} });
  const controller = createTpsController(host.orca, {
    locales,
    readActive: async () => ({ target: target('a') }),
    readSession: async () => ({ ...result('a'), warnings: [
      '仅读取最近 100 个文件会话及最多 10 个数据库。',
      ['notice.large-session', 'codex'],
      ...(actualError ? [['notice.partial-session-scan', 'codex', ['notice.read-failed']]] : [])
    ] }), focusPollMs: 0
  });
  await controller.start();
  assert.deepEqual(controller.state().warnings, []);
  actualError = true; await controller.refresh();
  assert.deepEqual(controller.state().warnings, ['codex：部分会话目录无法读取（读取失败）。']);
  await locales.select('en', controller.refreshLocale);
  assert.deepEqual(host.handlers.get('tps.state')().warnings,
    ['codex: Some session folders could not be read (Read failed).']);
  controller.stop();
});

test('panel delivery failure is logged without breaking state updates', async () => {
  const host = fakeHost();
  const logs = [];
  host.orca.log = message => logs.push(message);
  host.orca.panels.post = () => { throw new Error('closed panel'); };
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: target('a') }), readSession: async () => result('a'), focusPollMs: 0
  });
  await controller.start();
  assert.equal(controller.state().records[0].tokensPerSecond, 10);
  assert.ok(logs.length > 0);
  assert.deepEqual(host.hostCalls, []);
  controller.stop();
});

test('long-running agent busy-state keeps prior records instead of flashing them away', async () => {
  const host = fakeHost();
  let active = target('a'), busyPage = false, time = 0;
  const controller = createTpsController(host.orca, {
    readActive: async () => busyPage
      ? { target: null, message: '当前页签不是可统计的终端对话。' }
      : { target: active },
    readSession: async value => result(value.sessionId, 42, 0.98),
    now: () => time, pollMs: 5000, focusPollMs: 0, holdActivityMs: 100_000
  });
  await controller.start();
  assert.equal(controller.state().records[0].tokensPerSecond, 42);

  // Agent starts a long task; Orca briefly reports the tab as a non-terminal page.
  time = 1000;
  busyPage = true;
  await controller.refresh();
  const held = controller.state();
  assert.equal(held.records.length, 1, 'records must survive transient busy-state');
  assert.equal(held.records[0].tokensPerSecond, 42);
  assert.match(held.emptyMessage, /保留最近统计/);

  // Still within retention (last fresh data at t≈0, window 100s): busy polls keep the records.
  time = 60_000;
  await controller.checkActive();
  assert.equal(controller.state().records.length, 1);
  assert.equal(controller.state().records[0].tokensPerSecond, 42);

  // After the retention window expires with no recovery, the panel finally clears.
  time = 200_000;
  await controller.checkActive();
  assert.deepEqual(controller.state().records, []);

  // Recovery restores fresh reads.
  busyPage = false;
  await controller.refresh();
  assert.equal(controller.state().records[0].tokensPerSecond, 42);
  controller.stop();
});

test('genuinely different conversation still clears records immediately', async () => {
  const host = fakeHost();
  let active = target('a');
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: active }),
    readSession: async value => result(value.sessionId, 11), focusPollMs: 0
  });
  await controller.start();
  active = target('b');
  await controller.refresh();
  assert.equal(controller.state().activeSession.id, 'codex:b');
  assert.equal(controller.state().records[0].id, 'req-b-11');
  assert.ok(!controller.state().records.some(record => record.id === 'req-a-11'));
  controller.stop();
});

test('a missed targeted read keeps the last records and surfaces the reason', async () => {
  const host = fakeHost(); let failReads = false;
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: target('a') }),
    readSession: async () => failReads
      ? { session: null, warnings: ['claude：会话读取失败（EBUSY），未生成估算数据。'] }
      : result('a', 33), focusPollMs: 0
  });
  await controller.start();
  assert.equal(controller.state().records[0].tokensPerSecond, 33);
  failReads = true;
  await controller.refresh();
  const held = controller.state();
  assert.equal(held.records.length, 1, 'transient read miss must retain records');
  assert.equal(held.records[0].tokensPerSecond, 33);
  assert.match(held.warnings[0], /读取失败/);
  failReads = false;
  await controller.refresh();
  assert.equal(controller.state().records[0].tokensPerSecond, 33);
  assert.deepEqual(controller.state().warnings, []);
  controller.stop();
});

test('a thrown read error keeps the last records with a recovery hint', async () => {
  const host = fakeHost(); let throws = false;
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: target('a') }),
    readSession: async () => { if (throws) throw new Error('EIO'); return result('a', 21); }, focusPollMs: 0
  });
  await controller.start();
  assert.equal(controller.state().records[0].tokensPerSecond, 21);
  throws = true;
  await controller.refresh();
  const held = controller.state();
  assert.equal(held.records.length, 1);
  assert.equal(held.records[0].tokensPerSecond, 21);
  assert.match(held.warnings[0], /保留上次统计/);
  controller.stop();
});

test('a disconnected remote channel retains its records and last successful refresh time', async t => {
  const host = fakeHost();
  const remote = { key: 'remote', worktreeId: 'project', executionHostId: 'runtime:host', sessions: [] };
  let now = 100, connected = true;
  const controller = createTpsController(host.orca, {
    now: () => now,
    focusPollMs: 0,
    readActive: async () => ({ target: remote }),
    readSession: async () => connected
      ? { session: { id: 'channel:project', provider: 'channel', records: [{ tokensPerSecond: 25 }] } }
      : { session: null, warnings: ['远程连接中断'] }
  });
  t.after(controller.stop);
  await controller.start();
  connected = false;
  now = 200;
  await controller.refresh();
  assert.equal(controller.state().records[0].tokensPerSecond, 25);
  assert.equal(controller.state().updatedAt, 100);
  assert.deepEqual(controller.state().warnings, ['远程连接中断']);
  connected = true;
  await controller.refresh();
  assert.equal(controller.state().updatedAt, 200);
  assert.deepEqual(controller.state().warnings, []);
});

test('open channels are collected in the background and switching displays cached data before I/O replies', async t => {
  const host = fakeHost();
  const db = openLocalUsageDb(':memory:');
  t.after(() => db.close());
  const cache = createChannelCache(db, { now: () => 500 });
  const local = { key: 'local', worktreeId: 'local', sessions: [] };
  const remote = { key: 'remote', worktreeId: 'remote', executionHostId: 'runtime:host', sessions: [] };
  const partial = deferred(), requests = [];
  let current = local, pause = false;
  const reply = worktreeId => ({
    session: { provider: 'channel', id: 'channel:' + worktreeId, records: [
      { id: worktreeId, provider: 'codex', completedAt: 400, tokensPerSecond: worktreeId === 'local' ? 30 : 75 }
    ] },
    warnings: []
  });
  const controller = createTpsController(host.orca, {
    cache, focusPollMs: 0, now: () => 500,
    readActive: async () => ({ target: current, openTargets: [local, remote] }),
    readSession: async target => {
      requests.push(target.worktreeId);
      if (pause && target.worktreeId === remote.worktreeId) return partial.promise;
      return reply(target.worktreeId);
    }
  });
  t.after(() => controller.stop());
  await controller.start();
  await settle();
  assert.deepEqual(requests, ['local', 'remote']);
  assert.equal(db.readPanel('current-data', publicChannelId(local)).value.records.length, 1);
  assert.equal(db.readPanel('current-data', publicChannelId(remote)), null);
  pause = true;
  current = remote;
  const switched = controller.checkActive();
  await settle();
  assert.equal(controller.state().records[0].tokensPerSecond, 75);
  assert.equal(controller.state().updatedAt, 500);
  assert.equal(controller.state().loading, false);
  const posts = host.posts.length;
  partial.resolve(reply('remote'));
  await switched;
  assert.equal(host.posts.length, posts, 'same records must not refresh the panel');
});

test('channel target aggregates records, refreshes in-place when channel panes change, and clears on channel switch', async () => {
  const host = fakeHost();
  let currentTarget = {
    key: 'ch-1',
    worktreeId: 'repo-1::/private/proj/1.5.0',
    worktreePath: '/private/proj/1.5.0',
    title: 'proj/1.5.0',
    sessions: [{ provider: 'claude', sessionId: 's1', transcriptPath: '/private/s1.jsonl' }]
  };
  const calls = [];
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: currentTarget }),
    readSession: async active => {
      calls.push({ count: active.sessions?.length ?? 0 });
      const id = `channel:${active.worktreeId}`;
      return {
        session: {
          id, title: active.title, provider: 'channel', updatedAt: 500,
          records: [{
            id: `req-${calls.length}`, provider: active.sessions.length > 1 ? 'codex' : 'claude',
            completedAt: 500 + calls.length, outputTokens: 240, durationMs: 3000,
            tokensPerSecond: active.sessions.length > 1 ? 80 : 60, isEstimatedSpeed: true, cacheHitRate: 0.9
          }]
        },
        warnings: []
      };
    },
    now: () => 1000,
    pollMs: 5000,
    focusPollMs: 0
  });

  await controller.start();
  const channelId = controller.state().activeSession.id;
  assert.ok(!channelId.includes('/private'));
  assert.equal(controller.state().activeSession.provider, 'channel');
  assert.equal(controller.state().activeSession.title, 'proj/1.5.0');
  assert.equal(controller.state().records[0].tokensPerSecond, 60);
  assert.ok(!JSON.stringify(controller.state()).includes('/private'));

  // Same channel gains a second registered pane within pollMs: refreshes in-place without wiping prior records or bumping generation.
  const genBefore = controller.state().generation;
  currentTarget = {
    ...currentTarget,
    sessions: [
      ...currentTarget.sessions,
      { provider: 'codex', sessionId: 's2', transcriptPath: '/private/s2.jsonl' }
    ]
  };
  await controller.checkActive();
  assert.equal(controller.state().generation, genBefore, 'same channel keeps generation');
  assert.equal(controller.state().activeSession.id, channelId, 'pane changes keep the public channel identity');
  assert.equal(controller.state().records[0].tokensPerSecond, 80, 'new pane triggers immediate channel re-read');
  assert.equal(host.posts.at(-1).data.records[0].tokensPerSecond, 80);

  // Switching to another channel increments generation and switches cleanly.
  currentTarget = {
    key: 'ch-2',
    worktreeId: 'repo-1::/private/proj/main',
    worktreePath: '/private/proj/main',
    title: 'proj/main',
    sessions: []
  };
  await controller.checkActive();
  assert.equal(controller.state().generation, genBefore + 1);
  assert.equal(controller.state().activeSession.title, 'proj/main');
  controller.stop();
});

test('channel identities are stable and keep local paths out of state, responses and pushes', async () => {
  const host = fakeHost();
  const original = {
    key: JSON.stringify(['/private/orca-profile', 'profile-a', 'repo::/private/project']),
    worktreeId: 'repo::/private/project', worktreePath: '/private/project', title: 'project',
    sessions: [{ provider: 'codex', sessionId: 'session-a', transcriptPath: '/private/session-a.jsonl' }]
  };
  let active = original;
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: active }),
    readSession: async value => ({
      session: { id: `channel:${value.worktreeId}`, provider: 'channel', path: '/private/log.jsonl', records: [] },
      warnings: []
    }),
    focusPollMs: 0
  });
  const publicId = () => controller.state().activeSession.id;
  const assertPrivate = () => {
    assert.ok(!JSON.stringify(controller.state()).includes('/private'));
    assert.ok(!JSON.stringify(host.handlers.get('tps.state')()).includes('/private'));
    assert.ok(!JSON.stringify(host.posts).includes('/private'));
  };

  await controller.start();
  const initialId = publicId();
  assertPrivate();

  active = { ...original, sessions: [] };
  await controller.refresh();
  assert.equal(publicId(), initialId, 'adding or removing panes cannot change the channel identity');

  active = { ...original, key: JSON.stringify(['/private/orca-profile', 'profile-b', 'repo::/private/project']) };
  await controller.refresh();
  const otherProfileId = publicId();
  assert.notEqual(otherProfileId, initialId, 'the same worktree in a different profile has a distinct identity');

  active = { ...original, worktreeId: 'repo::/private/other', worktreePath: '/private/other' };
  await controller.refresh();
  assert.notEqual(publicId(), initialId, 'different worktrees have distinct identities');
  assert.notEqual(publicId(), otherProfileId);

  active = original;
  await controller.refresh();
  assert.equal(publicId(), initialId, 'returning to the original channel restores its identity');
  assertPrivate();
  controller.stop();
});

test('initial startup with no active target clears loading state immediately', async () => {
  const host = fakeHost();
  const controller = createTpsController(host.orca, {
    readActive: async () => ({ target: null, message: '当前没有打开对话。' }),
    readSession: async () => { throw new Error('must not be called'); },
    focusPollMs: 0
  });
  await controller.start();
  assert.equal(controller.state().loading, false);
  assert.equal(controller.state().emptyMessage, '当前没有打开对话。');
  controller.stop();
});

test('watchWorkspace subscribes to workspace and agent events and forwards workspace.changed context', async () => {
  const host = fakeHost();
  const listeners = new Map();
  const seenContexts = [];
  let reads = 0;
  host.orca.events = {
    on(event, fn) {
      listeners.set(event, fn);
      return { dispose: () => listeners.delete(event) };
    }
  };
  const controller = createTpsController(host.orca, {
    watchWorkspace: true, livePollMs: 0, focusPollMs: 60_000,
    onWorkspaceChanged: ctx => seenContexts.push(ctx),
    readActive: async () => { reads += 1; return { target: target('ev-' + reads) }; },
    readSession: async active => result(active.sessionId, 30, 0.8, false)
  });
  await controller.start();
  assert.deepEqual([...listeners.keys()].sort(), ['agent.status.changed', 'workspace.changed', 'workspace.created', 'workspace.removed']);
  listeners.get('workspace.changed')({ context: { workspaceId: 'ws-next' } });
  await settle();
  await settle();
  assert.deepEqual(seenContexts, [{ workspaceId: 'ws-next' }]);
  assert.equal(reads, 2);
  listeners.get('agent.status.changed')({ workspaceId: 'ws-next', state: 'done' });
  await settle();
  await settle();
  assert.equal(reads, 3);
  controller.stop();
  assert.equal(listeners.size, 0);
});
