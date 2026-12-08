import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  activeProfileUserData,
  createHostConversationReader,
  readOrcaProfile,
  selectHostConversation
} from '../src/active-conversation.mjs';
import { createPairedWorkspaceLookup, pairedWorkspaceIds } from '../src/remote-channel.mjs';

test('platform defaults and explicit Orca data directory are portable', () => {
  assert.equal(activeProfileUserData({ platform: 'linux', home: '/home/a', env: {} }), '/home/a/.config/orca');
  assert.equal(activeProfileUserData({ platform: 'linux', home: '/home/a', env: { XDG_CONFIG_HOME: '/xdg' } }), '/xdg/orca');
  assert.equal(activeProfileUserData({ platform: 'win32', home: 'C:\\Users\\a', env: {} }), 'C:\\Users\\a\\AppData\\Roaming\\orca');
  assert.equal(activeProfileUserData({ platform: 'darwin', home: '/Users/a', env: {} }), '/Users/a/Library/Application Support/orca');
  assert.equal(activeProfileUserData({ env: { ORCA_USER_DATA_PATH: '/custom' } }), '/custom');
});

test('selectHostConversation maps local workspace and deduplicated supported agent sessions without leaking extra fields', () => {
  const result = selectHostConversation({
    context: { workspaceId: 'ws-1', displayName: 'Orca-TPS-Plugin', branch: '1.6.9', terminals: [{ id: 't1' }] },
    workspaces: [
      { id: 'ws-1', kind: 'worktree', name: '1.6.9', path: '/workspace/orca-tps/1.6.9', hostId: 'local', status: { terminalCount: 2 } },
      { id: 'ws-2', kind: 'folder', name: 'other', path: '/workspace/other', hostId: null, status: { terminalCount: 0 } }
    ],
    agentsByWorkspace: new Map([
      ['ws-1', [
        { terminalId: 't1', agent: 'claude', sessionId: 'session-a', state: 'working', title: 'DO_NOT_EXPOSE' },
        { terminalId: 't2', agent: 'codex', sessionId: 'session-b', state: 'done' },
        { terminalId: 't3', agent: 'codex', sessionId: 'session-b', state: 'done' },
        { terminalId: 't4', agent: 'hermes', sessionId: 'hermes-1', state: 'working' },
        { terminalId: 't5', agent: 'unsupported-tool', sessionId: 'ignored', state: 'done' },
        { terminalId: 't6', agent: 'pi', sessionId: null, state: 'working' }
      ]]
    ])
  }, { platform: 'linux' });

  assert.equal(result.target.worktreeId, 'ws-1');
  assert.equal(result.target.worktreePath, '/workspace/orca-tps/1.6.9');
  assert.equal(result.target.title, 'orca-tps/1.6.9');
  assert.equal(result.target.executionHostId, undefined);
  assert.deepEqual(result.target.sessions, [
    { provider: 'claude', sessionId: 'session-a' },
    { provider: 'codex', sessionId: 'session-b' },
    { provider: 'hermes', sessionId: 'hermes-1' }
  ]);
  assert.equal(result.openTargets.length, 2);
  assert.ok(!JSON.stringify(result).includes('DO_NOT_EXPOSE'));
});

test('selectHostConversation blocks remote workspaces until includeRemote is enabled', () => {
  const snapshot = {
    context: { workspaceId: 'ws-ssh', displayName: 'remote-repo', branch: 'main', terminals: [] },
    workspaces: [
      { id: 'ws-local', kind: 'worktree', name: 'local', path: '/workspace/local', hostId: 'local' },
      { id: 'ws-ssh', kind: 'worktree', name: 'remote-repo', path: '/srv/remote-repo', hostId: 'ssh:box-1' }
    ]
  };
  const blocked = selectHostConversation(snapshot, { includeRemote: false, platform: 'linux' });
  assert.equal(blocked.target, null);
  assert.deepEqual(blocked.notice, ['notice.remote-conversation']);
  assert.deepEqual(blocked.openTargets.map(item => item.worktreeId), ['ws-local']);

  const allowed = selectHostConversation(snapshot, { includeRemote: true, platform: 'win32' });
  assert.equal(allowed.target.worktreeId, 'ws-ssh');
  assert.equal(allowed.target.worktreePath, '/srv/remote-repo');
  assert.equal(allowed.target.executionHostId, 'ssh:box-1');
  assert.deepEqual(allowed.openTargets.map(item => item.worktreeId), ['ws-local', 'ws-ssh']);
});

