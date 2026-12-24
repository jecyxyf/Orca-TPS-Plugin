import assert from 'node:assert/strict';
import test from 'node:test';
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import * as zlib from 'node:zlib';
import { createRemoteOperations } from '../src/remote-collector.mjs';
import { discoverUsageUnits, parseJsonl, usageSourceChanged } from '../src/harness_parser.mjs';
import { openPluginDatabase, pluginDatabasePath } from '../src/database.mjs';
import { makePersonalPacket, mergePersonalPackets } from '../src/personal_stats.mjs';

const now = Date.now() - 1000;
const timestamp = new Date(now).toISOString();
const lines = (...rows) => rows.map(r => JSON.stringify(r)).join('\n') + '\n';
const meta = (id, extra = {}) => ({ type: 'session_meta', timestamp, payload: { id, cwd: '/test', ...extra } });
const usage = (input, output, cache = 0) => ({ input_tokens: input, output_tokens: output, cached_input_tokens: cache });
const event = (input, output, cache = 0) => ({ type: 'event_msg', timestamp,
  payload: { type: 'token_count', info: { last_token_usage: usage(input, output, cache) } } });
async function folder(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'tps-cc-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const units = (root, provider = 'codex') => discoverUsageUnits(0,
  { roots: { [provider]: [root] }, includeDefaults: false, providers: [provider] });

test('Codex reads beyond 256 MiB, skips long irrelevant lines and retries a partial tail', async t => {
  const root = await folder(t);
  const file = path.join(root, 'large.jsonl');
  await writeFile(file, lines(meta('large'), event(30, 10, 5)));
  // Reuse a small block instead of allocating the log in memory.
  const chunk = Buffer.from('{"type":"note","ignored":"' + 'x'.repeat(1024 * 1024) + '"}\n');
  for (let i = 0; i < 256; i++) await appendFile(file, chunk);
  const tail = lines(event(100, 22, 80));
  await appendFile(file, tail.slice(0, -4));
  const [initial] = await units(root);
  assert.ok(initial.bytes > 256 * 1024 * 1024);
  const partial = await initial.read(async () => {});
  assert.equal(partial.complete, false);
  assert.equal(partial.records.length, 1);
  await appendFile(file, tail.slice(-4));
  const [final] = await units(root);
  const result = await final.read(async () => {});
  assert.ok(result.complete);
  assert.deepEqual(result.records.map(r => r.freshInputTokens).sort((a, b) => a - b), [20, 25]);
});

test('only completed Antigravity responses count, including cache writes and corrected steps', async t => {
  const root = await folder(t);
  const location = path.join(root, 'brain', 'test', '.system_generated', 'logs');
  await mkdir(location, { recursive: true });
  const step = (step_index, type, status) => ({ step_index, type, status, created_at: timestamp,
    input_tokens: 5, cache_read_tokens: 20, cache_write_tokens: 8, output_tokens: 7 });
  const file = path.join(location, 'transcript.jsonl');
  await writeFile(file, lines(step(0, 'CHECKPOINT', 'DONE'), step(1, 'PLANNER_RESPONSE', 'CANCELED'),
    step(2, 'PLANNER_RESPONSE', 'ERROR'), step(3, 'PLANNER_RESPONSE', 'DONE')));
  const db = openPluginDatabase(path.join(root, 'db'), { owner: randomUUID(), timeZone: 'UTC' });
  try {
    db.register(db.deviceGuid, 'linux', 'UTC');
    const view = db.view(db.deviceGuid);
    const [unit] = await units(path.join(root, 'brain'), 'antigravity');
    const old = [0, 1, 2, 3, 4].map(i => ({ id: 'antigravity_session:' + i, rawId: String(i), sessionId: 'test',
      provider: 'antigravity', dataSource: 'antigravity_session', completedAt: now, model: 'old', freshInputTokens: 5,
      outputTokens: 7, cacheReadTokens: 20, cacheCreationTokens: 0 }));
    view.commitSource(unit.key, 'old', old, now);
    const result = await unit.read();
    assert.deepEqual(result.records.map(r => r.rawId), ['3']);
    assert.equal(result.records[0].cacheCreationTokens, 8);
    const apply = () => view.commitSource(unit.key, unit.stamp, result.records, now, result.excluded);
    assert.equal(apply(), true);
    assert.equal(apply(), false);
    assert.deepEqual(view.details().map(r => r.rawId).sort(), ['3', '4']);
    const stats = mergePersonalPackets([makePersonalPacket(view, now)], 'UTC', now);
    assert.equal(stats.windows.today.requests, 2);
    assert.equal(stats.windows.today.tokens, 72);
    await appendFile(file, lines(step(1, 'PLANNER_RESPONSE', 'DONE')));
    const [finished] = await units(path.join(root, 'brain'), 'antigravity');
    const retry = await finished.read();
    assert.equal(view.commitSource(unit.key, finished.stamp, retry.records, now, retry.excluded), true);
    assert.equal(view.commitSource(unit.key, finished.stamp, retry.records, now, retry.excluded), false);
    assert.deepEqual(view.details().map(r => r.rawId).sort(), ['1', '3', '4']);
  } finally { db.close(); }
});

