# 直连音乐与视频

`gemini.music` 和 `gemini.video` 在 `transport=gemini-webapi` 账号上走 SDK。一次生成只发一条消息，之后只读等待成片，消耗订阅额度。

## 操作

| 工具 | `operation` | 字段 |
| --- | --- | --- |
| `gemini.music` | `song`（带人声）、`instrumental`（纯音乐） | `requestId`、`prompt`，可选 `length`、`genre`、`model`，`song` 还有 `language` |
| `gemini.music` | `get` | `musicId` |
| `gemini.video` | `generate` | `requestId`、`prompt`，可选 `aspectRatio`（`16:9` 默认、`9:16`）、`durationSeconds`、`imageRefs`、`model` |
| `gemini.video` | `get` | `videoId` |

全部字段和示例见[字段表](cli-tools.md#geminimusic)。`prompt` 不超过 8000 字节。`model` 为 `Auto` 时用网页默认的「自动」模式，账号没有这个模式才取第一个非 lite 的 flash 模型，再没有就取列表第一个。

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
'{"operation":"instrumental","requestId":"music-001","prompt":"生成一段很短的轻松钢琴曲"}' | node src/main.js run gemini.music -
'{"operation":"generate","requestId":"video-001","prompt":"海浪拍打礁石"}' | node src/main.js run gemini.video -
node src/main.js get <任务编号>
```

结果含 `mediaState`、`musicId` 或 `videoId`、`externalConversationId`，完成后附文件（音乐 MP3，视频 MP4）。

以下不支持，不注册或直接拒绝：`video.edit`、`video.gif`，以及视频的 `resolution`、`withAudio`，音乐的 `durationSeconds`、`lyrics`。`music` 的 `genre` 和歌曲的 `language` 会写进消息里要求，不保证；歌词等要求写进 `prompt`。

## 时长和参考图

三项都对应 Gemini 网页自己的菜单或附件，不填时发出的请求和没有这些参数时完全一样。

| 参数 | 取值 | 不填时 |
| --- | --- | --- |
| 视频 `durationSeconds` | `10`、`15`（秒），`15` 只用 Ultra 账号 | 10 秒 |
| 视频 `imageRefs` | 1–10 张图片素材的 ref，合计不超过 40 MiB | 不带参考图 |
| 音乐 `length` | `short`（短版）、`standard`（标准） | Gemini 自己定 |

- 只有 Ultra 账号的网页有视频时长菜单。Pro 账号带 15 秒的编码发过一次，Google 不理会，照出 10 秒，额度照扣（2026-12-25）。所以要 15 秒时只派给 Ultra 账号，没有能用的就报 `UNSUPPORTED_SETTING`，不发送。是不是 Ultra 看账号模型目录里有没有 `gemini-carbon`（按现有两个账号推断）。
- 音乐没有按秒数选的开关，网页只有「短版 / 标准」两档，所以用 `length`，不用 `durationSeconds`。要具体秒数只能写进 `prompt`，不保证。
- 参考图和改图一样先用 `node src/assets-cli.js import <账号> <文件>` 导入（PNG、JPEG、WebP、GIF，单张不超过 20 MiB），密钥、cookie 等敏感文件在导入时就会被拒。素材跟着导入的账号走，别的账号用不了。
- 参考图最多 10 张是网页的附件上限：一次选 11 张只留下 10 张（2026-12-25）。
- 成片长度和要求的不同时照样交付，以结果里的 `durationMs` 为准。

## 启用

每个操作单独登记验收，`get` 也要登记：

```powershell
node src/accounts-cli.js accept alpha gemini.music instrumental --record <记录编号>
node src/accounts-cli.js accept alpha gemini.music get --record <记录编号>
node src/accounts-cli.js accept alpha gemini.video generate --record <记录编号>
node src/accounts-cli.js accept alpha gemini.video get --record <记录编号>
```

工具开关与聊天相同：`node src/main.js tool gemini.music on`、`node src/main.js tool gemini.video on`。

生成前要求 5 小时与每周额度有余量、额外扣费明确关闭。`get` 不要求额度。

## 等待与中断

- Google 给出会话号后账号就放开，回复流继续收到自然结束（最长 240 秒，超时按会话号回读）。不要提前断开：曾在拿到会话号 10 秒后断开，2026-12-23 实测 Pro 账号的纯音乐因此没有成片，网页上连这个对话都没有。
- 之后只读查询，起初每 5 秒一次，随已等时间逐渐拉长到 15 秒，查询之间不占账号。渲染结束前 Google 查不到这一轮，状态为 `unknown` 或 `generating`，不算读取失败。任务 `progress` 中给出 ID、状态和已等时间。
- 出片即成功结束。Google 明确拒绝、限额或回复生成失败时，生成和 `get` 都以任务失败结束（`remoteState=completed`），错误里带 Gemini 的回复，`progress` 里有 `mediaState=failed` 和 ID。额度可能已用掉，账号上不留未决标记，服务不自动重发；要再试请换 `requestId`。
- 失败看回复自带的结束标记：生成中为 1，结束为 2（2026-12-22 实测）。已结束却没有成片就是失败，不管 Gemini 怎么措辞。等待期间要连续两次读到失败才算数，防止成片晚一步挂上；`get` 只读一次。有成片时始终以成片为准。标记为 1 时一律算生成中；只有标记缺失才看文字（`direct/features/av.py` 的 `DECLINED` 和 `FAILED`）。
- 「系统已达到容量上限」「需求激增」是 Google 整体容量不足，不是账号当日上限，不触发 24 小时避让。
- 最多等 10 分钟。超时、登录失效、连续 10 次读取失败或 3 次下载失败时，任务以 `interrupted`、`remoteState=unknown` 结束，表示结果未定，不算成功也不算失败：`error` 写明原因和 Gemini 的原话，`progress` 里有 ID，用它执行 `get` 取回，不要重发。原请求号重试只会返回这个任务，账号可以继续接新任务。账号被其他任务占用不计入失败次数。服务随后按这个 ID 在后台继续只读回读（`recovery.state: fetching`，`get <任务号> --wait` 会接着等），取到成片后任务改为 `succeeded`，Google 明确没做成改为 `failed`；从结束等待起再过 2 小时仍没有就停止（`gaveUp`），见[未决提交](accounts.md#未决提交)。
- 服务重启后任务显示 `interrupted`，启动后服务自动按 `progress` 里的 ID 在后台只读取回（原等待上限再加 2 小时内），取到后任务自动更新。超过期限的用该 ID 执行 `get`，不要换请求号重发。手动取消（`cancel`）的任务不在此列：服务不再取回，任务状态不变。
- 回复流中途中断时，沿用流里已给出的会话 ID 继续读取。连会话 ID 都没有时保持未决，阻止该账号的新提交，不重发。

## 边界

- `get` 只接受本绑定自己发起的会话。
- 成片下载只允许 `*.google.com` 和 `*.googleusercontent.com` 的 HTTPS 地址，单个文件不超过 64MB。
- 工具请求格式沿用网页端（参考 ntthanh2603/gemini-web-to-api@766a3e5），Google 改版后可能失效。

## 真实验收

2026-12-22，Pro 订阅，各生成一次：

- 纯音乐：124 秒完成（其中多次因账号被其他任务占用而等待），MP3，61.44 秒，44.1kHz 立体声，约 1.5MB。
- 视频 16:9：57 秒完成，MP4（H.264 + AAC），1280×720，10 秒，约 8.8MB。回复流在发送后几秒就中断，靠流里的会话 ID 读回。

2026-12-25 的时长和参考图：

| 参数 | 真实验证 |
| --- | --- |
| 视频 `durationSeconds: 15` | Ultra 账号用同样的时长码生成过一次，成片 15.000 秒、1280×720。按账号限制的代码写好后又带 1 张参考图发过一次，约 15 分钟后 Google 回复容量已满，没有成片 |
| 视频 `imageRefs` | Pro 账号附 1 张图，57 秒出片，画面就是参考图里的主体和场景；多张没有试过 |
| 音乐 `length: standard` | Pro 账号，74 秒完成，成片 178.4 秒 |
| 音乐 `length: short` | Pro 账号，同一句提示词，64 秒完成，成片 65.5 秒。Ultra 账号发过一次，10 分钟没有成片，当时那个账号的对话也很慢 |

2026-12-22 的两个文件都完整解码通过。`song`、`9:16`、服务重启后回读只有离线测试。

## 实现

两项都是[直连媒体层](direct-media.md)的延后出片功能（`DEFERRED`）：发送只登记会话，之后每次 `get` 只读回读这一个会话。公共部分在 `direct/features/av.py`，MP3、MP4 检查在 `src/gemini/features/media-bytes.js`。

离线测试为 `direct/test_av.py` 和 `test/direct-av.test.js`。
