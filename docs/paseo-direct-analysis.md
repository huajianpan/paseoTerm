> **历史文档**。本文记录当时的分析，已被现行实现取代。现行口径见 [README](../README.md) 与 [Agent 手册](../skills/mesh-platform/SKILL.md)。

# Paseo Web 客户端协议分析：paseoTerm 云端直连 Daemon 可行性

分析对象：https://github.com/getpaseo/paseo （浅克隆于 ~/workspace/paseo-upstream，版本 0.17.3）
方法：只读代码分析，未运行任何上游代码。日期：2026-11-23。

## 结论先行

**有条件可行。** 官方 web 端（app.paseo.sh）与 CLI、桌面端共用同一套客户端协议栈
（`@getpaseo/client` 的 `DaemonClient`），它对 daemon 的全部操作都跑在一条
WebSocket 会话协议上；经 relay 时外面再包一层端到端加密（Noise NK）。
这套协议没有任何浏览器专属依赖：传输是标准 WebSocket、加密是纯 JS 的
@noble 实现、消息是 JSON。因此把"客户端"搬进 Cloudflare Worker/DO 在协议
层面成立，与已落地的 EdgeSSH 引擎是同类工程。条件与风险见第 5 节。

---

## 1. 连接建立

### 配对链接解析出什么

`packages/protocol/src/connection-offer.ts`：`parseConnectionOfferFromUrl()`
解析 `https://app.paseo.sh/#offer=<base64url(JSON)>`，载荷是
`ConnectionOfferV2`：

| 字段 | 含义 |
| --- | --- |
| `v: 2` | offer 版本 |
| `serverId` | daemon 的稳定标识（按 PASEO_HOME 作用域），同时就是 relay 的 session 标识 |
| `daemonPublicKeyB64` | daemon 的 X25519 静态公钥（base64），来自 daemon 的 `$PASEO_HOME/daemon-keypair.json` |
| `relay.endpoint` | relay 地址，默认 `relay.paseo.sh:443` |
| `relay.useTls` | 是否 wss |
| `minimumSecurityMode: "protected"`（可选） | daemon 强制受保护模式时出现，客户端首连即 pin |

注意：offer 里**只有 daemon 的公钥，没有任何客户端私钥/共享密钥**。
另有等价的文本形式 `relay://<endpoint>/<serverId>?key=<公钥>&ssl=&security=&password=`
（`packages/protocol/src/daemon-endpoints.ts` 的 `parseRelayConnectionUri()`），
CLI 的 `--host` 与存档 host 都用这套语法（`packages/protocol/src/host-target.ts`
的 `parseHostTarget()` 把配对 URL / relay:// / tcp:// / unix:// 统一成连接目标）。

### 连到哪、握手流程

`buildRelayWebSocketUrl()`（daemon-endpoints.ts）拼出客户端连接：

```
wss://relay.paseo.sh:443/ws?serverId=<serverId>&role=client&v=2
```

relay 协议 v2 的三类 socket（`packages/relay/src/cloudflare-adapter.ts`
文件头注释与 `packages/relay/src/types.ts`）：

- daemon 侧：一条常驻**控制 socket**（`role=server`，无 connectionId，
  daemon 主动外拨到 relay，因此 daemon 在 NAT 后无入站也能被连）；
- 每个客户端连接：relay 给它分配一个 `connectionId`，通知 daemon 控制
  socket，daemon 为该连接再开一条**数据 socket**（`role=server&connectionId=…`）；
- 客户端 socket（`role=client&connectionId=…`，relay 分配后多路复用）。

relay 只按 (serverId, connectionId) 把帧在客户端 socket 与对应的 daemon
数据 socket 之间**原样转发**（types.ts 注释："Messages are forwarded
bidirectionally without modification"）。它唯一的"参与"是运维性的：
替换关闭码（daemon 侧 close 到客户端只见 1012）、控制 socket 失活时
nudge/强关促重连、客户端先到时缓冲最多 200 帧。它不参与认证、看不到
明文（见第 2 节）。

daemon 侧接法：数据 socket 先过
`packages/server/src/server/websocket/secure-relay-ingress.ts` 的
`admitSecuredRelaySocket()`——在裸 socket 上跑完 E2EE 握手（15 秒超时），
再把加密后的 socket 交给会话准入（session admission）。

### daemon 如何"认"这条连接（准入）

两层：

1. **E2EE 握手**（第 2 节）：证明对面是持有该 daemon 公钥对应私钥的
   daemon（对客户端而言）；客户端在 Noise NK 中是匿名的。
2. **应用层 hello + 准入**：加密通道打开后，客户端发第一条会话消息
   `hello`（`packages/client/src/daemon-client.ts` 的 `sendHelloMessage()`）：
   `{type:"hello", clientId, clientType, protocolVersion:1, auth?, capabilities, appVersion?}`，
   其中 `auth` 可为 `{kind:"password", password}` 或本地连接用的
   `{kind:"localCredential", token}`。daemon 侧准入逻辑在
   `packages/server/src/server/session-admission-auth.ts`，全文 32 行，
   结论很硬：**daemon 没设密码时，任何完成握手并发出 hello 的客户端直接
   以 principalId "owner" + OWNER_PERMISSIONS 准入**；设了密码才校验
   hello 里的密码（bcrypt 比对）或 local credential。拒绝时回
   `hello.rejected`（reason: password_required / incorrect_password /
   incompatible_protocol）。

