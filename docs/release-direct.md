# 正式开通直连服务

把直连服务从工作树里的手动进程换成登录自启的正式服务，并让各 AI 客户端连上。`<仓库>` 指主目录检出（`main`），命令在 PowerShell 里执行。

## 运行形态

| 项 | 值 |
| --- | --- |
| 代码 | `<仓库>` 的 `main`。不要从工作树运行，工作树会被删除 |
| Node 依赖 | `<仓库>\node_modules`（`npm ci`） |
| Python 环境 | `<仓库>\direct\.venv`（`uv sync --frozen --project direct --python 3.13`），服务固定从这里启动 worker |
| 数据目录 | `%LOCALAPPDATA%\Google AI Maximize Direct`（账号、登录、任务、授权都在这里，换代码位置不用重登） |
| 启动方式 | 计划任务 `GoogleAIMaximize`，本人登录时启动，不提权，`conhost --headless` 无窗口 |
| 代理 | 守护脚本去掉继承的 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`，只给 Google 请求设 `GAM_PROXY`（默认 `http://127.0.0.1:7897`） |
| 崩溃重启 | `scripts\autostart\supervise.mjs` 守护：跑满 1 分钟后退出的 1 秒后重启，连续秒退的间隔加倍，最长 5 分钟。守护脚本自身异常退出时计划任务再重启 3 次 |
| 日志 | 数据目录 `logs\serve.log`，超过 5 MB 时在下次启动服务前轮换到 `serve.previous.log` |
| 端口 | 每次随机，地址和令牌写在数据目录 `connection.json` |

## 开通步骤

先确认没有正在运行的任务（停服务会把进行中的生成记成结果不明）。

正式服务已经在跑、换了代码要重启时：守护进程（`scripts\autostart\supervise.mjs`）和它起的服务进程是两个 `node.exe`，两个都要结束，只停计划任务的话旧进程还在。重启后核对两个新进程的启动时间都晚于重启时刻，否则跑的还是旧代码：

```powershell
cd <仓库>
$since = Get-Date
$ours = { Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object {
    $_.CommandLine -like "*$PWD\scripts\autostart\supervise.mjs*" -or $_.CommandLine -like "*$PWD\src\main.js*--supervised*" } }
Stop-ScheduledTask -TaskName GoogleAIMaximize
& $ours | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName GoogleAIMaximize
Start-Sleep 5
$since; & $ours | Select-Object ProcessId,CreationDate
```

1. 停掉手动起的服务。用下面的命令找，相对路径 `src\main.js serve` 和仓库根目录绝对路径的两种都要停：

   ```powershell
   Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -match 'main\.js.*serve' | Select-Object ProcessId,CreationDate,CommandLine
   ```

2. 在 `<仓库>` 的 `main` 上装依赖：

   ```powershell
   cd <仓库>
   npm ci
   uv sync --frozen --project direct --python 3.13
   ```

3. 登录账号并逐个登记要开放的操作（服务停着时做，见 [README](../README.md#登录和开通)），然后只读核对：

   ```powershell
   node src\accounts-cli.js check <账号别名>
   ```

   `paidFallbackState` 要是 `disabled`、`quotaState` 是 `available`。播客[暂时关闭](direct-tasks.md#播客)，可以不登记。

4. 注册自启并启动（先加 `-WhatIf` 看一遍也可以）：

   ```powershell
   .\scripts\autostart\register.ps1 -Start
   node src\main.js tools
   ```

   `tools` 里启用的账号应有可用操作，再用 `pool gemini on`、`tool <名称> on` 打开要用的工具。

5. 接入 AI 客户端：按 [README 的 MCP 配置](../README.md#用-mcp)登记 `src\stdio.js`。用统一脚本管理多个客户端的，可把各客户端都指向 `src\stdio.js`，具体做法自行安排。
6. 按「冒烟清单」逐端验证。

建提醒是可选项，不影响开通：账号要先关联 Google Tasks，由账号本人决定，命令是 `node src\accounts-cli.js tasks-connect <账号>`（授权范围见[账号说明](accounts.md#首次使用前的准备)）。

## 旧服务

旧服务是从仓库根目录手动起的 `src\main.js serve`，用当时的默认数据目录 `%LOCALAPPDATA%\Google AI Maximize`（现在的默认规则见 [README](../README.md#数据目录)），只有回显工具，没有自启入口。开通第 1 步停掉即可，数据目录保留。

## 冒烟清单

不冒烟播客（已暂时关闭）。

服务侧一次（不发消息）：`node src\main.js tools`，启用的账号 `quotaState` 为 `available`。额外扣费状态未知或已开启时账号整体不可用，开通第 3 步的 `check` 已逐号确认过。

每个客户端各开一个新会话：

1. 工具清单里有 `test_echo` 和 12 个 `gemini_*`（播客关闭期间没有 `gemini_podcast`）；[开通了 AI Studio 池](aistudio.md)的还有 `aistudio_generate`、`aistudio_video`、`aistudio_speech`、`aistudio_music`、`aistudio_transcribe` 和 `aistudio_image`（在 `tools` 里关掉的不出现）。[AI Mode 池](aimode.md)传输层没接上前不用开通，清单里没有 `aimode_search`。
2. 调 `test_echo` `{"text":"ping"}`，读结果为 `succeeded`。不耗额度。
3. 调一次 `gemini_chat` `{"operation":"new","prompt":"只回复 OK","requestId":"smoke-<客户端>-1"}`，读结果为 `succeeded`。这是唯一的真实请求。结果不明时不要换 `requestId` 重发，先用 `get` 回读。

全部做完再看一次 `tools` 的各账号两个窗口的余量，并在 Gemini 网页确认“额外用量”仍为关闭。

## 回退

```powershell
cd <仓库>
.\scripts\autostart\rollback.ps1                  # 可先加 -WhatIf
.\scripts\autostart\rollback.ps1 -StartOldService  # 同时按旧方式启动旧服务
```

它删除计划任务、停掉守护脚本和它起的服务，数据目录不动。多个客户端共用一个中转脚本的，加 `-Bridge <脚本路径>`，它会用同目录的 `<脚本名>.before-release` 备份还原该脚本（备份要在开通前自己留好）；不传就不动任何客户端脚本。不再使用时，按各客户端的配置方式撤掉 MCP 登记；已开着的会话要重连 MCP。
