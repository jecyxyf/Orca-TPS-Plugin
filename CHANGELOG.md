# Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [1.7.4] - 2026-12-24

### Fixed

- Local and SSH collectors now stream Codex `.jsonl` and `.jsonl.zst` logs, including files larger than 256 MiB. The upgrade checks available logs for missing requests and skips repeated events in resumed or forked sessions.
- Updated usage and speed calculations to follow CC Switch 4.0.25 more closely. TPS counts completed Antigravity planner responses, avoids double counting migrated OpenCode requests and weights average speed by elapsed time when timing data is available.

### Changed

- Initial scans and database migration share time in the background. The plugin prioritizes new requests and can upload usage to the leaderboard while it catches up on older records.

## [1.7.3] - 2026-12-14

### Fixed

- Fixed a startup timeout when upgrading with a large usage history. The panel opens with the data already in the new database while the plugin imports older records in batches. You can keep using Orca without restarting it.
- Reduced pauses during history cleanup by processing expired records in small batches.

### Added

- Usage leaderboard cards show the plugin version used for the last successful upload beside **Last upload**. Times use your local time zone. The version stays blank when an older plugin omits it.

### Changed

- The leaderboard service can announce a new plugin release without restarting or clearing the rankings.

## [1.7.2] - 2026-12-14

### Smaller download

- The store cover and three screenshots keep their original dimensions and take up 45% less space than in v1.7.1. The plugin code is unchanged from that withdrawn release.

### Highlights since v1.7.0

- All three tabs adapt to the sidebar. Choose Comfortable, Standard or Compact, or set a custom zoom from 70% to 120%.
- Adjust the Theme dialog background from 0% to 100% opacity. The default is 50%.
- Collapse the activity star map to see more models in Personal Stats.
- Share a leaderboard note with emoji and a three-color gradient. Only your latest note appears on the boards where you rank.

## [1.7.1] - 2026-12-14 (withdrawn)

### Added

- The first slider in Theme adjusts the dialog background from 0% to 100% opacity. It defaults to 50% and remembers your choice independently of card opacity.
- All three tabs now adapt to the sidebar size. Theme remembers Auto, Comfortable, Standard, Compact, or a custom zoom from 70% to 120%. Collapse the activity star map to see more models, or open the note editor from the speech bubble in Compact mode.
- Added leaderboard **Notes** with a compact inline editor placed between the account card and rankings, featuring collapsible 3-color gradient palette and emoji picker buttons beside Post, a 40 visible character limit, and speech-bubble display beneath ranked cards across usage and speed boards.
- Added server-side atomic persistence in `notes.json` (zero local database/cache storage on clients) and a global admin toggle (`/admin`) to hide or restore notes across all users.

## [1.7.0] - 2026-12-13

### Added

- Track a coding task in **Current Data**. Reset the active channel to count the next requests, up to the most recent 100. The summary shows total tokens, request count, total time, average speed and average cache hit rate. Resetting preserves history, other channels, Personal Stats and the Leaderboard.
- Compare your 1-day, 7-day and 30-day ranks on flags that match each leaderboard tier.
- Added a **NEW** ribbon that shows the latest available plugin version on hover or keyboard focus when the leaderboard reports a newer release.

### Changed

- Moved default TPS storage to `~/.local/share/orca-tps-tests/otter/live/` while keeping the primary name `sync/tpslugin.db`. Startup migrates and verifies existing history, caches, device identity and sync replicas. Old databases are removed only after verification, once per launch locally and once on the first connection to each SSH host. A busy or unverifiable file is kept for a later launch.
- Compacted request storage and retained the existing sync format. See the README for the offline rollback procedure.
- Removed the bottom Orca status bar item (`statusBarItems` and `statusBar.update` calls) and cleaned up unused status-bar locale keys.
- Clarified in the READMEs, plugin manifest, and catalog description that optional SSH collection and sync support passwordless key-based SSH only (`BatchMode=yes`, `StrictHostKeyChecking=yes`).

### Fixed

- Reduced SQLite lock contention during replica sync, skipped redundant writes during idle scans and kept outgoing transfers moving during large syncs.
- Improved leaderboard uploads when individual usage records are invalid and corrected the expiry of rolling rankings.

## [1.6.11] - 2026-12-09

### Added

