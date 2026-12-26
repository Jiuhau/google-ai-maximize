# Flow Music 池

用订阅送的 Flow Music 音乐积分生成歌曲和纯音乐。Flow Music（`www.flowmusic.app`）是 Google Labs 的音乐工作室，用 Google 账号登录，积分随 Google AI Pro / Ultra 套餐发放。

和前三个池都不一样，这个池**不开网页**：全部走 `https://www.flowmusic.app/__api/…` 的普通 HTTP 请求。专用浏览器只在第一次取登录状态时无头开一下。站点上没有 reCAPTCHA、Turnstile 或 BotGuard（2026-12-26 实测），所以没有要页面现算的校验值。

| 工具 | 做什么 |
| --- | --- |
| `flowmusic.song` | 生成一首歌或纯音乐，存成无损 WAV（也可要 M4A）；`operation: get` 按编号只读取回已经生成好的 |

- 积分**是实数**：发送前后各读一次，结果里写清扣了多少、还剩多少，`quota.status` 也给真实数字。
- 一首 **5 个积分**（personal、ultra 两个号实测一致）。积分不够时在发送前拒绝，不发请求。
- 两地都**买不了** Flow Music 的积分包（接口返回 `is_top_up_available_in_region: false`），服务也不买、不升级，没有花钱的路径。
- 和 `gemini.music`、`aistudio.music` 是三份互不相干的额度。
- 池默认关。

## 开通

