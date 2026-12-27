"""Offline checks of the Flow Music worker: how it reads the saved sign-in, what it makes of the
API's answers, and that a prompt never goes out twice. Nothing here reaches the network."""

import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flowmusic
import flowmusic_api as api
import flowmusic_session as fsession
from vault import Failure, Vault, busy, digest

TOKEN_BODY = "eyJhbGciOiJIUzI1NiJ9.eyJleHAiOjIwMDAwMDAwMDAsInN1YiI6InUifQ.sig"


def cookie_rows(value, name="sb-sb-auth-token", parts=2):
    chunks = [value[index::parts] for index in range(parts)]
    # Keep the order of the characters: split by position, not by stride.
    chunks = [value[index * len(value) // parts:(index + 1) * len(value) // parts] for index in range(parts)]
    return [{"name": f"{name}.{index}", "value": chunk} for index, chunk in enumerate(chunks)]


def a_session(expires_at=None, apikey="anon-key"):
    return {"access_token": TOKEN_BODY, "refresh_token": "refresh-1",
            "expires_at": int(expires_at if expires_at is not None else time.time() + 3600),
            **({"apikey": apikey} if apikey else {})}


class Answer:
    """One HTTP reply, or the lack of one."""

    def __init__(self, status=200, body=None, text=""):
        self.status_code = status
        self._body = body
        self.text = text
        self.content = text.encode()

    def json(self):
        if self._body is None:
            raise ValueError("not JSON")
        return self._body


def a_client(answer, state="notStarted"):
    """The real client, with a stand-in for the network underneath it."""
    sent = {}

    class Session:
        def __init__(self, **options):
            self.headers = dict(options.get("headers") or {})

        def _call(self, url, **options):
            sent.update(url=url, headers={**self.headers, **(options.get("headers") or {})})
            if isinstance(answer, Exception):
                raise answer
            return answer

        get = post = _call

        def close(self):
            pass

    with patch("curl_cffi.requests.Session", Session):
        return api.Client("tok", state), sent


class SendingTests(unittest.TestCase):
    """A prompt that may have reached Flow Music must never be reported as never sent: the caller
    would send it again, and pay a second time. Only a refused token means it was not taken."""

    def ask(self, answer):
        client, _ = a_client(answer)
        with self.assertRaises(Failure) as caught:
            api.ask(client, "conv-1", "安静的钢琴", "Lyria 4")
        return caught.exception.error

    def test_a_send_that_breaks_off_leaves_the_outcome_unknown(self):
        for answer in (ConnectionError("reset"), TimeoutError("timed out"),
                       Answer(429), Answer(500), Answer(503),
                       Answer(400, text="bad"), Answer(200, text="not json")):
            with self.subTest(repr(answer)):
                self.assertEqual(self.ask(answer)["remoteState"], "unknown")

    def test_only_a_refused_token_says_nothing_was_sent(self):
        for status in (401, 403):
            client, _ = a_client(Answer(status))
            with self.subTest(status):
                with self.assertRaises(api.Stale):
                    api.ask(client, "conv-1", "安静的钢琴", "Lyria 4")
        # And the state the client carries is left as it was, for the reads around the send.
        client, _ = a_client(Answer(500), "notStarted")
        with self.assertRaises(Failure):
            api.ask(client, "conv-1", "安静的钢琴", "Lyria 4")
        self.assertEqual(client.state, "notStarted")

    def test_no_token_is_sent_to_the_media_host(self):
        client, sent = a_client(Answer(200, text="RIFF...."))
        client.download(api.MEDIA + "/clip-1.wav")
        self.assertIsNone(sent["headers"].get("Authorization"))
        self.assertIn("Authorization", client.http.headers)


class SessionTests(unittest.TestCase):
    def test_reads_the_split_cookies_in_either_form(self):
        saved = {"access_token": TOKEN_BODY, "refresh_token": "r", "expires_at": 2000000000,
                 "user": {"id": "u"}}
        plain = json.dumps(saved)
        self.assertEqual(fsession.session_of(cookie_rows(plain))["refresh_token"], "r")
        import base64
        wrapped = "base64-" + base64.urlsafe_b64encode(plain.encode()).decode().rstrip("=")
        self.assertEqual(fsession.session_of(cookie_rows(wrapped, parts=3))["access_token"], TOKEN_BODY)
        # Only what is used is kept: the account's own details are dropped.
        self.assertEqual(sorted(fsession.session_of(cookie_rows(plain))),
                         ["access_token", "expires_at", "refresh_token"])

    def test_nothing_usable_is_nothing(self):
        for cookies in ([], [{"name": "mono_theme", "value": "dark"}],
                        cookie_rows("not json at all"),
                        [{"name": "sb-sb-auth-token.0", "value": ""}]):
            self.assertIsNone(fsession.session_of(cookies))

    def test_a_token_that_looks_wrong_is_refused(self):
        self.assertIsNone(fsession.kept({"access_token": "a b", "refresh_token": "r", "expires_at": 1}))
        self.assertIsNone(fsession.kept({"access_token": TOKEN_BODY, "expires_at": 1}))
        self.assertIsNone(fsession.kept({"access_token": TOKEN_BODY, "refresh_token": "r"}, apikey="x y"))
        # No expiry of its own: the one inside the token is used.
        self.assertEqual(fsession.kept({"access_token": TOKEN_BODY, "refresh_token": "r"})["expires_at"],
                         2000000000)

    def test_a_token_is_renewed_before_the_hour_is_up(self):
        now = time.time()
        self.assertTrue(fsession.fresh(a_session(now + 3600), now))
        self.assertFalse(fsession.fresh(a_session(now + 60), now))
        self.assertFalse(fsession.fresh(None, now))

    def test_the_saved_file_belongs_to_one_sign_in(self):
        with tempfile.TemporaryDirectory() as home:
            with patch.dict(os.environ, {"GAM_HOME": home}):
                self.assertIsNone(fsession.load("personal", "sid-1"))
                fsession.save("personal", "sid-1", a_session())
                self.assertEqual(fsession.load("personal", "sid-1")["refresh_token"], "refresh-1")
                # Another Google sign-in on the same alias: the old session means nothing.
                self.assertIsNone(fsession.load("personal", "sid-2"))
                # The alias is not in the name, and the token is not in the bytes.
                saved = list(Path(home, "flowmusic").iterdir())
                self.assertEqual(len(saved), 1)
                self.assertNotIn("personal", saved[0].name)
                self.assertNotIn(b"refresh-1", saved[0].read_bytes())
                fsession.forget("personal")
                self.assertIsNone(fsession.load("personal", "sid-1"))

    def test_renewing_keeps_the_key_and_saves_what_came_back(self):
        class Reply:
            status_code = 200

            @staticmethod
            def json():
                return {"access_token": TOKEN_BODY, "refresh_token": "refresh-2",
                        "expires_at": int(time.time()) + 3600}

        sent = {}

        class Http:
            @staticmethod
            def post(url, headers=None, data=None, timeout=None):
                sent.update(url=url, headers=headers, body=json.loads(data))
                return Reply()

        with tempfile.TemporaryDirectory() as home:
            with patch.dict(os.environ, {"GAM_HOME": home}):
                got = fsession.renew(Http, "personal", "sid-1", a_session())
                self.assertEqual(got["refresh_token"], "refresh-2")
                self.assertEqual(got["apikey"], "anon-key")
                self.assertEqual(fsession.load("personal", "sid-1")["refresh_token"], "refresh-2")
        self.assertIn("grant_type=refresh_token", sent["url"])
        self.assertEqual(sent["headers"]["apikey"], "anon-key")
        self.assertEqual(sent["body"], {"refresh_token": "refresh-1"})

    def test_a_refused_renewal_is_not_an_answer(self):
        class Http:
            @staticmethod
            def post(*_, **__):
                class Reply:
                    status_code = 400
                    text = "Invalid Refresh Token"
                return Reply()

        self.assertIsNone(fsession.renew(Http, "personal", "sid", a_session()))
        # Without the site's public key there is nothing to renew with.
        self.assertIsNone(fsession.renew(Http, "personal", "sid", a_session(apikey=None)))

    def test_a_renewal_nobody_answered_is_not_a_refusal(self):
        """A timeout or a 5xx says nothing about the refresh token. Treating it as a refusal
        would send the worker to the browser, whose copy was rotated out at the last renewal,
        and overwrite the good session with it — one bad minute, and the sign-in is gone."""
        class Broken:
            @staticmethod
            def post(*_, **__):
                raise ConnectionError("reset")

        for http in (Broken, type("Http", (), {"post": staticmethod(lambda *a, **k: Answer(500))}),
                     type("Http", (), {"post": staticmethod(lambda *a, **k: Answer(429))})):
            with self.subTest(http):
                with self.assertRaises(Failure) as caught:
                    fsession.renew(http, "personal", "sid", a_session())
                self.assertEqual(caught.exception.error["code"], "READ_FAILED")


class RenewalTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.enterContext(patch.dict(os.environ, GAM_HOME=folder))
        self.vault = Vault("example")
        self.sid = "fixture-session"
        with self.vault.locked(create=True):
            self.vault.save(self.vault.credentials(self.sid, ""))
        self.access = flowmusic.Access(self.vault)

    def publish(self, *_):
        fsession.save(self.vault.account, self.sid, a_session(time.time() + 3600))

    def test_quota_without_browser_never_launches_one(self):
        with patch.object(fsession, "from_browser") as opened, self.assertRaises(Failure):
            flowmusic.handle({"action": "quota", "accountId": "example", "noBrowser": True}, None)
        opened.assert_not_called()

    def test_disk_wins_even_while_another_process_still_holds_the_lock(self):
        with fsession.renewing(self.vault), patch("time.sleep") as pause:
            self.publish()
            self.assertEqual(self.access.token(), TOKEN_BODY)
            pause.assert_not_called()

    def test_waiter_picks_up_renewal_while_waiting(self):
        with fsession.renewing(self.vault), patch("time.sleep", side_effect=self.publish) as pause:
            self.assertEqual(self.access.token(), TOKEN_BODY)
            pause.assert_called_once()

    def test_retry_then_lock_and_check_again_before_rotating(self):
        with (patch.object(fsession, "renewing", side_effect=[busy(), fsession.renewing(self.vault)]),
              patch.object(fsession, "load", side_effect=[None, None, a_session(time.time() + 3600)]),
              patch.object(fsession, "renew") as renew, patch("time.sleep") as pause):
            self.assertEqual(self.access.token(), TOKEN_BODY)
            pause.assert_called_once()
            renew.assert_not_called()

    def test_refused_disk_token_is_never_reused_and_timeout_is_bounded(self):
        self.publish()
        self.assertEqual(self.access.token(), TOKEN_BODY)
        with (fsession.renewing(self.vault), patch("time.sleep") as pause,
              patch("time.monotonic", side_effect=[0, 1, flowmusic.LOCK_WAIT]),
              self.assertRaises(Failure) as exc):
            self.access.again()
        pause.assert_called_once()
        self.assertEqual(exc.exception.error["code"], "ACCOUNT_BUSY")

    def test_wrong_saved_token_is_not_used_after_google_email_is_bound(self):
        self.publish()
        with self.vault.locked():
            self.vault.save(dict(self.vault.load(), googleEmailHash=digest("test@example.invalid")))
        with self.assertRaises(Failure) as exc:
            flowmusic.Access(self.vault).token()
        self.assertEqual(exc.exception.error["code"], "BINDING_CHANGED")

    def test_lock_timeout_after_send_preserves_conversation_without_resending(self):
        self.publish()
        for action, operation in (("create", "get"), ("stems", "stems")):
            log, sent = [], []
            plan = split_plan() if action == "stems" else {
                "/billing/credits": credits_of(50),
                "/conversation/create": {"conversation_id": "conv-2"},
                "/mono/conversation": {"job_id": "job-1"}}
            plan["/mono/conversations/conv-2"] = api.Stale()
            request = dict(accountId="example", action=action, prompt="example", clipId="clip-1",
                           model="Lyria 4", format="wav", stagingDir=str(self.vault.path.parent))
            with (fsession.renewing(self.vault), patch.object(flowmusic, "LOCK_WAIT", 0),
                  patch.object(api, "Client", side_effect=lambda tok, state: FakeClient(plan, log, state))):
                reply = flowmusic.process(request, sent.append)
            self.assertEqual(sent, ["conv-2"])
            self.assertEqual(reply["error"]["remoteState"], "submitted", reply)
            self.assertIn("operation=" + operation, reply["error"]["message"])
            self.assertIn("conv-2", reply["error"]["message"])
            self.assertEqual(sum(call[0] == "POST" and call[1].startswith("/mono/") for call in log), 1)


def a_message(kind, *parts):
    return {"kind": kind, "parts": list(parts)}


def tool_return(name, content):
    return {"part_kind": "tool-return", "tool_name": name, "content": content}


class ReadingTests(unittest.TestCase):
    def test_the_clip_numbers_are_found_wherever_they_sit(self):
        found = []
        api._ids({"result": {"output": {"clip_id": "one", "clip_id_b": None,
                                        "extra": [{"clip_ids": ["two", "three"]}]}}}, found)
        self.assertEqual(found, ["one", "two", "three"])

    def test_a_conversation_says_what_the_producer_did(self):
        body = {"messages": [
            a_message("request", {"part_kind": "user-prompt", "content": "来一首"}),
            a_message("response", {"part_kind": "text", "content": "好"},
                      {"part_kind": "tool-call", "tool_name": "lyria__generate_song_async", "args": {}}),
            a_message("request", tool_return("lyria__generate_song_async",
                                             {"status": "success", "clip_id": "clip-1"})),
            a_message("response", {"part_kind": "text", "content": "做好了"}),
        ]}
        state = read_with(body)
        self.assertEqual(state["clips"], ["clip-1"])
        self.assertTrue(state["running"])
        self.assertIsNone(state["failure"])
        self.assertEqual(state["said"], "做好了")

    def test_the_producer_may_call_the_tool_by_another_name(self):
        # Seen 2026-12-26: Lyria 4 called lyria__generate_song_async, Lyria 3.5 audio__create_song_async.
        for name in ("audio__create_song_async", "audio__create_song", "lyria__generate_song"):
            body = {"messages": [a_message("request", tool_return(
                name, {"status": "success", "clip_id": "clip-2"}))]}
            self.assertEqual(read_with(body)["clips"], ["clip-2"], name)
        # Wrapped in the synthetic result the producer reads back.
        body = {"messages": [a_message("request", tool_return("synthetic__task_result", {
            "tool_name": "audio__create_song_async",
            "result": {"output": {"clip_id": "clip-3"}}}))]}
        self.assertEqual(read_with(body)["clips"], ["clip-3"])

    def test_a_clip_from_a_tool_nobody_knows_is_still_a_clip(self):
        # Paying for a song and then reporting none is the one ending worth guarding against.
        body = {"messages": [a_message("request", tool_return(
            "something__brand_new", {"status": "success", "clip_id": "clip-4"}))]}
        self.assertEqual(read_with(body)["clips"], ["clip-4"])
        # A known song tool still wins when both are there.
        body["messages"].append(a_message("request", tool_return(
            "lyria__generate_song_async", {"clip_id": "clip-5"})))
        self.assertEqual(read_with(body)["clips"], ["clip-5"])

    def test_a_failure_is_read_as_a_failure(self):
        body = {"messages": [a_message("request", tool_return(
            "synthetic__task_result", {"tool_name": "lyria__generate_song_async",
                                       "outcome": "failed", "message": "content policy"}))]}
        self.assertEqual(read_with(body)["failure"], "content policy")

    def test_an_answer_in_another_shape_is_said_to_be_one(self):
        with self.assertRaises(Failure) as caught:
            read_with({"not": "a conversation"})
        self.assertEqual(caught.exception.error["code"], "API_CHANGED")

    def test_a_clip_is_ready_only_when_its_length_and_audio_are_there(self):
        clip = {"id": "clip-1", "title": "小曲", "duration": {"status": "completed", "value": "19.36"},
                "lyrics": {"status": "completed", "value": {"text": "[Instrumental]"}},
                "operation": {"sound_prompt": "piano"},
                "wav_url": api.MEDIA + "/clip-1.wav", "audio_url": api.MEDIA + "/clip-1.m4a"}
        [got] = clips_with({"clips": {"clip-1": clip}}, ["clip-1"])
        self.assertEqual((got["durationSeconds"], got["ready"], got["lyrics"]), (19.36, True, "[Instrumental]"))
        self.assertEqual(api.media_url(got, "wav"), api.MEDIA + "/clip-1.wav")
        self.assertEqual(api.media_url(got, "m4a"), api.MEDIA + "/clip-1.m4a")
        clip["duration"] = {"status": "running"}
        [waiting] = clips_with({"clips": {"clip-1": clip}}, ["clip-1"])
        self.assertFalse(waiting["ready"])
        # A link anywhere but the site's own media host is not followed.
        self.assertEqual(api.media_url({"clipId": "clip-1", "wavUrl": "https://elsewhere.example/x.wav"}, "wav"),
                         api.MEDIA + "/clip-1.wav")

    def test_what_was_granted_is_reported_once_per_kind(self):
        grants = [{"type": "grant", "credits": 500, "at": "2026-12-26T04:19:40Z"},
                  {"type": "daily-free", "credits": 30, "at": "2026-12-26T04:19:19Z"},
                  {"type": "daily-free", "credits": 30, "at": "2026-12-25T04:00:00Z"}]
        self.assertEqual(flowmusic.refill_times(grants), {
            "grant": {"at": "2026-12-26T04:19:40Z", "credits": 500},
            "daily-free": {"at": "2026-12-26T04:19:19Z", "credits": 30}})


class FakeClient:
    """Stands for one session against Flow Music. `plan` says what each call answers."""

    def __init__(self, plan, log, state="notStarted"):
        self.plan = plan
        self.log = log
        self.state = state

    def close(self):
        pass

    def get(self, path, what):
        self.log.append(("GET", path))
        answer = self.plan.get(path.split("?")[0])
        if callable(answer):
            answer = answer()
        if isinstance(answer, Exception):
            raise answer
        return answer

    def post(self, path, body, what, state=None):
        self.log.append(("POST", path, body))
        answer = self.plan.get(path)
        if callable(answer):
            answer = answer(body)
        if isinstance(answer, Exception):
            raise answer
        return answer

    def asking(self, path, body, what):
        was, self.state = self.state, "unknown"
        try:
            return self.post(path, body, what, state="unknown")
        finally:
            self.state = was

    def download(self, url, limit=None):
        self.log.append(("GET", url))
        return self.plan.get("download", b"RIFF" + b"x" * 60)


def read_with(body):
    log = []
    return api.read_conversation(FakeClient({"/mono/conversations/c": body}, log), "c")


def clips_with(body, ids):
    return api.clips(FakeClient({"/clips": body}, []), ids)


def credits_of(credits):
    return {"data": {"credits_remaining": credits, "tokens_remaining": credits * 12},
            "add_token_transactions": [{"type": "daily-free", "credits": 30, "created_at": "2026-12-26T04:19:19Z"}]}


def conversation_with(clip_id="clip-1", failure=None, said="做好了"):
    parts = [{"part_kind": "text", "content": said}]
    if failure:
        parts.append(tool_return("lyria__generate_song_async", {"outcome": "failed", "message": failure}))
    elif clip_id:
        parts.append(tool_return("lyria__generate_song_async", {"status": "success", "clip_id": clip_id}))
    return {"messages": [a_message("response", *parts)]}


def a_clip(ready=True):
    return {"clips": {"clip-1": {"id": "clip-1", "title": "小曲",
                                 "duration": {"status": "completed" if ready else "running", "value": "19.36"},
                                 "lyrics": {"status": "completed", "value": {"text": "[Instrumental]"}},
                                 "wav_url": api.MEDIA + "/clip-1.wav"}}}


def split_conversation(kinds=None, failure=None, said=""):
    content = ({"status": "failed", "message": failure} if failure
               else {"status": "success",
                     "stems": [{"clip_id": "stem-" + kind, "stem_type": kind}
                               for kind in (kinds if kinds is not None else api.STEM_TYPES)]})
    parts = [{"part_kind": "tool-call", "tool_name": api.SPLIT_TOOL, "args": {"clip_id": "clip-1"}},
             tool_return(api.SPLIT_TOOL, content)]
    if said:
        parts.append({"part_kind": "text", "content": said})
    return {"messages": [a_message("response", *parts)]}


def stem_clips(kinds=None):
    return {"clips": {"stem-" + kind: {
        "id": "stem-" + kind, "title": "小曲 - " + kind,
        "duration": {"status": "completed", "value": "19.28"},
        "audio_url": api.MEDIA + "/stem-" + kind + ".m4a",
        "operation": {"op_type": api.SPLIT_TOOL, "source_clip_id": "clip-1"},
    } for kind in (kinds if kinds is not None else api.STEM_TYPES)}}


def split_plan(**more):
    """The four calls a split makes: look the song up, open a conversation, ask, read it back."""
    def answer_clips(body):
        return a_clip() if body["clip_ids"] == ["clip-1"] else stem_clips(
            [one.split("-", 1)[1] for one in body["clip_ids"]])

    return {"/billing/credits": credits_of(100),
            "/clips": answer_clips,
            "/conversation/create": {"conversation_id": "conv-2"},
            "/mono/tool-call": {"job_id": "job-2"},
            "/mono/conversations/conv-2": split_conversation(), **more}


class WorkerTests(unittest.TestCase):
    def setUp(self):
        self.stage = tempfile.TemporaryDirectory()
        self.addCleanup(self.stage.cleanup)
        self.log = []
        # Waiting for the charge to show up is real seconds; offline there is nothing to wait for.
        quick = patch.object(flowmusic, "SETTLE_PAUSE", 0)
        quick.start()
        self.addCleanup(quick.stop)

    def run_worker(self, request, plan, clients=None):
        """`clients` lets a later attempt see a different plan, for a token refused in between."""
        plans = list(clients or [plan])
        told = []

        class StubAccess:
            def __init__(self, vault=None):
                self.calls = 0

            def token(self):
                self.calls += 1
                return "tok"

            def again(self):
                return "tok2"

        def make(token, state="notStarted"):
            return FakeClient(plans.pop(0) if plans else plan, self.log, state)

        with patch.object(flowmusic, "Access", StubAccess), patch.object(api, "Client", make):
            reply = flowmusic.process(request, told.append)
        return reply, told

    def create(self, **more):
        return {"accountId": "personal", "action": "create", "prompt": "安静的钢琴",
                "model": "Lyria 4", "format": "wav", "stagingDir": self.stage.name, **more}

    def remix_plan(self, **changes):
        source = a_clip()["clips"]["clip-1"]
        source.update(author_id="user-a", is_remix_eligible=True, audio_url=api.MEDIA + "/clip-1.m4a")
        source.update(changes)
        result = {**source, "id": "clip-2"}
        balances = iter([credits_of(100), credits_of(100), credits_of(95)])
        return {"/users/me": {"id": "user-a", "is_in_restricted_remix_region": False},
                "/clips": {"clips": {"clip-1": source, "clip-2": result}},
                "/billing/summary": {"events": [
                    {"conversation_id": "conv-1", "type": "producer-usage", "amount": 60},
                    {"conversation_id": "conv-other", "type": "producer-usage", "amount": 120}]},
                "/billing/credits": lambda: next(balances),
                "/conversation/create": {"conversation_id": "conv-1"},
                "/mono/conversation": {"job_id": "job-1"},
                "/mono/conversations/conv-1": conversation_with("clip-2")}

    def test_music_edit_receipt_interval_and_ledger(self):
        for action, options in [("extend", {"addSeconds": 10}), ("replace", {"startSeconds": 3, "endSeconds": 7})]:
            plan = self.remix_plan()
            plan["/users/me"]["is_top_up_available_in_region"] = False
            result = plan["/clips"]["clips"]["clip-2"]
            if action == "extend":
                result["duration"] = {"status": "completed", "value": "29.51"}

            def accept(body):
                call = body["parts"][0]
                plan["/mono/conversations/conv-1"]["messages"].insert(0, {"parts": [call]})
                result["operation"] = {"source_clip_ids": ["clip-1"], "edit_regions": call["args"]["region_edits"]}
                return {"job_id": "fake-job"}

            plan["/mono/conversation"] = accept
            plan["/billing/summary"]["events"][0]["amount"] = 72
            balances = iter([credits_of(100), credits_of(94)])
            plan["/billing/credits"] = lambda: next(balances)
            reply, told = self.run_worker(self.create(action=action, clipId="clip-1", **options), plan)
            self.assertTrue(reply["ok"], reply)
            self.assertEqual(told, ["conv-1"])
            self.assertEqual(reply["result"]["tokensSpent"], 72)
            self.assertEqual(reply["result"]["edit"]["operation"], action)

    def test_music_edit_refuses_or_stays_unknown_and_never_resends(self):
        request = self.create(action="extend", clipId="clip-1", addSeconds=10)
        plan = self.remix_plan()
        reply, told = self.run_worker(request, plan)
        self.assertEqual(reply["error"]["remoteState"], "notStarted")
        self.assertFalse(told)
        plan["/users/me"]["is_top_up_available_in_region"] = False
        plan["/mono/conversation"] = api.Stale()
        reply, told = self.run_worker(request, plan)
        self.assertEqual(reply["error"]["remoteState"], "unknown")
        self.assertEqual(told, ["conv-1"])
        self.assertEqual(sum(row[1] == "/mono/conversation" for row in self.log), 1)

    def test_remix_attaches_only_the_owned_source_and_waits_for_tokens(self):
        plan = self.remix_plan()
        reply, told = self.run_worker(self.create(action="remix", clipId="clip-1"), plan)
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(told, ["conv-1"])
        result = reply["result"]
        self.assertEqual((result["sourceClipId"], result["clipId"]), ("clip-1", "clip-2"))
        self.assertEqual((result["tokensSpent"], result["creditsSpent"]), (60, 5))
        [send] = [row[2] for row in self.log if row[:2] == ("POST", "/mono/conversation")]
        call, returned, prompt = send["parts"]
        self.assertEqual(call["args"]["remix_clip_id"], "clip-1")
        self.assertEqual(call["args"]["reference_clip_ids"], ["clip-1"])
        self.assertEqual(call["args"]["remix_mode"], "full")
        self.assertEqual(call["tool_call_id"], returned["tool_call_id"])
        self.assertEqual(prompt["content"], "安静的钢琴")

    def test_remix_does_not_report_another_songs_charge(self):
        plan = self.remix_plan()
        plan["/billing/credits"] = credits_of(95)
        plan["/billing/summary"] = {"events": []}
        with patch.object(flowmusic, "SETTLE_TRIES", 1):
            reply, _ = self.run_worker(self.create(action="remix", clipId="clip-1"), plan)
        self.assertTrue(reply["ok"], reply)
        self.assertFalse(reply["result"]["creditsSettled"])
        self.assertNotIn("creditsSpent", reply["result"])
        self.assertNotIn("tokensSpent", reply["result"])

    def test_a_remix_is_handed_over_even_when_the_ledger_cannot_be_read(self):
        """By then the song is made and the credits are gone. Dropping it over a reading that
        failed would lose the caller something already paid for, so it comes back unsettled."""
        plan = self.remix_plan()
        plan["/billing/summary"] = api.failed("READ_FAILED", "连不上 Flow Music（改编用量）。", "unknown")
        with patch.object(flowmusic, "SETTLE_TRIES", 1), patch.object(flowmusic, "SETTLE_PAUSE", 0):
            reply, _ = self.run_worker(self.create(action="remix", clipId="clip-1"), plan)
        self.assertTrue(reply["ok"], reply)
        self.assertEqual((reply["result"]["clipId"], reply["result"]["sourceClipId"]), ("clip-2", "clip-1"))
        self.assertFalse(reply["result"]["creditsSettled"])
        self.assertNotIn("tokensSpent", reply["result"])
        self.assertNotIn("creditsSpent", reply["result"])

    def test_part_of_a_ledger_row_is_not_taken_for_the_whole_bill(self):
        """One conversation's usage can be posted in instalments. A first small row read as the
        bill would report a song as having cost a fraction of what it did."""
        plan = self.remix_plan()
        plan["/billing/summary"] = {"events": [
            {"conversation_id": "conv-1", "type": "producer-usage", "amount": 12}]}
        with patch.object(flowmusic, "SETTLE_TRIES", 1), patch.object(flowmusic, "SETTLE_PAUSE", 0):
            reply, _ = self.run_worker(self.create(action="remix", clipId="clip-1"), plan)
        self.assertTrue(reply["ok"], reply)
        self.assertFalse(reply["result"]["creditsSettled"])
        self.assertNotIn("creditsSpent", reply["result"])

    def test_a_remix_that_cannot_be_saved_names_the_song_and_the_conversation(self):
        """Both numbers, because both are what the caller is told to read the work back by."""
        plan = self.remix_plan()
        plan["download"] = b""
        reply, _ = self.run_worker(self.create(action="remix", clipId="clip-1"), plan)
        self.assertEqual(reply["error"]["code"], "DOWNLOAD_FAILED")
        for number in ("clip-2", "conv-1"):
            self.assertIn(number, reply["error"]["message"])

    def test_a_producer_that_only_asked_back_is_quoted(self):
        """A remix is answered the same way a new song is: with what the producer actually said,
        rather than with a bare timeout that leaves the caller nothing to go on."""
        plan = self.remix_plan()
        plan["/mono/conversations/conv-1"] = {
            "messages": [a_message("response", {"part_kind": "text", "content": "你想要什么风格？"})]}
        reply, _ = self.run_worker(self.create(action="remix", clipId="clip-1", waitSeconds=0), plan)
        self.assertEqual(reply["error"]["code"], "NO_SONG")
        self.assertEqual(reply["error"]["remoteState"], "completed")
        for words in ("你想要什么风格？", "conv-1"):
            self.assertIn(words, reply["error"]["message"])

    def test_remix_refuses_before_sending(self):
        for plan, code in ((self.remix_plan(author_id="user-b"), "CLIP_NOT_FOUND"),
                           (self.remix_plan(is_remix_eligible=False), "REMIX_UNAVAILABLE"),
                           ({**self.remix_plan(), "/billing/credits": credits_of(4)}, "CREDITS_EXHAUSTED")):
            reply, told = self.run_worker(self.create(action="remix", clipId="clip-1"), plan)
            self.assertEqual(reply["error"]["code"], code)
            self.assertEqual(told, [])

    def test_remix_does_not_resend_on_refused_token(self):
        plan = self.remix_plan()
        plan["/mono/conversation"] = api.Stale()
        reply, told = self.run_worker(self.create(action="remix", clipId="clip-1"), plan)
        self.assertEqual(reply["error"]["remoteState"], "unknown")
        self.assertEqual(told, ["conv-1"])

    def test_remix_readback_excludes_the_source(self):
        parts = api.remix_parts(self.remix_plan()["/clips"]["clips"]["clip-1"])
        body = conversation_with()
        body["messages"].append(a_message("request", *parts))
        self.assertEqual(read_with(body)["clips"], [])
        body["messages"].extend(conversation_with("clip-2")["messages"])
        self.assertEqual(read_with(body)["clips"], ["clip-2"])

    def test_a_song_is_made_once_and_reports_what_it_cost(self):
        answers = iter([credits_of(100), credits_of(95)])
        plan = {"/billing/credits": lambda: next(answers),
                "/conversation/create": {"conversation_id": "conv-1"},
                "/mono/conversation": {"job_id": "job-1"},
                "/mono/conversations/conv-1": conversation_with(),
                "/clips": a_clip()}
        reply, told = self.run_worker(self.create(), plan)
        self.assertTrue(reply["ok"], reply)
        result = reply["result"]
        self.assertEqual(result["clipId"], "clip-1")
        self.assertEqual(result["conversationId"], "conv-1")
        self.assertEqual(result["creditsSpent"], 5)
        self.assertEqual(result["creditsLeft"], 95)
        self.assertEqual(result["durationSeconds"], 19.36)
        self.assertEqual(result["format"], "wav")
        self.assertEqual(result["lastRefills"]["daily-free"]["credits"], 30)
        saved = Path(self.stage.name, result["file"]["name"])
        self.assertEqual(saved.stat().st_size, result["file"]["sizeBytes"])
        self.assertEqual(told, ["conv-1"])
        self.assertEqual(sum(1 for call in self.log if call[:2] == ("POST", "/mono/conversation")), 1)
        # The prompt went out as it was given, with the model the site names.
        [send] = [call[2] for call in self.log if call[:2] == ("POST", "/mono/conversation")]
        self.assertEqual(send["parts"][0]["content"], "安静的钢琴")
        self.assertEqual(send["client_context"]["selected_model"], "Lyria 4")
        self.assertEqual(send["conversation_id"], "conv-1")

    def test_what_it_cost_is_waited_for_rather_than_reported_as_nothing(self):
        # Flow Music takes the credits off a few seconds after the song is there.
        answers = iter([credits_of(100), credits_of(100), credits_of(100), credits_of(95)])
        plan = {"/billing/credits": lambda: next(answers),
                "/conversation/create": {"conversation_id": "conv-1"},
                "/mono/conversation": {"job_id": "job-1"},
                "/mono/conversations/conv-1": conversation_with(),
                "/clips": a_clip()}
        with patch.object(flowmusic, "SETTLE_PAUSE", 0):
            reply, _ = self.run_worker(self.create(), plan)
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(reply["result"]["creditsSpent"], 5)
        self.assertEqual(reply["result"]["creditsLeft"], 95)
        self.assertNotIn("creditsSettled", reply["result"])

    def test_a_charge_that_never_shows_up_is_said_to_be_unsettled(self):
        plan = {"/billing/credits": credits_of(100),
                "/conversation/create": {"conversation_id": "conv-1"},
                "/mono/conversation": {"job_id": "job-1"},
                "/mono/conversations/conv-1": conversation_with(),
                "/clips": a_clip()}
        with patch.object(flowmusic, "SETTLE_PAUSE", 0), patch.object(flowmusic, "SETTLE_TRIES", 2):
            reply, _ = self.run_worker(self.create(), plan)
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(reply["result"]["creditsSpent"], 0)
        self.assertIs(reply["result"]["creditsSettled"], False)

    def test_too_few_credits_is_refused_before_anything_is_sent(self):
        plan = {"/billing/credits": credits_of(4),
                "/conversation/create": {"conversation_id": "conv-1"},
                "/mono/conversation": {"job_id": "job-1"}}
        reply, told = self.run_worker(self.create(), plan)
        self.assertEqual(reply["error"]["code"], "CREDITS_EXHAUSTED")
        self.assertEqual(reply["error"]["remoteState"], "notStarted")
        self.assertIn("4", reply["error"]["message"])
        self.assertEqual(told, [])
        self.assertEqual([call for call in self.log if call[0] == "POST"], [])

    def test_the_conversation_is_named_before_the_prompt_goes(self):
        """So that a send that breaks off still leaves something to read the song back by."""
        plan = {"/billing/credits": credits_of(100),
                "/conversation/create": {"conversation_id": "conv-1"},
                "/mono/conversation": api.failed("RATE_LIMITED", "限流", "unknown")}
        reply, told = self.run_worker(self.create(), plan)
        self.assertFalse(reply["ok"])
        self.assertEqual(told, ["conv-1"])

    def test_a_token_refused_in_the_middle_does_not_send_a_second_prompt(self):
        answers = iter([credits_of(100), credits_of(95)])
        sending = {"/billing/credits": lambda: next(answers),
                   "/conversation/create": {"conversation_id": "conv-1"},
                   "/mono/conversation": {"job_id": "job-1"},
                   # The first read after sending is refused: the token, not the request.
                   "/mono/conversations/conv-1": api.Stale()}
        reading = {"/billing/credits": lambda: next(answers),
                   "/mono/conversations/conv-1": conversation_with(),
                   "/clips": a_clip()}
        reply, told = self.run_worker(self.create(), sending, clients=[sending, reading])
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(sum(1 for call in self.log if call[:2] == ("POST", "/mono/conversation")), 1)
        self.assertEqual(told, ["conv-1"])

    def test_a_producer_that_only_talks_is_not_a_song(self):
        plan = {"/billing/credits": credits_of(100),
                "/conversation/create": {"conversation_id": "conv-1"},
                "/mono/conversation": {"job_id": "job-1"},
                "/mono/conversations/conv-1": conversation_with(clip_id=None, said="你想要什么风格？")}
        reply, _ = self.run_worker(self.create(waitSeconds=0), plan)
        self.assertEqual(reply["error"]["code"], "NO_SONG")
        self.assertEqual(reply["error"]["remoteState"], "completed")
        self.assertIn("你想要什么风格？", reply["error"]["message"])

    def test_a_failure_is_told_apart_from_a_wait(self):
        plan = {"/billing/credits": credits_of(100),
                "/conversation/create": {"conversation_id": "conv-1"},
                "/mono/conversation": {"job_id": "job-1"},
                "/mono/conversations/conv-1": conversation_with(failure="content policy")}
        reply, _ = self.run_worker(self.create(), plan)
        self.assertEqual(reply["error"]["code"], "GENERATION_FAILED")
        self.assertEqual(reply["error"]["remoteState"], "completed")

    def test_a_song_still_being_made_when_the_time_is_up_stays_unknown(self):
        plan = {"/billing/credits": credits_of(100),
                "/conversation/create": {"conversation_id": "conv-1"},
                "/mono/conversation": {"job_id": "job-1"},
                "/mono/conversations/conv-1": conversation_with(),
                "/clips": a_clip(ready=False)}
        reply, _ = self.run_worker(self.create(waitSeconds=0), plan)
        self.assertEqual(reply["error"]["code"], "REPLY_TIMEOUT")
        self.assertEqual(reply["error"]["remoteState"], "unknown")
        self.assertIn("clip-1", reply["error"]["message"])

    def test_a_song_that_cannot_be_downloaded_still_says_where_it_is(self):
        plan = {"/billing/credits": credits_of(100),
                "/conversation/create": {"conversation_id": "conv-1"},
                "/mono/conversation": {"job_id": "job-1"},
                "/mono/conversations/conv-1": conversation_with(),
                "/clips": a_clip(), "download": None}
        reply, _ = self.run_worker(self.create(), plan)
        self.assertEqual(reply["error"]["code"], "DOWNLOAD_FAILED")
        self.assertEqual(reply["error"]["remoteState"], "completed")
        self.assertIn("clip-1", reply["error"]["message"])

    def test_reading_a_song_back_sends_nothing(self):
        plan = {"/clips": a_clip(), "/billing/credits": credits_of(95)}
        reply, told = self.run_worker({"accountId": "personal", "action": "get", "clipId": "clip-1",
                                       "format": "m4a", "stagingDir": self.stage.name}, plan)
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(reply["result"]["clipId"], "clip-1")
        self.assertEqual(reply["result"]["creditsLeft"], 95)
        self.assertEqual(told, [])
        self.assertEqual([call[1] for call in self.log if call[0] == "POST"], ["/clips"])

    def test_a_number_nobody_knows_is_said_so(self):
        reply, _ = self.run_worker({"accountId": "personal", "action": "get", "clipId": "clip-9",
                                    "format": "wav", "stagingDir": self.stage.name},
                                   {"/clips": {"clips": {}}})
        self.assertEqual(reply["error"]["code"], "CLIP_NOT_FOUND")

    def stems(self, **more):
        return {"accountId": "personal", "action": "stems", "clipId": "clip-1",
                "model": "Lyria 4", "stagingDir": self.stage.name, **more}

    def test_a_split_is_asked_for_once_and_costs_nothing(self):
        reply, told = self.run_worker(self.stems(), split_plan())
        self.assertTrue(reply["ok"], reply)
        result = reply["result"]
        self.assertEqual(result["conversationId"], "conv-2")
        self.assertEqual(result["sourceClipId"], "clip-1")
        self.assertEqual(result["sourceTitle"], "小曲")
        self.assertEqual([stem["stemType"] for stem in result["stems"]], list(api.STEM_TYPES))
        self.assertTrue(all(stem["format"] == "m4a" for stem in result["stems"]))
        self.assertEqual(result["creditsSpent"], 0)
        self.assertEqual(result["creditsLeft"], 100)
        for stem in result["stems"]:
            self.assertTrue((Path(self.stage.name) / stem["file"]["name"]).is_file())
        # The conversation is named before the call that may leave this machine.
        self.assertEqual(told, ["conv-2"])
        sent = [call for call in self.log if call[0] == "POST" and call[1] == "/mono/tool-call"]
        self.assertEqual(len(sent), 1)
        part = sent[0][2]["part"]
        self.assertEqual(part["tool_name"], api.SPLIT_TOOL)
        self.assertEqual(part["args"], {"clip_id": "clip-1"})
        self.assertEqual(part["part_kind"], "tool-call")
        # Only the tracks' own audio is fetched, and only as M4A.
        pulled = [call[1] for call in self.log if call[1].startswith(api.MEDIA)]
        self.assertTrue(all(one.endswith(".m4a") for one in pulled), pulled)

    def test_a_song_this_account_cannot_see_is_refused_before_the_split_goes(self):
        reply, told = self.run_worker(self.stems(), split_plan(**{"/clips": {"clips": {}}}))
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"]["code"], "CLIP_NOT_FOUND")
        self.assertEqual(reply["error"]["remoteState"], "notStarted")
        self.assertEqual(told, [])
        self.assertEqual([call for call in self.log if call[1] == "/mono/tool-call"], [])

    def test_only_the_tracks_that_were_asked_for_are_taken(self):
        reply, _ = self.run_worker(self.stems(tracks=["bass", "vocals"]), split_plan())
        self.assertEqual([stem["stemType"] for stem in reply["result"]["stems"]], ["bass", "vocals"])
        self.assertEqual(len([call for call in self.log if call[1].startswith(api.MEDIA)]), 2)

    def test_a_conversation_split_twice_gives_only_the_newer_four(self):
        """Two files of one name would overwrite each other, so only the last answer counts."""
        older = [{"clip_id": "old-" + kind, "stem_type": kind} for kind in api.STEM_TYPES]
        newer = [{"clip_id": "stem-" + kind, "stem_type": kind} for kind in api.STEM_TYPES]
        talk = {"messages": [a_message("response",
                                       tool_return(api.SPLIT_TOOL, {"status": "success", "stems": older}),
                                       tool_return(api.SPLIT_TOOL, {"status": "success", "stems": newer}))]}
        reply, _ = self.run_worker(
            {"accountId": "personal", "action": "stems", "conversationId": "conv-2",
             "stagingDir": self.stage.name},
            split_plan(**{"/mono/conversations/conv-2": talk}))
        self.assertTrue(reply["ok"], reply)
        self.assertEqual([stem["clipId"] for stem in reply["result"]["stems"]],
                         ["stem-" + kind for kind in api.STEM_TYPES])
        self.assertEqual(len({stem["file"]["name"] for stem in reply["result"]["stems"]}), 4)

    def test_tracks_deleted_after_an_earlier_split_are_said_to_be_gone(self):
        """Flow Music keeps one split per song, so deleted tracks never come back."""
        def answer_clips(body):
            return a_clip() if body["clip_ids"] == ["clip-1"] else {
                "clips": {one: {"id": one, "deleted_at": "2026-12-26T10:39:57.119305Z"}
                          for one in body["clip_ids"]}}

        reply, _ = self.run_worker(self.stems(), split_plan(**{"/clips": answer_clips}))
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"]["code"], "NO_STEMS")
        self.assertEqual(reply["error"]["remoteState"], "completed")
        self.assertIn("已经删掉", reply["error"]["message"])
        # Nothing was downloaded for a track that is not there.
        self.assertEqual([call for call in self.log if call[1].startswith(api.MEDIA)], [])

    def test_a_track_that_was_not_made_is_said_so(self):
        reply, _ = self.run_worker(self.stems(tracks=["bass"]),
                                   split_plan(**{"/mono/conversations/conv-2": split_conversation(["vocals"])}))
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"]["code"], "NO_STEMS")
        self.assertEqual(reply["error"]["remoteState"], "completed")

    def test_a_split_still_running_when_the_time_is_up_stays_unknown(self):
        reply, _ = self.run_worker(
            self.stems(waitSeconds=60),
            split_plan(**{"/mono/conversations/conv-2": split_conversation([], said="在拆了")}))
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"]["code"], "SPLIT_TIMEOUT")
        self.assertEqual(reply["error"]["remoteState"], "unknown")
        self.assertIn("conv-2", reply["error"]["message"])
        self.assertIn("不要重发", reply["error"]["message"])

    def test_a_split_that_failed_is_told_apart_from_a_wait(self):
        reply, _ = self.run_worker(
            self.stems(),
            split_plan(**{"/mono/conversations/conv-2": split_conversation(failure="拆不开")}))
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"]["code"], "SPLIT_FAILED")
        self.assertEqual(reply["error"]["remoteState"], "completed")

    def test_reading_a_split_back_sends_nothing(self):
        reply, told = self.run_worker(
            {"accountId": "personal", "action": "stems", "conversationId": "conv-2",
             "stagingDir": self.stage.name}, split_plan())
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(len(reply["result"]["stems"]), 4)
        self.assertNotIn("creditsSpent", reply["result"])
        self.assertEqual(told, [])
        self.assertEqual([call for call in self.log
                          if call[0] == "POST" and call[1] != "/clips"], [])

    def test_the_balance_on_its_own_sends_nothing(self):
        plan = {"/billing/credits": credits_of(10520),
                "/billing/subscription": {"data": {"subscription_tier": "plus"}},
                "/models": {"models": [{"public_name": "Lyria 4"}, {"public_name": "Lyria 3.5"}]}}
        reply, _ = self.run_worker({"accountId": "personal", "action": "quota"}, plan)
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(reply["result"]["credits"], 10520)
        self.assertEqual(reply["result"]["tier"], "plus")
        self.assertEqual(reply["result"]["models"], ["Lyria 4", "Lyria 3.5"])
        self.assertEqual(reply["result"]["songCredits"], api.SONG_CREDITS)
        self.assertEqual([call for call in self.log if call[0] == "POST"], [])

    def test_a_request_that_makes_no_sense_is_refused(self):
        for request in (None, {}, {"accountId": "personal"},
                        {"accountId": "personal", "action": "create", "prompt": "x", "model": "Lyria 9",
                         "format": "wav", "stagingDir": self.stage.name},
                        {"accountId": "personal", "action": "create", "prompt": "x", "model": "Lyria 4",
                         "format": "flac", "stagingDir": self.stage.name},
                        {"accountId": "personal", "action": "get", "format": "wav",
                         "stagingDir": self.stage.name},
                        {"accountId": "personal", "action": "stems", "stagingDir": self.stage.name},
                        {"accountId": "personal", "action": "stems", "clipId": "clip-1",
                         "model": "Lyria 9", "stagingDir": self.stage.name},
                        {"accountId": "personal", "action": "dance"}):
            reply, _ = self.run_worker(request, {})
            self.assertFalse(reply["ok"], request)
            self.assertEqual(reply["error"]["code"], "INVALID_REQUEST", request)

    def test_nothing_may_say_it_was_never_sent_once_it_has_been(self):
        reply = flowmusic.process({"accountId": "x"}, lambda conversation: None)
        self.assertEqual(reply["error"]["remoteState"], "notStarted")

        def sent_then_broken(request, announce):
            announce("conv-1")
            raise Failure("LOGIN_REQUIRED", "x")

        with patch.object(flowmusic, "handle", sent_then_broken):
            reply = flowmusic.process({"accountId": "x"}, lambda conversation: None)
        self.assertEqual(reply["error"]["remoteState"], "unknown")

    def test_the_process_speaks_one_line_in_and_one_out(self):
        import subprocess
        out = subprocess.run([sys.executable, "-I", str(Path(__file__).resolve().parent / "flowmusic.py")],
                             input=b"not json\n", capture_output=True, timeout=120)
        self.assertEqual(out.returncode, 0)
        reply = json.loads(out.stdout.decode().strip().splitlines()[-1])
        self.assertEqual(reply["error"]["code"], "INVALID_REQUEST")
        self.assertEqual(reply["error"]["remoteState"], "notStarted")


if __name__ == "__main__":
    unittest.main()
