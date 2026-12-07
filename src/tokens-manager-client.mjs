import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { publicChannelId } from './controller.mjs';
import { keepLatest, validPersonal } from './database.mjs';
import { compareReleaseVersions, tokensIntervals } from './leaderboard_stats.mjs';
import { createConnectedSshLookup, createRuntimeLookup, launchSsh } from './remote-channel.mjs';
import { bundleDigest, compatibleManagerProtocol, decodeManagerMessage, keepManagerLinkAlive, managerSocketAddress, MANAGER_PROTOCOL_VERSION, MESSAGE, readManagerRelease,
  TOKEN_MANAGER_ENTRY, TOKENS_HANDSHAKE_MS, TOKENS_HEARTBEAT_MS, TOKENS_RETRY_MS, TOKENS_ROOT, tokensMessage, verifyBundledManager } from './orca_connection.mjs';
import { calendarFor } from './personal_stats.mjs';

const localHost = '';
const timezoneKey = 'tokens-manager:timezone';
const SSH_DISCOVERY_MS = 15_000;
const managerFiles = [
  'database.mjs', 'harness_parser.mjs', 'harnesses.mjs', 'leaderboard-reporter.mjs', 'leaderboard_stats.mjs', 'orca_connection.mjs',
  'personal_stats.mjs', 'sqlite.mjs', TOKEN_MANAGER_ENTRY
];

async function installedManager(root, names, readRelease, compareVersions, digest, verify) {
  const { lstat, readFile, readdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const release = await readRelease(root, compareVersions);
  if (release) {
    const directory = join(root, 'bundles', release.directory);
    return { ...release, intact: await verify(directory, release, readRelease, compareVersions, digest) };
  }
  const bin = join(root, 'bin');
  let installation = { version: '' };
  try {
    if (!(await lstat(bin)).isDirectory()) return installation;
    const entries = await readdir(bin, { withFileTypes: true });
    if (entries.length !== names.length || entries.some(entry => !entry.isFile() || !names.includes(entry.name))) return installation;
    installation = { version: await readFile(join(root, 'bundle-version'), 'utf8') };
    const files = {};
    for (const name of names) files[name] = (await readFile(join(bin, name))).toString('base64');
    return { ...installation, intact: await digest(files) === installation.version };
  } catch (error) {
    if (error.code === 'ENOENT') return installation;
    throw error;
  }
}

async function withInstallLock(root, operation) {
  const { createHash } = await import('node:crypto');
  const { createServer } = await import('node:net');
  const { join } = await import('node:path');
  const { setTimeout } = await import('node:timers/promises');
  const key = createHash('sha256').update(root).digest('hex').slice(0, 32);
  let address = join(root, '.bundle-install.sock');
  if (process.platform === 'win32') address = '\\\\.\\pipe\\orca-tps-install-' + key;
  if (process.platform === 'linux') address = '\0orca-tps-install-' + key;
  const server = createServer(socket => socket.destroy());
  const expires = Date.now() + 10_000;
  while (!server.listening) {
    try {
      await new Promise((resolve, reject) => {
        const onError = error => { server.removeListener('listening', onListening); reject(error); };
        const onListening = () => { server.removeListener('error', onError); resolve(); };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(address);
      });
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || Date.now() >= expires) throw error;
      await setTimeout(50);
    }
  }
  try { return await operation(); }
  finally { await new Promise(resolve => server.close(resolve)); }
}

