"""Browser owned exclusively by this application's direct account."""
import asyncio
import json
import os
import re
import subprocess
import time
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit

from vault import HOST, Failure, login_required, valid

GEMINI = "https://gemini.google.com/"
BROWSERS = {
    "chrome": ("Google", "Chrome", "Application", "chrome.exe"),
    "edge": ("Microsoft", "Edge", "Application", "msedge.exe"),
}


def executable(name):
    for base in (os.getenv("ProgramFiles"), os.getenv("ProgramFiles(x86)"),
                 os.getenv("LOCALAPPDATA")):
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


def owned_processes(exe, profile):
    # Chrome may relaunch without elevation, so Popen.pid alone is unreliable.
    # Query only processes explicitly using this exact application-owned profile.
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


def browser_job():
    # A cancelled Node request can terminate Python without running finally.
    # Windows closes this handle and terminates the owned headless browser.
    import win32job
    job = win32job.CreateJobObject(None, "")
    limits = win32job.QueryInformationJobObject(job, win32job.JobObjectExtendedLimitInformation)
    limits["BasicLimitInformation"]["LimitFlags"] |= win32job.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    win32job.SetInformationJobObject(job, win32job.JobObjectExtendedLimitInformation, limits)
    return job


def protect_process(job, pid):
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
