# 清理本服务建的 Gemini 对话

每次调用都会在账号的 Gemini 网页历史里留下一个对话。`cleanup` 是本机命令，只删本服务自己建的那些。它不是工具，MCP 客户端调不到。

## 用法

先设数据目录（正式服务）：

```powershell
$env:GAM_HOME = Join-Path $env:LOCALAPPDATA 'Google AI Maximize Direct'
```

**默认只列出，不删除。** 只读本机记录，服务开不开都行：

```powershell
node src\main.js cleanup
node src\main.js cleanup --account ultra --from 2026-12-22T21:00 --to 2026-12-22T22:58
node src\main.js cleanup --ids c_1111,c_2222
```

核对无误后加 `--apply` 真删。服务必须在运行（删除由它执行）。范围二选一，没有“全部删除”：

```powershell
node src\main.js cleanup --ids c_1111,c_2222 --apply
node src\main.js cleanup --account personal --from 2026-12-22T21:00 --to 2026-12-22T22:58 --apply
```

- 时间按对话的创建时间（发起它的任务的时间），两端都包含。不带时区就是本机时间。按时间段删除必须同时给 `--account`、`--from`、`--to`，跨度最多 7 天。
- `--ids` 一次最多 100 个，可以再加 `--account` 限定账号。
- 预览里账号写在每一行的 `account`，时间段删除要按账号各跑一次。

## 结果怎么看

| `status` | 含义 |
| --- | --- |
| `deletable` | 预览：可以删 |
| `deleted` | 已删，回读确认读不到了 |
| `skipped` | 没删，原因在 `reason` |
| `failed` | 发了请求但没确认，或没执行成。原样再跑一次即可核对 |

`notRecorded` 是你给了、但本服务没有记录的对话号，不会碰。有 `failed` 时命令返回非零。

## 什么能删

只认两种记录，且账号绑定（`owners` 表的指纹）要和当前账号对得上，账号须是启用的直连账号：

- 发起新对话的任务留下的发送回执：发送前没有对话号，发送后绑定了新号。续聊、读取、播客这类沿用已有对话的回执不算。
- `gemini.sqlite` 里聊天和文件分析的对话绑定。

`gemini.schedule list` 会读到你在网页上自己建的定时任务及其对话，这些**不算**本服务建的。

下列情况跳过：

- 还有排队或运行中的任务在用它。
- 账号上有结果未决的请求指向它，等自动核对或按[人工核对](accounts.md#未决提交)处理。
- 对话里建的定时任务还没用 `gemini.schedule delete` 删掉。
- 长任务还没有最终结果：深度调研（规划中、待确认、调研中）、Agent（运行中、待确认）、音频概览（生成中，同一对话的每一条分别算）、音乐和视频（生成中或成片没下载下来），以及状态不明。先用对应的 `get` 回读，读到成品、明确失败或已取消后才能删。停在待确认、一直到不了这几种结果的，只能在网页上手动删。
- 对话里不止一轮，而且有对不上本服务所发消息的轮次（你在网页上接着聊过）。服务事后读回来的回复号不算数。调研对话认计划、确认、第一份报告和本服务发起的音频概览这几轮。
- 读不到（多半已经在网页上删了）。

没有记录的测试对话（例如用临时任务库跑的、或回复丢失连对话号都没拿到的）命令删不了，需要在网页上手动删。

## 删除之后

- 账号加密状态、任务结果、下载的文件都保留。用过该对话的任务记录多一个 `conversationDeleted` 字段。
- 之后对它的读取或续用（续聊、`research get`、`canvas get` 等）返回 410，说明删除时间。定时任务本身的 `get`、`history` 不受影响。
- 删除记录在 `gemini.sqlite` 的 `removals` 表。`deletedAt` 为空表示发过删除请求但没确认。

## 实现

`src/gemini/cleanup.js` 负责盘点和判定，预览和执行用同一份。`--apply` 走服务的 `POST /conversations/delete`（回环地址加本次令牌，不在 `/mcp` 里），网关按账号排进和生成任务同一个队列，拿到队列后重新核一遍记录，每批最多 10 个。worker `direct/cleanup.py` 删除前后各读对话（读到空要连续两次才算数），删除用网页客户端的 `GzXR5e`，不发任何消息。
