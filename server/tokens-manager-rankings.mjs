import { parentPort, workerData } from 'node:worker_threads';
import {
  HOUR_MS, MAX_RECENT_REQUESTS, RANKING_HOURS, RECENT_STATS_MS, SPEED_SAMPLE_WINDOW_MS,
  hourStart, isHourStart, isUsageTime, leaderboardDay, leaderboardDayStart, qualifyingSpeed, validInstallationId, validRecentRequest
} from '../src/leaderboard_stats.mjs';
import { calendarFor } from '../src/personal_stats.mjs';
import { openPacketBuffer } from './tokens-manager-buffer.mjs';

const dayMs = 24 * HOUR_MS;
const usageLimit = 10_000;
const publicLimit = 100;
export const MAX_DEVICES_PER_ACCOUNT = 8;
export const SAFE_PACKET_MAX_TOKENS = Math.floor(Number.MAX_SAFE_INTEGER / (MAX_DEVICES_PER_ACCOUNT * 720));
export const MAX_SAMPLE_TPS = 5_000;
const MIN_SPEED_SAMPLE_TOKENS = 20;
const MAX_TPS_PER_TOKEN = 10;
const CLOCK_CLAMP_SKEW_MS = 5 * 60_000;
const MAX_STORED_RECENT_SAMPLES = 512;
const usageBoardCount = RANKING_HOURS.length * 2;
const hourlySpeedIndex = usageBoardCount;
const calendarSpeedIndex = hourlySpeedIndex + 1;
const boardLimits = [...Array(usageBoardCount).fill(usageLimit), publicLimit, publicLimit];
const timeZones = new Map();
const sum = (map, key, amount) => map.set(key, (map.get(key) ?? 0) + amount);

export function validatePacket(json, accountId, receivedAt, maxTokens, diag = null) {
  const reject = reason => { if (diag) diag.reason = reason; return null; };
  let packet;
  try { packet = JSON.parse(json); } catch { return reject('json'); }
  if (!validInstallationId(packet?.deviceGuid) || accountId !== packet.accountId ||
      !isUsageTime(packet.publishedAt)) return reject('header');
  const sanitized = new Set();
  const clockClamped = packet.publishedAt > receivedAt + CLOCK_CLAMP_SKEW_MS;
  const publishedAt = clockClamped ? receivedAt : packet.publishedAt;
  if (clockClamped) sanitized.add('clock_clamped');
  const { hours: rawHours, daily: rawDaily, samples: rawSamples } = packet;
  const requestedZone = typeof packet.timeZone === 'string' && packet.timeZone ? packet.timeZone : 'Asia/Shanghai';
  let timeZone = timeZones.get(requestedZone);
  if (timeZone === undefined) {
    try { timeZone = calendarFor(requestedZone).timeZone; }
    catch { timeZone = 'Asia/Shanghai'; sanitized.add('timezone_fallback'); }
    if (timeZones.size < 32) timeZones.set(requestedZone, timeZone);
  }
  const max = Math.min(Math.max(1, maxTokens), SAFE_PACKET_MAX_TOKENS);
  if (!Array.isArray(rawHours)) return reject('hours_type');
  const hourFloor = hourStart(publishedAt) - 720 * HOUR_MS;
  const hourMap = new Map();
  for (const row of rawHours) {
    if (!Array.isArray(row) || row.length !== 2 || !isHourStart(row[0]) ||
        !Number.isSafeInteger(row[1]) || row[1] < 0) {
      sanitized.add('hour_format');
      continue;
    }
    if (row[1] > max) { sanitized.add('hour_tokens'); continue; }
    if (row[0] > publishedAt || row[0] < hourFloor) { sanitized.add('hour_time'); continue; }
    if (hourMap.has(row[0])) sanitized.add('duplicate_hour');
    hourMap.set(row[0], row[1]);
  }
  const hours = [...hourMap].sort((a, b) => a[0] - b[0]).slice(-721);
  const daily = [];
  if (Array.isArray(rawDaily)) {
    const seenDays = new Set();
    for (const row of rawDaily) {
      if (!Array.isArray(row) || row.length !== 2 || typeof row[0] !== 'string' ||
          !/^\d{4}-\d\d-\d\d$/.test(row[0]) || !Number.isFinite(leaderboardDayStart(row[0])) ||
          leaderboardDay(leaderboardDayStart(row[0])) !== row[0] ||
          !Number.isSafeInteger(row[1]) || row[1] < 0 || row[1] > max || seenDays.has(row[0])) {
        sanitized.add('daily_frame');
        continue;
      }
      seenDays.add(row[0]);
      daily.push(row);
    }
    daily.sort((a, b) => a[0].localeCompare(b[0]));
    if (daily.length > 36) {
      sanitized.add('daily_truncated');
      daily.splice(0, daily.length - 36);
    }
  } else if (rawDaily !== undefined) {
    sanitized.add('daily_type');
  }
  const samples = [];
  if (Array.isArray(rawSamples)) {
    const sourceSamples = rawSamples.length > MAX_RECENT_REQUESTS
      ? (sanitized.add('samples_truncated'), rawSamples.slice(-MAX_RECENT_REQUESTS))
      : rawSamples;
    const seenKeys = new Set();
    const sampleFloor = publishedAt - SPEED_SAMPLE_WINDOW_MS;
    for (const row of sourceSamples) {
      if (!validRecentRequest(row)) { sanitized.add('sample_format'); continue; }
      if (row[2] > max) { sanitized.add('sample_tokens'); continue; }
      if (row[1] < sampleFloor || row[1] > publishedAt) { sanitized.add('sample_time'); continue; }
      if (seenKeys.has(row[0])) { sanitized.add('duplicate_sample_id'); continue; }
      seenKeys.add(row[0]);
      if (row[3] !== null && (row[3] > MAX_SAMPLE_TPS || row[2] < MIN_SPEED_SAMPLE_TOKENS || row[3] > row[2] * MAX_TPS_PER_TOKEN)) {
        sanitized.add('sample_tps');
        samples.push([row[0], row[1], row[2], null, row[4], row[5]]);
      } else {
        samples.push(row);
      }
    }
  } else if (rawSamples !== undefined) {
    sanitized.add('samples_type');
  }
  if (diag && sanitized.size) diag.sanitized = [...sanitized];
  return { accountId, deviceGuid: packet.deviceGuid, publishedAt, timeZone, hours, daily, samples };
}

