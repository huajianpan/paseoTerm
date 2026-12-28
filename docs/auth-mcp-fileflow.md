> **历史文档**。本文记录当时的分析，已被现行实现取代。现行口径见 [README](../README.md) 与 [Agent 手册](../skills/mesh-platform/SKILL.md)。

# paseoTerm 认证、MCP 与跨机文件流转 — 图文讲解

> 来源：2026-11-25 用户在群聊里要求“讲一下这个系统认证的 MCP 这一套到底具体是怎么工作的？@A 把文件交给 @B 都是怎么流转的？怎么识别？整个链路详细一点，有流程图，图文并茂”。当日在群里已口头讲过三段（认证认人 / MCP 机制 / @A→@B 文件链路），本文是落档版，并按 2026-11-25 晚的两次变更订正：① SSH 私钥等凭据路径的硬拦截已放开（回归审批制）；② 文件大小上限已改为系统设置（流式复制默认 512 MiB、附件/粘贴默认 64 MiB，0=不限）。
> 代码锚点：`worker/worker.js`（`copy_to_peer` 工具定义约 2219 行、审批分级约 2056 行、MESH_TOKEN 鉴权约 26/8241 行、streamMaxMb/attachMaxMb 约 2581/9469 行）。

---

## 一、paseoTerm 自己怎么认证、怎么“认人”

### 1.1 配对：链接里装的不是密码

每台 Paseo 机器接入靠**配对链接**，链接里只有三样东西（后续新增的 Kettu 通道同样以配对链接接入，并同样经 Noise IK 握手、中继只转发密文）：

| 链接内容 | 作用 |
|---|---|
| serverId | 这台机器的身份证（见 1.2） |
| daemon 公钥 | 握手时验明正身的依据 |
| relay 地址 | 密文往哪里转发 |

配对材料经 AES-GCM 加密存进 D1，**从不下发到浏览器、不进日志、不转发**。配对链接本质上就是全权凭证——这就是它从不落盘的原因。

### 1.2 握手：Noise_NK，握手本身就是认证

```mermaid
flowchart LR
    A[paseoTerm Worker<br/>拿着配对材料] -->|Noise_NK 握手<br/>用链接里的 daemon 公钥| B[目标机器 daemon]
    B -->|只有持有配对私钥<br/>才应答得上| A
    A -->|握手 + hello 通过| C[当作 owner 放行]
    R[Relay] -.->|只转发密文<br/>看不到内容| A
    R -.->|只转发密文| B
```

关键点：

- 这些 daemon 是**无密码**的——谁能完成握手 + hello，谁就被当作 owner 放行。
- Relay 在中间只转发密文，看不到内容。
- **serverId 是身份证，@名字只是外套**：所有消息、任务、终端、文件操作在内部流转时带的都是 serverId，名字只在两个地方出现——界面上给你看、以及解析你输入时用。@1 那台机器原来叫 ramosanny339、重配对后 serverId 都换了，在系统眼里那是“新的一台”，名字反而随便改。
- 网页和 API 那一侧的门是 **MESH_TOKEN**（请求头 `x-mesh-token`）。
- @vps44 这种 SSH 机器不走配对，靠专用密钥 `mesh_ed25519` + 主机指纹，是另一条并行的认证路。Kettu 机器走配对链接 + X25519 设备钥匙的 Noise IK 握手，经 Kettu 中继或直连，是第三种并行认证路径。

---

## 二、MCP 这一套到底怎么工作

先对齐概念：**vision-mcp 是标准 MCP；paseoTerm 里的云端 Agent 工具不是标准 MCP**，只是同一个“模型看清单、挑工具、带参调用”的思想。

### 2.1 标准 MCP（以 vision-mcp-server 为例）

```mermaid
flowchart LR
    M[模型 / MCP 客户端<br/>claude / pi / codex] -->|1. 拉起子进程<br/>stdio 管道 + JSON-RPC| S[vision-mcp-server]
    S -->|2. tools/list 自报工具清单| M
    M -->|3. 挑工具、带参调用| S
    S -->|4. 代持 env 里的 Key<br/>调外部 API| E[魔搭等外部服务]
```

要点只有三个：

1. **MCP 协议本身不管认证**：所谓“认证”就是客户端配置里写好的启动命令和 env 变量。Server 进程被拉起时从 env 拿到 Key，之后每次调用都是 server 代持 Key 去调外部 API——**模型全程不接触 Key，对话里也不会出现 Key**。
2. **工具清单是握手时自报的**：`tools/list` 回什么，模型才知道自己能用什么。一个 MCP server 能干什么，完全由它自报的工具定义决定。
3. **通信就是子进程的一根 stdio 管道里跑 JSON-RPC**，没有网络端口（本地型 MCP 的典型形态）。

### 2.2 paseoTerm 云端 Agent 的工具：同思想，不同实现

| | 标准 MCP（vision-mcp） | paseoTerm 云端 Agent |
|---|---|---|
| 工具从哪来 | server 自报 `tools/list` | Worker 内部定义的工具清单 |
| 通信 | 子进程 stdio + JSON-RPC | Worker 内部自有协议 |
| 认证 | env 代持 Key | 配对握手 / MESH_TOKEN（见第一节） |
| 执行前 | 无审批概念 | 审批门 + 硬拦截（破坏性命令等） |
| 工具举例 | 视觉类外部调用 | `run_command`、读/写文件、`delegate_task`、`copy_to_peer`、`read_tool_output` |

