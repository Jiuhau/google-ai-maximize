"""Offline login -> Node status and legacy Notebook -> SDK transport."""
import json
import subprocess
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

import test_login
import test_notebook_core as core
import notebook_session as session
from vault import Failure, Vault


class LoginSummary(unittest.TestCase):
    def test_notebook_never_uses_a_separate_login(self):
        fake = test_login.LoginTests()
        self.addCleanup(fake.doCleanups)
        fake.setUp()
        for pool in test_login.login.pools.LABELS:
            (fake.home / (pool + ".off")).touch()
        self.assertTrue(fake.invoke())
        fake.completed.assert_not_called()
        fake.threads.assert_not_called()
        fake.balance.assert_not_called()
        fake.music.assert_not_called()
        self.assertIn("Notebook  已登录，首次使用时再检查", fake.console.getvalue())
        self.assertNotIn("已实核", fake.console.getvalue())

    def test_browser_receipt_read_in_new_process(self):
        fake = test_login.LoginTests()
        self.addCleanup(fake.doCleanups)
        fake.setUp()
        fake.completed.return_value = {
            name: {"tools": ["fixture"]} for name in test_login.login.pools.LABELS
        }
        fake.threads.side_effect = Failure("READ_FAILED", "private detail")
        fake.music.return_value = (None, None)
        fake.config("accounts", accounts=[dict(fake.alias, automatic={
            "binding": "a" * 64, "pendingPools": ["aistudio"], "excluded": []})])
        fake.config("aistudio", accountIds=[])
        with patch.object(test_login.login, "optional_studio", return_value=False):
            self.assertFalse(fake.invoke())
        result = subprocess.run(["node", "--input-type=module", "-e",
            "import {loginStatus} from './src/login-status.js';"
            "console.log(JSON.stringify(loginStatus({home:process.env.GAM_HOME})));"],
            cwd=Path(__file__).resolve().parents[1], capture_output=True, encoding="utf-8", check=True)
        for secret in (fake.address, fake.original["identity"], fake.sid, "private detail"):
            self.assertNotIn(secret, result.stdout)
        account, = json.loads(result.stdout)["accounts"]
        self.assertTrue(account["checkedAt"])
        self.assertEqual({row["pool"]: row["state"] for row in account["pools"]}, {
            "gemini": "verified", "aimode": "unknown", "flow": "verified", "flowmusic": "authorizationRequired",
            "aistudio": "authorizationRequired", "notebook": "configured"})


class LegacyNotebook(unittest.IsolatedAsyncioTestCase):
    async def test_account_pages_and_transport(self):
        core.Core.setUp(self)
        self.credentials.side_effect = session.credentials
        vault = Vault("test-account")
        with vault.locked(create=True):
            state = vault.credentials(core.STATE["sid"], "fake-ts")
            vault.save(state)
        previous = vault.path.read_bytes()

        async def collect(vault, url, callback):
            return await callback(AsyncMock(), "session")

        google = self.enterContext(patch.object(session.login_pools, "google_page", new=AsyncMock()))
        self.enterContext(patch.object(session.browser, "collect", side_effect=collect))
        self.enterContext(patch.object(session, "read_page", return_value=core.snapshot()))
        for sid, address, code in [(state["sid"], None, "GOOGLE_EMAIL_UNAVAILABLE"),
                                   ("different", None, "BINDING_CHANGED"),
                                   (state["sid"], "other@example.invalid", "BINDING_CHANGED")]:
            google.return_value = ((sid,), address)
            result = await core.Core.invoke(self, "notebookCreate", title="test", expectedIdentity=state["identity"])
            self.assertEqual(result["error"]["code"], code, result)
            self.assertEqual(result["error"]["remoteState"], "notStarted")
            self.assertFalse(self.calls)
            self.assertFalse(vault.path.with_suffix(".notebook.dpapi").exists())
            self.assertEqual(vault.path.read_bytes(), previous)
        google.return_value = ((state["sid"],), core.ADDRESS)
        result = await core.Core.invoke(self, "quota", expectedIdentity=state["identity"])
        self.assertTrue(result["ok"], result)
        self.assertTrue(self.calls)
        self.assertEqual(google.await_count, 4)

    async def test_ambiguous_notebook_page(self):
        page = {"url": session.ORIGIN, "csrf": "fixture", "session": "fixture",
                "account": {"current": core.ADDRESS, "labels": ["other@example.invalid"]}}
        cdp = AsyncMock()
        cdp.call.return_value = {"result": {"value": page}}
        with patch("asyncio.sleep", new=AsyncMock()), self.assertRaises(Failure) as error:
            await session.read_page(cdp, "session")
        self.assertEqual(error.exception.error["code"], "GOOGLE_EMAIL_UNAVAILABLE")
        self.assertTrue(all(call.args[0] == "Runtime.evaluate" for call in cdp.call.await_args_list))