async function waitForManagerHandoff(root, release, socketAddress) {
  const { createHash } = await import('node:crypto');
  const { readFile } = await import('node:fs/promises');
  const { connect } = await import('node:net');
  const { join } = await import('node:path');
  const { createInterface } = await import('node:readline');
  const { setTimeout } = await import('node:timers/promises');
  let key;
  try { key = await readFile(join(root, 'socket-key')); }
  catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const address = socketAddress(root, process.platform, createHash, join);
  const message = JSON.stringify({ type: 'authenticate', key: key.toString('base64') }) + '\n' +
    JSON.stringify({ type: 'hello', checkOnly: true, bundleVersion: release.version, bundleDirectory: release.directory,
      releaseVersion: release.releaseVersion }) + '\n';

  function probe() {
    return new Promise((resolve, reject) => {
      const socket = connect(address);
      const lines = createInterface({ input: socket });
      lines.on('error', () => {});
      let failure, finished = false;
      socket.once('connect', () => socket.write(message));
      socket.once('error', error => {
        if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) finished = true;
        else failure = error;
      });
      lines.once('line', line => {
        try {
          const reply = JSON.parse(line);
          finished = reply.type === 'ready' && reply.bundleVersion === release.version &&
            reply.bundleDirectory === release.directory && reply.releaseVersion === release.releaseVersion;
        } catch {}
        if (finished) socket.end('{"type":"unsubscribe"}\n');
      });
      socket.setTimeout(1000, () => socket.destroy());
      socket.once('close', () => {
        lines.close();
        if (failure) reject(failure);
        else resolve(finished);
      });
    });
  }

  const expires = Date.now() + 25_000;
  while (Date.now() < expires) {
    if (await probe()) return;
    await setTimeout(125);
  }
  throw new Error('Previous Tokens Manager did not finish the upgrade handoff');
}

async function installManagerFiles(root, payload, names, inspect, readRelease, compareVersions, digest, verify, lock, handoff, socketAddress) {
  const { lstat, mkdir, readFile, readdir, realpath, rename, rm, writeFile } = await import('node:fs/promises');
  const { dirname, join } = await import('node:path');
  const { randomUUID } = await import('node:crypto');
  if (typeof payload?.version !== 'string' || !/^[a-f0-9]{64}$/.test(payload.version) ||
      (payload.releaseVersion !== undefined && compareVersions(payload.releaseVersion, payload.releaseVersion) !== 0)) {
    throw new Error('Invalid manager bundle');
  }
  let files;
  if (payload.files !== undefined) {
    if (Object.keys(payload.files ?? {}).length !== names.length || names.some(name => typeof payload.files?.[name] !== 'string')) {
      throw new Error('Invalid manager bundle');
    }
    files = Object.fromEntries(names.map(name => [name, payload.files[name]]));
    if (await digest(files, payload.releaseVersion) !== payload.version) throw new Error('Invalid manager bundle checksum');
  }
  await mkdir(root, { recursive: true, mode: 0o700 });
  const parent = await realpath(root);

  async function put(filename, bytes) {
    const next = join(parent, '.bundle-' + randomUUID() + '.next');
    await writeFile(next, bytes, { flag: 'wx', mode: 0o600 });
    try { await rename(next, filename); }
    finally { await rm(next, { force: true }); }
  }
  async function ensureDirectory(directory) {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory() || await realpath(directory) !== directory) {
      throw new Error('Invalid manager bundle directory');
    }
  }

  return lock(parent, async () => {
    const current = await inspect(parent, names, readRelease, compareVersions, digest, verify);
    const stamp = join(parent, 'bundle-version');
    const pointer = join(parent, 'release-bundle.json');
    const currentPointer = current.releaseVersion ? await readFile(pointer, 'utf8') : undefined;
    const handoffVersion = currentPointer && JSON.parse(currentPointer).releaseVersion;

    async function finishHandoff(release, compatibleReleaseVersion) {
      if (compatibleReleaseVersion && compatibleReleaseVersion.split('.').length === 3 &&
          release.releaseVersion.split('.').length === 4) {
        // A running three-part manager can read this temporary pointer and finish its database writes.
        await put(pointer, JSON.stringify({ ...release, releaseVersion: compatibleReleaseVersion, pendingReleaseVersion: release.releaseVersion }));
        try {
          await handoff(root, release, socketAddress);
          await put(pointer, JSON.stringify(release));
        } catch (error) {
          await put(pointer, currentPointer);
          throw error;
        }
        return;
      }
      await put(pointer, JSON.stringify(release));
    }

    if ((current.releaseVersion && !payload.releaseVersion) || compareVersions(current.releaseVersion, payload.releaseVersion) === 1 ||
        (current.intact && current.version === payload.version && current.releaseVersion === payload.releaseVersion)) {
      // Legacy daemons watch this stamp when they are asked to relinquish the database.
      if (current.releaseVersion && current.intact) {
        if (handoffVersion !== current.releaseVersion) {
          const { intact, ...release } = current;
          await finishHandoff(release, handoffVersion);
        }
        const previous = await readFile(stamp, 'utf8').catch(error => { if (error.code !== 'ENOENT') throw error; });
        if (previous !== current.version) await put(stamp, current.version);
      }
      return current;
    }

    if (!files) throw new Error('Invalid manager bundle');

    if (payload.releaseVersion) {
      const versions = join(parent, 'bundles');
      await ensureDirectory(versions);
      const directory = payload.version + '-' + randomUUID().replaceAll('-', '');
      const destination = join(versions, directory);
      const release = { version: payload.version, releaseVersion: payload.releaseVersion, directory };
      await mkdir(destination, { mode: 0o700 });
      let complete = false;
      try {
        for (const [name, bytes] of Object.entries(files)) {
          await writeFile(join(destination, name), Buffer.from(bytes, 'base64'), { flag: 'wx', mode: 0o600 });
        }
        await writeFile(join(destination, 'release-bundle.json'), JSON.stringify(release), { flag: 'wx', mode: 0o600 });
        complete = true;
        // Publish the complete generation in one rename. Running daemons keep their own files.
        const compatibleReleaseVersion = compareVersions(release.releaseVersion, handoffVersion) === 1 ? handoffVersion : undefined;
        await finishHandoff(release, compatibleReleaseVersion);
      } catch (error) {
        if (!complete) await rm(destination, { force: true, recursive: true });
        throw error;
      }
      await put(stamp, release.version);
      return { ...release, intact: true };
    }

    const bin = join(parent, 'bin');
    await ensureDirectory(bin);
    for (const entry of await readdir(bin, { withFileTypes: true })) {
      if (entry.isFile() && names.includes(entry.name)) continue;
      const obsolete = join(bin, entry.name);
      if (entry.isDirectory() && dirname(await realpath(obsolete)) !== bin) throw new Error('Invalid manager cleanup path');
      await rm(obsolete, { force: true, recursive: entry.isDirectory() });
    }
    for (const [name, bytes] of Object.entries(files)) await put(join(bin, name), Buffer.from(bytes, 'base64'));
    await put(stamp, payload.version);
    return { version: payload.version, intact: true };
  });
}

