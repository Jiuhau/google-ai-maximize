"""Browser owned exclusively by this application's direct account."""
import asyncio
import json
import os
import re
import signal
import subprocess
import sys
import time
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit

from vault import HOST, Failure, login_required, valid

GEMINI = "https://gemini.google.com/"
WINDOWS = sys.platform == "win32"
BROWSERS = {
    "chrome": ("Google", "Chrome", "Application", "chrome.exe"),
    "edge": ("Microsoft", "Edge", "Application", "msedge.exe"),
} if WINDOWS else {
    "chrome": ("Google Chrome.app", "Contents", "MacOS", "Google Chrome"),
    "edge": ("Microsoft Edge.app", "Contents", "MacOS", "Microsoft Edge"),
}


def executable(name):
    bases = ((os.getenv("ProgramFiles"), os.getenv("ProgramFiles(x86)"), os.getenv("LOCALAPPDATA"))
             if WINDOWS else ("/Applications", Path.home() / "Applications"))
    for base in bases:
        if base:
            path = Path(base).joinpath(*BROWSERS[name])
            if path.is_file():
                return path
    raise Failure("BROWSER_UNAVAILABLE", "未找到专用登录使用的 Chrome 或 Edge。")


def browser_profile(vault, *, create=False):
    # A marker is created only by interactive enrollment. Never adopt an
    # arbitrary pre-existing directory, including a junction to another profile.
    root = vault.profile
    for part in (root.parent, root, root / "data"):
        if part.is_symlink() or part.is_junction():
            raise Failure("INVALID_PROFILE", "专用浏览器目录不能是链接。")
    marker = root / "browser.json"
    if marker.is_symlink() or marker.is_junction():
        raise Failure("INVALID_PROFILE", "专用浏览器目录无效。")
    if not marker.is_file():
        if not create:
            raise login_required()
        if root.exists():
            raise Failure("INVALID_PROFILE", "专用目录已存在但未登记，请使用新别名。")
        for name in BROWSERS:
            try:
                exe = executable(name)
                break
            except Failure:
                continue
        else:
            raise Failure("BROWSER_UNAVAILABLE", "请先安装 Chrome 或 Edge。")
        root.mkdir(parents=True)
        marker.write_text(json.dumps({"browser": name, "account": vault.account}), encoding="utf-8")
    try:
        registration = json.loads(marker.read_text(encoding="utf-8"))
        name = registration["browser"]
        if name not in BROWSERS or registration["account"] != vault.account:
            raise ValueError
    except (OSError, KeyError, ValueError, TypeError):
        raise Failure("INVALID_PROFILE", "专用浏览器登记无效。") from None
    return executable(name), root / "data"


class Owned:
    """A process of a dedicated browser, under the names the Windows query gives it."""

    def __init__(self, pid, parent):
        self.ProcessId, self.ParentProcessId = pid, parent

    def Terminate(self):
        os.kill(self.ProcessId, signal.SIGKILL)


def _own_processes():
    """(pid, parent, command line) for each process of this user."""
    try:
        # Without a UTF-8 locale, as under launchd, ps spells every non-ASCII letter of a path
        # as an escape and no profile outside ASCII would ever be recognized.
        text = subprocess.run(["/bin/ps", "-x", "-ww", "-o", "pid=,ppid=,command="], stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=20, check=True,
                              env={**os.environ, "LC_ALL": "en_US.UTF-8"}).stdout.decode("utf-8", "replace")
    except (OSError, subprocess.SubprocessError):
        # Never read a failed listing as "nothing is running".
        raise Failure("BROWSER_UNAVAILABLE", "无法确认专用浏览器进程。") from None
    for line in text.splitlines():
        parts = line.split(None, 2)
        if len(parts) == 3 and parts[0].isdigit() and parts[1].isdigit():
            yield int(parts[0]), int(parts[1]), parts[2]


