"""Offline checks of the AI Studio page rules, on made-up page snapshots and a scripted window."""

import json
import os
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import aistudio as studio
from aistudio import BUTTON, COMBO, EDIT, LINK, LIST, MENU_ITEM, OPTION, SLIDER, SPINNER, TAB, TEXT, TOOLBAR, Node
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

WELCOME = [root(), Node(TEXT, "欢迎使用 AI Studio", cls="g1-welcome-title"), button("关闭对话框", "ms-button-primary")]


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
        title = [Node(TEXT, "Quota explained", cls="mode-title")]
        self.assertIsNone(studio.notice(page(title, ASKED)))
        self.assertEqual(studio.notice(page(title, ASKED, reply(Node(TEXT, "权限遭拒"))))[0], "PERMISSION_DENIED")

    def test_a_finished_reply_is_only_doubted_by_what_stands_beside_it(self):
        inner = Node(TOOLBAR, "Code actions", cls="code-toolbar")
        full = reply(LAID_OUT, Node(TEXT, "标题"), inner, Node(TEXT, "rate limit 的算法"))
        nodes = page([Node(TEXT, "Quota explained", cls="mode-title")], ASKED, full)
        self.assertEqual(studio.text_of(studio.answer(nodes)), "标题rate limit 的算法")
        self.assertIsNone(studio.notice(nodes, replied=True))
        broken = page(ASKED, [*full, Node(TEXT, "An internal error has occurred.")])
        self.assertEqual(studio.notice(broken, replied=True)[0], "STUDIO_ERROR")

    def test_risk_is_distinct_from_a_content_error(self):
        for words in ("Unusual activity", "PUBLIC_ERROR_UNUSUAL_ACTIVITY", "检测到异常行为"):
            self.assertEqual(studio.notice([root(), Node(TEXT, words)])[0], "VERIFICATION_REQUIRED")
        self.assertEqual(studio.notice([root(), Node(TEXT, "Content blocked")])[0], "STUDIO_ERROR")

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
        self.assertEqual(studio.blocked(WELCOME).error["code"], "CONSENT_REQUIRED")
        self.assertIsNone(studio.blocked(page()))
        self.assertIsNone(studio.blocked([]))

    def test_a_model_the_plan_lacks_is_told_by_the_offer_to_upgrade(self):
        offer = [Node(TEXT, "Gemini Carbon is only available with a Google AI Ultra plan."), Node(TEXT, " "), button("Upgrade", "unlock__action")]
        error = studio.locked(page(offer)).error
        self.assertEqual((error["code"], error["remoteState"]), ("MODEL_UNAVAILABLE", "notStarted"))
        self.assertIn("Google AI Ultra plan", error["message"])
        self.assertIsNone(studio.locked(page()))

    def test_model_and_key_must_be_shown(self):
        self.assertTrue(studio.shows(page(), MODEL))
        self.assertFalse(studio.shows(page(model=MODEL + "-lite"), MODEL))
        self.assertTrue(studio.unpaid(page()))
        self.assertFalse(studio.unpaid(page(key="My key")))

    def test_only_the_drive_offer_is_declined(self):
        self.assertEqual(studio.declines_drive(DIALOG).name, "Decline")
        terms = [root(), Node(TEXT, "Terms of Service", cls="mat-mdc-dialog-title"), button("Close", "ms-button-borderless")]
        self.assertIsNone(studio.declines_drive(terms))


class FakeWindow:
    """Plays a page: settings answer like the real one, and Run starts the given steps."""

    def __init__(self, steps=(), levels=("Low", "High"), search=True, raw=False, stuck=False, **box):
        self.steps, self.levels, self.search, self.raw, self.box = list(steps), levels, search, raw, box
        self.stuck = stuck  # the page's menu does not open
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
            return self.with_menu(step)
        extra = []
        if self.levels:
            extra += [Node(COMBO, "Thinking Level"), Node(TEXT, self.level)]
            extra += [Node(OPTION, name, cls="mat-mdc-option") for name in self.levels] if self.open else []
        if self.search is not None:
            extra.append(button("Grounding with Google Search", "mdc-switch" + (" mdc-switch--selected" if self.search else "")))
        return page(**{"enabled": bool(self.text), **self.box}) + extra

    def with_menu(self, step):
        return step + ([Node(MENU_ITEM, "Raw Mode")] if self.menu and studio.run_button(step) else [])

    def press(self, choose):
        node = choose(self.nodes() if not self.sent or self.steps[0] == "answered" else self.with_menu(self.steps[0]))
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
            self.menu = not self.stuck
        elif node.name == "Raw Mode":
            self.raw, self.menu = not self.raw, False
        elif node.name == "Decline":
            self.steps.pop(0)
        return True

    def fill(self, text):
        self.text = text

    def filled(self):
        return self.text


