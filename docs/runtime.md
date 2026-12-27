# 工具契约与任务运行

## 发现工具

下表按分组列出候选工具的名称，统一带 `gemini.` 前缀。每个候选都定义了操作和参数校验。订阅直连账号支持的操作见[字段表](cli-tools.md)，任何真实操作都须按账号独立验收。

| 分组 | 候选名称 |
| --- | --- |
| 对话调研 | `chat`、`search`、`research`、`analyze` |
| 创作 | `image`、`video`、`music`、`podcast`、`canvas`、`slides` |
| 学习 | `learning` |
| 任务 | `agent`、`schedule` |

`GET /tools` 与 CLI 的 `tools` 返回管理清单。调用前先看 `tools --available` 或 MCP 的 `tools/list`，后者还会给出可用操作的输入结构。账号探测尚未结束时可能只返回部分工具。服务会在受理和实际执行时重新检查资格。

## 在 MCP 里查任务和额度

有两个只读工具，经 stdio 转接后叫 `task_get` 和 `quota_status`。它们直接返回内容，不建任务、不进任务库，也不发生成请求。和读资源、命令行 `tools` 一样，它们不受池和工具开关管（开关管的是能提交什么），所以一直在 `tools/list` 里；`GET /tools` 和 CLI 的 `tools` 不列它们。返回任务记录的工具，说明末尾都提示用 `task.get` 取结果。

`task.get`

| 字段 | 说明 |
| --- | --- |
| `id` | 必填，工具调用返回的任务 `id`（不是 `requestId`） |
| `waitSeconds` | 可选，0 到 60。任务还在排队、执行或后台取回中时，最多等这么久再返回；不填立即返回 |

首项文本为任务记录。成功的 Gemini、Flow 和 AI Studio 图片任务可在文本后附 MCP 图片。只取任务自己目录里的成品，格式不符、链接或损坏时跳过。整个 JSON 响应连同请求编号和编码后图片上限为 4 MiB，放不下图片就保留文本和文件路径。文本单独超限时返回取件说明，用 `gmax get <任务号>` 读取完整记录。等到时限任务还没结束时照样返回当时的状态，任务继续执行；等待期间只读，不发送、不重发、不取消。失败的任务也是正常返回，看 `status` 和 `error`；编号不存在才报错。

`quota.status`

可用 `pool` 只看一个池（`gemini`、`aistudio`、`aimode`、`flowmusic`、`flow`、`notebook`），用 `accountId` 只看一个账号。传 `noBrowser=true` 只用已有会话。返回 `readAt` 和 `pools`，每个池有开关状态 `enabled` 和账号列表 `accounts`：

- `gemini`：和 CLI 的 `tools` 用同一套账号探测和缓存。每个账号给出 `usable`（现在能不能接新的生成）、`quotaState`、`windows`（`5h` 和 `week` 的 `remainingPercent`、`resetAt`）和观测时间 `observedAt`，不能用时带 `reason`。缓存的旧数正在刷新时最多多等约 8 秒；账号正忙、到时还没刷新完就返回旧数并标 `refreshing`，以 `observedAt` 为准。单个工具的当日上限不在这两个额度里，`usable` 也不反映它。
- `notebook` 单独读取 5 小时和每周的剩余百分比、重置时间和观测时间。会话失效或无法读取时看 `reason`。关闭池或全部工具后不主动读取，若有本机旧值会标记 `cached`。
- `aistudio`、`aimode`：Google 不提供剩余额度，没有任何数字。只读本机记录：账号是否启用，`resting` 是否在歇，歇到什么时候（`quotaExhausted.until`、AI Mode 全池暂停的 `paused.until`、AI Studio 用不了的模型或视频 `cannot`），时间是本机时间。没有记录不代表一定还有额度。

## 聊天参数

只有在清单出现对应操作后才能使用。两种操作均接受可选的 `accountId` 和 `model`。显式指定的模型必须得到账号探测结果支持。暂不接受 `title` 和 `language`。

| `operation` | 必填字段 |
| --- | --- |
| `new` | `requestId`、`prompt` |
| `continue` | `requestId`、`prompt`、上次结果的 `conversationId` 和以 `turnId` 填写的 `expectedTurnId` |

服务用本地会话 ID 核对所属账号和上次轮次。续聊不要传入远端 ID。新请求使用新的非空 `requestId`，最多 128 个字符。同一数据目录内的请求键跨工具共享，只有重试同一请求时才复用。重试时省略账号沿用原绑定，指定其他账号、工具或不同参数会冲突。

## 任务与恢复

受理成功返回任务 `id`。用 CLI 的 `get <id>`（加 `--wait` 一直等到结束）、HTTP 的 `GET /tasks/<id>`、MCP 工具 `task.get` 或 MCP 资源 `tasks:///<id>` 查询。任务 ID、请求键和会话 ID 各有用途，不能互换。同账号的请求逐个发送，排队中的任务带 `queueReason` 说明在等哪个任务（订阅直连账号的只读查询 `get`、`list`、`status`、`versions` 不排队，见[直连 SDK](direct-sdk.md)），CLI、HTTP 和 MCP 看到的相同。CLI 的等待、列表和编码用法见[上手说明](cli-quickstart.md)。