function topLabel(rows, index) {
  const totals = new Map();
  for (const row of rows) if (row[index]) sum(totals, row[index], row[2]);
  let title = null, highest = -Infinity;
  for (const [label, tokens] of totals) {
    if (tokens > highest || (tokens === highest && label.localeCompare(title) < 0)) {
      title = label;
      highest = tokens;
    }
  }
  return title;
}

function samplePoint(rows) {
  let submittedAt = 0, deltaTokens = 0, sumTps = 0, speedCount = 0;
  for (const row of rows) {
    submittedAt = Math.max(submittedAt, row[1]);
    deltaTokens = Math.min(Number.MAX_SAFE_INTEGER, deltaTokens + row[2]);
    if (row[3] !== null) {
      sumTps += row[3];
      speedCount++;
    }
  }
  return { submittedAt, deltaTokens, avgTps: speedCount ? sumTps / speedCount : null };
}

function recentStats(rows, at) {
  const grouped = new Map();
  const recent = rows.filter(row => row[1] > at - RECENT_STATS_MS && row[1] <= at);
  for (const row of recent) {
    const slot = Math.floor(row[1] / 10_000) * 10_000;
    if (!grouped.has(slot)) grouped.set(slot, []);
    grouped.get(slot).push(row);
  }
  return { topModel: topLabel(recent, 4), topCli: topLabel(recent, 5),
    points: [...grouped].sort((a, b) => a[0] - b[0]).slice(-30).map(([, rows]) => samplePoint(rows)) };
}

function aggregateBestSpeeds(rows, hourlyFrom, cutoff, midnight, at, withIds = false) {
  const grouped = new Map();
  for (const row of rows) {
    if (row[1] < hourlyFrom || row[1] > at) continue;
    const slot = Math.floor(row[1] / 10_000) * 10_000;
    if (!grouped.has(slot)) grouped.set(slot, []);
    grouped.get(slot).push(row);
  }
  let hourly, calendar, hourlyIds, calendarIds;
  for (const rows of grouped.values()) {
    const point = samplePoint(rows);
    if (!qualifyingSpeed(point)) continue;
    const inHourly = point.submittedAt < cutoff && point.avgTps > (hourly?.avgTps ?? 0);
    const inCalendar = point.submittedAt >= midnight && point.avgTps > (calendar?.avgTps ?? 0);
    if (!inHourly && !inCalendar) continue;
    const best = { ...point, topModel: topLabel(rows, 4), topCli: topLabel(rows, 5) };
    if (inHourly) {
      hourly = best;
      if (withIds) hourlyIds = rows.map(row => row[0]);
    }
    if (inCalendar) {
      calendar = best;
      if (withIds) calendarIds = rows.map(row => row[0]);
    }
  }
  return withIds ? [[hourly, hourlyIds], [calendar, calendarIds]] : [hourly, calendar];
}

