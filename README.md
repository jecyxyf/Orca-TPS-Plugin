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
      <img src="./assets/readme/en/current-data.gif" width="100%" alt="Resetting channel stats and counting new requests from zero"><br>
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

- **Last 100** shows total tokens (including cache reads and writes), request count, total time, average speed, and average cache hit rate for the active channel. Hover for details and exact token counts.
- Total time adds up individual request durations. Each average uses requests that report that metric, including 0% cache hits.
- Select **Reset** at the top right before starting a task. All five values return to zero and earlier cards disappear. The panel remembers the reset across restarts and counts up to 100 recent requests since then. Other channels, Personal Stats, and the Leaderboard stay unchanged.
- Request cards show Harness icons, proxy/subagent badges, and live update timestamps.
- Each card shows the model, output tokens, generation speed (tokens/s), duration, and time to first token when available. The bullseye marks the cache hit rate for each request and the average in the summary.
- New incoming requests trigger an aurora border sweep and rainbow stardust burst, while visible Harness icons perform periodic idle animations.
- Open or star the GitHub repository from the header. Hover over a speed to check how it was measured or estimated.

<p align="center">
  <img src="./assets/readme/en/current-data.jpg" width="270" alt="Current Data showing the Last 100 summary, Reset button, and request cards">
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

- After signing in, check your account and sync status, then compare your rank, token usage, and tier over **1 day, 7 days, and 30 days**. Each flag shows your rank in the same colors as your tier badge.
- The seven tiers, from highest to lowest, are Challenger, Grandmaster, Master, Diamond, Emerald, Platinum, and Gold.
- **1 day** calculates live activity BPM from uploads in the last 5 minutes, pairing animated royal characters (rocket, sports car, sprinting, panting, flatline) with tier-colored live ECG heartbeat waves.
- **7 days** draws tier-colored glowing curves with a light sweep and pulsing tip; **30 days** displays a tier-colored animated dot-matrix equalizer.
- **Speed** compares each account’s best average generation speed, marks the top three with `S` tier badges, and shows the model, Harness icon, and token count.
- Sign in securely via GitHub with a browser confirmation code and combine up to 8 active devices per account.
- Once you sign in or enable the leaderboard, the plugin checks the server version. An animated **NEW** ribbon appears beside the sidebar version when a newer release is available. Hover over the ribbon or focus it with Tab to see the latest version number and an update recommendation.

<p align="center">
  <img src="./assets/readme/en/leaderboard.jpg" width="270" alt="Three flags show personal ranks above the usage leaderboard and live ECG waves">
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

- The desktop plugin scans local usage every second. By default, it stores the main database at `sync/tpslugin.db` under `~/.local/share/orca-tps-tests/otter/live/`. The same directory holds `panel-cache.sqlite`, the device ID and sync files. An explicit `ORCA_TPS_TOKENS_ROOT` still takes precedence.
- Once per startup, the plugin checks `~/.orca/tpsplugin/` and the earlier panel cache. It imports history, compacts the primary and fills missing records if both databases exist. It removes an old database only after opening the new one and verifying integrity and data. If a file is busy, corrupt or inconsistent, the original remains until a future startup can verify it. Allow temporary disk space for conversion.
- To return to 1.6.9–1.6.11, close Orca and run `node src/restore-legacy-database.mjs` from the current plugin directory. After it succeeds, set `ORCA_TPS_TOKENS_ROOT` to the absolute path of the data directory above before starting the older build. Requests collected since the upgrade are retained.
- Before writing, the plugin checks that the local database is still at that path. If the file is missing, it creates a new database and rescans the available usage records without restarting Orca.
- **SSH data sync** in Personal Stats is off by default. While off, the plugin makes no SSH connections and can still merge complete local replicas in `sync/replicas/`. When enabled, the first connection to each host runs the migration check. Reconnecting or toggling sync during the same plugin session does not repeat cleanup. The collector verifies files independently and checks a primary from another device in read-only mode, preserving its identity.
- SSH collection requires passwordless keys and OpenSSH with `BatchMode=yes` and `StrictHostKeyChecking=yes`. The temporary Node.js collector removes its module files after loading them and exits when Orca closes. Every three seconds, two-way sync uses file sizes, modification times and latest timestamps in `sync/sync-state.json` and `sync/sync-peers.json` to skip unchanged databases. It fetches missing devices or time ranges and deduplicates requests by ID.
- Each remote replica uses `sync/replicas/<primaryId>.db` so different sources cannot overwrite each other. Sync supports compressed batches, incremental updates, resumable transfers, interrupted rebuilds and optional `replicaHosts` filtering. Turning it off immediately closes all SSH collectors.
- A computer running an older version may recreate a replica in the old directory. The plugin keeps that replica while the new copy is incomplete or behind. Once the sender upgrades and sync catches up, the next startup can verify and remove the old copy.
- **Privacy & network notes**: The optional default leaderboard server is `https://itps8.com` ([Server guide](./server/README.md)). The plugin makes zero requests to `https://itps8.com` until you sign in or open the Leaderboard tab, and remote SSH hosts never contact the leaderboard or receive your sign-in token. Signed-in devices upload only per-request timestamp, token counts, generation speed, model name, harness name, statistics time zone, and an installation device ID—never prompts, code, file paths, or raw transcripts. The server computes usage and speed rankings purely in memory and stores only GitHub account IDs, usernames, sign-in sessions, and ban states in `leaderboard.bin`.
- For manual cleanup, **Remove Local TPS Data** deletes the current local data directory, plugin storage and saved leaderboard tokens. **Remove TPS Data from SSH Hosts** turns off SSH sync and clears the default data directory on connected hosts.

## 6. Installation

> [!IMPORTANT]
> **Upgrading**
>
> - **From 1.6.4 or earlier**: Version 1.6.5 and later changed the plugin structure and moved the leaderboard to a new server. Uninstall the old TPS Plugin in Orca before installing **1.6.12**.
> - **From 1.6.5–1.6.8.1** you can upgrade in place. The ID stays `tps-plugin`. Startup imports legacy manager history, checks the data and cleans up verified old databases and legacy manager files.

- **Requirements.** Use Orca 1.4.260 or later on Windows or Linux. For SSH workspace usage, the remote host needs Node.js 22.15 or later with SQLite and zstd support, and **passwordless key-based SSH only** (configure key authentication via `~/.ssh/config` or default SSH keys with trusted host keys in `known_hosts`; interactive password sign-in is not supported).
- **Install from the plugin directory.** In Orca, open **Settings → Plugins**, search for **TPS** by **jecyxyf**, then install it and review the permissions. [View the plugin listing](https://api.onorca.dev/plugins/jecyxyf/orca-tps-plugin)
- **Install 1.6.12 from GitHub Release.** Download and extract the [1.6.12 source ZIP](https://github.com/jecyxyf/Orca-TPS-Plugin/archive/refs/tags/v1.6.12.zip) (or check out the `v1.6.12` tag). In Orca, open **Settings → Plugins → Development folders…**, add the folder containing `orca-plugin.json`, and enable the plugin.
- **Open the plugin & SSH data sync.** Select **TPS Plugin** in Orca’s right sidebar. SSH data sync is off by default (zero SSH connections) and can be turned on from **Personal Stats** to collect and sync SSH hosts configured for passwordless key-based SSH; to limit replica sync to selected hosts, list their names or SSH IDs (comma-separated) in **Token database replica hosts**.

[MIT License](./LICENSE) · [Third-party notices](./THIRD_PARTY_NOTICES.md)
