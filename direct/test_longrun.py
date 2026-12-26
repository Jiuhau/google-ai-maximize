"""Offline tests for podcast, scheduled tasks and agent: real pinned SDK, synthetic Google."""

import json
import os
import struct
import sys
import tempfile
import unittest
from datetime import datetime
from pathlib import Path
from unittest.mock import patch
from zoneinfo import ZoneInfo

from curl_cffi.requests import AsyncSession
from gemini_webapi.constants import Endpoint, GRPC

sys.path.insert(0, str(Path(__file__).resolve().parent))
import media
import test_worker
import worker
from longrun import agent, podcast, schedule
from test_media import Reply
from test_worker import Response, Wire
from vault import Vault, digest

CID, RESEARCH = "c_long", "c_research"
URL = "https://contribution.usercontent.google.com/download?filename=a.m4a"
WHEN = dict(date=[2026, 12, 23], time=[9, 0], timeZone="Asia/Shanghai", epoch=1797987600)
AUDIO = b"\0\0\0\x1cftypM4A " + b"mvhd" + struct.pack(">IIIII", 0, 0, 0, 1000, 61500)


def turn(cid, n, text="回答", finished=2, prompt="p", extras=None, document=None, blocks=None):
    candidate = [f"rc_{n}", [text], *([None] * 6), [finished]] + [None] * 22
    candidate[12] = extras
    candidate[30] = [document] if document else None
    return [[cid, f"r_{n}"], None, [[prompt]], [[candidate], None, None, None, blocks]]


def chip(code=1):
    return [{"8": [], "61": [["http://googleusercontent.com/audio_gen_chip/0"], "正在生成音频概览…", None, code]}]


def audio(seconds=None):
    entry = [None] * 17
    entry[2], entry[7], entry[11] = "overview.m4a", [None, URL], "audio/mp4"
    if seconds:
        entry[16] = [[seconds, 500_000_000]]
    return [{"87": [[None, entry]]}]


def report():
    item = ["im_1", None, "报告标题", "agency-placeholder-task-id", "# 正文", {"0": {"44": []}}, None, None, {"0": [1]}]
    return turn(RESEARCH, 1, "完成", document=item)


