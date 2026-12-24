import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import { openRemoteCollector, removeRemoteTpsDirectory, transferFile, transferId } from './collection-transport.mjs';
import {
  adoptLocalPrimaryId, cleanupLegacyManager, createCatchUpGate,
  mergeFromDatabaseFile, openPluginDatabase, PluginDatabaseReinitialized,
  readRemoteDeviceCache, readSyncPeersConfig, refreshSyncStateConfig, replicaDatabasePath,
  saveSyncPeersConfig, serializedMerge, syncFromSource, syncStateFingerprint, TOKENS_ROOT
} from './database.mjs';
import { HarnessParser, enrichChannelRecords, usageSourceChanged } from './harness_parser.mjs';
import { harnessFamily } from './harnesses.mjs';
import { createLeaderboardReporter } from './leaderboard-reporter.mjs';
import {
  HOUR_MS, hourStart, leaderboardPacketFromPersonal, makeLeaderboardPacket, RANKING_HOURS,
  SPEED_SAMPLE_WINDOW_MS, validInstallationId
} from './leaderboard_stats.mjs';
import { sourceMessage } from './locales.mjs';
import { calendarFor, createPersonalMerger, inStatisticsTimeZone, makePersonalPacket, RETENTION_DAYS } from './personal_stats.mjs';
import { createConnectedSshLookup } from './remote-channel.mjs';
import { createReplicaSync } from './sqlite-replica.mjs';
import { localStorageMigration } from './storage-migration.mjs';

const PRIMARY_KEY = 'tps:database-primary';
const REPLICA_SYNC_KEY = 'tps:replica-sync-enabled';
const REMOTE_DISCOVERY_MS = 5_000;
const DAY_MS = 24 * HOUR_MS;
const MAX_DECOMPRESS_BYTES = 16 * 1024 * 1024;
const cutoffFor = (view, at) => Date.parse(view.calendar.dayAgo(at, RETENTION_DAYS - 1)) - DAY_MS;
const rankingCutoff = at => hourStart(at) - RANKING_HOURS.at(-1) * HOUR_MS;
const sourceAddress = ({ host, port, username }) => JSON.stringify([host.toLowerCase(), port, username]);

function collectRoots(targets, platform) {
  const api = platform === 'win32' ? path.win32 : path.posix;
  const roots = {};
  for (const { sessions } of targets) for (const { provider, dbPath, transcriptPath } of sessions ?? []) {
    const family = harnessFamily(provider);
    const file = family === 'opencode' ? dbPath : transcriptPath;
    if (typeof file !== 'string' || !api.isAbsolute(file) || !['codex', 'claude', 'opencode', 'pi', 'antigravity'].includes(family)) continue;
    const folder = family === 'opencode' ? file : api.resolve(file, family === 'antigravity' ? '../../../..' : '..');
    roots[family] ??= [];
    if (!roots[family].includes(folder) && roots[family].length < 32) roots[family].push(folder);
  }
  return roots;
}

