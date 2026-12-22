"""Settling lost submissions: the real pinned SDK over a synthetic Google, no network."""

import asyncio
import json
import os
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from curl_cffi.requests import AsyncSession
from gemini_webapi.constants import Endpoint, GRPC

sys.path.insert(0, str(Path(__file__).resolve().parent))
import reconcile
import sdk_bridge
import test_worker
import worker
from features import canvas
from test_media import HTML, canvas_candidate
from test_worker import Response, Wire
from vault import Vault, digest

PROMPT = "做一个计数器"
SENT = canvas.prompt(dict(kind="app", prompt=PROMPT))


class ReconcileWire(Wire):
    """`chats` maps a conversation to (last activity, turns); turns are (text, sent at, candidate)."""

    def __init__(self):
        super().__init__()
        self.chats, self.read, self.more = {}, [], None

    async def request(self, method, url, **kwargs):
        rpc = kwargs.get("params", {}).get("rpcids")
        if url == Endpoint.GENERATE:
            raise AssertionError("reconciliation must never send")
        if url != Endpoint.BATCH_EXEC or rpc not in ("MaZiqc", GRPC.LIST_CONVERSATION_TURNS):
            return await super().request(method, url, **kwargs)
        payload = json.loads(json.loads(kwargs["data"]["f.req"])[0][0][1])
        if rpc == "MaZiqc":
            pinned = payload[2][0]
            rows = [] if pinned else sorted(([cid, "private title", None, None, None, [stamp, 0]]
                                             for cid, (stamp, _) in self.chats.items()), key=lambda r: -r[5][0])
            body = [None, None if pinned else self.more, rows]
        else:
            cid = payload[0]
            self.read.append(cid)
            body = [[[[cid, f"r_{n}"], None, [[text]], [[candidate]], [stamp, 0]]
                     for n, (text, stamp, candidate) in enumerate(self.chats[cid][1])]]
        return Response(json.dumps([["wrb.fr", rpc, json.dumps(body)]]))


class Fixture(unittest.TestCase):
    enroll = test_worker.DirectTests.enroll

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.enterContext(patch.dict(os.environ, GAM_HOME=tmp.name, GEMINI_COOKIE_PATH=tmp.name))
        self.wire = ReconcileWire()
        self.enterContext(patch.object(AsyncSession, "request", self.wire.request))
        self.state = self.enroll("alpha")