function combinedSpeedIntact(row, entry, fresh) {
  for (const [guid, sampleIds] of entry.sourceSamples) {
    if (!row.devices.has(guid)) return false;
    if (!fresh.has(guid)) continue;
    const present = new Set(fresh.get(guid).map(sample => sample[0]));
    if (!sampleIds.every(id => present.has(id))) return false;
  }
  return true;
}

function capStoredRecent(row) {
  let total = 0;
  for (const device of row.devices.values()) total += device.recentSamples?.length ?? 0;
  if (total <= MAX_STORED_RECENT_SAMPLES) return total > 0;
  const tagged = [];
  for (const device of row.devices.values()) {
    if (!device.recentSamples) continue;
    for (const sample of device.recentSamples) tagged.push([device, sample]);
    device.recentSamples = undefined;
  }
  tagged.sort((left, right) => right[1][1] - left[1][1]);
  for (let i = 0; i < MAX_STORED_RECENT_SAMPLES && i < tagged.length; i++) {
    const [device, sample] = tagged[i];
    if (!device.recentSamples) device.recentSamples = [];
    device.recentSamples.push(sample);
  }
  return true;
}

function compareReceipt(previous, receivedAt, sequence = 0) {
  return receivedAt - previous.receivedAt || sequence - previous.sequence;
}

function compareUpload(previous, publishedAt, receivedAt, sequence = 0) {
  return publishedAt - previous.publishedAt || compareReceipt(previous, receivedAt, sequence);
}

function summarizeDevice(packet, receivedAt, sequence = 0) {
  const { hours, publishedAt } = packet;
  const firstHour = hours[0]?.[0] ?? 0;
  const storage = new ArrayBuffer(hours.length * (Float64Array.BYTES_PER_ELEMENT + Uint16Array.BYTES_PER_ELEMENT));
  const tokens = new Float64Array(storage, 0, hours.length);
  const hourOffsets = new Uint16Array(storage, tokens.byteLength, hours.length);
  for (let i = 0; i < hours.length; i++) {
    hourOffsets[i] = (hours[i][0] - firstHour) / HOUR_MS;
    tokens[i] = hours[i][1];
  }
  return { publishedAt, receivedAt, sequence, firstHour, hourOffsets, tokens };
}

function validSpeedInWindow(speed, index, hourlyFrom, cutoff, midnight, at) {
  if (!speed || !(speed.avgTps > 0)) return false;
  return index === 0
    ? speed.submittedAt >= hourlyFrom && speed.submittedAt < cutoff
    : speed.submittedAt >= midnight && speed.submittedAt <= at;
}

function fasterSpeed(left, right) {
  if (!left) return right;
  if (!right) return left;
  return right.avgTps > left.avgTps ? right : left;
}

function oldestDeviceKey(devices) {
  let oldestKey, oldest;
  for (const [guid, device] of devices) {
    if (!oldest || compareUpload(oldest, device.publishedAt, device.receivedAt, device.sequence) < 0) {
      oldestKey = guid;
      oldest = device;
    }
  }
  return [oldestKey, oldest];
}

function recordDevice(row, packet, receivedAt, sequence) {
  const previous = row.devices.get(packet.deviceGuid);
  if (previous && compareUpload(previous, packet.publishedAt, receivedAt, sequence) < 0) return null;
  let evicted = false;
  if (!previous && row.devices.size >= MAX_DEVICES_PER_ACCOUNT) {
    const [oldestKey, oldest] = oldestDeviceKey(row.devices);
    if (compareUpload(oldest, packet.publishedAt, receivedAt, sequence) < 0) return null;
    row.devices.delete(oldestKey);
    evicted = true;
  }
  const summary = summarizeDevice(packet, receivedAt, sequence);
  row.devices.set(packet.deviceGuid, summary);
  return { summary, evicted };
}

