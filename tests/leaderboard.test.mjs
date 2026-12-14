import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { createLeaderboardServer } from '../server/app.mjs';
import { openNotesStore } from '../server/notes-store.mjs';
import { createPluginVersionReader } from '../server/plugin-version.mjs';
import { createTokensRankings, leaderboardSnapshotForMode } from '../server/tokens-manager-rankings.mjs';
import { createTokensManagerJobs } from '../server/tokens-manager-jobs.mjs';
import { openLeaderboardStore } from '../server/store.mjs';
import { openLocalUsageDb } from '../src/local-usage-db.mjs';
import { startLeaderboard } from '../src/leaderboard.mjs';
import { createWindowViews } from '../src/leaderboard-windows.mjs';
import {
  HOUR_MS, MAX_LEADERBOARD_NOTE_LENGTH, TOKENS_DEFAULT_INTERVALS,
  hourStart, leaderboardDay, leaderboardDayStart, parseLeaderboardNote, validLeaderboardNote
} from '../src/leaderboard_stats.mjs';
import { createAvatarCache } from '../src/leaderboard-avatars.mjs';

const ORIGIN = 'http://127.0.0.1:8787';
const TODAY = '2026-11-18';
const START = leaderboardDayStart(TODAY);
const SESSION_SECRET = 'leaderboard-session';
const secretKeyFor = endpoint => {
  const origin = new URL(endpoint).origin;
  return origin === 'https://itps8.com' ? SESSION_SECRET : SESSION_SECRET + ':' + origin;
};
const savedToken = (secrets, key = SESSION_SECRET) => JSON.parse(secrets.get(key) ?? '{}').token;

async function fixture(t, names = ['alice', 'bob'], {
  workers = false, releaseVersion, readReleaseVersion, directory: existingDir, defaultNotesEnabled = true, maxNotes
} = {}) {
  const ownDirectory = !existingDir;
  const directory = existingDir ?? await mkdtemp(path.join(tmpdir(), 'tps-board-test-'));
  const store = openLeaderboardStore(path.join(directory, 'leaderboard.bin'));
  const notesStore = openNotesStore(path.join(directory, 'notes.json'), { defaultEnabled: defaultNotesEnabled, maxNotes });
  const rankings = createTokensRankings(new Map(), { notesEnabled: notesStore.isEnabled(), notes: notesStore.snapshotMap() });
  let clock = START + 3600_000, count = 0;
  const jobs = workers && createTokensManagerJobs({
    maxTokens: 1_000_000, now: () => clock, intervals: { publishMs: 1000 },
    flushMs: 100, notesEnabled: notesStore.isEnabled(), notes: notesStore.snapshotMap(),
    log: message => t.diagnostic(message)
  });
  const devices = new Map();
  const users = { alice: 1, bob: 2, admin: 3, visitor: 4 };
  async function mockGitHub(url, options) {
    const route = new URL(url).pathname;
    let data;
    if (route === '/login/device/code') {
      const device_code = String(++count);
      devices.set(device_code, names.shift());
      data = { device_code, user_code: 'ORCA-' + device_code.padStart(4, '0'), expires_in: 900, interval: 1 };
    } else if (route === '/login/oauth/access_token') {
      const user = options.body.get('code') || devices.get(options.body.get('device_code'));
      data = users[user] ? { access_token: user } : { error: 'authorization_pending' };
    } else if (route === '/user') {
      const name = options.headers.Authorization.slice(7);
      data = { login: name, id: users[name] };
    } else if (route === '/user/emails') {
      data = [{ email: 'staff@example.test', verified: options.headers.Authorization === 'Bearer admin' }];
    } else {
      throw new Error('Unexpected GitHub route: ' + route);
    }
    return Response.json(data);
  }
  const server = createLeaderboardServer({
    store, notesStore, baseUrl: ORIGIN, clientId: 'example-client', clientSecret: 'example-secret',
    releaseVersion, readReleaseVersion,
    tokensJobs: jobs || {
      intervals: TOKENS_DEFAULT_INTERVALS,
      snapshot: () => rankings.publish([], clock, TOKENS_DEFAULT_INTERVALS),
      setNote: (id, note, color) => rankings.setNote(id, note, color),
      setNotesEnabled: enabled => rankings.setNotesEnabled(enabled)
    },
    adminEmail: 'staff@example.test', maxTokens: 1_000_000, fetcher: mockGitHub, now: () => clock,
    log: message => t.diagnostic(message)
  });
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await notesStore.close();
    if (jobs) await jobs.close();
    if (ownDirectory) await rm(directory, { force: true, recursive: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const call = (route, options) => fetch(endpoint + route, { redirect: 'manual', ...options });
  const advance = ms => { clock += ms; };
  const bearer = token => ({ Authorization: 'Bearer ' + token });
  const get = (token, route = '/api/tokens-manager/account') => call(route, { headers: bearer(token) });
  const post = (route, body, headers = {}) => call(route, {
    method: 'POST', body: JSON.stringify(body), headers: { ...headers, 'Content-Type': 'application/json' }
  });

  async function login() {
    const challenge = await (await post('/api/auth/device/start', {})).json();
    const poll = () => post('/api/auth/device/poll', { ticket: challenge.ticket });
    assert.equal((await poll()).status, 202);
    advance(1001);
    const response = await poll();
    assert.equal(response.status, 200);
    return (await response.json()).token;
  }
  async function websiteLogin(githubName) {
    const start = await call('/auth/github/start');
    const state = new URL(start.headers.get('location')).searchParams.get('state');
    const cookie = start.headers.getSetCookie()[0].split(';')[0];
    const complete = await call('/auth/github/callback?' + new URLSearchParams({ code: githubName, state }), { headers: { cookie } });
    return {
      redirect: complete.headers.get('location'),
      cookie: complete.headers.getSetCookie().find(value => value.startsWith('orca_admin='))?.split(';')[0]
    };
  }
  async function authorizePlugin(link, githubName, expectedCode) {
    const linkUrl = new URL(link);
    assert.equal(linkUrl.origin, endpoint);
    const start = await call(linkUrl.pathname + linkUrl.search);
    assert.equal(start.status, 200);
    const html = await start.text();
    if (expectedCode) assert.ok(html.includes(expectedCode), 'confirm page must display the matching code');
    const state = /name="state" value="([^"]+)"/.exec(html)?.[1];
    assert.ok(state, 'confirm page must carry the login state');
    const cookie = start.headers.getSetCookie()[0].split(';')[0];
    // Callback before explicit POST confirmation must be rejected.
    const prematureCallback = '/auth/github/callback?' + new URLSearchParams({ code: githubName, state });
    assert.equal((await call(prematureCallback, { headers: { cookie } })).status, 400);
    // Cross-origin confirmation POST must be rejected.
    assert.equal((await form('/auth/plugin/confirm', cookie, { state, action: 'confirm' }, 'https://evil.example')).status, 403);
    const confirmed = await form('/auth/plugin/confirm', cookie, { state, action: 'confirm' });
    assert.equal(confirmed.status, 303);
    const target = new URL(confirmed.headers.get('location'));
    assert.equal(target.origin, 'https://github.com');
    assert.equal(target.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(target.searchParams.get('redirect_uri'), ORIGIN + '/auth/github/callback');
    const callback = '/auth/github/callback?' + new URLSearchParams({ code: githubName, state: target.searchParams.get('state') });
    assert.equal((await call(callback)).status, 400);
    const result = await call(callback, { headers: { cookie } });
    assert.equal(result.status, 200);
    assert.match(await result.text(), /GitHub 授权成功/);
    const wrongPoll = await post('/api/auth/plugin/poll', { verifier: 'A'.repeat(43) });
    assert.equal(wrongPoll.status, 202);
    assert.equal((await wrongPoll.json()).token, undefined);
  }
  const form = (route, cookie, fields, origin = ORIGIN) => call(route, {
    method: 'POST', headers: { cookie, origin }, body: new URLSearchParams(fields)
  });
  return { call, advance, login, get, websiteLogin, authorizePlugin, form, endpoint, rankings, clock: () => clock };
}

const managerClient = () => ({
  lastUploaded() {}, uploadStatus() {}, setCredential() {}, upload: () => true
});

test('a live version change preserves sessions, rankings and the actual uploader version', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tps-version-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const state = path.join(directory, 'leaderboard.bin');
  const file = path.join(directory, 'plugin-version.txt');
  const command = fileURLToPath(new URL('../server/plugin-version.mjs', import.meta.url));
  const set = value => spawnSync(process.execPath, [command, value], {
    env: { ...process.env, LEADERBOARD_STATE_FILE: state }, encoding: 'utf8'
  });
  let time = START;
  const warnings = [];
  const readReleaseVersion = createPluginVersionReader(state, '1.7.2', {
    now: () => time, log: message => warnings.push(message)
  });
  const api = await fixture(t, ['alice'], { directory, readReleaseVersion });
  const token = await api.login();
  const at = api.clock();
  api.rankings.publish([{
    account: { id: 1, username: 'alice' }, receivedAt: at, pluginVersion: '1.7.1',
    packet: { deviceGuid: randomUUID(), publishedAt: at, hours: [[START, 1200]], samples: [] }
  }], at, TOKENS_DEFAULT_INTERVALS);
  const snapshot = async () => (await (await api.call('/api/tokens-manager/snapshot')).json()).boards[24].rows;
  const initial = await snapshot();
  assert.equal(initial[0].pluginVersion, '1.7.1');
  const verify = (version, newer) => Promise.all(['/healthz', '/api/tokens-manager/config'].map(async route => {
    const reply = await api.call(route, { headers: { 'X-TPS-Release-Version': '1.7.2' } });
    assert.equal(reply.status, 200);
    const result = await reply.json();
    assert.equal(result.releaseVersion, version);
    assert.equal(result.clientUpdateAvailable, newer);
  }));
  await verify('1.7.2', false);
  assert.equal(set('1.7.3+2').status, 0);
  time += 5000;
  await verify('1.7.3.2', true);
  assert.notEqual(set('broken').status, 0);
  assert.equal((await readFile(file, 'utf8')).trim(), '1.7.3.2');
  await writeFile(file, 'invalid');
  time += 5000;
  await verify('1.7.3.2', true);
  assert.equal(warnings.length, 1);
  assert.equal(set('1.7.3').status, 0);
  time += 5000;
  await verify('1.7.3', true);
  assert.equal(set('--reset').status, 0);
  time += 5000;
  await verify('1.7.2', false);
  assert.equal((await api.get(token)).status, 200);
  assert.deepEqual(await snapshot(), initial);
});

