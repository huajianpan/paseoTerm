# paseoTerm

paseoTerm 把 Paseo 和 SSH 设备接入同一个 Web 控制台。你可以在群聊中让云端 Agent 执行跨设备任务，也可以直接使用网页终端、文件工作台、定时任务和监控。

## 架构

```mermaid
graph TD
  UI[浏览器控制台 / PWA] -->|HTTPS 与 WebSocket| Worker[Cloudflare Worker]
  Worker --> Room[MeshRoom Durable Object / 云端 Agent]
  Worker --> D1[(D1 / 设备、会话与平台记录)]
  Room -->|Paseo relay| Paseo[Paseo daemon]
  Room -->|SSH 与 SFTP| SSH[SSH 设备]
```

平台只运行一个 Agent，由云端为主会话和各副会话分别维护上下文。Paseo 在线状态以云直连为主，SSH 设备由云端探测，`adapter/` 用于回滚备用。

## 开始使用

1. 打开部署输出的控制台地址，用部署时生成的 `MESH_TOKEN` 登录。默认入口 `/v2` 使用 24 小时浏览器会话 Cookie，侧栏可进入 `/classic`。
2. 在「添加机器」粘贴 Paseo 配对链接，或配置 SSH 主机、端口、用户和认证材料。配对材料与 SSH 凭据作为敏感数据加密存储。
3. 在「设置 → Agent → 端点与模型」配置 OpenAI 兼容端点并选择模型。
4. 直接在聊天里描述目标。`@<设备名>` 给 Agent 指定设备，`@group:<分组名>` 指定设备组，`@all` 指定所有设备。设备分组可在设备管理中编辑。

## 聊天与 Agent

- 普通聊天交给唯一的云端 Agent。集体指令在云端解析目标、按设备平台分解，再用 `run_on_peers` 扇出具体命令。原话留在云端。需要直接执行命令时，在明确目标后发送 `@<设备名> /exec <命令>`。
- 群聊输入区的「添加终端」可选当前设备范围内的已连接终端；消息会保存终端、设备、目录和最近输出上下文。云端 Agent 可用 `list_terminals`、`read_terminal` 和 `write_terminal` 管道工具。终端输入与设备命令使用相同审批和破坏性命令硬拦截规则。房间按会话缓存约 256 KiB 输出，读取默认最多 64 Ki 字符 / 2000 行；写入后等待上限 30 秒，均由 Worker 常量限制。
- 主会话和副会话独立保存上下文、摘要与 token 用量。「设置 → Agent → 连续会话」可设置 token 上限、提前轮换比例和上下文轮次上限。轮次上限默认 `0`，只按 token 轮换并生成交接摘要。设为正整数时，达到任一上限即触发轮换。两个上限均为 `0` 时，上下文持续增长。
- 群聊消息菜单提供「删除此条」和「回滚到此条」。两项仅对未摘要消息开放。单删只移除云端上下文中对应的这一半，另一半保留。回滚删除该消息及以后的消息，并截断云端上下文。已执行的命令、文件改动和审计记录会保留。云端运行中或删除范围涉及受保护批次时，操作会被拒绝。
- V2 群聊可对未摘要消息使用「从此条分支」，把此条及之前的记录和云端上下文复制为独立新会话。若分支点是提问，后续回复留在原会话。原会话及其收藏、任务和审批记录均保留在原处。原会话的云端 Agent 运行结束后才能分支。
- V2 会话抽屉按游标分页，每次读取 50 条，置顶会话优先；当前会话即使不在已加载页也会单独保底显示，归档列表可继续加载。消息搜索只在点击搜索图标或按回车时执行，单次搜索覆盖最近 20,000 条消息，结果按时间倒序分页；切换当前/全部范围会重新搜索。收藏抽屉仍为 30 条/页，已加载消息会显示准确的星标状态。
- V2 输入框设置可限制当前会话的 Agent 设备范围。默认允许全部设备。启用指定名单后，新接入的设备需要手动加入，清空名单即为纯云端聊天。分支继承范围，`@` 补全与路由取范围内的设备，审批无法扩大范围。收紧时可以同时执行 `/reset`。保留上下文时，Agent 仍可能记得之前读到的信息；全局记忆、旧笔记及此前的搜索结果中也可能含有范围外信息。
- 受限会话的 `http_fetch` 在初始请求和每次重定向前拒绝平台源站、范围外设备的已知地址、服务子域、`/svc` 路径，以及私有和保留地址。命令还会扫描范围外设备的已知标识；扫描属于纵深防御，不是绝对隔离。Worker 无法在实际连接前可靠验证 DNS 解析，DNS 重绑定仍有风险。范围内设备上的脚本、编码混淆及同网段直连仍可能绕过命令扫描。本功能限制平台工具的访问范围，不提供网络隔离。
- 副会话默认在最后一条用户消息超过 30 天后整删，主会话与置顶副会话豁免。「设置 → 系统设置」的 `conv_idle_days` 控制闲置天数，填 `0` 关闭。
- `/clear` 清除当前会话的 Agent 上下文和聊天记录，清空前需危险确认，清空后留一条提示。关联待审批、未消费通知或活动批次的消息受保护。`/reset` 只重置当前会话的 Agent 上下文，保留聊天记录。两条命令都在聊天输入框发送，当前会话有 Agent 任务运行时会被拒绝。
- `plan` 用于只读规划。`ask` 对命令和写文件逐次审批。`auto` 在配置的风险阈值内自动执行。`bypass` 直接执行允许的操作。严重风险平台操作仍需手打确认，硬拦截适用于所有模式。
- 聊天工作区的后台刷新只读取待审批项；最近审批历史只在打开「运行与审批 → 待审批」页时加载。Agent 运行和任务仍分别保持 active 与最近 50 条口径。
- 用户可以在聊天草稿插入保存的代码片段。图片或文档提取内容可随聊天发送，也可将原文件传到指定设备。Agent 的结构化回复支持把 `mesh_options` 渲染为可发送消息的按钮，把 `mesh_files` 渲染为可下载的文件。
- 在「设置 → Agent」管理记忆、`AGENTS.md`、`IDENTITY.md`、自定义技能和 MCP 服务器。常驻文档与已启用的技能注入云端 Agent 的系统提示。平台规程只读，远程 MCP 调用按高风险审批。工具及返回结构见 [Agent 手册](skills/mesh-platform/SKILL.md)。

