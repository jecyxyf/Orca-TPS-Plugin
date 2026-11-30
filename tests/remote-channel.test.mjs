import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout } from 'node:timers/promises';
import { MANAGER_PROTOCOL_VERSION } from '../src/orca_connection.mjs';
import { createConnectedSshLookup, launchSsh } from '../src/remote-channel.mjs';
import { createTokensManagerClient, installTokensManagerBundle, readTokensManagerBundle, tokensManagerBootstrap } from '../src/tokens-manager-client.mjs';

function startBootstrap(home, bootstrap) {
  return spawn(process.execPath, ['--input-type=module', '-e', bootstrap], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
      XDG_DATA_HOME: home, XDG_CONFIG_HOME: home, CODEX_HOME: home, HERMES_HOME: home }
  });
}

test('SSH bootstrap upgrades older releases, reuses the current bundle and preserves a higher release', { timeout: 25_000 }, async t => {
  const home = await mkdtemp(path.join(tmpdir(), 'tps-ssh-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = path.join(home, '.orca', 'tpsplugin'), bin = path.join(root, 'bin');
  await mkdir(bin, { recursive: true });
  const deviceGuid = randomUUID();
  await writeFile(path.join(root, 'device-guid'), deviceGuid);
  await writeFile(path.join(bin, 'version'), 'previous-bundle');
  await writeFile(path.join(bin, 'remote-collector.mjs'), 'old collector');
  const older = await readTokensManagerBundle('1.6.8');
  const newer = await readTokensManagerBundle('1.6.8.1');

  async function subscribe(installed, incoming, expected) {
    const child = startBootstrap(home, tokensManagerBootstrap);
    t.after(() => { if (child.exitCode === null) child.kill(); });
    const exited = new Promise(resolve => child.once('exit', resolve));
    const reader = createInterface({ input: child.stdout, signal: AbortSignal.timeout(6000) });
    const lines = reader[Symbol.asyncIterator]();
    const send = value => child.stdin.write(JSON.stringify(value) + '\n');
    async function nextEvent(type) {
      for (let line = await lines.next(); !line.done; line = await lines.next()) {
        const message = JSON.parse(line.value);
        if (message.type === type) return message;
      }
      throw new Error('SSH bootstrap did not send ' + type);
    }
    try {
      const bootstrap = await nextEvent('bootstrap');
      assert.equal(bootstrap.version, installed?.version ?? '');
      assert.equal(bootstrap.releaseVersion, installed?.releaseVersion);
      send(bootstrap.version === incoming.version ? { version: incoming.version, releaseVersion: incoming.releaseVersion } : incoming);
      const result = await nextEvent('installed');
      assert.equal(result.version, expected.version);
      assert.equal(result.releaseVersion, expected.releaseVersion);
      send({ type: 'hello', timeZone: 'UTC', bundleVersion: result.version, bundleDirectory: result.directory,
        releaseVersion: incoming.releaseVersion, protocolVersion: MANAGER_PROTOCOL_VERSION });
      const ready = await nextEvent('ready');
      assert.equal(ready.deviceGuid, deviceGuid);
      assert.equal(ready.bundleVersion, expected.version);
      assert.equal(ready.releaseVersion, expected.releaseVersion);
      const { packet } = await nextEvent('personal');
      assert.equal(packet.deviceGuid, deviceGuid);
      send({ type: 'unsubscribe' });
      assert.equal(await exited, 0);
    } finally {
      reader.close();
      child.stdin.end();
      if (child.exitCode === null) child.kill();
    }
  }

  await subscribe(undefined, older, older);
  await subscribe(older, newer, newer);
  const stamp = path.join(root, 'release-bundle.json');
  const metadata = await readFile(stamp, 'utf8');
  const { directory, releaseVersion, version } = JSON.parse(metadata);
  assert.equal(releaseVersion, newer.releaseVersion);
  assert.equal(version, newer.version);
  assert.deepEqual((await readdir(path.join(root, 'bundles', directory))).sort(),
    [...Object.keys(newer.files), 'release-bundle.json'].sort());
  await subscribe(newer, newer, newer);
  await subscribe(newer, older, newer);
  assert.equal(await readFile(stamp, 'utf8'), metadata);
  assert.equal(await readFile(path.join(root, 'bundle-version'), 'utf8'), newer.version);
});

test('connected SSH discovery maps only online hosts to the matching saved destination and runtime aliases', async () => {
  const signal = new AbortController().signal;
  const alpha = { id: 'alpha', host: 'alpha.test', username: 'one', port: 2222, alias: 'alpha', generation: 2 };
  const beta = { id: 'beta', host: 'beta.test', username: 'two', port: 22, alias: 'beta', generation: 4 };
  const hosts = [
    { id: 'alpha', kind: 'ssh', name: 'Alpha', connected: true },
    { id: 'beta', kind: 'ssh', name: 'Beta', connected: true },
    { id: 'offline', kind: 'ssh', name: 'Offline', connected: false },
    { id: 'local', kind: 'local', name: 'Local', connected: true }
  ];
  const environments = [
    { id: 'alpha-runtime', orcadDeployment: { sshTargetId: 'alpha', sshTargetGeneration: 2 } },
    { id: 'alpha-stale', orcadDeployment: { sshTargetId: 'alpha', sshTargetGeneration: 1 } },
    { id: 'beta-runtime', orcadDeployment: { sshTargetId: 'beta', sshTargetGeneration: 4 } },
    { id: 'offline-runtime', orcadDeployment: { sshTargetId: 'offline' } }
  ];
  const lookup = createConnectedSshLookup({ grantedCapabilities: ['workspace:read'] }, async ids => {
    assert.deepEqual([...ids].sort(), ['alpha', 'beta']);
    return [beta, alpha];
  }, async (args, environment, requestSignal) => {
    assert.equal(requestSignal, signal);
    assert.equal(environment, null);
    if (args[0] === 'host') {
      assert.deepEqual(args, ['host', 'list']);
      return { hosts };
    }
    assert.deepEqual(args, ['environment', 'list']);
    return { environments };
  });

  assert.deepEqual((await lookup(signal)).sort((a, b) => a.id.localeCompare(b.id)), [
    { id: 'ssh:alpha', name: 'Alpha', aliases: ['runtime:alpha-runtime'],
      destination: { host: 'alpha.test', username: 'one', port: 2222, alias: 'alpha' }, generation: 2 },
    { id: 'ssh:beta', name: 'Beta', aliases: ['runtime:beta-runtime'],
      destination: { host: 'beta.test', username: 'two', port: 22, alias: 'beta' }, generation: 4 }
  ]);
});

test('the manager upgrades connected SSH hosts with no open targets, and checks a reconnected host again', { timeout: 35_000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'tps-connected-ssh-'));
  const fixtures = new Map();
  let client;
  t.after(async () => {
    await client?.close();
    for (const fixture of fixtures.values()) {
      for (const { child } of fixture.attempts) if (child.stdin.writable) child.stdin.end();
      await Promise.all(fixture.attempts.map(attempt => attempt.exited));
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 25 });
  });
  const oldBundle = await readTokensManagerBundle('1.6.8');
  const releaseVersion = '1.6.9';
  const localRoot = path.join(directory, 'local');
  // This test uses fixture SSH bridges only. No local daemon is needed to relay remote data.
  await writeFile(localRoot, 'remote-only test');
  for (const id of ['alpha', 'beta', 'offline']) {
    const home = path.join(directory, id);
    const root = path.join(home, '.orca', 'tpsplugin');
    const host = `${id}.test`;
    const destination = { host, port: 22, username: 'fixture' };
    const entry = { id: `ssh:${id}`, name: id, aliases: [`runtime:${id}`], destination, generation: 1 };
    await installTokensManagerBundle(root, oldBundle);
    fixtures.set(host, { root, home, entry, attempts: [] });
  }
  const [alpha, beta, offline] = fixtures.values();
  const release = async fixture => JSON.parse(await readFile(path.join(fixture.root, 'release-bundle.json'), 'utf8'));
  let connected = [alpha.entry, beta.entry];
  let scans = 0;

  client = await createTokensManagerClient({ grantedCapabilities: ['workspace:read'], storage: { async get() {} } }, {
    root: localRoot, initialZone: 'UTC', releaseVersion, sshDiscoveryMs: 50,
    async listConnectedSsh() {
      scans++;
      return connected;
    },
    async resolveRuntime(target) {
      assert.equal(target.executionHostId, 'runtime:alpha');
      return { ...alpha.entry.destination, directory: '/workspace/alpha' };
    },
    launchRemote(destination, _token, bootstrap) {
      const fixture = fixtures.get(destination.host);
      assert.ok(fixture);
      const child = startBootstrap(fixture.home, bootstrap);
      fixture.attempts.push({ child, exited: new Promise(resolve => child.once('close', resolve)) });
      return child;
    }
  });

  async function waitFor(condition, failure) {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await condition()) return;
      await setTimeout(25);
    }
    assert.fail(failure);
  }

  await waitFor(async () => (await release(alpha)).releaseVersion === releaseVersion &&
    (await release(beta)).releaseVersion === releaseVersion, 'both online SSH hosts should upgrade without open targets');
  assert.equal((await release(offline)).releaseVersion, '1.6.8');
  assert.equal(offline.attempts.length, 0);
  await Promise.all([alpha.attempts[0].exited, beta.attempts[0].exited]);
  assert.deepEqual([alpha.attempts.length, beta.attempts.length], [1, 1]);
  for (const fixture of [alpha, beta]) {
    await assert.rejects(access(path.join(fixture.root, 'database')), { code: 'ENOENT' });
    await assert.rejects(access(path.join(fixture.root, 'device-guid')), { code: 'ENOENT' });
  }

  const alphaInstall = await release(alpha);
  const target = { key: 'alpha-project', worktreeId: 'alpha-project', executionHostId: 'runtime:alpha',
    worktreePath: '/workspace/alpha', sessions: [] };
  client.setTargets([target]);
  await waitFor(() => client.read(target).session, 'the runtime alias should receive channel data');
  assert.deepEqual(await release(alpha), alphaInstall);
  assert.equal(alpha.attempts.length, 2, 'opening a project should start only its data bridge');

  connected = [alpha.entry];
  const disconnectedAt = scans;
  await waitFor(() => scans > disconnectedAt, 'the SSH discovery should see the disconnected host');
  assert.equal(beta.attempts.length, 1);
  connected = [alpha.entry, beta.entry];
  await waitFor(() => beta.attempts.length === 2, 'the reconnected SSH host should be checked again');
  assert.equal(await beta.attempts[1].exited, 0);
  assert.equal((await release(beta)).releaseVersion, releaseVersion);
  await assert.rejects(access(path.join(beta.root, 'database')), { code: 'ENOENT' });
  assert.equal(alpha.attempts.length, 2, 'the active alias should not get a duplicate maintenance bridge');
  assert.equal(offline.attempts.length, 0);
});

test('the current SSH transport rejects invalid destinations before spawning', () => {
  for (const destination of [
    { host: '../bad', username: 'fixture', port: 22 },
    { host: 'example.test', username: 'bad user', port: 22 },
    { host: 'example.test', username: 'fixture', port: 0 }
  ]) {
    assert.throws(() => launchSsh(destination, 'fixture', tokensManagerBootstrap), { message: 'ssh' });
  }
});