test('health and manager config report the service release and accept older clients', async t => {
  const api = await fixture(t, [], { releaseVersion: '1.6.8.1' });
  for (const route of ['/healthz', '/api/tokens-manager/config']) {
    const response = await api.call(route);
    assert.equal(response.status, 200);
    const baseline = await response.json();
    assert.equal(baseline.releaseVersion, '1.6.8.1');
    assert.equal(Object.hasOwn(baseline, 'clientUpdateAvailable'), false);

    for (const [version, clientUpdateAvailable] of [
      ['1.6.8', true], ['1.6.8.1', false], ['1.6.8.10', false], ['1.6.9', false], ['1.6.10', false]
    ]) {
      const headers = { 'X-TPS-Release-Version': version };
      const response = await api.call(route, { headers });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ...baseline, clientUpdateAvailable });
    }

    const headers = { 'X-TPS-Release-Version': 'invalid' };
    assert.deepEqual(await api.call(route, { headers }).then(response => response.json()), baseline);
  }
  const snapshot = await api.call('/api/tokens-manager/snapshot').then(response => response.json());
  assert.equal(typeof snapshot.version, 'number');
  assert.equal(Object.hasOwn(snapshot, 'releaseVersion'), false);
});

test('administrator binding, bans and logout use the current accounts and upload routes', async t => {
  const api = await fixture(t, ['alice'], { workers: true });
  const token = await api.login();
  assert.equal((await api.websiteLogin('visitor')).redirect, '/admin?feedback=forbidden');
  const { cookie, redirect } = await api.websiteLogin('admin');
  assert.equal(redirect, '/admin');
  assert.ok(cookie);
  const board = await api.call('/admin?q=ALICE', { headers: { cookie } });
  const page = await board.text();
  assert.match(page, /alice/);
  assert.match(page, /action="\/admin\/ban"/);
  assert.doesNotMatch(page, /action="\/admin\/clear"/);
  const headers = { Authorization: 'Bearer ' + token };
  const route = '/api/tokens-manager';
  const packet = { accountId: 1, deviceGuid: randomUUID(), publishedAt: api.clock(), timeZone: 'Asia/Shanghai',
    hours: [[START, 100]], daily: [[TODAY, 100]], samples: [] };
  assert.equal((await api.call(route + '/packets', { method: 'POST', headers, body: JSON.stringify(packet) })).status, 202);
  async function waitForRows(total) {
    for (let attempts = 0; attempts < 40; attempts++) {
      const response = await api.call(route + '/snapshot');
      if (response.ok && (await response.json()).boards[24].rows.length === total) return;
      await delay(100);
    }
    assert.fail('expected account to appear or disappear from the published results');
  }
  await waitForRows(1);
  assert.equal((await api.form('/admin/ban', cookie, { account: 1, ban: 1, reason: 'test' }, 'https://example.test')).status, 403);
  const ban = await api.form('/admin/ban', cookie, { account: 1, ban: 1, reason: '<reason>' });
  assert.match(ban.headers.get('location'), /feedback=updated/);
  await waitForRows(0);
  assert.deepEqual(await (await api.get(token)).json(), {
    accountId: 1, username: 'alice', banned: true, notesEnabled: true, note: '', noteColor: ''
  });
  assert.match(await (await api.call('/admin', { headers: { cookie } })).text(), /&lt;reason&gt;/);
  const rejected = await api.call('/api/tokens-manager/packets', { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: '{}' });
  assert.equal(rejected.status, 403);
  assert.equal((await api.call('/api/leaderboard/snapshot')).status, 404);
  assert.match((await api.form('/admin/ban', cookie, { account: 1, ban: 0 })).headers.get('location'), /feedback=updated/);
  assert.equal((await (await api.get(token)).json()).banned, false);
  assert.equal((await api.call(route + '/snapshot?mode=calendar').then(response => response.json())).boards[24].rows.length, 0);
  assert.equal((await api.call(route + '/packets', { method: 'POST', headers, body: JSON.stringify(packet) })).status, 202);
  await waitForRows(1);
  assert.equal((await api.form('/admin/logout', cookie, {})).status, 303);
  assert.match(await (await api.call('/admin', { headers: { cookie } })).text(), /用 GitHub 登录/);
});

test('rate limits use the visitor IP only when the connection comes from a trusted proxy', async t => {
  const store = {};
  const proxyIp = '172.18.0.1';
  const server = createLeaderboardServer({ store, baseUrl: ORIGIN, now: () => START, trustedProxyIps: [proxyIp] });
  const request = (remoteAddress, forwardedIp) => new Promise(resolve => {
    let status;
    server.emit('request', { method: 'GET', url: '/healthz', socket: { remoteAddress },
      headers: { 'x-real-ip': forwardedIp } }, {
      setHeader() {},
      writeHead(code) { status = code; },
      end() { resolve(status); }
    });
  });

  for (let i = 0; i < 240; i++) assert.equal(await request(proxyIp, '2001:db8::1'), 200);
  assert.equal(await request(proxyIp, '2001:0DB8:0:0:0:0:0:1'), 429, 'equivalent spellings share a limit');
  assert.equal(await request(proxyIp, '2001:db8::2'), 429, 'addresses in the same IPv6 /64 share a limit');
  assert.equal(await request(proxyIp, '2001:db8:0:1::1'), 200, 'another IPv6 /64 has a separate limit');
  assert.equal(await request(proxyIp, '192.0.2.10'), 200, 'another visitor on the same proxy has a separate limit');
  assert.equal(await request('::ffff:172.18.0.1', '2001:db8::1'), 429, 'a mapped proxy address uses the same visitor limit');
  assert.equal(await request('::ffff:127.0.0.1', '2001:db8::1'), 429, 'loopback proxies still use the visitor limit');

  for (let i = 0; i < 240; i++) assert.equal(await request('172.18.0.2', '192.0.2.11'), 200);
  assert.equal(await request('172.18.0.2', '192.0.2.12'), 429, 'an untrusted visitor cannot reset the limit with a header');

  for (let i = 0; i < 240; i++) assert.equal(await request(proxyIp), 200);
  assert.equal(await request(proxyIp, '192.0.2.11, 192.0.2.12'), 429, 'a list of addresses falls back to the peer limit');
  assert.throws(() => createLeaderboardServer({ store, baseUrl: ORIGIN, trustedProxyIps: ['172.18.0.0/16'] }),
    /LEADERBOARD_TRUSTED_PROXY_IPS/);
});

test('normal clients sharing one exit keep their upload and download allowances', async () => {
  const tokensJobs = { intervals: { uploadMs: 3000 }, snapshot: () => new Uint8Array([123, 125]), receive: async () => true };
  const store = { session: digest => accounts.get(digest) };
  const clients = Array.from({ length: 10 }, (_, id) => ({ id: id + 1, token: String(id).repeat(43) }));
  const accounts = new Map(clients.map(({ id, token }) => [createHash('sha256').update(token).digest('hex'), { id }]));
  let clock = START;
  const server = createLeaderboardServer({ store, baseUrl: ORIGIN, now: () => clock, tokensJobs });
  function request(path, token) {
    return new Promise(resolve => {
      const req = Readable.from([Buffer.from('{}')]);
      Object.assign(req, { method: token ? 'POST' : 'GET', url: '/api/tokens-manager/' + path,
        socket: { remoteAddress: '192.0.2.10' }, headers: token ? { authorization: 'Bearer ' + token } : {} });
      let code;
      server.emit('request', req, { setHeader() {}, writeHead(value) { code = value; }, end() { resolve(code); } });
    });
  }
  for (let i = 0; i < clients.length; i++) assert.equal(await request('config'), 200);
  for (let round = 0; round < 20; round++) {
    for (const { token } of clients) {
      assert.equal(await request('snapshot'), 200);
      assert.equal(await request('packets', token), 202);
    }
    clock += 3000;
  }
  for (let packet = 20; packet < 336; packet++) {
    if (packet % 64 === 0) clock += 3000;
    assert.equal(await request('packets', clients[0].token), 202);
  }
  assert.equal(await request('packets', clients[0].token), 202);
  assert.equal(await request('packets', clients[1].token), 202);
  assert.equal(await request('snapshot'), 200);
});

