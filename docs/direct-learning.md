# 直连学习工具

`gemini.learning` 在 `transport=gemini-webapi` 账号上走 SDK。每次调用在新会话里发送一条消息，消耗订阅额度。

| `operation` | 字段 | 结果 |
| --- | --- | --- |
| `quiz` | `requestId`、`prompt`，可选 `questionCount`（默认 5，上限 50）、`questionTypes`（默认单选）、`difficulty`、`language` | `questions`：`questionId`、`type`、`stem`、`options`、`answer` |
| `flashcards` | `requestId`、`prompt`，可选 `cardCount`（默认 10，上限 100）、`language` | `cards`：`cardId`、`front`、`back` |
| `storybook` | `requestId`、`prompt`，可选 `pageCount`（上限 10）、`ageRange`、`language` | `pages`：`index`、`text`、`imageRef`，插图作为任务产物 |
| `get` | `learningId` | 按生成时的类型重新取件，不重新生成，不用单独 `accept` |

命令示例见[字段表](cli-tools.md#geminilearning)。

结果另含 `learningId`，并附一个同名 JSON 产物。不支持 `inputRefs`、`sourceRefs`。

- 测验和卡片用提示词要求 JSON，本地解析。故事书使用 Google 的 Storybook Gem（`storybook`）。三种都没有对应的网页工具编号（网页「学习辅导」是对话式辅导，不是测验或卡片），`Auto` 固定用网页默认的「自动」模式。
- 发送前检查额度和超额扣费开关，`requestId` 不可复用。回复丢失时保持未决并阻止该账号的新提交，不重发。
- 回复已收到但结构不符（含题数、页数不符，插图下载失败）时任务失败，错误码 `UNUSABLE_REPLY`，附 Gemini 原话；原话是拒绝、当日上限或容量不足时分别报 `REFUSED`、`TOOL_LIMIT`、`CAPACITY_BUSY`（见[错误码](runtime.md#失败错误码)）。额度已扣，换 `requestId` 才能再试；只有 `TOOL_LIMIT` 会让该账号的这个工具避开 24 小时。
- 本工具是[直连媒体层](direct-media.md)的一个功能模块（`direct/features/learning.py`、`src/gemini/direct/learning.js`）。回复正文和插图都以文件交给 Node，插图取 1024 像素版本。回复流中断但已给出会话 ID 时，与图片一样只读回读确认。
- 启用前按操作分别执行 `accounts-cli.js accept <别名> gemini.learning <operation> --record <编号>`。

2026-12-22 用订阅账号经完整服务链路各验收一次，超额扣费保持关闭（接入媒体层之前的实现）：5 题测验 8 秒，5 张卡片 6 秒，3 页故事书 78 秒（3 张插图）。5 小时额度：测验 98→97%，卡片无可见变化，故事书 97→94%。更长的故事书未实测。

离线测试为 `direct/test_learning.py` 和 `test/direct-learning.test.js`。
