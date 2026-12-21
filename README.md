# Google AI Maximize

Windows 本地服务。命令行（CLI）和 MCP 客户端共用工具开关、任务队列和历史记录。可以用 `test.echo` 在本机验证整个任务流程，无需 Google 账号或订阅。

**默认可用的工具只有 `test.echo`。** Gemini Apps 浏览器适配器已接入独立的只读额度检查和实验性聊天。启动本地服务无需浏览器，也不会自动登记账号。

| 功能 | 当前状态 |
| --- | --- |
| 只读检查 | 可用独立命令读取已登录账号的 5 小时和每周额度窗口、重置时间及当前模式。需要另行配置 BrowserSkill，详见[浏览器适配说明](docs/browser.md)。 |
| `gemini.chat` 新建和续聊 | 默认关闭。一次网页实测中首轮已有回复，自动回读未完成。新建与续聊的双轮验收、Apps 独立扣量和无额外费用仍待核实。 |
| 其余 12 个候选工具 | 已定义输入和校验规则，尚未接入真实执行。 |

实测账号的用量页未显示额外用量开关，费用状态为未知。此时可以查看已核实的额度，聊天仍不可调用。只有逐项验收过的操作才允许登记，服务还会核对账号身份、操作权限、两个额度窗口及无额外收费的依据。服务不会自动切换到付费 API、购买额度或绕过平台权限。

## 快速开始

需要 Windows、Git 和 Node.js 24.14 或以上版本。在 PowerShell 中执行：

```powershell
git clone https://github.com/Jiuhau/google-ai-maximize.git
cd google-ai-maximize
npm ci
npm start
```

服务仅监听本机 `127.0.0.1`。启动成功后会显示 MCP 地址和连接文件路径。保持该终端运行（按 Ctrl+C 停止服务），再打开一个 PowerShell 终端，进入克隆的项目目录，执行：

```powershell
node src/main.js status
node src/main.js tools
node src/main.js tools --available
```

`status` 显示 MCP 地址和连接文件路径。`tools` 查看管理清单，包含候选工具、开关、账号状态和不可用原因。`tools --available` 只列出当前可调用的工具。没有配置账号时，默认只应看到 `test.echo` 可用。

## 提交任务

`test.echo` 接受 JSON 对象：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `text` | string | 必填，要返回的文本 |
| `delayMs` | number | 可选，延迟时间，范围 0–60000 毫秒 |
| `writeFile` | boolean | 可选，是否生成文件 |
| `requestId` | string | 可选，幂等键，重复提交同一请求时用于避免重复创建任务 |

