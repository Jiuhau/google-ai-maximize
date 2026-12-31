"""Interactive enrollment only. Never take credentials from arguments, pipes or env."""

import argparse
import asyncio
import contextlib
import getpass
import json
import os
import sqlite3
import sys
import stat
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
from vault import Failure, Vault, default_home, digest, shared_file

HISTORY_LIMIT = 100

REASONS = {
    "ENROLL_FAILED": "登记没有完成，请检查网络和本机安装。",
    "ACCOUNT_BUSY": "账号仍被占用。请关闭遗留的专用窗口，等当前任务结束后重试。",
    "LOGIN_REQUIRED": "没有检测到 Google 登录。请重试，在专用窗口登录 Google 并等 Gemini 加载完成。",
    "GOOGLE_EMAIL_UNAVAILABLE": "暂时读不到 Google 邮箱，请检查网络后重试，无需重新输入密码。",
    "MUSIC_EMAIL_UNAVAILABLE": "音乐服务没有提供邮箱，请在 Flow Music 重新选择同一个 Google 账号。",
    "BINDING_CHANGED": "无法确认是原账号。请核对 Google 账号，无法核实时请用新的本机账号名登记。",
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


def frame(*lines):
    # No escape sequences on older consoles, in redirects or in accessibility tools.
    import shutil
    import unicodedata

    def width(line):
        return sum(2 if unicodedata.east_asian_width(c) in ("W", "F") else 1 for c in line)
    limit = max(16, shutil.get_terminal_size().columns - 7)
    wrapped = []
    for line in lines:
        part = ""
        for c in line:
            if width(part) + width(c) > limit:
                wrapped.append(part)
                part = ""
            part += c
        wrapped.append(part)
    size = max(min(54, limit), *(width(line) for line in wrapped))
    say("")
    say("╔" + "═" * (size + 4) + "╗")
    for line in wrapped:
        say("║  " + line + " " * (size - width(line)) + "  ║")
    say("╚" + "═" * (size + 4) + "╝")
    say("")


def display_name(vault):
    return getattr(vault, "display_name", None) or vault.account


def account_line(vault, address):
    if address:
        return f"{address}（本机叫 {display_name(vault)}）"
    if not vault.path.exists():
        return "用你想接入的、有 Google AI Pro 或 Ultra 订阅的 Google 账号"
    return f"请使用本机名为 {display_name(vault)} 的原 Google 账号"


def instructions(vault, address, title, music, music_only, *, switch=False):
    if music_only:
        first = "在 Flow Music 退出当前账号，再点「用 Google 登录」。" if switch else "在 Flow Music 点「用 Google 登录」。"
        steps = [first, "选择上面的账号，亲自确认条款和授权。"]
    else:
        steps = ["在 Gemini 登录 Google，密码和验证码只填在 Google 页面。"]
        if music:
            steps.append("要用音乐，切到 Flow Music 点「用 Google 登录」并选同一个号。")
    steps.append(f"看到登录成功后，{browser.closing_step(f'专用 {title} ')}。")
    frame(account_line(vault, address), "你要做的" + ("（Google 已登录，只差 Flow Music）" if music_only else ""),
          *(f"{i}. {step}" for i, step in enumerate(steps, 1)),
          f"这个窗口别关，{browser.closing_note(title)}")
    if music:
        say("领取音乐积分需要你同意查看 Google One 会员及福利状态。")


def retry_command(vault):
    if display_name(vault) != vault.account:
        return f"gmax login {display_name(vault)}"
    ids = pools.accounts(Path(default_home()))
    return "gmax login" if list(ids) == [vault.account] or not ids and vault.account == "personal" else f"gmax login {display_name(vault)}"


class Attempt:
    """Replace a safe checkpoint before each step, even if the console is closed abruptly."""
    def __init__(self, vault):
        self.vault = vault
        self.path = vault.path.with_suffix(".login.json")
        self.started = time.time_ns()
        self.stage = "准备登录"
        self.errors = {}
        self.binding = None
        self.results = {}

    def replace(self, path, data):
        with tempfile.NamedTemporaryFile(dir=path.parent, delete_on_close=False,
                                         mode="w", encoding="utf-8") as tmp:
            json.dump(data, tmp, ensure_ascii=False)
            tmp.close()
            shared_file(lambda: os.replace(tmp.name, path))

    def record(self, code, reason, *, final=False):
        data = dict(time=datetime.now(timezone.utc).isoformat(), account=self.vault.account,
                    stage=self.stage, code=code, reason=reason)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        self.replace(self.path, data)
        if final:
            # A stale receipt never matches a newer checkpoint, including interrupted logins.
            self.replace(self.vault.path.with_suffix(".login-pools.json"),
                         dict(time=data["time"], binding=self.binding, pools=self.results))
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

    def step(self, stage):
        self.stage = stage
        self.record("INTERRUPTED", REASONS["INTERRUPTED"])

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
            reason = "两个账号不一致，请在 Flow Music 退出当前账号，改选终端上方的 Google 账号。"
        self.errors[name] = (self.stage, code, reason)

    def finish(self, enabled, ready, details, skipped):
        registered = []
        pending = []
        hints = []
        for name in enabled:
            label = pools.ALL_LABELS[name]
            if name == "notebook":
                if None not in self.errors:
                    self.results[name] = "configured"
                    registered.append(label)
                    say("✓ Notebook  已登录，首次使用时再检查")
                else:
                    say("✗ Notebook  未完成")
                continue
            info = details.get(name, {})
            ok = name in ready and name not in self.errors and None not in self.errors
            problem = info.get("problem")
            if info.get("tools") == []:
                problem = problem or "当前没有开放的工具，请检查工具开关。"
            if name in skipped:
                self.results[name] = "authorizationRequired"
                say(f"– {label}  已跳过")
                pending.append(label)
            elif ok and not problem:
                registered.append(label)
                if name == "aistudio":
                    self.results[name] = "configured"
                    say(f"✓ {label}  已登录，首次使用时再检查")
                elif not info.get("tools"):
                    self.results[name] = "unknown"
                    say(f"✓ {label}  已登录，首次使用时再检查")
                else:
                    self.results[name] = "verified"
                    say(f"✓ {label}  登录成功")
            else:
                code = self.errors.get(name, self.errors.get(None, (None, None)))[1]
                self.results[name] = ("authorizationRequired" if code in ("LOGIN_REQUIRED", "CONSENT_REQUIRED")
                                      else "unknown")
                say(f"✗ {label}  " + ("暂不可用" if problem or name in self.errors else "未完成"))
                pending.append(label)
                if problem:
                    hints.append(label + "：" + problem)
        if None in self.errors:
            # A failed Google check also invalidates the shared Notebook login.
            self.results["notebook"] = ("authorizationRequired" if self.errors[None][1] == "LOGIN_REQUIRED"
                                        else "unknown")
        if self.errors:
            self.stage, code, reason = next(iter(self.errors.values()))
            self.record(code, reason, final=True)
            hints.extend((pools.LABELS[key] + "：" if key else "") + message
                         for key, (_, _, message) in self.errors.items())
        else:
            self.stage = "完成"
            self.record("OK", "登录流程已完成，各池请分别核对。", final=True)
        say("")
        if not registered:
            say("登录未完成。")
            if not enabled and not self.errors:
                hints.append("账号或额度池已停用。请先启用。")
        elif pending or self.errors:
            say("部分登录完成。")
            say("已登录：" + "、".join(registered))
            if pending:
                say("待处理：" + "、".join(pending))
        else:
            say("登录完成。无需再操作。")
            return True
        for hint in hints:
            say(hint)
        if skipped:
            if "aistudio" in skipped:
                say("请阅读 AI Studio 条款，同意后输入 yes。")
            if "flowmusic" in skipped:
                say("请在 Flow Music 用同一 Google 账号登录并授权。")
        if not hints and not skipped:
            say("未能确认登录状态。请检查网络。")
        say("请重新运行 " + retry_command(self.vault) + "。")
        # Keep the login result and stored receipt independent of window retention.
        if not self.errors and __name__ == "__main__" and os.environ.get("GAM_LOGIN_WINDOW") == "1":
            sys.exit(2)
        return not self.errors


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
    # The Node.js that runs the service, when the launcher named it: a PATH may hold an older one.
    node = os.environ.get("GAM_NODE") or ("node.exe" if os.name == "nt" else "node")
    result = subprocess.run([node, str(script),
                             vault.account, *sorted(ready)], stdin=subprocess.DEVNULL,
                            stdout=subprocess.PIPE, stderr=subprocess.PIPE, encoding="utf-8", errors="replace")
    # Only drop the SQLite warning and its immediately following trace hint.
    sqlite_warning = "ExperimentalWarning: SQLite is an experimental feature and might change at any time"
    skip_hint = False
    for line in result.stderr.splitlines():
        if skip_hint and line.startswith("(Use ") and "--trace-warnings" in line:
            skip_hint = False
            continue
        skip_hint = line.startswith("(node:") and line.endswith(sqlite_warning)
        if not skip_hint:
            say(line)
    if result.returncode:
        raise Failure("ENROLL_FAILED", "")
    return json.loads(result.stdout)


def optional_studio(vault):
    import aistudio_setup
    frame("AI Studio 条款（可选）", "其他工具已完成登记。直接回车跳过，不影响其他工具。")
    try:
        aistudio_setup.setup(vault.account, aistudio_setup.ask_owner, say, terms_only=True)
        return True
    except Failure as exc:
        if exc.error["code"] == "CONSENT_REQUIRED":
            return False
        else:
            say("AI Studio 条款页没有准备好，其他工具照常使用。")
    except Exception:
        say("AI Studio 开通中断，其他工具照常使用。")
    say("稍后可以运行 " + retry_command(vault) + " 再试。")
    return None


def enroll(vault, registered, enabled):
    attempt = Attempt(vault)
    ready, skipped, details = set(), set(), {}
    if registered:
        attempt.binding = digest(registered["identity"])
    check_gemini = not registered or "gemini" in enabled
    address = None

    async def read(cdp, session, *, silent, music_only):
        nonlocal address
        cookies, found = await pools.google_page(cdp, session)
        # A missing label is not a sign-out. Authenticate Google independently.
        # For a music-only retry retain the already verified Google session on any mismatch.
        if music_only and (not found or found != address):
            attempt.step("Flow Music 校验")
            attempt.failed(Failure("BINDING_CHANGED" if found else "GOOGLE_EMAIL_UNAVAILABLE", ""), "flowmusic")
            return "done"
        sid = await pools.check_google(vault, cookies, found, registered, check_gemini)
        attempt.binding = digest(vault.load()["identity"])
        address = found
        ready.add("gemini")
        for name in enabled:
            if name in ("gemini", "aistudio", "notebook") or (music_only and name != "flowmusic"):
                continue
            attempt.step(pools.LABELS[name] + " 校验")
            try:
                await pools.check_pool(name, vault, sid, address, cdp, session)
                ready.add(name)
            except Exception as exc:
                missing = (name == "flowmusic" and isinstance(exc, Failure)
                           and exc.error["code"] == "LOGIN_REQUIRED")
                if silent and missing:
                    return "music"
                if silent and name == "flowmusic" and isinstance(exc, Failure) and exc.error["code"] in (
                        "BINDING_CHANGED", "MUSIC_EMAIL_UNAVAILABLE"):
                    return "switch_music"
                if missing and (not registered or name in registered.get("automatic", {}).get("pendingPools", [])):
                    skipped.add(name)
                else:
                    attempt.failed(exc, name)
        return "done"

    def check(*, silent, music_only=False):
        attempt.step("Google 会话校验")
        with (open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink), contextlib.redirect_stderr(sink)):
            result = asyncio.run(browser.collect(vault, read=lambda cdp, session: read(
                cdp, session, silent=silent, music_only=music_only), timeout=240, extra=("--mute-audio",)),
                loop_factory=asyncio.SelectorEventLoop)
        if "gemini" not in ready:
            raise Failure("CHECK_FAILED", "")
        return result

    try:
        attempt.step("等待账号")
        with take(vault) as exe:
            previous = pools.profile_email(vault)
            action = "google"
            if vault.path.exists() and (vault.profile / "data").is_dir():
                frame(account_line(vault, previous) if previous else f"本机账号：{display_name(vault)}", "正在检查现有登录，暂时不用操作……")
                try:
                    action = check(silent=True)
                except Failure as exc:
                    if exc.error["code"] not in ("LOGIN_REQUIRED", "VERIFICATION_REQUIRED") or ready:
                        raise
            if action in ("google", "music", "switch_music"):
                only = action != "google"
                music = "flowmusic" in enabled
                title = "Chrome" if "chrome" in exe.name.lower() else "Edge"
                attempt.step("Flow Music 登录" if only else "Google 登录")
                instructions(vault, address or previous, title, music, only, switch=action == "switch_music")
                pages = [] if only else [browser.GEMINI]
                if music:
                    pages.append(pools.music.PAGE)
                browser.interactive_login(vault, *pages)
                say("正在核对登录和额度，请先别关这个窗口。")
                check(silent=False, music_only=only)
            if address and address != previous:
                say("已确认：" + account_line(vault, address))
        if enabled and (not registered or set(enabled) - {"notebook"}):
            attempt.step("账号登记")
            config = pools.config(Path(default_home()), "aistudio") if "aistudio" in enabled else {}
            if vault.account in config.get("accountIds", [config.get("accountId")]):
                ready.add("aistudio")
            details.update(complete(vault, ready) or {})
            if "aistudio" in enabled and "aistudio" not in ready:
                attempt.step("AI Studio 条款")
                studio = optional_studio(vault)
                if studio:
                    details.update(complete(vault, {"aistudio"}) or {})
                    ready.add("aistudio")
                elif studio is False:
                    skipped.add("aistudio")
    except (Exception, KeyboardInterrupt) as exc:
        attempt.failed(exc)
    return attempt.finish(enabled, ready, details, skipped)


