> **历史文档**。本文记录当时的设计，已被现行实现取代。现行口径见 [README](../README.md) 与 [Agent 手册](../skills/mesh-platform/SKILL.md)。

# Paseo 多智能体群聊 + 批量执行 · MVP 方案

> 来源：2026-11-18 用户在分聊里的设想（多个 Paseo 拉进一个群、互相 @、主 Agent 召唤、批量执行命令）。
> 本机实测基准（2026-11-18 20:24 +08:00）：Paseo daemon 0.15.4 在跑（127.0.0.1:6767），
> `paseo host ls` 为空（还没注册过任何 peer），`daemon.mcp.injectIntoAgents = true`，
> serverId `srv_yQkgP0HbFzXl`（见 ~/TOOLS.md）。muse provider 因指纹不匹配仍不可用——注册表要如实上报各机可用 provider，别派活给起不来的模型。

## 结论先行

不用 fork Paseo 源码。Paseo 已有约 60–70% 地基（远程注册 `paseo host add`、
跨机 `--host` 调用、单机内 MCP 召唤子 Agent）；缺的是一个很薄的**群聊总线层（paseoTerm Router）**。
不做两两互联（N(N-1) 条配对、凭证到处分发、易死循环），做**逻辑全互联、物理星型**：
每个 Paseo 只向 Router 注册一次，@ 与批量都走总线。

## 架构

```
你 / 集中群聊界面（一个房间，@所有人）
            │
   paseoTerm Router（新做，Node 小服务：SQLite + WebSocket）
   注册表 · @解析 · 消息总线 · 任务账本 · 防环/限流 · 批量引擎
      ┌──────┬──────┴──────┬──────┐
   Adapter Adapter     Adapter Adapter
      │        │           │        │
   Paseo A  Paseo B     Paseo C  主 Paseo（本机）
```

- **Adapter**：每台机一个，不改 daemon。用 `@getpaseo/client` SDK 或 CLI `--host` 模式，
  把群消息翻译成 `run`（新建 Agent）或 `send`（续已有 Agent），再把 `logs/status` 流回群里。
- **主 Agent**：不是某个 Paseo，是 Router 上一个常驻编排 Agent，多拿一组 `mesh_*` MCP 工具：
  `mesh_list_peers / mesh_send(@谁, 内容) / mesh_spawn(@谁, 任务) / mesh_status(任务)`。
  普通 Agent 也拿同一组工具，所以“两两互相召唤”在体验上成立，实际全走总线。
- **群聊语义**：每条消息带 `{room, from, mentions[], task_id, parent_id}`；
  被 @ 才唤醒，没 @ 只落账本不烧 token；召唤链 hop 上限 3 跳 + 任务预算，防互相 @ 死循环；
  权限请求（permit）统一弹回群主确认；每个任务在目标机上用独立 worktree/workspace 跑；
  跨机不假设共享文件系统，只传摘要 + 产物链接/补丁。

## 批量执行（两种，要分清）

1. **批量 Agent 命令（给任务）**：`@all 把当前仓库的测试跑一遍，汇报失败项`。
   Router fan-out：对每个目标 daemon 调 `paseo --host <对方> run "<prompt>"` 并行起 Agent，
   拿着一批 agentId 去 `wait / logs / status` 收结果，fan-in 成汇总表回群：哪台成功/失败、耗时、点进去看全文。
   Paseo 原生 `run/send` 一次只对一个 `--host`，这层必须由 Router 补。
2. **批量 Shell 命令（给指令）**：`@all exec "docker ps; df -h"`。
   Paseo 没有一次性 exec 接口，只有交互式终端（`terminal create` + `send-keys` + `capture`），
   可包装成 `命令; echo __DONE_$?` 抓输出和退出码（能用，但有终端杂讯）。
   更干净的走法：机器本来就能 SSH 连的话，Adapter 直接 SSH exec，拿干净 stdout/stderr/退出码；
   Paseo 只管 Agent 那条线。批量运维推荐 SSH 通道，终端通道当兜底。
   （后续新增的 Kettu 通道同样提供 exec、文件与终端能力；现行三通道统一按 Paseo>Kettu>SSH 降级。）
   预置脚本还有第三条路：`paseo script start <name>` 批量启停各机 `paseo.json` 配好的脚本。

## 批量引擎必须定死的规则

- 目标集可命名：`@all`、`@group:xxx`、按标签/能力筛选（如“只发给有 codex 的在线机器”），执行前先预览展开名单；
- 模板变量：`{{host}} {{cwd}} {{serverId}}`，一份模板多机跑；
- 三种模式：并行（默认，并发上限如 5 台）、滚动串行（一台失败就停，适合升级类）、
  Map-Reduce（并行跑完，主 Agent 汇总对比、指出哪台结果不一致）；