账号先按 [README](../README.md#登录和开通) 登录、登记并启用（要是直连账号），再由**本人在该账号的专用浏览器里打开 `https://www.flowmusic.app/`，用 Google 登录一次**（首次要同意 Flow Music 的隐私声明，并勾上「查看您的 Google One 会员及福利状态」才能拿到订阅送的月度积分）。服务不代点这些。

```powershell
node src/accounts-cli.js flowmusic-on personal                   # 换成自己的账号别名，服务运行时也能执行
node src/accounts-cli.js flowmusic-on personal ultra             # 整份清单，顺序只是初始顺序
node src/accounts-cli.js flowmusic-status                        # 各账号最后一次读到的积分，不用开服务
node src/accounts-cli.js flowmusic-off                           # 清空清单，关掉整个池
```

`flowmusic-on` 不联网，也不验证。临时停用也可以用 `pool flowmusic off` 或 `tool flowmusic.song off`。没开通时 `node src/main.js tools` 里这个工具写着原因。

## 字段

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `operation` | 否 | `create`（默认）生成一首；`get` [按编号取回](#取回已经生成好的get)，不发送、不扣积分 |
| `prompt` | `create` 必填 | 要什么样的音乐：风格、乐器、情绪、速度、语言，最多 5000 字符 |
| `lyrics` | 否 | 歌词，最多 5000 字符。和 `instrumental` 不能同时填 |
| `instrumental` | 否 | 纯音乐，不要人声 |
| `title` | 否 | 想要的歌名 |
| `model` | 否 | `lyria-4`（默认）或 `lyria-3.5`，对应网页上的 Lyria 4 / Lyria 3.5 |
| `format` | 否 | `wav`（默认，Flow Music 保存的无损原件）或 `m4a` |
| `waitSeconds` | 否 | 最多等多久，60–900 秒，默认 420 |
| `clipId` / `conversationId` | `get` 必填其一 | 上次结果里的编号 |
| `accountId` | 否 | 指定账号。指定了就只用它 |
| `requestId` | 是 | 每个新请求换一个；只有重试同一请求时沿用 |

**网页上没有的参数，这里也没有。** Flow Music 的聊天界面没有时长、曲风、BPM 的表单，一切都是跟它的「制作人」说话。所以时长、速度这类要求请写进 `prompt`，**写了不保证**；`lyrics` 和 `title` 同样是随提示词交过去的，通常照用，但不保证逐字。服务只在调用方的原话后面接上三句固定说明（歌名、纯音乐与否、"现在就生成一首，不要反问"），不改调用方写的字。

结果：

| 字段 | 说明 |
| --- | --- |
| `clipId` | Flow Music 那边这首歌的编号，`get` 用它取回 |
| `conversationId` | 这次用的对话编号，`get` 也能用它取回 |
| `title`、`durationSeconds` | 歌名和时长（Flow Music 给的秒数）；`durationMs` 是从 WAV 文件头读出来的，读不出就没有 |
| `format` | `wav` 或 `m4a` |
| `lyrics`、`soundPrompt`、`description` | 实际用的歌词、制作人写的音色描述、一句简介 |
| `creditsBefore`、`creditsLeft`、`creditsSpent` | 发送前后各读一次得到的实数 |
| `alternates` | 同一次做出不止一首时，其余几首的编号（用 `get` 取） |
| `accountId`、`artifacts` | 实际用的账号；音频文件 |

```powershell
'{"requestId":"flowmusic-001","prompt":"安静的独奏钢琴小品，大约 20 秒","instrumental":true}' | node src/main.js run flowmusic.song - --wait
```

## 取回已经生成好的（get）

```powershell
'{"requestId":"flowmusic-002","operation":"get","clipId":"<result.clipId>"}' | node src/main.js run flowmusic.song - --wait
```

只收 `operation`、`clipId` 或 `conversationId`、`format`、`accountId`、`requestId`。**只读：** 不发提示词、不扣积分，也不排队。结果不明（`remoteState: unknown`）时用它按错误信息里的编号取回，不要换 `requestId` 重发。

## 多个账号

按**最后一次读到的剩余积分**挑号，多的先用；从没读过的号排在前面，好让它被读一次。每次生成和每次 `quota.status` 都会把读到的数字记进数据目录的 `flowmusic-notes.json`。

- 清单里所有账号最近十分钟内读到的积分都少于 5，就在发送前报 `CREDITS_EXHAUSTED`，不发请求。读数超过十分钟就不拿它拒绝请求，交给工作进程发送前的实读来判断。
- 指定了 `accountId` 就只用它，不换号。**任何情况下都不自动换号重发。**
- 换了账号清单（再跑一次 `flowmusic-on`）会清掉记下的积分：那是上一次登录的数字。
- Flow Music 是另一套服务，有自己的并发上限，所以这个池**不占 Google 账号锁**：它既不等 Gemini、AI Studio、AI Mode 的任务，也不挡着它们。只有去专用浏览器重新读登录状态的那几秒会占账号，占不到就报 `ACCOUNT_BUSY`。

## 登录怎么保存和续期

Flow Music 不是 Google 的 Boq 应用，它有自己的账号：本人用 Google 登录后，由 Supabase 发一个一小时有效的令牌，连同续期令牌和站点公开的 `apikey` 一起放在专用浏览器的两片 cookie 里。

- 服务**无头**打开一次专用浏览器（带 `--mute-audio`，Flow Music 会自动放歌），把这三样读出来，用当前 Windows 用户的 DPAPI 单独加密存成数据目录下 `flowmusic\<账号摘要>.dpapi`。文件名不含账号别名，内容不进日志、不进报错、不进命令行。正式服务的直连金库只读不改。
- 之后每次用之前检查有效期，**不到十分钟就先续期**（`POST https://sb.flowmusic.app/auth/v1/token?grant_type=refresh_token`），续期成功就存下新的一对令牌，全程不开浏览器。
- 续不上（续期令牌作废、本人退出登录）才去专用浏览器再读一次；再读不到就报 `LOGIN_REQUIRED`，提示本人去重新登录。服务不点授权页。
- **已知取舍：** Supabase 每次续期都会轮换续期令牌，专用浏览器 cookie 里那一份会落后。浏览器下次自己需要续期时可能被判作废而退出登录；反过来，本人在浏览器里重新登录也会让服务这边的令牌作废。两条路互为备份（先续期，续不上读浏览器），正常情况不会两条同时断。真断了就按上面重新登录一次。

## 失败时

失败后不自动重发。`remoteState`：`notStarted` 没有发；`completed` 发了，有明确结果；`unknown` 发了但没拿到结果，用 `get` 加错误里的编号取回。

| 错误码 | 含义 |
| --- | --- |
| `CREDITS_EXHAUSTED` | 积分不够一首（5 个）。错误里写着还剩多少；没有发送 |
| `LOGIN_REQUIRED` | 令牌续不上、专用浏览器里也没有登录。要本人去 `flowmusic.app` 重新用 Google 登录 |
| `NO_SONG` | Flow Music 回了话却没有生成（例如反问风格）。错误里带它说的原话 |
| `GENERATION_FAILED` | Flow Music 明确说这次没做出来，带它给的原因 |
| `REPLY_TIMEOUT` | 已发出，到时限还没生成完。错误里带歌曲编号，用 `get` 取回 |
| `NOT_READY` | `get`：这首歌还在生成，稍后再取 |
| `CLIP_NOT_FOUND` | `get`：编号不对，或这首歌不属于这个账号 |
| `DOWNLOAD_FAILED` | 歌已经生成，音频没有下载下来。带编号，用 `get` 再取一次 |
| `RATE_LIMITED` | Flow Music 暂时限流（HTTP 429） |
| `READ_FAILED` | 网络错误、超时或 Flow Music 返回 5xx，可以再试 |
| `API_CHANGED` | 接口回复和预期不一样，可能改版了 |
| `ACCOUNT_BUSY`、`BROWSER_UNAVAILABLE`、`INVALID_PROFILE`、`INVALID_PROXY` | 只在要重新读登录状态时才会出现 |
| `WORKER_TIMEOUT`、`WORKER_ERROR`、`NOT_INSTALLED`、`INVALID_REQUEST` | 请求进程、Python 环境或请求内容的问题 |

没列在这里的错误码原样报出。

## 实现

- `src/flowmusic.js` 是工具：参数、选号、按积分拒绝、产物。`src/flowmusic-accounts.js` 存账号清单和读到的积分。
- 每个请求起一个 `direct/flowmusic.py` 进程，一行 JSON 进；出来可选的一行 `{"event":"submitted","conversationId":…}` 和一行回复。`direct/flowmusic_api.py` 是接口，`direct/flowmusic_session.py` 是登录。
- 生成的流程：读余额 → `POST /__api/conversation/create` 新开一条对话 → `POST /__api/mono/conversation` 把提示词交给制作人 → 每 3 秒读一次 `GET /__api/mono/conversations/<编号>?limit=80`，从工具回执里拿歌曲编号 → `POST /__api/clips` 看它做完没有 → 从 `media.flowmusic.app` 下载 → 再读一次余额。
- **发送和等待分成两段**：发送那段遇到令牌被拒可以整段重来（Flow Music 没收下，等于没发）；一旦 `POST /__api/mono/conversation` 返回，后面任何意外都只会是 `completed` 或 `unknown`，绝不会说成「没发送」。
- 每首歌都新开一条对话，互不干扰；服务不删 Flow Music 上的对话和作品。
- 接口格式是 2026-12-26 从站点自己的页面上抓下来的（抓的时候把生成请求拦下来失败掉，所以没花积分）。公开项目 [deluxebear/flowmusic-cli](https://github.com/deluxebear/flowmusic-cli)（MIT）描述过同一套接口不带 `mono` 的旧形式，只用来对照思路，没有抄代码。

## 实测记录

### 抓请求和直连确认（开发工作树，2026-12-26）

| # | 账号档 | 做什么 | 结果 | 耗时 | 积分前后 |
| --- | --- | --- | --- | --- | --- |
| 1 | Pro | 无头浏览器里打字发送，把生成请求拦下来失败掉 | 拿到请求格式 | — | 不变（没发出去） |
| 2 | Pro | 按同样格式直连发一次 | 成功，19.36 秒纯钢琴；WAV 3.72 MB、M4A 246 KB，`media.flowmusic.app` 下载不要令牌 | 约 20 秒 | 10,525 → 10,520（5） |
| 3 | Pro | 用续期令牌换一次新令牌，再用新令牌读余额 | 成功，续期令牌同时轮换 | 约 1 秒 | 不变 |

### 用新工具（开发工作树，2026-12-26）

| # | 账号档 | 做什么 | 结果 | 耗时 | 积分前后 |
| --- | --- | --- | --- | --- | --- |
| 1 | Member | `create` 纯音乐，不指定账号（服务按剩余积分自己挑） | 成功，20.24 秒，WAV 3.89 MB，`durationMs` 和文件对得上 | 21 秒 | 30,525 → 30,520（5） |
| 2 | Plus | `create` 带歌词的歌，指定账号 | 歌生成了，但开发时自己把服务停了，任务停在 `unknown`；按远端编号只读回读确认，再用 `get` 取回，**没有自动重发** | — | 10,520 → 10,515（5） |
| 3 | Member | `create`，`model` 选 `lyria-3.5` | 歌生成了、积分也扣了，工具却报 `NO_SONG` ——制作人在 Lyria 3.5 上换了生成工具的名字，没认出来。**已修** | 7 分钟（等满） | 30,520 → 30,515（5） |
| 4 | Member | 修好之后重跑一次 `lyria-3.5` 纯音乐 | 成功，Lyria 3.5 认得出来了；WAV 11.89 MB，48 kHz 立体声 16 bit，`wave` 解出 61.888 秒，和 `durationSeconds` 一致；`creditsSpent` 实打实是 5 | 28 秒 | 30,515 → 30,510（5） |
| 5 | Member | 对第 4 首用 `get`（按 `conversationId`，要 M4A） | 成功，M4A 648 KB；积分不动 | 3 秒 | 30,510 → 30,510（0） |

### 上线后（正式服务，走 MCP，2026-12-26）

| # | 账号档 | 做什么 | 结果 | 耗时 | 积分前后 |
| --- | --- | --- | --- | --- | --- |
| 1 | Plus | `create` 纯音乐，指定 `personal` | 成功——Plus 账号的第一次干净成功。20.08 秒，WAV 3.86 MB，`wave` 解出 48 kHz 立体声 16 bit、20.08 秒，和 `durationSeconds` 一致 | 22 秒 | 10,515 → 10,510（5） |
| 2 | Plus | 对第 1 首用 `get`（按 `clipId`，要 M4A） | 成功，M4A 284 KB；积分不动 | 2 秒 | 10,510 → 10,510（0） |

这一轮也顺带验了令牌：正式服务第一次用这个池，自己去专用浏览器读了一次登录状态，`quota.status` 两个号都给出真实数字（10,515 / 30,510）。

另外验过的（都没花积分）：

- `quota.status` 给的是真实数字，带档位、`lastRefills` 和读数时间。
- `get` 按 `clipId` 和按 `conversationId` 都能取回，WAV、M4A 两种格式都试过。
- 歌名和中文歌词被逐字采用（歌词前面自动加了 `[Verse]`）。但**时长不保证**：第 4 首要的是「大约 20 秒」，出来 61.9 秒。
- 四种参数不合法（互斥、枚举、二选一、账号不在清单）在发送前就被拒，没有发出请求。
- 积分不够：把两个号的记账临时改成 2 分再提交，同一秒内报 `CREDITS_EXHAUSTED` 且没有发请求，`get` 仍然可用（改完已还原）。

Flow Music 那边没有删除作品的入口：网页三点菜单里没有删除项，`DELETE /clips/<编号>` 返回 405，`PATCH` 也不收删除字段。测试生成的歌只能留在账号的音乐库里。对话可以删（`DELETE /__api/conversations/<编号>`，body 是 `{}`），但每个账号那条 `kind: main` 的主对话删不掉。
