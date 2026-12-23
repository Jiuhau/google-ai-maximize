"""Google AI Mode worker: one request per process. Asking works the web page through Windows UI
Automation; reading a conversation that exists is in aimode_read.py, over plain HTTP.

src/aimode.js runs it as `python -I direct/aimode.py`, the same way as direct/aistudio.py:

stdin   one JSON line: {"accountId": "<alias>", "action": "search", "query": "...", "model": "Neon"}
        `model` is optional: without it the page's model menu is not touched.
        or {"accountId": "<alias>", "action": "get", "conversationId": "..."}, which only reads:
        no question, no "submitted" line, result as below plus "conversationId", "title",
        "createdAt", and "turns" when there is more than one
        or {"accountId": "<alias>", "action": "find", "query": "...", "sentAt": <unix seconds>,
        "model": "..."}, which only reads too: the answer of the question sent then, as below, or
        CONVERSATION_NOT_FOUND
stdout  optionally {"event":"submitted"} on a line of its own, written just before the query leaves
        this machine and never for a request that is not sent; then one reply line, either
        {"ok": true, "result": {"text": "...", "sources": [{"title": "...", "url": "https://..."}],
                                "model": "...", "conversationId": "..."}}
        `model` only when one was asked for: what the page had selected at the time of sending.
        {"ok": false, "error": {"code": "...", "message": "...", "retryable": false,
                                "remoteState": "notStarted" | "completed" | "unknown"}}
        An allowance that is used up is QUOTA_EXHAUSTED, with "partial": true in the error when
        anything of an answer came all the same: the request is then not for another account. A human check or "unusual traffic" page is
        VERIFICATION_REQUIRED, which rests the whole pool: never click or retry it here.
environment  GAM_HOME, GAM_PROXY and the usual proxy variables. stderr is not read.

The account's dedicated browser is opened as for AI Studio (an ordinary Chrome window outside the
screen, without a debugging port, closed again afterwards), under the account's lock. No button
that agrees to anything is ever pressed, and nothing is ever sent a second time. When a question
left and its outcome is unknown, the lock is let go and the account's history is read once for it.
"""

import json
import os
import re
import sys
import time
from contextlib import ExitStack, contextmanager, suppress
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
CELL, TABLE = 29, 36  # the same, for the rows and cells of a table and the table
ROW = "l2uqvb"
EXPORT = "导出到 Google 表格中"  # the button under each table
READY_SECONDS = 45
START_SECONDS = 30
STALL_SECONDS = 45  # this long without a change and without a toolbar, a notice is taken as one
REPLY_SECONDS = 180  # src/aimode.js ends the whole process after 6 minutes
OFFER_SECONDS = 90  # after sending, the window under the offer is not closed before this
HISTORY_SECONDS = 45  # for a reply that should be there already
BUSY_SECONDS = 90  # how long a question waits for the account, see `take`
# After these nothing more is asked of Google: it wants to know who is there, or to be signed in.
NO_LOOK_BACK = ("VERIFICATION_REQUIRED", "LOGIN_REQUIRED")
REPLIED = "AI 模式针对"  # the heading of a reply, for screen readers
MENU = "添加文件、工具并选择模型"
MORE_SOURCES = "显示所有相关结果"
# The offer to link Google apps, over the whole page. It is known by its two buttons, since its
# words may as well stand in a question or a reply. Neither of them is ever pressed.
OFFER_TITLE, OFFER_BUTTONS = "开启个性化智能服务", {"不关联内容应用，直接使用", "继续"}
NOTICES = dict(studio.NOTICES)  # loose words, only for a page that never showed its prompt box
LONG_TEXT = 80  # more text than this beside a notice is a reply, not what a notice goes on to say

# Notices that may stand where a reply would. Each has to be a whole sentence of its own: the same
# words are ordinary inside an answer about accounts, limits or robots.
VERIFICATION = re.compile(
    r"(?:[^。]{0,30}(?:检测到|发现)[^。]{0,30}异常流量[^。]{0,40}"
    r"|(?:[^。]{0,16}[，,])?请(?:完成|进行)人机身份验证[^。]{0,20}"
    r"|请(?:确认|验证|证明)(?:您|你)(?:不是机器人|是真人)[^。]{0,20}"
    r"|our systems have detected unusual traffic[^.]{0,80}"
    r"|unusual traffic from your computer network[^.]{0,80}"
    r"|(?:please )?(?:verify|confirm)(?: that)? you(?:'re|’re| are) (?:not a robot|(?:a )?human)[^.]{0,40}"
    r")[。.！!]?", re.I)
