"""AI Studio web page worker: one request per process, driven through Windows UI Automation.

A request is a prompt for a text model, with local files and a JSON schema if wanted, a text
to be read aloud, a description of music (aistudio_music.py) or of a picture (aistudio_image.py).

The account's dedicated browser profile is opened in an ordinary Chrome window outside the
screen, without a debugging port, and closed again afterwards. One JSON line in; out come an
optional {"event":"submitted"} line, written just before Run is pressed, and one reply line.
"""

import hashlib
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
    sys.modules["aistudio"] = sys.modules[__name__]  # for the modules that build on this one

import dedicated_browser as browser
from submission_risk import ACTIVITY
from vault import Failure, Vault, valid

HOST = "aistudio.google.com"
PAGE = f"https://{HOST}/prompts/new_chat?model="
THINKING = {"minimal": "Minimal", "low": "Low", "medium": "Medium", "high": "High", "extraHigh": "Extra High"}
# The ready-made styles of the speech page. Its free text field only takes a real Enter key.
STYLES = {name.lower(): name for name in ("Whisper", "Friendly", "Narration", "Promote", "Podcast")}
READY_SECONDS = 45
START_SECONDS = 20
REPLY_SECONDS = 600
OPENINGS = 3
TEMPERATURE = 1  # where every model that has this setting starts out
# The page lists each instruction it was ever given. This one entry is written over every time.
INSTRUCTION_TITLE = "google-ai-maximize"
UPLOAD_SECONDS = 300  # for all files of a request together
# UI Automation control types, minus 50000.
BUTTON, COMBO, EDIT, LINK, OPTION, LIST, MENU_ITEM, SLIDER, SPINNER, TAB, TEXT, TOOLBAR = 0, 3, 4, 5, 7, 8, 11, 15, 16, 19, 20, 21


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
    ("VERIFICATION_REQUIRED", ACTIVITY),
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
    skip.update(id(n) for n in nodes if n.type == EDIT or n.id.startswith("scrollbar-item")
                or has(n, "mode-title"))  # the page names the chat after the prompt
    for role in ("user", "model"):
        for turn in turns(nodes, role):
            skip.update(id(n) for n in said(turn))
    for code, pattern in NOTICES:
        for node in nodes:
            if id(node) not in skip and node.name not in before and pattern.search(node.name):
                return code, clean(node.name)
    return None


# What only a reply or a product has: its layout, thoughts, a player or picture, a song's title.
MADE = ("markdown-wrapper", "steps-header", "download-button", "loaded-image", "song-title")


def begun(nodes, known=frozenset()):
    """Whether the page shows anything of a reply or a product, finished or not.

    The words of an error message, which may stand where the reply would, do not count. The pages
    for speech and music have no turns: there it is the player, which is there from the start.
    """
    replies = turns(nodes, "model")
    parts = replies or ([] if turns(nodes, "user") else [nodes])
    if any(has(n, cls) for part in parts for n in part for cls in MADE):
        return True
    words = [text for turn in replies if (text := clean(text_of(turn[1:strip(turn)])))]
    if not words:
        return False
    seen = notice(nodes, known)
    return any(not seen or text != seen[1] for text in words)


def told(seen, partial=False):
    """The failure for a notice after Run. `partial` when something was, or may have been,
    generated all the same: then the limit of one account is no reason to send the request again
    with another."""
    failure = Failure(seen[0], seen[1], "completed")
    if partial:
        failure.error["partial"] = True
    return failure


def unexpected(nodes, began):
    """The failure for a dialog after Run. The one about the limit stands in the way of the request,
    unless something had begun by then."""
    title = dialog(nodes)
    if not began and dict(NOTICES)["STUDIO_QUOTA_EXHAUSTED"].search(title.name):
        # The time it is over may stand below the title.
        rest = [n.name for n in nodes[nodes.index(title) + 1:] if n.type == TEXT]
        return told(("STUDIO_QUOTA_EXHAUSTED", clean(" ".join([title.name, *rest]))))
    return Failure("STUDIO_UNCONFIRMED", "页面弹出了不认识的窗口：" + clean(title.name), "unknown")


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
    if address.hostname == HOST and address.path.startswith(("/welcome", "/onboarding")):
        return Onboarding()
    if welcome(nodes):
        return Welcome()
    return None


class Onboarding(Failure):
    """A new account's first pages, with terms to agree to. Only aistudio_setup.py does, when told."""

    def __init__(self):
        super().__init__("CONSENT_REQUIRED", "账号还没走完 AI Studio 的欢迎页。")