export async function createPluginCollection(orca, {
  endpoint, root = TOKENS_ROOT, deviceGuid, initialZone, releaseVersion, clock = Date.now,
  fetcher = fetch, lookup = createConnectedSshLookup(orca), openRemote = openRemoteCollector,
  removeRemote = removeRemoteTpsDirectory,
  copy = transferFile, parser = new HarnessParser(), scanEvery = 1000, replicaEvery = 3000,
  replicaBatchSize, replicaBudgetMs, replicaSend, onChange = () => {}, onServerVersion = () => {}, onPeersChanged = () => {}
}) {
  const syncBudgetMs = Number.isFinite(replicaBudgetMs) && replicaBudgetMs >= 0
    ? replicaBudgetMs
    : (replicaEvery > 0 ? Math.max(500, Math.floor(replicaEvery * 0.5)) : 0);
  await cleanupLegacyManager(root);
  let owner = await orca.storage.get(PRIMARY_KEY);
  const migration = localStorageMigration(root, { owner });
  deviceGuid = migration?.deviceGuid ?? deviceGuid;
  if (!validInstallationId(owner)) {
    owner = adoptLocalPrimaryId(root, deviceGuid) ?? migration?.owner ?? randomUUID();
    await orca.storage.set(PRIMARY_KEY, owner);
  }
  let replicaSyncEnabled = (await orca.storage.get(REPLICA_SYNC_KEY).catch(() => undefined)) === true;
  let replicaSyncWrite = Promise.resolve();
  let peersConfig = { version: 1, updatedAt: 0, peers: {} };
  let peersConfigWrite = Promise.resolve();
  let localStateWrite = Promise.resolve();
  let localReplicaJob = null, nextLocalReplicaCheck = 0;
  const peerPullJobs = new Map();
  let timeZone;
  try { timeZone = calendarFor(initialZone || migration?.timeZone || undefined).timeZone; }
  catch { timeZone = calendarFor().timeZone; }
  const db = openPluginDatabase(root, { owner, deviceGuid, timeZone, now: clock });
  const abort = new AbortController();
  const { signal } = abort;
  const waitForHistory = createCatchUpGate(signal);
  const peers = new Map();
  // Keep this outside the reconnectable peer objects, including across SSH setting toggles.
  const checkedHosts = new Set();
  const byDevice = new Map();
  const tasks = new Set();
  const listeners = new Set();
  const local = { guid: db.deviceGuid, platform: process.platform };
  let selected = [], focused, replicaNames = new Set(), nextDiscovery = 0, discovery, roundTimer, running = false;
  const activeScan = {};
  let summary, status, uploaded;
  let resetGeneration;
  let localProgress = { done: 0, total: 0 };
  const labels = new Map();
  const channelCache = new Map();

  const reporter = createLeaderboardReporter({
    clock, fetcher, releaseVersion,
    onIntervals: ({ serverReleaseVersion }) => onServerVersion(serverReleaseVersion),
    onUploadState: next => { status = next; notify(); },
    onUploaded: ({ at }) => { uploaded = at; notify(); }
  });

  const notify = () => { for (const listener of listeners) listener(); };

  function log(scope, error) {
    if (!signal.aborted) orca.log?.('TPS ' + scope + ': ' + (error?.message || 'unavailable'));
  }

  function track(job) {
    tasks.add(job);
    void job.finally(() => tasks.delete(job)).catch(() => {});
    return job;
  }

  let historyPending = Boolean(migration), pruning;
  function schedulePruning(at, generation) {
    // Migration verifies against the destination before removing the old file.
    if (historyPending || pruning || signal.aborted) return;
    pruning = track(db.finishScanInBackground(at, generation, signal).then(async changed => {
      if (!changed || signal.aborted) return;
      publishRound();
      await refreshLocalSyncState();
    }).catch(error => {
      if (!(error instanceof PluginDatabaseReinitialized)) log('cleanup', error);
    }).finally(() => { pruning = undefined; }));
  }

  function scanned(source, generation, at) {
    const first = source.scannedGeneration !== generation;
    db.recordScan(source.guid, generation);
    source.scannedGeneration = generation;
    if (first && source === local) publishRound();
    schedulePruning(at, generation);
  }

  function refreshLocalSyncState() {
    const job = localStateWrite.then(() => refreshSyncStateConfig(root));
    localStateWrite = job.catch(() => {});
    return job;
  }

  function savePeerSyncRecord(peerKey, record) {
    const prev = peersConfig.peers[peerKey];
    if (prev && JSON.stringify(prev) === JSON.stringify(record)) return Promise.resolve();
    peersConfig = {
      version: 1,
      updatedAt: clock(),
      peers: { ...peersConfig.peers, [peerKey]: record }
    };
    const writing = peersConfigWrite.then(() => saveSyncPeersConfig(root, peersConfig));
    peersConfigWrite = writing.catch(() => {});
    return writing;
  }

  async function ingestLocalReplicas(expectedGeneration) {
    if (signal.aborted) return false;
    const generation = expectedGeneration ?? db.ensureCurrent();
    db.ensureCurrent(generation);
    const localGen = db.setting('generation');
    const state = await refreshLocalSyncState();
    if (signal.aborted) return false;
    db.ensureCurrent(generation);
    const { fingerprint, files } = syncStateFingerprint(state, { excludeOwner: owner, includePrimary: false });
    const saved = peersConfig.peers['local-replicas'];
    const sameGeneration = saved?.localGeneration === localGen;
    if (sameGeneration && saved.fingerprint === fingerprint) return false;
    // Recover our own device once per individual source file in this local generation; an empty directory
    // never marks future replicas as already recovered.
    const syncedSources = new Set(sameGeneration && Array.isArray(saved.syncedSources) ? saved.syncedSources : []);
    const completed = sameGeneration ? { ...saved.files } : {};
    const beforeDevices = new Set(db.devices());
    const tickStart = syncBudgetMs > 0 ? performance.now() : 0;
    let mergedAny = false;
    let partialAny = false;
    for (const [sourceId, file] of Object.entries(files)) {
      if (signal.aborted) return false;
      db.ensureCurrent(generation);
      if (syncedSources.has(sourceId) && JSON.stringify(completed[sourceId]) === JSON.stringify(file)) continue;
      if (syncBudgetMs > 0 && mergedAny && (performance.now() - tickStart) >= syncBudgetMs) {
        partialAny = true;
        break;
      }
      const remainingMs = syncBudgetMs > 0 ? Math.max(1, syncBudgetMs - (performance.now() - tickStart)) : 0;
      const rOwner = sourceId.slice('replica:'.length);
      const filename = replicaDatabasePath(root, rOwner);
      const result = await mergeFromDatabaseFile(db, filename, {
        localGuid: local.guid, allowLocal: !syncedSources.has(sourceId),
        directGuids: new Set([local.guid, ...byDevice.keys()]), generation,
        batchSize: replicaBatchSize || 500, maxDurationMs: remainingMs
      });
      if (result.changed) mergedAny = true;
      if (result.partial) {
        delete completed[sourceId];
        partialAny = true;
        break;
      }
      syncedSources.add(sourceId);
      completed[sourceId] = file;
    }
    if (signal.aborted) return false;
    db.ensureCurrent(generation);
    // Never mark an interrupted file complete. Keep successful files across budgeted ticks.
    await savePeerSyncRecord('local-replicas', {
      localGeneration: localGen,
      fingerprint: partialAny ? '' : fingerprint,
      syncedAt: partialAny ? (sameGeneration ? saved.syncedAt ?? 0 : 0) : clock(),
      files: partialAny ? completed : files,
      syncedSources: [...syncedSources]
    });
    if (mergedAny) {
      if (db.devices().some(guid => !beforeDevices.has(guid))) {
        await serializedMerge(db, () => {
          if (signal.aborted) return;
          db.ensureCurrent(generation);
          db.pruneDuplicateDevices(new Set([local.guid, ...byDevice.keys()]), generation);
        });
      }
      await refreshLocalSyncState().catch(() => {});
      publishRound();
    }
    return mergedAny;
  }

  function pullRemoteSync(peerGuid, collector, generation, knownSyncState = null, { includeOwn: requestOwn = false, backupKey = null } = {}) {
    if (!peerGuid || !collector || signal.aborted) return Promise.resolve({ changed: false, skipped: true });
    const existingJob = peerPullJobs.get(peerGuid);
    if (existingJob) {
      if (!requestOwn || existingJob.includeOwn) return existingJob.job;
      return existingJob.job.catch(() => {}).then(() =>
        pullRemoteSync(peerGuid, collector, generation, knownSyncState, { includeOwn: true, backupKey }));
    }
    const job = (async () => {
      db.ensureCurrent(generation);
      const localGen = db.setting('generation');
      const saved = peersConfig.peers[peerGuid];
      const sameGeneration = saved?.localGeneration === localGen;
      const syncedSources = new Set(
        sameGeneration && Array.isArray(saved.syncedSources)
          ? saved.syncedSources
          : (sameGeneration && saved?.files ? Object.keys(saved.files) : [])
      );
      const backupAlreadyMerged = Boolean(backupKey) && sameGeneration && saved.ownBackupKey === backupKey;
      // Our own replica on the peer is normally skipped (it only echoes our pushes), but after the local
      // database was rebuilt, or when the replica is ahead of us, it is the backup to recover from.
      const ownNotCheckedYet = !sameGeneration || !saved?.fingerprint;
      const includeOwn = ownNotCheckedYet || (requestOwn && !backupAlreadyMerged);
      if (!includeOwn && knownSyncState?.fingerprint && sameGeneration &&
          saved.fingerprint === knownSyncState.fingerprint) {
        return { changed: false, skipped: true };
      }
      if (!includeOwn && knownSyncState?.files && Object.keys(knownSyncState.files).length === 0) {
        const latestSaved = peersConfig.peers[peerGuid];
        const stillSameGen = latestSaved?.localGeneration === localGen;
        await savePeerSyncRecord(peerGuid, {
          ...(stillSameGen ? latestSaved : {}),
          localGeneration: localGen,
          fingerprint: knownSyncState.fingerprint,
          syncedAt: clock(),
          files: {},
          syncedSources: [...syncedSources]
        });
        return { changed: false, skipped: false };
      }
      const manifest = await collector.request('syncManifest', { excludeOwner: includeOwn ? null : owner });
      signal.throwIfAborted();
      db.ensureCurrent(generation);
      // Saved fingerprints always describe the peer without our own replica, as status replies do.
      const ownKey = 'replica:' + owner;
      const peerFiles = { ...(manifest.files ?? {}) };
      delete peerFiles[ownKey];
      const peerFingerprint = includeOwn ? JSON.stringify(peerFiles) : manifest.fingerprint;
      if (!includeOwn && sameGeneration && saved.fingerprint === peerFingerprint) {
        return { changed: false, skipped: true };
      }
      const beforeDevices = new Set(db.devices());
      const tickStart = syncBudgetMs > 0 ? performance.now() : 0;
      let mergedAny = false;
      let partialAny = false;
      let mergedBackupKey = sameGeneration ? (saved.ownBackupKey ?? null) : null;
      for (const source of manifest.sources ?? []) {
        signal.throwIfAborted();
        db.ensureCurrent(generation);
        if (syncBudgetMs > 0 && mergedAny && (performance.now() - tickStart) >= syncBudgetMs) {
          partialAny = true;
          break;
        }
        const remainingMs = syncBudgetMs > 0 ? Math.max(1, syncBudgetMs - (performance.now() - tickStart)) : 0;
        const allowLocalForSource = source.sourceId === ownKey || !syncedSources.has(source.sourceId);
        const result = await syncFromSource(db, source, {
          beginSnapshot: async () => {
            signal.throwIfAborted();
            try {
              const reply = await collector.request('syncSnapshotBegin', { sourceId: source.sourceId });
              return reply?.snapshotId ? { snapshotId: reply.snapshotId, devices: reply.devices ?? null } : null;
            } catch (error) {
              if (/Unknown collection request/i.test(error?.message ?? '')) return null;
              throw error;
            }
          },
          endSnapshot: async snapshotId => {
            await collector.request('syncSnapshotEnd', { snapshotId }).catch(() => {});
          },
          fetchDeviceDays: async (guid, snapshotId) => {
            signal.throwIfAborted();
            return (await collector.request('syncDeviceDays', {
              sourceId: source.sourceId, guid, ...(snapshotId !== null ? { snapshotId } : {})
            }))?.device ?? null;
          },
          fetchBatch: async request => {
            signal.throwIfAborted();
            const reply = await collector.request('syncExport', { sourceId: source.sourceId, ...request });
            const rows = JSON.parse(
              zstdDecompressSync(Buffer.from(reply.data, 'base64'), { maxOutputLength: MAX_DECOMPRESS_BYTES }).toString('utf8')
            );
            return { rows, nextCursor: reply.nextCursor, done: reply.done };
          },
          localGuid: local.guid, allowLocal: allowLocalForSource,
          directGuids: new Set([local.guid, peerGuid, ...byDevice.keys()]), generation,
          batchSize: replicaBatchSize || 500, maxDurationMs: remainingMs, now: clock()
        });
        if (result.changed) mergedAny = true;
        if (result.partial) {
          partialAny = true;
          break;
        }
        if (source.sourceId === ownKey) {
          mergedBackupKey = `${source.generation ?? 'none'}:${source.revision}`;
        } else {
          syncedSources.add(source.sourceId);
        }
      }
      // Re-read latest saved record and carry push metadata ONLY if it belongs to this localGeneration.
      const latestSaved = peersConfig.peers[peerGuid];
      const stillSameGen = latestSaved?.localGeneration === localGen;
      if (!partialAny) {
        await savePeerSyncRecord(peerGuid, {
          localGeneration: localGen,
          fingerprint: peerFingerprint,
          syncedAt: clock(),
          files: peerFiles,
          syncedSources: [...syncedSources],
          ...(mergedBackupKey ? { ownBackupKey: mergedBackupKey } : {}),
          ...(stillSameGen && latestSaved?.writtenFile ? { writtenFile: latestSaved.writtenFile } : {}),
          ...(stillSameGen && latestSaved?.pushedRevision !== undefined ? { pushedRevision: latestSaved.pushedRevision } : {}),
          ...(stillSameGen && latestSaved?.attemptedRevision !== undefined ? { attemptedRevision: latestSaved.attemptedRevision } : {}),
          ...(stillSameGen && latestSaved?.pushedAt !== undefined ? { pushedAt: latestSaved.pushedAt } : {})
        });
      } else if (mergedBackupKey !== (stillSameGen ? (latestSaved.ownBackupKey ?? null) : null) ||
                 syncedSources.size > (stillSameGen && Array.isArray(latestSaved.syncedSources) ? latestSaved.syncedSources.length : 0)) {
        await savePeerSyncRecord(peerGuid, {
          localGeneration: localGen,
          fingerprint: stillSameGen ? (latestSaved.fingerprint ?? '') : '',
          syncedAt: stillSameGen ? (latestSaved.syncedAt ?? 0) : 0,
          files: stillSameGen ? (latestSaved.files ?? {}) : {},
          syncedSources: [...syncedSources],
          ...(mergedBackupKey ? { ownBackupKey: mergedBackupKey } : {}),
          ...(stillSameGen && latestSaved?.writtenFile ? { writtenFile: latestSaved.writtenFile } : {}),
          ...(stillSameGen && latestSaved?.pushedRevision !== undefined ? { pushedRevision: latestSaved.pushedRevision } : {}),
          ...(stillSameGen && latestSaved?.attemptedRevision !== undefined ? { attemptedRevision: latestSaved.attemptedRevision } : {}),
          ...(stillSameGen && latestSaved?.pushedAt !== undefined ? { pushedAt: latestSaved.pushedAt } : {})
        });
      }
      if (mergedAny) {
        if (db.devices().some(guid => !beforeDevices.has(guid))) {
          await serializedMerge(db, () => {
            if (signal.aborted) return;
            db.ensureCurrent(generation);
            db.pruneDuplicateDevices(new Set([local.guid, peerGuid, ...byDevice.keys()]), generation);
          });
        }
        await refreshLocalSyncState().catch(() => {});
        publishRound();
      }
      return { changed: mergedAny, skipped: false, partial: partialAny };
    })();
    const entry = { job, includeOwn: requestOwn };
    peerPullJobs.set(peerGuid, entry);
    void job.finally(() => { if (peerPullJobs.get(peerGuid) === entry) peerPullJobs.delete(peerGuid); }).catch(() => {});
    return job;
  }

  async function scanLocal() {
    const generation = db.ensureCurrent();
    const beforeRevision = db.setting('revision', 0);
    if (resetGeneration !== generation) {
      summary = undefined;
      localProgress = { done: 0, total: 0 };
      channelCache.clear();
      resetGeneration = generation;
    }
    if (!db.view(local.guid)) {
      await serializedMerge(db, () => {
        signal.throwIfAborted();
        db.ensureCurrent(generation);
        if (db.view(local.guid)) return;
        db.register(local.guid, local.platform, migration?.sourceZone, generation);
      });
    }
    const at = clock();
    await collectLocal(generation, at, false);
    signal.throwIfAborted();
    scanned(local, generation, at);
    if (db.setting('revision', 0) !== beforeRevision) track(refreshLocalSyncState().catch(() => {}));
  }

  async function collectLocal(generation, at, active) {
    const view = db.view(local.guid);
    if (!view) return;
    const initializing = !active && local.scannedGeneration !== generation;
    const roots = collectRoots(selected.filter(target => !target.executionHostId), local.platform);
    const options = {
      waitForHistory: initializing ? waitForHistory : undefined,
      signal, roots, sessions: focused?.executionHostId ? [] : focused?.sessions ?? [],
      needsRead: source => {
        if (db.generation !== generation) throw new PluginDatabaseReinitialized();
        return usageSourceChanged(source, view.sourceStamp(source.key));
      },
      progress: value => { localProgress = value; }
    };
    const cutoff = cutoffFor(view, at);
    const sources = active ? parser.readActive(cutoff, options) : parser.readSince(cutoff, options);
    let refresh = false;
    let needRecent = initializing && !uploaded;
    const recentFrom = rankingCutoff(at);
    for await (const { key, stamp, records, current, excluded } of sources) {
      const changed = await view.commitSourceInBatches(key, stamp, records, at, signal, {
        excluded, onFirstBatch: summary ? undefined : publishRound,
        waitForHistory: current ? undefined : options.waitForHistory
      });
      if (!changed || signal.aborted) continue;
      const firstRecent = needRecent && records.some(record => record?.completedAt >= recentFrom);
      if (firstRecent) needRecent = false;
      if (!summary || firstRecent) publishRound();
      else if (active) refresh = true;
    }
    if (refresh) publishRound();
  }

  async function importRemote(peer, identity, generation) {
    if (!identity.hasHistory || db.setting('imported:' + peer.guid) || db.view(peer.guid)) return;
    const key = transferId();
    const directory = await mkdtemp(path.join(tmpdir(), 'orca-tps-history-'));
    try {
      const localFile = path.join(directory, 'tpslugin.db');
      const remote = await peer.collector.request('history', { key });
      await copy(peer.destination, 'get', localFile, remote.filename, signal);
      if (remote.daily) await copy(peer.destination, 'get', path.join(directory, 'daily.db'), remote.daily, signal);
      signal.throwIfAborted();
      await serializedMerge(db, () => {
        signal.throwIfAborted();
        db.ensureCurrent(generation);
        if (!db.view(peer.guid)) db.importHistory(peer.guid, localFile, peer.platform, undefined, generation);
      });
    } catch (error) {
      if (error instanceof PluginDatabaseReinitialized || signal.aborted) throw error;
      log('remote legacy import', error);
    } finally {
      await peer.collector.request('release', { key }).catch(() => {});
      await rm(directory, { recursive: true, force: true }).catch(() => {});
    }
  }

  async function connect(peer, generation) {
    // Clear prior connection readiness before attaching a new collector so replicas.tick() never uses it mid-handshake.
    peer.scannedGeneration = undefined;
    peer.seededGeneration = undefined;
    const collector = await openRemote(peer.destination, { signal });
    if (signal.aborted || peers.get(peer.key) !== peer) {
      await collector.close();
      throw new Error('Collection closed');
    }
    peer.collector = collector;
    const checkStorage = !checkedHosts.has(peer.key);
    checkedHosts.add(peer.key);
    const identity = await collector.request('identify', { owner, checkStorage });
    if (identity.storageDeferred) orca.log?.('TPS SSH migration: unverified old data kept until the next startup');
    if (signal.aborted || peers.get(peer.key) !== peer) {
      await collector.close();
      throw new Error('Collection closed');
    }
    db.ensureCurrent(generation);
    if (!validInstallationId(identity.guid) || !['linux', 'darwin', 'win32'].includes(identity.platform)) {
      throw new Error('Remote device identity is unavailable');
    }
    const prevGuid = peer.guid;
    if (prevGuid && prevGuid !== identity.guid && byDevice.get(prevGuid) === peer) byDevice.delete(prevGuid);
    peer.guid = identity.guid;
    peer.platform = identity.platform;
    const existing = byDevice.get(peer.guid);
    if (peer.guid === local.guid || existing && existing !== peer && !existing.collector?.closed) {
      await collector.close();
      peer.duplicate = true;
      return;
    }
    byDevice.set(peer.guid, peer);
    const peerDevices = db.setting('peerDevices', {});
    const previousGuid = peerDevices[peer.key];
    if (previousGuid && previousGuid !== peer.guid && previousGuid !== local.guid &&
        ![...peers.values()].some(other => other !== peer && other.guid === previousGuid)) {
      await serializedMerge(db, () => {
        signal.throwIfAborted();
        db.ensureCurrent(generation);
        db.retireDevice(previousGuid, generation);
      });
    }
    if (previousGuid !== peer.guid) {
      db.saveSetting('peerDevices', { ...db.setting('peerDevices', {}), [peer.key]: peer.guid }, generation, { sync: true });
    }
    try {
      await pullRemoteSync(peer.guid, collector, generation, identity.syncState ?? null);
    } catch (error) {
      if (error instanceof PluginDatabaseReinitialized || signal.aborted) throw error;
      if (!/Unknown collection request/i.test(error?.message ?? '')) log('remote sync pull', error);
    }
    await importRemote(peer, identity, generation);
    await serializedMerge(db, () => {
      signal.throwIfAborted();
      db.ensureCurrent(generation);
      db.register(peer.guid, peer.platform, undefined, generation);
      // A host scanned directly over SSH is ours to relay, even if its rows first arrived through sync.
      db.markDirectDevice(peer.guid, generation);
    });
    db.ensureCurrent(generation);
    await collector.request('seed', { entries: db.view(peer.guid).cursors() });
    peer.seededGeneration = generation;
  }

  async function scanRemote(peer) {
    try {
      const generation = db.ensureCurrent();
      const beforeRevision = db.setting('revision', 0);
      if (peer.collector && !peer.collector.closed && peer.seededGeneration !== generation) {
        await peer.collector.close();
      }
      if (!peer.collector || peer.collector.closed) await connect(peer, generation);
      if (!peer.collector || peer.collector.closed || peer.duplicate) return;
      db.ensureCurrent(generation);
      const view = db.view(peer.guid);
      const at = clock();
      const routes = new Set(peer.routes.flatMap(({ id, aliases }) => [id, ...aliases]));
      const matching = selected.filter(target => routes.has(target.executionHostId) || labels.get(target.executionHostId)?.guid === peer.guid);
      const roots = collectRoots(matching, peer.platform);
      let records = [];
      await peer.collector.request('scan', { cutoff: cutoffFor(view, at), roots }, event => {
        if (event.records) records.push(...event.records);
        if (event.unit) {
          view.commitSource(event.unit.key, event.unit.stamp, records, at, event.unit.excluded);
          records = [];
        }
      });
      scanned(peer, generation, at);
      if (db.setting('revision', 0) !== beforeRevision) track(refreshLocalSyncState().catch(() => {}));
    } catch (error) {
      await peer.collector?.close();
      if (error instanceof PluginDatabaseReinitialized) return;
      peer.retryAt = clock() + 3000;
      log('SSH', error);
    }
  }

  function disconnectPeers() {
    const hadLabels = labels.size > 0;
    const closing = [];
    if (discovery) closing.push(discovery);
    for (const peer of peers.values()) {
      if (peer.collector) closing.push(track(peer.collector.close()));
      if (peer.job) closing.push(peer.job);
    }
    peers.clear();
    byDevice.clear();
    labels.clear();
    nextDiscovery = 0;
    if (hadLabels) onPeersChanged();
    return Promise.allSettled(closing);
  }

  async function discover() {
    if (!replicaSyncEnabled) return;
    const online = await lookup(signal);
    signal.throwIfAborted();
    if (!replicaSyncEnabled) return;
    const beforeLabels = [...labels.keys()].sort().join(',');
    const byAddress = new Map();
    for (const route of online) {
      const address = sourceAddress(route.destination);
      if (!byAddress.has(address)) byAddress.set(address, []);
      byAddress.get(address).push(route);
    }
    labels.clear();
    for (const [key, routes] of byAddress) {
      const peer = peers.get(key) ?? { key, destination: routes[0].destination };
      peer.routes = routes;
      peers.set(key, peer);
      for (const route of routes) for (const label of [route.id, ...route.aliases]) labels.set(label, peer);
    }
    for (const [key, peer] of peers) if (!byAddress.has(key)) {
      peers.delete(key);
      if (byDevice.get(peer.guid) === peer) byDevice.delete(peer.guid);
      if (peer.collector) track(peer.collector.close());
    }
    if ([...labels.keys()].sort().join(',') !== beforeLabels) onPeersChanged();
  }

  function startScan(peer, run) {
    if (peer.job || (peer.retryAt ?? 0) > clock()) return;
    if (peer.duplicate) {
      const active = byDevice.get(peer.guid);
      if (peer.guid === local.guid || active?.collector && !active.collector.closed) return;
      peer.duplicate = false;
    }
    const job = run().catch(error => {
      if (!(error instanceof PluginDatabaseReinitialized)) log('database', error);
    }).finally(() => { peer.job = undefined; });
    peer.job = track(job);
  }

  function tick() {
    if (signal.aborted) return;
    if (local.job && parser.readActive) {
      startScan(activeScan, () => collectLocal(db.ensureCurrent(), clock(), true));
    } else if (!activeScan.job) startScan(local, scanLocal);
    if (!localReplicaJob && clock() >= nextLocalReplicaCheck) {
      nextLocalReplicaCheck = clock() + (replicaEvery > 0 ? replicaEvery : 3000);
      localReplicaJob = track(ingestLocalReplicas().catch(error => {
        if (!(error instanceof PluginDatabaseReinitialized)) log('replica merge', error);
      }).finally(() => { localReplicaJob = null; }));
    }
    if (!replicaSyncEnabled) return;
    for (const peer of peers.values()) startScan(peer, () => scanRemote(peer));
    if (!discovery && clock() >= nextDiscovery) {
      nextDiscovery = clock() + REMOTE_DISCOVERY_MS;
      discovery = track(discover().catch(error => log('SSH discovery', error)).finally(() => { discovery = undefined; }));
    }
  }

  let packetCacheGeneration = null;
  let packetCacheTimeZone = null;
  let packetDataVersion;
  const packetCache = new Map();
  const mergePersonal = createPersonalMerger();

  function publishRound() {
    clearTimeout(roundTimer);
    if (signal.aborted) return;
    try {
      if (!running) return;
      const scanComplete = local.scannedGeneration === db.generation;
      const now = clock();
      // Each committed local batch is usable immediately. Later snapshots
      // replace that device's totals. Wait for complete data before relaying peers.
      const accountId = reporter.accountId;
      const relay = scanComplete && !historyPending;
      // Record who owns this machine, so peers that merge our database know whose usage it is.
      if (accountId && db.setting('account:' + local.guid) !== accountId) {
        try { db.saveSetting('account:' + local.guid, accountId, undefined, { sync: true }); } catch {}
      }
      const targetCalendar = db.calendar;
      const dataVersion = db.dataVersion();
      if (packetCacheGeneration !== db.generation || packetCacheTimeZone !== targetCalendar.timeZone ||
          packetDataVersion !== dataVersion) {
        packetCache.clear();
        packetCacheGeneration = db.generation;
        packetCacheTimeZone = targetCalendar.timeZone;
        packetDataVersion = dataVersion;
      }
      const activeGuids = db.devices();
      const activeSet = new Set(activeGuids);
      for (const cachedGuid of packetCache.keys()) {
        if (!activeSet.has(cachedGuid)) packetCache.delete(cachedGuid);
      }
      const sources = [];
      const reports = [];
      for (const guid of activeGuids) {
        const saved = db.setting('published:' + guid, 0);
        const preview = !scanComplete && guid === local.guid;
        const publishedAt = preview && (saved || db.deviceMaxAt(guid)) ? now : saved;
        if (!publishedAt) continue;
        const version = db.deviceVersion(guid);
        const devHour = hourStart(publishedAt);
        const devOldest = targetCalendar.dayAgo(publishedAt, RETENTION_DAYS - 1);
        let entry = packetCache.get(guid);
        let rawView, projView;
        if (!entry || entry.version !== version || entry.hour !== devHour || entry.oldest !== devOldest) {
          rawView = db.view(guid, { streamDetails: true });
          if (!rawView) continue;
          projView = inStatisticsTimeZone(rawView, targetCalendar);
          const personal = projView ? makePersonalPacket(projView, publishedAt) : null;
          entry = {
            version, hour: devHour, oldest: devOldest, personal,
            leaderboardAccountId: null, leaderboard: null, leaderboardMaxAt: 0, minSampleAt: Infinity
          };
          packetCache.set(guid, entry);
        }
        const personal = entry.personal
          ? (entry.personal.publishedAt === publishedAt ? entry.personal : { ...entry.personal, publishedAt })
          : null;
        if (personal) sources.push(personal);
        if (!accountId || (!relay && guid !== local.guid)) continue;
        const oldAccount = db.setting('account:' + guid);
        if (guid !== local.guid && oldAccount && oldAccount !== accountId) continue;
        // A device known only from another machine's database is relayed only when it names this account.
        if (guid !== local.guid && oldAccount !== accountId && db.isSyncedDevice(guid)) continue;
        const recentCutoff = publishedAt - SPEED_SAMPLE_WINDOW_MS;
        const leaderboardHit = entry.leaderboard &&
          entry.leaderboardAccountId === accountId &&
          entry.leaderboard.publishedAt >= entry.leaderboardMaxAt &&
          publishedAt >= entry.leaderboardMaxAt &&
          entry.minSampleAt >= recentCutoff;
        if (leaderboardHit) {
          reports.push(entry.leaderboard.publishedAt === publishedAt
            ? entry.leaderboard
            : { ...entry.leaderboard, publishedAt });
        } else {
          if (!rawView) rawView = db.view(guid, { streamDetails: true });
          if (!rawView) continue;
          let packet;
          if (projView && entry.personal) {
            const sharedHours = entry.personal.hours;
            const sharedView = {
              deviceGuid: projView.deviceGuid,
              calendar: targetCalendar,
              buckets: (kind, from = '') => kind === 1
                ? (from ? sharedHours.filter(row => row.day >= from) : sharedHours)
                : projView.buckets(kind, from),
              details: from => projView.details(from)
            };
            packet = makeLeaderboardPacket(sharedView, accountId, publishedAt, targetCalendar);
          } else {
            packet = makeLeaderboardPacket(rawView, accountId, publishedAt, targetCalendar);
          }
          let minSampleAt = Infinity;
          for (const sample of packet.samples) {
            if (sample[1] < minSampleAt) minSampleAt = sample[1];
          }
          entry.leaderboardAccountId = accountId;
          entry.leaderboard = packet;
          entry.leaderboardMaxAt = db.deviceMaxAt(guid);
          entry.minSampleAt = minSampleAt;
          reports.push(packet);
        }
      }
      for (const archive of db.archived()) {
        if (!archive || archive.timeZone !== db.calendar.timeZone) continue;
        sources.push(archive);
        if (!accountId || !relay) continue;
        const relays = db.archiveRelays(archive.deviceGuid);
        const previous = relays[accountId];
        if (!archive.ranking && Object.keys(relays).length && !previous) continue;
        const matchingRelay = previous?.publishedAt === archive.publishedAt && previous.timeZone === archive.timeZone ? previous : null;
        const report = archive.ranking ?? matchingRelay ?? leaderboardPacketFromPersonal(archive, accountId);
        if (!report || report.accountId && report.accountId !== accountId) continue;
        reports.push({ ...report, accountId });
      }
      const value = mergePersonal(sources, db.calendar.timeZone, now);
      if (value !== summary) {
        const changed = value?.updatedAt !== summary?.updatedAt || JSON.stringify(value) !== JSON.stringify(summary);
        summary = value;
        if (changed) onChange(value);
      }
      if (accountId) track(reporter.upload(reports.filter(packet => packet.hours.some(([, tokens]) => tokens > 0))));
    } finally {
      if (!signal.aborted) {
        clearTimeout(roundTimer);
        roundTimer = setTimeout(publishRound, reporter.intervals.personalMs);
        roundTimer.unref?.();
      }
    }
  }

  const replicas = createReplicaSync({
    db, every: replicaEvery, maxDurationMs: syncBudgetMs,
    enabled: () => replicaSyncEnabled,
    ...(replicaBatchSize ? { batchSize: replicaBatchSize } : {}),
    ...(replicaSend ? { send: replicaSend } : {}),
    targets() {
      if (!replicaSyncEnabled || local.scannedGeneration !== db.generation) return [];
      const matched = new Map();
      const candidates = replicaNames.size
        ? [...replicaNames].flatMap(name => {
            const present = [...peers.values()].filter(peer => peer.routes.some(route => name === route.id || name === route.name));
            return present.length === 1 ? present : [];
          })
        : [...peers.values()];
      for (const candidate of candidates) {
        const peer = byDevice.get(candidate.guid);
        if (peer?.scannedGeneration === db.generation && peer.collector && !peer.collector.closed) {
          matched.set(peer.guid, { id: peer.guid, collector: peer.collector });
        }
      }
      return [...matched.values()];
    },
    onRemoteSyncState: async ({ id, collector }, syncState, generation, options) => {
      try {
        return await pullRemoteSync(id, collector, generation, syncState, options);
      } catch (error) {
        if (error instanceof PluginDatabaseReinitialized || signal.aborted) throw error;
        if (!/Unknown collection request/i.test(error?.message ?? '')) log('remote sync pull', error);
      }
    },
    // Replacing an existing replica is allowed only after that exact backup generation and revision was merged back.
    canReplace: async ({ id, backupKey }) => {
      const saved = peersConfig.peers[id];
      return Boolean(backupKey) && saved?.localGeneration === db.setting('generation') && saved.ownBackupKey === backupKey;
    },
    lastPushedRevision: (id, dbGen) => {
      const saved = peersConfig.peers[id];
      if (saved?.localGeneration !== dbGen) return null;
      const vals = [saved.pushedRevision, saved.attemptedRevision].filter(Number.isSafeInteger);
      return vals.length ? Math.max(...vals) : null;
    },
    beforePush: async ({ id, dbGeneration, revision }) => {
      if (db.setting('generation') !== dbGeneration) return;
      const saved = peersConfig.peers[id];
      const sameGeneration = saved?.localGeneration === dbGeneration;
      const prevAttempted = sameGeneration && Number.isSafeInteger(saved.attemptedRevision) ? saved.attemptedRevision : -1;
      if (sameGeneration && revision <= prevAttempted) return;
      await savePeerSyncRecord(id, {
        localGeneration: dbGeneration,
        fingerprint: sameGeneration ? (saved.fingerprint ?? '') : '',
        syncedAt: sameGeneration ? (saved.syncedAt ?? 0) : 0,
        files: sameGeneration ? (saved.files ?? {}) : {},
        ...(sameGeneration && Array.isArray(saved.syncedSources) ? { syncedSources: saved.syncedSources } : {}),
        ...(sameGeneration && saved.ownBackupKey ? { ownBackupKey: saved.ownBackupKey } : {}),
        ...(sameGeneration && saved.writtenFile ? { writtenFile: saved.writtenFile } : {}),
        ...(sameGeneration && saved.pushedRevision !== undefined ? { pushedRevision: saved.pushedRevision } : {}),
        ...(sameGeneration && saved.pushedAt !== undefined ? { pushedAt: saved.pushedAt } : {}),
        attemptedRevision: Math.max(prevAttempted, revision)
      });
    },
    // A push only records what was written; it never marks the peer's data as pulled and avoids idle disk churn.
    onSynced: async ({ id }, { dbGeneration, writtenFile, revision, pushed = false }) => {
      const localGen = dbGeneration ?? db.setting('generation');
      if (db.setting('generation') !== localGen) return;
      const saved = peersConfig.peers[id];
      const sameGeneration = saved?.localGeneration === localGen;
      if (!pushed && !writtenFile && sameGeneration && saved.pushedRevision === revision) return;
      const prevAttempted = sameGeneration && Number.isSafeInteger(saved.attemptedRevision) ? saved.attemptedRevision : -1;
      const nextRecord = {
        localGeneration: localGen,
        fingerprint: sameGeneration ? (saved.fingerprint ?? '') : '',
        syncedAt: sameGeneration ? (saved.syncedAt ?? 0) : 0,
        files: sameGeneration ? (saved.files ?? {}) : {},
        ...(sameGeneration && Array.isArray(saved.syncedSources) ? { syncedSources: saved.syncedSources } : {}),
        ...(sameGeneration && saved.ownBackupKey ? { ownBackupKey: saved.ownBackupKey } : {}),
        ...(writtenFile ? { writtenFile } : (sameGeneration && saved?.writtenFile ? { writtenFile: saved.writtenFile } : {})),
        pushedRevision: revision,
        attemptedRevision: Math.max(prevAttempted, revision),
        pushedAt: pushed || !sameGeneration || saved.pushedRevision !== revision ? clock() : (saved.pushedAt ?? clock())
      };
      await savePeerSyncRecord(id, nextRecord);
      if (pushed || writtenFile) await refreshLocalSyncState().catch(() => {});
    },
    onError: (_, error) => log('replica', error)
  });

  async function read(target) {
    const generation = db.ensureCurrent();
    const peer = target.executionHostId ? labels.get(target.executionHostId) : local;
    const connection = peer && byDevice.get(peer.guid);
    const view = peer && db.view(peer.guid);
    if (!view) return { session: null, warnings: [sourceMessage(peer === local ? 'notice.channel-empty' : 'notice.remote-read-failed')] };
    const sessions = target.sessions ?? [];
    const signature = JSON.stringify([generation, db.dataVersion(), peer.guid, db.deviceVersion(peer.guid), target.worktreePath, sessions]);
    let cached = channelCache.get(target.key);
    const at = clock();
    // Session logs change with the device. Proxy timings can arrive independently,
    // so retry enrichment once per second even on a channel cache hit.
    if (cached?.signature !== signature || at < cached.at || at - cached.at >= 1000) {
      const records = cached?.signature === signature ? cached.raw : view.channelDetails(target.worktreePath, sessions);
      if (!cached && channelCache.size >= 64) channelCache.delete(channelCache.keys().next().value);
      const enriched = peer === local ? enrichChannelRecords(records, sessions)
        : connection?.collector && !connection.collector.closed
          ? connection.collector.request('enrich', { records, sessions })
          : Promise.resolve(records);
      cached = { signature, at, raw: records, records: enriched.catch(() => records) };
      channelCache.set(target.key, cached);
    }
    return { session: { id: 'channel:' + target.worktreeId, title: target.title, provider: 'channel', updatedAt: cached.at,
      records: (await cached.records).map(({ cwd, project, sessionId, ...record }) => record) }, warnings: [] };
  }

  try {
    peersConfig = await readSyncPeersConfig(root);
    // Check for a rolled-back local DB BEFORE retainArchive or any other write can bump revision.
    const startupGen = db.setting('generation');
    const startupRev = db.setting('revision', 0);
    const rolledBack = Object.values(peersConfig.peers ?? {}).some(entry => {
      if (entry?.localGeneration !== startupGen) return false;
      const vals = [entry.pushedRevision, entry.attemptedRevision].filter(Number.isSafeInteger);
      return vals.length > 0 && Math.max(...vals) > startupRev;
    });
    if (rolledBack) db.rotateGeneration(db.generation);
    await setReplicaHosts();
    reporter.initialize(db, endpoint);
  } catch (error) {
    await replicas.close();
    db.close();
    throw error;
  }

  async function initializeHistory() {
    const generation = db.generation;
    const cached = await readRemoteDeviceCache(root);
    signal.throwIfAborted();
    db.ensureCurrent(generation);
    for (const packet of cached.personal.values()) db.retainArchive(packet, cached.relays.get(packet.deviceGuid));
    if (migration) {
      await migration.run(db, {
        signal, waitForHistory, log: message => orca.log?.(message),
        rankingHour: hourStart(clock()), onLocalChange: publishRound
      });
      signal.throwIfAborted();
      db.ensureCurrent(generation);
      historyPending = false;
    }
    db.pruneDuplicateDevices(new Set([local.guid]), generation);
    if (migration || cached.personal.size) {
      await refreshLocalSyncState();
      if (!signal.aborted) publishRound();
    }
  }

  async function setReplicaHosts() {
    const value = await orca.settings?.get('replicaHosts');
    replicaNames = new Set(typeof value === 'string' ? value.split(',').map(name => name.trim()).filter(Boolean) : []);
  }

  async function setReplicaSyncEnabled(enabled) {
    if (typeof enabled !== 'boolean' || signal.aborted) return { enabled: replicaSyncEnabled };
    replicaSyncEnabled = enabled;
    const writing = replicaSyncWrite.then(() => orca.storage.set(REPLICA_SYNC_KEY, enabled));
    replicaSyncWrite = writing.catch(() => {});
    const saved = await writing.then(() => true, () => false);
    if (replicaSyncEnabled) {
      nextDiscovery = 0;
      if (running) {
        tick();
        replicas.tick();
      }
    } else {
      await disconnectPeers();
    }
    return { enabled: replicaSyncEnabled, saved };
  }

  async function removeRemoteData() {
    if (replicaSyncEnabled) await setReplicaSyncEnabled(false);
    else await disconnectPeers();
    const online = await lookup(signal);
    signal.throwIfAborted();
    const destinations = new Map();
    for (const route of online) {
      const address = sourceAddress(route.destination);
      if (!destinations.has(address)) destinations.set(address, route.destination);
    }
    let removed = 0, failed = 0;
    const removedAddresses = new Set();
    for (const [address, destination] of destinations.entries()) {
      try {
        await removeRemote(destination, { signal });
        removed += 1;
        removedAddresses.add(address);
      } catch (error) {
        failed += 1;
        log('remote cleanup', error);
      }
    }
    if (removed > 0) {
      // Remove only peers whose remote directories were actually cleaned, keeping offline/failed peers'
      // push history intact for rollback detection.
      const peerDevices = db.setting('peerDevices', {});
      const removedGuids = new Set();
      for (const address of removedAddresses) {
        if (peerDevices[address]) removedGuids.add(peerDevices[address]);
      }
      const remaining = {};
      for (const [peerKey, record] of Object.entries(peersConfig.peers)) {
        if (peerKey === 'local-replicas' || !removedGuids.has(peerKey)) remaining[peerKey] = record;
      }
      peersConfig = {
        version: 1,
        updatedAt: clock(),
        peers: remaining
      };
      const writing = peersConfigWrite.then(() => saveSyncPeersConfig(root, peersConfig));
      peersConfigWrite = writing.catch(() => {});
      await writing.catch(() => {});
    }
    return { removed, failed, total: destinations.size };
  }

  const configuration = setInterval(() => { if (reporter.accountId) reporter.configure(db); }, 1000);
  configuration.unref?.();
  let scanning;
  return {
    start() {
      if (running || signal.aborted) return;
      running = true;
      // Prime file identities before the first replica merge, outside activate().
      track(refreshLocalSyncState().catch(() => {}));
      tick();
      track(initializeHistory().catch(error => log('history', error)).finally(() => {
        historyPending = false;
        if (local.scannedGeneration === db.generation) schedulePruning(clock(), db.generation);
      }));
      if (scanEvery > 0) scanning = setInterval(tick, scanEvery);
      scanning?.unref?.();
      publishRound();
    },
    read, tick, setReplicaHosts, removeRemoteData,
    connectedEnvironments() {
      if (!replicaSyncEnabled) return [];
      const envIds = [];
      for (const label of labels.keys()) {
        if (label.startsWith('runtime:')) envIds.push(label.slice('runtime:'.length));
      }
      return [...new Set(envIds)];
    },
    replicaSyncEnabled: () => replicaSyncEnabled,
    setReplicaSyncEnabled,
    setTargets(value, current = value?.[0]) {
      selected = value ?? [];
      focused = current;
    },
    summary: () => summary ?? { updatedAt: null, timeZone: db.calendar.timeZone, progress: localProgress },
    setTimeZone(value) {
      try {
        const chosen = calendarFor(value || undefined);
        db.ensureCurrent();
        if (chosen.timeZone === db.calendar.timeZone) return { ok: true, timeZone: db.calendar.timeZone };
        if (!db.setTimeZone(chosen.timeZone)) return { ok: false, timeZone: db.calendar.timeZone };
        packetCache.clear();
        track(refreshLocalSyncState().catch(() => {}));
        publishRound();
        return { ok: true, timeZone: db.calendar.timeZone };
      } catch { return { ok: false, timeZone: db.calendar.timeZone }; }
    },
    setCredential(value) {
      reporter.setCredential({ endpoint, ...value }, db);
      if (reporter.accountId) reporter.configure(db);
      else { uploaded = status = undefined; notify(); }
      publishRound();
    },
    upload() {
      if (!reporter.accountId) return false;
      publishRound();
      return true;
    },
    lastUploaded: () => uploaded,
    uploadStatus: () => status,
    onUploadState(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    async close() {
      abort.abort();
      packetCache.clear();
      clearInterval(scanning);
      clearInterval(configuration);
      clearTimeout(roundTimer);
      reporter.close();
      try {
        const closing = [...peers.values()].map(peer => peer.collector?.close());
        await Promise.allSettled([...closing, replicas.close(), replicaSyncWrite, peersConfigWrite, localStateWrite, ...tasks]);
      } finally { db.close(); }
    }
  };
}
