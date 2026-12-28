"""Offline contracts through notebooklm-py's web backend and final HTTP boundary."""

import csv
import html
import json
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import httpx

import test_notebook_core as core
import test_notebook_documents as docs
from notebook_transport import RPC, rpc_method


def interactive(variant, data):
    body = '<div data-app-data="' + html.escape(json.dumps(data)) + '"></div>'
    return ["sample", "Example", 4, [[[core.SOURCE]]], 3] + [None] * 4 + [[body, [variant]]]


class Learning(unittest.IsolatedAsyncioTestCase):
    stage = core.Core.stage
    invoke = core.Core.invoke

    def setUp(self):
        docs.Documents.setUp(self)
        self.responses[RPC.LIST_QUOTA_SUMMARY][3].extend([[i, True, 3, 2, None, 3] for i in (9, 10, 13)])
        self.slides[3] = [[[core.SOURCE]]]
        self.slides[16][2] = [[None, "One"], [None, "Two"]]
        self.revisions = []
        parent = httpx.AsyncHTTPTransport.handle_async_request

        async def wire(transport, request):
            if request.url.params.get("rpcids") == RPC.REVISE_SLIDE:
                self.revisions.append(rpc_method(request)[1])
                if self.status != 200:
                    raise httpx.ReadTimeout("private fixture")
            return await parent(transport, request)

        self.enterContext(patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire))

    async def test_quiz_and_cards(self):
        question = {"question": "2+2?", "answerOptions": [
            {"text": "4", "isCorrect": True}, {"text": "5", "isCorrect": False}]}
        for variant, kind, data, key in [(2, "quiz", question, "questions"),
                                         (1, "flashcards", {"f": "front", "b": "back"}, "cards")]:
            row = interactive(variant, {kind: [data]})
            for method in (RPC.GET_INTERACTIVE_HTML, RPC.CREATE_ARTIFACT):
                self.responses[method] = [row]
            self.responses[RPC.LIST_ARTIFACTS] = [[row]]
            stage = self.stage()
            result = await self.invoke("studio" + kind.capitalize(), instructions="重点", language="zh-CN",
                                       stagingDir=str(stage), sourceIds=[core.SOURCE], waitSeconds=3)
            self.assertTrue(result["ok"], (result, self.calls))
            self.assertEqual(result["result"]["kind"], kind)
            self.assertEqual(self.writes[-1][2][9][1][:4], [variant, None, "重点", "zh_Hans"])
            self.assertEqual(self.writes[-1][2][3], [[[core.SOURCE]]])
            output = json.loads((stage / (kind + ".json")).read_text("utf8"))
            self.assertEqual(output[key], [question if variant == 2 else dict(front="front", back="back")])
            self.assertEqual(self.events[-1]["artifactId"], "sample")
            self.assertTrue(self.events[-1]["ready"])
            get = await self.invoke("studioGet", artifactId="sample", expectedKind=kind,
                                    stagingDir=str(self.stage()), noBrowser=True)
            self.assertTrue(get["ok"], get)
        self.assertEqual(len(self.writes), 2)

    async def test_reports(self):
        for kind, name in (("briefingDoc", "Briefing Doc"), ("studyGuide", "Study Guide"),
                           ("blogPost", "Blog Post"), ("conceptExplanation", "Custom Report"),
                           ("custom", "Custom Report")):
            result = await self.invoke("studioReport", instructions="重点", reportType=kind, download=False)
            self.assertTrue(result["ok"], result)
            options = self.writes[-1][2][7][1]
            self.assertEqual(options[0], name)
            self.assertTrue(options[5].endswith("重点"))
            if kind == "conceptExplanation":
                self.assertIn("key concepts", options[5])
        self.assertEqual(len(self.writes), 5)

    async def test_table_read_only(self):
        rows = [[0, 1, ["name", "value"]], [1, 2, ["a,b", " =1+2"]]]
        payload = [[[[[None] * 4 + [[0, 0, rows]]]]]]
        table = ["table", "Table", 9, [], 3] + [None] * 13 + [payload]
        self.responses[RPC.LIST_ARTIFACTS] = [[table]]
        stage = self.stage()
        result = await self.invoke("studioGet", artifactId="table", expectedKind="dataTable", stagingDir=str(stage))
        self.assertTrue(result["ok"], result)
        with (stage / "dataTable.csv").open(encoding="utf-8-sig", newline="") as stream:
            self.assertEqual(list(csv.reader(stream)), [["name", "value"], ["a,b", "' =1+2"]])
        self.assertFalse(self.writes)

    async def test_invalid_and_meter(self):
        for action, fields in [("studioDataTable", {}), ("studioReport", dict(reportType="custom")),
                               ("studioQuiz", dict(later=True)), ("studioFlashcards", dict(sourceIds=["other"])),
                               ("studioReviseSlide", dict(parentArtifactId="deck", page=3, instructions="x"))]:
            result = await self.invoke(action, download=False, **fields)
            self.assertEqual(result["error"]["remoteState"], "notStarted", result)
        for entry in self.responses[RPC.LIST_QUOTA_SUMMARY][3]:
            if entry[0] in (9, 10, 13):
                entry[1] = False
        for action in ("studioQuiz", "studioFlashcards", "studioReviseSlide"):
            fields = dict(parentArtifactId="deck", page=2, instructions="x") if action == "studioReviseSlide" else {}
            result = await self.invoke(action, download=False, **fields)
            self.assertEqual(result["error"]["code"], "QUOTA_EXHAUSTED", result)
        self.assertFalse(self.writes or self.revisions or self.events)

    async def test_revision_readback(self):
        revised = ["new", *self.slides[1:]]
        self.responses[RPC.REVISE_SLIDE] = [["new", "Example", 8, [], 1]]
        result = await self.invoke("studioReviseSlide", parentArtifactId="deck", instructions="改标题",
                                   page=2, download=False)
        self.assertEqual(result["error"]["code"], "NOT_READY", result)
        self.assertEqual(self.events[-1]["artifactId"], "new")
        self.responses[RPC.LIST_ARTIFACTS][0].append(revised)
        stage = self.stage()
        result = await self.invoke("studioGet", expectedKind="slides", artifactId="new", format="pptx",
                                   stagingDir=str(stage), noBrowser=True)
        self.assertTrue(result["ok"], result)
        self.assertEqual((stage / "slides.pptx").read_bytes(), self.data)
        self.assertEqual(self.revisions, [[[2], "deck", [[[1, "改标题"]]]]])

    async def test_revision_timeout_and_reused_id(self):
        self.responses[RPC.REVISE_SLIDE] = [self.slides]
        for self.status in (200, 0):
            self.revisions.clear()
            result = await self.invoke("studioReviseSlide", parentArtifactId="deck", instructions="x",
                                       page=1, download=False)
            self.assertEqual(result["error"]["remoteState"], "unknown", result)
            self.assertNotIn("artifactId", result["error"])
            self.assertEqual(len(self.revisions), 1)

    async def test_bad_get_preserves_completion(self):
        row = interactive(1, {"flashcards": []})
        self.responses[RPC.LIST_ARTIFACTS] = [[row]]
        for response in (row, ["wrong", *row[1:]]):
            stage = self.stage()
            self.responses[RPC.GET_INTERACTIVE_HTML] = [response]
            result = await self.invoke("studioGet", artifactId="sample", stagingDir=str(stage))
            self.assertEqual(result["error"]["remoteState"], "completed", result)
            self.assertEqual(result["error"]["artifactId"], "sample")
            self.assertFalse(list(stage.iterdir()))
        self.assertFalse(self.writes)

    async def test_search_before_limit(self):
        self.responses[RPC.LIST_NOTEBOOKS][0].append(["Target", [], "other", None, None, [1]])
        result = await self.invoke("notebookList", query="TARGET", limit=1)
        self.assertEqual(result["result"], dict(total=1, notebooks=[dict(notebookId="other", title="Target")]))

    async def test_research_identity_private(self):
        identity = "a" * 64

        async def execute(client, request, progress, boundary, tier):
            self.assertEqual(request["expectedIdentity"], identity)
            self.assertIsNone(tier)
            return {"researchId": request["researchId"]}

        fake = SimpleNamespace(validate=lambda request: None, execute=execute)
        with patch.dict(sys.modules, notebook_research=fake):
            result = await self.invoke("researchStatus", expectedIdentity=identity, researchId="sample", noBrowser=True)
        self.assertTrue(result["ok"], result)
        self.assertNotIn(identity, str((result, self.events)))

    async def test_sdk_wrapped_timeout_is_completed(self):
        from notebooklm.exceptions import ArtifactDownloadError, NetworkError

        row = interactive(1, {"flashcards": [{"f": "front", "b": "back"}]})
        self.responses[RPC.LIST_ARTIFACTS] = [[row]]
        error = ArtifactDownloadError("flashcards", cause=NetworkError(
            "private fixture", original_error=httpx.ReadTimeout("private diagnostic")))
        with patch("notebook_studio_files.content", side_effect=error):
            result = await self.invoke("studioGet", artifactId="sample", stagingDir=str(self.stage()))
        self.assertEqual(result["error"]["code"], "DOWNLOAD_TIMEOUT", result)
        self.assertEqual(result["error"]["remoteState"], "completed")
        self.assertNotIn("private", str(result))

    async def test_revision_source_and_output_binding(self):
        self.responses[RPC.REVISE_SLIDE] = [["new", "Example", 8, [], 1]]
        revised = ["new", *self.slides[1:]]
        revised[3] = [[["other"]]]
        self.responses[RPC.LIST_ARTIFACTS][0].append(revised)
        result = await self.invoke("studioReviseSlide", parentArtifactId="deck", page=1,
                                   instructions="x", download=False)
        self.assertEqual(result["error"]["code"], "SUBMISSION_UNKNOWN", result)
        self.assertNotIn("artifactId", result["error"])
        self.slides[3] = [[["other"]]]
        result = await self.invoke("studioReviseSlide", parentArtifactId="deck", page=1,
                                   instructions="x", download=False)
        self.assertEqual(result["error"]["code"], "SOURCE_NOT_READY", result)
        self.assertEqual(len(self.revisions), 1)

    async def test_quiz_once_on_transport_loss(self):
        for self.status in (0, 403, 429, 503):
            self.writes.clear()
            result = await self.invoke("studioQuiz", download=False)
            self.assertEqual(result["error"]["remoteState"], "unknown", result)
            self.assertEqual(len(self.writes), 1)

    def test_revision_gate(self):
        from notebook_transport import Boundary
        from vault import Failure

        gate = Boundary("studioReviseSlide", lambda: None, self.auth, core.BOOK)
        gate.authorize(dict(core.REQUEST, page=2, parentArtifactId="deck", instructions="x",
                            sourceIds=[core.SOURCE]))
        original = [[2], "deck", [[[1, "x"]]]]
        for body, path in ((original, "/notebook/other"), ([[2], "other", original[2]], None),
                           ([[2], "deck", [[[True, "x"]]]], None), (original + [True], None)):
            with self.assertRaises(Failure):
                gate.check(docs.Documents.rpc(self, RPC.REVISE_SLIDE, body, path))
        gate.check(docs.Documents.rpc(self, RPC.REVISE_SLIDE, original))
        with self.assertRaises(Failure):
            gate.check(docs.Documents.rpc(self, RPC.REVISE_SLIDE, original))

    async def test_read_only_estimates_one_snapshot(self):
        operations = {1: "audio", 2: "video", 5: "infographic", 6: "slides", 7: "report", 9: "flashcards",
                      10: "quiz", 11: "mindMap", 13: "reviseSlide", 15: "researchDeep", 17: "researchFast", 18: "ask"}
        self.responses[RPC.LIST_QUOTA_SUMMARY][3] = [
            [i, bool(i % 2), 4, 2, None, i / 10] for i in range(1, 24)]
        result = await self.invoke("quota", noBrowser=True)
        self.assertTrue(result["ok"], result)
        self.assertCountEqual(result["result"]["estimates"], [
            dict(operation=name, percent=i / 10, sufficient=bool(i % 2)) for i, name in operations.items()])
        self.assertEqual(self.calls.count(RPC.LIST_QUOTA_SUMMARY), 1)
        self.assertFalse(self.events)

    async def test_bad_estimates_do_not_damage_windows_or_allow_writes(self):
        summary = self.responses[RPC.LIST_QUOTA_SUMMARY]
        summary[3] = [None, [], [1, True, 2, 2, None, 1], [1, "bad"], [18, False, None, 1, None, 100],
                      [2, True, None, None, None, 0], [6, True, 3, 2, None, -1], [5, True, 3, 2, None, 101],
                      [7, None, 3, 2, None, 1], [9, True, 3, 2, None, "1"], [10, 1, 3, 2, None, 1],
                      [11, True, 3, 2, None, True], [13, True, 3, 2, None, float("inf")],
                      [15, True, 3, 2, None, float("nan")], [17, True]]
        result = await self.invoke("quota", noBrowser=True)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["result"]["estimates"], [dict(operation="ask", percent=100, sufficient=False)])
        self.assertEqual(len(result["result"]["windows"]), 2)
        self.assertEqual(self.calls.count(RPC.LIST_QUOTA_SUMMARY), 1)
        result = await self.invoke("studioQuiz", download=False)
        self.assertFalse(result["ok"])
        self.assertFalse(self.writes or self.events)
        summary[3] = {"unexpected": True}
        result = await self.invoke("quota", noBrowser=True)
        self.assertNotIn("estimates", result["result"])
        self.assertEqual(len(result["result"]["windows"]), 2)
        summary[1][0][7] = None
        self.assertFalse((await self.invoke("quota", noBrowser=True))["ok"])

    async def test_revision_get_checks_durable_source_binding(self):
        self.responses[RPC.REVISE_SLIDE] = [["new", "Example", 8, [], 1]]
        result = await self.invoke("studioReviseSlide", parentArtifactId="deck", instructions="x", expectedIdentity="a" * 64,
                                   page=2, download=False)
        self.assertEqual(result["error"]["code"], "NOT_READY")
        revised = ["new", *self.slides[1:]]
        revised[3] = [[["other"]]]
        self.responses[RPC.LIST_ARTIFACTS][0].append(revised)
        self.events.clear()
        stage = self.stage()
        for expected in ({}, {"expectedSourceIds": ["other"]}):
            result = await self.invoke("studioGet", artifactId="new", noBrowser=True, expectedIdentity="a" * 64,
                                       expectedKind="slides", stagingDir=str(stage), **expected)
            self.assertEqual(result["error"]["code"], "SOURCE_MISMATCH", result)
            self.assertEqual(result["error"]["remoteState"], "completed")
        self.assertFalse(self.downloads or self.events or list(stage.iterdir()))
        revised[3] = self.slides[3]
        result = await self.invoke("studioGet", accountId="other", artifactId="new", download=False)
        self.assertEqual(result["error"]["code"], "BINDING_CHANGED", result)
        result = await self.invoke("studioGet", artifactId="new", download=False, expectedIdentity="b" * 64)
        self.assertEqual(result["error"]["code"], "BINDING_CHANGED", result)
        result = await self.invoke("studioGet", artifactId="new", download=False, expectedIdentity="a" * 64)
        self.assertTrue(result["ok"], result)
        self.assertNotIn("_bound", result["result"])
        self.assertNotIn(core.SOURCE, str(result))
        self.assertEqual(len(self.revisions), 1)

    async def test_quota_availability_before_projection(self):
        row = next(r for r in self.responses[RPC.LIST_QUOTA_SUMMARY][3] if r[0] == 10)
        for value in (None, 0, 1, "false", [], False):
            row[1] = value
            result = await self.invoke("studioQuiz", download=False)
            code = "QUOTA_EXHAUSTED" if value is False else "QUOTA_UNAVAILABLE"
            self.assertEqual(result["error"]["code"], code, result)
            self.assertEqual(result["error"]["remoteState"], "notStarted")
        self.assertFalse(self.writes or self.events)

    async def test_quiz_single_and_legacy_multiple_select(self):
        question = {"question": "Example?", "answerOptions": [
            {"text": "one", "isCorrect": True}, {"text": "two", "isCorrect": True}]}
        row = interactive(2, {"quiz": [question]})
        for method in (RPC.GET_INTERACTIVE_HTML, RPC.CREATE_ARTIFACT):
            self.responses[method] = [row]
        self.responses[RPC.LIST_ARTIFACTS] = [[row]]
        result = await self.invoke("studioQuiz", stagingDir=str(self.stage()), waitSeconds=2)
        self.assertEqual(result["error"]["code"], "DOWNLOAD_FAILED", result)
        self.assertEqual(result["error"]["remoteState"], "completed")
        self.assertEqual(self.writes[0][2][9][1][7][3], [1, 3, 4])
        question["questionType"] = 3
        row[:] = interactive(2, {"quiz": [question]})
        result = await self.invoke("studioGet", artifactId="sample", stagingDir=str(self.stage()))
        self.assertEqual(result["error"]["code"], "DOWNLOAD_FAILED", result)
        row[0] = "legacy"
        stage = self.stage()
        result = await self.invoke("studioGet", artifactId="legacy", stagingDir=str(stage))
        self.assertTrue(result["ok"], result)
        output = json.loads((stage / "quiz.json").read_text("utf8"))
        self.assertEqual(output["questions"][0]["questionType"], "MULTIPLE_SELECT")
        self.assertEqual(len(self.writes), 1)

    async def test_unknown_card_faces_are_not_stringified(self):
        for invalid in (None, 0, True, {}, {"url": "https://example.invalid/"}, ["guess"], "   "):
            for side in ("f", "b"):
                card = {"f": "front", "b": "back", side: invalid}
                row = interactive(1, {"flashcards": [card]})
                self.responses[RPC.LIST_ARTIFACTS] = [[row]]
                self.responses[RPC.GET_INTERACTIVE_HTML] = [row]
                stage = self.stage()
                result = await self.invoke("studioGet", artifactId="sample", stagingDir=str(stage))
                self.assertEqual(result["error"]["remoteState"], "completed", result)
                self.assertEqual(result["error"]["code"], "DOWNLOAD_FAILED")
                self.assertFalse(list(stage.iterdir()))
        self.assertFalse(self.writes)

    async def test_structured_card_faces_keep_text_in_order(self):
        def face(*parts):
            return {"flashcardContentBlock": [{"type": "text", "content": part} for part in parts]}

        for count in (1, 14):
            cards = [{"f": face(f"问题 {i}：甲 & 乙？"), "b": face(f"答案 {i}\n保留换行")} for i in range(count)]
            if count > 1:
                cards[-1]["b"] = face("第一段", "第二段")
            row = interactive(1, {"flashcards": cards, "topics": {"covered": [], "followUp": []}})
            self.responses[RPC.LIST_ARTIFACTS] = [[row]]
            self.responses[RPC.GET_INTERACTIVE_HTML] = [row]
            stage = self.stage()
            result = await self.invoke("studioGet", artifactId="sample", expectedKind="flashcards",
                                       stagingDir=str(stage), noBrowser=True)
            self.assertTrue(result["ok"], result)
            saved = json.loads((stage / "flashcards.json").read_text("utf8"))
            expected = [dict(front=f"问题 {i}：甲 & 乙？", back=f"答案 {i}\n保留换行") for i in range(count)]
            if count > 1:
                expected[-1]["back"] = "第一段\n第二段"
            self.assertEqual(saved["cards"], expected)
        self.assertFalse(self.writes)

    def test_invalid_blocks_reject_entire_face(self):
        from notebook_learning import _card_face

        good = {"type": "text", "content": "first"}
        for blocks in ([], {}, [good, None], [good, dict(good, type="image")], [dict(good, type="TEXT")],
                       [dict(good, content=" ")], [dict(good, content=["bad"])],
                       [dict(good, path="unexpected")], [{"content": "untyped"}]):
            with self.assertRaises(ValueError):
                _card_face({"flashcardContentBlock": blocks})

    async def test_revision_requires_provenance_legacy_get_still_works(self):
        self.responses[RPC.REVISE_SLIDE] = [["new", "Example", 8, [], 1]]
        result = await self.invoke("studioReviseSlide", parentArtifactId="deck", instructions="x",
                                   page=1, download=False)
        self.assertEqual(result["error"]["code"], "NOT_READY")
        revised = ["new", *self.slides[1:]]
        revised[3] = []
        self.responses[RPC.LIST_ARTIFACTS][0].append(revised)
        get = dict(expectedKind="slides", noBrowser=True, download=False)
        self.events.clear()
        for extra in ({}, {"requireRevisionReceipt": True}):
            result = await self.invoke("studioGet", artifactId="new", **get, **extra)
            self.assertEqual(result["error"]["code"], "SOURCE_MISMATCH", result)
            self.assertEqual(result["error"]["remoteState"], "completed")
        revised[3] = self.slides[3]
        result = await self.invoke("studioGet", artifactId="new", requireRevisionReceipt=True, **get)
        self.assertTrue(result["ok"], result)
        self.slides[3] = []
        result = await self.invoke("studioGet", artifactId="deck", requireRevisionReceipt=True, **get)
        self.assertEqual(result["error"]["code"], "RECEIPT_UNAVAILABLE", result)
        result = await self.invoke("studioGet", artifactId="deck", **get)
        self.assertTrue(result["ok"], result)
        self.assertFalse(self.events or self.downloads)