test('rate-limits packet uploads per account with burst and minute caps without blocking other accounts', async () => {
  const tokensJobs = { intervals: { uploadMs: 3000 }, snapshot: () => new Uint8Array([123, 125]), receive: async () => true };
  const clients = [
    { id: 1, token: 'a'.repeat(43) },
    { id: 2, token: 'b'.repeat(43) }
  ];
  const accounts = new Map(clients.map(({ id, token }) => [createHash('sha256').update(token).digest('hex'), { id }]));
  const store = { session: digest => accounts.get(digest) };
  let clock = START;
  const server = createLeaderboardServer({ store, baseUrl: ORIGIN, now: () => clock, tokensJobs });
  function upload(token) {
    return new Promise(resolve => {
      const req = Readable.from([Buffer.from('{}')]);
      Object.assign(req, { method: 'POST', url: '/api/tokens-manager/packets',
        socket: { remoteAddress: '192.0.2.10' }, headers: { authorization: 'Bearer ' + token } });
      let code;
      server.emit('request', req, { setHeader() {}, writeHead(value) { code = value; }, end() { resolve(code); } });
    });
  }
  // 3-second burst cap (128 per account).
  for (let i = 0; i < 128; i++) assert.equal(await upload(clients[0].token), 202);
  assert.equal(await upload(clients[0].token), 429);
  assert.equal(await upload(clients[1].token), 202);

  // Minute cap (1500 per account across 3-second slots within the same minute).
  let sent = 128;
  while (sent < 1500) {
    clock += 3000;
    const chunk = Math.min(128, 1500 - sent);
    for (let i = 0; i < chunk; i++) assert.equal(await upload(clients[0].token), 202);
    sent += chunk;
  }
  clock += 3000;
  assert.equal(await upload(clients[0].token), 429);
  assert.equal(await upload(clients[1].token), 202);
});

test('rate-limits login start endpoints per IP independently of login polling', async () => {
  const store = { session: () => null, administrator: () => null };
  const server = createLeaderboardServer({
    store, baseUrl: ORIGIN, clientId: 'id', clientSecret: 'secret', now: () => START
  });
  function hit(method, url, remoteAddress, body) {
    return new Promise(resolve => {
      const req = Readable.from(body ? [Buffer.from(body)] : []);
      Object.assign(req, { method, url, socket: { remoteAddress }, headers: {} });
      let code;
      server.emit('request', req, { setHeader() {}, writeHead(value) { code = value; }, end() { resolve(code); } });
    });
  }
  for (let i = 0; i < 20; i++) {
    const challenge = String(i).padStart(43, 'c');
    assert.equal(await hit('GET', '/auth/plugin/start?challenge=' + challenge, '192.0.2.50'), 200);
  }
  assert.equal(await hit('GET', '/auth/plugin/start?challenge=' + 'z'.repeat(43), '192.0.2.50'), 429);
  assert.equal(await hit('GET', '/auth/plugin/start?challenge=' + 'y'.repeat(43), '192.0.2.51'), 200);
  assert.equal(await hit('POST', '/api/auth/plugin/poll', '192.0.2.50', JSON.stringify({ verifier: 'v'.repeat(43) })), 202);
});

test('plugin login confirmation supports canceling and frees pending slots after completion', async t => {
  const api = await fixture(t);
  const verifier = 'v'.repeat(43);
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const start = await api.call('/auth/plugin/start?challenge=' + challenge);
  assert.equal(start.status, 200);
  const html = await start.text();
  const state = /name="state" value="([^"]+)"/.exec(html)?.[1];
  const cookie = start.headers.getSetCookie()[0].split(';')[0];
  const canceled = await api.form('/auth/plugin/confirm', cookie, { state, action: 'cancel' });
  assert.equal(canceled.status, 200);
  const polled = await api.call('/api/auth/plugin/poll', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ verifier })
  });
  assert.equal(polled.status, 410);
  assert.equal((await polled.json()).code, 'login_denied');
  // Re-opening the same finished challenge is rejected.
  assert.equal((await api.call('/auth/plugin/start?challenge=' + challenge)).status, 409);
});

test('caps active sessions per account and maps overload outcomes to 429 and 503', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tps-store-cap-'));
  t.after(() => rm(directory, { force: true, recursive: true }));
  const store = openLeaderboardStore(path.join(directory, 'state.bin'));
  const tokens = [];
  for (let i = 0; i < 25; i++) {
    const token = String(i).padStart(43, 't');
    const hash = createHash('sha256').update(token).digest('hex');
    assert.equal(store.issueSession({ id: 7, login: 'alice' }, hash, 'plugin', START + 1000 + i, START), true);
    tokens.push({ token, hash });
  }
  for (let i = 0; i < 5; i++) assert.equal(store.session(tokens[i].hash, 'plugin', START), undefined);
  for (let i = 5; i < 25; i++) assert.equal(store.session(tokens[i].hash, 'plugin', START)?.username, 'alice');

  let nextOutcome = 'busy';
  const server = createLeaderboardServer({
    store, baseUrl: ORIGIN, now: () => START,
    tokensJobs: { intervals: { publishMs: 3000 }, snapshot: () => new Uint8Array([123, 125]), receive: async () => nextOutcome }
  });
  function sendPacket(token) {
    return new Promise(resolve => {
      const req = Readable.from([Buffer.from('{}')]);
      Object.assign(req, { method: 'POST', url: '/api/tokens-manager/packets',
        socket: { remoteAddress: '192.0.2.10' }, headers: { authorization: 'Bearer ' + token } });
      let status, retryAfter, body = '';
      server.emit('request', req, {
        setHeader(name, value) { if (name.toLowerCase() === 'retry-after') retryAfter = value; },
        writeHead(code) { status = code; },
        end(chunk) { if (chunk) body += chunk; resolve({ status, retryAfter, body: JSON.parse(body) }); }
      });
    });
  }
  const activeToken = tokens.at(-1).token;
  const busyRes = await sendPacket(activeToken);
  assert.equal(busyRes.status, 503);
  assert.equal(busyRes.body.code, 'unavailable');
  assert.equal(busyRes.retryAfter, '3');

  nextOutcome = 'rate_limited';
  const limitedRes = await sendPacket(activeToken);
  assert.equal(limitedRes.status, 429);
  assert.equal(limitedRes.body.code, 'rate_limited');
  assert.ok(Number(limitedRes.retryAfter) >= 1);
});

test('viewer receives every rolling window and the speed board in one download and retains it on failure', async t => {
  const { call, advance, clock } = await fixture(t);
  const requests = [];
  let offline = false;
  const viewer = createWindowViews({ origin: ORIGIN, now: clock, request: async route => {
    requests.push(route);
    if (offline) return { code: 'unavailable' };
    return (await call(route)).json();
  } });
  const signal = new AbortController().signal;
  const first = await viewer.fetch(24, false, signal);
  assert.deepEqual(Object.keys(first.boards).map(Number), [0, 24, 168, 720]);
  assert.equal((await viewer.fetch(168, false, signal)).cutoffAt, first.cutoffAt);
  assert.equal((await viewer.fetch(720, false, signal)).cutoffAt, first.cutoffAt);
  advance(TOKENS_DEFAULT_INTERVALS.readMs - 1);
  assert.equal((await viewer.fetch(24, false, signal)).cutoffAt, first.cutoffAt);
  assert.equal(requests.length, 1);
  advance(1);
  offline = true;
  assert.equal((await viewer.fetch(24, false, signal)).code, 'unavailable');
  assert.deepEqual((await viewer.load(24, signal)).boards, first.boards);
  offline = false;
  const second = await viewer.fetch(24, false, signal);
  assert.equal(second.cutoffAt, first.cutoffAt);
  assert.ok(second.updatedAt > first.updatedAt);
  assert.deepEqual(requests, Array(3).fill('/api/tokens-manager/snapshot'));
});

