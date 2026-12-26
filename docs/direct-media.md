# 直连媒体层与图片、画布、幻灯片

`gemini.image`、`gemini.canvas`、`gemini.slides` 在 `transport=gemini-webapi` 账号上走 SDK。产出文件的工具共用这一层公共代码，另有[音乐与视频](direct-av.md)和[学习工具](direct-learning.md)。

## 操作

| 工具 | 直连操作 | 交付物 |
| --- | --- | --- |
| `gemini.image` | `generate`、`edit`、`blend`、`get` | 图片文件（原图，取不到时用 2048 像素预览），附实际宽高 |
| `gemini.canvas` | `create`、`get` | 画布源码或文档（`.html`、`.md`、`.js` 等），结果 `content` 同时给出正文 |
| `gemini.slides` | `create`、`get` | 画布里的演示文稿源码（`.html`、`.md` 或 `.json`）和页标题列表 |

图片的 `generate`、`edit`、`blend` 都可以选比例和分辨率，对应网页「制作图片」的两个菜单。不填时发出的请求和没有这两个参数时完全一样。

| 参数 | 取值 | 不填时 |
| --- | --- | --- |
| `aspectRatio` | `1:1`、`9:16`、`3:4`、`4:3`、`16:9` | Gemini 自己定 |
| `size` | `1K`、`2K` | Gemini 自己定，按原图下载 |

Google 的原图下载接口会把 1K 图放大一倍（2026-12-25 实测，3:4 的 864×1152 下载后是 1728×2304），所以选 `1K` 时直接取 Google 保存的那张，不走原图接口；`get` 重新下载时也一样。

不支持、发送前直接拒绝的参数：图片的 `maskRef`、大于 1 的 `count`、上表以外的比例和分辨率；画布和幻灯片的 `inputRefs`、`sourceRefs`。画布和幻灯片的 `language` 写进消息里要求。

