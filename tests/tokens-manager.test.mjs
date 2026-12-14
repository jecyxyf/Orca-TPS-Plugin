import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { calendarFor, makePersonalPacket, mergePersonalPackets } from '../src/personal_stats.mjs';
import { openPluginDatabase, pluginDatabasePath } from '../src/database.mjs';
import { compareReleaseVersions, makeLeaderboardPacket, releaseVersionFromManifest, TOKENS_DEFAULT_INTERVALS } from '../src/leaderboard_stats.mjs';
import { createWindowViews } from '../src/leaderboard-windows.mjs';
import {
  createPacketReceiver, createTokensRankings, leaderboardSnapshotForMode,
  MAX_DEVICES_PER_ACCOUNT, MAX_SAMPLE_TPS, SAFE_PACKET_MAX_TOKENS, validatePacket
} from '../server/tokens-manager-rankings.mjs';
import { createLeaderboardReporter } from '../src/leaderboard-reporter.mjs';
import { createTokensManagerJobs } from '../server/tokens-manager-jobs.mjs';
import { createPacketBuffer, openPacketBuffer } from '../server/tokens-manager-buffer.mjs';
import { createLeaderboardServer } from '../server/app.mjs';
import { openLeaderboardStore } from '../server/store.mjs';

const at = Date.parse('2026-06-15T12:03:00Z');
const day = 86_400_000, hour = day / 24;
const entry = (id, daysAgo, tokens = 100) => ({
  id, completedAt: at - daysAgo * day, provider: 'codex', model: 'fixture', cwd: '/project',
  freshInputTokens: tokens, outputTokens: 200, tokensPerSecond: 30, isEstimatedSpeed: true
});

test('release versions compare the numeric patch segment without changing normal release order', () => {
  assert.equal(compareReleaseVersions('1.6.8', '1.6.8.1'), -1);
  assert.equal(compareReleaseVersions('1.6.8.1', '1.6.9'), -1);
  assert.equal(compareReleaseVersions('1.6.8.10', '1.6.8.2'), 1);
  assert.equal(compareReleaseVersions('1.6.8.1', '1.6.8.1'), 0);
  assert.equal(releaseVersionFromManifest('1.6.8+1'), '1.6.8.1');
  assert.equal(releaseVersionFromManifest('1.6.8+10'), '1.6.8.10');
  assert.equal(releaseVersionFromManifest('1.6.9'), '1.6.9');
});

test('commits details, rollups and scan progress together, and retains each for its configured period', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tps-plugin-db-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const owner = randomUUID();
  const open = () => openPluginDatabase(root, { owner, timeZone: 'UTC', now: () => at });
  let db = open();
  const guid = db.deviceGuid;
  db.register(guid, 'linux');
  let view = db.view(guid);
  const sqlite = new DatabaseSync(pluginDatabasePath(root));
  try {
    sqlite.exec(`CREATE TRIGGER fail_bucket BEFORE INSERT ON buckets
      BEGIN SELECT RAISE(ABORT, 'cannot save bucket'); END;`);
    assert.throws(() => view.commitSource('fixture', 'one', [entry('partial', 0)], at), /cannot save bucket/);
    assert.equal(view.sourceStamp('fixture'), undefined);
    assert.deepEqual(view.details(), []);
    assert.deepEqual(view.buckets(0), []);
  } finally {
    sqlite.exec('DROP TRIGGER IF EXISTS fail_bucket');
    sqlite.close();
  }
  view.commitSource('fixture', 'one', [entry('today', 0), entry('boundary-in', 31), entry('boundary-out', 32),
    entry('oldest', 369), entry('too-old', 370), entry('today', 0)], at);
  db.close();
  db = open();
  view = db.view(guid);
  assert.equal(db.deviceGuid, guid);
  assert.equal(view.sourceStamp('fixture'), 'one');
  view.commitSource('mirror', 'one', [entry('today', 0), entry('oldest', 369)], at);
  db.finishScan(at);
  // Older details stay while they are among the newest requests of their folder.
  assert.deepEqual(view.details().map(x => x.id), ['today', 'boundary-in', 'boundary-out', 'oldest']);
  assert.equal(view.buckets(0).length, 4);
  assert.ok(view.buckets(0).every(row => row.counters[0] === 1));
  const packet = makePersonalPacket(view, at);
  const second = { ...packet, deviceGuid: randomUUID() };
  const summary = mergePersonalPackets([packet, { ...packet, publishedAt: at - 1, days: [] }, second], 'UTC', at);
  assert.equal(summary.windows.today.tokens, 600);
  assert.equal(summary.windows.today.maxSpeed.tokensPerSecond, 30);
  assert.equal(summary.hourly.windows.month.tokens, 0);
  assert.equal(summary.hourly.windows.past365.tokens, 1200);
  assert.equal(mergePersonalPackets([packet], 'Asia/Seoul', at), null);
  const revision = db.setting('revision');
  assert.equal(db.setTimeZone('Asia/Seoul'), true);
  assert.equal(db.deviceGuid, guid);
  assert.equal(db.calendar.timeZone, 'Asia/Seoul');
  assert.equal(db.setting('revision'), revision + 1);
  assert.equal(view.buckets(0).length, 4);
  db.close();
  assert.equal(calendarFor('Asia/Seoul').day(Date.parse('2026-06-15T15:01:00Z')), '2026-06-16');
});

test('request details older than 32 days stay only among the newest 100 of their folder or session', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tps-plugin-details-'));
  let db;
  // Close before deleting: Windows cannot delete an open database file.
  t.after(() => { db?.close(); return rm(root, { force: true, recursive: true }); });
  db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC', now: () => at });
  db.register(db.deviceGuid, 'linux');
  const view = db.view(db.deviceGuid);
  const crowded = Array.from({ length: 101 }, (_, i) => ({ ...entry(`crowded-${i}`, 40 + i), cwd: '/crowded' }));
  view.commitSource('fixture', 'one', [...crowded, { ...entry('session-old', 200), cwd: null, sessionId: 'kept' },
    { ...entry('loose-old', 200), cwd: null }], at);
  db.finishScan(at);
  const ids = new Set(view.details().map(x => x.id));
  assert.equal([...ids].filter(id => id.startsWith('crowded-')).length, 100);
  assert.ok(!ids.has('crowded-100'));
  assert.ok(ids.has('session-old'));
  assert.ok(!ids.has('loose-old'));
  assert.equal(view.channelDetails(null, [{ provider: 'codex', sessionId: 'kept' }]).length, 1);
});

test('indexed channel lookups retrieve the newest matching requests and update moved records', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tps-plugin-channel-index-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC', now: () => at });
  try {
    db.register(db.deviceGuid, 'linux');
    const view = db.view(db.deviceGuid);
    const rows = Array.from({ length: 160 }, (_, i) => ({ ...entry('request-' + i, 0), completedAt: at - i,
      cwd: i % 2 ? '/project/other' : '/project/x/', provider: i === 1 ? 'opencode2' : 'codex', sessionId: 'session-' + i }));
    view.commitSource('fixture', '321', rows, at);
    assert.equal(view.details().length, 160);
    assert.equal(view.channelDetails('/project/x', []).length, 80);
    assert.equal(view.channelDetails('/project/other', []).length, 80);
    const results = view.channelDetails('/project/x', [{ provider: 'opencode', sessionId: 'session-1' },
      { provider: 'codex', sessionId: 'session-0' }]);
    assert.equal(results.length, 81);
    assert.deepEqual(results.slice(0, 3).map(row => row.id), ['request-0', 'request-1', 'request-2']);
    view.commitSource('fixture-2', '123', [{ ...rows[0], cwd: '/project/new' }], at);
    assert.deepEqual(view.channelDetails('/project/new', []).map(row => row.id), ['request-0']);
    assert.equal(view.channelDetails('/project/x', []).length, 79);
  } finally { db.close(); }
});

