# Flow Music 池

用订阅送的 Flow Music 音乐积分生成歌曲和纯音乐。Flow Music（`www.flowmusic.app`）是 Google Labs 的音乐工作室，用 Google 账号登录，积分随 Google AI Pro / Ultra 套餐发放。

和前三个池都不一样，这个池**不开网页**：全部走 `https://www.flowmusic.app/__api/…` 的普通 HTTP 请求。专用浏览器只在第一次取登录状态时无头开一下。站点上没有 reCAPTCHA、Turnstile 或 BotGuard（2026-12-26 实测），所以没有要页面现算的校验值。

| 工具 | 做什么 |
| --- | --- |
| `flowmusic.song` | 生成一首歌或纯音乐，存成无损 WAV（也可要 M4A）；`operation: get` 按编号只读取回已经生成好的；[`operation: remix`](#改编整首歌remix) 用原曲生成新版本；[`operation: stems`](#拆音轨stems) 把一首已有的歌拆成四条音轨 |

- 积分**是实数**：发送前后各读一次，结果里写清扣了多少、还剩多少，`quota.status` 也给真实数字。
- 一首 **5 个积分**（personal、ultra 两个号实测一致）。积分不够时在发送前拒绝，不发请求。
- **拆音轨不要钱**：实测拆一次余额和用量流水都不动，所以积分不够也照样能拆。
- 两地都**买不了** Flow Music 的积分包（接口返回 `is_top_up_available_in_region: false`），服务也不买、不升级，没有花钱的路径。
- 和 `gemini.music`、`aistudio.music` 是三份互不相干的额度。
- 登录并亲自授权后自动开通。

## 开通

按 [README](../README.md#登录和开通) 登录。首次授权并核对积分后会自动加入，下面的命令用于手动调整。

在专用 Chrome 的 Gemini 标签页确认 Google 已登录，然后切到同一窗口自动打开的 flowmusic.app 标签页，点「用 Google 登录」，选同一个账号，通常不用再输密码。首次使用请自行阅读并确认隐私声明和授权。要拿到订阅送的月度积分，需要勾选「查看您的 Google One 会员及福利状态」。服务不会代点。登录成功后关闭整个专用窗口，程序自动读取并核验积分，再保存独立会话。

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
| `operation` | 否 | `create`（默认）生成一首；`extend` 延长曲尾、`replace` 局部替换；`get` [按编号取回](#取回已经生成好的get)，不发送、不扣积分；`remix` [改编整首歌](#改编整首歌remix)；`stems` [拆音轨](#拆音轨stems)，不扣积分 |
| `prompt` | `create`、`remix`、`extend`、`replace` 必填 | 生成、改编、延长或替换要求：风格、乐器、情绪、速度、语言，最多 5000 字符 |
| `lyrics` | 否 | 歌词，最多 5000 字符。和 `instrumental` 不能同时填 |
| `instrumental` | 否 | 纯音乐，不要人声 |
| `title` | 否 | 想要的歌名 |
| `model` | 否 | `lyria-4`（默认）或 `lyria-3.5`，对应网页上的 Lyria 4 / Lyria 3.5。改编只用 Lyria 4 |
| `format` | 否 | `wav`（默认，Flow Music 保存的无损原件）或 `m4a`。`stems` 不收这个字段，音轨只有 M4A |
| `waitSeconds` | 否 | 最多等多久，60–900 秒，默认 420 |
| `clipId` / `conversationId` | `get`、`stems` 必填其一 | 上次结果里的编号。`remix`、`extend`、`replace` 必填原曲的 `clipId` |
| `tracks` | 否 | 只在 `stems` 用：只要哪几条音轨 |
| `accountId` | `remix`、`extend`、`replace` 必填 | 指定账号。指定了就只用它 |
| `requestId` | 是 | 每个新请求换一个；只有重试同一请求时沿用 |

**网页上没有的参数，这里也没有。** Flow Music 的聊天界面没有时长、曲风、BPM 的表单，一切都是跟它的「制作人」说话。所以时长、速度这类要求请写进 `prompt`，**写了不保证**；`lyrics` 和 `title` 同样是随提示词交过去的，通常照用，但不保证逐字。服务只在调用方的原话后面接上三句固定说明（歌名、纯音乐与否、"现在就生成一首，不要反问"），不改调用方写的字；`remix` 只接最后那一句。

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

## 延长与局部替换

`operation=extend` 从曲尾延长，传 `addSeconds`（整数秒，工具接收 1–164）。`operation=replace` 只替换一段，传原曲内的 `startSeconds`、`endSeconds`（整数秒，至少相隔 2 秒，不能覆盖整曲）。两种操作都要填 `accountId`、`clipId`、`prompt` 和新的 `requestId`，只用 Lyria 4。可选 `format` 和 `waitSeconds`。

只处理本账号已完成、允许改编的原曲。无法排除购买积分或余额未达到实测的 60 token 时不发送。实测每种操作各一次，各扣 60 token（5 积分）。这不是固定报价。看新对话的用量流水和前后余额，尚未对上会给 `creditsSettled=false`。结果不明只用原账号、`progress.conversationId` 和 `operation=get` 取回，不要重发。

结果的 `edit.requestedRegion` 是传给网站的秒数区间。延长会把曲尾 2 秒放进过渡区，模型还会调整。工具允许过渡区比请求最多再提前 2 秒开始、终点偏移最多 2 秒。局部替换要求原样命中所选区间，成品与原曲总时长相差不能超过 0.1 秒。两种编辑都核对成品时长，区间终点最多允许 0.1 秒的舍入偏差，延长后的余音最多保留 0.5 秒。核对不通过时保留原对话供取回，不重发。成品实际改动范围看 `edit.startSeconds` 和 `edit.endSeconds`。例如原曲约 43.85 秒，要求加 10 秒，实际从 39.9 秒开始衔接，总长 54.32 秒。局部替换实测 12–22 秒，成品时长不变。

## 改编整首歌（remix）

```powershell
'{"requestId":"flowmusic-004","operation":"remix","accountId":"<result.accountId>","clipId":"<result.clipId>","prompt":"保留旋律，改成轻柔的木琴独奏，生成一个新版本"}' | node src/main.js run flowmusic.song - --wait
```

- 填原曲所属的 `accountId`、原曲的 `clipId`、改编要求 `prompt` 和新的 `requestId`。可选 `format`、`waitSeconds` 和 `model=lyria-4`。整曲用 `remix`。延长及局部替换见上文。
- 发送前查账号、原曲归属、改编资格和余额。原曲必须已完成，至少剩 5 积分（60 token）。每次新开对话，把原曲和提示词一起交给制作人。风格和时长按提示词尽量满足。
- `sourceClipId` 是原曲，`clipId` 是新版本。音频在 `artifacts`。结果不明时用同一账号和这次的 `conversationId` 走 `get`。
- 改编要求也会接上「现在就生成一首，不要反问」那句固定说明，和 `create` 一样；制作人仍然只反问不生成时，报 `NO_SONG` 并带上它的原话。
- 实测一次改编扣 60 token（5 积分）。`tokensBefore`、`tokensLeft` 是账号余额，`tokensSpent` 和 `creditsSpent` 按本次对话的用量流水计算。
- **什么算结清**：本次对话的用量流水要入账够一首歌（60 token）才算。流水可能分几行陆续入账，只记了一小笔就当结清会把扣点报少。等到上限还没对上账，或者这期间读流水、读余额出错（超时、429、5xx、字段变了），**歌照样交付**，只是标 `creditsSettled: false`、不给扣点数，余额给最后一次读到的值。

## 取回已经生成好的（get）

```powershell
'{"requestId":"flowmusic-002","operation":"get","clipId":"<result.clipId>"}' | node src/main.js run flowmusic.song - --wait
```

只收 `operation`、`clipId` 或 `conversationId`、`format`、`accountId`、`requestId`。**只读：** 不发提示词、不扣积分，也不排队。结果不明（`remoteState: unknown`）时用它按错误信息里的编号取回，不要换 `requestId` 重发。

## 拆音轨（stems）

把一首已经做好的歌拆成**人声（vocals）、鼓（drums）、贝斯（bass）、其余乐器（other）**四条音轨。

```powershell
'{"requestId":"flowmusic-003","operation":"stems","clipId":"<result.clipId>"}' | node src/main.js run flowmusic.song - --wait
'{"requestId":"flowmusic-004","operation":"stems","clipId":"<result.clipId>","tracks":["vocals","other"]}' | node src/main.js run flowmusic.song - --wait
'{"requestId":"flowmusic-005","operation":"stems","conversationId":"<result.conversationId>"}' | node src/main.js run flowmusic.song - --wait
```

- **不扣积分。** 2026-12-26 在两个号上实测：拆一次前后余额分毫不差，账号自己的用量流水也没有多出一行。所以积分见底时照样能拆，服务也不会为它在发送前拒绝。
- **拆法没得选。** 网页上只有一个「Split stems」，一按就是这四条，没有「只拆人声」这种选项。`tracks` 是**拆完之后只取哪几条**，省下的是下载，不是拆分；填了就按填的顺序回。
- **只有 M4A。** Flow Music 给音轨留的 `.wav` 地址是死链（实测 404），所以音轨一律存成 M4A（48 kHz、AAC），`stems` 干脆不收 `format` 这个字段。实测四条音轨的时长和原曲一模一样。
- **先查歌再拆。** 服务发送前先只读查一次这首歌；查不到就报 `CLIP_NOT_FOUND` 并且**不发送**。查得到就行，不限于这个账号自己做的歌（别人公开或未列出的也能拆），但账号得看得见它——所以用哪个号生成的就带哪个 `accountId`。
- 拆出来的每条音轨在 Flow Music 那边也是一个作品（`clipId`），会进这个账号的音乐库。
- 结果不明（`remoteState: unknown`）时，用错误里的 `conversationId` 配 `operation=stems` 取回，**不要重发**。按 `conversationId` 取是只读的，不会再拆一次。开了两个号的时候，取回要带上**当初拆分用的那个 `accountId`**（结果和错误里都有），否则服务按余额挑号，可能挑到看不见这条对话的那个。
- 同一条对话里要是拆过两次（服务自己每次新开一条，网页上则可以接着拆），取回只给**最后那次**的四条音轨。
- **一首歌只有一份拆分结果。** 拆过的歌再拆一次，Flow Music 原样回上次那四个音轨编号，不会重做；所以拆第二次一样不花钱，但要是上次的音轨已经被删掉，就谁也取不回来了，这时报 `NO_STEMS` 并写明原因（2026-12-26 正式服务上实测）。

结果：

| 字段 | 说明 |
| --- | --- |
| `stems` | 每条音轨：`stemType`、`clipId`、`title`、`durationSeconds` |
| `sourceClipId`、`sourceTitle`、`sourceDurationSeconds` | 拆的是哪首歌（按 `conversationId` 取回时只有 `sourceClipId`） |
| `conversationId` | 这次拆分用的对话编号，取回用它 |
| `format` | 一律 `m4a` |
| `artifacts` | 四个（或 `tracks` 指定的几个）文件，名字是 `stem-<音轨>.m4a` |
| `creditsBefore`、`creditsLeft`、`creditsSpent` | 发送前后各读一次得到的实数，`creditsSpent` 实测是 0 |

**别用 `GET /__api/stems/clip/<编号>`。** 网页「下载 → As stems」走的是这个接口，它把四条音轨打成 base64 一次回来，但**每调一次扣 10 个 token（约 0.83 积分）**，哪怕这首歌已经拆过（2026-12-26 实测三次，次次都扣）。服务走的是网页菜单「Split stems」那条路（工具调用 + 取件 + 从媒体站下载），全程不花钱。

## 多个账号

按**最后一次读到的剩余积分**挑号，多的先用；从没读过的号排在前面，好让它被读一次。每次生成和每次 `quota.status` 都会把读到的数字记进数据目录的 `flowmusic-notes.json`。

- 清单里所有账号最近十分钟内读到的积分都少于 5，就在发送前报 `CREDITS_EXHAUSTED`，不发请求。读数超过十分钟就不拿它拒绝请求，交给工作进程发送前的实读来判断。
- 指定了 `accountId` 就只用它，不换号。**任何情况下都不自动换号重发。**
- 换了账号清单（再跑一次 `flowmusic-on`）会清掉记下的积分：那是上一次登录的数字。
- Flow Music 是另一套服务，有自己的并发上限，所以这个池**不占 Google 账号锁**：它既不等 Gemini、AI Studio、AI Mode 的任务，也不挡着它们。重新读登录状态时要占用专用浏览器。续期前先看磁盘上有没有其他进程刚更新的令牌。遇到交互登录或其他续期占用时，每隔 0.25 秒重读并尝试拿锁，最多等 15 秒。

## 登录怎么保存和续期

Flow Music 不是 Google 的 Boq 应用，它有自己的账号：本人用 Google 登录后，由 Supabase 发一个一小时有效的令牌，连同续期令牌和站点公开的 `apikey` 一起放在专用浏览器的两片 cookie 里。

- 登录命令或后台恢复会话时**无头**打开专用浏览器（带 `--mute-audio`，Flow Music 会自动放歌），把这三样读出来，用当前 Windows 用户的 DPAPI 单独加密存成数据目录下 `flowmusic\<账号摘要>.dpapi`。文件名不含账号别名，内容不进日志、不进报错、不进命令行。正式服务的直连金库只读不改。
- 交互登录和后台从浏览器恢复时，都要核对 Flow Music 令牌里的邮箱和金库中已确认的 Google 邮箱摘要。邮箱缺失或不一致就拒绝保存。旧金库没有摘要时只允许继续使用原有加密会话及其续期，无法从浏览器自动换入新会话。请本人运行 `gmax login personal` 确认同一账号并补齐摘要。
- 之后每次用之前检查有效期，**不到十分钟就先续期**（`POST https://sb.flowmusic.app/auth/v1/token?grant_type=refresh_token`），续期成功就存下新的一对令牌，全程不开浏览器。
- 续不上（续期令牌作废、本人退出登录）才去专用浏览器再读一次；再读不到就报 `LOGIN_REQUIRED`，提示本人去重新登录。服务不点授权页。
- **已知取舍：** Supabase 每次续期都会轮换续期令牌，专用浏览器 cookie 里那一份会落后。浏览器下次自己需要续期时可能被判作废而退出登录；反过来，本人在浏览器里重新登录也会让服务这边的令牌作废。两条路互为备份（先续期，续不上读浏览器），正常情况不会两条同时断。真断了就按上面重新登录一次。

## 失败时

发送后遇到续期锁超时，任务显示 `interrupted`、`remoteState: submitted`，保留 `progress.conversationId`。请用原账号和这个编号取回，歌曲用 `operation=get`，拆音轨用 `operation=stems`。

失败后不自动重发。`remoteState`：`notStarted` 没有发；`completed` 发了，有明确结果；`unknown` 发了但没拿到结果，用 `get` 加错误里的编号取回。

| 错误码 | 含义 |
| --- | --- |
| `CREDITS_EXHAUSTED` | 积分不够一首（5 个）。错误里写着还剩多少；没有发送 |
| `REMIX_UNAVAILABLE` | 所在地区或这首歌的改编资格受限，发送前拒绝 |
| `LOGIN_REQUIRED` | 还没登录 Google：跟我说「登录」，或在本机运行 gmax login personal |
| `NO_SONG` | Flow Music 回了话却没有生成（例如反问风格）。错误里带它说的原话 |
| `GENERATION_FAILED` | Flow Music 明确说这次没做出来，带它给的原因 |
| `REPLY_TIMEOUT` | 已发出，到时限还没生成完。错误里带歌曲编号或对话编号，用 `get` 取回 |
| `SPLIT_FAILED` | `stems`：Flow Music 说这首歌没拆开，带它给的原因 |
| `SPLIT_TIMEOUT` | `stems`：已发出，到时限还没拆完。错误里带对话编号，用 `operation=stems` 加它取回 |
| `NO_STEMS` | `stems`：拆出来的音轨里没有 `tracks` 要的那几条，或这条对话里还没有音轨 |
| `NOT_READY` | `get`：这首歌还在生成，稍后再取；`stems`：音轨还在生成 |
| `CLIP_NOT_FOUND` | `remix`：原曲不存在、已删除或属于其他账号。 `get`、`stems`：编号不对，或这个账号看不到它（`stems` 是在发送前查出来的，没有发送） |
| `DOWNLOAD_FAILED` | 歌已经生成，音频没有下载下来。带编号，用 `get` 再取一次 |
| `RATE_LIMITED` | Flow Music 暂时限流（HTTP 429） |
| `READ_FAILED` | 网络错误、超时或 Flow Music 返回 5xx，可以再试 |
| `API_CHANGED` | 接口回复和预期不一样，可能改版了 |
| `GOOGLE_EMAIL_UNAVAILABLE` | 登录时暂时读不到 Google 邮箱。检查网络后运行 `gmax login` 重试，已有的有效 Google 会话无需再输密码 |
| `MUSIC_EMAIL_UNAVAILABLE` | 音乐服务没有返回邮箱。在 Flow Music 重新选择同一个 Google 账号 |
| `BINDING_CHANGED` | 登录时查到两个账号不一致，退出 Flow Music 当前账号，选择终端上方的 Google 账号。后台恢复时无法核对身份也会停止 |
| `ACCOUNT_BUSY` | 登录或续期仍在占用，已发送时按原编号取回，不要重发 |
| `BROWSER_UNAVAILABLE`、`INVALID_PROFILE`、`INVALID_PROXY` | 只在要重新读登录状态时才会出现 |
| `WORKER_TIMEOUT`、`WORKER_ERROR`、`NOT_INSTALLED`、`INVALID_REQUEST` | 请求进程、Python 环境或请求内容的问题 |

没列在这里的错误码原样报出。

## 实现

- `src/flowmusic.js` 是工具：参数、选号、按积分拒绝、产物。`src/flowmusic-accounts.js` 存账号清单和读到的积分。
- 每个请求起一个 `direct/flowmusic.py` 进程，一行 JSON 进；出来可选的一行 `{"event":"submitted","conversationId":…}` 和一行回复。`direct/flowmusic_api.py` 是接口，`direct/flowmusic_session.py` 是登录。
- 生成的流程：读余额 → `POST /__api/conversation/create` 新开一条对话 → `POST /__api/mono/conversation` 把提示词交给制作人 → 每 3 秒读一次 `GET /__api/mono/conversations/<编号>?limit=80`，从工具回执里拿歌曲编号 → `POST /__api/clips` 看它做完没有 → 从 `media.flowmusic.app` 下载 → 再读一次余额。
- 改编走同一个 `POST /__api/mono/conversation`，先附原曲的 `synthetic__compose_form_edited` 调用和回执，再发提示词。按新对话的 `GET /__api/billing/summary` 用量核对扣点。
- 拆音轨的流程：读余额 → `POST /clips` 确认这首歌看得到 → `POST /conversation/create` → `POST /__api/mono/tool-call`（`part` 是一个 `audio__split_stems` 的工具调用，`args` 只有 `clip_id`）→ 每 3 秒读一次对话，从 `tool-return` 的 `stems` 里拿到四条音轨的编号和类型 → `POST /clips` 取件 → 从 `media.flowmusic.app` 下载 M4A → 再读一次余额。
- **发送和等待分成两段**：发送那段遇到令牌被拒可以整段重来（Flow Music 没收下，等于没发）；一旦 `POST /__api/mono/conversation` 或 `POST /__api/mono/tool-call` 返回，后面可能是 `completed`、`submitted` 或 `unknown`，绝不会说成「没发送」。
  - **`remix` 是例外，被拒也不重来。** 改编把原曲作为素材随表单一起发出去，重发一次就是又一首歌、又一次 5 积分；所以改编的发送遇到令牌被拒，报 `LOGIN_REQUIRED` 且结果不明（带对话编号），由调用方按编号 `operation=get` 回读，服务不自己重试。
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

### 改编（开发工作树，2026-12-26）

Member 账号用 15.48 秒纯钢琴做原曲。网页 Remix 做出 15.48 秒音乐盒版本，直连改编出 15.44 秒木琴版本，约 38 秒。两次都扣 60 token（5 积分），新歌均能解码为 48 kHz 立体声 WAV。两首新歌的来源编号都指向原曲。

### 改编（正式服务，2026-12-26 合并上线后）

同一个 Member 账号：先 `create` 一首 15.56 秒竖琴纯音乐（46 秒，扣 5 积分），再 `remix` 成木琴版，55 秒出 26.4 秒新歌。`sourceClipId` 指向原曲，`tokensSpent` 60、余额 365880 → 365820，`creditsSpent` 5、30490 → 30485，流水和余额两头对得上。按这条对话的 `conversationId` 只读 `get` 一次，取回同一首新歌，不扣积分。两首歌都解码为 48 kHz 立体声 WAV，测完按编号和创建时间核对后删掉。Plus 号当天掉了 Flow Music 登录，没测。

### 拆音轨（开发工作树，2026-12-26）

| # | 账号档 | 做什么 | 结果 | 耗时 | 积分前后 |
| --- | --- | --- | --- | --- | --- |
| 1 | Plus | 直连按网页的格式拆一首 16.56 秒的歌 | 成功，四条音轨 vocals / drums / bass / other，全是 M4A（`.wav` 地址 404） | 约 20 秒 | 不变（0） |
| 2 | Member | 用 `flowmusic.song` `operation=stems` 拆一首 19.28 秒的歌 | 成功，四个产物；四条都解得开：MP4/AAC、48 kHz、19.280 秒，和原曲一致 | 19.4 秒 | 30,510 → 30,510（0） |
| 3 | Member | 对上一条用 `conversationId` 取回，`tracks` 只要 vocals、drums | 成功，只下载这两条，不再拆 | 2.7 秒 | 不变（0） |
| 4 | Member | 拆一首另一个账号做的歌（未列出，看得到） | 成功——能看到就能拆，不限于自己的歌 | 19.4 秒 | 不变（0） |

不花积分验过的：编号不存在时 1 秒内报 `CLIP_NOT_FOUND` 且没有发送（发送前那次只读查歌起的作用）；
`tracks` 重复、不认识的音轨名、`clipId` 和 `conversationId` 同时填或都不填，都在发送前被拒。

**扣不扣积分，是按两套账对出来的**：`GET /billing/credits` 的 `credits_remaining` 是 `tokens_remaining / 12` 向下取整，所以小额变动要看 token。
拆了四次，ultra 的 token 一次没动，`GET /billing/summary` 也没多出一行。personal 那边少掉的 30 个 token，全部来自三次 `GET /__api/stems/clip/<编号>`（每次 10 个 token，连已经拆过的歌也照扣），不是拆分本身。

### 删作品和对话

- **作品可以删**：`POST /__api/clips/delete`，body 是 `{"clip_ids": [...]}`，回 `{"deleted_count", "deleted_ids"}`。2026-12-26 用它把测试拆出来的 16 条音轨删干净了。（`DELETE /clips/<编号>` 返回 405，网页三点菜单上也没有删除项——之前据此以为删不掉，是看漏了这个批量接口。）
- 对话可以删（`DELETE /__api/conversations/<编号>`，body 是 `{}`），但每个账号那条 `kind: main` 的主对话删不掉。
- 服务自己**不删** Flow Music 上的对话和作品。
