# 功能覆盖表

每个工具的每个操作：实现了没有、最后一次真实验证是什么时候、哪个档位的账号、结果，以及已知限制。更新到 2026-12-26。

- **依据**只有两条：本机正式服务的任务记录（只读查询），和 2026-12-26 为补齐空白做的实测。没有记录的一律写「没有记录」，不推断。
- **档位**只写 Pro、Ultra，不写账号别名。
- **真实验证**指在真实订阅账号上跑通并核对过成品。只跑过离线测试的写「仅离线」。一次样本不代表稳定。
- 「实现」说的是订阅直连（`transport=gemini-webapi`）这条路。契约里有、直连没写的操作标「直连无」，调用会被拒绝。
- 实现了不等于能调：每个账号的每个操作还要本人逐条登记验收，没登记的不会出现在 `tools --available` 和 MCP 工具清单里。见 [README 的登录和开通](../README.md#登录和开通)。

## Gemini 网页版池

| 工具 | 操作 | 实现 | 最后一次真实验证 | 档位 | 结果 | 已知限制或缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| `chat` | `new` | 有 | 2026-12-25 | Ultra | 通过 | 可[选模型](direct-sdk.md#选模型) |
| `chat` | `continue` | 有 | 2026-12-25 | Ultra | 通过 | |
| `search` | `search` | 有 | 2026-12-25 | Ultra | 通过 | `domains`、日期范围、`maxSources` 只写进提示词，不保证；没来源报 `SEARCH_UNANSWERED`；`sourceRefs` 不支持 |
| `analyze` | `analyze` | 有 | 2026-12-25 | Ultra | 通过 | 最多 10 个文件、合计 40 MiB；表格（XLSX、CSV、TSV）不收 |
| `analyze` | `followUp` | 有 | 2026-12-26 | Pro | 通过（首次真跑，9 秒，引用能对回原文） | 要带 `conversationId` 和上一轮的 `expectedTurnId`，并再次给出同一组 `inputRefs`。正式服务上 12-26 再跑一次，9 秒，答案和引用都对 |
| `research` | `run` | 有 | 2026-12-26 | Pro | 通过（22 分钟） | 正常 2–9 分钟，出现过 31–40 分钟；最多等 60 分钟 |
| `research` | `followUp` | 有 | 2026-12-26 | Pro | 通过（首次真跑，5 秒） | 要带 `researchId` 和上一轮的 `expectedTurnId` |
| `research` | `status` | 有 | 2026-12-22 | Ultra | 通过 | |
| `research` | `get` | 有 | 2026-12-22 | Ultra | 通过 | |
| `research` | `plan`、`revisePlan`、`confirmPlan`、`cancel`、`export` | 直连无 | — | — | — | 只有网页账号那条路有；直连一次 `run` 内部自动确认计划 |
| `image` | `generate` | 有 | 2026-12-26 | Pro | 通过（23 秒，1024×1024） | 每次 1 张；`maskRef`、`count>1`、表外比例和尺寸不支持；选 `1K` 时下载接口会把图放大一倍 |
| `image` | `edit` | 有 | 2026-12-26 | Pro | 通过（正式服务 12-26 再跑一次，32 秒，背景按要求改色） | 素材要先导入：上一次的成品用 `assets-cli.js import-task <账号> <任务号> <文件名>`，不用先复制出数据目录；改本服务生成过的图必须带 `expectedVersionId`，否则 409 |
| `image` | `blend` | 有 | 2026-12-26 | Pro | 通过（正式服务 12-26 再跑一次，63 秒，两张图都用上了） | `imageRefs` 2–4 张，同上两条 |
| `image` | `get` | 有 | 2026-12-22 | Pro | 通过 | 按 `result.imageId` 重下，不重新生成 |
| `video` | `generate` | 有 | 2026-12-25 | Ultra | 通过 | 10 或 15 秒，**15 秒只有 Ultra 能做**，Pro 带时长码会被忽略、照出 10 秒还扣额度；`resolution`、`withAudio` 不支持 |
| `video` | `get` | 有 | 2026-12-25 | Ultra | 通过 | |
| `video` | `edit`、`gif` | 直连无 | — | — | — | 发送前直接拒绝 |
| `music` | `song` | 有 | 2026-12-22 | Pro | 通过 | 只有短版 / 标准两档（`length`），没有按秒数选；`durationSeconds`、`lyrics` 不支持；曲风和人声只能写进提示词 |
| `music` | `instrumental` | 有 | 2026-12-25 | Pro | 通过 | |
| `music` | `get` | 有 | 2026-12-22 | Pro | 通过 | |
| `canvas` | `create` | 有 | 2026-12-22 | Ultra | 通过 | 不收 `inputRefs`、`sourceRefs`；`language` 只写进消息 |
| `canvas` | `get` | 有 | 2026-12-22 | Ultra | 通过 | |
| `canvas` | `update`、`versions` | 直连无 | — | — | — | |
| `slides` | `create` | 有 | 2026-12-22 | Ultra | 通过（4 次成功，都带成品） | 交付的是画布源码，不是 PPTX 或 PDF |
| `slides` | `get` | 有 | 2026-12-22 | Ultra | 通过 | |
| `slides` | `update`、`versions`、`export` | 直连无 | — | — | — | |
| `learning` | `storybook` | 有 | 2026-12-22 | Pro | 通过 | 不支持 `inputRefs`、`sourceRefs`；结构不符报 `UNUSABLE_REPLY`，额度已扣 |
| `learning` | `quiz` | 有 | 2026-12-22 | Ultra | 通过 | |
| `learning` | `flashcards` | 有 | 2026-12-22 | Ultra | 通过 | |
| `learning` | `get` | 有 | 2026-12-22 | Ultra | 通过 | |
| `podcast` | `generate` | 有 | 没有成功记录 | — | 2026-12-22 唯一一次失败 | **本机已关闭**：Google 端当天 7 次都在约 30 分钟时失败，网页自己发起也一样。[原因和重开命令](direct-tasks.md#播客) |
| `podcast` | `get` | 有 | 没有记录 | — | — | 下载和解析仅离线 |
| `agent` | `start` | 有 | 2026-12-22 | Ultra | 通过 | 目标后固定附加「不下单、不支付、不发消息、不改设置、不登录第三方」；要[本地授权](consent.md)；停在确认步骤时服务取消任务，这条路径仅离线，实跑没遇到过 |
| `agent` | `status` | 有 | 2026-12-22 | Ultra | 通过 | |
| `agent` | `get` | 有 | 2026-12-22 | Ultra | 通过 | |
| `agent` | `confirmAction`、`provideInput`、`cancel` | 直连无 | — | — | — | |
| `schedule` | `create` | 有 | 2026-12-26 | Pro | 通过（单次 70 秒、每天一次 15 秒；同日另有一次 `WORKER_TIMEOUT`，消息发出去了但 Gemini 没建出任务） | 只支持 `kind=chat`；单次和周期（每小时 / 每天 / 每周 / 每月 / 每年）都行，见[重复规则](direct-tasks.md#重复规则)；要账号先连 Google Tasks，否则 `TASKS_NOT_CONNECTED`；要[本地授权](consent.md) |
| `schedule` | `list` | 有 | 2026-12-26 | Pro | 通过（含周期任务） | 不分页 |
| `schedule` | `get` | 有 | 2026-12-26 | Pro | 通过 | |
| `schedule` | `update` | 有 | 2026-12-26 | Pro | 通过（4 秒。每天 03:00 改成每周五 21:00；另跑一次只改标题，周期规律原样保留） | 只收 `title`、`prompt`、`timing`；要 `expectedVersionId`；要本地授权 |
| `schedule` | `pause` | 有 | 2026-12-26 | Pro | 通过（周期任务上再跑一次） | 只能暂停 `active` 的；要本地授权 |
| `schedule` | `resume` | 有 | 2026-12-26 | Pro | 通过（周期任务上再跑一次） | 只能恢复 `paused` 的；恢复后 `versionId` 回到暂停前那个值（版本号是内容摘要），要本地授权 |
| `schedule` | `delete` | 有 | 2026-12-26 | Pro | 通过 | 要 `expectedVersionId` 和本地授权 |
| `schedule` | `history` | 直连无 | — | — | — | |

### 这个池公用的几条

- 写操作（`agent.start`，`schedule` 的 `create`、`update`、`pause`、`resume`、`delete`）每次都要本人在交互式终端输入一次性确认短语，管道喂不进去，批准 5 分钟内有效。见[一次性授权](consent.md)。
- 同一个账号的发送要排队。一条任务刚结束就发下一条，常见 `ACCOUNT_BUSY`，等 30–60 秒再试。深度调研整段跑完之前，这个账号别的操作都发不出去。
- 本机文件上传有一道敏感路径拦截：路径里带 `.ssh`、`user data`、`google ai maximize` 等目录名，或文件名像密钥、cookie、凭据的，一律不发送。**误拦的处理办法是把文件复制到别的目录**，不要改拦截规则。

## AI Studio 网页额度池

每个工具只有一个操作，用法差别靠字段。这个池靠程序操作网页，查不到剩余次数。

| 工具 | 实现 | 最后一次真实验证 | 档位 | 结果 | 已知限制或缺口 |
| --- | --- | --- | --- | --- | --- |
| `aistudio.generate` | 有 | 2026-12-23 | Pro、Ultra | 通过 19 次 / 共 38 次 | 验过的模型：Hydrogen（14 次 Pro）、3-flash-preview、3.8-flash（各 1 次 Pro）、Carbon（1 次 Ultra，Carbon 要 Ultra）；带本机文件验过 2 次（Pro）。联网搜索和 JSON schema 这两档没有单独的成功记录 |
| `aistudio.video` | 有 | 2026-12-23 | Ultra | 通过 2 次 / 共 3 次 | 只验过纯文字生成；**带参考图没有成功记录**。本人要先开「保存到 Google Drive」。固定 10 秒 |
| `aistudio.speech` | 有 | 2026-12-23 | Pro | 通过 6 次 / 共 8 次 | 单人 4 次、两人对话 2 次；一次最多约 11 分钟 |
| `aistudio.music` | 有 | 2026-12-23 | Pro | 通过 5 次 / 共 31 次 | 失败率高（26/31）；时长和歌词写在描述里 |
| `aistudio.transcribe` | 有 | 2026-12-23 | Pro | 通过 2 次 / 共 2 次 | 只验过区分说话人这一档；一次最长 8 小时，区分说话人 15 分钟 |
| `aistudio.image` | 有 | 2026-12-23 | Pro | 通过 2 次 / 共 13 次 | 文生图 1 次、带 1 张本机图改图 1 次；**多图融合没有成功记录**。失败率高（11/13） |

12-23 那个 Pro 账号间歇报 service is unavailable 或 permission denied，几分钟后恢复，同一时刻 Ultra 正常，上面几项的失败多半出在这里；没证实。

## AI Mode 池

| 工具 | 操作 | 实现 | 最后一次真实验证 | 档位 | 结果 | 已知限制或缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| `aimode.search` | `search` | 有 | 2026-12-23 | Ultra | 通过 3 次（其中 1 次指定 Carbon 模型） | 靠程序操作网页，查不到剩余次数；**Pro 账号没有记录** |
| `aimode.search` | `get` | 有 | 2026-12-23 | Ultra | 通过 2 次 | 只读回已有对话，不发问，不扣次数 |

## Flow Music 池

| 工具 | 操作 | 实现 | 最后一次真实验证 | 档位 | 结果 | 已知限制或缺口 |
| --- | --- | --- | --- | --- | --- | --- |
| `flowmusic.song` | `create` | 有 | 2026-12-26 | Plus、Member | 通过 3 次 / 共 5 次（正式服务上 1 次） | 一首 5 个积分；时长、速度只能写进提示词，不保证（一次要 20 秒给了 61.9 秒，一次正好 20.08 秒）。歌词和歌名也是随提示词交过去的，不保证逐字。失败的 2 次都是已修掉的毛病：一次是开发时自己把服务停了，一次是没认出制作人换了名字的生成工具。上线后在正式服务上用 Plus 账号补了一次干净的成功：22 秒出 20.08 秒纯音乐，扣 5 分，WAV 48 kHz 立体声能解开。Lyria 4 成功 2 次、Lyria 3.5 成功 1 次 |
| `flowmusic.song` | `remix` | 有 | 2026-12-26 | Member | 通过 2 次（正式服务上 1 次），网页对照 1 次 | 整首改编，Lyria 4。开发工作树：原曲 15.48 秒，约 38 秒生成 15.44 秒新版本。**正式服务上线后补了一次**：先 `create` 一首 15.56 秒竖琴纯音乐（46 秒，扣 5 积分），再 `remix` 成木琴版，55 秒出 26.4 秒新歌，`sourceClipId` 指向原曲，`tokensSpent` 60、365880 → 365820，`creditsSpent` 5、30490 → 30485，两头对得上；按这条对话的 `conversationId` 只读 `get` 一次，取回同一首、不扣积分。两首歌都解码为 48 kHz 立体声 WAV。Plus 号待测（当天掉了登录） |
| `flowmusic.song` | `extend` | 有 | 2026-12-27 | Plus | 工作树直连 1 次 | Lyria 4 延长 10 秒，32.76 秒完成。实扣 60 token，43.85 秒变 54.32 秒，前 39 秒波形相关性 0.997，新增段有声音 |
| `flowmusic.song` | `replace` | 有 | 2026-12-27 | Plus | 工作树直连 1 次 | Lyria 4 替换 12–22 秒，29.12 秒完成。实扣 60 token，总长不变，选区波形相关性 0.093，两侧超过 0.99。两首均解码为 48 kHz 立体声 WAV |
| `flowmusic.song` | `get` | 有 | 2026-12-26 | Plus、Member | 通过，没有失败 | 只读取回已经生成好的，不扣积分；按 `clipId` 和按 `conversationId` 两种入口、WAV 和 M4A 两种格式都验过，2–3 秒回。正式服务上也验过一次（M4A，余额不变） |
| `flowmusic.song` | `stems` | 有 | 2026-12-26 | Plus、Member | 通过 7 次 / 共 8 次（正式服务上 3 次） | 把一首已有的歌拆成 vocals / drums / bass / other 四条音轨，**不扣积分**（两个号的余额和用量流水都没动）。拆法没得选，`tracks` 只决定取回哪几条。音轨只有 M4A（48 kHz、AAC），`.wav` 地址是死链；四条的时长都和原曲一致。拆一次约 20 秒，按 `conversationId` 取回约 3 秒。能看到的歌就能拆，不限于这个账号自己做的。正式服务上两个号各拆通一次（30.2 秒和 20.24 秒的歌，`creditsSpent` 都是 0，八条 M4A 都能解码、时长和原曲一致），按 `conversationId` 加 `tracks` 取回一次 2.4 秒、只下指定的两条。唯一失败的一次是**一首以前拆过、音轨又被删掉的歌**：Flow Music 对一首歌只留一份拆分结果，再拆只回同样的编号，删了就取不回来，现在报 `NO_STEMS` 并写明原因 |

改编和裁剪（`recipes` + `audio__render_edit`）网页上有，还没做。
**别用 `GET /__api/stems/clip/<编号>`**：它一次回四条音轨的 base64，但每调一次扣 10 个 token（约 0.83 积分），已经拆过的歌也照扣。

## Flow 池

每个工具只有一个操作。点数能读到实数；生成靠程序操作网页。

| 工具 | 实现 | 最后一次真实验证 | 档位 | 结果 | 已知限制或缺口 |
| --- | --- | --- | --- | --- | --- |
| `flow.video` 首尾帧、`flow.image` 参考图 | 有 | 2026-12-27 | 未实测 | 仅离线 | 模拟上传、使用权弹窗、帧位置复述和花点上限。首尾帧只给智能体指令，不保证精确锁定 |
| `flow.video` | 有 | 2026-12-26 | Pro、Ultra | 通过 8 次 / 共 11 次（两套界面各跑通；正式服务上 4 次） | 一次多段只在旧界面验过（两段）；11 秒起要 Ultra。失败的 3 次都是已修掉的毛病：一次界面没认出完成，一次参数核对把我们自己发出去那句话当成了智能体的复述，一次是智能体只复述参数就结束、没问点数（Flow 侧，没花点）。正式服务上两个号各 3 秒 360p 跑通一次，都是 640×360、3000 毫秒、带声音，各扣 3 点；上线后又在正式服务上跑了 Ultra 3 秒 720p（1280×720，36 秒，扣 9 点）和 Pro 3 秒 360p（31 秒，扣 3 点） |
| `flow.image` | 有 | 2026-12-26 | Pro、Ultra | 通过 4 次 / 共 5 次（两套界面各跑通，都是 0 点；正式服务上 1 次） | 一次一张；每日图片额度的数字 Google 不公布；一次失败是界面没认出完成（已修）。正式服务上 Pro 号跑通一次：1344×756 JPEG，`creditsCharged` 是 0 |
| `flow.upscale` | 有 | 2026-12-26 | Pro、Ultra | 通过 5 次 / 共 6 次（正式服务上 2 次） | 360p→720p（Pro，0 点）、720p→1080p（Ultra，0 点）、720p→4K（Ultra，95 秒，实扣 50 点，3840×2160）各一次；Pro 要 4K 时菜单里没有这一档，当场拒绝、没花点。正式服务上补了两次：Ultra 指名 1080p、`maxCredits` 给 0，39 秒出 1920×1080，扣 0 点；Pro 不填档位，自动取最便宜的 720p，32 秒出 1280×720，扣 0 点；Pro 指名 4K 在**发送前** 0.5 秒报 `FLOW_TIER_REQUIRED`，没开浏览器 |
| `flow.edit` | 有 | 2026-12-26 | Ultra | 通过 2 次 / 共 3 次（正式服务上 2 次） | 开发工作树一次：3 秒 360p 的片改成「把杯子换成深蓝色的」，93 秒出片（生成 63 秒），1280×720、3000 毫秒、带声音，扣 9 点。**正式服务上线后补了两次**：`maxCredits` 给 5 的那次在**发送前** 2 秒就报 `FLOW_COST_TOO_HIGH`（按 3 点/秒估 9 点），没开浏览器、没花点；真改那次 77 秒出片（生成 46.1 秒），1280×720、3000 毫秒、带声音，扣 9 点（9919 → 9910），`versions` 变成 3，取第 30 帧核对，白纸船确实变成深蓝色，木碗和镜头没动。这一次智能体只问了点数、没有复述参数，照旧按点数把关。**Flow 不另存新作品，是给原作品加一个版本**（编号不变，媒体库图块写「2 个版本」）。**不收 `resolution`**：问过智能体，它明说不支持手动指定，一律按 3 点/秒（720p）收。**不收 `veo-3.1-lite`**（按段计价，改片也没实测过）。**Pro 号（旧界面）没跑过**，那个账号 2026-12-26 晚掉了登录 |
| `flow.extend` | 有 | 2026-12-26 | Ultra | 通过 2 次 / 共 3 次（正式服务上 1 次） | 开发工作树两次：3 秒 360p 的片延长 3 秒，101 秒出片（生成 57 秒），1280×720、9000 毫秒、带声音，扣 9 点，取第 1 秒和第 7.5 秒的帧核对，纸船确实接着向右漂到快出画；另一次是**上限拦截的实测**，`maxCredits` 给 6，确认框读出 9 点，按拒绝，余额一点没动。**正式服务上线后补了一次**：3 秒 360p 的片延长 3 秒，85 秒出片（生成 57 秒），`creditsCharged` 9（9928 → 9919）、`versions` 2、成品 1280×720、6000 毫秒、带声音，取第 5 秒的帧核对，纸船确实接着向右漂。时长档 3–10 秒是 Flow 自己「延续镜头」滑块上读到的（Ultra 号）。其余限制同 `flow.edit` |
| `flow.video` 的参考图 | 有 | 2026-12-26 | Pro、Ultra | 通过 2 次 / 共 2 次（都在正式服务上，上传步骤修好之后） | 两个号各 3 秒 360p 带 1 张参考图：Pro 整个 69 秒（生成 39.1 秒）扣 3 点，Ultra 整个 72 秒（生成 38.9 秒）扣 3 点，都是 640×360、3000 毫秒、带声音；智能体的复述里都带上了「以附带的图片为参考」，取第 15 帧核对，画面确实跟着参考图走。只验过 1 张图，2～3 张和 9:16 没验过。在这之前上传一直失败：素材行在上传途中就列出来了（名字叫「正在上传 …」），代码抢着按，按不动，报 `FLOW_UPLOAD_FAILED`，已修。首次上传要账号本人同意的「此图片的使用权」窗口两个号都已经同意过，**新账号还会弹一次**，服务不代点，报 `CONSENT_REQUIRED` |

点数读取（`quota.status` 里的 Flow 实数）：两个账号 2026-12-26 都读通，发送前后各读一次能算出实际扣点。超过 `maxCredits` 的拒绝：正式服务上验过**发送前**按价目表就拒的那条（5 秒 720p 约 15 点、上限 14，2 秒内拒绝，没发送）；**确认框里**读出点数再按拒绝的那条在开发阶段验过（上限 1、确认框写 3 点），上线后没有再验——价目表准确时，发送前那道关总是先拦下，确认框那道只在 Flow 报价高于价目表时才轮得到。余额不够时的拒绝只有离线测试：两个账号的点数都远超最便宜的请求，真发测不出来。

## Notebook 池

[使用和取件](notebook.md)。以下为 Node 集成的离线验证，真实账号联调另验。

| 工具 | 操作 | 离线覆盖 |
| --- | --- | --- |
| `notebook.manage` | list、create、get | 账号选择、笔记本列表和详情 |
| `notebook.sources` | list、addText、addUrl、addFile、batch、addDrive、checkDrive、syncDrive | 来源状态、网址和文件限制、临时副本、批量逐项调用与绑定、Drive 来源编号和跳过同步 |
| `notebook.ask` | 提问、当前会话追问 | 来源、引用定位、任务去重和历史 |
| `notebook.studio` | audio、slides、report、video、mindMap、infographic、list、get | 进度、中断、只读取件、跳过下载、M4A、WAV、PDF、PPTX、Markdown、MP4、JSON 和图片校验 |

## 还没补上的空白

- `podcast.generate`：Google 端问题，本机已关闭，没有过成功。
- `aistudio.video` 带参考图、`aistudio.image` 多图融合、`aistudio.generate` 的联网搜索和 JSON schema：都已实现，没有真实成功记录。
- `aimode.search` 在 Pro 账号上没跑过。
- `flow.upscale` 的 `2K` 这一档代码里认，但两个号的下载菜单里都没出现过，没验过。
- `flow.video` 的参考图只验过 1 张图、16:9：2～3 张一起传、9:16 还没验过。新加的账号第一次上传仍要本人对「此图片的使用权」同意一次。
- Flow 的低优先级 Veo 还没有做。编辑和延长已经做了（`flow.edit`、`flow.extend`），走成片编辑器的「Edit in chat」交给智能体，有花点确认；**编辑器自己那个提示框和「延续镜头」模式会直接改片扣点、不弹确认框**（2026-12-26 实测，3 秒 360p 扣 3 点），服务两条都不走。
- `flow.edit`、`flow.extend` 只在 Ultra 号（新界面）上跑过，Pro 号（旧界面）没跑过：旧界面上有没有「Edit in chat」这个按钮没人核过。两个工具都不收 `veo-3.1-lite`，Veo 能不能改片没实测过。
- `image.edit`、`image.blend`、`analyze.followUp` 这三个操作 2026-12-26 已在 `personal` 上登记开通，并在正式服务上各跑通一次。另一个账号还没登记，要开通执行
  `node src/accounts-cli.js accept <账号> gemini.image edit --record <验收记录号>`（`blend`、`gemini.analyze followUp` 同理）。
