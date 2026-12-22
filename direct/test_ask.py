"""Offline search and file analysis tests: synthetic HTTP below the real pinned SDK."""

import base64
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from curl_cffi.requests import AsyncSession
from gemini_webapi.constants import Endpoint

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
        self.upload_status = 200
        self.after_upload = None
        self.cited = True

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
        response = await super().request(method, url, **kwargs)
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
                self.assertEqual(action()["error"]["remoteState"], "unknown")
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
