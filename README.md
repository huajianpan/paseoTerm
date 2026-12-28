# PaseoTerm

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**一句话，多台机器并行干活。** PaseoTerm 是跑在 Cloudflare 上的多设备控制台：把电脑、服务器、NAS、手机等设备接入同一个 Web 界面，在群聊里指挥云端 Agent 跨设备执行任务，也可直接用网页终端、文件、服务转发与监控。界面支持简繁中文、英文、日文、韩文、法文、德文、俄文。

## 核心能力

- **群聊 Agent**：`@设备` / `@分组` / `@all` 指定目标，云端 Agent 分解指令、按设备扇出执行并汇总；自备 OpenAI 兼容端点与模型，权限模式与审批、硬拦截齐全。
- **终端**：多设备网页终端，命令提示、快捷项、稳定编号标签；termBot 在终端旁协助，可读写当前设备文件、查服务、调用快捷项与建定时任务。
- **文件**：多设备目录树、预览编辑、跨机传输，复制/剪切/粘贴快捷键与传输记录、桌面通知。
- **服务转发**：设备上的 Web 服务经子路径、服务子域、预览 hash 三种入口打开，公开/私密可控。
- **运维**：设备监控与告警、定时任务（通道不通自动换通的通道）、运行审计、配置备份。

## 三通道

同一设备可同时接入 Paseo、Kettu、SSH，优先级 P>K>S，整轮走一条通道、超时不重跑，在线点以 P/K/S 组合显示。三通道能力一致（终端/文件/服务转发），区别只在接入方式与网络前提。

| 通道 | 接入方式 | 网络前提 |
| --- | --- | --- |
| Paseo | 粘贴配对链接 | 中继穿透，内网可用 |
| Kettu | `kettu pair -y` 生成链接后立即粘贴（约 5 分钟有效） | 中继穿透，内网可用；官方中继需平台侧登录同一账号 |
| SSH | 主机、端口、用户与密码/私钥 | 直连，服务转发需服务端口公网可达 |

## 架构

```text
浏览器 / PWA → Cloudflare Worker + Durable Object（云端 Agent）→ Paseo / Kettu / SSH → 设备
                                          └→ D1（设备、会话与记录）
```

## 部署概览

完整部署分两部分：**Worker 是平台主体**（API、Agent、隧道、前端），**Pages 是前门**（提供平台主域名与预览 hash 入口）。只部署 Worker 也能用，少 hash 入口。

1. 准备 Cloudflare 账号，本机装 Python 3（含 requests）与 Node.js 22+。
2. 部署 Worker：`CF_ACCOUNT_ID='<账号ID>' CF_API_TOKEN='<令牌>' python3 deploy/deploy.py`（脚本建 D1、生成登录令牌与密钥文件、上传并自检；令牌与密钥文件妥善备份）。
3. 部署 Pages 前门并绑定 Worker，在系统设置填平台主域名。
4. 打开控制台，用部署生成的令牌登录，配置模型端点，添加设备即可。

细节以控制台内说明与 [Agent 手册](skills/mesh-platform/SKILL.md) 为准。

## 许可证

[AGPL-3.0](LICENSE)
