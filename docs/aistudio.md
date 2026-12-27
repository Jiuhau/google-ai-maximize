# AI Studio 网页额度池

AI Studio 各账号共用提交间隔，两次生成工作进程启动至少相隔 3 秒。出现异常活动、人机验证或明确的权限拒绝时，整个 AI Studio 池暂停提交 60 分钟，重启后沿用截止时间。请求会先写入未决标记。若服务异常退出或最终记录写入失败，重启后保守暂停到最近一次请求开始后 95 分钟，期间仍可查任务。排队任务发送前会重新检查，不换号重发。普通内容拒绝不触发暂停。可继续查本机状态、额度和已有任务。已发任务按原结果记录，结果未知时先查原任务。

用订阅在 [AI Studio](https://aistudio.google.com) 网页的每日额度干活。这份额度和 Gemini Apps 的 5 小时、每周额度分开算，官方只允许在网页里用，没有对外接口，所以服务在账号的专用浏览器里打开网页，替你填内容、点运行、取结果。

| 工具 | 做什么 |
| --- | --- |
| `aistudio.generate` | 生成文字，可选模型和思考档位；可以附本机文件，可以要求按 JSON schema 回答 |
| `aistudio.video` | 按文字生成 10 秒的 MP4 视频，可以附参考图 |
| `aistudio.speech` | 把文字读成 WAV 音频，单人或两人对话 |
| `aistudio.music` | 按文字描述生成一首歌或纯音乐，存成 MP3 |
| `aistudio.transcribe` | 把长音频转成带时间戳的文字，可区分说话人 |
| `aistudio.image` | 按文字生成图片，或附本机图片来改图、融合，可选比例和分辨率 |

- 每次都是新对话，不能接着聊。账号没有开启“保存到 Google Drive”时是临时对话，不留历史；本人开启过的话，对话会存进自己的 Drive。**附上的文件一定会存进 Drive**，这是网页的规则。
- 用程序操作网页不是 Google 支持的用法，账号可能被限制或封停。开通前自行判断。
- Google 那边偶尔会临时拒绝，见[实测记录](#实测记录)。
- 网页改版后可能失效，届时报 `PAGE_CHANGED`，不会乱点。

## 开通

按 [README](../README.md#登录和开通) 登录时，最后可选同意 AI Studio 欢迎页条款。这个步骤只核对条款，不上传文件也不生成。需要另行开通或接受首次上传声明时，账号本人可以运行下面的维护命令。它会上传一个小文件并发送测试消息。

```powershell
uv sync --frozen --project direct --python 3.13   # 旧环境要补装 comtypes
node src/accounts-cli.js aistudio-setup personal  # 换成自己的账号别名，服务运行时也能执行
node src/main.js tools --available                # 应看到 aistudio.generate、video、speech、music、transcribe、image
```

`aistudio-setup` 在屏幕外打开这个账号的专用浏览器，看还缺哪一项，缺的才问：

1. **欢迎页条款。** 新账号才有。终端里列出网页原文，输入 `yes` 才替你勾上必选项、点“继续”。必选项要你确认自己年满 18 岁、出于专业或商业目的使用。**页面还写明会给账号建一把免费的 Gemini API 密钥**，这是 Google 的规则，跳不过；本工具不用这把密钥。
2. **上传声明。** 内容是上传内容的版权责任，以及上传内容可能用于改进 Google 的产品。同样输入 `yes` 才点同意。不同意也能开通，只是带 `files` 的请求会报 `CONSENT_REQUIRED`，不发送；以后想用再跑一次这条命令。
3. **验证。** 附一个几十字节的文本文件，发一条最小的消息，回复对得上才把这个账号设为 AI Studio 账号。这会用一次 AI Studio 额度，小文件会留在账号的 Google Drive 里。

- 收优惠邮件、参加调研之类的可选勾选一律不勾，用途问卷直接跳过。
- 不开也不关“保存到 Google Drive”。账号本来就开着的话，验证用的那条对话也会存进 Drive；没开就是临时对话。
- 同意时输入完整的 `yes`，不分大小写，忽略首尾空格。不在交互终端里就不运行，所以别的程序不能用管道代答。
- 已经开通过的账号再跑，直接报“已开通”并验证一次，不重复点。
- **日常请求什么都不会替你同意。** 遇到条款或声明就报 `CONSENT_REQUIRED`，错误里写明要跑的命令。
- Google 登录、密码和验证码始终由本人在专用浏览器里输入，见 README 的登录步骤。

开通成功的账号加进 AI Studio 的账号清单，排在已有账号后面。`aistudio-off` 关闭整个池（清空清单）；临时停用也可以用 `tool <工具名> off` 或 `pool aistudio off`。没有登录时仍会列出 MCP 工具，明确关闭后才隐藏。

## 多个账号

```powershell
node src/accounts-cli.js aistudio-on personal ultra  # 整份清单，按这个顺序；只写一个就只用一个
node src/accounts-cli.js aistudio-status             # 各账号现在能不能用，不用开服务
node src/main.js tools                               # 同样的内容在 pools 里 aistudio 的 accounts
```

`aistudio-on` 不打开网页，也不验证，服务运行时就能改，马上生效。

**挑哪个账号：** 按清单顺序找能做这件事的，有空闲的优先；都在忙就两边排队，谁先空出来用谁。所以两个账号能同时各跑一个请求，同一个账号仍然一个一个来。排队时 `queueReason` 写着在等哪些账号。

**不挑哪个账号**，按服务记下的情况：

| 记下的事 | 什么时候记 | 记多久 |
| --- | --- | --- |
| 额度用完 | 页面说额度用完（`STUDIO_QUOTA_EXHAUSTED`） | 到页面写的重置时间；没写就到下一个太平洋时间零点 |
| 用不了某个模型 | 页面说套餐里没有这个模型，或者没有切到这个模型（`MODEL_UNAVAILABLE`） | 页面明说的 7 天，否则 1 天，之后再试一次 |
| 不能做视频 | 页面提示 Temporary Chat is not supported，也就是没开“保存到 Google Drive” | 7 天，之后再试一次 |

记录在数据目录的 `aistudio-notes.json`，重启后还在。账号做成一次，相应的记录就取消。想马上重新试（比如刚升级了订阅、刚开了 Drive），再跑一次 `aistudio-on`，清单里各账号的记录全部清掉。

**换号重发只有这几种情况**，每个账号最多一次：

- 页面明确说额度用完，而且没有开始生成的迹象。出现过下面任何一样就算开始了，只报错、不换号：回复的文字或思考过程、播放器、图片、歌名、下载按钮，或者运行超过 20 秒。运行按钮变成 Stop 不算，因为一点运行它就会变。
- 还没发送就确定这个账号做不了：用不了这个模型，或者不能做视频。

其他失败一律不换号、不重发，包括结果不明（`unknown`）、超时、`PERMISSION_DENIED`、service is unavailable、账号正忙和要本人同意的条款。换号后要排另一个账号的队，这时任务回到 `queued`，取消的话就没有发送。

清单里有两个以上账号时，结果多两个字段：`accountId` 是最后用的账号；`switchedFrom` 只在换过号时有，按顺序列出放弃的账号和原因。失败时错误里也写明换过哪些号。所有账号都不行时直接拒绝，不建任务，错误里逐个写原因。

- **指定了 `accountId` 就只用它**：不看上面的记录，也不换号。
- 清单只有一个账号时也不看记录，每次都照常打开网页试，结果字段和以前一样。和以前不同的只有：`tools` 里多了账号状态，数据目录里会写记录文件；套餐没有这个模型时，发送前就报 `MODEL_UNAVAILABLE`；点运行后弹出额度窗口时报 `STUDIO_QUOTA_EXHAUSTED`，不再报不认识的窗口；对话标题里的字不再当成报错。
- 语音页一收下请求就会出现播放器，所以语音多半只在一点运行就弹出额度窗口时才换号。这次没换的，账号照样记成用完，下一个请求会直接用别的账号。
- 排队等几个账号的任务，在 Gemini Apps 工具选账号时只算在第一个账号头上，轮到后算在实际用的账号头上。
- 额度是按账号记的，不分工具。网页会不会给视频、图片单独设上限，没有查到；真有的话，用完一项会让整个账号歇到重置，可以指定 `accountId` 照常用其他工具。

## 生成文字

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
'{"requestId":"studio-001","prompt":"用三句话解释什么是二分查找","thinking":"low"}' | node src/main.js run aistudio.generate - --wait
```

MCP 里的工具名是 `aistudio_generate`。字段见[字段表](cli-tools.md#aistudiogenerate)。

| 模型 | 可选思考档位 |
| --- | --- |
| `gemini-4-hydrogen`（默认）、`gemini-4-neon` | `low`、`medium`、`high`、`extraHigh` |
| `gemini-4-carbon`（要 Ultra 账号） | `low`、`medium`、`high` |
| `gemini-helium` | `minimal`、`low`、`medium`、`high`、`extraHigh` |
| `gemini-3.8-flash`、`gemini-3.1-pro-preview` | `low`、`medium`、`high` |
| `gemini-3.5-flash-lite`、`gemini-3.1-flash-lite`、`gemini-3-flash-preview` | `minimal`、`low`、`medium`、`high` |

档位是 2026-12-23 在 Pro 账号的页面上看到的，Carbon 是在 Ultra 账号上看到的。不填 `thinking` 用模型自己的默认档。`webSearch` 不填就是开：页面会记住上次的开关，所以服务每次都重新设一遍。

### 系统指令和温度

- `systemInstruction` 是对整个回答的要求，如语言、语气、角色。八个模型的页面上都有这一项，真实生成只试过 `gemini-3-flash-preview`。不填就是没有。
- `temperature` 是 0 到 2、步长 0.05，默认 1，越高越发散。**2026-12-23 只有 `gemini-3.1-pro-preview` 和 `gemini-3-flash-preview` 的页面上有这一项**，其他模型（包括默认的 `gemini-4-hydrogen`）填了就报 `UNSUPPORTED_SETTING`，不发送。
- 两项每次都重新核对：不填时温度设回 1、系统指令清空，上一次的不会带过来。设完读回来和要求的不一样，也报 `UNSUPPORTED_SETTING`，不发送。
- 网页会把写过的系统指令存在专用浏览器本地。服务只用名为 `google-ai-maximize` 的一条，每次覆盖，所以最近一次的内容会留在那里；本人自己存的不动。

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

## 视频

```powershell
'{"requestId":"video-001","prompt":"清晨的池塘上漂着一只红色纸船，水声轻柔，一镜到底"}' | node src/main.js run aistudio.video - --wait
'{"requestId":"video-002","prompt":"从附图开始，镜头慢慢推近，草在微风里摇","images":["C:\\work\\house.png"]}' | node src/main.js run aistudio.video - --wait
```

MCP 里的工具名是 `aistudio_video`。字段见[字段表](cli-tools.md#aistudiovideo)。

**本人得先开启“保存到 Google Drive”。** 网页规定，只有把对话存进 Drive 的账号才能做视频。没开启时报 `CONSENT_REQUIRED`，不发送，服务不会替你开。做法：和[上传声明](#开通)一样打开专用浏览器，进 AI Studio 的 Video 页，点输入框旁边的上传按钮，网页会弹出“Temporary Chat is not supported”，看过后自己决定点不点“Enable Google Drive”，点了还要在弹出的 Google 窗口里选账号。开启后，**这个账号在 AI Studio 的所有对话都会存进 Drive**，包括 `aistudio.generate` 的提问和回答。关闭它的地方没有找到：网页设置里的 General 和 Privacy 两栏都没有。到 2026-12-23，`ultra`、`personal` 两个账号都已开启；开 `ultra` 时 Google 弹窗只让选账号，选完就关了。

| 设置 | 可选 | 不填 |
| --- | --- | --- |
| `durationSeconds` | 只能是 10 | 10 |
| `aspectRatio` | `16:9`、`9:16` | 页面自动定（Auto） |
| `resolution` | `360p`、`720p`、`1080p`、`4k` | `360p` |

- **时长只收 10 秒。** 网页和官方文档都写 3–15 秒，但 2026-12-23 凡是动过网页时长滑块的都没有出片，见[实测记录](#实测记录)。别的时长在提交时就拒绝；页面打开时不是 10 秒就报 `PAGE_CHANGED`，不发送，服务不去改它。
- **附图试成过一次：** 一张 PNG、360p、不改时长，成片的第一帧就是附图（2026-12-23）。一次附多张、附图配其他分辨率或比例没有试过。
- **每天的次数很少。** 实测那天 Pro 账号发出 8 次后，第 9 次被拒，报 `STUDIO_QUOTA_EXHAUSTED`，页面写明多久后重置。卡住没出片的看来也算次数。
- 模型只有 `gemini-omni-1.2-flash`，帧率固定 24fps。页面上还有“编辑视频”“延长视频”等任务类型，工具没有做，一律用不指定（Unspecified），参考图是当第一帧还是只作参考，写在 `prompt` 里。
- 结果在 `artifacts`，是带声音的 MP4；`durationMs`、`width`、`height`、`hasAudio` 从成品文件里读，读不出时是 `null`。
- 最多等 10 分钟，到点报 `REPLY_TIMEOUT`，并说明页面有没有显示远端已经开始生成。到点没出片的取不回来，历史记录里也没有。试成过的只有 360p、比例自动。
- 模型不肯做、只回了文字时报 `STUDIO_EMPTY`，附它的原话。
- 做成的对话会进 AI Studio 的历史记录（存在 Drive 里），下载失败时本人可以从那里再下载；服务没有做这一步，也不删对话。附图会留在 Drive 里。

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

## 长音频转写

```powershell
'{"requestId":"transcribe-001","file":"D:/录音/会议.mp3","speakers":true}' | node src/main.js run aistudio.transcribe - --wait
```

MCP 里的工具名是 `aistudio_transcribe`。字段见[字段表](cli-tools.md#aistudiotranscribe)。和附文件一样，本人要先同意一次[上传声明](#开通)，音频会存进账号的 Drive。

- **长度上限（官方文档写的）**：8 小时；区分说话人时 15 分钟、最多 8 个人。网页读完文件后按它数出的 token 算时长（每秒 32 个），超了报 `UNSUPPORTED_SETTING`，不发送，但文件已经传进 Drive。
- **只收音频**：wav、mp3、m4a、aac、aiff、flac、ogg、opus，在提交时按扩展名检查。网页会不声不响地忽略 mp4 和 webm，所以视频要先抽出音轨，比如 `ffmpeg -i 视频.mp4 -vn -c:a copy 音频.m4a`。单个文件最大 2 GB 是服务自己定的；网页的上限没有公布，实际传过最大的是 172 MB。
- **逐词时间戳很占输出，长音频开了会转不完。** 它不填时，10 分钟以内的音频才开。实测 17 分钟连续说话的中文，开着转两次，一次完整，一次停在 11 分 39 秒。没转完时结果带 `cutOff: true`，转到哪里看 `transcribedSeconds`，后面的要自己切出来另转。
- 上传最多等 20 分钟。转写最多等 5 分钟加音频时长的十分之一，超时报 `TRANSCRIPT_TIMEOUT`，结果取不回来。
- 语言填 `languages`，可以多个，不填自动识别。
- 网页还有整理成文（Smart transcription）和自定义词汇。前者不能和时间戳、区分说话人同用，服务每次都关掉；后者没有做。

结果字段：

| 字段 | 含义 |
| --- | --- |
| `text` | 全文，不含时间和说话人 |
| `segments` | 分段，每项有 `start`、`end`（秒）、`text`，区分说话人时还有 `speaker`（`Speaker 0`、`Speaker 1`……） |
| `artifacts` | `transcript.txt` 是每段一行、带时间和说话人的文字；`words.json` 是逐词（中文是逐字）的起止时间，精确到 0.1 秒，没开逐词时间戳时没有 |
| `audioSeconds` | 网页读到的音频时长 |
| `wordTimestamps` | 这次有没有开逐词时间戳 |
| `cutOff`、`transcribedSeconds` | 只在后面可能没转完时出现：网页说输出到了上限，或最后一句离结尾超过 1 分钟且超过总长的十分之一（结尾是空白也会这样） |
| `segmentsWithoutWords` | 只在有几段没拿到逐词时间时出现，值是段数；全文不受影响 |

- **时间全靠逐词时间戳。** 没开时网页一点时间都不给，`start`、`end` 是 `null`，`transcript.txt` 里也没有时间。所以 10 分钟以上的音频默认只有文字（区分说话人时仍然分段）；要时间就切成 10 分钟以内的几段分别转，或者填 `wordTimestamps: true`，自己留意 `cutOff`。
- 区分说话人时一段是一个人连着说的话，起止时间是整秒。不区分时网页只给一整段，开了逐词时间戳的由服务切成句子。
- 音频很长时 `text` 和 `segments` 会很大，读 `transcript.txt` 更方便。
- 可选语言（2026-12-23，大小写不限）：English、Afrikaans、Akan、Albanian、Amharic、Arabic、Armenian、Azerbaijani、Basque、Belarusian、Bengali、Bulgarian、Burmese、Catalan、Chinese (Simplified)、Chinese (Traditional)、Croatian、Czech、Danish、Dutch、Estonian、Farsi、Filipino、Finnish、French、Galician、Georgian、German、Greek、Gujarati、Hausa、Hebrew、Hindi、Hungarian、Icelandic、Indonesian、Italian、Japanese、Javanese、Kannada、Kazakh、Khmer、Kinyarwanda、Korean、Lao、Latvian、Lithuanian、Macedonian、Malay、Malayalam、Marathi、Mongolian、Nepali、Norwegian、Polish、Portuguese (Brazil)、Portuguese (Portugal)、Punjabi、Romanian、Russian、Serbian、Sindhi、Sinhala、Slovak、Slovenian、Spanish、Sundanese、Swahili、Swedish、Tamil、Telugu、Thai、Turkish、Ukrainian、Urdu、Uzbek、Vietnamese、Zulu。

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
- 用完或被限速时报 `STUDIO_QUOTA_EXHAUSTED`，附页面原话。登记了几个账号时先自动换号，见[多个账号](#多个账号)。
- 页面显示“No API key selected”才会发送。选了付费 API 密钥就报 `PAID_KEY`，不发送。

## 失败时

每个请求在一个账号上最多点一次运行，失败后不自动重发，唯一的例外是登记了几个账号时的[换号](#多个账号)。`remoteState` 说明发没发出去：`notStarted` 没有发；`completed` 发了，页面给出了明确的失败；`unknown` 发了但没拿到结果。`unknown` 的结果服务没有办法取回，要不要用新的 `requestId` 再问由你决定。

| 错误码 | 含义 |
| --- | --- |
| `LOGIN_REQUIRED` | 还没登录 Google：跟我说「登录」，或在本机运行 gmax login personal |
| `CONSENT_REQUIRED`、`VERIFICATION_REQUIRED` | 有条款或上传声明要本人同意（跑[开通命令](#开通)）、要人机验证 |
| `PERMISSION_DENIED` | 页面提示权限不足（permission denied）。遇到过一次，隔几分钟自己恢复了 |
| `MODEL_UNAVAILABLE`、`UNSUPPORTED_SETTING` | 页面上用不了这个模型，或模型没有这个设置、声音或 schema 写法 |
| `ACCOUNT_BUSY` | 专用浏览器正被别的程序打开 |
| `UPLOAD_FAILED` | 文件没有传上去，没有发送 |
| `DOWNLOAD_FAILED` | 音频、视频或图片生成了，但没能下载保存。额度已经用掉，服务没有办法再取 |
| `STUDIO_ERROR`、`STUDIO_EMPTY` | 页面报错，或停下来却没有结果 |
| `STUDIO_UNCONFIRMED`、`REPLY_TIMEOUT` | 点了运行但没能确认结果，或 10 分钟没写完 |
| `TRANSCRIPT_TIMEOUT` | 发了，到时限还没有转写完 |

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
| 10 | 开发时自测，`gemini-3-flash-preview`，系统指令要求用法语、温度 0.35 | 成功，总计 23.8 秒，生成 4.5 秒，中文提问得到法语回答 |
| 11 | 开发时自测，同一模型和问题，两项都不填 | 成功，总计 16.9 秒，生成 6.4 秒，中文回答，没有上次的残留 |
| 12–14 | 开发时自测，默认模型，15:31–15:34，两次带系统指令、一次不带 | 都失败，页面提示 service is unavailable；不带也一样，所以和系统指令无关 |

第 10、11 次时账号已开启“保存到 Google Drive”，对话都存进了历史记录。

第 4、5 次失败多半是 Google 那边临时出问题，不是认出了程序操作。这是推断，没有证实，依据是：12:11 在普通 Chrome 里手动发同样的话，等了 31.6 秒才有回复，说明当时后台明显变慢；两分钟后，没有改过任何东西的正式服务就恢复了。两次带 schema 的请求内容都很短，生成却用了半分钟到一分半，原因没有查。

遇到上面第 4、5 次那类提示，隔几分钟用新的 `requestId` 再试。

视频，账号当天 14:52 开启“保存到 Google Drive”：

| 次序 | 内容 | 结果 |
| --- | --- | --- |
| 1 | 摸页面时手动触发，纯文字，默认 10 秒 360p | 成功，生成 24 秒，2 MB，640×360，10.0 秒，有声音 |
| 2、3 | 附一张图，4 秒，720p，16:9 | 都失败，页面收下了图和设置，8 秒、25 秒后再没有动静（“No new activity”），10 分钟到点报 `REPLY_TIMEOUT` |
| 4 | 正式服务，纯文字，5 秒，360p | 失败，约 15 秒后没有动静，10 分钟到点 |
| 5 | 开发时自测，纯文字，3 秒 | 失败，约 10 秒后没有动静，10 分钟到点 |
| 6 | 开发时自测，纯文字，10 秒，360p，没动滑块 | 成功，生成 27.1 秒，2.5 MB，640×360，10.0 秒，有声音 |
| 7 | 第 6 次之后 1 分钟，同一句话，只改成 5 秒 | 失败，7 秒后没有动静，看到 4 分多钟时停掉 |
| 8 | 附一张图，360p，滑块拨到 5 秒再拨回 10 秒 | 失败，10 秒后没有动静，看到约 1 分半时停掉 |
| 9 | 附一张图，360p，没动滑块 | 没有生成：当天次数用完，页面写约 23 小时后重置 |

- 没动过时长滑块的 2 次都出片，动过的 6 次都没有。第 6、7 次用同一套代码、同一句话，只差时长。
- 网页的 Get code 里能看到要发的内容：滑块拨到 5 秒时写的是 `'duration': '5s'`，和官方文档的写法一致，拨回 10 秒后和没动过时一样。所以设置没有填错，像是 Google 那边的问题，但没有证实。
- 样本少，而且当天这个账号本来就不稳：文字生成也多次报 service is unavailable，有一次用了 139 秒，同一时刻另一个 Ultra 账号正常。不能排除有几次是碰巧卡住的。当时 Ultra 没有开启保存到 Drive，不能用来对照。
- 到这时正式工具还没有从头到尾一次跑成过：第 6 次是用脚本调它的填写和生成代码；下载、存文件和读时长尺寸，是用第 6 次留在历史记录里的对话验的。

视频，同一天傍晚给 Ultra 账号开启“保存到 Google Drive”之后（`ultra`、`personal` 至此都已开启）。正式服务、命令行，不指定账号，清单里 `ultra` 在前：

| 次序 | 内容 | 结果 |
| --- | --- | --- |
| 1 | 纯文字，不填时长，360p | 用 Ultra，成功，总计 38 秒，生成 29.5 秒，2.4 MB，640×360，10.0 秒，有声音 |
| 2 | 附一张 PNG，不填时长，360p | 用 Ultra，成功，总计 37 秒，生成 24.2 秒，1.9 MB，640×360，10.0 秒，有声音；第一帧就是附图 |

多个账号（2026-12-23 下午，清单是一个 Pro 账号加一个 Ultra 账号，开发代码）：

| 内容 | 结果 |
| --- | --- |
| 两条 `aistudio.generate` 同时发，做了三次 | 两个账号同时开网页，点运行的时刻相差不到 0.3 秒。Ultra 三次都成功，生成 3.7–6.1 秒；Pro 前两次是 service is unavailable，没有换号，第三次（隔了约 20 分钟）成功，生成 139 秒 |
| `gemini-4-carbon`，Pro 排在前面 | Pro 的页面打得开这个模型，但写着要 Ultra 套餐，约 6 秒后没有发送就换到 Ultra，成功，总计 25.5 秒，生成 9 秒 |
| `aistudio.video`，3 秒，Ultra 排在前面 | Ultra 没开 Drive，页面拒绝，没有发送，7 秒后换到 Pro 点了运行。Pro 那边开始生成后再没有动静，10 分钟到点报 `REPLY_TIMEOUT`，没有再换号 |

那段时间 Pro 账号的文字生成连着 4 次 service is unavailable（正式服务也一样），同一时刻 Ultra 正常，后来自己恢复，但明显变慢；原因没有查。额度用完换号没有真实遇到过，只有离线测试；重置时间的写法也是照网页脚本里的提示认的。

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

开通命令（2026-12-23）：

| 账号 | 结果 |
| --- | --- |
| 已开通的 Pro 账号 | 成功，不提问，附小文件验证通过，总计 18.5 秒，生成 5.8 秒 |
| 同一账号，已开启“保存到 Google Drive” | 成功，不提问，没有多出弹窗，总计 60.6 秒，生成 5.7 秒 |
| 没开通过的 Ultra 账号 | 走到条款页，原文、必选和可选都认对，不同意就退出、没有点 |
| 同一账号，本人同意（2026-12-23 16:09） | 新账号流程走通：欢迎页条款、上传声明、验证消息都过了。免费密钥没有被默认选中，页面一直显示 No API key selected |

附本机文件（默认模型，低档思考、不联网）：一次请求附一张 PNG、一个 PDF 和一段 23 秒的 WAV，总计 29 秒，生成 7.5 秒。图里的形状、颜色和文字，PDF 里的数字，音频里说的时间和数量都答对了。

长音频转写（`gemini-3.5-transcribe`），都是用语音合成做的中文音频：

| 音频 | 设置 | 结果 |
| --- | --- | --- |
| 两人对话，25 秒，6 句 | 区分说话人、逐词（转了 3 次） | 说话人 6 句全对。约 120 字，每次最多错 3 个字（“早上好”有两次成了“大家好”）。每句结尾的时间误差在 0.1 秒内，有 3 句开头晚了 0.4–0.6 秒。最后一次总计约 20 秒，转写 4.5 秒 |
| 同上 | 区分说话人、不要逐词 | 文字和说话人全对，没有时间。总计 15 秒，转写 3.8 秒 |
| 单人，23 秒 | 逐字 | 一字不差（“三十”写成了 30） |
| 单人，17 分钟，约 3200 字 | 逐词 | 两次：一次（指定中文）完整，转写 39 秒，错字约 0.8%；一次（自动识别）停在 11 分 39 秒，转写 80 秒 |
| 单人，17 分钟 | 不要逐词 | 完整，转写 18 秒，总计 26 秒。错字约 0.8%，但 110 个条目编号大多写成了 ①、⑵ 这类符号 |

只上传、没有转写的：8 种格式的短音频，以及一个 7 小时 59 分、172 MB 的 mp3，80 秒传完，页面算出的时长正确。`gemini-transcribe-1` 只看过页面，没有试过。

除 Carbon 外的八个文字模型都确认能打开、能选档位，真实生成只试过 `gemini-4-hydrogen`、`gemini-4-carbon` 和 `gemini-3-flash-preview`；`gemini-3.8-flash-lite-tts` 没有试过。

## 实现

- `direct/aistudio_setup.py` 是开通命令，和日常请求共用打开、填写和生成的代码；点同意的代码只在这里。点之前重新读一遍页面，和本人看过的原文不一样就停下。上次浏览器被强行关掉时，Chrome 会多弹一个“要恢复页面吗？”小窗，开通命令打开前先清掉这个标记。
- `direct/aistudio.py`（转写是 `direct/aistudio_transcribe.py`）每个请求起一个进程，用 Windows 无障碍接口（UI Automation，库是 comtypes）操作网页。浏览器不开远程调试端口：2026-12-23 实测，用调试端口操作时生成一律被拒（403）。
- 窗口开在屏幕外，不会抢前台，也不动鼠标、键盘和剪贴板。需要有人登录着的 Windows 桌面，不能在纯后台会话里跑。
- 专用浏览器被强行结束后（服务重启时有请求在跑、请求超时、任务被停），Chrome 下次打开会弹“要恢复页面吗？”，盖住页面后请求找不到控件，报 `PAGE_CHANGED`。启动时带 `--hide-crash-restore-bubble`，不弹这个窗。只加在 AI Studio 的启动参数里。
- 温度要设在滑块上：填进旁边的数字框，框里的数会变，但网页没有接受。
- 上传用系统的选文件窗口，文件名和“打开”都用窗口消息完成；用无障碍接口点它的按钮会把浏览器带到前台。这个窗口出现时会在屏幕上闪一下，随即移到屏幕外。
- 图片页在 `direct/aistudio_image.py` 和 `src/aistudio-image.js`。比例、背景和联网搜索每次都重新设一遍；下载等浏览器写完才取，一张最多等 60 秒，不成再点一次下载。
- 音乐页在 `direct/aistudio_music.py` 和 `src/aistudio-music.js`，打开、运行、下载设置和其他功能共用。旧模型的页面要先点标题才出现输入框，生成中的按钮叫 Stop composing。
- 下载前在专用浏览器的配置里设好保存目录、关掉询问和下载气泡，目录是账号专用浏览器目录旁边的 `downloads`，取走后即删。语音页会自动播放，所以静音启动。网页导出的 WAV 文件头里每秒字节数写错了一倍，保存时改正。
- 转写页的设置会从上次留下来，所以语言和三个开关每次都重新设，发送前再核一遍。逐词时间要在结果里一段一段点开才有，点一下读一段。
- 视频在 `direct/aistudio_video.py`。时长不去动，只核对滑块和旁边的数字框都是 10 秒。以后要放开别的时长，得改滑块：后台改数字框，页面看着变了，生成时不认（2026-12-23 填 3 秒，出来 10 秒）。运行前再核对一遍全部设置，对不上就不发。
- 账号清单、记录和重置时间在 `src/aistudio-accounts.js`，选号和换号在 `src/aistudio.js` 包在每个工具外面，新工具不用自己处理。换号时任务让出原账号，回到 `queued` 排新账号的队。
- 账号的套餐没有某个模型时，网页照样能填字、能点运行，只多一个升级按钮。发送前认这个按钮（`unlock__action`），不靠文字。
- 和 Gemini Apps 工具共用专用浏览器目录、账号锁和账号队列，同一账号的任务排队执行。清单里每加一个账号，它的 Gemini Apps 任务也要和 AI Studio 的任务互相等。用完即关；进程中断时 Windows 一并结束它开的浏览器。
- 已经同意过条款的账号，打开网页时偶尔还会看到欢迎和条款页（2026-12-23 打开 9 次出现 2 次），一直开着不会消失，重开就正常。服务不点它，发送前遇到就关掉重开，最多开 3 次，仍然出现才报 `CONSENT_REQUIRED`。
- 回复写完后页面会问要不要存到 Google Drive，服务选“不存”。其他弹窗一律不点，直接报错。
