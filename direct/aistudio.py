"""AI Studio web page worker: one prompt per process, driven through Windows UI Automation.

The account's dedicated browser profile is opened in an ordinary Chrome window outside the
screen, without a debugging port, and closed again afterwards. One JSON line in; out come an
optional {"event":"submitted"} line, written just before Run is pressed, and one reply line.
"""

import json
import os
import re
import subprocess
import sys
import time
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import NamedTuple
from urllib.parse import parse_qs, quote, urlsplit

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import dedicated_browser as browser
from vault import Failure, Vault, valid

HOST = "aistudio.google.com"
PAGE = f"https://{HOST}/prompts/new_chat?model="
THINKING = {"minimal": "Minimal", "low": "Low", "medium": "Medium", "high": "High", "extraHigh": "Extra High"}
READY_SECONDS = 45
START_SECONDS = 20
REPLY_SECONDS = 600
# UI Automation control types, minus 50000.
BUTTON, COMBO, EDIT, LINK, OPTION, LIST, MENU_ITEM, TEXT, TOOLBAR = 0, 3, 4, 5, 7, 8, 11, 20, 21


class Node(NamedTuple):
    type: int
    name: str
    enabled: bool = True
    id: str = ""
    cls: str = ""
    value: str = ""  # the address of links and of the page itself


# ---- What a page snapshot says. Plain functions of the nodes in document order. ----

def has(node, cls):
    return cls in node.cls.split()


def find(nodes, type, name=None, cls=None):
    return next((n for n in nodes if n.type == type and (name is None or n.name == name)
                 and (cls is None or has(n, cls))), None)


def prompt_box(nodes):
    return find(nodes, EDIT, cls="cdk-textarea-autosize")


def run_button(nodes):
    return find(nodes, BUTTON, cls="ctrl-enter-submits")


def running(nodes):
    button = run_button(nodes)
    return bool(button) and button.name in ("Stop", "停止")


def dialog(nodes):
    """The title of an open dialog. It hides the page behind it."""
    return find(nodes, TEXT, cls="mat-mdc-dialog-title")


def declines_drive(nodes):
    """The button that turns down the offer to save chats in Google Drive, shown after a reply."""
    title = dialog(nodes)
    if title and re.search("Google Drive|云端硬盘", title.name):
        return find(nodes[nodes.index(title):], BUTTON, cls="ms-button-borderless")


def overflow_menu(nodes):
    """The page's own menu: an icon with a tooltip, unlike the menus of single turns."""
    return next((n for n in nodes if n.type == BUTTON and has(n, "mat-mdc-menu-trigger")
                 and has(n, "mat-mdc-tooltip-trigger") and has(n, "ms-button-icon") and not has(n, "trigger-button")), None)


def raw_mode(nodes):
    return next((n for n in nodes if n.type == MENU_ITEM and n.name in ("Raw Mode", "原始模式")), None)


def turns(nodes, role):
    """Every turn of that role, each up to the next turn or the prompt box."""
    marks = [i for i, n in enumerate(nodes) if has(n, "chat-turn-container") or has(n, "prompt-box-container")]
    return [nodes[start:end] for start, end in zip(marks, [*marks[1:], len(nodes)])
            if has(nodes[start], "chat-turn-container") and has(nodes[start], role)]


def strip(turn):
    """Where the turn's own toolbar starts. Code blocks and tables may have others."""
    return next((i for i, n in enumerate(turn) if n.type == TOOLBAR and has(n, "turn-action-strip")), len(turn))


def answer(nodes):
    """The nodes of the reply itself: thoughts are a turn of their own, without a toolbar."""
    for turn in reversed(turns(nodes, "model")):
        end = strip(turn)
        if end < len(turn):
            chips = next((i for i, n in enumerate(turn[:end]) if n.type == LIST and has(n, "inline-chips")), end)
            return turn[1:chips]
    return []


def rendered(nodes):
    """Whether the reply is laid out. In raw mode it is one text node with the Markdown source."""
    return find(nodes, 26, cls="markdown-wrapper") is not None


def text_of(nodes):
    return "".join(n.name for n in nodes if n.type == TEXT).strip()


def sources(nodes):
    found = {}
    for turn in turns(nodes, "model"):
        for node in turn:
            if node.type == LINK and has(node, "source-chip") and node.value.startswith("https://"):
                address = urlsplit(node.value)
                if address.hostname == "www.google.com" and address.path == "/url":
                    url = parse_qs(address.query).get("q", [node.value])[0]
                else:
                    url = node.value
                found.setdefault(url, dict(title=re.sub(r"^\d+\s+", "", node.name).strip(), url=url))
    return list(found.values())