class WorkerCase(unittest.TestCase):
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
        self.announced = self.opened = self.welcomes = 0

    def file(self, name):
        path = Path(os.environ["GAM_HOME"]) / name
        path.write_bytes(b"x")
        return str(path)

    def advance(self, seconds):
        self.clock += seconds

    def ask(self, window, **fields):
        @contextmanager
        def opened(exe, profile, url, downloads=None):
            self.opened += 1
            yield window if self.opened > self.welcomes else welcoming

        welcoming = FakeWindow()
        welcoming.nodes = lambda: WELCOME

        def announce():
            self.assertEqual(window.sent, 0)
            self.assertEqual(welcoming.pressed, [])
            self.announced += 1
        with patch.object(studio, "opened", opened):
            return studio.process(dict(dict(action="generate", accountId="personal", prompt="问\r\n题", model=MODEL), **fields), announce)


class FlowTests(WorkerCase):
    def test_one_prompt_gives_the_markdown_once(self):
        window = FakeWindow([page(ASKED, run="Stop"), page(ASKED, run="Stop"), DIALOG, "answered"])
        answer = self.ask(window, thinking="low", webSearch=False)
        self.assertTrue(answer["ok"], answer)
        self.assertEqual((answer["result"]["text"], answer["result"]["format"]), (SOURCE, "markdown"))
        self.assertEqual(answer["result"]["sources"], [dict(title="a.example", url="https://a.example/1")])
        self.assertEqual((window.level, window.search, window.text, window.raw), ("Low", False, "问\n题", False))
        self.assertEqual((window.sent, self.announced), (1, 1))
        self.assertNotIn("Enable", window.pressed)

    def test_the_stray_welcome_page_is_left_by_opening_again_and_never_agreed_to(self):
        self.welcomes = 2
        window = FakeWindow(["answered"])
        self.assertTrue(self.ask(window)["ok"])
        self.assertEqual((self.opened, window.sent, self.announced), (3, 1, 1))
        self.opened, self.welcomes = 0, 3
        window = FakeWindow(["answered"])
        error = self.ask(window)["error"]
        self.assertEqual((error["code"], error["remoteState"], self.opened, window.sent), ("CONSENT_REQUIRED", "notStarted", 3, 0))

    def test_the_welcome_page_after_run_is_not_a_reason_to_open_again(self):
        window = FakeWindow([WELCOME])
        error = self.ask(window)["error"]
        self.assertEqual((error["remoteState"], self.opened, window.sent), ("unknown", 1, 1))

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

    def test_only_a_limit_that_left_nothing_behind_is_no_part_of_a_reply(self):
        limit = [root(), Node(TEXT, "Quota limit reached, change access method to continue", cls="mat-mdc-dialog-title"),
                 Node(TEXT, "Resets in 3 hours"), button("Close", "ms-button-primary")]
        other = [root(), Node(TEXT, "Something new", cls="mat-mdc-dialog-title")]
        begun = page(ASKED, turn("model", Node(TEXT, "标")), run="Stop")
        busy, used_up = page(ASKED, run="Stop"), Node(TEXT, "You've reached your daily limit")
        refused, half = page(ASKED, reply(used_up)), reply(Node(TEXT, "写了一半"))
        thoughts = turn("model", button("Thought", "steps-header"))
        known, gone, sure = "STUDIO_QUOTA_EXHAUSTED", "STUDIO_UNCONFIRMED", "completed"
        cases = [("a dialog", [limit], known, sure, None), ("a dialog a moment later", [busy, limit], known, sure, None),
                 ("a dialog over a reply", [begun, limit], gone, "unknown", None), ("another dialog", [other], gone, "unknown", None),
                 ("a message in place of a reply", [refused], known, sure, None), ("a moment later", [busy] * 4 + [refused], known, sure, None),
                 ("after long work", [busy] * 60 + [refused], known, sure, True), ("a dialog after long work", [busy] * 60 + [limit], gone, "unknown", None),
                 ("after thoughts", [page(ASKED, thoughts, reply(used_up))], known, sure, True),
                 ("after words that are gone", [begun, refused], known, sure, True),
                 ("half a reply", [page(ASKED, [*reply(LAID_OUT, Node(TEXT, "写了一半")), used_up])], known, sure, True),
                 ("half a reply in raw mode", [page(ASKED, [*half, used_up])], known, sure, True)]
        for name, steps, code, state, partial in cases:
            with self.subTest(name):
                window = FakeWindow(steps)
                error = self.ask(window)["error"]
                self.assertEqual((error["code"], error["remoteState"], error.get("partial"), window.sent), (code, state, partial, 1))
        # Raw mode cannot be turned over: whatever the words, they may be a reply.
        for step in (refused, page(ASKED, [*half, used_up])):
            error = self.ask(FakeWindow([step], stuck=True))["error"]
            self.assertEqual((error["code"], error["partial"]), (known, True))
        self.assertIn("Resets in 3 hours", self.ask(FakeWindow([limit]))["error"]["message"])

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

    def test_a_locked_model_is_never_run(self):
        offer = [Node(TEXT, "Only with Ultra"), button("Upgrade", "unlock__action")]
        for when in ("at once", "late"):
            window = FakeWindow(["answered"])
            nodes = window.nodes
            window.nodes = lambda: nodes() + (offer if when == "at once" or window.text else [])
            error = self.ask(window)["error"]
            self.assertEqual((error["code"], error["remoteState"], window.sent, self.announced), ("MODEL_UNAVAILABLE", "notStarted", 0, 0))

    def test_the_account_lock_is_respected(self):
        with Vault("personal").locked():
            error = self.ask(FakeWindow(["answered"]))["error"]
        self.assertEqual((error["code"], error["remoteState"]), ("ACCOUNT_BUSY", "notStarted"))

    def test_bad_requests_open_no_browser(self):
        for change in (dict(model="x y"), dict(prompt=" "), dict(thinking="max"), dict(webSearch="on"),
                       dict(files=["a.txt"]), dict(schema=" "), dict(systemInstruction=" "), dict(temperature=2.1),
                       dict(temperature="1"), dict(temperature=True), dict(action="speech"), dict(action="other")):
            reply = studio.process(dict(dict(action="generate", accountId="personal", prompt="a", model=MODEL), **change))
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

    def test_a_schema_and_files_are_set_before_anything_is_sent(self):
        window = ToolWindow(["answered"])
        files = [self.file("a.pdf"), self.file("b.png")]
        result = self.ask(window, schema='{"type":"object"}', files=files, webSearch=False)
        self.assertTrue(result["ok"], result)
        self.assertEqual((window.schema, window.files, window.sent), ('{"type":"object"}', files, 1))

    def test_a_schema_left_on_is_replaced_or_turned_off(self):
        for wanted in ('{"type":"object"}', None):
            window = ToolWindow(["answered"])
            window.schema = "old"
            self.assertTrue(self.ask(window, schema=wanted)["ok"])
            self.assertEqual(window.schema, wanted)

    def test_a_file_gone_since_opens_no_browser(self):
        window = ToolWindow(["answered"])
        error = self.ask(window, files=[self.file("a.pdf") + ".gone"])["error"]
        self.assertEqual((error["code"], error["remoteState"], window.pressed), ("UPLOAD_FAILED", "notStarted", []))

    def test_a_schema_the_page_refuses_is_reported_in_its_words(self):
        window = ToolWindow(["answered"], refusal='Unknown key "foo"')
        error = self.ask(window, schema='{"type":"object","foo":1}')["error"]
        self.assertEqual((error["code"], error["remoteState"], window.sent), ("UNSUPPORTED_SETTING", "notStarted", 0))
        self.assertIn('Unknown key "foo"', error["message"])

    def test_a_file_that_does_not_arrive_stops_the_request(self):
        for upload, code in [("consent", "CONSENT_REQUIRED"), ("lost", "UPLOAD_FAILED"), ("refused", "UPLOAD_FAILED"),
                             ("stuck", "UPLOAD_FAILED")]:
            with self.subTest(upload):
                window = ToolWindow(["answered"], upload=upload)
                error = self.ask(window, files=[self.file("a.pdf")])["error"]
                self.assertEqual((error["code"], error["remoteState"], window.sent), (code, "notStarted", 0))
                self.assertNotIn("Agree", window.pressed)
        self.assertLess(self.clock, 1000)


    def test_instruction_and_temperature_are_set_before_anything_is_sent(self):
        window = SettingsWindow(["answered"])
        result = self.ask(window, systemInstruction="只用\r\n英文", temperature=0)
        self.assertTrue(result["ok"], result)
        self.assertEqual((window.temperature, window.entry, window.panel, window.sent), (0, studio.INSTRUCTION_TITLE, None, 1))
        self.assertEqual(window.entries, {"own": "mine", studio.INSTRUCTION_TITLE: "只用\n英文"})
        # The next one is written over it, and nothing of the owner's is touched.
        window = SettingsWindow(["answered"], entries=window.entries)
        self.assertTrue(self.ask(window, systemInstruction="第二次")["ok"])
        self.assertEqual(window.entries, {"own": "mine", studio.INSTRUCTION_TITLE: "第二次"})

    def test_settings_left_by_an_earlier_visit_are_reset(self):
        for entry in (None, "own"):
            window = SettingsWindow(["answered"], temperature=.35, entry=entry)
            self.assertTrue(self.ask(window)["ok"])
            self.assertEqual((window.temperature, window.text_in_use(), window.entries["own"]), (1, "", "mine"))

    def test_a_model_without_these_settings_or_a_page_that_ignores_them_sends_nothing(self):
        for window, fields in [(FakeWindow(["answered"]), dict(temperature=1)), (FakeWindow(["answered"]), dict(systemInstruction="a")),
                               (SettingsWindow(["answered"], stuck=True), dict(temperature=.5)),
                               (SettingsWindow(["answered"], stuck=True), dict(systemInstruction="a")),
                               (SettingsWindow(["answered"], stuck=True, temperature=.35), {})]:
            with self.subTest(**fields):
                error = self.ask(window, **fields)["error"]
                self.assertEqual((error["code"], error["remoteState"], window.sent), ("UNSUPPORTED_SETTING", "notStarted", 0))