class Welcome(Failure):
    """The welcome page with its terms, in place of the one asked for.

    Accounts that agreed long ago get it now and then: 2 of 9 visits on 2026-12-23. It stays for
    as long as the page is open and is usually gone in the next window. It is never agreed to here.
    """

    def __init__(self):
        super().__init__("CONSENT_REQUIRED", f"AI Studio 连着 {OPENINGS} 次显示欢迎和条款页。")


def welcome(nodes):
    return find(nodes, TEXT, cls="g1-welcome-title") is not None


def shows(nodes, model):
    card = find(nodes, BUTTON, cls="model-selector-card")
    return bool(card) and model in card.name.split()


def locked(nodes):
    """The failure for a model this account's plan does not have, or None. The page opens it all
    the same, with an offer to upgrade above a Run button that works (Carbon with Pro, 2026-12-23)."""
    offer = find(nodes, BUTTON, cls="unlock__action")
    if offer:
        words = next((n.name for n in reversed(nodes[:nodes.index(offer)]) if n.type == TEXT and n.name.strip()), offer.name)
        return Failure("MODEL_UNAVAILABLE", "这个账号的套餐没有这个模型：" + clean(words))
    return None


def unpaid(nodes):
    """Only the subscription may be used: a selected API key would be billed."""
    return find(nodes, BUTTON, "No API key selected", "paid-api-key-button") is not None


# Temperature and the panel of the system instruction.

def temperature_box(nodes):
    return find(nodes, SPINNER, "Temperature")


def temperature_slider(nodes):
    return find(nodes, SLIDER, "Temperature")


def instruction_card(nodes):
    return find(nodes, BUTTON, cls="system-instructions-card")


def instruction_box(nodes):
    return find(nodes, EDIT, "System instructions", "in-run-settings")


def instruction_title(nodes):
    box = instruction_box(nodes)
    return next((n for n in reversed(nodes[:nodes.index(box)]) if n.type == EDIT), None) if box else None


def instruction_list(nodes):
    """It shows the title of the instruction in use, or its first entry, "+ Create new instruction"."""
    box = instruction_box(nodes)
    return next((n for n in reversed(nodes[:nodes.index(box)]) if n.type == COMBO), None) if box else None


# Files and the JSON schema.

def attach_menu(nodes):
    return next((n for n in nodes if n.type == BUTTON and has(n, "mat-mdc-menu-trigger")
                 and has(n, "ms-button-filter-chip")), None)


def upload_item(nodes):
    return find(nodes, MENU_ITEM, cls="upload-file-menu-item")


def attachments(nodes):
    """(how many files stand in the prompt box, whether all are taken in)"""
    start = next((i for i, n in enumerate(nodes) if has(n, "prompt-box-container")), len(nodes))
    end = next((i for i in range(start, len(nodes)) if has(nodes[i], "ctrl-enter-submits")), len(nodes))
    box = nodes[start:end]
    return (sum(n.type == BUTTON and has(n, "action-button") and n.name.startswith(("Remove", "移除", "删除")) for n in box),
            not any(n.type == TEXT and n.name.startswith(("Loading", "Uploading", "正在")) for n in box))


def schema_switch(nodes):
    return find(nodes, BUTTON, "Structured outputs", "mdc-switch")


def schema_tab(nodes):
    return find(nodes, TAB, "Code Editor")


def schema_box(nodes):
    return find(nodes, EDIT, "Enter a JSON schema")


def schema_save(nodes):
    return find(nodes, BUTTON, "Save", "ms-button-primary")


# The speech page.

def new_speech(nodes):
    return find(nodes, BUTTON, cls="create-dialog-card")


def add_block(nodes):
    return find(nodes, BUTTON, cls="add-speech-block-button")


def blocks(nodes, type, cls=None):
    """That part of every speech block, in order."""
    return [n for n in nodes if n.type == type and (has(n, cls) if cls else n.name == "Speech block text")]


def nth(index, *part):
    """What picks that part of one speech block."""
    return lambda nodes: next(iter(blocks(nodes, *part)[index:index + 1]), None)


def voice_search(nodes):
    return find(nodes, EDIT, "Search voices")


def voice_card(name):
    """The current voice has a remark behind its name."""
    return lambda nodes: next((n for n in nodes if n.type == BUTTON and has(n, "voice-card-content")
                               and n.name.split(" (")[0].casefold() == name.casefold()), None)


def close_panel(nodes):
    return next((n for n in nodes if n.type == BUTTON and n.name in ("Close panel", "关闭面板")), None)


def download_button(nodes):
    return find(nodes, BUTTON, cls="download-button")


# ---- The window. ----