function packet(guid, tokens, publishedAt = at) {
  return { deviceGuid: guid, accountId: 11, publishedAt, hours: [[Date.parse('2026-06-15T11:00:00Z'), tokens]],
    daily: [['2026-06-15', tokens]], samples: [] };
}

test('switches shared buffers while the finished round is still readable', () => {
  const buffer = createPacketBuffer(64);
  const receiverA = openPacketBuffer(buffer);
  const receiverB = openPacketBuffer(buffer);
  const ranking = openPacketBuffer(buffer);
  assert.deepEqual(receiverA.appendBatch([{ value: 'first' }, { value: 'x'.repeat(64) }]), [true, false]);
  assert.deepEqual(receiverB.appendBatch([{ value: 'second' }]), [true]);
  const finished = ranking.take();
  assert.deepEqual(receiverB.appendBatch([{ value: 'next round' }]), [true]);
  assert.deepEqual([...finished], [{ value: 'first' }, { value: 'second' }]);
  assert.deepEqual([...ranking.take()], [{ value: 'next round' }]);
  assert.deepEqual([...ranking.take()], []);
});

test('flushes a receiver batch after one second or 32 packets without waiting for a ranking round', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shared = createPacketBuffer(16 * 1024);
  const ranking = openPacketBuffer(shared);
  const replies = [];
  const receive = createPacketReceiver(openPacketBuffer(shared), 1e6, batch => replies.push(batch));
  const account = { id: 11, username: 'player' };
  const raw = JSON.stringify(packet(randomUUID(), 100));
  const send = id => receive({ id, raw, account, at });

  send(1);
  t.mock.timers.tick(999);
  assert.deepEqual(replies, []);
  assert.deepEqual([...ranking.take()], []);
  t.mock.timers.tick(1);
  assert.deepEqual(replies, [[{ id: 1, accepted: true }]]);
  assert.equal([...ranking.take()].length, 1);

  for (let id = 2; id <= 32; id++) send(id);
  assert.equal(replies.length, 1);
  send(33);
  assert.deepEqual(replies[1], Array.from({ length: 32 }, (_, index) => ({ id: index + 2, accepted: true })));
  assert.equal([...ranking.take()].length, 32);
  t.mock.timers.tick(1000);
  assert.equal(replies.length, 2);
});

test('flushes a partial receiver batch at the configured 100 ms', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const shared = createPacketBuffer(4096);
  const replies = [];
  const receive = createPacketReceiver(openPacketBuffer(shared), 1e6, batch => replies.push(batch), 100);
  receive({ id: 1, raw: JSON.stringify(packet(randomUUID(), 100)), account: { id: 11, username: 'player' }, at });
  t.mock.timers.tick(99);
  assert.deepEqual(replies, []);
  t.mock.timers.tick(1);
  assert.deepEqual(replies, [[{ id: 1, accepted: true }]]);
  assert.equal([...openPacketBuffer(shared).take()].length, 1);
});

test('usage cards pair each account’s version with its last accepted upload, including ties and older clients', () => {
  const rankings = createTokensRankings();
  const publish = entries => rankings.publish(entries, at + 5000, TOKENS_DEFAULT_INTERVALS);
  const a = randomUUID(), b = randomUUID(), c = randomUUID();
  const upload = (id, guid, sequence, pluginVersion, receivedAt = at) => ({
    account: { id, username: 'player' + id }, receivedAt, sequence, pluginVersion,
    packet: { ...packet(guid, id * 10), accountId: id }
  });
  const first = publish([
    upload(1, b, 3, '1.7.2.1'), upload(1, a, 2, '1.6.9'), upload(2, c, 1, '1.7.0')
  ]);
  for (const mode of [first, first.calendar]) {
    for (const hours of [24, 168, 720]) {
      const byName = Object.fromEntries(mode.boards[hours].rows.map(row => [row.username, row.pluginVersion]));
      assert.deepEqual(byName, { player1: '1.7.2.1', player2: '1.7.0' });
    }
  }
  const stale = upload(1, b, 4, '9.9.9', at + 1);
  stale.packet.publishedAt = at - 1;
  const second = publish([stale, upload(2, c, 5, undefined, at + 2)]);
  const rows = second.boards[24].rows;
  assert.equal(rows.find(row => row.username === 'player1').pluginVersion, '1.7.2.1');
  const older = rows.find(row => row.username === 'player2');
  assert.equal(older.lastUploadAt, at + 2);
  assert.equal(Object.hasOwn(older, 'pluginVersion'), false);
});

test('keeps scores across quiet rounds within a window and expires offline accounts when windows roll over', () => {
  const rankings = createTokensRankings();
  const account = { id: 11, username: 'player' };
  const [a, b, c] = Array.from({ length: 3 }, () => randomUUID());
  const entry = (raw, receivedAt) => ({ account, receivedAt,
    packet: validatePacket(JSON.stringify(raw), account.id, receivedAt, 1e6) });
  const publish = (entries, time) => rankings.publish(entries, time, TOKENS_DEFAULT_INTERVALS);
  const first = publish([
    entry(packet(a, 10), at), entry(packet(b, 20), at), entry(packet(c, 30), at),
    entry(packet(b, 20), at + 100), entry(packet(b, 7, at - 1000), at + 100)
  ], at + 5000);
  assert.equal(first.boards[24].rows[0].tokens, 60);
  assert.equal(first.boards[24].rows.length, 1);
  assert.equal(first.boards[168].rows[0].daily.some(row => row.tokens === 60), true);
  assert.deepEqual(publish([], at + 10_000).boards[24].rows, first.boards[24].rows);
  const delayed = publish([entry(packet(b, 7, at - 1000), at + 11_000)], at + 15_000);
  assert.deepEqual(delayed.boards[24].rows, first.boards[24].rows);
  const replaced = publish([entry(packet(b, 35, at + 16_000), at + 16_000)], at + 20_000);
  assert.equal(replaced.boards[24].rows[0].tokens, 75);
  assert.equal(replaced.calendar.boards[24].rows[0].tokens, 75);
  assert.equal(replaced.boards[24].rows[0].lastUploadAt, at + 16_000);
  // After Beijing midnight without new uploads, yesterday's offline user drops off today's calendar board
  // while staying on the rolling 24h board until 24 completed hours elapse, and stays on 7d/30d boards.
  const nextMidnight = Date.parse('2026-06-16T00:00:00+08:00');
  const afterMidnight = publish([], nextMidnight);
  assert.deepEqual(afterMidnight.calendar.boards[24].rows, []);
  assert.equal(afterMidnight.boards[24].rows[0].tokens, 75);
  assert.equal(afterMidnight.calendar.boards[168].rows[0].tokens, 75);
  assert.equal(afterMidnight.calendar.boards[720].rows[0].tokens, 75);
  // At at + day (25 hours after 11:00Z), both daily 24h boards are empty while 7d/30d keep the historical day.
  const later = publish([], at + day);
  assert.deepEqual(later.boards[24].rows, []);
  assert.deepEqual(later.calendar.boards[24].rows, []);
  assert.deepEqual(later.calendar.boards[168].rows[0].daily.slice(-2).map(point => [point.day, point.tokens]),
    [['2026-06-15', 75], ['2026-06-16', 0]]);
  assert.deepEqual(later.boards[168].rows[0].daily.slice(-2).map(point => [point.day, point.tokens]),
    [['2026-06-15', 75], ['2026-06-16', 0]]);
  assert.equal(later.boards[168].rows[0].tokens, 75);
  assert.equal(later.calendar.boards[168].rows[0].tokens, 75);
  assert.equal(later.calendar.boards[168].rows[0].lastUploadAt, at + 16_000);
  // After 31 days offline, all usage windows have expired and the account is evicted from every board.
  const longOffline = publish([], at + 31 * day);
  for (const hours of [24, 168, 720]) {
    assert.deepEqual(longOffline.boards[hours].rows, []);
    assert.deepEqual(longOffline.calendar.boards[hours].rows, []);
  }
  assert.equal(validatePacket(JSON.stringify(packet(a, 10)), 12, at, 1e6), null);
});

