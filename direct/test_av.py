"""Offline music/video tests: a synthetic conversation below the real pinned SDK."""

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from curl_cffi.requests import AsyncSession
from curl_cffi.requests.exceptions import ReadTimeout
from gemini_webapi.constants import MODEL_HEADER_KEY, Endpoint, GRPC

import media
import test_worker
import features
from features import av
from test_worker import Response, Wire, worker
from vault import Vault

CID = "c_media"
VIDEO_URL = "https://contribution.usercontent.google.com/download?c=fixture-signature"
SONG_URL = "https://contribution.usercontent.google.com/download?c=fixture-song"
CDN_URL = "https://lh3.googleusercontent.com/gg-dl/fixture"
FILE = b"\x00\x00\x00\x20ftypisom-fixture-bytes"


def reply(rich=None, text="正在生成，请稍候", marker=1):
    native = ["rc_1", [text], *([None] * 6), [marker], *([None] * 4)]
    if rich is not None:
        native[12] = rich
    return native


def video_card(url):
    item = [None, 2, "video.mp4", None, None, None, None, ["https://lh3.googleusercontent.com/thumb", url]]
    return [{"60": [[[[item]]]]}]


def music_card(url):
    mp3 = [None, [None] * 7 + [["https://lh3.googleusercontent.com/cover", url]]]
    return [{"87": [mp3]}]


class Binary:
    def __init__(self, status=200, content=b"", headers=None):
        self.status_code = status
        self.content = content
        self.headers = headers or {"content-type": "video/mp4"}
        self.text = ""

    def raise_for_status(self):
        pass


class MediaWire(Wire):
    def __init__(self):
        super().__init__()
        self.native = reply()
        self.bodies = []
        self.headers = []
        self.reads = []
        self.downloads = []
        self.uploads = 0
        self.stored = True  # Google keeps a turn only once it is over
        self.served = {VIDEO_URL: Binary(content=FILE), SONG_URL: Binary(content=FILE),
                       CDN_URL: Binary(content=FILE)}

    async def request(self, method, url, **kwargs):
        if method == "GET" and url != Endpoint.INIT:
            assert kwargs["allow_redirects"] is False
            self.downloads.append(url)
            return self.served[url]
        rpc = kwargs.get("params", {}).get("rpcids")
        if url == Endpoint.BATCH_EXEC and rpc == GRPC.LIST_CONVERSATION_TURNS:
            cid = json.loads(json.loads(kwargs["data"]["f.req"])[0][0][1])[0]
            self.reads.append(cid)
            body = [[[[cid, "r_1"], None, [["主题"]], [[self.native]]]]]
            return Response(json.dumps([["wrb.fr", rpc, json.dumps(body) if self.stored else None]]))
        if url == Endpoint.UPLOAD:
            self.uploads += 1
            return Response("/contrib_service/ttl_1d/fixture")
        if url != Endpoint.GENERATE:
            return await super().request(method, url, **kwargs)
        inner = json.loads(json.loads(kwargs["data"]["f.req"])[1])
        self.posts.append(inner[2])
        self.bodies.append(inner)
        self.headers.append(kwargs["headers"])
        if self.mode == "limit":
            return self.frame([["wrb.fr", None, None, None, None, [None, None, [[None, [1037]]]]]])
        if self.mode == "silent":
            raise ReadTimeout("private-fixture")
        body = [None] * 26
        body[1] = [CID, "r_1"]
        if self.mode == "rendering":  # the stream stays open while Google renders
            head = self.frame([["wrb.fr", None, json.dumps(body)]]).text
            body[4], body[25] = [self.native], "context"
            self.streaming = Rendering(head, self.frame([["wrb.fr", None, json.dumps(body)]]).text,
                                       self.render_seconds)
            return self.streaming
        if self.mode != "dropped":  # otherwise the stream names the conversation, then stops
            body[4] = [self.native]
            body[25] = "context"
        return self.frame([["wrb.fr", None, json.dumps(body)]])

    @staticmethod
    def frame(rows):
        frame = json.dumps(rows)
        return Response(f"{len(frame) + 1}\n{frame}")


