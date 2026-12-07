import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { legacyDatabasePath, pluginDatabasePath, readDeviceGuid } from './database.mjs';
import { HarnessParser, enrichChannelRecords } from './harness_parser.mjs';
import { openReadonlyDatabase, sealSnapshot, snapshotDatabase } from './sqlite.mjs';

const exec = promisify(execFile);
const root = () => process.env.ORCA_TPS_TOKENS_ROOT || path.join(homedir(), '.orca', 'tpsplugin');
const missing = error => error.code === 'ENOENT' ? null : Promise.reject(error);

export async function replicaRevision(filename, check = false) {
  const info = await lstat(filename).catch(missing);
  if (!info) return null;
  if (!info.isFile()) throw new Error('Not a database file');
  const db = openReadonlyDatabase(filename, 5000);
  try {
    const get = db.prepare('SELECT value FROM settings WHERE key=?');
    const owner = JSON.parse(get.get('primaryId')?.value ?? 'null');
    const revision = JSON.parse(get.get('revision')?.value ?? 'null');
    if (typeof owner !== 'string' || !Number.isSafeInteger(revision) || revision < 0) throw new Error('Unknown database owner');
    if (check && db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') throw new Error('Invalid snapshot');
    return { owner, revision };
  } finally { db.close(); }
}

export function createRemoteOperations(directory = root()) {
  const parser = new HarnessParser();
  const filename = pluginDatabasePath(directory);
  const temporary = new Map();
  const sentUnits = new Map();
  let retained = 0;
  let stamps = new Map();

  function newRecords(unit) {
    const previous = sentUnits.get(unit.key);
    if (previous) {
      retained -= previous.size;
      sentUnits.delete(unit.key);
    }
    if (unit.records.length > 8192) return unit.records;
    const signatures = new Map();
    const changes = unit.records.filter(record => {
      const key = JSON.stringify([record.provider, record.sessionId, record.id]);
      const digest = createHash('sha256').update(JSON.stringify(record)).digest('hex');
      signatures.set(key, digest);
      return previous?.get(key) !== digest;
    });
    sentUnits.set(unit.key, signatures);
    retained += signatures.size;
    while (retained > 8192 || sentUnits.size > 64) {
      const oldest = sentUnits.keys().next().value;
      retained -= sentUnits.get(oldest).size;
      sentUnits.delete(oldest);
    }
    return changes;
  }

  async function release(key) {
    const work = temporary.get(key);
    if (!work) return;
    temporary.delete(key);
    await rm(work, { recursive: true, force: true });
  }

  async function allocate(key, parent) {
    if (typeof key !== 'string' || !/^[a-f0-9]{24}$/.test(key) || temporary.has(key)) throw new Error('Invalid transfer');
    const work = await mkdtemp(path.join(parent, '.orca-tps-'));
    temporary.set(key, work);
    return path.join(work, 'tpslugin.db');
  }

  function staging(key) {
    const work = temporary.get(key);
    if (!work) throw new Error('Unknown transfer');
    return path.join(work, 'tpslugin.db');
  }

  const handlers = {
    async identify() {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const old = legacyDatabasePath(directory);
      const exists = (await lstat(old).catch(missing))?.isFile() === true;
      let legacyGuid;
      if (exists) {
        const db = openReadonlyDatabase(old, 5000);
        try { legacyGuid = JSON.parse(db.prepare("SELECT value FROM settings WHERE key='deviceGuid'").get()?.value ?? 'null'); }
        finally { db.close(); }
      }
      return { guid: readDeviceGuid(directory, legacyGuid), platform: process.platform, hasHistory: exists };
    },
    async history({ key }) {
      const destination = await allocate(key, tmpdir());
      await snapshotDatabase(legacyDatabasePath(directory), destination);
      const db = openReadonlyDatabase(destination);
      let split;
      try { split = db.prepare("SELECT value FROM settings WHERE key='version'").get()?.value === '3'; }
      finally { db.close(); }
      if (!split) return { filename: destination };
      const daily = path.join(path.dirname(destination), 'daily.db');
      await snapshotDatabase(legacyDatabasePath(directory, 'daily.db'), daily);
      return { filename: destination, daily };
    },
    seed({ entries }) {
      stamps = new Map(entries);
      sentUnits.clear();
      retained = 0;
      return {};
    },
    async scan({ cutoff, roots }, emit) {
      for await (const unit of parser.readSince(cutoff, {
        roots, needsRead: source => stamps.get(source.key) !== source.stamp,
        progress: progress => emit({ progress })
      })) {
        const changes = newRecords(unit);
        for (let offset = 0; offset < changes.length; offset += 128) {
          await emit({ records: changes.slice(offset, offset + 128) });
        }
        await emit({ unit: { key: unit.key, stamp: unit.stamp } });
        if (unit.stamp !== null) stamps.set(unit.key, unit.stamp);
      }
      return {};
    },
    async enrich({ records, sessions }) {
      return enrichChannelRecords(records, sessions);
    },
    async reserve({ key, owner, revision, incremental }) {
      const existing = await replicaRevision(filename);
      if (existing && existing.owner !== owner) throw new Error('Remote database belongs to another primary');
      if (existing && existing.revision >= revision) return { revision: existing.revision };
      const parent = path.dirname(filename);
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const destination = await allocate(key, parent);
      let delta = false;
      if (incremental && existing) {
        try {
          await exec('sqlite3_rsync', ['--version'], {
            timeout: 3000, windowsHide: true,
            env: { ...process.env, PATH: [process.env.PATH, path.join(homedir(), 'bin'), '/usr/local/bin', '/opt/homebrew/bin'].join(path.delimiter) }
          });
          await copyFile(filename, destination, constants.COPYFILE_FICLONE);
          delta = true;
        } catch { /* SFTP can transfer a full snapshot. */ }
      }
      return { filename: destination, delta };
    },
    async publish({ key, owner, revision }) {
      const pending = staging(key);
      sealSnapshot(pending);
      const state = await replicaRevision(pending, true);
      if (state?.owner !== owner || state?.revision !== revision) throw new Error('Snapshot batch mismatch');
      const current = await replicaRevision(filename);
      if (current && current.owner !== owner) throw new Error('Remote database belongs to another primary');
      if (!current || current.revision < revision) {
        await chmod(pending, 0o600);
        await rename(pending, filename);
      }
      return { revision: Math.max(revision, current?.revision ?? 0) };
    },
    async release({ key }) {
      await release(key);
      return {};
    }
  };

  return {
    execute(request, emit) {
      if (!Object.hasOwn(handlers, request.method)) throw new Error('Unknown collection request');
      return handlers[request.method](request.data ?? {}, emit);
    },
    async close() { await Promise.allSettled([...temporary.keys()].map(release)); }
  };
}
