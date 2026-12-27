"""Offline checks for queued Notebook requests and terminal transport errors."""

import hashlib
import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import httpx

import notebook_session as session
import notebook_worker as worker
import test_notebook_core as core
from notebook_transport import RPC
from test_notebook_studio import audio

IDENTITY = "a" * 64
STATE = dict(core.STATE, identity=IDENTITY)


class QueueChecks(unittest.IsolatedAsyncioTestCase):
    stage = core.Core.stage
    invoke = core.Core.invoke

    def setUp(self):
        core.Core.setUp(self)
        self.collect = self.enterContext(patch.object(session.browser, "collect", AsyncMock()))

    async def test_invalid_internal_fields(self):
        for bad in (None, "", 0, "A" * 64, "a" * 63, "b" * 65, IDENTITY + "\n"):
            for key in ("expectedIdentity", "fileSha256"):
                result = await self.invoke("sourceFile", **{key: bad})
                self.assertEqual(result["error"]["code"], "INVALID_REQUEST")
        result = await self.invoke("sourceList", fileSha256=IDENTITY)
        self.assertEqual(result["error"]["code"], "INVALID_REQUEST")
        self.credentials.assert_not_awaited()

    async def test_rebinding_before_cache_or_refresh(self):
        self.credentials.side_effect = session.credentials
        changed = dict(STATE, identity="b" * 64)
        for states in ([changed], [core.STATE], [STATE, changed]):
            vault = MagicMock()
            vault.load.side_effect = states
            vault._read.return_value = {}
            with patch.object(worker, "Vault", return_value=vault):
                result = await self.invoke("studioGet", artifactId="sample", download=False,
                                           expectedIdentity=IDENTITY, noBrowser=len(states) == 1)
            self.assertEqual(result["error"]["code"], "BINDING_CHANGED", result)
            self.assertEqual(result["error"]["remoteState"], "notStarted")
            self.assertEqual(vault.load.call_count, len(states))
            self.assertEqual(vault._read.call_count, len(states) - 1)
            vault._write.assert_not_called()
            self.assertNotIn(IDENTITY, str(result))
        self.collect.assert_not_awaited()
        self.assertFalse(self.calls)
        self.assertFalse(self.events)

    async def test_matching_cache_and_refresh(self):
        self.credentials.side_effect = session.credentials
        for cached in (True, False):
            vault = MagicMock()
            vault.load.return_value = STATE
            vault._read.return_value = dict(core.snapshot(), identity=IDENTITY) if cached else {}
            self.collect.return_value = core.snapshot()
            with patch.object(worker, "Vault", return_value=vault):
                result = await self.invoke("sourceList", expectedIdentity=IDENTITY)
            self.assertTrue(result["ok"], result)
            self.assertEqual(vault.load.call_count, 1 if cached else 2)
            self.assertNotIn(IDENTITY, str(result))
        self.collect.assert_awaited_once()

    async def test_upload_matches_locked_bytes(self):
        stage = self.stage()
        path = stage / "example.txt"
        data = b"original\r\n"
        digest = hashlib.sha256(data).hexdigest()
        fields = dict(stagingDir=str(stage), filename=path.name, fileSha256=digest, expectedIdentity=IDENTITY)
        path.write_bytes(b"modified\r\n")
        result = await self.invoke("sourceFile", **fields)
        self.assertEqual(result["error"]["code"], "INVALID_REQUEST")
        self.assertEqual(result["error"]["remoteState"], "notStarted")
        self.assertNotIn(RPC.ADD_SOURCE_FILE, self.calls)
        self.assertFalse(self.events)
        self.assertNotIn(digest, str(result))
        path.write_bytes(data)
        result = await self.invoke("sourceFile", **fields)
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.upload, data)
        self.assertEqual(self.calls.count("upload, finalize"), 1)
        for value in (IDENTITY, digest, "expectedIdentity", "fileSha256"):
            self.assertNotIn(value, str((result, self.events)))

    async def test_download_denials_keep_code_and_completion(self):
        row = audio()
        row[6][5][1][0] = "https://example.googleusercontent.com/audio"
        self.responses[RPC.LIST_ARTIFACTS] = [[row]]
        original = httpx.AsyncHTTPTransport.handle_async_request

        async def wire(transport, request):
            if request.method != "GET":
                return await original(transport, request)
            self.calls.append("download")
            return httpx.Response(status, stream=httpx.ByteStream(b""))

        with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire):
            for status, code in ((401, "LOGIN_REQUIRED"), (403, "VERIFICATION_REQUIRED"), (429, "RATE_LIMITED")):
                self.calls.clear()
                self.credentials.reset_mock()
                stage = self.stage()
                result = await self.invoke("studioGet", artifactId="talk", stagingDir=str(stage))
                error = result["error"]
                self.assertEqual((error["code"], error["remoteState"]), (code, "completed"))
                self.assertEqual(error["artifactId"], "talk")
                self.assertEqual(self.credentials.await_count, 1)
                self.assertEqual(self.calls.count("download"), 1)
                self.assertFalse(list(stage.iterdir()))

    async def test_transport_denial_before_submission_does_not_refresh(self):
        async def wire(transport, request):
            self.calls.append("denied")
            return httpx.Response(401, stream=httpx.ByteStream(b""))

        with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire):
            result = await self.invoke("sourceList")
        self.assertEqual(result["error"]["code"], "LOGIN_REQUIRED")
        self.assertEqual(self.calls, ["denied"])
        self.assertEqual(self.credentials.await_count, 1)
