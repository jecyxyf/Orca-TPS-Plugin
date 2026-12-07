import { zstdCompressSync } from 'node:zlib';
import { transferId } from './collection-transport.mjs';
import { SYNC_TABLES } from './database.mjs';

const DEFAULT_BATCH_ROWS = 500;
const MAX_DELTA_BATCH_ROWS = 500;
const MAX_DELTA_BATCH_BYTES = 512 * 1024;
const compress = value => zstdCompressSync(Buffer.from(JSON.stringify(value))).toString('base64');

function countChangeRows(change) {
  return (change.settings?.length ?? 0) + (change.scan_progress?.length ?? 0) + (change.seen?.length ?? 0) +
    (change.details?.length ?? 0) + (change.detail_channels?.length ?? 0) +
    (change.buckets?.length ?? 0) + (change.deleteBuckets?.length ?? 0) + (change.prunes?.length ?? 0);
}

function splitDeltaBatches(changes, maxRows = MAX_DELTA_BATCH_ROWS, maxBytes = MAX_DELTA_BATCH_BYTES) {
  const batches = [];
  let current = [], rows = 0, bytes = 0;
  for (const change of changes) {
    const cRows = Math.max(1, countChangeRows(change));
    const cBytes = JSON.stringify(change).length;
    if (current.length && (rows + cRows > maxRows || bytes + cBytes > maxBytes)) {
      batches.push(current);
      current = [];
      rows = 0;
      bytes = 0;
    }
    current.push(change);
    rows += cRows;
    bytes += cBytes;
  }
  if (current.length) batches.push(current);
  return batches;
}

export function createReplicaSync({
  db, targets, onError = () => {}, every = 3000, batchSize = DEFAULT_BATCH_ROWS,
  send = (collector, method, data) => collector.request(method, data)
}) {
  const states = new Map();
  const abort = new AbortController();
  const running = new Set();
  const stateFor = id => {
    if (!states.has(id)) states.set(id, { busy: false });
    return states.get(id);
  };

  async function syncFull(collector, owner, mode, { baseRevision, startCursor = null, reset = false }) {
    const key = transferId();
    const begun = await send(collector, 'replicaBegin', { key, owner, mode, baseRevision, reset });
    if (begun?.alreadyReady) return begun.revision;
    try {
      const startIndex = startCursor?.table ? Math.max(0, SYNC_TABLES.indexOf(startCursor.table)) : 0;
      for (let index = startIndex; index < SYNC_TABLES.length; index++) {
        const table = SYNC_TABLES[index];
        let cursor = index === startIndex && startCursor?.table === table ? startCursor.cursor ?? null : null;
        while (true) {
          abort.signal.throwIfAborted();
          const { rows, nextCursor, done } = db.readSyncBatch(table, cursor, batchSize);
          const resumeCursor = done
            ? (index + 1 < SYNC_TABLES.length ? { table: SYNC_TABLES[index + 1], cursor: null } : { table, cursor: nextCursor, done: true })
            : { table, cursor: nextCursor };
          if (rows.length) {
            await send(collector, 'replicaBatch', {
              key, table, data: compress(rows),
              ...(mode === 'create' ? { nextCursor: resumeCursor } : {})
            });
          } else if (mode === 'create' && done && index + 1 < SYNC_TABLES.length) {
            await send(collector, 'replicaBatch', { key, table, data: compress([]), nextCursor: resumeCursor });
          }
          if (done) break;
          cursor = nextCursor;
        }
      }
      abort.signal.throwIfAborted();
      const finished = await send(collector, 'replicaEnd', { key, revision: baseRevision });
      return finished?.revision ?? baseRevision;
    } catch (error) {
      await send(collector, 'replicaEnd', { key, abort: true }).catch(() => {});
      throw error;
    }
  }

  async function syncDelta(collector, owner, changes) {
    if (!changes.length) return;
    const key = transferId();
    await send(collector, 'replicaBegin', { key, owner, mode: 'delta' });
    try {
      for (const batch of splitDeltaBatches(changes, batchSize)) {
        abort.signal.throwIfAborted();
        await send(collector, 'replicaBatch', { key, delta: true, data: compress(batch) });
      }
      abort.signal.throwIfAborted();
      const targetRevision = changes.at(-1).revision;
      await send(collector, 'replicaEnd', { key, revision: targetRevision });
      return targetRevision;
    } catch (error) {
      await send(collector, 'replicaEnd', { key, abort: true }).catch(() => {});
      throw error;
    }
  }

  async function syncTarget({ id, collector }) {
    const state = stateFor(id);
    try {
      const owner = db.setting('primaryId');
      if (typeof owner !== 'string' || !owner) return;
      const remote = await send(collector, 'replicaStatus', { owner });
      abort.signal.throwIfAborted();
      let syncedRevision = remote.exists && remote.syncCursor === null ? remote.revision : -1;

      if (!remote.exists || remote.syncCursor !== null) {
        const localRevision = db.setting('revision', 0);
        const canResume = remote.exists && remote.syncCursor !== null &&
          Number.isSafeInteger(remote.syncBase) && db.changesSince(remote.syncBase) !== null;
        const baseRevision = canResume ? remote.syncBase : localRevision;
        syncedRevision = await syncFull(collector, owner, 'create', {
          baseRevision,
          startCursor: canResume ? remote.syncCursor : null,
          reset: !canResume
        });
      }

      // Catch up any new revisions committed while seeding or since the last check.
      const latestRevision = db.setting('revision', 0);
      if (syncedRevision < latestRevision) {
        const changes = db.changesSince(syncedRevision);
        if (changes !== null) {
          await syncDelta(collector, owner, changes);
        } else {
          const baseRevision = db.setting('revision', 0);
          const stagedRevision = await syncFull(collector, owner, 'stage', { baseRevision });
          const tail = db.changesSince(stagedRevision);
          if (tail?.length) await syncDelta(collector, owner, tail);
        }
      }
    } catch (error) {
      if (!abort.signal.aborted) onError(id, error);
    } finally {
      state.busy = false;
    }
  }

  function tick() {
    if (abort.signal.aborted) return;
    const destinations = targets().filter(({ id }) => !stateFor(id).busy);
    if (!destinations.length) return;
    for (const target of destinations) {
      stateFor(target.id).busy = true;
      const job = syncTarget(target).finally(() => running.delete(job));
      running.add(job);
    }
  }

  const timer = every > 0 ? setInterval(tick, every) : undefined;
  timer?.unref?.();
  return {
    tick,
    async close() {
      clearInterval(timer);
      abort.abort();
      await Promise.allSettled(running);
    }
  };
}
