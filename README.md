# TPS Plugin

**English** · **[简体中文](./README.zh-CN.md)** · **[Orca plugin directory](https://api.onorca.dev/plugins/jecyxyf/orca-tps-plugin)**

[![Orca 1.4.260+](https://img.shields.io/badge/Orca-%3E%3D1.4.260-blue.svg)](https://github.com/stablyai/orca)
[![CI](https://github.com/jecyxyf/Orca-TPS-Plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/jecyxyf/Orca-TPS-Plugin/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/jecyxyf/Orca-TPS-Plugin?style=social)](https://github.com/jecyxyf/Orca-TPS-Plugin)

## 1. Project description

TPS Plugin shows token usage and generation speed for each AI request in the Orca sidebar. To measure one coding task, reset the channel stats before you start and check the total when you finish.

Compare models by usage or speed in **Personal Stats** and explore a 365-day activity star map. Sign in with GitHub to leave a note on your leaderboard card. The plugin supports local and remote workspaces and offers 17 interface languages.

## 2. Interface overview

Open **TPS Plugin** in Orca’s right sidebar and use the tabs to switch views. All three views adapt to the sidebar’s width and height. These demos show the compact layout with sample data.

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <a href="./assets/readme/en/current-data.gif"><img src="./assets/readme/en/current-data.gif" width="100%" alt="After a reset, five new requests bring the channel total from zero to 115.8 K tokens"></a><br>
      <sub><b>Current Data</b></sub>
    </td>
    <td width="33%" align="center" valign="top">
      <a href="./assets/readme/en/personal-stats.gif"><img src="./assets/readme/en/personal-stats.gif" width="100%" alt="Switch between usage and speed rankings, collapse the activity star map to see more models, then reopen it"></a><br>
      <sub><b>Personal Stats</b></sub>
    </td>
    <td width="33%" align="center" valign="top">
      <a href="./assets/readme/en/leaderboard.gif"><img src="./assets/readme/en/leaderboard.gif" width="100%" alt="Open the note editor, add a rocket emoji, choose a three-color gradient and post the note to your ranking card"></a><br>
      <sub><b>Leader<wbr>board</b></sub>
    </td>
  </tr>
</table>

*Click a demo to enlarge it or a screenshot below to open the full-size image.*

## 3. Features

### 3.1 Current Data

**Measure token usage for one coding task**

1. Before you start, click **Reset** beside **Last 100**. All five metrics return to zero and earlier request cards disappear.
2. Finish the task in the same channel, then check the total at the top left. Hover over it for the exact count.

In this example, five requests used about **115.8 K** tokens, including input, output, cache reads, and cache writes. In Compact mode the summary and request cards share the same margins so you can scan the list more easily.

<p align="center">
  <a href="./assets/readme/en/current-data.png"><img src="./assets/readme/en/current-data.webp" width="270" alt="Reset button and channel totals for five requests using 115.8 K tokens in 1 minute 12 seconds"></a>
</p>

After a reset, the summary includes **up to 100 of the channel’s most recent requests**. Orca remembers the reset across restarts. Your history, other channels, Personal Stats, and Leaderboard stay intact.

- **Total time** adds up individual request durations. Parallel requests count separately, so the total can exceed elapsed time.
- **Average speed** divides eligible output tokens by total elapsed seconds. Proxy measurements exclude time to first token. Session logs use request duration as an estimate. Older summaries retain their previous average when timing details are missing. **Average cache hit rate** includes reported values of 0%.
- **Request cards** show the tool, model, timestamp, output tokens, speed, duration, and cache hit rate. Time to first token and proxy or subagent badges appear when available. New cards light up with a border sweep and a burst of stars.
- Click the title or star icon to open the GitHub repository.

### 3.2 Personal Stats

- **Time range** — Switch between calendar days and rolling hours. Compare token and request totals over 1, 7, 30, or 365 days. Select today or the last 24 hours to see the fastest single request.
- **Model data** — The colored bar shows each model’s share of usage. Click the cube to sort by usage or the lightning bolt to sort by average speed. Highlights show how much each total increased.
- **Activity star map** — Each star represents one day. Hover over it to see the date, token usage, and request count. Click the heading to collapse the map for more model rows or to expand it again.
- **SSH data sync** — Turn on the switch at the top right to collect usage and sync database replicas with connected SSH hosts. It defaults to off and requires passwordless SSH keys.

<p align="center">
  <a href="./assets/readme/en/personal-stats.png"><img src="./assets/readme/en/personal-stats.webp" width="270" alt="SSH data sync enabled above the model share bar and 365-day activity star map"></a>
</p>

### 3.3 Leaderboard

Turn on **Rankings** to view the boards. Sign in with GitHub and confirm in your browser to see your ranks and last upload time. Each account can combine up to eight active devices.

- **Your ranks** — The flags show your 1-day, 7-day, and 30-day positions from left to right. In the example, the account ranks 2nd, 3rd, and 1st. Each flag matches the color of its tier badge.
- **Tiers** run from Challenger through Grandmaster, Master, Diamond, Emerald, and Platinum to Gold.
- **Usage** — The daily board shows animated characters and a heartbeat based on uploads in the last five minutes. Switch to 7 days for daily usage curves or 30 days for a dot chart.
- **Last upload** shows the time in your local time zone. On each usage card, the version on the right identifies the plugin used for the last successful upload. In the screenshot, the second-place user ran `v1.7.4`. The first-place user’s plugin sent no version, so that space is blank.
- **Speed** ranks each account by its best average generation speed and shows the model, tool, and token count. The top three earn an `S` badge.
- **Updates** — Once you sign in or enable rankings, the plugin checks for new releases. A **NEW** flag beside the version in the header means an update is available. Hover over it or focus it with Tab to see the latest version and update advice.

**Post a note on your ranking card**

1. When the server allows notes, sign in to use the editor below your profile. In Compact mode, click the speech bubble beside your account to open it.
2. Write up to 40 visible characters within 256 bytes. You can add emoji and choose a three-color gradient. Some combined emoji use several bytes per character.
3. Click **Post**. The server keeps only your latest note. It appears publicly on the usage and speed boards where you rank. To remove it, clear the input and post again.

If an administrator turns off notes, everyone’s notes are hidden.

<p align="center">
  <a href="./assets/readme/en/leaderboard.png"><img src="./assets/readme/en/leaderboard.webp" width="270" alt="The second daily usage card shows v1.7.4 beside the last upload time. Both cards have gradient notes."></a>
</p>

### 3.4 Theme Customization

Click the palette at the top right to open **Theme** and preview changes as you make them. On a 1080p display or in a narrow sidebar, try **Compact** or select **Custom** and set **Panel zoom** to 90%.

- **Settings opacity** defaults to 50%. The first slider adjusts the Theme dialog background from fully transparent (0%) to opaque (100%). The plugin saves the setting when you release the slider. Card opacity stays unchanged.
- **Display density** — Auto adapts all three tabs to the sidebar’s width and height. Choose Comfortable, Standard, or Compact to keep a fixed layout, or select Custom for 70–120% zoom. The plugin remembers your choice and zoom level on this device. The Theme dialog stays at its original size so you can always switch back to Auto.
- **Background** — Choose an SVG, JPG, PNG, WebP, or GIF up to 2 MB. Drag to reposition, zoom, or reset the image.
- **Colors** — Set the text, selection, icon, and card colors independently. Adjust card opacity from 0% to 100% or restore the defaults.
- **Motion** — Adjust the share of twinkling stars (0–100%), their speed (0–2×), and the interval between tool icon animations (0–10 seconds). Set the interval to zero to turn off icon motion.

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="./assets/readme/en/theme-settings.png"><img src="./assets/readme/en/theme-settings.webp" width="270" alt="Theme dialog with settings opacity at 50% and custom panel zoom at 90%"></a><br>
      <sub><b>Theme settings panel</b></sub>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="./assets/readme/en/theme-preview.png"><img src="./assets/readme/en/theme-preview.webp" width="270" alt="Current Data with a starry background, cyan accent, and translucent navy cards"></a><br>
      <sub><b>Starry background and navy cards at 64% opacity</b></sub>
    </td>
  </tr>
</table>

## 4. Supported Harnesses

<p align="center">
  <img src="./assets/readme/harnesses/supported-harnesses.svg" width="100%" alt="Supported Harnesses · Claude Code, Claude Desktop, Codex CLI, Gemini CLI, Grok Build, OpenCode, OpenClaw, Hermes Agent, Pi Agent, MiniMax Code, Kimi Code, Oh My Pi, Antigravity CLI, GitHub Copilot CLI, WorkBuddy, DeepSeek Harness">
</p>

## 5. How it works

- The desktop plugin scans local usage every second. By default, it stores the main database at `sync/tpslugin.db` under `~/.local/share/orca-tps-tests/otter/live/`. The same directory holds `panel-cache.sqlite`, the device ID and sync files. An explicit `ORCA_TPS_TOKENS_ROOT` still takes precedence.
- The panel opens with the data already in the new database. You can keep using it while the plugin imports history from `~/.orca/tpsplugin/` and the earlier panel cache in small batches. No restart is needed. The plugin removes each old database after verification. If a file is busy, corrupt or inconsistent, the plugin keeps it and checks again on the next startup.
- To return to 1.6.9–1.6.11, close Orca and run `node src/restore-legacy-database.mjs` from the current plugin directory. After it succeeds, set `ORCA_TPS_TOKENS_ROOT` to the absolute path of the data directory above before starting the older build. Requests collected since the upgrade are retained.
- Local and SSH collectors stream Codex `.jsonl` and `.jsonl.zst` logs line by line, including files larger than 256 MiB. On upgrade, the plugin checks available logs in the background and fills gaps by request ID. The limit for a single line is 64 MiB.
- When OpenCode has migrated to v2, TPS uses the v2 tables. Matching requests already counted in both versions are counted once.
- Antigravity counts only `PLANNER_RESPONSE` steps with status `DONE`. The plugin subtracts previously counted checkpoints, cancellations and errors when both a matching request detail and an explicit log entry are available.
- Before writing, the plugin checks that the local database is still at that path. If the file is missing, it creates a new database and rescans the available usage records without restarting Orca.
- **SSH data sync** in Personal Stats is off by default. While off, the plugin makes no SSH connections and can still merge complete local replicas in `sync/replicas/`. When enabled, the first connection to each host runs the migration check. Reconnecting or toggling sync during the same plugin session does not repeat cleanup. The collector verifies files independently and checks a primary from another device in read-only mode, preserving its identity.
- SSH collection requires passwordless keys and OpenSSH with `BatchMode=yes` and `StrictHostKeyChecking=yes`. The temporary Node.js collector removes its module files after loading them and exits when Orca closes. Every three seconds, two-way sync uses file sizes, modification times and latest timestamps in `sync/sync-state.json` and `sync/sync-peers.json` to skip unchanged databases. It fetches missing devices or time ranges and deduplicates requests by ID.
- Each remote replica uses `sync/replicas/<primaryId>.db` so different sources cannot overwrite each other. Sync supports compressed batches, incremental updates, resumable transfers, interrupted rebuilds and optional `replicaHosts` filtering. Turning it off immediately closes all SSH collectors.
- A computer running an older version may recreate a replica in the old directory. The plugin keeps that replica while the new copy is incomplete or behind. Once the sender upgrades and sync catches up, the next startup can verify and remove the old copy.
- The optional leaderboard uses `https://itps8.com` by default. You can view rankings without signing in. Signing in enables usage uploads. When signed out with rankings off, the plugin skips both ranking downloads and version checks. Remote SSH hosts never contact the leaderboard or receive your sign-in token. See the [server guide](./server/README.md).
- Signed-in devices send request timestamps, token counts, generation speeds, model and tool names, the reporting time zone, a device ID, and the plugin version. Prompts, code, file paths, and raw transcripts stay off the leaderboard. The server calculates rankings in memory and keeps GitHub account IDs, usernames, sign-in sessions and ban states in `leaderboard.bin`. Plugin versions stay in memory and are excluded from the server database and local ranking cache.
- The plugin sends your note and color only when you click **Post** or press Enter. The server stores notes and the global switch in `notes.json`. Starting with v1.7.1, the plugin removes notes and colors before writing rankings to the local cache.
- For manual cleanup, **Remove Local TPS Data** deletes the current local data directory, plugin storage and saved leaderboard tokens. **Remove TPS Data from SSH Hosts** turns off SSH sync and clears the default data directory on connected hosts.

## 6. Installation

> [!IMPORTANT]
> **Upgrading**
>
> - **From 1.6.4 or earlier**, uninstall the old plugin in Orca before installing the latest release. Version 1.6.5 changed the plugin structure and moved the leaderboard to a new server.
> - **From 1.6.5–1.6.8.1** you can upgrade in place. The ID stays `tps-plugin`. Startup imports legacy manager history, checks the data and cleans up verified old databases and legacy manager files.

- **Requirements** — Use Orca 1.4.260 or later on Windows or Linux. SSH collection requires Node.js 22.15 or later with SQLite and zstd on the remote host. Configure passwordless key authentication in `~/.ssh/config` or use a default SSH key. The host key must already be trusted in `known_hosts`.
- **Orca plugin directory** — Open **Settings → Plugins**, search for **TPS** by **jecyxyf**, and review the permissions when installing. [View the listing](https://api.onorca.dev/plugins/jecyxyf/orca-tps-plugin)
- **GitHub** — Open the [latest release](https://github.com/jecyxyf/Orca-TPS-Plugin/releases/latest), download **Source code (zip)** under **Assets**, and extract it. In Orca, open **Settings → Plugins → Development folders…**, add the folder containing `orca-plugin.json`, and enable the plugin. The released version may differ from the preview above.
- **First use** — Open **TPS Plugin** in the right sidebar. If you need remote usage, turn on **SSH data sync** in **Personal Stats**. To limit replica sync to specific hosts, enter their names or SSH IDs in **Token database replica hosts**, separated by commas.

## 7. Version history

### 🆕 v1.7.4

- **Codex history** — Local and SSH collectors now read `.jsonl` and `.jsonl.zst` files larger than 256 MiB. After an upgrade, the plugin checks available logs in the background, fills gaps and skips repeated requests. New requests take priority.
- **Usage and speed** — Updated counting rules follow CC Switch 4.0.25 more closely. TPS counts only completed Antigravity responses and avoids counting the same OpenCode request twice after migration. When timing data is complete, average speed equals total output tokens divided by total elapsed seconds.

### v1.7.3

- **Startup and migration** — Large databases could cause a startup timeout. The panel now shows the data already in the new database while the plugin imports older records in batches. You can keep using Orca throughout the upgrade.
- **Leaderboard** — Usage cards show the plugin version beside **Last upload**. The timestamp uses your local time zone.

### v1.7.2

- **Smaller download** — The store cover and three screenshots keep their original dimensions and use less space. This release includes the sidebar and leaderboard changes listed below.

### v1.7.1 (withdrawn)

- **Adaptive layout** — All three views adjust to the sidebar’s width and height.
- **Display density** — Choose Comfortable, Standard or Compact, or set a custom zoom level from 70% to 120%.
- **Settings opacity** — Adjust the Theme dialog background from 0% to 100% opacity. The default is 50%.
- **Collapsible activity star map** — Click the map heading to collapse it and see more models.
- **Leaderboard notes** — Add emoji and a three-color gradient. The server keeps only your latest note and shows it on the boards where you rank.

[MIT License](./LICENSE) · [Third-party notices](./THIRD_PARTY_NOTICES.md)