function usageScores(devices, cutoff, midnight) {
  const scores = new Float64Array(usageBoardCount);
  const calendarStart = midnight - 29 * dayMs;
  for (const { firstHour, hourOffsets, tokens } of devices.values()) {
    for (let i = 0; i < tokens.length; i++) {
      const at = firstHour + hourOffsets[i] * HOUR_MS;
      const age = cutoff - at;
      if (age > 0 && age <= 720 * HOUR_MS) {
        scores[2] += tokens[i];
        if (age <= 168 * HOUR_MS) scores[1] += tokens[i];
        if (age <= 24 * HOUR_MS) scores[0] += tokens[i];
      }
      if (age >= 0 && at >= calendarStart) {
        scores[5] += tokens[i];
        if (at >= midnight - 6 * dayMs) scores[4] += tokens[i];
        if (at >= midnight) scores[3] += tokens[i];
      }
    }
  }
  return scores;
}

function usageCurve(row, dates, lastHour) {
  const start = dates[0].at;
  const tokens = new Float64Array(dates.length);
  for (const device of row.devices.values()) {
    for (let i = 0; i < device.tokens.length; i++) {
      const at = device.firstHour + device.hourOffsets[i] * HOUR_MS;
      if (at >= start && at <= lastHour) tokens[Math.floor((at - start) / dayMs)] += device.tokens[i];
    }
  }
  return dates.map((point, i) => ({ ...point, tokens: tokens[i] }));
}

export function leaderboardSnapshotForMode({ calendar, ...hourly }, mode) {
  if (mode !== 'calendar') return hourly;
  if (calendar) return { ...hourly, ...calendar, mode };
}

function normalizeRankNote(value, fallbackColor = '') {
  if (typeof value === 'string') return value ? { text: value, color: typeof fallbackColor === 'string' ? fallbackColor : '' } : null;
  if (value && typeof value === 'object' && typeof value.text === 'string' && value.text) {
    return { text: value.text, color: typeof value.color === 'string' ? value.color : '' };
  }
  return null;
}