class LongWire(Wire):
    def __init__(self):
        super().__init__()
        self.turns = {RESEARCH: [report()]}
        self.tasks = []
        self.status = 3
        self.generate = []  # inner payloads
        self.writes = []  # (rpc, payload)
        self.headers = []  # of each generation request
        self.lose = False  # the stream names the conversation, then stops
        self.silent = False  # nothing reaches Google after the POST
        self.stored_zone = "Asia/Tokyo"
        self.zone_fixable = True
        self.accept_writes = True
        self.late = 0  # history reads that still show a new audio turn without its card

    def reply(self, inner):
        """What Google does with one message: (cid, turn) appended to the conversation."""
        prompt, meta = inner[0][0], inner[2]
        cid = meta[0] or CID
        n = 2 + len(self.turns.get(cid, []))
        if inner[49] == 1:
            new = turn(cid, n, "正在生成", finished=1, prompt=prompt, extras=None if self.late else chip())
        elif inner[49] == 40:
            new = turn(cid, n, "今天晴。", prompt=prompt, blocks=[self.step()])
        else:
            new = turn(cid, n, "已创建。", prompt=prompt)
            if "计划任务" in prompt:
                self.tasks.append(self.task("t-1", cid, zone=self.stored_zone, epoch=WHEN["epoch"] - 3600))
        self.turns.setdefault(cid, []).insert(0, new)
        return cid, new

    @staticmethod
    def step():
        step = [None] * 13
        step[2] = [[None, None, "查找天气"]]
        step[3], step[6] = "读取公开预报", [["Google Search"]]
        return [None] * 12 + [step]

    @staticmethod
    def task(task_id, cid="c_long", zone="Asia/Shanghai", epoch=WHEN["epoch"], status=1):
        task = [None] * 25
        task[0], task[1], task[2], task[6], task[7] = task_id, "喝水提醒", status == 1, zone, "提醒我喝水"
        task[9], task[11], task[13] = status, cid, [epoch]
        return task

    def rpc(self, name, args):
        if name == "hNvQHb":
            turns = self.turns.get(args[0], [])
            if self.late and self.generate:
                self.late -= 1
                if not self.late:
                    cid, n = args[0], len(turns) + 1
                    turns[0] = turn(cid, n, "正在生成", finished=1, extras=chip())
            return [turns]
        if name == "Ey90Ac":
            return [self.tasks or None, False, 1]
        if name == "mXV10b":
            return [[[args[0], "天气任务", self.status]]] if self.status else []
        self.writes.append((name, args))
        if name == "GzXR5e":
            self.turns.pop(args[0], None)
            return []
        if not self.accept_writes:
            return []
        if name == "CK9lTc":
            self.tasks = [t for t in self.tasks if t[0] != args[0]]
        elif name == "HRoTod":
            for t in self.tasks:
                if t[0] == args[0] and self.zone_fixable:
                    body, when = args[1], args[1][2][0]
                    t[7], t[1] = body[0][0], body[0][2]
                    t[6], t[13] = when[7][0], [WHEN["epoch"] + (when[0][0][0] - 9) * 3600]
        elif name == "xrJXie":
            sent = args[0]
            assert sent[2] is None
            self.tasks = [sent if t[0] == sent[0] else t for t in self.tasks]
        return []

    async def request(self, method, url, **kwargs):
        rpc = kwargs.get("params", {}).get("rpcids")
        if url == Endpoint.BATCH_EXEC and rpc == GRPC.GET_USER_STATUS:
            body = [None] * 14 + [1000, [[model, name, *([None] * 15), number] for model, name, number in (
                ("56fdd199312815e2", "He", 1), ("8c46e95b1a07cecc", "Auto mode", 6))]]
            return Response(json.dumps([["wrb.fr", rpc, json.dumps(body)]]))
        if url == Endpoint.BATCH_EXEC and rpc in (
                "hNvQHb", "Ey90Ac", "mXV10b", "GzXR5e", "CK9lTc", "HRoTod", "xrJXie"):
            args = json.loads(json.loads(kwargs["data"]["f.req"])[0][0][1])
            self.events.append(rpc)
            return Response(json.dumps([["wrb.fr", rpc, json.dumps(self.rpc(rpc, args))]]))
        if method == "GET" and url == URL:
            assert kwargs["allow_redirects"] is False
            return Reply(content=AUDIO, kind="audio/mp4")
        if url != Endpoint.GENERATE:
            return await super().request(method, url, **kwargs)
        inner = json.loads(json.loads(kwargs["data"]["f.req"])[1])
        self.generate.append(inner)
        self.headers.append(kwargs.get("headers") or {})
        self.posts.append(inner[2])
        if self.mode == "limit":
            return self.frame([["wrb.fr", None, None, None, None, [None, None, [[None, [1037]]]]]])
        if self.silent:
            return Response("")
        cid, new = self.reply(inner)
        body = [None] * 26
        body[1] = [cid, new[0][1]]
        if not self.lose:
            body[4] = [new[3][0][0]]
            body[25] = "context"
        return self.frame([["wrb.fr", None, json.dumps(body)]])

    @staticmethod
    def frame(rows):
        frame = json.dumps(rows)
        return Response(f"{len(frame) + 1}\n{frame}")


class Base(unittest.TestCase):
    enroll = test_worker.DirectTests.enroll

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.enterContext(patch.dict(os.environ, GAM_HOME=tmp.name, GEMINI_COOKIE_PATH=tmp.name))
        self.wire = LongWire()
        self.enterContext(patch.object(AsyncSession, "request", self.wire.request))
        self.state = self.enroll("alpha")
        self.stage = self.home / "direct" / "staging" / "one"
        self.stage.mkdir(parents=True)

    def call(self, action, operation, **data):
        return worker.process(dict(action=action, accountId="alpha", expectedIdentity=self.state["identity"],
                                   stagingDir=str(self.stage), input=dict(data, operation=operation)))

    def ok(self, *args, **data):
        reply = self.call(*args, **data)
        self.assertTrue(reply["ok"], reply)
        return reply["result"]

    def error(self, *args, **data):
        reply = self.call(*args, **data)
        self.assertFalse(reply["ok"], reply)
        return reply["error"]["code"], reply["error"]["remoteState"]

    def saved(self):
        return Vault("alpha").load()


