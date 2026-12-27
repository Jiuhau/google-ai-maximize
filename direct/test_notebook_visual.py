"""Synthetic Studio fixtures. The pinned SDK runs down to HTTPX, offline."""

import json
import logging
import os
import struct
import tempfile
import unittest
import zlib
from copy import deepcopy
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx

import notebook_session
import notebook_visual as visual
import notebook_worker
from notebook_transport import RPC, WRITES, rpc_method
from notebook_visual_files import media_format
from test_notebook_core import BOOK, REQUEST, SOURCE, STATE, snapshot, usage
from test_notebook_studio import box

URL = "https://example.googleusercontent.com/fixture"
TREE = {"name": "root", "children": [{"name": "leaf"}]}
CASES = [
    ("studioVideo", "video", 3, "overview.mp4", "video/mp4"),
    ("studioInfographic", "infographic", 7, "infographic.png", "image/png"),
    ("studioMindMap", "mindMap", 4, "mind-map.json", "application/json"),
]


def row(code, status=3):
    data = [f"fixture-{code}", "Example", code, [], status] + [None] * 10
    if code == 3:
        data[8] = [None] * 4 + [[[URL, 1, "video/mp4"]]]
    elif code == 7:
        data[14] = [None, None, [["sample", [URL]]]]
    elif code == 4:
        data[9] = [None, [4], None, json.dumps(TREE)]
    return data


def png():
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data))

    header = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(bytes(4))) + chunk(b"IEND", b"")


def video(handler=b"vide"):
    track = box(b"trak", box(b"mdia", box(b"hdlr", bytes(8) + handler)))
    return box(b"ftyp", b"isom" + bytes(4)) + box(b"moov", track) + box(b"mdat", bytes(16))