def console_input():
    """Windows reports NUL as a TTY too. Require a real console input handle."""
    if os.name != "nt":
        return sys.stdin.isatty()
    import ctypes
    import msvcrt
    from ctypes import wintypes
    try:
        handle = wintypes.HANDLE(msvcrt.get_osfhandle(sys.stdin.fileno()))
        mode = wintypes.DWORD()
        return bool(ctypes.windll.kernel32.GetConsoleMode(handle, ctypes.byref(mode)))
    except (AttributeError, OSError, ValueError):
        return False


@contextlib.contextmanager
def login_lock(home):
    # Windows CRT read handles can coexist, but conflict with the updater's FileShare.None.
    fd = hold = None
    try:
        try:
            if not home.is_absolute():
                raise ValueError
            home.mkdir(parents=True, exist_ok=True)
            path = home / "mcp-maintenance.lock"
            if path.is_symlink() or path.is_junction():
                raise ValueError
            fd = os.open(path, os.O_RDONLY | os.O_CREAT, 0o600)
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_size or info.st_nlink != 1:
                raise ValueError
            if os.name != "nt":
                # No file can be kept from others here. A read transaction beside the lock file
                # says the same to the updater: see withLoginLock in src/login-tool.js.
                hold = sqlite3.connect(home / "mcp-maintenance.sqlite", timeout=0, isolation_level=None)
                hold.execute("BEGIN")
                hold.execute("SELECT count(*) FROM sqlite_master").fetchall()
        except (OSError, ValueError, sqlite3.Error):
            raise Failure("MAINTENANCE", "服务维护中或无法安全取得登录锁，请稍后再试。") from None
        yield
    finally:
        if hold is not None:
            hold.close()
        if fd is not None:
            os.close(fd)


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
    with login_lock(home):
        return login_locked(home, args)


