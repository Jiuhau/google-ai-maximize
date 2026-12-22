"""Offline tests: the account is given back while the reply is still arriving."""

import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import test_longrun
import test_media
import test_research
import test_worker
import worker
from vault import Failure, Vault, digest


class Early:
    """Mixin: `early` runs a request, and `meanwhile` acts as the next holder of the account."""

    def early(self, action, meanwhile=None, **data):
        opened = []

        def announce(cid):
            opened.append(cid)
            other = Vault("alpha")
            with other.locked():  # refused while the first request still holds the account
                state = other.load()
                self.assertIsNone(state["pending"])
                state["chats"]["c_other"] = ["c_other", "r", "rc", *([None] * 6), ""]
                if meanwhile:
                    meanwhile(state)
                other.save(state)

        request = dict(action=action, accountId="alpha", expectedIdentity=self.state["identity"], input=data, early=True)
        if getattr(self, "stage", None):
            request["stagingDir"] = str(self.stage)
        return worker.process(request, announce), opened

    def notes(self):
        return list((self.home / "direct").glob("*.late"))

    def settled(self):
        """What the next request sees."""
        vault = Vault("alpha")
        with vault.locked():
            state = vault.load()
            vault.absorb(state)
        self.assertEqual(self.notes(), [])
        self.assertEqual(state, vault.load())
        self.assertIsNone(state["pending"])
        self.assertIn("c_other", state["chats"])
        return state


class ChatTests(Early, test_worker.DirectTests):
    # Only the tests below, not the inherited ones.
    def test_both_requests_are_kept(self):
        reply, opened = self.early("chat", operation="new", prompt="测试", requestId="one")
        self.assertEqual((reply["result"]["text"], opened), ("回答 1", ["c_test"]))
        self.assertIn("released", reply["timing"])
        self.assertEqual(len(self.notes()), 1)
        self.assertNotIn(b"c_test", self.notes()[0].read_bytes())  # encrypted like the state itself
        again = self.call(dict(operation="new", prompt="测试", requestId="one"))
        self.assertEqual(again["error"]["code"], "DUPLICATE")
        follow = self.call(dict(operation="continue", prompt="继续", requestId="two",
                                externalConversationId="c_test", expectedTurnId="rc_1"))
        self.assertEqual(follow["result"]["text"], "回答 2")
        self.assertIn("c_other", Vault("alpha").load()["chats"])

    def test_a_reply_lost_afterwards_blocks_nobody_and_is_not_sent_again(self):
        import sdk_bridge
        self.enterContext(patch.object(sdk_bridge, "TIMEOUT", .3))
        self.wire.streamed, self.wire.mode = test_worker.OpenResponse, "unfinished"
        reply, opened = self.early("chat", operation="new", prompt="测试", requestId="one")
        self.assertEqual((reply["error"]["remoteState"], opened), ("unknown", ["c_test"]))
        state = self.settled()
        self.assertNotIn("c_test", state["chats"])
        self.assertEqual(state["opened"], {"c_test": digest("one")})  # whose it is stays known
        self.wire.mode = "ok"
        self.assertEqual(self.call(self.new)["error"]["code"], "DUPLICATE")

    def test_nothing_is_given_back_before_google_answers(self):
        for mode in ("timeout", "http"):
            self.wire.mode = mode
            reply, opened = self.early("chat", operation="new", prompt="测试", requestId=mode)
            self.assertEqual((reply["error"]["remoteState"], opened), ("unknown", []))
            self.assertTrue(Vault("alpha").load()["pending"])
            state = Vault("alpha").load()
            state["pending"] = None
            Vault("alpha").save(state)

    def test_without_the_flag_the_account_is_kept(self):
        opened = []
        request = dict(action="chat", accountId="alpha", expectedIdentity=self.state["identity"], input=self.new)
        self.assertTrue(worker.process(request, opened.append)["ok"])
        self.assertEqual((opened, self.notes()), ([], []))

    def test_the_account_is_kept_when_it_cannot_be_given_back(self):
        with patch.object(Vault, "give_back", side_effect=OSError):
            reply, opened = self.early("chat", operation="new", prompt="测试", requestId="one")
        self.assertTrue(reply["ok"])
        self.assertEqual((opened, self.notes()), ([], []))
        self.assertIsNone(Vault("alpha").load()["pending"])

    def test_the_real_process_reports_it_on_a_line_of_its_own(self):
        # Same framing as main(), without the network: a refused request still ends in one line.
        done = subprocess.run([sys.executable, "-I", str(Path(worker.__file__))], input=b"{}\n",
                              capture_output=True, timeout=60)
        self.assertEqual(len(done.stdout.splitlines()), 1)
        self.assertFalse(json.loads(done.stdout)["ok"])


