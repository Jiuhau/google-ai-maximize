"""Offline feature tests: the real pinned SDK over a synthetic Google, no network."""

import base64
import hashlib
import json
import os
import shutil
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest.mock import patch

from curl_cffi.requests import AsyncSession
from gemini_webapi.constants import Endpoint, GRPC

sys.path.insert(0, str(Path(__file__).resolve().parent))
import features
import media
import test_worker
import worker
from features import canvas, image, slides
from test_worker import Response, Wire
from vault import Vault

CID = "c_media"
PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")
HTML = "<!doctype html><html><body><button id='b'>0</button></body></html>"
DECK = """<!doctype html><html><head><style>.slide{}</style></head><body>
<section class="slide"><h1>咖啡的起源</h1><p>豆子</p></section>
<section class="slide"><h2>冲煮方法</h2></section>
<div class="slide"><p>如何品尝</p></div>
<script>const slide = 1;</script></body></html>"""


def image_candidate(n):
    entry = [[None, None, None, [None, None, "alt", "https://lh3.googleusercontent.com/preview"]], ["img-1"]]
    rich = [None] * 8
    rich[7] = [[entry]]
    native = [f"rc_{n}", ["http://googleusercontent.com/image_generation_content/0"], *([None] * 6), [2]]
    return native + [None] * 3 + [rich]


def canvas_candidate(n, content, kind=2, language="html", name="counter.html"):
    native = [f"rc_{n}", ["已创建。"], *([None] * 6), [2]] + [None] * 22
    item = ["canvas-1", None, "标题", None, f"```{language}\n{content}\n```", None, None, None, None,
            name, kind, None, None, None, [content, language]]
    native[30] = [item]
    return native


def restarted_candidate(n, abandoned, content):
    native = canvas_candidate(n, abandoned, name="pomodoro.html")
    first, second = native[30][0], canvas_candidate(n, content, name="pomodoro_timer.html")[30][0]
    second[0] = "canvas-2"
    native[30] = [first + [None] * 19 + [False], second + [None] * 19 + [True]]
    return native


def deck_candidate(n, content):
    """The shape a real presentation arrived in: kind 15, empty content, HTML in slot 19."""
    native = canvas_candidate(n, "", kind=15, name="coffee.html")
    item = native[30][0] + [None] * 20
    item[4], item[14] = None, None
    item[19] = [content, content + "<script></script>"]
    native[30] = [item[:35]]
    return native


class Reply(Response):
    def __init__(self, text="", content=b"", kind="text/plain"):
        super().__init__(text)
        self.content, self.headers = content, {"content-type": kind}


class MediaWire(Wire):
    def __init__(self):
        super().__init__()
        self.candidate = None
        self.history = None
        self.generate = []  # (inner payload, headers)
        self.uploads = []
        self.gets = []
        self.lose = False  # the stream names the conversation, then stops
        self.full_size = True
        self.broken = False  # every media download fails

    async def request(self, method, url, **kwargs):
        rpc = kwargs.get("params", {}).get("rpcids")
        if url == Endpoint.BATCH_EXEC and rpc == GRPC.DOWNLOAD_GENERATED_IMAGE:
            body = ["https://lh3.googleusercontent.com/original"] if self.full_size else []
            return Response(json.dumps([["wrb.fr", rpc, json.dumps(body)]]))
        if url == Endpoint.BATCH_EXEC and rpc == GRPC.LIST_CONVERSATION_TURNS:
            self.events.append(rpc)
            body = [[[[CID, "r_1"], None, None, [[self.history or self.candidate]]]]]
            return Response(json.dumps([["wrb.fr", rpc, json.dumps(body)]]))
        if url == Endpoint.UPLOAD:
            assert kwargs["allow_redirects"] is False
            self.uploads.append(url)
            return Reply("/contrib_service/ttl_1d/fixture")
        if method == "GET" and url != Endpoint.INIT:
            assert kwargs["allow_redirects"] is False
            self.gets.append(url)
            if self.broken:
                raise OSError("connection reset")
            if url.endswith("original=d-I?alr=yes"):
                return Reply(content=b"https://work.fife.usercontent.google.com/hop")
            return Reply(content=PNG, kind="image/png")
        if url != Endpoint.GENERATE:
            return await super().request(method, url, **kwargs)
        inner = json.loads(json.loads(kwargs["data"]["f.req"])[1])
        self.generate.append((inner, dict(kwargs["headers"])))
        self.posts.append(inner[2])
        if self.mode == "limit":
            return self.frame([["wrb.fr", None, None, None, None, [None, None, [[None, [1037]]]]]])
        body = [None] * 26
        body[1] = [CID, "r_1"]
        if not self.lose:
            body[4] = [self.candidate]
            body[25] = "context"
        return self.frame([["wrb.fr", None, json.dumps(body)]])

    @staticmethod
    def frame(rows):
        frame = json.dumps(rows)
        return Response(f"{len(frame) + 1}\n{frame}")