def login_locked(home, args):
    if not args.check and not args.configure_existing:
        if sys.__stdout__.isatty():
            if os.name == "nt":
                import ctypes
                ctypes.windll.kernel32.SetConsoleTitleW("Google AI Maximize 登录")
            else:
                sys.__stdout__.write("\033]0;Google AI Maximize 登录\007")
                sys.__stdout__.flush()
        registered = pools.accounts(home)
        account = args.alias or args.account or ("personal" if args.personal else None)
        if not account and len(registered) > 1:
            say("已登记的账号：" + "、".join(Vault(name).account for name in registered))
            say("请指定要登录的账号，例如 gmax login " + next(iter(registered)))
            say("登录未完成。请选择账号后重试。")
            return False
        vault = Vault(account or next(iter(registered), "personal"))
        vault.display_name = os.environ.pop("GAM_LOGIN_NAME", None)
        row = registered.get(vault.account)
        if vault.display_name and vault.display_name != (row or {}).get("displayName", vault.account):
            raise Failure("INVALID_REQUEST", "本机账号名已更改，请重新运行 gmax login 选择。")
        enabled = pools.enabled(home, vault.account, row)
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
        sys.exit("登录未完成。" + exc.error["message"] + "\n请重新运行 gmax login。")
    except (Exception, KeyboardInterrupt):
        sys.exit("登录未完成，请检查本机账号配置和数据目录权限后重新运行。")
