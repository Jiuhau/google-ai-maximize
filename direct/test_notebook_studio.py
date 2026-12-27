"""Offline Studio checks with notebooklm-py's web encoder, decoder and URL selection."""

import asyncio
import io
import os
import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, Mock, call, patch

from notebooklm._web.artifacts import WebArtifactsAPI

import notebook_studio
from vault import Failure


def box(tag, data):
    return (len(data) + 8).to_bytes(4) + tag + data


def mp4(handler=b"soun"):
    media = box(b"mdia", box(b"hdlr", bytes(8) + handler))
    return box(b"ftyp", b"M4A " + bytes(4)) + box(b"moov", box(b"trak", media)) + box(b"mdat", bytes(16))


PDF = b"%PDF-1.5\n1 0 obj\n<<>>\nendobj\n%%EOF\n"
URL = "https://example.invalid/"


def audio(status=3):
    links = [[URL + "fallback", None, "audio/wav"], [URL + "primary", None, "audio/mp4"]]
    return ["talk", "讲解", 1, [], status, None, [None] * 5 + [links]]


def slides():
    return ["deck", URL + "private", 8, [], 3] + [None] * 11 + [[None] * 3 + [URL + "pdf", URL + "pptx"]]


class Studio(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, GAM_HOME=str(home)))
        self.stage = home / "direct" / "staging" / "example"
        self.stage.mkdir(parents=True)
        self.events = Mock()
        self.rpc = AsyncMock()
        self.assets = AsyncMock()
        self.api = WebArtifactsAPI(rpc=self.rpc, supervisor=MagicMock(), notebooks=MagicMock(),
                                   mind_maps=MagicMock(), note_service=MagicMock(), asset_downloads=self.assets)
        self.client = SimpleNamespace(notebooks=AsyncMock(), sources=AsyncMock(), artifacts=self.api)
        self.client.notebooks.get.return_value = SimpleNamespace(id="book")
        self.client.sources.list.return_value = [SimpleNamespace(id=i, is_ready=True) for i in ("one", "two")]
        self.rows = [audio(), slides()]
        self.receipt = [audio(1)]
        self.content = mp4()

        async def rpc(method, params, **kwargs):
            self.assertEqual(params[1], self.client.notebooks.get.return_value.id)
            if method.value == "R7cb6c":
                self.events.assert_called_once_with(notebookId=params[1])
                return self.receipt
            self.assertEqual(method.value, "gArtLc")
            return [self.rows]

        async def save(url, path):
            Path(path).write_bytes(self.content)
            return path

        self.rpc.rpc_call.side_effect = rpc
        self.assets.download_url.side_effect = save

    async def run_action(self, action="studioGet", **fields):
        request = dict(action=action, notebookId="book", accountId="example", stagingDir=str(self.stage))
        if action == "studioGet":
            request["artifactId"] = "talk"
        request.update(fields)
        return await notebook_studio.execute(self.client, request, self.events)

    async def error(self, code, state, *args, **kwargs):
        with self.assertRaises(Failure) as raised:
            await self.run_action(*args, **kwargs)
        err = raised.exception.error
        self.assertEqual((err["code"], err["remoteState"]), (code, state))
        self.assertNotIn(URL, str(err))
        return err

    async def test_audio_overview_wire_and_immediate_receipt(self):
        err = await self.error("NOT_READY", "unknown", "studioAudio", instructions="概述", sourceIds=["two", "two"])
        self.assertEqual(err["artifactId"], "talk")
        self.assertEqual(self.events.call_args_list, [call(notebookId="book"), call(notebookId="book", artifactId="talk")])
        self.client.sources.list.assert_awaited_once_with("book", strict=True)
        self.rpc.rpc_call.assert_awaited_once()
        _, _, desc = self.rpc.rpc_call.call_args.args[1]
        self.assertEqual(desc[2:4], [1, [[["two"]]]])
        self.assertEqual(desc[6][1][0], "概述")
        self.assertEqual(desc[6][1][3:5], [[["two"]], "zh_Hans"])

    async def test_slide_wire_wait_and_pdf(self):
        self.receipt = [["deck", None, 8, [], 1]]
        self.content = PDF
        result = await self.run_action("studioSlides", language="zh-Hant", instructions="提纲", waitSeconds=2)
        _, _, desc = self.rpc.rpc_call.call_args_list[0].args[1]
        self.assertEqual(desc[2:4], [8, [[["one"]], [["two"]]]])
        self.assertEqual(desc[16][0][:2], ["提纲", "zh_Hant"])
        self.assertEqual(result["file"], dict(name="slides.pdf", mimeType="application/pdf", sizeBytes=len(PDF)))
        self.assertEqual(self.assets.download_url.call_args.args[0], URL + "pdf")
        self.assertEqual((self.stage / "slides.pdf").read_bytes(), PDF)
        self.assertNotIn(URL, str(result))
        self.assertEqual([c.args[0].value for c in self.rpc.rpc_call.call_args_list], ["R7cb6c", "gArtLc", "gArtLc"])

    async def test_read_only_list_and_metadata(self):
        self.rows.append(["other", "Video", 3, [], 3])
        items = (await self.run_action("studioList"))["items"]
        self.assertEqual([x["kind"] for x in items], ["audio", "slides", "video"])
        self.rpc.rpc_call.assert_awaited_once()
        self.assertNotIn(URL, str(items))
        result = await self.run_action(download=False, stagingDir=None)
        self.assertEqual(result, dict(notebookId="book", artifactId="talk", status="ready", kind="audio", title="讲解"))
        self.assets.download_url.assert_not_called()
        self.events.assert_not_called()
        self.assertEqual(self.rpc.rpc_call.await_count, 2)
        self.client.sources.list.assert_not_called()

    async def test_m4a_preference(self):
        result = await self.run_action()
        self.assertEqual(self.assets.download_url.call_args.args[0], URL + "primary")
        self.assertEqual(result["file"], dict(name="overview.m4a", mimeType="audio/mp4", sizeBytes=len(self.content)))
        self.assertEqual((self.stage / "overview.m4a").read_bytes(), self.content)

    async def test_wave_fallback(self):
        self.rows[0][6][5].pop()
        buffer = io.BytesIO()
        with wave.open(buffer, "wb") as out:
            out.setparams((1, 2, 8000, 0, "NONE", ""))
            out.writeframes(bytes(16))
        self.content = buffer.getvalue()
        result = await self.run_action()
        self.assertEqual(result["file"]["mimeType"], "audio/wav")
        self.assertEqual(self.assets.download_url.call_args.args[0], URL + "fallback")

    async def test_object_id_limits(self):
        book, source, artifact = ("b" * 256, "s" * 256, "a" * 256)
        self.client.notebooks.get.return_value.id = book
        self.client.sources.list.return_value = [SimpleNamespace(id=source, is_ready=True)]
        self.receipt[0][0] = self.rows[0][0] = artifact
        err = await self.error("NOT_READY", "unknown", "studioAudio", notebookId=book, sourceIds=[source])
        self.assertEqual(err["artifactId"], artifact)
        result = await self.run_action(notebookId=book, artifactId=artifact, download=False)
        self.assertEqual(result["artifactId"], artifact)

    async def test_reject_oversized_ids(self):
        oversized = "x" * 257
        await self.error("INVALID_REQUEST", "notStarted", notebookId=oversized)
        await self.error("INVALID_REQUEST", "notStarted", artifactId=oversized)
        await self.error("INVALID_REQUEST", "notStarted", "studioSlides", sourceIds=[oversized])
        self.events.assert_not_called()
        self.rpc.rpc_call.assert_not_called()
        self.receipt[0][0] = oversized
        err = await self.error("SUBMISSION_UNKNOWN", "unknown", "studioAudio")
        self.assertNotIn("artifactId", err)

    async def test_language_normalization(self):
        for value, code in (("zh-CN", "zh_Hans"), ("zh_Hans", "zh_Hans"), ("ja", "ja"), ("pt_BR", "pt_BR")):
            self.assertEqual(notebook_studio.normalize_language(value), code)
        for invalid in ("unsupported", "", None, 1):
            await self.error("INVALID_REQUEST", "notStarted", "studioAudio", language=invalid)
        self.events.assert_not_called()
        self.rpc.rpc_call.assert_not_called()
        await self.error("NOT_READY", "unknown", "studioAudio", language="zh-CN")
        self.assertEqual(self.rpc.rpc_call.call_args.args[1][2][6][1][4], "zh_Hans")

    async def test_invalid_before_write(self):
        for fields in (dict(notebookId="../book"), dict(sourceIds=[]), dict(waitSeconds=True),
                       dict(waitSeconds=901), dict(waitSeconds=-1), dict(instructions=" "),
                       dict(sourceIds=["../one"]), dict(language="bogus"), dict(stagingDir=str(self.stage.parent))):
            await self.error("INVALID_REQUEST", "notStarted", "studioAudio", **fields)
        await self.error("SOURCE_NOT_READY", "notStarted", "studioSlides", sourceIds=["elsewhere"])
        self.client.sources.list.return_value[0].is_ready = False
        await self.error("SOURCE_NOT_READY", "notStarted", "studioAudio")
        self.client.sources.list.return_value = []
        await self.error("SOURCE_NOT_READY", "notStarted", "studioAudio")
        self.client.notebooks.get.return_value.id = "another"
        await self.error("INVALID_REQUEST", "notStarted", "studioAudio")
        self.events.assert_not_called()
        self.rpc.rpc_call.assert_not_called()

    async def test_never_overwrite(self):
        existing = self.stage / "overview.m4a"
        existing.write_bytes(b"old")
        await self.error("INVALID_REQUEST", "notStarted", "studioAudio")
        self.assertEqual(existing.read_bytes(), b"old")
        self.events.assert_not_called()

    async def test_send_loss_no_replay(self):
        self.rpc.rpc_call.side_effect = TimeoutError(URL)
        err = await self.error("SUBMISSION_UNKNOWN", "unknown", "studioAudio")
        self.assertIn("list", err["message"])
        self.rpc.rpc_call.assert_awaited_once()
        self.events.assert_called_once_with(notebookId="book")

    async def test_bad_receipt(self):
        self.receipt = [["../bad", None, 1, [], 1]]
        err = await self.error("SUBMISSION_UNKNOWN", "unknown", "studioAudio")
        self.assertNotIn("artifactId", err)
        self.rpc.rpc_call.assert_awaited_once()

    async def test_not_found_pending_and_failed(self):
        await self.error("NOT_READY", "unknown", artifactId="other")
        self.rows = [audio(2)]
        await self.error("NOT_READY", "unknown")
        self.rows = [audio(4)]
        await self.error("GENERATION_FAILED", "completed")
        self.assets.download_url.assert_not_called()
        self.events.assert_not_called()

    async def test_media_lag_is_not_ready_even_for_metadata(self):
        self.rows = [audio()[:6], slides()[:16]]
        for artifact in ("talk", "deck"):
            await self.error("NOT_READY", "unknown", artifactId=artifact, download=False)
        self.assets.download_url.assert_not_called()

    async def test_wrong_kind_does_not_replace_requested_work(self):
        self.rows = [slides()]
        self.rows[0][0] = "talk"
        self.receipt = [audio()]
        await self.error("NOT_READY", "unknown", "studioAudio")
        self.assets.download_url.assert_not_called()

    async def test_deadline_after_submit(self):
        self.rows = []
        async with asyncio.timeout(3):
            err = await self.error("NOT_READY", "unknown", "studioAudio", waitSeconds=1)
        self.assertEqual(err["artifactId"], "talk")
        self.assertEqual(self.rpc.rpc_call.await_count, 2)

    async def test_poll_failure_preserves_id(self):
        self.api._list_raw = AsyncMock(side_effect=RuntimeError(URL))
        err = await self.error("STATUS_UNKNOWN", "unknown", "studioAudio", waitSeconds=10)
        self.assertEqual(err["artifactId"], "talk")
        self.rpc.rpc_call.assert_awaited_once()

    async def test_corrupt_wrong_kind_truncated_and_download_loss(self):
        for artifact, content in (("talk", b"<html>"), ("talk", mp4(b"vide")), ("talk", mp4()[:-1]),
                                  ("deck", b"%PDF-1.5"), ("deck", mp4())):
            self.content = content
            err = await self.error("DOWNLOAD_FAILED", "completed", artifactId=artifact)
            self.assertEqual(err["artifactId"], artifact)
            self.assertFalse(list(self.stage.iterdir()))
        self.events.reset_mock()
        self.assets.download_url.side_effect = TimeoutError(URL)
        await self.error("DOWNLOAD_TIMEOUT", "completed", "studioAudio", waitSeconds=1)
        self.assertFalse(list(self.stage.iterdir()))
        self.assertEqual(self.events.call_args_list, [
            call(notebookId="book"), call(notebookId="book", artifactId="talk"),
            call(notebookId="book", artifactId="talk", ready=True, media_kind="audio"),
        ])

    async def test_get_ready_before_interrupted_download(self):
        async def interrupt(*args):
            self.events.assert_called_once_with(notebookId="book", artifactId="talk", ready=True, media_kind="audio")
            raise asyncio.CancelledError

        with patch.object(notebook_studio, "download", side_effect=interrupt):
            with self.assertRaises(asyncio.CancelledError):
                await self.run_action()
        self.events.assert_called_once_with(notebookId="book", artifactId="talk", ready=True, media_kind="audio")
        self.assertFalse(list(self.stage.iterdir()))

    async def test_get_download_failure_has_ready_evidence(self):
        self.assets.download_url.side_effect = TimeoutError(URL)
        err = await self.error("DOWNLOAD_TIMEOUT", "completed", artifactId="deck")
        self.assertEqual(err["artifactId"], "deck")
        self.events.assert_called_once_with(notebookId="book", artifactId="deck", ready=True, media_kind="slides")

    async def test_completed_pdf_does_not_imply_pptx(self):
        self.rows[1][16].pop()
        err = await self.error("FORMAT_UNAVAILABLE", "completed", artifactId="deck", format="pptx", download=False)
        self.assertEqual(err["artifactId"], "deck")
        self.assets.download_url.assert_not_called()

    async def test_source_mismatch_stops_delivery(self):
        self.rows[0][3] = [[["two"]]]
        err = await self.error("SOURCE_MISMATCH", "completed", "studioAudio", waitSeconds=2, sourceIds=["one"])
        self.assertEqual(err["artifactId"], "talk")
        self.assertEqual(self.rpc.rpc_call.await_count, 2)
        self.assets.download_url.assert_not_called()

    async def test_download_failure_classification(self):
        from notebooklm.exceptions import AuthError, ClientError, RateLimitError
        for exc, code in [(AuthError(URL), "LOGIN_REQUIRED"), (RateLimitError(URL), "RATE_LIMITED"),
                          (ClientError(URL, status_code=403), "PERMISSION_DENIED"),
                          (Failure("VERIFICATION_REQUIRED", "fixture"), "VERIFICATION_REQUIRED")]:
            with patch.object(notebook_studio, "download", side_effect=exc):
                err = await self.error(code, "completed")
                self.assertEqual(err["artifactId"], "talk")

    async def test_recovery_source_selection_and_snapshot(self):
        self.rows[0][3] = [[["two"]], [["one"]]]
        result = await self.run_action(download=False, expectedSourceIds=["one", "two"])
        self.assertEqual(result["status"], "ready")
        await self.error("SOURCE_MISMATCH", "completed", expectedSourceIds=["one"])
        self.assertEqual(self.rpc.rpc_call.await_count, 2)
        self.assets.download_url.assert_not_called()

    async def test_single_snapshot_filters_quizzes_and_rejects_duplicate_ids(self):
        from test_notebook_visual import row
        quiz = row(4)
        quiz[0] = "quiz"
        quiz[9][1] = [2]
        self.rows.extend([quiz, row(4)])
        items = (await self.run_action("studioList"))["items"]
        self.assertEqual([item["kind"] for item in items], ["audio", "slides", "mindMap"])
        self.rpc.rpc_call.assert_awaited_once()
        self.rows[1][0] = "talk"
        await self.error("INVALID_RESPONSE", "notStarted", download=False)