def owned_processes(exe, profile):
    # Chrome may relaunch without elevation, so Popen.pid alone is unreliable.
    # Query only processes explicitly using this exact application-owned profile.
    if not WINDOWS:
        # The helpers are programs of their own inside the same application bundle.
        home = str(exe.parents[2]) + os.sep if len(exe.parents) > 2 else str(exe)
        flag = f"--user-data-dir={profile}"
        return [Owned(pid, parent) for pid, parent, command in _own_processes()
                if command.startswith(home) and command.partition(flag)[1]
                and command.partition(flag)[2][:1] in ("", " ")]
    import win32com.client
    escaped = (str(profile).replace("\\", "\\\\").replace("'", "\\'")
               .replace("[", "[[]").replace("%", "[%]").replace("_", "[_]"))
    query = (f"SELECT ProcessId, ParentProcessId FROM Win32_Process WHERE Name='{exe.name}' AND "
             f"(CommandLine LIKE '%--user-data-dir={escaped}\"%' "
             f"OR CommandLine LIKE '%--user-data-dir=\"{escaped}\"%' "
             f"OR CommandLine LIKE '%--user-data-dir={escaped} %' "
             f"OR CommandLine LIKE '%--user-data-dir={escaped}')")
    return list(win32com.client.GetObject("winmgmts:").ExecQuery(query))


def require_closed(exe, profile):
    if owned_processes(exe, profile):
        raise Failure("ACCOUNT_BUSY", "请先关闭该账号的专用浏览器所有窗口。")


def proxy_args():
    """Chrome ignores proxy environment variables, and the Windows system proxy may be off.

    Same precedence as the SDK requests; proxy credentials never reach the command line.
    """
    for key in ("GAM_PROXY", "HTTPS_PROXY", "https_proxy"):
        value = os.getenv(key, "").strip()
        if value:
            parts = urlsplit(value)
            scheme = "socks5" if parts.scheme == "socks5h" else parts.scheme
            host = parts.netloc.rpartition("@")[2]
            if scheme not in ("http", "https", "socks5") or not host:
                raise Failure("INVALID_PROXY", "代理地址无效，请检查 GAM_PROXY。")
            return [f"--proxy-server={scheme}://{host}"]
    return []


def launch(exe, profile, *args):
    return subprocess.Popen([str(exe), f"--user-data-dir={profile}", "--no-first-run",
                             "--no-default-browser-check", "--disable-sync", *proxy_args(), *args],
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL)


class Guard:
    """Stands in for the Windows job: guard.py ends what it was given when this is closed,
    and also when this process ends without closing it."""

    def __init__(self):
        self.watcher = subprocess.Popen(
            [sys.executable, "-I", "-B", str(Path(__file__).with_name("guard.py"))],
            stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True)

    def add(self, pid):
        self.watcher.stdin.write(b"%d\n" % pid)
        self.watcher.stdin.flush()

    def Close(self):
        with suppress(OSError):
            self.watcher.stdin.close()
        with suppress(subprocess.TimeoutExpired):
            self.watcher.wait(timeout=15)


