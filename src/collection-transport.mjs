import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { launchSsh, launchSshCommand, openSshProgram, shellQuote, sshConnectionArgs } from './orca_connection.mjs';

const bundleNames = ['remote-collector.mjs', 'database.mjs', 'harness_parser.mjs', 'harnesses.mjs',
  'leaderboard_stats.mjs', 'personal_stats.mjs', 'sqlite.mjs'];
const bundle = () => Promise.all(bundleNames.map(name => readFile(new URL(name, import.meta.url), 'utf8')));
let files;

async function bootstrap(names, token) {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const { createInterface } = await import('node:readline');
  const prefix = '@TPS:' + token + ':';
  const send = value => new Promise((resolve, reject) => {
    process.stdout.write(prefix + JSON.stringify(value) + '\n', error => error ? reject(error) : resolve());
  });
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let collection;
  try {
    await send({ ready: true });
    for await (const line of input) {
      if (line === 'quit') break;
      const request = JSON.parse(line);
      if (!collection) {
        const temporary = await mkdtemp(join(tmpdir(), 'orca-tps-scan-'));
        try {
          if (request.files?.length !== names.length) throw new Error('Missing collector modules');
          for (const [index, name] of names.entries()) {
            await writeFile(join(temporary, name), request.files[index], { flag: 'wx', mode: 0o600 });
          }
          const module = await import(pathToFileURL(join(temporary, names[0])).href);
          collection = module.createRemoteOperations();
        } finally { await rm(temporary, { recursive: true, force: true }); }
      }
      try {
        const result = await collection.execute(request, event => send({ id: request.id, event }));
        await send({ id: request.id, result });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Remote collection failed';
        await send({ id: request.id, error: message.slice(0, 240) });
      }
    }
  } finally {
    input.close();
    await collection?.close();
  }
}

export const transferId = () => randomBytes(12).toString('hex');

export async function openRemoteCollector(destination, { launch = launchSsh, timeout = 60_000, signal } = {}) {
  files ??= bundle().catch(error => { files = undefined; throw error; });
  const modules = await files;
  signal?.throwIfAborted();
  const token = transferId();
  const prefix = '@TPS:' + token + ':';
  const entry = '(' + bootstrap.toString() + ')(' + JSON.stringify(bundleNames) + ',' + JSON.stringify(token) + ')';
  const child = launch(destination, token, 'await ' + entry);
  const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
  let waiting, sequence = 0, closed = false, closing, chain = Promise.resolve();
  const exited = new Promise(resolve => child.once('close', resolve));
  function fail(error) {
    if (closed) return;
    closed = true;
    waiting?.reject(error);
    if (child.exitCode === null) child.kill();
  }
  child.once('error', fail);
  child.stdin.on('error', fail);
  const onAbort = () => fail(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  child.once('close', () => {
    signal?.removeEventListener('abort', onAbort);
    fail(new Error('Remote SSH connection closed'));
  });
  const ready = new Promise((resolve, reject) => { waiting = { resolve, reject }; });
  const startTimeout = setTimeout(() => fail(new Error('Remote SSH startup timed out')), timeout);
  reader.on('line', line => {
    if (!line.startsWith(prefix) || !waiting) return;
    const payload = line.slice(prefix.length);
    if (payload === 'node' || payload === 'workspace') {
      fail(new Error(payload === 'node' ? 'Remote Node.js is unavailable' : 'Remote workspace is unavailable'));
      return;
    }
    try {
      const message = JSON.parse(payload);
      if (message.ready && waiting.id === undefined) waiting.resolve();
      if (message.id === undefined || waiting.id !== message.id) return;
      if (message.event) {
        waiting.timer.refresh();
        waiting.onEvent?.(message.event);
      } else if (message.error) waiting.reject(new Error(message.error));
      else waiting.resolve(message.result);
    } catch (error) { fail(error); }
  });
  try { await ready; }
  finally { clearTimeout(startTimeout); waiting = undefined; }

  function request(method, data, onEvent) {
    const job = chain.then(async () => {
      if (closed || closing) throw new Error('Remote SSH connection closed');
      const id = ++sequence;
      const timer = setTimeout(() => fail(new Error('Remote collection timed out')), timeout);
      try {
        return await new Promise((resolve, reject) => {
          waiting = { id, resolve, reject, onEvent, timer };
          child.stdin.write(JSON.stringify({ id, method, data, ...(id === 1 ? { files: modules } : {}) }) + '\n');
        });
      } finally { clearTimeout(timer); waiting = undefined; }
    });
    chain = job.catch(() => {});
    return job;
  }

  async function close() {
    if (closed) return exited;
    if (closing) return closing;
    closing = (async () => {
      const timer = setTimeout(() => fail(new Error('Remote collection closed')), 1500);
      try { child.stdin.end('quit\n'); await exited; }
      finally { clearTimeout(timer); }
    })();
    return closing;
  }

  return { request, close, get closed() { return closed; } };
}

function sftpPath(filename) {
  if (typeof filename !== 'string' || /[\x00-\x1f\x7f]/.test(filename)) throw new Error('Invalid file transfer path');
  return '"' + filename.replaceAll('\\', '/').replaceAll('"', '\\"') + '"';
}

export async function transferFile(destination, direction, local, remote, signal) {
  if (direction !== 'get' && direction !== 'put') throw new Error('Invalid file transfer direction');
  const { binary, env } = openSshProgram('sftp');
  const options = sshConnectionArgs(destination);
  if (options.at(-1).includes(':')) options.push('[' + options.pop() + ']');
  const child = spawn(binary, ['-b', '-', ...options], {
    windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'], env, signal
  });
  child.stdin.on('error', () => {});
  const result = once(child, 'close');
  const paths = direction === 'get' ? [remote, local] : [local, remote];
  child.stdin.end(direction + ' ' + paths.map(sftpPath).join(' ') + '\n');
  const [status] = await result;
  if (status !== 0) throw new Error('SFTP transfer failed');
}

export async function transferChangedPages(destination, local, remote, signal, { program = 'sqlite3_rsync', launch = launchSshCommand } = {}) {
  const command = 'PATH="$HOME/bin:/usr/local/bin:/opt/homebrew/bin:$PATH" exec sqlite3_rsync --replica tpslugin.db ' + shellQuote(remote);
  const replica = launch(destination, command, { signal, stderr: 'pipe' });
  const origin = spawn(program, ['--origin', local, 'tpslugin.db'], {
    windowsHide: true, signal, stdio: ['pipe', 'pipe', 'pipe']
  });
  let reportedError = false;
  for (const process of [origin, replica]) {
    process.stderr.on('data', () => { reportedError = true; });
    process.stdin.on('error', () => {});
  }
  origin.stdout.pipe(replica.stdin);
  replica.stdout.pipe(origin.stdin);
  try {
    const results = await Promise.all([once(origin, 'close'), once(replica, 'close')]);
    if (reportedError || results.some(([code]) => code !== 0)) throw new Error('SQLite page transfer failed');
  } finally {
    if (origin.exitCode === null) origin.kill();
    if (replica.exitCode === null) replica.kill();
  }
}
