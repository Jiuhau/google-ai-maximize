"""Google AI Mode worker: one request per process, driven through Windows UI Automation.

src/aimode.js runs it as `python -I direct/aimode.py`, the same way as direct/aistudio.py:

stdin   one JSON line: {"accountId": "<alias>", "action": "search", "query": "...", "model": "Neon"}
        `model` is optional: without it the page's model menu is not touched.
stdout  optionally {"event":"submitted"} on a line of its own, written just before the query leaves
        this machine and never for a request that is not sent; then one reply line, either
        {"ok": true, "result": {"text": "...", "sources": [{"title": "...", "url": "https://..."}],
                                "model": "...", "conversationId": "..."}}
        `model` only when one was asked for: what the page had selected at the time of sending.
        {"ok": false, "error": {"code": "...", "message": "...", "retryable": false,
                                "remoteState": "notStarted" | "completed" | "unknown"}}
        An allowance that is used up is QUOTA_EXHAUSTED, with "partial": true in the error when
        part of an answer came all the same. A human check or "unusual traffic" page is
        VERIFICATION_REQUIRED, which rests the whole pool: never click or retry it here.
environment  GAM_HOME, GAM_PROXY and the usual proxy variables. stderr is not read.

The account's dedicated browser is opened as for AI Studio (an ordinary Chrome window outside the
screen, without a debugging port, closed again afterwards), under the account's lock. No button
that agrees to anything is ever pressed, and nothing is ever sent a second time.
"""

import json
import os
import re
import sys
import time
from contextlib import suppress
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import aistudio as studio
import dedicated_browser as browser
from aistudio import BUTTON, EDIT, LINK, TEXT, clean, find, has, wait_for
from vault import Failure, Vault, valid

# The page is read by its Chinese words, so it is asked for in Chinese whatever the account prefers.
PAGE = "https://www.google.com/search?udm=50&hl=zh-CN"
MODELS = ("Hydrogen", "Helium", "Neon", "Carbon")
RADIO = 13  # UI Automation control type, minus 50000
READY_SECONDS = 45
START_SECONDS = 30
STALL_SECONDS = 10  # this long without a change, an error message is taken as one
REPLY_SECONDS = 180  # src/aimode.js ends the whole process after 5 minutes
HISTORY_SECONDS = 30  # for a reply that is there already
MESSAGE_LENGTH = 300  # an error message is shorter than this, a reply still being written may not be
REPLIED = "AI 模式针对"  # the heading of a reply, for screen readers
MENU = "添加文件、工具并选择模型"
MORE_SOURCES = "显示所有相关结果"
# The offer to link Google apps, over the whole page. Neither of its buttons is ever pressed.
OFFER_TITLE, OFFER_DECLINE = "开启个性化智能服务", "不关联内容应用，直接使用"
ERROR_WORDS = re.compile(r"出错了|请稍后重试|something went wrong|an error (?:has )?occurred", re.I)
NOTICES = dict(studio.NOTICES)


class Offer(Exception):
    """The page is covered by the offer to link Google apps."""


# ---- What a page snapshot says. Plain functions of the nodes in document order. ----

def prompt_box(nodes):
    return find(nodes, EDIT, cls="ITIRGe")


def send_button(nodes):
    return find(nodes, BUTTON, "发送", "uMMzHc")


def menu_button(nodes):
    return find(nodes, BUTTON, MENU)


def radio(name):
    return lambda nodes: find(nodes, RADIO, name)


def signed_in(nodes):
    """Without this AI Mode still answers, to nobody and not from the subscription."""
    return any(n.type == BUTTON and n.name.startswith("Google 账号") for n in nodes)


def offered(nodes):
    return any(n.type == TEXT and n.name.startswith(OFFER_TITLE)
               or n.type == BUTTON and n.name == OFFER_DECLINE for n in nodes)


def blocked(nodes, state="notStarted"):
    """Why this page can never take or answer a prompt, if its address already says so."""
    address = urlsplit(nodes[0].value) if nodes else urlsplit("")
    if address.hostname == "accounts.google.com":
        return Failure("LOGIN_REQUIRED", "Google 要求重新登录。", state)
    if "/sorry/" in address.path:
        return Failure("VERIFICATION_REQUIRED", "Google 要求人机验证。", state)
    if address.hostname == "consent.google.com":
        return Failure("CONSENT_REQUIRED", "Google 显示了要本人同意的页面。", state)
    return None


