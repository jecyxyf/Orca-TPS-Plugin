import { addTimedOutput, averageSpeed, emptyTiming, timedOutput, countUsageRecord, emptyUsageCounters, HOUR_MS, USAGE_COUNTER, usageCounterTokens } from './leaderboard_stats.mjs';

const WINDOWS = [['today', 1], ['week', 7], ['month', 30], ['year', 365]];
const ROW_LIMIT = 30;
const SPEED_ROW_LIMIT = 10;
// A model needs this many timed requests in a window before it is ranked by speed.
const SPEED_MIN_SAMPLES = 5;

const dayMs = 24 * HOUR_MS;

export const RETENTION_DAYS = 370;

const CALENDAR_CACHE = new Map();
const MAX_CALENDAR_CACHE = 64;

export function calendarFor(timeZone) {
  const key = timeZone === undefined ? null : typeof timeZone === 'string' ? timeZone : undefined;
  if (key !== undefined) {
    const cached = CALENDAR_CACHE.get(key);
    if (cached) return cached;
  }
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit', minute: '2-digit', second: '2-digit'
  });
  const resolved = formatter.resolvedOptions().timeZone;
  const existing = CALENDAR_CACHE.get(resolved);
  if (existing) {
    if (key !== undefined && key !== resolved && CALENDAR_CACHE.size < MAX_CALENDAR_CACHE) CALENDAR_CACHE.set(key, existing);
    return existing;
  }
  const periods = new Map();
  const intactCache = new Map();
  const MAX_TS_CACHE = 16_384;
  const periodMs = 15 * 60_000;

  function resolve(at) {
    let year = '', month = '', day = '', minute = 0, second = 0;
    for (const part of formatter.formatToParts(at)) {
      if (part.type === 'year') year = part.value;
      else if (part.type === 'month') month = part.value;
      else if (part.type === 'day') day = part.value;
      else if (part.type === 'minute') minute = Number(part.value);
      else if (part.type === 'second') second = Number(part.value);
    }
    return { day: `${year}-${month}-${day}`, hour: at - minute * 60_000 - second * 1000 - at % 1000 };
  }

  // Requests in a scan usually share a quarter-hour. Check both ends before
  // reusing the local day and hour, including fractional offsets and DST changes.
  function local(at) {
    if (!Number.isSafeInteger(at) || at < 0 || at >= 8_640_000_000_000_000) return resolve(at);
    const start = at - at % periodMs;
    const hit = periods.get(start);
    if (hit !== undefined) return hit ?? resolve(at);
    const first = resolve(start), last = resolve(start + periodMs - 1);
    const stable = first.hour === last.hour && first.day === last.day ? first : null;
    if (periods.size >= MAX_TS_CACHE) periods.clear();
    periods.set(start, stable);
    return stable ?? resolve(at);
  }

  const calendar = Object.freeze({
    timeZone: resolved,
    day(at) { return local(at).day; },
    dayAgo(at, days) {
      return new Date(Date.parse(this.day(at) + 'T00:00:00Z') - days * dayMs).toISOString().slice(0, 10);
    },
    hour(at) { return local(at).hour; },
    intactHour(at) {
      const hourAligned = Number.isSafeInteger(at) && at % HOUR_MS === 0;
      if (hourAligned) {
        const hit = intactCache.get(at);
        if (hit !== undefined) return hit;
      }
      const value = this.hour(at) === this.hour(at + HOUR_MS - 1);
      if (hourAligned) {
        if (intactCache.size >= MAX_TS_CACHE) intactCache.clear();
        intactCache.set(at, value);
      }
      return value;
    }
  });
  if (CALENDAR_CACHE.size >= MAX_CALENDAR_CACHE) CALENDAR_CACHE.clear();
  CALENDAR_CACHE.set(resolved, calendar);
  if (key !== undefined && key !== resolved) CALENDAR_CACHE.set(key, calendar);
  return calendar;
}

const timingKey = (day, at, project, provider, model) => JSON.stringify([day, at, project, provider, model]);