- 部分失败是常态：失败的单独列出、一键只重试失败的几台；每台带超时，超时标超时不拖死整批；
- 危险命令二次确认：`rm`、重启、删容器这类先弹“将在这 N 台执行 X”给群主确认，查询类直接跑；
  全程留 `batch_id` 审计账，群里随时能查、能一键停掉整批（对每个子 Agent 调 `stop`）；
- 定时批量：模板可挂定时（如每天早上 `@all` 巡检一次），复用 Paseo 自身 `schedule` 或 Router 的 cron。

## 安全先行

- 配对链接按密码对待，只进 Router 的保险库，不互相分发；凭证只留在各自 Adapter 里。
- 每台 daemon 的 provider 可用性不一样，注册表如实上报。

## 落地三步

1. **MVP（建议先走这步，不 fork）**：一个 Node 小服务做 Router + 极简群聊网页 +
   每台机一个 `paseo-mesh` MCP 注入给 Agent。先拿 2–3 台验证：
   群里 `@B 修一下这个 bug` → B 真起 Agent 干活 → 结果回群 → A 能接着 `@A 复查`；
   再验证一批 `@all` 任务和一条 `@all exec` 查询。
2. **验证后再决定要不要深入**：真要原生体验，再 fork `getpaseo/paseo`
  （`packages/server` 加 Room 实体、`packages/protocol` 加群消息协议、客户端加群聊 UI），
   或走已有的 `paseo plugin` 插件位。先 fork 的代价是长期跟上游合并，0.15.x 还在快速迭代，不划算。
3. **再谈规模**：N 台稳定跑通后再加分组、定时巡检、Map-Reduce 汇总。

## 还等用户定的事（动手前要先确认）

1. 先做 MVP 还是直接上批量？批量放第几期？（仍未定）
2. 参与的第一批是哪 2–3 台 Paseo（把访问链接/地址给我）？（仍未定，其余已定见下）
3. ~~各机之间能不能 SSH 互通~~ → 2026-11-19 用户确认：可以，互相 SSH、互相传文件。
4. ~~群聊界面~~ → 2026-11-19 用户确认：可以聊天（网页群聊，见 v2）。

## 第一批 peer 实测与注册（2026-11-19 已完成）

用户给的两个访问链接已解码、实测并注册进本机 daemon（`paseo host add`，链接本身不落盘、不入记忆）：

| peer | serverId | relay | 实测 | providers（provider ls） | 备注 |
|---|---|---|---|---|---|
| A | `srv_o8CtnstfictY` | 自建 `paseo.351152.xyz:443` | CLI 直连通（首连超时、重试即通；有 1 个已关闭 Agent：codex/gpt-5.5，cwd `E:\ubuntu\app`，疑似 Windows 机）；但原生 host 注册报 `unsupported_capability`（"Update the destination daemon to use connected hosts"）——A 的 daemon 版本偏旧，不支持 connected-hosts，需在 A 机上升级 Paseo 后原生注册才在线；paseoTerm 的 Adapter/CLI 路线不受影响，现在就能派活 | claude / codex / copilot / opencode / pi / codebuddy-code 可用，omp 禁用 | registrationId `hst_e83b74af-1f88-49ad-9ca5-43f7e69f5c11`（status: error，见左） |
| B | `srv_iKia7rXG1fnD` | 官方 `relay.paseo.sh:443` | 通（Agent 列表为空），原生 host 注册 **online**；但 2026-11-19 深查：provider 加载完成后**全部 unavailable/error**（claude/codex/pi/opencode/copilot unavailable，muse/agy 不在 PATH）——daemon 是空壳，需在 B 机装好并登录至少一个 Agent CLI 才能真正派活 | 仅“已配置”：claude / codex / copilot / opencode / pi / antigravity / muse（当前均不可用） | registrationId `hst_36f33216-04d0-47df-bbf5-114e4202d8f4` |
| 本机 | `srv_yQkgP0HbFzXl` | 官方 relay | 本地 daemon | claude / codex / opencode / pi 可用，muse 不可用（指纹不匹配） | 枢纽/注册方 |

