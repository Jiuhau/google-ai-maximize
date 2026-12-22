# Gemini 对话排障

本页只讲网页账号（BrowserSkill 操作网页）。订阅直连账号见[对应说明](direct-sdk.md)。

## 无浏览器连接的本地检查

以下命令仅检查程序版本、公开帮助及合成页面测试。无需登录、开启服务或提供账号参数。

```powershell
node --version
bsk --version
bsk evaluate --help
bsk fill --help
bsk click --help
bsk cooperate sync --help
node --test test/provider.test.js test/pool-chat-recovery.test.js
```

Node 需要 24.14 或以上。本轮核对本机 BSK 0.7.0 帮助、同版官方技能、MCP 协议及扩展源码。官方资料位于 Tencent/BrowserSkill 的 `cli-v0.7.0` 标签，主要依据为 `docs/mcp.md`、`crates/bsk-cli/skill/references/cooperation.md` 和 `apps/extension/src/tools/evaluate.ts`。

- 官方支持在 Agent Window 自己的标签使用 `fill`、`click`、`read`、`evaluate`。普通 DOM 操作应优先采用明确的目标与业务事实守卫。任意脚本执行还受观察、共享控制和标签归属约束。扩展源码明确拒绝在用户窗口标签上运行 evaluate。
- 导航或用户介入后需要新的同步回执。一个观察中的元素引用不能用于新的文档。使用同一 MCP 会话，通过 `observe`、`sync` 获得当前 context 与 observation，再进行操作。
- 对话保留已受支持的 guarded evaluate 路径，以便在同一页面脚本内核对哈希身份、URL、前一轮内容指纹、草稿、模式及按钮，再执行写入。直接改用独立 fill/click 尚缺少等效的身份与会话瞬时校验，包括后台标签元素变化的实测。脚本权限被拒时立即失败，不尝试其它工具。
- 官方允许 `sync_after` 进行只读同步，但同步失败无法确定先前写操作的结果。本实现单独同步与读取，权限拒绝、未知效果或断线后不自动再次提交。

## 定位失败阶段

错误中只使用静态阶段名和动作名，不输出页面正文、邮箱、提示词或原始浏览器异常。以下是可能出现的阶段。

| 阶段 | 操作 | 核对方向 |
| --- | --- | --- |
| session / open-page | start / create | 连接、隔离后台窗口及标签是否获授权 |
| probe | observe / sync / evaluate | 首页模式、账号身份及读取权限 |
| compose | observe / sync / evaluate | 当前对话、编辑器及草稿状态 |
| check-submit | observe / sync / evaluate | 无副作用的提交前检查，按钮或页面不符提前失败 |
| submit | observe / sync / evaluate | 发送前持久化尝试记录，仅 evaluate 派发前写入 |
| conversation-path | observe / sync / evaluate | 导航后重新核对账号与允许的会话路径 |
| reply / recover-reply | observe / sync / evaluate | 稳定回复、实际模式、提示词与上轮指纹 |

`permission_denied` 表示 BrowserSkill 拒绝该阶段的操作。它可能来自会话、标签归属、共享控制或其它授权检查。仅凭旧版的 attempt 文件不能判断拒绝发生在提交还是导航后的读取。权限问题应由操作者通过正式 BrowserSkill 授权流程排查，本地代码不改变权限。

## 回执与断线恢复

提交前的本地记录与远端会话绑定是独立文件。发送前失败可由调用层标为 `notStarted`；尝试记录已写而未得到明确结果时保留 `unknown`，禁止重发。新建任务只有在授权账号下观察到合法会话路径后才存远端 ID。

适配层提供 `createReceipt(home, taskId).read()`，核对原始尝试记录与绑定记录。重复绑定到同一 ID 可以恢复，冲突或损坏会失败。回执不包含聊天文本。新会话尚未取得远端 ID 时，不能自动猜测或搜索候选历史。

`recoverChatReply(session, account, originalInput, model, receipt, signal)` 是显式的只读恢复入口。调用者需要在已有授权和账号锁内传入原任务、原模式与本地回执。它仅打开已绑定会话，核对身份、最后问题、原父轮指纹（续聊）及完成回复；两次连续观察得到相同答案指纹才返回。不会调用提交或尝试记录回调。当前外层网关仍使用既有的离线待核对流程，尚未注册该恢复入口。缺少远端 ID、回复不完整或无法取得权限时保留待核对状态。

## 验证范围

本轮只做离线合成页面测试，覆盖两轮对话自动回读、提交权限拒绝、防重、断线后从本地回执只读恢复与冲突拒绝。真实 Gemini Apps 的发送、导航回读、模型选择、独立额度及收费状态仍需用户授权后的联测。能力开放继续受现有 verified 配置及实时资格检查约束。