// Rebuild this per-device index from retained details only once. Normal scans
// apply committed changes to it, including negative entries for corrections.
export function createTimingIndex(calendar, records) {
  const index = new Map();
  function update(record, direction) {
    const sample = timedOutput(record);
    if (!sample) return;
    const day = calendar.day(record.completedAt);
    for (const at of [0, calendar.hour(record.completedAt)]) {
      const key = timingKey(day, at, record.cwd ?? record.project ?? '', record.provider, record.model ?? '');
      const timing = index.get(key) ?? emptyTiming();
      addTimedOutput(timing, sample, direction);
      if (timing.samples > 0) index.set(key, timing);
      else index.delete(key);
    }
  }
  for (const record of records) update(record, 1);
  return {
    timeZone: calendar.timeZone, update,
    get: row => index.get(timingKey(row.day, row.at, row.project, row.provider, row.model))
  };
}

export function makePersonalPacket(db, publishedAt) {
  const calendar = db.calendar;
  const oldest = calendar.dayAgo(publishedAt, RETENTION_DAYS - 1);
  const maxima = new Map();
  for (const row of db.details(publishedAt - 3 * dayMs)) {
    const speed = row.tokensPerSecond;
    if (!(Number.isFinite(speed) && speed > 0)) continue;
    const hour = calendar.hour(row.completedAt);
    const previous = maxima.get(hour);
    if (!previous || speed > previous.tokensPerSecond ||
        (speed === previous.tokensPerSecond && previous.estimated && !row.isEstimatedSpeed)) {
      maxima.set(hour, { hour, day: calendar.day(row.completedAt), tokensPerSecond: speed, estimated: !!row.isEstimatedSpeed });
    }
  }
  const index = db.timingIndex?.(calendar);
  const rows = kind => db.buckets(kind, oldest).map(row => {
    const timing = index?.get(row);
    return timing ? { ...row, timing: { ...timing } } : row;
  });
  return { deviceGuid: db.deviceGuid, publishedAt, timeZone: calendar.timeZone,
    days: rows(0), hours: rows(1), maxima: [...maxima.values()] };
}

// Hourly aggregates can only move intact when both time zones share the hour boundaries.
export function inStatisticsTimeZone(source, calendar) {
  if (source.calendar.timeZone === calendar.timeZone) return source;
  const hours = new Map(), days = new Map(), split = new Map();
  const atInfo = new Map();
  function add(map, day, at, project, provider, model, counters) {
    const key = `${day}\x1f${at}\x1f${provider}\x1f${model}\x1f${project}`;
    let entry = map.get(key);
    if (!entry) {
      entry = { day, at, project, provider, model, counters: emptyUsageCounters() };
      map.set(key, entry);
    }
    const target = entry.counters;
    for (let i = 0; i < target.length; i++) target[i] += counters[i];
  }
  function rebucket(day, hour, project, provider, model, counters) {
    add(hours, day, hour, project, provider, model, counters);
    add(days, day, 0, project, provider, model, counters);
  }

  let firstSplit = Infinity;
  for (const row of source.buckets(1)) {
    let info = atInfo.get(row.at);
    if (!info) {
      const intact = typeof calendar.intactHour === 'function'
        ? calendar.intactHour(row.at)
        : calendar.hour(row.at) === calendar.hour(row.at + HOUR_MS - 1);
      info = intact ? { intact: true, hour: calendar.hour(row.at), day: calendar.day(row.at) } : { intact: false };
      atInfo.set(row.at, info);
    }
    if (info.intact) {
      rebucket(info.day, info.hour, row.project, row.provider, row.model, row.counters);
    } else {
      split.set(`${row.at}\x1f${row.provider}\x1f${row.model}\x1f${row.project}`, { row, counted: emptyUsageCounters() });
      if (row.at < firstSplit) firstSplit = row.at;
    }
  }
  if (split.size) {
    for (const record of source.details(firstSplit)) {
      const project = record.cwd ?? record.project ?? '';
      const model = record.model ?? '';
      const hour = source.calendar.hour(record.completedAt);
      const data = split.get(`${hour}\x1f${record.provider}\x1f${model}\x1f${project}`);
      if (!data) continue;
      countUsageRecord(data.counted, record);
      const counters = countUsageRecord(emptyUsageCounters(), record);
      rebucket(calendar.day(record.completedAt), calendar.hour(record.completedAt), project, record.provider, model, counters);
    }
    if ([...split.values()].some(({ row, counted }) => row.counters.some((expected, i) =>
      Math.abs(expected - counted[i]) > Number.EPSILON * Math.max(1, Math.abs(expected)) * 32))) return;
  }
  const dayRows = [...days.values()];
  const hourRows = [...hours.values()];
  return {
    ...source,
    calendar,
    buckets: (kind, from = '') => {
      const list = kind === 0 ? dayRows : hourRows;
      return from ? list.filter(row => row.day >= from) : list;
    }
  };
}

