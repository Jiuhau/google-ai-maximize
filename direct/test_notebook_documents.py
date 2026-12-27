"""Document flows over the pinned SDK with synthetic HTTP responses."""

import io
import json
import unittest
import zipfile
from unittest.mock import patch

import httpx
from notebooklm.rpc.types import BATCHEXECUTE_URL

import test_notebook_core as core
from notebook_transport import Boundary, RPC, rpc_method
from vault import Failure


def deck():
    data = io.BytesIO()
    namespace = "http://schemas.openxmlformats.org/presentationml/2006/main"
    with zipfile.ZipFile(data, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", (
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-'
            'officedocument.presentationml.presentation.main+xml"/></Types>'))
        archive.writestr("ppt/presentation.xml", f'<presentation xmlns="{namespace}"/>')
        archive.writestr("ppt/slides/slide1.xml", f'<sld xmlns="{namespace}"/>')
    return data.getvalue()


class Documents(unittest.IsolatedAsyncioTestCase):
    stage = core.Core.stage
    invoke = core.Core.invoke

    def setUp(self):
        core.Core.setUp(self)
        self.responses[RPC.LIST_QUOTA_SUMMARY][3].append([7, True, 3, 2, None, 3])
        self.report = ["brief", "Summary", 2, [], 3, None, None, ["# Example\n\n正文"]]
        url = "https://example.googleusercontent.com/"
        self.slides = ["deck", "Example", 8, [], 3] + [None] * 11 + [[None] * 3 + [url + "pdf", url + "pptx"]]
        self.responses[RPC.LIST_ARTIFACTS] = [[self.report, self.slides]]
        self.responses[RPC.CREATE_ARTIFACT] = [self.report]
        self.writes = []
        self.downloads = []
        self.data = deck()
        parent = httpx.AsyncHTTPTransport.handle_async_request

        async def wire(transport, request):
            if request.method == "GET":
                self.downloads.append(request.url.path)
                return httpx.Response(200, stream=httpx.ByteStream(self.data))
            if request.url.params.get("rpcids") == RPC.CREATE_ARTIFACT:
                self.writes.append(rpc_method(request)[1])
                if not self.status:
                    raise httpx.ReadTimeout("fixture")
                if self.status != 200:
                    return httpx.Response(self.status, headers={"Location": str(request.url)})
            return await parent(transport, request)

        self.enterContext(patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire))

    async def test_report_create_list_and_get(self):
        stage = self.stage()
        result = await self.invoke("studioReport", sourceIds=[core.SOURCE], language="zh-CN",
                                   instructions="提炼重点", stagingDir=str(stage), waitSeconds=3)
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["result"]["file"]["mimeType"], "text/markdown")
        self.assertEqual((stage / "report.md").read_text(encoding="utf8"), "# Example\n\n正文")
        options = self.writes[0][2][7][1]
        self.assertEqual(options[3:5], [[[core.SOURCE]], "zh_Hans"])
        self.assertTrue(options[5].endswith("提炼重点"))
        self.assertEqual(self.events[-1]["artifactId"], "brief")
        self.assertTrue(self.events[-1]["ready"])
        listing = await self.invoke("studioList")
        self.assertIn("report", [x["kind"] for x in listing["result"]["items"]])
        stage = self.stage()
        result = await self.invoke("studioGet", artifactId="brief", expectedKind="report",
                                   noBrowser=True, stagingDir=str(stage))
        self.assertTrue(result["ok"], result)
        self.assertTrue((stage / "report.md").is_file())
        self.assertEqual(len(self.writes), 1)
        self.assertFalse(self.downloads)

    async def test_slides_pptx_both_paths(self):
        self.slides[16][3] = None
        self.responses[RPC.CREATE_ARTIFACT] = [self.slides]
        for action, fields in (("studioSlides", {"waitSeconds": 2}), ("studioGet", {"artifactId": "deck"})):
            stage = self.stage()
            result = await self.invoke(action, stagingDir=str(stage), format="pptx", **fields)
            self.assertTrue(result["ok"], result)
            self.assertEqual((stage / "slides.pptx").read_bytes(), self.data)
            self.assertEqual(result["result"]["file"]["name"], "slides.pptx")
        self.assertEqual(self.downloads, ["/pptx", "/pptx"])
        self.assertEqual(len(self.writes), 1)

    async def test_remote_only_and_kind_binding(self):
        with patch("notebook_studio.stage_for", side_effect=AssertionError):
            for action, row in (("studioReport", self.report), ("studioSlides", self.slides)):
                self.responses[RPC.CREATE_ARTIFACT] = [row]
                result = await self.invoke(action, download=False, waitSeconds=2)
                self.assertTrue(result["ok"], result)
                self.assertEqual(result["result"]["artifactId"], row[0])
                self.assertNotIn("file", result["result"])
        for fields in (dict(expectedKind="mindMap"), dict(format="pptx"), dict(format="pdf")):
            result = await self.invoke("studioGet", artifactId="brief", stagingDir=str(self.stage()), **fields)
            self.assertEqual(result["error"]["code"], "INVALID_REQUEST")
        self.assertFalse(self.downloads)
        self.credentials.reset_mock()
        self.credentials.side_effect = Failure("SESSION_EXPIRED", "fixture")
        result = await self.invoke("studioGet", noBrowser=True, artifactId="deck", download=False)
        self.assertEqual(result["error"]["code"], "SESSION_EXPIRED")
        self.assertEqual(self.credentials.await_count, 1)
        self.assertIs(self.credentials.await_args.args[1], True)

    async def test_invalid_files_preserve_id(self):
        for body in ("", "<html>login</html>", "a\0b", "   "):
            self.report[7] = [body]
            stage = self.stage()
            result = await self.invoke("studioGet", artifactId="brief", stagingDir=str(stage))
            self.assertEqual(result["error"]["remoteState"], "completed")
            self.assertEqual(result["error"]["artifactId"], "brief")
            self.assertFalse(list(stage.iterdir()))
        for self.data in (b"%PDF-1.5\n%%EOF", deck()[:-30], b"PK\x03\x04fake"):
            stage = self.stage()
            result = await self.invoke("studioGet", artifactId="deck", format="pptx", stagingDir=str(stage))
            self.assertEqual(result["error"]["code"], "DOWNLOAD_FAILED")
            self.assertFalse(list(stage.iterdir()))
        self.slides[16].pop()
        result = await self.invoke("studioGet", artifactId="deck", format="pptx", stagingDir=str(self.stage()))
        self.assertEqual(result["error"]["remoteState"], "completed")
        self.assertNotIn("/pdf", self.downloads)
        self.assertFalse(self.writes)

    async def test_report_no_replay_or_deferral(self):
        for self.status in (401, 403, 302, 307, 308, 0):
            self.writes.clear()
            result = await self.invoke("studioReport", download=False)
            self.assertEqual(result["error"]["remoteState"], "unknown", result)
            self.assertEqual(len(self.writes), 1)
        self.writes.clear()
        for fields in (dict(later=True), dict(format="pdf"), dict(sourceIds=["foreign"]), dict(noBrowser=True)):
            result = await self.invoke("studioReport", download=False, **fields)
            self.assertFalse(result["ok"])
        self.responses[RPC.LIST_QUOTA_SUMMARY][3][-1][1] = False
        result = await self.invoke("studioReport", download=False)
        self.assertEqual(result["error"]["code"], "QUOTA_EXHAUSTED")
        self.assertFalse(self.writes)

    async def test_report_final_gate(self):
        await self.invoke("studioReport", instructions="example", download=False)
        gate = Boundary("studioReport", lambda: None, self.auth, core.BOOK)
        gate.authorize(dict(core.REQUEST, sourceIds=[core.SOURCE], instructions="example"))
        original, = self.writes
        for bad in (original + [True], [original[0], "other", original[2]],
                    [*original[:2], original[2] + [True]], [*original[:2], self.slides]):
            with self.assertRaises(Failure):
                gate.check(self.rpc(RPC.CREATE_ARTIFACT, bad))
        gate.check(self.rpc(RPC.CREATE_ARTIFACT, original))
        with self.assertRaises(Failure):
            gate.check(self.rpc(RPC.CREATE_ARTIFACT, original))

    def rpc(self, method, body, path=None):
        params = {"authuser": core.ADDRESS, "f.sid": "fake-session", "rpcids": method.value,
                  "source-path": path or f"/notebook/{core.BOOK}"}
        call = [method.value, json.dumps(body), None, "generic"]
        return httpx.Request("POST", BATCHEXECUTE_URL, params=params, data={"f.req": json.dumps([[call]])},
                             cookies={"__Secure-1PSID": core.STATE["sid"]})

    async def test_drive_sdk_request(self):
        gate = Boundary("driveSync", lambda: None, self.auth, core.BOOK)
        gate.authorize(dict(core.REQUEST, action="driveSync", sourceId=core.SOURCE, sourceIds=[core.SOURCE]))
        self.responses[RPC.CHECK_SOURCE_FRESHNESS] = [[None, False, [core.SOURCE]]]
        self.responses[RPC.REFRESH_SOURCE] = None
        with gate.install(), patch("notebook_drive.matches", return_value=True) as check:
            async with core.session.client_for(self.auth) as client:
                self.assertFalse(await client.sources.check_freshness(core.BOOK, core.SOURCE))
                await client.sources.refresh(core.BOOK, core.SOURCE)
        self.assertEqual([call.args[2:] for call in check.call_args_list], [
            (method, [None, [core.SOURCE], [2]]) for method in (RPC.CHECK_SOURCE_FRESHNESS, RPC.REFRESH_SOURCE)])
        self.assertEqual(self.calls.count(RPC.REFRESH_SOURCE), 1)

    def test_drive_path_and_single_refresh(self):
        gate = Boundary("driveSync", lambda: None, self.auth, core.BOOK)
        gate.authorize(dict(core.REQUEST, action="driveSync", sourceId=core.SOURCE, sourceIds=[core.SOURCE]))
        params = [None, [core.SOURCE], [2]]
        with patch("notebook_drive.matches", return_value=True):
            for method in (RPC.CHECK_SOURCE_FRESHNESS, RPC.REFRESH_SOURCE):
                for path in ("/notebook/other", [f"/notebook/{core.BOOK}"] * 2):
                    with self.assertRaises(Failure):
                        gate.check(self.rpc(method, params, path))
                gate.check(self.rpc(method, params))
            with self.assertRaises(Failure):
                gate.check(self.rpc(RPC.REFRESH_SOURCE, params))