test('keeps every device for an account and ignores older relays of its accepted reports', () => {
  const rankings = createTokensRankings();
  const account = { id: 11, username: 'player' };
  const devices = Array.from({ length: 6 }, () => randomUUID());
  const report = (device, tokens, offset, receivedOffset = offset) => ({
    account, receivedAt: at + receivedOffset, sequence: receivedOffset + 1,
    packet: { ...packet(device, tokens, at + offset), timeZone: 'Asia/Shanghai' }
  });
  const first = rankings.publish(devices.slice(0, 4).map((device, i) => report(device, 10 * (i + 1), i)),
    at + 100, TOKENS_DEFAULT_INTERVALS);
  assert.equal(first.boards[24].rows[0].tokens, 100);

  const expanded = rankings.publish([
    report(devices[4], 50, 1000), report(devices[0], 900, -1, 1200), report(devices[5], 60, 1500, 0)
  ], at + 2000, TOKENS_DEFAULT_INTERVALS);
  assert.equal(expanded.boards[24].rows[0].tokens, 210);
  assert.equal(expanded.calendar.boards[24].rows[0].tokens, 210);
  assert.equal(expanded.boards[24].rows[0].lastUploadAt, at + 1000);

  const refreshed = rankings.publish([report(devices[1], 25, 3000)], at + 3000, TOKENS_DEFAULT_INTERVALS);
  assert.equal(refreshed.boards[24].rows[0].tokens, 215);
});

test('combines device samples and retains separate speed winners until each window ends', () => {
  const rankings = createTokensRankings();
  const account = { id: 11, username: 'player' };
  const reports = [100, 200].map((rate, index) => ({
    account, receivedAt: at,
    packet: { ...packet(randomUUID(), 10), samples: [
      [String(index).repeat(24), at - hour, 300, rate, 'model', 'codex'],
      [String(index + 2).repeat(24), at, 300, rate + 100, 'model', 'codex']
    ] }
  }));
  const first = rankings.publish(reports, at, TOKENS_DEFAULT_INTERVALS);
  const rows = first.boards[0].rows;
  assert.equal(rows[0].deltaTokens, 600);
  assert.equal(rows[0].avgTps, 150);
  assert.equal(first.calendar.boards[0].rows[0].avgTps, 250);
  const next = rankings.publish([], at + 1000, TOKENS_DEFAULT_INTERVALS);
  assert.deepEqual(next.boards[0].rows, rows);
  assert.deepEqual(next.calendar.boards[0].rows, first.calendar.boards[0].rows);
  const midnight = Date.parse('2026-06-16T00:00:00+08:00');
  const afterMidnight = rankings.publish([], midnight, TOKENS_DEFAULT_INTERVALS);
  assert.deepEqual(afterMidnight.boards[0].rows, first.calendar.boards[0].rows);
  assert.deepEqual(afterMidnight.calendar.boards[0].rows, []);
  assert.deepEqual(rankings.publish([], at + day + hour, TOKENS_DEFAULT_INTERVALS).boards[0].rows, []);
});

test('keeps active recent heartbeat points when another idle device of the same account uploads', () => {
  const rankings = createTokensRankings();
  const account = { id: 11, username: 'multi-device' };
  const activeDevice = randomUUID(), idleDevice = randomUUID();
  const sharedSampleId = 's'.repeat(24);
  const first = rankings.publish([
    { account, receivedAt: at, sequence: 1, packet: { ...packet(activeDevice, 100, at),
      samples: [[sharedSampleId, at - 10_000, 600, 95, 'gpt-5.4', 'codex']] } }
  ], at, TOKENS_DEFAULT_INTERVALS);
  assert.equal(first.boards[24].rows[0].recent.points.length, 1);

  const idleRound = rankings.publish([
    { account, receivedAt: at + 3000, sequence: 2, packet: { ...packet(idleDevice, 50, at + 3000), samples: [] } }
  ], at + 3000, TOKENS_DEFAULT_INTERVALS);
  assert.equal(idleRound.boards[24].rows[0].recent.points.length, 1, 'idle device upload must not wipe active device recent points');
  assert.equal(idleRound.boards[24].rows[0].recent.topModel, 'gpt-5.4');

  // If the second device relays the exact same sample ID, it is counted once rather than doubled.
  const relayedRound = rankings.publish([
    { account, receivedAt: at + 6000, sequence: 3, packet: { ...packet(idleDevice, 50, at + 6000),
      samples: [[sharedSampleId, at - 10_000, 600, 95, 'gpt-5.4', 'codex']] } }
  ], at + 6000, TOKENS_DEFAULT_INTERVALS);
  assert.equal(relayedRound.boards[24].rows[0].recent.points.length, 1);
  assert.equal(relayedRound.boards[24].rows[0].recent.points[0].deltaTokens, 600);

  // Once 5 minutes have elapsed, expired recent samples are pruned cleanly.
  const expiredRound = rankings.publish([
    { account, receivedAt: at + 300_000, sequence: 4, packet: { ...packet(idleDevice, 50, at + 300_000), samples: [] } }
  ], at + 300_000, TOKENS_DEFAULT_INTERVALS);
  assert.deepEqual(expiredRound.boards[24].rows[0].recent.points, []);
});

test('keeps active device speed winners when another idle device of the same account uploads', () => {
  const rankings = createTokensRankings();
  const account = { id: 11, username: 'multi-device' };
  const activeDevice = randomUUID(), idleDevice = randomUUID();
  const first = rankings.publish([
    { account, receivedAt: at, sequence: 1, packet: { ...packet(activeDevice, 100, at),
      samples: [
        ['h'.repeat(24), at - hour, 600, 140, 'gpt-5', 'codex'],
        ['c'.repeat(24), at - 10_000, 600, 185, 'gpt-5', 'codex']
      ] } }
  ], at, TOKENS_DEFAULT_INTERVALS);
  assert.equal(first.boards[0].rows[0].avgTps, 140);
  assert.equal(first.calendar.boards[0].rows[0].avgTps, 185);

  const idleRound = rankings.publish([
    { account, receivedAt: at + 3000, sequence: 2, packet: { ...packet(idleDevice, 50, at + 3000), samples: [] } }
  ], at + 3000, TOKENS_DEFAULT_INTERVALS);
  assert.equal(idleRound.boards[0].rows[0].avgTps, 140, 'idle device upload must not wipe hourly speed winner');
  assert.equal(idleRound.calendar.boards[0].rows[0].avgTps, 185, 'idle device upload must not wipe calendar speed winner');

  // Across midnight, calendar speed expires while the previous day's completed-hour speed stays promoted.
  const midnight = Date.parse('2026-06-16T00:00:00+08:00');
  const afterMidnight = rankings.publish([
    { account, receivedAt: midnight + 3000, sequence: 3, packet: { ...packet(idleDevice, 50, midnight + 3000), samples: [] } }
  ], midnight + 3000, TOKENS_DEFAULT_INTERVALS);
  assert.equal(afterMidnight.boards[0].rows[0].avgTps, 185);
  assert.deepEqual(afterMidnight.calendar.boards[0].rows, []);
});

