# Google AI Maximize

在 Windows 本机管理 Gemini Apps 账号、额度和任务。命令行、HTTP、MCP 共用同一份记录和开关。**新安装默认只有本地回显 `test.echo` 可调用。** 要查当前账号能做什么，运行 `node src/main.js tools --available`，再看对应操作。

目前没有验证通过的 Gemini Apps 直连接口。网页适配依赖获得授权的 BrowserSkill。本机最近遇到权限拒绝，未完成真实联测。之前只读探测看到了 5 小时和每周用量、重置时间及 Auto 模式，没看到足以确认无额外费用的证据。此前一次新对话在网页上出现回复，自动回读和续聊仍待验收。不要据此填写验收白名单。

## 1. 先在本机跑通任务

需要 Windows、Node.js 24.14+ 和本项目源码。在项目目录打开 PowerShell。建议首次试用单独的数据目录，避免复用已有账号和任务。下例目录应为空，两个终端须使用同一路径。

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

若仍在排队，稍后再查。成功时 `result.text` 返回“你好”，`result.artifact` 给出本地文件路径。全程无需 Google 账号。

## 2. 先关池，再登记和核对账号

```powershell
node src/main.js pool gemini off
node src/main.js tools
```

关池保留单项偏好和历史。只关闭某个工具用 `node src/main.js tool gemini.chat off`。这两个开关控制本地接单，不能更改 Google 的计费设置，也不会停止已经提交的云端工作。

1. 仅在 BrowserSkill 已获授权、已连接且目标账号由本人登录时进行只读探测。用 `bsk browsers` 对照唯一浏览器标签，在 Gemini 的“设置 → 用量限额”核对账号和两个窗口。若提示 `permission_denied`、登录失效或要求人工操作，在这里停下，保留关闭状态。
2. 下列命令只读检查并显示本机绑定值。若当前地址含 `/u/数字/`，加上 `--profile "<该数字>"`，否则省略。不要猜编号。

   ```powershell
   node src/gemini/browser/probe.js --browser "<唯一标签或 ID>" --bind
   ```

3. 把实测的 `identity` 和浏览器标签保存在 `$env:GAM_HOME\accounts.json`，采用 UTF-8。下面是新目录的结构示意。已有配置只向数组添加新账号，保留旧账号。有 profile 时在对应对象里增加字符串字段 `"profile":"<数字>"`。

   ```json
   {
     "accounts": [
       {
         "id": "local-a",
         "browser": "<同一浏览器标签>",
         "identity": "<本机探测返回的校验值>",
         "enabled": false,
         "verified": {}
       }
     ]
   }
   ```

4. 对照探测结果中的模式、`windows` 及重置时间。两个 `remainingPercent` 都要大于零。请由账号所有者在 Google 侧核实已关闭额外付费和自动充值。若 `billingState` 为 `unknown`、`paidFallbackDisabled` 不为 `true`、窗口不全或已过期，保持关闭。有余量也不能据此启用媒体等专项功能。
5. 逐项核实原生操作、账号归属、适用的专项限额、Apps 独立扣量和无额外收费。须有同账号前后读数，并排除并发影响和反重力额度消耗。缺少证据时保留 `verified: {}`。只有验收通过的操作才按[账号说明](docs/accounts.md)登记并启用对应账号。首次接单会绑定账号，换人须用新别名。

需要恢复时，用 `node src/main.js pool gemini on` 和 `node src/main.js tool gemini.chat on` 恢复对应偏好。用 `tools` 看账号、`reason` 和 `effective`，再用 `tools --available` 查看实际列表。出现 `Probe pending` 时等数秒再查。打开开关不能赋予权限。详见[只读探测及费用判定](docs/browser.md)。

## 3. 准备素材和一次性授权

**素材只在本机导入。** 使用已登记账号别名和数据目录外的文件，单个文件最多 20 MiB。也可按成功任务的文件名导入同账号成品。两种方式选一种。

```powershell
node src/assets-cli.js import local-a "<本机资料文件路径>"
node src/assets-cli.js import-task local-a "<Gemini 任务 id>" "<原始成品文件名>"
```

保存返回的 `ref`。只有明确支持素材的操作才把它放进 `inputRefs`，不能传本机路径、任意网址或大段 Base64。导入成功只说明本地存储和检查通过。详见[素材格式和归属限制](docs/assets.md)。

