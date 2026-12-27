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

1. 在项目根目录的本机 PowerShell 运行 `.\login.cmd personal`，也可沿用 `.\direct-check.cmd --login personal`。别名由本人取，首次默认 `personal`，只登记了一个直连账号时自动用它，多个时省略别名会列出清单。登录只在交互终端运行，要求标准输入通过 Windows 控制台检查，拒绝 NUL 重定向，不从参数、管道、环境变量收凭据。服务运行期间可以登录，账号被占用会自动等待重试，最多 30 秒。
2. 终端会列出已启用的池。专用 Chrome 或 Edge 里有唯一的历史邮箱时，只在本机终端显示，供核对。交互窗口不开放调试端口。本人在 Gemini 标签页登录 Google，密码只填在 Google 网站上。启用了 Flow Music 时，再切到同一窗口里的 flowmusic.app 标签页，用同一个 Google 账号登录并自行确认条款。
3. 关闭整个专用窗口，保留终端，不用按回车。程序在同一专用目录无界面启动一次浏览器，只用本机随机端口，校验 Gemini 登录、AI Mode 对话列表和 Flow 余额。Flow Music 另查积分，AI Studio 沿用网页登录，条款仍需本人另行确认。只处理已启用的池，首次登记前仅准备基础会话。校验通过的分别加密保存，其他池失败不会撤销已保存的会话。服务每次请求读取会话，登录后自动刷新额度缓存，不必重启。
4. 执行 `.\direct-check.cmd --check personal` 可复核认证、额度及额外扣费状态。最近一次登录进度保存在 `GAM_HOME\direct\<别名摘要>.login.json`，每次结束的结果另存到同目录的 `login-history` 文件夹，最多保留最近 100 份。两处都只含时间、别名、阶段、错误码和固定中文原因。关掉终端时保留最后进度。服务和 MCP 不会为登录弹窗。
5. 本地 `identity` 是随机绑定值。Google 换发会话后，仅本人登录命令可以在核实原账号后更新会话。比对加密保存的 Google 邮箱摘要，旧绑定没有摘要时，合并聊天、媒体、调研、已发起对话、Agent 和分析记录里的编号，与已登录账号的对话列表只读比对，不读取正文。会话标识未变或通过同号核验后，登录页能读到邮箱才补存摘要。无法核实时保留原绑定，核对账号或用新别名登记。不要记录请求、返回值或进程环境。

`LOGIN_REQUIRED` 示例：账号 personal 的 Google 登录失效了，请在本机终端运行 .\login.cmd personal 重新登录（会打开一个专用 Chrome 窗口）。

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

每条请求的模型头第 12 位声明账号档位。SDK 2.1.1 的 `AvailableModel.compute_capacity` 从账号状态推算，它不认识 Ultra，会落到兜底的 1（免费档）。`direct/sdk_bridge.py` 的 `tier` 只补这一种情况，SDK 能认出的照旧用它的结果，不改依赖库文件。

依据是网页自己的脚本（版本 `boq_gemini-web-uiserver_20261218.13`，2026-12-25 读取，没有发送任何请求）。网页按下面的顺序取值，先符合哪条用哪条：

| 账号状态 | 声明的值 |
| --- | --- |
| 档位标志 16 或能力位 106 | 3 |
| 能力位 198 | 6 |
| 档位标志 8 或能力位 19 | 2 |
| 能力位 115 | 4（SDK 注明是 Plus） |
| 其他 | 1 |

标志 21、22 写在第 13 位，网页和 SDK 做法一致，本机没有遇到过这种账号。

| 实测账号 | 档位标志 | 能力位 198 | 原来 | 现在 |
| --- | --- | --- | --- | --- |
| Ultra | 38、48 | 有 | 1 | 6 |
| Pro | 8、0、38 | 没有 | 2 | 2 |

判断用能力位 198，不用标志 38、48：38 两个账号都有，网页脚本里没找到用 48 判断档位的地方。

2026-12-25 在 Ultra 上用 `gemini-helium` 实测。早些时候声明 6 的对话一次 127 秒、一次 200 多秒没有结果，声明 1 的对照也 242 秒没有结果，当时这个账号的对话本身就慢，一度按 SDK 的值撤回。同一天 15:43 账号恢复后补了一组对照，同一句话、同一条通道，先 1 后 6 各发一次：

| 声明 | 耗时 | 结果 |
| --- | --- | --- |
| 1 | 10 秒 | 回答正确 |
| 6 | 9 秒 | 回答正确 |

两次都正常，声明 6 不比声明 1 慢，所以把这个修复做回来。作图和搜索在改后没有实测。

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