推论（安全上重要）：**在默认无密码配置下，配对链接就是全权 bearer
凭证**——serverId + daemon 公钥 + relay 地址三者齐了，任何人都能完成
Noise NK 并以 owner 身份准入。这与 paseoTerm 现行"配对链接绝不落盘/转发"
的纪律完全一致；区别只是现在这份凭证存在 Adapter 所在 VM 的
hosts.json 里，将来要存在 D1 里（见第 5 节存储方案）。

准入后 daemon 回的第一条会话消息是 `server_info` 状态
（`ServerInfoStatusPayload`，messages.ts:3966）：`{status:"server_info",
serverId, hostname, version, protocolVersion, features{…能力开关…},
capabilities}`——这就是 `paseo host inspect` 展示信息的来源。

## 2. 加密

客户端↔daemon **端到端加密，relay 看不到明文**。两种构造
（`docs/relay-endpoint-security.md` 为权威说明，代码
`packages/relay/src/secure-channel.ts` 的 `openClientSecureChannel /
openDaemonSecureChannel`）：

| 模式 | 构造 | 重放保护 |
| --- | --- | --- |
| `legacy` | X25519 + NaCl box（随机 nonce） | 无 |
| `protected` | `Noise_NK_25519_ChaChaPoly_SHA256`（Noise rev 34） | 计数器 nonce + daemon 每次新鲜临时密钥 |

- protected 模式细节：prologue 为 ASCII `paseo-relay-e2ee/1`；原语全部用
  @noble（`@noble/curves` x25519、`@noble/ciphers` ChaCha20-Poly1305、
  `@noble/hashes` SHA-256/HMAC），Noise 状态机是仓库自研实现
  （`packages/relay/src/noise/`，带第三方测试向量）。NK 模式中 daemon 的
  静态密钥就是配对链接分发的那把——**没有第二套身份**；客户端每连接
  生成临时密钥对（`-> e, es`），daemon 回 `-> e, ee` 后 split 出双向
  cipher state。
- 握手消息借道 legacy 的 JSON 外壳：客户端
  `{type:"e2ee_hello", key:<legacy临时公钥>, capabilities, protected:{v:1, message:<base64 Noise msg1>}}`，
  daemon 回 `{type:"e2ee_ready", protected:{v:1, message:<base64 Noise msg2>}}`。
  客户端每秒重发 hello 直到收到 ready；hello 不同即关连接（防转录错配）。
- 记录层（`packages/relay/src/protected-records.ts`）：每个应用帧切成
  ≤65513 字节的块，每块一条 Noise transport 消息，线格式
  `(u16 BE 密文长 || 密文)+`，块内含 `kind(1)||flags(1)||totalLength(u32 BE)`
  元数据（在密文内）。文本记录以 base64 放进 WS 文本帧；协商了
  `binaryCiphertext` 时二进制记录走 WS 二进制帧。
- 协商与防降级：daemon 在每个会话的 server_info 里广播
  `features.relayProtectedSecurity: true`；若客户端最终只协商到 legacy
  却发现对端支持 protected，客户端在准入前主动以 4002 关闭
  （`daemon-client-relay-e2ee-transport.ts` 的降级检查）。app 会把某个
  daemon 公钥 pin 到 `minimumSecurityMode:"protected"`（首次 protected
  握手后或 offer 携带时）。daemon 侧开关
  `daemon.relay.requireProtectedSecurity`（默认关）打开后拒绝一切
  legacy 客户端（1008）。
- 密钥派生小结：长期材料只有 daemon 的 X25519 静态密钥对（daemon 侧存
  `daemon-keypair.json`，公钥进 offer）；会话密钥由 Noise 握手从
  (客户端临时私钥, daemon 静态公钥) 协商产生，无额外口令派生。客户端
  侧不保存任何长期秘密（clientId 只是个标识字符串，不是凭证）。

**对 paseoTerm 的含义**：DO 里的客户端只需要实现/移植 protected 一条路径
（paseoTerm 的三台 daemon 都是当前版本，均广播 relayProtectedSecurity；
且可以一开始就 pin protected，拒绝 legacy，反而比官方客户端的历史
包袱更简单）。legacy 代码（`encrypted-channel.ts`，579 行）可以不移植。

## 3. 请求协议

### 帧与会话层

- 传输帧：WS 文本帧承载 JSON，二进制帧承载二进制通道（见下）。
  relay 路径上单条 WS 消息上限 32 MiB
  （`packages/protocol/src/websocket-message-limit.ts`：
  `MAX_RELAY_WEBSOCKET_MESSAGE_BYTES = 32*1024*1024`；直连 100 MiB），
  应用层另有 ChunkedTransport 按帧上限分片
  （daemon-client.ts 中 `frameBytes` 默认 32 MiB）。
- 会话信封：除 `ping`/`pong` 等少数顶层帧外，应用消息统一包成
  `{type:"session", message:{…}}`（daemon-client.ts `sendSessionPayload()`；
  入站同理由 `validateWSOutboundMessage` 校验后取 `.message` 分发）。
- 风格：**请求/响应（requestId 关联）+ 服务器推送事件**的混合。
  请求消息多为扁平命
...[truncated 6593 chars]
