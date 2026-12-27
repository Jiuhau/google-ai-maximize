"""Offline checks of the guided opening of AI Studio, on a scripted window."""

import json
import sys
import tempfile
import unittest
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import aistudio as studio
import aistudio_setup as setup
from aistudio import LINK, TEXT, Node
from test_aistudio import ASKED, LAID_OUT, WELCOME, ToolWindow, WorkerCase, button, page, reply, root
from vault import Failure

FIRST = "https://aistudio.google.com/onboarding"
ADULT, MAIL = "我确认自己已年满 18 周岁", "选择接收优惠信息"


class Account(ToolWindow):
    """Plays AI Studio for one account through any number of windows."""

    late, shown, now = 0, 0, staticmethod(lambda: studio.time.monotonic())

    def __init__(self, terms=True, media=True, word="Maple", stuck=False, dialog="copyright-acknowledgement-dialog"):
        done = reply(LAID_OUT, Node(TEXT, word))
        super().__init__([page(ASKED, done)])
        self.terms, self.media, self.stuck, self.dialog = terms, media, stuck, dialog
        self.screen, self.boxes, self.asking, self.windows, self.change = "start", {ADULT: False, MAIL: False}, False, 0, ""

    def visit(self):
        self.windows += 1
        self.screen, self.asking, self.files, self.text = "start", False, [], ""
        self.shown = self.now()
        self.boxes = {ADULT: False, MAIL: False}

    def nodes(self):
        if self.terms and self.now() - self.shown < self.late:
            return page()
        if self.terms:
            top = root(value=FIRST)
            if self.screen == "start":
                return [top, button("开始选择", "get-started-button ms-button-primary")]
            if self.screen == "plans":
                return [top, button("跳过", "skip-button ms-button-borderless"), button("继续", "continue-button", False)]
            return [top, button("OK, got it", "cookies"), Node(TEXT, "开始构建之前", cls="consent-headline"),
                    Node(TEXT, "我们将为您设置一个免费的 Gemini API 密钥。" + self.change),
                    Node(setup.CHECKBOX, ADULT), Node(TEXT, "*"), Node(TEXT, f" {ADULT}。"),
                    Node(setup.CHECKBOX, MAIL), Node(TEXT, "我希望收到相关邮件。"),
                    Node(TEXT, "点击“继续”即表示您同意"),
                    Node(LINK, "《条款》", value="https://a.example/terms?hl=en#use"), Node(TEXT, "。"),
                    button("返回", "consent-back-button"), button("继续", "continue-button", self.boxes[ADULT])]
        if self.asking:
            return [root(), Node(26, "Start creating", id=self.dialog), Node(TEXT, "Start creating", cls="mat-mdc-dialog-title"),
                    Node(TEXT, "Have the rights. See"), Node(LINK, "Policy"), Node(TEXT, "."), Node(TEXT, "\n"),
                    Node(TEXT, "Uploads may be used."),
                    button("取消", "ms-button-borderless"), button("Agree", "ms-button-primary")]
        return super().nodes()

    def press(self, choose):
        node = choose(self.nodes())
        if not node or not node.enabled:
            return False
        if not self.terms and not self.asking:
            return super().press(choose)
        self.pressed.append(node.name)
        if node.name == "开始选择":
            self.screen = "plans"
        elif node.name == "跳过":
            self.screen = "terms"
        elif node.name in self.boxes:
            self.boxes[node.name] = not self.boxes[node.name]
        elif node.name == "继续":
            self.agreed, self.screen = dict(self.boxes), "start"
            self.terms = self.stuck
        elif node.name == "Agree":
            self.asking = self.media = False
        return True

    def ticked(self, choose):
        return self.boxes[choose(self.nodes()).name]

    def pick_file(self, choose, path):
        self.content = Path(path).read_text(encoding="utf-8")
        super().pick_file(choose, path)
        self.asking = self.media
        return True