class Rendering(test_worker.OpenResponse):
    """The stream names the conversation, stays open while Google renders, then finishes."""

    ended = False

    def __init__(self, head, rest, seconds):
        super().__init__(head)
        self.rest, self.seconds = rest, seconds

    async def aiter_content(self):
        yield self.text.encode()
        await asyncio.sleep(self.seconds)
        self.ended = True
        yield self.rest.encode()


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

    def call(self, account="alpha", state=None, announce=None, **data):
        # The public shape used here maps onto one feature action per tool.
        tool, kind = data.pop("tool"), data.pop("kind", None)
        if data["operation"] == "submit":
            data["operation"] = kind
        root = self.home / "direct" / "staging"
        root.mkdir(parents=True, exist_ok=True)
        self.stage = Path(tempfile.mkdtemp(dir=root))
        return worker.process(dict(action=tool.removeprefix("gemini."), accountId=account, input=data,
                                   stagingDir=str(self.stage), expectedIdentity=(state or self.state)["identity"],
                                   early=announce is not None), announce)

    def video(self, request_id="one", **extra):
        return self.call(operation="submit", tool="gemini.video", kind="generate", prompt="海浪",
                         requestId=request_id, aspectRatio="16:9", **extra)

    def song(self, kind="instrumental", request_id="one"):
        return self.call(operation="submit", tool="gemini.music", kind=kind, prompt="钢琴", requestId=request_id)

    def read(self, tool="gemini.video", cid=CID):
        return self.call(operation="read", tool=tool, externalConversationId=cid)

    def saved(self):
        return Vault("alpha").load()

    def test_video_request_carries_tool_mode_and_is_read_back(self):
        started = self.video()["result"]
        self.assertEqual(started, dict(externalConversationId=CID, state="submitted"))
        body = self.wire.bodies[0]
        self.assertEqual(len(body), 99)
        self.assertEqual((body[49], body[55], body[45]), (11, [[16]], None))
        self.assertEqual((body[30], body[68], body[91], body[96], body[98]), ([4, 16], 2, 0, 0, 1))
        self.assertEqual((body[0][0], body[0][9]), ("海浪", [None] * 6 + [[[None, None, None, 1]]]))
        self.assertEqual(json.loads(self.wire.headers[0][MODEL_HEADER_KEY])[8], [4, 5, 6, 8, 16])
        self.assertIsNone(self.saved()["pending"])
        self.assertEqual(self.saved()["media"][CID]["tool"], "gemini.video")

        waiting = self.read()["result"]
        self.assertEqual((waiting["state"], waiting["notice"], waiting["turnId"]),
                         ("generating", "正在生成，请稍候", "rc_1"))
        self.wire.native = reply(video_card(VIDEO_URL), "视频已生成")
        self.wire.served[VIDEO_URL] = Binary(206)
        self.assertEqual(self.read()["result"]["state"], "generating")
        self.wire.served[VIDEO_URL] = Binary(302, headers={"location": CDN_URL})
        done = self.read()["result"]
        self.assertEqual(done["state"], "completed")
        self.assertEqual((self.stage / done["files"][0]["name"]).read_bytes(), FILE)
        self.assertEqual(self.wire.downloads[-2:], [VIDEO_URL, CDN_URL])
        self.assertNotIn("fixture-signature", json.dumps(done))
        self.assertEqual(len(self.wire.posts), 1)

    def test_portrait_and_music_modes(self):
        self.call(operation="submit", tool="gemini.video", kind="generate", prompt="海浪",
                  requestId="p", aspectRatio="9:16")
        self.assertEqual((self.wire.bodies[0][55], self.wire.bodies[0][0][9][6]), ([[17]], [[None, None, None, 2]]))
        for kind, code, chip in (("song", 2, 27), ("instrumental", 1, 26)):
            self.state = self.enroll("alpha-" + kind)
            result = self.call("alpha-" + kind, operation="submit", tool="gemini.music", kind=kind,
                               prompt="钢琴", requestId=kind)
            self.assertEqual(result["result"]["state"], "submitted")
            body = self.wire.bodies[-1]
            self.assertEqual((body[49], body[55], body[67]), (21, [[chip]], 0))
            self.assertEqual(body[0][9][6], [None, None, [None, code]])

    def test_length_settings_go_where_the_web_client_puts_them(self):
        cases = [("video", "generate", dict(aspectRatio="16:9", durationSeconds=15), [[None, None, 2, 1]], [14, 16]),
                 ("video", "generate", dict(aspectRatio="9:16", durationSeconds=15), [[None, None, 2, 2]], [14, 17]),
                 # Ten seconds is the default: the same request as without the setting.
                 ("video", "generate", dict(aspectRatio="16:9", durationSeconds=10), [[None, None, None, 1]], [16]),
                 ("music", "song", dict(length="short"), [None, None, [4, 2]], [42, 27]),
                 ("music", "instrumental", dict(length="standard"), [None, None, [5, 1]], [43, 26])]
        for index, (tool, kind, chosen, options, chips) in enumerate(cases):
            self.state = self.enroll(f"beta-{index}")
            result = self.call(f"beta-{index}", operation="submit", tool="gemini." + tool, kind=kind, prompt="x",
                               requestId="one", **chosen)
            self.assertEqual(result["result"]["state"], "submitted")
            body = self.wire.bodies[-1]
            self.assertEqual((body[0][9][6], body[55]), (options, [chips]))

    def test_reference_pictures_are_attached_to_the_one_message(self):
        names = [f"input-{n}.png" for n in range(1, 11)]
        with patch.object(tempfile, "mkdtemp", side_effect=self.staged(names)):
            started = self.video(files=names, durationSeconds=15)["result"]
        self.assertEqual(started["state"], "submitted")
        self.assertEqual(self.wire.uploads, 10)
        message = self.wire.bodies[0][0]
        self.assertEqual([item[1] for item in message[3]], names)
        self.assertTrue(all(item[0] == ["/contrib_service/ttl_1d/fixture"] for item in message[3]))
        self.assertEqual((message[0], message[9][6]), ("海浪", [[None, None, 2, 1]]))
        self.assertEqual(len(self.wire.posts), 1)

    def staged(self, names):
        """The next staging directory already holds these files, as Node leaves them."""
        make = tempfile.mkdtemp

        def create(dir):
            stage = Path(make(dir=dir))
            for name in names:
                (stage / name).write_bytes(b"\x89PNG\r\n\x1a\n" + name.encode())
            return str(stage)
        return create

    def test_music_downloads_the_mp3_and_reports_its_kind(self):
        self.song()
        self.wire.native = reply(music_card(SONG_URL), "好了")
        done = self.read("gemini.music")["result"]
        self.assertEqual((done["state"], done["kind"]), ("completed", "instrumental"))
        self.assertEqual(self.wire.downloads, [SONG_URL])

    def test_lost_stream_keeps_the_conversation_and_never_resends(self):
        self.wire.mode = "dropped"
        started = self.video()["result"]
        self.assertEqual(started, dict(externalConversationId=CID, state="submitted"))
        self.assertIsNone(self.saved()["pending"])
        self.assertEqual(self.video()["error"]["code"], "DUPLICATE")
        self.assertEqual(len(self.wire.posts), 1)

    def test_no_conversation_id_stays_unresolved(self):
        self.wire.mode = "silent"
        error = self.video()["error"]
        self.assertEqual((error["code"], error["remoteState"]), ("UNCERTAIN", "unknown"))
        self.assertEqual(self.video("two")["error"]["code"], "PENDING")
        self.assertEqual(len(self.wire.posts), 1)

    def test_refusals_are_final_but_a_later_file_wins(self):
        self.wire.mode = "limit"
        refused = self.video()["error"]
        self.assertEqual((refused["code"], refused["remoteState"]), ("QUOTA_EXHAUSTED", "notStarted"))
        self.assertIsNone(self.saved()["pending"])
        self.wire.mode = "ok"
        self.wire.native = reply(text="I can't generate videos like that.", marker=None)
        self.video("two")
        self.assertEqual(self.read()["result"]["state"], "failed")
        self.wire.native = reply(video_card(VIDEO_URL), "I can't generate videos like that.")
        self.assertEqual(self.read()["result"]["state"], "completed")

    def test_a_reported_generation_failure_ends_the_wait(self):
        observed = ("这次音乐生成没有成功完成，请稍后再试一次。"
                    "如果你需要，我也可以先帮你写一份适合 Indie Pop 的中文歌词和编曲灵感。")
        self.song()
        self.wire.native = reply(text=observed, marker=None)
        result = self.read("gemini.music")["result"]
        self.assertEqual((result["state"], result["notice"]), ("failed", observed))
        self.wire.native = reply(music_card(SONG_URL), observed)
        self.assertEqual(self.read("gemini.music")["result"]["state"], "completed")
        self.state = self.enroll("beta")
        self.call("beta", operation="submit", tool="gemini.video", kind="generate", prompt="海浪",
                  requestId="v", aspectRatio="16:9")
        self.wire.native = reply(text="这次视频生成没有成功完成，请稍后再试一次。", marker=None)
        result = self.call("beta", operation="read", tool="gemini.video", externalConversationId=CID)["result"]
        self.assertEqual(result["state"], "failed")

    def test_a_finished_reply_without_a_file_is_a_failure_in_any_words(self):
        # The first three were observed on 2026-12-22. The marker decides, not the wording.
        texts = ("这次的音乐生成未能完成，请稍后再试一次。", "抱歉，这次没能完成轻松钢琴背景音乐的生成，请稍后再试一次。",
                 "抱歉，当前视频生成需求激增，系统已达到容量上限，请稍后再试。", "换一种从没见过的说法。", "")
        for account, tool, card in (("beta", "gemini.music", music_card(SONG_URL)),
                                    ("gamma", "gemini.video", video_card(VIDEO_URL))):
            self.state = self.enroll(account)
            self.call(account, operation="submit", tool=tool, prompt="x", requestId="r", aspectRatio="16:9",
                      kind="song" if tool == "gemini.music" else "generate")

            def look(*native, **fields):
                self.wire.native = reply(*native, **fields)
                return self.call(account, operation="read", tool=tool, externalConversationId=CID)["result"]

            for text in texts:
                self.assertEqual(look(text=text, marker=1)["state"], "generating")  # still working
                result = look(text=text, marker=2)
                self.assertEqual((result["state"], result.get("notice", "")), ("failed", text))
                self.assertEqual(look(card, text, marker=2)["state"], "completed")

    def test_a_rendering_reply_is_received_to_its_end_after_the_account_is_given_back(self):
        self.wire.mode = "rendering"
        # Leaving music early (it was 10 s after the conversation was known) lost the song.
        for account, tool, kind, seconds in (("alpha", "gemini.music", "instrumental", 11),
                                             ("beta", "gemini.video", "generate", 1)):
            self.wire.render_seconds, seen = seconds, []

            if account != "alpha":  # set up already
                self.state = self.enroll(account)

            def announce(cid):
                with Vault(account).locked():  # refused while the request still holds the account
                    seen.append((cid, self.wire.streaming.ended))

            reply_ = self.call(account, announce=announce, operation="submit", tool=tool, kind=kind,
                               prompt="x", requestId="r", aspectRatio="16:9")
            self.assertEqual(reply_["result"], dict(state="submitted", externalConversationId=CID))
            self.assertEqual(seen, [(CID, False)])
            self.assertTrue(self.wire.streaming.ended)
            self.assertNotIn("left", reply_["timing"])

    def test_rendering_past_our_own_time_limit_is_left_and_read_back(self):
        self.enterContext(patch.object(features.ACTIONS["video"], "TIMEOUT", 1))
        self.wire.mode, self.wire.render_seconds = "rendering", 3600
        self.assertEqual(self.video()["result"], dict(state="submitted", externalConversationId=CID))
        self.assertFalse(self.wire.streaming.ended)
        # Until the turn is over Google has nothing to show; that is not a failed read.
        self.wire.stored = False
        self.assertEqual(self.read()["result"]["state"], "unknown")
        self.wire.stored, self.wire.native = True, reply(video_card(VIDEO_URL), marker=2)
        self.assertEqual(self.read()["result"]["state"], "completed")

    def test_only_outright_failures_count(self):
        for text in ("这次的音乐生成未能完成，请稍后再试一次。", "抱歉，这次没能完成轻松钢琴背景音乐的生成。",
                     "这次的音乐生成未能完成（后端处理超时/繁忙，未输出音频），请稍后再试一次。", "没能生成这首歌。",
                     "暂时无法完成这次生成。", "未能生成视频。", "未能成功生成视频。", "抱歉，没能成功为你生成这首歌。", "音乐生成失败，请重试。", "出了点问题。请重试。",
                     "I couldn’t generate that song.", "Sorry, music generation failed.", "Something went wrong.",
                     "I can’t create that video."):
            self.assertTrue(av.gave_up(text), text)
        for text in ("", "正在生成，请稍候", "生成完成前请稍候。", "音乐生成还未能完成，请稍候。", "如果未能完成，请重试。",
                     "正在生成一首关于没能完成的梦想的歌。", "音乐生成尚未完成，请稍候。", "视频还没有成功生成，请再等等。",
                     "正在为你创作。如果生成失败，请稍后再试。", "生成可能失败，请耐心等待。",
                     "这首歌没有副歌，正在生成。", "讲一个追梦失败又重来的故事，正在生成。", "生成没有结束，请稍候。",
                     "Your song is being generated. If generation failed, try again.",
                     "I'm creating your video. It may take a few minutes."):
            self.assertFalse(av.gave_up(text), text)

    def test_download_problems_are_reported_without_addresses(self):
        self.video()
        for response in (Binary(403), Binary(200, b"<html>", {"content-type": "text/html"}), Binary(200)):
            self.wire.native = reply(video_card(VIDEO_URL))
            self.wire.served[VIDEO_URL] = response
            result = self.read()["result"]
            self.assertEqual(result["state"], "downloadFailed")
            self.assertNotIn("usercontent", json.dumps(result))
        self.assertIn("HTTP 403", self.read_with(Binary(403)))

    def read_with(self, response):
        self.wire.served[VIDEO_URL] = response
        return self.read()["result"]["notice"]

    def test_untrusted_addresses_are_never_fetched(self):
        for url in ("http://lh3.googleusercontent.com/a", "https://evil.example/a",
                    "https://user@drive.google.com/a", "https://google.com.evil.example/a",
                    "https://drive.google.com:8443/a"):
            self.assertFalse(media.trusted_media(url), url)
        self.video()
        self.wire.native = reply(video_card(VIDEO_URL))
        self.wire.served[VIDEO_URL] = Binary(302, headers={"location": "https://evil.example/steal"})
        self.assertEqual(self.read()["result"]["state"], "downloadFailed")
        self.assertEqual(self.wire.downloads, [VIDEO_URL])

    def test_reading_is_limited_to_own_media_and_needs_no_quota(self):
        self.assertEqual(self.read(cid="c_private")["error"]["code"], "TURN_MISMATCH")
        self.video()
        self.assertEqual(self.read("gemini.music")["error"]["code"], "TURN_MISMATCH")
        self.wire.mode = "empty"
        self.assertEqual(self.read()["result"]["state"], "generating")
        self.assertEqual(set(self.wire.reads), {CID})

    def test_quota_and_billing_block_the_message(self):
        for mode in ("empty", "weekly", "missing", "paid", "unknown"):
            self.wire.mode = mode
            self.assertEqual(self.video()["error"]["code"], "QUOTA_UNAVAILABLE")
        self.assertFalse(self.wire.posts)

    def test_invalid_requests_never_post(self):
        base = dict(operation="submit", tool="gemini.video", kind="generate", prompt="x",
                    requestId="r", aspectRatio="16:9")
        for change in (dict(kind="edit"), dict(aspectRatio="1:1"), dict(aspectRatio=None),
                       dict(prompt=" "), dict(externalConversationId=CID), dict(operation="get"),
                       dict(durationSeconds=12), dict(durationSeconds="15"), dict(durationSeconds=None),
                       dict(files=[f"input-{n}.png" for n in range(11)]), dict(files=["../x.png"]),
                       dict(tool="gemini.music", kind="song", length="long")):
            self.assertEqual(self.call(**{**base, **change})["error"]["code"], "INVALID_REQUEST", change)
        self.assertFalse(self.wire.posts)


if __name__ == "__main__":
    unittest.main()