test('createHostConversationReader uses official Host APIs, respects agent:read, and uses cached workspace.changed context', async () => {
  const calls = [];
  let allowRemote = false;
  const orca = {
    grantedCapabilities: ['workspace:read', 'agent:read'],
    host: {
      has: name => ['workspace.readContext', 'workspace.list', 'agents.list'].includes(name),
      async call(method, params) {
        calls.push([method, params]);
        if (method === 'workspace.readContext') {
          return { workspaceId: 'ws-1', displayName: 'demo', branch: 'main', terminals: [] };
        }
        if (method === 'workspace.list') {
          return {
            workspaces: [
              { id: 'ws-1', kind: 'worktree', name: 'demo', path: '/home/u/demo', hostId: 'local', status: { terminalCount: 1 } },
              { id: 'ws-2', kind: 'worktree', name: 'bg', path: '/home/u/bg', hostId: 'local', status: { terminalCount: 1 } },
              { id: 'ws-3', kind: 'worktree', name: 'idle', path: '/home/u/idle', hostId: 'local', status: { terminalCount: 0 } },
              { id: 'ws-ssh', kind: 'worktree', name: 'box', path: '/srv/box', hostId: 'ssh:host-1', status: { terminalCount: 1 } }
            ]
          };
        }
        if (method === 'agents.list') {
          if (params?.workspaceId === 'ws-1') return { agents: [{ agent: 'codex', sessionId: 's-1', state: 'working' }] };
          if (params?.workspaceId === 'ws-2') return { agents: [{ agent: 'claude', sessionId: 's-2', state: 'done' }] };
          if (params?.workspaceId === 'ws-ssh') return { agents: [{ agent: 'pi', sessionId: 's-ssh', state: 'working' }] };
        }
        return null;
      }
    }
  };

  const reader = createHostConversationReader(orca, { includeRemote: () => allowRemote, platform: 'linux' });
  const first = await reader.read();
  assert.equal(first.target.worktreePath, '/home/u/demo');
  assert.deepEqual(first.target.sessions, [{ provider: 'codex', sessionId: 's-1' }]);
  assert.equal(calls.some(([m, p]) => m === 'agents.list' && p?.workspaceId === 'ws-3'), false, 'idle workspaces skip agents.list');
  assert.equal(calls.some(([m, p]) => m === 'agents.list' && p?.workspaceId === 'ws-ssh'), false, 'remote workspaces skipped while SSH disabled');

  calls.length = 0;
  allowRemote = true;
  reader.setContext({ workspaceId: 'ws-ssh', displayName: 'box', branch: 'main', terminals: [] });
  const second = await reader.read();
  assert.equal(calls.some(([m]) => m === 'workspace.readContext'), false, 'uses cached context from workspace.changed');
  assert.equal(second.target.executionHostId, 'ssh:host-1');
  assert.deepEqual(second.target.sessions, [{ provider: 'pi', sessionId: 's-ssh' }]);
});

test('createHostConversationReader returns empty sessions when agents.list fails', async () => {
  const orca = {
    grantedCapabilities: ['workspace:read', 'agent:read'],
    host: {
      has: () => true,
      async call(method) {
        if (method === 'workspace.readContext') return { workspaceId: 'ws-1', displayName: 'demo', branch: 'main', terminals: [] };
        if (method === 'workspace.list') return { workspaces: [{ id: 'ws-1', kind: 'worktree', name: 'demo', path: '/home/u/demo', hostId: 'local' }] };
        if (method === 'agents.list') throw new Error('unavailable');
      }
    }
  };
  const reader = createHostConversationReader(orca, { includeOpen: false, platform: 'linux' });
  const result = await reader.read();
  assert.equal(result.target.worktreePath, '/home/u/demo');
  assert.deepEqual(result.target.sessions, []);
});

