import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setImmediate as yieldToRequests, setTimeout as delay } from 'node:timers/promises';
import * as zlib from 'node:zlib';
import { defaultRoots, harnessFamily, normalizeComparePath, openCodeHarness, recentRecords, SESSION_HARNESSES } from './harnesses.mjs';
import { openReadonlyDatabase } from './sqlite.mjs';

// Changing the revision schedules a non-destructive rescan with the new counting rules.
const USAGE_REVISION = 'cc425';
const BACKFILL_BYTES = 16 * 1024 * 1024;

const MAX_LINE = 8 * 1024 * 1024;
const MAX_SESSION_LINE_BYTES = 64 * 1024 * 1024;
const MAX_GEMINI_JSON_BYTES = 64 * 1024 * 1024;
const MAX_SIDECAR_TEXT_BYTES = 4 * 1024 * 1024;
const PARTIAL_TAIL_GRACE_MS = 15_000;
const DESKTOP_MATCH_MS = 30_000;
const object = value => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const string = value => typeof value === 'string' && value.trim() ? value.trim() : null;
const shortText = value => typeof value === 'string' && value.length <= 256 ? string(value) : null;
const token = value => Number.isSafeInteger(value) && value > 0 ? value : 0;
const sha = text => createHash('sha256').update(text).digest('hex');

function json(text) {
  try { return object(JSON.parse(text)); } catch { return null; }
}

const EPOCH_UNIT_THRESHOLD = 100_000_000_000;

function epochMilliseconds(value, unit, numericStrings = false) {
  if (typeof value === 'string') {
    const text = numericStrings ? value.trim() : value;
    if (!numericStrings || !/^-?\d+(?:\.\d+)?$/.test(text)) return Date.parse(text);
    value = Number(text);
  }
  if (!Number.isFinite(value)) return NaN;
  return unit === 'milliseconds' ? value
    : Math.round(Math.abs(value) < EPOCH_UNIT_THRESHOLD ? value * 1000 : value);
}

function timestamp(value) {
  if (typeof value === 'number' && value <= 0) return null;
  const parsed = epochMilliseconds(value, 'auto');
  return Number.isFinite(parsed) ? parsed : null;
}

function makeRecord(provider, { id, sessionId, cwd, completedAt, model, input, output, cacheRead, cacheWrite,
  duration, firstToken }) {
  const freshInputTokens = token(input), outputTokens = token(output);
  const cacheReadTokens = token(cacheRead), cacheCreationTokens = token(cacheWrite);
  if (!id || !Number.isFinite(completedAt) || !(freshInputTokens || outputTokens || cacheReadTokens || cacheCreationTokens)) return null;
  const durationMs = estimatedLatencyMs(0, Math.round(duration)) ?? null;
  const firstTokenMs = durationMs > 0 && firstToken > 0 && firstToken < durationMs ? Math.round(firstToken) : null;
  const dataSource = `${provider}_session`;
  const { tokensPerSecond, isEstimatedSpeed } = computeSpeedMetrics({
    outputTokens, durationMs, firstTokenMs, dataSource
  });
  return { id, provider, sessionId: string(sessionId), cwd: string(cwd), completedAt, model: string(model) ?? 'unknown',
    freshInputTokens, outputTokens, cacheReadTokens, cacheCreationTokens,
    durationMs, firstTokenMs, tokensPerSecond, isEstimatedSpeed, dataSource };
}

async function list(directory) {
  return readdir(directory, { withFileTypes: true }).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return [];
    throw error;
  });
}

async function* walkLogTree(root, {
  maxDepth = Infinity, maxDirectories = Infinity, signal, onError, onLimit,
  deduplicate = false, countCanonical = false, newestFirst = false, skip, matches
} = {}) {
  const pending = [[root, 0]], seen = new Set();
  let visited = 0;
  while (pending.length) {
    if ((countCanonical ? seen.size : visited) >= maxDirectories) {
      onLimit?.();
      return;
    }
    signal?.throwIfAborted();
    const [directory, depth] = pending.pop();
    visited++;
    let entries;
    try {
      if (deduplicate) {
        const canonical = await realpath(directory);
        if (seen.has(canonical)) continue;
        seen.add(canonical);
        entries = await readdir(directory, { withFileTypes: true });
      } else entries = await list(directory);
    } catch (error) {
      if (!onError) throw error;
      onError(error);
      continue;
    }

    if (newestFirst) entries.sort((a, b) => b.name.localeCompare(a.name));
    const children = [];
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isFile() && matches(entry.name, file)) yield file;
      else if (entry.isDirectory() && !skip?.(entry.name)) {
        if (depth < maxDepth) children.push([file, depth + 1]);
        else onLimit?.();
      }
    }
    if (newestFirst) children.reverse();
    for (const child of children) pending.push(child);
  }
}

async function logFiles(directory, matches, depth, signal) {
  const files = [];
  for await (const file of walkLogTree(directory, { maxDepth: depth, signal, matches })) files.push(file);
  return files.sort();
}

async function metadata(file) {
  return stat(file, { bigint: true }).catch(error => {
    if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null;
    throw error;
  });
}

const version = value => value?.isFile() ? `${value.mtimeNs}:${value.ctimeNs}:${value.size}:${value.ino}` : '';

async function fileUnit(provider, file, cutoff, read, { companions = [], database = false } = {}) {
  const snapshot = async () => Promise.all([file, ...companions].map(metadata));
  const before = await snapshot();
  if (!before[0]?.isFile() || (!database && Number(before[0].mtimeMs) + 1000 < cutoff)) return null;
  const stamp = USAGE_REVISION + ':' + before.map(version).join('|');
  return {
    key: `harness:${provider}:${sha(file)}`,
    mtimeMs: Math.max(...before.map(item => Number(item?.mtimeMs ?? 0))),
    stamp,
    async read(pace) {
      const result = await read(file, Number(before[0].size), pace);
      const after = await snapshot();
      const unchanged = stamp === USAGE_REVISION + ':' + after.map(version).join('|');
      const stalePartial = unchanged && Number.isFinite(Number(before[0].mtimeMs)) &&
        Date.now() - Number(before[0].mtimeMs) >= PARTIAL_TAIL_GRACE_MS;
      return {
        records: result.records.filter(row => row && row.completedAt >= cutoff),
        complete: unchanged && (result.complete !== false || stalePartial)
      };
    }
  };
}

/** Reads the first `size` bytes through one reused buffer, so a long scan does not leave a trail of chunk buffers. */
async function* fileChunks(file, size, signal) {
  const handle = await open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(Math.min(size, 256 * 1024));
    for (let position = 0; position < size;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - position), position);
      if (!bytesRead) return;
      position += bytesRead;
      yield buffer.subarray(0, bytesRead);
    }
  } finally { await handle.close(); }
}

async function readJsonLines(file, bytes, consume, signal, pace) {
  return !bytes || readJsonChunks(fileChunks(file, bytes, signal), consume, { pace });
}

const COMPACT_STRING_BYTES = 4096;

/**
 * Rewrites a JSON line in place with every string longer than `limit` bytes replaced by "~". Tool output and
 * pasted files can make one line megabytes long; the session parsers only read short fields.
 */
function compactJson(bytes, limit) {
  let write = 0, read = 0;
  while (read < bytes.length) {
    const quote = bytes.indexOf(34, read), stop = quote < 0 ? bytes.length : quote + 1;
    write += bytes.copy(bytes, write, read, stop);
    if (quote < 0) break;
    let end = stop;
    for (;; end++) {
      end = bytes.indexOf(34, end);
      if (end < 0) end = bytes.length;
      let slashes = 0;
      while (bytes[end - 1 - slashes] === 92) slashes++;
      if (end === bytes.length || slashes % 2 === 0) break;
    }
    if (end - stop > limit) bytes[write++] = 126;
    else write += bytes.copy(bytes, write, stop, end);
    if (end < bytes.length) bytes[write++] = 34;
    read = end + 1;
  }
  return bytes.subarray(0, write);
}

/** Calls consume(row, lineOffset) for every JSON object line and reports whether the data ended on a whole row. */
async function readJsonChunks(chunks, consume, { compactAt = 0, maxLine = MAX_LINE, pace } = {}) {
  let carry = [], carried = 0, skipping = false, offset = 0, lineStart = 0;
  const parse = bytes => json((compactAt && bytes.length > compactAt ? compactJson(bytes, compactAt) : bytes).toString('utf8'));
  for await (const chunk of chunks) {
    let start = 0;
    for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
      const row = skipping || carried + end - start > maxLine ? null
        : parse(carried ? Buffer.concat([...carry, chunk.subarray(start, end)]) : chunk.subarray(start, end));
      if (row) {
        const pending = consume(row, lineStart);
        if (pending instanceof Promise) await pending;
      }
      carry = [];
      carried = 0;
      skipping = false;
      start = end + 1;
      lineStart = offset + start;
    }
    const tail = chunk.subarray(start);
    if (carried + tail.length > maxLine) [carry, carried, skipping] = [[], 0, true];
    else if (!skipping && tail.length) {
      carry.push(Buffer.from(tail));
      carried += tail.length;
    }
    offset += chunk.length;
    await pace?.(chunk.length);
  }
  const text = Buffer.concat(carry);
  if (!text.toString('utf8').trim()) return !skipping;
  const last = parse(text);
  if (last) await consume(last, lineStart);
  return Boolean(last);
}

async function readBoundedRegularFile(file, maxBytes, signal) {
  signal?.throwIfAborted();
  const linkInfo = await lstat(file);
  if (!linkInfo.isFile()) return null;
  if (linkInfo.size > maxBytes) return { tooLarge: true, text: null };
  const handle = await open(file, 'r');
  try {
    const fileInfo = await handle.stat();
    if (!fileInfo.isFile()) return null;
    if (fileInfo.size > maxBytes) return { tooLarge: true, text: null };
    const buffer = Buffer.allocUnsafe(fileInfo.size);
    let offset = 0;
    while (offset < buffer.length) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    return { tooLarge: false, text: buffer.subarray(0, offset).toString('utf8') };
  } finally {
    await handle.close();
  }
}

async function readGemini(file, bytes, signal, pace) {
  let sessionId = null, cwd = null;
  const messages = new Map();
  const upsert = msg => {
    if (!string(msg?.id)) return;
    messages.set(msg.id, msg.type === 'gemini' && msg.tokens
      ? { id: msg.id, model: msg.model, timestamp: msg.timestamp, tokens: msg.tokens } : null);
  };
  function update(row, replace = false) {
    sessionId = string(row.sessionId) ?? sessionId;
    cwd = string(row.cwd ?? row.projectPath ?? row.projectRoot) ?? cwd;
    if (!Array.isArray(row.messages)) return;
    if (replace) messages.clear();
    for (const msg of row.messages) upsert(msg);
  }
  let complete = true;
  if (file.endsWith('.json')) {
    if (bytes > MAX_GEMINI_JSON_BYTES) return { complete: true, records: [] };
    const loaded = await readBoundedRegularFile(file, MAX_GEMINI_JSON_BYTES, signal);
    if (!loaded || loaded.tooLarge) return { complete: Boolean(loaded?.tooLarge), records: [] };
    const doc = json(loaded.text);
    if (!doc) return { complete: false, records: [] };
    update(doc);
  } else {
    complete = await readJsonLines(file, bytes, row => {
      if (typeof row.$rewindTo === 'string') {
        let discard = !messages.has(row.$rewindTo);
        for (const id of messages.keys()) {
          if (id === row.$rewindTo) discard = true;
          if (discard) messages.delete(id);
        }
      } else if (string(row.id)) upsert(row);
      else if (object(row.$set)) update(row.$set, true);
      else if (string(row.sessionId)) update(row);
    }, signal, pace);
  }
  const records = [];
  for (const msg of messages.values()) {
    if (!msg) continue;
    const { input, output, cached, thoughts } = msg.tokens;
    records.push(makeRecord('gemini', {
      id: `gemini_session:${sessionId ?? 'unknown'}:${msg.id}`, sessionId, cwd, completedAt: timestamp(msg.timestamp),
      model: msg.model, input: Math.max(0, token(input) - token(cached)), output: token(output) + token(thoughts), cacheRead: cached
    }));
  }
  return { records, complete };
}

async function readGrok(file, bytes, signal, pace) {
  const directory = path.dirname(file);
  const sessionId = path.basename(directory);
  const summaryFile = await readBoundedRegularFile(path.join(directory, 'summary.json'), MAX_SIDECAR_TEXT_BYTES, signal).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const summary = json(summaryFile?.text ?? '');
  const cwd = summary?.info?.cwd, records = [];
  let eventIndex = 0;
  const complete = await readJsonLines(file, bytes, (row, offset) => {
    const update = row.params?.update;
    if (row.method !== '_x.ai/session/update' || !object(update?.usage) ||
        (update.sessionUpdate != null && update.sessionUpdate !== 'turn_completed')) return;
    const completedAt = timestamp(row.timestamp);
    if (completedAt === null) return;
    const prompt = string(update.prompt_id);
    const turn = prompt ?? `idx${eventIndex}`;
    eventIndex++;
    const models = Object.entries(object(update.usage.modelUsage) ?? {});
    if (!models.length) models.push(['unknown', update.usage]);
    for (const [model, counters] of models) {
      const cacheRead = token(counters?.cachedReadTokens);
      const record = makeRecord('grokbuild', {
        id: `grok_session:${sessionId}:${turn}:${model}`, sessionId, cwd, model, completedAt,
        input: Math.max(0, token(counters?.inputTokens) - cacheRead), output: counters?.outputTokens,
        cacheRead, duration: counters?.apiDurationMs
      });
      if (!record) continue;
      if (!prompt) record.alternateId = `grok_session:${sessionId}:off${offset}:${model}`;
      records.push(record);
    }
  }, signal, pace);
  return { records, complete };
}

const canonicalJson = value => {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (object(value)) return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  return JSON.stringify(value);
};

async function readKimi(file, bytes, signal, pace) {
  const agent = path.basename(path.dirname(file)), main = agent === 'main';
  const sessionId = path.basename(path.resolve(file, '../../..'));
  const requests = new Map(), pending = [];
  let step, cwd;
  const complete = await readJsonLines(file, bytes, row => {
    cwd ??= string(row.cwd ?? row.workingDirectory);
    const event = row.type === 'context.append_loop_event' ? row.event : null;
    if (!row.agentId || row.agentId === agent) {
      if (event?.type === 'step.begin') step = { id: event.uuid, turn: `${event.turnId}.${event.step}` };
      if (row.type === 'llm.request' && step && (!row.turnStep || row.turnStep === step.turn) && (!row.kind || row.kind === 'loop')) {
        step.model = string(row.model);
        step.startedAt = timestamp(row.time);
      }
      if (event?.type === 'step.end' && string(event.messageId) && (!step || step.id === event.uuid)) {
        const first = token(event.llmFirstTokenLatencyMs), stream = token(event.llmStreamDurationMs);
        requests.set(event.messageId, { ...requests.get(event.messageId), ...step, ...(first && stream ? { first, duration: first + stream } : {}) });
        step = null;
      }
    }
    let meta, usage;
    if (main && ['agent.message.appended', 'human.agent.message.appended'].includes(row.type) &&
        row.message?.message?.role === 'assistant') {
      meta = row.message.meta;
      usage = meta?.usage;
    } else if (!main && event?.type === 'step.end') {
      meta = { messageId: event.messageId, model: { provider: 'subagent' } };
      usage = event.usage;
    }
    if (object(usage)) pending.push({ meta, usage, time: timestamp(row.time), identity: string(meta.messageId) ?? sha(canonicalJson(row)) });
  }, signal, pace);
  const records = pending.map(({ meta, usage, time, identity }) => {
    const request = requests.get(meta.messageId);
    const model = string(meta.model?.model);
    const completedAt = request?.startedAt && request.duration && time !== null
      ? Math.min(time, request.startedAt + request.duration) : time;
    return makeRecord('kimi', {
      id: `kimi:${string(meta.model?.provider) ?? 'unknown'}:${identity}`, sessionId, cwd, completedAt,
      model: model && model !== 'agent-loop' ? model : request?.model,
      input: usage.inputOther, output: usage.output, cacheRead: usage.inputCacheRead, cacheWrite: usage.inputCacheCreation,
      duration: request?.duration, firstToken: request?.first
    });
  });
  return { records, complete };
}

function workspaceDirectory(text) {
  const value = string(/^cwd:[ \t]*([^\r\n]*)/m.exec(text)?.[1]);
  if (value?.startsWith('"')) {
    try { return string(JSON.parse(value)); } catch { return null; }
  }
  if (value?.startsWith("'") && value.endsWith("'")) return string(value.slice(1, -1).replaceAll("''", "'"));
  return value;
}

async function readCopilot(file, bytes, signal, pace) {
  const directory = path.dirname(file), sessionId = path.basename(directory);
  const workspaceFile = await readBoundedRegularFile(path.join(directory, 'workspace.yaml'), MAX_SIDECAR_TEXT_BYTES, signal).catch(() => null);
  let cwd = workspaceDirectory(workspaceFile?.text ?? '');
  const records = [];
  const complete = await readJsonLines(file, bytes, row => {
    if (row.type === 'session.start' || row.type === 'session.resume') cwd ??= string(row.data?.context?.cwd);
    const usage = row.data?.usage;
    if (row.type !== 'session.usage_record' || !object(usage)) return;
    const details = Array.isArray(usage.copilotUsage?.tokenDetails) ? usage.copilotUsage.tokenDetails : [];
    const detail = name => {
      const value = details.find(item => item?.tokenType === name)?.tokenCount;
      return Number.isSafeInteger(value) && value >= 0 ? value : null;
    };
    const cacheRead = detail('cache_read') ?? token(usage.cacheReadTokens);
    const cacheWrite = detail('cache_write') ?? token(usage.cacheWriteTokens);
    const sequence = usage.accounting?.sequence;
    const identity = string(row.id) ?? (Number.isSafeInteger(sequence) && sequence >= 0 ? `seq${sequence}` : null);
    if (!identity) return;
    records.push(makeRecord('copilot', {
      id: `copilot:${sessionId}:${identity}`, sessionId, model: usage.model, completedAt: timestamp(row.timestamp),
      input: detail('input') ?? Math.max(0, token(usage.inputTokens) - cacheRead - cacheWrite),
      output: detail('output') ?? usage.outputTokens, cacheRead, cacheWrite,
      duration: usage.duration, firstToken: usage.timeToFirstTokenMs
    }));
  }, signal, pace);
  return { records: records.filter(Boolean).map(record => ({ ...record, cwd })), complete };
}

