"""Offline checks of the AI Studio page rules, on made-up page snapshots and a scripted window."""

import os
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import aistudio as studio
from aistudio import BUTTON, COMBO, EDIT, LINK, LIST, MENU_ITEM, OPTION, TEXT, TOOLBAR, Node
from vault import Failure, Vault

MODEL = "gemini-4-hydrogen"
SOURCE = "## 标题\n\n- **甲**\n\n配额 quota 说明"


def root(name="Google AI Studio", value=studio.PAGE + MODEL):
    return Node(30, name, id="RootWebArea", value=value)


def button(name, cls, enabled=True):
    return Node(BUTTON, name, enabled, cls=cls)


def turn(role, *inside, extra=""):
    return [Node(26, "", cls=f"chat-turn-container render {role} {extra}"), *inside]


def reply(*inside):
    return turn("model", *inside, Node(TOOLBAR, "Response actions", cls="turn-action-strip pinned"))


LAID_OUT = Node(26, "", cls="markdown-wrapper v4")
DIALOG = [root(), Node(TEXT, "Save your conversations in Google Drive (Recommended)", cls="mat-mdc-dialog-title x"),
          button("Decline", "ms-button-borderless"), button("Enable", "ms-button-primary")]


def composer(run="Run Ctrl", enabled=True, model=MODEL, key="No API key selected"):
    return [Node(26, "", cls="prompt-box-container"), Node(EDIT, "Enter a prompt", cls="cdk-textarea-autosize textarea"),
            button(key, "paid-api-key-button"), button(run, "ctrl-enter-submits", enabled),
            button(f"Some Model {model} words", "model-selector-card")]


def page(*parts, **box):
    return [root(), button("More", "mat-mdc-menu-trigger mat-mdc-tooltip-trigger ms-button-icon"),
            *(n for part in parts for n in part), *composer(**box)]


ASKED = turn("user", LAID_OUT, Node(TEXT, "daily limit 是什么"), Node(TOOLBAR, "Prompt actions"))
ANSWERED = reply(LAID_OUT, Node(TEXT, "标题"), Node(TEXT, "配额 quota 说明"),
                 Node(LIST, "Sources", cls="inline-chips"),
                 Node(LINK, "1 a.example", cls="source-chip", value="https://www.google.com/url?sa=E&q=https%3A%2F%2Fa.example%2F1"))


class PageTests(unittest.TestCase):
    def test_reply_is_told_from_thoughts_sources_and_prompt(self):
        thoughts = turn("model", button("Thought", "steps-header"))
        nodes = page(ASKED, thoughts, ANSWERED)
        self.assertEqual(studio.text_of(studio.answer(nodes)), "标题配额 quota 说明")
        self.assertEqual(studio.sources(nodes), [dict(title="a.example", url="https://a.example/1")])
        self.assertEqual(studio.answer(page(ASKED, thoughts)), [])
        self.assertFalse(studio.running(nodes))
        self.assertTrue(studio.running(page(ASKED, run="Stop")))

    def test_words_of_the_conversation_are_not_errors(self):
        nodes = page(ASKED, ANSWERED)
        nodes[0] = root("Daily limit | Google AI Studio")
        nodes.append(Node(BUTTON, "daily limit...", id="scrollbar-item-1"))
        self.assertIsNone(studio.notice(nodes))

    def test_a_finished_reply_is_only_doubted_by_what_stands_beside_it(self):
        inner = Node(TOOLBAR, "Code actions", cls="code-toolbar")
        full = reply(LAID_OUT, Node(TEXT, "标题"), inner, Node(TEXT, "rate limit 的算法"))
        nodes = page([Node(TEXT, "Quota explained", cls="mode-title")], ASKED, full)
        self.assertEqual(studio.text_of(studio.answer(nodes)), "标题rate limit 的算法")
        self.assertIsNone(studio.notice(nodes, replied=True))
        broken = page(ASKED, [*full, Node(TEXT, "An internal error has occurred.")])
        self.assertEqual(studio.notice(broken, replied=True)[0], "STUDIO_ERROR")

    def test_error_messages_are_recognised_and_cleaned(self):
        for words, code in [("权限遭拒", "PERMISSION_DENIED"), ("The caller does not have permission", "PERMISSION_DENIED"),
                            ("已达到 Google AI Pro 每日限额，8 小时后重置", "STUDIO_QUOTA_EXHAUSTED"),
                            ("You've reached your daily limit", "STUDIO_QUOTA_EXHAUSTED"),
                            ("An internal error has occurred.", "STUDIO_ERROR"),
                            ("Our systems have detected unusual traffic", "VERIFICATION_REQUIRED")]:
            nodes = page(ASKED, reply(Node(TEXT, words + " a@b.example")))
            self.assertEqual(studio.notice(nodes), (code, words + " …"))
            self.assertIsNone(studio.notice(nodes, frozenset(n.name for n in nodes)))

    def test_pages_that_need_the_owner(self):
        for address, code in [("https://accounts.google.com/v3/signin", "LOGIN_REQUIRED"),
                              ("https://www.google.com/sorry/index?q=1", "VERIFICATION_REQUIRED"),
                              ("https://aistudio.google.com/welcome", "CONSENT_REQUIRED")]:
            self.assertEqual(studio.blocked([root(value=address)]).error["code"], code)
        self.assertIsNone(studio.blocked(page()))
        self.assertIsNone(studio.blocked([]))

    def test_model_and_key_must_be_shown(self):
        self.assertTrue(studio.ready(page(), MODEL))
        self.assertFalse(studio.ready(page(model=MODEL + "-lite"), MODEL))
        self.assertTrue(studio.unpaid(page()))
        self.assertFalse(studio.unpaid(page(key="My key")))

    def test_only_the_drive_offer_is_declined(self):
        self.assertEqual(studio.declines_drive(DIALOG).name, "Decline")
        terms = [root(), Node(TEXT, "Terms of Service", cls="mat-mdc-dialog-title"), button("Close", "ms-button-borderless")]
        self.assertIsNone(studio.declines_drive(terms))