- `queued` 和 `running` 分别表示已排队、正在执行。要等同账号的其他任务时，排队中的任务带 `queueReason`，说明在等哪个任务、前面还有几个；它在查询时现算，不入库。`progress.phase` 为 `receiving` 表示 Google 已收下请求、正在收回复，账号已放开。`succeeded` 时读取 `result`，`failed` 时检查 `error`。
- `cancel <id>` 可以取消尚未执行的任务。已经开始的账号任务在本地中断时可显示 `interrupted` 和 `remoteState: unknown`，此时远端结果仍需核实。手动取消过的任务（记有 `cancelledAt`）服务不再取回结果、不改状态，重启后也一样。例外是提交结果不明、账号还被占着的：后台照常只读核对以放开账号，但任务记录保持取消时的样子。
- 音乐、视频、播客等满上限仍没有结果时，也以 `interrupted` 结束。`error` 说明原因，服务在后台按 `progress` 里的 `musicId`、`videoId` 或 `podcastId` 继续只读回读，做完后任务自动更新，也可以自己执行 `get`，不要重发，见[直连音乐与视频](direct-av.md)。
- 深度调研 `run` 和 `agent.start` 同样：等满仍没做完时是 `interrupted`，带 `researchId` 或 `agentId`，服务在后台继续回读，做完后任务自动更新；Gemini 明确没做成时是 `failed`。见[直连深度调研](direct-research.md#等待与中断)。
- 深度调研 `run` 只生成了计划、调研没开始（确认前额度用完、确认被 Google 拒绝等）时是 `failed`，`error` 带原因、计划摘要和 `researchId`，见[直连深度调研](direct-research.md#等待与中断)。直连账号的 `agent.start` 停在需要确认的步骤时，服务取消任务，也是 `failed`，见[直连 Agent](direct-tasks.md#agent)。
- 服务重启会将未完成的任务标为中断，不自动重发。直连账号的任务如果有提交记录，或 `progress` 里有对象 ID 且还在取回期内，服务启动后在后台继续只读取回（`recovery.state: fetching`），见[未决提交](accounts.md#未决提交)。存在未决提交的账号会暂停新提交，由后台只读核对后自动放开，人工处理也不用停服务。
- 成品写入接口接受 UTF-8 文本和二进制数据。当前 MCP 仅提供任务详情资源，未提供通用素材上传、云端成品下载或远端取消确认接口。

## 失败错误码

`remoteState=completed` 表示 Gemini 那边已经处理完、只是没有可交付的东西：`error` 以错误码开头，带下一步建议和 Gemini 的原话（压成一行，最多 200 字，链接、邮箱、本机路径、Google 编号和长串换成占位词）。服务都不会自动重发，要再试换一个 `requestId`。

| 错误码 | 什么情况 | 对账号和额度的影响 |
| --- | --- | --- |
| `REFUSED` | Gemini 明说帮不了（「我是一个语言模型…」「这超出了我的能力范围」） | 账号不受影响。账号受限时 Gemini 对无害内容也会回这类套话 |
| `TOOL_LIMIT` | 明说工具或次数到了上限 | 该账号的这个工具避开 24 小时，新请求改用其他账号 |
| `CAPACITY_BUSY` | 需求激增、容量上限、系统繁忙 | 账号不受影响 |
| `NO_DELIVERABLE` | 回复完了但没有成品，原因不明 | 账号不受影响 |
| `INCOMPLETE_DELIVERABLE` | 成品写到一半 | 额度已用掉 |
| `UNUSABLE_REPLY` | 学习工具：回了内容但整理不成要求的结构 | 额度已用掉 |
| `SEARCH_UNANSWERED` | 搜索没联网、没给出来源或没答上 | 额度可能已用掉，账号不受影响 |

音乐、视频的拒绝和生成失败带 Gemini 的回复，见[直连音乐与视频](direct-av.md#等待与中断)。其他两种情况：

- 成品已生成但取不下来：任务失败、`remoteState=completed`，额度已用，错误和 `progress` 里给出对象 ID，用工具的 `get` 重新取件。见[直连媒体层](direct-media.md#生成成功取件失败)。
- `TASKS_NOT_CONNECTED`：账号没关联 Google Tasks，提醒没建出来，见[首次使用前的准备](accounts.md#首次使用前的准备)。
- 调研只出了计划、Agent 停在需要确认的步骤：`error` 不带错误码，以「调研没有开始」「任务停在需要确认的步骤」开头。计划阶段或这次任务可能已计入用量。

`interrupted`、`remoteState=unknown` 不是失败，是结果未定，不要重发。

Flow Music 已发出请求后遇到续期锁超时，任务为 `interrupted`、`remoteState=submitted`。保留原账号和 `progress.conversationId`，按[取回说明](flowmusic.md)只读取件，不要重发。

## 离线验证

安装依赖后运行 `npm test`。测试使用临时数据目录、回环地址和模拟响应，覆盖输入结构、账号与额度、开关、任务防重、异常恢复，以及 [stdio 转接](stdio.md)。真实账号的操作权限、费用和计量归属需要单独核验。
