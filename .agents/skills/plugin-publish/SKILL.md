---
name: plugin-publish
description: 负责 TPS Plugin 的版本发布。核对版本，更新中英文 README 与 Orca 插件目录资料，并在明确要求发布时按需部署天梯榜正式服、创建 GitHub Release 和核验 Orca 插件目录。
---

# TPS Plugin 版本发布与插件发布

根据本次代码改动和验证结果，确定用户会看到的变化，以及哪些说明或截图需要更新。只修改受影响的内容。

## 插件版本

- 加载以版本号命名的开发分支或检查文档时，核对目标版本与 `orca-plugin.json`、`package.json` 的 `version`。用户指定了版本时，以指定版本为准。
- 更新版本时同步修改这两个字段，运行 `orca plugin validate . --json`。如果本地 Orca 已加载该分支，重新加载后核对运行状态和实际显示的版本。

## 中英文 README

- 同步检查 `README.md` 和 `README.zh-CN.md`。保留现有章节与顺序，依次是项目描述、界面预览、功能描述、支持的 Harness、安装指南。功能归到对应的当前数据、个人统计或天梯榜小节。
- 沿用总览图放在界面预览、单页图放在功能小节的排版。界面改动涉及截图时，更新 `assets/readme/en/` 和 `assets/readme/zh-CN/` 中对应的真实界面图，使用示例数据。英文图配英文文档，中文图配中文文档。
- 保留现有缩略图排版和原比例。README 加载 WebP 缩略图，点击后打开对应的 PNG 原图。更新图片后，检查桌面和窄屏预览、图片路径及原图链接。

## Orca 官方插件介绍

- 检查 `orca-plugin.json` 的英文简介、主页、封面和截图。沿用现有结构，按需要更新文字和配图。简介突出用户能实际使用的功能。配图和标题应与发布版本一致。
- 核对 Git 差异和修改后的链接。清单或上架配图有变化时，运行 `orca plugin validate . --json`。

## 发布包体积控制

Orca 社区目录收录和客户端安装直接读取标签指向的 Git 提交文件树（`git ls-tree`），不会应用 `.gitattributes` 的 `export-ignore`。因此保留 `main` 作为完整开发分支，每次正式发布都基于通过测试的 `main` 提交生成一条精简的 `release` 分支提交，并把 GitHub Release 标签和 `orca-catalog.json` 新版本记录指向这条精简提交；同时保持根目录 `.gitattributes` 与下面的排除清单同步。

- **明确保留清单（Release 提交只允许包含这些文件）**：
  - `src/`
  - `orca-plugin.json`、`package.json`
  - `orca-plugin.json` 当前引用的图标和商店截图目录（如 `assets/1.6.3/icon.png`、`assets/1.6.7/`）
  - `README.md`、`README.zh-CN.md`、`CHANGELOG.md`
  - `LICENSE`、`THIRD_PARTY_NOTICES.md`、`native/CC-Switch-LICENSE`
- **明确排除清单（禁止进入 Release 提交，且同步写入 `.gitattributes` 的 `export-ignore`）**：
  - `assets/promo/`
  - `assets/readme/`
  - `assets/logo.png`
  - 已不再引用的旧版 `assets/<version>/`（如 `assets/1.6.5/`；每次切换新版商店截图目录后同步加入排除清单和 `.gitattributes`）
  - `tests/`
  - `server/`
  - `docs/`
  - `.agents/`
  - `.github/`
  - `AGENTS.md`
  - `orca-catalog.json`
  - `.gitignore`
  - `.dockerignore`
  - `.gitattributes`
- **生成并核验精简 `release` 分支提交**：
  - 首次建立 `release` 分支时，从已通过双端 CI 的 `main` 提交新建 `release` 分支，删除排除清单中的全部路径后提交。
  - 后续版本发布时，基于上次 `release` 分支与本次 `main` 提交生成新提交（文件树先对齐本次 `main`，再删除排除清单中的全部路径，保留 `release` 与 `main` 双父节点），正常快进推送，严禁强推 `release`。
  - 每次生成精简 `release` 提交后必须完成以下 4 项核验：
    1. 运行 `git ls-tree -r -l release`，确认排除清单里的路径一个都不存在，只剩保留清单中的文件。
    2. 运行 `git diff main..release -- src/ orca-plugin.json package.json`，确认输出为空，确保运行代码与 `main` 零差异。
    3. 记录 `release` 提交的文件总数、未压缩总大小和单文件最大体积，确保远低于 Orca 体积限制。
    4. 在 `release` 提交（或临时 worktree）运行 `orca plugin validate . --json`，确认精简提交可以直接通过 Orca 校验且无缺失资源，校验后清理临时目录。