class MediaTests(unittest.TestCase):
    enroll = test_worker.DirectTests.enroll

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.enterContext(patch.dict(os.environ, GAM_HOME=tmp.name, GEMINI_COOKIE_PATH=tmp.name))
        self.wire = MediaWire()
        self.enterContext(patch.object(AsyncSession, "request", self.wire.request))
        self.state = self.enroll("alpha")
        self.stage = self.home / "direct" / "staging" / "one"
        self.stage.mkdir(parents=True)

    def call(self, action, operation, stage=None, **data):
        return worker.process(dict(action=action, accountId="alpha", expectedIdentity=self.state["identity"],
                                   stagingDir=str(stage or self.stage), input=dict(data, operation=operation)))

    def saved(self):
        return Vault("alpha").load()

    def file(self, entry):
        data = (self.stage / entry["name"]).read_bytes()
        self.assertEqual((len(data), hashlib.sha256(data).hexdigest()), (entry["sizeBytes"], entry["sha256"]))
        return data

    def test_image_generation_downloads_original_into_staging(self):
        self.wire.candidate = image_candidate(1)
        result = self.call("image", "generate", prompt="橘猫", requestId="one")["result"]
        self.assertEqual((result["state"], result["externalConversationId"], result["turnId"]),
                         ("done", CID, "rc_1"))
        self.assertEqual(self.file(result["files"][0]), PNG)
        self.assertEqual(result["files"][0]["name"], "image-1.png")
        self.assertEqual(self.wire.gets, ["https://lh3.googleusercontent.com/original=d-I?alr=yes",
                                          "https://work.fife.usercontent.google.com/hop"])
        inner, headers = self.wire.generate[0]
        self.assertIn("橘猫", inner[0][0])
        self.assertEqual((len(inner), inner[49], inner[54], inner[55]), (99, 14, [], []))
        self.assertEqual(inner[0][9], [None] * 6 + [[None] * 10 + [3]])
        self.assertIn("[4,5,6,8,16]", headers[media.MODEL_HEADER])
        self.assertEqual(len(self.wire.posts), 1)
        state = self.saved()
        self.assertIsNone(state["pending"])
        self.assertEqual(state["media"][CID]["tool"], "gemini.image")
        repeat = self.call("image", "generate", prompt="橘猫", requestId="one")
        self.assertEqual(repeat["error"]["code"], "DUPLICATE")
        self.assertEqual(len(self.wire.posts), 1)

    def test_failed_download_is_read_back_never_called_unsent(self):
        self.wire.candidate, self.wire.broken = image_candidate(1), True
        result = self.call("image", "generate", prompt="橘猫", requestId="one")["result"]
        self.assertEqual((result["state"], result["externalConversationId"], "files" in result),
                         ("downloadFailed", CID, False))
        self.assertIsNone(self.saved()["pending"])
        again = self.call("image", "read", externalConversationId=CID)["result"]
        self.assertEqual(again["state"], "downloadFailed")
        self.wire.broken = False
        read = self.call("image", "read", externalConversationId=CID, stage=self.second())["result"]
        self.assertEqual(read["state"], "done")
        self.assertEqual(len(self.wire.posts), 1)

    def test_unexpected_error_after_the_send_is_unknown(self):
        self.wire.candidate = canvas_candidate(1, HTML)
        with patch.object(media, "settle", side_effect=OSError("disk")):
            error = self.call("canvas", "create", prompt="x", requestId="one", kind="app")["error"]
        self.assertEqual((error["code"], error["remoteState"]), ("UNCERTAIN", "unknown"))
        self.assertEqual(len(self.wire.posts), 1)

    def test_image_preview_fallback(self):
        self.wire.candidate, self.wire.full_size = image_candidate(1), False
        result = self.call("image", "generate", prompt="橘猫", requestId="one")["result"]
        self.assertEqual(result["state"], "done")
        self.assertEqual(self.wire.gets, ["https://lh3.googleusercontent.com/preview=s2048-rj"])

    def test_a_1k_picture_is_delivered_as_made_also_when_read_again(self):
        self.wire.candidate = image_candidate(1)
        self.call("image", "generate", prompt="橘猫", requestId="one", size="1K")
        self.call("image", "read", externalConversationId=CID, stage=self.second())
        self.assertEqual(self.wire.gets, ["https://lh3.googleusercontent.com/preview=s2048-rj"] * 2)
        self.state = self.enroll("beta")
        worker.process(dict(action="image", accountId="beta", expectedIdentity=self.state["identity"],
                            stagingDir=str(self.stage), input=dict(operation="generate", prompt="x", requestId="one", size="2K")))
        self.assertEqual(self.wire.gets[2], "https://lh3.googleusercontent.com/original=d-I?alr=yes")

    def test_edit_uploads_the_staged_files_once_each(self):
        self.wire.candidate = image_candidate(1)
        for name in ("input-1.png", "input-2.png"):
            (self.stage / name).write_bytes(PNG)
        result = self.call("image", "blend", prompt="融合", requestId="one",
                           files=["input-1.png", "input-2.png"])["result"]
        self.assertEqual(result["state"], "done")
        self.assertEqual(len(self.wire.uploads), 2)
        attached = self.wire.generate[0][0][0][3]
        self.assertEqual([item[1] for item in attached], ["input-1.png", "input-2.png"])
        self.assertEqual((self.wire.generate[0][0][49], len(self.wire.generate[0][0][0])), (14, 10))

    def test_picture_settings_go_where_the_web_client_puts_them(self):
        self.wire.candidate = image_candidate(1)
        (self.stage / "input-1.png").write_bytes(PNG)
        (self.stage / "input-2.png").write_bytes(PNG)
        both = [None] * 9 + [3]
        for index, (operation, files, chosen, slot, chips) in enumerate((
                ("generate", [], dict(aspectRatio="16:9", size="2K"), ["16:9", None, None, "2K"], [63, 81]),
                ("generate", [], dict(size="1K"), [None, None, None, "1K"], [80]),
                ("edit", ["input-1.png"], dict(aspectRatio="3:4"), ["3:4", None, None, None], [60]),
                ("blend", ["input-1.png", "input-2.png"], dict(aspectRatio="3:4", size="1K"),
                 ["3:4", None, None, "1K"], [60, 80]))):
            self.state = self.enroll(f"beta-{index}")
            result = worker.process(dict(
                action="image", accountId=f"beta-{index}", expectedIdentity=self.state["identity"],
                stagingDir=str(self.stage),
                input=dict(chosen, operation=operation, prompt="x", requestId="one", files=files)))["result"]
            self.assertEqual(result["state"], "done")
            inner = self.wire.generate[-1][0]
            self.assertEqual(inner[0][9], [None] * 6 + [[None, [None, *slot], *both[1:]]])
            self.assertEqual((inner[49], inner[54], inner[55]), (14, [], [chips]))
            self.assertEqual([item[1] for item in inner[0][3] or []], files)

    def test_every_offered_picture_setting_has_its_chip(self):
        chips = [*image.ASPECTS.values(), *image.SIZES.values()]
        self.assertTrue(all(chips))
        self.assertEqual(len(set(chips)), 7)

    def test_unknown_picture_settings_are_never_sent(self):
        for change in (dict(aspectRatio="21:9"), dict(size="4K"), dict(size="2k"), dict(size=""), dict(aspectRatio=169)):
            reply = self.call("image", "generate", prompt="x", requestId="one", **change)
            self.assertEqual(reply["error"]["code"], "INVALID_REQUEST", change)
        self.assertFalse(self.wire.generate)

    def test_auto_is_the_automatic_mode_of_the_web_client(self):
        def model(name, code):
            return types.SimpleNamespace(model_name=name, model_id=code)
        everyday, automatic = model("gemini-flash", "56fdd199312815e2"), model("gemini-自动", media.AUTO_MODE)
        lite = model("gemini-flash-lite", "x")
        self.assertIs(media.auto_model({"a": everyday, "b": automatic}), automatic)
        self.assertIs(media.auto_model({"gemini-flash-lite": lite, "gemini-flash": everyday}), everyday)
        self.assertIs(media.auto_model({"gemini-flash-lite": lite}), lite)
        self.assertIsNone(media.auto_model({}))
        for feature in features.ACTIONS.values():
            self.assertIs(feature.default_model({"a": everyday, "b": automatic}), automatic, feature.NAME)

    def test_canvas_selects_tool_mode_and_extracts_source(self):
        self.wire.candidate = canvas_candidate(1, HTML)
        result = self.call("canvas", "create", prompt="计数器", requestId="one", kind="app")["result"]
        self.assertEqual((result["state"], result["kind"], result["requestedKind"], result["language"]),
                         ("done", "code", "app", "html"))
        self.assertEqual(self.file(result["files"][0]).decode(), HTML)
        self.assertEqual(result["files"][0]["name"], "canvas.html")
        inner, headers = self.wire.generate[0]
        self.assertEqual((len(inner), inner[49], inner[67], inner[68], inner[30]), (99, 2, 0, 2, [4, 16]))
        self.assertIn("[4,5,6,8,16]", headers[media.MODEL_HEADER])

        read = self.call("canvas", "read", externalConversationId=CID, stage=self.second())["result"]
        self.assertEqual((read["state"], read["turnId"], read["requestedKind"]), ("done", "rc_1", "app"))
        self.assertEqual(len(self.wire.posts), 1)

    def test_restarted_canvas_delivers_the_finished_rewrite(self):
        """Real shape of 2026-12-22: canvas 0 abandoned inside an SVG path, canvas 1 complete."""
        page = HTML.replace("<body>", "<body><script>let rewritten = 1;</script>")
        self.wire.candidate = restarted_candidate(1, HTML[:HTML.index("</button>")], page)
        result = self.call("canvas", "create", prompt="番茄钟", requestId="one", kind="app")["result"]
        self.assertEqual(result["state"], "done")
        self.assertEqual(self.file(result["files"][0]).decode(), page)
        read = self.call("canvas", "read", externalConversationId=CID, stage=self.second())["result"]
        self.assertEqual(read["files"], result["files"])

    def test_truncated_canvas_is_incomplete_and_settled(self):
        cut = '<!doctype html><html><body><path d="M4 4v5h.582 0'
        for number, (action, native) in enumerate((
                ("canvas", canvas_candidate(1, cut)), ("slides", deck_candidate(1, DECK[:-30])))):
            self.wire.candidate = native
            with patch(f"{__name__}.CID", f"c_cut_{number}"):
                extra = dict(kind="app") if action == "canvas" else {}
                result = self.call(action, "create", prompt="x", requestId=action, **extra)["result"]
                self.assertEqual((result["state"], "files" in result), ("incomplete", False))
                self.assertIn("notice", result)  # what Gemini said travels with it
                self.assertIsNone(self.saved()["pending"])
                read = self.call(action, "read", externalConversationId=CID)["result"]
                self.assertEqual(read["state"], "incomplete")
        self.assertEqual(len(self.wire.posts), 2)

    def test_partial_history_keeps_a_lost_submission_pending(self):
        self.wire.candidate, self.wire.lose = canvas_candidate(1, HTML), True
        self.call("canvas", "create", prompt="计数器", requestId="one", kind="app")
        self.wire.history = canvas_candidate(1, HTML)
        self.wire.history[8] = [1]
        waiting = self.call("canvas", "read", externalConversationId=CID)["result"]
        self.assertEqual(waiting["state"], "pending")
        self.assertIsNotNone(self.saved()["pending"])

    def test_canvas_choice_and_completeness(self):
        def item(content, language="html", flag=None, key="a"):
            entry = canvas_candidate(1, content, language=language, name="x." + language)[30][0] + [None] * 20
            entry[0], entry[34] = key, flag
            return entry

        def frame(*items, done=2):
            return ["rc_1", [""], *([None] * 6), [done], *([None] * 21), list(items)]

        def chosen(*frames, **options):
            entry, whole = canvas.pick(list(frames), **options)
            return canvas.describe(entry)["content"], whole

        for content, language, flag, whole in (
                (HTML, "html", True, True), (HTML, "html", None, True), (HTML, "html", False, False),
                (HTML[:-9], "html", True, False), ("<b>1</b>", "html", None, True),
                ("<script>let a", "html", None, False), ('<path d="M4', "html", None, False),
                ('{"a": 1}', "json", None, True), ('{"a": ', "json", None, False),
                ("if a < b:\n    pass", "python", None, True)):
            self.assertEqual(canvas.complete(item(content, language, flag)), whole, content)
        unclosed = item(HTML)
        unclosed[4] = "```python\nprint(1)"
        self.assertFalse(canvas.complete(unclosed))

        other = HTML.replace("0", "1")
        self.assertEqual(chosen(frame(item(HTML), item(other, key="b"))), (other, True))
        # A cut-off second attempt falls back to the complete first one, but never to another language.
        self.assertEqual(chosen(frame(item(HTML), item(other[:-9], key="b"))), (HTML, True))
        self.assertFalse(chosen(frame(item("a{}", "css"), item(HTML[:-9], key="b")))[1])
        self.assertEqual(chosen(frame(item(HTML), item("a{}", "css", key="b")), html=True), (HTML, True))
        # Later frames replace a canvas, and a frame without canvases does not hide it.
        self.assertEqual(chosen(frame(item(HTML[:-9], flag=False), done=1), frame(item(HTML, flag=True)), frame()),
                         (HTML, True))
        self.assertFalse(chosen(frame(item(HTML), done=1))[1])
        self.assertIsNone(canvas.pick([frame()]))

    def second(self):
        stage = self.stage.parent / "two"
        shutil.rmtree(stage, ignore_errors=True)
        stage.mkdir()
        return stage

    def test_reads_are_limited_to_own_conversations_of_that_tool(self):
        self.wire.candidate = canvas_candidate(1, HTML)
        self.call("canvas", "create", prompt="计数器", requestId="one", kind="code")
        for action, cid in (("canvas", "c_other"), ("slides", CID), ("image", CID)):
            reply = self.call(action, "read", externalConversationId=cid)
            self.assertEqual(reply["error"]["code"], "TURN_MISMATCH")
        self.assertNotIn(GRPC.LIST_CONVERSATION_TURNS, self.wire.events)

    def test_interrupted_stream_is_settled_by_reading_without_resending(self):
        self.wire.candidate, self.wire.lose = canvas_candidate(1, HTML), True
        result = self.call("canvas", "create", prompt="计数器", requestId="one", kind="code")["result"]
        self.assertEqual(result, {"state": "pending", "externalConversationId": CID})
        self.assertIsNotNone(self.saved()["pending"])
        blocked = self.call("canvas", "create", prompt="另一个", requestId="two", kind="code")
        self.assertEqual(blocked["error"]["code"], "PENDING")

        unfinished = canvas_candidate(1, "")
        unfinished[30], unfinished[8] = None, [1]
        self.wire.history = unfinished
        waiting = self.call("canvas", "read", externalConversationId=CID)["result"]
        self.assertEqual(waiting["state"], "pending")

        self.wire.history = canvas_candidate(1, HTML)
        done = self.call("canvas", "read", externalConversationId=CID)["result"]
        self.assertEqual(done["state"], "done")
        self.assertIsNone(self.saved()["pending"])
        self.assertEqual(len(self.wire.posts), 1)

    def shared(self, action, stage=None, **data):
        """A read beside the worker that holds the account: no lock, no writes."""
        with Vault("alpha").locked():
            return worker.process(dict(action=action, accountId="alpha", expectedIdentity=self.state["identity"],
                                       shared=True, stagingDir=str(stage or self.stage),
                                       input=dict(data, operation="read")))

    def test_shared_read_runs_while_the_account_is_held_and_writes_nothing(self):
        self.wire.candidate = canvas_candidate(1, HTML)
        self.call("canvas", "create", prompt="计数器", requestId="one", kind="code")
        before = Vault("alpha").path.read_bytes()
        reply = self.shared("canvas", stage=self.second(), externalConversationId=CID)
        self.assertEqual(reply["result"]["state"], "done", reply)
        self.assertEqual(Vault("alpha").path.read_bytes(), before)
        with Vault("alpha").locked():  # without the flag the same read is refused, as before
            refused = self.call("canvas", "read", externalConversationId=CID)
        self.assertEqual(refused["error"]["code"], "ACCOUNT_BUSY")

    def test_shared_read_leaves_a_submission_for_its_turn_to_settle(self):
        self.wire.candidate, self.wire.lose = canvas_candidate(1, HTML), True
        self.call("canvas", "create", prompt="计数器", requestId="one", kind="code")
        before = Vault("alpha").path.read_bytes()
        reply = self.shared("canvas", stage=self.second(), externalConversationId=CID)
        self.assertEqual((reply["error"]["code"], reply["error"]["remoteState"]), ("ACCOUNT_BUSY", "notStarted"))
        self.assertEqual(Vault("alpha").path.read_bytes(), before)

    def test_only_reads_may_run_beside_the_account(self):
        reply = worker.process(dict(action="image", accountId="alpha", expectedIdentity=self.state["identity"],
                                    shared=True, stagingDir=str(self.stage),
                                    input=dict(operation="generate", prompt="x", requestId="one")))
        self.assertEqual(reply["error"]["code"], "INVALID_REQUEST")
        self.assertEqual(self.wire.posts, [])

    def test_shared_load_sees_late_notes_and_leaves_them(self):
        holder = Vault("alpha")
        with holder.locked():
            state = holder.load()
            holder.give_back(state)
            state["media"] = {"c_late": dict(tool="gemini.image")}
            holder.save(state)
        notes = sorted(holder.path.parent.glob(holder.path.stem + ".*.late"))
        self.assertEqual(len(notes), 1)
        reader = Vault("alpha")
        with reader.reading():
            self.assertIn("c_late", reader.load()["media"])
        self.assertEqual(sorted(holder.path.parent.glob(holder.path.stem + ".*.late")), notes)

    def test_reply_without_artifact_is_failed_and_not_pending(self):
        self.wire.candidate = ["rc_1", ["我无法生成这张图片。"], *([None] * 6), [2]]
        result = self.call("image", "generate", prompt="橘猫", requestId="one")["result"]
        self.assertEqual((result["state"], result["notice"]), ("failed", "我无法生成这张图片。"))
        self.assertIsNone(self.saved()["pending"])

    def test_explicit_usage_limit_is_final(self):
        self.wire.mode = "limit"
        reply = self.call("image", "generate", prompt="橘猫", requestId="one")
        self.assertEqual(reply["error"]["code"], "QUOTA_EXHAUSTED")
        self.assertIsNone(self.saved()["pending"])
        self.assertEqual(len(self.wire.generate), 1)

    def test_quota_and_billing_block_before_upload_or_post(self):
        for mode in ("empty", "weekly", "paid", "unknown"):
            self.wire.mode = mode
            reply = self.call("canvas", "create", prompt="计数器", requestId=mode, kind="code")
            self.assertEqual(reply["error"]["code"], "QUOTA_UNAVAILABLE", mode)
        self.assertFalse(self.wire.generate)
        self.assertIsNone(self.saved()["pending"])

    def test_invalid_requests_never_reach_google(self):
        outside = self.home / "elsewhere"
        outside.mkdir()
        cases = [
            self.call("image", "generate", prompt="x", requestId="a", stage=outside),
            self.call("image", "generate", prompt="x", requestId="b", files=["../x.png"]),
            self.call("image", "generate", prompt="x", requestId="c", files=["absent.png"]),
            self.call("image", "resize", prompt="x", requestId="d"),
            self.call("canvas", "create", prompt="x", requestId="e", externalConversationId=CID),
        ]
        self.assertEqual([c["error"]["code"] for c in cases], ["INVALID_REQUEST"] * len(cases))
        self.assertFalse(self.wire.generate)

    def test_gates_reject_untrusted_hosts(self):
        for url in ("http://lh3.googleusercontent.com/a", "https://accounts.google.com/RotateCookies",
                    "https://googleusercontent.com.evil.example/a", "https://user@google.com/a",
                    "https://google.com:8443/a"):
            self.assertFalse(media.trusted_media(url), url)
        self.assertTrue(media.trusted_media("https://lh3.google.com/a"))

    def test_probe_advertises_features(self):
        report = worker.process(dict(action="probe", accountId="alpha"))["result"]
        self.assertEqual(report["capabilities"]["gemini.image"], ["generate", "edit", "blend", "get"])
        self.assertEqual(report["capabilities"]["gemini.canvas"], ["create", "get"])
        self.assertEqual(report["capabilities"]["gemini.slides"], ["create", "get"])

    def test_native_presentation_entry(self):
        deck = DECK.replace('class="slide"', 'class="slide-container"')
        self.wire.candidate = deck_candidate(1, deck)
        result = self.call("slides", "create", prompt="咖啡入门", requestId="one")["result"]
        self.assertEqual((result["state"], len(result["slides"])), ("done", 3))
        self.assertEqual(self.file(result["files"][0]).decode(), deck.strip())

    def test_slides_create_and_page_formats(self):
        self.wire.candidate = canvas_candidate(1, DECK)
        result = self.call("slides", "create", prompt="咖啡入门", requestId="one", slideCount=3)["result"]
        self.assertEqual((result["state"], result["form"]), ("done", "html"))
        self.assertEqual([s["title"] for s in result["slides"]], ["咖啡的起源", "冲煮方法", "如何品尝"])
        self.assertEqual(result["files"][0]["name"], "slides.html")
        inner = self.wire.generate[0][0]
        self.assertEqual(inner[49], 2)
        self.assertIn("一共正好 3 页", inner[0][0])
        self.assertIn("不要另外加图片来源", inner[0][0])

        self.assertEqual(slides.pages("# 标题页\n内容\n---\n## 第二页\n---\n**第三页**"),
                         ("markdown", "md", ["标题页", "第二页", "第三页"]))
        self.assertEqual(slides.pages("# 总题\n## 甲\n- a\n## 乙\n- b"), ("markdown", "md", ["甲", "乙"]))
        self.assertEqual(slides.pages('{"slides":[{"title":"甲"},{"title":"乙"}]}'),
                         ("json", "json", ["甲", "乙"]))
        self.assertIsNone(slides.pages("只是一段话"))


if __name__ == "__main__":
    unittest.main()