class SettingsWindow(FakeWindow):
    """A text page with a temperature and the panel of the system instruction."""

    def __init__(self, steps=(), temperature=1, entries=None, entry=None, stuck=False):
        super().__init__(steps)
        self.temperature, self.entry, self.stuck, self.panel = temperature, entry, stuck, None
        self.entries = entries if entries is not None else {"own": "mine"}

    def text_in_use(self):
        return self.entries.get(self.entry, "")

    def nodes(self):
        if self.sent:
            return super().nodes()
        if self.panel:
            return [root(), button("关闭面板", "ms-button-icon"), Node(COMBO, self.entry or "+ Create new instruction"),
                    *([Node(OPTION, n, cls="mat-mdc-option") for n in (" Create new instruction", *self.entries)]
                      if self.panel == "list" else []),
                    Node(EDIT, "标题"), Node(EDIT, "System instructions", cls="in-run-settings")]
        return [*super().nodes(), button("System instructions", "system-instructions-card"),
                Node(SLIDER, "Temperature"), Node(SPINNER, "Temperature")]

    def press(self, choose):
        node = choose(self.nodes()) if not self.sent else None
        if node and node.name == "System instructions":
            self.panel = "open"
        elif node and self.panel and node.type == COMBO:
            self.panel = "list"
        elif node and self.panel and node.type == OPTION:
            if node.name in self.entries:
                self.entry = node.name
            elif self.entry:  # as the page does: leaving an entry makes a new one at once
                self.entry = "Untitled instruction"
                self.entries[self.entry] = ""
            self.panel = "open"
        elif node and node.name == "关闭面板":
            self.panel = None
        else:
            return super().press(choose)
        return True

    def fill(self, text, box=studio.prompt_box):
        if box is studio.prompt_box:
            super().fill(text)
        elif not self.stuck and box is studio.instruction_title:
            self.entries[text] = self.entries.pop(self.entry, "")
            self.entry = text
        elif not self.stuck:
            self.entries[self.entry] = text

    def filled(self, box=studio.prompt_box):
        return super().filled() if box is studio.prompt_box else self.text_in_use() or "System instructions"

    def value(self, box):
        return self.text_in_use()

    def number(self, choose):
        return self.temperature

    def slide(self, value, choose):
        if not self.stuck:
            self.temperature = value