_LATER = (r"(?:请[^。]{0,30}|[^。]{0,12}?(?:后|再)(?:试|重置|使用|来|继续|恢复)[^。]{0,10}"
          r"|(?:升级|订阅|了解)[^。]{0,30})")
_LIMIT = r"(?:上限|限额|配额|次数|额度|使用限制)"
_WHAT = r"(?:今天|今日|每日|本日|提问|对话|搜索|Hydrogen|Helium|Neon|Carbon|AI 模式)"
QUOTA = re.compile(
    r"(?:(?:很抱歉|抱歉)[，,]?\s*)?(?:"
    # "已达到每日上限", "您已超出今天的提问次数"
    r"(?:(?:您|你)[^。，,]{0,16}?)?(?:(?:已经?|现已)(?:达到|达|超出|超过|用完|用尽)|(?:达到|超出|超过|用完|用尽)了)"
    rf"[^。，,]{{0,24}}?{_LIMIT}"
    # "您今天的提问次数已用完", "你的 Neon 额度已用完": whose, or what of, has to be said
    rf"|(?:(?:您|你)[^。，,]{{0,16}}?|[^。，,]{{0,8}}?{_WHAT}[^。，,]{{0,8}}?)(?:次数|额度|配额|限额)"
    r"(?:(?:已经?|现已)(?:用完|用尽|耗尽|达到上限|达上限)|(?:用完|用尽|耗尽)了)"
    rf")了?(?:[，,;；]?\s*{_LATER})?[。！!]?"
    r"|(?:sorry[,.]? )?(?:you(?:'ve|’ve| have)? (?:reached|hit|exceeded|used up)|you(?:'re|’re| are) out of)"
    r" (?:(?:your|the|all) )?[^,.]{0,40}?(?:limit|quota|questions|prompts)"
    r"(?: (?:for|of|on) [^,.]{0,40})?(?:[,;]? (?:please|try|come back|wait|it resets?|resets?|upgrade)[^.]{0,80})?[.!]?"
    r"|(?:your )?(?:(?:daily|usage|rate|Neon|Carbon|Helium|Hydrogen) )?(?:limit|quota) (?:has been |is )?"
    r"(?:reached|exceeded|used up|exhausted)(?:[,;]? (?:please|try|come back|wait|it resets?|resets?|upgrade)[^.]{0,80})?[.!]?",
    re.I)
ERROR = re.compile(
    r"(?:(?:很抱歉|抱歉)[，,]?\s*)?(?:出错了|出了点问题)[。.！!]?"
    r"|(?:sorry[,.]? )?(?:something went wrong|an error (?:has )?occurred)[^.]{0,40}[.!]?", re.I)
# What a notice may go on to say.
ADVICE = re.compile(rf"(?:{_LATER}|(?:please |try |come back |wait |it resets|resets|upgrade |learn more)[^.]{{0,80}})"
                    r"[。.！!]?", re.I)
# The one error seen from Google (2026-12-23), which is not a reply even with a toolbar under it.
SEEN_ERROR = "出错了请稍后重试"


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
    return OFFER_BUTTONS <= {n.name for n in nodes if n.type == BUTTON}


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


def compact(text):
    return "".join(text.split())


def quoted(nodes):
    """The question as the heading of the reply quotes it, without spaces; None without one."""
    at = heading(nodes, REPLIED)
    if at is None:
        return None
    words = nodes[at].name[len(REPLIED):].removesuffix("的回复").strip().removeprefix("“").removesuffix("”")
    return compact(words)


def shown_in_full(nodes, query):
    """Whether the page's conversation is about all of this question. It shows the question in the
    heading of the reply, in the bubble above it and, opened from the history, in one more heading."""
    wanted = compact(query)
    return quoted(nodes) is not None and (
        quoted(nodes) == wanted
        or any(n.type == TEXT and n.name.startswith("您说：") and compact(n.name[3:]) == wanted for n in nodes)
        or any(has(n, "VndcI") and compact(n.name) == wanted for n in nodes))


