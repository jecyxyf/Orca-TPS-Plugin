# TPS Plugin

**English** · **[简体中文](./README.zh-CN.md)** · **[Orca plugin directory](https://api.onorca.dev/plugins/jecyxyf/orca-tps-plugin)**

[![Orca 1.4.260+](https://img.shields.io/badge/Orca-%3E%3D1.4.260-blue.svg)](https://github.com/stablyai/orca)
[![CI](https://github.com/jecyxyf/Orca-TPS-Plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/jecyxyf/Orca-TPS-Plugin/actions/workflows/ci.yml)
[![MIT License](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![GitHub Stars](https://img.shields.io/github/stars/jecyxyf/Orca-TPS-Plugin?style=social)](https://github.com/jecyxyf/Orca-TPS-Plugin)

> [!NOTE]
> **Before you start**
>
> Just a fun side-project plugin — spaghetti code, if it works, it works.
>
> - **Local tracking** runs inside Orca. SSH collection and sync are off by default.
> - **Leaderboard rankings** are calculated in memory. The server has no usage database. Section 5 explains how the server stores account and sign-in details.
> - **Roadmap** — Maintenance fixes only until **1,000 stars**.
>
> Hope this plugin brings a bit of joy to your coding journey.

## 1. Project description

TPS Plugin shows token usage and generation speed for each AI request in the Orca sidebar. To measure one coding task, reset the channel stats before you start and check the total when you finish.

Compare models by usage or speed, explore a 365-day activity star map, customize the panel, or join the leaderboard with GitHub. The plugin supports local and remote workspaces and remembers which of the 17 interface languages you selected.

## 2. Interface overview

Open **TPS Plugin** in Orca’s right sidebar and use the tabs to switch views. These previews show **v1.7.0** with sample data.

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <a href="./assets/readme/en/current-data.gif"><img src="./assets/readme/en/current-data.gif" width="100%" alt="After a reset, five new requests bring the channel total from zero to 115.8 K tokens"></a><br>
      <sub><b>Current Data</b></sub>
    </td>
    <td width="33%" align="center" valign="top">
      <a href="./assets/readme/en/personal-stats.gif"><img src="./assets/readme/en/personal-stats.gif" width="100%" alt="New usage is highlighted, then the model list switches from usage to speed"></a><br>
      <sub><b>Personal Stats</b></sub>
    </td>
    <td width="33%" align="center" valign="top">
      <a href="./assets/readme/en/leaderboard.gif"><img src="./assets/readme/en/leaderboard.gif" width="100%" alt="Three tier flags above the daily heartbeat, 7-day curves, and 30-day activity charts"></a><br>
      <sub><b>Leader<wbr>board</b></sub>
    </td>
  </tr>
</table>

*Click any screenshot in the feature descriptions to open the full-size image.*

## 3. Features

### 3.1 Current Data

**Measure token usage for one coding task**

1. Before you start, click **Reset** beside **Last 100**. All five metrics return to zero and earlier request cards disappear.
2. Finish the task in the same channel, then check the total at the top left. Hover over it for the exact count.

In this example, five requests used about **115.8 K** tokens, including input, output, cache reads, and cache writes.

<p align="center">
  <a href="./assets/readme/en/current-data.png"><img src="./assets/readme/en/current-data.webp" width="270" alt="Reset button and channel totals for five requests using 115.8 K tokens in 1 minute 12 seconds"></a>
</p>

After a reset, the summary includes **up to 100 of the channel’s most recent requests**. Orca remembers the reset across restarts. Your history, other channels, Personal Stats, and Leaderboard stay intact.

- **Total time** adds up individual request durations. Parallel requests count separately, so the total can exceed elapsed time.
- **Average speed and cache hit rate** each use requests that report that metric. A 0% hit rate counts. Hover over a speed to see how it was measured or estimated.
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
- **Speed** ranks each account by its best average generation speed and shows the model, tool, and token count. The top three earn an `S` badge.
- **Notes** — When the server allows notes, sign in to write up to 40 visible characters between your profile and the rankings. In Compact mode, click the speech bubble beside your account to open or close the editor. Choose a three-color gradient or add emoji before posting. The server keeps only your latest note. It appears below your card only on the usage and speed boards where you rank. Turning off notes hides them for everyone.
- **Updates** — Once you sign in or enable rankings, the plugin checks the server version. If the server has a newer version, a **NEW** flag appears beside the version number. Hover over it or focus it with Tab to see the latest version and update advice.

<p align="center">
  <a href="./assets/readme/en/leaderboard.png"><img src="./assets/readme/en/leaderboard.webp" width="270" alt="Three flags show the sample account’s daily, weekly, and 30-day ranks above the daily usage board"></a>
</p>

### 3.4 Theme Customization

Click the palette at the top right to open **Theme** and preview changes as you make them. The example pairs a starry background with navy cards at 64% opacity.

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
      <sub><b>Custom background &amp; translucent cards</b></sub>
    </td>
  </tr>
</table>

## 4. Supported Harnesses

<p align="center">
  <img src="./assets/readme/harnesses/supported-harnesses.svg" width="100%" alt="Supported Harnesses · Claude Code, Claude Desktop, Codex CLI, Gemini CLI, Grok Build, OpenCode, OpenClaw, Hermes Agent, Pi Agent, MiniMax Code, Kimi Code, Oh My Pi, Antigravity CLI, GitHub Copilot CLI, WorkBuddy, DeepSeek Harness">
</p>

## 5. How it works

- The desktop plugin scans local usage every second. By default, it stores the main database at `sync/tpslugin.db` under `~/.local/share/orca-tps-tests/otter/live/`. The same directory holds `panel-cache.sqlite`, the device ID and sync files. An explicit `ORCA_TPS_TOKENS_ROOT` still takes precedence.
- Once per startup, the plugin checks `~/.orca/tpsplugin/` and the earlier panel cache. It imports history, compacts the primary and fills missing records if both databases exist. It removes an old database only after opening the new one and verifying integrity and data. If a file is busy, corrupt or inconsistent, the original remains until a future startup can verify it. Allow temporary disk space for conversion.
- To return to 1.6.9–1.6.11, close Orca and run `node src/restore-legacy-database.mjs` from the current plugin directory. After it succeeds, set `ORCA_TPS_TOKENS_ROOT` to the absolute path of the data directory above before starting the older build. Requests collected since the upgrade are retained.
- Before writing, the plugin checks that the local database is still at that path. If the file is missing, it creates a new database and rescans the available usage records without restarting Orca.
- **SSH data sync** in Personal Stats is off by default. While off, the plugin makes no SSH connections and can still merge complete local replicas in `sync/replicas/`. When enabled, the first connection to each host runs the migration check. Reconnecting or toggling sync during the same plugin session does not repeat cleanup. The collector verifies files independently and checks a primary from another device in read-only mode, preserving its identity.
- SSH collection requires passwordless keys and OpenSSH with `BatchMode=yes` and `StrictHostKeyChecking=yes`. The temporary Node.js collector removes its module files after loading them and exits when Orca closes. Every three seconds, two-way sync uses file sizes, modification times and latest timestamps in `sync/sync-state.json` and `sync/sync-peers.json` to skip unchanged databases. It fetches missing devices or time ranges and deduplicates requests by ID.
- Each remote replica uses `sync/replicas/<primaryId>.db` so different sources cannot overwrite each other. Sync supports compressed batches, incremental updates, resumable transfers, interrupted rebuilds and optional `replicaHosts` filtering. Turning it off immediately closes all SSH collectors.
- A computer running an older version may recreate a replica in the old directory. The plugin keeps that replica while the new copy is incomplete or behind. Once the sender upgrades and sync catches up, the next startup can verify and remove the old copy.
- The optional leaderboard uses `https://itps8.com` by default. You can view rankings without signing in. Signing in enables usage uploads. When signed out with rankings off, the plugin skips both ranking downloads and version checks. Remote SSH hosts never contact the leaderboard or receive your sign-in token. See the [server guide](./server/README.md).
- Signed-in devices send request timestamps, token counts, generation speeds, model and tool names, the reporting time zone, and a device ID. Prompts, code, file paths, and raw transcripts stay off the leaderboard. The server calculates rankings in memory, keeps GitHub account IDs, usernames, sign-in sessions, and ban states in `leaderboard.bin`, and stores optional leaderboard notes and their global toggle in `notes.json` beside it (leaving local databases note-free).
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

[MIT License](./LICENSE) · [Third-party notices](./THIRD_PARTY_NOTICES.md)