function workBuddyParent(file) {
  return path.basename(path.dirname(file)) === 'subagents' ? path.dirname(path.dirname(file)) : null;
}

async function workBuddyDirectory(file) {
  const handle = await open(file, 'r').catch(() => null);
  if (!handle) return null;
  try {
    const header = Buffer.alloc(64 * 1024);
    const { bytesRead } = await handle.read(header);
    for (const line of header.subarray(0, bytesRead).toString('utf8').split('\n')) {
      const cwd = string(json(line)?.cwd);
      if (cwd) return cwd;
    }
    return null;
  } finally { await handle.close(); }
}

async function readWorkBuddy(file, bytes, signal, pace) {
  const parent = workBuddyParent(file), records = [];
  let cwd = parent ? await workBuddyDirectory(parent + '.jsonl') : null;
  const complete = await readJsonLines(file, bytes, row => {
    cwd ??= string(row.cwd);
    const data = row.providerData;
    const identity = string(row.id);
    if (row.role === 'user' || !identity) return;
    const native = object(data?.rawUsage), sdk = row.type === 'message' && row.role === 'assistant' ? object(data?.usage) : null;
    if (!native && !sdk) return;
    let input, output, cacheRead, cacheWrite;
    if (native) {
      cacheRead = Math.max(token(native.prompt_cache_hit_tokens), token(native.cache_read_input_tokens),
        token(native.cached_tokens), token(native.prompt_tokens_details?.cached_tokens));
      cacheWrite = Math.max(token(native.cache_creation_input_tokens), token(native.prompt_cache_write_tokens));
      input = Math.max(0, token(native.prompt_tokens) - cacheRead - cacheWrite);
      output = native.completion_tokens;
    } else {
      const details = Array.isArray(sdk.inputTokensDetails) ? sdk.inputTokensDetails : [];
      cacheRead = details.reduce((sum, detail) => sum + token(detail?.cached_tokens), 0);
      input = Math.max(0, token(sdk.inputTokens) - cacheRead);
      output = sdk.outputTokens;
    }
    const sessionId = parent ? path.basename(parent) : string(row.sessionId) ?? 'unknown';
    const model = string(data.model ?? data.requestModelId)?.replace(/^custom-[^:]+:(?=.)/, '');
    records.push(makeRecord('workbuddy', { id: `workbuddy:${sessionId}:${identity}`, sessionId,
      model, completedAt: timestamp(row.timestamp), input, output, cacheRead, cacheWrite }));
  }, signal, pace);
  return { records: records.filter(Boolean).map(record => ({ ...record, cwd })), complete };
}

async function readDeepSeek(file, bytes, signal, pace) {
  const steps = new Map(), records = [];
  let sessionId = path.basename(path.dirname(file)), cwd, completeFrames = true;
  const consume = row => {
    if (row.type === 'session' || row.type === 'header') {
      sessionId = string(row.id) ?? sessionId;
      cwd = string(row.cwd);
    }
    const data = row.data;
    if (!object(data)) return;
    const key = JSON.stringify([data.turn, data.step]);
    const completedAt = timestamp(row.time);
    if (row.type === 'step/start' && completedAt !== null) steps.set(key, completedAt);
    if (row.type !== 'assistant/message' || !object(data.usage)) return;
    const start = steps.get(key);
    const duration = estimatedLatencyMs(start, completedAt);
    let firstOutput = Infinity;
    for (const chunk of Array.isArray(data.stream) ? data.stream : []) {
      firstOutput = Math.min(firstOutput, timestamp(chunk?.time) ?? Infinity, timestamp(chunk?.time0) ?? Infinity);
    }
    const model = string(data.message?.source?.model)?.replace(/^[^:]+:(?=.)/, '');
    const identity = string(data.message?.id) ?? sha(canonicalJson(row));
    const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens } = data.usage;
    const record = makeRecord('dsh', { id: `dsh:${identity}`, sessionId, cwd, model, completedAt,
      input: inputTokens, output: outputTokens, cacheRead: cacheReadTokens, cacheWrite: cacheWriteTokens, duration,
      firstToken: estimatedFirstTokenMs(start, firstOutput, duration) });
    if (record) {
      records.push(record);
      steps.delete(key);
    }
  };
  const complete = file.endsWith('.zstd')
    ? await readJsonChunks(readZstdFrames(file, bytes, signal, () => { completeFrames = false; }), consume, { pace })
    : await readJsonLines(file, bytes, consume, signal, pace);
  return { records, complete: complete && completeFrames };
}

// Match CC Switch's persisted Oh My Pi request IDs so an existing manager can keep its totals.
function sizedHash() {
  const hash = createHash('sha256');
  return {
    add(value) {
      const bytes = Buffer.from(value), size = Buffer.alloc(8);
      size.writeBigUInt64BE(BigInt(bytes.length));
      hash.update(size).update(bytes);
    },
    digest: () => hash.digest('hex')
  };
}

function hashJson(hash, value) {
  const type = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value === 'boolean' ? 'bool' : typeof value;
  hash.add(type);
  if (type === 'null') return;
  if (type !== 'object' && type !== 'array') return hash.add(String(value));
  const values = type === 'array' ? value : Object.keys(value).sort();
  const length = Buffer.alloc(8);
  length.writeBigUInt64BE(BigInt(values.length));
  hash.add(length);
  for (const key of values) {
    if (type === 'object') hash.add(key);
    hashJson(hash, type === 'object' ? value[key] : key);
  }
}

function ompId(entry, kind, usage, carrier) {
  const hash = sizedHash();
  const fields = Object.entries({
    entry_timestamp: entry.timestamp, message_timestamp: carrier?.timestamp, provider: carrier?.provider, model: carrier?.model,
    responseModel: carrier?.responseModel, responseId: carrier?.responseId, api: carrier?.api, toolCallId: carrier?.toolCallId,
    toolName: carrier?.toolName, stopReason: carrier?.stopReason, errorMessage: carrier?.errorMessage,
    ...(carrier ? { content: carrier.content } : { summary: entry.summary }), usage
  });
  if (string(entry.id)) {
    hash.add('omp-session-request-v3');
    hash.add(kind);
    hash.add(entry.id);
    if (entry.timestamp !== undefined) hashJson(hash, entry.timestamp);
    return `omp_session:${hash.digest()}`;
  }
  hash.add('omp-session-semantic-v1');
  hash.add(kind);
  for (const [key, value] of fields) if (value !== undefined) { hash.add(key); hashJson(hash, value); }
  return `omp_session_semantic:${hash.digest()}`;
}

async function readOmp(file, bytes, signal, pace, shared) {
  let header, first = true, eligible = !shared;
  const records = [];
  const complete = await readJsonLines(file, bytes, row => {
    if (first) { eligible ||= row.type === 'title'; first = false; }
    if (!eligible) return;
    if (row.type === 'session') { header ??= row; return; }
    if (!header) return;
    let kind = row.type, carrier;
    if (row.type === 'message') {
      carrier = row.message;
      kind = carrier?.role === 'toolResult' ? 'tool_result' : carrier?.role;
      if (!['assistant', 'tool_result'].includes(kind)) return;
    } else if (row.type === 'model_usage') carrier = row;
    else if (!['compaction', 'branch_summary'].includes(kind)) return;
    const attributed = kind === 'assistant' || kind === 'model_usage';
    const usage = object((carrier ?? row).usage);
    if (!usage || (attributed && ['aborted', 'error'].includes(carrier.stopReason))) return;
    const end = timestamp(row.timestamp), start = timestamp(carrier?.timestamp);
    records.push(makeRecord('omp', {
      id: ompId(row, kind, usage, carrier), sessionId: header.id, cwd: header.cwd,
      completedAt: end ?? start ?? timestamp(header.timestamp), model: attributed ? carrier.responseModel ?? carrier.model : null,
      input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite,
      duration: attributed ? carrier.duration ?? estimatedLatencyMs(start, end) : null
    }));
  }, signal, pace);
  return { records, complete };
}

function openClawRecord(entry, sessionId, cwd) {
  const message = entry?.message;
  const usage = message?.usage;
  if (entry?.type !== 'message' || message?.role !== 'assistant' || !object(usage) || !string(entry.id)) return null;
  return makeRecord('openclaw', { id: `openclaw:${sessionId}:${entry.id}`, sessionId, cwd,
    completedAt: timestamp(entry.timestamp) ?? timestamp(message.timestamp), model: message.model,
    input: usage.input, output: usage.output, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite });
}

async function readOpenClaw(file, bytes, signal, pace) {
  let sessionId = path.basename(file, '.jsonl'), cwd;
  const records = [];
  const complete = await readJsonLines(file, bytes, row => {
    if (row.type === 'session') { sessionId = string(row.id) ?? sessionId; cwd = string(row.cwd); }
    else records.push(openClawRecord(row, sessionId, cwd));
  }, signal, pace);
  return { records, complete };
}

async function readHarnessDatabase(file, read, signal, pace) {
  const db = openReadonlyDatabase(file);
  try {
    const records = [];
    let index = 0;
    for (const row of read(db)) {
      if (++index % 512 === 0) {
        signal?.throwIfAborted();
        await pace(512 * 1024);
      }
      if (row) records.push(row);
    }
    return { records };
  } finally { db.close(); }
}

function tableColumns(db, table) {
  return new Set(db.prepare('SELECT name FROM pragma_table_info(?)').all(table).map(row => row.name));
}

function* readMiniMax(db, cutoff) {
  const sessions = tableColumns(db, 'local_runtime_sessions');
  const workspace = sessions.has('session_id') && sessions.has('workspace_dir')
    ? db.prepare('SELECT workspace_dir FROM local_runtime_sessions WHERE session_id = ? LIMIT 1') : null;
  const messages = tableColumns(db, 'local_runtime_message_rows');
  const timing = ['session_id', 'turn_id', 'role', 'created_at_ms', 'data_json'].every(column => messages.has(column))
    ? db.prepare(`SELECT json_extract(data_json, '$.usage.request_duration_ms') AS duration,
        json_extract(data_json, '$.usage.decode_duration_ms') AS decode
      FROM local_runtime_message_rows
      WHERE session_id = ? AND (? IS NULL OR turn_id = ?) AND role = 'assistant' AND created_at_ms >= ?
        AND json_valid(data_json) AND json_extract(data_json, '$.usage.input_tokens') = ?
        AND json_extract(data_json, '$.usage.output_tokens') = ?
      ORDER BY created_at_ms LIMIT 1`) : null;
  const rows = db.prepare('SELECT * FROM local_runtime_token_usage WHERE ts >= ?').iterate(cutoff);
  const directories = new Map();
  for (const row of rows) {
    if (!directories.has(row.session_id)) directories.set(row.session_id, workspace?.get(row.session_id)?.workspace_dir);
    const turn = row.turn_id ?? null;
    const times = timing?.get(row.session_id, turn, turn, row.ts, row.input_tokens, row.output_tokens);
    const model = string(row.model);
    yield makeRecord('mcode', {
      id: `mcode:${row.session_id}:${row.id}`, sessionId: row.session_id, cwd: directories.get(row.session_id),
      model: model?.slice(model.indexOf('/') + 1), completedAt: timestamp(row.ts),
      input: row.input_tokens, output: token(row.output_tokens) + token(row.reasoning_tokens),
      cacheRead: row.cache_read_tokens, cacheWrite: row.cache_write_tokens, duration: times?.duration,
      firstToken: times?.decode > 0 ? times.duration - times.decode : null
    });
  }
}

async function desktopRoots(home, env) {
  let appData;
  const roots = [];
  if (process.platform === 'win32') {
    appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const packages = path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'Packages');
    for (const entry of await list(packages).catch(() => [])) {
      if (entry.isDirectory() && /(?:^|\.)Claude_/i.test(entry.name)) {
        const roaming = path.join(packages, entry.name, 'LocalCache', 'Roaming');
        roots.push(path.join(roaming, 'Claude'), path.join(roaming, 'Claude-3p'));
      }
    }
  } else {
    appData = process.platform === 'darwin'
      ? path.join(home, 'Library', 'Application Support') : env.XDG_CONFIG_HOME || path.join(home, '.config');
  }
  roots.push(path.join(appData, 'Claude'), path.join(appData, 'Claude-3p'));
  return [...new Set(roots.map(root => path.resolve(root, 'local-agent-mode-sessions')))];
}

async function readDesktopAudit(file, bytes, signal, pace) {
  const parser = createClaudeParser({ limit: Infinity });
  let sessionId, cwd;
  const complete = await readJsonLines(file, bytes, row => {
    sessionId ??= string(row.session_id ?? row.sessionId);
    cwd ??= string(row.cwd);
    parser.feed([row]);
  }, signal, pace);
  const records = parser.finish().map(record => ({
    ...record, id: `desktop-audit:${record.rawId}`, provider: 'claude-desktop',
    sessionId: sessionId ?? path.basename(path.dirname(file)).replace(/^local_/, ''), cwd, dataSource: 'claude_desktop_audit'
  }));
  return { records, complete };
}

const ledgerNumber = value => typeof value === 'number' || string(value) ? Number(value) : NaN;

async function readDesktopLedger(file, bytes, signal, pace) {
  const records = [];
  const complete = await readJsonLines(file, bytes, row => {
    // Code-tab transcripts already enter through the Claude Code collector.
    if (row.surface !== 'cowork' || !string(row.sessionId) || !object(row.models)) return;
    const completedAt = timestamp(ledgerNumber(row.ts));
    if (completedAt === null) return;
    for (const [model, usage] of Object.entries(row.models)) {
      if (!object(usage)) continue;
      const identity = JSON.stringify([row.sessionId, string(row.requestId) ?? completedAt, model]);
      const record = makeRecord('claude-desktop', {
        id: `desktop-ledger:${sha(identity)}`, sessionId: row.sessionId, model, completedAt,
        input: ledgerNumber(usage.inputTokens), output: ledgerNumber(usage.outputTokens), cacheRead: ledgerNumber(usage.cacheReadTokens),
        cacheWrite: ledgerNumber(usage.cacheWriteTokens)
      });
      if (record) records.push({ ...record, dataSource: 'claude_desktop_ledger' });
    }
  }, signal, pace);
  return { records, complete };
}

function desktopModel(model) {
  const raw = (model ?? '').toLowerCase();
  const routed = /^(?:(us|eu|apac|global)\.)?anthropic\.(.+)$/.exec(raw);
  return routed ? { base: routed[2].replace(/-v\d+:\d+$/, ''), route: routed[1] } : { base: raw };
}

function desktopUsageKey(row) {
  return JSON.stringify([desktopModel(row.model).base, row.freshInputTokens, row.outputTokens, row.cacheReadTokens, row.cacheCreationTokens]);
}

function mergeDesktopRecords(audit, ledger) {
  const groups = new Map();
  for (const record of audit.values()) {
    const key = desktopUsageKey(record);
    let group = groups.get(key);
    if (!group) groups.set(key, group = []);
    group.push(record);
  }
  const matched = new Map(), remaining = [];
  for (const row of ledger.values()) {
    const route = desktopModel(row.model).route;
    const candidates = (groups.get(desktopUsageKey(row)) ?? []).filter(entry => {
      const auditRoute = desktopModel(entry.model).route;
      return !matched.has(entry.id) && Math.abs(entry.completedAt - row.completedAt) <= DESKTOP_MATCH_MS &&
        (!route || !auditRoute || auditRoute === route);
    });
    const sameSession = candidates.filter(entry => entry.sessionId?.replace(/^local_/, '') === row.sessionId.replace(/^local_/, ''));
    const pair = sameSession.sort((a, b) => Math.abs(a.completedAt - row.completedAt) - Math.abs(b.completedAt - row.completedAt))[0] ??
      (candidates.length === 1 ? candidates[0] : null);
    if (pair) matched.set(pair.id, row.id);
    else remaining.push(row);
  }
  for (const row of audit.values()) {
    const alternate = matched.get(row.id);
    remaining.push(alternate ? { ...row, alternateId: alternate } : row);
  }
  return remaining;
}

async function desktopUsageUnit(home, env, cutoff, signal, cache) {
  const roots = await desktopRoots(home, env);
  const files = new Set();
  for (const root of roots) {
    const discovered = await logFiles(root, (name, file) => name === 'audit.jsonl' ||
      (name.endsWith('.ndjson') && path.basename(path.dirname(file)) === 'usage-ledger'), 3, signal).catch(() => []);
    for (const file of discovered) files.add(file);
  }
  const units = [];
  for (const file of [...files].sort()) {
    const isAudit = path.basename(file) === 'audit.jsonl';
    const reader = isAudit ? readDesktopAudit : readDesktopLedger;
    const unit = await fileUnit('claude-desktop', file, cutoff, (name, bytes, pace) => reader(name, bytes, signal, pace)).catch(() => null);
    if (unit) units.push({ ...unit, isAudit });
  }
  const present = new Set(units.map(unit => unit.key));
  for (const key of cache.keys()) if (!present.has(key)) cache.delete(key);
  if (!units.length) return null;
  return {
    key: 'harness:claude-desktop:local',
    stamp: sha(JSON.stringify(units.map(({ key, stamp }) => [key, stamp]))),
    mtimeMs: Math.max(...units.map(unit => unit.mtimeMs)),
    async read(pace) {
      const audit = new Map(), ledger = new Map();
      let complete = true;
      for (const unit of units) {
        signal?.throwIfAborted();
        let saved = cache.get(unit.key);
        if (!saved || saved.stamp !== unit.stamp || saved.cutoff !== cutoff) {
          const result = await unit.read(pace).catch(() => null);
          saved = { stamp: unit.stamp, cutoff, result };
          if (result?.complete) cache.set(unit.key, saved);
        }
        const result = saved.result;
        complete &&= Boolean(result?.complete);
        const records = unit.isAudit ? audit : ledger;
        for (const record of result?.records ?? []) records.set(record.id, record);
      }
      return { complete, records: mergeDesktopRecords(audit, ledger) };
    }
  };
}