def browser_job():
    # A cancelled Node request can terminate Python without running finally.
    # Windows closes this handle and terminates the owned headless browser.
    if not WINDOWS:
        return Guard()
    import win32job
    job = win32job.CreateJobObject(None, "")
    limits = win32job.QueryInformationJobObject(job, win32job.JobObjectExtendedLimitInformation)
    limits["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win32job.SetInformationJobObject(job, win32job.JobObjectExtendedLimitInformation, limits)
    return job


def protect_process(job, pid):
    if not WINDOWS:
        return job.add(pid)
    import win32api
    import win32con
    import win32job

    handle = win32api.OpenProcess(win32con.PROCESS_SET_QUOTA | win32con.PROCESS_TERMINATE | win32con.PROCESS_QUERY_INFORMATION,
                                  False, pid)
    try:
        if not win32job.IsProcessInJob(handle, job):
            win32job.AssignProcessToJobObject(job, handle)
    finally:
        handle.Close()


def quit_browser(exe, profile, patience=10):
    """Have a dedicated browser end the way its own Quit does, so that it saves its session."""
    owned = owned_processes(exe, profile)
    pids = {item.ProcessId for item in owned}
    for item in owned:
        if item.ParentProcessId not in pids:
            with suppress(OSError):
                os.kill(item.ProcessId, signal.SIGTERM)
    deadline = time.monotonic() + patience
    while owned_processes(exe, profile) and time.monotonic() < deadline:
        time.sleep(.2)
    for item in owned_processes(exe, profile):
        with suppress(OSError):
            item.Terminate()


def hears_enter():
    """Whether Enter typed in the terminal can reach OwnerSignal."""
    if not WINDOWS:
        with suppress(Exception):
            return sys.stdin.isatty()
    return False


class OwnerSignal:
    """The owner saying they are finished, where closing the last window does not end the browser.

    macOS keeps an application running without windows. There the owner quits it, or presses
    Enter in the terminal and it is quit for them.
    """

    def __init__(self):
        self.listening = hears_enter()
        if self.listening:
            with suppress(Exception):
                import termios
                termios.tcflush(sys.stdin.fileno(), termios.TCIFLUSH)  # nothing typed earlier counts

    def wait(self, seconds):
        """Up to `seconds`. True as soon as Enter is pressed."""
        if self.listening:
            import select
            with suppress(OSError, ValueError):
                if not select.select([sys.stdin], [], [], seconds)[0]:
                    return False
                if sys.stdin.readline():
                    return True
            self.listening = False  # the input is gone: only quitting the browser counts now
            return False
        time.sleep(seconds)
        return False


def closing_step(browser):
    """What the owner does when finished, in the words of the system they are on."""
    if WINDOWS:
        return f"关闭整个{browser}窗口"
    quit = f"按 ⌘Q 退出{browser.strip()}（只关窗口不算退出）"
    # Enter only counts where OwnerSignal can hear it.
    return quit + "，或回到终端按回车" if hears_enter() else quit


def closing_note(title):
    if WINDOWS:
        return f"关掉 {title} 后会自动继续"
    return f"退出 {title} 或在这里按回车后会自动继续" if hears_enter() else f"退出 {title} 后会自动继续"


def interactive_login(vault, *pages):
    """No debugging port while the owner types a password."""
    from connect import wait_for_owner
    exe, profile = browser_profile(vault, create=True)
    require_closed(exe, profile)
    # A private, non-inheritable job lives only as long as this login terminal.
    # Attach only the process we started, never a browser found by name.
    job = browser_job()
    try:
        process = launch(exe, profile, "--disable-background-mode", "--hide-crash-restore-bubble",
                         *(pages or (GEMINI,)))
        try:
            protect_process(job, process.pid)
        except Exception:
            with suppress(OSError):
                process.terminate()
            raise Failure("BROWSER_UNAVAILABLE", "无法托管本次登录窗口。") from None
        wait_for_owner(exe, profile)
    finally:
        job.Close()


async def endpoint(profile):
    marker = profile / "DevToolsActivePort"
    for _ in range(100):
        try:
            port, path = marker.read_text(encoding="ascii").splitlines()
            if 0 < int(port) < 65536 and re.fullmatch(r"/devtools/browser/[0-9a-f-]+", path):
                return f"ws://127.0.0.1:{int(port)}{path}"
        except (OSError, ValueError):
            pass
        await asyncio.sleep(.15)
    raise Failure("BROWSER_UNAVAILABLE", "专用浏览器调试端口启动失败。")


class CDP:
    EVENT_LIMIT = 2000  # a reader that never drains must not grow without end

    def __init__(self, ws):
        self.ws = ws
        self.sequence = 0
        self.events = []

    async def call(self, method, params=None, session=None):
        self.sequence += 1
        request = dict(id=self.sequence, method=method, params=params or {})
        if session:
            request["sessionId"] = session
        await self.ws.send_str(json.dumps(request))
        async with asyncio.timeout(5):
            while True:
                raw, _ = await self.ws.recv(timeout=5)
                message = json.loads(raw)
                if message.get("id") == self.sequence:
                    if "error" in message:
                        raise Failure("BROWSER_UNAVAILABLE", "专用浏览器只读检查失败。")
                    return message["result"]
                # Kept for a reader that asked for a domain's events; see `drain`.
                if "id" not in message and len(self.events) < self.EVENT_LIMIT:
                    self.events.append(message)

    def drain(self, method):
        """The events of one kind seen so far, taken out of the list."""
        kept = [event for event in self.events if event.get("method") == method]
        if kept:
            self.events = [event for event in self.events if event.get("method") != method]
        return kept


def session_cookies(cookies):
    """Root .google.com and host-only gemini.google.com __Secure-* session set.

    Chrome's device-bound session needs the whole set, including the host-only
    __Secure-OSID; sid/timestamp alone are redirected to the login page.
    """
    values = {}
    expires = None
    for cookie in cookies:
        name = cookie.get("name")
        value = cookie.get("value")
        domain = cookie.get("domain")
        if (not isinstance(name, str) or not re.fullmatch(r"__Secure-[A-Za-z0-9_-]{1,64}", name)
                or domain not in (".google.com", HOST) or cookie.get("path") != "/"
                or not cookie.get("secure") or cookie.get("partitionKey")
                or not valid(value)):
            continue
        expiry = cookie.get("expires", -1)
        if type(expiry) in (int, float) and 0 < expiry <= time.time():
            continue
        key = name if domain == ".google.com" else f"{HOST}|{name}"
        if key in values and values[key] != value:
            raise login_required()
        if (key not in ("__Secure-1PSID", "__Secure-1PSIDTS")
                and any(not 33 <= ord(c) <= 126 or c in ';,"' for c in value)):
            continue  # unusable extras are dropped; sid/ts are validated by the vault
        values[key] = value
        if key == "__Secure-1PSIDTS":
            expires = expiry
    if "__Secure-1PSID" not in values:
        raise login_required()
    return values["__Secure-1PSID"], values.get("__Secure-1PSIDTS", ""), expires, values


async def collect(vault, url=None, read=None, extra=(), *, timeout=None):
    """Visit `url` headlessly in the account's own profile.

    Returns the session cookies, or what `read(cdp, session)` makes of the page. `extra` adds
    switches to the browser, such as --mute-audio for a page that plays what it makes.
    """
    from curl_cffi.requests import AsyncSession

    url = url or GEMINI

    exe, profile = browser_profile(vault)
    require_closed(exe, profile)
    (profile / "DevToolsActivePort").unlink(missing_ok=True)
    job = browser_job()
    process = None
    try:
        process = launch(exe, profile, "--headless", "--remote-debugging-address=127.0.0.1",
                         "--remote-debugging-port=0", "--disable-background-networking", *extra,
                         "about:blank")
        async with asyncio.timeout(timeout or (32 if read is None else 60)):
            address = await endpoint(profile)
            owned = owned_processes(exe, profile)
            pids = {item.ProcessId for item in owned}
            roots = [item for item in owned if item.ParentProcessId not in pids]
            if not roots:
                raise Failure("BROWSER_UNAVAILABLE", "无法确认专用浏览器进程。")
            for root in roots:
                protect_process(job, root.ProcessId)
            async with AsyncSession(trust_env=False) as local:
                async with local.ws_connect(address, timeout=5) as ws:
                    cdp = CDP(ws)
                    try:
                        target = await cdp.call("Target.createTarget", {"url": url})
                        attached = await cdp.call("Target.attachToTarget", {
                            "targetId": target["targetId"], "flatten": True})
                        session = attached["sessionId"]
                        for _ in range(20):
                            try:
                                page = await cdp.call("Runtime.evaluate", {
                                    "expression": "JSON.stringify([location.href,document.readyState])",
                                    "returnByValue": True}, session)
                                href, ready = json.loads(page["result"]["value"])
                                if urlsplit(href).hostname in (urlsplit(url).hostname, "accounts.google.com") and ready == "complete":
                                    break
                            except (KeyError, ValueError, Failure):
                                pass
                            await asyncio.sleep(.4)
                        if read is not None:
                            return await read(cdp, session)
                        cookies = await cdp.call("Network.getCookies", {"urls": [GEMINI]}, session)
                        return session_cookies(cookies["cookies"])
                    finally:
                        with suppress(Exception):
                            await cdp.call("Browser.close")
    except Failure:
        raise
    except Exception:
        raise Failure("BROWSER_UNAVAILABLE", "专用浏览器只读检查失败。") from None
    finally:
        # Browser.close flushes the profile; on failure terminate only the
        # headless process that was launched for this application account.
        try:
            for _ in range(20):
                if not owned_processes(exe, profile):
                    break
                await asyncio.sleep(.2)
        finally:
            job.Close()
        if process is not None:
            if process.poll() is None:
                process.terminate()
            with suppress(subprocess.TimeoutExpired):
                process.wait(timeout=2)
        for owned in owned_processes(exe, profile):
            with suppress(Exception):
                owned.Terminate()
        for _ in range(10):
            if not owned_processes(exe, profile):
                break
            await asyncio.sleep(.2)
        require_closed(exe, profile)
        (profile / "DevToolsActivePort").unlink(missing_ok=True)