test('caps retained devices per account at 8 and evicts the oldest upload', () => {
  const rankings = createTokensRankings();
  const account = { id: 11, username: 'many-devices' };
  const devices = Array.from({ length: MAX_DEVICES_PER_ACCOUNT + 2 }, () => randomUUID());
  const firstBatch = devices.slice(0, MAX_DEVICES_PER_ACCOUNT).map((device, i) => ({
    account, receivedAt: at + i, sequence: i + 1,
    packet: { ...packet(device, 10, at + i), timeZone: 'Asia/Shanghai' }
  }));
  const initial = rankings.publish(firstBatch, at + 100, TOKENS_DEFAULT_INTERVALS);
  assert.equal(initial.boards[24].rows[0].tokens, MAX_DEVICES_PER_ACCOUNT * 10);

  // 9th newer device evicts the oldest device (devices[0] with 10 tokens) and adds 100 tokens -> 170.
  const evicted = rankings.publish([{
    account, receivedAt: at + 200, sequence: MAX_DEVICES_PER_ACCOUNT + 1,
    packet: { ...packet(devices[MAX_DEVICES_PER_ACCOUNT], 100, at + 200), timeZone: 'Asia/Shanghai' }
  }], at + 300, TOKENS_DEFAULT_INTERVALS);
  assert.equal(evicted.boards[24].rows[0].tokens, (MAX_DEVICES_PER_ACCOUNT - 1) * 10 + 100);

  // 10th stale device older than every retained device is ignored.
  const stale = rankings.publish([{
    account, receivedAt: at - 10, sequence: MAX_DEVICES_PER_ACCOUNT + 2,
    packet: { ...packet(devices[MAX_DEVICES_PER_ACCOUNT + 1], 999, at - 10), timeZone: 'Asia/Shanghai' }
  }], at + 400, TOKENS_DEFAULT_INTERVALS);
  assert.equal(stale.boards[24].rows[0].tokens, (MAX_DEVICES_PER_ACCOUNT - 1) * 10 + 100);
});

test('evicting the fastest device drops its speed winner and below-cutoff accounts still rank when surpassing top 100', () => {
  const rankings = createTokensRankings();
  const account = { id: 11, username: 'evict-speed' };
  const devices = Array.from({ length: MAX_DEVICES_PER_ACCOUNT + 1 }, () => randomUUID());
  const firstBatch = devices.slice(0, MAX_DEVICES_PER_ACCOUNT).map((device, i) => ({
    account, receivedAt: at + i, sequence: i + 1,
    packet: {
      ...packet(device, 10, at + i),
      samples: i === 0
        ? [['a'.repeat(24), at - 10_000, 600, 260, 'gpt-5', 'codex']]
        : i === 1
          ? [['b'.repeat(24), at - 20_000, 600, 120, 'gpt-5', 'codex']]
          : []
    }
  }));
  const initial = rankings.publish(firstBatch, at + 100, TOKENS_DEFAULT_INTERVALS);
  assert.equal(initial.calendar.boards[0].rows[0].avgTps, 260);

  // 9th device evicts devices[0] (260 TPS), so the account drops to devices[1] (120 TPS).
  const afterEvict = rankings.publish([{
    account, receivedAt: at + 200, sequence: MAX_DEVICES_PER_ACCOUNT + 1,
    packet: { ...packet(devices[MAX_DEVICES_PER_ACCOUNT], 10, at + 200), samples: [] }
  }], at + 300, TOKENS_DEFAULT_INTERVALS);
  assert.equal(afterEvict.calendar.boards[0].rows[0].avgTps, 120);

  // Fill the top 100 speed board above 100 TPS; a slower 101st account stays out, then enters #1 when faster.
  const crowded = createTokensRankings();
  const leaders = Array.from({ length: 100 }, (_, i) => ({
    account: { id: i + 1, username: `fast-${String(i).padStart(3, '0')}` },
    receivedAt: at, sequence: i + 1,
    packet: { ...packet(randomUUID(), 10, at), samples: [[String(i).padStart(24, '0'), at - 10_000, 600, 100 + i, 'gpt-5', 'codex']] }
  }));
  crowded.publish(leaders, at, TOKENS_DEFAULT_INTERVALS);
  const newcomer = { id: 200, username: 'newcomer' };
  const newcomerDevice = randomUUID();
  const slow = crowded.publish([{
    account: newcomer, receivedAt: at + 1000, sequence: 101,
    packet: { ...packet(newcomerDevice, 10, at + 1000), samples: [['s'.repeat(24), at - 10_000, 600, 40, 'gpt-5', 'codex']] }
  }], at + 1000, TOKENS_DEFAULT_INTERVALS);
  assert.equal(slow.calendar.boards[0].rows.some(row => row.username === 'newcomer'), false);

  const burst = crowded.publish([{
    account: newcomer, receivedAt: at + 2000, sequence: 102,
    packet: { ...packet(newcomerDevice, 20, at + 2000), samples: [['f'.repeat(24), at - 5_000, 600, 500, 'gpt-5', 'codex']] }
  }], at + 2000, TOKENS_DEFAULT_INTERVALS);
  assert.equal(burst.calendar.boards[0].rows[0].username, 'newcomer');
  assert.equal(burst.calendar.boards[0].rows[0].avgTps, 500);
});

