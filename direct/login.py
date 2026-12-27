"""Interactive enrollment only. Never take credentials from arguments, pipes or env."""

import argparse
import asyncio
import contextlib
import getpass
import json
import os
import sys
import subprocess
import tempfile
import time
import warnings
from datetime import datetime, timezone
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import dedicated_browser as browser
import login_pools as pools
from vault import Failure, Vault, default_home, shared_file

HISTORY_LIMIT = 100

REASONS = {
    "ENROLL_FAILED": "请检查网络和本机安装，重新运行 gmax login。",
    "ACCOUNT_BUSY": "账号仍被占用。请关闭遗留的专用窗口，等当前任务结束后重试。",
    "LOGIN_REQUIRED": "没有检测到 Google 登录。请重试，在专用窗口登录 Google 并等 Gemini 加载完成。",
    "BINDING_CHANGED": "无法确认是原账号。请核对 Google 账号，无法核实时请用新别名登记。",
    "VERIFICATION_REQUIRED": "Google 要求验证。请重试并在专用窗口完成人机验证。",
    "BROWSER_UNAVAILABLE": "无法打开或读取专用浏览器。请检查 Chrome 安装和网络后重试。",
    "INVALID_PROFILE": "专用浏览器目录无效。请核对别名和数据目录。",
    "INVALID_PROXY": "代理地址无效。请检查 GAM_PROXY 后重试。",
    "ACCOUNT_UNAVAILABLE": "该账号暂时不能用 Gemini。请检查 Google 账号权限。",
    "STATUS_UNAVAILABLE": "读不到 Gemini 模型列表。请检查网络和账号权限后重试。",
    "READ_FAILED": "只读校验失败。请检查网络后重试。",
    "SAVE_FAILED": "无法保存会话。请检查本机数据目录的空间和写入权限。",
    "INTERRUPTED": "登录中断或尚未结束。请检查专用窗口和终端，已退出时重新运行登录命令。",
    "CHECK_FAILED": "未能完成校验。请检查网络和专用浏览器后重试。",
}


def say(text):
    print(text, file=sys.__stdout__, flush=True)


class Attempt:
    """Replace a safe checkpoint before each step, even if the console is closed abruptly."""
    def __init__(self, vault):
        self.vault = vault
        self.path = vault.path.with_suffix(".login.json")
        self.started = time.time_ns()
        self.stage = "准备登录"
        self.errors = {}

    def record(self, code, reason, *, final=False):
        data = dict(time=datetime.now(timezone.utc).isoformat(), account=self.vault.account,
                    stage=self.stage, code=code, reason=reason)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=self.path.parent, delete_on_close=False,
                                         mode="w", encoding="utf-8") as tmp:
            json.dump(data, tmp, ensure_ascii=False)
            tmp.close()
            shared_file(lambda: os.replace(tmp.name, self.path))
        if final:
            history = self.path.parent / "login-history"
            if history.is_symlink() or history.is_junction():
                return
            history.mkdir(exist_ok=True)
            with (history / f"{self.started}.json").open("w", encoding="utf-8") as log:
                json.dump(data, log, ensure_ascii=False)
            # Only trim records named by this command, never follow a redirected directory.
            records = sorted(p for p in history.glob("*.json")
                             if p.stem.isdecimal() and len(p.stem) == 19)
            for old in records[:-HISTORY_LIMIT]:
                with contextlib.suppress(OSError):
                    old.unlink()

    def step(self, stage, message):
        self.stage = stage
        self.record("INTERRUPTED", REASONS["INTERRUPTED"])
        say(message)

    def failed(self, error, name=None):
        code = error.error["code"] if isinstance(error, Failure) else (
            "INTERRUPTED" if isinstance(error, KeyboardInterrupt) else "CHECK_FAILED")
        if code not in REASONS:
            code = "CHECK_FAILED"
        reason = REASONS[code]
        if name in ("aimode", "flow") and code == "LOGIN_REQUIRED":
            reason = f"{pools.LABELS[name]} 没有接受本次登录。请确认专用窗口使用同一账号后重试。"
        if name == "flowmusic" and code == "LOGIN_REQUIRED":
            reason = "请重试，在 Flow Music 标签页点「用 Google 登录」并完成授权。"
        if name == "flowmusic" and code == "BINDING_CHANGED":
            reason = "无法核对 Flow Music 邮箱。请重试，确认 Gemini 和 Flow Music 选的是同一账号。"
        self.errors[name] = (self.stage, code, reason)
        say(f"{self.stage}未完成。{reason}")

    def finish(self, enabled, ready):
        if enabled and self.errors:
            say("额度池 | 登录状态")
            for name in enabled:
                status = "已就绪" if name in ready else "未检查"
                if name in self.errors:
                    status = self.errors[name][2]
                say(f"{pools.LABELS[name]} | {status}")
        if self.errors:
            self.stage, code, reason = next(iter(self.errors.values()))
            self.record(code, reason, final=True)
            saved = "已保留通过校验的会话。" if ready else "本次没有保存新会话。"
            if "gemini" in ready and None not in self.errors:
                say("Google 登录完成，其他已就绪的工具可以直接用。")
            say(f"{saved}重试请运行 .\\login.cmd {self.vault.account}")
            return False
        self.stage = "完成"
        self.record("OK", "已通过只读校验。", final=True)
        say("登录完成。服务会自动使用新会话，无需重启。")
        return True


