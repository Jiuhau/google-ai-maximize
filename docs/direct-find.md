# 直连联网搜索和文件分析

`gemini.search` 和 `gemini.analyze` 在 `transport=gemini-webapi` 账号上走 SDK。每次调用发送一条普通对话消息，消耗订阅的对话额度。发送前的额度、扣费关闭、账号绑定检查和 `requestId` 防重与聊天相同，回复丢失时账号保持未决，不重发。

三个操作各自登记验收后才能使用：

```powershell
node src/accounts-cli.js accept personal gemini.search search --record <记录编号>
node src/accounts-cli.js accept personal gemini.analyze analyze --record <记录编号>
node src/accounts-cli.js accept personal gemini.analyze followUp --record <记录编号>
node src/main.js tool gemini.search on
node src/main.js tool gemini.analyze on
```

## 搜索

```powershell
'{"operation":"search","requestId":"search-001","query":"Windows 11 最新正式版版本号"}' | node src/main.js run gemini.search -
```

结果字段与网页版一致：`text`、`model`、`externalConversationId`、`sources`、`citations`，另有 `turnId`。SDK 没有搜索开关，服务在问题前加一句联网搜索的要求。`sources` 只取 Google 在回复里给出的结构化来源，正文里的普通链接不算。来源缺失或无法对应到正文时仍返回回答，并标记 `groundingUnavailable: true`。`domains`、日期、`maxSources`、`language`、`sourceRefs` 与网页版一样不支持，直接拒绝。

## 文件分析

```powershell
'{"operation":"analyze","requestId":"analyze-001","prompt":"图里写的数字是多少","inputRefs":["C:\\work\\shot.png"]}' | node src/main.js run gemini.analyze -
```

- `inputRefs` 只收一个本机文件：绝对路径，或 `assets-cli.js import` 得到的素材引用。
- 只支持 UTF-8 TXT（≤64 KiB）、PDF 和 PNG（≤4 MiB），按扩展名和文件内容两头核对。拒绝相对路径、网址、`..`、数据流、符号链接、目录联接、硬链接和服务数据目录内的文件。
- 能调用本工具的客户端可以让服务读取并上传当前用户的任意合规 TXT、PDF、PNG。网页版账号仍只认素材引用。
- 路径只留在本机。发给 Google 的是文件名和内容。
- 结果字段与网页版一致：`conversationId`、`externalConversationId`、`turnId`、`parentTurnId`、`text`、`model`、`data.answer`、`evidence`、`processedInputs`。TXT 引用逐行回核原文，PDF 页号和 PNG 矩形由模型报告。模型没按要求给出定位或定位对不上时，仍返回回答，`evidence` 为空并标记 `evidenceUnavailable: true`。
- `followUp` 传 `conversationId`、`expectedTurnId`、`prompt` 和同一个文件的 `inputRefs`。文件内容变了会拒绝。
- 不支持 `outputFormat=table`、多文件、`language` 和 `sourceRefs`。

## 上传

SDK 的上传地址是 `content-push.googleapis.com/upload`。会话白名单只在带文件的那次请求里放行一次，禁止重定向。上传前核对绑定和额度，上传后重新读取额度再发生成请求。上传失败返回 `UPLOAD_FAILED`，此时没有提交任何生成请求，可以用原 `requestId` 重试。本机加密状态只新增分析会话的文件摘要。

离线测试为 `direct/test_ask.py` 和 `test/direct-find.test.js`。

## 真实验收

2026-12-22 用 Pro 订阅试了一次搜索：请求已发出，约 100 秒内没有收到任何回复内容，任务以远端状态未知结束，账号进入未决，没有重发。前后额度读数相同（5 小时 98%，每周 97.24%），这不能证明 Google 没有处理。失败原因未查明。文件分析因账号未决没有实测。两项目前只有离线验证。