## 设备与运维

- **文件与终端**支持多设备目录树、文件编辑与预览、跨机流式传输和多路网页终端。全屏终端页签菜单可打开当前目录树与 termBot；termBot 会话按终端隔离，只能读取当前终端输出并通过该终端输入通道发送命令，问答模式不会输入，代理模式可逐条确认。终端页「termBot 历史」保存对话到 D1；在线记录可继续使用原终端，失联记录可只读查看、删除，或确认后在原设备/新设备新开终端恢复。恢复时未确认命令标为跳过，不会自动执行。旧浏览器记录在首次打开历史时迁移；系统设置中的 termBot 保留期默认 30 天，设为 `0` 可关闭清理。
- **终端提示命令集**在「设置 → 系统设置 → 终端」管理。终端先显示历史与整行命令提示，再非阻塞加载 `/hint-catalog.json` 的 750 个根命令目录，合并 motty 风格引擎给出的子命令、参数和字面值提示；抑制规则命中时只回退旧候选。系统/运维、Windows、Git、Docker/K8s、前端、后端、AI CLI、数据库和网络工具可分别启停；自定义集合用 `{"name":...,"commands":[slim nodes]}` 格式，可在树形面板或源码 JSON 间双向编辑，旧版逐行命令会在读取时自动转换为目录。AI 可从关键词、公开链接（可多个）或资料文本生成同格式草稿，确认后才保存。
- **终端路径补全与会话历史**：路径参数或含 `/`、`~/`、`./`、`../` 的当前词，按终端起始目录（缺失时设备主目录）经现有只读文件列表接口防抖补全并缓存；目录补尾分隔符。历史候选按 peer + session 隔离，同设备持久历史只作为新会话的回退来源。
- **服务访问**允许登录用户通过 `/svc/<机器>/<端口>` 或配置好的服务子域直达监听端口。端口标记控制显示名称、入口路径、允许的映射域名和访客可见性。访客权限按端口标记、设备覆盖、全局默认解析。Paseo 端口访问依赖 daemon 的隧道能力，SSH 设备仍只使用主机直达链接。
- **定时任务**支持循环和一次性计划。命令在目标设备执行，定时 Agent 任务由云端 Agent 承接。
- **设备监控**按周期采集 CPU、内存和磁盘指标。控制台「监控」展示趋势和告警，可配置阈值及 Webhook。Agent 通过只读 `platform_query` 查看最新采样和未恢复告警。
- **备份**支持在已登录浏览器加密导出平台配置，导入前可以校验并预览。导入文件上限 16 MiB、最多 100,000 条。