class ReconcileTests(Fixture):
    def setUp(self):
        super().setUp()
        self.sent = int(time.time()) - 1200
        self.vault = Vault("alpha")
        with self.vault.locked():
            state = self.vault.load()
            state["pending"] = digest("lost")
            state["podcasts"] = {"r_audio": dict(cid="c_research")}
            state["chats"]["c_own"] = ["c_own", "r", "rc", *([None] * 6), ""]
            self.vault.save(state)

    def look(self, action="canvas", request=None, **fields):
        stage = self.home / "direct" / "staging" / f"s{time.monotonic_ns()}"
        stage.mkdir(parents=True)
        request = dict(dict(operation="create", kind="app", prompt=PROMPT, requestId="lost"), **(request or {}))
        return worker.process(dict(action="reconcile", accountId="alpha", expectedIdentity=self.state["identity"],
                                   stagingDir=str(stage), input=dict(dict(
                                       operation="read", action=action, request=request,
                                       attemptedAt=self.sent * 1000), **fields)))

    def pending(self):
        return self.vault.load()["pending"]

    def test_finished_reply_is_found_by_its_message_and_fetched(self):
        self.wire.chats = {
            "c_other": (self.sent + 60, [("我自己的问题", self.sent + 60, canvas_candidate(1, HTML))]),
            "c_lost": (self.sent + 2, [(SENT, self.sent + 2, canvas_candidate(1, HTML))]),
            "c_own": (self.sent + 5, [(SENT, self.sent + 5, canvas_candidate(1, HTML))]),
            "c_old": (self.sent - 500, [(SENT, self.sent - 500, canvas_candidate(1, HTML))])}
        reply = self.look()
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(reply["result"]["outcome"], "done")
        self.assertEqual(reply["result"]["reply"]["externalConversationId"], "c_lost")
        self.assertEqual(reply["result"]["reply"]["state"], "done")
        self.assertNotIn("我自己的问题", json.dumps(reply, ensure_ascii=False))
        # Neither a conversation of another request nor one from before is opened.
        self.assertEqual(sorted(set(self.wire.read)), ["c_lost", "c_other"])
        self.assertIsNone(self.pending())
        state = self.vault.load()
        self.assertTrue(state["requests"][digest("lost")])
        self.assertEqual(state["media"]["c_lost"]["tool"], "gemini.canvas")
        # The same look again, after the caller lost the answer, finds it again.
        self.assertEqual(self.look()["result"]["reply"]["externalConversationId"], "c_lost")

    def test_no_trace_counts_only_when_the_whole_period_was_seen(self):
        self.wire.chats = {"c_old": (self.sent - 500, [])}
        self.assertEqual(self.look()["result"], dict(outcome="absent", complete=True))
        # A conversation Google has not stored yet may be the one.
        self.wire.chats["c_new"] = (self.sent + 1, [])
        self.assertEqual(self.look()["result"], dict(outcome="absent", complete=False))
        # A list that goes on past what was read proves nothing either.
        self.wire.chats = {"c_x": (self.sent + 90, [("别的", self.sent + 90, canvas_candidate(1, HTML))])}
        self.wire.more = "next-page"
        self.assertEqual(self.look()["result"], dict(outcome="absent", complete=False))
        # Nor does a new message from the very moment of the submission, whatever it says.
        self.wire.more = None
        self.wire.chats = {"c_x": (self.sent + 9, [("别的", self.sent + 9, canvas_candidate(1, HTML))])}
        self.assertEqual(self.look()["error"]["code"], "LOOKALIKE")
        self.assertEqual(self.pending(), digest("lost"))

    def test_a_conversation_another_request_opened_is_not_taken_for_this_one(self):
        with self.vault.locked():
            state = self.vault.load()
            state["opened"] = {"c_open": digest("other")}  # same text, its reply still arriving or lost
            self.vault.save(state)
        self.wire.chats = {"c_open": (self.sent + 2, [(SENT, self.sent + 2, canvas_candidate(1, HTML))])}
        self.assertEqual(self.look()["result"], dict(outcome="absent", complete=True))
        self.assertEqual(self.wire.read, [])

    def test_unfinished_ambiguous_and_never_sent(self):
        running = canvas_candidate(1, HTML)
        running[8] = [1]
        self.wire.chats = {"c_a": (self.sent, [(SENT, self.sent, running)])}
        self.assertEqual(self.look()["result"], dict(outcome="running"))
        self.wire.chats["c_b"] = (self.sent, [(SENT, self.sent, running)])
        self.assertEqual(self.look()["error"]["code"], "AMBIGUOUS")
        self.assertEqual(self.pending(), digest("lost"))
        self.assertEqual(self.look(request=dict(requestId="never"))["result"], dict(outcome="unsent"))

    def test_chat_reply_and_a_reply_without_the_file(self):
        self.wire.chats = {"c_new": (self.sent, [("你好\n 吗", self.sent, test_worker.candidate(1))])}
        found = self.look("chat", dict(operation="new", prompt="你好 吗"))["result"]
        self.assertEqual(found["reply"]["turnId"], "rc_1")
        self.assertTrue(found["reply"]["text"])
        self.assertEqual(self.vault.load()["chats"]["c_new"][:3], ["c_new", "r_0", "rc_1"])
        with self.vault.locked():
            state = self.vault.load()
            state["pending"] = digest("two")
            self.vault.save(state)
        plain = test_worker.candidate(1) + [None] * 9
        plain[8] = [2]
        self.wire.chats = {"c_two": (self.sent, [(SENT, self.sent, plain)])}
        found = self.look(request=dict(requestId="two"))["result"]
        self.assertEqual((found["outcome"], found["reply"]["state"]), ("done", "failed"))
        self.assertIsNone(self.pending())

    def test_the_same_words_sent_moments_earlier_are_not_the_answer(self):
        self.wire.chats = {"c_own": (self.sent, [("继续", self.sent - 20, test_worker.candidate(1))])}
        request = dict(operation="continue", prompt="继续", expectedTurnId="rc_1")
        look = lambda: self.look("chat", request, externalConversationId="c_own")["result"]
        self.assertEqual(look(), dict(outcome="absent", complete=True))
        self.assertEqual(self.pending(), digest("lost"))
        self.wire.chats["c_own"][1].insert(0, ("继续", self.sent + 1, test_worker.candidate(2)))
        self.assertEqual(look()["reply"]["turnId"], "rc_2")

    def test_research_is_not_held_up_by_the_marker_of_a_later_request(self):
        with self.vault.locked():
            state = self.vault.load()
            state["requests"][digest("early")], state["pending"] = True, digest("later")
            state["research"] = {"c_r": dict(key=digest("early"), stage="planned")}
            self.vault.save(state)

        async def read(*args):
            return dict(externalConversationId="c_r", researchState="awaitingConfirmation")

        with patch.object(reconcile.research, "read", read):
            reply = self.look("research", dict(operation="plan", requestId="early"))
        self.assertEqual(reply["result"]["outcome"], "done", reply)
        self.assertEqual(self.pending(), digest("later"))

    def test_a_reminder_at_another_time_is_reported_never_taken_for_missing(self):
        when = dict(date=[2026, 12, 30], time=[9, 0], timeZone="Asia/Shanghai", epoch=1798592400)
        task = ["t-1", "喝水", None, None, None, None, "America/New_York", "p", None, 1, None, "c_task", None, [1798639200]]
        def prepare(**fields):
            with self.vault.locked():
                state = self.vault.load()
                state["pending"] = digest("lost")
                state["scheduleCreate"] = dict(key=digest("lost"), before=[], when=when, **fields)
                self.vault.save(state)
        async def listing(client):
            return [task]
        with patch.object(reconcile.schedule, "listing", listing):
            prepare()
            self.assertEqual(self.look("schedule")["error"]["code"], "LOOKALIKE")
            self.assertEqual(self.pending(), digest("lost"))
            prepare(cid="c_task")
            self.assertEqual(self.look("schedule")["result"], dict(outcome="done", reply=dict(state="mistimed")))
            self.assertIsNone(self.pending())
            task[6], task[13] = when["timeZone"], [when["epoch"]]
            prepare()
            self.assertEqual(self.look("schedule")["result"]["reply"]["taskState"], "active")

    def test_release_is_local_and_only_a_person_clears_an_older_marker(self):
        def release(request_id, **fields):
            return worker.process(dict(action="reconcile", accountId="alpha", expectedIdentity=self.state["identity"],
                                       input=dict(operation="release", request=dict(requestId=request_id), **fields)))
        calls = len(self.wire.calls)
        self.assertTrue(release("other")["ok"])
        self.assertEqual(self.pending(), digest("lost"))
        self.assertTrue(release("other", confirmed=True)["ok"])
        self.assertIsNone(self.pending())
        self.assertEqual(len(self.wire.calls), calls)


