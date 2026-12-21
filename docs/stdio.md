# Stdio MCP 转接

在 Windows 上使用 Node.js 24.14 或更新版本。在项目目录执行 `npm ci`，通过 `npm start` 启动本地服务。支持 stdio 的 MCP 客户端可以运行仓库内的转接入口。

Codex 配置示例（自行替换为项目实际绝对路径）：

```toml
[mcp_servers.google_ai_maximize]
command = "node"
args = ["C:/path/to/google-ai-maximize/src/stdio.js"]
```

若服务使用自定义数据目录，在同一配置段增加环境变量设置：

```toml
[mcp_servers.google_ai_maximize.env]
GAM_HOME = "C:/path/to/local-data"
```

默认读取 `%LOCALAPPDATA%/Google AI Maximize/connection.json`。转接器每次交互重新读取连接信息，服务重启后可使用新的端口和令牌。连接文件应存放在当前用户可信的本地目录，令牌无需添加到客户端配置。

## 工具发现

- 每次 `tools/list` 请求读取服务当前开放的工具清单及输入结构。常规点分隔名称映射为下划线形式，如 `test.echo` → `test_echo`、`gemini.chat` → `gemini_chat`。
- 可能引起冲突的名称采用稳定的 `gam__` 加哈希形式，名称映射不随其他工具开关而改变。
- 每次调用前重新读取服务清单并解析名称，找不到的工具会被拒绝。可用工具的参数和任务结果照常转发，服务端仍负责最终资格、开关及参数校验。
- 转接器声明 MCP `tools.listChanged` 能力。已初始化且获取过清单的连接在交互中发现变化时发送 `notifications/tools/list_changed`，空闲时以约 90–150 秒随机间隔再次检查。此间隔用于降低多个客户端同时产生的查询负载。没有成功获取清单时等待下一次客户端请求。
- 支持动态工具发现的客户端可以接收通知并重新获取清单。具体 Codex 版本的自动刷新行为仍需验证，必要时重新连接 MCP 或重新启动客户端以刷新缓存。

资源列表、资源模板以及资源读取方法直接转接。JSON-RPC 错误保留，连接或响应异常返回通用本地服务不可用错误。服务不可用时可启动服务后重试；初始化失败的客户端可能需要重新连接。

## 传输边界

仅接受连接文件内格式为 `http://127.0.0.1:端口` 的地址和服务生成的 64 位小写十六进制令牌。固定请求 `/mcp`，使用直接 HTTP 连接，禁止重定向。输入每行和单个请求最多 1 MiB，单个响应及聚合工具清单最多 4 MiB，单次 HTTP 请求或整次分页清单读取最长 10 秒。标准输出仅用于 JSON-RPC 消息，连接令牌不写入日志或回复。转接器不启动或停止本地服务。