**把外部 MCP server 的工具正式注入给云端 Agent，是待办清单里还没做的一项。** 而每台机器上的辅 agent（claude / pi / codex）本身都是标准 MCP 客户端，各自可以挂 vision-mcp 这类 server——那是它们自己的配置，和 paseoTerm 不相干。

---

## 三、@A 把文件交给 @B：全链路

### 3.1 识别发生在三个层面

| 层面 | 怎么认 |
|---|---|
| **认人** | 你消息里的 @名字先被派发层解析成 serverId 才建任务；云端 Agent 那边更绕一点——指令正文里的 @ 会被系统剥掉，所以专门把你的**原话**注入它的上下文，再配一份“群内名册”（名字↔serverId 对照表），它才认得“把文件交给 @vps44”里的 vps44 是哪台 |
| **认文件** | 源靠“哪台机器 + 绝对路径”唯一定位；目标是“哪台机器 + 目标目录”，目录不存在自动逐级建 |
| **认完整** | 传完两边各算一次 sha256 对拍，一致才报成功（之前 100MB 级跨机复制就是这么验的） |

### 3.2 流转图

```mermaid
flowchart TD
    U[你在群里 @A：<br/>把 /home/x/xx.txt 复制到 @B 的 /xx/cc/ 和 @C 的 /xx/dd/] --> P[派发层：@名字 → serverId<br/>给每台目标各建一个 run<br/>原话注入 Agent 上下文 + 群内名册]
    P --> AG[云端主 Agent<br/>调 copy_to_peer 工具<br/>源=A + 绝对路径<br/>目标=B/cc、C/dd]
    AG --> AP{审批}
    AP -->|plan 模式| NO[直接拒绝]
    AP -->|ask 模式| CARD[整单一张审批卡<br/>源、大小、每个目标都列清]
    AP -->|bypass 模式| GO[直跑]
    CARD -->|你批准| GO
    GO --> T[传输：按机器类型分通道<br/>Paseo 机器走 daemon 文件协议（relay 只过密文）<br/>Kettu 机器走 Kettu 文件协议（中继/直连只过密文）<br/>SSH 机器走 SSH 连接]
    T --> S[单独 bulk 连接 + 字节级背压<br/>边读边写慢慢喂<br/>传大文件不饿死其它终端/exec]
    S --> V[两边各算 sha256 对拍<br/>一致才报成功]
    V --> R[结果逐腿回群<br/>哪台成了、哪台失败分开报<br/>离线那条腿秒失败，不拖垮整单]
```

### 3.3 规则与上限（当前状态，2026-11-25 晚已更新）

- **审批**：复制是高风险动作。ask 模式整单一张卡；plan 模式直接拒绝复制；bypass 直跑。
- **凭据路径**：2026-11-25 晚已按用户命令放开——`~/.ssh`、`.gnupg`、`.aws` 路径段和私钥文件名作复制源/目标不再硬拦，回归正常审批制（plan 禁、ask 出卡、bypass 直跑）。**仍保留拦截**、等用户裁决：`.paseo` 目录（daemon 配置，装着 paseoTerm 配对凭据）、`.mesh-token` 与 `.ssh-master-key`（paseoTerm 系统自己的密钥）、`/etc/shadow` 与 `/etc/passwd`。破坏性命令（`rm -rf /`、mkfs、关机类）的硬拦没动。
- **大小上限**（系统设置，Agent 设置全局区）：流式复制 `streamMaxMb` 默认 512，附件/粘贴 `attachMaxMb` 默认 64，填 0 表示不限；超限报错会写明当前上限和去哪调。协议层另有一个硬顶：paseo 缓冲写单条消息 16 MiB（设置页已注明，不是策略）。
- **群聊贴附件那条路仍是附件上限（默认 64 MiB）**，和流式复制（默认 512 MiB）不是一条通道。
- **时延提醒**：跨机复制批准后恢复执行靠定时扫，实测延迟约 5–10 分钟——功能正常，就是慢；嫌慢时再加即时唤醒。
- **单文件限制**：`copy_to_peer` 只复制单个文件，不支持目录；要传目录先在源机器用 `run_command` 打包成一个文件（如 tar），复制后再处理。

---

## 四、一句话总结

- **认证**：Paseo/Kettu 配对链接 → Noise IK 握手验明正身 → relay 只转发密文；serverId 是身份证，@名字只是外套。SSH 走独立密钥与主机指纹。
- **MCP**：协议不管认证（Key 在 env 里由 server 代持）、工具靠握手时自报、通信走 stdio 的 JSON-RPC；paseoTerm 云端 Agent 用的是同一思想、不同实现，且外部 MCP 注入仍是待办。
- **跨机文件**：@名字解析成 serverId → `copy_to_peer` → 审批卡 → 分通道 bulk 传输（背压防饿死）→ 两边 sha256 对拍 → 逐腿回群。
