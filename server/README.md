# Token 天梯榜服务

榜单和管理后台运行在同一个 Node.js 服务。Tokens 管家通过 HTTPS 提交汇总，实时榜单保存在内存。GitHub 账号、登录和管理状态保存在 `leaderboard.bin`（UTF-8 JSON），天梯榜留言（Note）与全局开关保存在同目录的 `notes.json`（原子刷盘，重启不丢）。

## GitHub 登录配置

分别为正式版和测试版创建 GitHub OAuth 应用。插件登录在系统浏览器完成。管理员首次登录网页时授权读取邮箱，服务器核对已验证邮箱并记住账号 ID。[GitHub OAuth 文档](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps)

| 环境 | 服务地址 | GitHub 回调地址 |
| --- | --- | --- |
| 正式版 | `https://itps8.com` | `https://itps8.com/auth/github/callback` |
| 测试版 | `https://test.itps8.com` | `https://test.itps8.com/auth/github/callback` |

未登录用户和被封禁的账号都可以查看榜单。提交需要有效的 GitHub 登录，封禁后服务端会拒绝提交。

管理员封禁账号时须填写原因。管理页支持查询账号、封禁、解封、查看最近 25 条账号管理操作，以及一键开启/关闭天梯榜留言（Note）和清空单人留言。封禁账号时会自动清空该账号留言；关闭总开关后，所有榜单和接口立即隐藏留言并拒绝提交，已有留言仍保留在服务端。

在服务器配置以下环境变量。将包含应用密钥的文件设为仅所有者可读。仓库内的 `server/.env` 已忽略。

| 变量 | 值 |
| --- | --- |
| `GITHUB_CLIENT_ID` | OAuth 应用的 Client ID |
| `GITHUB_CLIENT_SECRET` | OAuth 应用的 Client Secret |
| `LEADERBOARD_ADMIN_EMAIL` | 管理员 GitHub 账号的已验证邮箱 |
| `LEADERBOARD_BASE_URL` | 使用上表的服务地址。默认 `http://127.0.0.1:8787` |
| `LEADERBOARD_HOST` | 监听地址，默认 `127.0.0.1`。Compose 在容器内设为 `0.0.0.0` |
| `LEADERBOARD_PORT` | 监听端口，默认 `8787` |
| `LEADERBOARD_STATE_FILE` | 状态文件路径。默认 `server/.data/leaderboard.bin`。Compose 使用 `/data/leaderboard.bin`。同目录自动保存 `notes.json`。 |
| `LEADERBOARD_NOTES_ENABLED` | 可选。首次创建 `notes.json` 时的留言总开关默认值，默认开启（设 `false` 或 `0` 初始关闭）；之后以管理页切换并保存的状态为准。 |
| `LEADERBOARD_MAX_TOKENS` | 可选。设置允许提交的 Token 上限，默认使用接口支持的最大整数 |
| `LEADERBOARD_TRUSTED_PROXY_IPS` | 可选。额外信任的转发 IP，多个地址用逗号分隔。默认信任 `127.0.0.1` 和 `::1`。 |

本地使用 Node.js 24 LTS 运行 `node --env-file=server/.env server/main.mjs`，打开 `/admin` 登录。注册单独的本地 OAuth 应用时，回调改为本地服务的 `/auth/github/callback`。运行 `npm test` 可用模拟 GitHub 服务验证完整的登录、提交、排名和管理流程。

部署期间可以先启动服务。GitHub 凭据还未配置时，管理页显示待配置，`/healthz` 返回 `githubConfigured: false`。

## 用量榜和速度榜

| 管家接口 | 用途 |
| --- | --- |
| `GET /healthz` | 公开读取服务状态和发布版本 |
| `GET /api/tokens-manager/config` | 公开读取服务发布版本和扫描、个人统计、上传、榜单发布及读取间隔 |
| `GET /api/tokens-manager/account` | 用 GitHub 登录凭证获取绑定的账号 ID、留言开关状态与当前留言 |
| `POST /api/tokens-manager/note` | 用 GitHub 登录凭证发布或清空天梯榜留言（限 40 个可见字符 / 256 字节，每账号每分钟最多 6 次，总开关关闭或被封禁时拒绝） |
| `POST /api/tokens-manager/packets` | 上传一台来源设备的小时、每日用量和速度样本 |
| `GET /api/tokens-manager/snapshot` | 公开读取近 24、168、720 个完整小时的用量榜和近 24 个完整小时的速度榜 |
| `GET /api/tokens-manager/snapshot?mode=calendar` | 公开读取北京时间今日、近 7 天、近 30 天用量榜和当日速度榜 |