def heading(nodes, start):
    """Where the heading for screen readers that begins with `start` stands. Told by its words
    alone: its class is not on every page that has it."""
    return next((i for i, n in enumerate(nodes) if n.type == TEXT and n.name.startswith(start)), None)


def asked(nodes, query):
    """Whether the conversation on the page is the one that begins with this question.

    The heading of the reply quotes it, both while it is being written and when it is opened
    from the history. Only the latter also has a heading of the question itself.
    """
    at = heading(nodes, REPLIED)
    if at is None:
        return False
    shown = nodes[at].name[len(REPLIED):].removesuffix("的回复").strip().removeprefix("“").removesuffix("”")
    shown, wanted = ("".join(text.split()) for text in (shown, query))
    return shown[:100] == wanted[:100]


def bounds(nodes):
    """(the heading of the reply, the toolbar under it). The toolbar comes when the reply is done."""
    head = heading(nodes, REPLIED)
    if head is None:
        return None, None
    return head, next((i for i in range(head, len(nodes)) if has(nodes[i], "HN5tSb")), None)


def standing(nodes, query):
    """The words that stand where a reply would, or that the page adds beside the conversation.
    The question and the places that repeat it do not count."""
    squeezed = "".join(query.split())
    head, bar = bounds(nodes)
    part = nodes[head + 1:bar] if head is not None else nodes
    return [n.name for n in part if n.type == TEXT and not has(n, "iMqumd") and n.name.strip()
            and "".join(n.name.split()) not in squeezed and squeezed not in "".join(n.name.split())]


def complaint(words):
    """What the words say went wrong: (code, the words that say so)."""
    if sum(map(len, words)) > MESSAGE_LENGTH:
        return None
    for code, pattern in (("VERIFICATION_REQUIRED", NOTICES["VERIFICATION_REQUIRED"]),
                          ("QUOTA_EXHAUSTED", NOTICES["STUDIO_QUOTA_EXHAUSTED"]),
                          ("SEARCH_UNANSWERED", ERROR_WORDS)):
        if any(pattern.search(word) for word in words):
            return code, clean(" ".join(words))
    return None


def address_of(link):
    address = urlsplit(link)
    if address.hostname == "www.google.com" and address.path == "/url":
        link = parse_qs(address.query).get("q", [link])[0]
    return link.split("#:~:text=")[0]


def sources(nodes):
    """The sites named beside the sentences, then the rest of the list below the reply."""
    head, _ = bounds(nodes)
    found = {}
    # Marks beside the sentences, links within them, and the list below, which has the pages' titles.
    for cls in ("PMDqCb", "gQWhZ", "vIWmYe"):
        for node in nodes[head or 0:]:
            if node.type == LINK and has(node, cls):
                url = address_of(node.value)
                if url.startswith(("https://", "http://")):
                    title = node.name.strip() or urlsplit(url).hostname
                    if cls == "vIWmYe" or url not in found:
                        found[url] = dict(title=title, url=url)
    return list(found.values())


def conversation(nodes):
    """The id of the conversation in the page's address."""
    query = parse_qs(urlsplit(nodes[0].value).query) if nodes else {}
    value = query.get("mtid", [""])[0]
    return value if re.fullmatch(r"[A-Za-z0-9_-]{8,200}", value) else None


def tidy(text):
    """The reply as read from the page, without what is only there for screen readers."""
    text = re.sub(r"\r\n?", "\n", text)
    text = re.sub(r"\n?\[突显文字(?:开始|结束)\]\n?", "", text)
    text = "\n".join(line.rstrip() for line in text.replace("\ufffc", "").split("\n"))
    return re.sub(r"\n{3,}", "\n\n", text).strip()


# ---- Reading and pressing that needs the elements themselves. ----