使用 UTF-8 标准输入提交：

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
'{"text":"你好","delayMs":1000,"writeFile":true}' | node src/main.js run test.echo -
```

也可直接传入 JSON（PowerShell 7.3 或以上版本）：

```powershell
node src/main.js run test.echo '{"text":"hello"}'
```

提交后立即返回任务信息，其中包含 `id` 和 `status`。复制返回的任务 ID，替换以下命令中的示例值：

```powershell
$id = '任务ID'
node src/main.js get $id
node src/main.js list
node src/main.js cancel $id
```

`get` 查询任务详情，`list` 列出任务，`cancel` 请求取消任务。测试任务成功后，`result.text` 包含输入文本；启用 `writeFile` 时，`result.artifact` 包含生成的文件路径。

## 额度池与工具开关

`gemini` 是 Gemini 主池，`test` 是本地测试池。以下命令演示如何关闭、恢复主池和单项工具，以及检查实际可用清单。

```powershell
node src/main.js pool gemini off
node src/main.js pool gemini on
node src/main.js tool gemini.chat off
node src/main.js tool gemini.chat on
node src/main.js tools --available
```

- 两级开关初始均为开启，修改后在服务重启时保留。关闭额度池会禁用池内所有工具，保留单项偏好。测试池与主池互不影响。
- 管理清单中，`enabled` 表示开关偏好，`effective` 表示当前可用状态。查看 Gemini 工具的 `operations` 确认可用操作，查看工具和账号的 `reason` 排查不可用原因。打开开关不会授予账号权限或增加额度。
- 服务受理新请求和实际执行前都会检查开关。关池后仍能查询历史任务。关池或本地取消无法保证已发出的远端请求停止，状态未知时请先核对，避免重复提交。

## 接入 MCP 客户端

### Codex 和其他 stdio 客户端

先启动本地服务，再让客户端以 `node` 为命令、仓库内 `src/stdio.js` 的绝对路径为唯一参数。Codex 的 TOML 配置示例如下，请将占位路径改为实际路径。

```toml
[mcp_servers.google_ai_maximize]
command = "node"
args = ["C:/path/to/google-ai-maximize/src/stdio.js"]
```

转接器从本地连接文件读取端口和令牌，无需在客户端填写令牌。自定义数据目录时，服务和客户端须使用相同的 `GAM_HOME`。连接后可在客户端发现 `test_echo`，对应 CLI 的 `test.echo`。工具清单变化时转接器会通知支持刷新的客户端。如仍显示旧清单，请重新发现工具或重新连接。详见 [stdio 转接与刷新机制](docs/stdio.md)。

### 直接连接 Streamable HTTP

MCP 端点为 `/mcp`。直接连接时工具名保留点号，客户端需主动重新获取工具清单。

连接信息存于 `GAM_HOME` 下的 `connection.json`，默认目录为 `%LOCALAPPDATA%\Google AI Maximize`。该文件包含 `url` 和 `token`。请使用仓库外、仅当前用户可访问的数据目录。账号配置、连接信息、SQLite 数据库、`artifacts` 成品及 `gemini-receipts` 提交回执均属于本地数据，请勿提交或分享。任务历史包含输入、结果及错误信息。

在同一台电脑上读取连接信息：

```powershell
$gamDir = if ($env:GAM_HOME) {
    $env:GAM_HOME
} else {
    Join-Path $env:LOCALAPPDATA 'Google AI Maximize'
}
$conn = Get-Content -Raw (Join-Path $gamDir 'connection.json') | ConvertFrom-Json
$mcpUrl = $conn.url.TrimEnd('/') + '/mcp'
```

在支持 Streamable HTTP 的 MCP 客户端中配置：

- 服务 URL 使用 `$mcpUrl`（也可通过 `node src/main.js status` 的 `mcpUrl` 查看）。
- HTTP 请求头 `Authorization` 设置为 `Bearer <token>`，其中 `<token>` 替换为 `$conn.token`。

每次启动使用随机端口和新的令牌。服务重启后应重新读取连接信息并更新客户端配置。连接令牌仅供本机使用，请勿外传或提交到仓库。

两种方式调用工具都会返回任务信息，可使用任务资源 URI `tasks:///<id>` 读取详情。

## 模块文档

- [浏览器适配与只读额度检查](docs/browser.md) 说明可选依赖、账号绑定、费用判定和断线回执。
- [账号、额度与未决提交](docs/accounts.md) 介绍本地配置、操作验收、账号绑定和离线核对步骤。
- [stdio 转接](docs/stdio.md) 说明客户端配置、工具别名、发现通知和传输限制。
- [工具契约与任务运行](docs/runtime.md) 说明候选工具、请求防重、任务状态和离线验证。

## 扩展工具

参考 `src/tools/echo.js`，在 `src/tools/` 下为每项能力创建独立模块，导出工具对象。

| 字段 | 用途 |
| --- | --- |
| `name` | 唯一工具名，CLI 和 MCP 均使用它调用工具 |
| `pool` | 共享额度池 ID，池开关同时控制同池的全部工具 |
| `group` | 功能分组 ID，用于组织工具 |
| `description` | 工具用途说明，MCP 客户端可以读取 |
| `inputSchema` | Zod 对象结构，声明并校验工具输入。若支持幂等请求，可声明可选的字符串 `requestId` |
| `execute(input, { signal, writeArtifact })` | 异步执行能力并返回可 JSON 序列化的结果，抛出错误表示任务失败 |

本地工具在 `src/main.js` 的 `serve()` 中导入，加入传给 `createStore()` 的工具数组。保持工具名称与额度池 ID 稳定，开关偏好通过这些 ID 持久保存。Gemini 工具还需实现账号准入、适配器和结果校验，并逐项进行真实验收。

执行过程中应在耗时操作前后检查 `signal.throwIfAborted()`，并将 `signal` 传给支持取消的 API，例如 `fetch()`。保存成品时，使用 `writeArtifact(name, data)`，传入单个文件名与 UTF-8 文本或 `Uint8Array`。将返回的本地路径放入结果对象供用户查询。

开发完成后运行 `npm test`，再启动服务，通过 `node src/main.js tools` 检查注册情况，使用 `node src/main.js run <工具名> <JSON>` 提交并用 `get` 查询结果。

## 许可证

[MIT](LICENSE)
