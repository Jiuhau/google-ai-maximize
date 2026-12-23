"""Offline checks of the AI Mode worker: its protocol, its page rules on made-up page snapshots
and whole requests against a scripted window."""

import json
import os
import re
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
import aimode_read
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


def button(name, cls="", id=""):
    return Node(BUTTON, name, cls=cls, id=id)


def link(name, cls, url):
    return Node(LINK, name, cls=cls, value=url)


ACCOUNT = button("Google 账号： 测试用户 (someone@example.com)", "gb_C")
BOX = Node(EDIT, "尽情提问", cls="ITIRGe")
MENU = button(aimode.MENU, "uMMzHc")
SEND = button("发送", "uMMzHc OEueve u7hiGb")
BAR = Node(17, "", cls="HN5tSb")
# The newest entry of the recent conversations before a question is sent, and after.
EARLIER = button("光合作用，第 1 个（共 2 个）", "qqMZif", "entry-earlier")
NEWEST = button("光合作用，第 1 个（共 3 个）", "qqMZif", "entry-new")
OLDER = button("别的话题，第 2 个（共 2 个）", "qqMZif", "entry-other")
OFFER = [root(THREAD), text("开启个性化智能服务，解锁搜索新境界"), button("不关联内容应用，直接使用"), button("继续")]
CHECK = [root("https://www.google.com/sorry/index?continue=x"), button("提交")]
# What Google puts on a page it takes for a robot's, longer than any ordinary notice.
TRAFFIC = ("Our systems have detected unusual traffic from your computer network. " +
           "This page checks to see if it is really you sending the requests. " * 6)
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


def cell(words, cls="Vk1lqb"):
    return Node(aimode.CELL, words, cls=cls)


