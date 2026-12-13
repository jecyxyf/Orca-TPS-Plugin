import { zstdCompressSync } from 'node:zlib';
import { transferId } from './collection-transport.mjs';
import { PluginDatabaseReinitialized, SYNC_TABLES } from './database.mjs';

const DEFAULT_BATCH_ROWS = 500;
const MAX_DELTA_BATCH_ROWS = 500;
const MAX_DELTA_BATCH_BYTES = 512 * 1024;
const compress = value => zstdCompressSync(Buffer.from(JSON.stringify(value))).toString('base64');

function countChangeRows(change) {
  return (change.settings?.length ?? 0) + (change.scan_progress?.length ?? 0) + (change.seen?.length ?? 0) +
    (change.details?.length ?? 0) + (change.detail_channels?.length ?? 0) + (change.deleteDetails?.length ?? 0) +
    (change.buckets?.length ?? 0) + (change.deleteBuckets?.length ?? 0) +
    (change.prunes?.length ?? 0) + (change.retires?.length ?? 0) + (change.dayDeletes?.length ?? 0);
}

function splitDeltaBatches(changes, maxRows = MAX_DELTA_BATCH_ROWS, maxBytes = MAX_DELTA_BATCH_BYTES) {
  const batches = [];
  let current = [], rows = 0, bytes = 0;
  for (const change of changes) {
    const cRows = Math.max(1, countChangeRows(change));
    const cBytes = Buffer.byteLength(JSON.stringify(change), 'utf8');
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
  db, targets, enabled = () => true, onError = () => {}, every = 3000, batchSize = DEFAULT_BATCH_ROWS,
  maxDurationMs = 0,
  send = (collector, method, data) => collector.request(method, data),
  onRemoteSyncState, onSynced, canReplace, lastPushedRevision, beforePush
}) {
  const states = new Map();
  const abort = new AbortController();
  const running = new Set();
  const stateFor = id => {
    if (!states.has(id)) states.set(id, { busy: false });
    return states.get(id);
  };

  function checkSync(generation) {
    abort.signal.throwIfAborted();
    if (!enabled()) throw new Error('Remote database sync is disabled');
    db.ensureCurrent(generation);
  }

  async function syncFull(id, collector, owner, mode, {
    generation, startCursor = null, reset = false, overrideBaseRevision = null, replace = false, deadline = 0
  }) {
    checkSync(generation);
    const snapshot = db.openSyncSnapshot(generation);
    try {
      const { dbGeneration } = snapshot;
      // Resume an interrupted create whenever the primary still retains deltas from syncBase to this snapshot.
      const allResumeChanges = !reset && overrideBaseRevision !== null && overrideBaseRevision <= snapshot.revision
        ? db.changesSince(overrideBaseRevision)
        : null;
      const resuming = allResumeChanges !== null;
      const effectiveReset = !resuming;
      let effectiveCursor = resuming ? startCursor : null;
      let resumeDelta = resuming ? allResumeChanges.filter(change => change.revision <= snapshot.revision) : [];
      const baseRevision = snapshot.revision;
      if (beforePush) await beforePush({ id, dbGeneration, revision: baseRevision });
      checkSync(generation);
      if (db.setting('generation') !== dbGeneration) return null;
      const key = transferId();
      const begun = await send(collector, 'replicaBegin', {
        key, owner, dbGeneration, mode, baseRevision, reset: effectiveReset, ...(replace ? { replace: true } : {})
      });
      if (begun?.alreadyReady) return { revision: begun.revision, dbGeneration, alreadyReady: true };
      if (begun?.reset) {
        effectiveCursor = null;
        resumeDelta = [];
      }
      try {
        const startIndex = effectiveCursor?.done ? SYNC_TABLES.length
          : effectiveCursor?.table ? Math.max(0, SYNC_TABLES.indexOf(effectiveCursor.table)) : 0;
        let batchesSent = 0;
        for (let index = startIndex; index < SYNC_TABLES.length; index++) {
          const table = SYNC_TABLES[index];
          let cursor = index === startIndex && effectiveCursor?.table === table ? effectiveCursor.cursor ?? null : null;
          while (true) {
            checkSync(generation);
            if (db.setting('generation') !== dbGeneration) {
              await send(collector, 'replicaEnd', { key, abort: true }).catch(() => {});
              return null;
            }
            const { rows, nextCursor, done } = snapshot.readSyncBatch(table, cursor, batchSize);
            const resumeCursor = done
              ? (index + 1 < SYNC_TABLES.length ? { table: SYNC_TABLES[index + 1], cursor: null } : { table, cursor: nextCursor, done: true })
              : { table, cursor: nextCursor };
            if (rows.length) {
              await send(collector, 'replicaBatch', {
                key, table, data: compress(rows),
                ...(mode === 'create' ? { nextCursor: resumeCursor } : {})
              });
              batchesSent++;
            } else if (mode === 'create' && done && index + 1 < SYNC_TABLES.length) {
              await send(collector, 'replicaBatch', { key, table, data: compress([]), nextCursor: resumeCursor });
              batchesSent++;
            }
            const moreWork = !done || index + 1 < SYNC_TABLES.length || resumeDelta.length > 0;
            if (mode === 'create' && deadline > 0 && batchesSent > 0 && moreWork && performance.now() >= deadline) {
              // Pause create cleanly: remote retains syncBase and syncCursor so the next tick resumes in place.
              await send(collector, 'replicaEnd', { key, abort: true }).catch(() => {});
              return { partial: true, revision: -1, dbGeneration };
            }
            if (done) break;
            cursor = nextCursor;
          }
        }
        snapshot.close();
        if (resumeDelta.length) {
          for (const batch of splitDeltaBatches(resumeDelta, batchSize)) {
            checkSync(generation);
            if (db.setting('generation') !== dbGeneration) {
              await send(collector, 'replicaEnd', { key, abort: true }).catch(() => {});
              return null;
            }
            await send(collector, 'replicaBatch', { key, delta: true, data: compress(batch) });
          }
        }
        checkSync(generation);
        if (db.setting('generation') !== dbGeneration) {
          await send(collector, 'replicaEnd', { key, abort: true }).catch(() => {});
          return null;
        }
        const finished = await send(collector, 'replicaEnd', { key, revision: baseRevision });
        return {
          revision: finished?.revision ?? baseRevision,
          dbGeneration,
          syncState: finished?.syncState ?? null,
          writtenFile: finished?.writtenFile ?? null
        };
      } catch (error) {
        await send(collector, 'replicaEnd', { key, abort: true }).catch(() => {});
        throw error;
      }
    } finally {
      snapshot.close();
    }
  }

  async function syncDelta(id, collector, owner, dbGeneration, baseRevision, changes, generation, deadline = 0) {
    if (!changes.length) return null;
    checkSync(generation);
    if (db.setting('generation') !== dbGeneration) return null;
    const batches = splitDeltaBatches(changes, batchSize);
    const targetRevision = changes.at(-1).revision;
    if (beforePush) await beforePush({ id, dbGeneration, revision: targetRevision });
    checkSync(generation);
    if (db.setting('generation') !== dbGeneration) return null;
    const key = transferId();
    await send(collector, 'replicaBegin', { key, owner, dbGeneration, mode: 'delta', baseRevision });
    try {
      let committedRevision = baseRevision;
      let sent = 0;
      for (const batch of batches) {
        checkSync(generation);
        if (db.setting('generation') !== dbGeneration) {
          await send(collector, 'replicaEnd', { key, abort: true }).catch(() => {});
          return null;
        }
        await send(collector, 'replicaBatch', { key, delta: true, data: compress(batch) });
        committedRevision = batch.at(-1).revision;
        sent++;
        if (deadline > 0 && sent < batches.length && performance.now() >= deadline) break;
      }
      checkSync(generation);
      if (db.setting('generation') !== dbGeneration) {
        await send(collector, 'replicaEnd', { key, abort: true }).catch(() => {});
        return null;
      }
      const finished = await send(collector, 'replicaEnd', { key, revision: committedRevision });
      return {
        revision: finished?.revision ?? committedRevision,
        dbGeneration,
        syncState: finished?.syncState ?? null,
        writtenFile: finished?.writtenFile ?? null,
        partial: sent < batches.length
      };
    } catch (error) {
      await send(collector, 'replicaEnd', { key, abort: true }).catch(() => {});
      throw error;
    }
  }

  function validSyncCursor(value) {
    if (!value || typeof value !== 'object') return false;
    if (value.done === true) return true;
    if (typeof value.table !== 'string' || !SYNC_TABLES.includes(value.table)) return false;
    if (value.cursor === null || value.cursor === undefined) return true;
    if (value.table === 'buckets') {
      return Array.isArray(value.cursor) && value.cursor.length === 6 &&
        Number.isSafeInteger(value.cursor[0]) && typeof value.cursor[1] === 'string' &&
        Number.isSafeInteger(value.cursor[2]) && typeof value.cursor[3] === 'string' &&
        typeof value.cursor[4] === 'string' && typeof value.cursor[5] === 'string';
    }
    return typeof value.cursor === 'string';
  }

  async function syncTarget({ id, collector }) {
    const state = stateFor(id);
    const generation = db.generation;
    const deadline = maxDurationMs > 0 ? performance.now() + maxDurationMs : 0;
    try {
      checkSync(generation);
      const owner = db.setting('primaryId');
      if (typeof owner !== 'string' || !owner) return;
      const remote = await send(collector, 'replicaStatus', { owner });
      checkSync(generation);
      // Read dbGeneration AFTER replicaStatus so a concurrent rotation by another peer is always observed.
      let dbGeneration = db.setting('generation');
      if (typeof dbGeneration !== 'string' || !dbGeneration) return;
      let generationMatches = remote.generation === dbGeneration;
      // Capture whether remote is ahead or unverified BEFORE pulling, since recovery merges advance local revision.
      const lastPushed = lastPushedRevision ? lastPushedRevision(id, dbGeneration) : null;
      const localRev = db.setting('revision', 0);
      const unverifiedPeer = Boolean(lastPushedRevision) && lastPushed === null;
      const remoteAhead = remote.exists && remote.syncCursor === null && generationMatches && (
        remote.revision > localRev ||
        (lastPushed !== null && remote.revision > lastPushed) ||
        unverifiedPeer
      );
      const partialAhead = remote.exists && remote.syncCursor !== null && generationMatches && (
        unverifiedPeer ||
        (Number.isSafeInteger(remote.syncBase) && (
          remote.syncBase > localRev ||
          (lastPushed !== null && remote.syncBase > lastPushed)
        ))
      );
      // Permanently rotate local generation when a same-generation remote replica (completed or partial)
      // holds an unverified or ahead revision/syncBase, so retries and restarts can never resume or apply
      // deltas onto diverged history or overwrite an unmerged backup.
      if ((remoteAhead || partialAhead) && typeof db.rotateGeneration === 'function') {
        dbGeneration = db.rotateGeneration(generation);
        generationMatches = false;
      }
      // A completed replica from another generation, or one ahead/unverified, is our only backup of data this
      // database may have lost. Merge it back first and never overwrite it before that succeeded.
      const replacesBackup = remote.exists && remote.syncCursor === null && (!generationMatches || remoteAhead);
      const backupKey = replacesBackup ? `${remote.generation ?? 'none'}:${remote.revision}` : null;
      if (remote?.syncState && onRemoteSyncState) {
        const pullResult = await onRemoteSyncState({ id, collector }, remote.syncState, generation, { includeOwn: replacesBackup, backupKey });
        checkSync(generation);
        if (db.setting('generation') !== dbGeneration) return;
        // Never push over an unfinished pull. Once it completes, allow the
        // first outgoing batch even if polling and pulling used the whole tick.
        // syncFull and syncDelta pause at a safe batch boundary afterwards.
        if (pullResult?.partial) return;
      }
      if (replacesBackup && canReplace && !(await canReplace({ id, backupKey }))) return;
      if (db.setting('generation') !== dbGeneration) return;
      let syncedRevision = remote.exists && remote.syncCursor === null && generationMatches ? remote.revision : -1;
      let lastResult = null;
      let pushedGeneration = dbGeneration;

      if (!remote.exists || remote.syncCursor !== null) {
        const localRevision = db.setting('revision', 0);
        const verifiedSyncBase = !lastPushedRevision || (lastPushed !== null && remote.syncBase <= lastPushed);
        const canResume = remote.exists && remote.syncCursor !== null && generationMatches &&
          validSyncCursor(remote.syncCursor) && verifiedSyncBase &&
          Number.isSafeInteger(remote.syncBase) && remote.syncBase <= localRevision &&
          db.changesSince(remote.syncBase) !== null;
        const result = await syncFull(id, collector, owner, 'create', {
          generation,
          startCursor: canResume ? remote.syncCursor : null,
          reset: !canResume,
          overrideBaseRevision: canResume ? remote.syncBase : null,
          deadline
        });
        if (!result || result.partial) return;
        syncedRevision = result.revision;
        pushedGeneration = result.dbGeneration ?? dbGeneration;
        if (!result.alreadyReady) lastResult = result;
      } else if (!generationMatches) {
        // Remote holds a completed replica from a previous primary generation; rebuild into a stage file
        // so the existing readable replica remains intact if the transfer is interrupted.
        const result = await syncFull(id, collector, owner, 'stage', { generation, replace: remoteAhead });
        if (!result) return;
        syncedRevision = result.revision;
        pushedGeneration = result.dbGeneration ?? dbGeneration;
        if (!result.alreadyReady) lastResult = result;
      } else if (remoteAhead || syncedRevision > db.setting('revision', 0)) {
        // Remote revision was ahead of the primary in the same generation; always replace via a staged rebuild
        // even if recovery merges bumped local revision past remote.revision.
        const result = await syncFull(id, collector, owner, 'stage', { generation, replace: true });
        if (!result) return;
        syncedRevision = result.revision;
        pushedGeneration = result.dbGeneration ?? dbGeneration;
        if (!result.alreadyReady) lastResult = result;
      }

      // Catch up any new revisions committed while seeding or since the last check.
      checkSync(generation);
      if (db.setting('generation') !== pushedGeneration) return;
      const latestRevision = db.setting('revision', 0);
      if (syncedRevision < latestRevision && !(deadline > 0 && lastResult && performance.now() >= deadline)) {
        const changes = db.changesSince(syncedRevision);
        if (changes !== null) {
          const result = await syncDelta(id, collector, owner, pushedGeneration, syncedRevision, changes, generation, deadline);
          if (!result) return;
          syncedRevision = result.revision;
          lastResult = result;
        } else {
          const staged = await syncFull(id, collector, owner, 'stage', { generation });
          if (!staged) return;
          const stagedRevision = staged.revision;
          pushedGeneration = staged.dbGeneration ?? pushedGeneration;
          if (!staged.alreadyReady) lastResult = staged;
          syncedRevision = stagedRevision;
          checkSync(generation);
          if (db.setting('generation') !== pushedGeneration) return;
          const tail = db.changesSince(stagedRevision);
          if (tail?.length && !(deadline > 0 && performance.now() >= deadline)) {
            const deltaRes = await syncDelta(id, collector, owner, pushedGeneration, stagedRevision, tail, generation, deadline);
            if (!deltaRes) return;
            syncedRevision = deltaRes.revision;
            lastResult = deltaRes;
          }
        }
      }
      checkSync(generation);
      if (db.setting('generation') !== pushedGeneration) return;
      if (onSynced) {
        await onSynced({ id, collector }, {
          dbGeneration: pushedGeneration,
          syncState: lastResult?.syncState ?? remote?.syncState ?? null,
          writtenFile: lastResult?.writtenFile ?? null,
          revision: syncedRevision,
          pushed: lastResult !== null
        });
      }
    } catch (error) {
      if (!abort.signal.aborted && enabled() && !(error instanceof PluginDatabaseReinitialized)) onError(id, error);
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