class PodcastTests(Base):
    def setUp(self):
        super().setUp()
        self.enterContext(patch.object(podcast, "CARD_WAIT", 0.2))
        self.enterContext(patch.object(podcast, "CARD_POLL", 0))
        vault = Vault("alpha")
        with vault.locked():
            state = vault.load()
            state["research"] = {RESEARCH: dict(stage="completed", key="k")}
            state["chats"][RESEARCH] = [RESEARCH, "r_1", "rc_1", *([None] * 6), ""]
            vault.save(state)

    def generate(self, request="one"):
        return self.call("podcast", "generate", requestId=request, externalConversationId=RESEARCH)

    def test_generate_sends_the_report_once_then_reads_the_audio_back(self):
        result = self.generate()["result"]
        self.assertEqual((result["state"], result["externalId"]), ("generating", "r_3"))
        inner, = self.wire.generate
        self.assertEqual((inner[0][0], inner[9], inner[17], inner[49], inner[79]),
                         ("生成音频概览", [["audio_gen_tool"]], [[2]], 1, 6))
        self.assertEqual(inner[42], [["im_1", "", "报告标题", None, "# 正文", {"0": {"44": []}}, None, None, {"0": [1]}]])
        self.assertEqual((inner[71][0], inner[71][7], inner[2][:2]), (RESEARCH, "", [RESEARCH, "r_1"]))
        saved = self.saved()
        self.assertEqual((saved["pending"], saved["chats"][RESEARCH][1]), (None, "r_3"))
        self.assertEqual(self.generate()["error"]["code"], "DUPLICATE")

        read = dict(externalConversationId=RESEARCH, externalId="r_3")
        self.assertEqual(self.ok("podcast", "read", **read)["state"], "generating")
        self.wire.turns[RESEARCH][0] = turn(RESEARCH, 3, "好了", extras=audio(75))
        done = self.ok("podcast", "read", **read)
        self.assertEqual((done["state"], done["durationMs"], done["mimeType"]), ("done", 75_500, "audio/mp4"))
        self.assertEqual((self.stage / done["files"][0]["name"]).read_bytes(), AUDIO)
        self.assertEqual(len(self.wire.generate), 1)

    def test_waits_for_the_card_that_history_shows_late(self):
        self.wire.late = 2
        self.assertEqual(self.generate()["result"]["state"], "generating")
        self.assertIn("r_3", self.saved()["podcasts"])
        self.assertEqual(len(self.wire.generate), 1)

    def test_reply_without_a_card_fails_after_the_wait(self):
        self.wire.late = 10**9
        self.assertEqual(self.generate()["result"]["state"], "failed")
        self.assertIsNone(self.saved()["pending"])
        self.assertNotIn("podcasts", self.saved())

    def test_duration_falls_back_to_the_file_and_a_dropped_card_fails(self):
        self.generate()
        read = dict(externalConversationId=RESEARCH, externalId="r_3")
        self.wire.turns[RESEARCH][0] = turn(RESEARCH, 3, "好了", extras=audio())
        self.assertEqual(self.ok("podcast", "read", **read)["durationMs"], 61_500)
        self.wire.turns[RESEARCH][0] = turn(RESEARCH, 3, "无法生成", extras=chip(3))
        self.assertEqual(self.ok("podcast", "read", **read)["state"], "failed")
        self.wire.turns[RESEARCH][0] = turn(RESEARCH, 3, "出了点问题。请重试。", finished=2, extras=chip())
        failed = self.ok("podcast", "read", **read)
        self.assertEqual((failed["state"], failed["notice"]), ("failed", "出了点问题。请重试。"))

    def test_lost_stream_is_settled_by_the_conversation(self):
        self.wire.lose = True
        self.assertEqual(self.generate()["result"]["state"], "generating")
        self.assertIsNone(self.saved()["pending"])
        self.assertEqual(len(self.wire.generate), 1)

    def test_nothing_in_the_conversation_stays_pending_and_is_never_resent(self):
        self.wire.silent = True
        self.assertEqual(self.generate()["error"]["remoteState"], "unknown")
        self.assertEqual(self.saved()["pending"], digest("one"))
        self.assertEqual(self.generate("two")["error"]["code"], "PENDING")
        self.assertEqual(len(self.wire.generate), 1)

    def test_only_own_research_and_own_audio(self):
        self.assertEqual(self.error("podcast", "generate", requestId="x", externalConversationId="c_other")[0],
                         "TURN_MISMATCH")
        self.assertEqual(self.error("podcast", "read", externalConversationId=RESEARCH, externalId="r_1")[0],
                         "TURN_MISMATCH")
        self.assertEqual(self.wire.generate, [])

    def test_paid_fallback_blocks_the_send(self):
        self.wire.mode = "paid"
        self.assertEqual(self.generate()["error"]["code"], "QUOTA_UNAVAILABLE")
        self.assertEqual(self.wire.generate, [])

    def test_mpeg_duration_sums_frames(self):
        frame = b"\xff\xfb\x90\x00" + bytes(413)  # 128 kbit/s, 44.1 kHz
        self.assertEqual(podcast.measure(frame * 100), 2612)


