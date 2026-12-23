# PaseoTerm

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**一句指令，多机并行。** PaseoTerm 是部署在 Cloudflare 上的多设备控制台：把你的电脑、服务器、NAS、手机（Termux）通过 Paseo 或 SSH 接入同一个 Web 界面，在群聊里让云端 Agent 统一调度，也能直接用网页终端、文件管理、服务穿透和监控。

界面语言：简体中文、繁體中文、English、日本語、한국어、Français、Deutsch、Русский（登录页可切换）。

## 功能

- **群聊扇出**：群聊里只有你和云端。`@设备名`、`@group:分组名`、`@all` 指定目标，一句话云端拆解分发、逐台执行、汇总成表回复。集体指令原话留在云端，不透传设备侧。
- **云端 Agent**：唯一 Agent 在 Worker/Durable Object 中运行，OpenAI 兼容端点自配模型；四种模式（规划只读 / 询问逐次审批 / 自动阈值内执行 / 全权直打），高危命令硬拦截，审批卡片人工拍板。主/副会话独立上下文，支持删除、回滚、分支、设备范围限制、定时任务。
- **termBot**：全屏终端侧边的终端助手，只往当前终端打字、只读当前终端输出，不碰其他设备；支持附件、选项卡片、云端历史续聊。
- **命令提示**：内置 750 个命令、5 万+ 参数目录，整行提示 + 参数级提示两种形式，参数顺序无关、值候选、真实路径补全、本机历史，Alt+数字直选，永不替你按回车。自定义命令集合可在界面树形编辑、JSON 源码编辑，或让 AI 从关键词/链接/文本生成草稿。
- **双通道降级**：同一设备可同时配置 Paseo 与 SSH。Paseo 优先，不可用时整轮切 SSH（群聊/终端/文件打开时选通道，不在命令中途乱切，超时绝不重跑）。在线点区分：双通纯绿、仅 Paseo 绿 P、仅 SSH 绿 S。
- **终端**：多路网页终端，移动端自研键盘、快捷键条、命令提示候选条；Paseo 终端由设备 daemon 持久化，刷新/部署不断。
- **文件**：多设备目录树、预览/编辑、跨机流式复制，上传落点默认 `~/.paseo_term/upload_files`（不存在自动创建）。
- **服务穿透**：三种打开方式——路径 `/svc/<机器>/<端口>` 零配置直达、服务子域 `<slug>-<端口>.<域名>` 根路径打开、预览 hash `<hash>.<平台主域名>` 无需外部域名根路径打开；端口标记控制名称、入口路径、允许域名和访客可见性。SSH 设备走公网直连转发，三种入口与 Paseo 设备一致，另可直连自身 IP:端口。
- **监控/运行/定时**：CPU/内存/磁盘趋势与阈值告警；Agent 每步运行记录可审计；循环/一次性定时任务。
- **设备管理**：雪花 ID、启用/禁用开关、配置可改、测试连接、凭证直接查看（HTTPS 传输 + 登录会话 + no-store）。

## 架构

```text
浏览器 / PWA
   │  HTTPS + WebSocket
   ▼
Cloudflare Worker ── Durable Object（MeshRoom：云端 Agent、终端会话、在线探测）
   │                    │
   │                    ├─ Paseo relay（Noise_NK 加密，relay 只转发密文）→ 设备 Paseo daemon
   │                    └─ SSH / SFTP ───────────────────────────────────→ SSH 设备
   ▼
D1（设备、会话、消息、运行记录、监控样本）
```

没有设备侧 Agent：思考全在云端，设备只执行具体命令。配对材料与 SSH 凭据 AES-GCM 加密存 D1。

## 前置条件

- Cloudflare 账号（免费版即可；Workers + D1 + Durable Objects）。
- 本地：Python 3 + `requests`，Node.js 22+（含 npm，用于构建前端）。
- 设备侧二选一或双配：
  - **Paseo**：在设备上运行 Paseo daemon。服务端口隧道需要 daemon **≥ 0.17.6**；更旧的 daemon 只有 legacy-e2ee 通道，终端/文件/exec 可用但没有端口隧道。新版 daemon 对 Node 版本有下限要求（部分版本需 Node ≥ 22.16），以 Paseo 官方说明为准，装之前先确认 `node -v`。
  - **SSH**：设备能被公网或端口映射访问到 SSH 端口即可，密码或私钥认证。