NOTICES = [
    ("VERIFICATION_REQUIRED", re.compile(
        r"unusual traffic|not a robot|verify (?:you.re|that you are) human|verify it.s you|异常流量|进行人机身份验证|验证您的身份", re.I)),
    ("STUDIO_QUOTA_EXHAUSTED", re.compile(
        r"daily limit|usage limit|rate limit|quota|reached your .*limit|每日限额|使用上限|配额|速率限制", re.I)),
    ("PERMISSION_DENIED", re.compile(r"permission denied|does not have permission|权限遭拒|没有权限", re.I)),
    ("STUDIO_ERROR", re.compile(
        r"internal error|something went wrong|failed to generate|an error (?:has )?occurred|content blocked"
        r"|内部错误|出了点问题|生成失败|发生错误|内容被屏蔽", re.I)),
]


def notice(nodes, before=frozenset(), replied=False):
    """An error message on the page: (code, its words). `before` holds what was there all along.

    What the user or the model said does not count, nor do the places that repeat it: the page
    title and the turn navigation. Once there is a reply, only what stands beside it in the
    model's turns counts, as the page may repeat its words elsewhere.
    """
    if replied:
        nodes = [n for turn in turns(nodes, "model") for n in turn]
        nodes = [Node(30, "", id="RootWebArea"), *nodes]
    skip = {id(nodes[0])} if nodes else set()
    skip.update(id(n) for n in nodes if n.type == EDIT or n.id.startswith("scrollbar-item"))
    for role in ("user", "model"):
        for turn in turns(nodes, role):
            skip.update(id(n) for n in said(turn))
    for code, pattern in NOTICES:
        for node in nodes:
            if id(node) not in skip and node.name not in before and pattern.search(node.name):
                return code, clean(node.name)
    return None


def said(turn):
    """The words of a turn, with its sources. An error card has no such text of its own."""
    start = next((i for i, n in enumerate(turn) if has(n, "markdown-wrapper")), None)
    if start is None and not has(turn[0], "user"):
        return []
    return turn[start or 0:strip(turn)]


def clean(text):
    return re.sub(r"[\w.+-]+@[\w.-]+", "…", " ".join(text.split()))[:200]


def blocked(nodes):
    """Why this page can never take a prompt, if that is already certain."""
    address = urlsplit(nodes[0].value) if nodes else urlsplit("")
    if address.hostname == "accounts.google.com":
        return Failure("LOGIN_REQUIRED", "AI Studio 要求重新登录。")
    if "/sorry/" in address.path:
        return Failure("VERIFICATION_REQUIRED", "Google 要求人机验证。")
    if address.hostname == HOST and address.path.startswith("/welcome"):
        return Failure("CONSENT_REQUIRED", "账号还没走完 AI Studio 的欢迎页。")
    return None


def ready(nodes, model):
    card = find(nodes, BUTTON, cls="model-selector-card")
    return bool(prompt_box(nodes) and run_button(nodes) and card
                and model in card.name.split())


def unpaid(nodes):
    """Only the subscription may be used: a selected API key would be billed."""
    return find(nodes, BUTTON, "No API key selected", "paid-api-key-button") is not None


# ---- The window. ----

