# PaseoTerm

[简体中文](README.md) · [繁體中文](README.zh-TW.md) · [English](README.en.md) · [日本語](README.ja.md) · [한국어](README.ko.md) · [Français](README.fr.md) · [Русский](README.ru.md) · [हिन्दी](README.hi.md)

**一つの指示で、複数マシンを並行実行。** PaseoTerm は Cloudflare 上で動くマルチデバイスコンソールです。PC・サーバー・NAS・スマホ（Termux）を Paseo・Kettu・SSH で一つの Web UI に接続し、グループチャットからクラウド Agent に一括指示したり、Web ターミナル・ファイル管理・サービス公開・監視を直接使えます。UI 言語：簡体字/繁体字/英語/日本語/韓国語/フランス語/ドイツ語/ロシア語。

## 機能
- グループチャット扇出：`@デバイス`、`@group:名前`、`@all` で対象指定、クラウドが分解・実行・集計。
- クラウド Agent：OpenAI 互換エンドポイント自前設定。計画/確認/自動/全権モード、危険コマンドのブロックと承認。
- termBot：フルスクリーンターミナル横のアシスタント。そのターミナルの読み書きに加え、ファイル・サービスリンク・ショートカット・定期タスクのツールを使えます（対象は現在のデバイスのみ。定期タスクは現在のデバイス固定で、実行時は通っているチャネルへ自動切替）。
- コマンドヒント：750 コマンド・5万+パラメータ。行全体とパラメータ単位の候補、Alt+数字で選択、Enter は押さない。カスタム集合はツリー/JSON/AI 下書きで編集可。
- トリプルチャネル：同一デバイスに Paseo+Kettu+SSH を併用可。優先度 P>K>S、不可ならラウンド全体を切替、タイムアウト再実行なし。在線ドットは P/K/S の組み合わせ表示。ターミナルタブ番号は稼働/保留/終了の各状態で安定・重複なし。終了タブへ入力すると同じ番号でその場再起動します。
- ターミナル、デバイス間ファイル、サービスアクセス（`/svc/<マシン>/<ポート>` またはサブドメイン）、監視、実行監査、定期タスク。

## アーキテクチャ
```text
ブラウザ/PWA → Cloudflare Worker + Durable Object（クラウド Agent）→ Paseo / Kettu relay / SSH → デバイス
                                        └→ D1（デバイス・セッション・記録）
```

## クイックデプロイ
前提：Cloudflare アカウント、ローカルに Python 3+requests、Node.js 22+。Paseo サービストンネルは daemon ≥ 0.17.6 が必要。旧版は legacy-e2ee のみ（トンネルなし）。新版 daemon は Node ≥ 22.16 が必要な場合あり（公式確認）。
1. API Token 作成（Workers Scripts Edit、D1 Edit、Account Settings Read）、Account ID を控える。Token は環境変数のみ。
2. デプロイ：
```bash
CF_ACCOUNT_ID='<Account ID>' CF_API_TOKEN='<API Token>' python3 deploy/deploy.py
```
D1 `paseo-mesh-db` 作成、`.mesh-token`/`.ssh-master-key` 生成（要バックアップ、再デプロイでも保持）、Worker アップロード（plain_text バインド）と自己診断まで自動。
3. 表示 URL を開き `.mesh-token` でログイン、設定→Agent でモデル設定。

AI 用ワンクリックプロンプト：中国語 README の該当ブロックをコピー。

## デバイス追加
- Paseo：デバイスで daemon 起動→ペアリングリンク生成（全権資格情報として扱う）→「デバイス追加」に貼付。
- SSH：ホスト/ポート/ユーザーとパスワードまたは秘密鍵。接続テスト可。
- Kettu：デバイスに daemon を入れ `kettu pair -y` を実行し、ペアリングリンクをすぐ貼付（約5分有効）。公式リレー利用時はプラットフォーム側でも同じ Kettu アカウントのログインが必要。
- 複数チャネル：編集画面で Paseo/Kettu/SSH を任意に組み合わせ、不足分を追加。

## FAQ
- チャットが待ち続ける：モデル設定・残高・実行記録のエラーを確認。
- デバイスオフライン：daemon/relay、SSH ポート転送を確認。追加直後に探測されます。
- サービスサブドメイン：ドメインプールとワイルドカード DNS が必要。SSH デバイスもサブパス/サブドメイン/プレビュー hash の3入口を利用可（Worker からホストへ直接転送するためサービスポートの公開到達が必要）。Paseo/Kettu はループバックへトンネルします。

## ライセンス
[AGPL-3.0](LICENSE)：https://www.gnu.org/licenses/agpl-3.0.txt
