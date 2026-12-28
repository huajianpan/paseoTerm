# PaseoTerm

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**一句指令，多機並行。** PaseoTerm 是部署在 Cloudflare 上的多裝置控制台：把電腦、伺服器、NAS、手機（Termux）透過 Paseo、Kettu 或 SSH 接入同一個 Web 介面，在群聊裡讓雲端 Agent 統一調度，也能直接用網頁終端、檔案管理、服務穿透與監控。介面語言：簡中/繁中/英/日/韓/法/德/俄。

## 功能
- 群聊扇出：`@裝置名`、`@group:分組`、`@all` 指定目標，雲端拆解分發、逐台執行、彙總回覆。
- 雲端 Agent：OpenAI 相容端點自配模型；規劃/詢問/自動/全權四種模式，高危命令硬攔截與人工審批。
- termBot：全螢幕終端側邊助手；除讀取/輸入當前終端外，還能用檔案、服務連結、快捷項、定時任務工具（只作用於當前裝置，定時任務只能建當前裝置、執行時自動換通的通道）。
- 命令提示：750 命令、5 萬+ 參數，整行+參數級提示，Alt+數字直選，自訂集合可樹形/JSON/AI 編輯。
- 三通道：同一裝置可同時配 Paseo+Kettu+SSH，優先級 P>K>S、不可用整輪換通道，超時不重跑；線上點顯示 P/K/S 組合。終端頁籤序號在存活/停放/已結束三種狀態下穩定不重複，對已結束頁籤輸入會原地重啟、序號不變。
- 終端、跨機檔案、服務穿透（`/svc/<機器>/<埠>` 或服務子域）、監控、運行記錄、定時任務。

## 架構
```text
瀏覽器/PWA → Cloudflare Worker + Durable Object（雲端 Agent）→ Paseo / Kettu relay / SSH → 裝置
                                        └→ D1（裝置、會話、記錄）
```

## 快速部署
前置：Cloudflare 帳號；本地 Python 3+requests、Node.js 22+。Paseo 服務隧道需 daemon ≥ 0.17.6，舊版僅 legacy-e2ee（無隧道）；新版 daemon 可能要求 Node ≥ 22.16，以官方說明為準。
1. Cloudflare 建立 API Token（Workers Scripts Edit、D1 Edit、Account Settings Read），記下 Account ID。Token 只放環境變數。
2. 一鍵部署：
```bash
CF_ACCOUNT_ID='<Account ID>' CF_API_TOKEN='<API Token>' python3 deploy/deploy.py
```
腳本自動建 D1 `paseo-mesh-db`、生成 `.mesh-token`/`.ssh-master-key`（務必備份，更新部署保留）、上傳 Worker 並自檢。文字變數一律 plain_text 綁定。
3. 開部署輸出的地址，用 `.mesh-token` 登入；「設定 → Agent」配模型端點。

給 AI 的部署提示詞：見簡中 README「給 AI 的一鍵部署提示詞」一節，整段複製即可。

## 新增裝置
- Paseo：裝置上啟動 daemon 生成配對連結（等同全權憑證，勿公開），平台「新增裝置」貼上儲存。
- SSH：填主機/埠/使用者與密碼或私鑰，可先測試連接。
- Kettu：裝置上裝 daemon 後執行 `kettu pair -y`，立即貼上配對連結（約 5 分鐘有效）；走官方中繼還需在平台側登入同一 Kettu 帳號。
- 多通道：編輯裝置時 Paseo/Kettu/SSH 三段任意組合，缺哪條補哪條。

## FAQ
- 群聊排隊：查模型端點與額度、運行記錄失敗原因。
- 裝置離線：查 daemon/relay 或 SSH 埠映射；新增後平台立即探測。
- 服務子域：需配域名池與通配 DNS。SSH 裝置同享子路徑/子域/預覽 hash 三入口（Worker 直連主機轉發，服務埠須公網可達）；Paseo/Kettu 則隧道到本機迴環。

## 授權
[AGPL-3.0](LICENSE)：https://www.gnu.org/licenses/agpl-3.0.txt