class ToolWindow(FakeWindow):
    """A text page that also takes a schema and files."""

    def __init__(self, steps=(), upload="done", refusal=None):
        super().__init__(steps)
        self.upload, self.refusal, self.schema, self.draft, self.editor, self.files = upload, refusal, None, "", None, []
        self.attaching = False

    def nodes(self):
        if self.sent:
            return super().nodes()
        if self.upload == "consent" and self.files:
            return [root(), Node(TEXT, "Start creating with media", cls="mat-mdc-dialog-title"), button("Agree", "ms-button-primary")]
        if self.editor:
            extra = [Node(EDIT, "Enter a JSON schema"), *([Node(TEXT, self.refusal)] if self.refusal else []),
                     button("Save", "ms-button-primary", not self.refusal)] if self.editor == "code" else []
            return [root(), Node(TEXT, "Structured outputs", cls="mat-mdc-dialog-title"), Node(TAB, "Code Editor"), *extra]
        nodes = super().nodes()
        at = next(i for i, n in enumerate(nodes) if n.type == EDIT) + 1
        chips = []
        for name in self.files if self.upload != "lost" else []:
            chips += [Node(TEXT, name), Node(TEXT, "Loading..." if self.upload == "stuck" else "12 tokens"),
                      button("Remove media", "action-button ms-button-icon")]
        return [*nodes[:at], *chips, button("Insert files", "mat-mdc-menu-trigger ms-button-filter-chip"), *nodes[at:],
                button("Structured outputs", "mdc-switch" + (" mdc-switch--selected" if self.schema else "")),
                *([Node(MENU_ITEM, "Upload files", cls="upload-file-menu-item")] if self.attaching else [])]

    def press(self, choose):
        node = choose(self.nodes()) if not self.sent else None
        if node and node.name in ("Structured outputs", "Code Editor", "Save", "Insert files"):
            self.pressed.append(node.name)
            if node.name == "Structured outputs":
                self.schema, self.editor = None, None if self.schema else "visual"
            elif node.name == "Code Editor":
                self.editor = "code"
            elif node.name == "Save":
                self.schema, self.editor = self.draft, None
            else:
                self.attaching = True
            return True
        return super().press(choose)

    def pick_file(self, choose, path):
        assert choose(self.nodes()).name == "Upload files"
        self.attaching = False
        if self.upload != "refused":
            self.files.append(path)
        return self.upload != "refused"

    def fill(self, text, box=studio.prompt_box):
        if box is studio.schema_box:
            self.draft = text
        else:
            super().fill(text)

    def filled(self, box=studio.prompt_box):
        return self.draft if box is studio.schema_box else super().filled()


