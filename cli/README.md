# mesh — paseoTerm 终端客户端

`mesh` 是零依赖的 Node.js CLI，可查看设备、读取主会话消息和任务、发消息、传附件和实时聊天。建议使用 Node.js 22 或更新版本，以使用全局 `fetch` 和 WebSocket。

## 安装与配置

从仓库根目录执行 `./cli/mesh --help`。也可把仓库的 `cli/` 目录加入 `PATH`。

```sh
export PATH='<仓库绝对路径>/cli':"$PATH"
export MESH_URL='https://<控制台域名>'
```

| 变量 | 用途 |
| --- | --- |
| `MESH_URL` | paseoTerm 服务地址，支持 HTTP(S) 与 WS(S)。省略时使用 CLI 内置的 Worker 地址。 |
| `MESH_TOKEN` | paseoTerm 登录令牌。省略时依次读取 CLI 所在仓库根目录和 `~/workspace/paseo-mesh/` 下的 `.mesh-token`。 |
| `MESH_SSH_PEERS_FILE` | `peer add-ssh` 写入的本地配置路径，默认是仓库的 `adapter/ssh-peers.json`。 |

## 命令

| 命令 | 行为 |
| --- | --- |
| `mesh --help` / `mesh -h` / `mesh help` | 显示帮助。省略命令时也显示帮助。 |
| `mesh peers` | 列出设备及其 @ 名、在线状态、云端通道（Paseo/Kettu/SSH）和分组。 |
| `mesh log [-n N]` | 读取主会话最近的消息，按时间顺序显示。 |
| `mesh tasks [-n N]` | 读取平台最近的任务，显示设备、类型、状态和简要输入。 |
| `mesh send '<消息>' [--attach '<文件路径>' …]` | 发送消息。`--attach` 之后的参数都是附件路径。 |
| `mesh attach '<文件路径>' … ['@<设备名> <消息>']` | 将识别到的现有文件作为附件发送，附带文字可省略。 |
| `mesh repl` | 实时收发主会话消息。内置命令为 `/attach 文件… [文本]`、`/peers`、`/help`、`/quit` 和 `/exit`。Ctrl-C 也可退出。 |
| `mesh peer add-ssh` | 在 Adapter 宿主机写入本地 SSH 设备配置，见下一节。 |

`log` 和 `tasks` 的 `-n` 默认 `20`，取值限制在 1–200。普通消息走 `POST /api/messages`，由云端 Agent 处理。`@<设备名>`、`@all`、`@group:<分组名>` 和 `/exec` 由服务端解析。

CLI 附件先通过 WebSocket 传到设备，再发送含 `mesh_attach` 送达清单的消息。客户端每个文件上限为 64 MiB。通过设备 @ 名、`@all` 或 `@group:<分组名>` 指定接收目标。没有匹配的设备提及时，附件会发给所有在线设备。至少一个文件成功送达才会发聊天消息。

## Adapter SSH 配置

正常接入 SSH 设备使用控制台「添加机器」的云端直连配置。`peer add-ssh` 用于 Adapter 回滚场景，在 Adapter 宿主机运行，仅写入本地配置，独立于 `MESH_TOKEN`。

```sh
mesh peer add-ssh --name '<设备名>' --host '<SSH主机>' --user '<SSH用户>' \
  --key '<私钥路径>' --known-hosts '<known_hosts路径>'
mesh peer add-ssh --name '<设备名>' --host '<SSH主机>' --user '<SSH用户>' \
  --auth password
```

`--port` 默认 `22`，`--sandbox` 可设附件落点，默认远端 `~/paseo-mesh-files`。指定 `--auth password` 时 CLI 隐藏输入密码，Adapter 宿主机需提供 `sshpass`。省略认证参数时使用宿主机默认密钥或 SSH agent。Adapter 热加载本地 `0600` 配置文件后，可用 `mesh peers` 查看设备状态。
