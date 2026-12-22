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

1. 停掉手动起的服务。用下面的命令找，相对路径 `src\main.js serve` 和仓库根目录绝对路径的两种都要停：

   ```powershell
   Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object CommandLine -match 'main\.js.*serve' | Select-Object ProcessId,CreationDate,CommandLine
   ```

2. 合入 `main` 并装依赖：

   ```powershell
   python "$env:USERPROFILE\.agents\skills\dev-branch-worktree\scripts\wt.py" -C <仓库> finish release/direct -m "直连服务正式开通"
   cd <仓库>
   npm ci
   uv sync --frozen --project direct --python 3.13
   ```

3. 登记播客操作（服务停着时做）。播客自 2026-12-22 起暂时关闭（Google 端持续失败，当天 7 次都在约 30 分钟时失败），登记保留不影响关闭状态；重新打开用 `node src\main.js tool gemini.podcast on`（见[播客说明](direct-tasks.md#播客)）。每个账号两条，需要交互终端，每条由本人输入屏幕上的 `ACCEPT ……` 确认串。播客没有成功出过音频，登记依据是用户决定开通：

   ```powershell
   $env:GAM_HOME = Join-Path $env:LOCALAPPDATA 'Google AI Maximize Direct'
   $env:GAM_PROXY = 'http://127.0.0.1:7897'
   Remove-Item Env:HTTP_PROXY, Env:HTTPS_PROXY -ErrorAction SilentlyContinue
   foreach ($account in 'personal', 'ultra') {
     foreach ($operation in 'generate', 'get') {
       node src\accounts-cli.js accept $account gemini.podcast $operation --record direct-podcast-20261222-$operation
     }
   }
   node src\accounts-cli.js check personal
   node src\accounts-cli.js check ultra
   ```

   `check` 只读，不发消息。两个账号的 `paidFallbackState` 都要是 `disabled`、`quotaState` 是 `available`。

4. 注册自启并启动（先加 `-WhatIf` 看一遍也可以）：

   ```powershell
   .\scripts\autostart\register.ps1 -Start
   node src\main.js tools
   ```

   `tools` 里两个账号都应有可用操作。`$env:GAM_HOME` 沿用第 3 步的值。

5. 切换客户端脚本：`.\scripts\autostart\switch-bridge.ps1 -Mode on`
6. 按下一节给其余客户端补登记，账号总登记一并补上。
7. 按「冒烟清单」逐端验证。

建提醒是可选项，不影响开通：账号要先关联 Google Tasks，由账号本人决定，命令是 `node src\accounts-cli.js tasks-connect <账号>`（授权范围见 [账号说明](accounts.md)）。`ultra` 已于 2026-12-22 关联，`personal` 未关联。

## 各 AI 客户端接入

各客户端登记的都是同一个脚本 `%USERPROFILE%\.agents\mcp\google-ai-maximize\bridge.mjs`。它原来只读旧数据目录、只放行 `test_echo`，超时 2 秒。`switch-bridge.ps1 -Mode on` 把它换成调用本项目的 `src\stdio.js` 读正式数据目录（原文件备份为 `bridge.mjs.before-release`），已登记的客户端不用改配置。

| 客户端 | 原生配置 | 开通前 | 要做的 |
| --- | --- | --- | --- |
| Codex | `~\.codex\config.toml` 的 `[mcp_servers.google_ai_maximize]` | 已登记 | 加 `tool_timeout_sec = 90`（脚本内单次调用最长 75 秒） |
| Claude 默认档、ccd、ccd-v | 各档的 `.claude.json` | 未登记 | 新增 |
| Antigravity（两个号共用配置） | `~\.gemini\config\mcp_config.json` | 未登记 | 新增 |
| Kimi | `<KIMI_CODE_HOME>\mcp.json` | 未登记 | 新增 |

不直接改原生配置。编辑唯一源 `%USERPROFILE%\.agents\mcp\servers.json`（先复制一份备份）：在 `targets` 的 `claude.ccd.global`、`claude.ccd-v.global`、`claude.default.global`、`agy.global`、`kimi.global` 的 `servers` 里各加 `"google_ai_maximize": {}`，在 `codex.global` 现有条目里加 `"tool_timeout_sec": 90`。`mcpServers` 定义不用动。然后：

```powershell
cd "$env:USERPROFILE\.agents"
$targets = 'claude.ccd.global','claude.ccd-v.global','claude.default.global','agy.global','kimi.global','codex.global' |
  ForEach-Object { '--target', $_ }
python -B bin\mcp-sync.py --plan --json @targets    # 应只有 5 个新增、codex 1 个修改
python -B bin\mcp-sync.py --apply <预演给出的 token> @targets
python -B bin\mcp-sync.py --plan --json @targets    # 应无改动
```

新开的会话才会加载。

### 账号总登记

`%USERPROFILE%\.agents\agents-registry.json` 里各账号声明的 `access.mcp` 要跟着补 `google_ai_maximize`，否则中控台「AI 接入」页报 MCP 缺失。上面 5 个目标对应 Claude 各账号、Antigravity 两个号（共用配置，两个都补）和 Kimi；Codex 原来就有。

先备份这个文件。只用登记命令改，账号 id 用 `list` 查。`access` 只合并一层，`mcp` 要给完整列表（原列表加上本项）。在 PowerShell 7 或 Git Bash 里执行，Windows PowerShell 5.1 会吞掉 JSON 里的引号。

```powershell
cd "$env:USERPROFILE\.agents"
node bin\agents-registry.mjs list
node bin\agents-registry.mjs update <账号 id> --data '{"access":{"mcp":["<原有各项>","google_ai_maximize"]}}'
python -B bin\agent-check.py access      # 这几个账号的 MCP 不应有缺失
python -B maintenance\ai-lint.py         # 应返回 0
```

### 取结果

工具调用只返回任务记录（含 `id`），结果用 MCP 资源 `tasks:///<id>` 读。2026-12-22 开通冒烟实测：Claude、Codex、Antigravity 能读资源；Kimi 不能，要用命令行 `node <仓库>\src\main.js get <id>`（服务设过 `GAM_HOME` 才需要设成同一个）。

## 旧服务

旧服务是从仓库根目录手动起的 `src\main.js serve`，用当时的默认数据目录 `%LOCALAPPDATA%\Google AI Maximize`（现在的默认规则见 [README](../README.md#数据目录)），只有回显工具，没有自启入口。开通第 1 步停掉即可，数据目录保留。

## 冒烟清单

不冒烟播客（已暂时关闭）。

服务侧一次（不发消息）：`node src\main.js tools`，两个账号 `quotaState` 为 `available`。额外扣费状态未知或已开启时账号整体不可用，开通第 3 步的 `check` 已逐号确认过。

每个客户端各开一个新会话：

1. 工具清单里有 `test_echo` 和 12 个 `gemini_*`（播客关闭期间没有 `gemini_podcast`）。
2. 调 `test_echo` `{"text":"ping"}`，读结果为 `succeeded`。不耗额度。
3. 调一次 `gemini_chat` `{"operation":"new","prompt":"只回复 OK","requestId":"smoke-<客户端>-1"}`，读结果为 `succeeded`。这是唯一的真实请求。结果不明时不要换 `requestId` 重发，先用 `get` 回读。

全部做完再看一次 `tools` 的两个窗口余量，并在 Gemini 网页确认“额外用量”仍为关闭。

## 回退

```powershell
cd <仓库>
.\scripts\autostart\rollback.ps1                  # 可先加 -WhatIf
.\scripts\autostart\rollback.ps1 -StartOldService  # 同时按旧方式启动旧服务
```

它删除计划任务、停掉守护脚本和它起的服务、把 `bridge.mjs` 还原。数据目录不动。已开着的会话要重连 MCP。

还原脚本后，新增登记的客户端指向的也是旧的回显脚本。要把它们的登记一并撤掉：在 `servers.json` 那 5 个目标里，把 `google_ai_maximize` 从 `servers` 移到 `remove`（写成 `"google_ai_maximize": {}`），`codex.global` 去掉 `tool_timeout_sec`，再预演、应用一次。`mcp-sync.py --rollback <批次>` 按整个文件核对，Claude 的配置常被客户端自己改写，可能拒绝回滚，所以用上面的办法。

撤掉客户端登记时，账号总登记里补的 `google_ai_maximize` 也一起撤：同样用 `update` 给出去掉本项的 `mcp` 列表（Claude、Antigravity、Kimi 各账号；Codex 保留），再跑一次接入检查和 `ai-lint.py`。
