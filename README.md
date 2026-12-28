**简体中文** | [English](README.en.md)

# Google AI Maximize

在 Windows 上，让 AI 客户端通过 MCP 使用你自己的 Google 订阅。可以聊天、搜索、分析文件、做调研，也能生成图片、视频和音乐。仅供本机个人使用。Gemini 网页直连依赖单独安装的 Gemini-API（AGPL-3.0），网页变动可能影响可用性。

## 第一次用，照着说

在能操作本机的 AI 客户端里依次说下面的话。使用指南已内置，无需另装，也不用记工具名。

| 步骤 | 可以直接对 AI 说 | 怎么知道完成了 |
| --- | --- | --- |
| 1. 安装 | 帮我安装 GitHub 上 Jiuhau/google-ai-maximize 的 MCP，接到我现在用的客户端。缺软件先告诉我。 | 安装器报告服务启动和客户端登记结果。完全退出并重新打开客户端。 |
| 2. 确认连通 | 用 Google AI Maximize 在本机回显“已连通”，先不登录。 | AI 通过工具取回“已连通”。这一步不消耗订阅额度。 |
| 3. 明确登录 | 帮我登录 Google AI Maximize。 | 多个账号先选一个。按登录窗口提示操作，密码和验证码只填在 Google 页面，条款由你本人决定。 |
| 4. 看六个池 | 用 Google AI Maximize 查登录状态和六个额度池。哪些现在能用，哪些还需授权？查不到的标明未知。 | 逐项看 Gemini、AI Studio、AI Mode、Flow Music、Flow、Notebook。只需处理这次要用的池。 |
| 5. 第一单 | 用 Google AI Maximize 的 Gemini 用一句话介绍月球，等到回答后再告诉我。 | 这次会用订阅额度。看到实际回答才算取到结果。 |
| 6. 换个会话找回 | 用 Google AI Maximize 从本机历史找回上次介绍月球的回答。有多条先让我选，不要重新生成。 | 在同一台电脑、同一服务的新对话里取回原任务。找图片也可以说“找上周做的海报，先给我预览”。 |

已安装的新会话可以直接说 **「请用 Google AI Maximize 看看我能做什么。我要做一份带图的报告，推荐合适的方式，先说清要用哪些额度，等我确认再做。」**

## 安装

也可以在普通 PowerShell 里运行下面一行。它会执行公开仓库的安装脚本，请先确认来源可信。更新前先等任务和后台取件结束，按[更新说明](docs/release-direct.md)操作。

```powershell
irm https://raw.githubusercontent.com/Jiuhau/google-ai-maximize/main/install.ps1 | iex
```

安装器检查 Node.js 24.14+、Python 3.13、uv 和 Chrome。缺软件时会列出清单，本人确认后才用 winget 安装。默认安装目录为 `%LOCALAPPDATA%\Programs\GoogleAI-Maximize`，可先设置 `GAM_INSTALL_DIR`。已有源码可在项目根目录运行 `.\install.cmd`。

安装器设置 Windows 登录自启、启动本机服务，为检测到的 Claude Code、Codex、Cursor 补上缺失的 MCP 登记，并将 `gmax` 加入用户 PATH。重开客户端，在 MCP 清单里找 `google_ai_maximize`。工具以本次连接返回的清单为准。播客默认关闭。工具出现在清单里时，实际调用仍要核对登录、权限、订阅和额度。

**连不上时**，在新开的普通终端运行 `gmax doctor`，它只检查。按提示一次只修一项。例如服务已停止用 `gmax doctor --fix service`，修复 Codex 连接用 `gmax doctor --fix codex`。改过连接后重开客户端，再试本机回显。其他客户端和手动配置见[接入说明](docs/stdio.md)。

## 登录和开通

