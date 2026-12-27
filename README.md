# Google AI Maximize

在 Windows 本机把自己订阅的 Gemini Apps 账号变成 AI 客户端和命令行能调的工具：对话、联网搜索、深度调研、文件分析、图片、视频、音乐、画布、幻灯片、学习资料、多步任务和提醒。服务管理账号、额度、开关和任务记录，MCP、命令行、HTTP 共用同一份。

- 用订阅账号直连（Gemini Apps 的网页接口），不用付费 API，不走匿名网关。额外扣费没有明确关闭、或额度读不到时不发送（AI Studio 和 AI Mode 两个池例外，见下）。
- **新安装默认只有本地回显 `test.echo` 可用**（MCP 里另有两个只读查询 `task.get`、`quota.status`）。每个账号的每个操作由本人验收登记后才开放，公开代码不带任何账号。
- 仅供本机个人使用。直连依赖第三方库 Gemini-API（AGPL-3.0，单独安装），Google 改版后可能失效。

## 安装

需要 Windows、Node.js 24.14+、Python 3.13、[uv](https://docs.astral.sh/uv/)，以及 Chrome 或 Edge。在项目目录打开 PowerShell：

```powershell
npm ci
uv sync --frozen --project direct --python 3.13
```

想先不登录试一下：`npm start` 起服务，另开一个窗口执行

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
'{"text":"你好"}' | node src/main.js run test.echo -
```

看到 `result.text` 是“你好”就说明服务和命令行通了。按 Ctrl+C 停止服务。

## 登录和开通

在项目根目录打开 PowerShell，运行 **`.\login.cmd personal`**。服务可以开着，登录后无需重启。`personal` 是你给这个 Google 账号取的本地别名。只有一个直连账号时可以省略，多个账号时省略会列出别名。首次使用默认取名 `personal`。旧命令 `.\direct-check.cmd --login [别名]` 也能用。

1. 看终端列出的账号和已启用的池。在专用 Chrome 的 Gemini 标签页登录 Google，密码和验证码只填在 Google 页面上。这个窗口和平时的 Chrome 分开。
2. 启用了 Flow Music 时，在同一窗口切到 flowmusic.app，选择「用 Google 登录」。首次使用要本人确认条款和授权。
3. 等页面显示登录成功，关闭整个专用窗口。保留终端即可，程序会自动校验并按池列出结果。登录不花生成额度，也不会开通新池。需要复查时用 `.\direct-check.cmd --check personal`，上次失败会显示原因。

**首次登记和验收**才需要下面这些操作。先停服务再运行，日常重新登录只用上面的登录命令。

```powershell
.\direct-check.cmd --verify   # 本人确认后最多发两轮固定提示，得到记录编号
node src/accounts-cli.js direct-add personal
node src/accounts-cli.js accept personal gemini.chat new --record "<记录编号>"
node src/accounts-cli.js accept personal gemini.chat continue --record "<记录编号>"
node src/accounts-cli.js enable personal
npm start
```

服务起来后，在另一个窗口打开号池和工具：

```powershell
node src/main.js pool gemini on
node src/main.js tool gemini.chat on
node src/main.js tools --available
```

其他工具同样逐个 `accept` 操作、再 `tool <名称> on`。`--verify` 只验证聊天，其他操作的记录编号对应你自己的验收记录。要点：

- 登录会话用当前 Windows 用户 DPAPI 加密保存在本机。服务、命令行和登录须是同一个 Windows 用户、同一个数据目录。
- 代理取 `GAM_PROXY`（未设置时沿用 `HTTPS_PROXY`）；`login.cmd` 和 `direct-check.cmd` 在未设置时默认 `http://127.0.0.1:7897`，不用代理或端口不同请先设 `GAM_PROXY`。
- 会话过期时服务从专用浏览器目录无界面重取。仍失败时按 `LOGIN_REQUIRED` 提示操作。账号 personal 的 Google 登录失效了，请在本机终端运行 .\login.cmd personal 重新登录（会打开一个专用 Chrome 窗口）。
- 详见[直连账号管理](docs/direct-accounts.md)和[直连说明](docs/direct-sdk.md)。登录自启和接入各 AI 客户端见[正式开通](docs/release-direct.md)。
- 要用 AI Studio 的网页额度，账号启用后由本人在终端再跑一条 `node src/accounts-cli.js aistudio-setup personal`：它把要同意的内容原文列出来，本人输入 `yes`（不分大小写，忽略首尾空格）才替你点。可选，先看[说明](docs/aistudio.md#开通)。可以开通几个账号，服务自己挑空闲、能做的那个，额度用完自动换下一个，见[多个账号](docs/aistudio.md#多个账号)。
- 建提醒（`gemini.schedule`）另需账号关联 Google Tasks，可选，授权范围很大，先看[说明](docs/accounts.md#首次使用前的准备)。

## 用命令行

```powershell
node src/main.js tools --available           # 现在能调什么
node src/main.js help gemini.video           # 每个操作的字段和可复制示例
'{"operation":"new","requestId":"chat-001","prompt":"用一句话介绍你自己"}' | node src/main.js run gemini.chat - --wait
node src/main.js list                        # 以前的任务
node src/main.js get <任务号> --wait
```

每个新请求换一个 `requestId`，只有重试同一请求时沿用。编码、参数文件、等待和常见报错见[命令行上手](docs/cli-quickstart.md)，全部字段见[字段表](docs/cli-tools.md)。

## 用 MCP

Codex 等 stdio 客户端的配置，路径换成本项目的绝对路径：

```toml
[mcp_servers.google_ai_maximize]
command = "node"
args = ["C:/path/to/google-ai-maximize/src/stdio.js"]
```

服务要先在运行。MCP 里工具名的点号换成下划线（`gemini_chat`），可以先调 `test_echo` 试通。工具调用返回任务记录（含 `id`），结果用 `task_get` 带编号取，能读资源的客户端也可以读 `tasks:///<id>`；派大任务前可以用 `quota_status` 看额度。自定义数据目录、直连 Streamable HTTP 见[客户端接入](docs/stdio.md)。

## 能力

工具名前缀 `gemini.`，用 `operation` 字段选操作。下表是订阅直连账号实现的部分，当前能调什么以 `tools --available` 为准。每个操作最后一次真实验证的日期、账号档位和已知缺口见[功能覆盖表](docs/coverage.md)。

| 工具 | 直连操作 | 交付物和限制 |
| --- | --- | --- |
| 对话 `chat` | `new`、`continue` | 文本，保存会话和轮次；可[选模型](docs/direct-sdk.md#选模型) |
| 联网查询 `search` | `search` | 回答和来源链接；域名、日期、数量只写进提示词，不保证。[说明](docs/direct-find.md) |
| 文件分析 `analyze` | `analyze`、`followUp` | 最多 10 个文件：TXT、PDF、图片、DOCX、PPTX、代码和文本、音视频。[说明](docs/direct-find.md) |
| 深度调研 `research` | `run`、`followUp`、`status`、`get` | 报告正文和来源；分步审阅计划、取消、导出不支持。[说明](docs/direct-research.md) |
| 图片 `image` | `generate`、`edit`、`blend`、`get` | 每次一张，可选宽高比和 1K / 2K；`edit`、`blend` 的素材要先导入。[说明](docs/direct-media.md) |
| 画布 `canvas` | `create`、`get` | 源码或文档；编辑和版本列表不支持。[说明](docs/direct-media.md) |
| 幻灯片 `slides` | `create`、`get` | 画布源码，不是 PPTX 或 PDF。[说明](docs/direct-media.md) |
| 视频 `video` | `generate`、`get` | MP4，10 或 15 秒，可附参考图；编辑和 GIF 不支持。[说明](docs/direct-av.md) |
| 音乐 `music` | `song`、`instrumental`、`get` | MP3，可选短版或标准。[说明](docs/direct-av.md) |
| 学习 `learning` | `storybook`、`quiz`、`flashcards`、`get` | 故事页、题目、卡片。[说明](docs/direct-learning.md) |
| 播客 `podcast` | `generate`、`get` | **暂时关闭**（Google 端持续失败），[原因和重开命令](docs/direct-tasks.md#播客) |
| 多步任务 `agent` | `start`、`status`、`get` | 只查询和整理信息；`start` 需[本地授权](docs/consent.md)。[说明](docs/direct-tasks.md) |
| 云端计划 `schedule` | `create`、`list`、`get`、`update`、`pause`、`resume`、`delete` | 只做提醒，单次或按小时/天/周/月/年重复；写操作需[本地授权](docs/consent.md)。[说明](docs/direct-tasks.md) |

另有一个独立额度池：

| 工具 | 交付物和限制 |
| --- | --- |
| AI Studio 文字生成 `aistudio.generate` | Markdown 文本，可选模型（Carbon 要 Ultra 账号）、思考档位和联网搜索；可附本机文件、可按 JSON schema 回答 |
| AI Studio 视频 `aistudio.video` | 10 秒带声音的 MP4，可附参考图，可选比例和分辨率；本人要先开启“保存到 Google Drive” |
| AI Studio 语音合成 `aistudio.speech` | WAV 音频，单人或两人对话，可选声音和风格，一次最多约 11 分钟 |
| AI Studio 音乐 `aistudio.music` | MP3 歌曲或纯音乐，时长和歌词写在描述里，旧模型可以分段编曲 |
| AI Studio 长音频转写 `aistudio.transcribe` | 文字，可区分说话人，10 分钟以内默认带时间戳；一次最长 8 小时，区分说话人时 15 分钟 |
| AI Studio 图片 `aistudio.image` | 图片文件；按文字生成，或附本机图片来改图、融合，可选模型、比例和分辨率 |

这些工具用订阅在 AI Studio 网页的每日额度，查不到剩余；靠程序操作网页，有账号被限制的风险，默认不开。条款和上传声明在开通命令里由本人确认一次。[说明和开通](docs/aistudio.md)

第三个池是 Google 搜索的 AI Mode（`aimode.search`）：提问并返回回答和来源链接，可选模型，也能按对话标识只读取回已有对话。提问靠程序操作网页，查不到剩余次数，默认不开。[说明和开通](docs/aimode.md)

第四个池是 Flow Music（`flowmusic.song`）：用订阅送的音乐积分生成歌曲或纯音乐，存成无损 WAV，也能按编号只读取回已经生成好的，或用原曲编号和改编要求生成新版本，还能把一首已有的歌拆成人声、鼓、贝斯和其余乐器四条音轨（M4A，不扣积分）。不开网页，走普通接口；剩余积分能读到实数，一首 5 个积分，不够时发送前拒绝。本人要先在专用浏览器里用 Google 登录一次 Flow Music，默认不开。[说明和开通](docs/flowmusic.md)

| 工具 | 交付物和限制 |
| --- | --- |
| Flow Music 音乐 `flowmusic.song` | `create` 生成、`remix` 改编本账号的整首歌（实测各 5 积分，WAV 或 M4A），`get` 取回、`stems` 拆音轨（均免费） |

第五个池是 Google Flow：

| 工具 | 交付物和限制 |
| --- | --- |
| Flow 视频 `flow.video` | MP4，可选模型、3–15 秒、360p / 720p、比例和段数（11 秒起要 Ultra 账号），可附本机图片做参考；**花点数**，每次生成前读出 Flow 要收多少点，超过调用方给的上限就不批准 |
| Flow 作图 `flow.image` | 图片文件，可选模型、14 种比例、1K / 2K 和思考等级；**不花点数**，走 Flow 单独的每日图片额度，一次一张 |
| Flow 放大 `flow.upscale` | 把这个账号已经做好的视频高清重塑到更大的分辨率（1080p、4K 等，看原片大小和账号档位），另存一份不改原作品；点数由 Flow 自己在菜单里写明，到 1080p 通常 0 点，4K 是 50 点且只有 Ultra 有 |
| Flow 改视频 `flow.edit` | 按文字说明改这个账号已经做好的一段视频；**花点数**，发送前读出 Flow 要收多少点，超过上限就不批准。Flow 给这件作品加一个新版本，老版本留在它自己的历史记录里 |
| Flow 延长 `flow.extend` | 把这个账号已经做好的一段视频往后延长 3 到 10 秒（Flow 自己给的档）；花点和保护同上，同样是加一个新版本 |

Flow 的剩余点数、订阅档和每月刷新时间能直接读到实数，`quota.status` 里有。生成靠程序操作网页，有账号被限制的风险，默认不开。[说明和开通](docs/flow.md)

另有一套网页账号（BrowserSkill 操作网页）实现，尚未通过真实账号验收，见[号池接入](docs/pool-connect.md)。

MCP 里还有两个只读查询工具，直接返回内容，不建任务，也不受池和工具开关管（[说明](docs/runtime.md#在-mcp-里查任务和额度)）：

| 工具 | 作用 |
| --- | --- |
| 查任务 `task.get` | 按任务编号查状态、结果、错误和产物，五个池都能查；可以最多等 60 秒 |
| 看额度 `quota.status` | Gemini 网页版每个账号的 5 小时和每周剩余百分比、重置时间；Flow Music 每个账号现在剩多少积分、档位和最近几次发放；Flow 每个账号的剩余点数、档位和刷新时间（当场读实数）；AI Studio 和 AI Mode 没有数字，只列账号是否在歇 |

## 出错和收尾

- 失败的任务在 `error` 里带错误码和 Gemini 的原话，含义见[错误码](docs/runtime.md#失败错误码)。
- Gemini 网页版池可以打开「没生成出来就换号重做」：Google 明确这一轮结束又没给成品时，新建类请求自动换个账号再做一次。默认关，`node src/accounts-cli.js failover-status` 看状态，开关和换不换的清单见[说明](docs/accounts.md#没生成出来就换号重做)。
- 结果不明（`interrupted`、`remoteState: unknown`）时不要换 `requestId` 重发。直连账号由服务在后台只读核对、取回丢失的回复，`node src/main.js pending` 看进展，见[未决提交](docs/accounts.md#未决提交)。
- 调用会在 Gemini 网页历史里留下对话。`node src/main.js cleanup` 默认只列出本服务建的对话，加 `--apply` 和范围才删除，见[清理](docs/cleanup.md)。
- 也可以打开「自动清理网页对话」：对话上的事都办完、成品也取回本机，再过一段延时（默认 24 小时），服务自己把它从网页上删掉。默认关，`node src/accounts-cli.js autoclean-status` 看状态，开关、延时和删不删的规则见[自动清理](docs/cleanup.md#自动清理)。

## 数据目录

服务、命令行、账号管理、登录、stdio 转接器和自启守护脚本用同一条规则，只取一个目录，不合并、不搬移数据：

1. 设了 `GAM_HOME`：就用它。
2. 没设：`%LOCALAPPDATA%\Google AI Maximize Direct`（正式服务目录，新用户也用它）。
3. 例外：正式目录里还没有账号（没有 `accounts.json`，也没有 `direct` 文件夹），而旧默认目录 `%LOCALAPPDATA%\Google AI Maximize` 里有，就继续用旧目录。

两个目录都有账号时用正式目录，服务启动时会提示旧目录没有读取；要查看旧目录，把 `GAM_HOME` 指过去。想隔离试用就设一个新的 `GAM_HOME`，起服务和敲命令的窗口都要设成同一个。

目录里的账号绑定、连接令牌、任务内容、授权记录、素材、成品和回执放在仓库外，不要提交或分享。无需填写密码或 Cookie。

## 更多文档

- [功能覆盖表](docs/coverage.md)：五个池每个工具每个操作的实现与真实验证情况
- 直连：[账号](docs/direct-accounts.md)、[登录与进程](docs/direct-sdk.md)、[额度读取](docs/direct-quota.md)、[进程适配层](docs/direct-transport.md)
- [AI Studio 网页额度池](docs/aistudio.md)、[AI Mode 池](docs/aimode.md)、[Flow Music 池](docs/flowmusic.md)、[Flow 池](docs/flow.md)
- 通用：[账号与未决提交](docs/accounts.md)、[任务与错误码](docs/runtime.md)、[一次性授权](docs/consent.md)、[素材导入](docs/assets.md)
- 网页账号：[登记](docs/onboard.md)、[浏览器适配](docs/browser.md)、[号池接入](docs/pool-connect.md)、[调度与对象](docs/pool-access.md)、[对话排障](docs/chat-troubleshooting.md)、[回执核对](docs/reconcile.md)、[调研](docs/research.md)、[搜索与分析](docs/find.md)、[媒体](docs/media.md)、[画布等](docs/studio.md)、[任务与计划](docs/automation.md)、[文件传输](docs/transfer.md)、[本地接口](docs/local-provider.md)

开发验证用 `npm test`（含离线端到端脚本 `direct/e2e.mjs`，没有 `direct/.venv` 时跳过，可用 `GAM_DIRECT_PYTHON` 指向已有环境的 `python.exe`）。测试里的模拟数据不能当真实账号验收依据。项目采用 [MIT 许可证](LICENSE)。