公布给 AI 的参数表跟着账号走：某个操作只有直连账号能做时，直连不收的参数不列出（`model` 只剩 `Auto`，对话和文件分析例外，见[选模型](direct-sdk.md#选模型)；数量类参数带上限）；同时有别的账号能做时照常列出，并在说明里写明直连不支持哪些。`sourceRefs` 网关对所有账号都拒绝，一律不列。定义在 `src/gemini/contracts.js` 的 `directParams`，新增参数要在那里表态，`test/direct-params.test.js` 会核对公布的参数都能走到工作进程。

未注册的操作：`canvas.update`、`canvas.versions`、`slides.update`、`slides.versions`、`slides.export`。Google 没有公开的 PPTX 或 PDF 导出请求，幻灯片交付画布源码。`slideCount` 写进提示词，实际页数不同时按实际页数交付。Gemini 用了网络图片时会自己多加一页 “Image Sources”（2026-12-22 实测，要 2 页给 3 页）。页数是调用方明确要的，所以指定 `slideCount` 时提示词同时要求不另加来源、参考资料或致谢页，来源写在对应页面里；这句没有做过真实生成验证。

`edit`、`blend` 使用已导入的素材引用（见[素材导入](media.md)），只做过离线测试。

账号要分别 `accept` 每个操作才会开放，例如：

```powershell
node src/accounts-cli.js accept personal gemini.image generate --record <记录编号>
```

`get` 只读回读本绑定自己创建的会话，额度用完时仍可用。图片和学习内容的 `get` 随生成操作一起开放，不用单独 `accept`。生成成功的结果带各自的编号（`imageId`、`canvasId`、`presentationId`、`learningId`、`musicId`、`videoId`），`get` 用它，不用任务号或文件的 `artifactId`。

字段和命令示例见字段表：[图片](cli-tools.md#geminiimage)、[画布](cli-tools.md#geminicanvas)、[幻灯片](cli-tools.md#geminislides)。

## 一次调用的流程

1. Node 探测额度和扣费状态，不合格不发送。
2. Node 建临时目录 `GAM_HOME\direct\staging\<随机名>`，要上传的素材写进去。
3. worker 持账号锁，再查一次额度，只发一次生成请求。发出前落盘未决标记。
4. 回复到手后先结清未决标记，再取文件写进临时目录。一行 JSON 只回传文件名、大小和摘要。
5. Node 核对后交给任务产物目录，删除临时目录。

回复中途断开时，worker 返回 `pending` 和会话编号，Node 间隔一段时间用只读回读确认，最多 6 次，不重发。仍不明确时任务失败、`remoteState=unknown`；对话号未知时账号保持未决，由后台[自动核对](accounts.md#未决提交)。回复完整但没有文件（例如拒绝生成）时，免费再读一次，仍没有则任务失败、`remoteState=completed`，账号不阻塞。

画布和幻灯片交付前检查是否完整：回复或画布带未完成标记、HTML 没有 `</html>`、片段断在标签或脚本里、JSON 解析不了、代码围栏没闭合，都算不完整。这时同样免费再读一次，仍不完整就以 `INCOMPLETE_DELIVERABLE` 失败（`remoteState=completed`），额度已经用掉，不自动重发。Python 等其他代码和文档只能靠标记和围栏判断。

## 生成成功、取件失败

生成已经完成，只是下载、解析或保存文件出错时（图片、画布、幻灯片、学习内容），先免费回读两次。仍拿不到则任务失败、`remoteState=completed`，错误说明额度已用掉、不要重发，并给出 ID（`imageId`、`canvasId`、`presentationId`、`learningId`，任务的 `progress` 里也有）。用这个 ID 执行 `get` 重新取件。取到之前清理命令不会删这个对话。音乐和视频照旧以 `interrupted` 结束，用 `musicId`、`videoId` 回读。

请求发出之后的任何意外错误都按 `remoteState=unknown` 处理，不会报成没提交。

## 没有成品时的说明

回复结束了却没有成品，任务以 `remoteState=completed` 失败，按 Gemini 的原话报 `REFUSED`、`TOOL_LIMIT`、`CAPACITY_BUSY`、`NO_DELIVERABLE` 或 `INCOMPLETE_DELIVERABLE`，含义见[错误码](runtime.md#失败错误码)。是不是失败只看结构（有没有成品、回复结束标记），原话只用来选错误码。`get` 回读同样带原话和错误码，但不记上限。定时任务没建出来时是通用提示。分类在 `src/gemini/direct/limits.js`。

## 接入新工具

每个工具两个文件加两行登记。

| 位置 | 内容 |
| --- | --- |
| `direct/features/<名>.py` | `NAME`、`OPERATIONS`（发送类）、`READS`（免费只读）、`TIMEOUT`、`default_model`、`meta`、`rewrite`、`prompt`、`collect` |
| `direct/features/__init__.py` | `ACTIONS` 加一行，键是 worker 的 `action` |
| `src/gemini/direct/<名>.js` | `name`、`action`、`operations`、`reads`、`refs`（可选）、`fields`、`result` |
| `src/gemini/direct/registry.js` | 列表里加一项 |

账号放行、能力探测、网关和只读豁免都从这两份登记表推出，不需要再改 `worker.py`、`direct.js`、`accounts.js`。`src/gemini/direct/` 下的功能模块不能引用访问层（会形成循环依赖）。结果字段仍要通过 `src/gemini/access/native.js` 现有的校验。

### 公共接口（`direct/media.py`）

| 接口 | 用途 |
| --- | --- |
| `web_tool(mode, edit)` | 返回请求改写钩子：扩到 99 位的网页版布局，设 `inner[49]=mode`（画布 2、视频 11、搜索 13、图片 14、音乐 21），模型头加工具能力位。`edit(inner, headers)` 写功能专有字段 |
| `rewrite_generate(edit)` | 只改请求、不套网页版布局 |
| `downloading(client)` | 在会话守卫上临时放行受信任域名的下载，离开即撤销 |
| `download(client, url, limit)` | 逐跳跟随跳转取文件字节，只接受 `google.com`、`googleusercontent.com` 的 HTTPS 地址；HTTP 206 抛 `StillRendering` |
| `write_file(stage, name, data, limit)` | 写成品，返回 `{name, sizeBytes, sha256}`，默认单个最多 20 MiB |
| `auto_model(models)` | `Auto` 选用的模型：网页默认的「自动」模式（标识 `8c46e95b1a07cecc`），账号没有时退回非 lite 的 flash 模型 |

`collect(ctx, turn, meta)` 从原生回复里取成品：`turn.frames` 是同一候选的全部数据帧（部分内容只出现在某几帧），回读时只有历史里的一份。返回 `{"files": [...], ...}`，没有成品返回 `None`。`meta(data)` 的返回值存进加密状态，回读时原样传回。`rewrite(data)` 返回钩子或 `None`。

可选项：`accepts(data)` 在发送前校验本功能的字段；`chat_options(data)` 传给 `start_chat`；`DEFERRED = True` 表示回复之后才出片，发送只登记会话并返回 `submitted`，`collect` 返回带 `state` 的进度（Node 模块同时声明 `deferred: '<对外 ID 字段>'`）。

上传不由功能模块开放：`send_once(files=…)` 按文件数放行上传地址，每次上传前后复核额度。

`sdk_bridge.py` 提供的底层：`BoundSession.rewrite` / `permit` 两个钩子、`DirectClient.frames` 原始帧捕获、`send_once(files=…, timeout=…, definite_refusal=True)`、`read_rows(client, cid)`。

Node 侧 `result({input, reply, files, write, invalid})`：`files` 是已核对过的 `{name, bytes}`，`write(name, bytes, mimeType)` 返回产物条目。`fields(input)` 返回传给 worker 的附加字段，无法保证的参数返回 `null`。

## 请求格式来源

画布工具模式和画布内容位置取自 [ntthanh2603/gemini-web-to-api](https://github.com/ntthanh2603/gemini-web-to-api) `@766a3e5` 的 `gemini_canvas.go`。`Auto` 固定用网页的「自动」模式，工具模式需要请求带模式标识。Google 改版后这部分可能失效，表现为任务失败且没有文件。

演示文稿在公开项目里没有记录，以下是 2026-12-22 实测所得：画布条目类型为 15，第 4 位正文为空，第 19 位是两份 HTML（第一份不带脚本，第二份带查看器脚本），每页是 `class="slide-container"` 的块。取第一份交付。

同一条回复里可能有几份画布：Gemini 写到一半放弃，再另起一份重写（2026-12-22 实测，`candidate[30]` 按先后排列，废稿第 34 位为 False，完成的为 True）。取最新的完整一份；最新的被截断时，只退回同一语言的较早完整版。`kind=app` 优先取网页。

## 真实验证

2026-12-22 用 Pro 订阅各生成一次，额外扣费保持关闭。额度是账号整体读数，同时段还有其他任务在用。

| 工具 | 结果 | 5 小时 | 每周 |
| --- | --- | --- | --- |
| `image.generate` | 108 秒，1728×2304 JPEG（原图），能正常打开 | 94% → 93% | 97.05% → 97.01% |
| `canvas.create` | 50 秒，单文件 HTML 计数器 9.9 KB | 93% → 93% | 97.01% → 96.99% |
| `canvas.get` | 回读内容与生成时一致 | 不变 | 不变 |
| `slides.create` | 71 秒生成成功，当时的解析没认出类型 15，任务以无成品结束 | 91% → 90% | 96.89% → 96.84% |
| `slides.get` | 修正解析后只读回读同一会话，得到 3 页 `slides.html` | 不计生成 | 不计生成 |

2026-12-25 比例和分辨率：`3:4` 加 `1K` 约 35 秒出图，交付 864×1152；`16:9` 加 `2K` 用同样的比例和分辨率字段出过 2720×1530，和网页同参数的成品尺寸一致。`edit`、`blend` 带这两个参数只核对过网页请求，没有真实生成过。

修正解析后没有重新生成，所以 `slides.create` 到任务成功的整条链路只有离线测试。

2026-12-26 在一个 Pro 账号上真跑了一次 `edit` 和一次 `blend`，素材上传一并走通（见[功能覆盖表](coverage.md)）：`edit` 32 秒，背景按要求改色；`blend` 44 秒，两张素材都用上了。两条要点：

- 改本服务自己生成过的图必须带 `expectedVersionId`（取上一次结果里那个 `artifacts[].versionId`），不带会被判成版本冲突，发送前就拒绝。
- 成品落在数据目录的 `artifacts` 下，素材导入不读数据目录里的文件。要拿上一次的成品接着改，用 `node src\assets-cli.js import-task <账号> <任务号> <文件名>` 直接导入，不用先复制出去（2026-12-26 在正式服务上验过）。

## 限制

三项与聊天共用账号的未决标记。生成结果长时间无法确认、对话号未知时账号保持未决，由后台[自动核对](accounts.md#未决提交)。

离线测试为 `direct/test_media.py`（实装 SDK 加模拟的 Google）和 `test/direct-media.test.js`（网关、任务、回读和中断）。

比例、分辨率、视频和音乐时长的编码是 2026-12-25 从网页请求里逐个读到的，表在 `direct/features/` 的 `image.py`、`video.py`、`music.py`，取值清单在 `src/gemini/media-options.js`。都放在 `inner[0][9][6]`：视频第 0 位 `[空, 空, 时长码, 比例码]`，图片第 1 位 `[空, "3:4", 空, 空, "1K"]`，音乐第 2 位 `[时长码, 人声码]`；`inner[55]` 同时带每个选项的标签号。改图和融合时网页的选项位置和生成时一样。

图片的工具编号 14 和消息里的图片选项（`inner[0][9]`）是 2026-12-23 从网页版「上传和工具 → 制作图片」的请求和对话存档里读到的。在这之前作图只是一条普通消息，不带工具编号和模式标识，Google 按「日常帮助」模式处理，由模型自己决定画不画。同一个 Ultra 账号、同一句画面描述，网页 16 秒内出图，服务收到「我只会生成文本，你提出的问题超出了我的程序逻辑范畴。」。

核对某次请求带了什么：只读对话存档，请求侧的工具编号在轮次的 `[2][6]`，模式标识在 `[2][4]`。