test('clamps extreme token, speed, and future clock values so leaderboard snapshots remain valid for clients', async () => {
  const safeMax = SAFE_PACKET_MAX_TOKENS;
  const account = { id: 99, username: 'extreme' };
  const firstHour = Date.parse('2026-06-15T12:00:00Z') - 720 * hour;

  // Reject only offending frames (overflowing hour, outlier speed, duplicate/out-of-window sample)
  // and clamp fast clocks across timezones without ever locking out the whole upload.
  const droppedOverflowHour = validatePacket(JSON.stringify({
    ...packet(randomUUID(), 0), accountId: 99,
    hours: [[firstHour + hour, 123], [Date.parse('2026-06-15T11:00:00Z'), safeMax + 1]]
  }), 99, at, Number.MAX_SAFE_INTEGER);
  assert.deepEqual(droppedOverflowHour?.hours, [[firstHour + hour, 123]],
    'overflowing hour frame is dropped while valid hours stay accepted');
  const farFutureClamped = validatePacket(JSON.stringify({
    ...packet(randomUUID(), 100, at + 8 * hour), accountId: 99, timeZone: 'Invalid/Zone'
  }), 99, at, Number.MAX_SAFE_INTEGER);
  assert.equal(farFutureClamped?.publishedAt, at, 'cross-timezone / fast clock clamps to server time instead of rejecting');
  assert.equal(farFutureClamped?.timeZone, 'Asia/Shanghai', 'unknown timezone falls back cleanly');
  const sanitizedTps = validatePacket(JSON.stringify({
    ...packet(randomUUID(), 100), accountId: 99,
    samples: [
      ['a'.repeat(24), at - 1000, 600, MAX_SAMPLE_TPS + 1, 'gpt-5', 'codex'],
      ['b'.repeat(24), at - 1000, 50, 501, 'gpt-5', 'codex'],
      ['c'.repeat(24), at - 1000, 10, 50, 'gpt-5', 'codex'],
      ['d'.repeat(24), at - 1000, 600, 120, 'gpt-5', 'codex'],
      ['d'.repeat(24), at - 1000, 600, 120, 'gpt-5', 'codex'],
      ['e'.repeat(24), at + 10_000, 600, 120, 'gpt-5', 'codex']
    ]
  }), 99, at, Number.MAX_SAFE_INTEGER);
  assert.ok(sanitizedTps, 'outlier or duplicate sample frames must not block the whole packet');
  assert.equal(sanitizedTps.samples.length, 4, 'duplicate and out-of-window sample frames are dropped');
  assert.deepEqual(sanitizedTps.samples.map(row => row[3]), [null, null, null, 120],
    'outlier speed frames have TPS cleared while valid frames stay intact');
  assert.ok(validatePacket(JSON.stringify({
    ...packet(randomUUID(), 100, at + 5 * 60_000), accountId: 99
  }), 99, at, Number.MAX_SAFE_INTEGER));

  // Even MAX_DEVICES_PER_ACCOUNT devices at the maximum allowed 720-hour usage produce valid client snapshots.
  const rankings = createTokensRankings();
  const fullHours = Array.from({ length: 720 }, (_, i) => [firstHour + i * hour, safeMax]);
  const bigSamples = Array.from({ length: 100 }, (_, i) => [
    String(i).padStart(24, '0'), at - 1000, safeMax, 4500, 'gpt-5', 'codex'
  ]);
  const entries = Array.from({ length: MAX_DEVICES_PER_ACCOUNT }, (_, i) => {
    const raw = {
      deviceGuid: randomUUID(), accountId: 99, publishedAt: at, timeZone: 'UTC',
      hours: fullHours, daily: [], samples: i === 0 ? bigSamples : []
    };
    const valid = validatePacket(JSON.stringify(raw), 99, at, Number.MAX_SAFE_INTEGER);
    assert.ok(valid);
    return { account, packet: valid, receivedAt: at, sequence: i + 1 };
  });
  const snap = rankings.publish(entries, at, TOKENS_DEFAULT_INTERVALS, 100);
  const hourlyPayload = JSON.parse(JSON.stringify(leaderboardSnapshotForMode(snap, 'hourly')));
  const calendarPayload = JSON.parse(JSON.stringify(leaderboardSnapshotForMode(snap, 'calendar')));
  assert.ok(Number.isSafeInteger(hourlyPayload.boards[720].rows[0].tokens));
  assert.ok(Number.isSafeInteger(calendarPayload.boards[0].rows[0].deltaTokens));

  const hourlyViews = createWindowViews({ origin: 'https://itps8.com', mode: 'hourly', now: () => at, request: async () => hourlyPayload });
  const calendarViews = createWindowViews({ origin: 'https://itps8.com', mode: 'calendar', now: () => at, request: async () => calendarPayload });
  const hourlyRes = await hourlyViews.fetch(720, true, new AbortController().signal);
  const calendarRes = await calendarViews.fetch(0, true, new AbortController().signal);
  assert.ok(hourlyRes.boards);
  assert.ok(calendarRes.boards);
  assert.equal(calendarRes.boards[0].rows[0].avgTps, 4500);
});

test('deduplicates repeated sample IDs across devices in speed aggregation and drops withdrawn single-device speeds', () => {
  const account = { id: 11, username: 'multi' };
  const d1 = randomUUID(), d2 = randomUUID(), d3 = randomUUID();
  const duplicateId = 'x'.repeat(24);

  // Two devices reporting the same 300-token sample must not sum to 600 and enter the speed board.
  const dedup = createTokensRankings();
  const s1 = dedup.publish([
    { account, receivedAt: at, sequence: 1, packet: { ...packet(d1, 100, at), samples: [[duplicateId, at - 5000, 300, 999, 'gpt-5', 'codex']] } },
    { account, receivedAt: at, sequence: 2, packet: { ...packet(d2, 100, at), samples: [[duplicateId, at - 5000, 300, 999, 'gpt-5', 'codex']] } }
  ], at, TOKENS_DEFAULT_INTERVALS);
  assert.equal(s1.boards[24].rows[0].recent.points[0].deltaTokens, 300);
  assert.deepEqual(s1.calendar.boards[0].rows, []);

  // When the sole fast device drops its speed sample while another idle device exists, the old speed is cleared.
  const withdraw = createTokensRankings();
  withdraw.publish([
    { account, receivedAt: at, sequence: 1, packet: { ...packet(d1, 100, at), samples: [['a'.repeat(24), at - 5000, 600, 500, 'gpt-5', 'codex']] } },
    { account, receivedAt: at, sequence: 2, packet: { ...packet(d2, 100, at), samples: [] } }
  ], at, TOKENS_DEFAULT_INTERVALS);
  const afterWithdraw = withdraw.publish([
    { account, receivedAt: at + 3000, sequence: 3, packet: { ...packet(d1, 100, at + 3000), samples: [] } }
  ], at + 3000, TOKENS_DEFAULT_INTERVALS);
  assert.deepEqual(afterWithdraw.calendar.boards[0].rows, []);

  // A genuine cross-device combined speed survives unrelated idle uploads, and clears when a contributor updates.
  const combined = createTokensRankings();
  const initial = combined.publish([
    { account, receivedAt: at, sequence: 1, packet: { ...packet(d1, 100, at), samples: [['1'.repeat(24), at - 5000, 300, 200, 'gpt-5', 'codex']] } },
    { account, receivedAt: at, sequence: 2, packet: { ...packet(d2, 100, at), samples: [['2'.repeat(24), at - 5000, 300, 300, 'gpt-5', 'codex']] } }
  ], at, TOKENS_DEFAULT_INTERVALS);
  assert.equal(initial.calendar.boards[0].rows[0].avgTps, 250);
  const withIdleThird = combined.publish([
    { account, receivedAt: at + 3000, sequence: 3, packet: { ...packet(d3, 50, at + 3000), samples: [] } }
  ], at + 3000, TOKENS_DEFAULT_INTERVALS);
  assert.equal(withIdleThird.calendar.boards[0].rows[0].avgTps, 250);
  // Staggered re-upload from d1 that still carries its contributing sample keeps the combined speed stable.
  const staggeredReupload = combined.publish([
    { account, receivedAt: at + 4500, sequence: 4, packet: { ...packet(d1, 100, at + 4500), samples: [['1'.repeat(24), at - 5000, 300, 200, 'gpt-5', 'codex']] } }
  ], at + 4500, TOKENS_DEFAULT_INTERVALS);
  assert.equal(staggeredReupload.calendar.boards[0].rows[0].avgTps, 250);
  const contributorUpdated = combined.publish([
    { account, receivedAt: at + 6000, sequence: 5, packet: { ...packet(d1, 100, at + 6000), samples: [] } }
  ], at + 6000, TOKENS_DEFAULT_INTERVALS);
  assert.deepEqual(contributorUpdated.calendar.boards[0].rows, []);
});

