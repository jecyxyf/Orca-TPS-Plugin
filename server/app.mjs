import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { isIP, SocketAddress } from 'node:net';
import { adminLogin, adminPage, localTimes, pluginLoginConfirm, pluginLoginResult } from './admin-page.mjs';
import { openNotesStore } from './notes-store.mjs';
import {
  compareReleaseVersions, loginConfirmationCode, RELEASE_VERSION_HEADER, SPEED_SAMPLE_WINDOW_MS, TOKENS_LEADERBOARD,
  validReleaseVersion
} from '../src/leaderboard_stats.mjs';
import { leaderboardSnapshotForMode } from './tokens-manager-rankings.mjs';

const GITHUB = 'https://github.com';
const GITHUB_API = 'https://api.github.com';
const HOUR = 3_600_000;
const BROWSER_LOGIN_MS = 10 * 60 * 1000;
const PACKET_MINUTE_LIMIT = 1500;
const PACKET_BURST_LIMIT = 128;
const PACKET_BURST_MS = 3000;
const NOTE_MINUTE_LIMIT = 6;
const MAX_PACKET_BODY_BYTES = 2 * 1024 * 1024;
const DIAG_LOG_COOLDOWN_MS = 60_000;
const MAX_PENDING_LOGINS = 4096;
const MAX_PENDING_LOGINS_PER_IP = 20;
const MAX_FINISHED_CHALLENGES = 4096;
const BASE_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";
const PLUGIN_LOGIN_CSP = "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; form-action 'self' https://github.com; frame-ancestors 'none'; base-uri 'none'";
const releaseVersionHeader = RELEASE_VERSION_HEADER.toLowerCase();
const newToken = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
const challengeOf = value => createHash('sha256').update(value).digest('base64url');
const tokenPattern = /^[\w-]{43}$/;
const feedback = { updated: '已保存。', rejected: '操作未执行，请检查输入。', forbidden: '该 GitHub 账号没有管理权限。', failed: 'GitHub 登录未完成，请重新登录。' };

function normalizeIp(value) {
  if (typeof value !== 'string' || value.includes('%')) return null;
  const family = isIP(value);
  if (family === 4) return value;
  if (family !== 6) return null;
  const { address } = new SocketAddress({ address: value, family: 'ipv6' });
  return address.replace(/^::ffff:/, '');
}

function rateLimitIp(address) {
  if (typeof address !== 'string' || !address.includes(':')) return address;
  const [left, right] = address.split('::');
  const head = left ? left.split(':') : [];
  const rawTail = right !== undefined ? (right ? right.split(':') : []) : [];
  const expandPart = parts => parts.flatMap(part => part.includes('.') ? ['0', '0'] : [part]);
  const h = expandPart(head);
  const t = expandPart(rawTail);
  const expanded = right !== undefined
    ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t]
    : h;
  if (expanded.length !== 8) return address;
  return expanded.slice(0, 4).map(part => part.padStart(4, '0')).join(':') + '::/64';
}

function cookieValue(req, name) {
  return req.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith(name + '='))?.slice(name.length + 1);
}

function readBody(req, limit = 4096) {
  return new Promise((resolve, reject) => {
    let length = 0, exceeded = false;
    const parts = [];
    req.on('data', chunk => {
      if (exceeded) return;
      length += chunk.length;
      if (length <= limit) parts.push(chunk);
      else {
        exceeded = true;
        parts.length = 0;
        resolve(null);
      }
    });
    req.once('end', () => { if (!exceeded) resolve(Buffer.concat(parts).toString('utf8')); });
    req.once('error', error => { if (!exceeded) reject(error); });
  });
}

function parseJson(value) {
  if (value === null) return null;
  try { return JSON.parse(value); } catch { return null; }
}

function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type });
  res.end(type.startsWith('application/json') ? JSON.stringify(body) : body);
}

function redirect(res, location) {
  res.writeHead(303, { Location: location });
  res.end();
}