function* readOpenClawDb(db, cutoff) {
  const columns = tableColumns(db, 'transcript_events');
  if (!columns.has('session_id') || !columns.has('event_json') || !columns.has('created_at')) return;
  const compressed = columns.has('event_zstd') && columns.has('event_utf8_bytes');
  const rows = db.prepare(`SELECT session_id, event_json${compressed ? ', event_zstd, event_utf8_bytes' : ''}
    FROM transcript_events WHERE created_at >= ?
    AND ${compressed ? "(event_json IS NULL OR (json_valid(event_json) AND json_extract(event_json, '$.message.role') = 'assistant'))"
      : "(json_valid(event_json) AND json_extract(event_json, '$.message.role') = 'assistant')"}`).iterate(cutoff);
  for (const row of rows) {
    let value = row.event_json;
    if (value === null && row.event_zstd && row.event_utf8_bytes > 0 && row.event_utf8_bytes <= MAX_LINE) {
      try { value = decodeZstdFrame(Buffer.from(row.event_zstd), row.event_utf8_bytes).toString('utf8'); }
      catch { continue; }
    }
    yield openClawRecord(json(value), row.session_id);
  }
}

const HERMES_LOG_NAME = /^agent\.log(?:\.[1-9]\d*)?$/;
const HERMES_CALL = /^(?<date>\d{4}-\d{2}-\d{2}) (?<time>\d{2}:\d{2}:\d{2}),(?<ms>\d{3}) INFO \[(?<session>[^\s\]]+)\] agent\.conversation_loop: API call #(?<number>\d+): model=(?<model>\S+) provider=(?<provider>\S+) in=(?<input>\d+) out=(?<output>\d+) total=\d+ latency=(?<seconds>\d+(?:\.\d+)?)s(?<details>\s.*)?$/;
const HERMES_MAX_LOG_BYTES = 64 * 1024 * 1024;
const HERMES_LOG_CHUNK_BYTES = 256 * 1024;
const HERMES_ANCHOR_BYTES = 256;
const HERMES_MAX_PARTIAL_BYTES = 64 * 1024;
const HERMES_MAX_CATALOGUE_ROWS = 2_000;
const hermesLogCache = new Map(), pendingHermesLogs = new Map(), hermesCatalogues = new Map();
const emptyHermesTail = Buffer.alloc(0);
const hermesHostTZ = process.env.TZ;
// The SSH usage reader sets TZ to the desktop zone for day buckets. Hermes log
// timestamps still refer to the source host's wall clock.
const hermesLogTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const hermesOffsetFormat = new Intl.DateTimeFormat('en', { timeZone: hermesLogTimeZone, timeZoneName: 'longOffset' });

async function hermesFileInfo(file) {
  try { return await stat(file); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

const hermesFileIdentity = meta => [meta.dev, meta.ino, meta.birthtimeMs].join(':');
const hermesFileStamp = meta => [hermesFileIdentity(meta), meta.size, meta.mtimeMs, meta.ctimeMs].join(':');

function rememberHermesEntry(cache, key, value, limit = 64) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > limit) cache.delete(cache.keys().next().value);
}

function rememberHermesLog(key, entry) {
  rememberHermesEntry(hermesLogCache, key, entry);
  let bytes = 0;
  for (const [olderKey, older] of [...hermesLogCache].reverse()) {
    bytes += older.offset;
    if (bytes > HERMES_MAX_LOG_BYTES) hermesLogCache.delete(olderKey);
  }
}

function hermesZoneOffset(at) {
  const formatted = hermesOffsetFormat.formatToParts(at).find(part => part.type === 'timeZoneName')?.value;
  const match = /^GMT([+-])(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(formatted ?? '');
  if (!match) return 0;
  const [, sign, hours, minutes, seconds = 0] = match;
  return (sign === '-' ? -1 : 1) * (Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds)) * 1000;
}

function parseHermesCall(line) {
  const call = HERMES_CALL.exec(line)?.groups;
  if (!call || call.session.length > 256) return null;
  const wallTime = `${call.date}T${call.time}.${call.ms}`;
  let completedAt = Date.parse(wallTime);
  if (!Number.isFinite(completedAt)) return null;
  if (process.env.TZ !== hermesHostTZ) {
    const utc = Date.parse(wallTime + 'Z');
    completedAt = utc - hermesZoneOffset(utc - hermesZoneOffset(utc));
  }
  const inputTokens = Number(call.input), outputTokens = Number(call.output);
  if (!Number.isSafeInteger(inputTokens) || !Number.isSafeInteger(outputTokens)) return null;
  const cache = /(?:^|\s)cache=(\d+)\/(\d+)/.exec(call.details ?? '');
  const write = /(?:^|\s)write=(\d+)(?=\s|$)/.exec(call.details ?? '');
  const readTokens = Number(cache?.[1] ?? 0), writeTokens = Number(write?.[1] ?? 0);
  const cacheValid = Number.isSafeInteger(readTokens) && Number.isSafeInteger(writeTokens) && readTokens + writeTokens <= inputTokens;
  const responseId = /(?:^|\s)id=(\S{1,256})(?=\s|$)/.exec(call.details ?? '')?.[1];
  // Include the timestamp when there is no response ID, because a resumed
  // process can restart its call counter for the same session.
  const key = [call.session, call.provider, responseId || `${wallTime}:${call.number}:${call.model}`];
  const id = createHash('sha256').update(JSON.stringify(key)).digest('hex').slice(0, 24);
  return {
    ...buildHermesRecord({
      id: 'hermes:' + id, completedAt, model: call.model, inputTokens, outputTokens,
      durationMs: Math.round(Number(call.seconds) * 1000),
      cacheReadTokens: cacheValid ? readTokens : 0, cacheCreationTokens: cacheValid ? writeTokens : 0,
      cacheReported: cacheValid && Boolean(cache)
    }),
    sessionId: call.session
  };
}

async function readHermesAnchor(file, offset) {
  const buffer = Buffer.alloc(Math.min(HERMES_ANCHOR_BYTES, offset));
  const { bytesRead } = await file.read(buffer, 0, buffer.length, offset - buffer.length);
  return buffer.subarray(0, bytesRead);
}

async function indexHermesLog(filename, pace) {
  const file = await open(filename, 'r');
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.size > HERMES_MAX_LOG_BYTES) throw new Error('hermes_log_too_large');
    const key = hermesFileIdentity(metadata), version = hermesFileStamp(metadata), original = hermesLogCache.get(key);
    if (original?.version === version) {
      rememberHermesLog(key, original);
      return original.records;
    }
    const old = original && metadata.size > original.offset &&
      (await readHermesAnchor(file, original.offset)).equals(original.anchor) ? original : null;
    let offset = old?.offset ?? 0, tail = old?.tail ?? emptyHermesTail;
    const records = [], chunk = Buffer.alloc(HERMES_LOG_CHUNK_BYTES);
    while (offset < metadata.size) {
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, metadata.size - offset), offset);
      if (!bytesRead) throw new Error('hermes_log_changed');
      const bytes = Buffer.concat([tail, chunk.subarray(0, bytesRead)]);
      const last = bytes.lastIndexOf(10);
      if (last >= 0) {
        for (const line of bytes.subarray(0, last).toString('utf8').split(/\r?\n/)) {
          const record = parseHermesCall(line.replace(/\r$/, ''));
          if (record) records.push(record);
        }
      }
      const partial = bytes.subarray(last + 1);
      tail = partial.length <= HERMES_MAX_PARTIAL_BYTES ? Buffer.from(partial) : emptyHermesTail;
      offset += bytesRead;
      if (pace) await pace(bytesRead);
    }
    const entry = { version, offset, tail, anchor: await readHermesAnchor(file, offset), records: old ? old.records.concat(records) : records };
    rememberHermesLog(key, entry);
    return entry.records;
  } finally { await file.close(); }
}

function readHermesLog(file, pace) {
  if (pendingHermesLogs.has(file)) return pendingHermesLogs.get(file);
  const task = indexHermesLog(file, pace).finally(() => pendingHermesLogs.delete(file));
  pendingHermesLogs.set(file, task);
  return task;
}

async function readHermesSource(root, cutoffMs) {
  const dir = path.join(root, 'logs');
  const files = [];
  for (const entry of await list(dir)) {
    if (!entry.isFile() || !HERMES_LOG_NAME.test(entry.name)) continue;
    const file = path.join(dir, entry.name), metadata = await hermesFileInfo(file);
    if (metadata?.isFile() && metadata.mtimeMs >= cutoffMs) files.push({ file, metadata });
  }
  if (!files.length) return null;
  // Prefer newest log files so oversized rotated history never drops active usage.
  files.sort((a, b) => b.metadata.mtimeMs - a.metadata.mtimeMs || a.file.localeCompare(b.file));
  const selected = [];
  let totalBytes = 0;
  for (const entry of files) {
    if (entry.metadata.size > HERMES_MAX_LOG_BYTES) continue;
    if (selected.length && totalBytes + entry.metadata.size > HERMES_MAX_LOG_BYTES) continue;
    selected.push(entry);
    totalBytes += entry.metadata.size;
  }
  if (!selected.length) return null;
  selected.sort((a, b) => a.file.localeCompare(b.file));
  return {
    root, files: selected.map(entry => entry.file),
    bytes: totalBytes,
    mtimeMs: Math.max(...selected.map(entry => entry.metadata.mtimeMs)),
    stamp: selected.map(entry => `${path.basename(entry.file)}:${hermesFileStamp(entry.metadata)}`).join('|')
  };
}

export async function hermesSources(roots, cutoffMs = 0, onUnavailable) {
  const profiles = new Set();
  for (const root of roots.slice(0, 100)) {
    const home = await realpath(root).catch(error => { reportDiscoveryError(error, onUnavailable); return null; });
    if (!home) continue;
    profiles.add(home);
    const directory = path.join(home, 'profiles');
    const children = await list(directory).catch(() => { onUnavailable?.(); return []; });
    for (const profile of children.filter(entry => entry.isDirectory()).slice(0, 100)) profiles.add(path.join(directory, profile.name));
  }
  const sources = [];
  for (const root of profiles) {
    const source = await readHermesSource(root, cutoffMs).catch(() => { onUnavailable?.(); return null; });
    if (source) sources.push(source);
  }
  return sources;
}

async function readHermesRecords(source, pace) {
  const records = new Map();
  let budget = HERMES_MAX_LOG_BYTES;
  for (const file of source.files) {
    const meta = await hermesFileInfo(file);
    if (!meta?.isFile() || meta.size > HERMES_MAX_LOG_BYTES || (records.size > 0 && meta.size > budget)) continue;
    budget = Math.max(0, budget - meta.size);
    for (const record of await readHermesLog(file, pace)) records.set(record.id, record);
  }
  const sessionIds = [...new Set([...records.values()].map(record => record.sessionId).filter(Boolean))];
  const metadata = await hermesSessionMetadata(source.root, sessionIds);
  return [...records.values()].map(record => ({ ...record, cwd: metadata.get(record.sessionId)?.cwd,
    ...(metadata.get(record.sessionId)?.source === 'subagent' ? { isSubagent: true } : {}), provider: 'hermes' }));
}

async function hermesSessionMetadata(root, sessionIds) {
  const result = new Map();
  if (!sessionIds.length) return result;
  const file = path.join(root, 'state.db');
  const metadata = await hermesFileInfo(file);
  if (!metadata?.isFile()) return result;
  const wal = await hermesFileInfo(file + '-wal');
  const version = hermesFileStamp(metadata) + ':' + (wal ? hermesFileStamp(wal) : '');
  let cached = hermesCatalogues.get(file);
  if (!cached || cached.version !== version) {
    cached = { version, rows: new Map() };
    rememberHermesEntry(hermesCatalogues, file, cached);
  }
  const missingIds = [];
  for (const id of sessionIds) {
    if (cached.rows.has(id)) {
      const row = cached.rows.get(id);
      if (row) result.set(id, row);
    } else {
      missingIds.push(id);
    }
  }
  if (!missingIds.length) return result;
  let db;
  try {
    db = openReadonlyDatabase(file);
    const columns = new Set(db.prepare('PRAGMA table_info(sessions)').all().map(row => row.name));
    if (!columns.has('id')) return result;
    const cwd = columns.has('cwd') ? 'cwd' : 'NULL AS cwd';
    const source = columns.has('source') ? 'source' : 'NULL AS source';
    for (let offset = 0; offset < missingIds.length; offset += 500) {
      const chunk = missingIds.slice(offset, offset + 500);
      const placeholders = chunk.map(() => '?').join(',');
      const found = new Map();
      for (const row of db.prepare(`SELECT id, ${cwd}, ${source} FROM sessions WHERE id IN (${placeholders})`).all(...chunk)) {
        found.set(row.id, row);
      }
      for (const id of chunk) {
        const row = found.get(id) ?? null;
        if (cached.rows.size < 20_000) cached.rows.set(id, row);
        if (row) result.set(id, row);
      }
    }
    return result;
  } catch { return result; }
  finally { db?.close(); }
}

function prioritize(sources, sessions) {
  const current = new Set();
  for (const { provider, sessionId, transcriptPath } of sessions) {
    const family = harnessFamily(provider);
    for (const source of sources) {
      if (source.provider !== family) continue;
      // Orca normally gives us an ID only. Rollout names include a date before it.
      const matchesId = sessionId && (source.sessionId === sessionId ||
        source.name === sessionId || source.name?.endsWith('-' + sessionId));
      if (matchesId || (transcriptPath && source.file === transcriptPath)) current.add(source.key);
    }
  }
  sources.sort((a, b) => Number(current.has(b.key)) - Number(current.has(a.key)) || b.mtimeMs - a.mtimeMs);
  return current;
}

// Persist the boundary with the existing scan stamp. Only the last committed batch
// advances it, so a crash or a partial tail leaves the previous boundary intact.
export function usageSourceChanged(source, saved) {
  if (source.provider !== 'codex') return saved !== source.stamp;
  source.previousStamp = saved ?? '';
  return saved !== source.stamp && !saved?.startsWith(source.stamp + '#');
}

// Parse from the start to reconstruct timing, duplicate snapshots and cumulative
// counters. Skip the committed prefix only when every parsed request still matches.
// This also handles compressed logs, renamed mirrors and in-place corrections.
function codexIncrement(records, stamp, previous) {
  const [, countText, expected] = /#(\d+):([0-9a-f]{32})$/.exec(previous) ?? [];
  const count = Number(countText);
  const hash = createHash('sha256');
  let skip = 0;
  for (let i = 0; i < records.length; i++) {
    hash.update(JSON.stringify(records[i]));
    if (i + 1 === count && hash.copy().digest('hex').slice(0, 32) === expected) skip = count;
  }
  return {
    records: recentRecords(records.slice(skip), Infinity),
    stamp: stamp + '#' + records.length + ':' + hash.digest('hex').slice(0, 32)
  };
}

export class HarnessParser {
  #desktopCache = new Map();
  #pending;
  #reading = new Set();

