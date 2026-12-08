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

- 保持 GitHub Release 源码包体积最小，只保留插件运行、上架和许可必需文件：`src/`、`orca-plugin.json`、`package.json`、`orca-plugin.json` 当前引用的 `assets/` 图标和截图、`README.md`、`README.zh-CN.md`、`CHANGELOG.md`、`LICENSE`、`THIRD_PARTY_NOTICES.md` 及 `native/CC-Switch-LICENSE`。
- 不需要从仓库删除宣传素材、旧版截图、测试或服务端代码，统一通过根目录 `.gitattributes` 的 `export-ignore` 排除：`assets/promo/`、`assets/readme/`、`assets/logo.png`、已不再引用的旧版 `assets/<version>/`、`tests/`、`server/`、`docs/`、`.agents/`、`.github/`、`AGENTS.md`、`orca-catalog.json`、`.gitignore`、`.dockerignore`、`.gitattributes`。每次切换新版商店截图目录后，把不再引用的旧版 `assets/<version>/` 同步加入 `.gitattributes`。
- 准备发布提交前，用 `git archive --worktree-attributes`（提交后用 `git archive HEAD`）导出测试包并核验：
  1. 确认导出清单不含 `assets/promo/`、`assets/readme/`、`assets/logo.png`、旧版截图、`tests/`、`server/`、`docs/` 和隐藏配置目录。
  2. 记录导出包的未压缩体积和 ZIP 压缩体积，避免无关大文件漏进 Release。
  3. 将导出包解压到临时目录并运行 `orca plugin validate <临时目录> --json`，确认精简后的 Release 包可以直接通过 Orca 校验且无缺失资源，校验后清理临时目录。

## 发布时核对

只有用户明确要求发布时才操作。发布统一通过 **GitHub Release** 完成，不再单独推送标签。

1. **提交、推送并通过测试（门禁）**：在当前发布分支核对 `orca-plugin.json` 与 `package.json` 版本号、将 `CHANGELOG.md` 中 `[Unreleased]` 整理进 `X.Y.Z` 版本小节，并按上面的规则完成 `.gitattributes` 发布包体积校验。本地运行 `npm test` 和 `orca plugin validate . --json` 全部通过后，提交并推送当前分支，等待 GitHub Actions 的 `Test (ubuntu-latest)` 与 `Test (windows-latest)` 全部通过。
   - 若本地测试或任一远端 CI 失败，立即停止发布，定位失败日志并向用户说明原因与修复方案，待修复并重跑全绿后再继续。
2. **合并代码到 `main`**：确认测试与双平台 CI 全部通过后，将发布分支合并到 `main` 并推送，确保发布提交已在 `main` 上。
3. **写入目录记录**：基于 `main` 上的发布提交运行 `orca plugin release-entry . --json`，把 CLI 生成的提交号、内容哈希、配图及元信息（`license`、`repository`、`homepage`、`updatedAt`、`changelog`）写入 `orca-catalog.json` 的新版本记录，保留已有版本。运行 `orca plugin validate orca-catalog.json`，提交并推送。
4. **部署天梯榜正式服**：发布涉及天梯榜服务端代码或客户端与服务端接口改动时，先用待发布版本在测试服 `https://test.itps8.com` 验证 GitHub 登录、用量上报和榜单读取。
   - 测试通过后，按 [服务端部署说明](../../../server/README.md) 的「正式版（Docker Compose）」部署正式服 `https://itps8.com`，沿用现有 Compose 项目名和 `leaderboard-data` 数据卷。正式服已运行目标版本时，直接核验。
   - 确认正式服 `/healthz` 返回 `ok: true` 和 `githubConfigured: true`，再验证 GitHub 登录、用量上报和榜单读取。正式服核验通过后创建 GitHub Release。
5. **发布 Release**：在 GitHub 上新建 Release，标签填 `vX.Y.Z`，目标选发布提交（Release 会自动创建这个标签）；标题写 `vX.Y.Z`；说明使用 `CHANGELOG.md` 中该版本的内容。
   - 有 `gh` 时运行：`gh release create vX.Y.Z --target <发布提交> --title "vX.Y.Z" --notes-file <说明文件>`。
   - 没有 `gh` 或者没登录时，可经用户确认后用本机 Git 凭据调用 GitHub Releases 接口创建，或请用户运行 `! gh auth login` 登录，或在 GitHub 网页按以上内容创建 Release。
6. **标签规则**：Orca 社区目录只收录 `vX.Y.Z` 标签，而且同一个版本以第一次看到的提交为准。不要单独推送、移动或删除已有的版本标签，也不要发布草稿 Release 或者预发布版本来代替正式版本。
7. **发布后核对**：确认 Release 的标签指向发布提交。对照 [Orca 公开页](https://api.onorca.dev/plugins/jecyxyf/orca-tps-plugin) 和 [Orca 社区目录](https://github.com/stablyai/orca-community-plugins/blob/main/status.json)，看实际显示的版本。公开页仍显示旧版时，查看 `status.json` 里本仓库的状态和收录程序最近一次提交的时间，向用户报告 GitHub 上的最新 Release 和 Orca 当前显示的版本。