def words_of_reply(window):
    """The text of the reply, without the marks that name its sources.

    Its plain words are not all nodes of their own (those of list entries are not), so they are
    taken from the page's text, between the heading of the reply and the toolbar.
    """
    pairs = window._pairs()
    nodes = [node for node, _ in pairs]
    head, bar = bounds(nodes)
    if bar is None:
        return ""
    with suppress(Exception):
        pattern = window._pattern(pairs[0][1], 10014, "IUIAutomationTextPattern")
        start, end = window.api.TextPatternRangeEndpoint_Start, window.api.TextPatternRangeEndpoint_End
        rest = pattern.RangeFromChild(pairs[head][1]).Clone()
        rest.MoveEndpointByRange(start, rest, end)
        rest.MoveEndpointByRange(end, pattern.RangeFromChild(pairs[bar][1]), start)
        parts, name = [], ""
        for node, element in pairs[head + 1:bar]:
            if any(has(node, cls) for cls in ("PMDqCb", "vDOt8c", "DXXowe")):
                mark = pattern.RangeFromChild(element)
                part = rest.Clone()
                part.MoveEndpointByRange(end, mark, start)
                parts.append(part.GetText(-1).removeprefix(name))
                # The range of a mark that is a link may hold its first character only. The text
                # then goes on from where it begins, and its name is taken off the next part.
                cut = node.type == LINK and node.name not in mark.GetText(-1)
                rest.MoveEndpointByRange(start, mark, start if cut else end)
                name = node.name if cut else ""
        text = tidy("".join([*parts, rest.GetText(-1).removeprefix(name)]))
        if text:
            return text
    # It is paid for: better without the words of lists than not at all.
    return tidy("\n".join(n.name for n in nodes[head + 1:bar] if n.type == TEXT and not has(n, "iMqumd")))


def radios(window):
    """{model: whether it is selected} of the open model menu; empty while the menu is closed."""
    for _ in range(3):
        with suppress(Exception):
            found = {}
            for node, element in window._pairs():
                if node.type == RADIO and node.name in MODELS:
                    pattern = window._pattern(element, 10010, "IUIAutomationSelectionItemPattern")
                    found[node.name] = bool(pattern and pattern.CurrentIsSelected)
            return found
        time.sleep(.2)
    return {}


def open_menu(window, model):
    if not studio.attempt(window, menu_button):
        raise Failure("PAGE_CHANGED", "页面上没有模型菜单。")
    shown = wait_for(lambda: (found := radios(window)) and model in found and found, 5)
    if not shown:
        if radios(window):
            raise Failure("MODEL_UNAVAILABLE", f"模型菜单里没有 {model}。")
        raise Failure("PAGE_CHANGED", "模型菜单里没有出现模型。")


def pick(window, model):
    """Press the model in the open menu, which closes it."""
    if not studio.attempt(window, radio(model)) or not wait_for(lambda: not radios(window), 5):
        raise Failure("MODEL_UNAVAILABLE", f"没能在模型菜单里点 {model}，未发送。")


def check_model(window, model):
    """Open the menu again and see the model selected, twice: a single look can miss what has not
    been drawn yet. Pressing the selected one again closes the menu and changes nothing."""
    open_menu(window, model)
    for _ in range(2):
        time.sleep(1)
        seen = radios(window)
        if [name for name, chosen in seen.items() if chosen] != [model]:
            raise Failure("MODEL_UNAVAILABLE", f"发送前没能核对到模型 {model} 处于选中状态，未发送。")
    pick(window, model)


# ---- One question. ----

def load(window):
    """Wait for the empty conversation page of a signed-in account."""
    def loaded():
        nodes = window.nodes()
        problem = blocked(nodes)
        if problem:
            raise problem
        if offered(nodes):
            raise Offer
        return prompt_box(nodes) and signed_in(nodes) and nodes

    if wait_for(loaded, READY_SECONDS):
        return
    nodes = window.nodes()
    # No reply can be taken for it here, so it may be of any length.
    check = next((n.name for n in nodes if n.type == TEXT and NOTICES["VERIFICATION_REQUIRED"].search(n.name)), None)
    if check:
        raise Failure("VERIFICATION_REQUIRED", clean(check))
    if prompt_box(nodes):
        raise Failure("LOGIN_REQUIRED", "页面没有显示已登录的账号。")
    raise Failure("PAGE_CHANGED", "AI Mode 页面没有出现输入框。")


def prepare(window, request):
    """The model if one was asked for, and the question filled in. Nothing is sent here."""
    model = request.get("model")
    if model:
        open_menu(window, model)
        pick(window, model)
    studio.enter(window, request["query"], prompt_box)
    if model:
        check_model(window, model)
    if not wait_for(lambda: (button := send_button(window.nodes())) and button.enabled, 5):
        raise Failure("PAGE_CHANGED", "发送按钮没有出现。")