def asked(nodes, query):
    """Whether the conversation on the page is the one that begins with this question. The heading
    of the reply quotes it, both while it is being written and when it is opened from the history.
    A long question might be cut short there; then the bubble has to show all of it."""
    shown = quoted(nodes)
    return shown is not None and (shown[:100] == compact(query)[:100] or shown_in_full(nodes, query))


def bounds(nodes):
    """(the heading of the reply, the toolbar under it). The toolbar comes when the reply is done."""
    head = heading(nodes, REPLIED)
    if head is None:
        return None, None
    return head, next((i for i in range(head, len(nodes)) if has(nodes[i], "HN5tSb")), None)


def reply_area(nodes):
    """What stands where the reply is, finished or not."""
    head, bar = bounds(nodes)
    if head is None:
        return []
    if bar is None:
        bar = next((i for i in range(head, len(nodes)) if nodes[i].type == EDIT), len(nodes))
    return nodes[head + 1:bar]


def marked(area):
    """Whether this has what only an answer has: sources, linked names, a highlight, a list or a
    heading of a part."""
    return any(n.type == LINK and (has(n, "PMDqCb") or has(n, "gQWhZ") or has(n, "vIWmYe"))
               or has(n, "jAOkJc") or has(n, "ZLzG0d") or n.type == 7 or n.name == "[突显文字开始]" for n in area)


def sentences(nodes, query):
    """The sentences in the text of these nodes, without the headings and the places that repeat
    the question. Whatever else stands between two pieces of text ends a sentence, named or not,
    so that a notice without a full stop is not run into the footer. Links within a sentence do not."""
    wanted, parts = compact(query), []
    for node in nodes:
        if node.type == TEXT:
            shown = compact(node.name)
            echo = wanted in shown or len(shown) >= 10 and shown in wanted
            parts.append("\n" if echo or has(node, "iMqumd") else node.name)
        elif not (has(node, "gQWhZ") or has(node, "jAOkJc") and not has(node, "q224lc")):
            parts.append("\n")
    return [part for piece in re.split(r"(?<=[。！？!?])|(?<=\.)(?=\s)|\n", "".join(parts)) if (part := piece.strip())]


def as_said(parts):
    """Sentences of the page put together again, to be passed on."""
    return clean(re.sub(r"(?<=[。！？]) ", "", " ".join(parts)))


def human_check(nodes, query):
    """The sentence in which Google asks who is there, or None. What an answer says is not asked."""
    area = reply_area(nodes)
    if area and (bounds(nodes)[1] is not None or marked(area)):
        answer = {id(node) for node in area}
        nodes = [node for node in nodes if id(node) not in answer]
    found = next((part for part in sentences(nodes, query) if VERIFICATION.fullmatch(part)), None)
    return found and clean(found)


def notice(nodes, query):
    """The failure for what stands on a page without a finished reply, or None."""
    check = human_check(nodes, query)
    if check:
        return Failure("VERIFICATION_REQUIRED", check, "unknown")
    area = reply_area(nodes)
    if area and bounds(nodes)[1] is not None:  # what a finished reply says is no notice
        answer = {id(node) for node in area}
        nodes, area = [node for node in nodes if id(node) not in answer], []
    said, within = sentences(nodes, query), sentences(area, query)

    def others(parts, pattern):
        return [part for part in parts if not pattern.fullmatch(part) and not ADVICE.fullmatch(part)]

    for code, pattern in (("QUOTA_EXHAUSTED", QUOTA), ("SEARCH_UNANSWERED", ERROR)):
        found = next((part for part in reversed(said) if pattern.fullmatch(part)), None)
        if found is None:
            continue
        # A notice comes last. With much more after it, it is something the answer says.
        if found in within:
            after = within[len(within) - within[::-1].index(found):]
            if sum(map(len, others(after, pattern))) > LONG_TEXT:
                continue
        if code == "SEARCH_UNANSWERED" and (marked(area) or others(within, pattern)):
            return None  # an answer that says so among other things
        failure = Failure(code, as_said([found, *(part for part in said if ADVICE.fullmatch(part))]), "completed")
        # Part of an answer came: not one to send again on another account. A line that offers an
        # upgrade or more to read is no part of one.
        if marked(area) or sum(map(len, others(within, pattern))) > LONG_TEXT:
            failure.error["partial"] = True
        return failure
    return None