class FakeWindow:
    """Plays a page: settings answer like the real one, and Run starts the given steps."""

    def __init__(self, steps=(), levels=("Low", "High"), search=True, raw=False, **box):
        self.steps, self.levels, self.search, self.raw, self.box = list(steps), levels, search, raw, box
        self.level, self.open, self.menu, self.text, self.sent, self.pressed = "High", False, False, "", 0, []

    def nodes(self):
        if self.sent:
            if len(self.steps) > 1:
                step = self.steps.pop(0)
            else:
                step = self.steps[0]
            if step == "answered":
                shown = reply(Node(TEXT, SOURCE)) if self.raw else ANSWERED
                return page(ASKED, shown) + ([Node(MENU_ITEM, "Raw Mode")] if self.menu else [])
            return step
        extra = []
        if self.levels:
            extra += [Node(COMBO, "Thinking Level"), Node(TEXT, self.level)]
            extra += [Node(OPTION, name, cls="mat-mdc-option") for name in self.levels] if self.open else []
        if self.search is not None:
            extra.append(button("Grounding with Google Search", "mdc-switch" + (" mdc-switch--selected" if self.search else "")))
        return page(**{"enabled": bool(self.text), **self.box}) + extra

    def press(self, choose):
        node = choose(self.nodes() if not self.sent or self.steps[0] == "answered" else self.steps[0])
        if not node:
            return False
        self.pressed.append(node.name)
        if node.type == COMBO:
            self.open = True
        elif node.type == OPTION:
            self.level, self.open = node.name, False
        elif node.name.startswith("Grounding"):
            self.search = not self.search
        elif node.name.startswith("Run"):
            self.sent += 1
        elif node.name == "More":
            self.menu = True
        elif node.name == "Raw Mode":
            self.raw, self.menu = not self.raw, False
        elif node.name == "Decline":
            self.steps.pop(0)
        return True

    def fill(self, text):
        self.text = text

    def filled(self):
        return self.text


