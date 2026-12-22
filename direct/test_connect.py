"""The guided Google Tasks connection, with the browser replaced."""

import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import connect
from vault import Failure, Vault


class ConnectTests(unittest.TestCase):
    def setUp(self):
        self.tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, GAM_HOME=self.tmp))
        self.vault = Vault("alpha")
        self.vault.path.parent.mkdir(parents=True)
        self.vault.path.write_bytes(b"sealed")
        (self.vault.profile / "data").mkdir(parents=True)
        self.profile = (Path("chrome.exe"), self.vault.profile / "data")
        self.enterContext(patch.object(connect, "browser_profile", return_value=self.profile))
        self.enterContext(patch.object(connect, "POLL", 0))
        self.enterContext(patch.object(connect, "say"))
        self.launch = self.enterContext(patch.object(connect, "launch"))
        self.visits = []

        async def visit(vault, url, read):
            self.visits.append(url)
            return "connected"

        self.enterContext(patch.object(connect, "collect", visit))

    def processes(self, *states):
        return self.enterContext(patch.object(connect, "owned_processes", side_effect=list(states)))

    def test_opens_the_guide_and_the_page_then_verifies_after_the_window_closes(self):
        # Free before launch, then open twice, then closed by the owner.
        self.processes([], [], ["chrome"], ["chrome"], [])
        self.assertEqual(connect.connect("alpha"), "connected")
        _, _, mode, guide, page = self.launch.call_args.args
        self.assertEqual((mode, page), ("--disable-background-mode", connect.TASKS_PAGE))
        self.assertFalse(any("debugging" in str(arg) for arg in self.launch.call_args.args))
        self.assertEqual(guide, (self.vault.profile / "connect-tasks.html").as_uri())
        text = (self.vault.profile / "connect-tasks.html").read_text(encoding="utf-8")
        for words in ("整套 Google Workspace", "邮件、云端硬盘、日历", "人工审核", "训练生成式 AI 模型",
                      "由你自己决定", "不关联只影响这个账号建提醒", connect.TASKS_PAGE):
            self.assertIn(words, text)
        self.assertEqual(self.visits, [connect.TASKS_PAGE])

    def test_a_profile_already_in_use_is_explained_and_nothing_is_launched(self):
        self.processes(["chrome"])
        with self.assertRaises(Failure) as error:
            connect.connect("alpha")
        self.assertEqual(error.exception.error["code"], "ACCOUNT_BUSY")
        self.assertIn("专用浏览器已经开着", error.exception.error["message"])
        self.launch.assert_not_called()

    def test_an_account_the_service_is_using_is_explained(self):
        self.processes([])
        with self.vault.locked(), self.assertRaises(Failure) as error:
            connect.connect("alpha")
        self.assertIn("服务正在使用这个账号", error.exception.error["message"])
        self.launch.assert_not_called()

    def test_check_only_reads_without_opening_a_window(self):
        self.processes([])
        self.assertEqual(connect.connect("alpha", check_only=True), "connected")
        self.launch.assert_not_called()

    def test_page_labels_decide_the_state(self):
        page = connect.TASKS_PAGE
        for labels, state in (
            (["主菜单", "关联“Google Tasks”"], "not-connected"),
            (["Connect “Google Tasks”"], "not-connected"),
            (["取消关联“Google Tasks”"], "connected"),
            # Read from the live page after connecting; the button itself shows 「禁止」.
            (["返回“Google Workspace”", "断开与“Google Tasks”的连接"], "connected"),
            (["Disconnect"], "connected"),
            (["主菜单", "关联应用"], None),
        ):
            self.assertEqual(connect.classify(page, labels), state, labels)
        self.assertEqual(connect.classify("https://accounts.google.com/signin", []), "signed-out")
        self.assertIsNone(connect.classify("https://gemini.google.com/app", ["取消关联"]))


if __name__ == "__main__":
    unittest.main()
