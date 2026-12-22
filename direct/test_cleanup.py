"""Offline tests for deleting own conversations: real pinned SDK, synthetic Google."""

import sys
import unittest
from pathlib import Path
from unittest.mock import patch

from curl_cffi.requests import AsyncSession
from gemini_webapi.constants import Endpoint

sys.path.insert(0, str(Path(__file__).resolve().parent))
import cleanup
import worker
from test_longrun import Base, LongWire, turn
from test_worker import Response
from vault import Vault


class CleanupWire(LongWire):
    async def request(self, method, url, **kwargs):
        # The web client's follow-up call after a deletion.
        if url == Endpoint.BATCH_EXEC and kwargs.get("params", {}).get("rpcids") == "qWymEb":
            return Response('[["wrb.fr", "qWymEb", "[]"]]')
        return await super().request(method, url, **kwargs)


class CleanupTests(Base):
    def setUp(self):
        super().setUp()
        self.wire = CleanupWire()
        self.enterContext(patch.object(AsyncSession, "request", self.wire.request))
        self.enterContext(patch.object(cleanup, "SETTLE", 0))
        self.wire.turns.update(c_one=[turn("c_one", 1)], c_two=[turn("c_two", 3), turn("c_two", 2)])

    def remove(self, *items, identity=None):
        return worker.process(dict(
            action="delete", accountId="alpha", expectedIdentity=identity or self.state["identity"],
            input=dict(operation="delete", conversations=list(items))))

    def statuses(self, *items):
        reply = self.remove(*items)
        self.assertTrue(reply["ok"], reply)
        return [row["status"] for row in reply["result"]["conversations"]]

    def deleted(self):
        return [args[0] for name, args in self.wire.writes if name == "GzXR5e"]

    def test_deletes_and_reads_back_without_sending(self):
        self.assertEqual(self.statuses(item("c_one"), item("c_two", "rc_3", "rc_2")), ["deleted", "deleted"])
        self.assertEqual(self.deleted(), ["c_one", "c_two"])
        self.assertNotIn("c_one", self.wire.turns)
        self.assertEqual(self.wire.generate, [])
        self.assertIsNone(self.saved()["pending"])

    def test_leaves_a_conversation_someone_went_on_with(self):
        self.assertEqual(self.statuses(item("c_two", "rc_2")), ["changed"])
        self.assertEqual(self.deleted(), [])
        self.assertIn("c_two", self.wire.turns)

    def test_every_turn_must_be_the_services_own(self):
        # Something said on the web, then another message from the service after it.
        self.wire.turns["c_two"] = [turn("c_two", 3), turn("c_two", 2), turn("c_two", 1)]
        self.assertEqual(self.statuses(item("c_two", "rc_3", "rc_1")), ["changed"])
        self.assertEqual(self.statuses(item("c_two", "rc_3", "rc_2", "rc_1")), ["deleted"])

    def test_what_was_read_back_vouches_for_nothing(self):
        state = self.saved()
        state["chats"]["c_two"] = ["c_two", "r_3", "rc_3"]  # a read can store a web turn here
        Vault("alpha").save(state)
        self.assertEqual(self.statuses(item("c_two", "rc_2")), ["changed"])
        self.assertEqual(self.deleted(), [])

    def research(self, cid, *later):
        """Plan, confirmation, report and an audio overview, as the service leaves them."""
        document = ["im_1", None, "标题", "task-placeholder", "# 正文", {"0": {"44": []}}, None, None, {"0": [1]}]
        self.wire.turns[cid] = [*later, turn(cid, 4), turn(cid, 3, document=document), turn(cid, 2),
                                turn(cid, 1)]
        state = self.saved()
        state["research"] = {cid: dict(stage="completed", planTurn="rc_1", metadata=[cid, "r_2", "rc_2"])}
        state["podcasts"] = {"r_4": dict(cid=cid)}
        Vault("alpha").save(state)

    def test_a_research_conversation_with_its_report_and_audio(self):
        self.research("c_study")
        self.assertEqual(self.statuses(item("c_study")), ["deleted"])
        # A second report comes from someone asking for changes on the web.
        document = ["im_2", None, "改过的", "task-placeholder", "# 新正文", {"0": {"44": []}}, None, None, {"0": [1]}]
        self.research("c_edited", turn("c_edited", 5, document=document))
        self.assertEqual(self.statuses(item("c_edited")), ["changed"])
        self.assertEqual(self.deleted(), ["c_study"])

    def test_one_empty_answer_is_not_taken_as_deleted(self):
        rpc, reads = self.wire.rpc, []

        def flaky(name, args):
            if name == "hNvQHb":
                reads.append(1)
                if len(reads) == 1:
                    return [[]]
            return rpc(name, args)

        with patch.object(self.wire, "rpc", flaky):
            self.assertEqual(self.statuses(item("c_one", attempted=True)), ["deleted"])
        self.assertEqual(self.deleted(), ["c_one"])  # it was still there, so it got deleted

    def test_an_unreadable_conversation_is_only_closed_after_an_earlier_request(self):
        self.assertEqual(self.statuses(item("c_missing")), ["unreadable"])
        self.assertEqual(self.statuses(item("c_missing", attempted=True)), ["deleted"])
        self.assertEqual(self.deleted(), [])

    def test_reports_a_deletion_that_did_not_take(self):
        rpc = self.wire.rpc
        with patch.object(self.wire, "rpc", lambda name, args: [] if name == "GzXR5e" else rpc(name, args)):
            self.assertEqual(self.statuses(item("c_one")), ["stillPresent"])
        self.assertIn("c_one", self.wire.turns)

    def test_rejects_malformed_requests_and_other_bindings(self):
        for items in ([], [item("c_one")] * 11, [item("../c_one")], [dict(id="c_one")]):
            self.assertEqual(self.remove(*items)["error"]["code"], "INVALID_REQUEST")
        self.assertEqual(self.remove(item("c_one"), identity="f" * 64)["error"]["code"], "BINDING_CHANGED")
        self.assertEqual(self.deleted(), [])


def item(cid, *turns, attempted=False):
    return dict(id=cid, turnIds=list(turns), attempted=attempted)


if __name__ == "__main__":
    unittest.main()