class Window:
    def __init__(self, exe, profile):
        if sys.platform != "win32":
            raise Failure("PLATFORM_UNSUPPORTED", "这个额度池靠 Windows 界面自动化操作网页，这台电脑的系统暂不支持。")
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

    def launch(self, url, job, *args):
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
            # After a browser was ended by force, the next one asks to restore its pages, over the page.
            "--hide-crash-restore-bubble",
            # Off the screen; a window reported as covered would stop drawing.
            "--window-position=-2400,100", "--window-size=1500,1000",
            "--disable-features=CalculateNativeWinOcclusion", *args, url])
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
                                          (10005, "IUIAutomationExpandCollapsePattern", "Expand"),
                                          (10010, "IUIAutomationSelectionItemPattern", "Select")):
            pattern = self._pattern(element, number, interface)
            if pattern:
                getattr(pattern, action)()
                return True
        return False

    def chosen(self, choose):
        """Whether a radio button or list item is the selected one. None when it says nothing."""
        element = self.element(choose)
        pattern = element and self._pattern(element, 10010, "IUIAutomationSelectionItemPattern")
        try:
            return bool(pattern.CurrentIsSelected) if pattern else None
        except Exception:
            return None

    def ticked(self, choose):
        """Whether a check box is ticked."""
        element = self.element(choose)
        pattern = element and self._pattern(element, 10015, "IUIAutomationTogglePattern")
        return pattern.CurrentToggleState == 1 if pattern else None

    def fill(self, text, box=prompt_box):
        element = self.element(box)
        pattern = element and self._pattern(element, 10002, "IUIAutomationValuePattern")
        if pattern:
            pattern.SetValue(text)

    def filled(self, box=prompt_box):
        """All of a text box. Its value would be cut at 10,000 bytes, its text is not."""
        element = self.element(box)
        pattern = element and self._pattern(element, 10014, "IUIAutomationTextPattern")
        return pattern.DocumentRange.GetText(-1) if pattern else ""

    def number(self, choose):
        element = self.element(choose)
        pattern = element and self._pattern(element, 10003, "IUIAutomationRangeValuePattern")
        return pattern.CurrentValue if pattern else None

    def slide(self, value, choose):
        element = self.element(choose)
        pattern = element and self._pattern(element, 10003, "IUIAutomationRangeValuePattern")
        if pattern:
            pattern.SetValue(value)

    def value(self, box):
        """Up to 10,000 bytes of a text box, without the hint that `filled` gives for an empty one."""
        element = self.element(box)
        pattern = element and self._pattern(element, 10002, "IUIAutomationValuePattern")
        return pattern.CurrentValue or "" if pattern else None

    def _file_dialogs(self):
        import win32con
        import win32gui
        found = []

        def visit(handle, _):
            if (win32gui.GetClassName(handle) == "#32770" and win32gui.IsWindowVisible(handle)
                    and win32gui.GetWindow(handle, win32con.GW_OWNER) == self.handle):
                found.append(handle)
        win32gui.EnumWindows(visit, None)
        return found

    def pick_file(self, choose, path):
        """Press what opens the system's file dialog and open `path` in it. False if that fails.

        By window messages: pressing its button through UI Automation, or giving anything the
        focus, would bring the browser to the foreground.
        """
        import win32con
        import win32gui
        if not self.press(choose):
            return False
        opened = wait_for(self._file_dialogs, 8, every=.01)
        if not opened:
            return False
        dialog = opened[0]
        # It opens on the screen, whatever the place of its owner.
        win32gui.SetWindowPos(dialog, 0, -2400, 100, 0, 0,
                              win32con.SWP_NOSIZE | win32con.SWP_NOZORDER | win32con.SWP_NOACTIVATE)

        def name_box():
            boxes = []

            def visit(child, _):
                if win32gui.GetClassName(child) == "Edit" and win32gui.GetDlgCtrlID(child) == 1148:
                    boxes.append(child)
            with suppress(win32gui.error):
                win32gui.EnumChildWindows(dialog, visit, None)
            return boxes
        boxes = wait_for(name_box, 5, every=.1)
        if boxes:
            time.sleep(.3)  # the dialog still fills itself in
            win32gui.SendMessage(boxes[0], win32con.WM_SETTEXT, 0, path)
            win32gui.PostMessage(dialog, win32con.WM_COMMAND, win32con.IDOK, win32gui.GetDlgItem(dialog, win32con.IDOK))
            if wait_for(lambda: not win32gui.IsWindow(dialog), 8, every=.1):
                return True
        with suppress(win32gui.error):
            win32gui.PostMessage(dialog, win32con.WM_COMMAND, win32con.IDCANCEL, 0)
        return False


