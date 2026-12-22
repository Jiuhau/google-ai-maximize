"""Offline deep research tests: a synthetic conversation below the real pinned SDK."""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from curl_cffi.requests import AsyncSession
from curl_cffi.requests.exceptions import ReadTimeout
from gemini_webapi.constants import Endpoint, GRPC

import media
import test_worker
from test_worker import Response, Wire, worker
from vault import Vault

CID = "c_research"
REPORT = "# 报告\n\n第一项更新已发布。 [cite: 1, 2]\n第二项。 [cite: 2] 第三项。 [cite: 9]\n"


def turn(n, user, text, status=2, plan=False, document=None):
    native = [f"rc_{n}", [text], *([None] * 6), [status], *([None] * 22)]
    if plan:
        native[12] = [{"56": ["更新摘要", [[None, "检索", "查找官方说明"], [None, "汇总", "整理要点"]],
                              "几分钟即可完成", ["开始研究"]]}]
    if document is not None:
        groups = [[[" [cite: 1, 2]"], [[None, None, None, [[None, "https://a.example/1", "来源一"]]],
                                       [None, None, None, [[None, "https://b.example/2", None]]]]]]
        block = [None] * 43 + [groups if document else None]
        native[30] = [["doc_1", None, "更新摘要", "agency-placeholder-task-id", document, block]]
    return dict(rid=f"r_{n}", user=user, native=native)


class ResearchWire(Wire):
    """Holds the remote conversation, newest turn last."""

    def __init__(self):
        super().__init__()
        self.turns = []
        self.reads = []
        self.prompts = []
        self.modes = []  # (model selector in the header, model number in the body) of each message
        self.lose = None  # drop the reply to this stage after Google accepted it

    def complete(self):
        self.turns[1] = turn(2, "开始研究", "研究已完成。", document=REPORT)

    async def request(self, method, url, **kwargs):
        rpc = kwargs.get("params", {}).get("rpcids")
        if url == Endpoint.BATCH_EXEC and rpc == GRPC.LIST_CONVERSATION_TURNS:
            self.events.append(rpc)
            cid, limit = json.loads(json.loads(kwargs["data"]["f.req"])[0][0][1])[:2]
            self.reads.append(cid)
            body = [[[[cid, t["rid"]], None, [[t["user"]]], [[t["native"]]]]
                     for t in reversed(self.turns)][:limit]]
            return Response(json.dumps([["wrb.fr", rpc, json.dumps(body)]]))
        if url != Endpoint.GENERATE:
            return await super().request(method, url, **kwargs)
        native = json.loads(json.loads(kwargs["data"]["f.req"])[1])
        prompt, metadata, research = native[0][0], native[2], native[49]
        self.posts.append(metadata)
        self.prompts.append((prompt, research))
        selector = (kwargs.get("headers") or {}).get(media.MODEL_HEADER)
        self.modes.append((selector and json.loads(selector)[4], native[79]))
        if self.mode == "limit":
            return self.frame([["wrb.fr", None, None, None, None, [None, None, [[None, [1037]]]]]])
        if not metadata[0]:
            stage = "plan"
            self.turns = [turn(1, prompt, "这是计划。", plan=self.mode != "refuse")]
        elif research:
            stage = "confirm"
            assert metadata[:3] == [CID, "r_1", "rc_1"], metadata
            if self.lose != "never":
                self.turns.append(turn(2, prompt, "已开始研究。", status=1, document=""))
        else:
            stage = "follow"
            self.turns.append(turn(3, prompt, "补充回答"))
        if self.lose in (stage, "never") and stage != "plan":
            raise ReadTimeout("private-fixture")
        newest = self.turns[-1]
        body = [None] * 26
        body[1] = [CID, newest["rid"]]
        body[4] = [newest["native"]]
        if self.lose == stage:  # the stream names the conversation, then stops
            body[4] = None
        else:
            body[25] = "context"
        return self.frame([["wrb.fr", None, json.dumps(body)]])

    @staticmethod
    def frame(rows):
        frame = json.dumps(rows)
        return Response(f"{len(frame) + 1}\n{frame}")


