"""Offline search and file analysis tests: synthetic HTTP below the real pinned SDK."""

import base64
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from curl_cffi.requests import AsyncSession
from gemini_webapi import GeminiClient
from gemini_webapi.constants import Endpoint

import media
import test_worker
from test_worker import Response, Wire, worker
from vault import Vault

PNG = b"\x89PNG\r\n\x1a\n" + b"\0\0\0\rIHDR" + bytes(17)


def attachment(content=PNG, name="shot.png"):
    return dict(name=name, data=base64.b64encode(content).decode())


class FindWire(Wire):
    def __init__(self):
        super().__init__()
        self.uploads = []
        self.sent = []
        self.natives = []  # (whole message, headers) of every generation request
        self.upload_status = 200
        self.after_upload = None
        self.cited = True
        self.web = False  # the shape Gemini Apps actually sent: fields 2 and 37

    async def request(self, method, url, **kwargs):
        if url == Endpoint.UPLOAD:
            assert method == "POST" and kwargs["allow_redirects"] is False
            self.uploads.append(kwargs["headers"])
            response = Response("/contrib_service/ttl_1d/fixture")
            response.status_code = self.upload_status
            self.mode = self.after_upload or self.mode
            return response
        if url != Endpoint.GENERATE:
            return await super().request(method, url, **kwargs)
        native = json.loads(json.loads(kwargs["data"]["f.req"])[1])
        self.sent.append(native[0])
        self.natives.append((native, kwargs["headers"]))
        response = await super().request(method, url, **kwargs)
        if self.mode == "limit":
            frame = json.dumps([["wrb.fr", None, None, None, None, [None, None, [[None, [1037]]]]]])
            return Response(f"{len(frame) + 1}\n{frame}")
        if self.web:
            return self.published(response)
        if not self.cited:
            return response
        rows = json.loads(response.text.split("\n", 1)[1])
        body = json.loads(rows[0][2])
        source = [None, None, None, [[None, "https://a.example/1", "来源一"]]]
        rich = [None] * 43 + [[[[" [cite: 1]"], [source]]]]
        native_candidate = body[4][0] + [None] * 4
        native_candidate[1] = ["版本是 26H1。 [cite: 1]"]
        native_candidate[12] = rich
        body[4] = [native_candidate]
        rows[0][2] = json.dumps(body)
        frame = json.dumps(rows)
        return Response(f"{len(frame) + 1}\n{frame}")


    def published(self, response):
        rows = json.loads(response.text.split("\n", 1)[1])
        body = json.loads(rows[0][2])
        reply = body[4][0] + [None] * 29
        reply[1] = ["版本是 **26H2**。"]
        page = ["https://a.example/1#:~:text=x", "版本信息", "https://icon.example/f", "摘要"]
        unsafe = ["javascript:alert(1)", "坏链接"]
        if self.cited:
            reply[2] = [None, [[["版本是 **26H2**。", None, None, [[0, 20]]], [1], [page, unsafe]],
                               [["不在回答里的话"], [1], [page]]]]
        visited = [["https://icon.example/f", "https://b.example/2", None],
                   ["https://icon.example/f", "https://u:p@c.example", "带口令"]]
        reply[37] = [None, [[[], "已搜索网络", "Google Search", None, [], "", "", visited]]]
        body[4] = [reply]
        rows[0][2] = json.dumps(body)
        frame = json.dumps(rows)
        return Response(f"{len(frame) + 1}\n{frame}")


