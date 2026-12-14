import { compareReleaseVersions, RELEASE_VERSION_HEADER, SPEED_SAMPLE_WINDOW_MS, SPEED_WINDOW_MS, TOKENS_LEADERBOARD,
  tokensIntervals } from './leaderboard_stats.mjs';

const CONFIG_REFRESH_MS = 60_000;
const MAX_BACKOFF_MS = 60_000;
const tokenPattern = /^[\w-]{43}$/;

function parseRetryAfterMs(header, now) {
  if (typeof header !== 'string' || !header.trim()) return 0;
  const trimmed = header.trim();
  if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds > 0 ? Math.min(MAX_BACKOFF_MS, Math.max(1000, Math.ceil(seconds * 1000))) : 0;
  }
  const target = Date.parse(trimmed);
  if (!Number.isFinite(target) || target <= now) return 0;
  return Math.min(MAX_BACKOFF_MS, Math.max(1000, target - now));
}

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

export function createLeaderboardReporter({
  clock, fetcher, releaseVersion,
  onIntervals = () => {}, onUploadState = () => {}, onUploaded = () => {}
}) {
  const abort = new AbortController();
  const versionHeaders = releaseVersion ? { [RELEASE_VERSION_HEADER]: releaseVersion } : undefined;
  let credential, endpoint, uploadState;
  let extendedSpeedOrigin, serverReleaseVersion;
  let intervals = tokensIntervals();
  let nextConfig = 0;
  let backoffUntil = 0;
  let running, configuring;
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
    backoffUntil = 0;
  }

  function clearCredential() {
    credential = uploadState = undefined;
    backoffUntil = 0;
  }

  function setCredential(message, db) {
    const origin = safeOrigin(message.endpoint);
    const id = message.accountId;
    if (origin && Number.isSafeInteger(id) && id > 0 && tokenPattern.test(message.token ?? '')) {
      const same = credential?.token === message.token && credential.accountId === id && credential.origin === origin;
      if (!same) {
        db.saveSetting('githubAccountId', id);
        credential = { accountId: id, token: message.token, origin };
        selectEndpoint(origin);
        uploadState = undefined;
        backoffUntil = 0;
      }
      if (uploadState?.accountId === id) onUploadState(uploadState);
    } else if (message.token === null && (!credential || credential.accountId === id || id == null)) {
      clearCredential();
      db.saveSetting('githubAccountId', null);
    }
  }

  function configure(db) {
    if (!endpoint || clock() < nextConfig) return configuring;
    const origin = endpoint;
    nextConfig = clock() + CONFIG_REFRESH_MS;
    const job = fetcher(origin + TOKENS_LEADERBOARD + '/config', { headers: versionHeaders, redirect: 'error', signal: requestSignal() })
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
          onIntervals({ intervals, serverOrigin: origin, serverReleaseVersion });
        }
      }).catch(() => {}).finally(() => { if (configuring === job) configuring = undefined; });
    configuring = job;
    return job;
  }

  async function upload(packets) {
    if (!credential || running || !packets.length || clock() < backoffUntil) return;
    if (configuring) await configuring;
    if (!credential || running || abort.signal.aborted || clock() < backoffUntil) return;
    const active = credential;
    const nextAt = clock() + intervals.personalMs;
    running = active;
    uploadState = { accountId: active.accountId, nextAt, pending: true };
    onUploadState(uploadState);
    async function uploadPacket(item) {
      const body = extendedSpeedOrigin === active.origin ? item : {
        ...item, samples: (item.samples ?? []).filter(sample => sample?.[1] >= item.publishedAt - SPEED_WINDOW_MS)
      };
      try {
        const response = await fetcher(active.origin + TOKENS_LEADERBOARD + '/packets', {
          method: 'POST', redirect: 'error', signal: requestSignal(),
          headers: { ...versionHeaders, 'Content-Type': 'application/json', Authorization: 'Bearer ' + active.token },
          body: JSON.stringify(body)
        });
        if (response.ok) return { code: 'accepted', retryAfterMs: 0 };
        if (response.status === 401) return { code: 'login_required', retryAfterMs: 0 };
        const retryAfterMs = parseRetryAfterMs(response.headers?.get?.('retry-after'), clock());
        const fallback = response.status === 429 ? 'rate_limited' : response.status === 503 ? 'busy' : 'unavailable';
        const data = await response.json().catch(() => null);
        return { code: typeof data?.code === 'string' ? data.code : fallback, retryAfterMs };
      } catch { return { code: 'unavailable', retryAfterMs: 0 }; }
    }
    try {
      let code = 'accepted';
      for (let offset = 0; offset < packets.length; offset += 32) {
        if (credential !== active || abort.signal.aborted) return;
        const results = await Promise.all(packets.slice(offset, offset + 32).map(uploadPacket));
        const stopped = results.find(item => ['login_required', 'banned', 'rate_limited', 'busy'].includes(item.code) || item.retryAfterMs > 0);
        const maxRetry = Math.max(0, ...results.map(item => item.retryAfterMs));
        if (maxRetry > 0) backoffUntil = Math.max(backoffUntil, clock() + maxRetry);
        else if (stopped && (stopped.code === 'rate_limited' || stopped.code === 'busy')) {
          backoffUntil = Math.max(backoffUntil, clock() + intervals.personalMs);
        }
        code = stopped?.code ?? results.find(item => item.code !== 'accepted')?.code ?? code;
        if (stopped) break;
      }
      if (credential !== active || abort.signal.aborted) return;
      const finishedAt = clock();
      uploadState = {
        accountId: active.accountId,
        nextAt: Math.max(nextAt, backoffUntil),
        pending: false, code, at: finishedAt
      };
      onUploadState(uploadState);
      if (code === 'accepted') onUploaded({ at: uploadState.at, accountId: active.accountId });
      if (code === 'login_required' || code === 'banned') clearCredential();
    } finally { running = undefined; }
  }

  return {
    initialize, setCredential, configure, upload,
    get intervals() { return intervals; },
    get serverReleaseVersion() { return serverReleaseVersion; },
    get serverOrigin() { return endpoint; },
    get accountId() { return credential?.accountId; },
    close() { abort.abort(); }
  };
}