  async *#read(source, cutoff, signal, current, waitForHistory) {
    this.#reading.add(source.key);
    try {
      const result = await source.read(readPacer(current, waitForHistory), source.previousStamp).catch(() => null);
      signal?.throwIfAborted();
      if (result?.complete || result?.records?.length) {
        const records = result.records.filter(record => record.completedAt >= cutoff);
        yield { key: source.key, stamp: result.complete ? (result.stamp ?? source.stamp) : null, records, current,
          ...(result.excluded?.length ? { excluded: result.excluded } : {}) };
      }
    } finally {
      // Keep ownership through the consumer's last write, including across yields.
      this.#reading.delete(source.key);
    }
  }

  async *readSince(cutoff, { signal, roots, sessions = [], needsRead = () => true, progress = () => {}, waitForHistory } = {}) {
    const sources = await this.#discover(cutoff, signal, roots);
    const current = prioritize(sources, sessions);
    const total = sources.length;
    let done = 0;
    const pending = new Map(sources.map(source => [source.key, source.stamp]));
    this.#pending = pending;
    try {
      progress({ done, total });
      for (const source of sources) {
        signal?.throwIfAborted();
        const focused = current.has(source.key);
        const wait = focused ? undefined : waitForHistory;
        const needed = pending.has(source.key) && !this.#reading.has(source.key) && needsRead(source);
        // Leave the source in the queue during a pause so readActive can take it.
        if (needed && wait) await wait();
        if (pending.delete(source.key) && needed) {
          signal?.throwIfAborted();
          yield* this.#read(source, cutoff, signal, focused, wait);
        }
        done++;
        if (done < total && done % 20 === 0) progress({ done, total });
        if (done % 128 === 0) await yieldToRequests();
      }
      signal?.throwIfAborted();
    } finally { this.#pending = undefined; }
  }

  async *readActive(cutoff, { signal, roots, sessions = [], needsRead }) {
    const pending = this.#pending;
    if (!pending) return;
    // Keep the normal polling cadence during a long backfill. Only take over
    // queued logs if they changed or the user switched to that conversation.
    const sources = await this.#discover(cutoff, signal, roots);
    const current = prioritize(sources, sessions);
    for (const [index, source] of sources.entries()) {
      if (index && index % 128 === 0) await yieldToRequests();
      signal.throwIfAborted();
      if (pending !== this.#pending) return;
      if (this.#reading.has(source.key)) continue;
      if (!current.has(source.key) && pending.get(source.key) === source.stamp) continue;
      pending.delete(source.key);
      if (needsRead(source)) yield* this.#read(source, cutoff, signal, true);
    }
  }

  async #discover(cutoff, signal, extraRoots = {}) {
    const home = homedir(), env = process.env;
    const sharedSessionDir = string(env.PI_CODING_AGENT_SESSION_DIR);
    const piAgent = path.resolve(env.PI_CODING_AGENT_DIR || path.join(home, '.pi', 'agent'));
    const ompConfig = path.join(home, env.PI_CONFIG_DIR || '.omp');
    const profile = string(env.OMP_PROFILE ?? env.PI_PROFILE);
    const namedProfile = profile && profile !== 'default' && /^[a-z0-9][a-z0-9._-]*$/i.test(profile) ? profile : null;
    const ompAgent = namedProfile
      ? path.join(ompConfig, 'profiles', namedProfile, 'agent') : path.resolve(env.PI_CODING_AGENT_DIR || path.join(ompConfig, 'agent'));
    const local = discoverUsageUnits(cutoff, {
      providers: SESSION_HARNESSES, excludeOhMyPi: true,
      roots: sharedSessionDir && path.isAbsolute(sharedSessionDir) ? { ...extraRoots, pi: [...(extraRoots.pi ?? []), sharedSessionDir] } : extraRoots
    });
    const files = [], databases = [];
    const addLogs = async (provider, root, matches, depth, reader, companions = () => []) => {
      for (const file of await logFiles(root, matches, depth, signal)) {
        const unit = await fileUnit(provider, file, cutoff, (name, bytes, pace) => reader(name, bytes, signal, pace), { companions: companions(file) });
        if (unit) files.push(unit);
      }
    };
    const addDb = async (provider, file, reader) => {
      const unit = await fileUnit(provider, file, cutoff, (name, bytes, pace) => readHarnessDatabase(name, db => reader(db, cutoff), signal, pace),
        { database: true, companions: [file + '-wal'] });
      if (unit) databases.push(unit);
    };
    const openClaw = path.resolve(env.OPENCLAW_STATE_DIR || path.join(home, '.openclaw'));
    const openClawAgents = path.join(openClaw, 'agents');
    const gemini = path.resolve(env.GEMINI_CLI_HOME || home, '.gemini', 'tmp');
    const grok = path.resolve(env.GROK_HOME || path.join(home, '.grok'));
    const minimax = path.resolve(env.MINIMAX_DATA_DIR || env.MAVIS_DATA_DIR || path.join(home, '.minimax'));
    const kimi = path.resolve(env.KIMI_CODE_HOME || path.join(home, '.kimi-code'));
    const copilot = path.resolve(env.COPILOT_HOME || path.join(home, '.copilot'), 'session-state');
    const workBuddy = path.resolve(env.WORKBUDDY_CONFIG_DIR || path.join(home, '.workbuddy'), 'projects');
    const deepSeek = path.resolve(env.DSH_HOME || path.join(home, '.dsh'), 'sessions');
    const ompRoots = sharedSessionDir && path.isAbsolute(sharedSessionDir) ? [sharedSessionDir] : [path.join(ompAgent, 'sessions')];
    if (!sharedSessionDir && !env.PI_CODING_AGENT_DIR && process.platform !== 'win32' && env.XDG_DATA_HOME) {
      ompRoots.unshift(path.join(env.XDG_DATA_HOME, 'omp', ...(namedProfile ? ['profiles', namedProfile] : []), 'sessions'));
    }
    const jobs = [
      desktopUsageUnit(home, env, cutoff, signal, this.#desktopCache).then(unit => {
        if (unit) files.push(unit);
      }),
      addLogs('gemini', gemini, (name, file) => /^session-.+\.jsonl?$/.test(name) && path.basename(path.dirname(file)) === 'chats', 2, readGemini),
      ...['sessions', 'archived_sessions'].map(directory => addLogs('grokbuild', path.join(grok, directory),
        name => name === 'updates.jsonl', 6, readGrok, file => [path.join(path.dirname(file), 'summary.json')])),
      addDb('mcode', path.join(minimax, 'v2', 'sqlite', 'runtime-state.sqlite'), readMiniMax),
      addLogs('kimi', path.join(kimi, 'sessions'), (name, file) => name === 'wire.jsonl' &&
        path.basename(path.dirname(path.dirname(file))) === 'agents', 4, readKimi),
      ...ompRoots.map(directory => addLogs('omp', directory, name => name.endsWith('.jsonl'), 8,
        (file, size, abort, pace) => readOmp(file, size, abort, pace, path.resolve(directory) === path.resolve(sharedSessionDir || path.join(piAgent, 'sessions'))))),
      addLogs('copilot', copilot, (name, file) => name === 'events.jsonl' && path.dirname(path.dirname(file)) === copilot,
        1, readCopilot, file => [path.join(path.dirname(file), 'workspace.yaml')]),
      addLogs('workbuddy', workBuddy, (name, file) => {
        const parts = path.relative(workBuddy, file).split(path.sep);
        return name.endsWith('.jsonl') && (parts.length === 2 || (parts.length === 4 && parts[2] === 'subagents'));
      }, 3, readWorkBuddy, file => workBuddyParent(file) ? [workBuddyParent(file) + '.jsonl'] : []),
      addLogs('dsh', deepSeek, (name, file) => /^session\.v\d+\.jsonl(?:\.zstd)?$/.test(name) &&
        path.relative(deepSeek, file).split(path.sep).length === 3, 2, readDeepSeek),
      addDb('openclaw', path.join(openClaw, 'state', 'openclaw.sqlite'), readOpenClawDb),
      (async () => {
        for (const agent of await list(openClawAgents)) {
          if (!agent.isDirectory()) continue;
          const folder = path.join(openClawAgents, agent.name);
          await addLogs('openclaw', path.join(folder, 'sessions'), name => name.endsWith('.jsonl'), 0, readOpenClaw);
          await addDb('openclaw', path.join(folder, 'agent', 'openclaw-agent.sqlite'), readOpenClawDb);
        }
      })()
    ];
    // One inaccessible tool's storage must not stall the other collectors.
    await Promise.allSettled(jobs);
    signal?.throwIfAborted();
    return [...await local, ...files.sort((a, b) => a.key.localeCompare(b.key)),
      ...databases.sort((a, b) => a.key.localeCompare(b.key))];
  }
}

export function reportDiscoveryError(error, onUnavailable) {
  if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') onUnavailable?.();
}

export async function configuredRoots(custom = {}, includeDefaults = true, onUnavailable) {
  const defaults = defaultRoots(), roots = {};
  for (const provider of SESSION_HARNESSES) {
    const values = Array.isArray(custom[provider]) ? custom[provider] : [];
    roots[provider] = [...new Set([...(includeDefaults ? defaults.roots[provider] : []), ...values]
      .filter(value => typeof value === 'string' && value.trim())
      .map(value => path.resolve(value.replace(/^~(?=$|[\\/])/, homedir()))))];
  }
  if (includeDefaults) for (const provider of ['codex', 'claude']) {
    const accountsRoot = path.join(defaults.userData, provider === 'codex' ? 'codex-accounts' : 'claude-profiles');
    try {
      const accounts = await readdir(accountsRoot, { withFileTypes: true });
      for (const entry of accounts.slice(0, 100)) if (entry.isDirectory()) {
        roots[provider].push(path.join(accountsRoot, entry.name, 'home', provider === 'codex' ? 'sessions' : 'projects'));
      }
    } catch (error) { reportDiscoveryError(error, onUnavailable); }
  }
  return roots;
}

const MAX_SUBAGENT_FILES = 200;
const ccSwitchCache = new Map(), antigravityWorkspaces = new Map();
const skippedDirectories = new Set(['node_modules', '.git', 'subagents', 'cache', 'plugins', 'skills', 'auth', 'credentials']);
const identity = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
const safeSegment = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  value !== '.' && value !== '..' && !/[\\/\u0000]/.test(value);

function trimCache(cache, limit = 200) {
  while (cache.size > limit) cache.delete(cache.keys().next().value);
}

async function info(file, onUnavailable) {
  try { return await stat(file); }
  catch (error) { reportDiscoveryError(error, onUnavailable); return null; }
}

/** conversations/<conversation-id>.db sits beside brain/ in the same Antigravity root. */
function antigravityNativeDbPath(transcriptPath) {
  const sessionId = antigravitySessionIdFromPath(transcriptPath);
  if (!sessionId || !safeSegment(sessionId)) return null;
  const brainDir = path.dirname(path.dirname(path.dirname(path.dirname(transcriptPath))));
  if (path.basename(brainDir) !== 'brain') return null;
  return path.join(path.dirname(brainDir), 'conversations', `${sessionId}.db`);
}

async function antigravityNativeStamp(transcriptPath) {
  const dbPath = antigravityNativeDbPath(transcriptPath);
  const database = dbPath ? await info(dbPath) : null;
  if (!database?.isFile()) return 'native:none';
  const wal = await info(`${dbPath}-wal`);
  return 'native:' + fileStamp(database) + ':' + (wal ? fileStamp(wal) : '');
}

async function antigravityWorkspace(transcriptPath, platform) {
  const dbPath = antigravityNativeDbPath(transcriptPath);
  if (!dbPath) return null;
  const stamp = await antigravityNativeStamp(transcriptPath);
  if (stamp === 'native:none') return null;
  const key = dbPath + ':' + platform, cached = antigravityWorkspaces.get(key);
  if (cached?.stamp === stamp) return cached.workspace;
  let db;
  try {
    db = openReadonlyDatabase(dbPath);
    const row = tables(db).has('trajectory_metadata_blob')
      ? db.prepare("SELECT data FROM trajectory_metadata_blob WHERE id = 'main' AND length(data) <= 262144").get()
      : null;
    const win = platform === 'win32', pathApi = win ? path.win32 : path.posix;
    const candidates = antigravityWorkspacePaths(row?.data);
    let workspace = null;
    for (const candidate of candidates) {
      let directory;
      try { directory = candidate.startsWith('file:') ? fileURLToPath(candidate, { windows: win }) : candidate; }
      catch { continue; }
      if (pathApi.isAbsolute(directory)) {
        workspace = normalizeComparePath(directory, platform);
        if (workspace) break;
      }
    }
    antigravityWorkspaces.set(key, { stamp, workspace });
    trimCache(antigravityWorkspaces, 2000);
    return workspace;
  } finally { db?.close(); }
}

/** Read-only: model-response step metadata and generation metadata only; step payloads are never opened. */
async function readAntigravityTimings(transcriptPath) {
  const dbPath = antigravityNativeDbPath(transcriptPath);
  const database = dbPath ? await info(dbPath) : null;
  if (!database?.isFile()) return new Map();
  let db;
  try {
    db = openReadonlyDatabase(dbPath, 500);
    const steps = db.prepare('SELECT idx, step_type, metadata FROM steps WHERE step_type IN (15, 23)').all();
    const generationQuery = db.prepare('SELECT data FROM gen_metadata WHERE idx = ?');
    const generations = new Map();
    for (const step of steps) {
      const index = antigravityStepStart(step.metadata)?.generationIndex;
      if (index === null || index === undefined || generations.has(index)) continue;
      const row = generationQuery.get(index);
      if (row?.data) generations.set(index, row.data);
    }
    return antigravityNativeTimings(steps, generations);
  } catch {
    return new Map();
  } finally { db?.close(); }
}

const fileIdentity = meta => [meta.dev, meta.ino, meta.birthtimeMs].join(':');
const fileStamp = meta => [fileIdentity(meta), meta.size, meta.mtimeMs, meta.ctimeMs].join(':');

async function readAt(file, start, length) {
  const buffer = Buffer.alloc(length);
  const { bytesRead } = await file.read(buffer, 0, length, start);
  return buffer.subarray(0, bytesRead);
}

/** Collect Claude subagent JSONL files at fixed depths matching CC Switch's collect_jsonl_files. */
async function collectClaudeSubagentCandidates(mainPath, sessionId, onUnavailable) {
  if (!safeSegment(sessionId)) return [];
  const subagentsDir = path.join(path.dirname(mainPath), sessionId, 'subagents');
  const dirStat = await info(subagentsDir, onUnavailable);
  if (!dirStat?.isDirectory()) return [];

  const paths = [];
  try {
    const entries = await readdir(subagentsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && /\.jsonl$/i.test(entry.name)) {
        paths.push(path.join(subagentsDir, entry.name));
      } else if (entry.isDirectory() && entry.name === 'workflows') {
        const workflowsDir = path.join(subagentsDir, 'workflows');
        let wfDirs = [];
        try { wfDirs = await readdir(workflowsDir, { withFileTypes: true }); }
        catch (error) { reportDiscoveryError(error, onUnavailable); }
        for (const wfEntry of wfDirs.slice(0, 50)) {
          if (!wfEntry.isDirectory()) continue;
          const wfPath = path.join(workflowsDir, wfEntry.name);
          let wfFiles = [];
          try { wfFiles = await readdir(wfPath, { withFileTypes: true }); }
          catch (error) { reportDiscoveryError(error, onUnavailable); }
          for (const f of wfFiles) {
            if (f.isFile() && /\.jsonl$/i.test(f.name)) paths.push(path.join(wfPath, f.name));
          }
        }
      }
    }
  } catch (error) { reportDiscoveryError(error, onUnavailable); return []; }

  const candidates = [];
  const seen = new Set();
  for (const file of paths) {
    const candidate = await candidateFor('claude', file, onUnavailable);
    if (!candidate || seen.has(candidate.path)) continue;
    seen.add(candidate.path);
    candidates.push(candidate);
  }
  candidates.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
  return candidates.slice(0, MAX_SUBAGENT_FILES);
}

const columns = (db, table) => new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(row => row.name));
const tables = db => new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));

function projectedData() {
  return `CASE WHEN json_valid(data) THEN json_object(
    'role',json_extract(data,'$.role'), 'tokens',json_extract(data,'$.tokens'),
    'time',json_extract(data,'$.time'), 'model',json_extract(data,'$.model'),
    'modelID',json_extract(data,'$.modelID'), 'modelId',json_extract(data,'$.modelId'),
    'finish',json_extract(data,'$.finish'), 'status',json_extract(data,'$.status')) ELSE '{}' END AS data`;
}

function proxyRows(db, cols, provider, sessionId, minSec, maxSec) {
  const optCol = (col, fallback = 'NULL') => cols.has(col) ? `"${col}"` : `${fallback} AS "${col}"`;
  const sourceFilter = cols.has('data_source') ? "COALESCE(data_source, 'proxy') = 'proxy'" : '1 = 1';
  const appFamily = harnessFamily(provider);
  const appClause = appFamily === 'claude' ? "app_type IN ('claude', 'claude-desktop')" : 'app_type = ?';
  const params = appFamily === 'claude' ? [] : [appFamily];

  const scopeParts = [];
  if (cols.has('session_id') && sessionId) {
    scopeParts.push('session_id = ?');
    params.push(sessionId);
  }
  if (minSec !== null && maxSec !== null) {
    scopeParts.push('(created_at >= ? AND created_at <= ?)');
    params.push(minSec, maxSec);
  }
  if (!scopeParts.length) return [];

  const sql = `SELECT request_id, ${optCol('session_id')}, app_type, model, ${optCol('request_model')},
    ${optCol('pricing_model')}, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
    ${optCol('input_token_semantics', '0')}, latency_ms, first_token_ms, created_at
    FROM proxy_request_logs
    WHERE ${sourceFilter} AND status_code >= 200 AND status_code < 300
      AND (${appClause}) AND (${scopeParts.join(' OR ')})
    ORDER BY created_at DESC LIMIT 500`;
  return db.prepare(sql).all(...params);
}

/** Share the file checks, read-only connection and schema across one channel refresh. */
async function readCcSwitchProxyRows(dbPath, entries) {
  if (!entries.length || typeof dbPath !== 'string' || !dbPath || dbPath.includes('\0')) return;
  let canonical;
  try { canonical = await realpath(dbPath); } catch { return; }
  const [dbInfo, wal] = await Promise.all([info(canonical), info(canonical + '-wal')]);
  if (!dbInfo?.isFile()) return;
  const stamp = fileStamp(dbInfo) + ':' + (wal ? fileStamp(wal) : '');
  let db, cols;
  try {
    for (const entry of entries) {
      const { provider, sessionId, records } = entry;
      const times = records.map(record => record.createdAtSec).filter(Number.isFinite);
      const minSec = times.length ? Math.min(...times) - SESSION_PROXY_DEDUP_WINDOW_SECONDS : null;
      const maxSec = times.length ? Math.max(...times) + SESSION_PROXY_DEDUP_WINDOW_SECONDS : null;
      const cacheKey = JSON.stringify([canonical, provider, sessionId, minSec, maxSec]);
      const cached = ccSwitchCache.get(cacheKey);
      if (cached?.stamp === stamp) {
        entry.proxyRows = cached.rows;
        continue;
      }
      if (!db) {
        db = openReadonlyDatabase(canonical, 500);
        if (!tables(db).has('proxy_request_logs')) return;
        cols = columns(db, 'proxy_request_logs');
        const required = ['request_id', 'app_type', 'model', 'input_tokens', 'output_tokens', 'cache_read_tokens',
          'cache_creation_tokens', 'latency_ms', 'first_token_ms', 'status_code', 'created_at'];
        if (!required.every(col => cols.has(col))) return;
      }
      try {
        entry.proxyRows = proxyRows(db, cols, provider, sessionId, minSec, maxSec);
        ccSwitchCache.set(cacheKey, { stamp, rows: entry.proxyRows });
        trimCache(ccSwitchCache);
      } catch { /* Keep session logs when an optional proxy lookup fails. */ }
    }
  } catch { /* CC Switch is optional. */ }
  finally { db?.close(); }
}

async function candidateFor(provider, file, onUnavailable) {
  if (typeof file !== 'string' || !file || file.includes('\0')) return null;
  let canonical;
  try { canonical = await realpath(file); }
  catch (error) { reportDiscoveryError(error, onUnavailable); return null; }
  const metadata = await info(canonical, onUnavailable);
  return metadata?.isFile() ? { provider, path: canonical, info: metadata } : null;
}

export async function enrichChannelRecords(records, sessions, ccSwitchDb = defaultRoots().ccSwitchDb) {
  const entries = new Map();
  const keyOf = ({ provider, sessionId }) => JSON.stringify([provider, sessionId ?? '']);
  for (const { provider, sessionId } of sessions) entries.set(keyOf({ provider, sessionId }), { provider, sessionId, records: [] });
  for (const row of records) {
    const key = keyOf(row);
    if (!entries.has(key)) entries.set(key, { provider: row.provider, sessionId: row.sessionId, records: [] });
    entries.get(key).records.push(row);
  }
  const sources = [...entries.values()];
  await readCcSwitchProxyRows(ccSwitchDb, sources);
  return mergeChannelProxyRecords(sources);
}

// ---- Usage totals: every session written in the last 30 days, read whole, once per change. ----

// Session JSONL is streamed. Bound work per line and per discovery, not per conversation.
const USAGE_MAX_UNITS = 20_000, USAGE_MAX_DIRECTORIES = 5_000;

