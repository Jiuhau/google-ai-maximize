"""Offline integration tests: patch HTTP below the real pinned SDK, never GeminiClient."""

import asyncio
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from curl_cffi.requests import AsyncSession
from curl_cffi.requests.exceptions import ReadTimeout
from gemini_webapi.constants import Endpoint, GRPC

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
import login
import worker
from vault import Failure, Vault


class Response:
    status_code = 200

    def __init__(self, text):
        self.text = text

    def raise_for_status(self):
        pass

    async def aiter_content(self):
        yield self.text.encode()

    async def aclose(self):
        pass


class OpenResponse(Response):
    """A reply whose connection Google keeps open after the last frame."""

    def __init__(self, text):
        super().__init__(text)
        self.astream_task = asyncio.ensure_future(asyncio.sleep(3600))

    async def aiter_content(self):
        yield self.text.encode()
        await asyncio.sleep(3600)

    async def aclose(self):
        if self.astream_task:  # as in curl_cffi: waits for the server to finish
            await self.astream_task


def candidate(n):
    return [f"rc_{n}", [f"回答 {n}"], *([None] * 6), [2]]


class Wire:
    def __init__(self):
        self.mode = "ok"
        self.posts = []
        self.calls = []
        self.events = []
        self.streamed = Response
        self.stalled = set()  # answers never come on the first connection
        self.fresh = lambda: False
        self.registry = [["abc", "Flash"]]  # [model id, name] as the account status lists them

    async def request(self, method, url, **kwargs):
        self.calls.append(url)
        key = (kwargs.get("params") or {}).get("rpcids") or url
        if key in self.stalled and not self.fresh():
            await asyncio.sleep(3600)
        assert kwargs["allow_redirects"] is False
        if url == Endpoint.INIT:
            return Response("" if self.mode == "expired" else '"SNlM0e":"fixture"')
        if url == Endpoint.BATCH_EXEC:
            rpc = kwargs["params"]["rpcids"]
            self.events.append(rpc)
            if rpc == GRPC.GET_USER_STATUS:
                status = 1016 if self.mode == "guest" else 1000
                body = [None] * 14 + [status, self.registry]
            elif rpc == GRPC.GET_USAGE_INFO:
                body = [2, [[10, 1 if self.mode == "empty" else .25, 1],
                            [5, 1 if self.mode == "weekly" else .5, 2]], self.mode == "paid"]
                if self.mode == "missing":
                    body[1].pop()
                if self.mode == "unknown":
                    body[2] = None
            elif rpc == GRPC.LIST_CONVERSATION_TURNS:
                n = 9 if self.mode == "stale" else 1
                body = [[[["c_test", f"r_{n}"], None, None, [[candidate(n)]]]]]
            elif rpc == GRPC.READ_USER_PREFERENCES:
                if self.mode == "swap":
                    v = Vault("alpha")
                    state = v.load()
                    state["identity"] = secrets.token_hex(32)
                    v.save(state)
                body = []
            else:
                raise AssertionError("unexpected RPC")
            return Response(json.dumps([["wrb.fr", rpc, json.dumps(body)]]))
        assert url == Endpoint.GENERATE and method == "POST"
        native = json.loads(json.loads(kwargs["data"]["f.req"])[1])[2]
        self.posts.append(native)
        if self.mode == "timeout":
            raise ReadTimeout("private-fixture")
        if self.mode == "http":
            response = Response("")
            response.status_code = 503
            return response
        n = 2 if native[0] else 1
        if n == 2:
            assert native == ["c_test", "r_1", "rc_1", "opaque", *([None] * 5), "context-1"]
        body = [None] * 26
        body[1] = ["c_test", f"r_{n}", None, "opaque"]
        body[4] = [candidate(n)]
        body[25] = f"context-{n}"
        if self.mode == "unfinished":
            body[4], body[25] = [[*candidate(n)[:8], [1]]], None
        frame = json.dumps([["wrb.fr", None, json.dumps(body)]])
        return self.streamed(f"{len(frame)+1}\n{frame}")

    async def observe(self, client):
        # Interface fixture for the independently delivered quota module.
        await client._fetch_usage_info()
        info = client.usage_info
        checked = worker.now()
        windows = [
            dict(kind=k, remainingPercent=100 - info[name]["usage_percentage"])
            for k, name in (("5h", "current_5h"), ("week", "weekly"))
        ]
        return dict(windows=windows, checkedAt=checked, expiresAt=checked + 15000,
                    paidFallbackDisabled=None if self.mode == "unknown"
                    else info["use_overage_ai_credits"] is False)


class DirectTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.enterContext(patch.dict(os.environ, GAM_HOME=tmp.name, GEMINI_COOKIE_PATH=tmp.name))
        self.wire = Wire()
        self.enterContext(patch.object(AsyncSession, "request", self.wire.request))
        try:
            import quota
        except ModuleNotFoundError:
            self.enterContext(patch.dict(sys.modules, quota=types.SimpleNamespace(
                observe_usage=self.wire.observe)))
        self.state = self.enroll("alpha")
        self.new = dict(operation="new", prompt="测试", requestId="one")

    def test_a_finished_reply_does_not_wait_for_the_connection_to_close(self):
        import sdk_bridge
        self.enterContext(patch.object(sdk_bridge, "TAIL", .05))
        self.wire.streamed = OpenResponse
        started = time.monotonic()
        first = self.call(self.new)
        self.assertEqual(first["result"]["text"], "回答 1")
        second = self.call(dict(operation="continue", prompt="继续", requestId="two",
                                externalConversationId="c_test", expectedTurnId="rc_1"))
        self.assertEqual(second["result"]["text"], "回答 2")
        self.assertLess(time.monotonic() - started, 20)
        self.assertEqual(len(self.wire.posts), 2)
        self.assertIsNone(Vault("alpha").load()["pending"])

    def test_a_time_limit_does_not_wait_for_the_connection_either(self):
        import sdk_bridge
        self.enterContext(patch.object(sdk_bridge, "TIMEOUT", .3))
        self.wire.streamed, self.wire.mode = OpenResponse, "unfinished"
        started = time.monotonic()
        reply = self.call(self.new)
        self.assertLess(time.monotonic() - started, 10)
        self.assertEqual((reply["error"]["code"], reply["error"]["remoteState"]), ("UNCERTAIN", "unknown"))
        self.assertTrue(Vault("alpha").load()["pending"])

    def test_stage_times_are_reported_without_content(self):
        timing = self.call(self.new)["timing"]
        self.assertEqual(list(timing), ["signedIn", "sent", "opened", "firstData", "lastData", "conversation",
                                        "answer", "finished", "done"])
        self.assertTrue(all(type(value) is int for value in timing.values()))
        self.assertEqual(list(self.call(dict(self.new, requestId="one"))["timing"]), ["done"])

    def test_an_unfinished_reply_is_not_left(self):
        import sdk_bridge
        client = types.SimpleNamespace(candidates={"rc_old": candidate(0)}, parsed_at=5)
        chat = types.SimpleNamespace(cid="c_test", metadata=[None] * 9 + ["context-0"])

        async def check():
            deadline = sdk_bridge.reply_deadline(client, chat)
            self.assertIsNone(deadline())
            chat.metadata[9] = "context-1"
            self.assertIsNone(deadline())  # only the previous turn is finished
            client.candidates["rc_1"] = [*candidate(1)[:8], [1]]
            self.assertIsNone(deadline())
            client.candidates["rc_1"] = candidate(1)
            self.assertEqual(deadline(), 5 + sdk_bridge.TAIL)
            chat.metadata[9] = "context-0"
            self.assertIsNone(deadline())  # finished but not saved

        asyncio.run(check())

    def test_a_stalled_read_is_repeated_on_a_fresh_connection(self):
        import sdk_bridge
        from curl_cffi import CurlOpt
        sessions = []
        original = sdk_bridge.BoundSession.__init__

        def init(session, *args, **kwargs):
            original(session, *args, **kwargs)
            sessions.append(session)

        self.enterContext(patch.object(sdk_bridge.BoundSession, "__init__", init))
        self.enterContext(patch.object(sdk_bridge, "STALL_INIT", .05))
        self.enterContext(patch.dict(sdk_bridge.STALL, {GRPC.GET_USAGE_INFO: .05}))
        self.wire.fresh = lambda: bool(sessions[-1].curl_options.get(CurlOpt.FRESH_CONNECT))
        for key in (Endpoint.INIT, GRPC.GET_USAGE_INFO):
            self.wire.stalled = {key}
            self.wire.calls.clear()
            result = self.call()
            self.assertTrue(result["ok"], key)
            self.assertEqual(len(result["result"]["windows"]), 2)
            self.assertEqual(self.wire.calls.count(Endpoint.INIT), 2 if key == Endpoint.INIT else 1)

    def enroll(self, alias):
        vault = Vault(alias)
        with vault.locked(create=True):
            state = vault.credentials(secrets.token_hex(), secrets.token_hex())
            asyncio.run(login.verify(state), loop_factory=asyncio.SelectorEventLoop)
            vault.save(state)
        return state

    def call(self, data=None, alias="alpha", identity=None):
        req = dict(action="probe" if data is None else "chat", accountId=alias, input=data,
                   expectedIdentity=identity or self.state["identity"])
        return worker.process(req)

    def test_piped_configuration_stops_before_credentials(self):
        with (patch.object(sys, "argv", ["login.py", "--personal"]),
              patch.object(sys.stdin, "isatty", return_value=False),
              patch.object(sys.stderr, "isatty", return_value=True),
              patch("builtins.input", return_value=""),
              patch.object(login.getpass, "getpass") as hidden):
            with self.assertRaises(Failure) as error:
                login.login()
        self.assertEqual(error.exception.error["code"], "TTY_REQUIRED")
        hidden.assert_not_called()
        self.assertFalse(Vault("personal").path.exists())

    def test_probe_and_enrollment(self):
        a = self.call()["result"]
        self.assertTrue(a["authenticated"] and a["paidFallbackDisabled"])
        self.assertEqual([75, 50], [w["remainingPercent"] for w in a["windows"]])
        self.assertEqual(a["identity"], self.call()["result"]["identity"])
        self.assertTrue(a["models"])
        self.assertEqual(self.wire.events.count(GRPC.GET_USAGE_INFO), 2)
        self.assertFalse(self.wire.posts)
        self.assertFalse(list(self.home.rglob(".cached*")))
        self.assertFalse(self.state["sid"].encode() in Vault("alpha").path.read_bytes())
        with self.assertRaises(Failure):
            Vault("alpha").credentials(secrets.token_hex(), "")
        with patch.dict(sys.modules, quota=None):
            sample = self.call()["result"]
            self.assertEqual(sample["windows"], [])
            self.assertIsNone(sample["paidFallbackDisabled"])
            self.assertTrue(sample["authenticated"])

    def test_dedicated_login_saves_verified_session_without_pasting(self):
        async def collect_page(vault, *, read, **kwargs):
            return await read(None, None)

        with (patch.object(sys, "argv", ["login.py", "--account", "personal"]),
              patch.object(sys.stdin, "isatty", return_value=True),
              patch.object(sys.stderr, "isatty", return_value=True),
              patch.object(sys.stdout, "isatty", return_value=True),
              patch.object(login, "console_input", return_value=True),
              patch.object(login, "complete") as registered,
              patch.object(login.pools, "enabled", return_value=["gemini"]),
              patch("dedicated_browser.interactive_login") as browser,
              patch("dedicated_browser.executable", return_value=Path("chrome.exe")),
              patch("dedicated_browser.require_closed"),
              patch("login_pools.google_page", new=AsyncMock(return_value=(("fixture-sid", "fixture-ts", None, {
                  "__Secure-1PSID": "fixture-sid", "__Secure-1PSIDTS": "fixture-ts",
                  "__Secure-1PSIDRTS": "fixture-rts"}), None))),
              patch("dedicated_browser.collect", side_effect=collect_page) as collect,
              patch.object(login.getpass, "getpass") as hidden):
            self.assertTrue(login.login())
        registered.assert_called_once()
        vault = Vault("personal")
        saved = vault.load()
        self.assertTrue(saved["dedicatedBrowser"])
        self.assertEqual(saved["sid"], "fixture-sid")
        self.assertEqual(saved["timestamp"], "fixture-ts")
        self.assertEqual(saved["cookies"]["__Secure-1PSIDRTS"], "fixture-rts")
        self.assertNotIn(b"fixture-rts", vault.path.read_bytes())
        self.assertNotIn(b"fixture-sid", vault.path.read_bytes())
        self.assertFalse(self.wire.posts)
        browser.assert_called_once()
        collect.assert_awaited_once()
        hidden.assert_not_called()

    def test_hidden_manual_backup_remains_available(self):
        with (patch.object(sys, "argv", ["login.py", "--configure-existing", "--account", "backup"]),
              patch.object(sys.stdin, "isatty", return_value=True),
              patch.object(sys.stderr, "isatty", return_value=True),
              patch.object(sys.stdout, "isatty", return_value=True),
              patch.object(login, "console_input", return_value=True),
              patch.object(login, "complete") as registered,
              patch.object(login.pools, "enabled", return_value=["gemini"]),
              patch("dedicated_browser.interactive_login") as browser,
              patch.object(login.getpass, "getpass", side_effect=["backup-sid", "backup-ts"])):
            login.login()
        self.assertEqual(Vault("backup").load()["sid"], "backup-sid")
        self.assertFalse(self.wire.posts)
        browser.assert_not_called()

    def dedicated(self):
        vault = Vault("alpha")
        self.state["dedicatedBrowser"] = True
        with vault.locked():
            vault.save(self.state)
        return vault

    FULL = {"__Secure-1PSID": "sid-x", "__Secure-1PSIDTS": "ts-x", "__Secure-1PSIDRTS": "rts-x",
            "__Secure-3PAPISID": "p3-x",
            "gemini.google.com|__Secure-OSID": "osid-x"}

    def collected(self, ts="browser-ts"):
        cookies = dict(self.FULL, **{"__Secure-1PSID": self.state["sid"], "__Secure-1PSIDTS": ts})
        return self.state["sid"], ts, None, cookies

    def test_legacy_vault_is_refetched_from_dedicated_profile(self):
        vault = self.dedicated()
        seen = []

        async def request(session, method, url, **kwargs):
            seen.append(sorted(c.name for c in session.cookies.jar))
            return await self.wire.request(method, url, **kwargs)

        with (patch.object(AsyncSession, "request", request),
              patch("dedicated_browser.collect", new=AsyncMock(return_value=self.collected())) as browser):
            result = self.call()["result"]
        self.assertEqual(result["identity"], self.state["identity"])
        browser.assert_awaited_once()
        saved = vault.load()
        self.assertEqual(saved["timestamp"], "browser-ts")
        self.assertEqual(set(saved["cookies"]), set(self.FULL))
        names = {k.split("|")[-1] for k in self.FULL}
        self.assertTrue(all(names <= set(n) for n in seen))
        self.assertFalse(self.wire.posts)

    def test_full_cookie_set_sent_without_browser_when_still_valid(self):
        vault = self.dedicated()
        self.state["cookies"] = dict(self.FULL, **{"__Secure-1PSID": self.state["sid"],
                                                   "__Secure-1PSIDTS": self.state["timestamp"]})
        with vault.locked():
            vault.save(self.state)
        with patch("dedicated_browser.collect", new=AsyncMock()) as browser:
            self.assertTrue(self.call()["result"]["authenticated"])
        browser.assert_not_awaited()

    def test_expired_session_uses_browser_once_not_sdk_rotation(self):
        vault = self.dedicated()
        self.state["cookies"] = dict(self.FULL, **{"__Secure-1PSID": self.state["sid"]})
        with vault.locked():
            vault.save(self.state)
        self.wire.mode = "expired"

        async def collect(_):
            self.wire.mode = "ok"
            return self.collected()

        with patch("dedicated_browser.collect", side_effect=collect) as browser:
            result = self.call()["result"]
        self.assertEqual(result["identity"], self.state["identity"])
        self.assertNotIn(Endpoint.ROTATE_COOKIES, self.wire.calls)
        browser.assert_awaited_once()
        self.assertFalse(self.wire.posts)

    def test_known_expired_timestamp_goes_to_browser(self):
        vault = self.dedicated()
        self.state["timestampExpires"] = 1
        with vault.locked():
            vault.save(self.state)
        with patch("dedicated_browser.collect", new=AsyncMock(return_value=self.collected("fresh-ts"))) as browser:
            self.assertTrue(self.call()["result"]["authenticated"])
        browser.assert_awaited_once()
        self.assertEqual(vault.load()["timestamp"], "fresh-ts")
        self.assertFalse(self.wire.posts)

    def test_invalid_browser_session_stops_until_interactive_login(self):
        vault = self.dedicated()
        self.wire.mode = "expired"
        with patch("dedicated_browser.collect", new=AsyncMock(return_value=self.collected("stale"))) as browser:
            for _ in range(2):
                self.assertEqual(self.call()["error"]["code"], "LOGIN_REQUIRED")
            browser.assert_awaited_once()
        self.assertTrue(vault.load()["loginRequired"])
        self.assertEqual(vault.load()["timestamp"], self.state["timestamp"])
        self.assertFalse(self.wire.posts)

    def test_browser_different_session_cannot_replace_existing_binding(self):
        vault = self.dedicated()
        self.wire.mode = "expired"
        other = ("other-sid", "other-ts", None, {"__Secure-1PSID": "other-sid", "__Secure-1PSIDTS": "other-ts"})
        with patch("dedicated_browser.collect", new=AsyncMock(return_value=other)):
            self.assertEqual(self.call()["error"]["code"], "LOGIN_REQUIRED")
        saved = vault.load()
        for field in ("identity", "sid", "timestamp", "chats", "pending"):
            self.assertEqual(saved[field], self.state[field])
        self.assertFalse(self.wire.posts)

    def expired_without_flag(self, *, registered):
        """A vault saved without the dedicatedBrowser flag, whose session Google rejects."""
        vault = Vault("alpha")
        if registered:  # what interactive enrollment leaves in the account's own profile
            vault.profile.mkdir(parents=True)
            (vault.profile / "browser.json").write_text('{"browser":"edge","account":"alpha"}', encoding="utf-8")
        self.wire.mode = "expired"

        async def collect(_):
            self.wire.mode = "ok"
            return self.collected()

        return vault, patch("dedicated_browser.collect", side_effect=collect)

    def test_profile_registration_alone_allows_refetch(self):
        vault, collecting = self.expired_without_flag(registered=True)
        with collecting as browser:
            self.assertEqual(self.call()["result"]["identity"], self.state["identity"])
        browser.assert_awaited_once()
        self.assertEqual(vault.load()["timestamp"], "browser-ts")
        self.assertEqual(set(vault.load()["cookies"]), set(self.FULL))
        self.assertFalse(self.wire.posts)

    def test_account_without_dedicated_profile_needs_login(self):
        vault, collecting = self.expired_without_flag(registered=False)
        with collecting as browser:
            self.assertEqual(self.call()["error"]["code"], "LOGIN_REQUIRED")
        browser.assert_not_awaited()
        self.assertEqual(vault.load()["timestamp"], self.state["timestamp"])

    def test_google_proxy_precedence(self):
        import sdk_bridge
        with patch.dict(os.environ, {"GAM_PROXY": "http://127.0.0.1:7897", "HTTPS_PROXY": "http://127.0.0.1:1"}):
            self.assertEqual(sdk_bridge.google_proxy(), "http://127.0.0.1:7897")
        env = {k: v for k, v in os.environ.items() if k.upper() not in ("GAM_PROXY", "HTTPS_PROXY")}
        with patch.dict(os.environ, env, clear=True):
            self.assertIsNone(sdk_bridge.google_proxy())
            with patch.dict(os.environ, {"HTTPS_PROXY": "http://127.0.0.1:2"}):
                self.assertEqual(sdk_bridge.google_proxy(), "http://127.0.0.1:2")
            with patch.dict(os.environ, {"GAM_PROXY": "not a proxy"}):
                with self.assertRaises(Failure):
                    sdk_bridge.google_proxy()

    def test_two_turns_and_isolation(self):
        first = self.call(self.new)["result"]
        self.assertEqual(first["text"], "回答 1")
        follow = dict(operation="continue", prompt="再问", requestId="two",
                      externalConversationId=first["externalConversationId"],
                      expectedTurnId=first["turnId"])
        other = self.enroll("beta")
        self.assertEqual(self.call(follow, "beta", other["identity"])["error"]["code"], "TURN_MISMATCH")
        self.wire.mode = "stale"
        self.assertEqual(self.call(follow)["error"]["code"], "TURN_MISMATCH")
        self.wire.mode = "ok"
        second = self.call(follow)["result"]
        self.assertEqual(second, dict(externalConversationId="c_test", turnId="rc_2",
                                      text="回答 2", model="Auto"))
        self.assertEqual(self.wire.posts[1], ["c_test", "r_1", "rc_1", "opaque",
                                             None, None, None, None, None, "context-1"])
        self.assertEqual(self.call(dict(follow, requestId="three"))["error"]["code"], "TURN_MISMATCH")
        self.assertEqual(self.call(self.new)["error"]["code"], "DUPLICATE")
        self.assertEqual(len(self.wire.posts), 2)
        self.assertEqual(self.wire.events.count(GRPC.GET_USAGE_INFO), 2)

    def test_missing_and_explicit_model(self):
        registered = self.call()["result"]["models"][0]
        with patch.dict(sys.modules, quota=None):
            self.assertEqual(self.call(self.new)["error"]["code"], "QUOTA_UNAVAILABLE")
        for data, code in (
            (dict(self.new, model="unlisted"), "MODEL_UNAVAILABLE"),
            (dict(self.new, accountId="beta"), "BINDING_CHANGED"),
            (dict(self.new, expectedTurnId="orphan"), "INVALID_REQUEST"),
            (dict(self.new, operation="continue"), "INVALID_REQUEST"),
        ):
            self.assertEqual(self.call(data)["error"]["code"], code)
        self.assertFalse(self.wire.posts)
        self.assertEqual(self.call(dict(self.new, model=registered))["result"]["model"], registered)

    def test_binding_and_lock(self):
        with Vault("alpha").locked():
            self.assertEqual(self.call()["error"]["code"], "ACCOUNT_BUSY")
        for expected in (None, "wrong"):
            result = worker.process(dict(action="chat", accountId="alpha", input=self.new,
                                         expectedIdentity=expected))
            self.assertEqual(result["error"]["code"], "BINDING_CHANGED")
        self.wire.mode = "swap"
        self.assertEqual(self.call(self.new)["error"]["code"], "BINDING_CHANGED")
        self.assertIn(GRPC.READ_USER_PREFERENCES, self.wire.events)
        self.assertFalse(self.wire.posts)
        for alias in ("../beta", "CON", "a" * 129):
            self.assertEqual(self.call(alias=alias)["error"]["code"], "INVALID_REQUEST")
        v = Vault("beta")
        v.path.write_bytes(Vault("alpha").path.read_bytes())
        self.assertEqual(self.call(alias="beta")["error"]["code"], "LOGIN_REQUIRED")

    def test_guest_and_no_quota(self):
        for mode in ("guest", "expired"):
            self.wire.mode = mode
            self.assertEqual(self.call()["error"]["code"], "LOGIN_REQUIRED")
        self.assertNotIn(Endpoint.GOOGLE, self.wire.calls)
        for mode in ("empty", "weekly", "missing", "paid", "unknown"):
            self.wire.mode = mode
            self.assertEqual(self.call(self.new)["error"]["code"], "QUOTA_UNAVAILABLE")
        self.assertFalse(self.wire.posts)

    def uncertain(self, mode):
        self.wire.mode = mode
        result = self.call(self.new)
        self.assertEqual(result["error"]["remoteState"], "unknown")
        self.assertFalse(result["error"]["retryable"])
        self.assertNotIn("private-fixture", json.dumps(result))
        self.assertEqual(self.call(self.new)["error"]["code"], "PENDING")
        self.assertEqual(self.call(dict(self.new, requestId="next"))["error"]["code"], "PENDING")
        self.assertEqual(len(self.wire.posts), 1)

    def test_transport_timeout(self):
        self.uncertain("timeout")

    def test_retryable_sdk_error(self):
        self.uncertain("http")

    def test_restart_between_turns(self):
        # Every child gets a new interpreter, SDK session and JSON pipe.
        child = """
import sys, types
sys.path.insert(0, 'direct')
from test_worker import AsyncSession, Wire, worker
wire = Wire()
AsyncSession.request = wire.request
try:
    import quota
except ModuleNotFoundError:
    sys.modules['quota'] = types.SimpleNamespace(observe_usage=wire.observe)
worker.main()
"""
        def invoke(data):
            req = dict(action="chat", accountId="alpha", input=data,
                       expectedIdentity=self.state["identity"])
            result = subprocess.run([sys.executable, "-I", "-c", child], cwd=ROOT.parent,
                                    input=(json.dumps(req)+"\n").encode(), capture_output=True,
                                    timeout=20, check=True)
            self.assertEqual(result.stderr, b"")
            self.assertEqual(len(result.stdout.splitlines()), 1)
            return json.loads(result.stdout)["result"]

        first = invoke(self.new)
        second = invoke(dict(operation="continue", prompt="续聊", requestId="again",
                             externalConversationId=first["externalConversationId"],
                             expectedTurnId=first["turnId"]))
        self.assertEqual(second["text"], "回答 2")
        self.assertNotEqual(first["turnId"], second["turnId"])

    def test_cli_from_outside(self):
        for line, code in [('{"action":"probe","accountId":"missing"}', "LOGIN_REQUIRED"),
                           ("bad", "INVALID_REQUEST")]:
            result = subprocess.run([sys.executable, "-I", ROOT / "worker.py"],
                                    input=(line+"\n").encode(), capture_output=True,
                                    cwd=self.home, timeout=10, check=True)
            self.assertEqual(result.stderr, b"")
            self.assertEqual(len(result.stdout.splitlines()), 1)
            self.assertEqual(json.loads(result.stdout)["error"]["code"], code)


if __name__ == "__main__":
    unittest.main()
