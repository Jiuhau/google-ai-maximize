# AI Studio 网页额度池

用订阅在 [AI Studio](https://aistudio.google.com) 网页的每日额度干活。这份额度和 Gemini Apps 的 5 小时、每周额度分开算，官方只允许在网页里用，没有对外接口，所以服务在账号的专用浏览器里打开网页，替你填内容、点运行、取结果。

| 工具 | 做什么 |
| --- | --- |
| `aistudio.generate` | 生成文字，可选模型和思考档位；可以附本机文件，可以要求按 JSON schema 回答 |
| `aistudio.speech` | 把文字读成 WAV 音频，单人或两人对话 |
| `aistudio.music` | 按文字描述生成一首歌或纯音乐，存成 MP3 |
| `aistudio.image` | 按文字生成图片，或附本机图片来改图、融合，可选比例和分辨率 |

- 每次都是新对话，不能接着聊。账号没有开启“保存到 Google Drive”时是临时对话，不留历史；本人开启过的话，对话会存进自己的 Drive。**附上的文件一定会存进 Drive**，这是网页的规则。
- 用程序操作网页不是 Google 支持的用法，账号可能被限制或封停。开通前自行判断。
- Google 那边偶尔会临时拒绝，见[实测记录](#实测记录)。
- 网页改版后可能失效，届时报 `PAGE_CHANGED`，不会乱点。
- 长音视频转写还没有做，见[还没有的](#还没有的)。

## 开通

前提：账号已按 [README](../README.md#登录和开通) 登录、登记并启用，而且本人在专用浏览器里打开过 AI Studio、走完欢迎页。服务不会替你同意条款。

```powershell
uv sync --frozen --project direct --python 3.13   # 旧环境要补装 comtypes
node src/accounts-cli.js aistudio-on personal     # 指定用哪个账号，服务运行时也能执行
node src/main.js tools --available                # 应看到 aistudio.generate、aistudio.speech 和 aistudio.image
```

`aistudio-off` 关闭。临时停用也可以用 `tool <工具名> off` 或 `pool aistudio off`。没有指定账号时工具不出现在可用清单里。

**要附文件，本人得先同意一次上传声明。** 第一次在 AI Studio 上传文件时，网页会弹出“Start creating with media in Google AI Studio”，内容是上传内容的版权责任，以及上传内容可能用于改进 Google 的产品。服务不会替你点。做法：运行 `.\direct-check.cmd --login`，在打开的专用浏览器里新开标签页进 AI Studio，用输入框旁边的上传按钮传一个任意小文件，看过后自己决定点不点同意，再关掉窗口回终端按回车。没同意时带 `files` 的请求报 `CONSENT_REQUIRED`，不发送；其他功能不受影响。

## 生成文字

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
'{"requestId":"studio-001","prompt":"用三句话解释什么是二分查找","thinking":"low"}' | node src/main.js run aistudio.generate - --wait
```

MCP 里的工具名是 `aistudio_generate`。字段见[字段表](cli-tools.md#aistudiogenerate)。

| 模型 | 可选思考档位 |
| --- | --- |
| `gemini-4-hydrogen`（默认）、`gemini-4-neon` | `low`、`medium`、`high`、`extraHigh` |
| `gemini-helium` | `minimal`、`low`、`medium`、`high`、`extraHigh` |
| `gemini-3.8-flash`、`gemini-3.1-pro-preview` | `low`、`medium`、`high` |
| `gemini-3.5-flash-lite`、`gemini-3.1-flash-lite`、`gemini-3-flash-preview` | `minimal`、`low`、`medium`、`high` |

档位是 2026-12-23 在 Pro 账号的页面上看到的。不填 `thinking` 用模型自己的默认档。`webSearch` 不填就是开：页面会记住上次的开关，所以服务每次都重新设一遍。

结果字段：

| 字段 | 含义 |
| --- | --- |
| `text` | 回复全文 |
| `format` | `markdown` 是模型写的 Markdown 原文；`plain` 表示没能切到原文显示，只有文字，格式丢失 |
| `sources` | 联网搜索时页面列出的来源，每项有 `title` 和 `url` |
| `data` | 只在给了 `outputSchema` 时有：解析好的 JSON。回复不是合法 JSON（比如太长被截断）时是 `null`，原文仍在 `text` |
| `generationSeconds` | 从点运行到回复写完的秒数，不含开关浏览器 |

### 附本机文件

`files` 填绝对路径，最多 10 个，一个一个传。单个超过 100 MB、PDF 超过 50 MB、空文件和不存在的文件在提交时就拒绝；这两个数取自官方接口文档，网页自己的上限没有公布，也没有测过。全部传完最多等 5 分钟，传不上去报 `UPLOAD_FAILED`，不发送，但已经传上去的文件会留在 Drive 里。

### 按 JSON schema 回答

`outputSchema` 填 schema 对象，用的是网页的 Structured outputs 开关。网页接受的写法比标准 JSON Schema 少，不接受时报 `UNSUPPORTED_SETTING` 并附网页原话，不发送。2026-12-23 试过的写法：

- 可以：最外层 `"type":"object"`，`properties`、`required`、`items`、`enum`、`nullable`、`description`、`propertyOrdering`、`minLength`、`pattern`、`format`、`minimum`。
- 不行：`additionalProperties`、`$schema`、`$defs` 和 `$ref`、`anyOf`、`const`、类型数组（如 `["string","null"]`），以及最外层是数组。

## 语音合成

```powershell
'{"requestId":"speech-001","text":"你好，欢迎收听今天的节目。","voice":"Kore","style":"friendly"}' | node src/main.js run aistudio.speech - --wait
'{"requestId":"speech-002","speakers":[{"name":"主持人","voice":"Kore"},{"name":"嘉宾","voice":"Puck"}],"turns":[{"speaker":"主持人","text":"今天聊聊二分查找。"},{"speaker":"嘉宾","text":"好啊，开始吧！"}]}' | node src/main.js run aistudio.speech - --wait
```

MCP 里的工具名是 `aistudio_speech`。字段见[字段表](cli-tools.md#aistudiospeech)。

- 单人填 `text`；对话填 `speakers` 和 `turns`，网页只支持两个人。同一个人连着说的几句会合成一段。
- 结果在 `artifacts`，是 24 kHz 单声道 WAV；`durationMs` 是时长（文件头读不出时是 `null`），`voices` 是实际用的声音。
- **一次最多约 11 分钟音频**，按官方的输出上限 16384 token、每秒 25 token 算出，中文约 3000 字。更长的内容自己分几次。时长贴近上限时结果带 `maybeCutOff: true`，表示后面可能没读完。
- 风格只有网页的五种：`whisper` 耳语、`friendly` 亲切、`narration` 旁白、`promote` 推销、`podcast` 播客。网页上手写风格说明那一栏要按真实的回车键才生效，后台操作做不到，所以不支持。想要叹气、停顿这类效果，在文字里插英文标记，如 `<sigh>`。
- 可选声音（2026-12-23，大小写不限）：Achernar、Achird、Algenib、Algieba、Alnilam、Aoede、Arlo、Autonoe、Bodi、Brio、Callirrhoe、Charon、Cleo、Cruz、Daro、Despina、Elio、Enceladus、Enya、Enzo、Erinome、Fenrir、Finn、Fola、Gacrux、Gero、Hali、Iapetus、Jett、Jori、Kira、Knox、Koda、Kore、Laomedeia、Leda、Lora、Ludo、Lumi、Mako、Milo、Neno、Nika、Nyla、Olin、Orus、Puck、Pulcherrima、Rami、Rasalgethi、Riko、Rina、Sadachbia、Sadaltager、Sami、Schedar、Sola、Sulafat、Tari、Tavi、Tova、Umbriel、Varo、Veda、Vindemiatrix、Zali、Zeno、Zephyr、Zubenelgenubi、Zuri。

## 音乐

```powershell
'{"requestId":"music-001","prompt":"温暖的钢琴独奏，C 大调，每分钟 70 拍，纯音乐，不要人声，约 45 秒"}' | node src/main.js run aistudio.music - --wait
'{"requestId":"music-002","model":"lyria-3.5","sections":[{"type":"intro","startSeconds":0,"endSeconds":10,"intensity":3,"description":"木吉他分解和弦，纯音乐"},{"type":"chorus","startSeconds":10,"endSeconds":40,"intensity":6,"description":"加入弦乐和轻鼓"}]}' | node src/main.js run aistudio.music - --wait
```

MCP 里的工具名是 `aistudio_music`。字段见[字段表](cli-tools.md#aistudiomusic)。和 `gemini.music` 是两个工具、两份额度。

- **页面没有时长、歌词、纯音乐这些单独的设置，都写在 `prompt` 里。** 歌词可以分段写，段前标 `[Verse]`、`[Chorus]`。填字段表以外的字段会在提交时拒绝。
- `sections` 是旧模型页面上的 Composer 分段编曲，最多 10 段。服务按页面自己的格式拼成文字填进去，效果和手动用 Composer 一样。Lyria 4 的页面没有这一项，填了报 `UNSUPPORTED_SETTING`，不发送。
- 时长只是要求，不保证。实测 Lyria 4 要 45 秒得到 45.2 秒，Lyria 3.5 的分段写到 40 秒，得到 60.2 秒。以结果里的 `durationMs` 为准（逐帧数出来的，读不出时是 `null`）。
- 成品在 `artifacts`。页面只有一个下载按钮，不能选格式，试过的都是 MP3。有歌名时带 `title`。页面不单独给歌词。
- **音乐不进历史记录。** 账号开启“保存到 Google Drive”后实测，页面没有新弹窗，歌也没有出现在历史记录里，所以下载失败就找不回来。

| 模型 | 页面上的说明 |
| --- | --- |
| `lyria-4`（默认） | 48 kHz 立体声，最长 5 分钟 |
| `lyria-3.5`、`lyria-3-pro-preview` | 上两代完整歌曲模型，可以分段编曲 |
| `lyria-3-clip-preview` | 低延迟的短片段 |

没有做的：Lyria 4 的参考音频和接着改歌、旧模型的参考图片。

## 图片

```powershell
'{"requestId":"studio-image-001","prompt":"一只在窗台上睡觉的橘猫，水彩风","aspectRatio":"16:9","resolution":"1K"}' | node src/main.js run aistudio.image - --wait
'{"requestId":"studio-image-002","prompt":"把背景换成夜晚，其他不变","files":["D:\\图片\\猫.png"]}' | node src/main.js run aistudio.image - --wait
```

MCP 里的工具名是 `aistudio_image`。字段见[字段表](cli-tools.md#aistudioimage)。

| 模型 | 页面上的名字 | 分辨率 | 特有的 |
| --- | --- | --- | --- |
| `gemini-nano-banana-3`（默认） | Nano Banana 3 | `1K`、`2K`、`4K`、`8K`，页面默认 2K | 可选背景 |
| `gemini-nano-banana-2.1` | Nano Banana 2.1 | `1K`、`2K`、`4K`，页面默认 1K | |
| `gemini-3.1-flash-image` | Nano Banana 2 | `512`、`1K`、`2K`、`4K`，页面默认 1K | |
| `gemini-3.1-flash-lite-image` | Nano Banana 2 Lite | 只有 `1K` | 不能联网搜索 |
| `gemini-3-pro-image` | Nano Banana Pro | `1K`、`2K`、`4K`，页面默认 1K | 没有 4:1、1:4、8:1、1:8 这四种比例 |

设置是 2026-12-23 在 Pro 账号的页面上看到的。选了模型没有的设置报 `UNSUPPORTED_SETTING`，不发送，并列出它支持哪些。

- 比例：`1:1`、`9:16`、`16:9`、`3:4`、`4:3`、`3:2`、`2:3`、`5:4`、`4:5`、`21:9`、`4:1`、`1:4`、`8:1`、`1:8`。不填由模型定。
- `background` 只有 Nano Banana 3 有：`auto`（默认）、`opaque` 不透明、`transparent` 透明。
- `webSearch` 不填就是关，和文字生成相反。
- 改图：`files` 附 1–10 张本机图片（PNG、JPEG、WebP），`prompt` 写怎么改。规矩和[附本机文件](#附本机文件)一样，也要先同意上传声明。
- 每次都是新对话。要接着改，把上次的成品放进 `files`。
- 网页没有张数设置，一般一次一张；要几张就分几次。模型自己给了多张时全部取回。有的图没能下载时，结果带 `missingImages`，是缺的张数。
- 成品在 `artifacts`，每项有 `width`、`height` 和 `mimeType`；模型附带说的话在 `text`。实际尺寸由模型定，比例不一定分毫不差：16:9 的 1K 是 1344×756，2K 是 2720×1530，1:1 的 1K 是 1024×1024。普通图是 JPEG，透明背景的是带透明通道的 PNG。
- 模型只回文字、不给图时报 `STUDIO_EMPTY`，附它说的话。

## 额度和扣费

- **查不到剩余额度。** AI Studio 只在用完时提示，所以这个池不要求额度数字，这是和其他工具不同的例外。`tools` 里各账号的余量是 Gemini Apps 的，和这里无关。
- 用完或被限速时任务失败，错误码 `STUDIO_QUOTA_EXHAUSTED`，附页面原话。
- 页面显示“No API key selected”才会发送。选了付费 API 密钥就报 `PAID_KEY`，不发送。

## 失败时

每个请求最多点一次运行，失败后不自动重发。`remoteState` 说明发没发出去：`notStarted` 没有发；`completed` 发了，页面给出了明确的失败；`unknown` 发了但没拿到结果。`unknown` 的结果服务没有办法取回，要不要用新的 `requestId` 再问由你决定。

| 错误码 | 含义 |
| --- | --- |
| `LOGIN_REQUIRED`、`CONSENT_REQUIRED`、`VERIFICATION_REQUIRED` | 要重新登录、有条款或弹窗要本人处理（包括上面的上传声明）、要人机验证 |
| `PERMISSION_DENIED` | 页面提示权限不足（permission denied）。遇到过一次，隔几分钟自己恢复了 |
| `MODEL_UNAVAILABLE`、`UNSUPPORTED_SETTING` | 页面上用不了这个模型，或模型没有这个设置、声音或 schema 写法 |
| `ACCOUNT_BUSY` | 专用浏览器正被别的程序打开 |
| `UPLOAD_FAILED` | 文件没有传上去，没有发送 |
| `DOWNLOAD_FAILED` | 音频或图片生成了，但没能下载保存。额度已经用掉，服务没有办法再取 |
| `STUDIO_ERROR`、`STUDIO_EMPTY` | 页面报错，或停下来却没有结果 |
| `STUDIO_UNCONFIRMED`、`REPLY_TIMEOUT` | 点了运行但没能确认结果，或 10 分钟没写完 |

## 实测记录

2026-12-23，一个 Pro 账号。

文字生成（默认模型）：

| 次序 | 方式 | 结果 |
| --- | --- | --- |
| 1–3 | 开发时自测，间隔几分钟 | 都成功，生成用时 4.9 秒、10 秒和 1 分 45 秒（高档思考加联网搜索） |
| 4 | 正式服务，命令行，12:05 | 失败，页面提示 service is unavailable |
| 5 | 正式服务，MCP，12:06 | 失败，页面提示 permission denied |
| 6 | 正式服务，MCP，12:13 | 成功，总计约 13 秒，生成 2.7 秒 |
| 7 | 正式服务，MCP，12:14，低档思考、不联网 | 成功，总计约 17 秒，生成 4.3 秒 |
| 8 | 开发时自测，按 JSON schema 回答 | 成功，总计 46 秒，生成 32.5 秒，JSON 解析无误 |
| 9 | 正式服务，MCP，按 JSON schema 回答 | 成功，总计 109 秒，生成 94.9 秒，JSON 解析无误 |

第 4、5 次失败多半是 Google 那边临时出问题，不是认出了程序操作。这是推断，没有证实，依据是：12:11 在普通 Chrome 里手动发同样的话，等了 31.6 秒才有回复，说明当时后台明显变慢；两分钟后，没有改过任何东西的正式服务就恢复了。两次带 schema 的请求内容都很短，生成却用了半分钟到一分半，原因没有查。

遇到上面第 4、5 次那类提示，隔几分钟用新的 `requestId` 再试。

语音合成（`gemini-3.8-flash-tts`）：

| 次序 | 内容 | 结果 |
| --- | --- | --- |
| 1 | 单人一句 | 成功，生成 3.4 秒，音频 5.5 秒 |
| 2 | 两人三句，指定声音和风格 | 成功，总计 19.5 秒，生成 4.7 秒，音频 7.9 秒 |
| 3 | 正式服务，命令行，单人，指定声音和风格 | 成功，总计 16.5 秒，生成 3.6 秒，音频 4.1 秒 |

音乐：

| 次序 | 内容 | 结果 |
| --- | --- | --- |
| 1 | `lyria-4`，钢琴纯音乐，要求约 45 秒 | 成功，生成约 34 秒，音频 45.2 秒 |
| 2 | `lyria-3.5`，三段编曲，写到 40 秒 | 成功，生成 25.7 秒，音频 60.2 秒 |
| 3 | `lyria-4`，中文歌词加女声，要求约 1 分钟 | 成功，总计 59.3 秒，生成 50.9 秒，音频 60.2 秒 |
| 4 | `lyria-4`，吉他纯音乐，要求约 45 秒，账号已开启保存到 Drive | 成功，总计 45.5 秒，生成 34.7 秒，音频 45.6 秒 |

`lyria-3-pro-preview` 和 `lyria-3-clip-preview` 只确认了能打开、输入区和 3.5 一样，没有真实生成过。额度用完和出错的样子没有遇到过，是从网页脚本里读出来的：用完时弹出“Quota limit reached, change access method to continue”，报 `STUDIO_QUOTA_EXHAUSTED`；其他错误多数时候页面只把描述退回输入框，不说原因，报 `STUDIO_EMPTY`。

图片（`gemini-nano-banana-3`）：

| 次序 | 内容 | 结果 |
| --- | --- | --- |
| 1 | 摸页面时的文生图，16:9、1K | 成功，生成约 13 秒，1344×756 JPEG |
| 2 | 改图：附一张 JPEG，把窗外换成夜景，其他不变；比例和分辨率不填 | 成功，总计 31.9 秒，生成 18.8 秒，2720×1530 JPEG，比例跟原图，主体没变 |
| 3 | 文生图，1:1、1K、透明背景 | 成功，总计 27.6 秒，生成 13.2 秒，1024×1024 PNG |
| 4 | `gemini-3-pro-image` 选 8:1 | 按预期报 `UNSUPPORTED_SETTING`，没有发送 |

第 2–4 次是账号已同意上传声明之后做的。其他四个图片模型只确认了能打开和有哪些设置，没有真实生成过；一次附多张图、4K 和 8K 也没有试过。额度用完和内容被拒时页面怎么说没有遇到过，按其他功能的提示词识别，认不出时报 `STUDIO_EMPTY`。

附本机文件只测到上传声明那一步：系统的选文件窗口能在后台填好并关上，之后要本人同意，所以没有真的传过文件。上传完成的判断是用网页自带的示例图片看出来的。八个文字模型都确认能打开、能选档位，真实生成只试过 `gemini-4-hydrogen`；`gemini-3.8-flash-lite-tts` 没有试过。

## 还没有的

**长音视频转写**卡在同一个上传声明：不同意就传不了文件，也就看不到结果页是什么样。网页上的设置已经确认能在后台操作：语言（可多选，默认自动识别）、逐词时间戳（默认开）、区分说话人（默认关）。官方写明的上限是音频 8 小时；区分说话人时 15 分钟、最多 8 个人。网页对文件大小的限制没有公布。

## 实现

- `direct/aistudio.py` 每个请求起一个进程，用 Windows 无障碍接口（UI Automation，库是 comtypes）操作网页。浏览器不开远程调试端口：2026-12-23 实测，用调试端口操作时生成一律被拒（403）。
- 窗口开在屏幕外，不会抢前台，也不动鼠标、键盘和剪贴板。需要有人登录着的 Windows 桌面，不能在纯后台会话里跑。
- 上传用系统的选文件窗口，文件名和“打开”都用窗口消息完成；用无障碍接口点它的按钮会把浏览器带到前台。这个窗口出现时会在屏幕上闪一下，随即移到屏幕外。
- 图片页在 `direct/aistudio_image.py` 和 `src/aistudio-image.js`。比例、背景和联网搜索每次都重新设一遍；下载等浏览器写完才取，一张最多等 60 秒，不成再点一次下载。
- 音乐页在 `direct/aistudio_music.py` 和 `src/aistudio-music.js`，打开、运行、下载设置和其他功能共用。旧模型的页面要先点标题才出现输入框，生成中的按钮叫 Stop composing。
- 下载前在专用浏览器的配置里设好保存目录、关掉询问和下载气泡，目录是账号专用浏览器目录旁边的 `downloads`，取走后即删。语音页会自动播放，所以静音启动。网页导出的 WAV 文件头里每秒字节数写错了一倍，保存时改正。
- 和 Gemini Apps 工具共用专用浏览器目录、账号锁和账号队列，同一账号的任务排队执行。用完即关；进程中断时 Windows 一并结束它开的浏览器。
- 已经同意过条款的账号，打开网页时偶尔还会看到欢迎和条款页（2026-12-23 打开 9 次出现 2 次），一直开着不会消失，重开就正常。服务不点它，发送前遇到就关掉重开，最多开 3 次，仍然出现才报 `CONSENT_REQUIRED`。
- 回复写完后页面会问要不要存到 Google Drive，服务选“不存”。其他弹窗一律不点，直接报错。