/** Every JSONL session file under a root that was written at or after cutoffMs; subagent folders are skipped. */
async function walkRecentJsonl(root, cutoffMs, onUnavailable, compressed) {
  const rootStat = await info(root, onUnavailable);
  if (!rootStat?.isDirectory()) return [];
  const found = [];
  const entries = walkLogTree(root, {
    maxDirectories: USAGE_MAX_DIRECTORIES, deduplicate: true, countCanonical: true,
    matches: name => /\.jsonl$/i.test(name) || (compressed && /\.jsonl\.zst$/i.test(name)),
    skip: name => skippedDirectories.has(name.toLowerCase()),
    onError: error => reportDiscoveryError(error, onUnavailable)
  });
  for await (const file of entries) {
    const metadata = await info(file, onUnavailable);
    if (metadata?.isFile() && metadata.mtimeMs >= cutoffMs) found.push({ path: file, size: metadata.size, mtimeMs: metadata.mtimeMs });
  }
  return found;
}


function readPacer(current = false, waitForHistory) {
  let spent = 0;
  return async bytes => {
    if (waitForHistory) {
      await yieldToRequests();
      return waitForHistory();
    }
    spent += bytes;
    if (!current && spent >= BACKFILL_BYTES) { spent %= BACKFILL_BYTES; await delay(250); }
    else await yieldToRequests();
  };
}

/** Session logs stream through the incremental parsers; long text never becomes one JavaScript string. */
async function readSessionRows(file, consume, pace, compact = true) {
  const { size } = await stat(file);
  if (!size) return true;
  let read = 0;
  const parse = chunks => readJsonChunks(chunks, consume, {
    compactAt: compact ? COMPACT_STRING_BYTES : 0, maxLine: MAX_SESSION_LINE_BYTES,
    pace: bytes => { read += bytes; return pace(bytes); }
  });
  if (/\.jsonl\.zst$/i.test(file)) {
    // A single compressed frame can contain the entire conversation. Apply backpressure
    // while decoding so neither that frame nor the uncompressed log must fit in memory.
    let complete;
    await pipeline(createReadStream(file, { end: size - 1 }), zlib.createZstdDecompress({ chunkSize: 256 * 1024 }),
      async chunks => { complete = await parse(chunks); });
    return complete;
  }
  const complete = await parse(fileChunks(file, size));
  if (read !== size) throw new Error('TPS usage file changed while reading');
  return complete;
}