class Window:
    def __init__(self, exe, profile):
        import comtypes.client
        comtypes.client.GetModule("UIAutomationCore.dll")
        from comtypes.gen import UIAutomationClient as api
        self.api = api
        self.uia = comtypes.client.CreateObject(api.CUIAutomation, interface=api.IUIAutomation)
        self.exe, self.profile = exe, profile
        self.handle = None

    def _windows(self):
        import win32gui
        import win32process
        pids = {item.ProcessId for item in browser.owned_processes(self.exe, self.profile)}
        found = []

        def visit(handle, _):
            if (win32gui.IsWindowVisible(handle) and win32gui.GetClassName(handle).startswith("Chrome_WidgetWin")
                    and win32process.GetWindowThreadProcessId(handle)[1] in pids):
                found.append(handle)
        win32gui.EnumWindows(visit, None)
        return found

    def launch(self, url, job):
        """Shown without activation, and never activated by what is done in it later.

        Started by the system rather than by this process: a child would inherit a terminal's
        right to come to the foreground.
        """
        import win32com.client
        import win32con
        import win32gui
        command = subprocess.list2cmdline([
            str(self.exe), f"--user-data-dir={self.profile}", "--no-first-run", "--no-default-browser-check",
            "--disable-sync", *browser.proxy_args(), "--force-renderer-accessibility",
            # Off the screen; a window reported as covered would stop drawing.
            "--window-position=-2400,100", "--window-size=1500,1000",
            "--disable-features=CalculateNativeWinOcclusion", url])
        system = win32com.client.GetObject("winmgmts:")
        startup = system.Get("Win32_ProcessStartup").SpawnInstance_()
        startup.ShowWindow = win32con.SW_SHOWNOACTIVATE
        process = system.Get("Win32_Process")
        given = process.Methods_("Create").InParameters.SpawnInstance_()
        given.CommandLine = command
        given.ProcessStartupInformation = startup
        created = process.ExecMethod_("Create", given)
        if created.ReturnValue != 0:
            raise Failure("BROWSER_UNAVAILABLE", "专用浏览器启动失败。")
        # At once: nothing else would end it if this process were killed while the window opens.
        with suppress(Exception):
            browser.protect_process(job, created.ProcessId)
        deadline = time.monotonic() + 15
        while time.monotonic() < deadline:
            windows = self._windows()
            if windows:
                self.handle = windows[0]
                style = win32gui.GetWindowLong(self.handle, win32con.GWL_EXSTYLE)
                win32gui.SetWindowLong(self.handle, win32con.GWL_EXSTYLE, style | win32con.WS_EX_NOACTIVATE)
                return
            time.sleep(.1)
        raise Failure("BROWSER_UNAVAILABLE", "专用浏览器没有打开窗口。")

    def protect(self, job):
        owned = browser.owned_processes(self.exe, self.profile)
        pids = {item.ProcessId for item in owned}
        for item in owned:
            if item.ParentProcessId not in pids:
                browser.protect_process(job, item.ProcessId)

    def close(self):
        import win32con
        import win32gui
        for handle in self._windows():
            with suppress(Exception):
                win32gui.PostMessage(handle, win32con.WM_CLOSE, 0, 0)
        for _ in range(40):
            if not browser.owned_processes(self.exe, self.profile):
                return
            time.sleep(.25)
        for item in browser.owned_processes(self.exe, self.profile):
            with suppress(Exception):
                item.Terminate()

    def _pairs(self):
        api = self.api
        request = self.uia.CreateCacheRequest()
        # Name, type, enabled, automation id, class, address
        for prop in (30005, 30003, 30010, 30011, 30012, 30093):
            request.AddProperty(prop)
        root = self.uia.ElementFromHandle(self.handle).FindFirst(
            api.TreeScope_Descendants, self.uia.CreatePropertyCondition(30011, "RootWebArea"))
        if not root:
            return []
        found = root.FindAllBuildCache(api.TreeScope_Subtree, self.uia.RawViewCondition, request)
        pairs = []
        for i in range(found.Length):
            element = found.GetElement(i)
            kind = element.CachedControlType - 50000
            address = element.GetCachedPropertyValue(30093) if kind == LINK or i == 0 else ""
            pairs.append((Node(kind, element.CachedName or "", bool(element.CachedIsEnabled),
                               element.CachedAutomationId or "", element.CachedClassName or "", address or ""), element))
        return pairs

    def nodes(self):
        import comtypes
        for _ in range(5):
            try:
                return [node for node, _ in self._pairs()]
            except comtypes.COMError:  # the page changed while it was read
                time.sleep(.2)
        return []

    def element(self, choose):
        """The element behind the node that `choose` picks from the current page."""
        import comtypes
        for _ in range(5):
            with suppress(comtypes.COMError):
                pairs = self._pairs()
                node = choose([node for node, _ in pairs])
                return next((element for own, element in pairs if own is node), None)
            time.sleep(.2)
        return None

    def _pattern(self, element, number, name):
        found = element.GetCurrentPattern(number)
        return found.QueryInterface(getattr(self.api, name)) if found else None

    def press(self, choose):
        element = self.element(choose)
        if not element:
            return False
        for number, interface, action in ((10000, "IUIAutomationInvokePattern", "Invoke"),
                                          (10015, "IUIAutomationTogglePattern", "Toggle"),
                                          (10005, "IUIAutomationExpandCollapsePattern", "Expand")):
            pattern = self._pattern(element, number, interface)
            if pattern:
                getattr(pattern, action)()
                return True
        return False

    def fill(self, text):
        element = self.element(prompt_box)
        pattern = element and self._pattern(element, 10002, "IUIAutomationValuePattern")
        if pattern:
            pattern.SetValue(text)

    def filled(self):
        """All of the prompt box. Its value would be cut at 10,000 bytes, its text is not."""
        element = self.element(prompt_box)
        pattern = element and self._pattern(element, 10014, "IUIAutomationTextPattern")
        return pattern.DocumentRange.GetText(-1) if pattern else ""