### 服务子域映射

- 服务地址形如 `https://<设备名slug>-<端口>.<域名><入口路径>`。设备名先按小写、非字母数字折叠为 `-` 生成 slug；没有设备名匹配时再按端口标记名称唯一匹配。多义地址返回 409 并列出候选，无匹配或域名未获准返回 404。
- 「设置 → 系统设置 → 服务访问」维护有序域名池，默认 `0591.qzz.io`，顺序即链接优先级；同时维护平台主域名，默认 `paseoterm.0591.qzz.io`。域名池或平台主域名任何一个为空都会禁用子域入口，`0` 视为空项；解析、链接和换票全部读取这两项设置。
- 每个端口标记可限制 `allowed_domains`：缺省或 `null` 表示域名池全部域名，空数组表示不开放子域、只保留 `/svc`。链接按域名池顺序与允许列表求交集。
- 登录平台时，example 同注册域还会种 `mesh_svc` 父域 Cookie，仅用于服务子域和 `/svc` 私密端口，平台 API 不认它；平台自身的登录 Cookie 始终 host-only。`0591.qzz.io` 收不到该 Cookie，首次访问仍需主站换票并种 host-only 服务 Cookie。服务会话有效期 8 小时，短于平台 24 小时会话；登出会清除 `mesh_svc`。
- 私密端口的浏览器鉴权顺序为：host-only 服务 Cookie → `mesh_svc` 父域 Cookie → Bearer → HTML 换票跳转。非 HTML/API 请求在无凭据时返回 401 JSON，不跳登录页。公开端口保持免登录。
- 直连 `workers.dev` 伪造 `x-forwarded-host` 只能改变 Worker 的路由目标，不能跳过上述鉴权或放宽域名白名单，这是已知残余面；DNS 重绑定和范围内设备脚本等 SCOPE 残余风险仍然存在。

### D1 保留与用量

免费版 D1 每日额度为读 500 万行、写 10 万行，单库上限 500 MB。日额度在 UTC 午夜重置。D1KEEP 统计平台估算用量，读写保险丝默认在各自额度的 60% 提醒、80% 严重告警。

默认保留终态任务 14 天、定时任务副账 3 天、Agent 运行及步骤 7 天、完整工具输出 3 天、监控样本 7 天、告警、幂等回执、用量日桶和 termBot 记录各 30 天。正式 Cron 日志单独配置，默认 30 天。聊天消息保留期默认 `0`，关闭按天清理，会话闲置清理另行生效。

「设置 → 系统设置 → D1 保留与用量」提供当日用量、阈值、保留期和「立即清理」。手动清理按用户选择的项目与时间范围执行。Agent 的 `platform_query` 仅有查询权限。

## Cloudflare 部署

准备 Python 3 与 `requests`、Node.js 22 或更新版本（含 npm），并将 Cloudflare 账号 ID 和可编辑 Workers 与 D1 的 API token 分别注入 `CF_ACCOUNT_ID` 与 `CF_API_TOKEN`。命令中的尖括号内容是占位符。

```bash
CF_ACCOUNT_ID='<CF_ACCOUNT_ID>' CF_API_TOKEN='<CF_API_TOKEN>' python3 deploy/deploy.py
```

1. 脚本构建 `/v2` 资源并上传至 Workers Static Assets。随后创建或复用 D1 数据库，并应用 `worker/worker.js` 的 `SCHEMA`。
2. 脚本生成或复用部署机上的 `.mesh-token` 和 `.ssh-master-key`。更新部署保留这两个文件以延续登录和解密既有数据。
3. 脚本上传 Worker、配套模块与绑定，启用 `workers.dev` 入口。
4. `verify` 阶段检查 API 鉴权、构建版本、`/classic` 与 `/v2` 入口和前端子路由，并把结果写到 `deploy/verify-output.txt`。

### 服务子域代理

服务子域需要 Cloudflare 侧的薄代理配合，DNS、证书和代理路由不属于本仓库部署脚本：