const rolloutSuffix = /([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.jsonl$/i;
const parentThread = payload => shortText(payload?.forked_from_id) ??
  shortText(payload?.source?.subagent?.thread_spawn?.parent_thread_id);

function codexTimeline(selected) {
  const paths = new Map(), pages = new Map(), cache = new Map();
  for (const [filename, file] of selected) {
    const match = rolloutSuffix.exec(filename);
    const id = match?.[1] ?? filename.replace(/^rollout-/, '').slice(0, -6);
    paths.set(id, file.path);
    // A paginated filename ends with <thread UUID>_<physical page UUID>.
    const thread = match && filename[match.index - 1] === '_'
      ? rolloutSuffix.exec(filename.slice(0, match.index - 1) + '.jsonl')?.[1] : null;
    for (const key of new Set([id, thread].filter(Boolean))) {
      if (!pages.has(key)) pages.set(key, []);
      pages.get(key).push(filename);
    }
  }
  return {
    paths,
    async history(file, pace) {
      if (cache.has(file)) return cache.get(file);
      const signatures = [];
      let totals = null;
      await readSessionRows(file, row => {
        if (row.type !== 'event_msg' || row.payload?.type !== 'token_count') return;
        const signature = codexTokenSignature(row.payload.info);
        if (signature) signatures.push(signature);
        const total = parseCodexTokens(row.payload.info?.total_token_usage);
        if (total) totals = highWater(totals, total);
      }, pace);
      const result = { signatures, totals };
      cache.set(file, result);
      trimCache(cache, 8);
      return result;
    },
    async baseline(filename, thread, base, pace) {
      for (const id of new Set([thread, base].filter(Boolean))) {
        const previous = (pages.get(id) ?? []).filter(name => name < filename).sort().reverse();
        for (const name of previous) {
          const { totals } = await this.history(selected.get(name).path, pace);
          if (totals) return totals;
        }
      }
      if (base) throw new Error('Codex history base unavailable');
      return null;
    }
  };
}

async function codexFileRecords(file, pace, fileOrder, timeline) {
  const metadata = await stat(file);
  if (!metadata.isFile()) throw new Error('not_a_regular_file');
  const filename = logicalFilename(file);
  const physical = rolloutSuffix.exec(filename)?.[1];
  let sessionId = null, cwd = null, parent = null, continuation = false;
  let baseThread = null, awaitingFirstTotal = false, baseline = null;
  const snapshots = [];
  const parser = createCodexParser(() => physical ?? sessionId, {
    limit: Infinity,
    alignParent: () => !!parent || continuation,
    initialTotals: () => baseline,
    onSnapshot(signature, before) {
      if (parent) snapshots.push({ signature, before });
    }
  });
  const complete = await readSessionRows(file, row => {
    if (row.type === 'session_meta' && !sessionId) {
      const payload = object(row.payload);
      sessionId = shortText(payload?.id);
      cwd = shortText(payload?.cwd);
      baseThread = shortText(payload?.history_base?.thread_id);
      continuation = !!sessionId && (baseThread === sessionId ||
        (physical && filename.endsWith(sessionId + '_' + physical + '.jsonl') &&
          (payload.history_mode === 'paginated' || payload.history_base || parentThread(payload))));
      awaitingFirstTotal = continuation;
      const candidate = !continuation && timeline.paths.get(parentThread(payload));
      if (candidate && candidate !== file) parent = candidate;
    }
    // Only a cumulative-only first snapshot needs a previous page. An exact
    // last_token_usage is already the delta, regardless of inherited counters.
    if (awaitingFirstTotal && row.type === 'event_msg' && row.payload?.type === 'token_count') {
      const info = row.payload.info;
      const total = parseCodexTokens(info?.total_token_usage);
      if (total) {
        awaitingFirstTotal = false;
        if (!parseCodexTokens(info.last_token_usage)) {
          return timeline.baseline(filename, sessionId, baseThread, pace).then(previous => {
            if (previous && total.input >= previous.input) baseline = previous;
            parser.feed([row]);
          });
        }
      }
    }
    parser.feed([row]);
  }, pace);
  sessionId ??= physical ?? 'file-' + sha(filename).slice(0, 16);
  let records = parser.finish(fileOrder);
  if (parent && snapshots.length) {
    // A fork or spawned thread can replay an ordered subset of the parent's history,
    // sometimes with new timestamps. Only suppress its matching initial run.
    const { signatures: history } = await timeline.history(parent, pace);
    let offset = 0, copied = Infinity;
    for (const { signature, before } of snapshots) {
      const match = history.indexOf(signature, offset);
      if (match < 0) { copied = before; break; }
      offset = match + 1;
    }
    records = records.filter(record => {
      const suffix = record.id.slice(record.id.lastIndexOf(':') + 1);
      return record.id.includes(':usage:') || Number(suffix) > copied;
    });
  }
  return { complete, records: records.map(record => ({ ...record, sessionId, cwd, provider: 'codex' })) };
}

async function sessionFileRecords(provider, file, isSubagent, pace, fallback = {}) {
  const metadata = await stat(file);
  if (!metadata.isFile()) throw new Error('not_a_regular_file');
  const cursor = createJsonlCursor('', provider, '', { isSubagent, limit: Infinity });
  const complete = await readSessionRows(file, row => cursor.add(row), pace);
  const sessionId = cursor.sessionId ?? fallback.sessionId ?? null;
  const cwd = cursor.cwd ?? fallback.cwd ?? null;
  return { complete, sessionId, cwd, records: cursor.finish().map(record => ({ ...record, sessionId, cwd, provider })) };
}

function logicalFilename(file) {
  return path.basename(file).replace(/\.zst$/i, '');
}

async function fileUsageUnit(provider, file, onUnavailable, excludeOhMyPi = false, timeline) {
  // Claude keeps subagent calls in <session>/subagents; they belong to the parent session's unit.
  let incomplete = false;
  const subagents = provider === 'claude'
    ? (await collectClaudeSubagentCandidates(file.path, path.basename(file.path, '.jsonl'), () => { incomplete = true; }))
      .map(candidate => ({ path: candidate.path, size: candidate.info.size, mtimeMs: candidate.info.mtimeMs }))
    : [];
  if (incomplete) {
    onUnavailable?.();
    return null;
  }
  const stamp = [
    identity(file.path), file.size, file.mtimeMs,
    USAGE_REVISION,
    ...subagents.map(item => `${item.size}:${item.mtimeMs}`)
  ].join(':');
  return {
    // A switch between mirrored files replaces the same logical unit, including its retained counts.
    key: identity(`${provider}|${logicalFilename(file.path)}`),
    provider, file: file.path, name: logicalFilename(file.path).slice(0, -6),
    stamp,
    bytes: file.size + subagents.reduce((sum, item) => sum + item.size, 0),
    mtimeMs: Math.max(file.mtimeMs, ...subagents.map(item => item.mtimeMs)),
    read: async (pace = readPacer(), previousStamp) => {
      const incremental = provider === 'codex' && previousStamp !== undefined;
      if (excludeOhMyPi && provider === 'pi') {
        // Pi and Oh My Pi can share a session directory. Only Oh My Pi writes a title slot before the header.
        const handle = await open(file.path, 'r');
        let first;
        try { first = (await readAt(handle, 0, 4096)).toString('utf8').split('\n', 1)[0]; }
        finally { await handle.close(); }
        if (json(first)?.type === 'title') return { records: [], complete: true };
      }
      const result = provider === 'codex' ? await codexFileRecords(file.path, pace, incremental, timeline)
        : await sessionFileRecords(provider, file.path, false, pace,
          provider === 'claude' ? { sessionId: path.basename(file.path, '.jsonl') } : undefined);
      for (const item of subagents) {
        const child = await sessionFileRecords('claude', item.path, true, pace, result);
        result.records = result.records.concat(child.records);
        result.complete &&= child.complete;
      }
      let unchanged = true;
      for (const item of [file, ...subagents]) {
        const current = await stat(item.path);
        if (current.size !== item.size || current.mtimeMs !== item.mtimeMs) unchanged = false;
      }
      const newestMtime = Math.max(file.mtimeMs, ...subagents.map(item => item.mtimeMs));
      const stalePartial = unchanged && (Date.now() - newestMtime >= PARTIAL_TAIL_GRACE_MS);
      // A stalled partial line is retried on the next file change. The cursor
      // includes only complete requests, so a later append still picks it up.
      const complete = unchanged && (result.complete !== false || stalePartial);
      return incremental ? { ...codexIncrement(result.records, stamp, previousStamp), complete }
        : { records: result.records, complete };
    }
  };
}

async function readOpenCodeSession(dbPath, v2, sessionId, cwd, pace, legacyDirectory) {
  const db = openReadonlyDatabase(dbPath);
  try {
    const messageTable = v2 ? 'session_message' : 'message', orderColumn = v2 ? 'seq' : 'rowid';
    const rows = db.prepare(`SELECT id,${v2 ? 'type' : 'NULL AS type'},time_created,${projectedData()}
      FROM ${messageTable} WHERE session_id=? ORDER BY ${orderColumn} ASC`).iterate(sessionId);
    const records = new Map();
    let batch = [];
    function collect() {
      for (const record of parseOpenCodeRows(batch, v2, { limit: Infinity })) records.set(record.id, record);
      batch = [];
    }
    for (const row of rows) {
      batch.push(row);
      if (batch.length < 512) continue;
      collect();
      await pace(512 * 1024);
    }
    collect();
    // The old tables freeze on migration. Read them only to identify and
    // reconstruct entries an older TPS collector already counted under v1.
    if (v2 && legacyDirectory !== undefined) {
      const legacy = await readOpenCodeSession(dbPath, false, sessionId, legacyDirectory, pace);
      for (const old of legacy.records) {
        const current = records.get(old.id);
        if (current && current.createdAtSec === old.createdAtSec) current.openCodeV1 = old;
      }
    }
    const provider = openCodeHarness(v2);
    return { complete: true, records: [...records.values()].map(record => ({ ...record, sessionId, cwd, provider })) };
  } finally { db.close(); }
}

/** One unit per OpenCode session updated since cutoffMs; the unit's stamp includes its message count. */
async function openCodeUsageUnits(dbPath, cutoffMs, onUnavailable) {
  const database = await info(dbPath, onUnavailable);
  if (!database?.isFile()) return [];
  const units = [];
  let db;
  try {
    db = openReadonlyDatabase(dbPath);
    const available = tables(db);
    const v2 = available.has('session_v2') && available.has('session_message');
    const table = v2 ? 'session_v2' : 'session', messageTable = v2 ? 'session_message' : 'message';
    if (!available.has(table) || !available.has(messageTable)) return units;
    const sessionColumns = columns(db, table);
    if (!sessionColumns.has('id') || !sessionColumns.has('time_updated')) return units;
    const provider = openCodeHarness(v2);
    const directory = sessionColumns.has('directory') ? 's.directory' : 'NULL AS directory';
    // New messages may arrive without time_updated changing. Count them in the
    // same query. Without an index, group once instead of scanning per session.
    const indexed = db.prepare(`SELECT 1 FROM pragma_index_list(?) i, pragma_index_info(i.name) c
      WHERE i.partial=0 AND c.seqno=0 AND c.name='session_id' LIMIT 1`).get(messageTable);
    const counts = indexed
      ? `(SELECT COUNT(*) FROM ${messageTable} m WHERE m.session_id=s.id) AS n FROM ${table} s`
      : `coalesce(m.n, 0) AS n FROM ${table} s LEFT JOIN
          (SELECT session_id, COUNT(*) AS n FROM ${messageTable} GROUP BY session_id) m ON m.session_id=s.id`;
    const legacy = new Map();
    if (v2 && available.has('session') && available.has('message') && columns(db, 'message').has('data')) {
      const directory = columns(db, 'session').has('directory') ? 'directory' : 'NULL';
      for (const row of db.prepare(`SELECT id, ${directory} AS cwd FROM session`).iterate()) legacy.set(row.id, row.cwd);
    }
    const rows = db.prepare(`SELECT s.id, s.time_updated, ${directory}, ${counts} WHERE s.time_updated >= ?`).iterate(cutoffMs);
    for (const row of rows) {
      const count = Number(row.n);
      const previous = legacy.get(row.id);
      units.push({
        key: identity(`${provider}|${dbPath}|${row.id}`),
        provider: harnessFamily(provider), sessionId: row.id,
        stamp: `${row.time_updated}:${count}:${USAGE_REVISION}${previous === undefined ? '' : '-v2'}`,
        bytes: count * 1024,
        mtimeMs: Number(row.time_updated) || 0,
        read: (pace = readPacer()) => readOpenCodeSession(dbPath, v2, row.id, row.directory, pace, previous)
      });
      if (units.length % 64 === 0) await yieldToRequests();
    }
  } finally { db?.close(); }
  return units;
}

/** Antigravity: one unit per conversation whose transcript was written since cutoffMs; timing comes from its native store. */
async function antigravityUsageUnits(brainRoot, cutoffMs, onUnavailable) {
  if (!(await info(brainRoot, onUnavailable))?.isDirectory()) return [];
  let entries;
  try { entries = await readdir(brainRoot, { withFileTypes: true }); }
  catch (error) { reportDiscoveryError(error, onUnavailable); return []; }
  const units = [];
  for (const entry of entries.slice(0, USAGE_MAX_UNITS)) {
    if (!entry.isDirectory() || !safeSegment(entry.name)) continue;
    const transcript = path.join(brainRoot, entry.name, '.system_generated', 'logs', 'transcript.jsonl');
    const metadata = await info(transcript, onUnavailable);
    if (!metadata?.isFile() || metadata.mtimeMs < cutoffMs) continue;
    units.push({
      key: identity(`antigravity|${transcript}`),
      provider: 'antigravity', sessionId: entry.name,
      stamp: `${metadata.size}:${metadata.mtimeMs}:${await antigravityNativeStamp(transcript)}:${USAGE_REVISION}`,
      bytes: metadata.size,
      mtimeMs: metadata.mtimeMs,
      read: (pace = readPacer()) => readAntigravityUsage(transcript, entry.name, pace)
    });
  }
  return units;
}

async function readAntigravityUsage(transcript, conversationId, pace) {
  const metadata = await stat(transcript);
  if (!metadata.isFile()) throw new Error('not_a_regular_file');
  const native = await readAntigravityTimings(transcript);
  const excluded = new Set();
  const cursor = createJsonlCursor('', 'antigravity', '', { sessionId: conversationId, limit: Infinity, excluded });
  // Antigravity reads its model switches from message text, so its long strings stay whole.
  const complete = await readSessionRows(transcript, row => cursor.add(row), pace, false);
  const records = cursor.finish(native);
  const cwd = await antigravityWorkspace(transcript, process.platform).catch(() => null);
  // Only explicit non-billable steps in a complete file can correct an earlier import.
  return { complete, records: records.map(record => ({ ...record, sessionId: conversationId, cwd, provider: 'antigravity' })),
    excluded: complete ? [...excluded].map(step => ({ sessionId: conversationId, step })) : [] };
}

/** Descriptors for the usage index: Codex, Claude and Pi session files, OpenCode sessions, and Antigravity conversations. */
export async function discoverUsageUnits(cutoffMs, options = {}) {
  const { onUnavailable } = options;
  const roots = await configuredRoots(options.roots, options.includeDefaults !== false, onUnavailable);
  const enabled = provider => !options.providers || options.providers.includes(provider);
  // Mirrors are append-only transcripts. Keep the largest copy; use its modification time to break ties.
  // A sync can give a stale copy a newer mtime, so root order and mtime alone cannot identify the fullest log.
  const units = [];
  for (const provider of ['codex', 'claude', 'pi']) {
    if (!enabled(provider)) continue;
    const selected = new Map();
    for (const root of (roots[provider] ?? []).slice(0, 100)) {
      for (const file of await walkRecentJsonl(root, cutoffMs, onUnavailable, provider === 'codex')) {
        const filename = logicalFilename(file.path), previous = selected.get(filename);
        if (!previous && units.length + selected.size >= USAGE_MAX_UNITS) continue;
        // The two representations have incomparable sizes. Prefer the newer one, then plain JSONL.
        const compressed = /\.zst$/i.test(file.path);
        if (!previous || (compressed !== /\.zst$/i.test(previous.path)
          ? file.mtimeMs > previous.mtimeMs || (file.mtimeMs === previous.mtimeMs && !compressed)
          : file.size > previous.size || (file.size === previous.size && file.mtimeMs > previous.mtimeMs))) {
          selected.set(filename, file);
        }
      }
    }
    const timeline = provider === 'codex' ? codexTimeline(selected) : null;
    for (const file of selected.values()) {
      const unit = await fileUsageUnit(provider, file, onUnavailable, options.excludeOhMyPi, timeline);
      if (unit) units.push(unit);
    }
  }
  for (const root of (enabled('opencode') ? roots.opencode : []).slice(0, 10)) {
    try { units.push(...await openCodeUsageUnits(root, cutoffMs, onUnavailable)); }
    catch { onUnavailable?.(); }
  }
  for (const root of (enabled('antigravity') ? roots.antigravity : []).slice(0, 10)) {
    units.push(...await antigravityUsageUnits(root, cutoffMs, onUnavailable));
  }
  for (const source of enabled('hermes') ? await hermesSources(roots.hermes, cutoffMs, onUnavailable) : []) {
    units.push({
      key: identity(`hermes|${source.root}`),
      stamp: source.stamp,
      bytes: source.bytes,
      mtimeMs: source.mtimeMs,
      read: async (pace = readPacer()) => ({ complete: true, records: await readHermesRecords(source, pace) })
    });
  }
  return units;
}

const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const millisecondTimestamp = value => epochMilliseconds(value, 'milliseconds');

export const SPEED_MIN_OUTPUT_TOKENS = 100;
export const SPEED_MIN_GENERATION_MS = 100;
export const SPEED_ESTIMATE_MIN_OUTPUT_TOKENS = 200;
export const SPEED_ESTIMATE_MIN_DURATION_MS = 1000;
const HERMES_MIN_OUTPUT_TOKENS = 20;
const HERMES_MIN_DURATION_MS = 300;
export const MIN_PLAUSIBLE_LATENCY_MS = 100;
export const MAX_PLAUSIBLE_LATENCY_MS = 60 * 60 * 1000;
export const SESSION_PROXY_DEDUP_WINDOW_SECONDS = 600;

const MAX_CHAIN_HOPS = 32;
const SAME_FLUSH_SLACK_MS = 100;
const CODEX_USAGE_KEYS = [
  'input_tokens', 'cached_input_tokens', 'cache_read_input_tokens',
  'output_tokens', 'reasoning_output_tokens', 'total_tokens'
];

export function estimatedLatencyMs(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const latency = Math.round(endMs - startMs);
  return latency >= MIN_PLAUSIBLE_LATENCY_MS && latency <= MAX_PLAUSIBLE_LATENCY_MS ? latency : null;
}

export function estimatedFirstTokenMs(startMs, firstOutputMs, latencyMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(firstOutputMs) || !Number.isFinite(latencyMs) || latencyMs <= 0) return null;
  const firstToken = Math.round(firstOutputMs - startMs);
  return firstToken > 0 && firstToken <= latencyMs ? firstToken : null;
}

export function isSessionLogSource(dataSource) {
  return typeof dataSource === 'string' && dataSource.length > 0 && dataSource !== 'proxy';
}

export function computeSpeedMetrics({ outputTokens, durationMs, firstTokenMs = null, dataSource = 'session_log' }) {
  const output = count(outputTokens);
  const latency = count(durationMs);
  const firstToken = count(firstTokenMs);
  if (!isSessionLogSource(dataSource)) {
    const generationMs = latency !== null && firstToken !== null && latency > firstToken ? latency - firstToken : null;
    if (output !== null && output >= SPEED_MIN_OUTPUT_TOKENS && generationMs !== null && generationMs >= SPEED_MIN_GENERATION_MS) {
      const tps = output / (generationMs / 1000);
      if (Number.isFinite(tps) && tps > 0) {
        return { tokensPerSecond: tps, isEstimatedSpeed: false, generationMs };
      }
    }
    return { tokensPerSecond: null, isEstimatedSpeed: false, generationMs };
  }
  const minimumOutput = dataSource === 'hermes_log' ? HERMES_MIN_OUTPUT_TOKENS : SPEED_ESTIMATE_MIN_OUTPUT_TOKENS;
  const minimumDuration = dataSource === 'hermes_log' ? HERMES_MIN_DURATION_MS : SPEED_ESTIMATE_MIN_DURATION_MS;
  if (output !== null && output >= minimumOutput && latency !== null && latency >= minimumDuration) {
    const tps = output / (latency / 1000);
    if (Number.isFinite(tps) && tps > 0) {
      return { tokensPerSecond: tps, isEstimatedSpeed: true, generationMs: null };
    }
  }
  return { tokensPerSecond: null, isEstimatedSpeed: false, generationMs: null };
}

export function normalizeCodexModel(value) {
  const raw = shortText(value);
  if (!raw) return null;
  const afterSlash = raw.slice(raw.lastIndexOf('/') + 1).trim().toLowerCase();
  if (!afterSlash) return null;
  return afterSlash.replace(/-\d{4}-\d{2}-\d{2}$/, '').replace(/-\d{8}$/, '') || null;
}

function computeCacheHitRate(inputTokens, cacheReadTokens, cacheCreationTokens, cacheInclusive = false) {
  const input = count(inputTokens), read = count(cacheReadTokens), write = count(cacheCreationTokens);
  if (input === null || read === null || write === null) return null;
  const fresh = cacheInclusive ? Math.max(0, input - read - write) : input;
  const cacheable = fresh + write + read;
  return cacheable > 0 && read <= cacheable ? read / cacheable : null;
}

function buildRecord({
  id, rawId = null, completedAt, createdAtSec = null, dataSource,
  inputTokens = 0, cacheReadTokens = 0, cacheCreationTokens = 0, cacheInclusive = false,
  outputTokens, durationMs, firstTokenMs = null, model = null, isSubagent = false
}) {
  if (!Number.isFinite(completedAt)) return null;
  const inTok = count(inputTokens) ?? 0;
  const readTok = count(cacheReadTokens) ?? 0;
  const writeTok = count(cacheCreationTokens) ?? 0;
  const freshInputTokens = cacheInclusive ? Math.max(0, inTok - readTok - writeTok) : inTok;
  const outTok = count(outputTokens);
  const latency = count(durationMs);
  const validDuration = latency !== null && latency > 0 ? latency : null;
  const validFirstToken = validDuration !== null && count(firstTokenMs) !== null && firstTokenMs > 0 && firstTokenMs <= validDuration
    ? count(firstTokenMs) : null;
  const speed = computeSpeedMetrics({ outputTokens: outTok, durationMs: validDuration, firstTokenMs: validFirstToken, dataSource });
  const cacheHitRate = computeCacheHitRate(inTok, readTok, writeTok, cacheInclusive);
  const sec = Number.isFinite(createdAtSec) ? Math.floor(createdAtSec) : Math.floor(completedAt / 1000);
  const cleanModel = shortText(model);
  return {
    id,
    ...(rawId ? { rawId } : {}),
    completedAt,
    createdAtSec: sec,
    dataSource,
    freshInputTokens,
    outputTokens: outTok,
    cacheReadTokens: readTok,
    cacheCreationTokens: writeTok,
    durationMs: validDuration,
    firstTokenMs: validFirstToken,
    generationMs: speed.generationMs,
    tokensPerSecond: speed.tokensPerSecond,
    isEstimatedSpeed: speed.isEstimatedSpeed,
    ...(cacheHitRate !== null ? { cacheHitRate } : {}),
    ...(cleanModel && cleanModel !== 'unknown' ? { model: cleanModel } : {}),
    ...(isSubagent ? { isSubagent: true } : {})
  };
}

export function buildHermesRecord({ cacheReported, ...request }) {
  const result = buildRecord({ ...request, dataSource: 'hermes_log', cacheInclusive: true });
  if (result && !cacheReported) delete result.cacheHitRate;
  return result;
}

const maxOpt = (a, b) => a === null ? b : b === null ? a : Math.max(a, b);

function parseCodexTokens(value) {
  const obj = object(value);
  if (!obj || !CODEX_USAGE_KEYS.some(key => count(obj[key]) !== null)) return null;
  return {
    input: count(obj.input_tokens) ?? 0,
    cachedInput: count(obj.cached_input_tokens) ?? count(obj.cache_read_input_tokens) ?? 0,
    cacheWriteInput: count(obj.cache_write_input_tokens) ?? 0,
    output: count(obj.output_tokens) ?? 0,
    reasoningOutput: count(obj.reasoning_output_tokens),
    total: count(obj.total_tokens)
  };
}

function highWater(previous, current) {
  if (!previous) return current;
  return {
    input: Math.max(previous.input, current.input),
    cachedInput: Math.max(previous.cachedInput, current.cachedInput),
    cacheWriteInput: Math.max(previous.cacheWriteInput, current.cacheWriteInput),
    output: Math.max(previous.output, current.output)
  };
}

function codexTokenSignature(info) {
  const total = object(info?.total_token_usage), last = object(info?.last_token_usage);
  if (!parseCodexTokens(total) && !parseCodexTokens(last)) return null;
  const pick = src => src ? [
    count(src.input_tokens),
    count(src.cached_input_tokens) ?? count(src.cache_read_input_tokens),
    count(src.output_tokens),
    count(src.reasoning_output_tokens),
    count(src.total_tokens)
  ] : null;
  return JSON.stringify([pick(total), pick(last)]);
}

/** Incremental Codex parser: feed row batches in order, then finish. Same results as one call with all rows.
 *  `sessionId` may be a getter: the cursor can learn the id from a session_meta row that arrives after this parser is built. */
export function createCodexParser(sessionId, { truncated = false, limit = 100, forkedAt: initialForkedAt = null,
  alignParent, onSnapshot, initialTotals } = {}) {
  const sessionIdOf = typeof sessionId === 'function' ? sessionId : () => sessionId;
  const idPrefix = current => `codex_session:${current || 'session'}:`;
  let results = [];
  const lastSignatureBySource = new Map();
  let previousTokenSignature = null;
  let totalHighWater = null;
  let currentModel = null;
  let eventIndex = 0;
  let seenSessionMeta = false;
  let forkedAt = Number.isFinite(initialForkedAt) ? initialForkedAt : null;

  let lastBoundaryMs = null;
  let requestStartMs = null;
  let lastModelOutputMs = null;
  let toolOutputAfterModelOutputMs = null;
  let firstOutputMs = null;
  let usageRecord = null;
  let pendingUsageRecord = null;
  let lastTokenCountMs = null;

  const resetInFlight = boundaryMs => {
    requestStartMs = null;
    lastModelOutputMs = null;
    toolOutputAfterModelOutputMs = null;
    firstOutputMs = null;
    usageRecord = null;
    if (boundaryMs !== null) lastBoundaryMs = maxOpt(lastBoundaryMs, boundaryMs);
  };

  const finishRequest = (tokenCountMs, last) => {
    const startMs = requestStartMs ?? lastBoundaryMs;
    const saved = usageRecord;
    const recordEndMs = saved && (last === null || (
      saved.usage.input === last.input &&
      saved.usage.cachedInput === last.cachedInput &&
      saved.usage.output === last.output
    )) ? saved.timestampMs : null;
    const waitedForTools = toolOutputAfterModelOutputMs !== null &&
      (tokenCountMs === null || (tokenCountMs - toolOutputAfterModelOutputMs) <= SAME_FLUSH_SLACK_MS);
    const endMs = recordEndMs ?? (waitedForTools ? lastModelOutputMs : tokenCountMs);
    const latencyMs = startMs !== null && endMs !== null ? estimatedLatencyMs(startMs, endMs) : null;
    const ttftMs = startMs !== null && firstOutputMs !== null && latencyMs !== null
      ? estimatedFirstTokenMs(startMs, firstOutputMs, latencyMs) : null;
    resetInFlight(tokenCountMs);
    if (tokenCountMs !== null) lastTokenCountMs = tokenCountMs;
    return { latencyMs, firstTokenMs: ttftMs, endMs: endMs ?? tokenCountMs };
  };

  let rowIndex = 0;
  const feed = batch => {
  for (const row of batch) {
    const i = rowIndex++;
    const atRaw = millisecondTimestamp(row.timestamp), at = Number.isFinite(atRaw) ? atRaw : null;
    const payload = object(row.payload);

    if (row.type === 'session_meta') {
      if (!seenSessionMeta) {
        seenSessionMeta = true;
        if (forkedAt === null && parentThread(payload) && !alignParent?.()) {
          const ts = millisecondTimestamp(payload.timestamp);
          forkedAt = Number.isFinite(ts) ? ts : at;
        }
      }
      continue;
    }

    if (row.type === 'turn_context') {
      const m = normalizeCodexModel(payload?.model ?? object(payload?.info)?.model);
      if (m) currentModel = m;
      if (at !== null) lastBoundaryMs = maxOpt(lastBoundaryMs, at);
      continue;
    }

    if (row.type === 'response_item' && payload) {
      const pType = typeof payload.type === 'string' ? payload.type : '';
      if (pType === 'message' && payload.role !== 'assistant') {
        if (at !== null) lastBoundaryMs = maxOpt(lastBoundaryMs, at);
      } else if (pType.endsWith('_output')) {
        if (at !== null) {
          lastBoundaryMs = maxOpt(lastBoundaryMs, at);
          if (lastModelOutputMs !== null) toolOutputAfterModelOutputMs = at;
        }
      } else if ((pType === 'message' && payload.role === 'assistant') || pType === 'reasoning' || pType.endsWith('_call')) {
        if (at !== null) {
          const trailingFlush = requestStartMs === null && lastTokenCountMs !== null && (at - lastTokenCountMs) <= SAME_FLUSH_SLACK_MS;
          if (!trailingFlush) {
            if (requestStartMs === null) requestStartMs = lastBoundaryMs;
            lastModelOutputMs = at;
            toolOutputAfterModelOutputMs = null;
          }
        }
      }
      continue;
    }

    if (row.type === 'token_usage_record' && payload) {
      const parsedUsage = parseCodexTokens(payload.usage);
      if (parsedUsage) {
        usageRecord = { timestampMs: at, usage: parsedUsage };
        pendingUsageRecord = {
          timestampMs: at,
          usage: parsedUsage,
          key: shortText(payload.response_id) ?? `line-${i}`,
          model: currentModel
        };
      }
      continue;
    }

    if (row.type !== 'event_msg' || !payload) continue;

    if (payload.type === 'thread_settings_applied') {
      const m = normalizeCodexModel(object(payload.thread_settings)?.model);
      if (m) currentModel = m;
      continue;
    }

    if (payload.type === 'item_completed') {
      const itemType = object(payload.item)?.type;
      if (itemType === 'Reasoning' || itemType === 'AgentMessage') {
        const startedAt = count(payload.started_at_ms);
        if (startedAt !== null && startedAt > 0) {
          firstOutputMs = firstOutputMs === null ? startedAt : Math.min(firstOutputMs, startedAt);
        }
      }
      continue;
    }

    if (payload.type === 'task_started' || payload.type === 'turn_started' || payload.type === 'turn_aborted') {
      resetInFlight(at);
      continue;
    }

    if (payload.type !== 'token_count') continue;
    const info = object(payload.info);
    if (!info) continue;
    const explicitModel = normalizeCodexModel(info.model ?? info.model_name ?? payload.model);
    if (explicitModel) currentModel = explicitModel;

    const signature = codexTokenSignature(info);
    if (!signature) continue;
    const total = parseCodexTokens(info.total_token_usage);
    const last = parseCodexTokens(info.last_token_usage);
    const limitId = shortText(object(payload.rate_limits)?.limit_id) ?? '';
    const isDuplicate = total !== null && (
      lastSignatureBySource.get(limitId) === signature || previousTokenSignature === signature
    );
    if (total !== null) lastSignatureBySource.set(limitId, signature);
    previousTokenSignature = signature;

    if (pendingUsageRecord) {
      const pending = pendingUsageRecord;
      pendingUsageRecord = null;
      const lastIsZero = last !== null && last.input === 0 && last.cachedInput === 0 && last.cacheWriteInput === 0 && last.output === 0;
      const matchesPending = last !== null &&
        last.input === pending.usage.input &&
        last.cachedInput === pending.usage.cachedInput &&
        last.cacheWriteInput === pending.usage.cacheWriteInput &&
        last.output === pending.usage.output;
      if (lastIsZero && !matchesPending && (pending.usage.input > 0 || pending.usage.cachedInput > 0 || pending.usage.output > 0)) {
        const u = pending.usage;
        const clampedRead = Math.min(u.cachedInput, u.input);
        const clampedWrite = Math.min(u.cacheWriteInput, u.input - clampedRead);
        if (pending.timestampMs !== null) {
          results.push(buildRecord({
            id: `${idPrefix(sessionIdOf())}usage:${pending.key}`,
            completedAt: pending.timestampMs,
            dataSource: 'codex_session',
            inputTokens: u.input,
            cacheReadTokens: clampedRead,
            cacheCreationTokens: clampedWrite,
            cacheInclusive: true,
            outputTokens: u.output,
            durationMs: null,
            model: pending.model
          }));
        }
      }
    }

    onSnapshot?.(signature, eventIndex);
    if (isDuplicate) continue;
    const previous = totalHighWater ?? initialTotals?.();
    if (total) totalHighWater = highWater(previous, total);

    // Without a parent file, a pre-fork timestamp can still establish the
    // inherited counters. A truncated tail likewise lacks its starting total.
    if ((forkedAt !== null && at !== null && at < forkedAt - 1000) || (truncated && !previous && !last)) {
      resetInFlight(at);
      if (at !== null) lastTokenCountMs = at;
      continue;
    }

    const delta = last ?? {
      input: Math.max(0, total.input - (previous?.input ?? 0)),
      cachedInput: Math.max(0, total.cachedInput - (previous?.cachedInput ?? 0)),
      cacheWriteInput: Math.max(0, total.cacheWriteInput - (previous?.cacheWriteInput ?? 0)),
      output: Math.max(0, total.output - (previous?.output ?? 0))
    };

    const cachedInput = Math.min(delta.cachedInput, delta.input);
    const cacheWriteInput = Math.min(delta.cacheWriteInput, delta.input - cachedInput);
    if (delta.input === 0 && cachedInput === 0 && delta.output === 0) continue;

    const timing = finishRequest(at, last);
    // The token_count event assigns the reporting day. Timing can end before a tool flush.
    const completedAt = at ?? timing.endMs;
    if (completedAt === null) continue;
    eventIndex += 1;
    results.push(buildRecord({
      id: `${idPrefix(sessionIdOf())}${eventIndex}`,
      completedAt,
      dataSource: 'codex_session',
      inputTokens: delta.input,
      cacheReadTokens: cachedInput,
      cacheCreationTokens: cacheWriteInput,
      cacheInclusive: true,
      outputTokens: delta.output,
      durationMs: timing.latencyMs,
      firstTokenMs: timing.firstTokenMs,
      model: currentModel
    }));
  }
  if (results.length > limit * 2) results = recentRecords(results, limit);
  };
  return {
    feed,
    finish(fileOrder = false) {
      // IDs are minted per batch, so a session_meta row that arrived later applies to every record minted without it.
      const current = sessionIdOf();
      if (current) {
        for (const record of results) {
          if (record?.id.startsWith(idPrefix(null))) record.id = idPrefix(current) + record.id.slice(idPrefix(null).length);
        }
      }
      return fileOrder ? results.filter(Boolean) : recentRecords(results, limit);
    }
  };
}

export function createClaudeParser({ isSubagent = false, limit = 100 } = {}) {
  const chain = new Map();
  const messages = new Map();
  const timings = new Map();

  function addRow(row) {
    const uuid = shortText(row.uuid);
    const atRaw = millisecondTimestamp(row.timestamp), at = Number.isFinite(atRaw) ? atRaw : null;
    if (uuid) {
      chain.set(uuid, {
        parent: shortText(row.parentUuid),
        timestampMs: at,
        isAttachment: row.type === 'attachment'
      });
    }
    if (row.type !== 'assistant') return;
    const message = object(row.message);
    if (!message) return;
    const msgId = shortText(message.id) ?? uuid;
    if (!msgId) return;

    const usage = object(message.usage);
    const inputTokens = count(usage?.input_tokens) ?? 0;
    const outputTokens = count(usage?.output_tokens) ?? 0;
    const cacheReadTokens = count(usage?.cache_read_input_tokens) ?? 0;
    const cacheCreationTokens = count(usage?.cache_creation_input_tokens) ?? 0;
    const stopReason = shortText(message.stop_reason);
    const model = shortText(message.model);
    const sidechain = Boolean(isSubagent || row.isSidechain === true);

    let timing = timings.get(msgId);
    if (!timing) {
      const blockIndex = row.apiBlockIndex;
      const startsAtFirstBlock = blockIndex === undefined || blockIndex === null || blockIndex === 0;
      const thinkingDuration = count(row.thinkingDurationMs);
      const firstBlock = Array.isArray(message.content) ? object(message.content[0]) : null;
      const firstOutputMs = startsAtFirstBlock && at !== null && thinkingDuration !== null && thinkingDuration > 0 && firstBlock?.type === 'thinking'
        ? at - thinkingDuration : null;
      timing = {
        firstParent: shortText(row.parentUuid),
        startsAtFirstBlock,
        endMs: at ?? -Infinity,
        firstOutputMs
      };
      timings.set(msgId, timing);
    } else if (at !== null && at > timing.endMs) {
      timing.endMs = at;
    }

    const existing = messages.get(msgId);
    const hasStop = stopReason !== null, existingHasStop = existing ? existing.stopReason !== null : false;
    const shouldReplace = !existing || (hasStop && !existingHasStop) ||
      (hasStop === existingHasStop && outputTokens > existing.outputTokens);
    if (shouldReplace) {
      messages.set(msgId, {
        msgId,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheCreationTokens,
        stopReason,
        model: model ?? existing?.model ?? null,
        timestampMs: at ?? existing?.timestampMs ?? null,
        isSubagent: sidechain || Boolean(existing?.isSubagent)
      });
    } else if (existing) {
      if (!existing.model && model) existing.model = model;
      if (sidechain) existing.isSubagent = true;
    }
  }

  const resolveRequestStartMs = firstParent => {
    let cursor = firstParent;
    for (let hop = 0; hop < MAX_CHAIN_HOPS && cursor; hop++) {
      const node = chain.get(cursor);
      if (!node) return null;
      if (!node.isAttachment) return node.timestampMs;
      cursor = node.parent;
    }
    return null;
  };

  function buildMessage(msgId, msg) {
    if (msg.inputTokens === 0 && msg.outputTokens === 0 && msg.cacheReadTokens === 0 && msg.cacheCreationTokens === 0) return null;
    const timing = timings.get(msgId);
    const endMs = timing && Number.isFinite(timing.endMs) ? timing.endMs : msg.timestampMs;
    if (!Number.isFinite(endMs)) return null;
    let latencyMs = null, firstTokenMs = null;
    if (msg.stopReason !== null && timing?.startsAtFirstBlock && Number.isFinite(timing.endMs)) {
      const startMs = resolveRequestStartMs(timing.firstParent);
      if (startMs !== null) {
        latencyMs = estimatedLatencyMs(startMs, timing.endMs);
        if (latencyMs !== null && timing.firstOutputMs !== null) {
          firstTokenMs = estimatedFirstTokenMs(startMs, timing.firstOutputMs, latencyMs);
        }
      }
    }
    return buildRecord({
      id: `session:${msgId}`,
      rawId: msgId,
      completedAt: Number.isFinite(msg.timestampMs) ? msg.timestampMs : endMs,
      dataSource: 'session_log',
      inputTokens: msg.inputTokens,
      cacheReadTokens: msg.cacheReadTokens,
      cacheCreationTokens: msg.cacheCreationTokens,
      cacheInclusive: false,
      outputTokens: msg.outputTokens,
      durationMs: latencyMs,
      firstTokenMs,
      model: msg.model,
      isSubagent: msg.isSubagent
    });
  }
  return {
    feed(rows) { for (const row of rows) addRow(row); },
    finish() { return recentRecords(Array.from(messages, ([id, message]) => buildMessage(id, message)), limit); }
  };
}

function piTimestampMs(value) {
  return epochMilliseconds(value, 'auto', true);
}

function extractPiTokens(usageObj) {
  const u = object(usageObj);
  if (!u) return null;
  const input = count(u.input) ?? 0;
  const output = count(u.output) ?? 0;
  const cacheRead = count(u.cacheRead) ?? 0;
  const cacheWrite = count(u.cacheWrite) ?? 0;
  return (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0)
    ? { input, output, cacheRead, cacheWrite } : null;
}

function createPiParser({ limit = 100 } = {}) {
  let results = [];
  let currentModel = null;
  let rowIndex = 0;

  function addRow(row) {
    const i = rowIndex++;
    if (row.type === 'model_change') {
      currentModel = shortText(row.modelId) ?? shortText(row.model) ?? currentModel;
      return;
    }
    const entryId = shortText(row.id) ?? `line-${i}`;
    const entryAt = piTimestampMs(row.timestamp);

    if (row.type === 'compaction' || row.type === 'branch_summary' || row.type === 'model_usage') {
      const tokens = extractPiTokens(row.usage);
      if (!tokens || !Number.isFinite(entryAt)) return;
      const latencyMs = row.type === 'model_usage' && typeof row.duration === 'number' && Number.isFinite(row.duration) && row.duration > 0
        ? estimatedLatencyMs(0, Math.round(row.duration)) : null;
      results.push(buildRecord({
        id: `pi_session:${entryId}:${entryAt}`,
        rawId: entryId,
        completedAt: entryAt,
        dataSource: 'pi_session',
        inputTokens: tokens.input,
        cacheReadTokens: tokens.cacheRead,
        cacheCreationTokens: tokens.cacheWrite,
        cacheInclusive: false,
        outputTokens: tokens.output,
        durationMs: latencyMs,
        model: shortText(row.model) ?? shortText(row.modelId) ?? currentModel
      }));
      return;
    }

    if (row.type !== 'message') return;
    const message = object(row.message);
    if (!message) return;

    if (message.role === 'toolResult' && message.toolName === 'subagent' && !object(message.usage)) {
      const details = object(message.details ?? row.details);
      if (details && ['single', 'parallel', 'chain'].includes(details.mode) && !details.sessionFile && Array.isArray(details.results)) {
        details.results.forEach((subResult, subIdx) => {
          const sr = object(subResult);
          if (!sr) return;
          let emittedChild = false;
          if (Array.isArray(sr.messages)) {
            sr.messages.forEach((child, childIdx) => {
              const cm = object(child);
              if (cm?.role !== 'assistant') return;
              const tokens = extractPiTokens(cm.usage);
              if (!tokens) return;
              const childAt = piTimestampMs(cm.timestamp);
              const at = Number.isFinite(childAt) ? childAt : entryAt;
              if (!Number.isFinite(at)) return;
              emittedChild = true;
              results.push(buildRecord({
                id: `pi_session:${entryId}:${at}:sub:${subIdx}:${childIdx}`,
                completedAt: at,
                dataSource: 'pi_session',
                inputTokens: tokens.input,
                cacheReadTokens: tokens.cacheRead,
                cacheCreationTokens: tokens.cacheWrite,
                cacheInclusive: false,
                outputTokens: tokens.output,
                durationMs: null,
                model: shortText(cm.model) ?? currentModel,
                isSubagent: true
              }));
            });
          }
          if (!emittedChild && Number.isFinite(entryAt)) {
            const tokens = extractPiTokens(sr.usage);
            if (tokens) {
              results.push(buildRecord({
                id: `pi_session:${entryId}:${entryAt}:sub:${subIdx}`,
                completedAt: entryAt,
                dataSource: 'pi_session',
                inputTokens: tokens.input,
                cacheReadTokens: tokens.cacheRead,
                cacheCreationTokens: tokens.cacheWrite,
                cacheInclusive: false,
                outputTokens: tokens.output,
                durationMs: null,
                model: shortText(sr.model) ?? currentModel,
                isSubagent: true
              }));
            }
          }
        });
        return;
      }
    }

    if (message.role !== 'assistant' && message.role !== 'toolResult') return;
    const tokens = extractPiTokens(message.usage);
    if (!tokens) return;
    const msgAt = piTimestampMs(message.timestamp);
    const completedAt = Number.isFinite(entryAt) ? entryAt : msgAt;
    if (!Number.isFinite(completedAt)) return;

    let latencyMs = null;
    if (message.role === 'assistant') {
      if (typeof message.duration === 'number' && Number.isFinite(message.duration) && message.duration > 0) {
        latencyMs = estimatedLatencyMs(0, Math.round(message.duration));
      } else if (Number.isFinite(msgAt) && Number.isFinite(entryAt)) {
        latencyMs = estimatedLatencyMs(msgAt, entryAt);
      }
    }
    results.push(buildRecord({
      id: `pi_session:${entryId}:${completedAt}`,
      rawId: entryId,
      completedAt,
      dataSource: 'pi_session',
      inputTokens: tokens.input,
      cacheReadTokens: tokens.cacheRead,
      cacheCreationTokens: tokens.cacheWrite,
      cacheInclusive: false,
      outputTokens: tokens.output,
      durationMs: latencyMs,
      model: shortText(message.model) ?? currentModel
    }));
  }
  return {
    feed(rows) {
      for (const row of rows) addRow(row);
      if (results.length > limit * 2) results = recentRecords(results, limit);
    },
    finish: () => recentRecords(results, limit)
  };
}

const ANTIGRAVITY_TRANSCRIPT_TAIL = ['.system_generated', 'logs', 'transcript.jsonl'];

/** brain/<conversation-id>/.system_generated/logs/transcript.jsonl -> conversation id, otherwise null. */
export function antigravitySessionIdFromPath(file) {
  if (typeof file !== 'string') return null;
  const parts = file.split(/[\\/]+/).filter(Boolean);
  if (parts.length < 4 || parts.slice(-3).join('/') !== ANTIGRAVITY_TRANSCRIPT_TAIL.join('/')) return null;
  return shortText(parts[parts.length - 4]);
}

// Antigravity's native store is protobuf. This wire reader keeps only the fields used here: no schema, no dependencies.
function protoFields(bytes, depth = 0) {
  if (!(bytes instanceof Uint8Array) || depth > 4) return null;
  const fields = new Map();
  let at = 0;
  const varint = () => {
    let value = 0, scale = 1;
    for (let n = 0; n < 10; n++) {
      if (at >= bytes.length) return null;
      const byte = bytes[at++];
      value += (byte & 0x7f) * scale;
      scale *= 128;
      if (!(byte & 0x80)) return value;
    }
    return null;
  };
  while (at < bytes.length) {
    const key = varint();
    if (key === null) return null;
    const field = Math.floor(key / 8), wire = key % 8;
    let value = null;
    if (wire === 0) value = varint();
    else if (wire === 2) {
      const length = varint();
      if (length === null || at + length > bytes.length) return null;
      value = bytes.subarray(at, at + length); at += length;
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (at + size > bytes.length) return null;
      value = bytes.subarray(at, at + size); at += size;
    } else return null;
    if (value === null) return null;
    if (!fields.has(field)) fields.set(field, []);
    fields.get(field).push({ wire, value });
  }
  return fields;
}
const protoLast = (fields, number, wire) => fields?.get(number)?.filter(item => item.wire === wire).at(-1)?.value ?? null;
const protoVarint = (fields, number) => {
  const value = protoLast(fields, number, 0);
  return typeof value === 'number' ? value : null;
};
const protoBytes = (fields, number) => protoLast(fields, number, 2);
const protoText = (fields, number) => {
  const bytes = protoBytes(fields, number);
  return bytes ? new TextDecoder().decode(bytes) : null;
};

/** Workspace root and initial working directory from the native trajectory metadata. */
export function antigravityWorkspacePaths(metadata) {
  const fields = protoFields(metadata);
  return [protoText(protoFields(protoBytes(fields, 1)), 1), protoText(fields, 7)].filter(Boolean);
}

// google.protobuf.Timestamp and Duration share the seconds + nanos layout. proto3 omits zero values,
// so a present message with no seconds field means zero seconds (a sub-second duration).
function protoSecondsMs(bytes) {
  const fields = protoFields(bytes);
  if (!fields) return null;
  const seconds = protoVarint(fields, 1) ?? 0, nanos = protoVarint(fields, 2) ?? 0;
  return seconds * 1000 + Math.floor(nanos / 1_000_000);
}

/** Model-response step metadata: request start (field 1) and the generation it used (field 20.3). */
export function antigravityStepStart(metadata) {
  const fields = protoFields(metadata);
  if (!fields) return null;
  const source = protoFields(protoBytes(fields, 20));
  // proto3 omits field 20.3 when generationIndex is 0; field 20.2 marks a model step.
  const generationIndex = protoVarint(source, 3) ?? (source && protoVarint(source, 2) !== null ? 0 : null);
  return {
    createdMs: protoSecondsMs(protoBytes(fields, 1)),
    generationIndex
  };
}

/** Generation metadata: model display name (1.21), model family (1.19), first-token wait (1.11), stream time (1.12). */
export function antigravityGeneration(data) {
  const response = protoFields(protoBytes(protoFields(data), 1));
  if (!response) return null;
  return {
    model: antigravityModelId(protoText(response, 21)),
    baseModel: antigravityModelId(protoText(response, 19)),
    firstTokenMs: protoSecondsMs(protoBytes(response, 11)),
    streamMs: protoSecondsMs(protoBytes(response, 12))
  };
}

/**
 * "Gemini 3.8 Flash (High)" -> "gemini-3.8-flash-high", the ID agy's model list uses. Anything that is not a
 * plausible single label, or is "unknown", yields null.
 */
export function antigravityModelId(label) {
  const value = typeof label === 'string' ? label.trim() : '';
  if (!value || value.length > 128 || value.toLowerCase() === 'unknown' || /[\u0000-\u001f\u007f]/.test(value)) return null;
  if (!value.includes(' ')) return value;
  return value.toLowerCase().replace(' (', '-').replace(/[()]/g, '').split(/\s+/).filter(Boolean).join('-') || null;
}

/**
 * agy writes its model switches into the conversation text: changed setting `Model Selection` from X to Y.
 * Only the new model label is kept; the rest of the message is never stored.
 */
function modelSelectionFrom(content) {
  const settingsStart = content.lastIndexOf('<USER_SETTINGS_CHANGE>');
  const scope = settingsStart >= 0 ? content.slice(settingsStart) : content;
  const match = /(?:^|\n)(?:The user )?changed setting `Model Selection` from [^\n`]{1,128}? to ([^\n`]+)/.exec(scope);
  if (!match) return null;
  let raw = match[1];
  const sentenceEnd = raw.indexOf('. ');
  if (sentenceEnd >= 0) raw = raw.slice(0, sentenceEnd);
  const id = antigravityModelId(raw.replace(/\.$/, ''));
  return id && id.toLowerCase() !== 'none' ? id : null;
}

