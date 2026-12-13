# TPS Plugin

**[English](./README.md)** · **简体中文** · **[Orca 插件目录](https://api.onorca.dev/plugins/jecyxyf/orca-tps-plugin)**

[![Orca 1.4.260+](https://img.shields.io/badge/Orca-%3E%3D1.4.260-blue.svg)](https://github.com/stablyai/orca)
[![CI](https://github.com/jecyxyf/Orca-TPS-Plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/jecyxyf/Orca-TPS-Plugin/actions/workflows/ci.yml)
[![MIT 许可](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![GitHub Star 数](https://img.shields.io/github/stars/jecyxyf/Orca-TPS-Plugin?style=social)](https://github.com/jecyxyf/Orca-TPS-Plugin)

> [!NOTE]
> **写在前面**
>
> 娱乐插件，屎山代码，能用就行。
>
> - **轻量无管家采集**：不再运行独立后台管家进程。默认只统计本机数据，零 SSH 连接；手动开启 SSH数据采集同步 后，再通过临时 SSH 进程采集并同步已连接主机，随 Orca 关闭自动退出，不在远程残留脚本。
> - **纯内存算榜**：天梯榜服务没有用量数据库，用量与速度排名全程纯内存运行；仅在登录天梯榜时把 GitHub 账号 ID、用户名、登录态和封禁状态保存在服务器状态文件 `leaderboard.bin` 中。
> - **开发计划**：后续只做维护修复；在到达 **1,000 Star** 之前，不再开发新功能。
>
> 希望这个插件可以给您的编程旅途带来快乐。

## 1. 项目描述

TPS Plugin 在 Orca 右侧栏显示 AI 请求的 Token 用量和生成速度。你可以查看当前会话、通过交互图表与 365 天活跃星图回顾个人用量、自由定制面板主题，也可以用 GitHub 账号参加天梯榜。

插件支持本机和远程工作区，提供 17 种界面语言，并记住上次选择。

## 2. 界面预览

在 Orca 右侧栏打开 **TPS Plugin**，即可切换**当前数据**、**个人统计**和**天梯榜**。

<table>
  <tr>
    <td width="33%" align="center">
      <img src="./assets/readme/zh-CN/current-data.gif" width="100%" alt="重置后，当前频道从下一次请求重新统计"><br>
      <sub><b>当前数据</b></sub>
    </td>
    <td width="33%" align="center">
      <img src="./assets/readme/zh-CN/personal-stats.gif" width="100%" alt="个人统计动态预览，展示数字滚动增长、增量高亮与活跃星图闪烁特效"><br>
      <sub><b>个人统计</b></sub>
    </td>
    <td width="33%" align="center">
      <img src="./assets/readme/zh-CN/leaderboard.gif" width="100%" alt="天梯榜动态预览，展示段位心跳心电图、7 天曲线流光与 30 天均衡器动画"><br>
      <sub><b>天梯榜</b></sub>
    </td>
  </tr>
</table>

*预览使用示例数据。*

## 3. 功能描述

### 3.1 当前数据

- **近100次统计**显示当前频道的总用量（含缓存读写）、总次数、总耗时、均速和平均缓存命中率。悬停查看详情和精确用量。
- 总耗时为各次请求耗时之和。均速和命中率分别按有记录的请求取平均，0% 也计入。
- 任务开始前点右上角的**重置**，五项归零，旧卡片隐藏。重启后仍只统计重置以来最近 100 次请求，其他频道、个人统计和天梯榜不受影响。
- 请求卡片显示 Harness 图标、子代理/代理标识与更新时间。
- 请求卡片显示模型、输出量（Tokens）、生成速度（tokens/s）、请求耗时和首字延迟（有记录时）。靶心图标旁是本次请求的缓存命中率，顶部显示平均命中率。
- 收到新请求时触发极光边框流光与彩虹星尘粒子动画，可见卡片的 Harness 图标还会随机做出小动作。
- 在标题栏可打开仓库并点 Star。悬停在速度上可查看估算说明。

<p align="center">
  <img src="./assets/readme/zh-CN/current-data.jpg" width="270" alt="当前数据页的近100次统计、重置按钮和请求卡片">
</p>

### 3.2 个人统计

- 顶部图标胶囊一键切换**按天数**或**按小时**统计，支持查看 **1天**、**7天**、**30天** 与 **365天** 数据。
- 汇总显示总用量（含缓存读写）、请求数和今日最大单次速度；新数据到来时触发数字滚动增长、行闪光和 `+Δ` 增量提示。
- **模型数据**顶部配备彩色分段占比条，支持按**用量**或**均速**排序切换，对齐显示各模型图标、用量、请求数与平均速度。
- 365 天**活跃星图**支持下落唤醒入场动画与星点闪烁效果；开启 **SSH数据采集同步** 后自动合并本机与 SSH 主机用量。
- 右上角提供 **SSH数据采集同步** 开关（默认关闭），统一控制是否通过 SSH 采集已连接主机的 Token 数据并分批压缩同步到远程独立副本路径；**SSH 采集与同步仅支持免密密钥连接**（不支持交互式输密码），关闭时不发起任何 SSH 连接。

<p align="center">
  <img src="./assets/readme/zh-CN/personal-stats.jpg" width="270" alt="中文个人统计页，展示用量汇总、模型占比条、模型均速和活跃星图">
</p>

### 3.3 天梯榜

- 登录后可查看账号状态和上传时间。顶部三列分别显示 **1 天、7 天、30 天** 的名次、用量和段位。旗上的数字是名次，旗面和数字沿用段位徽章的配色。
- 七个段位从高到低依次为最强王者、傲世宗师、超凡大师、璀璨钻石、华贵翡翠、流光铂金和荣耀黄金。
- **1天**榜根据近 5 分钟上传活跃度计算心跳 BPM，展示坐在火箭上、坐在跑车上、狂奔、喘息、躺平等皇室角色姿态与按段位上色的实时心电图（ECG）动画。
- **7天**榜展示按段位上色的流光曲线与脉动节点；**30天**榜展示按段位上色的点阵均衡器跳动动画。
- **速度榜**对比各账号最佳平均生成速度，前三名带 `S` 级标识，并展示模型名称、Harness 图标与对应 Token 数。
- 通过 GitHub 浏览器确认码完成安全登录，单账号最多合并 8 台活跃设备。
- 登录账号或打开天梯榜后，插件会检查版本。如果服务端版本更高，侧栏版本号旁会出现 **NEW** 动态缎带。将鼠标移到缎带上或按 Tab 键选中它，即可查看最新版本号和更新建议。

<p align="center">
  <img src="./assets/readme/zh-CN/leaderboard.jpg" width="270" alt="天梯榜顶部三面段位旗显示个人名次，下方是用量排名和实时心电图">
</p>

### 3.4 主题设置

点击右上角调色盘按钮即可打开**主题**设置弹窗，面板背景保持清晰可见，方便实时预览每一项调整：

- **背景图片**：支持上传 SVG、JPG、PNG、WebP、GIF 图片（最大 2 MB），内置全屏编辑器支持拖动平移、滚轮/按钮缩放与位置复位。
- **字体与图标颜色**：独立自定义未选中文字、选中高亮色和图标颜色，支持一键恢复默认。
- **卡片样式**：自定义卡片背景颜色与透明度（`0%`–`100%`），搭配自定义背景图呈现磨砂玻璃质感。
- **星图闪烁**：自由调节活跃星图的闪烁比例（`0%`–`100%`）与闪烁频率（`0×`–`2.0×`）。
- **图标动作**：调节当前数据页 Harness 图标随机触发小动作的时间间隔（`0s`–`10s`，可关闭）。

<table>
  <tr>
    <td width="50%" align="center">
      <img src="./assets/readme/zh-CN/theme-settings.jpg" width="270" alt="中文主题设置弹窗，展示背景图片、字体颜色、图标颜色、卡片样式、星图闪烁和图标动作设置"><br>
      <sub><b>主题设置弹窗</b></sub>
    </td>
    <td width="50%" align="center">
      <img src="./assets/readme/zh-CN/theme-preview.jpg" width="270" alt="中文当前数据页应用极光星空背景图、半透明磨砂卡片与自定义配色的效果"><br>
      <sub><b>自定义背景与半透明卡片效果</b></sub>
    </td>
  </tr>
</table>

## 4. 支持的 Harness

<p align="center">
  <img src="./assets/readme/harnesses/supported-harnesses.svg" width="100%" alt="支持的 Harness · Claude Code, Claude Desktop, Codex CLI, Gemini CLI, Grok Build, OpenCode, OpenClaw, Hermes Agent, Pi Agent, MiniMax Code, Kimi Code, Oh My Pi, Antigravity CLI, GitHub Copilot CLI, WorkBuddy, DeepSeek Harness">
</p>

## 5. 原理描述

- 本机插件每秒采集一次用量。默认数据目录为 `~/.local/share/orca-tps-tests/otter/live/`，主库仍叫 `sync/tpslugin.db`，面板缓存为 `panel-cache.sqlite`。设备标识和同步文件也保存在这里。设置了 `ORCA_TPS_TOKENS_ROOT` 时沿用指定目录。
- 每次启动只检查一次旧位置 `~/.orca/tpsplugin/` 和早期面板缓存。插件会迁移历史并精简主库，新旧库并存时先补齐缺失记录。只有新库可用、完整性和数据核对通过后，才删除对应的旧库。文件被占用、损坏或内容不一致时保留原件，下次启动再检查。转换时需预留临时磁盘空间。
- 要退回 1.6.9–1.6.11，请先关闭 Orca，在当前插件目录运行 `node src/restore-legacy-database.mjs`。恢复成功后，将旧版的 `ORCA_TPS_TOKENS_ROOT` 指向上述数据目录的绝对路径，再启动旧版。升级后新增的记录也会保留。
- 写入前会检查本地主库是否还在指定路径。文件缺失时，插件会自动建库并重新采集仍可读取的用量记录，无需重启 Orca。
- 个人统计页的 **SSH数据采集同步** 默认关闭。关闭时不建立 SSH 连接，仍会合并本机 `sync/replicas/` 中的完整副本。开启后，每台主机首次连接时执行一次迁移检查。断线重连或关掉再打开同步都不会重复清理。各份数据库单独核对。遇到其他设备留下的主库，插件只读核对，保留原设备身份。
- SSH 采集仅支持免密密钥连接，使用 OpenSSH 的 `BatchMode=yes` 和 `StrictHostKeyChecking=yes`。临时 Node.js 进程载入模块后立即删除临时文件，随 Orca 关闭退出。插件每 3 秒双向同步，在 `sync/sync-state.json` 和 `sync/sync-peers.json` 中记录文件大小、修改时间和最新时间戳。未变化的库会跳过，其余按设备和时间段补齐，按请求 ID 去重。
- 远端副本存放在 `sync/replicas/<主库ID>.db`，不同来源分别保存，避免互相覆盖。支持分批压缩、增量更新、断点续传、中断保护和 `replicaHosts` 名单过滤。关闭同步会立即断开所有 SSH 采集进程。
- 如果其他电脑还在运行旧版，旧目录可能再次出现副本。新副本未传完或同步进度落后时，插件会保留旧副本。发送端升级并同步完成后，下次启动再核对清理。
- **隐私与网络说明**：默认可选天梯榜服务地址为 `https://itps8.com`。[服务端说明](./server/README.md) 在你主动登录或打开天梯榜前，插件不会向 `https://itps8.com` 发送任何请求，且远程 SSH 主机永远不会连接天梯榜或接收你的登录令牌。登录后的设备仅上报逐次请求的时间、Token 数、生成速度、模型名、工具名、统计时区与设备 ID，绝不上传提示词、代码、文件路径或原始会话内容。服务端只在内存中计算用量和速度排名，仅把 GitHub 账号 ID、用户名、登录态与封禁状态保存在服务器状态文件 `leaderboard.bin` 中。
- 如需手动清理，**Remove Local TPS Data** 会删除本机当前数据目录、插件存储和本地登录令牌。**Remove TPS Data from SSH Hosts** 会关闭 SSH 同步并清理已连接主机的默认数据目录。

## 6. 安装指南

> [!IMPORTANT]
> **升级说明**
>
> - **从 1.6.4 及更早版本升级**：1.6.5 起调整了插件结构并迁移了天梯榜服务器，请先在 Orca 中卸载旧版，再安装 **1.6.12**。
> - **从 1.6.5–1.6.8.1 升级**可直接原地安装。插件 ID 仍为 `tps-plugin`，启动时会自动导入旧管家历史，核对成功后清理旧库和旧管家程序。

- **环境要求**　Windows 或 Linux 上使用 Orca 1.4.260 或更新版本。采集 SSH 工作区用量时，远程主机需安装支持 SQLite 和 zstd 的 Node.js 22.15 或更新版本，且**仅支持 SSH 免密密钥连接**（需通过 `~/.ssh/config` 或本机默认密钥完成免密登录并信任主机指纹，不支持交互式密码登录）。
- **插件目录安装**　在 **Orca → 设置 → 插件** 中搜索 **TPS**，选择 **jecyxyf** 发布的插件，安装并确认权限。[查看插件条目](https://api.onorca.dev/plugins/jecyxyf/orca-tps-plugin)
- **从 GitHub Release 安装 1.6.12**　下载并解压[1.6.12 源码 ZIP](https://github.com/jecyxyf/Orca-TPS-Plugin/archive/refs/tags/v1.6.12.zip)（或在本地切到 `v1.6.12` 标签）。在 Orca 的 **设置 → 插件 → 开发目录** 中添加包含 `orca-plugin.json` 的目录，然后启用插件。
- **打开插件与 SSH 数据采集同步**　在 Orca 右侧栏打开 **TPS Plugin**。SSH数据采集同步 默认关闭（零 SSH 连接），需要统计和同步 SSH 主机时可在**个人统计**页右上角手动开启（仅支持免密密钥登录的 SSH 主机）；如需只向部分主机同步副本，可在插件设置 **Token database replica hosts** 中填入主机名称或 SSH ID（英文逗号分隔）。

[MIT 许可](./LICENSE) · [第三方许可声明](./THIRD_PARTY_NOTICES.md)
