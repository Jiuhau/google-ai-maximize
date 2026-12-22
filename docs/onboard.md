# 本地 Gemini 账号管理

本页只讲网页账号（BrowserSkill 操作网页）。订阅直连账号见[对应说明](direct-accounts.md)。

在仓库根目录使用 Node.js 24.14+，先运行 `npm ci`。账号管理命令和服务使用同一数据目录（[默认规则](../README.md#数据目录)，`GAM_HOME` 优先）。建议使用当前 Windows 用户专有的数据目录，确保其他用户没有读写权限。文件包含本地绑定摘要和浏览器选择信息，请勿公开、共享或提交到 Git。

## 绑定与查询

1. 安装并连接受支持的 BrowserSkill CLI 和扩展，确认 `bsk` 在 PATH 上、守护进程已启动。通过 `bsk browsers` 在本机确认唯一浏览器选择。
2. 在该浏览器手动登录 Gemini Apps，核实账号和用量页。多账号时，从目标页面地址中的 `/u/数字/` 确认 profile；无此路径时省略 profile。不要猜测序号。
3. 正常停止同一数据目录的服务，再运行以下命令（示例别名可自行替换）：

   ```powershell
   node src/accounts-cli.js add work --browser "<唯一标签>" --profile 0
   node src/accounts-cli.js check work
   node src/accounts-cli.js list
   ```

   add 自动探测并保存身份绑定摘要，新账号默认关闭，验收白名单为空。若探测或绑定失败，不新增账号。无需手工复制账号身份。check 每次重新只读探测，核对身份、额度和费用状态；不修改账号配置。两者使用现有独立后台浏览器会话，探测限时 20 秒，另有适配器关闭流程。不会触发内容生成、登录、购买或修改网页设置。出现 BrowserSkill permission_denied 时，请先检查正常授权与连接，命令不会尝试绕过限制。

   list 按当前优先级列出别名和入口状态，无浏览器访问。add/check 成功时展示已核实的 5 小时及周剩余额度百分比、可得的刷新时间、采样时间，以及账号资格或具体不可用原因。未知额度不会猜测，身份摘要、邮箱和浏览器标签不会写入命令输出。

## 逐项验收登记

check 返回每项工具操作的 `implemented`（本版本存在执行处理器）、`entryVisible`（原生网页入口可见）、`eligible`（当前账号和操作满足只读资格）、`acceptance`（登记来源）和 `callable`（登记、账号开关及当前探测条件均满足）。没有可信额度或费用证据时，入口探测可能跳过。原生入口只表明候选功能，已有对象上的操作还需调用时检查对象、版本与具体动作。服务运行后的最终清单以 tools --available 为准。

在服务停止、账号本人已有对应操作的独立验收记录时，运行以下命令。记录编号使用不含个人信息、凭据或内容的简短标识（字母、数字、点、下划线和连字符）。

```powershell
node src/accounts-cli.js accept work gemini.chat new --record "<独立验收记录编号>"
node src/accounts-cli.js check work
node src/accounts-cli.js revoke work gemini.chat new
```

accept 先只读核对身份、两窗口余量、费用、原生入口和处理器。仅具备资格的操作可进入真人交互确认，需核对独立记录涵盖该账号及该具体操作的原生行为、独立扣量、专项额度、无额外费用，并输入终端显示的随机确认短语。登记覆盖该具体操作的正常输入范围，后续仍需遵守各项输入、对象和一次性授权限制。确认完成后重新探测，任何不确定或中断均保持关闭。登记标记为用户登记的验收结论，服务没有替用户执行实测。无独立记录时取消登记，继续使用 check 诊断。

revoke 离线删除该账号的具体操作登记及白名单，无需访问浏览器。新账号的白名单只有存在匹配账号绑定和操作的登记时才有效，单独填写 verified 不会启用。已有旧版白名单显示 legacy-config，保留历史兼容行为；首次 accept 转入登记管理，其他旧条目需重新逐项登记。数据目录由本机用户控制，登记机制依赖该目录的访问权限，用户应通过终端命令维护。

## 启停与优先级

```powershell
node src/accounts-cli.js enable work
node src/accounts-cli.js disable work
node src/accounts-cli.js prioritize work
```

enable 和 disable 仅修改账号入口开关，prioritize 将指定账号移至配置首位，其余账号的相对顺序保持不变。所有操作保留现有验收白名单和未知字段。未配置别名、重复绑定、历史归属冲突、文件异常或并发写入会拒绝。初始化和修改使用服务共用的 SQLite 排他锁，并以当次配置快照核对冲突，临时文件采用独占创建和原子替换。其他外部编辑器不参与该锁，请勿同时编辑配置文件。Windows 上权限继承自数据目录的 ACL；在 POSIX 系统上新文件请求 0600 权限。

完成管理后可按项目正常方式启动服务。启用仅表示允许网关考虑此账号。真实调用仍依赖已验收操作（verified）、实际能力、当前身份、额度、无额外收费、待核对状态以及服务池和工具开关。只读探测不能证明原生功能、独立扣量或费用归属，所以验收登记需要独立记录与终端确认。即使 check 显示账号资格可用，服务执行时仍须重新核实。

常见不可用原因：

- Disabled：账号入口关闭。
- No verified operation available：没有已验收且当前可用的操作。
- Paid fallback is enabled or unverified：额外费用状态不安全或不明确。
- Quota exhausted：至少一个适用用量窗口已耗尽。
- 「暂不接新的生成」：有结果未知的提交，需先依照 [账号维护说明](accounts.md) 核实。
- 身份不匹配、登录或权限失败：检查目标浏览器和账号，保留既有绑定；更换账号用新的别名。

当前管理入口已通过离线假适配器测试。真实浏览器权限、身份及额度读取仍需在用户自己的环境中验证。项目既有账号读取器对未知配置字段采用严格校验，管理入口保留这些字段；若服务报告配置格式错误，请结合对应版本的账号格式处理。

## 调用与取消

完成登记和 enable 后正常启动服务，再用同一数据目录的终端开启所需池与工具。例如仅在 gemini.chat.new 已登记且 tools --available 显示该操作时：

```powershell
node src/main.js pool gemini on
node src/main.js tool gemini.chat on
node src/main.js tools --available
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
@{accountId='work'; operation='new'; requestId=[guid]::NewGuid().ToString(); prompt='<本人确认的输入>'} | ConvertTo-Json -Compress | node src/main.js run gemini.chat -
node src/main.js get "<返回的任务 ID>"
node src/main.js cancel "<返回的任务 ID>"
```

实际调用经过既有任务准备、执行、实时资格复核和回执保护。取消由任务服务处理，外部提交可能已发生，须按未决提交说明核实。需要额外人工授权的操作仍使用原有一次性授权流程。上述调用示例会产生真实任务，请在完成独立验收后由本人选择执行。