- 为 `*.0591.qzz.io` 配置通配 DNS（橙色云代理），并把主入口 `paseoterm.0591.qzz.io` 及需要转发的服务子域路由到 `paseoterm-proxy` Worker。
- 代理应透传 HTTP 方法、请求体、查询串和 WebSocket，并设置 `x-forwarded-host` 为原始主机名、`x-forwarded-proto: https`。只转发 `<slug>-<port>` 形式（例如 `alpha-box-3000`）；其他 `*.0591.qzz.io` 子域继续指向原有站点，具体主机名路由优先于通配路由。
- mesh Worker 会再次用系统设置中的域名池校验主机名，然后解析设备、端口和 `allowed_domains`。代理层的放行不能替代 Worker 鉴权。
- 直连服务时，服务自身的 `Set-Cookie` 会改写到服务根路径并保持 host-only；mesh 自己的平台 Cookie、`mesh_svc` 和内部标记不会转发给服务。

API 客户端以 Cookie 为主。先登录并保存 Cookie jar；`0591.qzz.io` 服务子域会自动带上 `mesh_svc`：

```bash
curl -c /tmp/mesh.cookies -sS -X POST \
  https://paseoterm.0591.qzz.io/api/login \
  -H 'content-type: application/json' \
  --data '{"token":"<MESH_TOKEN>"}' >/dev/null
curl -b /tmp/mesh.cookies https://alpha-box-3000.0591.qzz.io/
```

`0591.qzz.io` 与主站不同注册域，仍走一次性换票。JSON 模式返回票据后，到服务主机 `/.mesh-auth` 换取该主机自己的服务 Cookie：

```bash
curl -sS -H 'Authorization: Bearer <MESH_TOKEN>' -H 'Accept: application/json' \
  'https://paseoterm.0591.qzz.io/api/dommap/ticket?host=alpha-box-3000.0591.qzz.io&next=/'
# 从返回的 ticket 继续，票据 60 秒内一次性有效：
curl -c /tmp/qzz.cookies \
  'https://alpha-box-3000.0591.qzz.io/.mesh-auth?ticket=<ticket>&next=/'
curl -b /tmp/qzz.cookies https://alpha-box-3000.0591.qzz.io/
```

Bearer 是备选，可直接请求私密服务子域或 `/svc`，不必换票：

```bash
curl -H 'Authorization: Bearer <MESH_TOKEN>' \
  https://alpha-box-3000.0591.qzz.io/
```

Bearer 是平台级令牌，泄露面等同于平台登录态；每端口独立令牌列为后续可选。票据和 `mesh_svc` 都复用现有 `MESH_TOKEN` 派生 HMAC，不引入新的硬编码密钥。

- cnb 推送统一使用 HTTPS 和 access token。部分环境的 SSH 22 端口出站受限。仓库 HTTPS 地址形如 `https://cnb.cool/<组织>/<仓库>.git`，用系统凭据管理器或 Git 提示提交 token。
- Cloudflare Worker 的文本变量一律声明为 `plain_text`，禁止使用 `secret_text`。D1、Durable Object 和静态资源使用各自的资源绑定类型。
- `SCHEMA` 必须是可原样执行的静态 SQL，禁止 `${}` 插值。`deploy.py` 静态抽取模板正文并原样应用。需要插值的 SQL 和迁移 DDL 放到 `ensureInit`。
- 消息删除和回滚依赖 `ensureInit` 中的 `conversations.context_summary_cursor` 迁移和消息删除触发器。`llm_settings.session_ctx_turns` 由同一入口迁移，既有配置默认取 `0`。升级验收可在测试会话验证轮次轮换、摘要保护和删除同步。

## 开发与分支

`web/` 使用 Vite、React 19、TypeScript 和 `@lobehub/ui`。常规 Web 开发需要同源 Worker 提供实时设备数据。

```bash
npm --prefix web ci
npm --prefix web run dev
node scripts/build-platform-skill.mjs
```

- `mock` 是纯前端演示分支，通过浏览器内的模拟 API 提供数据，可直接用 Vite 预览界面。
- `nocf` 是自托管分支，使用 Node.js 24+、SQLite 和 `server/main.js` 提供本地服务。

| 路径 | 内容 |
| --- | --- |
| `worker/` | Worker API、云端 Agent、Paseo/SSH 引擎与 `/classic` |
| `web/` | `/v2` 控制台 |
| `deploy/` | Cloudflare 部署、自检和设备导入脚本 |
| `skills/mesh-platform/` | Agent 手册源，经脚本生成 `worker/platform-skill.js` |
| `cli/` | 命令行客户端及其使用说明 |
| `adapter/` | 回滚备用的本地 Adapter |
| `docs/`、`archive/` | 历史设计和轮次记录 |