export function installTokensManagerBundle(root, payload) {
  return installManagerFiles(root, payload, managerFiles, installedManager, readManagerRelease, compareReleaseVersions,
    bundleDigest, verifyBundledManager, withInstallLock, waitForManagerHandoff, managerSocketAddress);
}

export async function readTokensManagerBundle(releaseVersion) {
  const files = {};
  const source = new URL('./', import.meta.url);
  for (const name of managerFiles) {
    const bytes = await readFile(new URL(name, source));
    files[name] = releaseVersion ? Buffer.from(bytes.toString('utf8').replaceAll('\r\n', '\n')).toString('base64') : bytes.toString('base64');
  }
  const version = await bundleDigest(files, releaseVersion);
  return { files, version, releaseVersion };
}

async function remoteBootstrap(install, inspect, readRelease, compareVersions, digest, verify, lock, handoff, socketAddress, names, entry, messageTypes) {
  const { createInterface } = await import('node:readline');
  const { homedir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawn } = await import('node:child_process');
  const root = join(homedir(), '.orca', 'tpsplugin');
  const current = await inspect(root, names, readRelease, compareVersions, digest, verify);
  const reader = createInterface({ input: process.stdin });
  const request = new Promise((resolve, reject) => {
    reader.once('line', line => { reader.close(); process.stdin.pause(); resolve(JSON.parse(line)); });
    reader.once('close', () => queueMicrotask(() => reject(new Error('Manager installation cancelled'))));
  });
  console.log(JSON.stringify({ type: messageTypes.bootstrap, version: current.version, releaseVersion: current.releaseVersion, intact: current.intact === true }));
  const payload = await request;
  const installed = await install(root, payload, names, inspect, readRelease, compareVersions, digest, verify, lock, handoff, socketAddress);
  console.log(JSON.stringify({ type: messageTypes.installed, ...installed }));
  if (!installed.intact) return;
  const directory = installed.directory ? join(root, 'bundles', installed.directory) : join(root, 'bin');
  const child = spawn(process.execPath, [join(directory, entry), '--connect'],
    { stdio: ['pipe', 'inherit', 'inherit'], env: { ...process.env, ORCA_TPS_TOKENS_ROOT: root } });
  process.stdin.pipe(child.stdin);
  child.stdin.on('error', () => {});
  await new Promise(resolve => child.once('exit', resolve));
  process.stdin.destroy();
}

