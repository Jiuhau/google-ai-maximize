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

服务仅监听本机 `127.0.0.1`。保持该终端运行，再打开一个 PowerShell 终端，进入克隆的项目目录，执行：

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
- 禁用工具后，CLI 和 MCP 均拒绝该工具的新调用，已有任务仍可查询。MCP 客户端需要刷新工具列表以看到变化。

## 接入 MCP 客户端

服务使用 Streamable HTTP，MCP 端点为 `/mcp`。

连接信息存于 `GAM_HOME` 下的 `connection.json`，默认目录为 `%LOCALAPPDATA%\Google AI Maximize`。该文件包含 `url` 和 `token`，每次服务启动时更新。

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

服务重启后应重新读取连接信息并更新客户端配置。连接令牌仅供本机使用，请勿外传或提交到仓库。

通过 MCP 调用工具会返回任务信息，可使用任务资源 URI `tasks:///<id>` 读取任务详情。

## 扩展工具

新增工具时，将各能力编写为独立模块，并通过统一的工具注册机制接入 CLI 和 MCP。功能分组用于组织工具，额度池用于共享开关管理，两者分别设置。实际 Google AI 产品的接入可在此框架上逐步扩展。

## 许可证

[MIT](LICENSE)