test('calendar viewer requests its own snapshot and keeps the two modes in separate caches', async t => {
  const { call, clock } = await fixture(t);
  const panels = openLocalUsageDb(':memory:');
  t.after(() => panels.close());
  const options = { panels, origin: ORIGIN, now: clock, request: async route => (await call(route)).json() };
  const signal = new AbortController().signal;
  const hourly = await createWindowViews(options).fetch(24, false, signal);
  const dateOptions = { ...options, mode: 'calendar' };
  const calendar = await createWindowViews(dateOptions).fetch(24, false, signal);
  assert.equal(hourly.boards[24].windowStart, clock() - 24 * HOUR_MS);
  assert.equal(hourly.boards[0].windowStart, clock() - 24 * HOUR_MS);
  assert.equal(calendar.boards[24].windowStart, START);
  assert.equal(calendar.boards[0].windowStart, START);
  assert.equal(calendar.boards[720].windowStart, START - 29 * 24 * HOUR_MS);
  const { notesEnabled: hourlyNotes, ...hourlyWithoutNotes } = hourly;
  const { notesEnabled: calendarNotes, ...calendarWithoutNotes } = calendar;
  assert.equal(hourlyNotes, true);
  assert.equal(calendarNotes, true);
  assert.deepEqual(await createWindowViews(options).load(24, signal), hourlyWithoutNotes);
  assert.deepEqual(await createWindowViews(dateOptions).load(24, signal), calendarWithoutNotes);
  assert.deepEqual(await createWindowViews({ ...dateOptions, request: async () => (await call('/api/tokens-manager/snapshot')).json() })
    .fetch(24, true, signal), { code: 'server_update_required' });
});

test('the 7-day and 30-day curves survive an offline restart', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tps-ranking-cache-'));
  const filename = path.join(directory, 'cache.sqlite');
  let localDb = openLocalUsageDb(filename);
  let stop;
  t.after(async () => {
    await stop?.();
    localDb?.close();
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(tmpdir()));
    assert.ok(path.basename(directory).startsWith('tps-ranking-cache-'));
    await rm(directory, { force: true, recursive: true });
  });
  const at = START + HOUR_MS;
  const ranking = createTokensRankings().publish([{
    account: { id: 1, username: 'alice' }, receivedAt: at, pluginVersion: '1.7.2',
    packet: { deviceGuid: randomUUID(), publishedAt: at, hours: [[START, 800]], samples: [] }
  }], at, TOKENS_DEFAULT_INTERVALS);
  const snapshot = leaderboardSnapshotForMode(ranking, 'calendar');
  let handle;
  const launch = fetcher => startLeaderboard({
    storage: { get: async key => key === 'leaderboard:ranking-enabled' ? true : undefined, set: async () => {} },
    panels: { handle(_, callback) { handle = callback; return { dispose() {} }; } }
  }, { endpoint: ORIGIN, now: () => new Date(at), manager: managerClient(), localDb, fetcher });

  stop = launch(async () => Response.json(snapshot));
  const online = await handle({ action: 'window-state', days: 7, mode: 'calendar' });
  assert.equal(online.boards[168].rows[0].pluginVersion, '1.7.2');
  const stored = localDb.readPanel('leaderboard', 'calendar/' + ORIGIN + '/tokens-manager/guest');
  assert.doesNotMatch(JSON.stringify(stored.value), /pluginVersion|1\.7\.2/);
  await stop();
  stop = undefined;
  localDb.close();
  localDb = undefined;
  localDb = openLocalUsageDb(filename);
  let downloads = 0;
  stop = launch(async () => { downloads++; throw new Error('Offline'); });
  for (const days of [7, 30]) {
    const { ranking: cached } = await handle({ action: 'window-cache', days, mode: 'calendar' });
    const hours = days * 24;
    assert.equal(cached.boards[hours].rows[0].daily.length, days);
    assert.equal(cached.boards[hours].rows[0].pluginVersion, undefined);
    assert.deepEqual(cached.boards[hours].rows[0].daily, online.boards[hours].rows[0].daily);
  }
  assert.equal(downloads, 0);
});

test('viewer replaces invalid recent samples with zero in downloaded and cached rankings', async t => {
  const at = START + HOUR_MS;
  const snapshot = createTokensRankings().publish([], at, TOKENS_DEFAULT_INTERVALS);
  const row = { tokens: 5000, complete: true, submittedAt: at, lastUploadAt: at };
  snapshot.boards[24].rows = [
    { ...row, rank: 1, username: 'alice', recent: { topModel: 'model', points: [
      { submittedAt: at - 1000, deltaTokens: -5, avgTps: 12 },
      { submittedAt: at - 3000, deltaTokens: 200, avgTps: 30 },
      { submittedAt: at - 2000, deltaTokens: 50 },
      { submittedAt: at - 4000, avgTps: -5 },
      { deltaTokens: 200, avgTps: 30 }
    ] } },
    { ...row, rank: 2, username: 'bob' }
  ];
  const panels = openLocalUsageDb(':memory:');
  t.after(() => panels.close());
  panels.publishPanel('leaderboard', ORIGIN, { ...snapshot, origin: ORIGIN, updatedAt: at }, at);
  const launch = () => createWindowViews({ panels, origin: ORIGIN, now: () => at,
    request: async () => snapshot });
  const signal = new AbortController().signal;
  const downloaded = await launch().fetch(24, true, signal);
  const cached = await launch().load(24, signal);
  const expected = [
    { ...row, rank: 1, username: 'alice', recent: { topModel: 'model', topCli: null, points: [
      { submittedAt: at - 4000, deltaTokens: 0, avgTps: 0 },
      { submittedAt: at - 3000, deltaTokens: 200, avgTps: 30 },
      { submittedAt: at - 2000, deltaTokens: 50, avgTps: 0 },
      { submittedAt: at - 1000, deltaTokens: 0, avgTps: 12 }
    ] } },
    { ...row, rank: 2, username: 'bob', recent: { topModel: null, topCli: null, points: [] } }
  ];
  assert.deepEqual(downloaded.rows, expected);
  assert.deepEqual(cached.rows, expected);
});

test('the ranking switch defaults to off, makes no idle network calls, and stays independent from login', async t => {
  const api = await fixture(t, [], { releaseVersion: '1.7.0' });
  const manager = managerClient();
  const storage = new Map(), secrets = new Map(), handlers = new Map();
  const calls = [];
  const versions = [];
  let nextRead;
  const orca = {
    storage: { get: async key => storage.get(key), set: async (key, value) => storage.set(key, value) },
    host: { has: () => true, call: async (method, { key, value }) => {
      if (method === 'secrets.get') return { value: secrets.get(key) };
      if (method === 'secrets.set') secrets.set(key, value);
    } },
    grantedCapabilities: ['secrets:own'],
    panels: { handle(name, handler) { handlers.set(name, handler); return { dispose() { handlers.delete(name); } }; } }
  };
  const launch = () => startLeaderboard(orca, {
    endpoint: api.endpoint, now: () => new Date(api.clock()), manager,
    releaseVersion: '1.6.9', onServiceVersion: v => versions.push(v),
    fetcher(url, options) {
      calls.push(url.pathname);
      if (url.pathname === '/api/tokens-manager/snapshot') {
        if (nextRead) {
          const { started, reply } = nextRead;
          nextRead = undefined;
          started.resolve(options.signal);
          return reply.promise;
        }
      }
      return fetch(url, options);
    }
  });
  let stop = launch();
  t.after(() => stop());
  const run = (action, fields = {}) => handlers.get('tps.leaderboard')({ action, ...fields });
  const setEnabled = enabled => run('ranking-preference', { enabled });
  const rankingReads = () => calls.filter(p => p === '/api/tokens-manager/snapshot');

  // Default state: switch is off, signed out -> zero network calls (not even /healthz).
  assert.deepEqual(await run('ranking-preference'), { enabled: false });
  assert.deepEqual(await run('window-state'), {});
  assert.deepEqual(await run('window-cache'), {});
  await delay(30);
  assert.deepEqual(calls, []);

  assert.deepEqual(await setEnabled(true), { enabled: true, saved: true });
  const guest = await run('window-state');
  assert.deepEqual(guest.boards[24].rows, []);

  await setEnabled(false);
  const login = await run('login');
  assert.match(login.loginCode, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/);
  await api.authorizePlugin(login.loginUrl, 'alice', login.loginCode);
  const signedIn = await run('poll');
  assert.equal(signedIn.code, 'signed_in');
  assert.equal((await run('sync')).code, 'sync_queued');
  // Signed in with switch off still blocks public leaderboard reads.
  assert.deepEqual(await run('window-state'), {});
  assert.equal(rankingReads().length, 1);

  await setEnabled(true);
  const blocked = { started: Promise.withResolvers(), reply: Promise.withResolvers() };
  nextRead = blocked;
  const old = run('window-state', { days: 7 });
  const signal = await blocked.started.promise;
  const queued = run('window-state', { days: 30 });
  assert.deepEqual(await setEnabled(false), { enabled: false, saved: true });
  assert.equal(signal.aborted, true);
  assert.deepEqual(await run('window-cache'), {});
  await setEnabled(true);
  const fresh = run('window-state', { days: 7, force: true });
  blocked.reply.resolve(await api.call('/api/tokens-manager/snapshot'));
  assert.deepEqual(await old, {});
  assert.deepEqual(await queued, {});
  assert.deepEqual((await fresh).boards[168].rows, []);
  assert.equal(rankingReads().length, 3);

  await setEnabled(false);
  stop();
  stop = launch();
  assert.deepEqual(await run('ranking-preference'), { enabled: false });
  assert.equal((await run('session')).signedIn, true);
  assert.equal(versions.at(-1) ?? '1.7.0', '1.7.0');
  assert.deepEqual(await run('window-state'), {});
  assert.equal(rankingReads().length, 3);
});

