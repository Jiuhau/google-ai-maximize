# AI Mode 池

想用订阅账号在 Google 搜索的 AI Mode 里提问。**现在还不能提问：发送的传输层没有写**，提问只会报 `NOT_IMPLEMENTED`，不会发出任何请求。**读取账号里已有的对话可以用了**（`operation: get`）。

| 工具 | 做什么 |
| --- | --- |
| `aimode.search` | 问一个问题，返回回答和来源链接；`operation: get` 只读取回一条已有对话 |

- 每次提问都是新对话，不能追问，不能选模型，不能附文件。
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
| `operation` | 否 | `search`（默认）发一个新问题；`get` 读取已有对话 |
| `query` | `search` 必填 | 要问的问题，最多 8000 字符。这个上限是服务定的，AI Mode 自己收多长未实测 |
| `requestId` | 是 | 每个新请求换一个；只有重试同一请求时沿用 |
| `accountId` | 否 | 指定账号。指定了就只用它，不换号。`get` 在清单里有多个账号时必填 |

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

## 读取已有对话（get）

```powershell
'{"requestId":"aimode-002","operation":"get","conversationId":"<对话标识>","accountId":"personal"}' | node src/main.js run aimode.search - --wait
```

`conversationId` 是 AI Mode 历史记录里打开那条对话时地址中的 `mtid`。只收 `operation`、`conversationId`、`accountId`、`requestId`。

| 结果字段 | 说明 |
| --- | --- |
| `conversationId`、`title`、`createdAt` | 对话标识、标题、创建时间（UTC） |
| `text`、`sources` | 最后一轮的回答和来源，格式和提问结果相同。公式写成 `$LaTeX$` |
| `turns` | 只在多于一轮时有，按顺序每项 `query`、`text`、`sources` |
| `complete` | 只在最后一轮看起来还没答完时出现，值为 `false` |
| `accountId` | 实际读的账号 |

- **只读：** 不发问题、不扣额度、不排队（账号在忙也照读）、不记额度状态。
- 只查得到列表接口第一页里的对话；翻页没有实测。
- 来源取正文里的站点标记和底部来源面板，按地址去重；正文里给词语加的链接不算。
- 整池关闭或在人机验证暂停期间，`get` 一样拒绝。读取时被限流（429）或要求人机验证，报 `VERIFICATION_REQUIRED` 并暂停整池。

## 多个账号

按清单顺序找能用的账号，有空闲的优先；都在忙就两边排队，谁先空出来用谁。和 Gemini Apps、AI Studio 共用账号锁和账号队列，同一账号的任务一个一个来。

只在页面明确说额度用完（`QUOTA_EXHAUSTED`）时换下一个，每个账号最多一次；回答已经出来一部分、或结果不明时不换。用完的账号记到页面写的时间，没写就记到下一个太平洋时间零点（照 Google 其他每日额度推的，AI Mode 未实测）。指定了 `accountId`、或清单里只有一个账号时，不看记录，每次照常试。

## 人机验证和暂停

出现 Google 的人机验证或 “unusual traffic” 页（读取时也包括 429 限流）时报 `VERIFICATION_REQUIRED`。几个账号共用本机同一个出口，换号也会被拦，所以：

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
| `NOT_IMPLEMENTED` | 发送的传输层还没有写 |
| `VERIFICATION_REQUIRED` | 人机验证或 unusual traffic，[整池暂停](#人机验证和暂停) |
| `QUOTA_EXHAUSTED` | 额度用完或被限速 |
| `LOGIN_REQUIRED`、`CONSENT_REQUIRED` | 要重新登录、有要本人同意的内容（服务不代点） |
| `SEARCH_UNANSWERED` | 没有给出回答 |
| `PAGE_CHANGED` | 页面或回复和预期不一样 |
| `CONVERSATION_NOT_FOUND` | `get`：这个账号的列表第一页里没有这条对话 |
| `READ_FAILED` | `get`：网络错误、超时或 Google 返回 5xx，可以再试 |
| `BINDING_CHANGED` | 专用浏览器里登录的账号和原来登记的不一致 |
| `ACCOUNT_BUSY`、`BROWSER_UNAVAILABLE`、`INVALID_PROFILE`、`INVALID_PROXY` | 本机的浏览器、账号目录或代理有问题 |
| `REPLY_TIMEOUT`、`WORKER_TIMEOUT`、`WORKER_ERROR` | 到时限没答完、查询进程超时或出错 |
| `NOT_INSTALLED`、`INVALID_REQUEST` | 缺 Python 环境、请求内容无效 |

提问用的码是给发送传输层预备的，什么页面对应哪个码未实测。`get` 的各种失败只有离线测试，线上没触发过（账号忙除外）。`get` 失败的 `remoteState` 一律是 `notStarted`。没列在这里的错误码原样报出。

## 实测记录

2026-12-23，只读取回已有对话，两个账号：

- 工作进程 `get` 每号 1 次，2.3 秒和 3.2 秒。另用同样的回放请求读过一条带公式、无来源的对话。
- 和网页对照了两条：正文逐句一致，来源和网页的站点数一致（5 个）。
- 回放请求前后对话列表里的更新时间不变。
- 多轮对话读到过一条 3 轮的。
- **踩过的坑：** `/async/folif` 带上问题文字和对话令牌会被当成在那条对话里再问一次，回答重新生成、更新时间改变。读取一律用 `/async/folwr`，请求里不带任何问题文字。

## 实现

- `src/aimode.js` 是工具：排队、起进程、换号、暂停。`src/aimode-accounts.js` 存账号清单、暂停时长、用完和暂停的记录。
- 每个请求起一个 `direct/aimode.py` 进程，一行 JSON 进；出来可选的一行 `{"event":"submitted"}` 和一行回复，格式写在文件开头。整个进程最长 5 分钟。
- **读取**（`direct/aimode_read.py`）是直连的三个 GET：`AimThreadsService/ListThreads` 取列表和每条的读取令牌；打开那条对话的空页面取请求属性；`/async/folwr` 回放存档。返回的是 HTML 片段流，按页面的做法拼起来再取正文。网页自己发 `folwr` 时还带一个页面脚本现算的 `req_hash`，服务不带也不计算；哪天 Google 要求了，这条路报 `PAGE_CHANGED`。
- **读取用的 cookie**（`direct/aimode_session.py`）：`www.google.com` 这套接口要完整的登录 cookie，金库里只有 `__Secure-*`。首次读取时从该账号的专用浏览器无头取一次，单独加密存成金库旁的 `*.aimode.dpapi`（Windows DPAPI，仅当前用户可解），不进日志和报错。金库本身只读不改。Google 不认了就重取一次；取的时候要占账号，被别人占着报 `ACCOUNT_BUSY`。
- 另有内部函数 `aimode_read.find(vault, 问题原文, 发送时间)`：按首问逐字匹配和创建时间（发送前 2 分钟到后 15 分钟）找对话，给结果不明时核对用，还没接到恢复流程上。
- **接发送只要写 `direct/aimode.py` 的 `search`**：发送前调一次 `announce()`，返回 `{"text", "sources", "model"?}`，失败抛 `Failure(错误码, 说明, remoteState)`。请求离开本机后一律不能报 `notStarted`。
- 接上时一起做：去掉工具说明（`src/aimode.js`）和本页开头的“还不能提问”，补字段表的耗时（`src/cli-help.js`，再跑 `node src/cli-help.js`），确认扣的是哪份额度、读不读得到剩余、会不会另外扣费，读不到就在 [README](../README.md) 里写成例外。
