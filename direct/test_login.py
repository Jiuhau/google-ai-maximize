"""Offline interactive sign-in. No real profile, browser, network or console input."""

import base64
import contextlib
import io
import json
import os
import sqlite3
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import aimode_read
import aimode_session
import dedicated_browser as browser
import flow_read
import flow_session
import flowmusic_api
import flowmusic_session
import login
from vault import Failure, Vault, busy, digest


class InputTests(unittest.TestCase):
    def test_only_sqlite_warning_is_hidden(self):
        result = unittest.mock.Mock(returncode=0, stdout="{}", stderr=(
            "(node:1) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n"
            "(Use `node --trace-warnings ...` to show where the warning was created)\n"
            "(node:1) ExperimentalWarning: another feature\n"
            "登记失败\n"))
        with patch.object(login.subprocess, "run", return_value=result), patch.object(login, "say") as say:
            login.complete(unittest.mock.Mock(account="fixture"), set())
        self.assertEqual(say.call_args_list, [
            unittest.mock.call("(node:1) ExperimentalWarning: another feature"),
            unittest.mock.call("登记失败")])

    def test_windows_nul_is_not_console_input(self):
        with open(os.devnull) as source, patch.object(sys, "stdin", source):
            self.assertFalse(login.console_input())


class GoogleAddressTests(unittest.IsolatedAsyncioTestCase):
    def test_localized_account_label_and_global_field(self):
        address = "user+work@example.invalid"
        for label in (f"Google ({address})", f"账号（{address}）已登录", f"{address} を管理",
                      f"Google アカウント：{address.upper()} / 切り替え"):
            self.assertEqual(login.pools.account_email({"labels": [label]}), address)
        self.assertEqual(login.pools.account_email({"current": address, "labels": []}), address)
        self.assertEqual(login.pools.account_email({"current": address, "labels": [address.upper()]}), address)
        other = "someone@example.invalid"
        for info in ({"current": address, "labels": [other]}, {"labels": [address + " / " + other]},
                     {"value": address}, {"textContent": address}, None):
            self.assertIsNone(login.pools.account_email(info))

    async def test_slow_avatar_or_absent_account_control(self):
        class Page:
            attempts = 0

            async def call(self, method, params, session):
                if method == "Network.getCookies":
                    return {"cookies": []}
                self.attempts += 1
                return {"result": {"value": {"labels": ["用户（late@example.invalid）"]} if self.attempts == 22 else None}}

        page = Page()
        with patch.object(browser, "session_cookies", return_value=("fixture",)), patch("asyncio.sleep", new=AsyncMock()):
            self.assertEqual((await login.pools.google_page(page, "session"))[1], "late@example.invalid")
            self.assertEqual(page.attempts, 22)
            self.assertIsNone((await login.pools.google_page(page, "session"))[1])
            self.assertEqual(page.attempts, 62)


class LoginTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        # Every pool's page is stood in for here, also on a system that cannot open them all.
        self.enterContext(patch.dict(os.environ, GAM_HOME=str(self.home), GAM_ALL_POOLS="1"))
        self.vault = Vault("sample")
        with self.vault.locked(create=True):
            self.original = self.vault.credentials("fixture-original", "")
            self.vault.save(self.original)
        self.alias = dict(id="sample", enabled=True, transport="gemini-webapi",
                          identity=self.original["identity"])
        self.config("accounts", accounts=[self.alias])
        for name in ["aimode", "flow", "flowmusic", "aistudio"]:
            self.config(name, accountIds=["sample"])
        self.console = io.StringIO()
        self.enterContext(patch.object(sys, "__stdout__", self.console))
        for stream in (sys.stdin, sys.stdout, sys.stderr):
            self.enterContext(patch.object(stream, "isatty", return_value=True))
        self.console_check = self.enterContext(patch.object(login, "console_input", return_value=True))
        self.enterContext(patch("builtins.input", side_effect=AssertionError("unexpected prompt")))
        self.enterContext(patch.object(browser, "executable", return_value=Path("chrome.exe")))
        self.completed = self.enterContext(patch.object(login, "complete"))
        self.closed = self.enterContext(patch.object(browser, "require_closed"))
        self.job = self.enterContext(patch.object(browser, "browser_job"))
        self.protect = self.enterContext(patch.object(browser, "protect_process"))
        self.open = self.enterContext(patch.object(browser, "launch"))
        self.wait = self.enterContext(patch("connect.wait_for_owner", side_effect=self.check_locks))
        self.collect = self.enterContext(patch.object(browser, "collect", side_effect=self.collect_page))
        self.enterContext(patch("sdk_bridge.authenticated", return_value=contextlib.nullcontext(object())))
        self.threads = self.enterContext(patch.object(aimode_read, "threads"))
        self.balance = self.enterContext(patch.object(flow_read, "balance"))
        self.credits = self.enterContext(patch.object(flowmusic_api, "credits"))
        self.address = "example@example.invalid"
        self.music = self.enterContext(patch.object(flowmusic_session, "_read", new=AsyncMock(
            return_value=({"access_token": self.token(self.address), "refresh_token": "fixture-refresh",
                           "expires_at": int(time.time()) + 3600}, "fixture-key"))))
        self.enterContext(patch("asyncio.sleep", new=AsyncMock()))
        self.sid = self.original["sid"]
        self.page = browser.GEMINI
        self.file = self.vault.path.with_suffix(".login.json")

    @staticmethod
    def token(address):
        body = base64.urlsafe_b64encode(json.dumps({"email": address}).encode()).decode()
        return "fixture-header." + body + ".fixture-signature"

    def config(self, name, **values):
        (self.home / (name + ".json")).write_text(json.dumps(values), encoding="utf-8")

    def check_locks(self, *args):
        other = Vault("sample")
        for operation in [other.locked(), flowmusic_session.renewing(other)]:
            with self.assertRaises(Failure) as error, operation:
                pass
            self.assertEqual(error.exception.error["code"], "ACCOUNT_BUSY")
        self.assertEqual(self.record()["stage"], "Google 登录")

    async def collect_page(self, vault, *, read, **kwargs):
        return await read(self, "tab")

    async def call(self, method, params, session):
        if method == "Network.getCookies":
            return {"cookies": [dict(name=name, value=self.sid, secure=True, path="/", domain=".google.com")
                                for name in ["SID", "__Secure-1PSID"]] if self.sid else []}
        if method == "Page.navigate":
            self.page = params["url"]
            return {}
        expr = params["expression"]
        if expr == login.pools.ACCOUNT_INFO:
            return {"result": {"value": {"labels": ["Google Account (" + self.address + ")"]}}}
        return {"result": {"value": self.page if expr == "location.href" else self.page.rstrip("/")}}

    def record(self):
        text = self.file.read_text(encoding="utf-8")
        for secret in [self.address, "fixture-", "private detail"]:
            self.assertNotIn(secret, text)
        row = json.loads(text)
        self.assertEqual(set(row), {"time", "account", "stage", "code", "reason"})
        return row

    def invoke(self, *args):
        with patch.object(sys, "argv", ["login.py", "--", *args]):
            return login.login()

    def test_skipped_authorization_keeps_ai_window_open(self):
        attempt = login.Attempt(self.vault)
        with patch.dict(os.environ, GAM_LOGIN_WINDOW="1"), patch.object(login, "__name__", "__main__"):
            with self.assertRaises(SystemExit) as result:
                attempt.finish(["gemini", "aistudio"], {"gemini"}, {}, {"aistudio"})
        self.assertEqual(result.exception.code, 2)
        self.assertEqual(self.record()["code"], "OK")
        self.assertTrue(self.console.getvalue().endswith(
            "部分登录完成。\n已登录：Gemini\n待处理：AI Studio\n"
            "请阅读 AI Studio 条款，同意后输入 yes。\n请重新运行 gmax login。\n"))

    def test_all_enabled_pools_share_one_browser(self):
        exe, folder = browser.browser_profile(self.vault, create=True)
        (folder / "Default").mkdir(parents=True)
        (folder / "Default" / "Preferences").write_text(json.dumps(
            {"account_info": [{"email": self.address}]}))
        self.assertTrue(self.invoke(), self.console.getvalue())
        self.assertIn(self.address, self.console.getvalue())
        self.completed.assert_called_once_with(unittest.mock.ANY, set(login.pools.LABELS))
        self.open.assert_not_called()
        self.assertNotIn("你要做的", self.console.getvalue())
        self.assertTrue(self.console.getvalue().endswith("登录完成。无需再操作。\n"))
        self.collect.assert_awaited_once()
        for check in [self.threads, self.balance, self.credits]:
            check.assert_called_once()
        self.assertTrue(aimode_session.load(self.vault, self.sid))
        self.assertTrue(flow_session.load(self.vault, self.sid))
        self.assertTrue(flowmusic_session.load("sample", self.sid))
        self.assertEqual(self.record()["code"], "OK")
        self.assertEqual(self.vault.load()["googleEmailHash"], digest(self.address))

    def test_first_login_defaults_and_optional_terms(self):
        self.config("accounts", accounts=[])
        self.config("aistudio", accountIds=[])
        self.wait.side_effect = None
        with patch.object(login, "optional_studio", return_value=False) as terms:
            self.assertTrue(self.invoke())
        terms.assert_called_once()
        self.assertEqual(self.completed.call_args.args[0].account, "personal")
        self.assertEqual(self.completed.call_args.args[1], {"gemini", "flow", "flowmusic", "aimode"})
        self.assertIn(self.address, self.console.getvalue())
        self.open.assert_called_once()

        self.assertIn("用你想接入的、有 Google AI Pro 或 Ultra 订阅的 Google 账号", self.console.getvalue())
        self.assertIn("这个窗口别关，" + browser.closing_note("Chrome"), self.console.getvalue())
        self.assertIn("正在核对登录和额度，请先别关这个窗口。", self.console.getvalue())
        self.assertTrue(self.console.getvalue().endswith(
            "部分登录完成。\n已登录：Gemini、AI Mode、Flow、Flow Music、Notebook\n"
            "待处理：AI Studio\n请阅读 AI Studio 条款，同意后输入 yes。\n请重新运行 gmax login。\n"))
        self.assertEqual(self.open.call_args.args[-2:], (browser.GEMINI, flowmusic_session.PAGE))

    def test_only_music_needs_consent(self):
        _, folder = browser.browser_profile(self.vault, create=True)
        folder.mkdir()
        self.music.side_effect = [(None, None), self.music.return_value]
        self.wait.side_effect = None
        self.assertTrue(self.invoke(), self.console.getvalue())
        self.assertEqual(self.open.call_count, 1)
        self.assertEqual(self.open.call_args.args[-1], flowmusic_session.PAGE)
        self.assertNotIn(browser.GEMINI, self.open.call_args.args)
        self.assertNotIn("在 Gemini 登录", self.console.getvalue())
        self.assertIn("Google 已登录，只差 Flow Music", self.console.getvalue())
        self.assertEqual(self.collect.await_count, 2)
        self.balance.assert_called_once()
        self.credits.assert_called_once()

    def test_music_account_mismatch_offers_only_music_and_never_overwrites(self):
        _, folder = browser.browser_profile(self.vault, create=True)
        folder.mkdir()
        self.wait.side_effect = None
        self.music.return_value[0]["access_token"] = self.token("other@example.invalid")
        self.assertFalse(self.invoke())
        self.assertEqual(self.open.call_args.args[-1], flowmusic_session.PAGE)
        self.assertNotIn(browser.GEMINI, self.open.call_args.args)
        self.assertIn("退出当前账号", self.console.getvalue())
        self.assertIn("两个账号不一致", self.console.getvalue())
        self.assertFalse(flowmusic_session.store_path("sample").exists())

    def test_music_retry_without_google_email_retains_verified_pools(self):
        _, folder = browser.browser_profile(self.vault, create=True)
        folder.mkdir()
        self.wait.side_effect = lambda *_: setattr(self, "address", "unreadable")
        self.music.return_value = (None, None)
        self.assertFalse(self.invoke())
        self.assertEqual(self.record()["code"], "GOOGLE_EMAIL_UNAVAILABLE")
        self.assertEqual(self.open.call_count, 1)
        self.assertIn("✓ Gemini", self.console.getvalue())
        self.assertIn("暂时读不到 Google 邮箱", self.console.getvalue())
        self.assertNotIn("两个账号不一致", self.console.getvalue())

    def test_unreadable_email_cannot_rebind_rotated_session(self):
        _, folder = browser.browser_profile(self.vault, create=True)
        folder.mkdir()
        with self.vault.locked():
            self.vault.save(dict(self.original, googleEmailHash=digest(self.address)))
        before = self.vault.path.read_bytes()
        self.sid = "fixture-new"
        self.address = "invalid"
        self.assertFalse(self.invoke())
        self.assertEqual(self.record()["code"], "GOOGLE_EMAIL_UNAVAILABLE")
        self.assertEqual(self.vault.path.read_bytes(), before)
        self.open.assert_not_called()

    def test_silent_mismatch_never_saves_or_prompts_for_credentials(self):
        _, folder = browser.browser_profile(self.vault, create=True)
        folder.mkdir()
        with self.vault.locked():
            self.vault.save(dict(self.original, googleEmailHash=digest("another@example.invalid")))
        before = self.vault.path.read_bytes()
        self.assertFalse(self.invoke())
        self.assertEqual(self.record()["code"], "BINDING_CHANGED")
        self.assertEqual(before, self.vault.path.read_bytes())
        self.open.assert_not_called()
        self.completed.assert_not_called()

    def test_expired_google_opens_once_then_verifies(self):
        _, folder = browser.browser_profile(self.vault, create=True)
        folder.mkdir()
        count = 0
        async def check(*args, **kwargs):
            nonlocal count
            count += 1
            if count == 1:
                raise Failure("LOGIN_REQUIRED", "")
            return await self.collect_page(*args, **kwargs)
        self.collect.side_effect = check
        self.assertTrue(self.invoke())
        self.assertEqual(count, 2)
        self.open.assert_called_once()
        self.assertIn("在 Gemini 登录", self.console.getvalue())

    def test_non_console_tty_cannot_launch(self):
        self.console_check.return_value = False
        with self.assertRaises(Failure) as exc:
            self.invoke()
        self.assertEqual(exc.exception.error["code"], "TTY_REQUIRED")
        self.open.assert_not_called()

    def test_interrupted_login_leaves_other_pools_unchecked(self):
        self.wait.side_effect = KeyboardInterrupt()
        self.assertFalse(self.invoke())
        self.assertIn("✗ Flow Music  未完成", self.console.getvalue())
        self.assertTrue(self.console.getvalue().endswith(
            "登录未完成。\n" + login.REASONS["INTERRUPTED"] + "\n请重新运行 gmax login。\n"))
        self.job.return_value.Close.assert_called_once()
        self.assertNotIn("请先完成 Google 登录", self.console.getvalue())

    def test_history_is_bounded_and_keeps_unrelated_files(self):
        history = self.home / "direct" / "login-history"
        history.mkdir()
        (history / "unrelated.json").touch()
        with patch.object(login, "HISTORY_LIMIT", 2):
            for n in range(4):
                attempt = login.Attempt(self.vault)
                attempt.started = 1000000000000000000 + n
                attempt.record("OK", "完成", final=True)
        self.assertEqual(sorted(p.name for p in history.iterdir()),
                         ["1000000000000000002.json", "1000000000000000003.json", "unrelated.json"])

    def test_other_or_missing_music_email_is_refused_in_both_paths(self):
        self.assertTrue(self.invoke())
        path = flowmusic_session.store_path("sample")
        before = path.read_bytes()
        for other in ("another@example.invalid", None):
            self.music.return_value[0]["access_token"] = self.token(other)
            self.assertFalse(self.invoke())
            self.assertEqual(self.record()["code"], "BINDING_CHANGED" if other else "MUSIC_EMAIL_UNAVAILABLE")
            self.assertIn("两个账号不一致" if other else "音乐服务没有提供邮箱", self.record()["reason"])
            with patch.object(browser, "collect", new=AsyncMock(return_value=self.music.return_value)):
                with self.assertRaises(Failure) as exc:
                    flowmusic_session.from_browser(self.vault)
            self.assertEqual(exc.exception.error["code"], "BINDING_CHANGED")
            self.assertEqual(path.read_bytes(), before)
        self.credits.assert_called_once()

    def test_no_google_email_cannot_adopt_music_session(self):
        with patch.object(browser, "collect") as collect, self.assertRaises(Failure) as exc:
            flowmusic_session.from_browser(self.vault)
        self.assertEqual(exc.exception.error["code"], "LOGIN_REQUIRED")
        collect.assert_not_called()
        _, folder = browser.browser_profile(self.vault, create=True)
        folder.mkdir()
        self.address = "invalid"
        self.assertFalse(self.invoke())
        self.open.assert_not_called()
        self.music.assert_not_called()
        self.assertNotIn("在 Gemini 登录", self.console.getvalue())
        self.assertIn("✓ Gemini", self.console.getvalue())
        self.assertIn("暂时读不到 Google 邮箱", self.console.getvalue())
        self.assertEqual(self.record()["code"], "GOOGLE_EMAIL_UNAVAILABLE")
        self.assertNotIn("googleEmailHash", self.vault.load())
        self.assertFalse(flowmusic_session.store_path("sample").exists())

    def test_matching_google_binding_accepts_browser_recovery(self):
        with self.vault.locked():
            self.vault.save(dict(self.original, googleEmailHash=digest(self.address)))
        self.music.return_value[0]["access_token"] = self.token(self.address.upper())
        with patch.object(browser, "collect", new=AsyncMock(return_value=self.music.return_value)):
            saved = flowmusic_session.from_browser(self.vault)
        self.assertEqual(flowmusic_session.load("sample", self.sid), saved)

    def test_no_google_login(self):
        self.sid = None
        self.assertFalse(self.invoke())
        self.assertEqual(self.record()["code"], "LOGIN_REQUIRED")
        self.assertEqual(self.vault.load(), self.original)
        self.music.assert_not_called()

    def test_busy_then_ready(self):
        self.closed.side_effect = [busy(), None, None]
        with patch("time.sleep") as wait:
            self.assertTrue(self.invoke())
        wait.assert_called_once()
        self.open.assert_called_once()

    def test_lock_stays_busy(self):
        with self.vault.locked(), patch("time.monotonic", side_effect=[0, 1, 30]), patch("time.sleep"):
            self.assertFalse(self.invoke())
        self.assertEqual(self.record()["code"], "ACCOUNT_BUSY")
        self.open.assert_not_called()

    def test_browser_token_expired_but_service_still_has_a_verified_session(self):
        _, folder = browser.browser_profile(self.vault, create=True)
        folder.mkdir()
        flowmusic_session.save("sample", self.sid, self.music.return_value[0])
        self.music.return_value = (None, None)
        self.assertTrue(self.invoke())
        self.open.assert_not_called()
        self.credits.assert_called_once()

    def test_missing_music_does_not_undo_google(self):
        self.music.return_value = (None, None)
        self.assertFalse(self.invoke())
        self.assertEqual(self.record()["stage"], "Flow Music 校验")
        self.assertIn("用 Google 登录", self.record()["reason"])
        self.assertIsNone(flowmusic_session.load("sample", self.sid))
        self.assertTrue(self.vault.load()["dedicatedBrowser"])

    def test_failure_does_not_record_exception_or_replace_vault(self):
        with patch("sdk_bridge.authenticated", side_effect=RuntimeError("private detail")):
            self.assertFalse(self.invoke())
        self.assertEqual(self.vault.load(), self.original)
        self.assertEqual(self.record()["code"], "CHECK_FAILED")
        self.assertNotIn("private detail", self.console.getvalue())

    def test_save_failure_names_the_step_and_preserves_previous_session(self):
        with patch.object(Vault, "save", side_effect=PermissionError("private detail")):
            self.assertFalse(self.invoke())
        self.assertEqual(self.record()["code"], "SAVE_FAILED")
        self.assertEqual(self.vault.load(), self.original)

    def test_failure_in_one_pool_does_not_block_the_next(self):
        self.threads.side_effect = Failure("READ_FAILED", "private detail")
        self.assertFalse(self.invoke())
        self.assertEqual(self.record()["stage"], "AI Mode 校验")
        self.assertIsNone(aimode_session.load(self.vault, self.sid))
        self.assertTrue(flow_session.load(self.vault, self.sid))
        self.credits.assert_called_once()

    def test_wrong_identity_refused_and_verified_rotation_preserves_binding(self):
        self.sid = "fixture-other"
        self.assertFalse(self.invoke())
        self.assertEqual(self.record()["code"], "BINDING_CHANGED")
        self.assertEqual(self.vault.load(), self.original)
        with self.vault.locked():
            self.vault.save(dict(self.original, googleEmailHash=digest(self.address)))
        self.assertTrue(self.invoke())
        self.assertEqual(self.vault.load()["identity"], self.original["identity"])
        self.assertEqual(self.vault.load()["sid"], self.sid)

    def test_multiple_aliases_require_selection_and_disabled_pools_are_skipped(self):
        self.config("accounts", accounts=[self.alias, dict(self.alias, id="other")])
        self.assertFalse(self.invoke())
        self.assertIn("sample、other", self.console.getvalue())
        self.open.assert_not_called()
        self.config("aimode", accountIds=["other"])
        with contextlib.closing(sqlite3.connect(self.home / "tasks.sqlite")) as db:
            db.executescript("CREATE TABLE preferences(kind,id,enabled);"
                             "INSERT INTO preferences VALUES('pool','flowmusic',0);")
        self.assertTrue(self.invoke("sample"))
        self.threads.assert_not_called()
        self.music.assert_not_called()
        self.assertNotIn("Flow Music", self.console.getvalue())

    def test_disabled_gemini_skips_sdk_and_prior_attempts_remain_safe(self):
        self.config("accounts", accounts=[dict(self.alias, enabled=False)])
        with patch("sdk_bridge.authenticated", side_effect=AssertionError("disabled")):
            self.assertTrue(self.invoke())
            self.assertTrue(self.invoke())
        logs = list((self.home / "direct" / "login-history").glob("*.json"))
        self.assertEqual(len(logs), 2)
        for log in logs:
            self.assertEqual(json.loads(log.read_text())["code"], "OK")
        self.credits.assert_not_called()

    def test_legacy_rotation_needs_matching_private_history(self):
        with self.vault.locked():
            self.vault.save(dict(self.original, chats={"fixture-chat": []}))
        self.sid = "fixture-rotated"
        with patch("reconcile.recent", new=AsyncMock(return_value=([("fixture-chat", 1)], True))):
            self.assertTrue(self.invoke())
        self.assertEqual(self.vault.load()["chats"], {"fixture-chat": []})
        self.assertEqual(self.vault.load()["sid"], self.sid)

    def test_legacy_matching_checks_every_private_section_but_never_request_ids(self):
        import asyncio
        self.sid = "fixture-rotated"
        with patch("reconcile.recent", new=AsyncMock(return_value=([("fixture-chat", 1)], True))):
            for section in ("media", "opened", "research", "analyses", "agents", "requests"):
                state = dict(self.original, **{section: {"fixture-chat": []}})
                with self.vault.locked():
                    self.vault.save(state)
                self.assertEqual(self.invoke(), section != "requests")
                if section != "requests":
                    self.assertEqual(self.vault.load()["googleEmailHash"], digest(self.address))
                else:
                    self.assertEqual(self.vault.load(), state)
            # A known conflicting hash always takes precedence over any history.
            self.assertFalse(asyncio.run(login.pools.same_account(None, {
                "googleEmailHash": digest("other@example.invalid"), "media": {"fixture-chat": []}},
                self.address)))

    def test_redirected_output_is_rejected_before_any_private_display(self):
        with patch.object(sys.stdout, "isatty", return_value=False), self.assertRaises(Failure):
            self.invoke()
        self.open.assert_not_called()
        self.assertEqual(self.console.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