@contextmanager
def opened(exe, profile, url):
    browser.require_closed(exe, profile)
    # Windows ends the browser with this process, however it ends.
    job = browser.browser_job()
    window = Window(exe, profile)
    try:
        window.launch(url, job)
        window.protect(job)
        yield window
    finally:
        # A reply already read must not be lost over this. Closing the job ends what is left.
        with suppress(Exception):
            window.close()
        job.Close()


# ---- One prompt. ----

def wait_for(check, seconds, every=.4):
    deadline = time.monotonic() + seconds
    while True:
        result = check()
        if result or time.monotonic() >= deadline:
            return result
        time.sleep(every)


def prepare(window, request):
    """Open page -> settings as asked and the prompt filled in. Nothing is sent here."""
    model = request["model"]

    def loaded():
        nodes = window.nodes()
        problem = blocked(nodes)
        if problem:
            raise problem
        return ready(nodes, model) and nodes
    nodes = wait_for(loaded, READY_SECONDS)
    if not nodes:
        nodes = window.nodes()
        seen = notice(nodes)
        if seen:
            raise Failure(seen[0], seen[1])
        if dialog(nodes):
            raise Failure("CONSENT_REQUIRED", "AI Studio 弹出了需要本人处理的窗口：" + clean(dialog(nodes).name))
        if prompt_box(nodes):
            raise Failure("MODEL_UNAVAILABLE", f"AI Studio 没有切到模型 {model}。")
        raise Failure("PAGE_CHANGED", "AI Studio 页面没有出现输入框。")
    time.sleep(1)  # the settings panel still settles after the prompt box appears
    if request.get("thinking"):
        choose_thinking(window, THINKING[request["thinking"]])
    # The page keeps this switch from one visit to the next, so it is set every time.
    choose_search(window, request.get("webSearch"))
    prompt = re.sub(r"\r\n?", "\n", request["prompt"])  # as the text box keeps it
    window.fill(prompt)
    if not wait_for(lambda: window.filled().rstrip() == prompt.rstrip(), 8):
        raise Failure("PAGE_CHANGED", "提示词没有完整填进输入框。")
    nodes = wait_for(lambda: (n := window.nodes()) and (b := run_button(n)) and b.enabled and n, 5)
    if not nodes:
        raise Failure("PAGE_CHANGED", "运行按钮一直不可用。")
    if not ready(nodes, model):
        raise Failure("MODEL_UNAVAILABLE", f"AI Studio 没有切到模型 {model}。")
    if not unpaid(nodes):
        raise Failure("PAID_KEY", "页面没有显示“No API key selected”，可能会用付费密钥，未发送。")
    return nodes


def choose_thinking(window, label):
    level = lambda nodes: find(nodes, COMBO, "Thinking Level")
    if not level(window.nodes()):
        raise Failure("UNSUPPORTED_SETTING", "这个模型没有思考档位可选。")
    window.press(level)
    options = wait_for(lambda: [n for n in window.nodes() if has(n, "mat-mdc-option")], 5) or []
    if label not in [n.name for n in options]:
        raise Failure("UNSUPPORTED_SETTING", "这个模型的思考档位只有：" + "、".join(n.name for n in options) + "。")
    window.press(lambda nodes: find(nodes, OPTION, label, "mat-mdc-option"))

    def chosen():
        nodes = window.nodes()
        at = next((i for i, n in enumerate(nodes) if n.type == COMBO and n.name == "Thinking Level"), None)
        return (at is not None and not any(has(n, "mat-mdc-option") for n in nodes)
                and any(n.type == TEXT and n.name == label for n in nodes[at:at + 6]))
    if not wait_for(chosen, 5):
        raise Failure("PAGE_CHANGED", "思考档位没有切换成功。")


def choose_search(window, wanted):
    """`wanted` None means on where the model has it, which is how the page starts out."""
    switch = lambda nodes: find(nodes, BUTTON, "Grounding with Google Search", "mdc-switch")
    now = switch(window.nodes())
    target = wanted is not False
    if (has(now, "mdc-switch--selected") if now else False) == target:
        return
    if not now or not now.enabled:
        if wanted is None:
            return
        raise Failure("UNSUPPORTED_SETTING", "这个模型不能切换联网搜索。")
    window.press(switch)
    if not wait_for(lambda: (n := switch(window.nodes())) and has(n, "mdc-switch--selected") == target, 5):
        raise Failure("PAGE_CHANGED", "联网搜索开关没有切换成功。")


