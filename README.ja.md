<div align="center">

# Google AI Maximize

Windows または macOS のローカルサービスを介して、AI クライアントやコマンドラインから個人の Google AI Pro または Ultra の契約を利用できます。

[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE) ![Windows](https://img.shields.io/badge/platform-Windows-0078D4) ![macOS](https://img.shields.io/badge/platform-macOS-555555) ![MCP](https://img.shields.io/badge/protocol-MCP-555555)

<a href="README.md">简体中文</a> · <a href="README.en.md">English</a> · <strong>日本語</strong>

</div>

## 主な機能

サービスプールごとにアカウントと利用枠を管理します。AI クライアントは Model Context Protocol（MCP）を使い、端末からは `gmax` を実行します。

| サービスプール | 対応機能 | 利用枠と制限 |
| --- | --- | --- |
| [Gemini](docs/direct-sdk.md) | チャット、検索、ファイル分析、詳細調査、メディア生成、Canvas、学習教材、エージェント、リマインダー | 5 時間枠と週ごとの残量の割合とリセット時刻を確認できます。ツール別の日次上限もあります。 |
| [AI Studio](docs/aistudio.md) | テキスト、画像、動画、音声合成、音楽、文字起こし | Web 版の日次枠。残量は不明。 |
| [AI Mode](docs/aimode.md) | Google 検索による回答と出典リンク、既存の会話の取得 | Web 版の制限が適用され、残り回数は不明。 |
| [Flow Music](docs/flowmusic.md) | 生成、リミックス、延長、部分差し替え、音源分離、取得 | 音楽クレジット、契約プラン、直近の付与履歴を確認可能 |
| [Flow](docs/flow.md) | 画像生成、動画生成、編集、延長、高解像度化 | クレジット、プラン、月次更新時刻を確認可能。画像には別の日次枠があります。 |
| [Notebook](docs/notebook.md) | ノートブックとソースの管理、調査、出典付き回答、学習教材 | 独立した 5 時間枠と週ごとの枠。残量の割合とリセット時刻を確認可能 |

利用可否はアカウント、ツールの設定、権限、利用枠によって異なります。検証結果と既知の制限は[機能一覧](docs/coverage.md)を参照してください。

## クイックスタート

### 1. インストール

Windows、Node.js 24.14 以降、Python 3.13、uv、Google Chrome が必要です。インストーラーが依存関係を確認し、本人の承認後に winget で不足分をインストールします。

依存関係が不足している場合は一覧を確認し、大文字の `YES` でインストールを承認します。winget がない場合は手動で追加し、端末を開き直して同じコマンドを実行します。

[インストールスクリプト](install.ps1)の配布元と内容を確認し、通常権限の PowerShell で次のコマンドを実行します。

```powershell
irm https://raw.githubusercontent.com/Jiuhau/google-ai-maximize/main/install.ps1 | iex
```

ソースが手元にある場合は、リポジトリのルートで `.\install.cmd` を実行します。既定のインストール先は`%LOCALAPPDATA%\Programs\GoogleAI-Maximize`です。変更する場合は事前に `GAM_INSTALL_DIR` を設定します。更新前にタスクとバックグラウンド取得の完了を待ち、[更新手順](docs/release-direct.md)を確認してください。

macOS ではリポジトリのルートで `./install.sh` を実行します。不足分は Homebrew で導入し、Gemini、Notebook、Flow Music の 3 つのプールを利用できます。導入方法、Windows との違い、検証状況は [macOS の説明](docs/macos.md)を参照してください。

インストーラーはサービスを起動し、Windows サインイン時の自動起動を設定し、ユーザー PATH に `gmax` を追加します。検出した Claude Code、Codex、Cursor に不足している MCP 登録を追加します。他のクライアントについては[接続手順](docs/stdio.md)を参照してください。

### 2. 接続確認

クライアントを完全に終了して再起動し、MCP サーバー一覧で `google_ai_maximize` を確認します。`test_echo` で `hello` を送信し、同じ文字列が返ることを確認します。ローカルでの確認はログイン不要で、利用枠を消費しません。

新しい PowerShell ウィンドウでもローカルサービスを確認できます。

```powershell
gmax status
'{"text":"hello"}' | gmax run test.echo - --wait
```

## ログインとサービスの有効化

新しい PowerShell または CMD で `gmax login` を実行するか、クライアントで Google AI Maximize へのログインを明示的に依頼します。非対話環境ではサービスが通常権限の端末を別に開きます。

| クライアント | ログイン方法 |
| --- | --- |
| Claude Code | `/mcp__google_ai_maximize__login` · `/google_ai_maximize:login` · `! gmax login` |
| Codex | チャットでログインを依頼するか `gmax login` を実行します。`/mcp login` はサーバー認証専用です。 |
| VS Code (Local) | `/mcp.google_ai_maximize.login` |

1. 複数のアカウントがある場合は番号で選択します。非対話呼び出しでは一覧から明示的に指定します。ログイン端末にはローカル名と登録済みのメールアドレスが表示され、MCP ではアドレスの一部が伏せられます。有効なセッションは再利用されます。

2. 初回またはセッション期限切れの場合は、専用 Chrome の Gemini タブで契約中のアカウントにログインします。パスワードと確認コードは Google のページでのみ入力します。

3. Flow Music では「Google でログイン」を選び、同じアカウントで規約と権限を確認します。クレジットの受け取りには Google One の会員資格と特典の状態を確認する権限が必要です。この承認だけが未完了の場合は Flow Music のみが開きます。

4. ログイン端末を開いたまま専用 Chrome のウィンドウを閉じると処理が続行されます。先に端末を閉じると起動したブラウザも終了します。その場合は `gmax login` を再実行します。

5. AI Studio の規約が表示されたら原文を読み、同意する場合は `yes` を入力します。Enter のみでスキップできます。各プールの状態と次の手順を確認します。新規の直接接続アカウントでは対象サービスが自動的に有効になり、旧設定のアカウントは従来の範囲を維持します。 AI クライアントが開いたウィンドウは、すべてのログインが成功すると 30 秒後に自動で閉じます。任意のキーですぐに閉じられます。一部のみ成功した場合や失敗した場合は開いたままです。手動で実行した端末はプロンプトに戻ります。

### 複数アカウントの管理

初回の既定のローカル名は `personal` です。`gmax login work` でアカウントを追加し、`gmax accounts` で元の ID を確認します。以下の `Example_A` を元の ID に置き換えて中国語の別名を設定または変更します。

```powershell
gmax alias Example_A 示例甲
gmax login 示例甲
```

別名は漢字を含む 32 文字以内で、英字、数字、アンダースコア、先頭以外のハイフンも使用できます。ログインプロンプトと `accountId` には別名または元の ID を指定できます。別名はローカルに保存され、クライアントにも表示名が記録される場合があります。個人情報は避けてください。

## 基本操作

### MCP の利用

インストーラーは stdio 接続を登録します。ツール名はアンダースコア区切りです。HTTP と CLI は `assistant.guide` のようにドットで区切ります。

| stdio ツール | 用途 |
| --- | --- |
| `test_echo` · `account_login` | ローカルでのエコーと、本人が明示的に依頼した場合のログイン。 |
| `assistant_guide` | `status` で状態、`guide` で例とエラー、`recommend` で推奨プールを確認します。 |
| `quota_status` · `quota_estimate` · `quota_usage` | 残量、消費見積もり、ローカルの利用履歴を確認します。不明な消費量はゼロと見なしません。 |
| `gemini_chat` · `task_get` | チャット送信後にタスクの `id` で結果を確認します。全 6 プールに対応し、`waitSeconds` は最大 60 秒です。`tasks:///<id>` も読み取れます。 |
| `task_search` · `artifact_manage` | 同じ PC で話題や日付から過去のタスクを検索し、プレビュー、元の記録からの再取得、既存フォルダーへの書き出しを行います。 |
| `workflow_run` | 計画を確認し、書き込みと利用量を明示的に承認してから開始します。名前または ID で進捗を確認できます。 |

Codex に手動で接続する場合、未登録なら次の設定を追加し、例のパスを実際のインストール先に変更します。

```toml
[mcp_servers.google_ai_maximize]
command = "node"
args = ["C:/path/to/google-ai-maximize/src/stdio.js"]
```

### コマンドライン

任意のディレクトリで `gmax` または `gmax --help` を実行するとヘルプが表示されます。以下は利用可能なツール、動画の引数、タスク一覧の確認と結果の待機です。`TASK_ID` を実際のタスク ID に置き換えます。

```powershell
gmax tools --available
gmax help gemini.video
gmax list
gmax get TASK_ID --wait
```

新規リクエストごとに新しい `requestId` を使い、同じリクエストでは元の値を維持します。初回は `gemini_chat` の `new` で短い質問を送信し、回答を確認できます。この操作は利用枠を消費します。

次のコマンドでツールまたはプールを無効にします。再有効化には `off` を `on` に変更します。

```powershell
gmax tool gemini.chat off
gmax pool flow off
```

## トラブルシューティングと復旧

まず読み取り専用の `gmax doctor` で診断します。結果に応じて一項目ずつ修復し、接続設定の変更後はクライアントを再起動してエコーを再確認します。

| 症状 | 対処 |
| --- | --- |
| サービス停止 | `gmax doctor --fix service` |
| 登録の欠落または古いパス | `gmax doctor --fix claude` · `gmax doctor --fix codex` · `gmax doctor --fix cursor` |
| `LOGIN_REQUIRED` | `gmax login` を実行します。複数の場合は `gmax login personal` のようにローカル名を指定します。 |
| `GOOGLE_EMAIL_UNAVAILABLE` | ネットワークを確認して `gmax login` を再実行します。パスワードの再入力は不要です。 |
| `failed` | `error` のエラーコードとサービスのメッセージを確認します。 [エラーコード](docs/runtime.md#失败错误码) |
| `interrupted` · `remoteState: unknown` | `gmax pending` でバックグラウンドの照合と取得を確認します。新しい `requestId` での再送は避けてください。 [未確定の送信](docs/accounts.md#未决提交) |

Gemini の別アカウントでの再試行は既定で無効です。有効時は Google が生成物を返さずに処理を明示的に終了した場合のみ、新規生成を別アカウントで一度再試行できます。 [再試行の条件](docs/accounts.md#没生成出来就换号重做)

Gemini の会話は Web 履歴に残る場合があります。`gmax cleanup` はこのサービスが作成した会話を一覧表示します。削除には範囲指定と `--apply` が必要です。自動削除は既定で無効です。有効時はタスク完了と生成物の取得後、既定で 24 時間待って削除します。 [削除条件](docs/cleanup.md#自动清理)

リポジトリのルートで両方の設定を確認できます。

```powershell
node src/accounts-cli.js failover-status
node src/accounts-cli.js autoclean-status
```

## サービスと操作の制限

### Gemini

次のツール名に `gemini.` を付け、`operation` で操作を選びます。契約の利用枠が有効で追加課金が無効な場合のみ送信します。

| ツール | 操作 | 結果と制限 |
| --- | --- | --- |
| chat | new, continue | テキスト。会話とターンを保持します。 [モデル選択](docs/direct-sdk.md#选模型) |
| search | search | 回答と出典。ドメイン、日付、件数はプロンプトでの指定に限られます。 |
| analyze | analyze, followUp | 最大 10 ファイル。TXT、PDF、画像、DOCX、PPTX、コード、音声、動画に対応。 |
| research | run, followUp, status, get | 報告書と出典。計画の段階的な確認、キャンセル、書き出しは非対応。 |
| image | generate, edit, blend, get | 1 回 1 枚。縦横比と 1K / 2K を選択可能。編集・合成前に素材を取り込みます。 |
| canvas | create, get | ソースコードまたは文書。編集とバージョン一覧は非対応。 |
| slides | create, get | Canvas のソースを出力します。PPTX と PDF は非対応。 |
| video | generate, get | 10 秒または 15 秒の MP4。参照画像を指定可能。編集と GIF は非対応。 |
| music | song, instrumental, get | 短縮版または標準版の MP3。 |
| learning | storybook, quiz, flashcards, get | 物語、クイズ、学習カード。 |
| podcast | generate, get | Google 側で失敗が続いているため停止中。 [詳細](docs/direct-tasks.md#播客) |
| agent | start, status, get | 情報の検索と整理に限定。開始にはローカルでの承認が必要。 |
| schedule | create, list, get, update, pause, resume, delete | リマインダー専用。単発または時間、日、週、月、年単位で繰り返します。書き込みにはローカルでの承認が必要。 |

### AI Studio

Web 版の契約枠を使い、有料 API キーは不要です。初回アップロードの確認事項は別の有効化コマンドで本人が確認します。

| ツール | 結果と制限 |
| --- | --- |
| `aistudio.generate` | Markdown。モデル、思考レベル、Web 検索、添付、JSON schema に対応。Carbon は Ultra が必要。 |
| `aistudio.video` | 音声付き 10 秒 MP4。参照画像、縦横比、解像度を指定可能。事前に Google Drive への保存を有効にします。 |
| `aistudio.speech` | 1 人または 2 人の WAV。声とスタイルを選択可能。最長約 11 分。 |
| `aistudio.music` | 楽曲またはインストの MP3。長さと歌詞はプロンプトで指定します。旧モデルでは区間別の編曲が可能。 |
| `aistudio.transcribe` | 最長 8 時間、話者識別時は 15 分。10 分以内は既定でタイムスタンプ付き。 |
| `aistudio.image` | テキストからの生成、ローカル画像の編集・合成。モデル、縦横比、解像度を選択可能。 |

### AI Mode と Flow Music

`aimode.search` はモデル選択に対応し、回答と出典リンクを返します。会話 ID を指定して読み取り専用で取得できます。

`flowmusic.song` は HTTP で独立した音楽クレジットを使います。検証時は生成 `create`、全曲の `remix`、延長 `extend`、部分差し替え `replace` が各 5 クレジットで、残高不足時は送信を拒否します。WAV と M4A に対応します。ID による取得 `get` と分離 `stems` は無料です。分離結果はボーカル、ドラム、ベース、その他の楽器の 4 本の M4A です。

### Flow

動画操作は送信前に料金を取得し、呼び出し側の上限を超える場合は拒否します。

| ツール | 結果と制限 |
| --- | --- |
| `flow.video` | 3～15 秒の MP4、360p / 720p。モデル、縦横比、クリップ数を指定可能。11 秒以上は Ultra が必要。参照画像や開始・終了フレームを指定できますが、完全な一致は保証されません。 |
| `flow.image` | 1 回 1 枚。参照画像、モデル、14 種の縦横比、1K / 2K、思考レベルに対応。日次画像枠のみを消費します。 |
| `flow.upscale` | 高解像度のコピーを保存します。選択肢は元動画と契約によります。1080p は通常 0、4K は Ultra で 50 クレジットです。メニューの料金を確認してください。 |
| `flow.edit` · `flow.extend` | 同一アカウントの動画を文章で編集するか 3～10 秒延長します。旧バージョンは保持されます。 |

### Notebook

有効な直接接続アカウントを再利用します。

| ツール | 操作 |
| --- | --- |
| `notebook.manage` | ノートブックの検索、お気に入り登録、管理。 |
| `notebook.sources` | 簡易・詳細調査、重複を除いた一括取り込み、Drive 資料の確認と同期。 |
| `notebook.ask` | 出典付きの回答。 |
| `notebook.studio` | 音声、PDF または PowerPoint のスライド、報告書、動画概要、マインドマップ、クイズ、学習カード、インフォグラフィックを生成・取得します。条件を満たす中断タスクでは生成物 ID でバックグラウンドの読み取り専用取得を再開できます。 |

## セキュリティとプライバシー

個人が所有する Windows PC または Mac での利用に限定します。信頼できるローカルクライアントにのみアクセスを許可してください。

- プロジェクトはテレメトリを収集せず、認証情報や Cookie をプロジェクトのサーバーに送信しません。Google はリクエストと送信したファイルを受け取り、会話を保持する場合があります。

- 直接接続アカウントは個別の Chrome プロファイルを使います。認証情報は現在の Windows ユーザーの DPAPI で暗号化します。macOS ではログインキーチェーンに保存した鍵で暗号化します。ディレクトリの移動やユーザー変更で復号できなくなる場合があります。

- AI Studio、AI Mode、Flow は Web 操作を自動化するため、アカウントが制限される場合があります。Gemini の Web 直接接続には別途インストールする Gemini-API（AGPL-3.0）が必要です。サイトの変更で利用できなくなる場合があります。

- 規約、初回アップロード、エージェント開始、スケジュール書き込みなどは本人が承認します。リマインダーの作成には Google Tasks の連携も必要です。

### データディレクトリ

サービス、CLI、ログイン、アカウント管理、stdio、起動スクリプトは単一のデータディレクトリを共有します。選択規則は以下のとおりです。

1. `GAM_HOME` を設定した場合は指定先を使います。カスタム設定や分離した試用環境ではサービス、端末、クライアントで同じ値を使います。

2. 既定は `%LOCALAPPDATA%\Google AI Maximize Direct`、macOS では `~/Library/Application Support/Google AI Maximize Direct` です。両方にアカウントがある場合はこちらを優先します。

3. 既定の場所に `accounts.json` も `direct` フォルダーもなく、旧ディレクトリ `%LOCALAPPDATA%\Google AI Maximize` にアカウントがある場合は旧ディレクトリを使います。

ディレクトリの統合や移動は行いません。アカウントの関連付け、接続トークン、タスク、承認記録、素材、生成物、受領記録はリポジトリの外に保存します。ディレクトリ全体、ブラウザ設定、クライアント設定のバックアップを共有・コミットしないでください。

## ドキュメント

リンク先の資料は主に中国語です。

| 項目 | 資料 |
| --- | --- |
| セットアップ | [インストールと更新](docs/release-direct.md) · [クライアント](docs/stdio.md) · [CLI 入門](docs/cli-quickstart.md) · [引数一覧](docs/cli-tools.md) |
| アカウントとタスク | [直接接続と旧設定](docs/direct-accounts.md) · [アカウント管理](docs/accounts.md) · [利用枠](docs/direct-quota.md) · [タスクとエラー](docs/runtime.md) · [履歴](docs/history.md) · [ワークフロー](docs/workflow.md) · [承認](docs/consent.md) · [素材の取り込み](docs/assets.md) · [削除](docs/cleanup.md) |
| Gemini | [ログインとセッション](docs/direct-sdk.md) · [プロセスアダプター](docs/direct-transport.md) · [検索と分析](docs/direct-find.md) · [調査](docs/direct-research.md) · [画像と Canvas](docs/direct-media.md) · [音声と動画](docs/direct-av.md) · [学習](docs/direct-learning.md) · [タスクとリマインダー](docs/direct-tasks.md) |
| その他のサービス | [AI Studio](docs/aistudio.md) · [AI Mode](docs/aimode.md) · [Flow Music](docs/flowmusic.md) · [Flow](docs/flow.md) · [Notebook](docs/notebook.md) |
| Web アカウント | [登録](docs/onboard.md) · [ブラウザアダプター](docs/browser.md) · [プール接続](docs/pool-connect.md) · [スケジュールと対象](docs/pool-access.md) · [チャットの問題解決](docs/chat-troubleshooting.md) · [照合](docs/reconcile.md) · [調査](docs/research.md) · [検索と分析](docs/find.md) · [メディア](docs/media.md) · [Canvas](docs/studio.md) · [自動化](docs/automation.md) · [ファイル転送](docs/transfer.md) · [ローカル接続](docs/local-provider.md) |

BrowserSkill による Web アカウント機能は実アカウントでの検証が未完了です。開発時の確認には `npm test` を使います。`direct/.venv` がない場合、`GAM_DIRECT_PYTHON` で既存環境の `python.exe` を指定しない限り、オフラインの統合テスト `direct/e2e.mjs` は省略されます。模擬テストはテスト結果、実アカウントの検証は機能一覧を参照してください。

## ライセンス

このプロジェクトには [MIT ライセンス](LICENSE) が適用されます。

[セキュリティと脆弱性の報告](SECURITY.md) · [コントリビューション](CONTRIBUTING.md) · [変更履歴](CHANGELOG.md)