export function createTokensRankings(bans = new Map(), { notesEnabled: initialNotesEnabled = true, notes: initialNotes = new Map() } = {}) {
  let version = 0, snapshot, lastHourCutoff, lastMidnight;
  let notesEnabled = initialNotesEnabled !== false;
  const notes = new Map();
  for (const [id, value] of initialNotes ?? []) {
    const entry = normalizeRankNote(value);
    if (entry) notes.set(id, entry);
  }
  const accounts = new Map();
  const accountsWithRecent = new Set();
  const leaders = boardLimits.map(() => []);
  const dirty = boardLimits.map(() => false);
  const score = (row, board) => board < usageBoardCount ? row.scores[board] : row.speeds[board - usageBoardCount]?.avgTps ?? 0;

  function isVisibleLeader(accountId) {
    for (const board of leaders) {
      const limit = Math.min(board.length, publicLimit);
      for (let i = 0; i < limit; i++) if (board[i].id === accountId) return true;
    }
    return false;
  }

  function setBan(accountId, banned, sequence, evict = banned) {
    bans.set(accountId, { banned, sequence });
    if (banned) notes.delete(accountId);
    const existing = accounts.get(accountId);
    const removed = evict && accounts.delete(accountId);
    if (removed) {
      accountsWithRecent.delete(existing);
      dirty.fill(true);
    }
    return removed;
  }

  function setNotesEnabled(nextEnabled) {
    const target = Boolean(nextEnabled);
    if (target === notesEnabled) return false;
    notesEnabled = target;
    return true;
  }

  function setNote(accountId, note, noteColor = '') {
    const next = normalizeRankNote(note, noteColor);
    const previous = notes.get(accountId);
    if ((previous?.text ?? '') === (next?.text ?? '') && (previous?.color ?? '') === (next?.color ?? '')) return false;
    if (next) notes.set(accountId, next);
    else notes.delete(accountId);
    return notesEnabled && isVisibleLeader(accountId);
  }

  function updateLeaders() {
    const kept = new Set();
    for (const [board, limit] of boardLimits.entries()) {
      if (dirty[board]) {
        leaders[board] = Array.from(accounts.values()).filter(row => score(row, board) > 0)
          .sort((left, right) => score(right, board) - score(left, board) ||
            left.username.localeCompare(right.username) || left.id - right.id).slice(0, limit);
      }
      for (const row of leaders[board]) kept.add(row.id);
    }
    const speedWinners = [new Set(leaders[hourlySpeedIndex]), new Set(leaders[calendarSpeedIndex])];
    for (const [id, row] of accounts) {
      if (!kept.has(id)) {
        accounts.delete(id);
        accountsWithRecent.delete(row);
      } else for (const [index, winners] of speedWinners.entries()) if (!winners.has(row)) row.speeds[index] = undefined;
    }
    dirty.fill(false);
  }

  function expireSpeeds(from, index) {
    const board = usageBoardCount + index;
    for (const row of leaders[board]) {
      const speed = row.speeds[index];
      if (speed && speed.submittedAt < from) {
        row.speeds[index] = undefined;
        dirty[board] = true;
      }
    }
  }

  function updateAccounts(entries, at, cutoff, midnight) {
    const hourlyFrom = cutoff - dayMs;
    const windowRolled = cutoff !== lastHourCutoff || midnight !== lastMidnight;
    expireSpeeds(hourlyFrom, 0);
    if (cutoff !== lastHourCutoff) {
      for (const row of leaders[calendarSpeedIndex]) {
        const speed = row.speeds[1];
        if (speed.submittedAt < hourlyFrom || speed.submittedAt >= cutoff || speed.avgTps <= score(row, hourlySpeedIndex)) continue;
        row.speeds[0] = speed;
        dirty[hourlySpeedIndex] = true;
      }
      lastHourCutoff = cutoff;
    }
    lastMidnight = midnight;
    expireSpeeds(midnight, 1);
    const touched = new Map();
    const earliest = cutoff - RANKING_HOURS.at(-1) * HOUR_MS;
    const recentFrom = at - RECENT_STATS_MS;
    for (const { account, packet, receivedAt, sequence, pluginVersion } of entries) {
      const ban = bans.get(account.id);
      // Uploads queued before a ban or unban must not restore an evicted account.
      if ((ban && (ban.banned || !(sequence > ban.sequence))) || packet.publishedAt < earliest) continue;
      let row = accounts.get(account.id);
      if (!row) {
        row = { id: account.id, username: account.username, devices: new Map(), scores: new Float64Array(usageBoardCount), speeds: [], combinedSpeeds: [] };
        accounts.set(account.id, row);
      }
      const recorded = recordDevice(row, packet, receivedAt, sequence);
      if (!recorded) continue;
      const { summary: accepted } = recorded;
      let recent = packet.samples.filter(sample => sample[1] > recentFrom && sample[1] <= at);
      if (recent.length > MAX_STORED_RECENT_SAMPLES) {
        recent = recent.slice().sort((left, right) => right[1] - left[1]).slice(0, MAX_STORED_RECENT_SAMPLES);
      }
      if (recent.length) accepted.recentSamples = recent;
      const deviceSpeeds = aggregateBestSpeeds(packet.samples, hourlyFrom, cutoff, midnight, at);
      if (deviceSpeeds[0] || deviceSpeeds[1]) accepted.speeds = deviceSpeeds;
      let fresh = touched.get(row);
      if (!fresh) touched.set(row, fresh = new Map());
      fresh.set(packet.deviceGuid, packet.samples);
      if (!row.latest || compareReceipt(row.latest, receivedAt, accepted.sequence) >= 0) {
        if (row.username !== account.username) dirty.fill(true);
        row.username = account.username;
        row.latest = { receivedAt, sequence: accepted.sequence, pluginVersion };
      }
    }
    for (const [row, fresh] of touched) {
      const recentSamples = [];
      const seenRecent = new Set();
      for (const [deviceGuid, device] of row.devices) {
        if (device.publishedAt < earliest) {
          row.devices.delete(deviceGuid);
          continue;
        }
        if (device.speeds) {
          if (validSpeedInWindow(device.speeds[1], 0, hourlyFrom, cutoff, midnight, at)) {
            device.speeds[0] = fasterSpeed(device.speeds[0], device.speeds[1]);
          }
          if (!validSpeedInWindow(device.speeds[0], 0, hourlyFrom, cutoff, midnight, at)) device.speeds[0] = undefined;
          if (!validSpeedInWindow(device.speeds[1], 1, hourlyFrom, cutoff, midnight, at)) device.speeds[1] = undefined;
          if (!device.speeds[0] && !device.speeds[1]) device.speeds = undefined;
        }
        if (!device.recentSamples) continue;
        const live = device.recentSamples.filter(sample => sample[1] > recentFrom && sample[1] <= at);
        if (live.length) {
          device.recentSamples = live;
          for (const sample of live) {
            if (seenRecent.has(sample[0])) continue;
            seenRecent.add(sample[0]);
            recentSamples.push(sample);
          }
        } else {
          device.recentSamples = undefined;
        }
      }
      if (capStoredRecent(row)) accountsWithRecent.add(row);
      else accountsWithRecent.delete(row);
      const scores = usageScores(row.devices, cutoff, midnight);
      for (let i = 0; i < scores.length; i++) if (scores[i] !== row.scores[i]) dirty[i] = true;
      row.scores = scores;
      let newest;
      for (const device of row.devices.values()) {
        if (!newest || compareUpload(newest, device.publishedAt, device.receivedAt, device.sequence) > 0) newest = device;
      }
      row.submittedAt = newest.publishedAt;
      // Deduplicate speed samples across devices in this round before aggregating.
      let samples;
      const sampleOwners = new Map();
      if (fresh.size === 1) samples = fresh.values().next().value;
      else {
        samples = [];
        const seenSamples = new Set();
        for (const [guid, list] of fresh) {
          for (const sample of list) {
            if (seenSamples.has(sample[0])) continue;
            seenSamples.add(sample[0]);
            sampleOwners.set(sample[0], guid);
            samples.push(sample);
          }
        }
      }
      row.recent = recentStats(recentSamples, at);
      if (row.combinedSpeeds[1]) {
        const entry = row.combinedSpeeds[1];
        if (!combinedSpeedIntact(row, entry, fresh)) row.combinedSpeeds[1] = undefined;
        else {
          if (validSpeedInWindow(entry.speed, 0, hourlyFrom, cutoff, midnight, at)) {
            if (!row.combinedSpeeds[0] || entry.speed.avgTps > row.combinedSpeeds[0].speed.avgTps) {
              row.combinedSpeeds[0] = entry;
            }
          }
          if (!validSpeedInWindow(entry.speed, 1, hourlyFrom, cutoff, midnight, at)) row.combinedSpeeds[1] = undefined;
        }
      }
      if (row.combinedSpeeds[0]) {
        const entry = row.combinedSpeeds[0];
        if (!combinedSpeedIntact(row, entry, fresh) || !validSpeedInWindow(entry.speed, 0, hourlyFrom, cutoff, midnight, at)) {
          row.combinedSpeeds[0] = undefined;
        }
      }
      const mergedWithIds = aggregateBestSpeeds(samples, hourlyFrom, cutoff, midnight, at, fresh.size > 1);
      const mergedSpeeds = fresh.size > 1 ? [mergedWithIds[0][0], mergedWithIds[1][0]] : mergedWithIds;
      if (fresh.size > 1) {
        const freshSingle = [undefined, undefined];
        for (const guid of fresh.keys()) {
          const device = row.devices.get(guid);
          if (!device?.speeds) continue;
          freshSingle[0] = fasterSpeed(freshSingle[0], device.speeds[0]);
          freshSingle[1] = fasterSpeed(freshSingle[1], device.speeds[1]);
        }
        for (let index = 0; index < 2; index++) {
          const [merged, ids] = mergedWithIds[index];
          if (!merged || !ids?.length || merged.avgTps <= (freshSingle[index]?.avgTps ?? 0)) continue;
          if (!row.combinedSpeeds[index] || merged.avgTps > row.combinedSpeeds[index].speed.avgTps) {
            const sourceSamples = new Map();
            for (const id of ids) {
              const owner = sampleOwners.get(id);
              if (!owner) continue;
              let list = sourceSamples.get(owner);
              if (!list) sourceSamples.set(owner, list = []);
              list.push(id);
            }
            if (sourceSamples.size > 1) row.combinedSpeeds[index] = { speed: merged, sourceSamples };
          }
        }
      }
      const speeds = [mergedSpeeds[0], mergedSpeeds[1]];
      for (const device of row.devices.values()) {
        if (!device.speeds) continue;
        speeds[0] = fasterSpeed(speeds[0], device.speeds[0]);
        speeds[1] = fasterSpeed(speeds[1], device.speeds[1]);
      }
      for (let index = 0; index < 2; index++) {
        if (row.combinedSpeeds[index]) speeds[index] = fasterSpeed(speeds[index], row.combinedSpeeds[index].speed);
      }
      for (const [index, speed] of speeds.entries()) {
        const board = usageBoardCount + index;
        const previousSpeed = row.speeds[index];
        const nextScore = speed?.avgTps ?? 0;
        const prevScore = score(row, board);
        if (nextScore === prevScore && speed?.submittedAt === previousSpeed?.submittedAt) continue;
        const currentLeaders = leaders[board];
        if (!dirty[board] && currentLeaders.length >= boardLimits[board]) {
          const cutoffScore = score(currentLeaders.at(-1), board);
          if (prevScore < cutoffScore && nextScore < cutoffScore) continue;
        }
        dirty[board] = true;
      }
      row.speeds = speeds;
    }
    if (windowRolled) {
      for (const row of accounts.values()) {
        if (touched.has(row)) continue;
        for (const [deviceGuid, device] of row.devices) {
          if (device.publishedAt < earliest) row.devices.delete(deviceGuid);
        }
        const scores = usageScores(row.devices, cutoff, midnight);
        for (let i = 0; i < scores.length; i++) if (scores[i] !== row.scores[i]) dirty[i] = true;
        row.scores = scores;
      }
    }
    for (const row of [...accountsWithRecent]) {
      if (touched.has(row)) continue;
      if (!accounts.has(row.id)) {
        accountsWithRecent.delete(row);
        continue;
      }
      const recentSamples = [];
      const seenRecent = new Set();
      for (const device of row.devices.values()) {
        if (!device.recentSamples) continue;
        const live = device.recentSamples.filter(sample => sample[1] > recentFrom && sample[1] <= at);
        if (live.length) {
          device.recentSamples = live;
          for (const sample of live) {
            if (seenRecent.has(sample[0])) continue;
            seenRecent.add(sample[0]);
            recentSamples.push(sample);
          }
        } else {
          device.recentSamples = undefined;
        }
      }
      row.recent = recentStats(recentSamples, at);
      if (!recentSamples.length) accountsWithRecent.delete(row);
    }
    if (touched.size || dirty.includes(true)) updateLeaders();
  }

  function publish(entries, at, intervals, visibleLimit = usageLimit) {
    const cutoffAt = hourStart(at), nextAt = cutoffAt + intervals.publishMs;
    const midnight = leaderboardDayStart(leaderboardDay(at));
    updateAccounts(entries, at, cutoffAt, midnight);

    const boards = {}, calendarBoards = {};
    const dateDetails = new Map(), hourDetails = new Map();
    const calendarDates = Array.from({ length: 30 }, (_, i) => {
      const at = midnight - (29 - i) * dayMs;
      return { at, day: leaderboardDay(at), complete: true };
    });
    const hourlyDates = Array.from({ length: 30 }, (_, i) => {
      const at = cutoffAt - (30 - i) * dayMs;
      return { at, day: leaderboardDay(at + dayMs - 1), complete: true };
    });

    function details(row, byDate) {
      const cache = byDate ? dateDetails : hourDetails;
      if (cache.has(row)) return cache.get(row);
      const curve = byDate ? usageCurve(row, calendarDates, cutoffAt) : usageCurve(row, hourlyDates, cutoffAt - HOUR_MS);
      cache.set(row, curve);
      return curve;
    }

    function usageRows(board, count, byDate) {
      return leaders[board].slice(0, visibleLimit).map((row, i) => {
        const entry = notesEnabled ? notes.get(row.id) : undefined;
        return {
          rank: i + 1, username: row.username, submittedAt: row.submittedAt, lastUploadAt: row.latest.receivedAt,
          ...(row.latest.pluginVersion && { pluginVersion: row.latest.pluginVersion }),
          complete: true, recent: row.recent, tokens: row.scores[board],
          ...(count > 1 && { daily: details(row, byDate).slice(-count) }),
          ...(entry ? { note: entry.text, ...(entry.color ? { noteColor: entry.color } : {}) } : {})
        };
      });
    }

    for (const [index, hours] of RANKING_HOURS.entries()) {
      const count = hours / 24;
      boards[hours] = { hours, cutoffAt, nextAt, windowStart: cutoffAt - hours * HOUR_MS,
        rows: usageRows(index, count, false) };
      calendarBoards[hours] = { hours, cutoffAt: at, nextAt: at + intervals.publishMs,
        windowStart: midnight - (count - 1) * dayMs, rows: usageRows(index + RANKING_HOURS.length, count, true) };
    }
    function speedBoard(board, windowStart, cutoffAt) {
      const index = board - usageBoardCount;
      return { windowStart, cutoffAt, rows: leaders[board].map((row, i) => {
        const entry = notesEnabled ? notes.get(row.id) : undefined;
        return {
          rank: i + 1, username: row.username, ...row.speeds[index], lastUploadAt: row.latest.receivedAt,
          ...(entry ? { note: entry.text, ...(entry.color ? { noteColor: entry.color } : {}) } : {})
        };
      }) };
    }
    boards[0] = speedBoard(hourlySpeedIndex, cutoffAt - dayMs, cutoffAt);
    calendarBoards[0] = speedBoard(calendarSpeedIndex, midnight, at);
    snapshot = { version: ++version, serverTime: at, refreshAt: at + intervals.readMs, cutoffAt, nextAt, notesEnabled, boards,
      calendar: { cutoffAt: at, nextAt: at + intervals.publishMs, boards: calendarBoards } };
    return snapshot;
  }
  return { publish, setBan, setNote, setNotesEnabled, snapshot: () => snapshot };
}