test('avatar downloads are bounded and reject non-image or oversized replies', async () => {
  const release = Promise.withResolvers();
  const calls = [];
  let now = START;
  const cache = createAvatarCache({ now: () => now, async fetcher(url, options) {
    assert.equal(options.credentials, 'omit');
    if (url.hostname === 'github.com') {
      assert.equal(options.redirect, 'manual');
      const id = Number(/^\/player(\d+)\.png$/.exec(url.pathname)?.[1]);
      calls.push(id);
      await release.promise;
      return Response.redirect(`https://avatars.githubusercontent.com/u/${id}`, 302);
    }
    assert.equal(url.hostname, 'avatars.githubusercontent.com');
    assert.equal(options.redirect, 'error');
    const id = Number(url.pathname.split('/').at(-1));
    if (id === 4) return new Response('<svg/>', { headers: { 'content-type': 'image/svg+xml' } });
    if (id === 5) return new Response(new Uint8Array(32 * 1024 + 1), { headers: { 'content-type': 'image/png' } });
    return new Response('avatar', { headers: { 'content-type': 'image/png' } });
  } });
  const requests = [1, 1, 2, 3, 4, 5].map(id => cache.get('player' + id));
  assert.deepEqual(calls, [1, 2, 3]);
  assert.equal(await cache.get('1/../2'), null);
  release.resolve();
  const image = 'data:image/png;base64,YXZhdGFy';
  assert.deepEqual(await Promise.all(requests), [image, image, image, image, null, null]);
  assert.deepEqual(calls, [1, 2, 3, 4, 5]);
  assert.equal(await cache.get('player4'), null);
  assert.deepEqual(calls, [1, 2, 3, 4, 5]);
  now += 9_999;
  assert.equal(await cache.get('player4'), null);
  assert.deepEqual(calls, [1, 2, 3, 4, 5], 'a failed avatar waits one sync interval');
  now += 1;
  assert.equal(await cache.get('player4'), null);
  assert.equal(await cache.get('player1'), image);
  assert.deepEqual(calls, [1, 2, 3, 4, 5, 4], 'a failed avatar is retried after one sync interval');
});

test('avatar lookup by GitHub login accepts only the expected image redirect', async () => {
  const calls = [], signals = [];
  const cache = createAvatarCache({ async fetcher(url, options) {
    calls.push([url.href, options.redirect]);
    signals.push(options.signal);
    if (url.pathname === '/alice.png') return Response.redirect('https://avatars.githubusercontent.com/u/1?s=64', 302);
    if (url.pathname === '/bob.png') return Response.redirect('https://example.test/u/2', 302);
    return new Response('avatar', { headers: { 'content-type': 'image/png' } });
  } });
  const image = 'data:image/png;base64,YXZhdGFy';
  assert.equal(await cache.get('Alice'), image);
  assert.equal(await cache.get('alice'), image);
  assert.equal(signals[0], signals[1], 'avatar lookup and download share one deadline');
  assert.equal(await cache.get('bob'), null);
  assert.equal(await cache.get('alice/..'), null);
  assert.deepEqual(calls, [
    ['https://github.com/alice.png?size=64', 'manual'],
    ['https://avatars.githubusercontent.com/u/1?s=64', 'error'],
    ['https://github.com/bob.png?size=64', 'manual']
  ]);
});

test('manager transfer changes publish the upload state immediately', async t => {
  const api = await fixture(t);
  let handle, uploadListener, uploadStatus;
  const sessions = [];
  const stop = startLeaderboard({
    storage: { get: async () => undefined, set: async () => {} },
    panels: {
      handle: (_, callback) => { handle = callback; return { dispose() {} }; },
      post(name, state) { if (name === 'tps.leaderboard.session') sessions.push(state); }
    }
  }, {
    endpoint: api.endpoint,
    now: () => new Date(api.clock()),
    manager: {
      ...managerClient(),
      uploadStatus: () => uploadStatus,
      onUploadState(listener) {
        uploadListener = listener;
        return () => { uploadListener = undefined; };
      }
    }
  });
  t.after(stop);
  const login = await handle({ action: 'login' });
  await api.authorizePlugin(login.loginUrl, 'alice');
  assert.equal((await handle({ action: 'poll' })).code, 'signed_in');

  uploadStatus = { pending: true };
  uploadListener();
  assert.equal(sessions.at(-1).uploading, true);
  uploadStatus = { pending: false, code: 'unavailable', at: api.clock() };
  uploadListener();
  assert.equal(sessions.at(-1).uploading, false);
  assert.equal(sessions.at(-1).lastUpload.code, 'unavailable');
  await stop();
  assert.equal(uploadListener, undefined);
});

test('a non-JSON 401 clears the saved session and stops account retries', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const token = 't'.repeat(43);
  let handler;
  let clock = START;
  let checks = 0;
  let deleted = false;
  const stop = startLeaderboard({
    storage: { get: async () => undefined, set: async () => {} },
    grantedCapabilities: ['secrets:own'],
    host: { has: () => true, call: async method => {
      if (method === 'secrets.get') return { value: JSON.stringify({ origin: ORIGIN, token }) };
      if (method === 'secrets.delete') deleted = true;
    } },
    panels: { handle(_, fn) { handler = fn; return { dispose() {} }; } }
  }, {
    endpoint: ORIGIN, now: () => new Date(clock), manager: managerClient(),
    async fetcher(url) {
      assert.equal(url.pathname, '/api/tokens-manager/account');
      checks++;
      return new Response('<html>Unauthorized</html>', { status: 401 });
    }
  });
  t.after(stop);
  await delay(0);
  const session = await handler({ action: 'session' });
  assert.equal(session.signedIn, false);
  assert.equal(session.sessionProblem, 'session_expired');
  assert.equal(deleted, true);
  clock += 6000;
  t.mock.timers.tick(1000);
  await delay(0);
  assert.equal(checks, 1);
});

test('manager resumes a lifted ban and reports an expired session to the panel', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const token = 'm'.repeat(43);
  let clock = START, banned = true, expired = false, handler, statusListener, status, checks = 0;
  const credentials = [];
  const stop = startLeaderboard({
    storage: { get: async () => undefined, set: async () => {} },
    grantedCapabilities: ['secrets:own'],
    host: { has: () => true, call: async () => ({ value: JSON.stringify({ origin: ORIGIN, token }) }) },
    panels: { handle(_, fn) { handler = fn; return { dispose() {} }; } }
  }, {
    endpoint: ORIGIN, now: () => new Date(clock),
    manager: { ...managerClient(), setCredential: value => credentials.push(value), uploadStatus: () => status,
      onUploadState(listener) { statusListener = listener; } },
    async fetcher(url) {
      assert.equal(url.pathname, '/api/tokens-manager/account');
      checks++;
      return expired ? Response.json({ code: 'login_required' }, { status: 401 })
        : Response.json({ accountId: 13, username: 'alice', banned });
    }
  });
  t.after(stop);
  const settle = () => delay(0);
  await settle();
  assert.equal((await handler({ action: 'session' })).board.banned, true);
  assert.deepEqual(credentials, []);
  clock += 59_000;
  t.mock.timers.tick(1000);
  await settle();
  assert.equal(checks, 1);
  banned = false;
  clock += 1000;
  t.mock.timers.tick(1000);
  await settle();
  assert.deepEqual(credentials, [{ token, accountId: 13 }]);
  assert.equal((await handler({ action: 'session' })).board.banned, false);
  expired = true;
  status = { code: 'login_required', at: clock };
  statusListener();
  await settle();
  const next = await handler({ action: 'session' });
  assert.equal(next.signedIn, false);
  assert.equal(next.sessionProblem, 'session_expired');
  assert.deepEqual(credentials.at(-1), { token: null, accountId: 13 });
});