- Added bidirectional timestamp-based incremental SQLite sync across connected SSH hosts (`sync-state.json` and `sync-peers.json`), skipping unchanged databases and merging only missing days and requests with rollback and offline-peer protection.
- Updated leaderboard pose thresholds and enlarged leaderboard top period stats and tab fonts.

### Changed

- Simplified statistics time-zone switching (`setTimeZone`) to update only the display/reporting time zone instead of rewriting stored rows across every device in SQLite; personal stats and leaderboard packets now project on the fly with per-device caching.

### Fixed

- Fixed a 100% CPU freeze and panel timeout caused by recreating `Intl.DateTimeFormat` instances per record, scanning 30 days of raw request details on every 3-second publish round, and scheduling the next timer before the current round finished.
- Eliminated multi-device sync stutters caused by re-projecting unchanged cross-timezone devices every 3 seconds, running full-table duplicate device scans after every incremental merge, rebuilding discarded per-day manifest maps, and blocking the event loop during large local replica merges; added per-tick sync time budgets so large transfers catch up smoothly across 3-second ticks.

## [1.6.10] - 2026-12-08

### Changed

- Publish release tags from a dedicated slim `release` branch containing only runtime, listing, and license files (71 files, ~1.41 MiB), keeping promotional videos, README animations, tests, server code, docs, and repository metadata on `main` without shipping them in Orca plugin installs or GitHub Releases.

### Fixed

- Stabilized Windows CI staged replica rebuild tests (`tests/plugin-collection.test.mjs`) to avoid transient file-locking timeouts.

## [1.6.9] - 2026-12-08

### Changed

- Replaced the standalone background Tokens Manager daemon with direct plugin-owned collection: local logs and SQLite databases are scanned directly, and SSH collection is opt-in (off by default) via the Personal Stats **SSH data sync** toggle, using a temporary Node.js SSH collector that deletes its temporary modules immediately after loading and exits automatically when Orca closes.
- Replaced private `profile-state.db` workspace/session polling with Orca’s official Host API (`workspace.readContext`, `workspace.list`, `agents.list` with `agent:read`) and workspace/agent events (`workspace.changed`, `workspace.created`, `workspace.removed`, `agent.status.changed`), added paired remote environment workspace lookup (`orca worktree list --environment`) with 3-second non-blocking timeout isolation, and raised the minimum Orca version to `1.4.260`.
- Unified local and remote usage storage in `~/.orca/tpsplugin/sync/tpslugin.db`, moved panel cache out of Orca’s private userData directory to `~/.orca/tpsplugin/panel-cache.sqlite`, preserved automatic migration from legacy Tokens Manager databases, and kept the plugin ID unified as `tps-plugin` for in-place upgrades from 1.6.5–1.6.8.1.
- Hardened the leaderboard service at `https://itps8.com` with browser confirmation-code sign-in (preserving 1.6.8 client compatibility), IPv6 `/64` rate limiting, per-account burst, minute, and round-byte caps, `Retry-After` backoff, session limits, stricter packet-size and TPS validation, an 8-device per-account merge cap, and zero requests before the user signs in or opens Leaderboard.
- Expanded `.gitattributes` `export-ignore` rules to keep GitHub Release source archives compact, removed the obsolete `VALIDATION.json`, and updated README privacy disclosures.

### Added

- Added opt-in **SSH data sync** in **Personal Stats** (off by default) and the `replicaHosts` setting to enable SSH token collection and sync zstd-compressed SQLite batches every 3 seconds to isolated remote replica paths (`~/.orca/tpsplugin/sync/replicas/<primaryId>.db`), supporting resumable initial creation, incremental deltas, and atomic staged rebuilds.
- Added **Remove Local TPS Data** (deleting local `~/.orca/tpsplugin`, plugin storage, and saved leaderboard tokens) and **Remove TPS Data from SSH Hosts** (disabling SSH sync before removing `~/.orca/tpsplugin` on connected SSH hosts) commands.
- Added automatic local primary database recovery when the SQLite file is removed at runtime, bucket re-projection on statistics time-zone changes, and per-endpoint leaderboard credential isolation.

### Fixed

- Fixed Antigravity model parsing to read `Model Selection` strictly from `USER_INPUT` setting changes, decode proto3-omitted `generationIndex` `0` on first-step responses, resolve real models on `CHECKPOINT` steps without borrowing adjacent latency, and automatically rescan affected transcripts.
- Hardened session parsers with file-size bounds, stale partial-tail handling, pre-fork Codex guards, Hermes budget selection, and Pi ID collision fixes, and fixed panel avatar observer cleanup and startup ranking preference handling.