SPEECH = "gemini-3.8-flash-tts"
WAV = b"RIFF" + (4).to_bytes(4, "little") + b"WAVE"


class SpeechWindow:
    """Plays the speech page. Its blocks go to the two speakers in turn, as on the real one."""

    def __init__(self, downloads, steps=("Stop", "Stop", "done"), wav=WAV, voices=("Fola", "Kore", "Puck"), model=SPEECH):
        self.downloads, self.steps, self.wav, self.known, self.model = downloads, list(steps), wav, voices, model
        self.parts, self.voices, self.panel, self.query, self.menu = [], ["Fola", "Rami"], None, "", None
        self.sent, self.saves, self.pressed = 0, 0, []

    def nodes(self):
        card = button(f"Speech {self.model} words", "model-selector-card")
        if self.panel is not None:
            current = self.voices[self.panel]
            return [root(), Node(EDIT, "Search voices"), button("关闭面板", "ms-button-icon"),
                    *(button(name + (" (Current)" if name == current else ""), "voice-card-content")
                      for name in self.known if self.query.lower() in name.lower())]
        if not self.parts:
            return [root(), button("Create new dialog", "action-card create-dialog-card"), card]
        shown = [root()]
        for i, part in enumerate(self.parts):
            shown += [button(f"Speaker {i % 2 + 1} - {self.voices[i % 2]}", "voice-chip"),
                      button("Style", "attribute-chip" + (" has-style" if part["style"] else "")),
                      Node(EDIT, "Speech block text")]
        step = "idle"
        if self.sent:
            step = self.steps.pop(0) if len(self.steps) > 1 else self.steps[0]
        shown += [button("Add speech block", "add-speech-block-button"), button("No API key selected", "paid-api-key-button"),
                  *([button("下载", "download-button", step == "done")] if self.sent and step != "ignored" else []),
                  button("Stop" if step == "Stop" else "Run Ctrl", "ctrl-enter-submits", any(p["text"] for p in self.parts)), card]
        if step not in ("idle", "Stop", "done"):
            shown.append(Node(TEXT, step))
        if self.menu is not None:
            shown += [Node(MENU_ITEM, name + " some words", cls="attribute-menu-item") for name in studio.STYLES.values()]
        return shown

    def press(self, choose):
        nodes = self.nodes()
        node = choose(nodes)
        if not node:
            return False
        self.pressed.append(node.name)
        if node.name in ("Create new dialog", "Add speech block"):
            self.parts.append(dict(text="", style=None))
        elif node.name.startswith("Speaker"):
            self.panel, self.query = int(node.name[8]) - 1, ""
        elif studio.has(node, "voice-card-content"):
            self.voices[self.panel] = node.name.split(" (")[0]
        elif node.name == "关闭面板":
            self.panel = None
        elif node.name == "Style":
            self.menu = [n is node for n in nodes if n.name == "Style"].index(True)
        elif node.type == MENU_ITEM:
            self.parts[self.menu]["style"], self.menu = node.name.split(" ")[0], None
        elif node.name.startswith("Run"):
            self.sent += 1
        elif node.name == "下载":
            self.saves += 1
            if self.wav:
                (self.downloads / f"Generated Audio {self.saves}.wav").write_bytes(self.wav)
        return True

    def _part(self, box):
        nodes = self.nodes()
        chosen = box(nodes)
        return self.parts[[n is chosen for n in nodes if n.type == EDIT].index(True)]

    def fill(self, text, box):
        if box is studio.voice_search:
            self.query = text
        else:
            self._part(box)["text"] = text

    def filled(self, box):
        return self._part(box)["text"]