test('Codex switches from compressed to plain, resumes after restart and notices rewrites',
  { skip: !zlib.zstdCompressSync }, async t => {
    const root = await folder(t), plain = path.join(root, 'rollout-one.jsonl');
    const initial = lines(meta('one'), event(30, 40));
    await writeFile(plain + '.zst', zlib.zstdCompressSync(initial));
    const [archive] = await units(root);
    assert.ok(usageSourceChanged(archive));
    const first = await archive.read(async () => {}, archive.previousStamp);
    assert.equal(first.records.length, 1);
    assert.equal(usageSourceChanged(archive, first.stamp), false);
    await writeFile(plain, initial + lines(event(100, 200)));
    const next = await units(root);
    assert.equal(next.length, 1);
    assert.equal(next[0].key, archive.key);
    assert.ok(usageSourceChanged(next[0], first.stamp));
    const appended = await next[0].read(async () => {}, first.stamp);
    assert.deepEqual(appended.records.map(r => r.outputTokens), [200]);
    await writeFile(plain, lines(meta('one'), event(30, 81), event(100, 200), event(200, 300)));
    const [rewritten] = await units(root);
    const updated = await rewritten.read(async () => {}, appended.stamp);
    assert.deepEqual(updated.records.map(r => r.outputTokens), [81, 200, 300]);
  });

test('forks and subagents skip only the initial replay of the parent even when restamped', async t => {
  const root = await folder(t);
  await writeFile(path.join(root, 'rollout-parent.jsonl'), lines(meta('parent'), event(1, 10), event(2, 20), event(3, 30)));
  for (const [id, extra] of [
    ['fork', { forked_from_id: 'parent' }],
    ['child', { source: { subagent: { thread_spawn: { parent_thread_id: 'parent' } } } }]
  ]) {
    await writeFile(path.join(root, 'rollout-' + id + '.jsonl'),
      lines(meta(id, extra), event(2, 20), event(9, 90), event(3, 30)));
  }
  const files = await units(root);
  for (const id of ['fork', 'child']) {
    const result = await files.find(u => u.name === 'rollout-' + id).read();
    assert.deepEqual(result.records.map(r => [r.id, r.outputTokens]), [
      ['codex_session:' + id + ':2', 90], ['codex_session:' + id + ':3', 30]
    ]);
  }
});

test('Codex continues cumulative-only pages from the preceding page and detects a reset', async t => {
  const root = await folder(t), thread = randomUUID(), second = randomUUID(), third = randomUUID();
  const snapshot = (input, output) => ({ type: 'event_msg', timestamp,
    payload: { type: 'token_count', info: { total_token_usage: usage(input, output) } } });
  const header = meta(thread, { history_mode: 'paginated', history_base: { thread_id: thread } });
  await writeFile(path.join(root, 'rollout-01-' + thread + '.jsonl'), lines(meta(thread), snapshot(500, 200)));
  await writeFile(path.join(root, 'rollout-02-' + thread + '_' + second + '.jsonl'), lines(header, snapshot(750, 260)));
  await writeFile(path.join(root, 'rollout-03-' + thread + '_' + third + '.jsonl'), lines(header, snapshot(20, 40)));
  const files = await units(root);
  for (const [page, input, output] of [[second, 250, 60], [third, 20, 40]]) {
    const result = await files.find(u => u.name.endsWith(page)).read();
    const [row] = result.records;
    assert.equal(row.sessionId, thread);
    assert.equal(row.id, 'codex_session:' + page + ':1');
    assert.equal(row.freshInputTokens, input);
    assert.equal(row.outputTokens, output);
  }
});

test('a zero snapshot flushes pending Codex usage once, even across a committed boundary', async t => {
  const root = await folder(t), file = path.join(root, 'rollout-one.jsonl');
  const pending = { type: 'token_usage_record', timestamp, payload: { response_id: 'response', usage: usage(500, 200, 400) } };
  await writeFile(file, lines(meta('one'), event(5, 20), pending));
  const [unit] = await units(root);
  const first = await unit.read(async () => {}, '');
  assert.equal(first.records.length, 1);
  await appendFile(file, lines(event(0, 0), event(0, 0)));
  const [next] = await units(root);
  const flushed = await next.read(async () => {}, first.stamp);
  assert.deepEqual(flushed.records.map(r => [r.id, r.freshInputTokens, r.outputTokens, r.cacheReadTokens]),
    [['codex_session:one:usage:response', 100, 200, 400]]);
  assert.deepEqual((await next.read(async () => {}, flushed.stamp)).records, []);
});