def generate(window, before):
    """Press Run once and wait for the end of the reply. Never presses it again."""
    known = frozenset(n.name for n in before)
    if not window.press(run_button):
        raise Failure("STUDIO_UNCONFIRMED", "没有确认运行按钮是否按下。", "unknown")
    started = time.monotonic()
    last, quiet, finished = None, 0, 0
    while True:
        time.sleep(.5)
        nodes = window.nodes()
        elapsed = time.monotonic() - started
        problem = blocked(nodes)
        if problem:
            raise Failure(problem.error["code"], problem.error["message"], "unknown")
        if elapsed > REPLY_SECONDS:
            seen = notice(nodes, known)
            raise Failure("REPLY_TIMEOUT", seen[1] if seen else "", "unknown")
        if declines_drive(nodes):
            attempt(window, declines_drive)
        elif dialog(nodes):
            raise Failure("STUDIO_UNCONFIRMED", "页面弹出了不认识的窗口：" + clean(dialog(nodes).name), "unknown")
        elif run_button(nodes) and not running(nodes):
            reply = answer(nodes)
            text, laid_out = text_of(reply), rendered(reply)
            state = (text, laid_out, notice(nodes, known, replied=bool(text and laid_out)))
            quiet, last = quiet + 1 if state == last else 0, state
            finished = finished or elapsed
            # Settled for two seconds: the Drive offer comes about a second after the reply.
            if quiet >= 4:
                text, laid_out, seen = state
                if text and laid_out and not seen:
                    return finished
                # Raw mode left on by an earlier visit: only a real reply gets laid out again.
                if text and not laid_out and switch_raw(window, False):
                    return finished
                if seen:
                    raise Failure(seen[0], seen[1], "completed")
                if elapsed > START_SECONDS:
                    if not turns(nodes, "user"):
                        raise Failure("STUDIO_UNCONFIRMED", "按下运行后页面没有出现这条消息。", "unknown")
                    raise Failure("STUDIO_EMPTY", "AI Studio 停下来了，但没有给出回复，也没有说明原因。", "completed")
            continue
        last, quiet, finished = None, 0, 0


def attempt(window, choose):
    """A press that may fail while the page redraws: the caller looks at the page again."""
    with suppress(Exception):
        return window.press(choose)
    return False


def switch_raw(window, wanted):
    """Turn raw mode on or off through the page's menu. True once the reply shows it."""
    shown = lambda: (reply := answer(window.nodes())) and text_of(reply) and rendered(reply) != wanted
    if shown():
        return True
    attempt(window, overflow_menu)
    if not wait_for(lambda: raw_mode(window.nodes()), 5):
        return False
    attempt(window, raw_mode)
    return bool(wait_for(shown, 8))


def read_reply(window):
    """The reply as the Markdown the model wrote. Its words alone if the page will not show that."""
    nodes = window.nodes()
    result = dict(text=text_of(answer(nodes)), format="plain", sources=sources(nodes))
    # The reply is there and paid for: trouble from here on must not lose it.
    with suppress(Exception):
        if switch_raw(window, True):
            source = text_of(answer(window.nodes()))
            if source:
                result.update(text=source, format="markdown")
            switch_raw(window, False)
    return result


def handle(request, announce):
    if (not isinstance(request, dict) or not valid(request.get("prompt")) or not valid(request.get("model"))
            or not re.fullmatch(r"[a-z0-9.-]{1,64}", request["model"])
            or request.get("thinking") not in (None, *THINKING) or request.get("webSearch") not in (None, True, False)):
        raise Failure("INVALID_REQUEST", "Invalid AI Studio request.")
    vault = Vault(request.get("accountId"))
    with vault.locked():
        exe, profile = browser.browser_profile(vault)
        with opened(exe, profile, PAGE + quote(request["model"], safe="")) as window:
            before = prepare(window, request)
            announce()
            try:
                seconds = generate(window, before)
                return dict(model=request["model"], generationSeconds=round(seconds, 1), **read_reply(window))
            except Failure:
                raise
            except Exception:
                raise Failure("WORKER_ERROR", "AI Studio 已提交，读取结果时出错。", "unknown") from None


def process(request, announce=lambda: None):
    try:
        return {"ok": True, "result": handle(request, announce)}
    except Failure as exc:
        return {"ok": False, "error": exc.error}
    except Exception:
        return {"ok": False, "error": Failure("WORKER_ERROR", "AI Studio worker failed.").error}


def main():
    # Third-party code must not write into the reply.
    out = os.dup(1)
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    try:
        request = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
    except Exception:
        request = None
    reply = process(request, lambda: os.write(out, b'{"event":"submitted"}\n'))
    with os.fdopen(out, "wb") as stream:
        stream.write(json.dumps(reply, ensure_ascii=False).encode() + b"\n")


if __name__ == "__main__":
    main()