def error_for_reply(nodes, query):
    """Whether a finished reply is nothing but the error Google has been seen to give."""
    area = reply_area(nodes)
    return not marked(area) and re.sub(r"\W", "", "".join(sentences(area, query))) == SEEN_ERROR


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


def loosely(words):
    """A pattern for words of the page, however they are spaced in its text."""
    return r"\s*".join(map(re.escape, words.split()))


def tables(text, area):
    """The text of a reply with its tables put in order. The page's text has every cell on a line of
    its own, and after the table a title for the export (the heading over it once more) and the
    button. `area` is the nodes of the reply, which say which lines those are. A line that cannot be
    told for sure is left as it is."""
    rows, at = [], 0
    for i, node in enumerate(area):
        if node.type == TABLE:
            rows.append([])
        elif node.type == CELL and rows:
            if has(node, ROW):
                rows.append([])
            else:
                rows[-1].append(node.name.strip())
    for row in rows:
        words = [loosely(cell) for cell in row if cell]
        if len(row) < 2 or not words:
            continue
        found = re.compile(r"\s*\n\s*".join(f"({word})" for word in words)).search(text, at)
        if found:
            said = iter(found.groups())
            line = " | ".join(next(said) if cell else "" for cell in row)
            text = text[:found.start()] + line + text[found.end():]
            at = found.start() + len(line)
    cell = None
    for i, node in enumerate(area):
        if node.type == CELL and node.name:
            cell = compact(node.name)
        if not (node.type == BUTTON and node.name == EXPORT):
            continue
        title, back = [], i - 1
        # Text within the last cell stands before the title, and is part of the table.
        while cell and back >= 0 and area[back].type == TEXT and compact(area[back].name) not in cell:
            title.insert(0, area[back].name)
            back -= 1
        for junk in ([*title, EXPORT], [EXPORT]):
            pattern = r"(?m)^[ \t]*" + r"\s*".join(map(loosely, junk)) + r"[ \t]*(?:\n|$)"
            text, dropped = re.subn(pattern, "", text, count=1)
            if dropped:
                break
    return text.strip()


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
        text = tables(tidy("".join([*parts, rest.GetText(-1).removeprefix(name)])), nodes[head + 1:bar])
        if text:
            return text
    # It is paid for: better without the words of lists than not at all.
    said = "\n".join(n.name for n in nodes[head + 1:bar] if n.type == TEXT and not has(n, "iMqumd"))
    return tables(tidy(said), nodes[head + 1:bar])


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

def newest(nodes):
    """The first entry of the recent conversations."""
    return next((n for n in nodes if n.type == BUTTON and has(n, "qqMZif") and "，第 1 个" in n.name), None)


def instead(window, failure, query):
    """What the page of a failure shows that matters more: Google asking to sign in or who is there,
    or saying that the allowance is used up."""
    with suppress(Exception):
        nodes = window.nodes()
        state = failure.error["remoteState"] if isinstance(failure, Failure) else "notStarted"
        problem = blocked(nodes, state)
        if problem:
            return problem
        check = human_check(nodes, query)
        if check:
            return Failure("VERIFICATION_REQUIRED", check, state)
        if isinstance(failure, Failure) and failure.error["code"] in ("PAGE_CHANGED", "REPLY_TIMEOUT"):
            told = notice(nodes, query)
            if told and told.error["code"] == "QUOTA_EXHAUSTED":
                # Google turned it down, whether or not it was seen to leave.
                told.error["remoteState"] = "notStarted" if state == "notStarted" else "completed"
                return told
    return failure


@contextmanager
def watched(window, query):
    """Every way out of the page with a failure looks for a human check first."""
    try:
        yield
    except Offer:
        raise
    except Exception as exc:
        found = instead(window, exc, query)
        if found is exc:
            raise
        raise found from None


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