| 方式 | 在哪里输入 | 输入内容 |
| --- | --- | --- |
| 跟 AI 说 | Claude Code、Codex 等客户端的对话框 | 登录 |
| 斜杠命令 | Claude Code 对话框 | `/mcp__google_ai_maximize__login` 或 `/google_ai_maximize:login` |
| 终端命令 | 新开的 PowerShell 或 CMD | `gmax login` |

Claude Code 对话框还可输入 `! gmax login`。命令遇到非交互环境会请本机服务另开普通权限的终端。Codex 请直接输入「登录」，或开终端执行 `gmax login`。Codex 的 `/mcp login` 用于服务器授权，不能代替这里的 Google 网页登录。[各客户端说明](docs/stdio.md)

1. 看标题为「Google AI Maximize 登录」的终端。第一行显示本机账号名和已知邮箱。完整邮箱只在本机终端显示，MCP 返回部分遮挡的邮箱提示。程序先自动检查登录，同一个账号仍然有效就直接显示结果，无需操作。
2. 只差 Flow Music 时只打开它的页面。点「用 Google 登录」，选择上面这个号，亲自确认条款和授权。领取订阅积分需要同意查看 Google One 会员及福利状态。若终端提示暂时读不到 Google 邮箱，先检查网络，再运行 `gmax login`，无需重复输入密码。
3. 第一次使用或 Google 登录过期时，在专用 Chrome 的 Gemini 标签页登录有 Google AI Pro 或 Ultra 订阅的 Google 账号。密码和验证码只填在 Google 页面上。要用 Flow Music 再切到对应标签页，选择同一个账号授权。
4. **这个窗口别关，关掉 Chrome 后会自动继续。** 若中途关掉登录终端，本次启动的专用浏览器会一起退出，重新运行 `gmax login` 即可。首次默认的本机账号名是 personal。新增账号可用 `gmax login work`。
5. 若出现 AI Studio 条款，阅读原文后本人同意才输入 `yes`，直接回车跳过。登录结束看各池状态和下一步。新直连账号无需逐项登记验收。已有旧账号沿用原有范围，见[旧配置说明](docs/direct-accounts.md)。

多账号时，运行 `gmax login` 可按序号选择。列表显示本机名、打码邮箱（没有时显示未登记）和上次登录检查结果。非交互调用只列清单，不替你选。用 `gmax accounts` 查看原 ID，再用 `gmax alias Example_A 示例甲` 设置或更换中文名（把 Example_A 换成清单里的原 ID）。名称须含汉字，最多 32 字，可搭配英文字母、数字、下划线和非开头的短横线。不要使用个人信息。中文名仅保存在本机账号配置，登录后保留，原 ID、浏览器、凭据和历史任务不变。登录命令 `gmax login 示例甲`、MCP 登录提示词和工具的 `accountId` 均可使用中文名或原 ID。客户端可能保存展示的名字。

没有登录就调用时会看到「还没登录 Google：跟我说「登录」，或在本机运行 gmax login」。有多个账号时命令会带上本机账号名，例如 `gmax login personal`。只有明确要求登录才打开登录窗口。可用 `gmax status` 检查服务。关闭工具用 `gmax tool gemini.chat off`，关闭整个池用 `gmax pool flow off`，换成 `on` 恢复。

Gemini 需确认额外扣费关闭、订阅额度有效才发送。Flow 检查点数和报价，Flow Music 检查积分。AI Studio 和 AI Mode 不提供剩余额度数字，各按原网页限制执行，AI Studio 不使用付费密钥。Agent、计划任务、Google Tasks 和首次上传等仍需相应的本人授权。

[安装、更新和自启](docs/release-direct.md) · [账号与旧命令参考](docs/direct-accounts.md) · [登录和会话说明](docs/direct-sdk.md)

## 用 MCP

安装器登记的 stdio 连接使用下划线工具名。直连 HTTP 的工具名使用点号，例如 `assistant.guide`。服务名是 `google_ai_maximize`。下表供想核对 AI 操作的人查看。

