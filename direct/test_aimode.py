"""Offline checks of the AI Mode worker: its protocol, its page rules on made-up page snapshots
and whole requests against a scripted window."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import aimode
import aistudio as studio
from aistudio import BUTTON, EDIT, LINK, TEXT, Node
from vault import Failure, Vault

QUERY = "光合作用的主要产物是什么"
REQUEST = dict(accountId="a", action="search", query=QUERY)
THREAD = "https://www.google.com/search?udm=50&mstk=made-up&mtid=madeUpThread_1"


def run(line):
    """The worker as Node starts it: the request on stdin, the reply on stdout."""
    done = subprocess.run([sys.executable, "-I", str(Path(aimode.__file__))], input=line.encode("utf-8"),
                          capture_output=True, timeout=60, env=dict(os.environ), check=True)
    return [json.loads(part) for part in done.stdout.decode("utf-8").splitlines()]


def root(value=aimode.PAGE, name="Google 搜索"):
    return Node(30, name, id="RootWebArea", value=value)


def text(words, cls=""):
    return Node(TEXT, words, cls=cls)


def button(name, cls=""):
    return Node(BUTTON, name, cls=cls)


def link(name, cls, url):
    return Node(LINK, name, cls=cls, value=url)


ACCOUNT = button("Google 账号： 测试用户 (someone@example.com)", "gb_C")
BOX = Node(EDIT, "尽情提问", cls="ITIRGe")
MENU = button(aimode.MENU, "uMMzHc")
SEND = button("发送", "uMMzHc OEueve u7hiGb")
BAR = Node(17, "", cls="HN5tSb")
NEWEST = button("光合作用，第 1 个（共 2 个）", "qqMZif")
OLDER = button("别的话题，第 2 个（共 2 个）", "qqMZif")
OFFER = [root(THREAD), text("开启个性化智能服务，解锁搜索新境界"), button("不关联内容应用，直接使用"), button("继续")]
SITE = "https://a.example/page"

# A reply as read on 2026-12-23: a highlighted sentence, the mark of its source (a link and the
# button beside it), an entry of a list whose plain words are no node of their own, a link within
# a sentence and the switch to leave personalisation.
BODY = [text("[突显文字开始]"), text("主要产物是葡萄糖和氧气"), text("[突显文字结束]"), text("。"),
        link("某百科", "PMDqCb", SITE + "#:~:text=abc"), button("某百科（另有 1 个）- 相关结果", "vDOt8c oy7Apc"),
        Node(7, "• 产物一。 葡萄糖用来储存能量。", cls="Z1qcYe"), text("可在 "),
        link("期刊页面", "gQWhZ", "https://www.google.com/url?sa=E&q=https%3A%2F%2Fb.example%2F1"), text(" 查阅。"),
        link("尝试不使用个性化功能", "DXXowe", "")]
ANSWER = "主要产物是葡萄糖和氧气。\n\n• 产物一。 葡萄糖用来储存能量。\n可在\n期刊页面\n 查阅。"
PANEL = [button(aimode.MORE_SOURCES, "N4Jf1d"), link("百科里的那一页", "vIWmYe", SITE)]
MORE = [link("第三个网站的页面", "vIWmYe", "https://c.example/")]


def conversation(query=QUERY, body=BODY, done=True, history=False, url=THREAD):
    """A conversation: as it is written, or as opened from the history, which has one heading more."""
    asked = [text("您说：" + query, "iMqumd")] if history else []
    return [root(url, query + " - Google Search"), ACCOUNT, NEWEST, text("AI 模式对话：" + query, "iMqumd"), *asked,
            button(f"复制“{query}”"), text(query, "VndcI veK2kb"), text(f"AI 模式针对“{query}”的回复", "iMqumd"),
            *body, *([BAR, *PANEL] if done else []), BOX, MENU]


class FakeRange:
    def __init__(self, document, start, end):
        self.document, self.ends = document, [start, end]

    def Clone(self):
        return FakeRange(self.document, *self.ends)

    def MoveEndpointByRange(self, end, other, other_end):
        self.ends[end] = other.ends[other_end]

    def GetText(self, _):
        return self.document[self.ends[0]:self.ends[1]]


class FakeText:
    """The page's text: every node's words on a line of its own. As in Chrome, the range of a mark
    that is a link holds its first character only."""

    def __init__(self, nodes):
        self.nodes, self.document, self.spans = nodes, "", []
        for node in nodes:
            start = len(self.document)
            if node.type in (TEXT, 7) or node.type == LINK or aimode.has(node, "vDOt8c"):
                self.document += node.name + "\n"
            self.spans.append((start, len(self.document)))

    def RangeFromChild(self, index):
        start, end = self.spans[index]
        if aimode.has(self.nodes[index], "PMDqCb"):
            end = start + 1
        return FakeRange(self.document, start, end)


class FakeWindow:
    """Plays the page. Pressing Send starts the given snapshots, the last of which stays."""

    api = SimpleNamespace(TextPatternRangeEndpoint_Start=0, TextPatternRangeEndpoint_End=1)

    def __init__(self, after=None, landing=None, history=None, models=aimode.MODELS, ticks=True,
                 menu=True, box=True, send=True):
        self.after = [conversation()] if after is None else list(after)
        self.landing = landing  # in place of the empty conversation
        self.history = history  # what opening the newest entry of the history shows
        self.models, self.ticks, self.menu, self.box, self.send = models, ticks, menu, box, send
        self.chosen, self.open, self.text, self.sent, self.opened, self.expanded = "Hydrogen", False, "", False, False, False
        self.pressed, self.shown = [], None

    def nodes(self):
        if self.opened:
            page = self.history
        elif self.sent:
            page = self.after.pop(0) if len(self.after) > 1 else self.after[0]
        else:
            page = self.landing if self.landing is not None else self.empty()
        if self.expanded and BAR in page:
            page = [*page[:-2], *MORE, *page[-2:]]
        self.shown = page
        return page

    def empty(self):
        radios = [Node(aimode.RADIO, name) for name in self.models] if self.open else []
        return [root(), ACCOUNT, NEWEST, OLDER, *([BOX] if self.box else []), *([MENU] if self.menu else []), *radios,
                *([SEND] if self.text and self.send else [])]

    def _pairs(self):
        nodes = self.nodes()
        return [(node, index) for index, node in enumerate(nodes)]

    def _pattern(self, element, number, name):
        if number == 10010:
            return SimpleNamespace(CurrentIsSelected=self.shown[element].name == self.chosen)
        return FakeText(self.shown)

    def press(self, choose):
        node = choose(self.nodes())
        if not node:
            return False
        self.pressed.append(node.name)
        if node == MENU:
            self.open = True
        elif node.type == aimode.RADIO:
            self.open = False
            if self.ticks:
                self.chosen = node.name
        elif node == SEND:
            self.sent = True
        elif node == NEWEST:
            self.opened = True
        elif node.name == aimode.MORE_SOURCES:
            self.expanded = True
        return True

    def fill(self, words, box):
        self.text = words

    def filled(self, box):
        return self.text


class PageTests(unittest.TestCase):
    def test_the_question_is_recognised_in_both_kinds_of_page(self):
        self.assertTrue(aimode.asked(conversation(), QUERY))
        self.assertTrue(aimode.asked(conversation(history=True), QUERY))
        self.assertTrue(aimode.asked(conversation(query="第一行 第二行"), "第一行\n第二行"))
        self.assertFalse(aimode.asked(conversation(query="别的问题"), QUERY))
        self.assertFalse(aimode.asked([root(), ACCOUNT, BOX], QUERY))

    def test_sources_are_told_apart_and_not_listed_twice(self):
        self.assertEqual(aimode.sources(conversation()), [
            dict(title="百科里的那一页", url=SITE),  # the title of the list below, in the place of its mark
            dict(title="期刊页面", url="https://b.example/1")])
        self.assertEqual(aimode.sources(conversation(body=[text("好")], done=False)), [])

    def test_words_of_the_question_and_of_a_long_reply_are_not_errors(self):
        query = "usage limit 出错了是什么意思"
        self.assertIsNone(aimode.complaint(aimode.standing(conversation(query=query, body=[], done=False), query)))
        long = [text("rate limit 是一种限制。" * 40)]
        self.assertIsNone(aimode.complaint(aimode.standing(conversation(body=long, done=False), QUERY)))
        for words, code in [("出错了。请稍后重试。", "SEARCH_UNANSWERED"), ("您已达到使用上限", "QUOTA_EXHAUSTED"),
                            ("Our systems have detected unusual traffic", "VERIFICATION_REQUIRED")]:
            page = conversation(body=[text(words)], done=False)
            self.assertEqual(aimode.complaint(aimode.standing(page, QUERY)), (code, words))

    def test_pages_told_by_their_address(self):
        for address, code in [("https://accounts.google.com/v3/signin", "LOGIN_REQUIRED"),
                              ("https://www.google.com/sorry/index?q=1", "VERIFICATION_REQUIRED"),
                              ("https://consent.google.com/m", "CONSENT_REQUIRED")]:
            self.assertEqual(aimode.blocked([root(address)]).error["code"], code)
        self.assertIsNone(aimode.blocked([root()]))
        self.assertIsNone(aimode.blocked([]))

    def test_the_conversation_id_comes_from_the_address(self):
        self.assertEqual(aimode.conversation(conversation()), "madeUpThread_1")
        self.assertIsNone(aimode.conversation([root()]))
        self.assertIsNone(aimode.conversation([]))


class RequestTests(unittest.TestCase):
    def setUp(self):
        self.clock = 0.0
        self.enterContext(patch.object(aimode.time, "sleep", self.advance))
        self.enterContext(patch.object(aimode.time, "monotonic", lambda: self.clock))
        home = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, GAM_HOME=home))
        vault = Vault("a")
        vault.path.parent.mkdir(parents=True)
        vault.path.write_bytes(b"x")
        self.enterContext(patch.object(aimode.browser, "browser_profile", return_value=(Path("chrome.exe"), Path("data"))))
        self.announced = self.closed = 0

    def advance(self, seconds):
        self.clock += seconds

    def ask(self, *windows, request=REQUEST):
        waiting = list(windows)

        @contextmanager
        def opened(exe, profile, url):
            self.assertEqual(url, aimode.PAGE)
            try:
                yield waiting.pop(0)
            finally:
                self.closed += 1

        def announce():
            self.assertFalse(windows[0].sent)
            self.announced += 1

        with patch.object(studio, "opened", opened):
            reply = aimode.process(request, announce)
        self.assertEqual(waiting, [])
        self.assertEqual(self.closed, len(windows))
        self.closed = 0
        return reply

    def failed(self, reply, code, state):
        self.assertFalse(reply["ok"], reply)
        self.assertEqual((reply["error"]["code"], reply["error"]["remoteState"]), (code, state), reply["error"]["message"])
        return reply["error"]["message"]

    def test_a_question_is_sent_once_and_its_reply_read(self):
        thinking = conversation(body=[text("AI 模式正在思考您的查询")], done=False)
        window = FakeWindow([thinking] * 80 + [conversation()])  # 40 seconds of thinking
        reply = self.ask(window)
        self.assertEqual(reply["result"], dict(text=ANSWER, sources=[
            dict(title="百科里的那一页", url=SITE), dict(title="期刊页面", url="https://b.example/1"),
            dict(title="第三个网站的页面", url="https://c.example/")], conversationId="madeUpThread_1"))
        self.assertEqual(window.pressed, ["发送", aimode.MORE_SOURCES])  # the model menu is left alone
        self.assertEqual((window.text, self.announced), (QUERY, 1))

    def test_a_model_is_selected_and_checked_before_sending(self):
        window = FakeWindow()
        reply = self.ask(window, request=dict(REQUEST, model="Neon"))
        self.assertEqual(reply["result"]["model"], "Neon")
        # Chosen, then the menu is opened once more to look, and closed by pressing the same again.
        self.assertEqual(window.pressed[:5], [aimode.MENU, "Neon", aimode.MENU, "Neon", "发送"])
        self.assertFalse(window.open)

    def test_nothing_is_sent_when_the_model_cannot_be_made_sure_of(self):
        for window, code in [(FakeWindow(ticks=False), "MODEL_UNAVAILABLE"),
                             (FakeWindow(models=("Hydrogen",)), "MODEL_UNAVAILABLE"),
                             (FakeWindow(models=()), "PAGE_CHANGED"),
                             (FakeWindow(menu=False), "PAGE_CHANGED")]:
            self.failed(self.ask(window, request=dict(REQUEST, model="Neon")), code, "notStarted")
            self.assertNotIn("发送", window.pressed)
        self.assertEqual(self.announced, 0)

    def test_missing_controls_stop_before_sending(self):
        for window, code in [(FakeWindow(box=False), "PAGE_CHANGED"), (FakeWindow(send=False), "PAGE_CHANGED"),
                             (FakeWindow(landing=[root(), BOX, MENU]), "LOGIN_REQUIRED"),
                             (FakeWindow(landing=[root("https://accounts.google.com/signin")]), "LOGIN_REQUIRED")]:
            self.failed(self.ask(window), code, "notStarted")
        self.assertEqual(self.announced, 0)

    def test_a_human_check_is_told_at_once_and_never_answered(self):
        check = [root("https://www.google.com/sorry/index?continue=x"), button("提交")]
        window = FakeWindow(landing=check)
        self.failed(self.ask(window), "VERIFICATION_REQUIRED", "notStarted")
        self.assertEqual(window.pressed, [])
        window = FakeWindow([check])
        self.failed(self.ask(window), "VERIFICATION_REQUIRED", "unknown")
        self.assertEqual(window.pressed, ["发送"])
        window = FakeWindow(landing=[root(), text("Our systems have detected unusual traffic from your network. " * 8)])
        self.failed(self.ask(window), "VERIFICATION_REQUIRED", "notStarted")

    def test_what_stands_in_place_of_a_reply_is_passed_on_in_its_words(self):
        for words, code in [("出错了。请稍后重试。", "SEARCH_UNANSWERED"), ("You've reached your daily limit", "QUOTA_EXHAUSTED")]:
            window = FakeWindow([conversation(body=[text(words)], done=False)])
            self.assertEqual(self.failed(self.ask(window), code, "completed"), words)
        self.assertLess(self.clock, 100)
        window = FakeWindow([conversation(body=[text("从没见过的提示")], done=False)])
        self.assertEqual(self.failed(self.ask(window), "REPLY_TIMEOUT", "unknown"), "从没见过的提示")

    def test_a_question_that_never_appears_is_not_taken_for_unsent(self):
        window = FakeWindow([[root(), ACCOUNT, BOX, MENU]])
        self.failed(self.ask(window), "PAGE_CHANGED", "unknown")
        self.assertEqual(window.pressed, ["发送"])

    def test_a_reply_under_the_offer_is_read_from_the_history(self):
        first = FakeWindow([OFFER])
        second = FakeWindow(history=conversation(history=True))
        reply = self.ask(first, second)
        self.assertEqual(reply["result"]["text"], ANSWER)
        self.assertEqual((first.pressed, second.pressed, self.announced), (["发送"], [NEWEST.name, aimode.MORE_SOURCES], 1))

    def test_the_offer_is_never_answered_and_a_lost_reply_is_said_to_be_in_the_history(self):
        for second in [FakeWindow(history=conversation(query="别的问题", history=True)), FakeWindow(landing=OFFER),
                       FakeWindow(landing=[root(), ACCOUNT, BOX, MENU])]:
            first = FakeWindow([OFFER])
            message = self.failed(self.ask(first, second), "CONSENT_REQUIRED", "unknown")
            self.assertIn("历史记录", message)
            self.assertNotIn("继续", first.pressed + second.pressed)
            self.assertNotIn("不关联内容应用，直接使用", first.pressed + second.pressed)
        # A second window that cannot be used says nothing about the question having left.
        first, second = FakeWindow([OFFER]), FakeWindow(landing=[root("https://accounts.google.com/signin")])
        self.failed(self.ask(first, second), "LOGIN_REQUIRED", "unknown")

    def test_the_offer_before_sending_is_waited_out_once(self):
        window = FakeWindow()
        self.assertTrue(self.ask(FakeWindow(landing=OFFER), window)["ok"])
        self.failed(self.ask(FakeWindow(landing=OFFER), FakeWindow(landing=OFFER)), "CONSENT_REQUIRED", "notStarted")


class ProtocolTests(unittest.TestCase):
    def test_what_is_not_a_request_is_refused(self):
        for line in ["", "x\n", "[]\n", *(json.dumps({**REQUEST, **change}) + "\n"
                     for change in [dict(action="generate"), dict(query=" "), dict(accountId=None), dict(model="Argon")])]:
            [reply] = run(line)
            self.assertEqual(reply["error"]["code"], "INVALID_REQUEST", line)

    def test_an_account_that_never_signed_in_sends_nothing(self):
        with tempfile.TemporaryDirectory() as home, patch.dict(os.environ, GAM_HOME=home):
            [reply] = run(json.dumps(REQUEST, ensure_ascii=False) + "\n")
        self.assertEqual((reply["error"]["code"], reply["error"]["remoteState"]), ("LOGIN_REQUIRED", "notStarted"))

    def test_a_failure_after_sending_is_not_taken_for_unsent(self):
        def breaks(request, announce):
            announce()
            raise RuntimeError("lost")
        sent = []
        with patch.object(aimode, "search", breaks):
            reply = aimode.process(REQUEST, lambda: sent.append(True))
        self.assertEqual((reply["error"]["code"], reply["error"]["remoteState"]), ("WORKER_ERROR", "unknown"))
        self.assertEqual(sent, [True])
        with patch.object(aimode, "search", lambda *_: (_ for _ in ()).throw(Failure("LOGIN_REQUIRED", "x"))):
            self.assertEqual(aimode.process(REQUEST)["error"]["remoteState"], "notStarted")


if __name__ == "__main__":
    unittest.main()