test('caps in-flight pending packets and round bytes per account without blocking other accounts', async t => {
  const jobs = createTokensManagerJobs({
    maxTokens: 1e6, now: () => at, receiverCount: 1, flushMs: 200,
    maxRoundBytesPerAccount: 32 * 1024, log() {}
  });
  t.after(() => jobs.close());
  const raw1 = JSON.stringify(packet(randomUUID(), 100));
  const raw2 = JSON.stringify({ ...packet(randomUUID(), 100), accountId: 22 });
  // Account 11 floods 65 concurrent packets (64 queued, 65th rate-limited immediately).
  const flood = Array.from({ length: 65 }, () => jobs.receive({ id: 11, username: 'flood' }, raw1));
  const other = jobs.receive({ id: 22, username: 'other' }, raw2);
  const results = await Promise.all(flood);
  assert.equal(await other, 'accepted');
  assert.equal(results.filter(code => code === 'accepted').length, 64);
  assert.equal(results.at(-1), 'rate_limited');

  // Once account 11 exhausts its per-round byte cap, it gets rate_limited while account 22 still succeeds.
  const bigSamples = Array.from({ length: 120 }, (_, i) => [
    String(i).padStart(24, '0'), at - 1000, 600, 100, 'gpt-5', 'codex'
  ]);
  const bigPacket = JSON.stringify({ ...packet(randomUUID(), 100), samples: bigSamples });
  let sawLimited = false;
  for (let i = 0; i < 10; i++) {
    const res = await jobs.receive({ id: 11, username: 'flood' }, bigPacket);
    if (res === 'rate_limited') { sawLimited = true; break; }
  }
  assert.equal(sawLimited, true);
  assert.equal(await jobs.receive({ id: 22, username: 'other' }, raw2), 'accepted');
});

test('distinguishes buffer exhaustion (busy) from invalid packets and reporter honors Retry-After', async () => {
  const tiny = createPacketBuffer(32);
  const replies = [];
  const receive = createPacketReceiver(openPacketBuffer(tiny), 1e6, batch => replies.push(...batch), 10);
  receive({ id: 1, raw: '{}', account: { id: 11, username: 'a' }, at });
  assert.deepEqual(replies, [{ id: 1, accepted: false, reason: 'invalid', detail: 'header' }]);
  receive({ id: 2, raw: JSON.stringify(packet(randomUUID(), 100)), account: { id: 11, username: 'a' }, at });
  await setTimeout(30);
  assert.deepEqual(replies[1], { id: 2, accepted: false, reason: 'busy' });

  // Reporter stops the round on 503 unavailable with Retry-After and skips uploads until Retry-After elapses.
  let clock = at, requests = 0;
  const states = [];
  const reporter = createLeaderboardReporter({
    clock: () => clock,
    onUploadState: state => states.push(state),
    async fetcher() {
      requests++;
      return new Response(JSON.stringify({ code: 'unavailable' }), {
        status: 503, headers: { 'Content-Type': 'application/json', 'Retry-After': '10' }
      });
    }
  });
  const fakeDb = { setting: () => undefined, saveSetting() {} };
  reporter.setCredential({ endpoint: 'https://itps8.com', accountId: 11, token: 't'.repeat(43) }, fakeDb);
  const batch = Array.from({ length: 40 }, () => packet(randomUUID(), 100));
  await reporter.upload(batch);
  assert.equal(requests, 32, 'stops after the first batch once 503 Retry-After is returned');
  assert.equal(states.at(-1).code, 'unavailable');
  assert.equal(states.at(-1).nextAt, at + 10_000);
  clock += 5000;
  await reporter.upload(batch);
  assert.equal(requests, 32, 'still backing off during Retry-After');
  clock += 5000;
  await reporter.upload(batch.slice(0, 1));
  assert.equal(requests, 33, 'resumes once Retry-After expires');
  reporter.close();
});

test('prunes expired recent samples even when an account stops uploading', () => {
  const rankings = createTokensRankings();
  const account = { id: 11, username: 'quiet' };
  const d1 = randomUUID(), d2 = randomUUID();
  const samples = Array.from({ length: 800 }, (_, i) => [
    String(i).padStart(24, '0'), at - i * 100, 50, null, 'gpt-5', 'codex'
  ]);
  rankings.publish([{ account, receivedAt: at, sequence: 1, packet: { ...packet(d1, 100, at), samples } }], at, TOKENS_DEFAULT_INTERVALS);
  // Advance past 5 minutes with no uploads for account 11; untouched pruning clears stale recentSamples and row.recent.
  const expired = rankings.publish([], at + 6 * 60_000, TOKENS_DEFAULT_INTERVALS);
  assert.deepEqual(expired.boards[24].rows[0].recent.points, []);
  assert.equal(expired.boards[24].rows[0].recent.topModel, null);
  assert.equal(expired.boards[24].rows[0].recent.topCli, null);
  // When another idle device uploads later, old expired points do not reappear.
  const later = rankings.publish([
    { account, receivedAt: at + 6 * 60_000 + 1000, sequence: 2, packet: { ...packet(d2, 50, at + 6 * 60_000 + 1000), samples: [] } }
  ], at + 6 * 60_000 + 1000, TOKENS_DEFAULT_INTERVALS);
  assert.deepEqual(later.boards[24].rows[0].recent.points, []);
});

test('uploads speed samples from the oldest hour the completed-hour board can include', () => {
  const publishedAt = Date.parse('2026-06-15T12:59:00Z');
  const firstCompleteHour = Date.parse('2026-06-14T12:00:00Z');
  const rows = [firstCompleteHour, publishedAt - 25 * hour - 1].map((completedAt, i) => ({
    ...entry('speed-' + i, 0, 1000), completedAt
  }));
  const raw = makeLeaderboardPacket({ deviceGuid: randomUUID(), calendar: calendarFor('UTC'), details: () => rows }, 11, publishedAt);
  assert.deepEqual(raw.samples.map(sample => sample[1]), [firstCompleteHour]);
  const report = { account: { id: 11, username: 'oldest' }, receivedAt: publishedAt,
    packet: validatePacket(JSON.stringify(raw), 11, publishedAt, 1e6) };
  assert.ok(report.packet);
  const { boards, calendar } = createTokensRankings().publish([report], publishedAt, TOKENS_DEFAULT_INTERVALS);
  assert.equal(boards[0].rows[0].submittedAt, firstCompleteHour);
  assert.equal(calendar.boards[0].rows.length, 0);
});

test('a ban evicts the cached account and an unban admits only subsequent uploads', () => {
  const rankings = createTokensRankings();
  const report = (id, sequence) => ({ account: { id, username: 'player-' + id }, receivedAt: at,
    sequence, packet: { ...packet(randomUUID(), 100), accountId: id } });
  const publish = entries => rankings.publish(entries, at, TOKENS_DEFAULT_INTERVALS);
  assert.equal(publish([report(11, 1), report(12, 2)]).boards[24].rows.length, 2);
  assert.equal(rankings.setBan(11, true, 3), true);
  const banned = publish([report(11, 3), report(11, 4)]);
  assert.deepEqual(banned.boards[24].rows.map(row => row.username), ['player-12']);
  assert.deepEqual(banned.calendar.boards[24].rows.map(row => row.username), ['player-12']);
  rankings.setBan(11, false, 4);
  assert.equal(publish([report(11, 4)]).boards[24].rows.length, 1);
  assert.equal(publish([report(11, 5)]).boards[24].rows.length, 2);
});