| 场景 | stdio 工具 | 怎么用 |
| --- | --- | --- |
| 连通、登录 | `test_echo`、`account_login` | 本机回显不耗额度。用户明确要求登录后才打开登录窗口。 |
| 指南和选池 | `assistant_guide` | `status` 看状态，`guide` 查示例和报错，`recommend` 只推荐。 |
| 查额度 | `quota_status`、`quota_estimate`、`quota_usage` | 分别看剩余、预估和本机用量记录。未知消耗不能当成零。 |
| 提交和取件 | `gemini_chat`、`task_get` | 生成类工具返回任务 `id`，用它等待结果。也可读资源 `tasks:///<id>`。 |
| 跨会话找回 | `task_search`、`artifact_manage` | 按主题、日期等找任务，再预览、按原记录取件或导出到你指定的已有目录。 |
| 组合工作流 | `workflow_run` | 先看计划，明确批准写入和用量后才启动。中断后按名称查进度。 |

<details>
<summary>仅限手动接入时查看的 Codex 配置示例</summary>

已有登记无需重复添加。将示例路径换成安装目录下的实际路径，自定义数据目录见[客户端接入](docs/stdio.md)。

```toml
[mcp_servers.google_ai_maximize]
command = "node"
args = ["C:/path/to/google-ai-maximize/src/stdio.js"]
```

</details>

## 用命令行

安装后在任意目录新开终端，运行 `gmax` 或 `gmax --help` 看步骤。PowerShell 示例见下方，最后一行只在本机回显。

```powershell
gmax tools --available
gmax help gemini.video
gmax list
'{"text":"hello"}' | gmax run test.echo - --wait
```

用 `gmax get <任务号> --wait` 等结果。每个新请求换一个 `requestId`，同一请求沿用原编号。编码、参数文件、等待和常见报错见[命令行上手](docs/cli-quickstart.md)，全部字段见[字段表](docs/cli-tools.md)。

## 能力

以下能力表使用 HTTP 和命令行名称。Gemini 工具名前缀 `gemini.`，用 `operation` 字段选操作。下表是订阅直连账号实现的部分，当前能调什么以 `gmax tools --available` 为准。每个操作最后一次真实验证的日期、账号档位和已知缺口见[功能覆盖表](docs/coverage.md)。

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

第二个池是 AI Studio。

| 工具 | 交付物和限制 |
| --- | --- |
| AI Studio 文字生成 `aistudio.generate` | Markdown 文本，可选模型（Carbon 要 Ultra 账号）、思考档位和联网搜索；可附本机文件、可按 JSON schema 回答 |
| AI Studio 视频 `aistudio.video` | 10 秒带声音的 MP4，可附参考图，可选比例和分辨率；本人要先开启“保存到 Google Drive” |
| AI Studio 语音合成 `aistudio.speech` | WAV 音频，单人或两人对话，可选声音和风格，一次最多约 11 分钟 |
| AI Studio 音乐 `aistudio.music` | MP3 歌曲或纯音乐，时长和歌词写在描述里，旧模型可以分段编曲 |
| AI Studio 长音频转写 `aistudio.transcribe` | 文字，可区分说话人，10 分钟以内默认带时间戳；一次最长 8 小时，区分说话人时 15 分钟 |
| AI Studio 图片 `aistudio.image` | 图片文件；按文字生成，或附本机图片来改图、融合，可选模型、比例和分辨率 |

这些工具用订阅在 AI Studio 网页的每日额度，查不到剩余；靠程序操作网页，有账号被限制的风险。条款在登录末尾可选，上传声明由本人在单独的开通命令中确认。[说明和开通](docs/aistudio.md)

第三个池是 Google 搜索的 AI Mode（`aimode.search`）：提问并返回回答和来源链接，可选模型，也能按对话标识只读取回已有对话。提问靠程序操作网页，查不到剩余次数。[说明和开通](docs/aimode.md)

