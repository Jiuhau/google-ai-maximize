# Stdio MCP 转接

推荐从项目根目录运行 `.\install.cmd`。新开会话即可发现工具，未登录时也能列出。仅在用户明确要登录时调用 `account_login`（HTTP 名为 `account.login`）。桥接支持 `prompts/list` 和 `prompts/get`，读取 `login` 只返回提示文字，可带可选参数 `accountId` 指定本机中文名或原 ID。多账号未指定时先返回打码清单，请本人选定后再调用登录。AI 随后调用工具才会打开窗口。普通工具报错不会触发登录。客户端可能保存工具结果，返回文字只带遮挡后的邮箱提示，完整邮箱只在本机登录终端显示。单账号未设置中文名时提示 `gmax login`，多账号提示 `gmax login personal` 等带本机名字的命令。

| 客户端 | 对话框里输入 |
| --- | --- |
| [Claude Code](https://code.claude.com/docs/en/mcp#use-mcp-prompts-as-commands) | `/mcp__google_ai_maximize__login` 或 `/google_ai_maximize:login`。也可以用 `! gmax login` 直接运行命令 |
| [Codex](https://developers.openai.com/codex/cli/slash-commands) | 输入「登录」或「用 google_ai_maximize 登录 personal」。官方命令清单没有从 MCP 提示词生成的斜杠入口，`/mcp login` 处理的是服务器认证 |
| [VS Code](https://code.visualstudio.com/api/extension-guides/ai/mcp) | Local 会话输入 `/mcp.google_ai_maximize.login`。Copilot 会话没有这个提示词选择器，直接说「登录」 |

以上命令按服务名 `google_ai_maximize` 编写。其他客户端可在普通终端输入 `gmax login`。安装器默认只登记找到的 Claude Code 和 Codex。

客户端配置见 [README](../README.md#用-mcp)。

若服务使用自定义数据目录，在同一配置段增加环境变量设置：

```toml
[mcp_servers.google_ai_maximize.env]
GAM_HOME = "C:/path/to/local-data"
```

不设 `GAM_HOME` 时按[默认规则](../README.md#数据目录)读取正式服务目录里的 `connection.json`，`GAM_HOME` 只在服务也设了它时才需要。转接器每次交互重新读取连接信息，服务重启后可使用新的端口和令牌。连接文件应存放在当前用户可信的本地目录，令牌无需添加到客户端配置。

## 从空会话开始

在客户端说「查登录状态和六个池，再推荐能用的工具，先别生成」。stdio 使用下划线，HTTP 使用点号，包括指南返回的工具名和示例中的工具名。每次只调用当前清单里的名称。

| 想做什么 | stdio | HTTP | 参数示例 |
| --- | --- | --- | --- |
| 查本机账号显示名、各池开关和下一步 | `assistant_guide` | `assistant.guide` | `{"action":"status"}` |
| 查权限、额度和恢复时间 | `quota_status` | `quota.status` | `{"pool":"flow","noBrowser":true}` |
| 推荐不花积分的作图方式 | `assistant_guide` | `assistant.guide` | `{"action":"recommend","intent":"image","maxCredits":0}` |
| 指定 6 秒视频，最多 6 点 | `assistant_guide` | `assistant.guide` | `{"action":"recommend","intent":"video","durationSeconds":6,"maxCredits":6}` |
| 查续取示例 | `assistant_guide` | `assistant.guide` | stdio 传 `{"action":"guide","tool":"task_get"}`，HTTP 传 `{"action":"guide","tool":"task.get"}` |
| 查未决任务的处理办法 | `assistant_guide` | `assistant.guide` | `{"action":"guide","remoteState":"unknown"}` |
| 按原任务号续取 | `task_get` | `task.get` | `{"id":"00000000-0000-4000-8000-000000000003","waitSeconds":30}` |

### 研究、资料分析与失败处理

- 笔记本公开网页研究可传 `{"action":"recommend","intent":"research","pool":"notebook","mode":"fast"}`。已有笔记本另传原账号 accountId。fast 快速，deep 深度，researchModes 给出同一额度快照下两项的预估和可用性。省略模式时优先快速，明确指定的模式不会替换。仅限本人私有本，研究不要求已有来源。
- 分析资料用 `intent="analyze"`。本机文件传 `source="file"`，仅在获准后上传。AI Studio 会存入 Google Drive。已有笔记本来源传 `source="notebook"`，按问答计量。不要把文件、路径或内容传给指南。
- 失败可传 `{"action":"guide","errorCode":"IMPORT_UNCONFIRMED","remoteState":"unknown"}`。按 reason、owner、retry 和 next 核对原因、处理人、重试限制和下一步。未确认的导入只在原账号、原本列来源核对，不重复导入。错误查询不附写入示例。

指南只读。客户端把需求整理成 intent，有指定池就传 pool。已有笔记本或指定账号时传 accountId，只按原账号核对权限和预估。推荐按现有开关、登录状态、操作权限、真实参数和可读额度筛选。AI Studio 和 AI Mode 只有本机限制记录。定时登录检查不会主动探测 AI Studio 和 Notebook，缺少观察记录时仅显示已配置。提交 AI Studio 任务前要确认条款和未选付费密钥。Notebook 需有受支持的档位、有效单项预估和充足标志，5 小时及每周余量均须覆盖预估。免点仍可能消耗每日额度或订阅窗口。Flow 视频未指定时长时，按预算和余额在 3 至 5 秒内选取可行时长，指定时长则严格照用。未指定积分预算时，看到花点建议先向本人核对预算。示例编号要替换，禁止直接照发。

- 无账号时由本人明确要求登录。授权或条款请本人处理。池或单项关闭时尊重现有开关。客户端清单没更新时先运行 `gmax doctor`，然后重连或新开会话。
- 写入只提交一次，保存 requestId 和返回的 id。续取用 id，最长等 60 秒。没有 id 时用 `task_search`（HTTP 为 `task.search`）按记录查找，多条先选。超时或未知只查原任务，禁止换号或换编号重发。已生成但未下载时按原账号和对象编号取件。
- 新表用 `notebook_ask`（HTTP 为 `notebook.ask`）传原 accountId、notebookId、question、requestId 和 `outputFormat="csv"`，按问答计量一次。成功看 result.table.ok，失败且 progress.table.ok 为 false 时从 progress 读取原回答和引用，不再生成。旧表用 `notebook_studio`（HTTP 为 `notebook.studio`）的 get 传原账号、笔记本和 artifactId。

## 工具发现

- 安装诊断先检查 `initialize` 返回的 `capabilities.experimental["gam/localList"]`。带 `params._meta["gam/localList"]=true` 的 `tools/list` 只列已注册的本地工具，不探测账号或额度，不启动普通清单轮询，也不触发清单变化通知。
- 普通 `tools/list` 请求读取服务当前开放的工具清单及输入结构。常规点分隔名称映射为下划线形式，如 `test.echo` → `test_echo`、`gemini.chat` → `gemini_chat`。
- 可能引起冲突的名称采用稳定的 `gam__` 加哈希形式，名称映射不随其他工具开关而改变。
- 每次调用前重新读取服务清单并解析名称。可用工具的参数和任务结果照常转发，服务端仍负责最终资格、开关及参数校验。
- 工具隐藏后拒绝新调用。例外：清单标着探测进行中、且本连接曾列出过该工具时，调用照常转给服务端，由服务端等探测完成后判定。其余情况只有当前连接曾向客户端列出该工具、别名映射唯一、请求含有效 `requestId`，且服务本次清单声明支持 `gam/replayOnly` 时，转接器才允许回查。服务按原工具、参数和账号校验，只返回匹配的已有任务或等待同键受理结果。找不到原请求或内容冲突时拒绝，即使回查途中工具重新开放也不会新建任务。重新连接后可用已知的任务 ID 读取 `tasks:///<id>`。
- 服务清单的 `result._meta["gam/probePending"]` 为 `true` 时，转接器按约 1 秒间隔查询，整个加速刷新窗口约 15 秒。首次发现最多等待约 5 秒，超出后先返回当前清单，后台继续刷新；能力出现时发送清单变化通知。探测完成即恢复普通查询间隔。
- 转接器声明 MCP `tools.listChanged` 能力。已初始化且获取过清单的连接在交互中发现变化时发送 `notifications/tools/list_changed`，空闲时以约 90–150 秒随机间隔再次检查。此间隔用于降低多个客户端同时产生的查询负载。没有成功获取清单时等待下一次客户端请求。
- 支持动态工具发现的客户端可以接收通知并重新获取清单。具体 Codex 版本的自动刷新行为仍需验证，必要时重新连接 MCP 或重新启动客户端以刷新缓存。

资源列表、资源模板以及资源读取方法直接转接。JSON-RPC 错误保留，连接或响应异常返回通用本地服务不可用错误。服务恢复后先查原任务；初始化失败的客户端可能需要重新连接。

## 传输边界

仅接受连接文件内格式为 `http://127.0.0.1:端口` 的地址和服务生成的 64 位小写十六进制令牌。固定请求 `/mcp`，使用直接 HTTP 连接，禁止重定向。输入每行和单个请求最多 1 MiB，单个响应及聚合工具清单最多 4 MiB，普通 HTTP 请求或整次分页清单读取最长 10 秒，首次发现及调用前等待探测最多约 5 秒。实际工具调用最多等待 75 秒，超时或传输失败不会自动重发。标准输出仅用于 JSON-RPC 消息，连接令牌不写入日志或回复。转接器不启动或停止本地服务。
