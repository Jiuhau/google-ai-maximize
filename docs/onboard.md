# 本地 Gemini 账号管理

在仓库根目录使用 Node.js 24.14+，先运行 `npm ci`。账号管理命令和服务使用同一数据目录（`GAM_HOME`，默认是本地应用数据目录下的 Google AI Maximize）。建议使用当前 Windows 用户专有的数据目录，确保其他用户没有读写权限。文件包含本地绑定摘要和浏览器选择信息，请勿公开、共享或提交到 Git。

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

## 启停与优先级

```powershell
node src/accounts-cli.js enable work
node src/accounts-cli.js disable work
node src/accounts-cli.js prioritize work
```

enable 和 disable 仅修改账号入口开关，prioritize 将指定账号移至配置首位，其余账号的相对顺序保持不变。所有操作保留现有验收白名单和未知字段。未配置别名、重复绑定、历史归属冲突、文件异常或并发写入会拒绝。初始化和修改使用服务共用的 SQLite 排他锁，并以当次配置快照核对冲突，临时文件采用独占创建和原子替换。其他外部编辑器不参与该锁，请勿同时编辑配置文件。Windows 上权限继承自数据目录的 ACL；在 POSIX 系统上新文件请求 0600 权限。

完成管理后可按项目正常方式启动服务。启用仅表示允许网关考虑此账号。真实调用仍依赖已验收操作（verified）、实际能力、当前身份、额度、无额外收费、待核对状态以及服务池和工具开关。只读探测不能证明原生功能、独立扣量或费用归属，因此本入口不会添加或修改 verified。即使 check 显示账号资格可用，服务执行时仍须重新核实。

常见不可用原因：

- Disabled：账号入口关闭。
- No verified operation available：没有已验收且当前可用的操作。
- Paid fallback is enabled or unverified：额外费用状态不安全或不明确。
- Quota exhausted：至少一个适用用量窗口已耗尽。
- Previous submission needs reconciliation：有结果未知的提交，需先依照 [账号维护说明](accounts.md) 核实。
- 身份不匹配、登录或权限失败：检查目标浏览器和账号，保留既有绑定；更换账号用新的别名。

当前管理入口已通过离线假适配器测试。真实浏览器权限、身份及额度读取仍需在用户自己的环境中验证。项目既有账号读取器对未知配置字段采用严格校验，管理入口保留这些字段；若服务报告配置格式错误，请结合对应版本的账号格式处理。
