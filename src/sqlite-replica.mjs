import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { transferChangedPages, transferFile, transferId } from './collection-transport.mjs';
import { replicaRevision } from './remote-collector.mjs';
import { snapshotDatabase } from './sqlite.mjs';

const exec = promisify(execFile);
const portableSnapshot = (source, destination) => new Promise((resolve, reject) => {
  const worker = new Worker(new URL(import.meta.url), { workerData: { tpsSnapshot: { source, destination } } });
  worker.once('message', value => value ? reject(new Error(value)) : resolve());
  worker.once('error', reject);
  worker.once('exit', code => { if (code !== 0) reject(new Error('SQLite snapshot worker stopped')); });
});

if (!isMainThread && workerData?.tpsSnapshot) {
  const { source, destination } = workerData.tpsSnapshot;
  await snapshotDatabase(source, destination).then(() => parentPort.postMessage(null), error => parentPort.postMessage(error.message));
}

export function createReplicaSync({ filename, getRevision, targets, onError = () => {},
  snapshot = portableSnapshot, copy = transferFile, delta = transferChangedPages, every = 3000 }) {
  const states = new Map();
  const abort = new AbortController();
  const batches = new Set();
  let capture, available;
  const stateFor = id => {
    if (!states.has(id)) states.set(id, { revision: -1, busy: false, useDelta: true });
    return states.get(id);
  };

  async function sync(target, file, metadata) {
    const { route, collector, id } = target;
    const state = stateFor(id);
    const key = transferId();
    try {
      const incremental = state.useDelta && await available;
      const staged = await collector.request('reserve', { key, ...metadata, incremental });
      if (staged.filename) {
        abort.signal.throwIfAborted();
        if (staged.delta) {
          try { await delta(route, file, staged.filename, AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)])); }
          catch (error) { state.useDelta = false; throw error; }
        } else await copy(route, 'put', file, staged.filename, abort.signal);
        const published = await collector.request('publish', { key, ...metadata });
        state.revision = published.revision;
      } else state.revision = staged.revision;
    } catch (error) {
      if (!abort.signal.aborted) onError(id, error);
    } finally {
      await collector.request('release', { key }).catch(() => {});
      state.busy = false;
    }
  }

  async function dispatch(destinations) {
    let directory;
    const captureJob = (async () => {
      directory = await mkdtemp(path.join(tmpdir(), 'orca-tps-replica-'));
      const file = path.join(directory, 'tpslugin.db');
      await snapshot(filename, file);
      abort.signal.throwIfAborted();
      return { file, metadata: await replicaRevision(file) };
    })();
    capture = captureJob;
    let released = false;
    try {
      const { file, metadata } = await captureJob;
      capture = undefined;
      released = true;
      await Promise.all(destinations.map(target => sync(target, file, metadata)));
    } catch (error) {
      for (const target of destinations) {
        stateFor(target.id).busy = false;
        if (!abort.signal.aborted) onError(target.id, error);
      }
    } finally {
      if (!released) capture = undefined;
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }

  function tick() {
    if (capture || abort.signal.aborted) return;
    const revision = getRevision();
    if (!revision) return;
    const destinations = targets().filter(({ id, collector }) => {
      const state = stateFor(id);
      if (!state.busy && state.collector !== collector) {
        state.collector = collector;
        state.revision = -1;
      }
      return !state.busy && state.revision < revision;
    });
    if (!destinations.length) return;
    for (const target of destinations) stateFor(target.id).busy = true;
    available ??= exec('sqlite3_rsync', ['--version'], { timeout: 3000, windowsHide: true }).then(() => true, () => false);
    const batch = dispatch(destinations).finally(() => batches.delete(batch));
    batches.add(batch);
    return batch;
  }

  const timer = every > 0 ? setInterval(tick, every) : undefined;
  timer?.unref?.();
  return {
    tick,
    async close() {
      clearInterval(timer);
      abort.abort();
      await Promise.allSettled(batches);
    }
  };
}
