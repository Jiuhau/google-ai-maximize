"""Offline checks for registration, dedicated directory boundaries and CDP filtering."""

import asyncio
import http.server
import os
import shutil
import sys
import tempfile
import threading
import unittest
import uuid
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import dedicated_browser as browser
from vault import Failure, Vault


class BrowserTests(unittest.TestCase):
    def setUp(self):
        self.tmp = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, GAM_HOME=self.tmp))
        self.vault = Vault("personal")
        self.exe = Path("chrome.exe")
        self.enterContext(patch.object(browser, "executable", return_value=self.exe))

    def test_only_interactive_enrollment_creates_profile_marker(self):
        with self.assertRaises(Failure) as error:
            browser.browser_profile(self.vault)
        self.assertEqual(error.exception.error["code"], "LOGIN_REQUIRED")
        self.assertFalse(self.vault.profile.exists())
        exe, profile = browser.browser_profile(self.vault, create=True)
        self.assertEqual(exe, self.exe)
        self.assertEqual(profile, self.vault.profile / "data")
        self.assertEqual(browser.browser_profile(self.vault), (exe, profile))
        other = Vault("other")
        self.assertNotEqual(other.profile, self.vault.profile)
        self.assertFalse(other.profile.exists())

    def test_unknown_profile_is_not_adopted(self):
        self.vault.profile.mkdir(parents=True)
        with self.assertRaises(Failure) as error:
            browser.browser_profile(self.vault, create=True)
        self.assertEqual(error.exception.error["code"], "INVALID_PROFILE")

    def test_alias_case_collision_cannot_reuse_profile(self):
        browser.browser_profile(self.vault, create=True)
        with self.assertRaises(Failure) as error:
            browser.browser_profile(Vault("PERSONAL"))
        self.assertEqual(error.exception.error["code"], "INVALID_PROFILE")

    def test_filter_only_root_google_secure_session_set(self):
        sid = dict(name="__Secure-1PSID", domain=".google.com", path="/", secure=True, value="sid")
        ts = dict(sid, name="__Secure-1PSIDTS", value="timestamp")
        rts = dict(sid, name="__Secure-1PSIDRTS", value="rts")
        p3 = dict(sid, name="__Secure-3PAPISID", value="p3")
        osid = dict(sid, name="__Secure-OSID", domain="gemini.google.com", value="osid")
        result = browser.session_cookies([
            sid, ts, rts, p3, osid, dict(sid, name="_ga", value="analytics"),
            dict(sid, name="SID", value="legacy"),
            dict(sid, domain=".evilgoogle.com", value="other"),
            dict(sid, domain="other.google.com", value="other"),
            dict(osid, name="OSID", value="plain"),
            dict(sid, path="/other", value="other"), dict(sid, secure=False, value="other"),
            dict(sid, partitionKey={"topLevelSite": "https://other.test"}, value="other"),
            dict(sid, name="__Secure-1PSIDCC", value="bad;value"),
            dict(sid, name="__Secure-OLD", value="old", expires=1),
        ])
        self.assertEqual(result[:3], ("sid", "timestamp", -1))
        self.assertEqual(result[3], {"__Secure-1PSID": "sid", "__Secure-1PSIDTS": "timestamp",
                                     "__Secure-1PSIDRTS": "rts", "__Secure-3PAPISID": "p3",
                                     "gemini.google.com|__Secure-OSID": "osid"})
        self.assertEqual(browser.session_cookies([sid]), ("sid", "", None, {"__Secure-1PSID": "sid"}))
        self.assertEqual(browser.session_cookies([sid, dict(ts, expires=1)])[:3], ("sid", "", None))
        for cookies in ([], [ts], [sid, dict(sid, value="ambiguous")]):
            with self.assertRaises(Failure) as error:
                browser.session_cookies(cookies)
            self.assertEqual(error.exception.error["code"], "LOGIN_REQUIRED")

    def test_interactive_launch_has_no_debug_or_headless_flags(self):
        with (patch.object(browser, "require_closed"),
              patch.object(browser, "launch") as launch,
              patch.object(browser, "browser_job") as job,
              patch.object(browser, "protect_process") as protect,
              patch("connect.wait_for_owner") as wait):
            browser.interactive_login(self.vault)
        launch.assert_called_once_with(self.exe, self.vault.profile / "data", "--disable-background-mode",
                                       "--hide-crash-restore-bubble", browser.GEMINI)
        protect.assert_called_once_with(job.return_value, launch.return_value.pid)
        job.return_value.Close.assert_called_once()
        wait.assert_called_once_with(self.exe, self.vault.profile / "data")

    def test_interrupted_window_closes_its_job_only(self):
        with (patch.object(browser, "require_closed"),
              patch.object(browser, "launch") as launch,
              patch.object(browser, "browser_job") as job,
              patch.object(browser, "protect_process") as protect,
              patch("connect.wait_for_owner", side_effect=KeyboardInterrupt),
              self.assertRaises(KeyboardInterrupt)):
            browser.interactive_login(self.vault, "https://example.invalid/")
        self.assertNotIn(browser.GEMINI, launch.call_args.args)
        protect.assert_called_once_with(job.return_value, launch.return_value.pid)
        job.return_value.Close.assert_called_once()

    def test_windows_job_closes_only_its_own_child(self):
        import subprocess
        child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(30)"],
                                 creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        job = browser.browser_job()
        try:
            try:
                browser.protect_process(job, child.pid)
                self.assertIsNone(child.poll())
            finally:
                job.Close()
            self.assertIsNotNone(child.wait(timeout=5))
        finally:
            if child.poll() is None:
                child.kill()
                child.wait()

    def test_browser_uses_project_proxy_without_credentials(self):
        cases = (
            ({}, []),
            ({"HTTPS_PROXY": "http://127.0.0.1:1"}, ["--proxy-server=http://127.0.0.1:1"]),
            ({"HTTPS_PROXY": "http://127.0.0.1:1", "GAM_PROXY": "socks5h://user:secret@127.0.0.1:2"},
             ["--proxy-server=socks5://127.0.0.1:2"]),
        )
        for env, expected in cases:
            with (patch.dict(os.environ, env, clear=True),
                  patch.object(browser.subprocess, "Popen") as popen):
                browser.launch(self.exe, self.vault.profile, "about:blank")
            flags = [a for a in popen.call_args.args[0] if a.startswith("--proxy-server")]
            self.assertEqual(flags, expected)


