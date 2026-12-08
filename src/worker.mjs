import { lstatSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { parseEnv } from 'node:util';
import manifest from '../orca-plugin.json' with { type: 'json' };
import { createLocalePreferences } from './locales.mjs';
import { createHostConversationReader } from './active-conversation.mjs';
import { createTpsController } from './controller.mjs';
import { createChannelCache } from './channel-cache.mjs';
import { TOKENS_ROOT } from './database.mjs';
import { openLocalUsageDb } from './local-usage-db.mjs';
import { legacyLocalUsageDatabasePath, localUsageDatabasePath } from './harnesses.mjs';
import { startLeaderboard } from './leaderboard.mjs';
import { compareReleaseVersions, releaseVersionFromManifest, validInstallationId } from './leaderboard_stats.mjs';
import { createPluginCollection } from './plugin-collection.mjs';
import { createPairedWorkspaceLookup } from './remote-channel.mjs';

const PANEL_VIEW_KEY = 'panel-view';
const PANEL_VIEWS = new Set(['current-data', 'usage', 'leaderboard']);
const INSTALLATION_KEY = 'leaderboard:installation-id';
const DEFAULT_LEADERBOARD_ENDPOINT = 'https://itps8.com';
const LEADERBOARD_SECRET = 'leaderboard-session';
const LEADERBOARD_ACCOUNT_KEY = 'leaderboard:account';
const STORAGE_KEYS = [
  PANEL_VIEW_KEY, 'panel-language', 'tps:database-primary', 'tps:replica-sync-enabled',
  'leaderboard:ranking-enabled', LEADERBOARD_ACCOUNT_KEY, INSTALLATION_KEY
];
const pluginVersion = releaseVersionFromManifest(manifest.version);
let controller, collection, stopLeaderboard, stopPanelView, db, locales;
let registrations = [];

async function migrateLegacyPanelCache(currentPath) {
  const legacyPath = legacyLocalUsageDatabasePath();
  if (legacyPath === currentPath || !lstatSync(legacyPath, { throwIfNoEntry: false })?.isFile()) return undefined;
  let guid;
  let legacyDb;
  try {
    legacyDb = openLocalUsageDb(legacyPath);
    guid = legacyDb.legacyDeviceGuid();
  } catch { /* Ignore unreadable legacy cache. */ }
  finally { legacyDb?.close(); }
  await rm(path.dirname(legacyPath), { recursive: true, force: true }).catch(() => {});
  return guid;
}

export default async function activate(orca) {
  await deactivate();
  const cachePath = localUsageDatabasePath();
  const migratedLegacyGuid = await migrateLegacyPanelCache(cachePath);
  db = openLocalUsageDb(cachePath);
  const migrationGuid = db.legacyDeviceGuid() ?? migratedLegacyGuid;
  const deviceGuid = validInstallationId(migrationGuid) ? migrationGuid : await orca.storage.get(INSTALLATION_KEY);
  const language = locales = await createLocalePreferences(orca.storage);
  const icons = readFile(new URL('./harness-icons.svg', import.meta.url), 'utf8')
    .then(text => text.replace(/^<svg[^>]*>|<\/svg>\s*$/g, '')).catch(() => '');
  registrations.push(orca.panels.handle('tps.locale', async payload => payload?.code === undefined
    ? { ...language.response(true), pluginVersion, icons: await icons }
    : language.select(payload.code, () => { void controller?.refreshLocale(); })));
  stopPanelView = registerPanelView(orca, language.t);
  const localEnv = await readFile(new URL('../.env.leaderboard.local', import.meta.url), 'utf8').catch(() => '');
  const endpoint = process.env.ORCA_TPS_LEADERBOARD_URL || parseEnv(localEnv).ORCA_TPS_LEADERBOARD_URL || DEFAULT_LEADERBOARD_ENDPOINT;
  let endpointOrigin;
  try { endpointOrigin = new URL(endpoint).origin; } catch {}
  let serviceVersion;
  const versionStatus = () => ({
    pluginVersion,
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
  const client = collection = await createPluginCollection(orca, {
    endpoint, deviceGuid, initialZone: await setZoneFromSettings(), releaseVersion: pluginVersion,
    onServerVersion: updateServiceVersion,
    onPeersChanged() { void controller?.checkActive({ force: true }); },
    onChange(summary) {
      try { orca.panels.post('tps.usage.changed', summary); } catch {}
    }
  });
  async function setTimeZone(input) {
    const requested = typeof input === 'string' ? input : input?.timeZone;
    const result = await client.setTimeZone(requested);
    if (result.ok) await orca.settings?.set('timeZone', requested || '');
    return result;
  }
  const listPairedWorkspaces = createPairedWorkspaceLookup(orca, {
    getEnvironmentIds: () => client.connectedEnvironments()
  });
  const conversationReader = createHostConversationReader(orca, {
    includeRemote: () => client.replicaSyncEnabled(),
    listRemoteWorkspaces: listPairedWorkspaces,
    includeOpen: true
  });
  registrations.push(
    orca.panels.handle('tps.summary', client.summary),
    orca.panels.handle('tps.timezone', setTimeZone),
    orca.panels.handle('tps.replica-sync', async payload => {
      if (typeof payload?.enabled !== 'boolean') return { enabled: client.replicaSyncEnabled() };
      const result = await client.setReplicaSyncEnabled(payload.enabled);
      try { orca.panels.post('tps.replica-sync.changed', { enabled: result.enabled }); } catch {}
      void controller?.checkActive({ force: true });
      return result;
    }),
    orca.commands.register('tps.removeRemoteData', async () => {
      const result = await client.removeRemoteData();
      try { orca.panels.post('tps.replica-sync.changed', { enabled: client.replicaSyncEnabled() }); } catch {}
      void controller?.checkActive({ force: true });
      orca.log?.(`TPS remote data cleanup: removed=${result.removed} failed=${result.failed}`);
      return result;
    }),
    orca.commands.register('tps.removeLocalData', async () => {
      await deactivate();
      await rm(TOKENS_ROOT, { recursive: true, force: true }).catch(() => {});
      await rm(path.dirname(legacyLocalUsageDatabasePath()), { recursive: true, force: true }).catch(() => {});
      const storageKeys = new Set(STORAGE_KEYS);
      const secretKeys = new Set([LEADERBOARD_SECRET]);
      if (endpointOrigin && endpointOrigin !== DEFAULT_LEADERBOARD_ENDPOINT) {
        storageKeys.add(`${LEADERBOARD_ACCOUNT_KEY}:${endpointOrigin}`);
        secretKeys.add(`${LEADERBOARD_SECRET}:${endpointOrigin}`);
      }
      const cleanups = [...storageKeys].map(key =>
        orca.storage.delete ? orca.storage.delete(key) : orca.storage.set(key, null)
      );
      if (orca.grantedCapabilities?.includes('secrets:own') && orca.host?.has?.('secrets.delete')) {
        for (const key of secretKeys) cleanups.push(orca.host.call('secrets.delete', { key }));
      }
      await Promise.allSettled(cleanups);
      orca.log?.('TPS local data removed');
      return { removed: true };
    })
  );
  if (orca.settings?.onDidChange) registrations.push(orca.settings.onDidChange(({ key }) => {
    if (key === 'timeZone') void Promise.resolve(setZoneFromSettings()).then(client.setTimeZone).catch(() => {});
    if (key === 'replicaHosts') void client.setReplicaHosts().catch(() => {});
  }));
  controller = createTpsController(orca, {
    cache: createChannelCache(db), locales: language,
    pollMs: 1000, livePollMs: 1000, focusPollMs: 5000,
    backgroundPollMs: 5000, backgroundLimit: 1, watchWorkspace: true,
    readActive: conversationReader.read,
    onWorkspaceChanged: conversationReader.setContext,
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
  client.start();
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
  const closings = [locales?.flush(), stopPanelView?.(), stopLeaderboard?.(), collection?.close()];
  locales = stopPanelView = stopLeaderboard = collection = undefined;
  const database = db;
  db = undefined;
  try { await Promise.allSettled(closings); }
  finally { database?.close(); }
}