test('readOrcaProfile validates membership and traversal and falls back to valid backup', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'orca-tps-profile-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'profiles', 'local-default'), { recursive: true });
  await writeFile(path.join(root, 'orca-profile-index.json'), JSON.stringify({ activeProfileId: '../escape', profiles: [{ id: '../escape' }] }));
  assert.equal(await readOrcaProfile({ userDataPath: root }), null);
  await writeFile(path.join(root, 'orca-profile-index.json'), JSON.stringify({ activeProfileId: 'orphan', profiles: [{ id: 'local-default' }] }));
  assert.equal(await readOrcaProfile({ userDataPath: root }), null);
  await writeFile(path.join(root, 'orca-profile-index.json.bak'), JSON.stringify({ activeProfileId: 'local-default', profiles: [{ id: 'local-default' }] }));
  const profile = await readOrcaProfile({ userDataPath: root });
  assert.equal(profile?.profileId, 'local-default');
  assert.equal(profile?.stateFile, path.join(root, 'profiles', 'local-default', 'profile-state.db'));
});

test('createPairedWorkspaceLookup maps paired remote environments and createHostConversationReader resolves MAC and Mini workspaces', async () => {
  assert.deepEqual(
    pairedWorkspaceIds({
      id: 'repo::/Volumes/Data/Users/xyf/proj',
      instanceId: 'inst-1',
      identity: { key: 'wt2:local:inst-1', instanceId: 'inst-1' }
    }, 'runtime:env-mac'),
    [
      'identity:wt2:runtime%3Aenv-mac:inst-1',
      'repo::/Volumes/Data/Users/xyf/proj',
      'identity:wt2:local:inst-1'
    ]
  );

  let rpcCalls = 0;
  let nowMs = 1000;
  let envs = ['env-mac', 'env-mini'];
  const listPaired = createPairedWorkspaceLookup(
    { grantedCapabilities: ['workspace:read'] },
    {
      getEnvironmentIds: () => envs,
      now: () => nowMs,
      ttlMs: 5000,
      async rpc(args, environment) {
        rpcCalls += 1;
        assert.deepEqual(args, ['worktree', 'list']);
        if (environment === 'env-mac') {
          return {
            worktrees: [
              {
                id: 'c973::/Volumes/Data/Users/xyf/workspace/hf',
                instanceId: 'bd78',
                identity: { key: 'wt2:local:bd78', instanceId: 'bd78' },
                path: '/Volumes/Data/Users/xyf/workspace/hf',
                displayName: '0.0.1',
                branch: 'refs/heads/0.0.1'
              },
              {
                id: '7aae::/Volumes/Data/Users/xyf',
                path: '/Volumes/Data/Users/xyf',
                displayName: 'xyf'
              }
            ]
          };
        }
        return {
          worktrees: [
            {
              id: '045d::/home/xyf/orca/workspaces/AgentsWorld',
              instanceId: '511f',
              identity: { key: 'wt2:local:511f', instanceId: '511f' },
              path: '/home/xyf/orca/workspaces/AgentsWorld',
              displayName: 'main',
              branch: 'refs/heads/main'
            }
          ]
        };
      }
    }
  );

  const hostCalls = [];
  let allowRemote = false;
  const orca = {
    grantedCapabilities: ['workspace:read', 'agent:read'],
    host: {
      has: () => true,
      async call(method, params) {
        hostCalls.push([method, params]);
        if (method === 'workspace.readContext') {
          return { workspaceId: 'identity:wt2:runtime%3Aenv-mac:bd78', displayName: '0.0.1', branch: '0.0.1', terminals: [] };
        }
        if (method === 'workspace.list') {
          return { workspaces: [{ id: 'ws-local', kind: 'worktree', name: 'local', path: '/home/u/local', hostId: 'local' }] };
        }
        if (method === 'agents.list') {
          if (params?.workspaceId) throw Object.assign(new Error('not found locally'), { code: 'selector_not_found' });
          return { agents: [{ agent: 'codex', sessionId: 'mac-sess-1', state: 'working' }] };
        }
        return null;
      }
    }
  };

  const reader = createHostConversationReader(orca, {
    includeRemote: () => allowRemote,
    listRemoteWorkspaces: listPaired,
    platform: 'linux'
  });

  // When SSH sync is off, remote identity reports remote-conversation and makes zero paired RPC calls.
  const disabled = await reader.read();
  assert.equal(disabled.target, null);
  assert.deepEqual(disabled.notice, ['notice.remote-conversation']);
  assert.equal(rpcCalls, 0);

  // When SSH sync is on, MAC Git worktree matches encoded runtime identity and fetches focused agents without workspaceId.
  allowRemote = true;
  const macGit = await reader.read();
  assert.equal(macGit.target.executionHostId, 'runtime:env-mac');
  assert.equal(macGit.target.worktreePath, '/Volumes/Data/Users/xyf/workspace/hf');
  assert.deepEqual(macGit.target.sessions, [{ provider: 'codex', sessionId: 'mac-sess-1' }]);
  assert.equal(rpcCalls, 2);
  assert.ok(hostCalls.some(([m, p]) => m === 'agents.list' && p === undefined));

  // Cached lookup within TTL resolves MAC raw folder ID and Mini worktree without extra RPCs.
  reader.setContext({ workspaceId: '7aae::/Volumes/Data/Users/xyf', displayName: 'xyf', branch: '', terminals: [] });
  const macFolder = await reader.read();
  assert.equal(macFolder.target.executionHostId, 'runtime:env-mac');
  assert.equal(macFolder.target.worktreePath, '/Volumes/Data/Users/xyf');
  assert.equal(rpcCalls, 2);

  reader.setContext({ workspaceId: 'identity:wt2:runtime%3Aenv-mini:511f', displayName: 'main', branch: 'main', terminals: [] });
  const miniWorktree = await reader.read();
  assert.equal(miniWorktree.target.executionHostId, 'runtime:env-mini');
  assert.equal(miniWorktree.target.worktreePath, '/home/xyf/orca/workspaces/AgentsWorld');
  assert.equal(rpcCalls, 2);
});

