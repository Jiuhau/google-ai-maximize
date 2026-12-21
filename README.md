# Google AI Maximize

面向 Google AI 订阅用户的 Windows 本地常驻服务，旨在通过统一的命令行和 MCP 接口使用 Google AI 能力。

**当前是框架首版。** 仅提供用于验证任务流程的 `test.echo` 测试工具，尚未接入任何实际 Google AI 产品。运行测试工具无需 Google 账号或订阅。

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
```

`status` 输出中的 `mcpUrl` 和 `connectionFile` 分别是 MCP 服务地址和连接信息文件路径。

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

## 工具开关

工具支持额度池和单项两级开关。测试工具归属 `test` 池。

```powershell
node src/main.js pool test off
node src/main.js pool test on
node src/main.js tool test.echo off
node src/main.js tool test.echo on
node src/main.js tools
```

- 两级开关均在服务重启后保留。
- 关闭额度池会禁用池内所有工具，包括之后加入该池的新工具，同时保留各工具自身的开关偏好。
- 禁用工具后，CLI 和 MCP 均拒绝该工具的新调用，已接受的任务继续执行，历史任务仍可查询。MCP 客户端需要重新获取工具列表以看到变化。

## 接入 MCP 客户端

服务使用 Streamable HTTP，MCP 端点为 `/mcp`。

连接信息存于 `GAM_HOME` 下的 `connection.json`，默认目录为 `%LOCALAPPDATA%\Google AI Maximize`。该文件包含 `url` 和 `token`。数据目录应是本机当前用户可信、可写的目录，不与其他用户共享。任务历史保存在该目录下的 SQLite 数据库中，包含任务输入、结果及错误信息，生成的成品保存在 `artifacts` 下。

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

通过 MCP 调用工具会返回任务信息，可使用任务资源 URI `tasks:///<id>` 读取任务详情。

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

在 `src/main.js` 的 `serve()` 中导入新增模块，将工具对象加入传给 `createStore()` 的工具数组。重启后 CLI 和 MCP 就能使用该工具，无需分别实现接口。工具名称与额度池 ID 应保持稳定，开关偏好通过这些 ID 持久保存；功能分组可按业务用途划分。

执行过程中应在耗时操作前后检查 `signal.throwIfAborted()`，并将 `signal` 传给支持取消的 API，例如 `fetch()`。生成文本成品时，使用 `await writeArtifact('result.txt', text)`，传入单个文件名与 UTF-8 文本，函数将返回该任务目录中的文件路径。将路径放入结果对象供用户查询。

开发完成后运行 `npm test`，再启动服务，通过 `node src/main.js tools` 检查注册情况，使用 `node src/main.js run <工具名> <JSON>` 提交并用 `get` 查询结果。

## 许可证

[MIT](LICENSE)