export function createPacketReceiver(buffer, maxTokens, reply, flushMs = 1000) {
  let pending = [], timer;

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const batch = pending;
    pending = [];
    const accepted = buffer.appendBatch(batch.map(({ entry }) => entry));
    reply(batch.map(({ id, sanitized }, index) => accepted[index]
      ? { id, accepted: true, ...(sanitized ? { sanitized } : {}) }
      : { id, accepted: false, reason: 'busy' }));
  }

  return ({ id, raw, account, at, pluginVersion }) => {
    const diag = {};
    const packet = validatePacket(raw, account.id, at, maxTokens, diag);
    if (!packet) {
      reply([{ id, accepted: false, reason: 'invalid', ...(diag.reason ? { detail: diag.reason } : {}) }]);
      return;
    }
    pending.push({ id, sanitized: diag.sanitized, entry: { account, packet, receivedAt: at, sequence: id, pluginVersion } });
    if (pending.length === 32) flush();
    else if (pending.length === 1) timer = setTimeout(flush, flushMs);
  };
}

if (parentPort && workerData?.mode === 'validate') {
  const receive = createPacketReceiver(openPacketBuffer(workerData.buffer),
    workerData.maxTokens, results => parentPort.postMessage(results), workerData.flushMs);
  parentPort.on('message', receive);
}