/**
 * Per model-response step, from Antigravity's native store: the request's own start, its model ID, and exact
 * timing. Latency is the first-token wait plus the stream time, both written by agy itself to the millisecond.
 * `steps` are { idx, metadata, step_type? } rows; `generations` maps a generation index to its metadata bytes.
 */
export function antigravityNativeTimings(steps, generations) {
  const timings = new Map();
  for (const step of steps) {
    const start = antigravityStepStart(step.metadata);
    if (!start || start.createdMs === null) continue;
    const generation = start.generationIndex === null ? null : antigravityGeneration(generations.get(start.generationIndex));
    // Checkpoints (step_type 23) point at the adjacent generation; borrow only its model, not its latency.
    const isCheckpoint = step.step_type === 23;
    const firstTokenMs = isCheckpoint ? null : (generation?.firstTokenMs ?? null);
    const streamMs = isCheckpoint ? null : (generation?.streamMs ?? null);
    const latencyMs = firstTokenMs !== null && streamMs !== null && firstTokenMs + streamMs > 0 ? firstTokenMs + streamMs : null;
    const model = generation?.model ?? null, baseModel = generation?.baseModel ?? null;
    if (latencyMs === null && !model && !baseModel) continue;
    timings.set(Number(step.idx), { createdMs: start.createdMs, latencyMs, firstTokenMs, model, baseModel });
  }
  return timings;
}

/**
 * Antigravity CLI writes one JSON object per model step. Its created_at is the request start, not its end, so
 * duration only comes from the native store. Without that store a row keeps its token and cache counters only.
 * Message bodies (content, thinking, tool arguments) are never read.
 */
