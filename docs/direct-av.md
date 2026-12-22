# 直连音乐与视频

`gemini.music` 和 `gemini.video` 在 `transport=gemini-webapi` 账号上走 SDK。一次生成只发一条消息，之后只读等待成片，消耗订阅额度。

## 操作

| 工具 | `operation` | 字段 |
| --- | --- | --- |
| `gemini.music` | `song`（带人声）、`instrumental`（纯音乐） | `requestId`、`prompt`，可选 `model` |
| `gemini.music` | `get` | `musicId` |
| `gemini.video` | `generate` | `requestId`、`prompt`，可选 `aspectRatio`（`16:9` 默认、`9:16`）、`model` |
| `gemini.video` | `get` | `videoId` |

`prompt` 不超过 8000 字节。`model` 为 `Auto` 时选列表中第一个非 lite 的 flash 模型，没有则取第一个。

```powershell
'{"operation":"instrumental","requestId":"music-001","prompt":"生成一段很短的轻松钢琴曲"}' | node src/main.js run gemini.music -
'{"operation":"generate","requestId":"video-001","prompt":"海浪拍打礁石"}' | node src/main.js run gemini.video -
node src/main.js get <任务编号>
```

结果含 `mediaState`、`musicId` 或 `videoId`、`externalConversationId`，完成后附文件（音乐 MP3，视频 MP4）。

以下不支持，不注册或直接拒绝：`video.edit`、`video.gif`，以及 `durationSeconds`、`lyrics`、`resolution`、`withAudio`、`imageRefs`。`music` 的 `genre` 和歌曲的 `language` 会写进消息里要求，不保证；时长、歌词等要求写进 `prompt`。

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

- 发送后立即在本机加密状态登记会话，然后每 15 秒只读查一次，查询之间不占账号。任务 `progress` 中给出 ID、状态和已等时间。
- 出片即成功结束。Google 明确拒绝、限额或回复生成失败时，生成和 `get` 都以任务失败结束（`remoteState=completed`），错误里带 Gemini 的回复，`progress` 里有 `mediaState=failed` 和 ID。额度可能已用掉，账号上不留未决标记，服务不自动重发；要再试请换 `requestId`。
- 失败靠回复文字识别（`direct/features/av.py` 的 `DECLINED` 和 `FAILED`），有成片时以成片为准。只抓到过「这次音乐生成没有成功完成，请稍后再试一次。」这一句失败原文，其他中英文说法是推定的；「如果生成失败」「尚未完成」这类句子仍算生成中。
- 最多等 10 分钟；超时、登录失效、连续 10 次读取失败或 3 次下载失败时返回当前状态和 `notice`，之后用 `get` 取回。账号被其他任务占用不计入失败次数。
- 服务重启后任务显示 `interrupted`。用 `progress` 里的 ID 执行 `get`，不要换请求号重发。
- 回复流中途中断时，沿用流里已给出的会话 ID 继续读取。连会话 ID 都没有时保持未决，阻止该账号的新提交，不重发。

## 边界

- `get` 只接受本绑定自己发起的会话。
- 成片下载只允许 `*.google.com` 和 `*.googleusercontent.com` 的 HTTPS 地址，单个文件不超过 64MB。
- 工具请求格式沿用网页端（参考 ntthanh2603/gemini-web-to-api@766a3e5），Google 改版后可能失效。

## 真实验收

2026-12-22，Pro 订阅，各生成一次：

- 纯音乐：124 秒完成（其中多次因账号被其他任务占用而等待），MP3，61.44 秒，44.1kHz 立体声，约 1.5MB。
- 视频 16:9：57 秒完成，MP4（H.264 + AAC），1280×720，10 秒，约 8.8MB。回复流在发送后几秒就中断，靠流里的会话 ID 读回。

两个文件都完整解码通过。`song`、`9:16`、服务重启后回读只有离线测试。

## 实现

两项都是[直连媒体层](direct-media.md)的延后出片功能（`DEFERRED`）：发送只登记会话，之后每次 `get` 只读回读这一个会话。公共部分在 `direct/features/av.py`，MP3、MP4 检查在 `src/gemini/features/media-bytes.js`。

离线测试为 `direct/test_av.py` 和 `test/direct-av.test.js`。
