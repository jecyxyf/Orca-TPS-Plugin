import { createHash } from 'node:crypto';

const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function validInstallationId(value) {
  return typeof value === 'string' && value.length === 36 && uuidV4.test(value);
}

const LOGIN_CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';

export function loginConfirmationCode(challenge) {
  if (typeof challenge !== 'string' || !challenge) return '';
  const bytes = createHash('sha256').update('tps-login-code:' + challenge).digest();
  let code = '';
  for (let index = 0; index < 8; index++) code += LOGIN_CODE_ALPHABET[bytes[index] & 31];
  return code.slice(0, 4) + '-' + code.slice(4);
}
export const RECENT_STATS_MS = 5 * 60_000;
export const HOUR_MS = 3_600_000;
export const RANKING_HOURS = [24, 168, 720];
export const RANKING_REFRESH_MS = 10_000;
export const SPEED_WINDOW_MS = 24 * HOUR_MS;
export const SPEED_SAMPLE_WINDOW_MS = SPEED_WINDOW_MS + HOUR_MS;
export const SPEED_MIN_DELTA = 500;
export const hourStart = time => Math.floor(time / HOUR_MS) * HOUR_MS;
export const isHourStart = time => Number.isSafeInteger(time) && time >= 0 && time % HOUR_MS === 0;
export const isUsageTime = time => Number.isSafeInteger(time) && time >= 0 && time < 8_640_000_000_000_000;
export const MAX_RECENT_REQUESTS = 4096;
export const MAX_LEADERBOARD_NOTE_LENGTH = 40;
export const MAX_LEADERBOARD_NOTE_BYTES = 256;
export const LEADERBOARD_NOTE_COLORS = Object.freeze(['blue', 'purple', 'green', 'gold', 'red', 'pink', 'rainbow']);
const noteColorSet = new Set(LEADERBOARD_NOTE_COLORS);
const noteGradientPattern = /^#[0-9a-f]{6},#[0-9a-f]{6},#[0-9a-f]{6}$/;

export function validLeaderboardNoteColor(value) {
  return typeof value === 'string' && (noteColorSet.has(value) || noteGradientPattern.test(value));
}

export function normalizeLeaderboardNoteColor(value) {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  return validLeaderboardNoteColor(normalized) ? normalized : null;
}

const noteSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });
const noteEncoder = new TextEncoder();
const noteCombiningNoise = /((?![\ufe0e\ufe0f])\p{Mn}){3,}/gu;
const noteInvisibleControls = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200c\u200e\u200f\u2028\u2029\u202a-\u202e\u2060-\u206f\ufeff\ufffc]/g;

export function cleanLeaderboardNote(value) {
  if (typeof value !== 'string') return null;
  let cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(noteInvisibleControls, '')
    .replace(noteCombiningNoise, match => [...match].slice(0, 2).join(''))
    .replace(/\u200d+/g, '\u200d')
    .replace(/ +/g, ' ')
    .replace(/^[\s\u200d\ufe0e\ufe0f]+|[\s\u200d]+$/g, '');
  if (!cleaned || /^[\u200d\ufe0e\ufe0f\s]+$/.test(cleaned)) return '';
  return cleaned;
}

export function countLeaderboardNoteChars(text) {
  if (typeof text !== 'string' || !text) return 0;
  let count = 0;
  for (const _ of noteSegmenter.segment(text)) count++;
  return count;
}

export function parseLeaderboardNote(value) {
  const note = cleanLeaderboardNote(value);
  if (note === null) return { ok: false, reason: 'invalid' };
  const length = countLeaderboardNoteChars(note);
  const bytes = noteEncoder.encode(note).length;
  if (length > MAX_LEADERBOARD_NOTE_LENGTH || bytes > MAX_LEADERBOARD_NOTE_BYTES) {
    return { ok: false, reason: 'too_long', note, length, bytes };
  }
  return { ok: true, note, length, bytes };
}

export function validLeaderboardNote(value) {
  if (typeof value !== 'string' || !value) return false;
  const parsed = parseLeaderboardNote(value);
  return parsed.ok && parsed.note === value;
}

export function qualifyingSpeed({ deltaTokens, avgTps } = {}) {
  return deltaTokens > SPEED_MIN_DELTA && Number.isFinite(avgTps) && avgTps > 0;
}

export function validStatsLabel(value) {
  return value === null || (typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    !/[\u0000-\u001f\u007f]/.test(value));
}

