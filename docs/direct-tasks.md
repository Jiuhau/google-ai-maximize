# 直连播客、计划任务与 Agent

`gemini.podcast`、`gemini.schedule`、`gemini.agent` 在 `transport=gemini-webapi` 账号上走 SDK 现有的 `StreamGenerate` 和 `batchexecute`，不需要网页的 WebChannel 长连接（2026-12-22 用订阅账号实测）。

## 操作

| 工具 | 直连操作 | 说明 |
| --- | --- | --- |
| `gemini.podcast` | `generate {researchId}`、`get {podcastId}` | 只能给本绑定做完的深度研究生成音频概览 |
| `gemini.schedule` | `create`、`list`、`get`、`update`、`pause`、`resume`、`delete` | 只做提醒（`kind=chat`），单次或周期都行 |
| `gemini.agent`（含 `agent.start`） | `start`、`status`、`get` | 只查询和整理信息 |

没注册：`agent.confirmAction`、`agent.provideInput`、`agent.cancel`（确认和补充输入的请求格式没抓到）；计划任务的 `kind=tasks`、运行历史、`sourceRefs`、`allowedDomains`、`constraints`。

计划任务的创建是一条普通对话消息，和网页默认的「自动」模式一致，请求带它的模式标识。

字段和命令示例见字段表：[播客](cli-tools.md#geminipodcast)、[计划任务](cli-tools.md#geminischedule)、[Agent](cli-tools.md#geminiagent)。

账号要逐个 `accept` 操作才开放。`schedule` 的写操作和 `agent.start` 要本地授权（见[授权](consent.md)）。

计划任务要求账号的 Gemini 已连接 Google Tasks。没连接时 Gemini 只回「首先，您需要连接至 Google Tasks」，任务不会建出来，调用报 `TASKS_NOT_CONNECTED`（2026-12-22 在一个 Ultra 账号上实测；连接要用户本人在网页里做）。处理和清除方法见[首次使用前的准备](accounts.md#首次使用前的准备)。

识别条件：任务列表对账确认没建出来，并且发送时的回复同时提到产品名 Google Tasks（或官方译名）和「连接 / 开启」（中英文）。只抓到过中文回复原文，英文措辞是按产品用语推定的，其他界面语言没有覆盖。

## 播客

**暂时关闭（2026-12-22）。** Google 端持续失败，当天 7 次都在约 30 分钟时失败，本机正式服务已关掉 `gemini.podcast`。开关存在数据目录里，重启服务后仍然关闭。关闭期间它不在 MCP 工具清单和 `tools --available` 里，`tools` 显示 `Tool disabled`。要重新打开，在仓库根目录执行，不用重启服务：

```powershell
node src\main.js tool gemini.podcast on
```

下面是打开时的行为。

音频概览基于本服务做过的一份深度研究报告生成，最多等 15 分钟，**目前 Google 端成功率低**：2026-12-22 网页和直连的多次尝试都在约半小时后返回「出了点问题。请重试。」，网页自己发起的也一样。没有拿到过真实音频，下载和解析只有离线测试。

- Google 放弃生成时，`generate` 以失败结束（`remoteState=completed`），错误里带 Gemini 的回复。账号上不留未决标记，服务不自动重发；要再试请换一个 `requestId`。这次发起可能已计入用量。
- 发出后对话里看不到任何新回复时结果不明：保留未决标记、不重发，按一般未决请求核对。
- 网页入口只有研究报告的「创建 → 音频概览」，没有任意短文本入口。直接让模型「生成音频概览」会得到一首歌。
- 请求与普通对话的差别：`inner[9]=[["audio_gen_tool"]]`、`[17]=[[2]]`、`[49]=1`、`[42]=[报告文档]`、`[71]` 带对话号。`[9]`、`[42]` 按网页 protobuf 看像少一层，照抄会得到 HTTP 400。
- 发出后历史里先只有开头一句，卡片稍后才挂上，worker 最多等 90 秒。
- 失败时卡片和它的进度码原样保留，只有回复的完成状态（`candidate[8]`）从 1 变 2。
- 网关发起后最长跟 15 分钟，轮询间隙不占着账号。到点还没出音频，通常已经失败：任务以 `interrupted`、`remoteState=unknown` 结束，表示结果未定，`error` 写「超过 15 分钟仍未生成，通常已经失败，可稍后用 get 回读确认」，`progress` 里有 `podcastId`。用它执行 `get` 回读，不要重发；服务不会自动重发，账号可以继续接新任务。登录失效或连续 10 次读取失败时同样按结果未定结束。服务随后按 `podcastId` 在后台继续只读回读（`recovery.state: fetching`），出了音频任务改为 `succeeded`，Google 明确失败改为 `failed`；再过 2 小时仍没有就停止。

## 计划任务

- 创建是发一条对话消息。回复可能一直不来但任务已建好，所以靠任务列表对账，超时不重发。
- 时间按调用方时区（默认 `Asia/Shanghai`）写进请求。网页可能按代理出口时区保存，对账时不一致就用改时间接口纠正，纠正不了就删掉并报失败。
- `update`、`pause`、`resume`、`delete` 要带 `expectedVersionId`，写完回读，没生效报 `WRITE_REJECTED`。

### 重复规则

`timing.mode` 收网页实际提供的六种，不多也不少（2026-12-26 在网页上逐个改频率、抓它发的请求定下来的）：

| mode | 还要给什么 | 例子 |
| --- | --- | --- |
| `once` | `runAt`（带时区偏移，秒为 00，晚于现在 1 分钟以上） | `{"mode":"once","runAt":"2027-01-05T09:00:00+08:00"}` |
| `hourly` | `minute`，只能 0、15、30、45 | `{"mode":"hourly","minute":30}` |
| `daily` | `localTime` | `{"mode":"daily","localTime":"09:00"}` |
| `weekly` | `localTime`、`weekdays`（1 是周一，7 是周日，可多选） | `{"mode":"weekly","localTime":"09:00","weekdays":[1,3,5]}` |
| `monthly` | `localTime`、`dayOfMonth` | `{"mode":"monthly","localTime":"09:00","dayOfMonth":15}` |
| `yearly` | `localTime`、`month`、`dayOfMonth` | `{"mode":"yearly","localTime":"09:00","month":5,"dayOfMonth":26}` |

- `localTime` 只能整点：网页的时间下拉只有整点，分钟只有 `hourly` 能选。
- 周期可以加 `endDate`（`2027-06-30` 这种），那天最后一次之后不再跑；不填就是永不结束。网页没有开始日期，所以不收 `startDate`。
- `timeZone` 默认 `Asia/Shanghai`，和单次一样写进请求并回读核对。
- `get`、`list` 的返回里，周期任务带 `timing`（就是上面这套写法），**`nextRunAt` 是 `null`**：Google 只存规则，不存下次运行时间。单次任务的返回一字未变，仍然只有 `nextRunAt`、`scheduledAt`。
- `pause`、`resume`、`delete` 对周期任务照常可用。
- 周期任务改回单次（`update` 传 `timing.mode=once`）会一起清掉规则。
- 建周期任务时，让 Gemini 自己建出来的规则不一定对，服务建完一律按请求回写一次再核对；核对不上就删掉并报失败，和单次一样。
- 规律读不懂的任务（在网页上建的、用了上表以外的频率，比如每小时第 7 分）照样能 `list`、`get`、`pause`、`resume`、`delete`，但不带 `timing`，`update` 会报 `UNSUPPORTED_SETTING`：每次写入都要带上完整时间，规律读不懂就只能瞎写，会把它的时间弄乱。这种要改去网页上改。

## Agent

- 网关发起后最长跟 30 分钟，轮询间隙不占着账号。到点任务还在跑时以 `interrupted`、`remoteState=unknown` 结束：`error` 写「任务还在进行」，让用 `get` 或 `status` 回读、不要重发，并带 `agentId`（`progress` 里也有）。登录失效或连续 10 次读取失败时同样按结果未定结束。服务随后按 `agentId` 在后台继续只读回读（`recovery.state: fetching`），做完后任务改为 `succeeded` 或 `failed`；再过 2 小时仍没做完就停止。
- Gemini 明确没做成（没进入任务模式等）时任务是 `failed`、`remoteState=completed`。
- 目标后面固定附加限制语：不下单、不支付、不发消息、不改设置、不登录第三方。
- 任务停在需要确认的步骤时，服务不放行，并删掉这条任务对话作为取消：`start` 任务是 `failed`、`remoteState=completed`，`error` 写「已取消，未执行任何对外动作」，带 Gemini 的话和 `agentId`（`progress.agentState` 为 `cancelled`）。取消没成功时 `error` 让人到网页删除。这条路径只有离线测试，实跑没有出现过确认步骤。
- 等待期间服务重启，启动后服务自动按 `agentId` 在后台继续只读回读，截止时间仍是原来的。播客按 `podcastId` 同样处理。手动取消的任务不再取回。
- Agent 对话不出现在普通对话列表里，清理要按对话号：`cleanup --ids`，见[清理说明](cleanup.md)。
