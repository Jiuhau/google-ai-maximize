"""Named models and several attached files, over synthetic HTTP below the real pinned SDK."""

import hashlib
import json
import unittest

import attachments

from curl_cffi.requests import AsyncSession
from gemini_webapi.constants import Endpoint
from unittest.mock import patch

import media
import sdk_bridge
import test_ask
from test_ask import PNG, Response, worker
from vault import Vault

REGISTRY = [[media.AUTO_MODE, "Automatic"], ["abc", "Helium"], ["def", "Neon"]]


class NamingWire(test_ask.FindWire):
    """Replies that carry the answering model's name at [42], as seen live."""

    name = "Neon"

    def __init__(self):
        super().__init__()
        self.cited = False
        self.registry = REGISTRY

    async def request(self, method, url, **kwargs):
        response = await super().request(method, url, **kwargs)
        if url != Endpoint.GENERATE or self.mode == "limit" or not self.name:
            return response
        rows = json.loads(response.text.split("\n", 1)[1])
        body = json.loads(rows[0][2])
        rows[0][2] = json.dumps(body + [None] * (42 - len(body)) + [self.name])
        frame = json.dumps(rows, separators=(",", ":"))
        return Response(f"{len(frame) + 1}\n{frame}")


class ModelFileTests(unittest.TestCase):
    enroll = test_ask.AskTests.enroll
    saved = test_ask.AskTests.saved
    call = test_ask.AskTests.call

    def setUp(self):
        test_ask.AskTests.setUp(self)
        self.wire = NamingWire()
        self.enterContext(patch.object(AsyncSession, "request", self.wire.request))

    def models(self):
        return worker.process(dict(action="probe", accountId="alpha", input=None))["result"]["models"]

    def chat(self, request_id="one", **data):
        return self.call("chat", operation="new", prompt="问", requestId=request_id, **data)

    def test_only_unambiguous_named_models_are_offered(self):
        self.assertEqual(self.models(), ["gemini-helium", "gemini-neon"])
        self.wire.registry = [*REGISTRY, ["ghi", "Neon"]]
        self.assertEqual(self.models(), ["gemini-helium"])
        for index, name in enumerate(("gemini-neon", "gemini-automatic", "gemini-carbon", "Neon")):
            error = self.chat(f"r{index}", model=name)["error"]
            self.assertEqual((error["code"], error["remoteState"]), ("MODEL_UNAVAILABLE", "notStarted"), name)
        self.assertFalse(self.wire.posts)

    def test_a_named_model_is_sent_and_the_answering_one_reported(self):
        result = self.chat(model="gemini-neon")["result"]
        self.assertEqual((result["model"], result["actualModel"]), ("gemini-neon", "Neon"))
        self.assertEqual(json.loads(self.wire.natives[-1][1][media.MODEL_HEADER])[4], "def")

    def test_a_named_model_goes_in_the_web_layout_and_auto_does_not(self):
        self.assertTrue(self.chat(model="gemini-neon")["ok"])
        native, headers = self.wire.natives[-1]
        self.assertEqual((native[49], native[30], native[68], len(native)), (None, [4, 16], 2, 99))
        state = self.saved()
        state.update(chats={}, requests={})
        Vault("alpha").save(state)
        self.assertTrue(self.chat("two")["ok"])
        native, _ = self.wire.natives[-1]
        self.assertNotEqual((native[30], len(native)), ([4, 16], 99))

    def test_auto_reports_no_extra_field_and_silence_is_not_guessed(self):
        self.assertNotIn("actualModel", self.chat()["result"])
        state = self.saved()
        state.update(chats={}, requests={})
        Vault("alpha").save(state)
        self.wire.name = None
        self.assertNotIn("actualModel", self.chat("two", model="gemini-neon")["result"])

    def test_a_named_model_running_out_leaves_nothing_pending(self):
        self.wire.mode = "limit"
        error = self.chat(model="gemini-neon")["error"]
        self.assertEqual((error["code"], error["remoteState"]), ("QUOTA_EXHAUSTED", "notStarted"))
        self.assertIsNone(self.saved()["pending"])

    def test_only_a_reply_frame_names_the_model(self):
        frame = json.dumps([["wrb.fr", None, json.dumps([None] * 42 + ["Helium"])]], separators=(",", ":"))
        self.assertEqual(sdk_bridge.model_of(frame.encode()), "Helium")
        for line in (b"123", b'[["e",4]]', b'[["wrb.fr",null,"[1]"]]', b'[["wrb.fr",null', frame[:-9].encode()):
            self.assertIsNone(sdk_bridge.model_of(line))

    def stage(self, contents, name="s1"):
        root = self.home / "direct" / "staging" / name
        files = []
        for index, (file, content) in enumerate(contents):
            (root / str(index)).mkdir(parents=True)
            (root / str(index) / file).write_bytes(content)
            files.append(dict(name=file, sizeBytes=len(content), sha256=hashlib.sha256(content).hexdigest()))
        return str(root), files

    def analyze(self, contents, request_id="one", stage="s1", **data):
        directory, files = self.stage(contents, stage)
        data.setdefault("operation", "analyze")
        return worker.process(dict(action="analyze", accountId="alpha", stagingDir=directory,
                                   expectedIdentity=self.state["identity"],
                                   input=dict(prompt="读", requestId=request_id, files=files, **data)))

    def test_several_files_keep_their_names_and_the_follow_up_needs_all_of_them(self):
        both = [("图 1.png", PNG), ("rows.csv", b"a,b\n")]
        self.assertTrue(self.analyze(both)["ok"])
        self.assertEqual([entry[1] for entry in self.wire.sent[0][3]], ["图 1.png", "rows.csv"])
        self.assertEqual(len(self.wire.uploads), 2)
        self.wire.mode = "ok"
        follow = dict(operation="followUp", externalConversationId="c_test", expectedTurnId="rc_1")
        other = self.analyze([both[0], ("rows.csv", b"a,c\n")], "two", "s2", **follow)
        self.assertEqual(other["error"]["code"], "TURN_MISMATCH")
        again = self.analyze(both[::-1], "three", "s3", **follow)
        self.assertEqual(again["result"]["turnId"], "rc_2", again)

    def test_names_follow_the_rule_of_the_node_side(self):
        # The same names as in test/direct-model-files.test.js. Escapes keep the combining marks.
        for name in ("\u0e17\u0e35\u0e48.docx", "e\u0301.md", "n\u0303o (1).pdf", "图 1.png", "_a.txt"):
            self.assertEqual(attachments.extension_of(name), name.rsplit(".", 1)[1], ascii(name))
        for name in ("\u0301e.md", ".hidden.txt", "a;b.pdf", "..\\a.csv", "a/b.csv", "noext", "a.toolong",
                     "《a》.pdf", "a" * 152 + ".md"):
            self.assertIsNone(attachments.extension_of(name), ascii(name))
        self.assertTrue(self.analyze([("\u0e17\u0e35\u0e48.docx", b"PK\x03\x04x"), ("e\u0301.md", b"# e\n")])["ok"])

    def test_staged_files_must_match_what_was_announced(self):
        directory, files = self.stage([("a.csv", b"1\n")])
        bad = [[], files * 2, [dict(files[0], sha256="0" * 64)], [dict(files[0], sizeBytes=3)],
               [dict(files[0], name="a.exe")], [dict(files[0], name="..\\a.csv")], [{}], files * 11]
        calls = len(self.wire.calls)
        for index, value in enumerate(bad):
            reply = worker.process(dict(action="analyze", accountId="alpha", stagingDir=directory,
                                        expectedIdentity=self.state["identity"],
                                        input=dict(operation="analyze", prompt="读", requestId=f"b{index}", files=value)))
            self.assertEqual(reply["error"]["code"], "INVALID_REQUEST", value)
        self.assertEqual(len(self.wire.calls), calls)


if __name__ == "__main__":
    unittest.main()