class SetupTests(WorkerCase):
    def run_setup(self, account, *answers, terms_only=False):
        """Returns what setup returned or the code of its failure; `self.asked` holds the questions."""
        self.asked, self.said, answers = [], [], list(answers)

        @contextmanager
        def opened(exe, profile, url, downloads=None):
            self.opened += 1
            account.visit()
            if self.opened > self.welcomes:
                yield account
            else:
                stray = ToolWindow()
                stray.nodes = lambda: WELCOME
                yield stray

        def ask(title, words, remark):
            self.asked.append((title, words, remark))
            self.pressed_before = list(account.pressed)
            answer = answers.pop(0)
            return answer(account) if callable(answer) else answer
        with patch.object(studio, "opened", opened), patch.object(studio.browser, "require_closed"):
            try:
                return setup.setup("personal", ask, self.said.append, terms_only=terms_only)
            except Failure as error:
                self.message = error.error["message"]
                return error.error["code"]

    def test_login_only_shows_terms_and_never_generates_or_uploads(self):
        with patch.object(setup, "allow_uploads", side_effect=AssertionError), patch.object(
                setup, "verify", side_effect=AssertionError):
            self.assertEqual(self.run_setup(Account(), True, terms_only=True), (None, False))
        self.assertEqual(len(self.asked), 1)

    def test_a_new_account_is_asked_twice_and_then_works(self):
        account = Account()
        self.assertEqual(self.run_setup(account, True, True)[1], True)
        (first, words, remark), (second, notice, drive) = self.asked
        self.assertEqual((first, second), ("AI Studio 欢迎页条款", "AI Studio 上传声明"))
        self.assertEqual(words.split("\n"), ["开始构建之前", "我们将为您设置一个免费的 Gemini API 密钥。",
                                             f"[必须确认，会替你勾上] {ADULT}。", "[可选，不会勾] 我希望收到相关邮件。",
                                             "点击“继续”即表示您同意《条款》（https://a.example/terms#use）。"])
        self.assertIn("API 密钥", remark)
        self.assertEqual(notice, "Start creating\nHave the rights. SeePolicy.\nUploads may be used.")
        self.assertIn("Google Drive", drive)
        self.assertEqual(account.agreed, {ADULT: True, MAIL: False})
        self.assertNotIn(MAIL, account.pressed)
        self.assertEqual((account.sent, self.opened), (1, 2))
        self.assertIn(setup.WORD, account.content)

    def test_an_open_account_is_only_verified(self):
        account = Account(terms=False, media=False)
        self.welcomes = 1
        self.assertEqual(self.run_setup(account)[1], True)
        self.assertEqual((self.asked, account.sent), ([], 1))
        self.assertTrue(any("已开通" in line for line in self.said))

    def test_nothing_is_agreed_to_without_the_owner(self):
        account = Account()
        self.assertEqual(self.run_setup(account, False), "CONSENT_REQUIRED")
        self.assertEqual((account.pressed, account.sent), (["开始选择", "跳过"], 0))

    def test_the_media_notice_may_be_declined(self):
        account = Account(terms=False)
        self.assertEqual(self.run_setup(account, False)[1], False)
        self.assertNotIn("Agree", account.pressed)
        self.assertEqual((account.sent, self.opened, account.files), (1, 2, []))

    def test_words_that_change_while_being_read_are_not_agreed_to(self):
        def yes_but_changed(account):
            account.change = "以及更多。"
            return True
        account = Account()
        self.assertEqual(self.run_setup(account, yes_but_changed), "PAGE_CHANGED")
        self.assertTrue(account.terms)
        self.assertEqual(account.boxes, {ADULT: False, MAIL: False})

    def test_an_unknown_dialog_is_left_alone(self):
        account = Account(terms=False, dialog="other")
        self.assertEqual(self.run_setup(account), "CONSENT_REQUIRED")
        self.assertEqual((self.asked, account.sent, account.media), ([], 0, True))

    def test_terms_that_come_back_are_not_agreed_to_again(self):
        account = Account(stuck=True)
        self.assertEqual(self.run_setup(account, True), "CONSENT_REQUIRED")
        self.assertEqual(account.pressed.count("继续"), 1)

    def test_a_reply_without_the_file_does_not_pass(self):
        self.assertEqual(self.run_setup(Account(terms=False, media=False, word="OK")), "UPLOAD_FAILED")

    def test_requests_through_the_service_agree_to_nothing(self):
        for late in (0, .8):
            account, self.opened = Account(), 0
            account.late, account.shown = late, self.clock
            self.assertEqual(self.ask(account)["error"]["code"], "CONSENT_REQUIRED")
            self.assertEqual((account.pressed, self.opened), ([], 1))

    def test_the_chat_page_shown_before_the_terms_is_not_taken_for_an_open_account(self):
        for late in (.8, 2.5):
            account = Account()
            account.late = late
            self.assertEqual(self.run_setup(account, False), "CONSENT_REQUIRED")
            self.assertEqual((len(self.asked), account.sent, account.files), (1, 0, []))


class ProfileTests(unittest.TestCase):
    def test_only_the_crash_mark_is_cleared(self):
        with tempfile.TemporaryDirectory() as folder:
            setup.forget_crash(Path(folder))
            file = Path(folder) / "Default" / "Preferences"
            file.parent.mkdir()
            file.write_text(json.dumps(dict(own="值", profile=dict(name="a", exit_type="Crashed"))), encoding="utf-8")
            setup.forget_crash(Path(folder))
            self.assertEqual(json.loads(file.read_text(encoding="utf-8")), dict(own="值", profile=dict(name="a", exit_type="Normal")))
            self.assertEqual([f.name for f in file.parent.iterdir()], ["Preferences"])


class TerminalTests(unittest.TestCase):
    def test_only_the_whole_word_counts_and_only_in_a_terminal(self):
        with patch("builtins.print"):
            for typed, wanted in [("YES", True), ("yes", True), ("  YeS\t", True), ("y es", False), ("", False), ("Y", False)]:
                with patch("builtins.input", return_value=typed):
                    self.assertEqual(setup.ask_owner("a", "b", ""), wanted)
        with patch.object(sys, "argv", ["x", "--account", "a"]), patch.object(sys.stdin, "isatty", return_value=False, create=True):
            with patch.object(setup, "setup") as run, self.assertRaises(SystemExit) as end:
                setup.main()
        self.assertIn("TTY_REQUIRED", str(end.exception))
        run.assert_not_called()


if __name__ == "__main__":
    unittest.main()