def save_downloads_to(profile, folder):
    """Have this browser save files there without asking, and without a bubble on the screen.

    Only while it is closed: it writes its settings back when it ends.
    """
    file = profile / "Default" / "Preferences"
    try:
        settings = json.loads(file.read_text(encoding="utf-8"))
        wanted = dict(download=dict(default_directory=str(folder), prompt_for_download=False),
                      download_bubble=dict(partial_view_enabled=False))
        if all(settings.get(group, {}).get(key) == value for group, values in wanted.items() for key, value in values.items()):
            return
        for group, values in wanted.items():
            settings.setdefault(group, {}).update(values)
        temporary = file.with_name("Preferences.gam")
        temporary.write_text(json.dumps(settings, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        os.replace(temporary, file)
    except (OSError, ValueError, AttributeError):
        raise Failure("INVALID_PROFILE", "没能设置专用浏览器的下载目录。") from None


@contextmanager
def opened(exe, profile, url, downloads=None):
    browser.require_closed(exe, profile)
    if downloads:
        save_downloads_to(profile, downloads)
    # Windows ends the browser with this process, however it ends.
    job = browser.browser_job()
    window = Window(exe, profile)
    try:
        # The speech page plays what it made.
        window.launch(url, job, *(["--mute-audio"] if downloads else []))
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


def load(window, model, arrived):
    """Wait for the page and return its nodes once `arrived` accepts them."""
    def loaded():
        nodes = window.nodes()
        problem = blocked(nodes)
        if problem:
            raise problem
        return arrived(nodes) and shows(nodes, model) and nodes
    nodes = wait_for(loaded, READY_SECONDS)
    if not nodes:
        nodes = window.nodes()
        seen = notice(nodes)
        if seen:
            raise Failure(seen[0], seen[1])
        if dialog(nodes):
            raise Failure("CONSENT_REQUIRED", "AI Studio 弹出了需要本人处理的窗口：" + clean(dialog(nodes).name))
        if arrived(nodes):
            raise Failure("MODEL_UNAVAILABLE", f"AI Studio 没有切到模型 {model}。")
        raise Failure("PAGE_CHANGED", "AI Studio 页面没有出现输入框。")
    time.sleep(1)  # the settings panel still settles after the prompt box appears
    # A new account sees this page for almost a second before it is sent to its first pages.
    nodes = window.nodes()
    problem = blocked(nodes) or locked(nodes)
    if problem:
        raise problem


def ready_to_run(window, model):
    """The page just before Run, or the reason why it must not be pressed."""
    nodes = wait_for(lambda: (n := window.nodes()) and (b := run_button(n)) and b.enabled and n, 5)
    if not nodes:
        raise Failure("PAGE_CHANGED", "运行按钮一直不可用。")
    if not shows(nodes, model):
        raise Failure("MODEL_UNAVAILABLE", f"AI Studio 没有切到模型 {model}。")
    if locked(nodes):
        raise locked(nodes)
    if not unpaid(nodes):
        raise Failure("PAID_KEY", "页面没有显示“No API key selected”，可能会用付费密钥，未发送。")
    return nodes


def enter(window, text, *box):
    text = re.sub(r"\r\n?", "\n", text)  # as the text box keeps it
    window.fill(text, *box)
    if not wait_for(lambda: window.filled(*box).rstrip() == text.rstrip(), 8):
        raise Failure("PAGE_CHANGED", "提示词没有完整填进输入框。")


def prepare(window, request):
    """Settings as asked and the prompt filled in. Nothing is sent here."""
    model = request["model"]
    if request.get("thinking"):
        choose_thinking(window, THINKING[request["thinking"]])
    # The two below are brought back to their defaults when they are not asked for.
    choose_temperature(window, request.get("temperature"))
    choose_instruction(window, request.get("systemInstruction"))
    choose_schema(window, request.get("schema"))
    # The page keeps this switch from one visit to the next, so it is set every time.
    choose_search(window, request.get("webSearch"))
    enter(window, request["prompt"])
    # Last, as the page stores them in the account's Drive at once.
    if request.get("files"):
        attach(window, request["files"])
    return ready_to_run(window, model)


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


def choose_temperature(window, wanted):
    if not temperature_slider(window.nodes()):
        if wanted is None:
            return
        raise Failure("UNSUPPORTED_SETTING", "这个模型没有温度可调。")
    target = TEMPERATURE if wanted is None else wanted
    same = lambda: all((now := window.number(part)) is not None and abs(now - target) < 1e-4
                       for part in (temperature_box, temperature_slider))
    if same():
        return
    # The slider, as the page does not take over what is put into the box beside it.
    window.slide(target, temperature_slider)
    if not wait_for(same, 5):
        raise Failure("UNSUPPORTED_SETTING", f"温度没有设成 {target:g}。")


def choose_instruction(window, text):
    if not instruction_card(window.nodes()):
        if text is None:
            return
        raise Failure("UNSUPPORTED_SETTING", "这个模型不支持系统指令。")
    window.press(instruction_card)
    if not wait_for(lambda: instruction_list(window.nodes()), 5):
        raise Failure("PAGE_CHANGED", "系统指令的面板没有打开。")
    if text is None:
        # A new chat has none, so there is nothing to do as long as the page stays that way.
        if window.value(instruction_box) != "":
            pick_instruction(window, None)
            if not wait_for(lambda: window.value(instruction_box) == "", 5):
                raise Failure("UNSUPPORTED_SETTING", "上次的系统指令没有清掉。")
    else:
        titled = lambda: (n := instruction_list(window.nodes())) and n.name == INSTRUCTION_TITLE
        pick_instruction(window, INSTRUCTION_TITLE)
        if not wait_for(titled, 1):
            window.fill(INSTRUCTION_TITLE, instruction_title)
            time.sleep(1)  # saved a moment later; the title would be lost if the text came at once
        text = re.sub(r"\r\n?", "\n", text)
        window.fill(text, instruction_box)
        time.sleep(1)
        if not wait_for(lambda: titled() and window.filled(instruction_box).rstrip() == text.rstrip(), 8):
            raise Failure("UNSUPPORTED_SETTING", "系统指令没有完整填进去。")
    window.press(close_panel)
    if not wait_for(lambda: (n := window.nodes()) and not instruction_box(n) and prompt_box(n), 5):
        raise Failure("PAGE_CHANGED", "系统指令的面板没有关上。")


def pick_instruction(window, title):
    """Choose the entry with that title. Without one, or for None, the first, which is a new one."""
    listed = lambda nodes: [n for n in nodes if n.type == OPTION and has(n, "mat-mdc-option")]
    window.press(instruction_list)
    if not wait_for(lambda: listed(window.nodes()), 5):
        raise Failure("PAGE_CHANGED", "系统指令的列表没有打开。")
    window.press(lambda nodes: next((n for n in listed(nodes) if n.name.strip() == title), None) or listed(nodes)[0])
    if not wait_for(lambda: not listed(window.nodes()), 5):
        raise Failure("PAGE_CHANGED", "系统指令的列表没有关上。")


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


def choose_schema(window, schema):
    """Have the reply follow this JSON schema, or none. The page checks the schema itself."""
    switch = schema_switch(window.nodes())
    if has(switch, "mdc-switch--selected") if switch else False:
        window.press(schema_switch)
        if not wait_for(lambda: (n := schema_switch(window.nodes())) and not has(n, "mdc-switch--selected"), 5):
            raise Failure("PAGE_CHANGED", "结构化输出没有关掉。")
    if schema is None:
        return
    if not switch or not switch.enabled:
        raise Failure("UNSUPPORTED_SETTING", "这个模型不支持结构化输出。")
    # Turning it on opens the editor.
    window.press(schema_switch)
    if not wait_for(lambda: schema_tab(window.nodes()), 5):
        raise Failure("PAGE_CHANGED", "结构化输出的编辑框没有打开。")
    window.press(schema_tab)
    if not wait_for(lambda: schema_box(window.nodes()), 5):
        raise Failure("PAGE_CHANGED", "结构化输出的编辑框没有打开。")
    enter(window, schema, schema_box)
    time.sleep(.8)  # the page checks it as it changes
    nodes = window.nodes()
    save = schema_save(nodes)
    if not save or not save.enabled:
        start = next((i for i, n in enumerate(nodes) if schema_box(nodes) is n), len(nodes))
        words = " ".join(n.name for n in nodes[start:] if n.type == TEXT)
        raise Failure("UNSUPPORTED_SETTING", "页面不接受这个 schema：" + clean(words))
    window.press(schema_save)
    if not wait_for(lambda: (n := schema_switch(window.nodes())) and has(n, "mdc-switch--selected"), 5):
        raise Failure("PAGE_CHANGED", "结构化输出没有打开。")


def attach(window, files):
    """Upload the files one after another and wait until the page has read them all."""
    end = time.monotonic() + UPLOAD_SECONDS
    known = frozenset(n.name for n in window.nodes())

    def look():
        nodes = window.nodes()
        problem = blocked(nodes)
        if problem:
            raise problem
        if dialog(nodes):
            raise Failure("CONSENT_REQUIRED", "上传文件前 AI Studio 要本人确认：" + clean(dialog(nodes).name))
        return nodes

    def failed(number):
        seen = notice(window.nodes(), known)
        return Failure("UPLOAD_FAILED", f"第 {number} 个文件没有传上去。" + (seen[1] if seen else ""))
    for number, path in enumerate(files, 1):
        window.press(attach_menu)
        if not wait_for(lambda: upload_item(window.nodes()), 5):
            raise Failure("PAGE_CHANGED", "没有找到上传文件的菜单。")
        if not window.pick_file(upload_item, path):
            raise failed(number)
        if not wait_for(lambda: attachments(look())[0] == number, 30):
            raise failed(number)
        steady = 0
        while steady < 3:  # its label may come a moment after the file itself
            time.sleep(.5)
            count, done = attachments(look())
            steady = steady + 1 if done and count == number else 0
            if count < number or time.monotonic() > end:
                raise failed(number)


def prepare_speech(window, request):
    """Every block with its text, voice and style. Nothing is sent here."""
    model, parts, voices = request["model"], request["blocks"], request["voices"]
    window.press(new_speech)
    if not wait_for(lambda: blocks(window.nodes(), EDIT), 10):
        raise Failure("PAGE_CHANGED", "语音页面没有出现文本框。")
    for count in range(1, len(parts)):
        window.press(add_block)
        # The page gives the blocks to its two speakers in turn.
        if not wait_for(lambda: len(blocks(window.nodes(), EDIT)) == count + 1, 5):
            raise Failure("PAGE_CHANGED", "没能加上下一段台词。")
    for index, voice in enumerate(voices):
        if voice:
            choose_voice(window, index, voice)
    for index, part in enumerate(parts):
        enter(window, part["text"], nth(index, EDIT))
        if part.get("style"):
            choose_style(window, index, STYLES[part["style"]])
    nodes = ready_to_run(window, model)
    chips = [n.name for n in blocks(nodes, BUTTON, "voice-chip")]
    named = [chip.partition(" - ") for chip in chips]
    if len(chips) != len(parts) or any(
            speaker != f"Speaker {i % 2 + 1}" or voices[i % 2] and voice.casefold() != voices[i % 2].casefold()
            for i, (speaker, _, voice) in enumerate(named)):
        raise Failure("PAGE_CHANGED", "页面上的说话人和声音对不上：" + clean("、".join(chips)))
    return nodes, [voice for _, _, voice in named[:len(voices)]]


def choose_voice(window, index, voice):
    window.press(nth(index, BUTTON, "voice-chip"))
    if not wait_for(lambda: voice_search(window.nodes()), 8):
        raise Failure("PAGE_CHANGED", "选声音的面板没有打开。")
    window.fill(voice, voice_search)
    card = voice_card(voice)
    if not wait_for(lambda: card(window.nodes()), 6):
        raise Failure("UNSUPPORTED_SETTING", f"页面上没有叫 {voice} 的声音。")
    time.sleep(.5)  # the list is still being narrowed down
    window.press(card)
    if not wait_for(lambda: (n := card(window.nodes())) and "(" in n.name, 5):
        raise Failure("PAGE_CHANGED", "声音没有切换成功。")
    window.press(close_panel)
    if not wait_for(lambda: (n := window.nodes()) and not voice_search(n) and blocks(n, EDIT), 5):
        raise Failure("PAGE_CHANGED", "选声音的面板没有关上。")


def choose_style(window, index, label):
    chip = nth(index, BUTTON, "attribute-chip")
    item = lambda nodes: next((n for n in nodes if n.type == MENU_ITEM and has(n, "attribute-menu-item")
                               and n.name.split(" ")[0] == label), None)
    window.press(chip)
    if not wait_for(lambda: item(window.nodes()), 5):
        raise Failure("UNSUPPORTED_SETTING", f"页面上没有 {label} 这种风格。")
    window.press(item)
    if not wait_for(lambda: (nodes := window.nodes()) and not item(nodes) and (n := chip(nodes)) and has(n, "has-style"), 5):
        raise Failure("PAGE_CHANGED", "说话风格没有切换成功。")


def follow(window, before, look, settled):
    """Press Run once and wait for the end. Never presses it again.

    `look(nodes, known)` is what must hold still for two seconds once the page has stopped;
    `settled(state, nodes, elapsed)` is then true when all is done, or raises. A limit it raises is
    marked `partial` once anything had begun: something was on the page, or it was at work for
    longer than a refusal takes. That the button says Stop is not enough, as it does so at once.
    """
    known = frozenset(n.name for n in before)
    if not window.press(run_button):
        raise Failure("STUDIO_UNCONFIRMED", "没有确认运行按钮是否按下。", "unknown")
    started = time.monotonic()
    last, quiet, finished, began = None, 0, 0, False
    while True:
        time.sleep(.5)
        nodes = window.nodes()
        elapsed = time.monotonic() - started
        busy = (button := run_button(nodes)) and button.name.startswith(("Stop", "停止"))
        began = began or bool(busy and elapsed > START_SECONDS) or begun(nodes, known)
        problem = blocked(nodes)
        if problem:
            raise Failure(problem.error["code"], problem.error["message"], "unknown")
        if elapsed > REPLY_SECONDS:
            seen = notice(nodes, known)
            raise Failure("REPLY_TIMEOUT", seen[1] if seen else "", "unknown")
        if declines_drive(nodes):
            attempt(window, declines_drive)
        elif dialog(nodes):
            raise unexpected(nodes, began)
        elif run_button(nodes) and not running(nodes):
            state = look(nodes, known)
            quiet, last = quiet + 1 if state == last else 0, state
            finished = finished or elapsed
            # Settled for two seconds: the Drive offer comes about a second after the reply.
            try:
                if quiet >= 4 and settled(state, nodes, elapsed):
                    return finished
            except Failure as exc:
                if began and exc.error["code"] == "STUDIO_QUOTA_EXHAUSTED":
                    exc.error["partial"] = True
                raise
            continue
        last, quiet, finished = None, 0, 0


def generate(window, before):
    def look(nodes, known):
        reply = answer(nodes)
        text, laid_out = text_of(reply), rendered(reply)
        return text, laid_out, notice(nodes, known, replied=bool(text and laid_out))

    def settled(state, nodes, elapsed):
        text, laid_out, seen = state
        if text and laid_out and not seen:
            return True
        # Raw mode left on by an earlier visit: only a real reply gets laid out again.
        switched = switch_raw(window, False) if text and not laid_out else None
        if switched:
            return True
        if seen:
            # Words are a reply. Only if they are the message and nothing else, and the page did
            # turn raw mode over without laying them out, are they an error in place of one.
            raise told(seen, partial=bool(text) and (switched is None or clean(text) != seen[1]))
        if elapsed > START_SECONDS:
            if not turns(nodes, "user"):
                raise Failure("STUDIO_UNCONFIRMED", "按下运行后页面没有出现这条消息。", "unknown")
            raise Failure("STUDIO_EMPTY", "AI Studio 停下来了，但没有给出回复，也没有说明原因。", "completed")
        return False
    return follow(window, before, look, settled)


def speak(window, before):
    def look(nodes, known):
        button = download_button(nodes)
        return bool(button and button.enabled), notice(nodes, known)

    def settled(state, nodes, elapsed):
        done, seen = state
        if seen:
            raise Failure(seen[0], seen[1], "completed")
        # The player appears as soon as the page takes the request.
        if not download_button(nodes) and elapsed > START_SECONDS:
            raise Failure("STUDIO_UNCONFIRMED", "按下运行后页面没有反应。", "unknown")
        if not done and elapsed > START_SECONDS:
            raise Failure("STUDIO_EMPTY", "AI Studio 停下来了，但没有给出音频，也没有说明原因。", "completed")
        return done
    return follow(window, before, look, settled)


def save_audio(window, downloads, stage):
    """Download the finished audio and hand it over in `stage`. Asking twice generates nothing."""
    before = set(downloads.iterdir())

    def arrived():
        for file in set(downloads.iterdir()) - before:
            if file.suffix.lower() == ".wav":
                data = file.read_bytes()
                # The header says how long the whole file is.
                if data[:4] == b"RIFF" and len(data) >= int.from_bytes(data[4:8], "little") + 8:
                    return data
        return None

    try:
        for _ in range(2):
            attempt(window, download_button)
            data = wait_for(lambda: quietly(arrived), 20)
            if data:
                (stage / "speech.wav").write_bytes(data)
                return dict(name="speech.wav", sizeBytes=len(data), sha256=hashlib.sha256(data).hexdigest())
        raise Failure("DOWNLOAD_FAILED", "", "completed")
    finally:
        for file in set(downloads.iterdir()) - before:
            with suppress(OSError):
                file.unlink()


def quietly(check):
    with suppress(OSError):  # still being written or renamed
        return check()
    return None


def attempt(window, choose):
    """A press that may fail while the page redraws: the caller looks at the page again."""
    with suppress(Exception):
        return window.press(choose)
    return False


def switch_raw(window, wanted):
    """Turn raw mode on or off through the page's menu. True once the reply shows it, None if the
    page did not take the press."""
    shown = lambda: (reply := answer(window.nodes())) and text_of(reply) and rendered(reply) != wanted
    if shown():
        return True
    attempt(window, overflow_menu)
    if not wait_for(lambda: raw_mode(window.nodes()), 5) or not attempt(window, raw_mode):
        return None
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


def text_request(request):
    files, schema = request.get("files"), request.get("schema")
    instruction, temperature = request.get("systemInstruction"), request.get("temperature")
    return ((instruction is None or valid(instruction))
            and (temperature is None or type(temperature) in (int, float) and 0 <= temperature <= 2)
            and valid(request.get("prompt")) and request.get("thinking") in (None, *THINKING)
            and request.get("webSearch") in (None, True, False) and (schema is None or valid(schema))
            and (files is None or isinstance(files, list) and all(valid(f) and Path(f).is_absolute() for f in files)))


def speech_request(request):
    parts, voices = request.get("blocks"), request.get("voices")
    return (isinstance(parts, list) and isinstance(voices, list) and len(parts) > 0
            and len(voices) == min(len(parts), 2) and all(v is None or valid(v) for v in voices)
            and all(isinstance(p, dict) and valid(p.get("text")) and p.get("style") in (None, *STYLES) for p in parts)
            and valid(request.get("stagingDir")) and Path(request["stagingDir"]).is_dir())


def handle(request, announce):
    if isinstance(request, dict) and request.get("action") == "image":
        import aistudio_image
        return aistudio_image.handle(request, announce)
    import aistudio_music as music
    if (not isinstance(request, dict) or not valid(request.get("model"))
            or not re.fullmatch(r"[a-z0-9.-]{1,64}", request["model"])
            or not {"generate": text_request, "speech": speech_request, "music": music.valid_request}.get(request.get("action"), lambda _: False)(request)):
        raise Failure("INVALID_REQUEST", "Invalid AI Studio request.")
    speech = request["action"] == "speech"
    # They were there when the request was accepted, but it may have waited for hours since.
    if not all(Path(file).is_file() for file in request.get("files") or []):
        raise Failure("UPLOAD_FAILED", "要附的文件已经不在原处。")
    vault = Vault(request.get("accountId"))
    with vault.locked():
        exe, profile = browser.browser_profile(vault)
        downloads = profile.parent / "downloads" if speech or request["action"] == "music" else None
        if downloads:
            downloads.mkdir(exist_ok=True)
        for left in reversed(range(OPENINGS)):
            with opened(exe, profile, PAGE + quote(request["model"], safe=""), downloads) as window:
                try:
                    if request["action"] == "music":
                        load(window, request["model"], music.arrived)
                    else:
                        arrive(window, request["model"], speech)
                except Welcome:
                    if left:
                        continue
                    raise
                return (music.answered if request["action"] == "music" else answered)(window, request, announce, downloads)


def arrive(window, model, speech):
    load(window, model, new_speech if speech else lambda nodes: prompt_box(nodes) and run_button(nodes))


def answered(window, request, announce, downloads):
    speech = downloads is not None
    if speech:
        before, voices = prepare_speech(window, request)
    else:
        before = prepare(window, request)
    announce()
    try:
        seconds = (speak if speech else generate)(window, before)
        result = dict(model=request["model"], generationSeconds=round(seconds, 1))
        if speech:
            return dict(result, voices=voices, file=save_audio(window, downloads, Path(request["stagingDir"])))
        return dict(result, **read_reply(window))
    except Failure:
        raise
    except Exception:
        raise Failure("WORKER_ERROR", "AI Studio 已提交，读取结果时出错。", "unknown") from None


def process(request, announce=lambda: None, work=None):
    try:
        return {"ok": True, "result": (work or handle)(request, announce)}
    except Failure as exc:
        return {"ok": False, "error": exc.error}
    except Exception:
        return {"ok": False, "error": Failure("WORKER_ERROR", "AI Studio worker failed.").error}


def main(work=None):
    # Third-party code must not write into the reply.
    out = os.dup(1)
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    try:
        request = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
    except Exception:
        request = None
    reply = process(request, lambda: os.write(out, b'{"event":"submitted"}\n'), work)
    with os.fdopen(out, "wb") as stream:
        stream.write(json.dumps(reply, ensure_ascii=False).encode() + b"\n")


if __name__ == "__main__":
    main()
