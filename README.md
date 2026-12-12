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
> - **Managerless & opt-in SSH collection**: No standalone background daemon. By default the plugin only reads local usage with zero SSH connections; once you turn on SSH data sync, it uses a temporary SSH process for connected hosts and exits cleanly with Orca without leaving remote scripts behind.
> - **In-memory rankings**: The leaderboard server has no usage database and keeps usage and speed rankings purely in memory; only GitHub account IDs, usernames, sign-in sessions, and ban states are stored in a server state file (`leaderboard.bin`) when you sign in.
> - **Roadmap**: Maintenance fixes only from here on — no new features until **1,000 stars**.
>
> Hope this plugin brings a bit of joy to your coding journey.

## 1. Project description

TPS Plugin shows AI request token usage and generation speed in the Orca sidebar. Inspect the current session, track personal usage with interactive charts and a 365-day star map, customize the panel theme, or join the live leaderboard with a GitHub account.

The plugin supports local and remote workspaces, offers 17 interface languages, and remembers your selection.

## 2. Interface overview

Open **TPS Plugin** in Orca’s right sidebar to switch between **Current Data**, **Personal Stats**, and **Leaderboard**.

<table>
  <tr>
    <td width="33%" align="center">
      <img src="./assets/readme/en/current-data.gif" width="100%" alt="Current Data animated preview showing new card stardust burst and real-time metrics"><br>
      <sub><b>Current Data</b></sub>
    </td>
    <td width="33%" align="center">
      <img src="./assets/readme/en/personal-stats.gif" width="100%" alt="Personal Stats animated preview showing count-up totals, delta highlights, and twinkling star map"><br>
      <sub><b>Personal Stats</b></sub>
    </td>
    <td width="33%" align="center">
      <img src="./assets/readme/en/leaderboard.gif" width="100%" alt="Leaderboard animated preview showing royal tier ECG heartbeats, 7-day curves, and 30-day equalizer"><br>
      <sub><b>Leaderboard</b></sub>
    </td>
  </tr>
</table>

*The previews use sample data.*

## 3. Features

### 3.1 Current Data

- Follow the active Orca channel and view up to 100 recent requests with Harness icons, proxy/subagent badges, and live update timestamps.
- See the model, output in Tokens, generation speed in tokens per second, request duration, time to first token (TTFT) when available, and cache hit rate.
- New incoming requests trigger an aurora border sweep and rainbow stardust burst, while visible Harness icons perform periodic idle animations.
- Open or star the GitHub repository right from the header; log-estimated generation speeds are marked with `≈`.

<p align="center">
  <img src="./assets/readme/en/current-data.jpg" width="270" alt="English Current Data tab showing request cards for Codex, Claude, Hermes, OpenCode, and Pi">
</p>

### 3.2 Personal Stats

- Switch between **By Day** and **By Hour** modes with the top icon capsule, and review usage across **1 day**, **7 days**, **30 days**, and **365 days**.
- View total usage (including cache reads and writes), request count, and today’s max single-request speed; incoming usage animates with count-up numbers, row flashes, and `+Δ` badges.
- Inspect **Model data** with a segmented share bar at the top and toggle between sorting by **Usage** or **Speed**, showing each model’s Harness icon, tokens, request count, and average speed.
- Explore the 365-day **Activity star map** with a drop-in entrance animation and twinkling stars. Combines local and SSH usage automatically once SSH data sync is enabled.
- Toggle **SSH data sync** in the top-right corner (off by default) to opt in to SSH token collection and compressed replica sync for connected SSH hosts (**passwordless key-based SSH only**; interactive password prompts are not supported); when off, zero SSH connections are made.

<p align="center">
  <img src="./assets/readme/en/personal-stats.jpg" width="270" alt="English Personal Stats tab showing totals, model share bar, average speed, and activity star map">
</p>

### 3.3 Leaderboard

- View your signed-in account, sync status, and **1 day / 7 days / 30 days** rankings in one summary card with 7 royal tier badges (Challenger, Grandmaster, Master, Diamond, Emerald, Platinum, Gold).
- **1 day** calculates live activity BPM from uploads in the last 5 minutes, pairing animated royal characters (rocket, sports car, sprinting, panting, flatline) with tier-colored live ECG heartbeat waves.
- **7 days** draws tier-colored glowing curves with a light sweep and pulsing tip; **30 days** displays a tier-colored animated dot-matrix equalizer.
- **Speed** compares each account’s best average generation speed, marks the top three with `S` tier badges, and shows the model, Harness icon, and token count.
- Sign in securely via GitHub with a browser confirmation code and combine up to 8 active devices per account; the sidebar shows an update notice when the leaderboard server is running a newer release than the plugin.

<p align="center">
  <img src="./assets/readme/en/leaderboard.jpg" width="270" alt="English Leaderboard tab showing royal tier badges, character poses, and live ECG heartbeat waves">
</p>

### 3.4 Theme Customization

Click the palette button in the top-right header to open the live **Theme** panel without dimming the background:

- **Background image**: Upload SVG, JPG, PNG, WebP, or GIF images (up to 2 MB) and adjust them in a full-panel editor (drag to pan, scroll or click to zoom, and reset position).
- **Font & icon colors**: Customize unselected text, selected accent, and icon colors independently, with one-click reset.
- **Card style**: Pick a custom card color and adjust opacity from `0%` to `100%` to achieve a frosted-glass backdrop over custom backgrounds.
- **Star map twinkle**: Fine-tune the percentage of twinkling stars (`0%`–`100%`) and twinkle speed (`0×`–`2.0×`).
- **Icon motion**: Adjust the random trigger interval (`0s`–`10s`) for Harness icon animations on the Current Data tab.

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./assets/readme/en/theme-settings.jpg" width="270" alt="English Theme settings dialog showing background image, font color, icon color, card style, star map twinkle, and icon motion controls"><br>
      <sub><b>Theme settings panel</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="./assets/readme/en/theme-preview.jpg" width="270" alt="English Current Data panel styled with a custom aurora background image, translucent frosted cards, and custom accent colors"><br>
      <sub><b>Custom background &amp; translucent cards</b></sub>
    </td>
  </tr>
