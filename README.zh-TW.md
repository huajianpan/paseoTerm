# PaseoTerm

[簡體中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**一句話，多台機器並行幹活。** PaseoTerm 是跑在 Cloudflare 上的多設備控制台：把電腦、伺服器、NAS、手機等設備接入同一個 Web 介面，在群聊裡指揮雲端 Agent 跨設備執行任務，也可直接用網頁終端、檔案、服務轉發與監控。介面支援簡繁中文、英文、日文、韓文、法文、德文、俄文。

## 核心能力

- **群聊 Agent**：`@设备` / `@分组` / `@all` 指定目標，雲端 Agent 分解指令、按設備扇出執行並彙總；自備 OpenAI 相容端點與模型，權限模式與審批、硬攔截齊全。
- **終端**：多設備網頁終端，命令提示、快捷项、稳定编号标签；termBot 在終端旁协助，可读写当前设备檔案、查服务、调用快捷项与建定时任务。
- **檔案**：多設備目錄樹、預覽編輯、跨機傳輸，複製/剪下/貼上快捷鍵與傳輸記錄、桌面通知。
- **服務轉發**：設備上的 Web 服務經子路徑、服務子網域、預覽 hash 三種入口開啟，公開/私密可控。
- **維運**：設備監控與告警、定時任務（通道不通自動換通的通道）、執行稽核、設定備份。

## 三通道

同一設備可同時接入 Paseo、Kettu、SSH，優先級 P>K>S，整輪走一條通道、逾時不重跑，在線點以 P/K/S 組合顯示。三通道能力一致（終端/檔案/服務轉發），區別只在接入方式與網路前提。

| 通道 | 接入方式 | 網路前提 |
| --- | --- | --- |
| Paseo | 貼上配對連結 | 中繼穿透，內網可用 |
| Kettu | `kettu pair -y` 產生連結後立即貼上（約 5 分鐘有效） | 中繼穿透，內網可用；官方中繼需平台側登入同一帳號 |
| SSH | 主機、連接埠、使用者與密碼/私鑰 | 直連，服務轉發需服務連接埠公網可達 |

## 架構

```text
瀏覽器 / PWA → Cloudflare Worker + Durable Object（雲端 Agent）→ Paseo / Kettu / SSH → 设备
                                          └→ D1（設備、會話與記錄）
```

## 部署概覽

完整部署分兩部分：**Worker 是平台主體**（API、Agent、隧道、前端），**Pages 是前門**（提供平台主網域與預覽 hash 入口）。只部署 Worker 也能用，少 hash 入口。

1. 準備 Cloudflare 帳號，本機裝 Python 3（含 requests）与 Node.js 22+。
2. 部署 Worker：`CF_ACCOUNT_ID='<帳號ID>' CF_API_TOKEN='<權杖>' python3 deploy/deploy.py`（脚本建 D1、生成登录權杖与密钥檔案、上传并自检；權杖与密钥檔案妥善备份）。
3. 部署 Pages 前門並綁定 Worker，在系統設定填平台主網域。
4. 打开控制台，用部署生成的權杖登录，配置模型端点，添加设备即可。

細節以控制台內說明與 [Agent 手冊](skills/mesh-platform/SKILL.md) 為準。

## 授權

[AGPL-3.0](LICENSE)