@contextlib.contextmanager
def take(vault):
    """Retry lock acquisition only, never replay an interactive login."""
    deadline = time.monotonic() + 30
    waiting = False
    while True:
        with contextlib.ExitStack() as held:
            try:
                held.enter_context(vault.locked(create=True))
                held.enter_context(pools.music.renewing(vault))
                exe, profile = browser.browser_profile(vault, create=True)
                browser.require_closed(exe, profile)
            except Failure as exc:
                remaining = deadline - time.monotonic()
                if exc.error["code"] != "ACCOUNT_BUSY" or remaining <= 0:
                    raise
            else:
                yield exe
                return
        if not waiting:
            say("账号或专用浏览器正在使用，最多等待 30 秒，随后自动重试……")
            waiting = True
        time.sleep(min(.5, remaining))


async def verify(state):
    from sdk_bridge import authenticated
    async with authenticated(state):
        pass


def complete(vault, ready):
    script = Path(__file__).resolve().parent.parent / "src" / "finish-login.js"
    result = subprocess.run(["node.exe", "--disable-warning=ExperimentalWarning", str(script), vault.account, *sorted(ready)], stdin=subprocess.DEVNULL)
    if result.returncode:
        raise Failure("ENROLL_FAILED", "")


def optional_studio(vault):
    import aistudio_setup
    say("最后一步可选。正在检查 AI Studio 条款，不上传文件，不发测试消息。")
    try:
        aistudio_setup.setup(vault.account, aistudio_setup.ask_owner, say, terms_only=True)
        return True
    except Failure as exc:
        if exc.error["code"] == "CONSENT_REQUIRED":
            say("已跳过 AI Studio，其他工具照常使用。")
        else:
            say("AI Studio 条款页没有准备好，其他工具照常使用。")
    except (Exception, EOFError):
        say("AI Studio 开通中断，其他工具照常使用。")
    say(f"以后可以运行 node src/accounts-cli.js aistudio-setup {vault.account} 单独开通。")
    return False


def enroll(vault, registered, enabled):
    attempt = Attempt(vault)
    ready = set()
    check_gemini = not registered or "gemini" in enabled

    async def read(cdp, session):
        cookies, address = await pools.google_page(cdp, session)
        sid = await pools.check_google(vault, cookies, address, registered, check_gemini)
        ready.add("gemini")
        if address:
            say(f"本机账号 {vault.account} 对应的 Google 邮箱是 {address}（仅本机显示）。")
        say("Google 登录校验通过，会话已加密保存。")
        for name in list(enabled):
            if name in ready or name == "aistudio":
                continue
            label = pools.LABELS[name]
            attempt.step(label + " 校验", f"正在只读校验并保存 {label} 会话……")
            try:
                await pools.check_pool(name, vault, sid, address, cdp, session)
                ready.add(name)
            except Exception as exc:
                if (name == "flowmusic" and isinstance(exc, Failure) and exc.error["code"] == "LOGIN_REQUIRED"
                        and (not registered or name in registered.get("automatic", {}).get("pendingPools", []))):
                    say("已跳过 Flow Music。想用时再运行 gmax login，选择同一个 Google 账号并亲自授权。")
                    enabled.remove(name)
                else:
                    attempt.failed(exc, name)

    try:
        attempt.step("等待账号", "正在检查专用浏览器是否空闲……")
        with take(vault) as exe:
            previous = pools.profile_email(vault)
            if previous:
                say(f"专用浏览器上次记录的邮箱：{previous}（仅本机显示）")
            title = "Chrome" if exe.name.lower() == "chrome.exe" else "Edge"
            attempt.step("Google 登录", f"即将打开专用 {title} 窗口，和平时用的浏览器分开。")
            say("请在 Gemini 标签页登录 Google。密码只输在 Google 自己的页面上，不要输在终端里。")
            pages = []
            if "flowmusic" in enabled:
                pages.append(pools.music.PAGE)
                say("可选：要用 Flow Music，请切到同一窗口的 flowmusic.app 标签页，点「用 Google 登录」，选择同一个账号。")
                say("通常无需再输密码。首次使用请亲自阅读并确认条款和授权。领取订阅积分需要同意查看 Google One 会员及福利状态。")
            say("等页面显示登录成功后，关闭整个专用窗口。请保留本终端，无需按回车。")
            browser.interactive_login(vault, *pages)
            target = "Google 和 Gemini" if check_gemini else "Google"
            attempt.step("Google 会话校验", f"已检测到窗口关闭，正在只读校验 {target} 登录……")
            with (open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink),
                  contextlib.redirect_stderr(sink)):
                asyncio.run(browser.collect(vault, read=read, timeout=240,
                                            extra=("--mute-audio",)), loop_factory=asyncio.SelectorEventLoop)
            if "gemini" not in ready:
                raise Failure("CHECK_FAILED", "")
        if enabled:
            attempt.step("账号登记", "正在登记账号并核对订阅额度……")
            config = pools.config(Path(default_home()), "aistudio") if "aistudio" in enabled else {}
            if vault.account in config.get("accountIds", [config.get("accountId")]):
                ready.add("aistudio")
            complete(vault, ready)
            if "aistudio" in enabled and "aistudio" not in ready:
                say("Google 登录完成。上面列出的工具现在就能用。")
                if optional_studio(vault):
                    complete(vault, {"aistudio"})
                    ready.add("aistudio")
                else:
                    enabled = [name for name in enabled if name != "aistudio"]
    except (Exception, KeyboardInterrupt) as exc:
        attempt.failed(exc)
    return attempt.finish(enabled, ready)