@unittest.skipUnless(os.getenv("GAM_TEST_BROWSER") == "1", "opt-in local browser test")
class LocalBrowserTests(unittest.TestCase):
    def test_persistent_fake_cookie_across_headless_restarts(self):
        class Fixture(http.server.BaseHTTPRequestHandler):
            seed = True

            def do_GET(self):
                self.send_response(200)
                if self.seed:
                    self.send_header("Set-Cookie", "gam_fixture=local-only; Max-Age=3600; Path=/; HttpOnly; Secure")
                self.end_headers()
                self.wfile.write(b"local browser fixture")

            def log_message(self, *args):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Fixture)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        # A regular directory inherits the user's ACL. Chrome can drop
        # elevation on launch, so avoid a restrictive mkdtemp ACL on Windows.
        home = Path(tempfile.gettempdir()) / ("gam-browser-test-" + uuid.uuid4().hex)
        home.mkdir()
        self.addCleanup(shutil.rmtree, home)
        self.enterContext(patch.dict(os.environ, GAM_HOME=str(home)))
        self.enterContext(patch.object(browser, "GEMINI", f"http://127.0.0.1:{server.server_port}/"))
        tested = 0
        for name, parts in browser.BROWSERS.items():
            try:
                browser.executable(name)
            except Failure:
                continue
            with self.subTest(browser=name), patch.object(browser, "BROWSERS", {name: parts}):
                Fixture.seed = True
                vault = Vault(name)
                exe, profile = browser.browser_profile(vault, create=True)

                def read_fixture(cookies):
                    self.assertTrue(any(c["name"] == "gam_fixture" and c["value"] == "local-only"
                                        and c["httpOnly"] for c in cookies))
                    self.assertTrue(browser.owned_processes(exe, profile))
                    return "fixture"

                with patch.object(browser, "session_cookies", side_effect=read_fixture):
                    for _ in range(2):
                        self.assertEqual(asyncio.run(browser.collect(vault), loop_factory=asyncio.SelectorEventLoop), "fixture")
                        self.assertFalse(browser.owned_processes(exe, profile))
                        self.assertFalse((profile / "DevToolsActivePort").exists())
                        Fixture.seed = False
                tested += 1
        self.assertGreater(tested, 0, "Chrome or Edge is required for this opt-in test")


if __name__ == "__main__":
    unittest.main()
