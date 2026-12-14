import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseVersionFromManifest, validReleaseVersion } from '../src/leaderboard_stats.mjs';

const REFRESH_MS = 5000;
const versionPath = stateFile => resolve(dirname(stateFile), 'plugin-version.txt');

function parseVersion(text) {
  const version = releaseVersionFromManifest(text.trim());
  if (!validReleaseVersion(version)) throw new Error('请使用 1.7.3 或 1.7.3.1 格式的插件版本号');
  return version;
}

// Only health and config requests consult this file. Concurrent callers share
// one read, and a bad edit cannot replace the last valid version.
export function createPluginVersionReader(stateFile, fallback, { now = Date.now, log = () => {} } = {}) {
  const file = versionPath(stateFile);
  let current = fallback, nextRead = 0, pending, warned = false;
  async function update() {
    try {
      current = parseVersion(await readFile(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') current = fallback;
      else {
        if (!warned) log(`无法读取有效的 plugin-version.txt，继续使用 ${current}。`);
        warned = true;
        return current;
      }
    }
    warned = false;
    return current;
  }
  return () => {
    if (pending) return pending;
    const time = now();
    if (time < nextRead) return current;
    nextRead = time + REFRESH_MS;
    pending = update().finally(() => { pending = undefined; });
    return pending;
  };
}

async function setVersion(stateFile, value) {
  const file = versionPath(stateFile);
  if (value === '--reset') {
    await rm(file, { force: true });
    return '已恢复使用插件清单版本。';
  }
  const version = parseVersion(value);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = file + '.' + randomUUID();
  try {
    await writeFile(temporary, version + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return `插件版本已设为 ${version}，5 秒内生效。`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.length !== 3) throw new Error('用法  node server/plugin-version.mjs <版本号或 --reset>');
    console.log(await setVersion(process.env.LEADERBOARD_STATE_FILE ?? 'server/.data/leaderboard.bin', process.argv[2]));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
