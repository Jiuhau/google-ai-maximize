"""Offline learning tests: synthetic replies below the real pinned SDK."""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from curl_cffi.requests import AsyncSession
from curl_cffi.requests.exceptions import ReadTimeout
from gemini_webapi.constants import Endpoint

import media
import test_worker
from test_worker import Response, Wire, worker
from vault import Vault, digest

CID = "c_learning"
JPEG = b"\xff\xd8\xff\xe0story-fixture"
IMAGE = "https://lh3.googleusercontent.com/gg-dl/fixture-"


class Download:
    def __init__(self, url, status=200):
        self.url, self.status_code, self.content = url, status, JPEG
        self.headers = {"content-type": "image/jpeg"}
        self.text = ""


class LearningWire(Wire):
    def __init__(self):
        super().__init__()
        self.sent = []
        self.tools = []  # (web tool, model header) of every generation request
        self.downloads = []
        self.image_status = 200

    async def request(self, method, url, **kwargs):
        if str(url).startswith("https://lh3."):
            self.downloads.append(url)
            return Download(url, self.image_status)
        if url != Endpoint.GENERATE:
            return await super().request(method, url, **kwargs)
        native = json.loads(json.loads(kwargs["data"]["f.req"])[1])
        self.posts.append(native[2])
        self.sent.append((native[0][0], native[19]))
        self.tools.append((native[49], kwargs["headers"].get(media.MODEL_HEADER)))
        if self.mode == "timeout":
            raise ReadTimeout("private-fixture")
        if self.mode == "limit":
            return self.frame([["wrb.fr", None, None, None, None, [None, None, [[None, [1037]]]]]])
        text = '```json\n{"cards":[]}\n```'
        candidate = ["rc_1", [text], *([None] * 6), [2], *([None] * 22)]
        if native[19] == "storybook":
            text = '## 第 1 页\n\n<Image alt="a" src="image_generation_content/111"/>\n\n正文'
            candidate[1] = [text]
            candidate[12] = [None] * 7 + [[[[[None, None, None, [None, None, "a", IMAGE + "111"]],
                                             ["http://googleusercontent.com/image_generation_content/111"]]]]]
        body = [None] * 26
        body[1], body[4], body[25] = [CID, "r_1"], [candidate], "context"
        return self.frame([["wrb.fr", None, json.dumps(body)]])

    @staticmethod
    def frame(rows):
        frame = json.dumps(rows)
        return Response(f"{len(frame) + 1}\n{frame}")


class LearningTests(unittest.TestCase):
    enroll = test_worker.DirectTests.enroll

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.enterContext(patch.dict(os.environ, GAM_HOME=tmp.name, GEMINI_COOKIE_PATH=tmp.name))
        self.wire = LearningWire()
        self.enterContext(patch.object(AsyncSession, "request", self.wire.request))
        self.state = self.enroll("alpha")

    def call(self, operation="quiz", request="one", **data):
        root = self.home / "direct" / "staging"
        root.mkdir(parents=True, exist_ok=True)
        self.stage = Path(tempfile.mkdtemp(dir=root))
        return worker.process(dict(
            action="learning", accountId="alpha", expectedIdentity=self.state["identity"],
            stagingDir=str(self.stage), input=dict(data, operation=operation, requestId=request, prompt="主题")))

    def file(self, entry):
        return (self.stage / entry["name"]).read_bytes()

    def saved(self):
        return Vault("alpha").load()

    def test_quiz_sends_once_and_refuses_the_same_request(self):
        result = self.call()["result"]
        self.assertEqual((result["externalConversationId"], result["turnId"], result["images"]),
                         (CID, "rc_1", []))
        self.assertIn('"cards"', self.file(result["files"][0]).decode())
        self.assertEqual(self.wire.sent, [("主题", None)])
        tool, mode = self.wire.tools[0]
        self.assertIsNone(tool)  # the web client has no tool for these
        self.assertTrue(json.loads(mode)[4])
        self.assertIsNone(self.saved()["pending"])
        self.assertIn(digest("one"), self.saved()["requests"])
        self.assertEqual(self.call()["error"]["code"], "DUPLICATE")
        self.assertEqual(len(self.wire.sent), 1)

    def test_storybook_uses_the_gem_and_returns_illustrations(self):
        result = self.call("storybook")["result"]
        self.assertEqual(self.wire.sent, [("主题", "storybook")])
        self.assertEqual(self.wire.downloads, [IMAGE + "111=s1024-rj"])
        self.assertEqual(result["images"], ["111"])
        self.assertEqual([f["name"] for f in result["files"]], ["reply.txt", "page-1.jpg"])
        self.assertEqual(self.file(result["files"][1]), JPEG)

    def test_failed_download_keeps_the_settled_turn(self):
        self.wire.image_status = 403
        result = self.call("storybook")["result"]
        self.assertEqual((result["state"], "files" in result), ("downloadFailed", False))
        self.assertIsNone(self.saved()["pending"])

    def test_lost_reply_stays_pending_without_resending(self):
        self.wire.mode = "timeout"
        self.assertEqual(self.call()["error"]["remoteState"], "unknown")
        self.wire.mode = None
        self.assertEqual(self.call(request="two")["error"]["code"], "PENDING")
        self.assertEqual(len(self.wire.sent), 1)

    def test_explicit_refusal_is_settled(self):
        self.wire.mode = "limit"
        self.assertEqual(self.call()["error"]["code"], "QUOTA_EXHAUSTED")
        self.assertIsNone(self.saved()["pending"])

    def test_unknown_operation_is_rejected_before_sending(self):
        self.assertEqual(self.call("slides")["error"]["code"], "INVALID_REQUEST")
        self.assertEqual(self.wire.sent, [])


if __name__ == "__main__":
    unittest.main()
