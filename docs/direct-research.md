# 直连深度调研

`gemini.research` 在 `transport=gemini-webapi` 账号上走 SDK。一次 `run` 会发送主题、取得计划、自动确认、等报告出来，然后返回正文。最多发送两条消息，消耗订阅的调研额度。`model` 为 Auto 时两条都只带深度研究工具编号，不带模式标识。网页版会带「自动」模式，但直连照做后，2026-12-23 在一个 Ultra 账号上实测，确认消息被分给轻量模型并回套话拒绝，调研没有启动，所以保持不带。网页版的 `plan`、`revisePlan`、`confirmPlan`、`cancel`、`export` 没有直连实现，原有本地确认要求不变。

## 操作

| `operation` | 字段 | 说明 |
| --- | --- | --- |
| `run` | `requestId`、`topic`，可选 `requirements`、`model` | 提交后返回任务编号，通常 2–10 分钟完成，个别超过半小时；CLI 加 `--wait` 可一直等到出结果。 |
| `get` | `researchId` | 只读回读，返回当前状态。完成后含报告正文。 |
| `status` | `researchId` | 同上，只返回状态。 |
| `followUp` | `requestId`、`researchId`、`expectedTurnId`、`prompt` | 报告完成后在原会话追问。`expectedTurnId` 取上次结果的 `turnId`。结果含 `text` 和新的 `turnId`。 |

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
'{"operation":"run","requestId":"research-001","topic":"2026 年 Windows 11 最新功能更新摘要"}' | node src/main.js run gemini.research -
node src/main.js get <任务编号>
```

MCP 调用参数相同，用 `tasks:///<任务编号>` 查询。

结果沿用网页版约定，字段为 `researchId`、`externalId`、`externalConversationId`、`researchState`、`planId`、`planText`、`versionId`、`reportText`、`sources`、`citations`，另有 `turnId` 和说明原因的 `notice`。Google 没有给出独立的调研任务编号，`externalId` 与会话 ID 相同。`reportText` 保留原文的 `[cite: N]` 标记，N 对应 `sources` 中的 `sourceId`。来源列表无法解析时仍返回正文，并标记 `groundingUnavailable: true`。

`run` 自动确认计划，不要求逐次本地确认。登记 `gemini.research run` 的验收即表示允许该账号自动确认调研，请单独登记，需要时用 `revoke` 撤销。

## 等待与中断

- 计划和确认各用一个进程，每个进程最多发一次生成请求。确认前重新读取额度和扣费状态，不合格就停在计划。
- 确认后服务每隔 20 秒启动一次短进程，只读该会话，两分钟后间隔逐渐拉长，最长一分钟。等待期间不占账号，同一账号的其他任务照常执行。写计划和确认的回复一开始就放开账号，确认前重新排一次队。
- 计划生成了但调研没开始（确认前额度用完或扣费状态不合格、Google 拒绝这次确认）时，任务是 `failed`、`remoteState=completed`：`error` 以「调研没有开始」开头，带原因、Gemini 给出的计划摘要、`researchId` 和下一步（到网页对话里点开始，或换新的 `requestId` 重发）。`progress` 里有 `researchId`、`planText`。服务不会替你补发确认。
- 等待中的任务在 `progress` 中给出 `researchId`、`externalConversationId`、状态、计划和已等时间。
- 最多等 60 分钟。已知正常 2–9 分钟，Ultra 上出现过 31–40 分钟，原来的 30 分钟上限不够；多等的部分只是每分钟一次免费回读，不占账号。
- 到点仍没有报告时，任务以 `interrupted`、`remoteState=unknown` 结束，不算成功也不算失败：`error` 写「调研还在进行」，让用 `get` 或 `status` 回读、不要重发，并带 `researchId`（`progress` 里也有）。连续 10 次读取失败、登录失效、Gemini 回复了却没有进行中的调研时同样按结果未定结束，`error` 写明原因。
- 这样结束的任务由服务按 `researchId` 在后台继续只读回读（`recovery.state: fetching`，`get <任务号> --wait` 会接着等），拿到报告后任务改为 `succeeded`。再过 2 小时仍没有就停止（`gaveUp`），见[未决提交](accounts.md#未决提交)。
- Gemini 明确没做成（例如不出计划、只回一段话，或确认一直没被接受）时任务是 `failed`、`remoteState=completed`，`error` 带 Gemini 的回复和 `researchId`。
- 等待期间服务重启，任务显示 `interrupted`，启动后服务自动按 `researchId` 在后台继续只读回读，截止时间仍是原来的（原等待上限再加 2 小时），不重发。超过期限的任务用 `progress.researchId` 执行 `get`。取消本地任务不会停止远端调研；取消过的任务服务不再取回，重启后也一样。
- 计划或确认的回复中途丢失时，服务读取该会话判断结果，不重发。仍不明确则保持未决并阻止该账号的新提交，由后台[自动核对](accounts.md#未决提交)。确认发出 10 分钟后会话仍停在计划，按未开始处理。
- 首次发送后连会话 ID 都没有收到时，后台按发送时间和原文在最近的对话里找，找到就接上。

## 边界

回读只接受本绑定自己发起的调研会话，其他会话编号在发出网络请求前就被拒绝。回读不需要剩余额度。请求范围没有扩大，仍是 SDK 的应用首页、批量查询和生成三个地址。本机加密状态只新增会话编号、轮次编号、阶段和确认按钮文字，不保存计划或报告。任务库会像其他结果一样保存最终正文。

2026-12-22 用 Pro 订阅真实验收一次：7 分钟完成，正文 2669 字、27 个来源，换新服务实例回读正文一致。额外扣费保持关闭，5 小时额度由 99% 降到 96%，每周由 97.67% 降到 97.49%。真实的 `followUp` 和中途断线未测。

离线测试为 `direct/test_research.py`（实装 SDK 加模拟的 Google 会话）和 `test/direct-research.test.js`（网关、任务、重启和中断）。