class ScheduleTests(Base):
    def create(self, request="one"):
        return self.call("schedule", "create", requestId=request, prompt="提醒我喝水", when=WHEN)

    def finish(self, final=False):
        return self.ok("schedule", "finish", requestId="one", final=final)

    def view(self):
        return self.ok("schedule", "read")["schedules"]

    def change(self, operation, version, request, **data):
        return self.call("schedule", operation, requestId=request, externalId="t-1",
                         expectedVersionId=version, **data)

    def test_creation_names_the_automatic_mode_and_no_tool(self):
        self.assertTrue(self.create()["ok"])
        inner, selector = self.wire.generate[0], json.loads(self.wire.headers[0][media.MODEL_HEADER])
        self.assertEqual((selector[4], inner[79], inner[49]), (media.AUTO_MODE, 6, None))

    def test_lost_reply_is_reconciled_and_the_zone_corrected(self):
        self.wire.lose = True
        self.assertEqual(self.create()["result"]["state"], "pending")
        self.assertIn("2026 年 12 月 23 日 09:00", self.wire.generate[0][0][0])
        self.assertIn("Asia/Shanghai", self.wire.generate[0][0][0])
        self.assertEqual(self.create("two")["error"]["code"], "PENDING")
        done = self.finish()
        self.assertEqual((done["state"], done["taskState"], done["timeZone"], done["epoch"]),
                         ("done", "active", "Asia/Shanghai", WHEN["epoch"]))
        self.assertEqual([name for name, _ in self.wire.writes], ["HRoTod"])
        self.assertIsNone(self.saved()["pending"])
        self.assertNotIn("scheduleCreate", self.saved())
        self.assertEqual(len(self.wire.generate), 1)

    def test_a_task_that_cannot_be_retimed_is_removed(self):
        self.wire.zone_fixable = False
        self.create()
        self.assertEqual(self.finish()["state"], "failed")
        self.assertEqual(self.wire.tasks, [])
        self.assertIsNone(self.saved()["pending"])

    def test_missing_task_fails_only_after_a_reply(self):
        self.wire.silent = True
        self.create()
        self.assertEqual(self.finish(final=True)["state"], "pending")
        self.assertEqual(self.saved()["pending"], digest("one"))

    def test_reply_without_a_task_is_a_known_failure(self):
        self.wire.reply = lambda inner: (CID, turn(CID, 2, "做不到"))
        self.create()
        self.assertEqual(self.finish()["state"], "pending")
        self.assertEqual(self.finish(final=True)["state"], "failed")
        self.assertIsNone(self.saved()["pending"])

    def test_pause_resume_retime_delete_with_versions(self):
        self.wire.tasks = [self.wire.task("t-1")]
        first, = self.view()
        paused = self.change("pause", first["versionId"], "p")["result"]
        self.assertEqual(paused["taskState"], "paused")
        self.assertNotEqual(paused["versionId"], first["versionId"])
        writes = len(self.wire.writes)
        self.assertEqual(self.change("resume", first["versionId"], "stale")["error"]["code"], "TURN_MISMATCH")
        self.assertEqual(len(self.wire.writes), writes)
        resumed = self.change("resume", paused["versionId"], "r")["result"]
        self.assertEqual(resumed["taskState"], "active")
        later = dict(WHEN, time=[10, 0], epoch=WHEN["epoch"] + 3600)
        moved = self.change("update", resumed["versionId"], "u", when=later)["result"]
        self.assertEqual((moved["epoch"], moved["prompt"]), (later["epoch"], "提醒我喝水"))
        self.assertEqual(self.change("pause", moved["versionId"], "p")["error"]["code"], "DUPLICATE")
        gone = self.change("delete", moved["versionId"], "d")["result"]
        self.assertEqual((gone["taskState"], self.view()), ("deleted", []))
        self.assertEqual(self.ok("schedule", "read", externalId="t-1")["taskState"], "deleted")
        self.assertEqual(self.wire.generate, [])
        self.assertIsNone(self.saved()["pending"])

    def test_a_one_off_request_is_byte_for_byte_what_it_always_was(self):
        """Nothing a caller without a repeat rule sends may move."""
        self.assertEqual(schedule.creation_prompt(dict(prompt="提醒我喝水", when=WHEN)),
                         "请创建一个计划任务，只执行一次，直接创建，不要追问。\n"
                         "执行时间：2026 年 12 月 23 日 09:00（24 小时制，时区 Asia/Shanghai）。\n"
                         "到时要做的事：提醒我喝水")
        self.assertEqual(schedule.edit_payload("t-1", "提醒我喝水", "喝水提醒", WHEN),
                         ["t-1", [["提醒我喝水", None, "喝水提醒"], None,
                                  [[[[9]], None, None, 1, None, [2026, 12, 23], None, ["Asia/Shanghai"]]],
                                  None, None, [1]],
                          [["schedules", "notification_options"]]])
        self.wire.tasks = [self.wire.task("t-1")]
        first, = self.view()
        self.assertNotIn("repeat", first)
        self.assertEqual(first["versionId"], digest("\0".join(
            ("t-1", "喝水提醒", "提醒我喝水", "Asia/Shanghai", str(WHEN["epoch"]), "active")))[:32])
        self.create()
        self.assertEqual([name for name, _ in self.wire.writes], [])
        self.assertEqual(self.saved()["scheduleCreate"]["when"], WHEN)
        self.assertNotIn("repeat", self.saved()["scheduleCreate"])

    def test_every_repeat_rule_lands_in_its_own_native_slot(self):
        for rule, slot, value in (
            (dict(mode="hourly", minute=30), 17, [30]),
            (dict(mode="hourly", minute=0), 17, []),
            (dict(mode="daily", hour=10), 3, [[10]]),
            (dict(mode="daily", hour=0), 3, [[]]),
            (dict(mode="weekly", hour=9, weekdays=[1, 3, 5]), 4, [[1, 3, 5], [9]]),
            (dict(mode="monthly", hour=10, dayOfMonth=15), 18, [[15], [10]]),
            (dict(mode="yearly", hour=9, month=5, dayOfMonth=26), 19, [[None, 5, 26], [9]]),
        ):
            repeat = dict(rule, timeZone="Asia/Shanghai", endEpoch=None)
            self.assertTrue(schedule.valid_repeat(repeat), repeat)
            sent, = schedule.repeat_payload(self.wire.task("t-1"), "提醒我喝水", "喝水提醒", repeat)
            self.assertEqual(sent[slot], value)
            self.assertEqual([sent[2], sent[13], sent[14], sent[20]], [None] * 4)
            self.assertEqual((sent[1], sent[6], sent[7]), ("喝水提醒", "Asia/Shanghai", "提醒我喝水"))
            self.assertEqual([index for index in schedule.RECUR.values() if sent[index] is not None], [slot])
            # What Google returns in the list is read back as the same rule.
            self.assertEqual(schedule.read_repeat(sent), repeat)

    def test_creating_a_repeating_task_asks_for_it_and_then_enforces_it(self):
        repeat = dict(mode="weekly", timeZone="Asia/Shanghai", hour=9, weekdays=[1, 3], endEpoch=None)
        reply = self.call("schedule", "create", requestId="one", prompt="提醒我喝水", repeat=repeat)
        self.assertTrue(reply["ok"], reply)
        self.assertIn("每周的 周一、周三 09:00 执行", self.wire.generate[0][0][0])
        self.assertEqual(self.saved()["scheduleCreate"]["repeat"], repeat)
        done = self.finish()
        self.assertEqual((done["state"], done["taskState"], done["repeat"]), ("done", "active", repeat))
        self.assertEqual([name for name, _ in self.wire.writes], ["xrJXie"])
        self.assertIsNone(self.saved()["pending"])
        # The version now moves with the rule, which a one-off task's never does.
        first, = self.view()
        self.assertEqual(first["repeat"], repeat)
        self.assertNotEqual(first["versionId"], digest("\0".join(
            ("t-1", "喝水提醒", "提醒我喝水", "Asia/Shanghai", "None", "active")))[:32])

    def test_update_moves_between_a_rule_and_a_single_time(self):
        self.wire.tasks = [self.wire.task("t-1")]
        first, = self.view()
        repeat = dict(mode="monthly", timeZone="Asia/Tokyo", hour=10, dayOfMonth=15, endEpoch=None)
        moved = self.change("update", first["versionId"], "u", repeat=repeat)["result"]
        self.assertEqual((moved["repeat"], moved["timeZone"], moved["epoch"]), (repeat, "Asia/Tokyo", None))
        self.assertEqual([name for name, _ in self.wire.writes], ["xrJXie"])
        # Dropping a rule cannot go through the time-only edit: it would leave the rule behind.
        back = self.change("update", moved["versionId"], "b", when=WHEN)["result"]
        self.assertNotIn("repeat", back)
        self.assertEqual((back["epoch"], back["timeZone"]), (WHEN["epoch"], "Asia/Shanghai"))
        self.assertEqual([name for name, _ in self.wire.writes], ["xrJXie", "xrJXie"])
        self.assertEqual(self.wire.writes[1][1][0][20], [[WHEN["epoch"]]])
        # A task that never repeated still takes the time-only edit, unchanged.
        later = dict(WHEN, time=[10, 0], epoch=WHEN["epoch"] + 3600)
        self.change("update", back["versionId"], "c", when=later)
        self.assertEqual([name for name, _ in self.wire.writes], ["xrJXie", "xrJXie", "HRoTod"])

    def test_a_rule_this_client_cannot_read_is_listed_but_never_rewritten(self):
        # Rules the web client never writes: an odd minute, days out of order, a clock with
        # minutes in it. One of them in the list used to make the whole list fail.
        for slot, value in ((17, [7]), (4, [[3, 1], [9]]), (3, [[9, 30]]), (18, [[15], [9, 30]])):
            with self.subTest(slot=slot):
                odd = self.wire.task("t-odd")
                odd[slot] = value
                self.assertRaises(schedule.UnknownRepeat, schedule.read_repeat, odd)
                view = schedule.project(odd)
                self.assertTrue(view["repeatUnknown"])
                self.assertNotIn("repeat", view)
                # It is not passed off as a one-off: the version says it is something else.
                self.assertNotEqual(view["versionId"], schedule.project(self.wire.task("t-odd"))["versionId"])

        odd = self.wire.task("t-1")
        odd[3] = [[9, 30]]
        self.wire.tasks = [odd]
        listed, = self.view()
        self.assertTrue(listed["repeatUnknown"])
        # Retiming it blind would move it to 09:00, so nothing is written at all.
        error = self.change("update", listed["versionId"], "u", when=WHEN)["error"]
        self.assertEqual(error["code"], "UNSUPPORTED_SETTING")
        self.assertEqual(self.wire.writes, [])
        # Pausing and deleting never touch the rule, so they stay available.
        self.assertTrue(self.change("pause", listed["versionId"], "p")["ok"])

    def test_a_rule_google_did_not_keep_is_reported_not_claimed(self):
        self.wire.tasks = [self.wire.task("t-1")]
        first, = self.view()
        self.wire.accept_writes = False
        error = self.change("update", first["versionId"], "u",
                            repeat=dict(mode="daily", timeZone="Asia/Shanghai", hour=9,
                                        endEpoch=None))["error"]
        self.assertEqual((error["code"], error["remoteState"]), ("WRITE_REJECTED", "completed"))

    def test_an_end_date_travels_as_an_instant_and_its_wording_does_not(self):
        wanted = dict(mode="daily", timeZone="Asia/Shanghai", hour=9,
                      endEpoch=1800921600, endDate="2027-01-26")
        self.assertTrue(schedule.valid_repeat(wanted))
        sent, = schedule.repeat_payload(self.wire.task("t-1"), "提醒我喝水", "喝水提醒", wanted)
        self.assertEqual(sent[14], [1800921600])
        # The wording never reaches Google, so a read-back rule that lacks it still matches.
        self.assertEqual(schedule.read_repeat(sent), {k: v for k, v in wanted.items() if k != "endDate"})
        self.assertTrue(schedule.same_repeat(schedule.read_repeat(sent), wanted))
        self.assertFalse(schedule.same_repeat(dict(wanted, endEpoch=1800921601), wanted))
        self.assertFalse(schedule.same_repeat(dict(wanted, endEpoch=None, endDate=None), wanted))
        # Asking for no end at all is the same as asking for a null end.
        asked = dict(mode="daily", timeZone="Asia/Shanghai", hour=4)
        self.assertTrue(schedule.same_repeat(dict(asked, endEpoch=None), asked))

    def test_a_rule_gemini_already_got_right_is_not_written_again(self):
        """Gemini usually builds the rule itself, keeping the next run it worked out."""
        task = self.wire.task("t-1")
        task[3], task[6] = [[4]], "Asia/Shanghai"
        self.wire.tasks = [task]
        view, = self.view()
        self.assertEqual(view["repeat"], dict(mode="daily", hour=4, timeZone="Asia/Shanghai", endEpoch=None))
        self.assertEqual(view["epoch"], WHEN["epoch"])
        self.assertTrue(schedule.kept(task, dict(repeat=dict(mode="daily", timeZone="Asia/Shanghai", hour=4))))

    def test_requests_that_are_not_the_web_client_s_own_are_refused(self):
        for repeat in (
            dict(mode="minutely", timeZone="Asia/Shanghai", minute=5),
            dict(mode="hourly", timeZone="Asia/Shanghai", minute=7),
            dict(mode="daily", timeZone="Asia/Shanghai", hour=24),
            dict(mode="weekly", timeZone="Asia/Shanghai", hour=9, weekdays=[3, 1]),
            dict(mode="weekly", timeZone="Asia/Shanghai", hour=9, weekdays=[]),
            dict(mode="weekly", timeZone="Asia/Shanghai", hour=9, weekdays=[8]),
            dict(mode="monthly", timeZone="Asia/Shanghai", hour=9, dayOfMonth=32),
            dict(mode="yearly", timeZone="Asia/Shanghai", hour=9, dayOfMonth=1, month=13),
            dict(mode="daily", timeZone="Asia/Shanghai", hour=9, weekdays=[1]),
            dict(mode="daily", timeZone="Asia/Shanghai", hour=9, nonsense=1),
        ):
            self.assertFalse(schedule.valid_repeat(repeat), repeat)
            self.assertEqual(self.call("schedule", "create", requestId="one", prompt="x",
                                       repeat=repeat)["error"]["code"], "INVALID_REQUEST")
        # A request may name one timing, never two and never none.
        self.assertEqual(self.call("schedule", "create", requestId="one", prompt="x", when=WHEN,
                                   repeat=dict(mode="daily", timeZone="Asia/Shanghai", hour=9))["error"]["code"],
                         "INVALID_REQUEST")
        self.assertEqual(self.call("schedule", "create", requestId="one", prompt="x")["error"]["code"],
                         "INVALID_REQUEST")

    def test_a_write_google_ignored_is_reported(self):
        self.wire.tasks = [self.wire.task("t-1")]
        first, = self.view()
        self.wire.accept_writes = False
        error = self.change("delete", first["versionId"], "d")["error"]
        self.assertEqual((error["code"], error["remoteState"]), ("WRITE_REJECTED", "completed"))
        self.assertIsNone(self.saved()["pending"])

    def test_listing_runs_beside_the_worker_holding_the_account(self):
        self.wire.tasks = [self.wire.task("t-1")]
        before = Vault("alpha").path.read_bytes()
        with Vault("alpha").locked():
            for request in (dict(action="probe", accountId="alpha"),
                            dict(action="schedule", accountId="alpha", expectedIdentity=self.state["identity"],
                                 input=dict(operation="read"))):
                reply = worker.process(dict(request, shared=True))
                self.assertTrue(reply["ok"], reply)
        self.assertEqual(reply["result"]["schedules"][0]["externalId"], "t-1")
        self.assertEqual(Vault("alpha").path.read_bytes(), before)

    def test_quota_gate_covers_writes(self):
        self.wire.tasks = [self.wire.task("t-1")]
        first, = self.view()
        self.wire.mode = "paid"
        self.assertEqual(self.change("delete", first["versionId"], "d")["error"]["code"], "QUOTA_UNAVAILABLE")
        self.assertEqual(self.create()["error"]["code"], "QUOTA_UNAVAILABLE")
        self.assertEqual((self.wire.writes, self.wire.generate), ([], []))