export const tokensManagerBootstrap = `await (${remoteBootstrap})(${installManagerFiles}, ${installedManager}, ${readManagerRelease}, ${compareReleaseVersions}, ${bundleDigest}, ${verifyBundledManager}, ${withInstallLock}, ${waitForManagerHandoff}, ${managerSocketAddress}, ${JSON.stringify(managerFiles)}, ${JSON.stringify(TOKEN_MANAGER_ENTRY)}, ${JSON.stringify(MESSAGE)});`;

function localBridge(root, installed) {
  const directory = installed.directory ? path.join(root, 'bundles', installed.directory) : path.join(root, 'bin');
  return spawn(process.execPath, [path.join(directory, TOKEN_MANAGER_ENTRY), '--connect'], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ORCA_TPS_TOKENS_ROOT: root }
  });
}

export async function createTokensManagerClient(orca, {
  endpoint, deviceGuid, initialZone, releaseVersion, root = TOKENS_ROOT, resolveRuntime = createRuntimeLookup(orca),
  listConnectedSsh = createConnectedSshLookup(orca), launchRemote = launchSsh, sshDiscoveryMs = SSH_DISCOVERY_MS,
  onChange = () => {}, onUploaded = () => {}, onManagerVersion = () => {}, onServerVersion = () => {}
} = {}) {
  const controller = new AbortController();
  const endpointOrigin = URL.canParse(endpoint) ? new URL(endpoint).origin : undefined;
  const pendingRemote = new Map(), connections = new Map(), hostTargets = new Map([[localHost, []]]);
  const uploadStateListeners = new Set();
  const versionNotices = new Map(), remoteFailures = new Map();
  const canReadWorkspace = orca.grantedCapabilities?.includes('workspace:read');
  const checkedSsh = new Set();
  let onlineSsh = new Map(), sshAliases = new Map(), openTargets = [];
  let nextSshDiscovery = 0, discoveringSsh = false, hasSshSnapshot = !canReadWorkspace, sshSnapshotCurrent = false;
  const storedZone = await orca.storage.get(timezoneKey).catch(() => undefined);
  let timeZone = calendarFor(storedZone || undefined).timeZone, credentials, stopped = false;
  if (initialZone !== undefined) {
    try { timeZone = calendarFor(initialZone || undefined).timeZone; } catch {}
  }
  let intervals = tokensIntervals(), progress = null, personalSummary, lastUploadedAt = null, uploadStatus;
  const bundle = readTokensManagerBundle(releaseVersion);

  const summary = () => personalSummary?.timeZone === timeZone ? personalSummary : (progress
    ? { updatedAt: null, timeZone, progress } : null);

  function notifyUploadState() {
    for (const listener of uploadStateListeners) listener();
  }

  function send(connection, message) {
    if (!connection.child?.stdin.destroyed && connection.child?.stdin.writable) {
      connection.child.stdin.write(tokensMessage(message));
    }
  }

  function sendChannels(connection) {
    if (!connection.ready || connection.checkOnly) return;
    const targets = hostTargets.get(connection.host) ?? [];
    const channels = targets.map(target => ({ channelId: publicChannelId(target), target }));
    const signature = JSON.stringify(channels);
    if (signature === connection.channelSignature) return;
    connection.channelSignature = signature;
    send(connection, { type: MESSAGE.channels, channels });
  }

  function sendCredential(connection) {
    if (connection.ready && !connection.checkOnly && credentials) send(connection, { type: MESSAGE.credential, endpoint, ...credentials });
  }

  function sendSyncTargets() {
    const local = connections.get(localHost);
    if (!local?.ready) return;
    const targets = [...connections.values()].flatMap(connection =>
      connection.host !== localHost && hostTargets.has(connection.host) && connection.ready && !connection.checkOnly && connection.destination
        ? [{ ...connection.destination, deviceGuid: connection.deviceGuid }] : []);
    const signature = JSON.stringify(targets);
    if (signature === local.syncSignature) return;
    local.syncSignature = signature;
    send(local, { type: MESSAGE.syncTargets, targets });
  }

  function noteManagerVersion(host, observed) {
    const newer = compareReleaseVersions(observed, releaseVersion) === 1 ? observed : undefined;
    if (versionNotices.get(host) === newer) return;
    if (newer) versionNotices.set(host, newer);
    else versionNotices.delete(host);
    onManagerVersion({ host, name: onlineSsh.get(host)?.name, releaseVersion: newer });
  }

  function noteServerVersion(connection, event) {
    if (connection.host !== localHost || !endpointOrigin || event.serverOrigin !== endpointOrigin) return;
    const version = event.serverReleaseVersion;
    if (version === null || compareReleaseVersions(version, releaseVersion) !== undefined) onServerVersion(version);
  }

  function handshake(connection, installed) {
    connection.installed = installed;
    noteManagerVersion(connection.host, installed.releaseVersion);
    const local = connection.host === localHost;
    const checkOnly = connection.checkOnly || (!local && !hostTargets.has(connection.host));
    connection.checkOnly = checkOnly;
    send(connection, { type: MESSAGE.hello, endpoint: checkOnly ? undefined : endpoint, timeZone: checkOnly ? undefined : timeZone,
      deviceGuid: local ? deviceGuid : undefined, local, checkOnly: checkOnly || undefined,
      bundleVersion: installed.version, bundleDirectory: installed.directory, releaseVersion, protocolVersion: MANAGER_PROTOCOL_VERSION });
  }

  function handle(connection, event, payload) {
    connection.lastSeen = Date.now();
    switch (event.type) {
      case MESSAGE.bootstrap:
        if ((event.intact && event.version === payload.version) || compareReleaseVersions(event.releaseVersion, releaseVersion) === 1) {
          send(connection, { version: payload.version, releaseVersion });
        }
        else send(connection, payload);
        break;
      case MESSAGE.installed:
        noteManagerVersion(connection.host, event.releaseVersion);
        if (!event.intact) return disconnect(connection, true);
        if (event.version !== payload.version && compareReleaseVersions(event.releaseVersion, releaseVersion) !== 1) {
          return disconnect(connection, true);
        }
        handshake(connection, event);
        break;
      case MESSAGE.ready:
        if (!compatibleManagerProtocol(event) || !connection.installed || event.bundleVersion !== connection.installed.version ||
            event.releaseVersion !== connection.installed.releaseVersion ||
            event.bundleDirectory !== connection.installed.directory || (event.checkOnly === true && !connection.checkOnly)) {
          return disconnect(connection, true);
        }
        remoteFailures.delete(connection.host);
        connection.ready = true;
        if (onlineSsh.has(connection.host)) checkedSsh.add(connection.host);
        if (connection.checkOnly || !hostTargets.has(connection.host)) return remove(connection);
        connection.deviceGuid = event.deviceGuid;
        intervals = tokensIntervals(event.intervals, intervals);
        noteServerVersion(connection, event);
        sendChannels(connection);
        sendCredential(connection);
        sendSyncTargets();
        if (connection.host === localHost) {
          for (const packet of pendingRemote.values()) send(connection, { type: MESSAGE.devicePersonal, packet });
          pendingRemote.clear();
        }
        break;
      case MESSAGE.intervals:
        intervals = tokensIntervals(event.intervals, intervals);
        noteServerVersion(connection, event);
        break;
      case MESSAGE.progress:
        progress = { done: event.done, total: event.total };
        if (!summary()?.updatedAt) onChange(summary());
        break;
      case MESSAGE.personal: {
        const packet = event.packet;
        if (connection.host === localHost || !validPersonal(packet) || packet.deviceGuid !== connection.deviceGuid) return;
        const local = connections.get(localHost);
        if (local?.ready) send(local, { type: MESSAGE.devicePersonal, packet });
        else keepLatest(pendingRemote, packet.deviceGuid, packet);
        break;
      }
      case MESSAGE.summary:
        if (connection.host === localHost) {
          personalSummary = event.summary;
          onChange(summary());
        }
        break;
      case MESSAGE.channel:
        if (event.deviceGuid === connection.deviceGuid && typeof event.channelId === 'string') {
          connection.channels.set(event.channelId, event.result);
        }
        break;
      case MESSAGE.uploaded:
        if (connection === connections.get(localHost) && event.accountId === credentials?.accountId) {
          lastUploadedAt = event.at;
          onUploaded(event.at);
          notifyUploadState();
        }
        break;
      case MESSAGE.uploadState:
        if (connection === connections.get(localHost) && event.accountId === credentials?.accountId) {
          uploadStatus = event;
          notifyUploadState();
        }
        break;
    }
  }

  async function open(connection) {
    const payload = await bundle;
    let child, installation;
    if (connection.host === localHost) {
      installation = await installTokensManagerBundle(root, payload);
      if (stopped || connections.get(connection.host) !== connection) return;
      noteManagerVersion(connection.host, installation.releaseVersion);
      if (!installation.intact) return disconnect(connection);
      child = localBridge(root, installation);
    } else {
      const [target] = hostTargets.get(connection.host) ?? [];
      if (!canReadWorkspace) throw new Error('Remote project unavailable');
      let destination = onlineSsh.get(connection.host)?.destination;
      if (target) {
        try {
          destination = await resolveRuntime(target, AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]));
        } catch (error) {
          if (!destination || checkedSsh.has(connection.host)) throw error;
          connection.checkOnly = true;
        }
      } else {
        connection.checkOnly = true;
      }
      if (!destination) throw new Error('Remote project unavailable');
      if (stopped || connections.get(connection.host) !== connection) return;
      const { host, port, username, alias } = destination;
      connection.destination = { host, port, username, alias };
      connection.sshToken = randomBytes(8).toString('hex');
      child = launchRemote(connection.destination, connection.sshToken, tokensManagerBootstrap);
    }
    connection.child = child;
    connection.lastSeen = Date.now();
    child.stdin.on('error', () => child.kill());
    child.on('error', () => disconnect(connection));
    child.once('close', () => disconnect(connection));
    const reader = createInterface({ input: child.stdout });
    reader.on('line', line => {
      if (connections.get(connection.host) !== connection) return;
      if (connection.sshToken && line === `@TPS:${connection.sshToken}:node`) {
        remoteFailures.set(connection.host, ['notice.remote-node-unavailable']);
        return;
      }
      try {
        const event = decodeManagerMessage(line);
        if (event) handle(connection, event, payload);
      } catch {}
    });
    if (installation) handshake(connection, installation);
  }

  function disconnect(connection, graceful = false) {
    if (connections.get(connection.host) !== connection) return;
    connections.delete(connection.host);
    if (connection.host === localHost && uploadStatus?.pending) {
      uploadStatus = undefined;
      notifyUploadState();
    }
    sendSyncTargets();
    if (connection.child?.exitCode === null) {
      if (graceful && connection.child.stdin.writable) connection.child.stdin.end(tokensMessage({ type: MESSAGE.unsubscribe }));
      else connection.child.kill();
    }
    if (!stopped && wantsConnection(connection.host)) {
      const now = Date.now();
      const replacing = connection.installed?.releaseVersion && !connection.ready && !graceful;
      const replaceUntil = connection.replaceUntil ?? (replacing ? now + TOKENS_HANDSHAKE_MS : 0);
      // Retry during the handoff before a disconnected older client can start its daemon again.
      const fallback = hostTargets.has(connection.host) ? TOKENS_RETRY_MS : Math.max(TOKENS_RETRY_MS, sshDiscoveryMs);
      const retry = { host: connection.host, retryAt: now + (replacing && now < replaceUntil ? 250 : fallback), replaceUntil };
      connections.set(connection.host, retry);
    }
  }

  function connectionHost(host) {
    return sshAliases.get(host) ?? host ?? localHost;
  }

  function needsSshCheck(host) {
    return onlineSsh.has(host) && !checkedSsh.has(host);
  }

  function wantsConnection(host) {
    return hostTargets.has(host) || needsSshCheck(host);
  }

  function discoverSsh(now) {
    if (!canReadWorkspace || discoveringSsh || now < nextSshDiscovery) return;
    discoveringSsh = true;
    nextSshDiscovery = now + sshDiscoveryMs;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    void Promise.resolve().then(() => listConnectedSsh(signal)).then(hosts => {
      if (stopped) return;
      const next = new Map(hosts.map(host => [host.id, host]));
      for (const [host, previous] of onlineSsh) {
        const current = next.get(host);
        if (current && current.generation === previous.generation &&
            JSON.stringify(current.destination) === JSON.stringify(previous.destination)) continue;
        checkedSsh.delete(host);
        remove(connections.get(host));
        noteManagerVersion(host, undefined);
        remoteFailures.delete(host);
      }
      onlineSsh = next;
      sshAliases = new Map(hosts.flatMap(host => (host.aliases ?? []).map(alias => [alias, host.id])));
      sshSnapshotCurrent = true;
      bindTargets();
    }).catch(() => { sshSnapshotCurrent = false; }).finally(() => {
      hasSshSnapshot = true;
      discoveringSsh = false;
      if (!stopped) tick();
    });
  }

  function tick() {
    const now = Date.now();
    discoverSsh(now);
    for (const host of new Set([...hostTargets.keys(), ...onlineSsh.keys()])) {
      if (!wantsConnection(host) || (host !== localHost && !hasSshSnapshot)) continue;
      const existing = connections.get(host);
      if (!existing || existing.retryAt <= now) {
        if (!hostTargets.has(host) && !sshSnapshotCurrent) continue;
        const connection = { host, channels: new Map(), lastSeen: now, nextHeartbeat: now + TOKENS_HEARTBEAT_MS,
          replaceUntil: existing?.replaceUntil || undefined };
        connections.set(host, connection);
        void open(connection).catch(() => disconnect(connection));
        continue;
      }
      if (!existing.child) continue;
      if (!keepManagerLinkAlive(existing, now, TOKENS_HANDSHAKE_MS)) disconnect(existing);
    }
  }

  function remove(connection) {
    if (!connection) return;
    if (connection.ready) send(connection, { type: MESSAGE.unsubscribe });
    connection.child?.stdin.end();
    connections.delete(connection.host);
    if (!stopped) sendSyncTargets();
  }

  function bindTargets() {
    const next = new Map([[localHost, []]]);
    for (const target of openTargets) {
      const host = connectionHost(target.executionHostId);
      if (!next.has(host)) next.set(host, []);
      next.get(host).push(target);
    }
    for (const host of hostTargets.keys()) {
      if (next.has(host)) continue;
      if (!needsSshCheck(host)) remove(connections.get(host));
      if (!onlineSsh.has(host)) {
        noteManagerVersion(host, undefined);
        remoteFailures.delete(host);
      }
    }
    hostTargets.clear();
    for (const [host, entries] of next) hostTargets.set(host, entries);
    for (const connection of connections.values()) sendChannels(connection);
  }

  function setTargets(targets) {
    openTargets = targets;
    bindTargets();
    tick();
  }

  const timer = setInterval(tick, 250);
  timer.unref?.();
  tick();
  return {
    summary, setTargets, intervals: () => intervals, lastUploaded: () => lastUploadedAt, uploadStatus: () => uploadStatus,
    onUploadState(listener) {
      uploadStateListeners.add(listener);
      return () => uploadStateListeners.delete(listener);
    },
    read(target) {
      const host = connectionHost(target.executionHostId);
      const failure = remoteFailures.get(host);
      const connection = connections.get(host);
      return connection?.channels?.get(publicChannelId(target)) ?? { session: null, warnings: failure ? [failure] : [] };
    },
    setCredential(value) {
      if (credentials?.accountId !== value.accountId || !value.token) {
        lastUploadedAt = null;
        uploadStatus = undefined;
      }
      credentials = value;
      for (const connection of connections.values()) sendCredential(connection);
    },
    upload() {
      const local = connections.get(localHost);
      if (local?.ready) send(local, { type: MESSAGE.upload });
      return Boolean(local?.ready);
    },
    async setTimeZone(zone) {
      const next = calendarFor(zone || undefined).timeZone;
      if (timeZone === next) return { timeZone };
      timeZone = next;
      await orca.storage.set(timezoneKey, timeZone);
      for (const connection of connections.values()) if (connection.ready) send(connection, { type: MESSAGE.timezone, timeZone });
      onChange(summary());
      return { timeZone };
    },
    async close() {
      stopped = true;
      clearInterval(timer);
      controller.abort();
      uploadStateListeners.clear();
      for (const connection of connections.values()) remove(connection);
    }
  };
}
