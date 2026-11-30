import { readFile } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import manifest from '../orca-plugin.json' with { type: 'json' };
import { createLocalePreferences } from './locales.mjs';
import { readActiveConversation } from './active-conversation.mjs';
import { createTpsController } from './controller.mjs';
import { createChannelCache } from './channel-cache.mjs';
import { openLocalUsageDb } from './local-usage-db.mjs';
import { localUsageDatabasePath } from './harnesses.mjs';
import { startLeaderboard } from './leaderboard.mjs';
import { compareReleaseVersions, releaseVersionFromManifest, validInstallationId } from './leaderboard_stats.mjs';
import { createTokensManagerClient } from './tokens-manager-client.mjs';

const PANEL_VIEW_KEY = 'panel-view';
const PANEL_VIEWS = new Set(['current-data', 'usage', 'leaderboard']);

const INSTALLATION_KEY = 'leaderboard:installation-id';
const pluginVersion = releaseVersionFromManifest(manifest.version);
let controller, manager, stopLeaderboard, stopPanelView, db, locales;
let registrations = [];

export default async function activate(orca) {
  await deactivate();
  db = openLocalUsageDb(localUsageDatabasePath());
  const migrationGuid = db.legacyDeviceGuid();
  const deviceGuid = validInstallationId(migrationGuid) ? migrationGuid : await orca.storage.get(INSTALLATION_KEY);
  const language = locales = await createLocalePreferences(orca.storage);
  const icons = readFile(new URL('./harness-icons.svg', import.meta.url), 'utf8')
    .then(text => text.replace(/^<svg[^>]*>|<\/svg>\s*$/g, '')).catch(() => '');
  registrations.push(orca.panels.handle('tps.locale', async payload => payload?.code === undefined
    ? { ...language.response(true), pluginVersion, icons: await icons }
    : language.select(payload.code, () => { void controller?.refreshLocale(); })));
  stopPanelView = registerPanelView(orca, language.t);
  const localEnv = await readFile(new URL('../.env.leaderboard.local', import.meta.url), 'utf8').catch(() => '');
  const endpoint = process.env.ORCA_TPS_LEADERBOARD_URL || parseEnv(localEnv).ORCA_TPS_LEADERBOARD_URL || 'https://itps8.com';
  const managerVersions = new Map();
  let serviceVersion;
  const versionStatus = () => ({
    pluginVersion,
    managerVersions: [...managerVersions.values()],
    serviceVersion: serviceVersion ?? null
  });
  const publishVersions = () => {
    try { orca.panels.post('tps.versions.changed', versionStatus()); } catch {}
  };
  function updateServiceVersion(releaseVersion) {
    const newerVersion = compareReleaseVersions(releaseVersion, pluginVersion) === 1 ? releaseVersion : undefined;
    if (newerVersion === serviceVersion) return;
    serviceVersion = newerVersion;
    publishVersions();
  }
  registrations.push(orca.panels.handle('tps.versions', versionStatus));
  const setZoneFromSettings = () => orca.settings?.get('timeZone').catch(() => undefined);
  const client = manager = await createTokensManagerClient(orca, {
    endpoint, deviceGuid, initialZone: await setZoneFromSettings(), releaseVersion: pluginVersion,
    onManagerVersion({ host, name, releaseVersion }) {
      const newerVersion = compareReleaseVersions(releaseVersion, pluginVersion) === 1 ? releaseVersion : undefined;
      if (managerVersions.get(host)?.releaseVersion === newerVersion) return;
      if (newerVersion) managerVersions.set(host, { host: name || host, releaseVersion: newerVersion });
      else managerVersions.delete(host);
      publishVersions();
    },
    onServerVersion: updateServiceVersion,
    onChange(summary) {
      try { orca.panels.post('tps.usage.changed', summary); } catch {}
    }
  });
  async function setTimeZone(input) {
    const requested = typeof input === 'string' ? input : input?.timeZone;
    const result = await client.setTimeZone(requested);
    await orca.settings?.set('timeZone', requested || '');
    return result;
  }
  registrations.push(orca.panels.handle('tps.summary', client.summary),
    orca.panels.handle('tps.timezone', setTimeZone));
  if (orca.settings?.onDidChange) registrations.push(orca.settings.onDidChange(({ key }) => {
    if (key === 'timeZone') void Promise.resolve(setZoneFromSettings()).then(client.setTimeZone).catch(() => {});
  }));
  controller = createTpsController(orca, {
    cache: createChannelCache(db), locales: language,
    pollMs: 250, livePollMs: 250, focusPollMs: 1000,
    backgroundPollMs: 5000, backgroundLimit: 1, watchWorkspace: true,
    readActive: () => readActiveConversation({ includeRemote: true, includeOpen: true }),
    readSession: client.read,
    onOpenTargets: client.setTargets
  });
  await controller.start({ background: true });
  try {
    stopLeaderboard = startLeaderboard(orca, {
      endpoint, localDb: db, manager: client, releaseVersion: pluginVersion,
      onServiceVersion: updateServiceVersion
    });
  } catch { orca.log(language.t('notice.leaderboard-url-invalid')); }
}

function registerPanelView(orca, t) {
  const saved = orca.storage.get(PANEL_VIEW_KEY).catch(() => undefined);
  let selected, writing = Promise.resolve();
  const registration = orca.panels.handle('tps.panel-view', async payload => {
    const view = payload?.view;
    if (PANEL_VIEWS.has(view) && view !== selected) {
      selected = view;
      writing = writing.then(() => orca.storage.set(PANEL_VIEW_KEY, view)).catch(() => {
        orca.log(t('notice.panel-view-save-failed'));
      });
      await writing;
    }
    if (selected) return { view: selected };
    const restored = await saved;
    return { view: selected ?? (PANEL_VIEWS.has(restored) ? restored : null) };
  });
  return () => {
    registration.dispose();
    return writing;
  };
}

export async function deactivate() {
  for (const registration of registrations) registration.dispose();
  registrations = [];
  controller?.stop();
  controller = undefined;
  const closings = [locales?.flush(), stopPanelView?.(), stopLeaderboard?.(), manager?.close()];
  locales = stopPanelView = stopLeaderboard = manager = undefined;
  const database = db;
  db = undefined;
  try { await Promise.allSettled(closings); }
  finally { database?.close(); }
}