def follow(window, query, started, seconds=REPLY_SECONDS, patience=OFFER_SECONDS, ids=None):
    """Wait until the reply to `query` is done. Raises for what stands in its place.

    The id of the conversation is added to `ids` as soon as the address has it. `patience` is how
    long after `started` an offer over the page is left alone while no finished reply shows.
    """
    last, since, seen_question = None, time.monotonic(), False
    while True:
        time.sleep(.5)
        nodes = window.nodes()
        now = time.monotonic()
        problem = blocked(nodes, "unknown")
        if problem:
            raise problem
        if ids is not None and conversation(nodes):
            ids.append(conversation(nodes))
        seen_question = seen_question or asked(nodes, query)
        head, bar = bounds(nodes) if seen_question else (None, None)
        if offered(nodes):
            # The reply may still be being made under it: closing the window now could end that.
            if bar is not None or now - started >= patience:
                raise Offer
            continue
        state = (bar is not None, tuple(n.name for n in (nodes[head:bar] if bar is not None else nodes) if n.type == TEXT))
        if state != last:
            last, since = state, now
        if bar is not None:
            if now - since >= 2:
                if error_for_reply(nodes, query):
                    raise Failure("SEARCH_UNANSWERED", as_said(sentences(reply_area(nodes), query)), "completed")
                return
        elif now - since >= STALL_SECONDS:
            failure = notice(nodes, query)
            if failure:
                raise failure
        if not seen_question and now - started > START_SECONDS:
            raise Failure("PAGE_CHANGED", "按下发送后页面没有出现这条问题。", "unknown")
        if now - started > seconds:
            words = as_said(sentences(reply_area(nodes) or nodes, query)) if bar is None else ""
            raise Failure("REPLY_TIMEOUT", words, "unknown")


def read_once(window, request):
    if studio.attempt(window, lambda nodes: find(nodes, BUTTON, MORE_SOURCES)):
        time.sleep(1.5)
    text = words_of_reply(window)
    if not text:
        raise Failure("SEARCH_UNANSWERED", "回复区域里没有文字。", "completed")
    nodes = window.nodes()
    if not nodes:
        raise Failure("PAGE_CHANGED", "回答读到一半页面读不出来了。", "completed")
    result = dict(text=text, sources=sources(nodes))
    if request.get("model"):
        result["model"] = request["model"]
    if conversation(nodes):
        result["conversationId"] = conversation(nodes)
    return result


def read_reply(window, request):
    """The finished reply. It is there and paid for: a page that is redrawing is read again, and
    whatever still goes wrong is `completed`."""
    for left in (2, 1, 0):
        try:
            return read_once(window, request)
        except Failure as exc:
            if not left:
                exc.error["remoteState"] = "completed"
                raise
        except Exception:
            if not left:
                raise Failure("WORKER_ERROR", "回答已经生成，读取时出错。", "completed") from None
        time.sleep(1)


def lost(why):
    return Failure("CONSENT_REQUIRED", f"发送后弹出了“{OFFER_TITLE}”授权页（服务没有点任何按钮），{why}"
                   "回答如果已经生成，按问题原文到这个账号的 AI Mode 历史记录里核对。", "unknown")


def from_history(window, request, sent_as):
    """After the offer: the reply was made all the same, and stands under the recent conversations.

    Only the conversation with the id `sent_as`, which the address had after sending, will do: an
    earlier one may have asked the very same.
    """
    query = request["query"]

    def listed(nodes):
        return next((n for n in nodes if n.type == BUTTON and has(n, "qqMZif") and sent_as in n.id), None) or newest(nodes)

    def mine():
        nodes = window.nodes()
        return conversation(nodes) == sent_as and shown_in_full(nodes, query)

    try:
        load(window)
        if not wait_for(lambda: listed(window.nodes()), 20) or not studio.attempt(window, listed):
            raise lost("历史记录没有列出这条对话，")
        if not wait_for(mine, 20):
            raise lost("打开的历史记录不是这次发送的那条对话，")
        follow(window, query, time.monotonic(), HISTORY_SECONDS, patience=0)
    except Offer:
        raise lost("再次打开时它还在，") from None
    return read_reply(window, request)


def take(vault, held):
    """The account's lock, given to `held` to keep. A `get` that renews its session takes the lock
    outside the queue, for some seconds and about a minute at worst, so a question that finds the
    account taken waits for it, and only then is refused."""
    deadline = time.monotonic() + BUSY_SECONDS
    while True:
        try:
            return held.enter_context(vault.locked())
        except Failure as exc:
            if exc.error["code"] != "ACCOUNT_BUSY" or time.monotonic() >= deadline:
                raise
        time.sleep(1)


