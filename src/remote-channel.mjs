import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { readOrcaProfile } from './active-conversation.mjs';

class RemoteReadError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const validHostId = value => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value);
const UNESCAPED_IDENTITY_PART = /^[A-Za-z0-9._~-]+$/;
const encodeIdentityPart = value => UNESCAPED_IDENTITY_PART.test(value) ? value : encodeURIComponent(value);

export function pairedWorkspaceIds(row, hostId) {
  const ids = [];
  const instanceId = typeof row?.instanceId === 'string' && row.instanceId ? row.instanceId
    : typeof row?.identity?.instanceId === 'string' && row.identity.instanceId ? row.identity.instanceId : null;
  if (instanceId && typeof hostId === 'string' && hostId) {
    ids.push(`identity:wt2:${encodeIdentityPart(hostId)}:${encodeIdentityPart(instanceId)}`);
  }
  if (typeof row?.id === 'string' && row.id) ids.push(row.id);
  if (typeof row?.identity?.key === 'string' && row.identity.key) ids.push(`identity:${row.identity.key}`);
  return [...new Set(ids)];
}

export async function readSshTargets(targetIds) {
  const profile = await readOrcaProfile();
  if (!profile) return [];
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(profile.stateFile, { readOnly: true, enableExtensionLoading: false });
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=100; BEGIN;');
    // Read only the saved destination. Authentication is handled by OpenSSH.
    const query = db.prepare(
      "SELECT json_extract(value, '$.id') AS id, json_extract(value, '$.configHost') AS alias, json_extract(value, '$.host') AS host, " +
      "json_extract(value, '$.username') AS username, json_extract(value, '$.port') AS port, " +
      "json_extract(value, '$.generation') AS generation " +
      "FROM profile_state_documents, json_each(payload) WHERE domain = 'sshTargets' AND json_extract(value, '$.id') = ?"
    );
    return targetIds.map(id => query.get(id)).filter(Boolean);
  } finally {
    db.close();
  }
}