def table(*rows):
    """A table as the page has it: each row an unnamed entry followed by its cells."""
    return [Node(aimode.TABLE, ""), *(node for row in rows for node in [cell("", aimode.ROW), *map(cell, row)])]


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
            if (node.type in (TEXT, 7) or node.type == LINK or aimode.has(node, "vDOt8c")
                    or node.type == aimode.CELL and node.name or node.name == aimode.EXPORT):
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
                 menu=True, box=True, send=True, entry=EARLIER, jump=None, redraws=0):
        self.after = [conversation()] if after is None else list(after)
        self.landing = landing  # in place of the empty conversation
        self.history = history  # what opening the newest entry of the history shows
        self.models, self.ticks, self.menu, self.box, self.send = models, ticks, menu, box, send
        self.chosen, self.open, self.text, self.sent, self.opened, self.expanded = "Hydrogen", False, "", False, False, False
        self.entry, self.jump, self.redraws, self.reads = entry, jump, redraws, 0
        self.pressed, self.shown = [], None

    def nodes(self):
        if self.opened:
            page = self.history
        elif self.sent:
            page = self.after.pop(0) if len(self.after) > 1 else self.after[0]
        else:
            page = self.landing if self.landing is not None else self.empty()
            # Moves to the human check once the send button has been seen.
            if self.jump == "ready" and self.text:
                self.reads += 1
                page = CHECK if self.reads > 1 else page
        if self.expanded and BAR in page:
            page = [*page[:-2], *MORE, *page[-2:]]
        self.shown = page
        return page

    def empty(self):
        radios = [Node(aimode.RADIO, name) for name in self.models] if self.open else []
        return [root(), ACCOUNT, *([self.entry] if self.entry else []), OLDER, *([BOX] if self.box else []), *([MENU] if self.menu else []), *radios,
                *([SEND] if self.text and self.send else [])]

    def _pairs(self):
        nodes = self.nodes()
        if self.redraws and BAR in nodes:
            self.redraws -= 1
            raise OSError("the element is gone")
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
            if self.jump == "menu":
                self.landing = CHECK
        elif node.type == aimode.RADIO:
            self.open = False
            if self.ticks:
                self.chosen = node.name
        elif node == SEND:
            self.sent = True
        elif node == self.entry:
            self.opened = True
        elif node.name == aimode.MORE_SOURCES:
            self.expanded = True
        return True

    def fill(self, words, box):
        self.text = words
        if self.jump == "fill":
            self.landing = CHECK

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

    def notice(self, body, query=QUERY):
        failure = aimode.notice(conversation(query=query, body=body, done=False), query)
        return failure and (failure.error["code"], failure.error.get("partial", False), failure.error["message"])

    def test_words_of_the_question_and_of_an_answer_are_not_notices(self):
        query = "您已达到每日上限。是什么意思"
        self.assertIsNone(self.notice([], query))
        for words in ["每个账号都有配额限制，超出后要等第二天。", "银行可能要求验证您的身份。", "网页要先证明 you are not a robot 才能继续。",
                      "网站通常要求用户进行人机身份验证。", "您已达到每日步数上限后应该休息。", "API 的 rate limit 指速率限制。",
                      "程序出错了也不要紧，看日志即可。", "When you have reached your limit of patience, take a break.",
                      "rate limit 是一种限制。" * 40]:
            self.assertIsNone(self.notice([text(words)]), words)

    def test_a_notice_is_a_sentence_of_its_own(self):
        for words, code in [("出错了。请稍后重试。", "SEARCH_UNANSWERED"), ("您已达到使用上限", "QUOTA_EXHAUSTED"),
                            ("您已达到每日上限，8 小时后重置。", "QUOTA_EXHAUSTED"),
                            ("You've reached your daily limit. Please try again tomorrow.", "QUOTA_EXHAUSTED"),
                            ("您今天的提问次数已用完。", "QUOTA_EXHAUSTED"), ("已达到每日上限。", "QUOTA_EXHAUSTED"),
                            ("你的 Neon 额度已用完。", "QUOTA_EXHAUSTED"), ("今日对话次数已达上限", "QUOTA_EXHAUSTED"),
                            ("您已超出今天的提问次数，明天再来吧。", "QUOTA_EXHAUSTED"),
                            ("You're out of AI Mode questions for today.", "QUOTA_EXHAUSTED"),
                            ("Daily limit reached.", "QUOTA_EXHAUSTED"),
                            ("我们的系统检测到您的计算机网络发出了异常流量。", "VERIFICATION_REQUIRED"),
                            ("Our systems have detected unusual traffic", "VERIFICATION_REQUIRED")]:
            self.assertEqual(self.notice([text(words)])[:2], (code, False), words)
        # A title in a block of its own does not hide it.
        self.assertEqual(self.notice([text("提示"), Node(26, ""), text("您已达到使用上限。")])[:2], ("QUOTA_EXHAUSTED", False))

    def test_a_notice_without_a_full_stop_is_not_run_into_what_follows(self):
        said = "您今天的提问次数已用完"
        for footer in [[link("帮助", "", "https://a.example/help"), text("隐私权和条款")], [button("反馈"), text("隐私权")],
                       [Node(26, "页脚", cls="deKpje"), text("隐私权和条款")]]:
            self.assertEqual(self.notice([text(said), *footer])[:2], ("QUOTA_EXHAUSTED", False), footer)
        # A link within a sentence ends none.
        self.assertIsNone(self.notice([text("当您在"), link("设置页", "gQWhZ", SITE), text("已达到每日上限。")]))

    def test_an_offer_beside_the_notice_is_no_part_of_an_answer(self):
        for words in ["升级套餐即可提高上限。", "了解详情", "升级到 Google AI Ultra，享受更高的使用上限和更多功能。",
                      "Upgrade for higher limits.", "Learn more", "在设置里查看用量"]:
            said = [text("您已达到使用上限。"), Node(26, ""), text(words)]
            self.assertEqual(self.notice(said)[:2], ("QUOTA_EXHAUSTED", False), words)
            self.assertEqual(self.notice([*said[:1], link(words, "", SITE)])[:2], ("QUOTA_EXHAUSTED", False), words)

    def test_a_limit_told_beside_an_answer_is_marked_partial(self):
        said = text("您已达到使用上限。")
        for more in [[link("某百科", "PMDqCb", SITE)], [Node(7, "第一项")], [button("叶绿体", "jAOkJc")],
                     [text("1. 光反应", "ZLzG0d")], [text("光合作用把光能变成化学能，储存在有机物里。" * 5)]]:
            self.assertEqual(self.notice([*more, Node(26, ""), said])[:2], ("QUOTA_EXHAUSTED", True), more)
        # An error among other things is taken for part of the reply.
        self.assertIsNone(self.notice([text("光合作用把光能变成化学能。"), Node(26, ""), text("出错了。")]))

    def test_what_an_answer_says_about_limits_is_not_a_notice(self):
        more = text("这是客户端常见的提示，应当按文档处理重试，并记录当时的请求量。" * 4)
        self.assertIsNone(self.notice([text("常见的提示如下。"), Node(26, ""), text("已达到每日上限。"), Node(26, ""), more]))
        for words in ["信用卡的额度已用完。", "达到上限时会提示：已达到每日上限。", "超过配额", "如果您已达到上限，就需要等到第二天。"]:
            self.assertIsNone(self.notice([text(words)]), words)
        # A finished reply is never a notice, whatever it says.
        page = conversation(body=[text("已达到每日上限。")])
        self.assertIsNone(aimode.notice(page, QUERY))

    def test_the_offer_is_told_by_its_two_buttons_alone(self):
        self.assertTrue(aimode.offered(OFFER))
        words = "开启个性化智能服务是什么意思"
        self.assertFalse(aimode.offered(conversation(query=words, body=[text("开启个性化智能服务后……"), button("继续")])))
        self.assertFalse(aimode.offered([root(), button("不关联内容应用，直接使用")]))

    def test_a_long_question_cut_short_in_the_heading_is_known_by_its_bubble(self):
        query = "很长的问题" * 60
        page = conversation(query=query)
        cut = [n._replace(name=f"AI 模式针对“{query[:40]}…”的回复") if n.name.startswith(aimode.REPLIED) else n for n in page]
        self.assertTrue(aimode.asked(cut, query))
        self.assertFalse(aimode.asked(cut, query + "另一个结尾"))

    def test_the_same_first_hundred_characters_are_not_the_same_question(self):
        start = "同" * 120
        self.assertTrue(aimode.shown_in_full(conversation(query=start + "甲", history=True), start + "甲"))
        self.assertFalse(aimode.shown_in_full(conversation(query=start + "甲", history=True), start + "乙"))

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


    def test_a_table_is_put_in_rows_without_the_title_and_button_under_it(self):
        body = [text("二、比较"), *table(["种类", "周期"], ["甲 潮", ""], ["乙潮", "半月"]), text("二、比较"), button(aimode.EXPORT, "vif53e"), text("表后的话。"),
                *table(["名", "值"], ["x", "1"]), button(aimode.EXPORT, "vif53e"), text("完。")]
        window = FakeWindow([conversation(body=body)])
        window.sent = True
        self.assertEqual(aimode.words_of_reply(window),
                         "二、比较\n种类 | 周期\n甲 潮 | \n乙潮 | 半月\n表后的话。\n名 | 值\nx | 1\n完。")

    def test_what_cannot_be_told_for_a_table_is_left_as_it_is(self):
        # Words of the button in an answer without one, and rows of an unknown kind.
        said = "导出到 Google 表格中\n甲\n乙"
        self.assertEqual(aimode.tables(said, [text(aimode.EXPORT), text("甲"), text("乙")]), said)
        self.assertEqual(aimode.tables("甲\n乙", [Node(aimode.TABLE, ""), cell("甲"), cell("丙")]), "甲\n乙")
        # Text within the last cell is not taken for the title, and no cell means no title.
        area = [*table(["名", "一 二"]), text("二"), text("题"), button(aimode.EXPORT)]
        self.assertEqual(aimode.tables("名\n一 二\n题\n导出到 Google 表格中\n后", area), "名 | 一 二\n后")
        self.assertEqual(aimode.tables("题\n导出到 Google 表格中", [text("题"), button(aimode.EXPORT)]), "题")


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
        # The account's history: what it was asked for, and what it has. Nothing, unless a test says so.
        self.looked, self.history = [], None

        def recover(vault, query, sent_at, conversation_id=None):
            with vault.locked():  # the account has been let go
                pass
            self.looked.append((query, conversation_id))
            answer = self.history.pop(0) if isinstance(self.history, list) else self.history
            if isinstance(answer, Exception):
                raise answer
            return answer and dict(answer)

        self.enterContext(patch.object(aimode_read, "recover", recover))

    def advance(self, seconds):
        self.clock += seconds

    def ask(self, *windows, request=REQUEST):
        waiting = list(windows)
        self.closed_at = []

        @contextmanager
        def opened(exe, profile, url):
            self.assertEqual(url, aimode.PAGE)
            try:
                yield waiting.pop(0)
            finally:
                self.closed += 1
                self.closed_at.append(self.clock)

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

    def test_a_page_with_words_that_never_gets_ready_is_named_for_what_it_lacks(self):
        words = [text("尽情提问"), text("欢迎使用 AI 模式")]
        for landing, code in [([root(), ACCOUNT, *words, MENU], "PAGE_CHANGED"), ([root(), *words, BOX, MENU], "LOGIN_REQUIRED"),
                              ([root(), *words], "PAGE_CHANGED")]:
            self.failed(self.ask(FakeWindow(landing=landing)), code, "notStarted")

    def test_a_used_up_allowance_is_read_before_the_page_is_called_changed_or_slow(self):
        said = text("您今天的提问次数已用完。")
        # The question never appears: the wait for it is shorter than the one for a notice.
        reply = self.ask(FakeWindow([[root(), ACCOUNT, said, BOX, MENU]]))
        self.failed(reply, "QUOTA_EXHAUSTED", "completed")
        self.assertNotIn("partial", reply["error"])
        self.assertLess(self.clock, aimode.STALL_SECONDS)
        # Nothing to send with.
        for window in [FakeWindow(landing=[root(), ACCOUNT, said, MENU]),
                       FakeWindow(landing=[root(), ACCOUNT, said, BOX, MENU], send=False)]:
            self.failed(self.ask(window), "QUOTA_EXHAUSTED", "notStarted")
        # Said only as the wait ends.
        with patch.object(aimode, "STALL_SECONDS", 1000):
            late = conversation(body=[said], done=False)
            self.failed(self.ask(FakeWindow([late])), "QUOTA_EXHAUSTED", "completed")

    def test_the_process_outlives_the_slowest_way_through(self):
        source = (Path(aimode.__file__).resolve().parent.parent / "src" / "aimode.js").read_text(encoding="utf-8")
        minutes = int(re.search(r"const budgetMs = (\d+) \* 60_000;", source)[1])
        # Two windows, the wait for the reply, the history, and a minute for typing, the menu and reading.
        slowest = (aimode.BUSY_SECONDS + 2 * aimode.READY_SECONDS + aimode.REPLY_SECONDS + 2 * 20
                   + aimode.HISTORY_SECONDS + 60)
        self.assertGreater(minutes * 60, slowest + 30)

    def test_a_question_waits_for_an_account_held_for_a_moment(self):
        other = Vault("a").locked()
        other.__enter__()
        held = [other]

        def advance(seconds):
            self.clock += seconds
            if held and self.clock >= 20:
                held.pop().__exit__(None, None, None)

        with patch.object(aimode.time, "sleep", advance):
            window = FakeWindow()
            self.assertTrue(self.ask(window)["ok"])
        self.assertEqual((window.pressed.count("发送"), self.announced, held), (1, 1, []))
        self.assertGreaterEqual(self.clock, 20)

    def test_an_account_that_stays_taken_is_refused_after_a_while_with_nothing_sent(self):
        with Vault("a").locked():
            self.failed(self.ask(), "ACCOUNT_BUSY", "notStarted")
        self.assertEqual((self.clock, self.announced, self.looked), (aimode.BUSY_SECONDS, 0, []))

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
            self.clock = 0.0
            window = FakeWindow([conversation(body=[text(words)], done=False)])
            reply = self.ask(window)
            self.assertEqual(self.failed(reply, code, "completed"), words)
            self.assertNotIn("partial", reply["error"])
            self.assertTrue(aimode.STALL_SECONDS <= self.clock < 60, self.clock)
        window = FakeWindow([conversation(body=[text("从没见过的提示")], done=False)])
        self.assertEqual(self.failed(self.ask(window), "REPLY_TIMEOUT", "unknown"), "从没见过的提示")

    def test_half_a_reply_that_pauses_is_waited_for(self):
        half = conversation(body=[text("您已达到使用上限。")], done=False)
        window = FakeWindow([half] * 40 + [conversation()])  # 20 seconds without a change
        self.assertEqual(self.ask(window)["result"]["text"], ANSWER)
        for words in ["银行可能要求验证您的身份。", "每个账号都有配额限制。"]:
            window = FakeWindow([conversation(body=[text(words)], done=False)])
            self.failed(self.ask(window), "REPLY_TIMEOUT", "unknown")

    def test_a_limit_after_part_of_an_answer_says_so(self):
        for part in [[text("光合作用把光能变成化学能。"), link("某百科", "PMDqCb", SITE)],
                     [text("光合作用把光能变成化学能，储存在有机物里。" * 5)]]:
            body = [*part, Node(26, ""), text("您已达到使用上限。")]
            reply = self.ask(FakeWindow([conversation(body=body, done=False)]))
            self.failed(reply, "QUOTA_EXHAUSTED", "completed")
            self.assertIs(reply["error"]["partial"], True)
        # What offers an upgrade is no answer: the next account may have the question.
        body = [text("您已达到使用上限。"), Node(26, ""), text("升级套餐即可提高上限。"), link("了解详情", "", SITE)]
        reply = self.ask(FakeWindow([conversation(body=body, done=False)]))
        self.failed(reply, "QUOTA_EXHAUSTED", "completed")
        self.assertNotIn("partial", reply["error"])

    def test_an_error_with_a_toolbar_under_it_is_not_an_answer(self):
        window = FakeWindow([conversation(body=[text("出错了。请稍后重试。")])])
        self.assertEqual(self.failed(self.ask(window), "SEARCH_UNANSWERED", "completed"), "出错了。请稍后重试。")
        for body in [[text("出错了。")], [text("出错了。请稍后重试。"), link("某百科", "PMDqCb", SITE)]]:
            self.assertTrue(self.ask(FakeWindow([conversation(body=body)]))["ok"], body)

    def test_a_human_check_inside_the_page_is_seen_however_long(self):
        gone = [root(), ACCOUNT, text(TRAFFIC), BOX, MENU]
        for page in [gone, conversation(body=[text(TRAFFIC)], done=False)]:
            self.failed(self.ask(FakeWindow([page])), "VERIFICATION_REQUIRED", "unknown")
        # What an answer says about it rests nothing.
        body = [link("帮助页", "PMDqCb", SITE), Node(26, ""), text("Our systems have detected unusual traffic.")]
        self.failed(self.ask(FakeWindow([conversation(body=body, done=False)])), "REPLY_TIMEOUT", "unknown")
        self.assertTrue(self.ask(FakeWindow([conversation(body=body)]))["ok"])

    def test_every_way_out_looks_for_a_human_check(self):
        for window, model in [(FakeWindow(jump="fill"), None), (FakeWindow(jump="ready"), None),
                              (FakeWindow(jump="menu"), "Neon"), (FakeWindow(jump="fill"), "Neon")]:
            request = dict(REQUEST, **({"model": model} if model else {}))
            self.failed(self.ask(window, request=request), "VERIFICATION_REQUIRED", "notStarted")
            self.assertNotIn("发送", window.pressed)
        self.assertEqual(self.announced, 0)
        # A page that only says so as the wait ends, and a reply that cannot be read for it.
        late = conversation(body=[text("等待中")], done=False)
        said = conversation(body=[text(TRAFFIC)], done=False)
        with patch.object(aimode, "STALL_SECONDS", 1000):
            window = FakeWindow([late] * 300 + [said])
            self.failed(self.ask(window), "VERIFICATION_REQUIRED", "unknown")

    def test_the_offer_leaves_time_for_the_reply_under_it(self):
        first, second = FakeWindow([OFFER]), FakeWindow(entry=NEWEST, history=conversation(history=True))
        self.assertTrue(self.ask(first, second)["ok"])
        self.assertGreaterEqual(self.closed_at[0], aimode.OFFER_SECONDS)
        # With the finished reply to be seen under it, there is nothing to wait for.
        self.clock = 0.0
        covered = conversation() + OFFER[1:]
        first, second = FakeWindow([covered]), FakeWindow(entry=NEWEST, history=conversation(history=True))
        self.assertTrue(self.ask(first, second)["ok"])
        self.assertLess(self.closed_at[0], 5)

    def test_a_reply_under_the_offer_is_read_from_the_history(self):
        first = FakeWindow([OFFER])
        second = FakeWindow(entry=NEWEST, history=conversation(history=True))
        reply = self.ask(first, second)
        self.assertEqual(reply["result"]["text"], ANSWER)
        self.assertEqual((first.pressed, second.pressed, self.announced), (["发送"], [NEWEST.name, aimode.MORE_SOURCES], 1))

    def test_the_entry_with_the_id_of_this_send_is_opened_wherever_it_stands(self):
        moved = button("光合作用，第 2 个（共 3 个）", "qqMZif", "made-madeUpThread_1-up")
        second = FakeWindow(entry=moved, history=conversation(history=True))
        self.assertTrue(self.ask(FakeWindow([OFFER]), second)["ok"])
        self.assertEqual(second.pressed[0], moved.name)

    def test_an_earlier_conversation_with_the_same_question_is_never_the_answer(self):
        other = "https://www.google.com/search?udm=50&mtid=someOtherThread"
        long = "同" * 120
        for second, request in [
            # The list does not have the new conversation yet, or it was never made.
            (FakeWindow(history=conversation(history=True, url=other)), REQUEST),
            (FakeWindow(entry=NEWEST, history=conversation(history=True, url=aimode.PAGE)), REQUEST),
            (FakeWindow(entry=NEWEST, history=conversation(query=long + "乙", history=True)), dict(REQUEST, query=long + "甲")),
        ]:
            reply = self.ask(FakeWindow([OFFER]), second, request=request)
            self.assertIn("按问题原文", self.failed(reply, "CONSENT_REQUIRED", "unknown"))

    def test_without_the_id_the_history_is_not_read_at_all(self):
        plain = [root("https://www.google.com/search?udm=50"), *OFFER[1:]]
        first = FakeWindow([plain])
        message = self.failed(self.ask(first), "CONSENT_REQUIRED", "unknown")  # no second window
        self.assertIn("按问题原文", message)
        self.assertGreaterEqual(self.clock, aimode.OFFER_SECONDS)

    def test_the_offer_is_never_answered(self):
        for second in [FakeWindow(landing=OFFER), FakeWindow(landing=[root(), ACCOUNT, BOX, MENU])]:
            first = FakeWindow([OFFER])
            self.assertIn("历史记录", self.failed(self.ask(first, second), "CONSENT_REQUIRED", "unknown"))
            self.assertNotIn("继续", first.pressed + second.pressed)
            self.assertNotIn("不关联内容应用，直接使用", first.pressed + second.pressed)
        # A second window that cannot be used says nothing about the question having left.
        first, second = FakeWindow([OFFER]), FakeWindow(landing=[root("https://accounts.google.com/signin")])
        self.failed(self.ask(first, second), "LOGIN_REQUIRED", "unknown")

    def test_a_question_that_quotes_the_offer_is_answered_as_any_other(self):
        query = "开启个性化智能服务是什么意思"
        body = [text("开启个性化智能服务指的是关联应用。")]
        window = FakeWindow([conversation(query=query, body=body)])
        reply = self.ask(window, request=dict(REQUEST, query=query))
        self.assertEqual(reply["result"]["text"], body[0].name)

    def test_the_offer_before_sending_is_waited_out_once(self):
        window = FakeWindow()
        self.assertTrue(self.ask(FakeWindow(landing=OFFER), window)["ok"])
        self.failed(self.ask(FakeWindow(landing=OFFER), FakeWindow(landing=OFFER)), "CONSENT_REQUIRED", "notStarted")

    def test_a_finished_reply_is_read_again_while_the_page_redraws(self):
        window = FakeWindow(redraws=2)
        self.assertEqual(self.ask(window)["result"]["text"], ANSWER)
        self.assertEqual(window.redraws, 0)
        self.failed(self.ask(FakeWindow(redraws=99)), "WORKER_ERROR", "completed")
        with patch.object(aimode, "words_of_reply", lambda window: ""):
            self.failed(self.ask(FakeWindow()), "SEARCH_UNANSWERED", "completed")


    SLOW = [conversation(body=[text("从没见过的提示")], done=False)]
    SAVED = dict(text="历史里的回答", sources=[], conversationId="madeUpThread_1")

    def test_an_unknown_outcome_is_looked_up_once_the_account_is_let_go(self):
        self.history = self.SAVED
        window = FakeWindow(list(self.SLOW))
        self.assertEqual(self.ask(window)["result"], self.SAVED)
        self.assertEqual(self.looked, [(QUERY, "madeUpThread_1")])
        self.assertEqual((window.pressed.count("发送"), self.announced), (1, 1))
        # The model was checked before the question left.
        reply = self.ask(FakeWindow(list(self.SLOW)), request=dict(REQUEST, model="Neon"))
        self.assertEqual(reply["result"], dict(self.SAVED, model="Neon"))

    def test_an_offer_that_hides_the_reply_is_looked_up_too(self):
        self.history = self.SAVED
        plain = [root("https://www.google.com/search?udm=50"), *OFFER[1:]]
        self.assertEqual(self.ask(FakeWindow([plain]))["result"], self.SAVED)
        self.assertEqual(self.looked, [(QUERY, None)])

    def test_a_page_that_stops_being_readable_after_sending_is_looked_up(self):
        self.history = self.SAVED

        class Gone(FakeWindow):
            def nodes(self):
                if self.sent:
                    raise OSError("gone")
                return super().nodes()

        self.assertEqual(self.ask(Gone())["result"], self.SAVED)
        self.history = None
        self.failed(self.ask(Gone()), "WORKER_ERROR", "unknown")

    def test_what_history_does_not_settle_stays_unknown_and_is_not_sent_again(self):
        for history in [None, Failure("PAGE_CHANGED", "x"), RuntimeError("x")]:
            self.history, self.clock = history, 0.0
            window = FakeWindow(list(self.SLOW))
            self.assertEqual(self.failed(self.ask(window), "REPLY_TIMEOUT", "unknown"), "从没见过的提示")
            self.assertEqual(window.pressed.count("发送"), 1)
        self.assertEqual(len(self.looked), 3)

    def test_the_history_waits_for_the_browser_to_go(self):
        self.history = [Failure("ACCOUNT_BUSY", "x"), self.SAVED]
        self.assertTrue(self.ask(FakeWindow(list(self.SLOW)))["ok"])
        self.assertEqual(len(self.looked), 2)

    def test_a_human_check_while_looking_is_passed_on(self):
        self.history = Failure("VERIFICATION_REQUIRED", "读取被要求人机验证或被限流。")
        self.failed(self.ask(FakeWindow(list(self.SLOW))), "VERIFICATION_REQUIRED", "unknown")

    def test_history_is_left_alone_when_the_outcome_is_known_or_google_objects(self):
        self.history = self.SAVED
        check = [root("https://www.google.com/sorry/index?continue=x"), button("提交")]
        self.failed(self.ask(FakeWindow([check])), "VERIFICATION_REQUIRED", "unknown")
        self.failed(self.ask(FakeWindow([conversation(body=[text("出错了。请稍后重试。")])])), "SEARCH_UNANSWERED", "completed")
        self.failed(self.ask(FakeWindow(box=False)), "PAGE_CHANGED", "notStarted")
        self.assertTrue(self.ask(FakeWindow())["ok"])
        self.assertEqual(self.looked, [])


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