## [1.6.8.1] - 2026-11-30

### Fixed

- Automatically replaces outdated Tokens Managers on this machine and connected SSH hosts while preserving usage history and device IDs.
- Checks connected SSH hosts for manager updates even when no project is open. These checks do not start collecting statistics.

### Added

- Shows a sidebar notice when the leaderboard service or a Tokens Manager is newer than the plugin.

## [1.6.8] - 2026-11-28

### Changed

- Reduced background Tokens Manager and plugin worker memory usage by streaming session logs through a shared byte-level reader, enabling `--optimize-for-size`, and removing the redundant parser module and worker thread from the plugin process.
- Served **Current Data** directly from the Tokens Manager database instead of re-reading raw session logs on each refresh.
- Removed unused local usage copies, discarded scan summaries, and legacy custom-root controller options; existing installations automatically clean up the obsolete local usage copy on upgrade.
- Simplified panel scripts and CSS rules and moved Harness icons into a standalone `src/harness-icons.svg` asset.
- Dropped the bundled zstd fallback in favor of Node.js built-in zstd decompression; remote SSH hosts now require Node.js 22.15 or later with SQLite support.

## [1.6.7] - 2026-11-27

### Added

- Added a live **Theme** customization dialog with custom background image upload and pan/zoom editor, independent font and icon colors, translucent frosted-glass card color and opacity, star map twinkle controls, and randomized Harness icon motion intervals.
- Added Korean (`ko`) and Traditional Chinese (`zh-TW`) interface languages with country flags, bringing total supported locales to 17.
- Added aurora border sweep and rainbow stardust burst animations on incoming request cards, randomized idle Harness icon animations, spinning refresh indicators, and header links to star the GitHub repository.
- Added count-up animations, row flash highlights, and `+Δ` delta badges on Personal Stats updates, plus drop-in entrance, twinkling, and hover ripple animations on the 365-day **Activity star map**.
- Added 7 League-style royal tier badges, animated royal character poses (rocket, sports car, running, panting, flatline), and tier-colored live ECG heartbeat waves on the 1-day Leaderboard, plus animated 7-day curves and 30-day dot-matrix equalizers.

### Changed

- Redesigned **Current Data** cards with larger 36px Harness icons, compact metric rows, and unified card styling across all panels.
- Compacted **Personal Stats** into a By Day / By Hour icon capsule, `1 day / 7 days / 30 days / 365 days` tabs, iconized summary metrics, and a unified **Model data** card with a segmented share bar and Usage / Speed sort toggle.
- Combined the Leaderboard account header and `1 / 7 / 30 day` rank summary into one card, aligned Speed board rows, and capped heartbeat BPM at 200 across the five pose tiers (`0`, `1–50`, `51–100`, `101–150`, `151–200`).
- Refreshed both READMEs with single-row animated GIF previews, Theme Customization documentation, and `.gitattributes` `export-ignore` to keep release archives compact.

### Fixed

- Preserved active device 5-minute heartbeat samples on the leaderboard server when another idle device of the same account uploads, deduplicating relayed sample IDs.
- Backfilled Codex record IDs when `session_meta` arrives in a later chunk, removed the old-generation heap cap on the background Tokens Manager process, and unobserved removed ranking rows in the panel.

## [1.6.6] - 2026-11-25

### Changed

- Reduced the unpacked plugin to about 1.85 MiB by removing old previews, using one compact JPEG per README image, and shrinking the plugin icons.
- Kept the store cover and screenshots at Orca’s required dimensions.

## [1.6.5] - 2026-11-25

**Upgrading from 1.6.4:** Uninstall the old TPS Plugin in Orca, then install 1.6.5. This release changes how the plugin collects usage and connects to the leaderboard.

### Added

- Track token usage and generation speed across 16 harnesses. The plugin offers 15 interface languages and remembers the last selection.
- Review daily, hourly, and annual usage in Personal Stats. Compare models by token usage and average generation speed, and explore the yearly heatmap.
- Browse separate usage and speed leaderboards in calendar and completed-hour modes. The daily usage board shows a live usage chart, and longer periods show daily trends.

### Changed

