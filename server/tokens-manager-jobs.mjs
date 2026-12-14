import { Worker } from 'node:worker_threads';
import { TOKENS_DEFAULT_INTERVALS, tokensIntervals } from '../src/leaderboard_stats.mjs';
import { createPacketBuffer, openPacketBuffer } from './tokens-manager-buffer.mjs';


const MAX_PENDING = 512;
const MAX_PENDING_PER_ACCOUNT = 64;
const MAX_PENDING_BYTES = 32 * 1024 * 1024;
const MAX_PENDING_BYTES_PER_ACCOUNT = 8 * 1024 * 1024;
const MAX_ROUND_BYTES_PER_ACCOUNT = 8 * 1024 * 1024;
const DIAG_LOG_COOLDOWN_MS = 60_000;

export function createTokensManagerJobs({
  maxTokens, now, intervals: input, log, receiverCount = 8, flushMs = 100,
  roundBytes, maxRoundBytesPerAccount = MAX_ROUND_BYTES_PER_ACCOUNT,
  notesEnabled: initialNotesEnabled = true, notes: initialNotes = new Map()
}) {
  if (!Number.isSafeInteger(receiverCount) || receiverCount < 1) throw new Error('Invalid LEADERBOARD_TOKENS_RECEIVERS');
  if (!Number.isSafeInteger(flushMs) || flushMs < 1 || flushMs > 2_147_483_647) {
    throw new Error('Invalid LEADERBOARD_TOKENS_FLUSH_MS');
  }
  const intervals = tokensIntervals(input, TOKENS_DEFAULT_INTERVALS);
  const buffer = createPacketBuffer(roundBytes);
  const { release } = openPacketBuffer(buffer);
  const source = new URL('./tokens-manager-rankings.mjs', import.meta.url);
  const bans = new Map();
  let notesEnabled = initialNotesEnabled !== false;
  const notes = new Map(initialNotes ?? []);
  const start = mode => new Worker(source, {
    name: mode === 'validate' ? 'tps-receiver' : 'tps-ranker',
    workerData: { mode, buffer, intervals, maxTokens, flushMs, ...(mode === 'rank' && { bans, notesEnabled, notes }) }
  });
  const counters = Array.from({ length: receiverCount }, () => start('validate'));
  let rank = start('rank'), snapshot, sequence = 0, stopped = false;
  let rankBusy = false, roundPending = false, notesEnabledDirty = false, pendingBytes = 0;
  const pending = new Map(), pendingByAccount = new Map(), roundBytesByAccount = new Map(), changes = new Map(), noteChanges = new Map();
  const diagLogAt = new Map();

  function logDiag(account, kind, detail, bytes) {
    if (!log) return;
    const at = now();
    const key = `${account.id}:${kind}:${detail}`;
    if (at - (diagLogAt.get(key) ?? -Infinity) < DIAG_LOG_COOLDOWN_MS) return;
    if (diagLogAt.size >= 1024) diagLogAt.clear();
    diagLogAt.set(key, at);
    log(`TPS packet ${kind}: user=${account.username} id=${account.id} bytes=${bytes} ${detail}`);
  }

  function takePending(id) {
    const job = pending.get(id);
    if (!job) return null;
    pending.delete(id);
    pendingBytes = Math.max(0, pendingBytes - job.bytes);
    const current = pendingByAccount.get(job.accountId);
    if (current) {
      current.count -= 1;
      current.bytes = Math.max(0, current.bytes - job.bytes);
      if (current.count <= 0) pendingByAccount.delete(job.accountId);
    }
    return job;
  }

  function dispatchRank() {
    if (stopped || rankBusy) return;
    rankBusy = true;
    const takePackets = roundPending;
    if (takePackets) roundBytesByAccount.clear();
    const message = {
      at: now(), takePackets, changes: [...changes], noteChanges: [...noteChanges],
      ...(notesEnabledDirty ? { notesEnabled } : {})
    };
    rank.postMessage(message);
    roundPending = false;
    changes.clear();
    noteChanges.clear();
    notesEnabledDirty = false;
  }

  function scheduleRound() {
    roundPending = true;
    dispatchRank();
  }

  function observeRank(worker) {
    const owner = worker.threadId;
    worker.on('message', result => {
      if (stopped) return;
      // A toggle queued while the worker was busy supersedes this result.
      if (!result?.unchanged && !notesEnabledDirty) snapshot = result;
      rankBusy = false;
      if (roundPending || changes.size || noteChanges.size || notesEnabledDirty) dispatchRank();
    });
    worker.on('error', () => { snapshot = undefined; log('Tokens manager ranking worker restarted'); });
    worker.on('exit', () => {
      release(owner);
      if (stopped) return;
      noteChanges.clear();
      notesEnabledDirty = false;
      rank = start('rank');
      observeRank(rank);
      rankBusy = false;
      scheduleRound();
    });
  }
  observeRank(rank);

  function observeReceiver(worker, index) {
    const owner = worker.threadId;
    worker.on('message', results => {
      for (const { id, accepted, reason, detail, sanitized } of results) {
        const job = takePending(id);
        if (!job) continue;
        if (accepted) {
          roundBytesByAccount.set(job.accountId, (roundBytesByAccount.get(job.accountId) ?? 0) + job.bytes);
          if (Array.isArray(sanitized) && sanitized.length) {
            logDiag(job.account, 'sanitized', 'flags=' + sanitized.join(','), job.bytes);
          }
          job.resolve('accepted');
        } else {
          logDiag(job.account, 'rejected', `reason=${reason}${detail ? ':' + detail : ''}`, job.bytes);
          job.resolve(reason === 'busy' ? 'busy' : 'invalid');
        }
      }
    });
    worker.on('error', () => log('Tokens manager receiving worker restarted'));
    worker.on('exit', () => {
      release(owner);
      for (const [id, job] of [...pending]) if (job.worker === worker) { takePending(id); job.resolve('busy'); }
      if (!stopped) observeReceiver(counters[index] = start('validate'), index);
    });
  }
  counters.forEach(observeReceiver);

  dispatchRank();
  const timer = setInterval(scheduleRound, intervals.publishMs);
  timer.unref();
  return {
    intervals,
    snapshot: mode => snapshot?.[mode],
    notesEnabled: () => notesEnabled,
    getNote: accountId => {
      const entry = notes.get(accountId);
      return typeof entry === 'string' ? entry : entry?.text ?? '';
    },
    setBan(accountId, banned) {
      if (stopped) return;
      const state = { banned, sequence };
      bans.set(accountId, state);
      if (banned && notes.delete(accountId)) noteChanges.set(accountId, null);
      // Coalesce repeated admin changes while keeping the eviction from an intervening ban.
      changes.set(accountId, { ...state, evict: banned || changes.get(accountId)?.evict });
      dispatchRank();
    },
    setNote(accountId, note, noteColor = '') {
      if (stopped) return;
      const text = typeof note === 'string' ? note : (typeof note?.text === 'string' ? note.text : '');
      const color = text ? (typeof note === 'object' && note ? (note.color ?? '') : (typeof noteColor === 'string' ? noteColor : '')) : '';
      const next = text ? { text, color } : null;
      const previous = notes.get(accountId);
      const prevText = typeof previous === 'string' ? previous : previous?.text ?? '';
      const prevColor = typeof previous === 'object' && previous ? (previous.color ?? '') : '';
      if (prevText === text && prevColor === color) return;
      if (next) notes.set(accountId, next);
      else notes.delete(accountId);
      noteChanges.set(accountId, next);
      dispatchRank();
    },
    setNotesEnabled(enabled) {
      if (stopped) return;
      const target = Boolean(enabled);
      if (target === notesEnabled) return;
      notesEnabled = target;
      // Hide notes immediately, even while an earlier ranking round is in flight.
      // Do this once per admin disable, keeping ordinary snapshot reads zero-copy.
      if (!target && snapshot) {
        for (const mode of ['hourly', 'calendar']) {
          const view = JSON.parse(new TextDecoder().decode(snapshot[mode]));
          view.notesEnabled = false;
          for (const board of Object.values(view.boards)) {
            for (const row of board.rows) {
              delete row.note;
              delete row.noteColor;
            }
          }
          snapshot[mode] = new TextEncoder().encode(JSON.stringify(view));
        }
      }
      notesEnabledDirty = true;
      dispatchRank();
    },
    receive(account, raw, pluginVersion) {
      if (stopped) return Promise.resolve('unavailable');
      if (bans.get(account.id)?.banned) return Promise.resolve('banned');
      const bytes = Buffer.byteLength(raw, 'utf8') + 256;
      const inFlight = pendingByAccount.get(account.id) ?? { count: 0, bytes: 0 };
      const roundUsed = roundBytesByAccount.get(account.id) ?? 0;
      if (inFlight.count >= MAX_PENDING_PER_ACCOUNT ||
          inFlight.bytes + bytes > MAX_PENDING_BYTES_PER_ACCOUNT ||
          roundUsed + inFlight.bytes + bytes > maxRoundBytesPerAccount) {
        logDiag(account, 'rejected', `reason=rate_limited(inFlight=${inFlight.count},roundBytes=${roundUsed})`, bytes);
        return Promise.resolve('rate_limited');
      }
      if (pending.size >= MAX_PENDING || pendingBytes + bytes > MAX_PENDING_BYTES) {
        logDiag(account, 'rejected', `reason=busy(pending=${pending.size},pendingBytes=${pendingBytes})`, bytes);
        return Promise.resolve('busy');
      }
      const id = ++sequence, worker = counters[id % counters.length];
      const at = now();
      pendingBytes += bytes;
      pendingByAccount.set(account.id, { count: inFlight.count + 1, bytes: inFlight.bytes + bytes });
      return new Promise(resolve => {
        pending.set(id, { worker, accountId: account.id, account: { id: account.id, username: account.username }, bytes, resolve });
        worker.postMessage({ id, raw, account: { id: account.id, username: account.username }, at, pluginVersion });
      });
    },
    async close() {
      stopped = true;
      clearInterval(timer);
      await Promise.all([rank, ...counters].map(worker => worker.terminate()));
    }
  };
}