function createAntigravityParser({ limit = 100, excluded } = {}) {
  const steps = new Map();
  const selections = new Map();

  function addRow(row) {
    const stepIndex = count(row.step_index);
    if (stepIndex === null) return;
    if (row.type === 'USER_INPUT' && typeof row.content === 'string' && row.content.includes('Model Selection')) {
      const selection = modelSelectionFrom(row.content);
      if (selection) selections.set(stepIndex, selection);
    }
    const inputTokens = count(row.input_tokens), outputTokens = count(row.output_tokens), cacheReadTokens = count(row.cache_read_tokens);
    const cacheWriteTokens = count(row.cache_write_tokens);
    if (!(inputTokens || outputTokens || cacheReadTokens || cacheWriteTokens)) return;
    if (row.type !== 'PLANNER_RESPONSE' || row.status !== 'DONE') {
      if (!steps.has(stepIndex) && (row.type === 'CHECKPOINT' || row.status === 'ERROR' || row.status === 'CANCELED')) {
        excluded?.add(stepIndex);
      }
      return;
    }
    excluded?.delete(stepIndex);
    steps.set(stepIndex, { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens,
      model: antigravityModelId(row.model), createdAt: millisecondTimestamp(row.created_at) });
  }

  function buildStep(stepIndex, step, native, selectedModel) {
    const timing = native.get(stepIndex) ?? null;
    // Model priority: the generation's own display name, then the latest selection, then the bare family name.
    const model = step.model ?? timing?.model ?? selectedModel ?? timing?.baseModel ?? null;
    const hasLatency = timing?.latencyMs != null;
    return buildRecord({
      id: `antigravity_session:${stepIndex}`,
      rawId: String(stepIndex),
      completedAt: Number.isFinite(step.createdAt) ? step.createdAt : timing?.createdMs,
      dataSource: 'antigravity_session',
      inputTokens: step.inputTokens ?? 0,
      cacheReadTokens: step.cacheReadTokens ?? 0,
      cacheCreationTokens: step.cacheWriteTokens ?? 0,
      cacheInclusive: false,
      outputTokens: step.outputTokens ?? 0,
      durationMs: hasLatency ? timing.latencyMs : null,
      firstTokenMs: timing?.firstTokenMs ?? null,
      model
    });
  }
  return {
    feed(rows) { for (const row of rows) addRow(row); },
    finish(native = new Map()) {
      const order = (a, b) => a[0] - b[0];
      const changes = [...selections].sort(order);
      let current = null, index = 0;
      return recentRecords([...steps].sort(order).map(([id, step]) => {
        while (index < changes.length && changes[index][0] <= id) current = changes[index++][1];
        return buildStep(id, step, native, current);
      }), limit);
    }
  };
}

const jsonlRows = text => text.split('\n').map(json).filter(Boolean);

function updateJsonlMetadata(metadata, rows, provider, options = {}) {
  // Antigravity transcripts have no header; the conversation id comes from the directory path.
  if (provider === 'antigravity') {
    metadata.sessionId ??= shortText(options.sessionId);
    return metadata;
  }
  if (metadata.sessionId && metadata.cwd) return metadata;
  for (const row of rows) {
    if (provider === 'codex' && row.type === 'session_meta') {
      metadata.sessionId ??= shortText(row.payload?.id);
      metadata.cwd ??= shortText(row.payload?.cwd);
    } else if (provider === 'pi' && row.type === 'session') {
      metadata.sessionId ??= shortText(row.id);
      metadata.cwd ??= shortText(row.cwd);
    } else if (provider === 'claude') {
      // Claude stamps both fields on most rows; only parse the ones still missing.
      if (!metadata.sessionId) metadata.sessionId = shortText(row.sessionId);
      if (!metadata.cwd) metadata.cwd = shortText(row.cwd);
    }
    if (metadata.sessionId && metadata.cwd) break;
  }
  return metadata;
}

/** Keep parser context between complete batches without retaining their message bodies. */
export function createJsonlCursor(text, provider, headerText = '', options = {}) {
  const rows = jsonlRows(text);
  const metadata = { sessionId: null, cwd: null };
  updateJsonlMetadata(metadata, headerText ? jsonlRows(headerText) : rows, provider, options);
  if (headerText && (!metadata.sessionId || !metadata.cwd)) updateJsonlMetadata(metadata, rows, provider, options);
  const parsers = {
    codex: () => createCodexParser(() => metadata.sessionId, options),
    claude: () => createClaudeParser(options),
    pi: () => createPiParser(options),
    antigravity: () => createAntigravityParser(options)
  };
  const parser = Object.hasOwn(parsers, provider) ? parsers[provider]() : null;
  parser?.feed(rows);
  return {
    get sessionId() { return metadata.sessionId; },
    get cwd() { return metadata.cwd; },
    add(row) {
      updateJsonlMetadata(metadata, [row], provider, options);
      parser?.feed([row]);
    },
    feed(text) { for (const row of jsonlRows(text)) this.add(row); },
    finish: native => parser?.finish(native) ?? []
  };
}

/** Returns metadata and counters only. Chat content never leaves this parser. */
export function parseJsonl(text, provider, headerText = '', options = {}) {
  const cursor = createJsonlCursor(text, provider, headerText, options);
  return { sessionId: cursor.sessionId, cwd: cursor.cwd, records: cursor.finish(options.native) };
}

/** Rows are provider message records in storage order, already limited to one session. */
export function parseOpenCodeRows(rows, v2 = false, { limit = 100 } = {}) {
  const byId = new Map();
  for (const row of rows) {
    const data = object(row.data) ?? json(row.data);
    if (!data) continue;
    const rowId = shortText(String(row.id ?? ''));
    if (!rowId) continue;
    const type = row.type ?? data.role;
    const timeObj = object(data.time);
    const completedMs = millisecondTimestamp(timeObj?.completed);
    if (v2) {
      if (type === 'assistant') {
        if (!Number.isFinite(completedMs) || completedMs <= 0) continue;
      } else if (type === 'compaction') {
        if (data.status !== 'completed' && data.status !== 'failed') continue;
      } else continue;
    } else {
      if (type !== 'assistant' || !Number.isFinite(completedMs) || completedMs <= 0) continue;
    }

    const tokens = object(data.tokens);
    if (!tokens) continue;
    const input = count(tokens.input) ?? 0;
    const output = count(tokens.output) ?? 0;
    const reasoning = count(tokens.reasoning) ?? 0;
    const cache = object(tokens.cache);
    const cacheRead = count(cache?.read) ?? 0;
    const cacheWrite = count(cache?.write) ?? 0;
    if (input === 0 && output === 0 && reasoning === 0 && cacheRead === 0 && cacheWrite === 0) continue;

    const totalOutput = count(output + reasoning);
    if (totalOutput === null) continue;

    const createdRaw = millisecondTimestamp(timeObj?.created);
    const createdMs = Number.isFinite(createdRaw) && createdRaw > 0 ? createdRaw : millisecondTimestamp(row.time_created);
    const streamedMs = millisecondTimestamp(timeObj?.streamed);
    const endMs = Number.isFinite(streamedMs) && Number.isFinite(createdMs) && streamedMs > createdMs
      ? streamedMs : completedMs;
    const durationMs = Number.isFinite(createdMs) && createdMs > 0 && Number.isFinite(endMs) && endMs > createdMs
      ? Math.round(endMs - createdMs) : null;

    const modelObject = object(data.model);
    const model = shortText(data.modelID) ?? shortText(data.modelId) ?? shortText(data.model) ?? shortText(modelObject?.id) ?? shortText(modelObject?.modelID);
    const completedAt = Number.isFinite(createdMs) && createdMs > 0 ? createdMs : completedMs;
    if (!Number.isFinite(completedAt)) continue;

    const entry = buildRecord({
      id: `opencode_session:${rowId}`,
      rawId: rowId,
      completedAt,
      createdAtSec: Number.isFinite(createdMs) && createdMs > 0 ? Math.floor(createdMs / 1000) : Math.floor(completedAt / 1000),
      dataSource: 'opencode_session',
      inputTokens: input,
      cacheReadTokens: cacheRead,
      cacheCreationTokens: cacheWrite,
      cacheInclusive: false,
      outputTokens: totalOutput,
      durationMs,
      model
    });
    if (entry) byId.set(entry.id, entry);
  }
  return recentRecords([...byId.values()], limit);
}

export function buildProxyRecord(row) {
  const r = object(row);
  if (!r) return null;
  const requestId = shortText(r.request_id);
  const createdAtSec = typeof r.created_at === 'number' && Number.isFinite(r.created_at) ? Math.floor(r.created_at) : null;
  if (!requestId || createdAtSec === null) return null;
  const cacheInclusive = r.input_token_semantics === 1 || r.app_type === 'grokbuild';
  const effectiveModel = shortText(r.pricing_model) ?? shortText(r.model) ?? shortText(r.request_model);
  const entry = buildRecord({
    id: `proxy:${requestId}`,
    rawId: requestId,
    completedAt: createdAtSec * 1000,
    createdAtSec,
    dataSource: 'proxy',
    inputTokens: count(r.input_tokens) ?? 0,
    cacheReadTokens: count(r.cache_read_tokens) ?? 0,
    cacheCreationTokens: count(r.cache_creation_tokens) ?? 0,
    cacheInclusive,
    outputTokens: count(r.output_tokens) ?? 0,
    durationMs: count(r.latency_ms),
    firstTokenMs: count(r.first_token_ms),
    model: effectiveModel
  });
  if (!entry) return null;
  return {
    ...entry,
    sessionId: shortText(r.session_id),
    proxyModel: shortText(r.model),
    proxyRequestModel: shortText(r.request_model)
  };
}

function modelsMatchForDedup(proxyEntry, sessionEntry, provider) {
  const pModel = (proxyEntry.model ?? proxyEntry.proxyModel ?? '').toLowerCase();
  const sModel = (sessionEntry.model ?? '').toLowerCase();
  if (!pModel || !sModel || pModel === 'unknown' || sModel === 'unknown') return true;
  if (pModel === sModel) return true;
  if (provider === 'codex') {
    const reqModel = (proxyEntry.proxyRequestModel ?? '').toLowerCase();
    if (reqModel && reqModel !== 'unknown' && (reqModel === sModel || normalizeCodexModel(reqModel) === normalizeCodexModel(sModel))) return true;
    if (normalizeCodexModel(pModel) === normalizeCodexModel(sModel)) return true;
  }
  return false;
}

function stripProxyInternalFields(entry) {
  const { sessionId: _s, proxyModel: _pm, proxyRequestModel: _prm, ...clean } = entry;
  return clean;
}

function proxyMatchesUsage(proxy, session, provider) {
  return Math.abs(proxy.createdAtSec - session.createdAtSec) <= SESSION_PROXY_DEDUP_WINDOW_SECONDS &&
    proxy.freshInputTokens === session.freshInputTokens &&
    proxy.outputTokens === session.outputTokens &&
    proxy.cacheReadTokens === session.cacheReadTokens &&
    proxy.cacheCreationTokens === session.cacheCreationTokens &&
    modelsMatchForDedup(proxy, session, provider);
}

function upgradeFromProxy(session, proxy) {
  const completedAt = Math.abs(proxy.completedAt - session.completedAt) < 2000 ? session.completedAt : proxy.completedAt;
  return stripProxyInternalFields({ ...proxy, completedAt, ...(session.isSubagent ? { isSubagent: true } : {}) });
}

/** Match proxy requests once across a channel, preserving logs that have no unique proxy match. */
export function mergeChannelProxyRecords(entries) {
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  const sessions = entries.map(entry => ({
    ...entry,
    key: JSON.stringify([entry.provider, entry.sessionId]),
    proxies: new Map((entry.proxyRows ?? []).map(buildProxyRecord).filter(Boolean).map(proxy => [proxy.id, proxy]))
  })).sort((a, b) => compare(a.key, b.key));
  const sources = new Map();
  for (const entry of sessions) for (const log of entry.records ?? []) {
    if (!log) continue;
    const key = JSON.stringify([entry.provider, entry.sessionId, log.id]);
    sources.set(key, { key, entry, log });
  }

  const used = new Set(), matches = new Map();
  function assign(predicate) {
    const candidates = [];
    for (const source of sources.values()) {
      if (matches.has(source.key)) continue;
      for (const proxy of source.entry.proxies.values()) {
        if (used.has(proxy.id) || !predicate(source, proxy)) continue;
        candidates.push({ source, proxy, distance: Math.abs(proxy.createdAtSec - source.log.createdAtSec) });
      }
    }
    candidates.sort((a, b) => a.distance - b.distance || compare(a.source.key, b.source.key) || compare(a.proxy.id, b.proxy.id));
    for (const { source, proxy } of candidates) {
      if (matches.has(source.key) || used.has(proxy.id)) continue;
      matches.set(source.key, proxy);
      used.add(proxy.id);
    }
  }

  // Reserve exact identities globally before a nearby, similar request can consume their proxy row.
  assign(({ log }, proxy) => Boolean(log.rawId) && log.rawId === proxy.rawId);
  // Copied/forked histories may contain the same real request in multiple sessions. Only alias
  // sources with their own exact proxy evidence in the same provider family, never token-only matches.
  const exactKey = source => JSON.stringify([
    harnessFamily(source.entry.provider), source.log.rawId
  ]);
  const exactMatches = new Map();
  for (const source of sources.values()) {
    const proxy = matches.get(source.key);
    if (proxy) exactMatches.set(exactKey(source), proxy.id);
  }
  for (const source of sources.values()) {
    if (matches.has(source.key)) continue;
    const proxy = source.entry.proxies.get(exactMatches.get(exactKey(source)));
    if (proxy && source.log.rawId === proxy.rawId) matches.set(source.key, proxy);
  }
  assign(({ log, entry }, proxy) => Boolean(proxy.sessionId) && proxy.sessionId === entry.sessionId &&
    proxyMatchesUsage(proxy, log, entry.provider));
  assign(({ log, entry }, proxy) => !proxy.sessionId && proxyMatchesUsage(proxy, log, entry.provider));

  const merged = new Map();
  for (const source of sources.values()) {
    const proxy = matches.get(source.key);
    const value = proxy ? upgradeFromProxy(source.log, proxy) : source.log;
    const key = value.dataSource === 'proxy' ? value.id : source.key;
    merged.set(key, { ...value, provider: source.entry.provider });
  }
  for (const entry of sessions) for (const proxy of entry.proxies.values()) {
    if (!used.has(proxy.id) && entry.sessionId && proxy.sessionId === entry.sessionId) {
      used.add(proxy.id);
      merged.set(proxy.id, { ...stripProxyInternalFields(proxy), provider: entry.provider });
    }
  }
  return [...merged.entries()]
    .sort(([keyA, a], [keyB, b]) => b.completedAt - a.completedAt || compare(keyA, keyB))
    .slice(0, 100).map(([, value]) => value);
}

const FRAME_MAGIC = 0xfd2fb528;
const SKIP_MAGIC = 0x184d2a50;
const MAX_FRAME_BYTES = 64 * 1024 * 1024;
const DICTIONARY_BYTES = [0, 1, 2, 4];

function frameHeader(buffer, start) {
  if (buffer.length - start < 5) return null;
  const magic = buffer.readUInt32LE(start);
  if ((magic & 0xfffffff0) === SKIP_MAGIC) {
    if (buffer.length - start < 8) return null;
    return { skip: true, end: start + 8 + buffer.readUInt32LE(start + 4) };
  }
  if (magic !== FRAME_MAGIC || (buffer[start + 4] & 8) !== 0) throw new Error('Invalid Zstd frame header');
  const descriptor = buffer[start + 4];
  const single = (descriptor & 32) !== 0;
  const flag = descriptor >>> 6;
  const sizeBytes = flag ? 2 ** flag : Number(single);
  const sizeStart = start + 5 + Number(!single) + DICTIONARY_BYTES[descriptor & 3];
  const end = sizeStart + sizeBytes;
  if (end > buffer.length) return null;
  const size = sizeBytes === 8 ? Number(buffer.readBigUInt64LE(sizeStart))
    : sizeBytes ? buffer.readUIntLE(sizeStart, sizeBytes) + (sizeBytes === 2 ? 256 : 0) : null;
  const windowByte = buffer[start + 5];
  const window = single ? size : 2 ** ((windowByte >>> 3) + 10) * (1 + (windowByte & 7) / 8);
  if (window > MAX_FRAME_BYTES || size > MAX_FRAME_BYTES) throw new Error('Zstd frame exceeds the decode limit');
  return { end, checksum: (descriptor & 4) !== 0 };
}

function completeFrame(buffer, start) {
  const header = frameHeader(buffer, start);
  if (!header) return null;
  if (header.skip) return header.end <= buffer.length ? header : null;
  let offset = header.end;
  while (offset + 3 <= buffer.length) {
    const block = buffer.readUIntLE(offset, 3);
    const blockType = (block >>> 1) & 3;
    if (blockType === 3) throw new Error('Invalid Zstd block');
    offset += 3 + (blockType === 1 ? 1 : block >>> 3);
    if (block & 1) {
      const end = offset + (header.checksum ? 4 : 0);
      return end <= buffer.length ? { end } : null;
    }
  }
  return null;
}

function decodeZstdFrame(frame, limit = MAX_FRAME_BYTES) {
  const header = frameHeader(frame, 0);
  if (!header || header.skip) throw new Error('Invalid Zstd data frame');
  return zlib.zstdDecompressSync(frame, { maxOutputLength: limit });
}

async function* readZstdFrames(file, bytes, signal, onIncomplete) {
  if (!bytes) return;
  let tail = Buffer.alloc(0);
  for await (const chunk of createReadStream(file, { end: bytes - 1, signal })) {
    const buffer = tail.length ? Buffer.concat([tail, chunk]) : chunk;
    let offset = 0;
    while (offset < buffer.length) {
      const frame = completeFrame(buffer, offset);
      if (!frame) break;
      if (!frame.skip) yield decodeZstdFrame(buffer.subarray(offset, frame.end));
      offset = frame.end;
    }
    tail = buffer.subarray(offset);
    if (tail.length > MAX_FRAME_BYTES) throw new Error('Zstd frame exceeds the read limit');
  }
  if (tail.length) onIncomplete();
}
