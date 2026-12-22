# Gemini 本地接口的接入范围

当前接入的是 YorkOrz 的**鉴权目录查询**。只在临时回环 HTTP 服务上测过，没连接真实实例、账号或浏览器。现阶段可查询模型目录和搜索工具声明，可离线拆解已有响应。**能提交生成任务的本地操作为 0**。当前核过的项目里，没有一个公开接口同时证明发送账号、Apps 独立额度、禁额外收费和原生结果归属。

## 给号池集成方

`createLocalProvider(home)` 与现有 provider 共用 `probe(account, { signal })`、`execute(account, name, input, context)`、`close()`。本模块不读取 home，也不修改账号配置。账号校验、路由和登记由集成方负责。基线 0e13fe3 的账号配置仍只认识浏览器。

| 输入 | 约束 |
| --- | --- |
| `transport`、`enabled`、`identity` | 必须分别是 `local`、`true`、已有绑定的 64 位小写十六进制摘要。保留网关账号 id 与 verified 校验 |
| `endpoint` | 仅 `http://127.0.0.1:端口`，十进制 1 到 65535，不带前导零、路径、尾斜线、用户信息、查询或片段 |
| `tokenEnv` | 仅接受 `GAM_LOCAL_` 加 1 到 100 个英文字母、数字或下划线。变量值必须是该实例专用 Bearer 令牌，缺失或格式非法时不连接。配置和任务参数里都不要放令牌 |

仅配置用户已授权并掌控的本机服务和专用端口。回环 HTTP 无法证明监听进程身份，端口被别的服务接管时应停用绑定。调用方不能从任务参数指定地址或令牌变量。只向固定端口发送专用 Authorization 头，不传 Google 认证材料、账号标识、任务参数、提示词、本机路径或文件。无跳转、重试、代理、外链下载、后台进程、浏览器回退或管理接口调用。

1. 读取 `GET /v1/models`，仅输出固定版本已知的模型名称。随后向 `POST /mcp` 发送 `initialize`、`notifications/initialized`、`tools/list`，校验协议、服务名、请求 ID 和 web_search 的 query 参数。总时限 5 秒，每条响应体上限 64 KiB。授权失败、重定向、格式错误、超限等均以固定错误结束。
2. `probe` 将目录放在 `diagnostics.models`、`diagnostics.searchAdvertised`，缺失证据放在 `diagnostics.missing`。顶层身份和收费开关未知，窗口与可用操作为空。基线网关会将其判为不可用。目录中额外声明的账号、余额、能力全部忽略。
3. 直接调 `execute` 也检查 verified 和请求账号。通过本地检查后至多重查上面的只读目录与独立观测。缺少发送资格时返回 `remoteState=notStarted`，不会调用发送钩子、生成接口、`tools/call` 或视频任务接口。关闭会中止在途查询。
4. 可选的第二参数 `{ readUsage }` 只允许由可信代码注入。读取函数接收 `{ accountId, signal }`，返回已授权只读来源提供的本项目 Apps 用量探测器绑定版 JSON 对象。此模块不会启动探测器或读取文件。必须核对身份、观测时间、5 小时和周窗口、剩余百分比、未来重置时间、原始 billingState 和 paidFallbackDisabled 的一致性。有效期取观测后 15 秒和两个重置时间中的最早值。错误或过期则拒绝。独立观测仅进 `diagnostics.observation`，保留耗尽和收费未知等状态。即使同一账号确实有余额，仍缺少发送实例选中它的证据。

## 接口核对和许可

- [YorkOrz/gemini-web2api 固定源码](https://github.com/YorkOrz/gemini-web2api/tree/a65b1d1a5ac614c1b455857334b4f1c73ab8fcfb/internal/app)（MIT）。核对 app、apikey、server、gemini、conversation、mcp、search、media 和 videos。模型列表受是否配置登录账号影响，未绑定本次实际账号。聊天 usage 是令牌统计。内部可按历史前缀匹配原生会话，未命中可新建，公开响应的 chatcmpl 编号随机生成，无法验证原生会话和轮次。搜索接口只在文本末尾追加来源清单，缺少可信的联网标志和引用位置。视频状态编号属于代理任务，不能证明原生对象归属。上述服务还存在匿名或自动选路的可能。
- 本地响应解析参考该版本的文本与产物布局，移植 search.go 去除文本片段锚点、按 URL 首次出现去重的逻辑，保留[原版 MIT 许可与署名](../src/gemini/local/YorkOrz.LICENSE)。未引入 Go 网关、私有协议或凭据管理逻辑。
- [Zaltapar 1.4.0](https://github.com/Zaltapar/gemini-web-bridge-mcp/tree/b2464610e6c7e89516da74b940590b95638ad97b)（MIT）使用 stdio、扩展和活动网页，未提供此处需要的账号与费用校验。 [CodexBar](https://github.com/steipete/CodexBar/tree/0ff1cf55c0a27b63cbb4a7359e0ef2d098114d97)（MIT）该版 Gemini 网页用量插件返回额度窗口和套餐，无法绑定 YorkOrz 的发送身份或证明禁额外收费。两者均未移植。未引入 AGPL 实现。

## 离线核验

运行 `node --test test/pool-local*.test.js`。测试使用临时端口和运行时生成的令牌，覆盖鉴权目录、请求内容、假资格声明、重定向、响应超限、取消、独立用量观测和结果解析。

`local/results.js` 的两个纯函数供核验脱敏的既有结果。传入已解析 JSON，`decodeYorkSearch(reply, requestId)` 只提取有序 HTTPS 候选链接；`decodeYorkCompletion(reply, expectedModel)` 校验完整非流式单选响应，按已知模型拆分内联图片、音乐或视频，最多 8 件且合计 8 MiB。上游对视频也使用 audio 标签。仅解码规范 Base64，不下载、不落盘、不把声明的 MIME 当成已验证的可播放文件。两者均不生成远端 ID 或可信引用，不进入工具执行结果。

后续开放前需要可锁定并复核实际发送身份、禁止匿名与自动换号、确认独立额度和禁额外收费的实例。还需按操作实测模型、原生编号与轮次、来源引用或媒体有效性，并按规格完成前后额度核对和防重验证。仅改 verified 无法开放本地生成。
