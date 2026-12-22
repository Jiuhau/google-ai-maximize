# Google AI Maximize

在 Windows 本机管理 Gemini Apps 账号、额度和任务。命令行、HTTP、MCP 共用同一份记录和开关。**新安装默认只有本地回显 `test.echo` 可调用。** 要查当前账号能做什么，运行 `node src/main.js tools --available`，再用 `node src/main.js help <工具名>` 看对应操作。

**服务已经在运行、只想用命令行**：看[上手说明](docs/cli-quickstart.md)。每个工具的字段和可复制示例见[字段表](docs/cli-tools.md)。

13 项 Gemini 工具已接入统一的任务与账号管理框架，各项已有受限的网页操作实现。所有 Gemini 操作仍待真实账号逐项验收，公开代码不附带已放行账号。网页执行依赖用户授权的 BrowserSkill 访问 Gemini Apps；独立 Gemini SDK 直连已接入文本新建、同一会话续聊、[深度调研](docs/direct-research.md)、[联网搜索和文件分析](docs/direct-find.md)、[图片、画布、幻灯片](docs/direct-media.md)、[音乐与视频](docs/direct-av.md)和[学习工具](docs/direct-learning.md)，需完成专用登录、账号和费用资格验收。反重力额度、付费 API 和匿名网关均不作为替代执行入口。

## 本机 Gemini SDK 直连