def search(request, announce):
    """Ask AI Mode `request["query"]` on the account `request["accountId"]`.

    Call `announce()` once, just before sending; return the "result" of the reply, or raise
    Failure(code, message, remoteState).
    """
    vault = Vault(request["accountId"])
    ids, left_at = [], []

    def sending():
        left_at.append(time.time())
        announce()

    try:
        with ExitStack() as held:
            take(vault, held)
            return ask(vault, request, sending, ids)
    except Exception as exc:
        if not left_at:
            raise
        failure = exc if isinstance(exc, Failure) else Failure("WORKER_ERROR", "AI Mode worker failed.", "unknown")
        if failure.error["remoteState"] == "notStarted":
            failure.error["remoteState"] = "unknown"
        if failure.error["remoteState"] == "unknown" and failure.error["code"] not in NO_LOOK_BACK:
            # The account is let go by now: reading its history may need it to renew the session.
            found = look_back(vault, request, left_at[0], ids[-1] if ids else None)
            if found:
                return found
        raise failure from None


def look_back(vault, request, sent_at, conversation_id=None):
    """The answer to a question that left, read from the account's history; None when that does not
    settle it. Nothing is asked. Only a human check is passed on: the pool has to hear of it."""
    try:
        return recovered(vault, request, sent_at, conversation_id)
    except Failure as exc:
        if exc.error["code"] == "VERIFICATION_REQUIRED":
            raise Failure("VERIFICATION_REQUIRED", exc.error["message"], "unknown") from None
    except Exception:
        pass
    return None


def recovered(vault, request, sent_at, conversation_id=None):
    """As aimode_read.recover, with the model asked for, which was checked before sending."""
    from aimode_read import recover

    for left in (2, 1, 0):
        try:
            found = recover(vault, request["query"], sent_at, conversation_id)
            break
        except Failure as exc:
            # The browser that just closed may not be gone yet.
            if exc.error["code"] != "ACCOUNT_BUSY" or not left:
                raise
            time.sleep(3)
    if found and request.get("model"):
        found["model"] = request["model"]
    return found


def ask(vault, request, announce, ids):
    """The web page part of `search`, with the account held."""
    query = request["query"]
    exe, profile = browser.browser_profile(vault)
    for left in (True, False):
        with studio.opened(exe, profile, PAGE) as window:
            try:
                with watched(window, query):
                    load(window)
            except Offer:
                if left:
                    continue
                raise Failure("CONSENT_REQUIRED", f"页面连着显示“{OFFER_TITLE}”授权页，服务不点它的按钮。") from None
            try:
                with watched(window, query):
                    prepare(window, request)
                    nodes = window.nodes()
                    problem = blocked(nodes)
                    if problem:
                        raise problem
                    announce()
                    if not studio.attempt(window, send_button):
                        raise Failure("PAGE_CHANGED", "没有确认发送按钮是否按下。", "unknown")
                    follow(window, query, time.monotonic(), ids=ids)
                    return read_reply(window, request)
            except Offer:
                break
    if not ids:
        raise lost("发送后没有拿到对话标识，认不出历史里哪条是这次的，")
    with studio.opened(exe, profile, PAGE) as window:
        with watched(window, query):
            return from_history(window, request, ids[-1])


def read(request):
    from aimode_read import get

    return get(Vault(request["accountId"]), request["conversationId"])


def find_again(request):
    """For a task whose process was ended before it could look for itself."""
    found = recovered(Vault(request["accountId"]), request, request["sentAt"])
    if not found:
        raise Failure("CONVERSATION_NOT_FOUND", "历史记录里没能认定这次的对话。")
    return found


def handle(request, announce):
    if (isinstance(request, dict) and request.get("action") == "get"
            and valid(request.get("conversationId")) and valid(request.get("accountId"))):
        return read(request)
    if (isinstance(request, dict) and request.get("action") == "find" and valid(request.get("accountId"))
            and valid(request.get("query")) and type(request.get("sentAt")) in (int, float)
            and request.get("model") in (None, *MODELS)):
        return find_again(request)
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
