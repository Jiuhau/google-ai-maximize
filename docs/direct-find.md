# 直连联网搜索和文件分析

`gemini.search` 和 `gemini.analyze` 在 `transport=gemini-webapi` 账号上走 SDK。每次调用发送一条普通对话消息，消耗订阅的对话额度。发送前的额度、扣费关闭、账号绑定检查和 `requestId` 防重与聊天相同，回复丢失时不重发，对话号未知时账号保持未决。

字段表见[这里](cli-tools.md#geminisearch)。三个操作各自登记验收后才能使用：

```powershell
node src/accounts-cli.js accept personal gemini.search search --record <记录编号>
node src/accounts-cli.js accept personal gemini.analyze analyze --record <记录编号>
node src/accounts-cli.js accept personal gemini.analyze followUp --record <记录编号>
node src/main.js tool gemini.search on
node src/main.js tool gemini.analyze on
```

## 搜索

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
'{"operation":"search","requestId":"search-001","query":"Windows 11 最新正式版版本号"}' | node src/main.js run gemini.search -
```

结果字段与网页版一致：`text`、`model`、`externalConversationId`、`sources`、`citations`，另有 `turnId`。

每次搜索都打开网页版「上传和工具 → 在 Google 上搜索」对应的开关（请求里的工具编号 13）。直连账号搜索的 `model` 只能是 `Auto`，对应网页默认的「自动」模式（原因见[选模型](direct-sdk.md#选模型)）。问题前仍加一句联网搜索的要求，只作补充。

以前只靠这句话，`Auto` 又不带模型标识，Google 会按轻量的「日常帮助」模式处理，由模型自己决定搜不搜。2026-12-23 有一次它没有搜索，直接回「我是一个文本 AI，这超出了我的能力范围。」同一账号的网页版问同一个问题，打开开关后 8 秒带来源答完。

来源只取 Google 在回复里给出的结构化数据，正文里的 Markdown 链接不算。SDK 2.1.1 不解析 Gemini Apps 实际使用的位置，服务自己读取原始回复（2026-12-22 观察到的结构）：

- 正文引用：答案里的一段话对应一组网页，进 `sources` 和 `citations`。
- 没有正文引用时，取搜索步骤浏览过的网页进 `sources`，`citations` 为空。这些链接不能对应到答案里的具体说法。

有浏览过的网页、但无法对应到正文时仍返回回答，并标记 `groundingUnavailable: true`。`language`、`domains`、日期范围和 `maxSources` 都写进消息里要求，Google 不保证遵守，结果另按下面处理；`sourceRefs` 不支持。

- `sources` 只保留能确认满足条件的链接：给了 `domains` 只留这些网站（含子域名）；`maxSources` 限制列出的链接总数，有引用的优先。
- 不满足或无法核对的链接放在 `unverifiedSources`。直连来源没有发布日期，带 `dateFrom` / `dateTo` 时链接全部在这里。
- 有链接因条件被移出时标记 `groundingUnavailable: true`。

没有搜到东西的回复不算成功，任务失败，错误里附 Gemini 原话的前 200 字：

- `SEARCH_UNANSWERED`：回复里一个网页都没有；或者没有引用，并且 Gemini 自己说搜索工具不可用、次数用尽。额度可能已经用掉，账号不受影响，服务不会自动重发。
- `TOOL_LIMIT`：一个网页都没有，并且 Gemini 明说已到使用上限。该账号的搜索避开 24 小时，新请求改用其他账号。

单次回复能调用搜索的次数有限，和当日上限是两回事。2026-12-22 一次限定网站的搜索回答「工具调用次数已用尽」，但带回了浏览过的网页，同一账号 7 分钟后搜索正常。所以有网页时不按当日上限处理，限定网站、日期或来源数量时也会在消息里要求搜一两次就作答。

## 等待与中断

联网搜索期间 Google 可能长时间不发数据（实测静默 34 秒）。SDK 默认 90 秒无数据就断开，搜索和分析放宽到 180 秒，整次生成最多 240 秒。仍被掐断时返回 `REPLY_LOST`，不重发；对话号未知时账号保持未决，由后台[自动核对](accounts.md#未决提交)。Google 明确回复额度用尽时返回 `QUOTA_EXHAUSTED`，不留未决。

## 文件分析

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
'{"operation":"analyze","requestId":"analyze-001","prompt":"图里写的数字是多少","inputRefs":["C:\\work\\shot.png"]}' | node src/main.js run gemini.analyze -
```

- `inputRefs` 只收一个本机文件：绝对路径，或 `assets-cli.js import` 得到的素材引用。
- 可传 `model` 指定账号目录里的模型，见[选模型](direct-sdk.md#选模型)。
- 只支持 UTF-8 TXT（≤64 KiB）、PDF 和 PNG（≤4 MiB），按扩展名和文件内容两头核对。拒绝相对路径、网址、`..`、数据流、符号链接、目录联接、硬链接和服务数据目录内的文件。
- [敏感文件](#敏感文件)一律拒绝。
- 能调用本工具的客户端可以让服务读取并上传当前用户的任意合规 TXT、PDF、PNG。网页版账号仍只认素材引用。
- 路径只留在本机。发给 Google 的是文件名和内容。
- 结果字段与网页版一致：`conversationId`、`externalConversationId`、`turnId`、`parentTurnId`、`text`、`model`、`data.answer`、`evidence`、`processedInputs`。TXT 引用逐行回核原文，PDF 页号和 PNG 矩形由模型报告。模型没按要求给出定位或定位对不上时，仍返回回答，`evidence` 为空并标记 `evidenceUnavailable: true`。
- `followUp` 传 `conversationId`、`expectedTurnId`、`prompt` 和同一个文件的 `inputRefs`。文件内容变了会拒绝。
- `language` 会作为回答语言写进消息，引用仍保留文件原文。
- `outputFormat=table` 时要求 `answer` 写成 Markdown 表格。
- 不支持多文件和 `sourceRefs`。

## 敏感文件

本机路径和 `assets-cli.js import` 都先过这一关，拒绝时说明原因（`src/gemini/sensitive.js`）：

- 目录：`.ssh`、`.aws`、`.gnupg`、`.azure`、`.kube`、`.docker`、`.config\gcloud`、`.config\gh`、`gcloud` 和 GitHub CLI 的配置目录、Windows 凭据目录、浏览器用户目录（`User Data`、Firefox、Opera）、专用浏览器目录和本服务数据目录。
- 文件名：`.env*`、`*.env`、`.netrc`、`.npmrc`、`.pypirc`、`.git-credentials`、`id_rsa*` 等私钥、`*.pem`、`*.key`、`*.pfx` 等密钥库、cookie 文件、`credentials*`、`client_secret*.json`、`auth.json`、`secrets`、`tokens`、`passwords`、`api_keys` 一类配置。
- 内容：PEM 私钥、Netscape cookie 文件、服务账号密钥、AWS 密钥、OAuth 刷新令牌。压缩格式（Office、音视频等）看不到里面。

宁可多拒。确实要分析时，另存一份不含机密的副本。

## 放宽附件（开关还没打开）

多文件和更多类型的代码已经写好，但没有通过真实上传，所以不公布也不接收。开关在 `src/gemini/attachment-types.js`：某个类型真实上传成功一次后把扩展名填进 `types`，多文件的消息成功一次后把 `maxFiles` 调高（上限 10）。

- 候选类型：JPG、WebP、GIF、DOCX、XLSX、PPTX、Markdown、CSV、TSV、JSON、常见代码和配置文本、MP3、WAV、M4A、MP4、MOV。
- 上限：最多 10 个（网页的上限），单个 20 MiB、文本类 1 MiB、合计 40 MiB。网页本身单个 100 MB、视频 2 GB，这里按保守值。
- 新路径的文件经暂存目录交给工作进程，按名字、大小、摘要复核；证据逐文件回核，`processedInputs` 列出每个文件的 `filename` 和 `evidenceStatus`。
- Office 文件带 `.bin` 部件（常见的打印机设置）或嵌入对象时仍拒绝，沿用素材导入的原有核对。
- 2026-12-25 实测一次：`gemini-carbon` 一条消息带 jpg、webp、gif、docx、xlsx、pptx、md、csv、mp3、mp4 十个文件，Google 收下后 3 分钟没有任何输出，流被 180 秒静默上限掐断，之后回读对话里一直没有这一轮。分不清是模型、某个类型还是数量的原因；推断是静默上限不够，新附件路径的静默上限已放到和总时限一样（420 秒），还没有实测过。

## 上传

SDK 的上传地址是 `content-push.googleapis.com/upload`。会话白名单只在带文件的那次请求里放行一次，禁止重定向。上传前核对绑定和额度，上传后重新读取额度再发生成请求。上传失败返回 `UPLOAD_FAILED`，此时没有提交任何生成请求，可以用原 `requestId` 重试。本机加密状态只新增分析会话的文件摘要。

离线测试为 `direct/test_ask.py`、`direct/test_model_files.py`、`test/direct-find.test.js` 和 `test/direct-model-files.test.js`。

## 真实验收

2026-12-22 用 Pro 订阅实测，额外扣费关闭。同一账号当时有别的任务在用，额度变化不能全算在这里。

| 操作 | 结果 | 额度（5 小时；每周） |
| --- | --- | --- |
| `search` 问 Windows 11 最新版本号 | 56 秒，回答 26H2 / 26300.10253，4 个来源、5 段引用 | 90% → 89%；96.84% → 96.81% |
| `analyze` 问 PNG 里写的数字 | 27 秒，回答 42。模型没给出定位，标记 `evidenceUnavailable` | 89% → 89%；96.81% → 96.79% |

首次搜索在静默约 90 秒时被 SDK 看门狗掐断，这是放宽到 180 秒的原因。分析回复里混有模型自带代码工具的过程和报错，服务会去掉这些代码块再取结果。真实的 `followUp`、`[cite: N]` 形式的引用和只有浏览列表的回复未实测。