class AskTests(unittest.TestCase):
    enroll = test_worker.DirectTests.enroll

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.enterContext(patch.dict(os.environ, GAM_HOME=tmp.name, GEMINI_COOKIE_PATH=tmp.name))
        self.wire = FindWire()
        self.enterContext(patch.object(AsyncSession, "request", self.wire.request))
        self.state = self.enroll("alpha")

    def call(self, action, **data):
        return worker.process(dict(action=action, accountId="alpha", input=data,
                                   expectedIdentity=self.state["identity"]))

    def search(self, request_id="one"):
        return self.call("search", operation="search", prompt="问题", requestId=request_id)

    def analyze(self, request_id="one", file=None, **data):
        data.setdefault("operation", "analyze")
        return self.call("analyze", prompt="图里写了什么", requestId=request_id,
                         file=file or attachment(), **data)

    def follow(self, request_id="two", file=None, cid="c_test", turn="rc_1"):
        return self.analyze(request_id, file, operation="followUp",
                            externalConversationId=cid, expectedTurnId=turn)

    def saved(self):
        return Vault("alpha").load()

    def test_probe_lists_both(self):
        result = worker.process(dict(action="probe", accountId="alpha", input=None))["result"]
        self.assertEqual(result["capabilities"]["gemini.search"], ["search"])
        self.assertEqual(result["capabilities"]["gemini.analyze"], ["analyze", "followUp"])

    def test_search_returns_published_sources_once(self):
        result = self.search()["result"]
        self.assertEqual(result["sources"],
                         [{"sourceId": "1", "url": "https://a.example/1", "title": "来源一"}])
        self.assertEqual(result["citations"], [{"sourceId": "1", "answerSpan": "版本是 26H1。"}])
        self.assertEqual((result["externalConversationId"], result["turnId"]), ("c_test", "rc_1"))
        self.assertEqual(self.search()["error"]["code"], "DUPLICATE")
        self.assertEqual(len(self.wire.posts), 1)
        self.assertFalse(self.wire.uploads)

    def test_search_switches_on_the_web_search_tool(self):
        self.assertTrue(self.search()["ok"])
        native, headers = self.wire.natives[0]
        self.assertEqual((native[49], native[30], native[68], len(native)), (13, [4, 16], 2, 99))
        # Auto names a concrete mode, like the web does. Without one Google picks its everyday mode.
        self.assertTrue(json.loads(headers[media.MODEL_HEADER])[4])

    def test_other_turns_carry_no_tool(self):
        self.assertTrue(self.analyze()["ok"])
        native, _ = self.wire.natives[0]
        self.assertIsNone(native[49])

    def test_auto_chat_and_analysis_name_the_automatic_mode(self):
        self.wire.registry = [["abc", "Flash"], [media.AUTO_MODE, "Auto mode"]]
        models = worker.process(dict(action="probe", accountId="alpha", input=None))["result"]["models"]
        everyday = next(name for name in models if "auto" not in name.lower())

        def sent_mode(reply):
            self.assertTrue(reply["ok"], reply)
            native, headers = self.wire.natives[-1]
            self.assertIsNone(native[49])
            return json.loads(headers[media.MODEL_HEADER])[4]

        def fresh():  # the fixture names every new conversation alike
            state = self.saved()
            state.update(pending=None, chats={}, requests={})
            Vault("alpha").save(state)

        opened = self.call("chat", operation="new", prompt="问", requestId="new")
        self.assertEqual(sent_mode(opened), media.AUTO_MODE)
        continued = self.call("chat", operation="continue", prompt="再问", requestId="next",
                              externalConversationId="c_test", expectedTurnId="rc_1")
        self.assertEqual(sent_mode(continued), media.AUTO_MODE)
        fresh()
        self.assertEqual(sent_mode(self.analyze("file")), media.AUTO_MODE)
        self.assertEqual(sent_mode(self.follow("more")), media.AUTO_MODE)
        fresh()
        chosen = self.call("chat", operation="new", prompt="问", requestId="chosen", model=everyday)
        self.assertEqual(sent_mode(chosen), "abc")

    def test_search_keeps_a_chosen_model(self):
        models = worker.process(dict(action="probe", accountId="alpha", input=None))["result"]["models"]
        chosen = []
        for index, name in enumerate(models):
            state = self.saved()  # the fixture names every new conversation alike
            state.update(pending=None, chats={}, requests={})
            Vault("alpha").save(state)
            reply = self.call("search", operation="search", prompt="问题", requestId=f"m{index}", model=name)
            self.assertTrue(reply["ok"], reply)
            native, headers = self.wire.natives[-1]
            self.assertEqual(native[49], 13)
            chosen.append(json.loads(headers[media.MODEL_HEADER])[4])
        self.assertEqual(len(set(chosen)), len(models))

    def test_web_app_citations_tie_answer_text_to_pages(self):
        self.wire.web = True
        result = self.search()["result"]
        self.assertEqual(result["sources"], [{"sourceId": "1", "url": "https://a.example/1#:~:text=x",
                                              "title": "版本信息"}])
        self.assertEqual(result["citations"], [{"sourceId": "1", "answerSpan": "版本是 **26H2**。"}])

    def test_visited_pages_are_links_without_claims(self):
        self.wire.web, self.wire.cited = True, False
        result = self.search()["result"]
        self.assertEqual(result["sources"], [{"sourceId": "1", "url": "https://b.example/2", "title": "b.example"}])
        self.assertEqual(result["citations"], [])

    def test_explicit_usage_limit_leaves_nothing_pending(self):
        self.wire.mode = "limit"
        error = self.search()["error"]
        self.assertEqual((error["code"], error["remoteState"]), ("QUOTA_EXHAUSTED", "notStarted"))
        self.assertIsNone(self.saved()["pending"])
        self.wire.mode = "ok"
        self.assertEqual(self.search()["error"]["code"], "DUPLICATE")

    def test_waits_longer_than_the_sdk_watchdog(self):
        seen = []
        original = GeminiClient.generate_content

        async def record(client, *args, **kwargs):
            seen.append((client.timeout, client.watchdog_timeout, client.client.timeout))
            return await original(client, *args, **kwargs)

        with patch.object(GeminiClient, "generate_content", record):
            self.search()
            state = self.saved()  # the fixture names every new conversation alike
            state.update(pending=None, chats={}, requests={})
            Vault("alpha").save(state)
            reply = worker.process(dict(action="chat", accountId="alpha", expectedIdentity=self.state["identity"],
                                        input=dict(operation="new", prompt="今天的新闻", requestId="chat")))
        # Plain chat shares the policy: a question that needs the web must not be cut off at 90 s.
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(seen, [(180, 180, 180)] * 2)

    def test_search_without_sources_still_answers(self):
        self.wire.cited = False
        result = self.search()["result"]
        self.assertEqual((result["text"], result["sources"], result["citations"]), ("回答 1", [], []))

    def test_quota_and_billing_block_before_anything_leaves(self):
        for mode in ("empty", "weekly", "missing", "paid", "unknown"):
            self.wire.mode = mode
            for reply in (self.search(), self.analyze()):
                self.assertEqual((reply["error"]["code"], reply["error"]["remoteState"]),
                                 ("QUOTA_UNAVAILABLE", "notStarted"))
        self.assertFalse(self.wire.posts or self.wire.uploads)

    def test_lost_reply_is_not_replayed(self):
        for action in (self.search, self.analyze):
            with self.subTest(action=action.__name__):
                state = self.saved()
                state.update(pending=None, requests={})
                Vault("alpha").save(state)
                self.wire.mode, before = "timeout", len(self.wire.posts)
                error = action()["error"]
                self.assertEqual((error["code"], error["remoteState"]), ("REPLY_LOST", "unknown"))
                self.wire.mode = "ok"
                self.assertEqual(action("again")["error"]["code"], "PENDING")
                self.assertEqual(len(self.wire.posts), before + 1)

    def test_analyze_uploads_the_named_file_and_follows_up(self):
        result = self.analyze()["result"]
        self.assertEqual((result["turnId"], result["externalConversationId"]), ("rc_1", "c_test"))
        self.assertEqual(self.wire.sent[0][3], [[["/contrib_service/ttl_1d/fixture"], "shot.png"]])
        self.assertEqual(len(self.wire.uploads), 1)
        self.wire.cited = False
        self.assertEqual(self.follow()["result"]["turnId"], "rc_2")
        self.assertEqual((len(self.wire.uploads), len(self.wire.posts)), (2, 2))
        self.assertNotIn(b"shot.png", Vault("alpha").path.read_bytes())

    def test_follow_up_needs_the_same_file_and_an_analysis(self):
        self.analyze()
        for reply in (self.follow(file=attachment(PNG + b"x")), self.follow(cid="c_other")):
            self.assertEqual(reply["error"]["code"], "TURN_MISMATCH")
        self.assertEqual(self.follow(turn="rc_9")["error"]["code"], "TURN_MISMATCH")
        self.assertEqual((len(self.wire.uploads), len(self.wire.posts)), (1, 1))

    def test_chat_conversation_cannot_be_followed_as_analysis(self):
        self.search()
        self.assertEqual(self.follow()["error"]["code"], "TURN_MISMATCH")
        self.assertFalse(self.wire.uploads)

    def test_failed_upload_submits_nothing_and_stays_retriable(self):
        for status in (302, 500):
            self.wire.upload_status = status
            error = self.analyze()["error"]
            self.assertEqual((error["code"], error["remoteState"]), ("UPLOAD_FAILED", "notStarted"))
        self.assertFalse(self.wire.posts)
        self.assertIsNone(self.saved()["pending"])
        self.wire.upload_status = 200
        self.assertTrue(self.analyze()["ok"])

    def test_billing_change_during_upload_stops_generation(self):
        self.wire.after_upload = "paid"
        error = self.analyze()["error"]
        self.assertEqual((error["code"], error["remoteState"]), ("QUOTA_UNAVAILABLE", "notStarted"))
        self.assertEqual((len(self.wire.uploads), len(self.wire.posts)), (1, 0))
        self.assertIsNone(self.saved()["pending"])

    def test_invalid_files_and_requests_never_reach_the_network(self):
        bad = [attachment(b"GIF89a"), attachment(name="a.exe"), attachment(name="..\\a.png"),
               attachment(b"x" * (64 * 1024 + 1), "big.txt"), attachment(b"\0a", "nul.txt"),
               attachment(PNG + bytes(4 * 1024 * 1024)), attachment(b"", "empty.txt"),
               dict(name="a.png", data="%%%"), dict(path="C:\\secret.png")]
        calls = len(self.wire.calls)
        for file in bad:
            self.assertEqual(self.analyze(file=file)["error"]["code"], "INVALID_REQUEST", file.get("name"))
        self.assertEqual(self.call("analyze", operation="analyze", prompt="x", requestId="r")["error"]["code"],
                         "INVALID_REQUEST")
        self.assertEqual(self.call("search", operation="search", prompt="x", requestId="r",
                                   file=attachment())["error"]["code"], "INVALID_REQUEST")
        self.assertEqual(len(self.wire.calls), calls)


if __name__ == "__main__":
    unittest.main()
