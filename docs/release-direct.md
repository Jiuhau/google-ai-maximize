# 正式开通直连服务

在普通 PowerShell 运行下面一行，安装和更新使用同一条命令。它会执行公开仓库 main 上的脚本，请先确认来源可信。

```powershell
irm https://raw.githubusercontent.com/Jiuhau/google-ai-maximize/main/install.ps1 | iex
```

已有源码请直接在主目录运行 `.\install.cmd`，不要在临时工作树登记自启。同名任务指向其他目录时会停止安装，原任务不变。`<仓库>` 指主目录检出（`main`），命令在 PowerShell 里执行。

## 运行形态

| 项 | 值 |
| --- | --- |
| 代码 | `<仓库>` 的 `main`。不要从工作树运行，工作树会被删除 |
| Node 依赖 | `<仓库>\node_modules`（`npm ci`） |
| Python 环境 | `<仓库>\direct\.venv`（`uv sync --frozen --project direct --python 3.13`），服务固定从这里启动 worker |
| 数据目录 | `%LOCALAPPDATA%\Google AI Maximize Direct`（账号、登录、任务、授权都在这里，换代码位置不用重登） |
| 启动方式 | 计划任务 `GoogleAIMaximize`，本人登录时启动，不提权，`conhost --headless` 无窗口 |
| 代理 | 守护脚本去掉继承的 `HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`，只给 Google 请求设 `GAM_PROXY`（新安装默认直连。旧版已有账号的机器保留原来的本机代理默认值，可用用户环境变量 `GAM_PROXY` 指定） |
| 崩溃重启 | `scripts\autostart\supervise.mjs` 守护：跑满 1 分钟后退出的 1 秒后重启，连续秒退的间隔加倍，最长 5 分钟。守护脚本自身异常退出时计划任务再重启 3 次 |
| 日志 | 数据目录 `logs\serve.log`，超过 5 MB 时在下次启动服务前轮换到 `serve.previous.log` |
| 端口 | 每次随机，地址和令牌写在数据目录 `connection.json` |

## 安装器做了什么

1. 在线入口优先用 Git 克隆 main 或按快进方式更新，缺 Git 时用 main 的 ZIP。默认位置 `%LOCALAPPDATA%\Programs\GoogleAI-Maximize`，可通过 `GAM_INSTALL_DIR` 指定。下载后和本地安装一样调用 `.\install.cmd`。
2. 检查前置软件。缺哪项就按提示执行相应命令，然后打开新终端重试。安装器不替用户批准其他软件的安装。

   ```powershell
   winget install -e --id OpenJS.NodeJS.LTS
   winget install -e --id Python.Python.3.13
   winget install -e --id astral-sh.uv
   winget install -e --id Google.Chrome
   ```

3. 更新前检查排队和运行中的任务，有任务就等结束后再更新。安装器调用 `npm ci` 和 `uv sync --frozen --project direct --python 3.13`。升级旧直连账号时先在数据目录备份 `accounts.before-login-<时间>.json`，只改账号清单，保留原登记、停用状态、池和工具偏好。不会重登或搬走浏览器资料。
4. 注册普通权限的登录自启任务 `GoogleAIMaximize`，已存在且指向本目录就沿用。启动后检查 `gmax status` 对应的本机服务。给 Claude Code 和 Codex 执行下列登记（实际传入绝对路径）。已有同名项就跳过，其他客户端按安装器打印的 JSON 配置。

   ```powershell
   claude mcp add --scope user google_ai_maximize -- node "<仓库>\src\stdio.js"
   codex mcp add google_ai_maximize -- node "<仓库>\src\stdio.js"
   ```

5. 把项目 `bin` 目录加入当前用户的 PATH。重开终端后可在任意目录运行 `gmax status`、`gmax login`。用原始命令手动维护时，`node src/main.js status` 和 `gmax login` 仍然可用。

## 第一次使用

重新打开 AI 客户端，在 `/mcp` 检查工具。全新安装有 29 项，包括 12 个 Gemini、6 个 AI Studio、5 个 Flow、AI Mode、Flow Music、登录、两个查询和本地回显。播客关闭。在 Claude Code 输入 `/mcp__google_ai_maximize__login`，或在 Codex、Claude Code 说「登录」。先无头核对现有登录，同号且各池已就绪时无需操作。只差 Flow Music 时只打开该页。需要登录时，密码和验证码只在 Google 页面输入，关掉专用浏览器后自动登记和启用。Flow Music 的首次同意由本人操作，AI Studio 展示条款原文后输入 yes 才同意，直接回车跳过。建提醒另需本人关联 Google Tasks。见[登录步骤](../README.md#登录和开通)和[手动命令参考](direct-accounts.md)。

## 只读核对

用 `gmax status` 核对服务。用 `quota_status` 查看额度，传 `accountId` 可限定账号，加 `noBrowser: true` 只读现有会话、强制查新读数且不打开专用浏览器。会话过期时可能无法获得新读数。需要验证任务回读时可调用 `test_echo` 再用 `task_get` 读取，不消耗生成额度。重新登录和管理开关无需重启服务。

## 手动重启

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

## 回退

```powershell
cd <仓库>
.\scripts\autostart\rollback.ps1                  # 可先加 -WhatIf
.\scripts\autostart\rollback.ps1 -StartOldService  # 同时按旧方式启动旧服务
```

它删除计划任务、停掉守护脚本和它起的服务，数据目录不动。多个客户端共用一个中转脚本的，加 `-Bridge <脚本路径>`，它会用同目录的 `<脚本名>.before-release` 备份还原该脚本（备份要在开通前自己留好）；不传就不动任何客户端脚本。不再使用时，按各客户端的配置方式撤掉 MCP 登记；已开着的会话要重连 MCP。