function group(rows) {
  const byProvider = Object.create(null);
  for (const { provider, model, counters, timing } of rows) {
    const byModel = byProvider[provider] ??= Object.create(null);
    const cell = byModel[model] ??= emptyUsageCounters();
    if (timing) addTimedOutput(cell.timing ??= emptyTiming(), timing);
    for (let i = 0; i < cell.length; i++) cell[i] += counters[i];
  }
  return byProvider;
}

export function mergePersonalPackets(packets, timeZone, now = Date.now()) {
  return mergePackets(packets, timeZone, now);
}

// The collection replaces a device's arrays whenever its data changes. A heartbeat
// changes only publishedAt. Keep one result per collection, never across workers.
export function createPersonalMerger() {
  const cache = {};
  return (packets, zone, now = Date.now()) => mergePackets(packets, zone, now, cache);
}

function mergePackets(packets, timeZone, now, cache) {
  const sources = new Map();
  for (const packet of packets) {
    if (packet.timeZone !== timeZone || (sources.get(packet.deviceGuid)?.publishedAt ?? -1) >= packet.publishedAt) continue;
    sources.set(packet.deviceGuid, packet);
  }
  if (!sources.size) {
    if (cache) cache.last = null;
    return null;
  }
  const calendar = calendarFor(timeZone);
  const today = calendar.day(now), cutoffAt = calendar.hour(now);
  const selected = [...sources.values()];
  const updatedAt = selected.reduce((min, packet) => Math.min(min, packet.publishedAt), Infinity);
  const last = cache?.last;
  if (last && last.today === today && last.value.timeZone === timeZone && last.value.hourly.cutoffAt === cutoffAt &&
      last.selected.length === selected.length && selected.every((packet, index) => {
        const prior = last.selected[index];
        return packet.deviceGuid === prior.deviceGuid && packet.days === prior.days &&
          packet.hours === prior.hours && packet.maxima === prior.maxima;
      })) {
    if (last.value.updatedAt !== updatedAt) last.value = { ...last.value, updatedAt };
    return last.value;
  }
  const days = [], hours = [], maxima = [];
  for (const packet of selected) {
    for (const row of packet.days) days.push(row);
    for (const row of packet.hours) hours.push(row);
    for (const row of packet.maxima) maxima.push(row);
  }
  const ranges = [...WINDOWS, ['past365', 365]];
  const natural = Object.fromEntries(ranges.map(([key, span]) => {
    const from = key === 'year' ? today.slice(0, 4) + '-01-01' : calendar.dayAgo(now, span - 1);
    return [key, summarizeGroups([group(days.filter(row => row.day >= from && row.day <= today))])];
  }));
  const hourly = Object.fromEntries(WINDOWS.map(([key, span]) => [
    key, summarizeGroups([group(hours.filter(row => row.at >= cutoffAt - span * dayMs && row.at < cutoffAt))])
  ]));
  hourly.past365 = hourly.year;
  const fastest = rows => rows.sort((a, b) => b.tokensPerSecond - a.tokensPerSecond || Number(a.estimated) - Number(b.estimated))[0] ?? null;
  natural.today.maxSpeed = fastest(maxima.filter(row => row.day === today));
  hourly.today.maxSpeed = fastest(maxima.filter(row => row.hour >= cutoffAt - dayMs && row.hour < cutoffAt));
  const dayTotals = new Map();
  const firstDay = calendar.dayAgo(now, 364);
  for (const { day, counters } of days) {
    if (day < firstDay || day > today) continue;
    const total = dayTotals.get(day) ?? { day, tokens: 0, requests: 0 };
    total.requests += counters[USAGE_COUNTER.requests];
    total.tokens += usageCounterTokens(counters);
    dayTotals.set(day, total);
  }
  const value = { updatedAt, timeZone, progress: { done: sources.size, total: sources.size }, windows: natural,
    daily: [...dayTotals.values()].sort((a, b) => a.day.localeCompare(b.day)),
    hourly: { cutoffAt, ready: true, historyDays: RETENTION_DAYS, windows: hourly } };
  if (cache) cache.last = { today, selected, value };
  return value;
}