export function validRecentRequest(row) {
  return Array.isArray(row) && row.length === 6 && typeof row[0] === 'string' && row[0].length === 24 &&
    Number.isSafeInteger(row[1]) && Number.isSafeInteger(row[2]) && row[2] >= 0 &&
    (row[3] === null || (Number.isFinite(row[3]) && row[3] > 0)) && validStatsLabel(row[4]) && validStatsLabel(row[5]);
}

// Settings shared by Orca, the Tokens manager, and the leaderboard server.
export const TOKENS_DEFAULT_INTERVALS = Object.freeze({
  scanMs: 2000, personalMs: 3000, uploadMs: 3000, publishMs: 3000, readMs: 3000
});
export const TOKENS_LEADERBOARD = '/api/tokens-manager';
export const RELEASE_VERSION_HEADER = 'X-TPS-Release-Version';

export function releaseVersionFromManifest(version) {
  // Orca requires SemVer. A numeric build suffix represents TPS's fourth release segment.
  return version.replace(/^(\d+\.\d+\.\d+)\+([1-9]\d{0,8})$/, '$1.$2');
}

export function validReleaseVersion(value) {
  return typeof value === 'string' && /^(?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2,3}$/.test(value);
}

export function compareReleaseVersions(left, right) {
  if (!validReleaseVersion(left) || !validReleaseVersion(right)) return;
  const a = left.split('.').map(Number), b = right.split('.').map(Number);
  for (let index = 0; index < 4; index++) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

export function tokensIntervals(input, previous = TOKENS_DEFAULT_INTERVALS) {
  return Object.fromEntries(Object.entries(TOKENS_DEFAULT_INTERVALS).map(([key, fallback]) => {
    const value = input?.[key];
    const max = key === 'uploadMs' ? 7500 : 3600_000;
    return [key, Number.isSafeInteger(value) && value >= 1000 && value <= max ? value : previous[key] ?? fallback];
  }));
}

export const usageCount = value => Number.isFinite(value) && value > 0 ? value : 0;

// Timing weights stay outside the eight counters shared with older devices.
// Session estimates include the whole request. A proxy measures generation alone.
export function timedOutput(record) {
  if (!(record.tokensPerSecond > 0 && record.outputTokens > 0)) return null;
  const ms = record.isEstimatedSpeed ? record.durationMs : record.generationMs;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return { samples: 1, output: record.outputTokens, ms };
}

export function addTimedOutput(target, sample, sign = 1) {
  if (!sample) return;
  target.samples += sign * sample.samples;
  target.output += sign * sample.output;
  target.ms += sign * sample.ms;
}

export const emptyTiming = () => ({ samples: 0, output: 0, ms: 0 });

// Older summaries may have outlived their request details. Keep their previous
// average rather than weighting only the surviving fraction of a window.
export function averageSpeed(timing, samples, sum) {
  return timing.samples === samples && timing.ms > 0 ? timing.output * 1000 / timing.ms : samples ? sum / samples : 0;
}

// Stored counters and device packets use these positions across releases.
export const USAGE_COUNTER = Object.freeze({
  requests: 0, freshInput: 1, output: 2, cacheRead: 3, cacheWrite: 4,
  speedSamples: 5, speedSum: 6, estimatedSpeedSamples: 7
});
const counterCount = Object.keys(USAGE_COUNTER).length;
export const emptyUsageCounters = () => Array(counterCount).fill(0);

export function countUsageRecord(counters, record) {
  counters[USAGE_COUNTER.requests]++;
  counters[USAGE_COUNTER.freshInput] += usageCount(record.freshInputTokens);
  counters[USAGE_COUNTER.output] += usageCount(record.outputTokens);
  counters[USAGE_COUNTER.cacheRead] += usageCount(record.cacheReadTokens);
  counters[USAGE_COUNTER.cacheWrite] += usageCount(record.cacheCreationTokens);
  const speed = usageCount(record.tokensPerSecond);
  if (speed > 0) {
    counters[USAGE_COUNTER.speedSamples]++;
    counters[USAGE_COUNTER.speedSum] += speed;
    if (record.isEstimatedSpeed) counters[USAGE_COUNTER.estimatedSpeedSamples]++;
  }
  return counters;
}

export const usageCounterTokens = counters => (counters[USAGE_COUNTER.freshInput] ?? 0) + (counters[USAGE_COUNTER.output] ?? 0) +
  (counters[USAGE_COUNTER.cacheRead] ?? 0) + (counters[USAGE_COUNTER.cacheWrite] ?? 0);

export function requestTokens(record) {
  return usageCount(record.freshInputTokens) + usageCount(record.outputTokens) +
    usageCount(record.cacheReadTokens) + usageCount(record.cacheCreationTokens);
}

const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000;
export const leaderboardDay = ms => new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10);
export const leaderboardDayStart = day => Date.parse(`${day}T00:00:00+08:00`);
const label = value => validStatsLabel(value) ? value : null;
const add = (map, key, amount) => map.set(key, (map.get(key) ?? 0) + amount);