仅供 Windows 本机个人使用。独立的 Gemini-API 2.1.1（AGPL-3.0）通过 Python 3.13 子进程调用，Node 24 的任务、账号、额度和操作开关沿用原框架。逻辑模型为 Auto，无需开启网页控制。各工具支持哪些操作见[下面的能力表](#4-查看-13-项能力)。

在该项目目录安装依赖（已安装可跳过）。

```powershell
npm ci
uv sync --frozen --project direct --python 3.13
```

双击 `direct-check.cmd` 查看专用登录、5 小时与每周余额、额外扣费状态。终端自动检查用 `.\direct-check.cmd --check`，结束后立即返回。检查不登记账号、安装依赖、启用工具或发送消息。

Google 请求使用项目自有代理 `GAM_PROXY`（未设置时沿用 `HTTPS_PROXY`，都没有则直连）；`direct-check.cmd` 在未设置 `GAM_PROXY` 时默认 `http://127.0.0.1:7897`（本机 Clash），只作用于 Google 请求，专用浏览器用同一代理（`--proxy-server`，不带账号密码，系统代理关闭时也能登录），连接专用浏览器的本机调试端口不走代理。

首次登录在本机交互终端运行 `.\direct-check.cmd --login`。输入 YES 确认后，服务使用本机 Chrome（未安装时使用 Edge）打开自己的专用浏览器目录。本人登录 Gemini，关闭该专用窗口后回到终端按回车。程序随后无界面启动同一目录，使用仅绑定本机回环地址的随机调试端口读取 SDK 所需会话，关闭浏览器，只读核对认证状态及模型，成功后通过当前 Windows 用户 DPAPI 加密保存。此过程无需复制凭据或发送消息。

默认账号别名为 `personal`，数据目录按[统一规则](#数据目录)确定，默认是 `%LOCALAPPDATA%\Google AI Maximize Direct`。专用浏览器数据在该目录的 `direct\browser-profiles\personal\data`。服务、账号管理、登录、检查及验收须使用同一 Windows 用户和同一目录。会话失效时直接使用专用目录无界面重新获取（Chrome 的设备绑定会话需要整套 `__Secure-*` 会话 cookie，仅 1PSID/1PSIDTS 会被 Google 重定向到登录页，所以保存并发送整套，不保存 `_ga` 等无关项；不再依赖 SDK 单独轮换 1PSIDTS）。旧格式（只有两项）的保存会在下次使用时自动重取；仍失效则报告 `LOGIN_REQUIRED`，请重新执行登录命令。若会话身份改变，使用新别名重新登记，以保护既有会话和未决请求。

本人已有专用授权且只读检查通过后，在对应服务停止时运行 `.\direct-check.cmd --verify`（同等命令为 `node direct/verify.mjs personal`）。只在交互式终端明确确认后，使用固定的随机数字提示最多发送两轮，期间每轮重新核对专用绑定、余额和费用。两轮回答匹配时返回记录编号，记录保存在本机私有目录；中途失败也保留已有证据，首次发送后任一窗口耗尽即停止。重复尝试会停止，需要本人核对。该命令不登记或启用账号。

旧服务占用默认目录时可以保留它运行，新建隔离目录。这时两边都要把 `GAM_HOME` 设成这个新目录。以下连续示例使用默认目录，不用设。先完成专用登录及只读检查。两轮分别记录发送前和发送后全新额度证据、时间、费用及回答匹配情况，观察到剩余量减少仍需独立核实扣量。获得独立验收证据并核实后再运行后续账号管理命令（替换记录编号，已登记账号跳过 direct-add）。服务锁不允许同一目录同时启动两个服务或验收。

```powershell
.\direct-check.cmd --login
.\direct-check.cmd --check
.\direct-check.cmd --verify
node src/accounts-cli.js direct-add personal
node src/accounts-cli.js accept personal gemini.chat new --record "<记录编号>"
node src/accounts-cli.js accept personal gemini.chat continue --record "<记录编号>"
node src/accounts-cli.js enable personal
npm start
```

新服务启动后，从另一个 PowerShell 用 node src/main.js pool gemini on 和 node src/main.js tool gemini.chat on 开启工具。双窗口均有正余量且额外扣费明确关闭才允许自动生成。费用未知也会阻止发送。账号操作详见 [直连账号管理](docs/direct-accounts.md)，登录与本地保护见 [SDK 说明](docs/direct-sdk.md)。长期运行（登录自启、AI 客户端接入、回退）见 [正式开通](docs/release-direct.md)。

**播客暂时关闭。** 本机正式服务已关掉 `gemini.podcast`：Google 端持续失败，2026-12-22 当天 7 次都在约 30 分钟时失败。要重新打开，在仓库根目录执行下面两行，不用重启服务。详见[播客说明](docs/direct-tasks.md#播客)。

```powershell
node src\main.js tool gemini.podcast on
```

已通过隔离 CLI → Node → Python → 实装 SDK 两轮续聊及重复请求联测，HTTP 末端由脱敏 Wire 响应，执行了真实 SDK 的协议和 DPAPI。复现隔离验证使用 `node direct/e2e.mjs`，`npm test` 也会跑它；没有 `direct/.venv`（例如工作树里）时跳过，用环境变量 `GAM_DIRECT_PYTHON` 指向已有环境的 `python.exe` 即可运行。真实订阅账号的验收结果写在各分工具文档里。

## 首次使用前的准备

有些工具依赖账号在 Gemini 里先连接对应的 Google 应用。这一步由本人在网页里确认，本项目只负责打开页面和说明，不会代为同意。

| 工具 | 需要的已连接应用 |
| --- | --- |
| `gemini.schedule` 新建（计划任务 / 提醒） | Google Tasks |

每个账号分别关联。这一步可选，在项目目录运行：

```powershell
node src/accounts-cli.js tasks-connect <账号>
```

命令用该账号的专用浏览器打开两页：一页说明要点哪里、授权范围是什么，一页是 Gemini 的 Google Tasks 连接页。你做完（或决定不关联）后关掉整个浏览器窗口，命令无界面再读一次这个页面核验，不向 Gemini 发消息。确认已关联时自动清除「未连接 Tasks」记录。服务运行中也能用；服务正在用这个账号时会提示稍后再试。数据目录按[统一规则](#数据目录)确定；代理同专用登录，未设置 `GAM_PROXY` 时用 `http://127.0.0.1:7897`。

手动做法：登录 [gemini.google.com](https://gemini.google.com)，点左侧「自定义」→「关联应用」→「Google Workspace」，在应用列表里选「Google Tasks」，点「关联」（直达页：<https://gemini.google.com/customize/connectors/connector_google_tasks>）。名称按 2026-12-22 的中文界面记录。

**关联前请看清授权范围。** 点「关联」弹出的是「要将 Google Workspace 关联到 Gemini 吗？」：授权的是整套 Google Workspace（邮件、云端硬盘、日历、文档、Keep、Tasks 等），框里不能只勾 Tasks；正文写明会共享邮件、文件、活动、位置等信息，会经人工审核，可能用于改进和训练模型。是否关联由你自己决定。不关联也能用其他工具，只是这个账号建不了提醒。

没打开时，建任务会失败并报 `TASKS_NOT_CONNECTED`：任务没有建出来，已用掉的额度不退。服务记住这个账号，再指定它新建会直接返回同样的提示（列出可用的其他账号），不向 Gemini 发请求。自己在网页里关联的，运行 `node src/accounts-cli.js tasks-reset <账号>`（不用停服务）；不重置则 24 小时后自动再试。

## 1. 先在本机跑通任务

需要 Windows、Node.js 24.14+ 和本项目源码。在项目目录打开 PowerShell，系统自带的 5.1 和 PowerShell 7 都可以；5.1 发中文前必须设下面的 `$OutputEncoding`，也不能把 JSON 直接写在命令行上（[说明](docs/cli-quickstart.md#7-参数放文件里和编码)）。建议首次试用单独的数据目录，避免复用已有账号和任务。下例目录应为空，两个终端须使用同一路径。

```powershell
$env:GAM_HOME = Join-Path $env:LOCALAPPDATA 'Google AI Maximize Trial'
npm ci
npm start
```

看到本机地址后保持终端运行，按 Ctrl+C 可停止。另开一个 PowerShell，在同一项目目录执行以下命令。

```powershell
$env:GAM_HOME = Join-Path $env:LOCALAPPDATA 'Google AI Maximize Trial'
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
node src/main.js status
node src/main.js tools --available
'{"text":"你好","writeFile":true}' | node src/main.js run test.echo -
node src/main.js list
node src/main.js get "<上一步返回的任务 id>"
```

`run` 会直接打印结果：`result.text` 返回“你好”，`result.artifact` 给出本地文件路径。耗时长的任务先返回任务号，加 `--wait` 可以一直等到出结果。全程无需 Google 账号。

## 2. 登记账号、检查额度及开启服务

账号管理命令使用与服务相同的 `GAM_HOME`。先正常停止该数据目录下的服务。在目标浏览器中由账号本人登录 Gemini Apps，并安装、连接已授权的 BrowserSkill CLI 和扩展。用 `bsk browsers` 确认可用浏览器及唯一标签。

```powershell
node src/accounts-cli.js add demo --browser "<唯一浏览器标签>"
node src/accounts-cli.js check demo
node src/accounts-cli.js list
```

将 `demo` 换成自定的本地别名。若目标 Gemini 地址含 `/u/数字/`，在 add 命令末尾加上 `--profile` 和该实际数字；其他情况省略。add 自动绑定账号身份，新账号默认关闭、验收白名单为空，无需手工复制身份摘要。check 只读探测，list 列出本地登记和优先顺序。账号绑定失败、登录失效或权限拒绝时，先检查实际账号和正常授权。详见[本地账号管理](docs/onboard.md)。

check 的主要结果包括 5 小时及每周用量窗口（`remainingPercent` 为剩余百分比，`usedPercent` 为已用百分比）、可得的刷新时间、`quotaState`、`paidFallbackState` 和不可用原因 `reason`。费用状态必须为 `disabled`，两个适用窗口必须有可核实的正余量。费用状态 `enabled` 表示可额外收费，`unknown` 表示无法确认，此时保留已核实的用量读数，调用保持关闭。只读检查中的 `available` 是账号资格，最终可用性还需服务实时检查（`runtimeAvailability: "unknown"`）。详见[只读探测及费用判定](docs/browser.md)。

独立只读 probe 在已合法核准双窗口数据、随后模式读取被拒绝时，仅在非绑定模式保留脱敏的历史额度观测，模型为空并返回非零状态。该诊断不能用于绑定或调用，权限拒绝后停止检查；账号管理和服务继续拒绝不完整探测。详见[独立检查边界](docs/browser.md)。

仅在对应操作已逐项核实实际原生功能、账号身份、独立 Apps 扣量、适用专项额度和无额外收费后，才使用本地命令登记该操作。离线测试、用量观测和开关均不能代替实测验收。check 展示实现、网页入口、当前资格、登记来源与可调用候选。accept 需要真人在终端确认独立验收记录，revoke 撤销具体操作。[账号配置字段与未决提交](docs/accounts.md)

```powershell
node src/accounts-cli.js accept demo gemini.chat new --record "<独立验收记录编号>"
node src/accounts-cli.js enable demo
node src/accounts-cli.js disable demo
node src/accounts-cli.js prioritize demo
node src/accounts-cli.js revoke demo gemini.chat new
```

enable/disable 控制账号资格；prioritize 将该账号移至首位。未指定账号的新任务优先用快重置且还有余量的账号，其次选剩余额度最多的（相同时靠前者优先，[完整规则](docs/accounts.md)），接单后固定所属账号；更换绑定使用新别名。完成账号管理后重新启动服务，另一个相同数据目录的终端可以管理池和工具开关。

```powershell
node src/main.js pool gemini on
node src/main.js tool gemini.chat on
node src/main.js tools
node src/main.js tools --available
```

`tools` 展示全部工具及当前 `reason`、`effective`；`tools --available` 只展示实时可调用的工具及开放操作。账号带 `refreshing: true` 表示显示的是上一次结果、新探测还在进行；遇到 Probe pending（首次探测超时）稍后重查。将 on 改为 off 可关池或单项工具，历史和单项偏好会保留。开关仅管理本机接单，云端收费设置及已提交任务需由账号本人在 Gemini 核查。

## 3. 准备素材和一次性授权

**素材只在本机导入。** 使用已登记账号别名（下例为 demo）和数据目录外的文件，单个文件最多 20 MiB。也可按成功任务的文件名导入同账号成品。两种方式选一种。

```powershell
node src/assets-cli.js import demo "<本机资料文件路径>"
node src/assets-cli.js import-task demo "<Gemini 任务 id>" "<原始成品文件名>"
```

保存返回的 `ref`。只有明确支持素材的操作才把它放进 `inputRefs`，不能传本机路径、任意网址或大段 Base64。导入成功只说明本地存储和检查通过。详见[素材格式和归属限制](docs/assets.md)及[浏览器文件传输](docs/transfer.md)。

**需要人工批准时**，先核对实际目标、账号、来源、计划全文、版本和影响。以下以确认调研计划为例，仅说明授权步骤。只有对应操作已开放且获得真实计划后才使用。替换占位值，在交互式 PowerShell 中运行。

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$proposal = @{
  accountId = 'demo'
  name = 'gemini.research'
  input = @{
    accountId = 'demo'
    operation = 'confirmPlan'
    requestId = [guid]::NewGuid().ToString()
    researchId = '<本地研究 ID>'
    planId = '<本地计划 ID>'
    expectedVersionId = '<刚核对的版本>'
  }
}
$proposal | ConvertTo-Json -Depth 5 -Compress | node src/consent-cli.js
```

本人读完终端显示的完整参数后，按提示键入随机确认短语。只签发一次性批准，不自动执行。该例将返回的 `confirmationId` 加入原 `input`，其余字段、账号、版本及请求键保持不变。批准有效期 5 分钟。改变参数须重新核对和批准。模型文本、待办 ID 不能代替确认。授权也不能开放尚未接入的操作。详见[授权范围与限制](docs/consent.md)。

## 4. 查看 13 项能力

工具名在 CLI 中使用 `gemini.` 前缀，操作通过 JSON 的 `operation` 字段选择。下表是订阅直连账号实现的操作，字段和示例见[字段表](docs/cli-tools.md)。每个操作要在账号上单独登记验收才开放，当前能调什么以 `tools --available` 为准。

| 能力 | 直连操作 | 交付物和限制 |
| --- | --- | --- |
| 对话 `chat` | `new`、`continue` | 文本，保存会话和轮次 |
| 联网查询 `search` | `search` | 回答和来源链接；域名、日期、数量只写进提示词，不保证。[说明](docs/direct-find.md) |
| 文件分析 `analyze` | `analyze`、`followUp` | 单个 TXT/PDF/PNG。[说明](docs/direct-find.md) |
| 深度调研 `research` | `run`、`followUp`、`status`、`get` | 报告正文和来源；分步审阅计划、取消、导出不支持。[说明](docs/direct-research.md) |
| 图片 `image` | `generate`、`edit`、`blend` | 每次一张图片文件；`edit`、`blend` 只做过离线测试。[说明](docs/direct-media.md) |
| 画布 `canvas` | `create`、`get` | 源码或文档；编辑和版本列表不支持。[说明](docs/direct-media.md) |
| 幻灯片 `slides` | `create`、`get` | 画布源码，不是 PPTX 或 PDF。[说明](docs/direct-media.md) |
| 视频 `video` | `generate`、`get` | MP4；编辑和 GIF 不支持。[说明](docs/direct-av.md) |
| 音乐 `music` | `song`、`instrumental`、`get` | MP3。[说明](docs/direct-av.md) |
| 学习 `learning` | `storybook`、`quiz`、`flashcards` | 故事页、题目、卡片。[说明](docs/direct-learning.md) |
| 播客 `podcast` | `generate`、`get` | 本机正式服务目前关闭。[说明](docs/direct-tasks.md#播客) |
| 多步任务 `agent` | `start`、`status`、`get` | 只查询和整理信息；`start` 需本地授权。[说明](docs/direct-tasks.md) |
| 云端计划 `schedule` | `create`、`list`、`get`、`update`、`pause`、`resume`、`delete` | 只做一次性提醒；写操作需本地授权，新建需关联 Google Tasks。[说明](docs/direct-tasks.md) |

网页账号（BrowserSkill）另有一套受限实现，尚未通过真实账号验收，范围见[号池接入说明](docs/pool-connect.md)，分项说明见[对话](docs/chat-troubleshooting.md)、[调研](docs/research.md)、[搜索与分析](docs/find.md)、[媒体四项](docs/media.md)、[工作室三项](docs/studio.md)、[任务与计划](docs/automation.md)。

网页账号的 `agent.status` 需要先绑定既有 Task：正常停止服务，确认对应账号已启用且该操作已验收，然后从本人选择的原生 Task 线程地址取得实际线程 ID，在本机终端绑定。

```powershell
Read-Host 'Task thread ID' | node src/agent-bind-cli.js demo
```

只读取所选账号的侧栏任务链接及可见状态；成功返回本地 `agentId`，后续调用传入该 ID，重复绑定复用原 ID。[绑定条件及限制](docs/automation.md#显式绑定已有对象)

本地接口目前仅支持鉴权查询指定回环服务的模型目录、搜索工具声明与已有响应的离线解析。诊断结果不证明实际发送身份、Apps 独立额度、原生对象或禁额外收费；可提交生成的本地操作数为 0。不得把目录发现或独立用量观测当成执行资格。[本地诊断范围](docs/local-provider.md)

## 5. 接入本机客户端和处理失败

建议先用本机回显确认服务，再接 MCP。Codex 等 stdio 客户端使用下列配置示意，把参数换成项目内转接器的绝对路径。客户端和服务须使用同一个 `GAM_HOME`。没有设置时两边按下面的统一规则取同一个目录。

## 数据目录

服务、命令行、账号管理、登录、stdio 转接器和自启守护脚本用同一条规则，只取一个目录，不合并、不搬移数据：

1. 设了 `GAM_HOME`：就用它。
2. 没设：`%LOCALAPPDATA%\Google AI Maximize Direct`（正式服务目录，新用户也用它）。
3. 例外：正式目录里还没有账号（没有 `accounts.json`，也没有 `direct` 文件夹），而旧默认目录 `%LOCALAPPDATA%\Google AI Maximize` 里有，就继续用旧目录，老用户不用改任何东西。

两个目录都有账号时用正式目录，服务启动时会提示旧目录没有读取。旧目录里只有回显任务记录的不算有账号；要查看它，把 `GAM_HOME` 指过去。

```toml
[mcp_servers.google_ai_maximize]
command = "node"
args = ["C:/path/to/google-ai-maximize/src/stdio.js"]
```

- stdio 客户端先调用 `test_echo`。转接器自动读取本机连接信息，工具变化时通知支持刷新的客户端，否则重新连接。直接使用 Streamable HTTP 时从 `status` 取本机 `/mcp` 地址，使用连接文件中的本次令牌作 Bearer 认证，工具名保留点号。重启后端口和令牌会变。详见[客户端接入说明](docs/stdio.md)。
- 调用后用 `tasks:///<id>` 或 `node src/main.js get "<任务 id>"` 查询。新请求使用唯一 `requestId`，重复同一请求沿用原键。聊天续聊传回本地 `conversationId`，将上次的 `turnId` 填入 `expectedTurnId`。绑定后不换号。详见[任务参数和状态](docs/runtime.md)。
- `node src/main.js cancel "<任务 id>"` 请求本地取消。远端状态为 `unknown` 或提示需要核对时，不换号、不换请求键重发。保留数据库和回执。直连账号由服务在后台只读核对并自动收尾，`node src/main.js pending` 查看进展，见[未决提交](docs/accounts.md#未决提交)。网页账号的未决聊天停服后可用 `node src/reconcile-cli.js "<任务 id>"` 只读核对，见[只读回执核对](docs/reconcile.md)。
- 调用会在 Gemini 网页历史里留下对话。`node src/main.js cleanup` 列出本服务建的对话，加 `--apply` 和范围（对话号，或账号加时间段）才删除；网页上自己建的对话不会动，MCP 客户端调不到。详见[清理说明](docs/cleanup.md)。
- 数据目录仅授权本机可信用户访问，放在仓库外。账号绑定、连接令牌、任务内容、授权记录、素材、成品和回执均不要提交或分享。无需填写密码或 Cookie。

开发验证使用 `npm test`，测试中的临时数据和模拟页面不能作为真实账号验收依据。项目采用 [MIT 许可证](LICENSE)。