第四个池是 Flow Music（`flowmusic.song`）：用订阅送的音乐积分生成歌曲或纯音乐，存成无损 WAV，也能按编号只读取回已经生成好的，或用原曲编号和改编要求生成新版本，还能把一首已有的歌拆成人声、鼓、贝斯和其余乐器四条音轨（M4A，不扣积分）。不开网页，走普通接口；剩余积分能读到实数，一首 5 个积分，不够时发送前拒绝。本人要先在专用浏览器里用 Google 登录一次 Flow Music。[说明和开通](docs/flowmusic.md)

| 工具 | 交付物和限制 |
| --- | --- |
| Flow Music 音乐 `flowmusic.song` | `create` 生成、`remix` 改编本账号的整首歌、`extend` 延长、`replace` 局部替换（实测各 5 积分，WAV 或 M4A），`get` 取回、`stems` 拆音轨（均免费） |

第五个池是 Google Flow：

| 工具 | 交付物和限制 |
| --- | --- |
| Flow 视频 `flow.video` | MP4，可选模型、3–15 秒、360p / 720p、比例和段数（11 秒起要 Ultra 账号），可附参考图或指示智能体使用首帧和尾帧（不保证锁帧）；**花点数**，每次生成前读出 Flow 要收多少点，超过调用方给的上限就不批准 |
| Flow 作图 `flow.image` | 图片文件，可附参考图，可选模型、14 种比例、1K / 2K 和思考等级；**不花点数**，走 Flow 单独的每日图片额度，一次一张 |
| Flow 放大 `flow.upscale` | 把这个账号已经做好的视频高清重塑到更大的分辨率（1080p、4K 等，看原片大小和账号档位），另存一份不改原作品；点数由 Flow 自己在菜单里写明，到 1080p 通常 0 点，4K 是 50 点且只有 Ultra 有 |
| Flow 改视频 `flow.edit` | 按文字说明改这个账号已经做好的一段视频；**花点数**，发送前读出 Flow 要收多少点，超过上限就不批准。Flow 给这件作品加一个新版本，老版本留在它自己的历史记录里 |
| Flow 延长 `flow.extend` | 把这个账号已经做好的一段视频往后延长 3 到 10 秒（Flow 自己给的档）；花点和保护同上，同样是加一个新版本 |

Flow 的剩余点数、订阅档和每月刷新时间能直接读到实数，stdio 的 `quota_status` 里有。生成靠程序操作网页，有账号被限制的风险。[说明和开通](docs/flow.md)

第六个池是 [Notebook](docs/notebook.md)，复用已启用的直连账号。可搜索、收藏和管理笔记本（`notebook.manage`）、快速或深度研究、批量去重导入来源或检查和同步 Drive 资料（`notebook.sources`）、带引用问答（`notebook.ask`），以及生成和取回音频、PDF 或 PowerPoint 幻灯片、报告、视频概览、思维导图、测验、学习卡片和信息图（`notebook.studio`）。生成中断后，有成品编号的合格任务可在后台只读续取。

另有一套网页账号（BrowserSkill 操作网页）实现，尚未通过真实账号验收，见[号池接入](docs/pool-connect.md)。

