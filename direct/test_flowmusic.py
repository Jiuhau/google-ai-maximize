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
from vault import Failure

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
