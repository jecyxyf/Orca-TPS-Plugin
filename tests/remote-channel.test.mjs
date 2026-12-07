import test from 'node:test';
import assert from 'node:assert/strict';
import { createConnectedSshLookup, launchSsh } from '../src/remote-channel.mjs';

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

test('the current SSH transport rejects invalid destinations before spawning', () => {
  for (const destination of [
    { host: '../bad', username: 'fixture', port: 22 },
    { host: 'example.test', username: 'bad user', port: 22 },
    { host: 'example.test', username: 'fixture', port: 0 }
  ]) {
    assert.throws(() => launchSsh(destination, 'fixture', 'process.exit(0)'), { message: 'ssh' });
  }
});