</table>

## 4. Supported Harnesses

<p align="center">
  <img src="./assets/readme/harnesses/supported-harnesses.svg" width="100%" alt="Supported Harnesses · Claude Code, Claude Desktop, Codex CLI, Gemini CLI, Grok Build, OpenCode, OpenClaw, Hermes Agent, Pi Agent, MiniMax Code, Kimi Code, Oh My Pi, Antigravity CLI, GitHub Copilot CLI, WorkBuddy, DeepSeek Harness">
</p>

## 5. How it works

- The desktop plugin scans local usage every second into `~/.orca/tpsplugin/sync/tpslugin.db` and stores panel cache in `~/.orca/tpsplugin/panel-cache.sqlite` (outside Orca’s private userData directory).
- The first launch compacts the local database and checks each copied record before committing. Keep free disk space for the conversion. To switch back to a build that uses the old tables, close Orca and run `node src/restore-legacy-database.mjs` from this plugin directory **before** installing the older build. This keeps requests collected since the upgrade.
- Before writing, the plugin checks that the local database is still at that path. If the file is missing, it creates a new database and rescans the available usage records without restarting Orca.
- The **SSH data sync** toggle in Personal Stats is off by default. When off, the plugin makes zero SSH connections (it still merges any completed replica files already present locally under `~/.orca/tpsplugin/sync/replicas/`). Turning it on enables SSH collection via a temporary Node.js SSH process (using OpenSSH non-interactive `BatchMode=yes` and `StrictHostKeyChecking=yes` — **passwordless key-based SSH only**, no interactive password prompts; temporary modules are deleted immediately on load and the process exits automatically when Orca closes) and runs bidirectional multi-device database sync every three seconds: each host tracks database file sizes, modification times, and latest timestamps in `~/.orca/tpsplugin/sync/sync-state.json` and `~/.orca/tpsplugin/sync/sync-peers.json`, skips unchanged hosts without opening SQLite, pulls only missing devices or time ranges deduplicated by request ID before scanning new logs, and pushes compressed incremental replicas to `~/.orca/tpsplugin/sync/replicas/<primaryId>.db` on connected SSH hosts (isolated from each host’s own primary database, supporting resumable creation, incremental deltas, interrupted-rebuild protection, and optional `replicaHosts` filtering). Turning it off immediately closes all SSH collectors.
- Upgrading from the legacy Tokens Manager (1.6.5–1.6.8.1) automatically imports local database history on first run (and remote history when SSH data sync is turned on) and cleans up legacy manager program files without modifying old `database` directories.
- **Privacy & network notes**: The optional default leaderboard server is `https://itps8.com` ([Server guide](./server/README.md)). The plugin makes zero requests to `https://itps8.com` until you sign in or open the Leaderboard tab, and remote SSH hosts never contact the leaderboard or receive your sign-in token. Signed-in devices upload only per-request timestamp, token counts, generation speed, model name, harness name, statistics time zone, and an installation device ID—never prompts, code, file paths, or raw transcripts. The server computes usage and speed rankings purely in memory and stores only GitHub account IDs, usernames, sign-in sessions, and ban states in `leaderboard.bin`.
- **Cleanup commands**: Run **Remove Local TPS Data** to delete local `~/.orca/tpsplugin` data, plugin storage, and saved leaderboard tokens, or **Remove TPS Data from SSH Hosts** to disable SSH sync and remove `~/.orca/tpsplugin` from connected SSH hosts.

## 6. Installation

> [!IMPORTANT]
> **Upgrading**
>
> - **From 1.6.4 or earlier**: Version 1.6.5 and later changed the plugin structure and moved the leaderboard to a new server. Uninstall the old TPS Plugin in Orca before installing **1.6.12**.
> - **From 1.6.5–1.6.8.1**: The plugin ID remains unified as `tps-plugin`, so you can upgrade in place; legacy manager history is imported automatically and legacy manager files are cleaned up while keeping old database directories intact.

- **Requirements.** Use Orca 1.4.260 or later on Windows or Linux. For SSH workspace usage, the remote host needs Node.js 22.15 or later with SQLite and zstd support, and **passwordless key-based SSH only** (configure key authentication via `~/.ssh/config` or default SSH keys with trusted host keys in `known_hosts`; interactive password sign-in is not supported).
- **Install from the plugin directory.** In Orca, open **Settings → Plugins**, search for **TPS** by **jecyxyf**, then install it and review the permissions. [View the plugin listing](https://api.onorca.dev/plugins/jecyxyf/orca-tps-plugin)
- **Install 1.6.12 from GitHub Release.** Download and extract the [1.6.12 source ZIP](https://github.com/jecyxyf/Orca-TPS-Plugin/archive/refs/tags/v1.6.12.zip) (or check out the `v1.6.12` tag). In Orca, open **Settings → Plugins → Development folders…**, add the folder containing `orca-plugin.json`, and enable the plugin.
- **Open the plugin & SSH data sync.** Select **TPS Plugin** in Orca’s right sidebar. SSH data sync is off by default (zero SSH connections) and can be turned on from **Personal Stats** to collect and sync SSH hosts configured for passwordless key-based SSH; to limit replica sync to selected hosts, list their names or SSH IDs (comma-separated) in **Token database replica hosts**.

[MIT License](./LICENSE) · [Third-party notices](./THIRD_PARTY_NOTICES.md)