## 发布时核对

只有用户明确要求发布时才操作。发布统一通过 **GitHub Release** 完成，不再单独推送标签。

1. **提交、推送并通过测试（门禁）**：在当前发布分支核对 `orca-plugin.json` 与 `package.json` 版本号、将 `CHANGELOG.md` 中 `[Unreleased]` 整理进 `X.Y.Z` 版本小节，并核对 `.gitattributes` 与排除清单保持一致。本地运行 `npm test` 和 `orca plugin validate . --json` 全部通过后，提交并推送当前分支，等待 GitHub Actions 的 `Test (ubuntu-latest)` 与 `Test (windows-latest)` 全部通过。
   - 若本地测试或任一远端 CI 失败，立即停止发布，定位失败日志并向用户说明原因与修复方案，待修复并重跑全绿后再继续。
2. **合并代码到 `main`**：确认测试与双平台 CI 全部通过后，将发布分支合并到 `main` 并推送，确保源码提交已在 `main` 上。
3. **生成并推送精简 `release` 提交**：基于已推送的 `main` 提交更新 `release` 分支，删除排除清单中的全部非运行文件，完成「发布包体积控制」里的 4 项核验后推送 `release` 分支。
4. **写入目录记录**：对本次 `release` 提交运行 `orca plugin release-entry . --json`（可在临时 worktree 检出该提交后执行并清理），将生成的提交号、内容哈希、配图及元信息（`license`、`repository`、`homepage`、`updatedAt`、`changelog`）写入 `main` 上的 `orca-catalog.json` 新版本记录，保留已有版本（`source.ref` 在 `release` 分支存在后设为 `"release"`）。运行 `orca plugin validate orca-catalog.json`，提交并推送 `main`。
5. **部署天梯榜正式服**：发布涉及天梯榜服务端代码或客户端与服务端接口改动时，先用待发布版本在测试服 `https://test.itps8.com` 验证 GitHub 登录、用量上报和榜单读取。
   - 测试通过后，按 [服务端部署说明](../../../server/README.md) 的「正式版（Docker Compose）」部署正式服 `https://itps8.com`，沿用现有 Compose 项目名和 `leaderboard-data` 数据卷。正式服已运行目标版本时，直接核验。
   - 确认正式服 `/healthz` 返回 `ok: true` 和 `githubConfigured: true`，再验证 GitHub 登录、用量上报和榜单读取。正式服核验通过后创建 GitHub Release。
6. **发布 Release**：在 GitHub 上新建 Release，标签填 `vX.Y.Z`，**目标选 `release` 分支的精简发布提交**（Release 会自动创建这个标签）；标题写 `vX.Y.Z`；说明使用 `CHANGELOG.md` 中该版本的内容。
   - 有 `gh` 时运行：`gh release create vX.Y.Z --target <release提交> --title "vX.Y.Z" --notes-file <说明文件>`。
   - 没有 `gh` 或者没登录时，可经用户确认后用本机 Git 凭据调用 GitHub Releases 接口创建，或请用户运行 `! gh auth login` 登录，或在 GitHub 网页按以上内容创建 Release。
7. **标签规则**：Orca 社区目录只收录 `vX.Y.Z` 标签，而且同一个版本以第一次看到的提交为准。不要单独推送、移动或删除已有的版本标签，也不要发布草稿 Release 或者预发布版本来代替正式版本。
8. **发布后核对**：确认 Release 的标签指向精简 `release` 提交，核对 `git ls-tree` 与下载的 `vX.Y.Z.zip` 体积及文件清单不含排除项。对照 [Orca 公开页](https://api.onorca.dev/plugins/jecyxyf/orca-tps-plugin) 和 [Orca 社区目录](https://github.com/stablyai/orca-community-plugins/blob/main/status.json)，看实际显示的版本。公开页仍显示旧版时，查看 `status.json` 里本仓库的状态和收录程序最近一次提交的时间，向用户报告 GitHub 上的最新 Release 和 Orca 当前显示的版本。
