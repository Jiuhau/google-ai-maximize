# Gemini Apps 直连（Windows 本机自用）

`gemini-webapi` 2.1.1 是独立安装的第三方依赖，沿用其 AGPL v3 许可。这里没有打包上游源码。Node 24 服务为每次调用启动一个 Python 3.13 进程，工作目录用项目根目录。支持文本新聊、续聊、[深度调研](direct-research.md)、[联网搜索和文件分析](direct-find.md)、[图片、画布、幻灯片](direct-media.md)、[音乐与视频](direct-av.md)、[学习工具](direct-learning.md)和[播客、计划任务与 Agent](direct-tasks.md)。不使用付费 API、浏览器会话导入或匿名模式。

## 独立环境

在项目根目录的 PowerShell 中执行。解释器放在项目内 direct/.venv，服务自动使用该绝对路径。服务使用相同的 Windows 用户和 `GAM_HOME`。不要在处理请求时在线安装依赖。

```powershell
uv sync --frozen --project direct --python 3.13
$py = Join-Path (Get-Location) 'direct\.venv\Scripts\python.exe'
& $py -I direct/test_worker.py
```

如果服务已有数据目录，先让当前终端的 `GAM_HOME` 指向同一绝对路径。未设置时按[默认规则](../README.md#数据目录)确定。数据目录放在仓库外，仅本人可访问。

## 账号本人操作

1. 在本机交互式 PowerShell 中执行 `.\direct-check.cmd --login`。默认别名是 personal，其他别名用 `& $py -I direct/login.py --account <别名>`。输入 YES 后打开独立 Chrome 或 Edge，本人亲自登录 Gemini、关闭专用窗口，再按回车。交互阶段使用普通浏览器启动方式。
2. 服务无界面重启专用目录并开启仅供本机使用的随机调试端口，读取 Gemini 所需会话，随即关闭浏览器。入口只初始化 SDK 和查询账号状态、模型，验证成功才保存。执行 `.\direct-check.cmd --check` 可复核认证、额度及收费状态。身份改变时使用新别名并重新绑定，保留旧会话记录。
3. 通过服务的 `probe` 核对状态。其 `identity` 是本地随机绑定校验值，不能证明邮箱、Google 账号主体或订阅等级。服务单独管理 `transport=gemini-webapi`、启用状态和已验证操作。不要记录原始请求、返回值或进程环境。

凭据、完整原生会话元数据和请求状态通过当前用户 DPAPI 加密保存在 `GAM_HOME\direct`。专用浏览器目录为 `GAM_HOME\direct\browser-profiles\<别名>\data`，由登录入口创建、独占。未设置 `GAM_HOME` 时的目录见[默认规则](../README.md#数据目录)。文件名由别名摘要生成，保护范围包含完整文件路径。更换 Windows 用户或移动数据目录会影响解密。进程使用账号级文件锁和原子替换，不持久化问答正文。SDK 的其他浏览器查找、共享明文缓存、匿名回退和后台刷新均关闭。认证前发现会话失效（或保存的时间凭据已过期），至多启动一次专用浏览器无界面重新获取。仍无法认证时返回 LOGIN_REQUIRED，等待本人重新运行登录命令。

## 调用约定

以 `& $py -I direct/worker.py` 启动。每个进程只读一行 UTF-8 JSON，标准输出仅一行 JSON。请求顶层带 `early: true` 时，Google 给出会话号后先多输出一行 `{"event":"opened","externalConversationId":…}`：此时未决标记已清、请求号已登记、账号文件锁已放开，进程继续收回复。之后新增的记录写入同目录加密的 `.late` 文件，由下一个拿到锁的进程并入。

只读请求（`probe`，以及 `research`、各产出功能、`podcast`、`schedule`、`agent` 的 `read`）可带 `shared: true`：不拿账号文件锁，也不写任何本机状态，与持锁进程同时运行。身份、额度检查照常。凡是需要写状态或改远端的一步（结清未决提交、取消停在待确认的 agent 任务、从专用浏览器重取会话）都以 `ACCOUNT_BUSY` 结束。服务只在账号正忙时这样读，每个账号最多同时 2 个；收到 `ACCOUNT_BUSY` 就改为排队、按原来的方式执行。父进程通过私有管道传入请求并解析结果。不能把完整协议内容输出到终端或日志。

| 操作 | 字段及结果 |
| --- | --- |
| `probe` | 顶层 `action`、`accountId`。先校验本地绑定和 SDK 实际认证，再调用 `quota.observe_usage(client)` 一次。返回认证状态、绑定校验值、逻辑模型 Auto、可指定的模型列表、聊天能力、用量与快照时间。缺少额度模块或读取失败时仍可诊断，窗口为空、自动收费状态未知。 |
| `chat` | 顶层额外必填 `expectedIdentity`，由 Node 取已核过的账号绑定值。可带 `taskId`。在 `input` 中给出 `operation`、`requestId`、`prompt` 和可选的 `model`。未指定模型使用 Auto。`chat`、`search`、`analyze` 的 Auto 对应网页默认的「自动」模式，请求带它的模式标识（账号没有时的退回规则见[直连媒体层](direct-media.md)）。显式模型须来自本次账号的可用列表。 |
| `new` | 不带旧会话和轮次。成功返回 `text`、`externalConversationId`（原生 cid）、`turnId`（选中候选 rcid）、`model`。Auto 不推断实际型号。 |
| `continue` | 传回 `externalConversationId` 和 `expectedTurnId`。恢复全部 metadata，包括 cid、rid、rcid 和上下文。用 SDK 只读核对最近一轮，任何不一致均停止。 |
| `research` | 与 `chat` 相同的顶层字段，`input.operation` 为 `plan`、`confirm` 或 `read`。前两种各发送一条消息，`read` 只读已登记的调研会话。流程见[深度调研](direct-research.md)。 |
| `search`、`analyze` | 与 `chat` 相同的顶层字段，各发送一条消息。`analyze` 先向上传地址发一次文件。见[搜索与分析](direct-find.md)。 |

## 账号档位

每条请求的模型头第 12 位声明账号档位。SDK 2.1.1 的 `AvailableModel.compute_capacity` 从账号状态推算，它不认识 Ultra，会落到兜底的 1（免费档）。**现在仍按 SDK 的结果发送**：2026-12-25 试过改成网页的值 6，因对话很慢、有一次没拿到结果而撤掉；随后声明 1 的对话同样没拿到结果，档位值有没有影响还没有证实。

网页的取值来自它自己的脚本（版本 `boq_gemini-web-uiserver_20261218.13`，2026-12-25 读取，没有发送任何请求），先符合哪条用哪条：

| 账号状态 | 声明的值 |
| --- | --- |
| 档位标志 16 或能力位 106 | 3 |
| 能力位 198 | 6 |
| 档位标志 8 或能力位 19 | 2 |
| 能力位 115 | 4（SDK 注明是 Plus） |
| 其他 | 1 |

标志 21、22 写在第 13 位，网页和 SDK 做法一致，本机没有遇到过这种账号。

| 实测账号 | 档位标志 | 能力位 198 | SDK 算出（现在发送） | 网页的值 |
| --- | --- | --- | --- | --- |
| Ultra | 38、48 | 有 | 1 | 6 |
| Pro | 8、0、38 | 没有 | 2 | 2 |

2026-12-25 在 Ultra 上按时间先后实发四次，三次对话是同一句话：

| 声明 | 内容 | 结果 |
| --- | --- | --- |
| 6 | `gemini-helium` 对话 | 127 秒，回答正确 |
| 6 | 作图 | 约 24 秒生成；首次下载 HTTP 403，之后重新取件成功 |
| 6 | `gemini-helium` 对话 | 约 200 秒才开始回答，刚写了开头就断开，没有结果（`unknown`） |
| 1 | `gemini-helium` 对话 | 242 秒内没有收到正文，没有结果（`unknown`） |

同一天早些时候声明 1 的一次对话只用了 37 秒。声明 1 和 6 都出现了长时间没有回答，说明那段时间这个账号的对话本身就慢，不能归因于档位值。要再改，等声明 1 的对话恢复正常后，用同一句话先 1 后 6 各发一次再定。

## 选模型

`gemini.chat` 和 `gemini.analyze` 可传 `model`。可指定的名字要同时在账号模型目录里和 `src/gemini/model-names.js` 的实测名单里，目前只有 `gemini-helium`；公布给 AI 的参数表只列这些。不传仍是 `Auto`，行为不变。

- 精确匹配。目录里没有、两个模型重名分不清、指定账号没有的，发送前拒绝（`MODEL_UNAVAILABLE` 或参数校验错误，`notStarted`），不换成别的模型。「自动」模式就是 `Auto`，不另列名字。
- 没指定账号时只在有这个模型的账号里挑，其余挑号规则不变。没有账号能用时，报错逐个写明每个账号的原因（额度用完、没有这个模型、上一次提交未决等）。
- 结果里 `model` 和 `requestedModel` 是请求的名字，`actualModel` 是回复自己写的型号名（回复数据第 42 位，如 `Helium`）；回复里没有就是 `null`，不推断。
- 指定模型的额度用尽按明确拒绝处理：任务失败、不留未决，也不把这个账号的工具记为当日上限。
- 续聊不传 `model` 就是 `Auto`，不沿用上一轮的模型。
- 搜索、深度调研和其他工具保持 `Auto`。调研带模式标识会被拒；搜索指定 `gemini-helium` 实测一次（2026-12-25），静默约 3 分钟后回复称无法联网，没有开放；其他工具没有实测。
- 网页的思考档位没有开放：账号目录里没有对应条目，SDK 有扩展思考开关，是否生效没有验证。

2026-12-25 实测：

- `gemini-helium`：Pro 账号对话正常给出代码，Ultra 账号三文件分析读对，回复都写明 `Helium`。
- `gemini-neon`、`gemini-carbon`：没放进名单，指定时发送前拒绝。直连时模型确实切过去了（回复写明 `Neon`、`Carbon`），但简单的请求也只回套话「无法提供这方面的帮助」，两个账号、两种请求格式共 4 次都这样。
  - 不是直连少发了字段：网页上同一账号、同一句话，Helium 和 Carbon 的请求只差模型标识和模型编号，这两处直连都发了。
  - 官方网页当时也没有回答：Ultra 选 Carbon 两次（最长等 270 秒）、Pro 选 Neon 一次（等 230 秒），正文一直是空的，后两次连对话都没建出来。同一方式在网页上问 Helium，30 秒内答完。
  - Ultra 的 Neon 没在网页上试过。以后先确认网页能正常回答，再实测直连，通过后把名字加进名单。
- 指定模型开的对话，续聊不传 `model` 能接上。

聊天独立读取一次新额度，要求 5 小时和每周剩余量均大于零，且明确禁止自动使用超额积分。底层发出生成请求前再次检查绑定、快照有效期和当前会话，落盘未决标记。未认证返回 `LOGIN_REQUIRED`。失败统一返回固定错误文案、`remoteState` 和 `retryable=false`。

SDK 公共入口使用 `GeminiClient.init/list_models/start_chat`、`ChatSession.read_history/send_message` 和 `close`。2.1.1 的默认初始化还会读取近期聊天，生成装饰器默认最多重试五次。版本相关限制集中在 SDK 适配层，保留只读身份检查，禁用生成重试、重定向和断流后猜测最新回答。升级前须复核这些行为并重跑传输测试。

一轮回复已存入会话且标为完成后，最多再等 3 秒就断开，不等 Google 关连接。到了时限同样直接断开。首页、账号状态、用量和会话读取这几种只读请求，若久无回应（4–12 秒）会换新连接再问一次；生成和任何修改都不会重发。发送前的登录、额度检查和准备合计最多 90 秒（单独探测 60 秒），超时按未开始处理。

每个工作进程的分段耗时记在 `GAM_HOME\logs\timing.jsonl`，只有时间、账号别名、操作和各段毫秒数，没有问答内容，超过 1 MB 换新文件并保留一份旧的。各段依次为 `signedIn`（登录就绪）、`sent`（发出）、`opened`（Google 开始回应）、`firstData`、`conversation`（拿到会话 ID）、`answer`、`finished`（回答完成）、`released`（放开账号）、`left`（主动断开）、`done`。`stalled` 表示有只读请求卡住并换了连接。

聊天、搜索和分析的回复最多静默 180 秒、总共 240 秒（联网问题可长时间无数据）；产出文件的功能按各模块的 `TIMEOUT`。超时、异常中断或无法确认返回时，未决标记阻止该账号的后续生成，仍允许只读操作。不要重发、换请求号重试或删除状态。服务在后台只读核对并自动收尾，人工处理见[未决提交](accounts.md#未决提交)。成功的请求号也不可复用。

离线测试用合成数据替换 HTTP 传输，实际运行锁定的 SDK、Windows DPAPI 和跨进程续聊。额度模块未集成时仅测试使用接口夹具。离线测试不验证真实订阅、实时额度或实际生成。

需要复现专用浏览器的 cookie 重启测试时，可在项目目录运行 `$env:GAM_TEST_BROWSER = '1'; & $py -m unittest discover -s direct -p 'test_*.py'`。此测试使用临时独立目录与回环 HTTP 假 cookie 页面。