test('OpenCode v2 replaces a counted v1 copy once, without deleting unrelated history', async t => {
  const root = await folder(t), file = path.join(root, 'opencode.db');
  const source = new DatabaseSync(file);
  const db = openPluginDatabase(path.join(root, 'tps'), { owner: randomUUID(), timeZone: 'UTC' });
  try {
    db.register(db.deviceGuid, 'linux', 'UTC');
    const view = db.view(db.deviceGuid);
    const data = JSON.stringify({ role: 'assistant', time: { created: now, completed: now + 2000 },
      tokens: { input: 100, output: 300, cache: { read: 25 } } });
    source.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, time_updated INTEGER);
      CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);`);
    source.prepare("INSERT INTO session VALUES ('one', ?)").run(now);
    source.prepare("INSERT INTO message VALUES ('match','one',?,?)").run(now, data);
    const [before] = await units(file, 'opencode');
    const [legacy] = (await before.read()).records;
    const other = { ...legacy, id: 'opencode_session:other', sessionId: 'two' };
    view.commitSource('old', 'old', [legacy, other, { ...legacy, provider: 'opencode2' }], now);
    // A legacy collector could restore the details while leaving an aggregate
    // in the completion hour. Simulate that state for both copies.
    const stored = new DatabaseSync(pluginDatabasePath(path.join(root, 'tps')));
    try {
      stored.exec('UPDATE buckets SET at = at + 3600000 WHERE kind = 1');
    } finally { stored.close(); }
    source.exec(`CREATE TABLE session_v2 AS SELECT * FROM session;
      CREATE TABLE session_message AS SELECT *, 'assistant' AS type, 1 AS seq FROM message;`);
    const selected = await units(file, 'opencode');
    assert.equal(selected.length, 1);
    const unit = selected[0], { records } = await unit.read();
    assert.equal(records[0].provider, 'opencode2');
    assert.equal(view.commitSource(unit.key, unit.stamp, records, now), true);
    assert.equal(view.commitSource(unit.key, unit.stamp, records, now), false);
    const retained = view.details();
    assert.equal(retained.length, 2);
    assert.ok(retained.every(row => !row.openCodeV1));
    assert.equal(retained.find(row => row.sessionId === 'one').provider, 'opencode2');
    for (const kind of [0, 1]) {
      const rows = view.buckets(kind);
      assert.equal(rows.reduce((sum, row) => sum + row.counters[0], 0), 2);
      if (kind === 1) assert.ok(rows.every(row => row.at === view.calendar.hour(now)));
    }
  } finally { source.close(); db.close(); }
});

test('remote scan transmits rejected steps even with no new requests', async t => {
  const excluded = [{ sessionId: 'one', step: 11 }];
  const parser = { async *readSince() { yield { key: 'src', stamp: 'final', records: [], excluded }; } };
  const remote = createRemoteOperations(await folder(t), { parser });
  t.after(() => remote.close());
  const messages = [];
  await remote.execute({ method: 'scan', data: { cutoff: 0 } }, message => messages.push(message));
  assert.deepEqual(messages, [{ unit: { key: 'src', stamp: 'final', excluded } }]);
});

test('model speed uses output over elapsed time and updates once after a corrected request', async t => {
  const db = openPluginDatabase(await folder(t), { owner: randomUUID(), timeZone: 'UTC' });
  try {
    db.register(db.deviceGuid, 'linux', 'UTC');
    const view = db.view(db.deviceGuid);
    const sample = (id, durationMs) => ({ id: String(id), provider: 'codex', model: 'm', completedAt: now,
      outputTokens: 300, durationMs, isEstimatedSpeed: true, tokensPerSecond: 300000 / durationMs });
    const speed = () => mergePersonalPackets([makePersonalPacket(view, now)], 'UTC', now).windows.today.speeds[0];
    view.commitSource('unit', 'first', [1, 2, 3, 4, 5].map(i => sample(i, i * 1000)), now);
    assert.equal(speed().tokensPerSecond, 100);
    view.commitSource('unit', 'next', [sample(5, 2000)], now);
    assert.equal(view.commitSource('unit', 'next', [sample(5, 2000)], now), false);
    assert.equal(speed().tokensPerSecond, 125);
    assert.equal(speed().samples, 5);
  } finally { db.close(); }
});

test('Codex uses the token count clock for the reporting day and excludes tools from the speed', () => {
  const record = parseJsonl(lines(meta('t'), { type: 'turn_context', timestamp: '2026-12-20T23:59:56Z' },
    { type: 'token_usage_record', timestamp: '2026-12-20T23:59:58Z', payload: { usage: usage(400, 300, 30) } },
    { ...event(400, 300, 30), timestamp: '2026-12-21T00:00:01Z' }), 'codex').records[0];
  assert.equal(record.completedAt, Date.parse('2026-12-21T00:00:01Z'));
  assert.equal(record.durationMs, 2000);
  assert.equal(record.tokensPerSecond, 150);
});