test('login retries a lost authorization response and logout does not wait for the network', { timeout: 8000 }, async t => {
  const api = await fixture(t);
  let handle, verifier, receivedToken, releaseRanking, releaseLogout, rankingStarted, ackReceived;
  let rankCalls = 0, dropped = false;
  const heldRanking = new Promise(resolve => { releaseRanking = resolve; });
  const heldLogout = new Promise(resolve => { releaseLogout = resolve; });
  const started = new Promise(resolve => { rankingStarted = resolve; });
  const acknowledged = new Promise(resolve => { ackReceived = resolve; });
  const stop = startLeaderboard({
    storage: { get: async key => key === 'leaderboard:ranking-enabled' ? true : undefined, set: async () => {} },
    panels: { handle: (_, callback) => { handle = callback; return { dispose() {} }; } }
  }, {
    endpoint: api.endpoint, now: () => new Date(api.clock()), manager: managerClient(),
    async fetcher(url, options) {
      if (url.pathname === '/api/tokens-manager/snapshot') {
        rankCalls++;
        const board = await fetch(url, options);
        rankingStarted();
        await heldRanking;
        return board;
      }
      if (url.pathname === '/api/auth/logout') await heldLogout;
      const result = await fetch(url, options);
      if (url.pathname === '/api/auth/plugin/poll') {
        const input = JSON.parse(options.body);
        if (input.received) ackReceived();
        else if (result.ok && result.status === 200 && !dropped) {
          dropped = true;
          verifier = input.verifier;
          receivedToken = (await result.json()).token;
          throw new Error('The authorization response was lost');
        }
      }
      return result;
    }
  });
  t.after(() => { releaseRanking(); releaseLogout(); stop(); });
  const run = action => handle({ action });
  const firstLogin = await run('login');
  await api.authorizePlugin(firstLogin.loginUrl, 'alice');
  assert.equal((await run('poll')).code, 'unavailable');
  const signedIn = await run('poll');
  assert.equal(signedIn.code, 'signed_in');
  assert.equal(signedIn.signedIn, true);
  assert.equal(signedIn.board.username, 'alice');
  assert.equal(rankCalls, 0);
  await acknowledged;
  assert.equal((await api.get(receivedToken, '/api/tokens-manager/account')).status, 200);
  const ackedPoll = await api.call('/api/auth/plugin/poll', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ verifier })
  });
  assert.equal(ackedPoll.status, 410);

  const oldRanking = run('window-state');
  await started;
  const signedOut = await run('logout');
  assert.equal(signedOut.code, 'signed_out');
  assert.equal(signedOut.signedIn, false);
  assert.equal((await api.get(receivedToken, '/api/tokens-manager/account')).status, 200);
  releaseRanking();
  assert.equal((await oldRanking).boards, undefined);
  releaseLogout();
  for (let attempt = 0; attempt < 25 && (await api.get(receivedToken, '/api/tokens-manager/account')).status !== 401; attempt++) await delay(20);
  assert.equal((await api.get(receivedToken, '/api/tokens-manager/account')).status, 401);
  assert.notEqual((await run('login')).loginUrl, firstLogin.loginUrl);
  assert.equal(rankCalls, 1);
});

test('an offline logout survives a restart and revokes only the old session', { timeout: 8000 }, async t => {
  const api = await fixture(t);
  const oldToken = await api.login();
  const secretKey = secretKeyFor(api.endpoint);
  const storage = new Map(), secrets = new Map([[secretKey, JSON.stringify({ origin: new URL(api.endpoint).origin, token: oldToken })]]);
  let handle, offline = true, attempts = 0;
  const orca = {
    storage: { get: async key => storage.get(key), set: async (key, value) => storage.set(key, value) },
    host: { has: () => true, call: async (method, { key, value }) => {
      if (method === 'secrets.get') return { value: secrets.get(key) };
      if (method === 'secrets.set') return secrets.set(key, value);
      if (method === 'secrets.delete') return secrets.delete(key);
    } },
    grantedCapabilities: ['secrets:own'],
    panels: { handle: (_, callback) => { handle = callback; return { dispose() {} }; } }
  };
  const launch = () => startLeaderboard(orca, {
    endpoint: api.endpoint, now: () => new Date(api.clock()),
    manager: managerClient(),
    async fetcher(url, options) {
      if (url.pathname === '/api/auth/logout') {
        attempts++;
        if (offline) throw new Error('Offline');
        assert.equal(options.headers.Authorization, 'Bearer ' + oldToken);
      }
      return fetch(url, options);
    }
  });

  let stop = launch();
  t.after(() => stop());
  const run = action => handle({ action });
  assert.equal((await run('session')).signedIn, true);
  const signedOut = await run('logout');
  assert.equal(signedOut.signedIn, false);
  assert.equal(signedOut.logoutPending, true);
  assert.ok(!savedToken(secrets, secretKey));
  assert.ok([...secrets.values()].some(value => value.includes(oldToken)), 'pending token is kept in encrypted storage');
  assert.ok(!JSON.stringify([...storage]).includes(oldToken), 'plain storage never holds the token');
  stop();

  stop = launch();
  const restored = await run('session');
  assert.equal(restored.signedIn, false);
  assert.equal(restored.logoutPending, true);
  assert.equal((await api.get(oldToken, '/api/tokens-manager/account')).status, 200);

  await api.authorizePlugin((await run('login')).loginUrl, 'bob');
  assert.equal((await run('poll')).board.username, 'bob');
  const newToken = savedToken(secrets, secretKey);
  assert.ok(newToken && newToken !== oldToken);
  offline = false;
  api.advance(16_000);
  for (let tries = 0; tries < 60 && (await run('session')).logoutPending; tries++) await delay(30);
  assert.ok(attempts >= 2);
  assert.equal((await run('session')).logoutPending, false);
  assert.equal((await api.get(oldToken, '/api/tokens-manager/account')).status, 401);
  assert.equal((await api.get(newToken, '/api/tokens-manager/account')).status, 200);
  assert.equal(savedToken(secrets, secretKey), newToken);
  assert.ok(!secrets.get(secretKey).includes(oldToken));
});

test('secrets are isolated per server origin and legacy plain-string tokens only apply to production', async t => {
  const prodToken = 'p'.repeat(43);
  const secrets = new Map([[SESSION_SECRET, prodToken]]);
  const sentAuth = [];
  const makeOrca = () => {
    let handler;
    return {
      orca: {
        storage: { get: async () => undefined, set: async () => {} },
        grantedCapabilities: ['secrets:own'],
        host: {
          has: () => true,
          call: async (method, { key, value }) => {
            if (method === 'secrets.get') return { value: secrets.get(key) };
            if (method === 'secrets.set') secrets.set(key, value);
            if (method === 'secrets.delete') secrets.delete(key);
          }
        },
        panels: { handle(_, fn) { handler = fn; return { dispose() {} }; } }
      },
      run: action => handler({ action })
    };
  };

  // Non-production endpoint must NOT adopt the legacy plain-string production token.
  const testHost = makeOrca();
  const stopTest = startLeaderboard(testHost.orca, {
    endpoint: 'https://test.itps8.com', now: () => new Date(START), manager: managerClient(),
    async fetcher(url, options) {
      if (options?.headers?.Authorization) sentAuth.push([url.origin, options.headers.Authorization]);
      return Response.json({ accountId: 1, username: 'alice', banned: false });
    }
  });
  t.after(stopTest);
  assert.equal((await testHost.run('session')).signedIn, false);
  assert.deepEqual(sentAuth, []);
  await stopTest();

  // Production endpoint DOES adopt the legacy plain-string token and keeps it untouched when test server signs in/out.
  const prodHost = makeOrca();
  const stopProd = startLeaderboard(prodHost.orca, {
    endpoint: 'https://itps8.com', now: () => new Date(START), manager: managerClient(),
    async fetcher() { return Response.json({ accountId: 1, username: 'alice', banned: false }); }
  });
  t.after(stopProd);
  assert.equal((await prodHost.run('session')).signedIn, true);
  await stopProd();
});

test('canceling an in-flight login poll or failing secret storage revokes the issued session', async t => {
  const api = await fixture(t);
  let handle, releasePoll, pollStarted, deliveredToken, failSave = false, sawAck = false;
  const pollWait = new Promise(resolve => { pollStarted = resolve; });
  const pollGate = new Promise(resolve => { releasePoll = resolve; });
  const stop = startLeaderboard({
    storage: { get: async () => undefined, set: async () => {} },
    grantedCapabilities: ['secrets:own'],
    host: {
      has: () => true,
      call: async method => {
        if (method === 'secrets.set' && failSave) throw new Error('keychain locked');
        return {};
      }
    },
    panels: { handle(_, fn) { handle = fn; return { dispose() {} }; } }
  }, {
    endpoint: api.endpoint, now: () => new Date(api.clock()), manager: managerClient(),
    async fetcher(url, options) {
      if (url.pathname === '/api/auth/plugin/poll') {
        const body = JSON.parse(options.body);
        if (body.received) sawAck = true;
        else if (pollStarted) {
          const trigger = pollStarted;
          pollStarted = null;
          trigger();
          await pollGate;
        }
      }
      const res = await fetch(url, options);
      if (url.pathname === '/api/auth/plugin/poll' && res.status === 200) {
        const clone = res.clone();
        const data = await clone.json();
        if (data.token) deliveredToken = data.token;
      }
      return res;
    }
  });
  t.after(() => { releasePoll(); stop(); });

  // Case 1: cancel while poll is in flight -> server-issued token is revoked.
  const first = await handle({ action: 'login' });
  await api.authorizePlugin(first.loginUrl, 'alice', first.loginCode);
  const inFlight = handle({ action: 'poll' });
  await pollWait;
  await handle({ action: 'cancel', loginUrl: first.loginUrl });
  releasePoll();
  assert.equal((await inFlight).code, 'login_expired');
  assert.ok(deliveredToken);
  for (let i = 0; i < 30 && (await api.get(deliveredToken)).status !== 401; i++) await delay(20);
  assert.equal((await api.get(deliveredToken)).status, 401, 'canceled in-flight login token must be revoked');

  // Case 2: secret storage failure during login -> returns storage_failed, does not ack, and revokes token.
  deliveredToken = undefined;
  sawAck = false;
  failSave = true;
  const second = await handle({ action: 'login' });
  await api.authorizePlugin(second.loginUrl, 'bob', second.loginCode);
  const failed = await handle({ action: 'poll' });
  assert.equal(failed.code, 'storage_failed');
  assert.equal(failed.signedIn, false);
  assert.equal(sawAck, false, 'must not acknowledge receipt when saving credentials failed');
  assert.ok(deliveredToken);
  for (let i = 0; i < 30 && (await api.get(deliveredToken)).status !== 401; i++) await delay(20);
  assert.equal((await api.get(deliveredToken)).status, 401, 'unsaved login token must be revoked');
});