**需要人工批准时**，先核对实际目标、账号、来源、计划全文、版本和影响。以下以确认调研计划为例，仅说明授权步骤。只有对应操作已开放且获得真实计划后才使用。替换占位值，在交互式 PowerShell 中运行。

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$proposal = @{
  accountId = 'local-a'
  name = 'gemini.research'
  input = @{
    accountId = 'local-a'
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

下表的名称在 CLI 中加 `gemini.` 前缀。**13 项均未完成真实账号验收。** “离线适配”表示用模拟页面验证了部分逻辑，尚未通过服务入口开放。“仅参数”表示已有输入校验，尚无执行路径。不会用普通聊天模拟原生能力，也不会回退到付费 API、匿名模型或其他额度池。

| 能力 | 当前实现与限制 |
| --- | --- |
| 对话 `chat` | 已接入实验性网页新建和续聊，默认关闭。需要核实双轮回复、远端会话和计费归属。 |
| 联网查询 `search` | 仅参数。联网来源与引用待验。 |
| 深度调研 `research` | [离线适配](docs/research.md)计划、修订、确认、状态、获取、取消和当前报告 Markdown 导出。自动启动、附件和云端来源未接。 |
| 文件分析 `analyze` | 仅参数。本机素材导入不包含远端分析或追问。 |
| 图片 `image` | 仅参数。生成、编辑、融合和原图回收待验。 |
| 视频 `video` | 仅参数。生成、编辑和原生 GIF 待验。 |
| 音乐 `music` | 仅参数。歌曲和纯音乐成品待验。 |
| 播客 `podcast` | 仅参数。指定来源的音频概览待验。 |
| 画布 `canvas` | [离线适配](docs/studio.md)创建、读取文档或源码。没有编辑和版本列表。 |
| 幻灯片 `slides` | 离线适配创建、读取和现有 PDF 导出。依赖受控下载，未验真实文件，不支持修改和 PPTX。 |
| 学习 `learning` | 离线适配故事书、单选或判断测验、卡片。需原生图片或答案，未验交互。 |
| 多步任务 `agent` | 仅参数及本机授权。未接真实执行、接管和取消。 |
| 云端计划 `schedule` | 仅参数及本机授权。未接云端增删、启停或同步。关池后仍需在 Google 查看已有计划。 |

## 5. 接入本机客户端和处理失败

建议先用本机回显确认服务，再接 MCP。Codex 等 stdio 客户端使用下列配置示意，把参数换成项目内转接器的绝对路径。客户端和服务须使用同一个 `GAM_HOME`。没有设置时默认使用 `%LOCALAPPDATA%\Google AI Maximize`。

```toml
[mcp_servers.google_ai_maximize]
command = "node"
args = ["C:/path/to/google-ai-maximize/src/stdio.js"]
```

- stdio 客户端先调用 `test_echo`。转接器自动读取本机连接信息，工具变化时通知支持刷新的客户端，否则重新连接。直接使用 Streamable HTTP 时从 `status` 取本机 `/mcp` 地址，使用连接文件中的本次令牌作 Bearer 认证，工具名保留点号。重启后端口和令牌会变。详见[客户端接入说明](docs/stdio.md)。
- 调用后用 `tasks:///<id>` 或 `node src/main.js get "<任务 id>"` 查询。新请求使用唯一 `requestId`，重复同一请求沿用原键。聊天续聊传回本地 `conversationId`，将上次的 `turnId` 填入 `expectedTurnId`。绑定后不换号。详见[任务参数和状态](docs/runtime.md)。
- `node src/main.js cancel "<任务 id>"` 请求本地取消。远端状态为 `unknown` 或提示需要核对时，不换号、不换请求键重发。保留数据库和回执，按[停服核对步骤](docs/accounts.md#离线核对未决提交)确认后再释放。
- 数据目录仅授权本机可信用户访问，放在仓库外。账号绑定、连接令牌、任务内容、授权记录、素材、成品和回执均不要提交或分享。无需填写密码或 Cookie。

开发验证使用 `npm test`，测试中的临时数据和模拟页面不能作为真实账号验收依据。项目采用 [MIT 许可证](LICENSE)。