def console_input():
    """Windows reports NUL as a TTY too. Require a real console input handle."""
    import ctypes
    import msvcrt
    from ctypes import wintypes
    try:
        handle = wintypes.HANDLE(msvcrt.get_osfhandle(sys.stdin.fileno()))
        mode = wintypes.DWORD()
        return bool(ctypes.windll.kernel32.GetConsoleMode(handle, ctypes.byref(mode)))
    except (AttributeError, OSError, ValueError):
        return False


def login():
    if not all(stream.isatty() for stream in (sys.stdin, sys.stdout, sys.stderr)) or not console_input():
        raise Failure("TTY_REQUIRED", "请在本机交互终端运行登录命令。")
    parser = argparse.ArgumentParser(description="Google AI Maximize 登录 Google", allow_abbrev=False)
    parser.add_argument("alias", nargs="?")
    parser.add_argument("--account", help="本地账号别名")
    parser.add_argument("--personal", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--check", action="store_true", help="只读检查专用会话")
    parser.add_argument("--configure-existing", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.check and args.configure_existing or args.alias and args.account:
        raise Failure("INVALID_REQUEST", "请只选择一种操作。")
    warnings.simplefilter("error", getpass.GetPassWarning)
    os.environ["GAM_HOME"] = default_home()
    home = Path(default_home())
    if not args.check and not args.configure_existing:
        say("Google AI Maximize · 登录 Google")
        say("本机账号名只用来区分不同的 Google 账号。")
        registered = pools.accounts(home)
        account = args.alias or args.account or ("personal" if args.personal else None)
        if not account and "personal" in registered:
            account = "personal"
        if not account and len(registered) > 1:
            say("已登记的账号：" + "、".join(Vault(name).account for name in registered))
            say("请指定要登录的账号，例如 .\\login.cmd " + next(iter(registered)))
            return False
        vault = Vault(account or next(iter(registered), "personal"))
        row = registered.get(vault.account)
        enabled = pools.enabled(home, vault.account, row)
        say(f"这次登录的 Google 账号在本机叫 {vault.account}。")
        if enabled:
            say("将检查这些服务的登录和额度：" + "、".join(pools.LABELS[name] for name in enabled))
        else:
            say("这个账号或所有额度池已停用，本次只保存登录，保留原来的开关。")
        return enroll(vault, row, enabled)

    vault = Vault(args.account or args.alias or "personal")
    with vault.locked(create=not args.check):
        if args.check:
            state = vault.load()
        else:
            state = vault.credentials(
                getpass.getpass("本应用专用会话凭据 __Secure-1PSID（隐藏输入）："),
                getpass.getpass("本应用专用时间凭据 __Secure-1PSIDTS（隐藏输入，可留空）："),
            )
            state.pop("loginRequired", None)

        async def check_session():
            if args.check:
                from sdk_bridge import authenticated_account
                async with authenticated_account(vault, state):
                    pass
            else:
                await verify(state)

        with (open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink),
              contextlib.redirect_stderr(sink)):
            asyncio.run(check_session(), loop_factory=asyncio.SelectorEventLoop)
        if not args.check:
            vault.save(state)
    print("专用 SDK 会话已通过只读认证。" if args.check else "专用登录成功，本地绑定已加密保存。")
    return True


if __name__ == "__main__":
    try:
        sys.exit(0 if login() else 1)
    except Failure as exc:
        sys.exit(exc.error["message"])
    except (Exception, KeyboardInterrupt):
        sys.exit("登录未完成，请检查本机账号配置和数据目录权限后重新运行。")