export function createLeaderboardServer({
  store, notesStore, baseUrl, clientId, clientSecret, adminEmail = '', maxTokens = Number.MAX_SAFE_INTEGER,
  fetcher = fetch, now = Date.now, log = () => {}, tokensJobs, trustedProxyIps = [],
  releaseVersion, readReleaseVersion = () => releaseVersion
}) {
  const notes = notesStore ?? openNotesStore(null);
  const base = new URL(baseUrl);
  const secure = base.protocol === 'https:';
  if (!secure && (base.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))) {
    throw new Error('Public leaderboard URLs must use HTTPS');
  }
  if (Boolean(clientId) !== Boolean(clientSecret)) throw new Error('Configure both GitHub application credentials');
  const githubConfigured = Boolean(clientId && clientSecret);
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new Error('LEADERBOARD_MAX_TOKENS must be a positive safe integer');
  const trustedProxies = new Set(['127.0.0.1', '::1']);
  for (const value of trustedProxyIps) {
    const address = normalizeIp(value);
    if (!address) throw new Error('LEADERBOARD_TRUSTED_PROXY_IPS must contain individual IP addresses');
    trustedProxies.add(address);
  }
  const callback = new URL('/auth/github/callback', base).href;
  const deviceLogins = new Map();
  const browserLogins = new Map();
  const finishedChallenges = new Map();
  const pendingByIp = new Map();
  const requests = new Map();
  const burstRequests = new Map();
  const diagLogAt = new Map();
  let minute, burstSlot;

  function logPacketEvent(account, reason, time, bytes = 0) {
    const key = `${account.id}:${reason}`;
    if (time - (diagLogAt.get(key) ?? -Infinity) < DIAG_LOG_COOLDOWN_MS) return;
    if (diagLogAt.size >= 1024) diagLogAt.clear();
    diagLogAt.set(key, time);
    log(`TPS packet http: user=${account.username} id=${account.id} bytes=${bytes} reason=${reason}`);
  }

  function addPending(map, key, entry, ipKey) {
    entry.ipKey = ipKey;
    map.set(key, entry);
    pendingByIp.set(ipKey, (pendingByIp.get(ipKey) ?? 0) + 1);
  }

  function removePending(map, key) {
    const entry = map.get(key);
    if (!entry) return false;
    map.delete(key);
    const remaining = (pendingByIp.get(entry.ipKey) ?? 1) - 1;
    if (remaining > 0) pendingByIp.set(entry.ipKey, remaining);
    else pendingByIp.delete(entry.ipKey);
    return true;
  }

  function finishBrowserLogin(challenge, expiresAt) {
    removePending(browserLogins, challenge);
    finishedChallenges.delete(challenge);
    finishedChallenges.set(challenge, expiresAt);
    while (finishedChallenges.size > MAX_FINISHED_CHALLENGES) {
      finishedChallenges.delete(finishedChallenges.keys().next().value);
    }
  }

  function allowRequest(key, limit, table = requests) {
    const count = table.get(key) ?? 0;
    if (count >= limit) return false;
    table.set(key, count + 1);
    return true;
  }

  function rateLimited(res, time, windowMs = 60_000) {
    res.setHeader('Retry-After', String(Math.max(1, Math.ceil((windowMs - time % windowMs) / 1000))));
    return send(res, 429, { code: 'rate_limited' });
  }

  const adminCookie = secure ? '__Host-orca_admin' : 'orca_admin';
  const stateCookie = secure ? '__Host-orca_state' : 'orca_state';
  const pluginStateCookie = secure ? '__Host-orca_plugin_state' : 'orca_plugin_state';
  const cookie = (name, value, seconds) =>
    `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${secure ? '; Secure' : ''}`;

  async function githubForm(path, fields) {
    const reply = await fetcher(GITHUB + path, {
      method: 'POST', body: new URLSearchParams(fields), redirect: 'error',
      headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(8000)
    });
    return reply.ok ? reply.json() : {};
  }

  async function githubGet(path, accessToken) {
    const reply = await fetcher(GITHUB_API + path, {
      headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + accessToken, 'User-Agent': 'orca-tps-leaderboard' },
      redirect: 'error', signal: AbortSignal.timeout(8000)
    });
    return reply.ok ? reply.json() : null;
  }

  async function identity(accessToken) {
    if (typeof accessToken !== 'string' || !accessToken || accessToken.length > 512) return null;
    const user = await githubGet('/user', accessToken);
    if (!Number.isSafeInteger(user?.id) || user.id <= 0 || !/^[\w-]{1,39}$/.test(user.login ?? '')) return null;
    return { id: user.id, login: user.login };
  }

  function issueSession(user, kind, time, duration) {
    const token = newToken();
    return store.issueSession(user, digest(token), kind, time + duration, time) ? token : null;
  }

  async function deviceStart(res, time, ipKey) {
    if (deviceLogins.size >= MAX_PENDING_LOGINS || (pendingByIp.get(ipKey) ?? 0) >= MAX_PENDING_LOGINS_PER_IP) {
      return rateLimited(res, time);
    }
    const result = await githubForm('/login/device/code', { client_id: clientId });
    if (!/^[A-Z\d-]{6,16}$/.test(result.user_code ?? '') || typeof result.device_code !== 'string' || result.device_code.length > 256 ||
      !Number.isInteger(result.expires_in) || result.expires_in < 1 || result.expires_in > 1800 ||
      !Number.isInteger(result.interval) || result.interval < 1 || result.interval > 120) {
      return send(res, 502, { code: 'github_unavailable' });
    }
    if (deviceLogins.size >= MAX_PENDING_LOGINS || (pendingByIp.get(ipKey) ?? 0) >= MAX_PENDING_LOGINS_PER_IP) {
      return rateLimited(res, time);
    }
    const ticket = newToken(), interval = result.interval * 1000, expiresAt = time + result.expires_in * 1000;
    addPending(deviceLogins, digest(ticket), {
      deviceCode: result.device_code, interval, nextPoll: time + interval, expiresAt, busy: false
    }, ipKey);
    send(res, 200, { ticket, code: result.user_code, interval, expiresAt });
  }

  async function devicePoll(req, res, time) {
    const input = parseJson(await readBody(req));
    if (!tokenPattern.test(input?.ticket ?? '')) return send(res, 400, { code: 'invalid' });
    const key = digest(input.ticket), login = deviceLogins.get(key);
    if (!login || login.expiresAt <= time) {
      if (login) removePending(deviceLogins, key);
      return send(res, 410, { code: 'login_expired' });
    }
    if (login.busy || login.nextPoll > time) return send(res, 202, { code: 'pending', interval: login.interval });
    login.nextPoll = time + login.interval;
    login.busy = true;
    try {
      const result = await githubForm('/login/oauth/access_token', {
        client_id: clientId, device_code: login.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code'
      });
      if (result.error === 'authorization_pending') return send(res, 202, { code: 'pending', interval: login.interval });
      if (result.error === 'slow_down') {
        login.interval += 5000;
        login.nextPoll = time + login.interval;
        return send(res, 202, { code: 'pending', interval: login.interval });
      }
      if (result.error) {
        removePending(deviceLogins, key);
        return send(res, 410, { code: result.error === 'access_denied' ? 'login_denied' : 'login_expired' });
      }
      const user = await identity(result.access_token);
      if (!user) return send(res, 502, { code: 'github_unavailable' });
      const token = issueSession(user, 'plugin', time, 30 * 24 * HOUR);
      removePending(deviceLogins, key);
      send(res, 200, { token });
    } finally { login.busy = false; }
  }

  function browserResult(res, status, message) {
    return send(res, status, pluginLoginResult(message), 'text/html; charset=utf-8');
  }

  function pluginStart(req, res, url, time, ipKey) {
    if (!githubConfigured) return browserResult(res, 503, 'GitHub 登录暂不可用，请稍后再试。');
    const challenge = url.searchParams.get('challenge');
    if (!tokenPattern.test(challenge ?? '')) return browserResult(res, 400, '请从 Orca 的天梯榜打开登录。');
    const finishedAt = finishedChallenges.get(challenge);
    if (finishedAt !== undefined) {
      if (finishedAt > time) return browserResult(res, 409, '请回到 Orca，重新点击 GitHub 登录。');
      finishedChallenges.delete(challenge);
    }
    let login = browserLogins.get(challenge);
    if (login && login.expiresAt <= time) {
      removePending(browserLogins, challenge);
      login = undefined;
    }
    if (login) {
      if (login.status !== 'confirming' || cookieValue(req, pluginStateCookie) !== login.state) {
        return browserResult(res, 409, '请回到 Orca，重新点击 GitHub 登录。');
      }
    } else {
      if (browserLogins.size >= MAX_PENDING_LOGINS || (pendingByIp.get(ipKey) ?? 0) >= MAX_PENDING_LOGINS_PER_IP) {
        return browserResult(res, 429, '登录请求较多，请稍后再试。');
      }
      login = { state: challenge + '.' + newToken(), githubVerifier: newToken(), expiresAt: time + BROWSER_LOGIN_MS, status: 'confirming' };
      addPending(browserLogins, challenge, login, ipKey);
    }
    res.setHeader('Content-Security-Policy', PLUGIN_LOGIN_CSP);
    res.setHeader('Set-Cookie', cookie(pluginStateCookie, login.state, Math.ceil((login.expiresAt - time) / 1000)));
    return send(res, 200, pluginLoginConfirm({
      code: loginConfirmationCode(challenge), state: login.state
    }), 'text/html; charset=utf-8');
  }

  async function pluginConfirm(req, res, time) {
    if (!githubConfigured) return browserResult(res, 503, 'GitHub 登录暂不可用，请稍后再试。');
    if (req.headers.origin !== base.origin) return browserResult(res, 403, '登录请求来源无效，请回到 Orca 重试。');
    const form = new URLSearchParams(await readBody(req) ?? '');
    const state = form.get('state');
    const challenge = state?.split('.', 1)[0];
    const login = browserLogins.get(challenge);
    if (!login || login.state !== state || login.expiresAt <= time || login.status !== 'confirming' ||
        cookieValue(req, pluginStateCookie) !== state) {
      return browserResult(res, 400, '登录请求已失效，请回到 Orca 重试。');
    }
    if (form.get('action') === 'cancel') {
      login.status = 'login_denied';
      res.setHeader('Set-Cookie', cookie(pluginStateCookie, '', 0));
      return browserResult(res, 200, '已取消本次 GitHub 登录，可以关闭这个页面。');
    }
    login.status = 'pending';
    const target = new URL('/login/oauth/authorize', GITHUB);
    target.search = new URLSearchParams({
      client_id: clientId, redirect_uri: callback, state: login.state,
      code_challenge: challengeOf(login.githubVerifier), code_challenge_method: 'S256'
    });
    res.setHeader('Content-Security-Policy', PLUGIN_LOGIN_CSP);
    res.setHeader('Set-Cookie', cookie(pluginStateCookie, login.state, Math.ceil((login.expiresAt - time) / 1000)));
    redirect(res, target.href);
  }

  async function pluginCallback(req, res, url, time) {
    const state = url.searchParams.get('state');
    const login = browserLogins.get(state?.split('.', 1)[0]);
    if (!login || login.state !== state || login.expiresAt <= time || login.status !== 'pending' ||
        cookieValue(req, pluginStateCookie) !== state) {
      return browserResult(res, 400, '登录请求已失效，请回到 Orca 重试。');
    }
    res.setHeader('Set-Cookie', cookie(pluginStateCookie, '', 0));
    login.status = 'exchanging';
    const code = url.searchParams.get('code');
    if (!code || code.length > 256) {
      login.status = url.searchParams.get('error') === 'access_denied' ? 'login_denied' : 'login_expired';
      return browserResult(res, 400, 'GitHub 授权未完成，请回到 Orca。');
    }
    try {
      const result = await githubForm('/login/oauth/access_token', {
        client_id: clientId, client_secret: clientSecret, code, redirect_uri: callback, code_verifier: login.githubVerifier
      });
      const user = await identity(result.access_token);
      if (user && login.expiresAt > now()) {
        login.user = user;
        login.status = 'authorized';
        return browserResult(res, 200, 'GitHub 授权成功，可以关闭这个页面并回到 Orca。');
      }
    } catch { /* Let both the browser and Orca report that the authorization failed. */ }
    login.status = 'github_unavailable';
    return browserResult(res, 502, 'GitHub 授权未完成，请回到 Orca 重试。');
  }

  async function pluginPoll(req, res, time) {
    const input = parseJson(await readBody(req));
    if (!tokenPattern.test(input?.verifier ?? '')) return send(res, 400, { code: 'invalid' });
    const challenge = challengeOf(input.verifier);
    const finishedAt = finishedChallenges.get(challenge);
    if (finishedAt !== undefined) {
      if (finishedAt <= time) {
        finishedChallenges.delete(challenge);
        return send(res, 410, { code: 'login_expired' });
      }
      return input.received === true ? send(res, 200, { ok: true }) : send(res, 410, { code: 'login_expired' });
    }
    const login = browserLogins.get(challenge);
    if (!login) return send(res, 202, { code: 'pending' });
    if (login.expiresAt <= time) {
      removePending(browserLogins, challenge);
      return send(res, 410, { code: 'login_expired' });
    }
    if (login.status === 'confirming' || login.status === 'pending' || login.status === 'exchanging') {
      return send(res, 202, { code: 'pending' });
    }
    if (login.status === 'authorized') {
      if (input.received === true) return send(res, 202, { code: 'pending' });
      login.sessionToken = issueSession(login.user, 'plugin', time, 30 * 24 * HOUR);
      login.status = 'delivered';
      delete login.user;
    }
    if (login.status !== 'delivered') {
      const code = login.status;
      finishBrowserLogin(challenge, login.expiresAt);
      return send(res, 410, { code });
    }
    const account = store.session(digest(login.sessionToken), 'plugin', time);
    if (input.received === true || !account) {
      finishBrowserLogin(challenge, login.expiresAt);
      return input.received === true ? send(res, 200, { ok: true }) : send(res, 410, { code: 'login_expired' });
    }
    return send(res, 200, { token: login.sessionToken, username: account.username });
  }

  function adminStart(res) {
    const state = newToken(), target = new URL('/login/oauth/authorize', GITHUB);
    target.search = new URLSearchParams({ client_id: clientId, redirect_uri: callback, state });
    if (!store.administrator()) target.searchParams.set('scope', 'user:email');
    res.setHeader('Set-Cookie', cookie(stateCookie, state, 600));
    redirect(res, target.href);
  }

  async function adminCallback(req, res, url, time) {
    const state = url.searchParams.get('state'), code = url.searchParams.get('code');
    res.setHeader('Set-Cookie', cookie(stateCookie, '', 0));
    if (!state || !tokenPattern.test(state) || state !== cookieValue(req, stateCookie) || !code || code.length > 256) {
      return redirect(res, '/admin?feedback=failed');
    }
    const result = await githubForm('/login/oauth/access_token', {
      client_id: clientId, client_secret: clientSecret, code, redirect_uri: callback
    });
    const user = await identity(result.access_token);
    if (!user) return redirect(res, '/admin?feedback=failed');
    const administrator = store.administrator();
    if (!administrator) {
      const emails = adminEmail ? await githubGet('/user/emails', result.access_token) : null;
      if (!Array.isArray(emails) || !emails.some(row => row.verified === true &&
        typeof row.email === 'string' && row.email.toLowerCase() === adminEmail.toLowerCase())) {
        return redirect(res, '/admin?feedback=forbidden');
      }
    } else if (administrator !== user.id) return redirect(res, '/admin?feedback=forbidden');
    const token = issueSession(user, 'admin', time, 12 * HOUR);
    if (!token) return redirect(res, '/admin?feedback=forbidden');
    res.setHeader('Set-Cookie', [cookie(stateCookie, '', 0), cookie(adminCookie, token, 12 * 3600)]);
    redirect(res, '/admin');
  }

  async function admin(req, res, url, time) {
    const token = cookieValue(req, adminCookie);
    const account = tokenPattern.test(token ?? '') ? store.session(digest(token), 'admin', time) : null;
    const permitted = account && account.id === store.administrator();
    if (req.method === 'GET' && url.pathname === '/admin') {
      const search = (url.searchParams.get('q') ?? '').slice(0, 39);
      const message = feedback[url.searchParams.get('feedback')];
      if (!permitted) return send(res, 200, adminLogin(message, githubConfigured), 'text/html; charset=utf-8');
      const view = store.adminView(search);
      return send(res, 200, adminPage({
        search, username: account.username, feedback: message, notesEnabled: notes.isEnabled(),
        audit: view.audit,
        accounts: view.accounts.map(row => ({ ...row, note: notes.get(row.id) }))
      }), 'text/html; charset=utf-8');
    }
    if (req.method !== 'POST' || !['/admin/logout', '/admin/ban', '/admin/notes-toggle', '/admin/note-remove'].includes(url.pathname)) {
      return send(res, 404, { code: 'not_found' });
    }
    if (!permitted || req.headers.origin !== base.origin) return send(res, 403, { code: 'forbidden' });
    if (url.pathname === '/admin/logout') {
      store.removeSession(digest(token), time);
      res.setHeader('Set-Cookie', cookie(adminCookie, '', 0));
      return redirect(res, '/admin');
    }
    const form = new URLSearchParams(await readBody(req) ?? '');
    if (url.pathname === '/admin/notes-toggle') {
      const value = form.get('enabled');
      const valid = value === '0' || value === '1';
      if (valid) {
        const next = value === '1';
        await notes.setEnabled(next);
        tokensJobs?.setNotesEnabled?.(next);
      }
      return redirect(res, '/admin?' + new URLSearchParams({ q: form.get('q')?.slice(0, 39) ?? '', feedback: valid ? 'updated' : 'rejected' }));
    }
    if (url.pathname === '/admin/note-remove') {
      const target = Number(form.get('account'));
      const valid = Number.isSafeInteger(target) && target > 0;
      const result = valid ? await notes.deleteNote(target) : { changed: false };
      if (result.changed) tokensJobs?.setNote?.(target, '');
      return redirect(res, '/admin?' + new URLSearchParams({ q: form.get('q')?.slice(0, 39) ?? '', feedback: result.changed ? 'updated' : 'rejected' }));
    }
    const target = Number(form.get('account')), action = form.get('ban');
    const changed = Number.isSafeInteger(target) && target > 0 && ['0', '1'].includes(action) &&
      store.setBan(account.id, target, action === '1', time, form.get('reason') ?? '');
    if (changed) {
      if (action === '1') await notes.deleteNote(target);
      tokensJobs?.setBan?.(target, action === '1');
    }
    redirect(res, '/admin?' + new URLSearchParams({ q: form.get('q')?.slice(0, 39) ?? '', feedback: changed ? 'updated' : 'rejected' }));
  }

  function setResponseHeaders(res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', BASE_CSP);
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=604800');
  }

  function cleanExpiredLogins(time) {
    const currentBurst = Math.floor(time / PACKET_BURST_MS);
    if (currentBurst !== burstSlot) {
      burstRequests.clear();
      burstSlot = currentBurst;
    }
    const currentMinute = Math.floor(time / 60000);
    if (currentMinute === minute) return;
    requests.clear();
    for (const logins of [deviceLogins, browserLogins]) {
      for (const [key, login] of [...logins]) if (login.expiresAt <= time) removePending(logins, key);
    }
    for (const [key, expiresAt] of [...finishedChallenges]) if (expiresAt <= time) finishedChallenges.delete(key);
    minute = currentMinute;
  }

  function githubCallback({ req, res, url, time }) {
    if (!githubConfigured) return redirect(res, '/admin');
    return url.searchParams.get('state')?.includes('.') ? pluginCallback(req, res, url, time) : adminCallback(req, res, url, time);
  }

  async function releaseMetadata(req) {
    const version = await readReleaseVersion();
    const comparison = compareReleaseVersions(version, req.headers[releaseVersionHeader]);
    return { releaseVersion: version, clientUpdateAvailable: Number.isFinite(comparison) ? comparison > 0 : undefined };
  }

  function readSnapshot({ res, url }) {
    const mode = url.searchParams.get('mode') === 'calendar' ? 'calendar' : 'hourly';
    const snapshot = tokensJobs.snapshot(mode);
    if (!snapshot) return send(res, 503, { code: 'unavailable' });
    if (snapshot instanceof Uint8Array) {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(snapshot);
    }
    const view = leaderboardSnapshotForMode(snapshot, mode);
    return view ? send(res, 200, view) : send(res, 404, { code: 'server_update_required' });
  }

  function pluginSession(handler, { packet = false } = {}) {
    return context => {
      const { req, res, time, ip } = context;
      const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
      const sessionDigest = token ? digest(token) : null;
      const account = sessionDigest ? store.session(sessionDigest, 'plugin', time) : null;
      if (!account) {
        if (packet && !allowRequest('invalid-packet/' + ip, 240)) return rateLimited(res, time);
        return send(res, 401, { code: 'login_required' });
      }
      return handler(context, account, sessionDigest);
    };
  }

  async function receivePacket({ req, res, time }, account) {
    if (account.banned) return send(res, 403, { code: 'banned', username: account.username });
    if (!allowRequest('packet-burst/' + account.id, PACKET_BURST_LIMIT, burstRequests)) {
      logPacketEvent(account, 'burst_limit', time);
      return rateLimited(res, time, PACKET_BURST_MS);
    }
    if (!allowRequest('packet/' + account.id, PACKET_MINUTE_LIMIT)) {
      logPacketEvent(account, 'minute_limit', time);
      return rateLimited(res, time);
    }
    const raw = await readBody(req, MAX_PACKET_BODY_BYTES);
    if (!raw) {
      logPacketEvent(account, 'body_too_large_or_empty', time, Number(req.headers['content-length']) || 0);
      return send(res, 400, { code: 'invalid' });
    }
    const version = req.headers[releaseVersionHeader];
    const outcome = await tokensJobs.receive(account, raw, validReleaseVersion(version) ? version : undefined);
    if (outcome === true || outcome === 'accepted') return send(res, 202, { code: 'accepted' });
    if (outcome === 'banned') return send(res, 403, { code: 'banned', username: account.username });
    if (outcome === 'rate_limited') return rateLimited(res, time, PACKET_BURST_MS);
    if (outcome === 'busy' || outcome === 'unavailable') {
      const retrySeconds = Math.max(1, Math.ceil((tokensJobs.intervals?.publishMs ?? PACKET_BURST_MS) / 1000));
      res.setHeader('Retry-After', String(retrySeconds));
      return send(res, 503, { code: 'unavailable' });
    }
    return send(res, 400, { code: 'invalid' });
  }

  async function receiveNote({ req, res, time }, account) {
    if (account.banned) return send(res, 403, { code: 'banned', username: account.username });
    if (!notes.isEnabled()) return send(res, 403, { code: 'notes_disabled' });
    if (!allowRequest('note/' + account.id, NOTE_MINUTE_LIMIT)) return rateLimited(res, time);
    const input = parseJson(await readBody(req, 4096));
    if (!input || typeof input.note !== 'string') return send(res, 400, { code: 'invalid' });
    const result = await notes.setNote(account.id, input.note, { requireEnabled: true, color: input.noteColor });
    if (!result.ok) {
      if (result.reason === 'disabled') return send(res, 403, { code: 'notes_disabled' });
      return send(res, 400, { code: result.reason === 'too_long' ? 'note_too_long' : 'invalid' });
    }
    if (result.evictedAccountId !== undefined) tokensJobs?.setNote?.(result.evictedAccountId, '');
    if (result.changed) tokensJobs?.setNote?.(account.id, result.note, result.noteColor);
    return send(res, 200, { ok: true, note: result.note, noteColor: result.noteColor, notesEnabled: notes.isEnabled() });
  }

  const githubLogin = handler => context => githubConfigured ? handler(context)
    : send(context.res, 503, { code: 'github_unavailable' });
  const authStartRate = { bucket: 'auth-start/', limit: 20 };
  const authRate = { bucket: 'auth/', limit: 120 };
  const otherRate = { bucket: 'other/', limit: 240 };
  const rankingRate = { bucket: 'ranking/', limit: 2400 };
  const routes = new Map([
    ['GET /healthz', { respond: async ({ req, res }) => send(res, 200, {
      ok: true, githubConfigured, notesEnabled: notes.isEnabled(), ...await releaseMetadata(req)
    }) }],
    ['GET /', { respond: ({ res }) => redirect(res, '/admin') }],
    ['GET /auth/github/start', { rate: authStartRate, respond: ({ res }) => githubConfigured ? adminStart(res) : redirect(res, '/admin') }],
    ['GET /auth/plugin/start', { rate: authStartRate, respond: ({ req, res, url, time, ip }) => pluginStart(req, res, url, time, ip) }],
    ['POST /auth/plugin/confirm', { rate: authRate, respond: ({ req, res, time }) => pluginConfirm(req, res, time) }],
    ['GET /auth/github/callback', { respond: githubCallback }],
    ['GET /admin/local-time.js', { respond: ({ res }) => send(res, 200, localTimes, 'text/javascript; charset=utf-8') }],
    ['POST /api/auth/device/start', { rate: authStartRate, respond: githubLogin(({ res, time, ip }) => deviceStart(res, time, ip)) }],
    ['POST /api/auth/device/poll', { respond: githubLogin(({ req, res, time }) => devicePoll(req, res, time)) }],
    ['POST /api/auth/plugin/poll', { respond: githubLogin(({ req, res, time }) => pluginPoll(req, res, time)) }],
    ['POST /api/auth/logout', { respond: pluginSession(({ res, time }, _account, sessionDigest) => {
      store.removeSession(sessionDigest, time);
      return send(res, 200, { ok: true });
    }) }]
  ]);
  if (tokensJobs) {
    routes.set('GET ' + TOKENS_LEADERBOARD + '/config', { rate: rankingRate, respond: async ({ req, res }) => send(res, 200, {
      intervals: tokensJobs.intervals, speedSampleWindowMs: SPEED_SAMPLE_WINDOW_MS, notesEnabled: notes.isEnabled(), ...await releaseMetadata(req)
    }) });
    routes.set('GET ' + TOKENS_LEADERBOARD + '/snapshot', { rate: rankingRate, respond: readSnapshot });
    routes.set('GET ' + TOKENS_LEADERBOARD + '/account', { respond: pluginSession(({ res }, account) => {
      const notesEnabled = notes.isEnabled();
      const entry = notesEnabled && !account.banned ? notes.getEntry(account.id) : { note: '', noteColor: '' };
      return send(res, 200, {
        accountId: account.id, username: account.username, banned: Boolean(account.banned),
        notesEnabled, note: entry.note, noteColor: entry.noteColor
      });
    }) });
    routes.set('POST ' + TOKENS_LEADERBOARD + '/note', { respond: pluginSession(receiveNote) });
    routes.set('POST ' + TOKENS_LEADERBOARD + '/packets', { rate: false, respond: pluginSession(receivePacket, { packet: true }) });
  }

  async function handle(req, res) {
    setResponseHeaders(res);
    const time = now();
    cleanExpiredLogins(time);
    const url = new URL(req.url, base), pathname = url.pathname;
    const route = routes.get(req.method + ' ' + pathname);
    const address = normalizeIp(req.socket.remoteAddress) ?? req.socket.remoteAddress;
    const forwarded = trustedProxies.has(address) ? normalizeIp(req.headers['x-real-ip']) : null;
    const ip = rateLimitIp(forwarded ?? address);
    const rate = route?.rate ?? (pathname.startsWith('/auth/') || pathname.startsWith('/api/auth/') ? authRate : otherRate);
    if (rate && !allowRequest(rate.bucket + ip, rate.limit)) return rateLimited(res, time);

    if (route) return route.respond({ req, res, url, time, ip });
    if (pathname === '/admin' || pathname.startsWith('/admin/')) return admin(req, res, url, time);
    return send(res, 404, { code: 'not_found' });
  }

  return createServer({ requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 }, (req, res) => {
    void handle(req, res).catch(error => {
      const pathOnly = typeof req.url === 'string' ? req.url.split('?', 1)[0].slice(0, 120) : '';
      const errTag = error?.code || error?.name || 'error';
      log(`榜单请求处理失败: ${req.method} ${pathOnly} (${errTag})`);
      if (!res.headersSent) send(res, 500, { code: 'unavailable' });
      else res.destroy();
    });
  });
}
