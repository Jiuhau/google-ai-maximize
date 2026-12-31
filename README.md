<div align="center">

# Google AI Maximize

通过 Windows 或 macOS 上的本地服务，让 AI 客户端和命令行使用个人 Google AI Pro 或 Ultra 订阅。

[![MIT License](https://img.shields.io/badge/license-MIT-blue)](LICENSE) ![Windows](https://img.shields.io/badge/platform-Windows-0078D4) ![macOS](https://img.shields.io/badge/platform-macOS-555555) ![MCP](https://img.shields.io/badge/protocol-MCP-555555)

<strong>简体中文</strong> · <a href="README.en.md">English</a> · <a href="README.ja.md">日本語</a>

</div>

## 核心能力

每个服务池独立管理账号和额度。AI 客户端通过模型上下文协议（MCP）调用工具，终端使用 `gmax`。

| 服务池 | 支持能力 | 额度与限制 |
| --- | --- | --- |
| [Gemini](docs/direct-sdk.md) | 对话、搜索、文件分析、深度调研、媒体生成、画布、学习材料、多步任务和提醒 | 可查 5 小时和每周剩余比例及重置时间。工具另有每日上限。 |
| [AI Studio](docs/aistudio.md) | 文本、图片、视频、语音合成、音乐和转写 | 网页每日额度，剩余量未知 |
| [AI Mode](docs/aimode.md) | Google 搜索问答、来源链接、读取已有对话 | 网页限制，剩余次数未知 |
| [Flow Music](docs/flowmusic.md) | 生成、改编、延长、局部替换、分轨和取回 | 可查音乐积分、订阅档位和近期发放记录 |
| [Flow](docs/flow.md) | 图片生成、视频生成、编辑、延长和放大 | 可查点数、档位和月度刷新时间。图片另有每日额度。 |
| [Notebook](docs/notebook.md) | 笔记本和来源管理、研究、引用问答和学习材料 | 独立的 5 小时和每周额度，可查剩余比例及重置时间 |

实际可用性取决于账号、工具开关、授权和额度。各操作的验证记录和已知限制见[功能覆盖表](docs/coverage.md)。

<a name="第一次用照着说"></a>

## 快速开始

### 1. 安装

需要 Windows、Node.js 24.14 或更高版本、Python 3.13、uv 和 Google Chrome。安装器检查依赖，经本人确认后通过 winget 安装缺失项。

缺少依赖时，核对清单后输入大写 `YES` 确认安装。没有 winget 时手动补齐依赖，重新打开终端并执行原命令。

核对[安装脚本](install.ps1)的来源和内容后，在普通权限的 PowerShell 中执行以下命令。

```powershell
irm https://raw.githubusercontent.com/Jiuhau/google-ai-maximize/main/install.ps1 | iex
```

已有源码时，在项目根目录运行 `.\install.cmd`。默认安装位置为`%LOCALAPPDATA%\Programs\GoogleAI-Maximize`，可在安装前设置 `GAM_INSTALL_DIR`。更新前等待任务和后台取件结束，参阅[更新说明](docs/release-direct.md)。

macOS 在源码主目录运行 `./install.sh`，用 Homebrew 补缺项，可用 Gemini、Notebook 和 Flow Music 三个池。安装方式、和 Windows 的差别及验证情况见 [macOS 说明](docs/macos.md)。

安装器启动本地服务，设置 Windows 登录自启，将 `gmax` 加入用户 PATH，并为检测到的 Claude Code、Codex 和 Cursor 补充缺失的 MCP 登记。其他客户端见[客户端接入](docs/stdio.md)。

### 2. 验证连接

完全退出并重新打开客户端，确认 MCP 列表中有 `google_ai_maximize`。通过 `test_echo` 发送 `hello`，收到相同文本即表示连通。回显在本机完成，无需登录或消耗额度。

在新开的 PowerShell 中也可验证本地服务。

```powershell
gmax status
'{"text":"hello"}' | gmax run test.echo - --wait
```

## 登录和开通

在新开的 PowerShell 或 CMD 中运行 `gmax login`，或在客户端明确要求通过 Google AI Maximize 登录。非交互环境下，本地服务会另开普通权限的终端。

| 客户端 | 登录入口 |
| --- | --- |
| Claude Code | `/mcp__google_ai_maximize__login` · `/google_ai_maximize:login` · `! gmax login` |
| Codex | 在对话框请求登录或运行 `gmax login`。`/mcp login` 仅用于服务器认证。 |
| VS Code (Local) | `/mcp.google_ai_maximize.login` |

1. 多账号时按序号选择。非交互调用只列出账号，须明确指定。登录终端显示本机账号名和已知邮箱，MCP 仅返回遮挡后的邮箱。有效会话会自动复用。

2. 首次使用或登录过期时，在专用 Chrome 的 Gemini 标签页登录订阅账号。密码和验证码只在 Google 页面输入。

3. 使用 Flow Music 时，选择“用 Google 登录”，用同一账号确认条款和授权。领取积分需要允许查看 Google One 会员和福利状态。仅缺这项授权时只打开 Flow Music 页面。

4. 保持登录终端打开，关闭专用 Chrome 窗口后程序自动继续。macOS 上关窗口不会退出 Chrome，请按 ⌘Q 退出，或回到登录终端按回车。提前关闭终端会同时退出本次启动的浏览器，此时重新运行 `gmax login`。

5. 如出现 AI Studio 条款，阅读原文并同意后输入 `yes`，直接按 Enter 跳过。检查各池状态和下一步提示。新直连账号自动开通符合条件的服务，旧账号沿用原有范围。 AI 客户端打开的窗口在全部登录成功后 30 秒自动关闭，按任意键可立即关闭。部分成功或失败时窗口保留。手动运行的终端会返回命令行。

### 多账号管理

首次默认本机名为 `personal`。用 `gmax login work` 添加账号，用 `gmax accounts` 查看原 ID。将示例中的 `Example_A` 替换为原 ID，即可设置或更新中文别名。

```powershell
gmax alias Example_A 示例甲
gmax login 示例甲
```

别名最多 32 个字符，须含汉字，可用英文字母、数字、下划线和非开头的短横线。登录提示和工具参数 `accountId` 均接受别名或原 ID。别名保存在本机配置中，客户端也可能记录显示名。避免使用个人信息。

## 常用操作

### 用 MCP

安装器使用 stdio 连接，工具名用下划线。HTTP 和命令行使用点号，如 `assistant.guide`。

| stdio 工具 | 用途 |
| --- | --- |
| `test_echo` · `account_login` | 本机回显。仅在本人明确要求时启动登录。 |
| `assistant_guide` | 用 `status` 查状态，`guide` 查示例和错误，`recommend` 获取选池建议。 |
| `quota_status` · `quota_estimate` · `quota_usage` | 查询余额、估算消耗和查看本机用量记录。消耗未知时不要按零计算。 |
| `gemini_chat` · `task_get` | 提交对话后用任务 `id` 查询结果。六个池均可查，`waitSeconds` 最多 60 秒。也可读 `tasks:///<id>`。 |
| `task_search` · `artifact_manage` | 在同一台电脑上按主题或日期找回历史任务，预览、按原记录取回或导出到指定的已有目录。 |
| `workflow_run` | 先查看计划，明确批准写入和用量后启动。按名称或编号查进度。 |

手动接入 Codex 时，可在配置中添加以下条目。已有登记时跳过。将示例路径替换为安装目录下的实际路径。

```toml
[mcp_servers.google_ai_maximize]
command = "node"
args = ["C:/path/to/google-ai-maximize/src/stdio.js"]
```

### 命令行

在任意目录运行 `gmax` 或 `gmax --help` 查看帮助。以下命令分别列出可用工具、查询视频参数、查看任务和等待指定结果。将 `TASK_ID` 替换为实际任务编号。

```powershell
gmax tools --available
gmax help gemini.video
gmax list
gmax get TASK_ID --wait
```

每个新请求使用新的 `requestId`，同一请求沿用原编号。首次调用可使用 `gemini_chat` 的 `new` 操作提交简短问题，确认实际回答。该操作消耗订阅额度。

关闭工具或服务池时使用以下命令，将 `off` 改为 `on` 可恢复。

```powershell
gmax tool gemini.chat off
gmax pool flow off
```

## 排障与恢复

先运行 `gmax doctor` 进行只读检查。根据结果逐项修复，修改连接后重启客户端并重新测试回显。

| 现象 | 处理 |
| --- | --- |
| 服务停止 | `gmax doctor --fix service` |
| 客户端登记缺失或路径失效 | `gmax doctor --fix claude` · `gmax doctor --fix codex` · `gmax doctor --fix cursor` |
| `LOGIN_REQUIRED` | 运行 `gmax login`，多账号时指定本机名，如 `gmax login personal`。 |
| `GOOGLE_EMAIL_UNAVAILABLE` | 检查网络后重新运行 `gmax login`，无需重复输入密码。 |
| `failed` | 读取 `error` 中的错误码和服务消息。 [错误码](docs/runtime.md#失败错误码) |
| `interrupted` · `remoteState: unknown` | 用 `gmax pending` 查看后台只读核对和取回进度。避免更换 `requestId` 重发。 [未决提交](docs/accounts.md#未决提交) |

Gemini 换号重试默认关闭。启用后，仅在 Google 明确结束本轮且未提供成品时，新建请求可换号重试一次。 [重试规则](docs/accounts.md#没生成出来就换号重做)

Gemini 对话可能保留在网页历史中。`gmax cleanup` 默认只列出本服务创建的对话。指定范围并加 `--apply` 才会删除。自动清理默认关闭，启用后在任务完成、成品取回后延时删除，默认延时 24 小时。 [清理规则](docs/cleanup.md#自动清理)

在源码根目录查看两项设置的状态。

```powershell
node src/accounts-cli.js failover-status
node src/accounts-cli.js autoclean-status
```

## 服务与操作限制

### Gemini

以下工具使用 `gemini.` 前缀，通过 `operation` 选择操作。发送前检查订阅额度和额外扣费设置，仅在额度有效且额外扣费关闭时发送。

| 工具 | 操作 | 结果与限制 |
| --- | --- | --- |
| chat | new, continue | 文本，保留会话和轮次。 [模型选择](docs/direct-sdk.md#选模型) |
| search | search | 回答和来源链接。域名、日期和数量仅作为提示。 |
| analyze | analyze, followUp | 最多 10 个文件，支持 TXT、PDF、图片、DOCX、PPTX、代码、音视频。 |
| research | run, followUp, status, get | 报告和来源。暂不支持分步审阅计划、取消和导出。 |
| image | generate, edit, blend, get | 每次一张，可选比例和 1K / 2K。编辑和融合前先导入素材。 |
| canvas | create, get | 源码或文档。暂不支持编辑和版本列表。 |
| slides | create, get | 输出画布源码，暂不支持 PPTX 和 PDF。 |
| video | generate, get | 10 或 15 秒 MP4，可附参考图。暂不支持编辑和 GIF。 |
| music | song, instrumental, get | 短版或标准版 MP3。 |
| learning | storybook, quiz, flashcards, get | 故事页、测验和学习卡片。 |
| podcast | generate, get | 因 Google 端持续失败暂时关闭。 [说明](docs/direct-tasks.md#播客) |
| agent | start, status, get | 仅查询和整理信息。启动需本地授权。 |
| schedule | create, list, get, update, pause, resume, delete | 仅提醒，单次或按小时、天、周、月、年重复。写入需本地授权。 |

### AI Studio

使用网页订阅额度，无需付费密钥。首次上传声明须由本人在单独的开通命令中确认。

| 工具 | 结果与限制 |
| --- | --- |
| `aistudio.generate` | Markdown 文本，支持模型、思考档位、联网搜索、文件和 JSON schema。Carbon 需要 Ultra。 |
| `aistudio.video` | 10 秒带声音的 MP4，可选参考图、比例和分辨率。须先开启保存到 Google Drive。 |
| `aistudio.speech` | 单人或双人 WAV，可选声音和风格，最长约 11 分钟。 |
| `aistudio.music` | MP3 歌曲或纯音乐。描述中指定时长和歌词，旧模型支持分段编曲。 |
| `aistudio.transcribe` | 最长 8 小时，区分说话人时最长 15 分钟。10 分钟以内默认带时间戳。 |
| `aistudio.image` | 文字生成、编辑和融合本地图片，可选模型、比例和分辨率。 |

### AI Mode 与 Flow Music

`aimode.search` 支持选择模型，返回回答和来源链接。按对话标识可只读获取已有对话。

`flowmusic.song` 通过 HTTP 使用独立音乐积分。生成 `create`、整曲改编 `remix`、延长 `extend` 和局部替换 `replace` 实测各需 5 积分，余额不足时拒绝发送。支持 WAV 和 M4A。按编号取回 `get` 和分轨 `stems` 不扣积分，分轨输出人声、鼓、贝斯和其他乐器四条 M4A 音轨。

### Flow

视频操作提交前读取报价，超过调用方设置的点数上限时拒绝执行。

| 工具 | 结果与限制 |
| --- | --- |
| `flow.video` | 3–15 秒 MP4，360p / 720p，可选模型、比例和段数。11 秒起需 Ultra。可提供参考图或指定首尾帧，无法保证锁帧。 |
| `flow.image` | 每次一张，支持参考图、模型、14 种比例、1K / 2K 和思考等级。只用每日图片额度。 |
| `flow.upscale` | 另存高清副本，分辨率取决于原片和订阅。1080p 通常为 0 点，4K 需 Ultra 和 50 点，以菜单报价为准。 |
| `flow.edit` · `flow.extend` | 按文字编辑或延长本账号视频 3–10 秒，保留旧版本。 |

### Notebook

复用已启用的直连账号。

| 工具 | 操作 |
| --- | --- |
| `notebook.manage` | 搜索、收藏和管理笔记本。 |
| `notebook.sources` | 快速或深度研究、批量去重导入来源、检查和同步 Drive 资料。 |
| `notebook.ask` | 带引用问答。 |
| `notebook.studio` | 生成和取回音频、PDF 或 PowerPoint 幻灯片、报告、视频概览、思维导图、测验、学习卡片和信息图。符合条件的中断任务可凭成品编号在后台只读续取。 |

## 安全与隐私

仅供个人在自己的 Windows 或 macOS 电脑上使用。只向可信的本机客户端开放访问。

- 项目不收集遥测数据，不向项目服务器上传凭据或 Cookie。Google 会收到请求和主动提交的文件，可能保留对话。

- 直连账号使用独立 Chrome 配置，凭据由当前 Windows 用户的 DPAPI 加密，macOS 上用存在登录钥匙串里的密钥加密。移动目录或更换用户可能影响解密。

- AI Studio、AI Mode 和 Flow 使用网页自动化，存在账号受限风险。Gemini 网页直连依赖单独安装的 Gemini-API（AGPL-3.0），网页变更可能影响可用性。

- 本人须确认条款、首次上传、Agent 启动和计划任务写入等授权。创建提醒还需关联 Google Tasks。

### 数据目录

服务、命令行、登录、账号管理、stdio 和自启脚本共用一个数据目录，按以下顺序确定。

1. 设置了 `GAM_HOME` 时使用指定目录。自定义或隔离试用时，服务、终端和客户端须使用相同值。

2. 默认使用 `%LOCALAPPDATA%\Google AI Maximize Direct`，macOS 上是 `~/Library/Application Support/Google AI Maximize Direct`。两个目录均有账号时优先使用此目录。

3. 默认目录中既无 `accounts.json` 也无 `direct` 文件夹，且旧目录 `%LOCALAPPDATA%\Google AI Maximize` 有账号时，继续使用旧目录。

服务不会合并或搬移目录。账号绑定、连接令牌、任务、授权记录、素材、成品和回执保存在仓库外。请保护整个目录、浏览器配置和客户端配置备份，避免分享或提交。

## 文档索引

以下文档以中文为主。

| 主题 | 文档 |
| --- | --- |
| 安装与接入 | [安装与更新](docs/release-direct.md) · [macOS](docs/macos.md) · [客户端接入](docs/stdio.md) · [命令行入门](docs/cli-quickstart.md) · [参数表](docs/cli-tools.md) |
| 账号与任务 | [直连与旧配置](docs/direct-accounts.md) · [账号管理](docs/accounts.md) · [额度](docs/direct-quota.md) · [任务与错误](docs/runtime.md) · [历史](docs/history.md) · [工作流](docs/workflow.md) · [授权](docs/consent.md) · [素材导入](docs/assets.md) · [清理](docs/cleanup.md) |
| Gemini | [登录与会话](docs/direct-sdk.md) · [进程适配](docs/direct-transport.md) · [搜索与分析](docs/direct-find.md) · [调研](docs/direct-research.md) · [图片与画布](docs/direct-media.md) · [音视频](docs/direct-av.md) · [学习](docs/direct-learning.md) · [任务与提醒](docs/direct-tasks.md) |
| 其他服务 | [AI Studio](docs/aistudio.md) · [AI Mode](docs/aimode.md) · [Flow Music](docs/flowmusic.md) · [Flow](docs/flow.md) · [Notebook](docs/notebook.md) |
| 网页账号 | [登记](docs/onboard.md) · [浏览器适配](docs/browser.md) · [号池接入](docs/pool-connect.md) · [调度与对象](docs/pool-access.md) · [对话排障](docs/chat-troubleshooting.md) · [回执核对](docs/reconcile.md) · [调研](docs/research.md) · [搜索与分析](docs/find.md) · [媒体](docs/media.md) · [画布](docs/studio.md) · [任务与计划](docs/automation.md) · [文件传输](docs/transfer.md) · [本地接口](docs/local-provider.md) |

BrowserSkill 网页账号实现尚未通过真实账号验收。开发验证使用 `npm test`。缺少 `direct/.venv` 时跳过离线端到端脚本 `direct/e2e.mjs`，可设置 `GAM_DIRECT_PYTHON` 指向已有环境的 `python.exe`。模拟测试与真实账号验证记录分别见测试结果和功能覆盖表。

## 许可

本项目采用 [MIT 许可证](LICENSE)。

[安全与漏洞报告](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [更新日志](CHANGELOG.md)