if (parentPort && workerData?.mode === 'rank') {
  const buffer = openPacketBuffer(workerData.buffer);
  const rankings = createTokensRankings(workerData.bans, {
    notesEnabled: workerData.notesEnabled,
    notes: workerData.notes
  });
  const encoder = new TextEncoder();
  let published = false;
  parentPort.on('message', ({ at, takePackets, changes = [], noteChanges = [], notesEnabled }) => {
    let needsPublish = !published || takePackets;
    for (const [accountId, { banned, sequence, evict }] of changes) {
      if (rankings.setBan(accountId, banned, sequence, evict)) needsPublish = true;
    }
    if (typeof notesEnabled === 'boolean' && rankings.setNotesEnabled(notesEnabled)) needsPublish = true;
    for (const [accountId, note] of noteChanges) {
      if (rankings.setNote(accountId, note)) needsPublish = true;
    }
    if (!needsPublish) {
      parentPort.postMessage({ unchanged: true });
      return;
    }
    const entries = takePackets ? buffer.take() : [];
    const snapshot = rankings.publish(entries, at, workerData.intervals, publicLimit);
    published = true;
    const hourly = encoder.encode(JSON.stringify(leaderboardSnapshotForMode(snapshot, 'hourly')));
    const calendar = encoder.encode(JSON.stringify(leaderboardSnapshotForMode(snapshot, 'calendar')));
    parentPort.postMessage({ hourly, calendar }, [hourly.buffer, calendar.buffer]);
  });
}
