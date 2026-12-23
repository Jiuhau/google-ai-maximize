# AI Studio 网页额度池

`aistudio.generate` 用订阅在 [AI Studio](https://aistudio.google.com) 网页的每日额度生成文字。这份额度和 Gemini Apps 的 5 小时、每周额度分开算，官方只允许在网页里用，没有对外接口，所以服务在账号的专用浏览器里打开网页，替你填提示词、点运行、读回复。

- 目前只做文字生成，每次都是新对话，不能接着聊。账号没有开启“保存到 Google Drive”时是临时对话，不留历史；本人开启过的话，对话会存进自己的 Drive。
- 用程序操作网页不是 Google 支持的用法，账号可能被限制或封停。开通前自行判断。
- **目前不稳定**，Google 有时会拒绝，见[实测记录](#实测记录)。
- 网页改版后可能失效，届时报 `PAGE_CHANGED`，不会乱点。

## 开通

前提：账号已按 [README](../README.md#登录和开通) 登录、登记并启用，而且本人在专用浏览器里打开过 AI Studio、走完欢迎页。服务不会替你同意条款。

```powershell
uv sync --frozen --project direct --python 3.13   # 旧环境要补装 comtypes
node src/accounts-cli.js aistudio-on personal     # 指定用哪个账号，服务运行时也能执行
node src/main.js tools --available                # 应看到 aistudio.generate
```

`aistudio-off` 关闭。临时停用也可以用 `tool aistudio.generate off` 或 `pool aistudio off`。没有指定账号时工具不出现在可用清单里。

## 使用

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
'{"requestId":"studio-001","prompt":"用三句话解释什么是二分查找","thinking":"low"}' | node src/main.js run aistudio.generate - --wait
```

MCP 里的工具名是 `aistudio_generate`。字段见[字段表](cli-tools.md#aistudiogenerate)。

| 模型 | 可选思考档位 |
| --- | --- |
| `gemini-4-hydrogen`（默认）、`gemini-4-neon` | `low`、`medium`、`high`、`extraHigh` |
| `gemini-helium` | `minimal`、`low`、`medium`、`high`、`extraHigh` |
| `gemini-3.8-flash`、`gemini-3.1-pro-preview` | `low`、`medium`、`high` |
| `gemini-3.5-flash-lite`、`gemini-3.1-flash-lite`、`gemini-3-flash-preview` | `minimal`、`low`、`medium`、`high` |

档位是 2026-12-23 在 Pro 账号的页面上看到的。不填 `thinking` 用模型自己的默认档。`webSearch` 不填就是开：页面会记住上次的开关，所以服务每次都重新设一遍。

结果字段：

| 字段 | 含义 |
| --- | --- |
| `text` | 回复全文 |
| `format` | `markdown` 是模型写的 Markdown 原文；`plain` 表示没能切到原文显示，只有文字，格式丢失 |
| `sources` | 联网搜索时页面列出的来源，每项有 `title` 和 `url` |
| `generationSeconds` | 从点运行到回复写完的秒数，不含开关浏览器 |

## 额度和扣费

- **查不到剩余额度。** AI Studio 只在用完时提示，所以这个池不要求额度数字，这是和其他工具不同的例外。`tools` 里各账号的余量是 Gemini Apps 的，和这里无关。
- 用完或被限速时任务失败，错误码 `STUDIO_QUOTA_EXHAUSTED`，附页面原话。
- 页面显示“No API key selected”才会发送。选了付费 API 密钥就报 `PAID_KEY`，不发送。

## 失败时

每个请求最多点一次运行，失败后不自动重发。`remoteState` 说明发没发出去：`notStarted` 没有发；`completed` 发了，页面给出了明确的失败；`unknown` 发了但没拿到结果。`unknown` 的结果服务没有办法取回，要不要用新的 `requestId` 再问由你决定。

| 错误码 | 含义 |
| --- | --- |
| `LOGIN_REQUIRED`、`CONSENT_REQUIRED`、`VERIFICATION_REQUIRED` | 要重新登录、有条款或弹窗要本人处理、要人机验证 |
| `PERMISSION_DENIED` | 页面提示权限不足（permission denied）。原因没有证实，可能是 Google 认出了程序操作 |
| `MODEL_UNAVAILABLE`、`UNSUPPORTED_SETTING` | 页面上用不了这个模型，或模型没有这个设置 |
| `ACCOUNT_BUSY` | 专用浏览器正被别的程序打开 |
| `STUDIO_ERROR`、`STUDIO_EMPTY` | 页面报错，或停下来却没有回复 |
| `STUDIO_UNCONFIRMED`、`REPLY_TIMEOUT` | 点了运行但没能确认结果，或 10 分钟没写完 |

## 实测记录

2026-12-23，一个 Pro 账号，默认模型，共真实发送 5 次：

| 次序 | 方式 | 结果 |
| --- | --- | --- |
| 1–3 | 开发时自测，间隔几分钟 | 都成功，生成用时 4.9 秒、10 秒和 1 分 45 秒（高档思考加联网搜索） |
| 4 | 正式服务，命令行 | 失败，页面提示 service is unavailable |
| 5 | 正式服务，MCP，和上一次隔不到 1 分钟 | 失败，页面提示 permission denied |

第 3 次和后两次用的是同样的打开和操作方式，为什么后来被拒还没有查明。八个模型都确认能打开、能选档位，真实生成只试过 `gemini-4-hydrogen`。

## 实现

- `direct/aistudio.py` 每个请求起一个进程，用 Windows 无障碍接口（UI Automation，库是 comtypes）操作网页。浏览器不开远程调试端口：2026-12-23 实测，用调试端口操作时生成一律被拒（403）。
- 窗口开在屏幕外，不会抢前台，也不动鼠标、键盘和剪贴板。需要有人登录着的 Windows 桌面，不能在纯后台会话里跑。
- 和 Gemini Apps 工具共用专用浏览器目录、账号锁和账号队列，同一账号的任务排队执行。用完即关；进程中断时 Windows 一并结束它开的浏览器。
- 回复写完后页面会问要不要存到 Google Drive，服务选“不存”。其他弹窗一律不点，直接报错。