class SpeechTests(WorkerCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.environ["GAM_HOME"])
        self.stage = self.home / "stage"
        self.stage.mkdir()
        self.enterContext(patch.object(studio.browser, "browser_profile", return_value=(Path("chrome.exe"), self.home / "data")))
        self.downloads = self.home / "downloads"

    def say(self, window, parts, voices):
        return self.ask(window, action="speech", model=SPEECH, blocks=parts, voices=voices, stagingDir=str(self.stage))

    def test_a_dialogue_becomes_blocks_and_one_file(self):
        window = SpeechWindow(self.downloads)
        parts = [dict(text="甲\r\n一", style="podcast"), dict(text="乙"), dict(text="甲二")]
        reply = self.say(window, parts, ["kore", None])
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(window.parts, [dict(text="甲\n一", style="Podcast"), dict(text="乙", style=None), dict(text="甲二", style=None)])
        self.assertEqual(reply["result"]["voices"], ["Kore", "Rami"])
        self.assertEqual((window.sent, window.saves, self.announced), (1, 1, 1))
        file = reply["result"]["file"]
        self.assertEqual((self.stage / file["name"]).read_bytes(), WAV)
        self.assertEqual(file["sizeBytes"], len(WAV))
        self.assertEqual(list(self.downloads.iterdir()), [])

    def test_files_of_the_owner_in_the_folder_are_left_alone(self):
        self.downloads.mkdir()
        (self.downloads / "own.wav").write_bytes(WAV + b"own")
        self.assertTrue(self.say(SpeechWindow(self.downloads), [dict(text="甲")], [None])["ok"])
        self.assertEqual([f.name for f in self.downloads.iterdir()], ["own.wav"])

    def test_a_failed_download_is_asked_for_again_but_never_generated_again(self):
        for wav in (None, WAV[:10]):
            window = SpeechWindow(self.downloads, wav=wav)
            error = self.say(window, [dict(text="甲")], [None])["error"]
            self.assertEqual((error["code"], error["remoteState"], window.sent, window.saves), ("DOWNLOAD_FAILED", "completed", 1, 2))
            self.assertEqual(list(self.downloads.iterdir()), [])

    def test_speech_errors_after_run_are_final(self):
        for step, code, state in [("You've reached your daily limit", "STUDIO_QUOTA_EXHAUSTED", "completed"),
                                  ("quiet", "STUDIO_EMPTY", "completed"), ("ignored", "STUDIO_UNCONFIRMED", "unknown"),
                                  ("Stop", "REPLY_TIMEOUT", "unknown")]:
            window = SpeechWindow(self.downloads, steps=[step])
            error = self.say(window, [dict(text="quota 说明")], [None])["error"]
            self.assertEqual((error["code"], error["remoteState"], window.sent), (code, state, 1))

    def test_a_limit_beside_a_player_is_not_sent_to_another_account(self):
        used_up = Node(TEXT, "You've reached your daily limit")
        for steps, player in [(["done"], True), (["Stop", "done"], True), (["quiet"], True), (["ignored"], None)]:
            window = SpeechWindow(self.downloads, steps=steps)
            nodes = window.nodes
            window.nodes = lambda: nodes() + ([used_up] if window.sent else [])
            error = self.say(window, [dict(text="甲")], [None])["error"]
            self.assertEqual((error["code"], error.get("partial"), window.sent), ("STUDIO_QUOTA_EXHAUSTED", player, 1), steps)

    def test_unknown_voices_and_models_send_nothing(self):
        for window, code in [(SpeechWindow(self.downloads), "UNSUPPORTED_SETTING"),
                             (SpeechWindow(self.downloads, model=MODEL), "MODEL_UNAVAILABLE")]:
            error = self.say(window, [dict(text="甲")], ["Nobody"])["error"]
            self.assertEqual((error["code"], error["remoteState"], window.sent), (code, "notStarted", 0))


