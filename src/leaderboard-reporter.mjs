import { MESSAGE } from './orca_connection.mjs';
import { compareReleaseVersions, RELEASE_VERSION_HEADER, SPEED_SAMPLE_WINDOW_MS, SPEED_WINDOW_MS, TOKENS_LEADERBOARD,
  tokensIntervals } from './leaderboard_stats.mjs';

const CONFIG_REFRESH_MS = 60_000;
const tokenPattern = /^[\w-]{43}$/;

function safeOrigin(value) {
  try {
    const url = new URL(value);
    if (url.username || url.password) return null;
    if (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) {
      return url.origin;
    }
  } catch {}
  return null;
}

export function createLeaderboardReporter({ clock, fetcher, connection, releaseVersion }) {
  const abort = new AbortController();
  let credential, endpoint, uploadState;
  let extendedSpeedOrigin, serverReleaseVersion;
  let intervals = tokensIntervals();
  let nextConfig = 0;
  let running;
  const requestSignal = () => AbortSignal.any([abort.signal, AbortSignal.timeout(4000)]);

  function initialize(db, origin) {
    intervals = tokensIntervals(db.setting('intervals'), intervals);
    selectEndpoint(safeOrigin(origin));
  }

  function selectEndpoint(origin) {
    if (!origin || origin === endpoint) return;
    endpoint = origin;
    serverReleaseVersion = undefined;
    nextConfig = 0;
  }

  function clearCredential() {
    credential = uploadState = undefined;
  }

  function setCredential(peer, message, db) {
    const origin = safeOrigin(message.endpoint);
    const id = message.accountId;
    if (origin && Number.isSafeInteger(id) && id > 0 && tokenPattern.test(message.token ?? '')) {
      peer.accountId = id;
      if (peer.localClient || !credential || !connection.localClients().some(client => client.accountId === credential.accountId)) {
        const same = credential?.token === message.token && credential.accountId === id && credential.origin === origin;
        if (!same) {
          db.saveSetting('githubAccountId', id);
          credential = { accountId: id, token: message.token, origin };
          selectEndpoint(origin);
          uploadState = undefined;
        }
      }
      if (uploadState?.accountId === id) connection.reply(peer, uploadState);
    } else if (message.token === null && (!credential || credential.accountId === id || peer.accountId === credential.accountId)) {
      peer.accountId = undefined;
      if (!credential || !connection.hasAccount(credential.accountId)) {
        clearCredential();
        db.saveSetting('githubAccountId', null);
      }
    }
  }

  function configure(db) {
    if (!endpoint || clock() < nextConfig) return;
    const origin = endpoint;
    nextConfig = clock() + CONFIG_REFRESH_MS;
    const headers = releaseVersion ? { [RELEASE_VERSION_HEADER]: releaseVersion } : undefined;
    void fetcher(origin + TOKENS_LEADERBOARD + '/config', { headers, redirect: 'error', signal: requestSignal() })
      .then(response => response.ok ? response.json() : null).then(result => {
        if (origin !== endpoint || !result || abort.signal.aborted) return;
        const observed = compareReleaseVersions(result.releaseVersion, releaseVersion) === undefined ? null : result.releaseVersion;
        const versionChanged = observed !== serverReleaseVersion;
        serverReleaseVersion = observed;
        extendedSpeedOrigin = result.speedSampleWindowMs === SPEED_SAMPLE_WINDOW_MS ? origin : undefined;
        const updated = tokensIntervals(result.intervals, intervals);
        const intervalsChanged = JSON.stringify(updated) !== JSON.stringify(intervals);
        if (intervalsChanged) {
          intervals = updated;
          db.saveSetting('intervals', intervals);
        }
        if (intervalsChanged || versionChanged) {
          connection.broadcast({ type: MESSAGE.intervals, intervals, serverOrigin: origin, serverReleaseVersion });
        }
      }).catch(() => {});
  }

  async function upload(packets) {
    if (!credential || running || !packets.length) return;
    const active = credential;
    const nextAt = clock() + intervals.personalMs;
    running = active;
    uploadState = { type: MESSAGE.uploadState, accountId: active.accountId, nextAt, pending: true };
    connection.broadcast(uploadState, active.accountId);
    async function uploadPacket(item) {
      const body = extendedSpeedOrigin === active.origin ? item : {
        ...item, samples: (item.samples ?? []).filter(sample => sample?.[1] >= item.publishedAt - SPEED_WINDOW_MS)
      };
      try {
        const response = await fetcher(active.origin + TOKENS_LEADERBOARD + '/packets', {
          method: 'POST', redirect: 'error', signal: requestSignal(),
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + active.token }, body: JSON.stringify(body)
        });
        if (response.ok) return 'accepted';
        if (response.status === 401) return 'login_required';
        return (await response.json()).code ?? 'unavailable';
      } catch { return 'unavailable'; }
    }
    try {
      let code = 'accepted';
      for (let offset = 0; offset < packets.length; offset += 32) {
        if (credential !== active || abort.signal.aborted) return;
        const results = await Promise.all(packets.slice(offset, offset + 32).map(uploadPacket));
        const stopped = results.find(status => status === 'login_required' || status === 'banned');
        code = stopped ?? results.find(status => status !== 'accepted') ?? code;
        if (stopped) break;
      }
      if (credential !== active || abort.signal.aborted) return;
      uploadState = { type: MESSAGE.uploadState, accountId: active.accountId, nextAt, pending: false, code, at: clock() };
      connection.broadcast(uploadState, active.accountId);
      if (code === 'accepted') connection.broadcast({ type: MESSAGE.uploaded, at: uploadState.at, accountId: active.accountId }, active.accountId);
      if (code === 'login_required' || code === 'banned') clearCredential();
    } finally { running = undefined; }
  }

  return {
    initialize, setCredential, configure, upload,
    get intervals() { return intervals; },
    get serverReleaseVersion() { return serverReleaseVersion; },
    get serverOrigin() { return endpoint; },
    get accountId() { return credential?.accountId; },
    clearUnusedCredential() {
      if (credential && !connection.hasAccount(credential.accountId)) clearCredential();
    },
    close() { abort.abort(); }
  };
}