- Tokens Managers collect usage on each device and sync it over SSH. Personal Stats and leaderboard uploads use the same device totals and count each device once.
- The leaderboard runs on the new server. Rankings, usage totals, and speed samples stay in memory, while GitHub account and sign-in state is stored separately.
- Simplified the leaderboard controls and sign-in notices. The sidebar now shows the plugin version, and both READMEs and Orca gallery images have been refreshed.
- Simplified usage and leaderboard processing and removed an unused Windows executable from the plugin package.
- Unified Tokens Manager messages and heartbeats with support for older managers, and simplified notification translation, SQLite access, and leaderboard routing.

### Fixed

- Keep daily uploads moving when a conversation log is still being written, and retry leaderboard avatars after a failed load.
- Keep the sidebar and status bar in sync with active conversation changes in Orca 1.4.255 and later.
- Restore 7-day and 30-day leaderboard charts from the local cache and clear expired sessions when an HTTP 401 response has no JSON body.
- Use one timeout for leaderboard avatar lookups and downloads, and let MiniMax Code and OpenClaw database reads wait briefly for SQLite locks.

## [1.6.4] - 2026-11-19

### Fixed

- Restored live token statistics for remote workspaces in the Linux AppImage by using the bundled Orca CLI.

## [1.6.3] - 2026-11-19

### Fixed

- Personal statistics now store session totals in compressed groups to avoid exhausting Orca's storage keys. Migration can resume after a restart, and refreshes save only changed groups.

### Changed

- Corrected the name to TPS Plugin and updated the icon, README previews, and Orca directory screenshots.
- Simplified installation to using the Orca plugin directory or loading a cloned folder in Orca.

## [1.3.0] - 2026-11-07

### Changed
- **Per-Request Calculation Engine (CC Switch Parity)**: Replaced whole-turn wall-clock timing with per-API-request timing across Claude Code, Codex, OpenCode (v1 & v2), and Pi so local tool execution, shell commands, and permission approval pauses are excluded from request duration.
- **Claude Code Importer**: Merged multi-block streaming records by `message.id`, traversed `parentUuid` across `attachment` nodes to resolve accurate request start timestamps, inferred time-to-first-token (`firstTokenMs`) from `thinkingDurationMs`, and included `isSidechain` plus `<SESSION_ID>/subagents/*.jsonl` and `<SESSION_ID>/subagents/workflows/*/*.jsonl` subagent logs.
- **Codex Importer**: Implemented `RequestTimer` state machine with `token_usage_record` / model-output end boundaries, `item_completed` (`Reasoning` / `AgentMessage`) `started_at_ms` TTFT extraction, `limit_id` snapshot signature deduplication, and `normalizeCodexModel` cleanup.
- **OpenCode v1 & v2 Importer**: Counted `tokens.output + tokens.reasoning` together, prioritized `time.streamed - time.created` over `time.completed` to exclude tool execution duration, and added v2 `compaction` row support.
- **Pi Importer**: Extracted explicit `duration` or `entry.timestamp - message.timestamp` per assistant request and unpacked official `subagent` `toolResult` usage without skewing latency.
- **Strict Noise Thresholds & Formatting**: Aligned speed gates with CC Switch (`>= 200` output tokens and `>= 1000ms` duration for session-log estimated speed `≈`; `>= 100` output tokens and `>= 100ms` post-TTFT generation window for exact proxy speed), integer rounding for `TPS >= 1`, and `100%` display at `>= 99.95%` cache hit rate.

### Added
- **Read-Only CC Switch Local Proxy Integration**: Automatically upgrades matching session records (`request_id` or `±600s` semantic match) to exact post-TTFT generation speed when `~/.cc-switch/cc-switch.db` contains `2xx` `proxy` logs.
- **Panel UI Enhancements**: Added TTFT indicator (`· 首字 ≈1.8s` / `· 首字 1.2s`), `子代理` and `代理` badges, `≈` estimated duration markers, and detailed threshold reason tooltips.
- **Marketplace Metadata & CI**: Added plugin icon, 16:10 cover banner, dark/light workspace screenshots, `orca-catalog.json`, bilingual documentation, and cross-platform GitHub Actions CI.

## [1.2.0] - 2026-11-06

### Added
- Custom HTML sidebar panel (`src/panel.html`) with automatic light/dark Orca theme adaptation and compact responsive cards.
- Automatic active terminal pane tracking via read-only `profile-state.db` (`workspaceSession`) with terminal-reuse quarantine protection.
- Bottom status bar integration (`statusBar.update`) and cross-platform Linux / Windows installer scripts.
