# 账号和旧命令参考

新用户运行 `gmax login` 即可。账号名只在本机区分 Google 账号。新账号默认启用，服务按当时的登录、能力、额度和扣费检查接受请求。无需停止服务、试发消息或登记记录编号。首个账号默认叫 personal。用 `gmax login work` 新增一个名叫 work 的账号。

## 第一次登录

在已连接 MCP 的 AI 客户端说「登录 Google AI Maximize」。有多个账号时先选本机名。按本机终端提示操作，密码和验证码只在 Google 页面输入。遇到条款或额外授权，由本人阅读并决定。关掉专用浏览器，等终端列出各池结果和下一步。全部登录成功后，AI 打开的窗口会在 30 秒后自动关闭，按任意键可立即关闭。部分成功或失败时窗口保留。手动运行 gmax login 后返回命令行。

换个对话也可以说「查登录状态和六个额度池」。助手可用 `assistant_guide` 的 `status` 查询本机统计，无需再调用 `account_login`。只有明确要求登录时才打开登录窗口。

| 状态 | 含义 |
| --- | --- |
| 已配置 | 本机有账号配置，尚无近期只读核验结果。AI Studio 登记和条款确认不能证明当前能生成。 |
| 已实核 | 最近 30 分钟内登录时通过该池只读检查。提交前仍要检查账号、权限、额度和额外扣费。 |
| 需授权 | 需要本人登录、选择同一账号或决定是否接受条款。 |
| 不明 | 校验中断、未接入或未取得可靠结果，请按终端提示核对。 |
| 已停用 | 账号、额度池或相关工具已关闭。登录保留原开关。 |

Notebook 沿用已启用的直连账号，不单独登记。首次可以说「查 Notebook 用量」或「列出我的 Notebook 笔记本，不新建」。旧账号页面读不到唯一地址时会报 `GOOGLE_EMAIL_UNAVAILABLE`，请检查页面加载后用原账号只读核对。明确发现绑定不符会报 `BINDING_CHANGED`。两种情况都会停下，不会自动重登或换号。

其他例子有「让 Gemini 用三句话解释彩虹」「用 AI Mode 查月食的成因，列出来源」「用 Flow 画一张水彩山景，只用每日图片额度」「查 Flow Music 还剩多少积分，先别生成」「用 AI Studio 免费额度写一句春游邀请」。生成请求会使用对应额度。

## 常用开关

- `gmax pool gemini off` 关闭整个 Gemini 池，`gmax tool gemini.chat off` 单独关闭对话。换成 on 重开，池开关不改变单项偏好。
- `gmax tools --available` 检查当前能调用的任务工具。MCP 清单也包含还没完成登录或授权的工具。
- `node src/accounts-cli.js list` 查看登记。以下维护命令从项目根目录运行。旧账号文件的操作记录、池顺序和停用状态保留。旧版本无法区分从未登记和主动撤销，已有局部登记的账号沿用原范围。
- 另行调整账号范围时，`flow-on`、`flowmusic-on`、`aimode-on` 后写完整账号列表，例 `node src/accounts-cli.js flow-on personal work`。对应的 `flow-off`、`flowmusic-off`、`aimode-off`、`aistudio-off` 关闭该池的账号接入。登录跳过 AI Studio 后可运行 `node src/accounts-cli.js aistudio-setup personal`，这一维护命令还会处理上传声明及测试生成。

## 仅限兼容旧配置

以下是原来的手动维护命令，日常安装和登录都跳过这一节。修改账号信息前先停服务。`direct-add` 只适用于历史上已保存会话但从未登记的账号。旧 `accept` 和 `revoke` 保留为逐账号逐操作的登记和撤销命令，`accept` 仍需旧记录。普通开关直接用上面的 `gmax`。旧的 `.\direct-check.cmd --verify` 会发送最多两轮消息并消耗额度。

    node src/accounts-cli.js direct-check alpha
    node src/accounts-cli.js direct-add alpha
    node src/accounts-cli.js check alpha
    node src/accounts-cli.js list

    node src/accounts-cli.js accept alpha gemini.chat new --record local-validation
    node src/accounts-cli.js accept alpha gemini.chat continue --record local-validation
    node src/accounts-cli.js enable alpha
    node src/accounts-cli.js disable alpha
    node src/accounts-cli.js revoke alpha gemini.chat new

Creating a scheduled task needs Google Tasks connected to Gemini on that account. `node src/accounts-cli.js tasks-connect alpha` guides the owner through that optional consent in the dedicated browser and verifies it without sending anything to Gemini (see [first-use preparation](accounts.md#首次使用前的准备)). `node src/accounts-cli.js tasks-reset alpha` forgets a recorded `TASKS_NOT_CONNECTED`; the service may keep running.

An expired session is re-read headlessly from the account's own dedicated browser profile, before any request is sent. An account qualifies when its profile holds the registration that interactive login created (`browser.json`) or its vault says it signed in that way. Accounts configured with hand-entered credentials and no profile report `LOGIN_REQUIRED` instead. Close that account's dedicated browser windows, or the refresh reports the account as busy. If the profile session is itself signed out or belongs to another identity, the account stays at `LOGIN_REQUIRED` until the next interactive login.

A saved session is a copy. The browser keeps rotating its short-lived cookies (`__Secure-*PSIDTS`, `PSIDRTS`, `PSIDCC`), so the copy stops working after a while even though the profile is still signed in (observed 2026-12-22: the main session cookie unchanged, only those six differed, and a re-read needed no password). The re-read above covers this on the next probe, so no timer is used. Do not treat `LOGIN_REQUIRED` as a sign-out until the re-read has failed.

The direct adapter is loaded on demand. Existing browser accounts retain their original routing. If the independent SDK adapter or worker is missing, diagnostics report unavailability. Replacing the dedicated login with a different identity invalidates its binding.