test('paired remote timeout or hang never blocks local workspace switches and isolates unhealthy sibling hosts', async () => {
  let nowMs = 1000;
  let releaseHang;
  const listPaired = createPairedWorkspaceLookup(
    { grantedCapabilities: ['workspace:read'] },
    {
      getEnvironmentIds: () => ['env-hang', 'env-ok'],
      now: () => nowMs,
      ttlMs: 10_000,
      timeoutMs: 40,
      rpc(_args, environment, signal) {
        if (environment === 'env-hang') {
          return new Promise((resolve, reject) => {
            releaseHang = () => resolve({ worktrees: [] });
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        }
        return Promise.resolve({
          worktrees: [
            {
              id: 'ok::/home/xyf/ok',
              instanceId: 'ok-1',
              identity: { key: 'wt2:local:ok-1', instanceId: 'ok-1' },
              path: '/home/xyf/ok',
              displayName: 'main',
              branch: 'refs/heads/main'
            }
          ]
        });
      }
    }
  );

  let focused = { workspaceId: 'ws-local', displayName: 'local', branch: 'main', terminals: [] };
  const orca = {
    grantedCapabilities: ['workspace:read', 'agent:read'],
    host: {
      has: () => true,
      async call(method) {
        if (method === 'workspace.readContext') return focused;
        if (method === 'workspace.list') {
          return { workspaces: [{ id: 'ws-local', kind: 'worktree', name: 'local', path: '/home/u/local', hostId: 'local' }] };
        }
        if (method === 'agents.list') return { agents: [] };
        return null;
      }
    }
  };

  const reader = createHostConversationReader(orca, {
    includeRemote: () => true,
    listRemoteWorkspaces: listPaired,
    platform: 'linux'
  });

  // Switching on a local workspace returns immediately even while env-hang is still hanging.
  const t0 = Date.now();
  const localResult = await reader.read();
  assert.equal(localResult.target.worktreePath, '/home/u/local');
  assert.ok(Date.now() - t0 < 35, 'local workspace read must not block on cold remote lookup');

  // Focusing the healthy remote host waits at most timeoutMs for env-hang to abort, then resolves env-ok.
  reader.setContext({ workspaceId: 'identity:wt2:runtime%3Aenv-ok:ok-1', displayName: 'main', branch: 'main', terminals: [] });
  const remoteResult = await reader.read();
  assert.equal(remoteResult.target.executionHostId, 'runtime:env-ok');
  assert.equal(remoteResult.target.worktreePath, '/home/xyf/ok');

  // Once cached, even after TTL expires, stale-while-revalidate returns cached env-ok immediately without blocking.
  nowMs += 20_000;
  const t1 = Date.now();
  const staleResult = await reader.read();
  assert.equal(staleResult.target.worktreePath, '/home/xyf/ok');
  assert.ok(Date.now() - t1 < 35, 'stale-while-revalidate must return cached remote workspace immediately');
  releaseHang?.();
});