function createOrcaRpc() {
  const exec = promisify(execFile);
  const cliEnv = { ...process.env };
  delete cliEnv.ORCA_ENVIRONMENT;
  delete cliEnv.ORCA_PAIRING_CODE;
  const windows = process.platform === 'win32';
  const linux = process.platform === 'linux';
  if (windows) {
    // Orca's worker may omit these even though its CLI needs the profile directories.
    cliEnv.APPDATA ||= path.join(homedir(), 'AppData', 'Roaming');
    cliEnv.LOCALAPPDATA ||= path.join(homedir(), 'AppData', 'Local');
  }
  const cliName = windows ? 'orca.exe' : 'orca';
  const bundledBin = path.join(path.dirname(process.execPath), 'resources', 'bin');
  const paths = [
    // The Linux AppImage puts its Electron binary ahead of the CLI on the worker's PATH.
    ...(linux ? [path.join(bundledBin, 'orca-ide')] : []),
    path.join(bundledBin, cliName),
    ...(windows
      ? [path.join(cliEnv.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', cliName)]
      : []),
    ...(process.platform === 'darwin' ? [
      path.resolve(path.dirname(process.execPath), '..', 'Resources', 'bin', cliName),
      '/Applications/Orca.app/Contents/Resources/bin/orca'
    ] : []),
    ...(linux ? [
      'orca-ide',
      path.join(process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config'), 'orca', 'linux-orca-cli-shim', 'orca')
    ] : []),
    cliName
  ];
  let executable;

  async function rpc(args, environment, signal) {
    for (const file of executable ? [executable] : paths) {
      let stdout, failure;
      try {
        const routedArgs = environment ? [...args.slice(0, 2), '--environment', environment, ...args.slice(2)] : args;
        ({ stdout } = await exec(file, [...routedArgs, '--json'], {
          signal, env: cliEnv, timeout: 12_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true
        }));
      } catch (error) {
        if (error.code === 'ENOENT') {
          if (file === executable) executable = undefined;
          continue;
        }
        stdout = error.stdout;
        failure = error;
      }
      signal?.throwIfAborted();
      if (!stdout) throw failure ?? new RemoteReadError('connection');
      const response = JSON.parse(stdout);
      if (response.ok === false) {
        const error = new RemoteReadError('connection');
        error.code = response.error?.code;
        error.operation = args.slice(0, 2).join('.');
        throw error;
      }
      if (failure) throw failure;
      executable = file;
      return response.result ?? response;
    }
    throw new RemoteReadError('api');
  }

  return rpc;
}

export function createConnectedSshLookup(orca, lookupSsh = readSshTargets, rpc = createOrcaRpc()) {
  let environments = [];
  return async signal => {
    if (!orca.grantedCapabilities?.includes('workspace:read')) return [];
    const result = await rpc(['host', 'list'], null, signal);
    if (!Array.isArray(result?.hosts)) throw new RemoteReadError('api');
    const online = result.hosts.filter(row => row?.kind === 'ssh' && row.connected === true && validHostId(row.id));
    if (!online.length) return [];

    const targetIds = [...new Set(online.map(row => row.id))];
    const listing = Promise.resolve().then(() => rpc(['environment', 'list'], null, signal)).catch(() => null);
    const [configured, paired] = await Promise.all([lookupSsh(targetIds), listing]);
    signal?.throwIfAborted();
    if (!Array.isArray(configured)) throw new RemoteReadError('ssh');
    if (Array.isArray(paired?.environments)) environments = paired.environments;
    const byId = new Map(configured.filter(row => validHostId(row?.id)).map(row => [row.id, row]));
    const connected = new Map();
    for (const row of online) {
      const config = byId.get(row.id);
      if (!config || connected.has(row.id) || (row.generation != null && row.generation !== config.generation)) continue;
      const { host, port, username, alias, generation } = config;
      if (typeof host !== 'string' || !/^[a-z\d:][a-z\d.:-]*$/i.test(host) ||
          typeof username !== 'string' || !/^[a-z\d_][a-z\d_.-]*$/i.test(username) ||
          !Number.isInteger(port) || port < 1 || port > 65535) continue;
      const id = 'ssh:' + row.id;
      const label = typeof row.name === 'string' ? row.name.trim() : '';
      const name = label && !/[\u0000-\u001f\u007f]/.test(label) ? label.slice(0, 200) : id;
      connected.set(row.id, { id, name, aliases: [], destination: { host, port, username, alias }, generation });
    }

    const routes = new Map();
    for (const environment of environments) {
      const deployment = environment?.orcadDeployment;
      const target = connected.get(deployment?.sshTargetId);
      if (!target || !validHostId(environment.id) ||
          (deployment.sshTargetGeneration != null && deployment.sshTargetGeneration !== target.generation)) continue;
      const alias = 'runtime:' + environment.id;
      if (!routes.has(alias)) routes.set(alias, target);
      else if (routes.get(alias) !== target) routes.set(alias, null);
    }
    for (const [alias, target] of routes) target?.aliases.push(alias);
    return [...connected.values()];
  };
}

export function createPairedWorkspaceLookup(orca, {
  getEnvironmentIds = () => [], rpc = createOrcaRpc(), ttlMs = 15_000, timeoutMs = 3_000, now = Date.now
} = {}) {
  const perEnvCache = new Map();
  let lastKey = '';
  let lastAt = -Infinity;
  let inFlight = null;

  function toWorkspaceRows(envId, worktrees) {
    const hostId = `runtime:${envId}`;
    const rows = [];
    for (const row of Array.isArray(worktrees) ? worktrees : []) {
      const worktreePath = typeof row?.path === 'string' && row.path ? row.path : null;
      const lookupIds = pairedWorkspaceIds(row, hostId);
      if (!lookupIds.length || !worktreePath) continue;
      const branch = typeof row?.branch === 'string' ? row.branch.replace(/^refs\/heads\//, '') || null : null;
      rows.push({
        id: lookupIds[0],
        lookupIds,
        kind: branch ? 'worktree' : 'folder',
        name: typeof row?.displayName === 'string' && row.displayName ? row.displayName : worktreePath,
        path: worktreePath,
        branch,
        hostId,
        paired: true
      });
    }
    return rows;
  }

  const cachedRows = envIds => envIds.flatMap(id => perEnvCache.get(id) ?? []);

  function refresh(envIds, key, force, signal) {
    if (inFlight && inFlight.key === key && (!force || inFlight.forced)) return inFlight.promise;
    const job = {
      key,
      forced: force,
      promise: (async () => {
        const results = await Promise.allSettled(envIds.map(async envId => {
          const timeout = timeoutMs > 0 ? new AbortController() : null;
          const timer = timeout ? setTimeout(() => timeout.abort(new Error('Remote workspace lookup timed out')), timeoutMs) : null;
          const callSignal = signal && timeout ? AbortSignal.any([signal, timeout.signal]) : (signal ?? timeout?.signal);
          try {
            const response = await rpc(['worktree', 'list'], envId, callSignal);
            return [envId, toWorkspaceRows(envId, response?.worktrees)];
          } finally {
            clearTimeout(timer);
          }
        }));
        const active = new Set(envIds);
        for (const cachedId of perEnvCache.keys()) {
          if (!active.has(cachedId)) perEnvCache.delete(cachedId);
        }
        for (const outcome of results) {
          if (outcome.status === 'fulfilled') {
            const [envId, rows] = outcome.value;
            perEnvCache.set(envId, rows);
          }
        }
        lastKey = key;
        lastAt = now();
        return cachedRows(envIds);
      })().finally(() => {
        if (inFlight === job) inFlight = null;
      })
    };
    inFlight = job;
    return job.promise;
  }

  return async ({ force = false, wait = true, signal } = {}) => {
    if (!orca?.grantedCapabilities?.includes('workspace:read')) return [];
    const envIds = [...new Set((getEnvironmentIds() ?? []).filter(validHostId))].sort();
    if (!envIds.length) {
      perEnvCache.clear();
      lastKey = '';
      lastAt = -Infinity;
      return [];
    }
    const key = envIds.join(',');
    const hasCached = key === lastKey && lastAt > -Infinity;
    const fresh = hasCached && now() - lastAt < ttlMs;
    if (!force && fresh) return cachedRows(envIds);
    if (!force && (!wait || hasCached)) {
      void refresh(envIds, key, false, signal).catch(() => {});
      return cachedRows(envIds);
    }
    return refresh(envIds, key, force, signal);
  };
}

export { launchSsh } from './collection-transport.mjs';