class Visual(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, GAM_HOME=str(home), NOTEBOOKLM_HOME=str(home), GAM_PROXY=""))
        self.stage = home / "direct" / "staging" / "fixture"
        self.stage.mkdir(parents=True)
        self.auth = notebook_session.authenticated(snapshot(), STATE)
        self.enterContext(patch.object(notebook_worker, "credentials", AsyncMock(return_value=self.auth)))
        self.addCleanup(logging.disable, logging.root.manager.disable)
        logging.disable(logging.CRITICAL)
        self.calls = []
        self.writes = []
        self.listing = [row(3), row(7), row(4)]
        self.tree = row(4)
        self.status = 200
        self.content = video()
        self.meter = usage()
        self.meter[3].extend([[code, True, 3, 2, None, 5] for code in (2, 5, 11)])
        source = [[SOURCE], "fixture", [None] * 4 + [4], [None, 2]]
        self.book = ["fixture", [source], BOOK, None, None, [1]]

        async def wire(transport, request):
            if request.method == "GET":
                self.assertEqual(str(request.url), URL)
                self.assertNotIn("cookie", request.headers)
                self.calls.append("asset")
                return httpx.Response(200, stream=httpx.ByteStream(self.content))
            method, params = rpc_method(request)
            self.calls.append(method)
            if method == RPC.CREATE_ARTIFACT:
                self.writes.append(params)
                if not self.status:
                    raise httpx.ReadTimeout("fixture")
                if self.status != 200:
                    return httpx.Response(self.status, headers={"location": str(request.url)})
                result = [row(params[2][2], 1)]
            else:
                result = {
                    RPC.GET_USER_SETTINGS: [[None, [None, 100, 50, None, 2]]],
                    RPC.GET_ACCOUNT: [[None] * 4 + [[None] * 6 + [True]]],
                    RPC.LIST_QUOTA_SUMMARY: self.meter,
                    RPC.GET_NOTEBOOK: [self.book],
                    RPC.LIST_ARTIFACTS: [self.listing],
                    RPC.GET_INTERACTIVE_HTML: [self.tree],
                }[method]
                if method == RPC.GET_INTERACTIVE_HTML:
                    self.assertEqual(params, ["fixture-4"])
                    self.assertEqual(request.url.params["source-path"], "/notebook/" + BOOK)
            reply = ["wrb.fr", method, json.dumps(result), None, None, None, "generic"]
            return httpx.Response(200, text=")]}'\n\n" + json.dumps([reply]) + "\n")

        self.enterContext(patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire))

    async def test_real_encoder_and_exact_permits(self):
        async with notebook_session.client_for(self.auth) as client:
            for action, kind, code, _, _ in CASES:
                options = dict(language="zh_Hans", instructions="概述", later=False)
                receipt = await visual.generate(client, BOOK, kind, [SOURCE], options)
                self.assertEqual(receipt.task_id, row(code)[0])
                params = self.writes[-1]
                expected = dict(REQUEST, sourceIds=[SOURCE], **options)
                self.assertTrue(visual.matches(action, expected, RPC.CREATE_ARTIFACT, params), params)
                self.assertIn("zh_Hans", str(params))
                self.assertIn("概述", str(params))
                for change in (dict(notebookId="other"), dict(sourceIds=["other"]), dict(language="en"),
                               dict(instructions="other")):
                    self.assertFalse(visual.matches(action, expected | change, RPC.CREATE_ARTIFACT, params))
                for path in ((0, 0), (2, 2), (2, 3), (2, -1)):
                    bad = deepcopy(params)
                    bad[path[0]][path[1]] = True
                    self.assertFalse(visual.matches(action, expected, RPC.CREATE_ARTIFACT, bad))
                self.assertFalse(visual.matches(action, expected, RPC.CREATE_ARTIFACT, params + [True]))
                self.assertFalse(visual.matches(action, expected, RPC.CREATE_NOTEBOOK, params))
            self.assertEqual(self.calls, [RPC.CREATE_ARTIFACT] * 3)

    async def test_studio_only_and_exact_downloads(self):
        quiz = row(4)
        quiz[9][1] = [2]
        quiz[0] = "quiz"
        self.listing.extend([quiz, ["note", "note", 5, [], 3]])
        async with notebook_session.client_for(self.auth) as client:
            api = client.artifacts
            items = await visual.rows(api, BOOK)
            self.assertEqual([i.kind for i in items], ["video", "infographic", "mind_map"])
            for _, kind, code, name, mime in CASES:
                self.content = video() if code == 3 else png()
                output = await visual.download(api, self.stage, BOOK, row(code)[0], kind)
                path = self.stage / name
                self.assertEqual(output, dict(name=name, mimeType=mime, sizeBytes=path.stat().st_size))
                if kind == "mindMap":
                    self.assertEqual(json.loads(path.read_bytes())["children"][0]["name"], "leaf")
                else:
                    self.assertEqual(path.read_bytes(), self.content)
                path.unlink()
        self.assertEqual(self.calls.count("asset"), 2)
        self.assertEqual(self.calls.count(RPC.GET_INTERACTIVE_HTML), 1)

    async def test_fail_closed(self):
        async with notebook_session.client_for(self.auth) as client:
            api = client.artifacts
            for artifact in ("missing", "fixture-7"):
                with self.assertRaises(ValueError):
                    await visual.download(api, self.stage, BOOK, artifact, "mindMap")
            self.assertNotIn(RPC.GET_INTERACTIVE_HTML, self.calls)
            for bad in ("{}", "[]", '{"name":"x","children":[null]}', "<html>"):
                self.tree[9][3] = bad
                with self.assertRaises(ValueError):
                    await visual.download(api, self.stage, BOOK, "fixture-4", "mindMap")
            self.tree = row(4)
            self.tree[0] = "different"
            with self.assertRaises(ValueError):
                await visual.download(api, self.stage, BOOK, "fixture-4", "mindMap")
            self.listing.append(row(3))
            with self.assertRaises(ValueError):
                await visual.download(api, self.stage, BOOK, "fixture-3", "video")
            self.assertEqual(list(self.stage.iterdir()), [])

    def test_malformed_media(self):
        path = self.stage / "output"
        for content in (png()[:-1], png() + b"x", video(b"soun"), video()[:-2], b"\xff\xd8\xff\xd9", b"<html>"):
            path.write_bytes(content)
            for kind in ("video", "infographic"):
                with self.assertRaises(ValueError):
                    media_format(path, len(content), kind)

    async def invoke(self, action, **fields):
        if fields.get("download", True):
            fields["stagingDir"] = str(self.stage)
        return await notebook_worker.run(dict(REQUEST, action=action, **fields), lambda event: None)

    @unittest.skipUnless("studioMindMap" in WRITES, "requires Studio dispatch")
    async def test_worker_generation_and_get(self):
        for action, kind, code, name, mime in CASES:
            self.content = video() if code == 3 else png()
            self.writes.clear()
            result = await self.invoke(action, sourceIds=[SOURCE], instructions="sample", waitSeconds=15)
            self.assertTrue(result["ok"], (result, self.calls))
            self.assertEqual(result["result"]["file"]["mimeType"], mime)
            (self.stage / name).unlink()
            result = await self.invoke("studioGet", artifactId=row(code)[0], noBrowser=True, expectedKind=kind)
            self.assertTrue(result["ok"], (result, self.calls))
            (self.stage / name).unlink()
            self.assertEqual(len(self.writes), 1)

    @unittest.skipUnless("studioMindMap" in WRITES, "requires Studio dispatch")
    async def test_worker_never_replays(self):
        for self.status in (401, 403, 302, 307, 308, 0):
            self.writes.clear()
            result = await self.invoke("studioMindMap")
            self.assertEqual(result["error"]["remoteState"], "unknown", result)
            self.assertEqual(len(self.writes), 1)
        self.meter[3][-1][1] = False
        result = await self.invoke("studioMindMap")
        self.assertEqual(result["error"]["code"], "QUOTA_EXHAUSTED")
        self.assertEqual(len(self.writes), 1)

    @unittest.skipUnless("studioMindMap" in WRITES, "requires Studio dispatch")
    async def test_list_metadata_and_recovery(self):
        self.listing[0][8] = None
        result = await self.invoke("studioList")
        self.assertEqual([i["status"] for i in result["result"]["items"]], ["in_progress", "ready", "ready"])
        self.assertNotIn(URL, str(result))
        result = await self.invoke("studioMindMap", download=False, waitSeconds=10)
        self.assertEqual(result["result"]["artifactId"], "fixture-4")
        self.assertNotIn("file", result["result"])
        result = await self.invoke("studioGet", artifactId="fixture-4", expectedKind="video", noBrowser=True)
        self.assertFalse(result["ok"])
        self.assertNotIn(RPC.GET_INTERACTIVE_HTML, self.calls)
        self.tree[9][3] = None
        result = await self.invoke("studioGet", artifactId="fixture-4", noBrowser=True)
        self.assertEqual(result["error"]["remoteState"], "completed")
        self.assertEqual(result["error"]["artifactId"], "fixture-4")
        self.assertEqual(len(self.writes), 1)
        self.assertEqual(list(self.stage.iterdir()), [])

    def test_jpeg_frame_and_scan(self):
        frame = b"\xff\xc0\x00\x0b\x08\x00\x01\x00\x01\x01\x01\x11\x00"
        scan = b"\xff\xda\x00\x08\x01\x01\x00\x00\x3f\x00\x3f"
        path = self.stage / "output"
        path.write_bytes(b"\xff\xd8" + frame + scan + b"\xff\xd9")
        self.assertEqual(media_format(path, path.stat().st_size, "infographic"), ("infographic.jpg", "image/jpeg"))