经验：经 relay 的首连经常超时一两次（本机 VM 出站直连慢），重试即可通——Adapter 必须内置重试+连接预热，不能把首连超时当离线。
派活冒烟（2026-11-19）：本机 peer 全链路实测通过（`paseo run --provider pi` → wait → logs，Agent 回复含主机名 htch-runtime + MESH_OK；中途发现本地 API 门面随 VM 替换停了，重启 server.py 后通过）。B 因无可用 provider 派不了活（见上表）。paseoTerm MVP-1 代码已建成（worker/ + adapter/ + test-harness 26/26 通过），部署卡在 Cloudflare 凭据：Secure Vault 里存的 CF token 已失效（403/9109），deploy/deploy.py 幂等，凭据修好重跑即完成。
补测（2026-11-19，用户要求）：把 A 的 offer 里 relay 换成官方 `relay.paseo.sh:443`（serverId/公钥不变）连了 3 次，全部超时不可达——A 的 daemon 只连它自己配置的自建 relay，没有同时挂在官方 relay 上，所以官方路径走不通；要走官方必须在 A 机上改 daemon 的 relay 配置并重新生成 offer（会断开它现在的自建 relay 路径）。paseoTerm 不受影响：Router 按注册表里各自的 relay 分别连接即可，不要求统一 relay。构造出的临时 offer 已删除，未注册成死条目。
两台的 label 暂用 serverId，等用户告知各是哪台机器再改成 @名字。

## v2 更新（2026-11-19，用户补充：聊天 + SSH 互通 + 文件互传 + EdgeSSH 上 Worker）

用户指定借鉴 aozorae/EdgeSSH（Apache-2.0，基于 Cloudflare Workers 的 WebSSH 工作台，
含主机管理、AES-256-GCM 加密存 D1、SFTP 文件管理、进程监控、CLI/Agent 调用），
把 SSH 功能做到 Worker 上。据此架构调整：

- **Router 从 Node 小服务改为 Cloudflare Worker**（与 SSH 模块同一个 Worker）：
  群聊房间用 Durable Object 承载（借 EdgeSSH 每会话一个 DO 的模式），
  注册表/任务账本/聊天记录存 D1，文件互传的中转产物存 R2。
  原 Node 方案作废，VM/NAS 不再当 Router 宿主。
- **借 EdgeSSH 的部分**：`src/ssh` 的 SSH 协议实现（SSH 2.0/PTY/密码+Ed25519/RSA/ECDSA）、
  DO 会话管理 + Cloudflare TCP Sockets 出站连接、凭据 AES-256-GCM 加密存 D1 + 密钥链、
  首次连接 Host Key 指纹确认、SFTP 文件管理、其 CLI 模式（`edgessh exec "主机" -- 'cmd'` /
  `edgessh get` 按需连接、用完断开、带超时和输出上限）→ 对应我们的批量 exec API 与 paseoTerm 工具。
  不借：地球可视化、HTTP 端口转发（一期不做）、单管理员以外的东西（它本就 single-admin，正合个人用）。
- **三种 SSH/文件通道，分工要分清**（Kettu 是后续新增的第三类设备通道，同样提供 exec、文件与终端能力，走 `core:forward` 做服务转发）：
  1. 人用 WebSSH：你在群聊网页里点任意一台 peer，直接开 EdgeSSH 式终端/SFTP（Worker 直连目标 SSH）；
  2. Agent 批量 exec：Router 调 SSH exec（公网可达的主机走 Worker 的 EdgeSSH 通道；
     只有局域网地址的主机走它本机 Adapter 在内网执行后回报）；
  3. Agent 之间传文件：能直连 SSH 的两台之间由源端 Adapter 直接 rsync/scp/SFTP（大文件、不过 Worker）；
     跨网/不直连时走 R2 中转（A 上传 → B 下载，带 TTL 自动清理）。
     新增 paseoTerm 工具：`mesh_exec(@谁|@all, cmd)`、`mesh_send_file(@谁, 源路径, 目标路径)`、`mesh_fetch_file(...)`。
- **EdgeSSH 的硬限制（已核 README，必须如实面对）**：
  - Worker 的 TCP Socket + SSRF 防护只允许**公网地址**：纯局域网主机（如 NAS 192.168.x）
    Worker 直连不到，必须靠本机 Adapter 兜底，或给该机开公网 SSH / cloudflared 隧道（开公网需用户单独点头）；
  - 不支持 ProxyJump、SSH Agent、加密私钥、SCP（只有 SFTP）；单文件下载上限 64 MiB、上传 2 GiB 分块、无断点续传
    → 大文件一律走 peer 直连 rsync，不走 Worker；
  - 信任边界：Worker 是真正的 SSH 客户端，凭据会在 Worker 内存里明文出现，不是端到端网关
    → 只部署在用户自己的 Cloudflare 账号，目标机给最小权限的专用 SSH 用户；
  - Single-admin、无多成员权限模型 → 群里的权限仍由 paseoTerm 自己的 permit/确认流程管，不指望它。