状态和配置接口通过 `releaseVersion` 返回最新可用的插件版本。客户端用 `X-TPS-Release-Version` 请求头传入自己的版本。两端版本有效时，响应包含比较结果 `clientUpdateAvailable`。

用量上传也使用 `X-TPS-Release-Version`。用量榜的 `pluginVersion` 与 `lastUploadAt` 来自同一次有效上传，仅在内存中保存。版本缺失或格式无效时，榜单省略该字段，正常接收用量。

默认 8 个接收线程并行校验上报。每个线程等到 100 毫秒或攒到 32 个包就批量写入共享内存，写入后回执。一个算榜线程每 3 秒切换缓冲区，只更新收到有效上报的账号。上一轮还在算时，最多保留一个待算任务。

六张用量榜各留前 1 万名，两张速度榜各留前 100 名。速度成绩超出所在榜单的时间范围后让出名次。每轮裁榜后，掉出全部榜单的账号会从内存移除。漏报沿用最近一次用量成绩，曲线按实际日期和时间展示，缺失点补零。每账号最多合计最近成功上报的 8 台设备，同一设备的代报只算一次；单包不超过 512 KB，单小时与单样本用量和速度受安全上限约束（速度不超过 5000 TPS 且与样本 Token 数一致，未来时间戳容差 5 分钟），每账号最多保留 20 个有效会话与 512 条近期样本，每分钟最多提交 1500 次数据包、每 3 秒最多突发 128 次、每轮累计写入不超过 2 MB 且在途并发不超过 64 个（超限返回 429 或 503 并附带 Retry-After），单 IP（IPv6 按 /64 合并）每分钟最多发起 20 次登录启动请求且浏览器登录需先核对确认码。算榜后只保留所需的用量汇总、显示字段和上榜速度记录。插件接口每榜返回前 100 名，按小时和按天的响应各生成一次，供该轮所有读取请求复用。插件启动后每分钟检查一次配置。服务重启后由插件重新上报。

| 环境变量 | 默认值 | 用途 |
| --- | ---: | --- |
| `LEADERBOARD_TOKENS_RECEIVERS` | 8 | 并行接收线程数 |
| `LEADERBOARD_TOKENS_FLUSH_MS` | 100 | 单个线程的批次最长等待，单位为毫秒 |
| `LEADERBOARD_TOKENS_PUBLISH_MS` | 3000 | 榜单发布间隔，单位为毫秒 |
| `LEADERBOARD_TOKENS_SCAN_MS` | 2000 | 管家扫描和互传间隔，单位为毫秒 |
| `LEADERBOARD_TOKENS_PERSONAL_MS` | 3000 | 本机管家更新个人统计和上报榜单的间隔，单位为毫秒 |
| `LEADERBOARD_TOKENS_UPLOAD_MS` | 3000 | 旧版管家独立上报间隔，支持 1000–7500 毫秒 |
| `LEADERBOARD_TOKENS_READ_MS` | 3000 | 榜单读取间隔，单位为毫秒 |

## 从 SQLite 迁移

从旧服务升级时先停止旧服务，在新版代码目录用服务账号运行一次迁移。下面用测试服的路径举例。Docker 部署在挂载的数据目录中使用 `/data/leaderboard.sqlite` 和 `/data/leaderboard.bin`。

```sh
node server/migrate-leaderboard-state.mjs \
  --from /var/lib/orca-tps-test/leaderboard.sqlite \
  --to /var/lib/orca-tps-test/leaderboard.bin
```

迁移会保留账号、管理员、封禁、有效会话和最近的账号管理操作。已有目标文件时迁移会报错并保留其内容。设置 `LEADERBOARD_STATE_FILE` 后启动新版，检查登录、上报、榜单和重启。验证成功后清理旧库及其 SQLite 临时文件。

## 更新插件版本号，无需重启

首次部署支持热更新的服务后，发布插件时只需运行一条命令。下面以 `1.7.4` 为例。命令会更新 `leaderboard.bin` 同目录的 `plugin-version.txt`，保留运行中的榜单和登录状态。版本号只用于提示插件更新，不会替换正在运行的服务代码。

**正式服**

```sh
sudo LEADERBOARD_ENV_FILE=/etc/orca-tps/prod.env docker compose \
  -p orca-tps-prod -f /opt/orca-tps/prod/server/compose.yml \
  exec -T leaderboard node server/plugin-version.mjs 1.7.4
```

**测试服**

```sh
sudo -u orca-tps-test env LEADERBOARD_STATE_FILE=/var/lib/orca-tps-test/leaderboard.bin \
  /opt/nodejs/leaderboard/bin/node /opt/orca-tps/test/server/plugin-version.mjs 1.7.4
```

