# TPS Plugin

**[English](./README.md)** · **简体中文** · **[Orca 插件目录](https://api.onorca.dev/plugins/jecyxyf/orca-tps-plugin)**

[![Orca 1.4.260+](https://img.shields.io/badge/Orca-%3E%3D1.4.260-blue.svg)](https://github.com/stablyai/orca)
[![CI](https://github.com/jecyxyf/Orca-TPS-Plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/jecyxyf/Orca-TPS-Plugin/actions/workflows/ci.yml)
[![MIT 许可](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![GitHub Star 数](https://img.shields.io/github/stars/jecyxyf/Orca-TPS-Plugin?style=social)](https://github.com/jecyxyf/Orca-TPS-Plugin)

## 1. 项目描述

TPS Plugin 在 Orca 右侧栏显示每次 AI 请求的 Token 用量和生成速度。想知道一次开发用了多少 Token？开始前重置当前频道的统计，完成后查看总用量。

在「个人统计」里比较模型用量和均速，查看 365 天活跃星图。用 GitHub 登录天梯榜后，还可以在自己的排名卡片下留言。插件支持本机和远程工作区，提供 17 种界面语言。

## 2. 界面预览

在 Orca 右侧栏打开 **TPS Plugin**，通过顶部标签切换页面。三个页面会随侧栏宽高自动调整。下面用示例数据演示紧凑布局。

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <a href="./assets/readme/zh-CN/current-data.gif"><img src="./assets/readme/zh-CN/current-data.gif" width="100%" alt="重置当前频道后，5 次新请求的总用量从零累加到 115.8 K"></a><br>
      <sub><b>当前数据</b></sub>
    </td>
    <td width="33%" align="center" valign="top">
      <a href="./assets/readme/zh-CN/personal-stats.gif"><img src="./assets/readme/zh-CN/personal-stats.gif" width="100%" alt="切换模型用量和均速排序，收起活跃星图查看更多模型，再展开星图"></a><br>
      <sub><b>个人统计</b></sub>
    </td>
    <td width="33%" align="center" valign="top">
      <a href="./assets/readme/zh-CN/leaderboard.gif"><img src="./assets/readme/zh-CN/leaderboard.gif" width="100%" alt="打开留言框，添加火箭表情，选择三色渐变并发布到自己的排名卡片下方"></a><br>
      <sub><b>天梯榜</b></sub>
    </td>
  </tr>
</table>

*点击动图可放大查看，点击下方截图可打开高清原图。*

## 3. 功能描述

### 3.1 当前数据

**统计一次开发的 Token 用量**

1. 开始前，点击「近100次统计」右侧的 **重置**。五项统计归零，旧卡片隐藏。
2. 在同一频道完成任务后，查看左上角的总用量。悬停可查看精确值。

下图中，5 次请求共用了约 **115.8 K** Token，包含输入、输出和缓存读写。紧凑布局下，汇总和请求卡片左右对齐，方便逐条对照。

<p align="center">
  <a href="./assets/readme/zh-CN/current-data.png"><img src="./assets/readme/zh-CN/current-data.webp" width="270" alt="当前数据，右上角是重置按钮，5 次请求共用 115.8 K Token，总耗时 1 分 12 秒"></a>
</p>

**仅统计重置后当前频道最近 100 次请求。** 重启 Orca 后仍保留重置位置。重置不删除历史数据，也不影响其他频道、个人统计或天梯榜。

- **总耗时**是各次请求耗时之和。并行请求的耗时会分别计入，因此可能超过实际开发时间。
- **均速**用符合条件的请求的输出 Token 总数除以对应的总秒数。代理记录扣除首个 Token 的等待时间，会话日志用请求耗时估算。旧数据缺少耗时明细时沿用原均值。**平均缓存命中率**包含已报告的 0%。
- **请求卡片**显示工具图标、模型、时间、输出量、速度、耗时和缓存命中率。有记录时还会显示首字延迟、代理或子代理标识。新请求到达时，卡片边框和星尘会亮起。
- 点击标题或星标可打开 GitHub 仓库。

### 3.2 个人统计

- 用日历或时钟图标切换**按天**或**按小时**统计，查看 1、7、30 或 365 天的用量和请求数。今天和近 24 小时的视图还会显示单次最高速度。
- **模型数据**上方的彩色条显示各模型的用量占比。点击方块按用量排序，点击闪电按均速排序。新增用量会在对应行高亮显示。
- **活跃星图**中每颗星代表一天，悬停可查看当天的日期、用量和请求数。点击标题可收起或展开星图，收起后能看到更多模型。
- 打开右上角的 **SSH数据采集同步**，即可采集已连接主机的用量并同步数据库副本。此开关默认关闭，仅支持 SSH 免密密钥连接。

<p align="center">
  <a href="./assets/readme/zh-CN/personal-stats.png"><img src="./assets/readme/zh-CN/personal-stats.webp" width="270" alt="个人统计，右上角已开启 SSH 同步，下方是模型用量占比和 365 天活跃星图"></a>
</p>

### 3.3 天梯榜

打开「天梯排名」可查看榜单。用 GitHub 登录并在浏览器确认后，可查看个人排名和上次上传时间。每个账号最多合并 8 台活跃设备。

- **个人排名**从左到右显示 1 天、7 天和 30 天的名次、用量及段位。图中账号在这三个时段分别排第 2、3、1 名，旗帜颜色与段位徽章一致。
- **段位**从高到低依次为最强王者、傲世宗师、超凡大师、璀璨钻石、华贵翡翠、流光铂金和荣耀黄金。
- **1 天榜**根据近 5 分钟的上传活跃度显示动态角色和心电图。**7 天榜**用曲线展示每日用量，**30 天榜**用点阵展示变化。
- **最近上传**按你电脑的本地时区显示。用量卡片右侧显示该用户上次成功上传时使用的插件版本。图中第二名使用 `v1.7.4`，第一名未上报版本，所以右侧留空。
- **速度榜**按各账号的最佳平均生成速度排名，显示模型、工具和对应 Token 数。前三名带 `S` 标识。
- 登录或开启排名后，插件会检查是否有新版可安装。发现新版时，标题栏版本号旁会出现 **NEW** 小旗。悬停或按 Tab 键选中即可查看最新版本号和更新建议。

**在排名卡片下留言**

1. 服务端开启留言后，登录即可在账号下方输入留言。紧凑模式下，先点击账号旁的气泡按钮。
2. 输入最多 40 个可见字符（限 256 字节），可添加表情、选择三色渐变。部分组合表情占用的字节较多。
3. 点击 **发布**。每个账号只保留最新一条留言，只在你上榜的用量榜或速度榜中公开显示。要删除留言，清空输入框后再次发布。

管理员关闭留言功能时，所有人的留言都会隐藏。

<p align="center">
  <a href="./assets/readme/zh-CN/leaderboard.png"><img src="./assets/readme/zh-CN/leaderboard.webp" width="270" alt="1 天用量榜上，第二名的最近上传时间右侧显示 v1.7.4，两张卡片下方均有渐变色留言"></a>
</p>

### 3.4 主题设置

点击右上角的调色盘打开**主题**，调整时可直接预览效果。使用 1080p 屏幕或较窄的侧栏时，可以先试试「紧凑」，也可以选「自定义」把界面缩放到 90%。

- **设置界面透明度**默认 50%。第一行滑块只调整主题窗口的背景，0% 全透明，100% 不透明。松开滑块后自动保存，不影响主页面的卡片。
- **显示密度**默认选「自动」，根据侧栏宽高调整三个页面。也可固定为「舒适」「标准」「紧凑」，或在「自定义」下选择 70%～120% 的缩放比例。设置会保存在本机，主题窗口保持原大小。
- **背景**支持最大 2 MB 的 SVG、JPG、PNG、WebP 或 GIF。可拖动、缩放或重置位置。
- **配色**可分别调整文字、选中项、图标和卡片颜色。卡片不透明度可设为 0%–100%，也可恢复默认设置。
- **动效**可调整星图闪烁比例（0%–100%）、频率（0–2 倍）和工具图标的动作间隔（0–10 秒）。间隔设为 0 可关闭图标动作。

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <a href="./assets/readme/zh-CN/theme-settings.png"><img src="./assets/readme/zh-CN/theme-settings.webp" width="270" alt="主题设置窗口透明度为 50%，自定义界面缩放为 90%"></a><br>
      <sub><b>主题设置弹窗</b></sub>
    </td>
    <td width="50%" align="center" valign="top">
      <a href="./assets/readme/zh-CN/theme-preview.png"><img src="./assets/readme/zh-CN/theme-preview.webp" width="270" alt="当前数据页应用星空背景、青色选中项和半透明深蓝色卡片"></a><br>
      <sub><b>星空背景与 64% 不透明度的深蓝色卡片</b></sub>
    </td>
  </tr>
</table>

## 4. 支持的 Harness

<p align="center">
  <img src="./assets/readme/harnesses/supported-harnesses.svg" width="100%" alt="支持的 Harness · Claude Code, Claude Desktop, Codex CLI, Gemini CLI, Grok Build, OpenCode, OpenClaw, Hermes Agent, Pi Agent, MiniMax Code, Kimi Code, Oh My Pi, Antigravity CLI, GitHub Copilot CLI, WorkBuddy, DeepSeek Harness">
</p>

## 5. 原理描述

- 本机和 SSH 采集都逐行读取 Codex 的 `.jsonl` 和 `.jsonl.zst` 日志，超过 256 MiB 也会继续读。首次升级会在后台复查可读取的日志，按请求去重并补齐漏算。单行上限为 64 MiB。
- OpenCode 升级到 v2 后，插件使用新表统计。已在新旧表重复统计的同一条请求只保留一次。
- Antigravity 只统计状态为 `DONE` 的 `PLANNER_RESPONSE`。日志明确标记为检查点、已取消或失败的旧记录，有对应明细时会自动从统计中扣除。
- 本机插件每秒采集一次用量。默认数据目录为 `~/.local/share/orca-tps-tests/otter/live/`，主库仍叫 `sync/tpslugin.db`，面板缓存为 `panel-cache.sqlite`。设备标识和同步文件也保存在这里。设置了 `ORCA_TPS_TOKENS_ROOT` 时沿用指定目录。
- 启用后，面板直接显示新库已有的数据。插件在后台分批导入 `~/.orca/tpsplugin/` 和早期面板缓存中的历史记录，期间可以正常使用，无需重启。核对成功后删除对应的旧库。文件被占用、损坏或内容不一致时保留原件，下次启动再检查。
- 要退回 1.6.9–1.6.11，请先关闭 Orca，在当前插件目录运行 `node src/restore-legacy-database.mjs`。恢复成功后，将旧版的 `ORCA_TPS_TOKENS_ROOT` 指向上述数据目录的绝对路径，再启动旧版。升级后新增的记录也会保留。
- 写入前会检查本地主库是否还在指定路径。文件缺失时，插件会自动建库并重新采集仍可读取的用量记录，无需重启 Orca。
- 个人统计页的 **SSH数据采集同步** 默认关闭。关闭时不建立 SSH 连接，仍会合并本机 `sync/replicas/` 中的完整副本。开启后，每台主机首次连接时执行一次迁移检查。断线重连或关掉再打开同步都不会重复清理。各份数据库单独核对。遇到其他设备留下的主库，插件只读核对，保留原设备身份。
- SSH 采集仅支持免密密钥连接，使用 OpenSSH 的 `BatchMode=yes` 和 `StrictHostKeyChecking=yes`。临时 Node.js 进程载入模块后立即删除临时文件，随 Orca 关闭退出。插件每 3 秒双向同步，在 `sync/sync-state.json` 和 `sync/sync-peers.json` 中记录文件大小、修改时间和最新时间戳。未变化的库会跳过，其余按设备和时间段补齐，按请求 ID 去重。
- 远端副本存放在 `sync/replicas/<主库ID>.db`，不同来源分别保存，避免互相覆盖。支持分批压缩、增量更新、断点续传、中断保护和 `replicaHosts` 名单过滤。关闭同步会立即断开所有 SSH 采集进程。
- 如果其他电脑还在运行旧版，旧目录可能再次出现副本。新副本未传完或同步进度落后时，插件会保留旧副本。发送端升级并同步完成后，下次启动再核对清理。
- 天梯榜默认使用 `https://itps8.com`。开启排名即可查看榜单，登录后才会上报用量。未登录且排名关闭时，插件不会拉取榜单或检查新版。远程 SSH 主机不会连接天梯榜或接收你的登录令牌。详见[服务端说明](./server/README.md)。
- 登录后的设备会上报请求时间、Token 数、生成速度、模型名、工具名、统计时区、设备 ID 和插件版本。提示词、代码、文件路径和原始会话内容不会上传到天梯榜。服务端在内存中计算排名，将 GitHub 账号 ID、用户名、登录态和封禁状态保存在 `leaderboard.bin`。榜单中的插件版本只保留在内存中，不写入服务端数据库或本机榜单缓存。
- 只有点击发布或按回车时，插件才会提交留言和颜色。服务端将留言和总开关保存在 `notes.json`。从 v1.7.1 开始，插件写入本地榜单缓存前会移除留言和颜色。
- 如需手动清理，**Remove Local TPS Data** 会删除本机当前数据目录、插件存储和本地登录令牌。**Remove TPS Data from SSH Hosts** 会关闭 SSH 同步并清理已连接主机的默认数据目录。

## 6. 安装指南

> [!IMPORTANT]
> **升级说明**
>
> - **从 1.6.4 及更早版本升级**时，请先在 Orca 中卸载旧版，再安装最新正式版。1.6.5 起插件结构和天梯榜服务器有变动。
> - **从 1.6.5–1.6.8.1 升级**可直接原地安装。插件 ID 仍为 `tps-plugin`，启动时会自动导入旧管家历史，核对成功后清理旧库和旧管家程序。

- **环境要求**　在 Windows 或 Linux 上使用 Orca 1.4.260 或更新版本。采集 SSH 用量时，远程主机需安装支持 SQLite 和 zstd 的 Node.js 22.15 或更新版本。请通过 `~/.ssh/config` 或本机默认密钥配置免密登录，并确认主机指纹已在 `known_hosts` 中受信任。
- **插件目录安装**　在 **Orca → 设置 → 插件** 中搜索 **TPS**，选择 **jecyxyf** 发布的插件，安装并确认权限。[查看插件条目](https://api.onorca.dev/plugins/jecyxyf/orca-tps-plugin)
- **从 GitHub 安装**　打开[最新正式版](https://github.com/jecyxyf/Orca-TPS-Plugin/releases/latest)，在 **Assets** 中下载 **Source code (zip)** 并解压。在 Orca 的 **设置 → 插件 → 开发目录** 中添加包含 `orca-plugin.json` 的目录，然后启用插件。正式版可能与上方预览的版本不同。
- **首次使用**　在右侧栏打开 **TPS Plugin**。如需统计远程用量，在「个人统计」中打开「SSH数据采集同步」。如需限制同步范围，在插件设置 **Token database replica hosts** 中填入主机名称或 SSH ID，用英文逗号分隔。

## 7. 版本更新

### 🆕 v1.7.4

- **Codex 历史记录** — 本机和 SSH 远程主机都能读取超过 256 MiB 的 `.jsonl` 和 `.jsonl.zst` 日志。升级后，插件会在后台检查现有日志，补上漏记的请求，跳过重复记录。新请求优先处理。
- **用量和速度** — 参考 CC Switch 4.0.25 调整了统计规则。Antigravity 只统计已完成的回复，OpenCode 迁移前后相同的请求只算一次。计时数据完整时，平均速度等于总输出 Token 数除以总耗时（秒）。

### v1.7.3

- **启动与迁移**　修复旧库较大时插件可能启动超时的问题。面板先显示新库已有的数据，历史记录在后台分批导入，无需重启 Orca。
- **天梯榜**　用量卡片在「最近上传」右侧显示插件版本，时间按查看者的本地时区显示。

### v1.7.2

- **安装包更小**　商店封面和三张截图保持原分辨率，文件更小。本版包含下方列出的侧栏和天梯榜更新。

### v1.7.1（已撤回）

- **自适应布局**　三个页面会根据侧栏宽高自动调整。
- **显示密度**　可选舒适、标准、紧凑三种固定布局，也可自定义缩放比例（70%～120%）。
- **设置界面透明度**　主题窗口的背景透明度可在 0%～100% 之间调节，默认 50%。
- **活跃星图折叠**　点击星图标题即可收起星图，查看更多模型。
- **天梯榜留言**　支持三色渐变与 Emoji。每个账号只保留最新一条留言，仅在你上榜的榜单中显示。

[MIT 许可](./LICENSE) · [第三方许可声明](./THIRD_PARTY_NOTICES.md)