test('keeps separate rankings and cutoffs across Beijing midnight', () => {
  const midnight = Date.parse('2026-06-16T00:00:00+08:00');
  const now = midnight + 3 * 60_000;
  const report = (id, username, yesterday, today) => {
    const account = { id, username };
    const raw = { ...packet(randomUUID(), 0, now), accountId: id, timeZone: 'UTC',
      hours: [[midnight - 29 * day, 10], [midnight - 7 * day, 25], [midnight - hour, yesterday], [midnight, today]],
      daily: [['2026-06-15', yesterday + today]] };
    return { account, receivedAt: now, packet: validatePacket(JSON.stringify(raw), id, now, 1e6) };
  };
  const { boards, calendar } = createTokensRankings().publish([
    report(11, 'alice', 400, 20), report(12, 'bob', 100, 500)
  ], now, TOKENS_DEFAULT_INTERVALS);
  const totals = rows => rows.map(({ username, tokens, rank }) => ({ username, tokens, rank }));
  assert.deepEqual(totals(boards[24].rows), [
    { username: 'alice', tokens: 400, rank: 1 }, { username: 'bob', tokens: 100, rank: 2 }
  ]);
  assert.deepEqual(totals(calendar.boards[24].rows), [
    { username: 'bob', tokens: 500, rank: 1 }, { username: 'alice', tokens: 20, rank: 2 }
  ]);
  assert.equal(boards[24].cutoffAt, midnight);
  assert.equal(calendar.cutoffAt, now);
  assert.equal(calendar.boards[24].windowStart, midnight);
  assert.equal(calendar.boards[168].windowStart, midnight - 6 * day);
  assert.equal(calendar.boards[168].rows[0].tokens, 600);
  assert.equal(calendar.boards[720].rows[0].tokens, 635);
  assert.equal(boards[168].rows[0].daily.reduce((total, point) => total + point.tokens, 0), boards[168].rows[0].tokens);
  assert.equal(boards[168].rows[0].daily.at(-1).tokens, 400);
  assert.deepEqual(calendar.boards[168].rows[0].daily.slice(-2).map(({ at, tokens }) => [at, tokens]),
    [[midnight - day, 100], [midnight, 500]]);
});

test('retains 10,000 ranks in both usage modes and 100 in each speed board', () => {
  const rankings = createTokensRankings();
  const device = randomUUID();
  const base = packet(device, 1);
  const reports = Array.from({ length: 10_001 }, (_, index) => {
    const id = index + 1;
    return { account: { id, username: 'player-' + id }, receivedAt: at, packet: { ...base, accountId: id,
      hours: [[base.hours[0][0], id]], samples: [
        ['a'.repeat(24), at - hour, 600, id, 'model', 'codex'],
        ['b'.repeat(24), at, 600, 30_000 - id, 'model', 'codex']
      ] } };
  });
  const snapshot = rankings.publish(reports, at, TOKENS_DEFAULT_INTERVALS);
  for (const set of [snapshot.boards, snapshot.calendar.boards]) {
    for (const hours of [24, 168, 720]) {
      assert.equal(set[hours].rows.length, 10_000);
      assert.equal(set[hours].rows[0].username, 'player-10001');
      assert.equal(set[hours].rows.at(-1).username, 'player-2');
      assert.equal(set[hours].rows.at(-1).rank, 10_000);
    }
  }
  assert.equal(snapshot.boards[0].rows.length, 100);
  assert.equal(snapshot.boards[0].rows.at(-1).avgTps, 9902);
  assert.equal(snapshot.calendar.boards[0].rows.length, 100);
  assert.equal(snapshot.calendar.boards[0].rows[0].username, 'player-1');
  assert.equal(rankings.snapshot(), snapshot);
  rankings.setBan(10_001, true, 0);
  const afterBan = rankings.publish([], at, TOKENS_DEFAULT_INTERVALS);
  assert.equal(afterBan.boards[24].rows.length, 10_000);
  assert.equal(afterBan.boards[24].rows.at(-1).username, 'player-1');
  assert.equal(afterBan.boards[0].rows.length, 99);

  const refreshed = rankings.publish([reports[0]], at, TOKENS_DEFAULT_INTERVALS);
  assert.equal(refreshed.boards[24].rows.length, 10_000);
  assert.equal(refreshed.boards[24].rows.at(-1).username, 'player-1');
  assert.equal(refreshed.boards[24].rows.at(-1).tokens, 1);

  const future = at + day + hour;
  const fresh = { ...reports[0], receivedAt: future, packet: { ...packet(device, 1, future), accountId: 1,
    samples: [['a'.repeat(24), future - hour, 600, 50, 'model', 'codex']] } };
  assert.deepEqual(rankings.publish([fresh], future, TOKENS_DEFAULT_INTERVALS).boards[0].rows.map(row => row.username), ['player-1']);

});

test('collapses overlapping ticks to one extra ranking and advances to the newest cutoff', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  let clock = at;
  const jobs = createTokensManagerJobs({ maxTokens: 1e6, now: () => clock, receiverCount: 1, log() {} });
  t.after(() => jobs.close());
  const read = () => {
    const bytes = jobs.snapshot('hourly');
    return bytes && JSON.parse(new TextDecoder().decode(bytes));
  };
  for (let i = 0; i < 200 && !read(); i++) await setTimeout(10);
  assert.equal(read()?.version, 1);
  for (let i = 0; i < 10; i++) {
    clock += 3000;
    t.mock.timers.tick(3000);
  }
  for (let i = 0; i < 200 && read()?.version < 3; i++) await setTimeout(10);
  assert.equal(read()?.version, 3);
  assert.equal(read()?.serverTime, clock);
});