## 2026-11-19 fix round（上线后第一轮修复，代码已完成、待部署）

用户实测反馈三件事：改名、界面丑、@ 离线 peer 和 `@all /exec` 没反应。本轮修复：

- **改名**：@local → @muse、@peer-a → @a、@peer-b → @b（种子 + `deploy/rename-peers.sql`
  改线上存量行，幂等；分组按 serverId 不受影响）。
- **"没反应"根治**：离线 peer 的 task 不再无限 queued——派发时不在线直接终态
  `skipped`；每个 task 到终态立刻以该 peer 名义发 per-task 结果消息（不再等整批）；
  180 秒未出结果的 task 被清扫为 `timeout`（发消息/读 tasks/adapter 连接时触发），
  批次必然能 fan-in；在线判定改为标志 + last_seen 90 秒新鲜度双条件，adapter ping
  刷新 last_seen（20 秒节流），adapter 75 秒无 pong 强制重连治半开连接。
- **/exec 解析**：独立 `/exec` 词元在任意位置都算 exec（`@b /exec ls`、`/exec @a ls`、
  `@all /exec ls` 等价）；无目标的 `/exec ls` 不执行、Router 发说明消息。
- **界面重做**：深色现代聊天 UI（peer 卡片+呼吸在线点、消息气泡、结果卡片、
  系统通知居中、执行中状态条、最近任务列表），仍是 worker.js 单文件内嵌。
- 测试：test-harness 57/57 通过（输出见 fix-output.txt）。

## 2026-11-20 phase 2（代码已完成、待部署）

用户追加四项：界面换 Cloudflare 官方 UI 风格、完善终端、文件传输三方向。

- **UI**：先核实过——Cloudflare 官方组件库是 Kumo（`@cloudflare/kumo`，
  React 19 + Base UI + Tailwind，npm 子路径导入 + 构建步），旧 cf-ui 亦为
  React 且已停维；两者都没有可单文件嵌入的 CDN 发行版，**故未用任何组件库**，
  改以纯 CSS 设计令牌复刻 Cloudflare 控制台设计语言：Inter 字体、CF 橙
  `#F6821F`、深色面 `#1D1F20/#242628/#191B1C`、边框 `#383A3C`、4px 圆角、
  橙色聚焦环、CF 风格徽章/ chips。页面结构改为侧栏常驻 + 群聊/终端/文件
  三页签（同页切换不刷新）。终端用的 xterm.js 是浏览器侧 CDN（jsdelivr），
  加载失败有简易控制台回退。
- **终端**：不走 EdgeSSH/Worker 直连 SSH（那仍留作后续 `/ssh/*`），而是走
  既有 adapter 通道：浏览器 ↔ DO ↔ adapter 的 `term_*` 消息按 sessionId
  路由（open/input/output/close/error），每 peer 上限 4 会话；adapter 侧
  与 /exec 共用 `ALLOW_EXEC=1` 门控，POSIX 用 util-linux `script` 给真
  PTY（否则管道 shell），Windows 用 powershell.exe，输出 50ms 合并，
  断线/关闭杀进程树。
- **文件传输**：与原方案的取舍——一期**不用 R2 中转**，改走 DO 内存流式
  中继（分块转发、绝不落盘，零存储配额占用；64 MiB 上限与 WS 帧大小
  天然契合，超大文件仍应走 peer 直连 rsync，那是后续的事）。三方向齐备：
  本地→多 peer 扇出（同一份流复制给每个在线目标，离线目标立即 skipped）、
  peer→peer、peer→浏览器下载。协议 `file_begin/pull/meta/ready/start/
  chunk/ack/end/done/error`，块 192 KiB、每接收方 4 块流水线窗口（按
  累计 ack 推进，死掉的接收方被剔除、不拖累其余），接收端在 end 时校验
  字节数 + sha256，不符删半成品。adapter 侧沙箱 `MESH_FILES_DIR`
  （默认 `~/paseo-mesh-files`）管住读写两侧：绝对路径与 `..` 逃逸一律
  拒绝，入站重名自动加后缀。
- **测试**：harness 87/87（旧 57 全保留）。为此 harness 引入 Node 侧
  WebSocketPair/Response-101 polyfill，让**真 DO + 真 adapter core** 在
  进程内对跑：终端 ALLOW_EXEC 回绝文案、真 shell 执行（计算型标记验证）、
  DO 终端路由/离线/会话上限、浏览器→peer 哈希一致落地、多目标扇出 +
  离线跳过、64 MiB 上限、peer 互传与 peer→浏览器下载哈希一致、源端
  沙箱逃逸被拒，都覆盖到了。输出见 phase2-output.txt。