## 快速部署（Cloudflare）

### 1. 创建 API Token

Cloudflare 控制台 → My Profile → API Tokens → Create Token，权限至少包含：

- Account → Workers Scripts → Edit
- Account → D1 → Edit
- Account → Account Settings → Read（读取 workers.dev 子域）

记下 Account ID（控制台右侧栏）和 Token。**Token 只放环境变量，不要写进代码或提交到仓库。**

### 2. 一键部署

```bash
git clone <你的仓库地址> paseoTerm && cd paseoTerm
CF_ACCOUNT_ID='<你的 Account ID>' CF_API_TOKEN='<你的 API Token>' python3 deploy/deploy.py
```

脚本自动完成：构建前端 → 创建/复用 D1 数据库 `paseo-mesh-db` 并应用 schema → 生成登录令牌 `.mesh-token` 与主密钥 `.ssh-master-key`（0600，只存部署机）→ 上传 Worker `paseo-mesh`（绑定：D1 `DB`，plain_text 变量 `MESH_TOKEN`、`SSH_MASTER_KEY`、`WORKER_ORIGIN`）→ 启用 workers.dev 入口 → 自检并输出控制台地址。

> 更新部署保留 `.mesh-token` 和 `.ssh-master-key` 两个文件，否则登录令牌变化、已存凭据无法解密。文本变量一律用 plain_text 绑定，不要改成 secret_text。

### 3. 登录与配置

1. 打开部署输出的地址（形如 `https://paseo-mesh.<你的子域>.workers.dev`），用 `.mesh-token` 文件里的令牌登录（24 小时会话 Cookie）。
2. 「设置 → Agent → 端点与模型」填 OpenAI 兼容端点（Base URL + API Key）并选模型，群聊 Agent 才能工作；不配也能用终端/文件/监控。
3. 可选：绑定自有域名到 Worker，并在「设置 → 系统设置 → 服务访问」配置平台主域名与服务域名池（形如 `svc.example.com`，需通配 DNS + 路由到本 Worker），开启服务子域入口。不配域名池则只有 `/svc` 入口。

### 给 AI 的一键部署提示词

把下面整段复制给任意 AI 编程助手，它会替你完成部署：

```text
请帮我把 paseoTerm 部署到我的 Cloudflare 账号。仓库已克隆到当前目录。
我会提供：CF_ACCOUNT_ID 和 CF_API_TOKEN（权限含 Workers Scripts Edit、D1 Edit、Account Settings Read）。
步骤：
1. 检查本地 Python 3 + requests、Node.js 22+ 是否就绪，缺什么先装。
2. 运行：CF_ACCOUNT_ID='<我给的>' CF_API_TOKEN='<我给的>' python3 deploy/deploy.py
3. 部署脚本会自动建 D1、生成 .mesh-token/.ssh-master-key、上传 Worker 并自检；
   不要把任何令牌写进代码、日志或提交到 git；.mesh-token 内容只告诉我本人。
4. 把输出的控制台地址和登录方式告诉我，并提醒我备份 .mesh-token 与 .ssh-master-key。
5. 若 verify 阶段报 BLOCKED，先等 30 秒用 curl 复查根路径和 /promo.html 的状态码与内容类型，
   传播延迟导致的误报不要重复部署。
```

## 添加设备

### Paseo 配对

1. 在目标设备安装并启动 Paseo daemon（版本注意见上）。
2. 在 daemon 侧生成配对链接（pairing offer）：链接里含 serverId、daemon 公钥和 relay 地址。**配对链接等于全权凭证**，不要发到公开渠道。
3. 平台「添加设备」→ 粘贴配对链接 → 可选填 Provider/工作目录 → 保存。添加后平台立即探测在线状态，在线点变绿 P 即通。
4. 换 daemon 或链接失效时，在设备编辑里粘贴新链接即可，不用删了重加。

### SSH

「添加设备」→ SSH：填主机、端口、用户，选密码或私钥认证，粘贴凭据。可用「测试连接」先探端口横幅（只验连通，不验凭据）。保存后在线点变绿 S。