const MAX_SAMPLE_PAYLOAD_BYTES = 420 * 1024;

export function makeLeaderboardPacket(db, accountId, publishedAt, targetCalendar = db.calendar) {
  const calendar = targetCalendar ?? db.calendar;
  const sameZone = db.calendar?.timeZone === calendar.timeZone;
  const currentHour = hourStart(publishedAt);
  const firstHour = currentHour - 720 * HOUR_MS;
  const recentFrom = publishedAt - SPEED_SAMPLE_WINDOW_MS;
  const hourTotals = new Map(), daily = new Map(), samples = [];
  let sampleBytes = 2;
  let usedBuckets = false;

  if (typeof db.buckets === 'function' && isHourStart(calendar.hour(publishedAt))) {
    const oldestDay = sameZone ? calendar.day(firstHour) : calendar.dayAgo(firstHour, 2);
    const bucketRows = db.buckets(1, oldestDay);
    let integral = true;
    for (const row of bucketRows) {
      if (row.at < firstHour || row.at >= currentHour) continue;
      if (!isHourStart(row.at) || (!sameZone && calendar.hour(row.at) !== row.at)) {
        integral = false;
        break;
      }
      const tokens = usageCounterTokens(row.counters);
      if (!Number.isSafeInteger(tokens) || tokens < 0) continue;
      add(hourTotals, row.at, tokens);
      add(daily, sameZone ? row.day : calendar.day(row.at), tokens);
    }
    if (integral) usedBuckets = true;
    else {
      hourTotals.clear();
      daily.clear();
    }
  }

  const detailFrom = usedBuckets ? Math.min(recentFrom, currentHour) : firstHour;
  for (const row of db.details(detailFrom)) {
    if (row.completedAt > publishedAt) continue;
    const tokens = requestTokens(row);
    if (!Number.isSafeInteger(tokens) || tokens < 0) continue;
    if (!usedBuckets || row.completedAt >= currentHour) {
      add(hourTotals, hourStart(row.completedAt), tokens);
      add(daily, calendar.day(row.completedAt), tokens);
    }
    if (row.completedAt >= recentFrom && samples.length < MAX_RECENT_REQUESTS) {
      const id = createHash('sha256').update(JSON.stringify([row.provider, row.sessionId, row.id])).digest('hex').slice(0, 24);
      const sample = [id, row.completedAt, tokens, row.tokensPerSecond > 0 ? row.tokensPerSecond : null,
        label(row.model), label(row.provider)];
      const encodedBytes = Buffer.byteLength(JSON.stringify(sample), 'utf8') + 1;
      if (sampleBytes + encodedBytes <= MAX_SAMPLE_PAYLOAD_BYTES) {
        samples.push(sample);
        sampleBytes += encodedBytes;
      }
    }
  }
  const hours = [...hourTotals].sort((a, b) => a[0] - b[0]);
  return { deviceGuid: db.deviceGuid, accountId, publishedAt, timeZone: calendar.timeZone, hours, daily: [...daily].sort(), samples };
}

export function leaderboardPacketFromPersonal(packet, accountId) {
  const { deviceGuid, timeZone, publishedAt } = packet;
  const cutoff = hourStart(publishedAt);
  const firstHour = cutoff - RANKING_HOURS.at(-1) * HOUR_MS;
  const hours = new Map(), daily = new Map();
  for (const row of packet.hours) {
    if (row.at < firstHour || row.at > cutoff) continue;
    // Older caches can have hour boundaries at a non-integral UTC offset.
    if (!isHourStart(row.at)) return;
    const tokens = usageCounterTokens(row.counters);
    add(hours, row.at, tokens);
    add(daily, row.day, tokens);
  }
  return { deviceGuid, accountId, timeZone, publishedAt, samples: [], daily: [...daily].sort(),
    hours: [...hours].sort((left, right) => left[0] - right[0]) };
}