/** CC Switch's "real total": new input + output + cache writes + cache reads. */
export function realTokens(counters) {
  return counters.freshInput + counters.output + counters.cacheWrite + counters.cacheRead;
}

/** CC Switch's hit rate: cache reads over every input-side token. */
export function cacheHitRate(counters) {
  const cacheable = counters.freshInput + counters.cacheWrite + counters.cacheRead;
  return cacheable > 0 ? counters.cacheRead / cacheable : 0;
}

export function summarizeGroups(groups) {
  const totals = { requests: 0, freshInput: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const rows = new Map(), speeds = new Map();
  for (const byProvider of groups) {
    for (const [provider, byModel] of Object.entries(byProvider)) {
      for (const [model, cell] of Object.entries(byModel)) {
        addCounters(totals, cell);
        const key = `${provider}\u0000${model}`;
        const row = rows.get(key) ?? { provider, model, requests: 0, freshInput: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
        addCounters(row, cell);
        rows.set(key, row);
        if (model) addSpeed(speeds, provider, model, cell);
      }
    }
  }
  const list = [...rows.values()].map(row => ({ ...row, tokens: realTokens(row) }))
    .sort((a, b) => b.tokens - a.tokens || b.requests - a.requests);
  const speed = rankSpeeds(speeds);
  return {
    ...totals,
    tokens: realTokens(totals),
    cacheHitRate: cacheHitRate(totals),
    rows: list.slice(0, ROW_LIMIT),
    hiddenRows: Math.max(0, list.length - ROW_LIMIT),
    speeds: speed.speeds,
    speedHidden: speed.hidden,
    speedSparse: speed.sparse
  };
}

/** Speed samples for one model, merged across agents; a cell without speed counters (older schema) adds nothing. */
function addSpeed(speeds, provider, model, cell) {
  const samples = cell[USAGE_COUNTER.speedSamples] ?? 0;
  if (!samples) return;
  const entry = speeds.get(model) ?? { model, samples: 0, sum: 0, estimated: 0, timing: emptyTiming(), providers: new Set() };
  entry.samples += samples;
  addTimedOutput(entry.timing, cell.timing);
  entry.sum += cell[USAGE_COUNTER.speedSum] ?? 0;
  entry.estimated += cell[USAGE_COUNTER.estimatedSpeedSamples] ?? 0;
  entry.providers.add(provider);
  speeds.set(model, entry);
}

/** Models ranked by timed output per second, fastest first; models with too few samples are counted, not ranked. */
function rankSpeeds(speeds) {
  const ranked = [];
  let sparse = 0;
  for (const entry of speeds.values()) {
    if (entry.samples < SPEED_MIN_SAMPLES) { sparse += 1; continue; }
    ranked.push({
      model: entry.model,
      tokensPerSecond: averageSpeed(entry.timing, entry.samples, entry.sum),
      samples: entry.samples,
      // Shown with ≈ when most of the samples are session-log estimates.
      estimated: entry.estimated * 2 >= entry.samples,
      providers: [...entry.providers].sort()
    });
  }
  ranked.sort((a, b) => b.tokensPerSecond - a.tokensPerSecond || b.samples - a.samples || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  return { speeds: ranked.slice(0, SPEED_ROW_LIMIT), hidden: Math.max(0, ranked.length - SPEED_ROW_LIMIT), sparse };
}

function addCounters(target, cell) {
  target.requests += cell[USAGE_COUNTER.requests];
  target.freshInput += cell[USAGE_COUNTER.freshInput];
  target.output += cell[USAGE_COUNTER.output];
  target.cacheRead += cell[USAGE_COUNTER.cacheRead];
  target.cacheWrite += cell[USAGE_COUNTER.cacheWrite];
}