def follow(window, query, started, seconds=REPLY_SECONDS):
    """Wait until the reply to `query` is done. Raises for what stands in its place."""
    last, since, seen_question = None, time.monotonic(), False
    while True:
        time.sleep(.5)
        nodes = window.nodes()
        now = time.monotonic()
        problem = blocked(nodes, "unknown")
        if problem:
            raise problem
        if offered(nodes):
            raise Offer
        seen_question = seen_question or asked(nodes, query)
        head, bar = bounds(nodes) if seen_question else (None, None)
        state = (bar is not None, tuple(n.name for n in (nodes[head:bar] if bar is not None else nodes) if n.type == TEXT))
        if state != last:
            last, since = state, now
        if bar is not None:
            if now - since >= 2:
                return
        elif now - since >= STALL_SECONDS:
            seen = complaint(standing(nodes, query))
            if seen:
                raise Failure(seen[0], seen[1], "unknown" if seen[0] == "VERIFICATION_REQUIRED" else "completed")
        if not seen_question and now - started > START_SECONDS:
            raise Failure("PAGE_CHANGED", "按下发送后页面没有出现这条问题。", "unknown")
        if now - started > seconds:
            words = clean(" ".join(standing(nodes, query))) if head is None or bar is None else ""
            raise Failure("REPLY_TIMEOUT", words, "unknown")


def read_reply(window, request):
    if studio.attempt(window, lambda nodes: find(nodes, BUTTON, MORE_SOURCES)):
        time.sleep(1.5)
    text = words_of_reply(window)
    if not text:
        raise Failure("SEARCH_UNANSWERED", "回复区域里没有文字。", "completed")
    nodes = window.nodes()
    result = dict(text=text, sources=sources(nodes))
    if request.get("model"):
        result["model"] = request["model"]
    if conversation(nodes):
        result["conversationId"] = conversation(nodes)
    return result


def lost(why):
    return Failure("CONSENT_REQUIRED", f"发送后弹出了“{OFFER_TITLE}”授权页（服务没有点任何按钮），{why}"
                   "回答在这个账号的 AI Mode 历史记录里。", "unknown")


def from_history(window, request):
    """After the offer: the reply was made all the same, and stands under the recent conversations."""
    try:
        load(window)

        def newest(nodes):
            return next((n for n in nodes if n.type == BUTTON and has(n, "qqMZif") and "，第 1 个" in n.name), None)

        if not wait_for(lambda: newest(window.nodes()), 20) or not studio.attempt(window, newest):
            raise lost("历史记录没有列出这条对话，")
        if not wait_for(lambda: asked(window.nodes(), request["query"]), 20):
            raise lost("历史记录最新一条不是这个问题，")
        follow(window, request["query"], time.monotonic(), HISTORY_SECONDS)
    except Offer:
        raise lost("再次打开时它还在，") from None
    return read_reply(window, request)


def search(request, announce):
    """Ask AI Mode `request["query"]` on the account `request["accountId"]`.

    Call `announce()` once, just before sending; return the "result" of the reply, or raise
    Failure(code, message, remoteState).
    """
    vault = Vault(request["accountId"])
    with vault.locked():
        exe, profile = browser.browser_profile(vault)
        for left in (True, False):
            with studio.opened(exe, profile, PAGE) as window:
                try:
                    load(window)
                except Offer:
                    if left:
                        continue
                    raise Failure("CONSENT_REQUIRED", f"页面连着显示“{OFFER_TITLE}”授权页，服务不点它的按钮。") from None
                prepare(window, request)
                announce()
                if not studio.attempt(window, send_button):
                    raise Failure("PAGE_CHANGED", "没有确认发送按钮是否按下。", "unknown")
                try:
                    follow(window, request["query"], time.monotonic())
                    return read_reply(window, request)
                except Offer:
                    break
        with studio.opened(exe, profile, PAGE) as window:
            return from_history(window, request)


def handle(request, announce):
    if not (isinstance(request, dict) and request.get("action") == "search"
            and valid(request.get("query")) and valid(request.get("accountId"))
            and request.get("model") in (None, *MODELS)):
        raise Failure("INVALID_REQUEST", "Invalid AI Mode request.")
    return search(request, announce)


def process(request, announce=lambda: None):
    sent = False

    def mark():
        nonlocal sent
        sent = True
        announce()

    try:
        return {"ok": True, "result": handle(request, mark)}
    except Failure as exc:
        # Once it has left, nothing may say it never did, such as a second window that fails to open.
        if sent and exc.error["remoteState"] == "notStarted":
            exc.error["remoteState"] = "unknown"
        return {"ok": False, "error": exc.error}
    except Exception:
        state = "unknown" if sent else "notStarted"
        return {"ok": False, "error": Failure("WORKER_ERROR", "AI Mode worker failed.", state).error}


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
