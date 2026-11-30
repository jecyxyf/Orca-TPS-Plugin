import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { readOrcaProfile } from './active-conversation.mjs';
import { normalizeComparePath } from './harnesses.mjs';

class RemoteReadError extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const samePath = (a, b) => normalizeComparePath(a, 'linux') === normalizeComparePath(b, 'linux');
const validHostId = value => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/.test(value);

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

export function createRuntimeLookup(orca, lookupSsh = readSshTargets) {
  const rpc = createOrcaRpc();
  return async (target, signal) => {
    const host = target.executionHostId;
    const { environments } = await rpc(['environment', 'list'], null, signal);
    const matches = (environments ?? []).filter(item => host.startsWith('runtime:')
      ? item.id === host.slice('runtime:'.length)
      : host === 'ssh:' + item.orcadDeployment?.sshTargetId);
    if (matches.length > 1) throw new RemoteReadError('workspace');
    const [environment] = matches;
    const targetId = host.startsWith('ssh:') ? host.slice('ssh:'.length) : environment?.orcadDeployment?.sshTargetId;
    if (!targetId) throw new RemoteReadError('ssh');

    let workspace;
    if (environment) {
      const selectors = ['id:' + target.worktreeId];
      if (target.worktreePath) selectors.push('path:' + target.worktreePath);
      for (const selector of selectors) {
        let result;
        try {
          result = await rpc(['worktree', 'show', '--worktree', selector], environment.id, signal);
        } catch (error) {
          if (error.code === 'selector_not_found') continue;
          throw error;
        }
        const row = result.worktree;
        if (row?.id && row.path && row.isArchived !== true &&
          (!target.worktreePath || samePath(row.path, target.worktreePath))) {
          workspace = row;
          break;
        }
      }
    } else {
      const listing = await orca.host.call('workspace.list', undefined, { signal });
      workspace = listing.workspaces?.find(row => row.hostId === host && row.id === target.worktreeId &&
        (!target.worktreePath || samePath(row.path, target.worktreePath)));
    }
    if (!workspace?.path || !path.posix.isAbsolute(workspace.path) || /[\x00-\x1f\x7f]/.test(workspace.path)) {
      throw new RemoteReadError('workspace');
    }

    const [ssh] = await lookupSsh([targetId]);
    const generation = environment?.orcadDeployment?.sshTargetGeneration;
    if (!ssh || (generation != null && ssh.generation !== generation)) throw new RemoteReadError('ssh');
    const { id, ...destination } = ssh;
    return { ...destination, directory: workspace.path };
  };
}

export { launchSsh } from './orca_connection.mjs';
