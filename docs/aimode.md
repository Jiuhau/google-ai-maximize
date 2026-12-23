# AI Mode 池

想用订阅账号在 Google 搜索的 AI Mode 里提问。**现在还用不了：接 Google 的传输层没有写**，开通后调用只会报 `NOT_IMPLEMENTED`，不会发出任何请求。已经做好的是池和工具的开关、账号清单、换号、人机验证暂停、命令行和 MCP。

| 工具 | 做什么 |
| --- | --- |
| `aimode.search` | 问一个问题，返回回答和来源链接 |

- 每次都是新提问，不能追问，不能选模型，不能附文件。
- AI Mode 的额度规则、和 Gemini Apps 是不是分开算、订阅档有什么区别：**未实测**。

## 开通

新安装时账号清单是空的，工具不出现在可用清单里。账号按 [README](../README.md#登录和开通) 登录、登记并启用后：

```powershell
node src/accounts-cli.js aimode-on personal                      # 换成自己的账号别名，服务运行时也能执行
node src/accounts-cli.js aimode-on personal ultra --pause-minutes 120   # 整份清单，按这个顺序；顺便改暂停时长
node src/accounts-cli.js aimode-status                           # 各账号现在能不能用，不用开服务
node src/accounts-cli.js aimode-off                              # 清空清单，关掉整个池
```

`aimode-on` 不打开网页，也不验证。临时停用也可以用 `pool aimode off` 或 `tool aimode.search off`。没开通时 `node src/main.js tools` 里这个工具写着原因。

## 字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `query` | 是 | 要问的问题，最多 8000 字符。这个上限是服务定的，AI Mode 自己收多长未实测 |
| `requestId` | 是 | 每个新请求换一个；只有重试同一请求时沿用 |
| `accountId` | 否 | 指定账号。指定了就只用它，不换号 |

结果：

| 字段 | 说明 |
| --- | --- |
| `text` | 回答正文 |
| `sources` | 来源列表，每项 `title`、`url`；可能是空的 |
| `accountId` | 实际用的账号 |
| `model` | 实际用的模型，拿得到才有 |
| `switchedFrom` | 只在换过号时有，按顺序列出放弃的账号和原因 |

```powershell
'{"requestId":"aimode-001","query":"光合作用的主要产物是什么"}' | node src/main.js run aimode.search - --wait
```

## 多个账号

按清单顺序找能用的账号，有空闲的优先；都在忙就两边排队，谁先空出来用谁。和 Gemini Apps、AI Studio 共用账号锁和账号队列，同一账号的任务一个一个来。

只在页面明确说额度用完（`QUOTA_EXHAUSTED`）时换下一个，每个账号最多一次；回答已经出来一部分、或结果不明时不换。用完的账号记到页面写的时间，没写就记到下一个太平洋时间零点（照 Google 其他每日额度推的，AI Mode 未实测）。指定了 `accountId`、或清单里只有一个账号时，不看记录，每次照常试。

## 人机验证和暂停

出现 Google 的人机验证或 “unusual traffic” 页时报 `VERIFICATION_REQUIRED`。几个账号共用本机同一个出口，换号也会被拦，所以：

- **整个 AI Mode 池暂停**，默认 60 分钟（没有实测依据，用 `aimode-on … --pause-minutes <1–10080>` 改）。
- 不换号、不重发。暂停期间的新请求直接拒绝，排着队的到轮到时失败，都是 `notStarted`；错误里写着暂停到什么时候。已经发出去的照常等结果。
- 到点自动恢复。本人处理好验证后想马上恢复，再跑一次 `aimode-on`，清单里账号的记录和暂停一起清掉。
- 暂停和记录存在数据目录的 `aimode-notes.json`，重启后还在。
- 只停这一个池，Gemini Apps 和 AI Studio 的工具不受影响。

服务不点验证，也不绕过。

## 失败时

失败后不自动重发。`remoteState`：`notStarted` 没有发；`completed` 发了，有明确的失败；`unknown` 发了但没拿到结果，服务没有办法取回。

| 错误码 | 含义 |
| --- | --- |
| `NOT_IMPLEMENTED` | 传输层还没有写 |
| `VERIFICATION_REQUIRED` | 人机验证或 unusual traffic，[整池暂停](#人机验证和暂停) |
| `QUOTA_EXHAUSTED` | 额度用完或被限速 |
| `LOGIN_REQUIRED`、`CONSENT_REQUIRED` | 要重新登录、有要本人同意的内容（服务不代点） |
| `SEARCH_UNANSWERED` | 没有给出回答 |
| `PAGE_CHANGED` | 页面或回复和预期不一样 |
| `ACCOUNT_BUSY`、`BROWSER_UNAVAILABLE`、`INVALID_PROFILE`、`INVALID_PROXY` | 本机的浏览器、账号目录或代理有问题 |
| `REPLY_TIMEOUT`、`WORKER_TIMEOUT`、`WORKER_ERROR` | 到时限没答完、查询进程超时或出错 |
| `NOT_INSTALLED`、`INVALID_REQUEST` | 缺 Python 环境、请求内容无效 |

除 `NOT_IMPLEMENTED` 外，这些码都是给传输层预备的，什么页面对应哪个码未实测。没列在这里的错误码原样报出。

## 实测记录

还没有。没有发过任何真实的 AI Mode 请求。

## 实现

- `src/aimode.js` 是工具：排队、起进程、换号、暂停。`src/aimode-accounts.js` 存账号清单、暂停时长、用完和暂停的记录。
- 每个请求起一个 `direct/aimode.py` 进程，一行 JSON 进；出来可选的一行 `{"event":"submitted"}` 和一行回复，格式写在文件开头。整个进程最长 5 分钟。
- **接传输层只要写 `direct/aimode.py` 的 `search`**：发送前调一次 `announce()`，返回 `{"text", "sources", "model"?}`，失败抛 `Failure(错误码, 说明, remoteState)`。请求离开本机后一律不能报 `notStarted`。
- 接上时一起做：去掉工具说明（`src/aimode.js`）和本页开头的“还用不了”，补字段表的耗时（`src/cli-help.js`，再跑 `node src/cli-help.js`），确认扣的是哪份额度、读不读得到剩余、会不会另外扣费，读不到就在 [README](../README.md) 里写成例外。
