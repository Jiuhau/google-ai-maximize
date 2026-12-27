import sys
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import login_watch as watch


class SessionWatch(unittest.TestCase):
    def test_explicit_login_only(self):
        def status(code, location="", body="", pool="gemini"):
            response = SimpleNamespace(status_code=code, headers={"location": location}, text=body)
            return watch.google_status(pool, response, watch.digest("fake@example.invalid"))

        for code in (401, 403, 429, 500):
            self.assertEqual(status(code), "unknown")
        self.assertEqual(status(302, "https://accounts.google.com/ServiceLogin"), "loginRequired")
        self.assertEqual(status(302, "https://accounts.google.com/consent"), "unknown")
        self.assertEqual(status(200, body='{"oPEP7c":"fake@example.invalid"}'), "ok")
        self.assertEqual(status(200, body='{"credits": 200}'), "unknown")
        self.assertEqual(status(200, body=")]}'\n[]", pool="aimode"), "loginRequired")
        self.assertEqual(status(200, body=")]}'\n[[]]", pool="aimode"), "ok")

    def test_flow_login_link_is_not_an_expiration_signal(self):
        for body in ("Error", "Verify you are human", "请完成验证", "Welcome"):
            page = SimpleNamespace(status_code=200, headers={},
                                   text=body + '<a href="https://accounts.google.com/ServiceLogin">Sign in</a>')
            self.assertEqual(watch.google_status("flow", page, None), "unknown")
        redirect = SimpleNamespace(status_code=302, headers={"location": "https://accounts.google.com/ServiceLogin"})
        self.assertEqual(watch.google_status("flow", redirect, None), "loginRequired")
        redirect.headers["location"] = "https://accounts.google.com/signin/v2/challenge"
        self.assertEqual(watch.google_status("flow", redirect, None), "unknown")
        page.text = '<title>Verify</title>{"oPEP7c":"fake@example.invalid"}'
        self.assertEqual(watch.google_status("flow", page, watch.digest("fake@example.invalid")), "unknown")

    def test_network_and_expired_short_token_do_not_trigger_login(self):
        with patch.object(watch, "Vault") as vault, patch.object(watch, "probe", side_effect=TimeoutError):
            vault.return_value.load.return_value = {"sid": "fake"}
            self.assertEqual(watch.check({"accountId": "fake", "pools": ["flow"]}), {"flow": "unknown"})
        with patch.object(watch.flowmusic_session, "load", return_value={"expires_at": 1}), \
                patch.object(watch.flowmusic_session, "renew") as renew, \
                patch.object(watch.flowmusic_session, "from_browser") as browser:
            self.assertEqual(watch.probe(SimpleNamespace(account="fake"), {"sid": "fake"}, "flowmusic"), "unknown")
            renew.assert_not_called()
            browser.assert_not_called()