class ResearchTests(unittest.TestCase):
    enroll = test_worker.DirectTests.enroll

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.enterContext(patch.dict(os.environ, GAM_HOME=tmp.name, GEMINI_COOKIE_PATH=tmp.name))
        self.wire = ResearchWire()
        self.enterContext(patch.object(AsyncSession, "request", self.wire.request))
        self.state = self.enroll("alpha")

    def call(self, operation, action="research", **data):
        return worker.process(dict(action=action, accountId="alpha", input=dict(data, operation=operation),
                                   expectedIdentity=self.state["identity"]))

    def plan(self):
        return self.call("plan", prompt="主题", requestId="one")

    def confirm(self, turn_id="rc_1"):
        return self.call("confirm", requestId="one", externalConversationId=CID, expectedTurnId=turn_id)

    def read(self):
        return self.call("read", externalConversationId=CID)

    def saved(self):
        return Vault("alpha").load()

    def test_full_cycle_and_follow_up(self):
        planned = self.plan()["result"]
        self.assertEqual(planned["researchState"], "awaitingConfirmation")
        self.assertEqual(planned["planId"], "rc_1")
        self.assertIn("1. 检索: 查找官方说明", planned["planText"])
        self.assertEqual(self.confirm()["result"]["researchState"], "researching")
        self.assertEqual(self.wire.prompts, [("主题", 1), ("开始研究", 1)])

        running = self.read()["result"]
        self.assertEqual(running["researchState"], "researching")
        self.assertEqual(running["planText"], planned["planText"])
        self.assertNotIn(b"context", Vault("alpha").path.read_bytes())

        self.wire.complete()
        done = self.read()["result"]
        self.assertEqual(done["researchState"], "completed")
        self.assertEqual(done["reportText"], REPORT)
        self.assertEqual([(s["sourceId"], s["title"]) for s in done["sources"]],
                         [("1", "来源一"), ("2", "b.example")])
        self.assertEqual([(c["sourceId"], c["answerSpan"]) for c in done["citations"]],
                         [("1", "第一项更新已发布。"), ("2", "第一项更新已发布。"), ("2", "第二项。")])
        self.assertEqual(len(self.wire.posts), 2)

        follow = self.call("continue", "chat", prompt="补充", requestId="two",
                           externalConversationId=CID, expectedTurnId=done["turnId"])["result"]
        self.assertEqual(follow["text"], "补充回答")
        self.assertEqual(self.wire.prompts[-1], ("补充", None))
        again = self.read()["result"]
        self.assertEqual((again["reportText"], again["turnId"]), (REPORT, "rc_3"))
        self.assertEqual(set(self.wire.reads), {CID})
        blob = json.dumps(self.saved(), ensure_ascii=False)
        self.assertNotIn("报告", blob)
        self.assertNotIn("查找官方说明", blob)

    def automatic_registry(self):
        """An account that lists an everyday mode and the web client's automatic one (number 6)."""
        self.wire.registry = [[model, name, *([None] * 15), number] for model, name, number in (
            ("abc", "Flash", 1), (media.AUTO_MODE, "Auto mode", 6))]

    def test_auto_plan_and_confirmation_name_no_mode(self):
        # See worker.handle: the automatic mode made a real confirmation fail.
        self.automatic_registry()
        self.assertTrue(self.plan()["ok"])
        self.assertTrue(self.confirm()["ok"])
        self.assertEqual(self.wire.modes, [(None, 1)] * 2)
        self.assertEqual([tool for _, tool in self.wire.prompts], [1, 1])

    def test_research_keeps_a_chosen_model(self):
        self.automatic_registry()
        models = worker.process(dict(action="probe", accountId="alpha", input=None))["result"]["models"]
        everyday = next(name for name in models if "auto" not in name.lower())
        self.assertTrue(self.call("plan", prompt="主题", requestId="one", model=everyday)["ok"])
        self.assertTrue(self.confirm()["ok"])
        self.assertEqual(self.wire.modes, [("abc", 1)] * 2)

    def test_reads_are_limited_to_own_research(self):
        self.assertEqual(self.call("read", externalConversationId="c_private")["error"]["code"], "TURN_MISMATCH")
        self.assertFalse(self.wire.reads)

    def test_duplicates_and_mismatched_plan_never_post(self):
        self.plan()
        self.assertEqual(self.plan()["error"]["code"], "DUPLICATE")
        self.assertEqual(self.confirm("rc_other")["error"]["code"], "TURN_MISMATCH")
        self.confirm()
        self.assertEqual(self.confirm()["error"]["code"], "DUPLICATE")
        self.assertEqual(len(self.wire.posts), 2)

    def test_quota_and_billing_block_both_messages(self):
        for mode in ("empty", "weekly", "missing", "paid", "unknown"):
            self.wire.mode = mode
            self.assertEqual(self.plan()["error"]["code"], "QUOTA_UNAVAILABLE")
        self.assertFalse(self.wire.posts)
        self.wire.mode = "ok"
        self.plan()
        self.wire.mode = "paid"
        self.assertEqual(self.confirm()["error"]["remoteState"], "notStarted")
        self.assertEqual(len(self.wire.posts), 1)
        self.wire.mode = "ok"
        self.assertEqual(self.confirm()["result"]["researchState"], "researching")

    def test_reading_does_not_need_quota(self):
        self.plan()
        self.confirm()
        self.wire.complete()
        self.wire.mode = "empty"
        self.assertEqual(self.read()["result"]["researchState"], "completed")

    def test_lost_plan_reply_is_recovered_by_reading(self):
        self.wire.lose = "plan"
        lost = self.plan()["result"]
        self.assertEqual((lost["researchState"], lost["externalConversationId"]), ("planning", CID))
        self.assertTrue(self.saved()["pending"])
        self.assertEqual(self.call("new", "chat", prompt="x", requestId="z")["error"]["code"], "PENDING")
        self.wire.lose = None
        found = self.read()["result"]
        self.assertEqual((found["researchState"], found["turnId"]), ("awaitingConfirmation", "rc_1"))
        self.assertIsNone(self.saved()["pending"])
        self.assertEqual(self.confirm()["result"]["researchState"], "researching")
        self.assertEqual(self.wire.prompts, [("主题", 1), ("开始研究", 1)])

    def test_lost_confirmation_is_recovered_without_resending(self):
        self.plan()
        self.wire.lose = "confirm"
        self.assertEqual(self.confirm()["result"]["researchState"], "unknown")
        self.assertEqual(self.confirm()["error"]["code"], "PENDING")
        self.assertEqual(self.read()["result"]["researchState"], "researching")
        self.assertIsNone(self.saved()["pending"])
        self.assertEqual(self.confirm()["error"]["code"], "DUPLICATE")
        self.assertEqual(len(self.wire.posts), 2)

    def test_confirmation_that_never_arrived_lapses_after_ten_minutes(self):
        self.plan()
        self.wire.lose = "never"
        self.confirm()
        self.assertEqual(self.read()["result"]["researchState"], "unknown")
        self.assertTrue(self.saved()["pending"])
        later = worker.now() + 11 * 60_000
        with patch.object(worker, "now", return_value=later):
            self.assertEqual(self.read()["result"]["researchState"], "failed")
        self.assertIsNone(self.saved()["pending"])
        self.assertEqual(len(self.wire.posts), 2)

    def test_plain_answer_and_explicit_limit_are_final(self):
        self.wire.mode = "limit"
        refused = self.plan()["error"]
        self.assertEqual((refused["code"], refused["remoteState"]), ("QUOTA_EXHAUSTED", "notStarted"))
        self.assertIsNone(self.saved()["pending"])
        self.assertEqual(self.plan()["error"]["code"], "DUPLICATE")
        self.wire.mode = "refuse"
        answer = self.call("plan", prompt="主题", requestId="two")["result"]
        self.assertEqual((answer["researchState"], answer["notice"]), ("failed", "这是计划。"))
        self.assertIsNone(self.saved()["pending"])

    def test_invalid_requests(self):
        for data in (dict(operation="cancel"), dict(operation="plan", prompt="x"),
                     dict(operation="plan", prompt="x", requestId="r", externalConversationId=CID),
                     dict(operation="read"), dict(operation="confirm", externalConversationId=CID, prompt="x")):
            operation = data.pop("operation")
            self.assertEqual(self.call(operation, **data)["error"]["code"], "INVALID_REQUEST")
        self.assertFalse(self.wire.posts)


if __name__ == "__main__":
    unittest.main()