class MediaTests(Early, test_media.MediaTests):
    def test_canvas(self):
        self.wire.candidate = test_media.canvas_candidate(1, test_media.HTML)
        reply, opened = self.early("canvas", operation="create", prompt="计数器", requestId="one", kind="app",
                                   meanwhile=lambda state: self.assertEqual(
                                       state["media"][test_media.CID]["stage"], "pending"))
        self.assertEqual((reply["result"]["state"], opened), ("done", [test_media.CID]))
        state = self.settled()
        self.assertEqual(state["media"][test_media.CID]["stage"], "done")
        self.assertIn(test_media.CID, state["chats"])

    def test_a_lost_canvas_is_still_read_back(self):
        self.wire.candidate, self.wire.lose = test_media.canvas_candidate(1, test_media.HTML), True
        reply, opened = self.early("canvas", operation="create", prompt="计数器", requestId="one", kind="app")
        self.assertEqual((reply["result"]["state"], opened), ("pending", [test_media.CID]))
        read = self.call("canvas", "read", externalConversationId=test_media.CID, stage=self.second())
        self.assertEqual(read["result"]["state"], "done")
        self.assertEqual(self.settled()["media"][test_media.CID]["stage"], "done")
        self.assertEqual(len(self.wire.posts), 1)


class ResearchTests(Early, test_research.ResearchTests):
    def test_plan_and_confirmation(self):
        cid = test_research.CID
        plan, opened = self.early("research", operation="plan", prompt="主题", requestId="one")
        self.assertEqual((plan["result"]["researchState"], opened), ("awaitingConfirmation", [cid]))
        done, opened = self.early("research", operation="confirm", requestId="one", externalConversationId=cid,
                                  expectedTurnId="rc_1")
        self.assertEqual((done["result"]["researchState"], opened), ("researching", [cid]))
        self.assertEqual(self.settled()["research"][cid]["stage"], "confirmed")
        self.assertEqual(self.read()["result"]["researchState"], "researching")
        self.assertEqual(self.wire.prompts, [("主题", 1), ("开始研究", 1)])


class LongrunTests(Early, test_longrun.Base):
    def test_agent(self):
        reply, opened = self.early("agent", operation="start", prompt="查天气", requestId="one")
        self.assertEqual((reply["result"]["state"], opened), ("running", ["c_long"]))
        self.assertIn("c_long", self.settled()["agents"])

    def test_schedule_creation_is_still_found_afterwards(self):
        reply, opened = self.early("schedule", operation="create", prompt="喝水", requestId="one",
                                   when=test_longrun.WHEN)
        self.assertEqual((reply["result"]["state"], len(opened)), ("pending", 1))
        done = self.ok("schedule", "finish", requestId="one")
        self.assertEqual(done["state"], "done")
        self.assertNotIn("scheduleCreate", self.settled())


def load_tests(loader, tests, pattern):
    suite = unittest.TestSuite()
    for case in (ChatTests, MediaTests, ResearchTests, LongrunTests):
        suite.addTests(case(name) for name in vars(case) if name.startswith("test_"))
    return suite


if __name__ == "__main__":
    unittest.main()
