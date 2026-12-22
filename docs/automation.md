# Gemini Tasks 与云端计划接入

本页只讲网页账号（BrowserSkill 操作网页）。订阅直连账号见[对应说明](direct-tasks.md)。

本轮为离线开发，尚未取得 Gemini Apps 实际页面结构、账号能力和独立额度证据。agent.status、schedule.list 是候选实现，禁止据此直接开放工具。现有 BrowserSkill 授权拒绝必须由正常授权流程解决。

## 公开依据与选型

- Gemini Apps Help 17094507、17094196、19051148：独立 Task 入口、侧栏任务线程及状态图标、工作面板、Agent 的 Activity。独立任务线程与持续 Agent 会话不同，后者的多个运行实例不能通过线程 ID 唯一区分。
- Gemini Apps Help 17094710、16316416：Tasks 与 chat 有不同的计划能力，Scheduled 是官方导航。Tasks 的计划有 Active、Paused、Completed；暂停通过原生菜单执行。计划时间采用创建地点的固定时区，实际执行时刻可能延迟。
- Gemini Apps Help 18766567：部分已授权的浏览器和 Connected Apps 动作默认可自动执行。即使目标写着只读，也需要独立验证实际动作授权范围。
- 两份项目规格所列 MIT 参考项目的已核实功能集中于聊天、检索、媒体及会话操作，未提供适用的原生 Tasks、计划实现。此处独立使用项目现有 BrowserSkill readPage、身份校验与路由，不含第三方移植代码。

官方文档提供产品操作过程和用户可见状态，未公开稳定 DOM 结构、对象 ID 与计划接口。当前候选选择器仅依据文档可见语义和标准 HTML/ARIA，合成测试验证程序行为，真实布局仍需核对。若页面不能提供唯一可验证的链接、状态或账号身份，立即失败。

## 接入范围

| 操作 | 离线实现 | 开放条件 |
| --- | --- | --- |
| agent.status | 读取已绑定任务线程的原生侧栏状态。In progress 返回 running，Ready 和 Needs attention 保留原生状态并返回 unknown。 | 实测 Task 线程身份、状态图标、浏览器授权及账号能力。 |
| schedule.list | 从 Scheduled 的实际同账号链接进入，发现有明确状态区和详情链接的可见记录。 | 实测管理页布局、详情链接 ID 含义、列表覆盖范围与 chat/Tasks 类型。 |
| agent.start/confirmAction/provideInput/get/cancel | 拒绝。 | 原生任务提交、最小权限及无收费、动作级授权、工作面板证据和停止回读均待验证。 |
| schedule.create/get/history/update/pause/resume/delete | 拒绝。 | 原生类型、计划详情、版本、时区、下一次触发、暂停读回、逐次费用保障待验证。 |

候选读取不使用普通聊天作为替代。状态结果的 externalId 是实际链接里的线程 ID，externalRunId 为 null，stepsState 为 unknown。计划记录的 externalId 取自页面实际详情链接尾段，detailPath 保留真实同源路径，kind、timing、versionId 尚无法可靠读取，均为 null。timingState 为 unknown，包含 nextRunAt 和 lastRunAt 的未知性。Completed 是原生状态，不能视为已删除。列表覆盖记录在 coverage，complete=false；不能作为完整清单或下一页证明。不支持类型筛选、分页和删除历史。

## 显式绑定已有对象

供主窗的可信本地 CLI 管理入口集成，不新增模型可调用工具或 schema 字段。创建本地映射前要求操作员显式选择账号，服务端以该账号的已鉴权隔离会话执行读取。传入候选模块导出的函数、原有 ctx 和实际页面中的不透明 ID。

- 已有 Task 线程使用本地 CLI 绑定。先正常停止同一数据目录的服务，账号必须已启用且 agent.status 已验收。操作员从选中的原生任务线程地址取得不透明 ID，仅将 ID 本身通过 stdin 传给 CLI（PowerShell 示例 `Read-Host 'Task thread ID' | node src/agent-bind-cli.js <账号别名>`）。CLI 只读取所选账号的 app 侧栏，核对账号身份、唯一链接和可见任务状态，取得排他锁后存储本地映射。成功只返回本地 agentId 和状态。重复绑定同一对象复用本地 ID。调用 agent.status 时传入这个本地 ID，网关注入实际远端绑定。持续 Agent 会话中的各运行实例暂不能绑定。
- inspectScheduleBinding(ctx, externalId) 使用 schedule.list 的检查。操作员从该账号列表选中真实详情链接的 externalId；每次绑定重新读取原生列表，保存 accountId、externalId、detailPath、objectKind。主窗核实详情路径与远端对象 ID 对应后再分配本地 scheduleId。计划绑定目前只用来识别记录，缺少可靠版本与计划详情时禁止后续写入。
- 两个辅助函数本身不存储映射。已有 Task 绑定走本地 CLI，计划列表由现有网关保存；模型输入不得直接声明绑定或确认。

## 时区、授权与止损

automation-timing 的 verifyScheduleTiming(timing, state, nextRunAt) 使用现有 schedule.create 参数规则核对 IANA 时区、单次时间的偏移和下一计划时刻是否一致、周期当地时间/日期/星期/月日、暂停时下一次时间应为空。它只能在真实详情读取器提供已核实的计划数据后用于校验，无法证明远端夏令时重复时刻策略或实际运行时刻，也不会自行安排本地定时任务。本轮缺乏该详情读取器，list 不推算计划时区与下一次时间。

所有外部写入保持关闭，包括调用者携带 ctx.confirmed===true 的情况。后续写操作必须通过可信 CLI 对本次具体动作的确认，在提交前同步 beforeSend() 再 markAttempt()，验证真实绑定、版本、操作可用性及适用授权。暂停经远端状态回读后才能报告成功，暂停未来计划与结束当前运行实例分别核对。当前没有安全可用的自动暂停路径；操作员可在 Gemini 的 Scheduled 页面打开对应计划并从原生 More 菜单暂停，再检查 Paused 状态。已运行任务仍应从其工作面板或 Activity 单独检查。

## 验证

Node 24，npm ci 后运行 node --test test/pool-automation*.test.js。测试在内存中执行实际 readPage 序列化函数，无浏览器、登录态、生成、真实调用或收费。正例是合成标准语义页面；反例覆盖身份、账号与链接不符、普通聊天、无确认以及明确确认但能力未实作、过期、未验证、未知时区或计划规则冲突。真实能力验证、额度归属与本地绑定入口接入仍由后续任务完成。
