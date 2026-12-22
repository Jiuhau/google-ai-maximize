# 直连播客、计划任务与 Agent

`gemini.podcast`、`gemini.schedule`、`gemini.agent` 在 `transport=gemini-webapi` 账号上走 SDK 现有的 `StreamGenerate` 和 `batchexecute`，不需要网页的 WebChannel 长连接（2026-12-22 用 personal 账号实测）。

## 操作

| 工具 | 直连操作 | 说明 |
| --- | --- | --- |
| `gemini.podcast` | `generate {researchId}`、`get {podcastId}` | 只能给本绑定做完的深度研究生成音频概览 |
| `gemini.schedule` | `create`、`list`、`get`、`update`、`pause`、`resume`、`delete` | 只做一次性提醒（`kind=chat`、`timing.mode=once`） |
| `gemini.agent`（含 `agent.start`） | `start`、`status`、`get` | 只查询和整理信息 |

没注册：`agent.confirmAction`、`agent.provideInput`、`agent.cancel`（确认和补充输入的请求格式没抓到）；计划任务的周期模式、`kind=tasks`、运行历史、`sourceRefs`、`allowedDomains`、`constraints`。

账号要逐个 `accept` 操作才开放。`schedule` 的写操作和 `agent.start` 要本地授权（见[授权](consent.md)）。

## 播客

- 网页入口只有研究报告的「创建 → 音频概览」，没有任意短文本入口。直接让模型「生成音频概览」会得到一首歌。
- 请求与普通对话的差别：`inner[9]=[["audio_gen_tool"]]`、`[17]=[[2]]`、`[49]=1`、`[42]=[报告文档]`、`[71]` 带对话号。`[9]`、`[42]` 按网页 protobuf 看像少一层，照抄会得到 HTTP 400。
- 发出后历史里先只有开头一句，卡片稍后才挂上，worker 最多等 90 秒。
- 生成耗时较长。网关发起后最长跟 40 分钟，期间账号被占用；超时后用 `get` 回读。

## 计划任务

- 创建是发一条对话消息。回复可能一直不来但任务已建好，所以靠任务列表对账，超时不重发。
- 时间按调用方时区（默认 `Asia/Shanghai`）写进请求。网页可能按代理出口时区保存，对账时不一致就用改时间接口纠正，纠正不了就删掉并报失败。
- `update`、`pause`、`resume`、`delete` 要带 `expectedVersionId`，写完回读，没生效报 `WRITE_REJECTED`。

## Agent

- 目标后面固定附加限制语：不下单、不支付、不发消息、不改设置、不登录第三方。
- 任务停在需要确认的步骤时，服务不放行：返回 `waitingForConfirmation`，并删掉这条任务对话作为取消。这条路径只有离线测试，实跑没有出现过确认步骤。
- Agent 对话不出现在普通对话列表里，清理要按对话号。
