import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flowmusic_edits as edits
from vault import Failure


class EditPreparation(unittest.TestCase):
    def setUp(self):
        self.client = Mock()
        self.client.get.return_value = {"id": "fake-owner", "is_in_restricted_remix_region": False}
        self.source = dict(id="fake-source", author_id="fake-owner", is_remix_eligible=True,
                           duration=dict(value=15.48, status="completed"), audio_url=edits.api.MEDIA + "/fake-audio")
        self.client.post.return_value = {"clips": {"fake-source": self.source}}

    def plan(self, mode, **kwargs):
        return edits.prepare(self.client, "fake-source", mode, **kwargs)

    def test_interval_seconds(self):
        call, reply = self.plan("extend", add=10)
        self.assertEqual(call["tool_call_id"], reply["tool_call_id"])
        self.assertEqual(call["args"]["remix_extend_from_s"], 15)
        self.assertEqual(call["args"]["region_edits"], [{"start_s": 13.48, "end_s": 25.48}])
        args = self.plan("replace", start=3, end=7)[0]["args"]
        self.assertEqual(args["region_edits"], [{"start_s": 3, "end_s": 7}])
        self.assertEqual(args["remix_mode"], "replace")
        for method, params in [("extend", dict(add=0)), ("extend", dict(add=True)), ("extend", dict(add=165)),
                               ("replace", dict(start=0, end=15)), ("replace", dict(start=3, end=16)),
                               ("replace", dict(start=4, end=5)), ("replace", dict(start=-1, end=4)),
                               ("extend", dict(add=5, start=1)), ("replace", dict(start=2.5, end=7))]:
            with self.assertRaises(Failure):
                self.plan(method, **params)
        self.source["author_id"] = "another-fake-owner"
        with self.assertRaises(Failure):
            self.plan("extend", add=10)
        self.client.asking.assert_not_called()

    def test_extend_reports_transition_but_rejects_a_whole_song_rewrite(self):
        parts = self.plan("extend", add=10)
        receipt = parts[0]["args"]
        region = {"start_s": 11.5, "end_s": 25.5}
        clip = dict(id="fake-new", duration={"value": 25.6},
                    operation=dict(source_clip_ids=["fake-source"], edit_regions=[region]))
        self.assertEqual(edits.confirmed(parts, receipt, clip)["startSeconds"], 11.5)
        region["start_s"] = 0
        with self.assertRaises(Failure):
            edits.confirmed(parts, receipt, clip)

    def test_receipt_must_fit_the_finished_audio(self):
        for mode, options in (("extend", {"add": 10}), ("replace", {"start": 3, "end": 7})):
            parts = self.plan(mode, **options)
            receipt = parts[0]["args"]
            clip = dict(id="fake-new", operation=dict(source_clip_ids=["fake-source"],
                                                       edit_regions=receipt["region_edits"]))
            for duration in (None, True, 0, -1, "bad", float("nan"), float("inf"), 6,
                             16 if mode == "extend" else 12, 40):
                with self.subTest(mode=mode, duration=duration):
                    clip["duration"] = {"status": "completed", "value": duration}
                    with self.assertRaises(Failure) as caught:
                        edits.confirmed(parts, receipt, clip)
                    self.assertEqual(caught.exception.error["remoteState"], "unknown")
            clip["duration"] = {"value": "25.46" if mode == "extend" else "15.5"}
            self.assertEqual(edits.confirmed(parts, receipt, clip)["operation"], mode)
            clip["duration"]["status"] = "running"
            with self.assertRaises(Failure):
                edits.confirmed(parts, receipt, clip)

    def test_inconsistent_finished_durations_are_not_accepted(self):
        parts = self.plan("extend", add=10)
        receipt = parts[0]["args"]
        self.client.get.return_value = {"messages": [{"parts": [parts[0]]}]}
        clip = dict(id="fake-new", duration={"value": 25.52},
                    operation=dict(source_clip_ids=["fake-source"], edit_regions=receipt["region_edits"]))
        self.client.post.return_value = {"clips": {"fake-new": clip}}
        with self.assertRaises(Failure) as caught:
            edits.verify(self.client, "fake-conversation", parts, "fake-new", 16)
        self.assertEqual(caught.exception.error["remoteState"], "unknown")
        self.client.asking.assert_not_called()

    def test_readback_and_budget(self):
        for tokens in (None, 0, True, 59, 120):
            with self.assertRaises(Failure):
                edits.check_budget(self.client, "extend", tokens)
        self.client.get.return_value["is_top_up_available_in_region"] = False
        with self.assertRaises(Failure):
            edits.check_budget(self.client, "extend", 59)
        edits.check_budget(self.client, "extend", 60.0)
        parts = self.plan("replace", start=3, end=7)
        receipt = parts[0]["args"]
        clip = dict(id="fake-new", duration={"value": 15.48},
                    operation=dict(source_clip_ids=["fake-source"], edit_regions=receipt["region_edits"]))
        self.assertEqual(edits.confirmed(parts, receipt, clip)["endSeconds"], 7)
        for form, song in [({**receipt, "region_edits": []}, clip), (receipt, {}),
                           (receipt, dict(id="fake-new", operation={"source_clip_ids": ["other"]})),
                           (receipt, {**clip, "operation": {**clip["operation"], "edit_regions": []}})]:
            with self.assertRaises(Failure) as caught:
                edits.confirmed(parts, form, song)
            self.assertEqual(caught.exception.error["remoteState"], "unknown")
        self.client.asking.assert_not_called()