test('publishes every three seconds and retains successful uploads through an unsuccessful round', { timeout: 25_000 }, async t => {
  const token = randomBytes(32).toString('base64url');
  const directory = await mkdtemp(path.join(tmpdir(), 'tps-manager-http-'));
  const filename = path.join(directory, 'leaderboard.bin');
  const digest = createHash('sha256').update(token).digest('hex');
  openLeaderboardStore(filename).issueSession({ id: 11, login: 'player' }, digest, 'plugin', at + hour, at);
  const store = openLeaderboardStore(filename);
  const jobs = createTokensManagerJobs({ maxTokens: 1e6, now: () => at, receiverCount: 8, flushMs: 100,
    intervals: { uploadMs: 3000, publishMs: 3000, readMs: 3000 }, log() {} });
  const server = createLeaderboardServer({ tokensJobs: jobs, store, baseUrl: 'http://localhost', now: () => at });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await jobs.close();
    await rm(directory, { force: true, recursive: true });
  });
  const base = `http://127.0.0.1:${server.address().port}/api/tokens-manager`;
  const config = await fetch(base + '/config').then(res => res.json());
  assert.deepEqual(config.intervals, { scanMs: 2000, personalMs: 3000, uploadMs: 3000, publishMs: 3000, readMs: 3000 });
  assert.equal(config.speedSampleWindowMs, 25 * hour);
  const upload = (body, version = '1.7.2.1') => fetch(base + '/packets', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'X-TPS-Release-Version': version }, body: JSON.stringify(body)
  });
  const guid = randomUUID();
  const latest = packet(guid, 100);
  latest.hours.push([Math.floor(at / hour) * hour, 25]);
  latest.samples = [
    ['a'.repeat(24), at - 4 * 60_000, 700, 40, 'hourly-model', 'codex'],
    ['b'.repeat(24), at - 1000, 700, 120, 'calendar-model', 'codex']
  ];
  const responses = await Promise.all([
    upload(latest), upload(packet(guid, 200, at - 1)), upload(packet(randomUUID(), 400))
  ]);
  assert.deepEqual(responses.map(res => res.status), [202, 202, 202]);

  const readSnapshot = () => fetch(base + '/snapshot').then(res => res.json());
  async function waitForSnapshot(matches) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      const snapshot = await readSnapshot();
      if (snapshot.boards && matches(snapshot)) return snapshot;
      await setTimeout(150);
    }
    assert.fail('expected leaderboard round was not published');
  }

  const snapshot = await waitForSnapshot(next => next.boards[24].rows.length > 0);
  assert.equal(snapshot.boards[24].rows[0].tokens, 500);
  assert.equal(snapshot.boards[24].rows[0].pluginVersion, '1.7.2.1');
  assert.equal(snapshot.boards[0].rows[0].pluginVersion, undefined);
  assert.equal(snapshot.nextAt - snapshot.cutoffAt, 3000);
  assert.equal(snapshot.refreshAt - snapshot.serverTime, 3000);
  assert.deepEqual(await readSnapshot(), snapshot);
  const calendar = await fetch(base + '/snapshot?mode=calendar').then(res => res.json());
  assert.equal(calendar.version, snapshot.version);
  assert.equal(calendar.mode, 'calendar');
  assert.equal(calendar.boards[24].rows[0].tokens, 525);
  assert.equal(calendar.boards[24].rows[0].pluginVersion, '1.7.2.1');
  assert.equal(calendar.cutoffAt, at);
  assert.equal(calendar.boards[0].windowStart, Date.parse('2026-06-15T00:00:00+08:00'));
  assert.equal(snapshot.boards[0].windowStart, Math.floor(at / hour) * hour - day);
  assert.equal(calendar.boards[0].rows[0].avgTps, 120);
  assert.equal(snapshot.boards[0].rows[0].avgTps, 40);
  const hourlyBytes = jobs.snapshot('hourly');
  const calendarBytes = jobs.snapshot('calendar');
  const readers = await Promise.all(Array.from({ length: 16 }, (_, i) =>
    fetch(base + '/snapshot' + (i % 2 ? '?mode=calendar' : '')).then(res => res.bytes())));
  for (const [i, bytes] of readers.entries()) assert.deepEqual(bytes, i % 2 ? calendarBytes : hourlyBytes);
  assert.equal(jobs.snapshot('hourly'), hourlyBytes);
  assert.equal(jobs.snapshot('calendar'), calendarBytes);
  const anonymous = await fetch(base + '/packets', { method: 'POST', body: JSON.stringify(packet(guid, 100)) });
  assert.equal(anonymous.status, 401);

  assert.equal((await upload({ ...packet(guid, 100), accountId: 12 })).status, 400);
  const kept = await waitForSnapshot(next => next.version > snapshot.version);
  assert.deepEqual(kept.boards[24].rows, snapshot.boards[24].rows);
  assert.deepEqual((await fetch(base + '/snapshot?mode=calendar').then(res => res.json())).boards[24].rows,
    calendar.boards[24].rows);
  assert.equal((await upload(packet(guid, 150), 'invalid-version')).status, 202);
  const returned = await waitForSnapshot(next => next.version > kept.version);
  assert.equal(returned.boards[24].rows[0].tokens, 550);
  assert.equal(returned.boards[24].rows[0].pluginVersion, undefined);

  jobs.setNote(11, 'visible', 'purple');
  await waitForSnapshot(next => next.boards[24].rows[0]?.note === 'visible');
  jobs.setNote(11, 'in flight', 'blue');
  jobs.setNotesEnabled(false);
  // Read before yielding to the worker. Neither cached response may expose the old note.
  for (const mode of ['hourly', 'calendar']) {
    const hidden = JSON.parse(new TextDecoder().decode(jobs.snapshot(mode)));
    assert.equal(hidden.notesEnabled, false);
    for (const board of Object.values(hidden.boards)) {
      for (const row of board.rows) {
        assert.equal(row.note, undefined);
        assert.equal(row.noteColor, undefined);
      }
    }
  }
  jobs.setNotesEnabled(true);
  await waitForSnapshot(next => next.notesEnabled && next.boards[24].rows[0]?.note === 'in flight');
});


test('scans real Copilot, WorkBuddy and Hermes fixtures and ignores a broken log entry', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'tps-plugin-native-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const copilot = path.join(root, 'copilot'), workbuddy = path.join(root, 'workbuddy'), hermes = path.join(root, 'hermes');
  const session = path.join(copilot, 'session-state', 'session1'), project = path.join(workbuddy, 'projects', 'project1');
  const logs = path.join(hermes, 'logs');
  for (const dir of [session, project, logs]) await mkdir(dir, { recursive: true });
  const at = Date.now() - 3000, time = new Date(at).toISOString();
  const line = object => JSON.stringify(object) + '\n';
  await writeFile(path.join(session, 'events.jsonl'), '{broken}\n' + line({
    type: 'session.usage_record', id: 'fixture-1', timestamp: time,
    data: { usage: { model: 'test-copilot', inputTokens: 110, outputTokens: 85, cacheReadTokens: 10 } }
  }));
  await writeFile(path.join(project, 'session1.jsonl'), line({
    id: 'fixture-user', timestamp: at - 1000, type: 'message', role: 'user', sessionId: 'session1', cwd: project,
    content: [{ type: 'input_text', text: 'fixture' }]
  }) + line({
    id: 'fixture-2', timestamp: at, type: 'message', role: 'assistant', status: 'completed', sessionId: 'session1', cwd: project,
    content: [{ type: 'output_text', text: 'fixture' }],
    providerData: { model: 'test-workbuddy', rawUsage: { prompt_tokens: 108, completion_tokens: 14, total_tokens: 122 } }
  }));
  await writeFile(path.join(logs, 'agent.log'),
    `${time.slice(0, 23).replace('T', ' ').replace('.', ',')} INFO [local-hermes] agent.conversation_loop: API call #1: model=test-hermes provider=example in=50 out=56 total=106 latency=3.3s id=fixture-3\n`);
  const script = `
    import { randomUUID } from 'node:crypto';
    import { openPluginDatabase } from './src/database.mjs';
    import { HarnessParser } from './src/harness_parser.mjs';
    import { RETENTION_DAYS } from './src/personal_stats.mjs';
    const root = process.env.TPS_FIXTURE_DB;
    const db = openPluginDatabase(root, { owner: randomUUID(), timeZone: 'UTC' });
    db.register(db.deviceGuid, process.platform);
    const view = db.view(db.deviceGuid);
    const parser = new HarnessParser();
    const scan = async () => {
      const now = Date.now();
      const cutoff = Date.parse(view.calendar.dayAgo(now, RETENTION_DAYS - 1)) - 86_400_000;
      for await (const { key, stamp, records } of parser.readSince(cutoff, {
        needsRead: source => view.sourceStamp(source.key) !== source.stamp
      })) view.commitSource(key, stamp, records, now);
      db.finishScan(now);
    };
    await scan();
    await scan();
    const read = () => view.details().map(({provider, cwd}) => [provider, cwd]).sort();
    const original = read();
    db.setTimeZone('Asia/Seoul');
    await scan();
    console.log(JSON.stringify([original, read()]));
    db.close();
  `;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    timeout: 20_000,
    env: { ...process.env, HOME: root, USERPROFILE: root, ORCA_USER_DATA_PATH: root,
      APPDATA: path.join(root, 'appdata'), LOCALAPPDATA: path.join(root, 'localappdata'),
      CODEX_HOME: path.join(root, 'codex'), CLAUDE_CONFIG_DIR: path.join(root, 'claude'),
      XDG_DATA_HOME: path.join(root, 'data'), COPILOT_HOME: copilot, WORKBUDDY_CONFIG_DIR: workbuddy,
      HERMES_HOME: hermes, TZ: 'UTC', TPS_FIXTURE_DB: path.join(root, 'manager') }
  });
  const [rows, rebuilt] = JSON.parse(stdout);
  assert.deepEqual(rebuilt, rows);
  assert.deepEqual(rows.map(([provider]) => provider), ['copilot', 'hermes', 'workbuddy']);
  assert.equal(rows.find(([provider]) => provider === 'workbuddy')[1], project);
});