class TimeLimitTests(Fixture):
    def test_a_stuck_check_ends_quickly_as_not_started(self):
        async def stuck(client, **kwargs):
            await asyncio.sleep(30)
        with (patch.object(sdk_bridge.DirectClient, "init", stuck),
              patch.dict(worker.PREPARE, probe=.2)):
            started = time.monotonic()
            reply = worker.process(dict(action="probe", accountId="alpha"))
        self.assertEqual((reply["error"]["code"], reply["error"]["remoteState"]), ("SDK_TIMEOUT", "notStarted"))
        self.assertLess(time.monotonic() - started, 5)


class HangUpTests(unittest.TestCase):
    def test_a_time_limit_does_not_wait_for_google_to_end_the_reply(self):
        async def main():
            async def serve(reader, writer):
                await reader.readuntil(b"\r\n\r\n")
                writer.write(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n")
                await writer.drain()
                await asyncio.sleep(20)
            server = await asyncio.start_server(serve, "127.0.0.1", 0)
            url = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}/"
            started = time.monotonic()
            with patch.object(sdk_bridge, "Endpoint", types.SimpleNamespace(
                    GENERATE=url, UPLOAD="u", INIT="i", BATCH_EXEC="b")):
                async with sdk_bridge.BoundSession(trust_env=False) as session:
                    session.cookies.set("__Secure-1PSID", "fixture", domain=".google.com", secure=True)
                    session.before_post, session.deadline = lambda: None, lambda: None
                    with self.assertRaises(TimeoutError):
                        async with asyncio.timeout(.5):
                            async with session.stream("POST", url, data=b"x") as response:
                                async for _ in response.aiter_content():
                                    pass
            elapsed = time.monotonic() - started
            server.close()
            return elapsed
        self.assertLess(asyncio.run(main(), loop_factory=asyncio.SelectorEventLoop), 5)


if __name__ == "__main__":
    unittest.main()
