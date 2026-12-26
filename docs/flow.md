# Flow 池

用订阅账号在 [Google Flow](https://flow.google.com/) 生成视频和图片。Flow 的点数是这些池里**唯一能读到实数**的额度：剩余点数、订阅档和每月刷新时间都直接读接口，不用开浏览器。生成本身要网页自己算的校验值，所以和 AI Studio 一样操作专用浏览器：窗口在屏幕外、不抢前台、不开调试端口，用完即关。

| 工具 | 做什么 |
| --- | --- |
| `flow.video` | 按文字生成视频，可选模型、时长、分辨率、比例和段数；**花点**，每次都有上限保护 |
| `flow.image` | 在 Flow 里作图；**不花点**，走 Flow 单独的每日图片额度 |

- Flow 现在没有参数表单，**一切都是跟智能体说话**。服务把调用方的参数写成一句明确的话发过去，再核对智能体复述的参数；对不上就不批准，任务以 `FLOW_PARAMS_MISMATCH` 失败，不花点。
- 视频在生成前，Flow 会问“要消耗 N 个点数，开始生成这 M 个视频吗？”。服务读出这个 N：超过本次 `maxCredits`、或段数和请求对不上，就按**拒绝**，不花点；符合才按批准，并把 N 记进结果。确认框里的“在项目中一律批准”服务永远不按。
- **只认智能体自己说的话。** Flow 会把发过去那句话原样显示在对话里，而那句话写着全部参数，还带着调用方的提示词。读页面时这几行一律排除：否则提示词里一句“1 credit”就能顶替真实点数、请求自己就能给自己“复述”核对过关，提示词里一句“无法生成”还会被当成失败而提前收工——那时点已经扣了，成品还没出来。点数取**紧挨选项的最后一个**，一轮里出现两个不同的点数就拒绝（`FLOW_COST_UNCLEAR`）。
- **复述有才核，没有不硬凑。** 旧版界面常常只问点数、别的一句不说，这时没有可核的复述（结果里 `agentSummary` 为空）。真正把关的是另外三样：模型、宽高比、数量是在智能体自己的设置面板里设好又读回来的；段数写在它自己那句问话里；时长和分辨率会抬高价钱，而价钱由 `maxCredits` 卡住。有复述时按数字边界逐项比对，“13 秒”不算“3 秒”。
- 作图不花点，所以不读确认框；但“生成前先确认”照样要求开着，等成品时冒出花点确认就按拒绝（`FLOW_UNEXPECTED_COST`）。
- **每个请求新建一个 Flow 项目**。Flow 打开项目时会把上一轮没答的问题带回来，共用项目会让旧的确认框被当成这次的批准。
- 服务不改账号设置，包括 Flow 设置里的“使用新的 Flow 智能体”开关。**两套界面都认**：旧版是媒体库 + 侧边对话，新版是整屏对话。

## 开通

账号按 [README](../README.md#登录和开通) 登录、登记并启用后：

```powershell
node src/accounts-cli.js flow-on personal              # 换成自己的账号别名，服务运行时也能执行
node src/accounts-cli.js flow-on personal ultra        # 整份清单，按这个顺序
node src/accounts-cli.js flow-status                   # 各账号现在的点数记录和是否启用
node src/accounts-cli.js flow-off                      # 清空清单，关掉整个池
```

`flow-on` 不打开网页，也不验证。临时停用也可以用 `pool flow off` 或 `tool flow.video off`。没开通时 `node src/main.js tools` 里这两个工具写着原因。

第一次读点数时，服务要占账号几秒，从该账号的专用浏览器无头取一份完整 cookie，用当前 Windows 用户的 DPAPI 加密存成金库旁的 `*.flow.dpapi`（做法和 AI Mode 一样）。cookie 不进日志、不落明文。

## 看点数

```powershell
'{"pool":"flow"}' | node src/main.js run quota.status -
```

`quota.status` 对 Flow 给的是**当场读到的实数**：每个账号的 `credits`（剩余点数）、`tier`（`pro` / `ultra`）、`creditsRefreshAt`（每月刷新时间）和读数时间。这次读不到时带一句 `note`，用最后一次的记录顶上。读点数不花额度、不发生成请求。

## 视频 `flow.video`

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `prompt` | 是 | 视频内容，镜头和声音也写在这里，最多 1 万字符 |
| `requestId` | 是 | 每个新请求换一个；只有重试同一请求时沿用 |
| `model` | 否 | `omni-1.2-flash`（默认）、`veo-3.1-lite` |
| `durationSeconds` | 否 | 3 到 15，不填 5。**11 秒起只有 Ultra 账号能用**；`veo-3.1-lite` 不收这一项 |
| `resolution` | 否 | `360p`（默认）、`720p`；`veo-3.1-lite` 不收这一项 |
| `aspectRatio` | 否 | `16:9`（默认）、`9:16` |
| `count` | 否 | 这次生成几段，1 到 4，默认 1。点数按段数乘 |
| `maxCredits` | 否 | 最多花多少点，默认 30。Flow 算出来超过它就按拒绝，不花点 |
| `accountId` | 否 | 指定账号。指定了就只用它，不换号 |

```powershell
'{"requestId":"flow-001","prompt":"清晨的池塘上漂着一只红色纸船","durationSeconds":3,"resolution":"360p","maxCredits":5}' | node src/main.js run flow.video - --wait
```

结果里除了产物，还有：

| 字段 | 说明 |
| --- | --- |
| `artifacts` | 每段一个 MP4，带 `mediaId`、编辑器上显示的 `resolutionShown` 和 `durationShown`，以及从文件本身读出的 `width`、`height`、`durationMs`、`hasAudio` |
| `creditsQuoted` | Flow 在确认框里说要花多少点 |
| `creditsReceipt` | 这一轮对话的小票写的点数（新界面才有） |
| `creditsBefore`、`creditsAfter`、`creditsCharged` | 发送前后各读一次余额算出来的实际扣点 |
| `agentSummary`、`confirmText` | 智能体复述的参数原话和确认框原话 |
| `projectId`、`generationSeconds` | 这次新建的 Flow 项目，和从批准到成片的秒数 |

## 作图 `flow.image`

Flow 里作图**不花点数**，走 Flow 自己的每日图片额度（Google 不公布这个额度的数字，只有用完时页面才说）。和 `gemini.image`、`aistudio.image` 是三份不同的额度。

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `prompt` | 是 | 画面内容，最多 1 万字符 |
| `requestId` | 是 | 同上 |
| `model` | 否 | `nano-banana-3`（默认）、`nano-banana-2.1`、`nano-banana-2-lite` |
| `aspectRatio` | 否 | 默认 `16:9`，另有 `8:1`、`4:1`、`21:9`、`3:2`、`4:3`、`5:4`、`1:8`、`1:4`、`9:16`、`2:3`、`3:4`、`4:5`、`1:1` |
| `resolution` | 否 | `1K`（默认）、`2K` |
| `thinking` | 否 | `low` / `medium` / `high`，不填用页面上的默认档 |
| `accountId` | 否 | 指定账号 |

一次一张：图片的编辑器没有成品列表可翻，多于一张取不回来。`creditsCharged` 正常是 0，留着核对确实没扣点。页面说今天的图片额度用完时报 `FLOW_IMAGE_QUOTA_EXHAUSTED`，这个账号记到下一个太平洋时间零点（Google 其他每日额度都是这个点，Flow 未实测），期间换别的账号。

## 点数怎么算

发送前服务按 Flow 自己的价目表估一个数，用来提前挡住过贵的请求；**真正把关的是确认框里的实数**。

| 模型 | 价（估算用） |
| --- | --- |
| `omni-1.2-flash` 360p | 每秒 1 点 |
| `omni-1.2-flash` 720p | 每秒 3 点 |
| 11–15 秒 | 按十秒价的两倍算 |
| `veo-3.1-lite` | 每段 Ultra 5 点、Pro 10 点 |

- 这张表读自 2026-12-26 的价目页。15 秒那档实测对得上（360p 20 点、720p 60 点），**11–14 秒是推的，没有实测**。
- 估价超过 `maxCredits`、或余额不够，发送前就拒绝，不开浏览器。
- Flow 自己退的点（生成失败时）不另外记账：`creditsCharged` 是前后余额之差，退回来的点自然算在里面。

## 多个账号

按清单顺序挑账号；指定 `accountId` 就只用它。11 秒以上的视频只给 Ultra 档的账号，一个都没有时发送前就报 `FLOW_TIER_REQUIRED`，不发送。作图时跳过当天图片额度已用完的账号。和 Gemini 网页版、AI Studio、AI Mode 共用账号锁，同一账号的任务一个一个来。

## 失败时

失败后**不自动重发**。`remoteState`：`notStarted` 没有花点；`completed` 发过一次，有明确结果；`unknown` 批准过，结果没拿到——成品可能还在那个账号 Flow 的项目里，`projectId` 在错误前的进度里。

| 错误码 | 含义 |
| --- | --- |
| `FLOW_COST_TOO_HIGH` | 估价或确认框里的点数超过 `maxCredits`。走到确认框的按了拒绝，没花点 |
| `FLOW_CREDITS_EXHAUSTED` | 点数不够，发送前拒绝，写明还剩多少、这次要多少 |
| `FLOW_TIER_REQUIRED` | 这个参数只有 Ultra 能用（现在只有 11 秒以上的时长），没发送 |
| `FLOW_PARAMS_MISMATCH` | 智能体复述的参数和请求对不上，按了拒绝，没花点 |
| `FLOW_NO_CONFIRMATION` | 智能体没弹花点确认框就结束了这一轮，为免误扣没有继续，没花点 |
| `FLOW_COST_UNCLEAR` | 这一轮说了不止一个点数，分不清要花多少，按了拒绝，没花点 |
| `FLOW_UNEXPECTED_COST` | 作图本来不花点，Flow 却问起了点数，按了拒绝，没花点 |
| `FLOW_CONFIRM_OFF` | 这个项目的“生成前先确认”不是“始终”。没有确认框就守不住上限，不发送；要本人在 Flow 设置里改回来 |
| `FLOW_IMAGE_QUOTA_EXHAUSTED` | 今天的图片额度用完 |
| `FLOW_REFUSED` | Flow 不肯生成这个内容 |
| `FLOW_ERROR` | Flow 自己报错，没有成品 |
| `FLOW_TIMEOUT` | 已批准，15 分钟还没生成完。点可能已经扣了，成品可能稍后出现在那个项目里 |
| `FLOW_UNCONFIRMED` | 按了批准，但确认框没关上，结果不明 |
| `DOWNLOAD_FAILED` | 成品已经生成，但没能打开编辑器或没下载下来 |
| `UNSUPPORTED_SETTING` | 智能体设置面板里没有所选的项，或没能切过去 |
| `CONSENT_REQUIRED` | Flow 弹了要本人处理的窗口。服务只关“最新资讯”和“新手引导”两种，别的一律停下 |
| `READ_FAILED` | 没读到点数，可以稍后再试 |
| `LOGIN_REQUIRED`、`VERIFICATION_REQUIRED`、`BINDING_CHANGED` | 要重新登录、要人机验证、专用浏览器里的账号和登记的不一致 |
| `ACCOUNT_BUSY`、`BROWSER_UNAVAILABLE`、`INVALID_PROFILE`、`INVALID_PROXY`、`PAGE_CHANGED` | 本机的浏览器、账号目录、代理有问题，或页面改版了 |
| `WORKER_TIMEOUT`、`WORKER_ERROR`、`NOT_INSTALLED`、`INVALID_REQUEST` | 工作进程超时或出错、缺 Python 环境、请求内容无效 |

## 实测记录

2026-12-26，开发工作树里直接跑工作进程（`direct/flow.py`、`direct/flow_read.py`），用正式数据目录里的金库和专用浏览器，产物写到临时目录。**工具层（`src/flow.js`）这一层没有真跑过**：临时数据目录解不开金库（加密绑死了正式目录的绝对路径），只能等合并上线后在正式服务上验。

| # | 账号档 | 界面 | 做什么 | 结果 | 实际扣点 |
| --- | --- | --- | --- | --- | --- |
| 1 | Pro | 旧版 | 3 秒 360p 16:9 一段 | 成功，1.34 MB MP4，编辑器显示 360P / 00:00:03 | 扣 3 点 |
| 2 | Ultra | 新版 | Nano Banana 3，1 张 1K 16:9 | 成功，小票写 0 cr | 不变 |
| 3 | Pro | 旧版 | `maxCredits` 设成 1，3 秒 360p | 读出确认框写 3 点，按拒绝 | 没扣点 |
| 4 | Pro | 旧版 | 3 秒 360p，一次两段 | 两段都生成，两个文件都取回 | 扣 6 点 |
| 5 | Ultra | 新版 | 3 秒 360p 一段 | 视频生成了，但当时的完成标志只认旧版，判成 `FLOW_TIMEOUT`；修好后原样取回 | 扣 3 点 |
| 6 | Ultra | 新版 | 同上，重跑 | 智能体复述完参数就结束了这一轮，没问点数也没生成，报 `FLOW_NO_CONFIRMATION` | 不变 |
| 7 | Ultra | 新版 | 同上，再重跑 | 成功，整个进程 53 秒（按批准 17 秒，生成 37 秒），确认框和小票都写 3 点 | 扣 3 点 |
| 8 | Pro | 旧版 | Nano Banana 3，1 张 1K 16:9 | 图生成了，但当时的完成标志只认新版，取回失败；修好后原样取回 | 不变 |
| 9 | Pro | 旧版 | 同上，重跑 | 成功，整个进程 38 秒（生成 22 秒），JPEG 1344×756 | 不变 |
| 10 | Ultra | 新版 | 同上 | 成功，整个进程 37 秒（生成 23 秒），小票写 0 cr | 不变 |

成品核对过：两段 3 秒视频都是 640×360、3000 毫秒、带声音；图片都是 1344×756 的 JPEG。

另外：Pro 账号要 11 秒的视频，发送前就报 `FLOW_TIER_REQUIRED`，没有发请求。**余额不够的拒绝只有离线测试**：两个账号的余额都远超最便宜的请求，真发测不出来。

## 已知限制

- 一次生成多段只在旧版界面实测过（两段）；新版界面只跑过一段。
- 图片一次只能一张。
- Flow 的 4K / 2K 放大、视频编辑、延长、加素材、低优先级 Veo 这些都没有做，留给下一批。
- 11–14 秒的估价是推的；真正的数字以确认框为准。
- 智能体偶尔只复述参数就结束，不问点数也不生成（上表第 6 条）。服务不自动重发，调用方换个 `requestId` 再发即可。
- 新版界面上成品卡片在**生成一开始就出现**，这时它是 `fluid-media-card` 但不可点、里面还没有缩略图；缩略图出来才算完成（2026-12-26 抓到的页面快照）。判完成同时还要求生成按钮回来、没有停止按钮和思考提示，再加上接着打开编辑器、读到时长和分辨率、下载成功作为兜底。

## 实现

- `src/flow.js` 是两个工具：选号、发送前的三道拦截（档位、估价、余额）、起进程、前后读余额算实际扣点。`src/flow-accounts.js` 存账号清单（`flow.json`）和每个账号最后一次点数读数、图片额度用完的记录（`flow-notes.json`）。
- `direct/flow_read.py` 读点数和可用模型：Flow 是 Boq 应用，一次 POST `batchexecute`，只调两个只读方法（`nzlxg` 余额、`yBhWQ` 模型表）。**踩过的坑**：回复里每块的长度数比实际多一个字符，不能按长度切，改成直接扫 JSON 数组。cookie 由 `direct/flow_session.py` 管。
- `direct/flow.py` 操作网页：新建项目 → 在智能体设置里把模型、宽高比、数量（图片还有分辨率、思考等级）设好并用选中状态读回核对 → 把参数写成一句话填进提示框 → 按开始生成 → 核对复述、读确认框里的点数、批准或拒绝 → 等成品 → 到项目的媒体库里逐件打开编辑器，读分辨率和时长，按“原始尺寸”下载。
- **成品一律从项目的媒体库取**，不从对话里取：两套界面的对话长得不一样，媒体库一样，而且每个请求有自己的项目，库里就是这次的成品。
- 专用浏览器的下载许可要单独放开一次（`profile.default_content_setting_values.automatic_downloads`）：Chrome 默认会在同一个页面第二次下载时问一句，没人答，第二件之后就静默取不回来。只改这个账号专用的浏览器配置。
- 工作进程最多跑 30 分钟（页面 1 分钟、智能体回话 4 分钟、生成 15 分钟、每件下载 3 分钟），这只用来兜住卡死的进程。