class FlowTests(unittest.TestCase):
    def setUp(self):
        self.clock = 0.0
        self.enterContext(patch.object(studio.time, "sleep", self.advance))
        self.enterContext(patch.object(studio.time, "monotonic", lambda: self.clock))
        home = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, GAM_HOME=home))
        vault = Vault("personal")
        vault.path.parent.mkdir(parents=True)
        vault.path.write_bytes(b"x")
        self.enterContext(patch.object(studio.browser, "browser_profile", return_value=(Path("chrome.exe"), Path("data"))))
        self.announced = 0

    def advance(self, seconds):
        self.clock += seconds

    def ask(self, window, **fields):
        @contextmanager
        def opened(exe, profile, url):
            yield window

        def announce():
            self.assertEqual(window.sent, 0)
            self.announced += 1
        with patch.object(studio, "opened", opened):
            return studio.process(dict(accountId="personal", prompt="问\r\n题", model=MODEL, **fields), announce)

    def test_one_prompt_gives_the_markdown_once(self):
        window = FakeWindow([page(ASKED, run="Stop"), page(ASKED, run="Stop"), DIALOG, "answered"])
        answer = self.ask(window, thinking="low", webSearch=False)
        self.assertTrue(answer["ok"], answer)
        self.assertEqual((answer["result"]["text"], answer["result"]["format"]), (SOURCE, "markdown"))
        self.assertEqual(answer["result"]["sources"], [dict(title="a.example", url="https://a.example/1")])
        self.assertEqual((window.level, window.search, window.text, window.raw), ("Low", False, "问\n题", False))
        self.assertEqual((window.sent, self.announced), (1, 1))
        self.assertNotIn("Enable", window.pressed)

    def test_search_left_off_by_an_earlier_call_is_turned_on_again(self):
        window = FakeWindow(["answered"], search=False)
        self.assertTrue(self.ask(window)["ok"])
        self.assertTrue(window.search)

    def test_raw_mode_left_on_does_not_turn_a_reply_into_an_error(self):
        window = FakeWindow(["answered"], raw=True)
        self.assertEqual(self.ask(window)["result"]["text"], SOURCE)

    def test_errors_after_run_are_final_and_never_pressed_again(self):
        refused = page(ASKED, reply(Node(TEXT, "权限遭拒")))
        cases = [([refused], "PERMISSION_DENIED", "completed"), ([page(ASKED)], "STUDIO_EMPTY", "completed"),
                 ([page()], "STUDIO_UNCONFIRMED", "unknown"), ([page(ASKED, run="Stop")], "REPLY_TIMEOUT", "unknown"),
                 ([[root(value="https://www.google.com/sorry/x")]], "VERIFICATION_REQUIRED", "unknown")]
        for steps, code, state in cases:
            with self.subTest(code):
                window = FakeWindow(steps)
                error = self.ask(window)["error"]
                self.assertEqual((error["code"], error["remoteState"], window.sent), (code, state, 1))

    def test_nothing_is_sent_when_the_page_is_not_as_asked(self):
        cases = [(dict(key="My key"), {}, "PAID_KEY"), (dict(model="gemini-helium"), {}, "MODEL_UNAVAILABLE"),
                 (dict(levels=("Low",)), dict(thinking="extraHigh"), "UNSUPPORTED_SETTING"),
                 (dict(levels=()), dict(thinking="low"), "UNSUPPORTED_SETTING"),
                 (dict(search=None), dict(webSearch=True), "UNSUPPORTED_SETTING")]
        for box, fields, code in cases:
            with self.subTest(code, **fields):
                window = FakeWindow(["answered"], **box)
                error = self.ask(window, **fields)["error"]
                self.assertEqual((error["code"], error["remoteState"], window.sent), (code, "notStarted", 0))
        self.assertEqual(self.announced, 0)

    def test_the_account_lock_is_respected(self):
        with Vault("personal").locked():
            error = self.ask(FakeWindow(["answered"]))["error"]
        self.assertEqual((error["code"], error["remoteState"]), ("ACCOUNT_BUSY", "notStarted"))

    def test_bad_requests_open_no_browser(self):
        for change in (dict(model="x y"), dict(prompt=" "), dict(thinking="max"), dict(webSearch="on")):
            reply = studio.process(dict(dict(accountId="personal", prompt="a", model=MODEL), **change))
            self.assertEqual(reply["error"]["code"], "INVALID_REQUEST")

    def test_a_reply_survives_trouble_with_raw_mode(self):
        window = FakeWindow(["answered"])
        press = window.press

        def fail(choose):
            if choose in (studio.overflow_menu, studio.raw_mode):
                raise OSError
            return press(choose)
        window.press = fail
        result = self.ask(window)["result"]
        self.assertEqual((result["text"], result["format"]), ("标题配额 quota 说明", "plain"))

    def test_a_page_that_never_settles_still_ends(self):
        window = FakeWindow([page(ASKED, reply(Node(TEXT, f"daily limit, retry in {i}"))) for i in range(5000)])
        self.assertEqual(self.ask(window)["error"]["code"], "REPLY_TIMEOUT")
        self.assertLess(self.clock, 660)

    def test_an_unexpected_fault_after_run_is_unknown(self):
        window = FakeWindow(["answered"])
        with patch.object(studio, "read_reply", side_effect=RuntimeError):
            self.assertEqual(self.ask(window)["error"]["remoteState"], "unknown")
        with patch.object(studio, "prepare", side_effect=RuntimeError):
            self.assertEqual(self.ask(FakeWindow())["error"]["remoteState"], "notStarted")


if __name__ == "__main__":
    unittest.main()