@unittest.skipUnless(sys.platform == "win32", "the window is started through Windows")
class LaunchTests(unittest.TestCase):
    def test_the_browser_is_started_without_the_offer_to_restore_pages(self):
        window = studio.Window.__new__(studio.Window)
        window.exe, window.profile = Path("chrome.exe"), Path("profile")
        with patch("win32com.client.GetObject") as system:
            process = system.return_value.Get.return_value
            process.ExecMethod_.return_value.ReturnValue = 1  # stop once the command is made
            with self.assertRaises(Failure):
                window.launch("about:blank", None)
        command = process.Methods_.return_value.InParameters.SpawnInstance_.return_value.CommandLine
        self.assertIn(" --hide-crash-restore-bubble ", command)


class ProfileTests(unittest.TestCase):
    def test_only_the_download_settings_change(self):
        with tempfile.TemporaryDirectory() as home:
            profile, folder = Path(home), Path(home) / "downloads"
            file = profile / "Default" / "Preferences"
            with self.assertRaises(Failure):
                studio.save_downloads_to(profile, folder)
            file.parent.mkdir()
            file.write_text(json.dumps(dict(own="值", download=dict(extensions_to_open="x"))), encoding="utf-8")
            studio.save_downloads_to(profile, folder)
            self.assertEqual(json.loads(file.read_text(encoding="utf-8")),
                             dict(own="值", download=dict(extensions_to_open="x", default_directory=str(folder), prompt_for_download=False),
                                  download_bubble=dict(partial_view_enabled=False)))
            self.assertEqual([f.name for f in file.parent.iterdir()], ["Preferences"])


if __name__ == "__main__":
    unittest.main()