下面列出常用的只读查询，名称按 stdio 连接书写（[说明](docs/runtime.md#在-mcp-里查任务和额度)）：

| 工具 | 作用 |
| --- | --- |
| 查任务 `task_get` | 按任务编号查状态、结果、错误和产物，六个池都能查；可以最多等 60 秒 |
| 看额度 `quota_status` | Gemini 网页版和 Notebook 各自每个账号的 5 小时和每周剩余百分比、重置时间；Flow Music 每个账号现在剩多少积分、档位和最近几次发放；Flow 每个账号的剩余点数、档位和刷新时间（当场读实数）；AI Studio 和 AI Mode 没有数字，只列账号是否在歇 |

## 出错和收尾

- 失败的任务在 `error` 里带错误码和 Gemini 的原话，含义见[错误码](docs/runtime.md#失败错误码)。
- Gemini 网页版池可以打开「没生成出来就换号重做」：Google 明确这一轮结束又没给成品时，新建类请求自动换个账号再做一次。默认关，`node src/accounts-cli.js failover-status` 看状态，开关和换不换的清单见[说明](docs/accounts.md#没生成出来就换号重做)。
- 结果不明（`interrupted`、`remoteState: unknown`）时不要换 `requestId` 重发。直连账号由服务在后台只读核对、取回丢失的回复，`gmax pending` 看进展，见[未决提交](docs/accounts.md#未决提交)。
- 调用会在 Gemini 网页历史里留下对话。`gmax cleanup` 默认只列出本服务建的对话，加 `--apply` 和范围才删除，见[清理](docs/cleanup.md)。
- 也可以打开「自动清理网页对话」：对话上的事都办完、成品也取回本机，再过一段延时（默认 24 小时），服务自己把它从网页上删掉。默认关，`node src/accounts-cli.js autoclean-status` 看状态，开关、延时和删不删的规则见[自动清理](docs/cleanup.md#自动清理)。

## 数据目录

服务、命令行、账号管理、登录、stdio 转接器和自启守护脚本用同一条规则，只取一个目录，不合并、不搬移数据：

1. 设了 `GAM_HOME`：就用它。
2. 没设：`%LOCALAPPDATA%\Google AI Maximize Direct`（正式服务目录，新用户也用它）。
3. 例外：正式目录里还没有账号（没有 `accounts.json`，也没有 `direct` 文件夹），而旧默认目录 `%LOCALAPPDATA%\Google AI Maximize` 里有，就继续用旧目录。

两个目录都有账号时用正式目录，服务启动时会提示旧目录没有读取；要查看旧目录，把 `GAM_HOME` 指过去。想隔离试用就设一个新的 `GAM_HOME`，起服务和敲命令的窗口都要设成同一个。

目录里的账号绑定、连接令牌、任务内容、授权记录、素材、成品和回执放在仓库外，不要提交或分享。无需填写密码或 Cookie。

## 更多文档

- [功能覆盖表](docs/coverage.md)：六个池每个工具每个操作的实现与真实验证情况
- 直连：[账号](docs/direct-accounts.md)、[登录与进程](docs/direct-sdk.md)、[额度读取](docs/direct-quota.md)、[进程适配层](docs/direct-transport.md)
- [AI Studio 网页额度池](docs/aistudio.md)、[AI Mode 池](docs/aimode.md)、[Flow Music 池](docs/flowmusic.md)、[Flow 池](docs/flow.md)
- 通用：[账号与未决提交](docs/accounts.md)、[任务与错误码](docs/runtime.md)、[一次性授权](docs/consent.md)、[素材导入](docs/assets.md)
- 网页账号：[登记](docs/onboard.md)、[浏览器适配](docs/browser.md)、[号池接入](docs/pool-connect.md)、[调度与对象](docs/pool-access.md)、[对话排障](docs/chat-troubleshooting.md)、[回执核对](docs/reconcile.md)、[调研](docs/research.md)、[搜索与分析](docs/find.md)、[媒体](docs/media.md)、[画布等](docs/studio.md)、[任务与计划](docs/automation.md)、[文件传输](docs/transfer.md)、[本地接口](docs/local-provider.md)

开发验证用 `npm test`（含离线端到端脚本 `direct/e2e.mjs`，没有 `direct/.venv` 时跳过，可用 `GAM_DIRECT_PYTHON` 指向已有环境的 `python.exe`）。测试里的模拟数据不能当真实账号验收依据。项目采用 [MIT 许可证](LICENSE)。

[安全与漏洞报告](SECURITY.md) · [贡献指南](CONTRIBUTING.md) · [更新日志](CHANGELOG.md)
