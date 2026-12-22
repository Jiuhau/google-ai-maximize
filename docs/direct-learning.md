# 直连学习工具

`gemini.learning` 在 `transport=gemini-webapi` 账号上走 SDK。每次调用在新会话里发送一条消息，消耗订阅额度。

| `operation` | 字段 | 结果 |
| --- | --- | --- |
| `quiz` | `requestId`、`prompt`，可选 `questionCount`（默认 5，上限 50）、`questionTypes`（默认单选）、`difficulty`、`language`、`model` | `questions`：`questionId`、`type`、`stem`、`options`、`answer` |
| `flashcards` | `requestId`、`prompt`，可选 `cardCount`（默认 10，上限 100）、`language`、`model` | `cards`：`cardId`、`front`、`back` |
| `storybook` | `requestId`、`prompt`，可选 `pageCount`（上限 10）、`ageRange`、`language`、`model` | `pages`：`index`、`text`、`imageRef`，插图作为任务产物 |

结果另含 `learningId`，并附一个同名 JSON 产物。不支持 `inputRefs`、`sourceRefs`。

- 测验和卡片用提示词要求 JSON，本地解析。故事书使用 Google 的 Storybook Gem（`storybook`）。
- 发送前检查额度和超额扣费开关，`requestId` 不可复用。回复丢失时保持未决并阻止该账号的新提交，不重发。
- 回复已收到但结构不符（含题数、页数不符，插图下载失败）时任务失败，提示 `unusable`。额度已扣，账号不受阻，换 `requestId` 才能再试。
- 插图下载是最小实现（`direct/learning.py` 的 `illustrations`），集成时改用 direct-media 公共层。取 1024 像素版本，合计上限 5 MB。
- 启用前按操作分别执行 `accounts-cli.js accept <别名> gemini.learning <operation> --record <编号>`。

2026-12-22 用订阅账号经完整服务链路各验收一次，超额扣费保持关闭：5 题测验 8 秒，5 张卡片 6 秒，3 页故事书 78 秒（3 张插图）。5 小时额度：测验 98→97%，卡片无可见变化，故事书 97→94%。更长的故事书未实测。

离线测试为 `direct/test_learning.py` 和 `test/direct-learning.test.js`。