### 双通道

编辑已有设备时，Paseo 与 SSH 两段都可填：给 SSH 设备补配对链接、给 Paseo 设备补 SSH 都行。双通时在线点纯绿，Paseo 不可用整轮自动切 SSH。

## 服务打开方式与预览 hash

- **路径** `/svc/<机器>/<端口>`：零配置，靠代理改写，复杂应用可能有兼容问题。
- **服务子域**：需自备通配域名（通配 DNS + 路由到 Worker），根路径完整体验。
- **预览 hash**：把 Cloudflare Pages 部署版本号地址 `https://<hash>.<平台主域名>` 映射到设备服务端口，根路径打开、无需外部域名 DNS。hash 是 Pages 每次部署生成的版本号，多部署几次即可攒多个。在「设置 → 系统设置 → 服务访问 → 预览hash域名」页签维护（与平台主域名、服务子域域名三页签切换），总开关默认关；同一 hash 同时只能一条启用；没有启用映射的 hash 打开平台面板；停用/删除映射即释放该预览链接。
  - 映射与服务记录双向 id 关联：关联服务时端口只读回显、服务改端口自动跟随，改 hash 服务侧自动看到。只填 hash 可提前录入未完成记录，之后在服务菜单选择关联补齐启用。
  - 配置一次 Cloudflare API Token 后可拉取部署记录复选批量添加。Token 只给最小权限：自定义令牌只添加 Account → Cloudflare Pages → Read，账号资源限定当前账号；不要用 Global API Key。Token 只存服务端，界面只显示掩码。
  - **自动分配**：服务页打开/复制菜单有自动分配入口，从部署记录未绑定的 hash 里挑最早部署的创建映射关联；已有 hash 直接用现有的。auto 记录带租约（默认 7 天可改，0=不回收），访问续期、过期懒回收；池满时默认抢占最久未访问的 auto 租约（可关），手动映射永不抢占/回收。
  - **失效清理**：hash 不在部署记录列表即自动移除并弹窗告知；没配 Token 或拉取失败时不清理。
  - 登录 Cookie 以 `Domain=.<平台主域名>` 种下，主站与 hash 子域共享，私密服务经 hash 打开免换票；`pages.dev` 是公共后缀，共享只到平台主域名层。
- **SSH 直连转发弊端**：服务端口必须公网映射；服务本身暴露公网，平台登录挡不住直连 IP:端口；源 IP 为 Cloudflare 出口；HTTPS 自签证书无法校验。
- **为什么部署两个**：Worker 是平台主体（API/Agent/隧道/前端）；Pages 前门提供 `xxx.pages.dev` 主域名与每次部署的 hash 子域，预览 hash 与 Cookie 父域共享都依赖它。只部署 Worker 也能用路径/子域入口，但没有 hash 方式。

## 常见问题

- **群聊一直排队**：先确认已配置 Agent 端点与模型、额度充足；运行记录页看失败原因。
- **设备显示离线**：Paseo 查 daemon 是否在跑、relay 是否可达；SSH 查端口映射/防火墙。添加/重新启用后平台会立即探测，不用等。
- **服务子域打不开**：确认域名池已配置、通配 DNS 已代理、端口标记的 allowed_domains 没把该域名排除；SSH 设备走直连转发，确认服务端口已做公网映射/防火墙放行。
- **换了部署机**：把 `.mesh-token`、`.ssh-master-key` 一起迁过去再部署。
- **界面是旧版**：PWA/浏览器缓存，强制刷新或清缓存。

## 开发

```bash
npm --prefix web ci
npm --prefix web run dev   # 前端开发，需同源 Worker 提供数据
python3 scripts/check-i18n.py   # i18n 门禁：1348 keys × 7 locales
```

目录：`worker/`（Worker API、云端 Agent、Paseo/SSH 引擎）、`web/`（控制台前端）、`deploy/`（部署脚本）、`skills/mesh-platform/`（Agent 手册）、`cli/`（命令行客户端）、`adapter/`（回滚备用本地 Adapter）、`docs/`（设计文档）。

## 许可证

[AGPL-3.0](LICENSE)。在线全文：https://www.gnu.org/licenses/agpl-3.0.txt