- `/healthz` 和 `/api/tokens-manager/config` 共用最多 5 秒的缓存。已登录或开启排名的插件通常每分钟检查一次版本。
- 支持三段、四段数字版本号。命令会拒绝错误格式。直接编辑文件时若内容无效，服务沿用上次有效值。
- 覆盖值随数据卷保留，更新服务代码后仍优先使用。把命令末尾的版本号换成 `--reset` 即可恢复使用服务启动时读取的 `orca-plugin.json` 版本。

## 正式版（Docker Compose）

将代码部署到 `/opt/orca-tps/prod`。在 `/etc/orca-tps/prod.env` 配置正式版的 GitHub 登录和 `LEADERBOARD_BASE_URL=https://itps8.com`，文件权限设为 `0600`。

```sh
sudo LEADERBOARD_ENV_FILE=/etc/orca-tps/prod.env docker compose \
  -p orca-tps-prod -f /opt/orca-tps/prod/server/compose.yml up -d --build --wait
```

`leaderboard.bin` 保存在 Compose 的 `leaderboard-data` 数据卷。更新容器时沿用同一个 Compose 项目名和数据卷。

公网放行 80 和 443，在主机上配置 Caddy，转发到 Compose 绑定的本机端口。Caddy 自动申请和续期域名证书。[Caddy 自动 HTTPS](https://caddyserver.com/docs/automatic-https)

```caddyfile
itps8.com {
	reverse_proxy 127.0.0.1:8787 {
		header_up X-Real-IP {remote_host}
	}
}
```

如果容器看到的转发来源是 Docker 网桥地址，将这个地址填入 `/etc/orca-tps/prod.env` 的 `LEADERBOARD_TRUSTED_PROXY_IPS`。可用下面的命令查看默认网络的网关，再核对它是否就是容器看到的来源。填入单个 IP 地址即可，Compose 端口继续绑定在 `127.0.0.1`。

```sh
sudo docker network inspect orca-tps-prod_default --format '{{range .IPAM.Config}}{{println .Gateway}}{{end}}'
```

服务端会使用可信转发提供的 `X-Real-IP` 计算每位访客的接口额度。改动环境变量后，重新运行上面的 Compose 部署命令。如果重建了 Docker 网桥，核对网关地址并更新配置。

## 测试版（Node.js 和 systemd）

将测试代码部署到 `/opt/orca-tps/test`，由 `orca-tps-test.service` 运行。服务使用专用系统账号 `orca-tps-test` 和主机上的 Node.js 24。

```ini
[Unit]
Description=Orca TPS leaderboard (test)
After=network.target

[Service]
User=orca-tps-test
Group=orca-tps-test
WorkingDirectory=/opt/orca-tps/test
EnvironmentFile=/etc/orca-tps/test.env
ExecStart=/opt/nodejs/leaderboard/bin/node /opt/orca-tps/test/server/main.mjs
StateDirectory=orca-tps-test
StateDirectoryMode=0700
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ProtectHome=true
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

在 `/etc/orca-tps/test.env` 配置测试版 GitHub 登录及以下参数，文件权限设为 `0600`。

```dotenv
LEADERBOARD_BASE_URL=https://test.itps8.com
LEADERBOARD_PORT=8788
LEADERBOARD_STATE_FILE=/var/lib/orca-tps-test/leaderboard.bin
LEADERBOARD_TOKENS_RECEIVERS=8
LEADERBOARD_TOKENS_FLUSH_MS=100
LEADERBOARD_TOKENS_PUBLISH_MS=3000
LEADERBOARD_TOKENS_SCAN_MS=2000
LEADERBOARD_TOKENS_PERSONAL_MS=3000
LEADERBOARD_TOKENS_UPLOAD_MS=3000
LEADERBOARD_TOKENS_READ_MS=3000
```

将 `test.itps8.com` 的 A 记录指向硅谷服务器。在主机上的 Caddy 配置中加入测试站点，共用公网 80 和 443。

```caddyfile
test.itps8.com {
	reverse_proxy 127.0.0.1:8788 {
		header_up X-Real-IP {remote_host}
	}
}
```

访问 `https://test.itps8.com/admin` 测试网页登录，或给开发版 Orca 设置 `ORCA_TPS_LEADERBOARD_URL=https://test.itps8.com`。

部署后分别请求两个环境的 `/healthz`，确认响应正常且 `githubConfigured` 为 `true`。再各验证一次登录、提交、榜单查询和重启后的数据读取。