class AgentTests(Base):
    def start(self, request="one"):
        return self.call("agent", "start", requestId=request, prompt="查今天上海天气并总结")

    def read(self):
        return self.ok("agent", "read", externalConversationId=CID)

    def test_start_uses_task_mode_and_reads_steps(self):
        self.assertEqual(self.start()["result"], dict(externalConversationId=CID, state="running"))
        inner, = self.wire.generate
        self.assertEqual((inner[49], inner[79], inner[83], len(inner)), (40, 1, 1, 99))
        self.assertIn("不要执行下单", inner[0][0])
        self.wire.status = 2
        self.assertEqual(self.read()["state"], "running")
        self.wire.status = 3
        done = self.read()
        self.assertEqual((done["state"], done["summary"]), ("completed", "今天晴。"))
        self.assertEqual(done["steps"], [dict(stepId="s1", summary="查找天气：读取公开预报",
                                              evidenceRefs=["Google Search"])])
        self.assertEqual(self.start()["error"]["code"], "DUPLICATE")

    def test_a_step_opened_and_closed_is_listed_once_with_its_tool_and_outcome(self):
        def block(state=None, title=None, **parts):
            step = [None] * 15
            if title:
                step[2] = [["", state, title]]
            for index, value in parts.items():
                step[int(index[1:])] = value
            return [None] * 12 + [step]

        call = [["", "", "", 1, "Google Search"]]
        turn = [None, None, None, [None, None, None, None, [
            block(1, "查天气", i9="计划查天气"),
            block(i3="正在查"),
            block(i0=call),
            block(i6=[["Google Search"]]),
            block(2, "查天气", i9="汇总了气温。"),
            block(i14=["rc", "汇总了气温。"]),
            block(1, "查空气质量"),
        ]]]
        self.assertEqual(agent.steps(turn), [
            dict(stepId="s1", summary="查天气：汇总了气温。", evidenceRefs=["Google Search"]),
            dict(stepId="s2", summary="查空气质量", evidenceRefs=["gemini"])])

    def test_a_read_beside_the_account_never_cancels(self):
        self.start()
        self.wire.status = 4
        reply = worker.process(dict(action="agent", accountId="alpha", expectedIdentity=self.state["identity"],
                                    shared=True, input=dict(operation="read", externalConversationId=CID)))
        self.assertEqual(reply["error"]["code"], "ACCOUNT_BUSY", reply)
        self.assertEqual(self.wire.writes, [])

    def test_waiting_task_is_never_confirmed_and_cancelled_by_default(self):
        self.start()
        self.wire.status = 4
        result = self.read()
        self.assertEqual((result["state"], result["cancelled"]), ("needsConfirmation", True))
        self.assertEqual(self.wire.writes, [("GzXR5e", [CID])])
        self.assertEqual(self.read()["state"], "cancelled")
        self.assertEqual(len(self.wire.generate), 1)

    def test_ordinary_reply_is_not_reported_as_a_task(self):
        self.start()
        self.wire.status = None
        self.assertEqual(self.read()["state"], "failed")

    def test_lost_stream_keeps_the_task_and_never_resends(self):
        self.wire.lose = True
        self.assertEqual(self.start()["result"]["state"], "running")
        self.assertIsNone(self.saved()["pending"])
        self.assertEqual(len(self.wire.generate), 1)

    def test_no_conversation_stays_pending(self):
        self.wire.silent = True
        self.assertEqual(self.start()["error"]["remoteState"], "unknown")
        self.assertEqual(self.start("two")["error"]["code"], "PENDING")

    def test_only_own_tasks(self):
        self.assertEqual(self.error("agent", "read", externalConversationId="c_other")[0], "TURN_MISMATCH")


if __name__ == "__main__":
    unittest.main()