test('leaderboard note validation counts grapheme clusters, strips invisible controls, and caps length', () => {
  const family = '👨‍👩‍👧‍👦';
  const cleaned = parseLeaderboardNote(`  \tHello\n${family}\u202e\u200b world!  `);
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.note, `Hello ${family} world!`);
  assert.equal(cleaned.length, 14);
  assert.equal(validLeaderboardNote(cleaned.note), true);
  assert.equal(validLeaderboardNote(''), false);
  assert.equal(parseLeaderboardNote('   \u200d\ufe0f  ').note, '');

  const exact = '🚀'.repeat(MAX_LEADERBOARD_NOTE_LENGTH);
  assert.equal(parseLeaderboardNote(exact).ok, true);
  assert.equal(parseLeaderboardNote(exact + '🔥').reason, 'too_long');
  assert.equal(parseLeaderboardNote('👨‍👩‍👧‍👦'.repeat(12)).reason, 'too_long');
  const zalgo = 'a\u0301\u0302\u0303\u0304\u0305';
  const stripped = parseLeaderboardNote(zalgo);
  assert.equal(stripped.ok, true);
  assert.equal(stripped.note, 'a\u0301\u0302');
});

test('each account keeps only its latest note and edits preserve eviction order across restarts', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'tps-note-order-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filename = path.join(dir, 'notes.json');
  const notes = openNotesStore(filename, { maxNotes: 2 });
  await notes.setNote(1, 'first');
  await notes.setNote(2, 'second');
  for (let i = 0; i < 4; i++) {
    const result = await notes.setNote(1, 'edit ' + i, { color: 'blue' });
    assert.equal(result.evictedAccountId, undefined);
    assert.equal(notes.snapshotMap().size, 2);
  }
  await notes.close();
  const restored = openNotesStore(filename, { maxNotes: 2 });
  assert.equal((await restored.setNote(3, 'third')).evictedAccountId, 2);
  assert.equal(restored.get(2), '');
  assert.deepEqual(restored.getEntry(1), { note: 'edit 3', noteColor: 'blue' });
  assert.equal(restored.snapshotMap().size, 2);
  await restored.close();
});

test('only ranked accounts display their latest note, and eviction removes it from every board', async t => {
  const api = await fixture(t, ['alice', 'bob'], { maxNotes: 1 });
  const alice = await api.login(), bob = await api.login();
  const post = async (token, note) => {
    const response = await api.call('/api/tokens-manager/note', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ note, noteColor: 'purple' })
    });
    assert.equal(response.status, 200);
  };
  const rank = (id, username) => ({
    account: { id, username }, sequence: id, receivedAt: api.clock(),
    packet: {
      deviceGuid: randomUUID(), accountId: id, publishedAt: api.clock(), timeZone: 'Asia/Shanghai',
      hours: [[START, 1200]], daily: [[TODAY, 1200]],
      samples: [[String(id).repeat(24), api.clock() - 60_000, 1200, 88.5, 'model', 'cli']]
    }
  });
  const publish = (...entries) => api.rankings.publish(entries, api.clock(), TOKENS_DEFAULT_INTERVALS);
  await post(alice, 'original');
  await post(alice, 'latest');
  assert.deepEqual(publish().boards[24].rows, []);
  assert.equal(publish(rank(1, 'alice')).boards[24].rows[0].note, 'latest');
  await post(bob, 'waiting');
  assert.equal((await (await api.get(alice)).json()).note, '');
  const snapshot = publish();
  for (const boards of [snapshot.boards, snapshot.calendar.boards]) {
    for (const board of Object.values(boards)) {
      assert.deepEqual(board.rows.map(row => row.username), ['alice']);
      assert.equal(board.rows[0].note, undefined);
      assert.equal(board.rows[0].noteColor, undefined);
    }
  }
  const bobRow = publish(rank(2, 'bob')).boards[24].rows.find(row => row.username === 'bob');
  assert.equal(bobRow.note, 'waiting');
  assert.equal(bobRow.noteColor, 'purple');
});

test('late note replies cannot update another account after signing out and back in', async t => {
  let handle;
  const started = Promise.withResolvers(), reply = Promise.withResolvers();
  const stop = startLeaderboard({
    grantedCapabilities: ['secrets:own'],
    host: { has: () => true, call: async method => method === 'secrets.get'
      ? { value: JSON.stringify({ origin: ORIGIN, token: 'a'.repeat(43) }) } : {} },
    storage: { get: async () => undefined, set: async () => {} },
    panels: { handle: (_, callback) => { handle = callback; return { dispose() {} }; } }
  }, {
    endpoint: ORIGIN, manager: managerClient(),
    async fetcher(url, options) {
      if (url.pathname.endsWith('/account')) {
        const alice = options.headers.Authorization === 'Bearer ' + 'a'.repeat(43);
        return Response.json({ accountId: alice ? 1 : 2, username: alice ? 'alice' : 'bob',
          notesEnabled: true, note: alice ? 'first' : 'second' });
      }
      if (url.pathname.endsWith('/note')) {
        started.resolve();
        return reply.promise;
      }
      if (url.pathname.endsWith('/poll')) return Response.json({ username: 'bob', token: 'b'.repeat(43) });
      return Response.json({ ok: true });
    }
  });
  t.after(stop);
  async function waitForNote(note) {
    for (let i = 0; i < 80; i++) {
      if ((await handle({ action: 'session' })).board.note === note) return;
      await delay(30);
    }
    assert.fail('account note was not loaded');
  }
  await waitForNote('first');
  const pending = handle({ action: 'note', note: 'late' });
  await started.promise;
  await handle({ action: 'logout' });
  await handle({ action: 'login' });
  assert.equal((await handle({ action: 'poll' })).code, 'signed_in');
  await waitForNote('second');
  reply.resolve(Response.json({ ok: true, notesEnabled: true, note: 'late', noteColor: 'blue' }));
  assert.notEqual((await pending).code, 'note_saved');
  const { board } = await handle({ action: 'session' });
  assert.equal(board.username, 'bob');
  assert.equal(board.note, 'second');
  assert.equal(board.noteColor, '');
});

