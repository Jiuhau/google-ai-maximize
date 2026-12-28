# 服务已经在运行，怎么用 CLI

装依赖、登录账号、开通服务见 [README](../README.md) 和[正式开通](release-direct.md)。本页只讲服务在跑之后怎么用。各工具的字段、取值和示例在[字段表](cli-tools.md)。

## 1. 每开一个 PowerShell 窗口先做

安装后新开普通终端，任意目录运行 `gmax` 或 `gmax --help` 查看入门步骤。输出重定向或接管道时仍返回含 `usage` 的 JSON，方便脚本读取。工具名用点号，例如 `gemini.chat`。只想在 AI 客户端里用，直接照 [第一次使用](../README.md#第一次用照着说) 说即可。

在 Windows PowerShell 5.1 里要通过管道发中文时，先执行下面两行。

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
```

- 不用设 `GAM_HOME`：命令行默认就读正式服务的数据目录（[规则](../README.md#数据目录)）。自己用 `npm start` 起服务时如果设过 `GAM_HOME`，这里要设成同一个。
- 第一行让管道里的中文不变成 `?`。
- 第二行只在用变量接住输出（`$r = gmax ...`）或接 `ConvertFrom-Json` 时需要。

## 2. 先试通

```powershell
gmax status
gmax tools --available
'{"text":"你好"}' | gmax run test.echo -
```

`test.echo` 不耗额度，直接打印结果（`status` 为 `succeeded`，`result.text` 是“你好”）。`tools --available` 列出现在能调的工具和操作。

然后发一次真实请求（消耗订阅额度）：

```powershell
'{"operation":"new","requestId":"chat-001","prompt":"用一句话介绍你自己"}' | gmax run gemini.chat - --wait
```

`requestId` 是你自己起的请求号。每个新请求换一个；只有重试同一请求时沿用，这样不会重复发送。

## 3. 不知道要填什么

```powershell
gmax help gemini.video
gmax help gemini.research run
```

列出每个操作的必填和可选字段、取值范围和可以直接复制的示例。`run <工具> --help` 效果相同。

## 4. 等结果

| 写法 | 效果 |
| --- | --- |
| `run <工具> -` | 提交后返回任务号 `id`；马上能完成的（如 `test.echo`）直接给结果 |
| `run <工具> - --wait` | 一直等到出结果再打印 |
| `run <工具> - --wait --timeout 120` | 最多等 120 秒，超时打印当前状态。任务不会取消 |
| `get <任务号> --wait` | 接着等一个已提交的任务 |

等待时进度写在错误输出里，标准输出只有一份 JSON。按 Ctrl+C 只是停止等待，任务照常执行。`--wait` 的退出码：0 成功，1 任务 `failed`、`cancelled` 或 `interrupted`，2 超时还没完成。

同一账号逐个发送：Google 收下一个请求、给出对话号后就轮到下一个，不等回复收完。排队时结果里的 `queueReason` 说明在等哪个账号的哪个任务。直连账号的只读查询（`get`、`list`、`status`）不用排队。

通常要多久：

| 工具 | 时间 |
| --- | --- |
| `test.echo` | 立刻 |
| `chat` | 10–60 秒 |
| `search` | 10–20 秒 |
| `slides` | 约 25 秒 |
| `canvas` | 约 30 秒 |
| `image` | 约 45 秒 |
| `learning` | 20–70 秒 |
| `video` | 75–105 秒 |
| `music` | 90–100 秒 |
| `research` | 2–10 分钟，个别超过半小时 |

前面有排队时要加上排队的时间。音乐和视频最多等 10 分钟，深度调研最多 60 分钟，agent 最多 30 分钟。

## 5. 怎么看结果

| `status` | 意思 |
| --- | --- |
| `queued` / `running` | 还在进行 |
| `succeeded` | 服务拿到了回应，内容在 `result`。带 `notice` 时见下 |
| `failed` | 没成，原因在 `error` |
| `cancelled` | 开始前取消了 |
| `interrupted` | 结果未定（等超时、服务重启、执行中被取消）。不要直接重发，先看 `error` 和 `progress`，有对象 ID 就用工具的 `get` 回读。服务重启后会自动接着取回期限内的任务（手动取消的除外）。带 `recovery.state: fetching` 时服务正在自动取回，`get <任务号> --wait` 可以等到最终结果 |

`succeeded` 带 `notice` 表示还有话要交代，成品不一定到手。看 `notice` 和状态字段（`researchState`、`agentState`、`podcastState`、`mediaState`）：还不是 `completed` 就按提示用工具的 `get` 回读，是 `failed` 就是没做成。

生成的文件路径在 `result.artifacts`。

`failed` 的 `error` 开头是错误码（`REFUSED`、`TOOL_LIMIT` 等），含义和下一步见[错误码](runtime.md#失败错误码)。音乐、视频、播客、深度调研、agent 等满上限没出结果时是 `interrupted`，服务在后台继续取回，也可以用 `progress` 里的 ID 执行 `get`。后台核对结果不明的提交见[未决提交](accounts.md#未决提交)（`gmax pending`），删掉本服务留在网页历史里的对话见[清理](cleanup.md)（`gmax cleanup`）。

## 6. 找以前的任务

```powershell
gmax list
gmax list --status failed --tool gemini.video
gmax list --all
gmax get <任务号>
gmax cancel <任务号>
```

`list` 默认只列最近 20 条：任务号、工具、操作、账号、状态、时间。完整内容用 `get`。

两种 `get` 不一样：`get <任务号>` 查任务；工具的 `get` 操作（如 `{"operation":"get","videoId":"..."}`）用对象 ID 让服务回读 Gemini 上的成品，对象 ID 在任务的 `result` 或 `progress` 里。

## 7. 参数放文件里，和编码

长参数或带引号的内容可以存成文件：

```powershell
gmax run gemini.chat --input .\ask.json --wait
```

文件要是 UTF-8 或 UTF-16（带不带 BOM 都行）。Windows PowerShell 5.1 里用 `Set-Content -Encoding UTF8` 或直接 `>`、`Out-File` 保存；不带 `-Encoding` 的 `Set-Content` 写的是系统本地编码，中文会被拒绝。

| | Windows PowerShell 5.1（系统自带） | PowerShell 7 |
| --- | --- | --- |
| 管道发中文 | 先设 `$OutputEncoding` | 默认就行 |
| JSON 直接写在命令行上 | 不行，双引号会被去掉 | 可以 |
| 管道 `-` 和 `--input` | 可以 | 可以 |

cmd 不认单引号，用 `--input`。

中文已经变成一串 `?` 或替换字符时，命令行在提交前就拒绝，不耗额度。问号本来就是要发的内容时加 `--keep-question-marks`。

## 8. 常见报错

| 报错 | 怎么办 |
| --- | --- |
| 找不到本机服务、连接信息无效或没有响应 | 先运行 `gmax doctor`，核对数据目录。确认服务已停止时可用 `gmax doctor --fix service` 启动 |
| `没有工具 …` | 按提示改工具名 |
| `Invalid JSON input.` | 按提示的行列改；5.1 里别把 JSON 直接写在命令行上 |
| `Invalid tool input: …` | 按提示补字段或改值，`help <工具>` 看全部字段 |
| `Tool unavailable` | 工具没开放，`gmax tools` 看 `reason` |
| `Conflicting request ID` | 先找原任务核对内容。只有确定是新请求才换编号 |
| `Task not found` | 用 `list` 找任务号 |

### 只修需要的那一项

`gmax doctor` 只检查。根据诊断结果选择一条，每次只修一个目标。修完重开相应的终端或客户端，重新检查。

| 要修什么 | 命令 |
| --- | --- |
| 环境和命令路径 | `gmax doctor --fix environment` |
| 已停止的服务 | `gmax doctor --fix service` |
| Claude Code 连接 | `gmax doctor --fix claude` |
| Codex 连接 | `gmax doctor --fix codex` |
| Cursor 连接 | `gmax doctor --fix cursor` |

如果新开终端仍找不到 `gmax`，请让 AI「检查 Google AI Maximize 的安装和命令路径，只修复环境」，或按[安装说明](release-direct.md)处理。