test('notes persist in notes.json across server restarts, obey the admin toggle, clear on ban, and stay out of local cache', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tps-notes-e2e-'));
  t.after(() => rm(directory, { force: true, recursive: true }));

  const first = await fixture(t, ['alice', 'bob'], { workers: true, directory });
  const aliceToken = await first.login();
  const bobToken = await first.login();
  const { cookie } = await first.websiteLogin('admin');
  const route = '/api/tokens-manager';
  const aliceHeaders = { Authorization: 'Bearer ' + aliceToken, 'Content-Type': 'application/json' };
  const bobHeaders = { Authorization: 'Bearer ' + bobToken, 'Content-Type': 'application/json' };

  const sampleTime = first.clock() - 60_000;
  const alicePacket = {
    accountId: 1, deviceGuid: randomUUID(), publishedAt: first.clock(), timeZone: 'Asia/Shanghai',
    hours: [[START, 1200]], daily: [[TODAY, 1200]],
    samples: [['a'.repeat(24), sampleTime, 1200, 88.5, 'claude-opus-4-6', 'claude']]
  };
  assert.equal((await first.call(route + '/packets', { method: 'POST', headers: aliceHeaders, body: JSON.stringify(alicePacket) })).status, 202);

  async function waitSnapshot(api, predicate, mode = 'hourly') {
    const query = mode === 'calendar' ? '?mode=calendar' : '';
    for (let i = 0; i < 40; i++) {
      const response = await api.call(route + '/snapshot' + query);
      if (response.ok) {
        const body = await response.json();
        if (predicate(body)) return body;
      }
      await delay(80);
    }
    assert.fail('timed out waiting for expected leaderboard snapshot');
  }
  await waitSnapshot(first, body => body.boards[24].rows.length === 1);

  // Alice posts a note with emoji and a 3-color hex gradient; Bob (unranked) posts a plain note.
  const noteRes = await first.call(route + '/note', {
    method: 'POST', headers: aliceHeaders, body: JSON.stringify({ note: '🚀 冲榜中\n🔥', noteColor: '#F472B6,#38BDF8,#FDE047' })
  });
  assert.equal(noteRes.status, 200);
  assert.deepEqual(await noteRes.json(), { ok: true, note: '🚀 冲榜中 🔥', noteColor: '#f472b6,#38bdf8,#fde047', notesEnabled: true });

  const badColor = await first.call(route + '/note', {
    method: 'POST', headers: bobHeaders, body: JSON.stringify({ note: 'hi', noteColor: '#ffffff;color:red' })
  });
  assert.equal(badColor.status, 400);
  assert.equal((await badColor.json()).code, 'invalid');

  const bobRes = await first.call(route + '/note', {
    method: 'POST', headers: bobHeaders, body: JSON.stringify({ note: '☕ 等待上榜' })
  });
  assert.equal(bobRes.status, 200);

  // Too-long note is rejected cleanly.
  const tooLong = await first.call(route + '/note', {
    method: 'POST', headers: aliceHeaders, body: JSON.stringify({ note: 'x'.repeat(MAX_LEADERBOARD_NOTE_LENGTH + 1) })
  });
  assert.equal(tooLong.status, 400);
  assert.equal((await tooLong.json()).code, 'note_too_long');

  // Snapshot carries note + noteColor on usage and speed boards, and local SQLite cache strips both.
  const hourly = await waitSnapshot(first, body => body.boards[24].rows[0]?.note === '🚀 冲榜中 🔥');
  assert.equal(hourly.notesEnabled, true);
  assert.equal(hourly.boards[24].rows[0]?.noteColor, '#f472b6,#38bdf8,#fde047');
  assert.equal(hourly.boards[0].rows[0]?.note, '🚀 冲榜中 🔥');
  assert.equal(hourly.boards[0].rows[0]?.noteColor, '#f472b6,#38bdf8,#fde047');
  const calendar = await waitSnapshot(first, body => body.boards[24].rows[0]?.note === '🚀 冲榜中 🔥', 'calendar');
  assert.equal(calendar.notesEnabled, true);
  assert.equal(calendar.boards[24].rows[0]?.noteColor, '#f472b6,#38bdf8,#fde047');

  const panels = openLocalUsageDb(':memory:');
  t.after(() => panels.close());
  const viewOpts = { panels, origin: ORIGIN, now: first.clock, request: async p => (await first.call(p)).json() };
  const signal = new AbortController().signal;
  const fetched = await createWindowViews(viewOpts).fetch(24, true, signal);
  assert.equal(fetched.notesEnabled, true);
  assert.equal(fetched.boards[24].rows[0].note, '🚀 冲榜中 🔥');
  assert.equal(fetched.boards[24].rows[0].noteColor, '#f472b6,#38bdf8,#fde047');
  const cached = await createWindowViews(viewOpts).load(24, signal);
  assert.equal(cached.notesEnabled, undefined);
  assert.equal(cached.boards[24].rows[0].note, undefined);
  assert.equal(cached.boards[24].rows[0].noteColor, undefined);
  assert.equal(cached.boards[0].rows[0].note, undefined);
  assert.equal(cached.boards[0].rows[0].noteColor, undefined);

  // Verify notes are persisted in notes.json (object when colored, string when default) and NOT in leaderboard.bin.
  const notesFile = JSON.parse(await readFile(path.join(directory, 'notes.json'), 'utf8'));
  assert.equal(notesFile.enabled, true);
  assert.deepEqual(notesFile.notes['1'], { text: '🚀 冲榜中 🔥', color: '#f472b6,#38bdf8,#fde047' });
  assert.equal(notesFile.notes['2'], '☕ 等待上榜');
  const binRaw = await readFile(path.join(directory, 'leaderboard.bin'), 'utf8');
  assert.doesNotMatch(binRaw, /冲榜中/);

  // Per-account rate limit: 6 requests per minute (2 already used above by Alice: 1 valid + 1 too_long).
  for (let i = 0; i < 4; i++) {
    const r = await first.call(route + '/note', {
      method: 'POST', headers: aliceHeaders, body: JSON.stringify({ note: `🚀 冲榜中 ${i}`, noteColor: 'gold' })
    });
    assert.equal(r.status, 200);
  }
  const limited = await first.call(route + '/note', {
    method: 'POST', headers: aliceHeaders, body: JSON.stringify({ note: '🚀 冲榜中 9' })
  });
  assert.equal(limited.status, 429);
  await waitSnapshot(first, body => body.boards[24].rows[0]?.note === '🚀 冲榜中 3' && body.boards[24].rows[0]?.noteColor === 'gold');

  // Admin toggles notes OFF -> everyone stops receiving notes and POST /note returns 403.
  const disable = await first.form('/admin/notes-toggle', cookie, { enabled: '0' });
  assert.match(disable.headers.get('location'), /feedback=updated/);
  const disabledSnap = await waitSnapshot(first, body => body.notesEnabled === false && body.boards[24].rows[0]?.note === undefined);
  assert.equal(disabledSnap.boards[0].rows[0]?.note, undefined);
  assert.equal(disabledSnap.boards[0].rows[0]?.noteColor, undefined);
  assert.equal((await (await first.call('/healthz')).json()).notesEnabled, false);
  assert.equal((await (await first.call(route + '/config')).json()).notesEnabled, false);
  assert.deepEqual(await (await first.get(aliceToken)).json(), {
    accountId: 1, username: 'alice', banned: false, notesEnabled: false, note: '', noteColor: ''
  });
  const blocked = await first.call(route + '/note', {
    method: 'POST', headers: bobHeaders, body: JSON.stringify({ note: 'hello' })
  });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json()).code, 'notes_disabled');

  // Simulate server restart: persisted notes, colors, & disabled toggle survive cleanly.
  const restarted = await fixture(t, [], { workers: true, directory });
  assert.equal((await (await restarted.call('/healthz')).json()).notesEnabled, false);
  const reEnable = await restarted.form('/admin/notes-toggle', cookie, { enabled: '1' });
  assert.match(reEnable.headers.get('location'), /feedback=updated/);
  assert.deepEqual(await (await restarted.get(aliceToken)).json(), {
    accountId: 1, username: 'alice', banned: false, notesEnabled: true, note: '🚀 冲榜中 3', noteColor: 'gold'
  });
  assert.deepEqual(await (await restarted.get(bobToken)).json(), {
    accountId: 2, username: 'bob', banned: false, notesEnabled: true, note: '☕ 等待上榜', noteColor: ''
  });

  // Admin can clear a single user's note, and banning clears a user's note too.
  const removeBob = await restarted.form('/admin/note-remove', cookie, { account: 2 });
  assert.match(removeBob.headers.get('location'), /feedback=updated/);
  assert.equal((await (await restarted.get(bobToken)).json()).note, '');

  const banAlice = await restarted.form('/admin/ban', cookie, { account: 1, ban: 1, reason: 'spam' });
  assert.match(banAlice.headers.get('location'), /feedback=updated/);
  const afterBan = JSON.parse(await readFile(path.join(directory, 'notes.json'), 'utf8'));
  assert.equal(afterBan.notes['1'], undefined);
});

test('plugin leaderboard controller posts, clears, hides on server disable, and never writes notes to orca.storage', async t => {
  const api = await fixture(t, ['alice'], { workers: true });
  const token = await api.login();
  const { cookie } = await api.websiteLogin('admin');
  const storage = new Map();
  const secrets = new Map([[secretKeyFor(api.endpoint), JSON.stringify({ origin: new URL(api.endpoint).origin, token, pending: [] })]]);
  let handle;
  const stop = startLeaderboard({
    grantedCapabilities: ['secrets:own'],
    host: {
      has: () => true,
      call: async (method, payload) => {
        if (method === 'secrets.get') return { value: secrets.get(payload.key) };
        if (method === 'secrets.set') secrets.set(payload.key, payload.value);
        if (method === 'secrets.delete') secrets.delete(payload.key);
      }
    },
    storage: {
      get: async key => storage.get(key),
      set: async (key, value) => { storage.set(key, value); }
    },
    panels: {
      handle: (_method, fn) => { handle = fn; return { dispose() {} }; },
      post: () => {}
    }
  }, {
    endpoint: api.endpoint,
    localDb: null,
    manager: { setCredential() {}, uploadStatus: () => ({}), lastUploaded: () => null, onUploadState: () => () => {} },
    releaseVersion: '1.7.1'
  });
  t.after(() => stop());

  // Wait for bindManager to fetch account + notesEnabled state.
  let state;
  for (let i = 0; i < 30; i++) {
    state = await handle({ action: 'session' });
    if (state.notesEnabled === true) break;
    await delay(40);
  }
  assert.equal(state.notesEnabled, true);
  assert.equal(state.board.note, '');

  const saved = await handle({ action: 'note', note: '✨ Hello Orca!', noteColor: 'purple' });
  assert.equal(saved.code, 'note_saved');
  assert.equal(saved.board.note, '✨ Hello Orca!');
  assert.equal(saved.board.noteColor, 'purple');
  assert.doesNotMatch(JSON.stringify([...storage.entries()]), /Hello Orca/);

  const cleared = await handle({ action: 'note', note: '   ', noteColor: 'purple' });
  assert.equal(cleared.code, 'note_saved');
  assert.equal(cleared.board.note, '');
  assert.equal(cleared.board.noteColor, '');

  await api.form('/admin/notes-toggle', cookie, { enabled: '0' });
  const rejected = await handle({ action: 'note', note: 'blocked' });
  assert.equal(rejected.code, 'notes_disabled');
  assert.equal(rejected.notesEnabled, false);
  assert.equal(rejected.board.note, '');
});

