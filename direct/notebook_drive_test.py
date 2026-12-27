"""Run with python -m unittest notebook_drive_test from direct, with the worker installed."""

import json
import unittest
from unittest.mock import patch

import httpx
from notebooklm.types import SharePermission

import notebook_drive as drive
import test_notebook_core as core
from notebook_transport import RPC, rpc_method
from vault import Failure

DOC = "fixture-doc"
ADD = dict(driveId=DOC, title="Requested", mimeType="application/vnd.google-apps.document")
SYNC = dict(sourceId=core.SOURCE)


def reference(code=1, document=DOC, health=3):
    return [[core.SOURCE], "Actual", [[document], None, None, None, code], [None, 2, None, health]]


class Drive(unittest.IsolatedAsyncioTestCase):
    invoke = core.Core.invoke

    def setUp(self):
        core.Core.setUp(self)
        self.row = reference()
        self.book[1] = [self.row]
        self.responses[RPC.CHECK_SOURCE_FRESHNESS] = False
        self.responses[RPC.REFRESH_SOURCE] = None
        self.after = True
        self.rejected = False
        self.status = 200
        self.writes = []
        self.replacement = None
        original = httpx.AsyncHTTPTransport.handle_async_request

        async def wire(transport, request):
            method, params = rpc_method(request)
            if method in (RPC.ADD_SOURCE, RPC.REFRESH_SOURCE, RPC.CHECK_SOURCE_FRESHNESS):
                self.assertEqual(request.url.params.get_list("source-path"), ["/notebook/" + core.BOOK])
            if method in (RPC.ADD_SOURCE, RPC.REFRESH_SOURCE):
                self.writes.append((method, params))
                if not self.status:
                    raise httpx.ReadTimeout("fixture")
                if self.status != 200:
                    return httpx.Response(self.status, headers={"Location": str(request.url)})
                if self.rejected:
                    frame = [["wrb.fr", method, None, None, None, [3], "generic"]]
                    return httpx.Response(200, text=")]}'\n\n" + json.dumps(frame) + "\n")
                if method == RPC.ADD_SOURCE:
                    self.responses[method] = [[self.row]]
                    self.book[1] = [self.row]
                else:
                    self.responses[RPC.CHECK_SOURCE_FRESHNESS] = self.after
                if self.replacement:
                    self.book[1] = [self.replacement]
            return await original(transport, request)
        self.enterContext(patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire))

    async def test_native_import_one_write_no_rename(self):
        for code, mime in zip((1, 2, 7), drive.NATIVE, strict=True):
            self.book[1] = []
            self.row = reference(code)
            self.writes.clear()
            result = await self.invoke("sourceDrive", **dict(ADD, mimeType=mime))
            self.assertTrue(result["ok"], (result, self.calls))
            self.assertEqual(result["result"], dict(SYNC, notebookId=core.BOOK, title="Actual", status="ready"))
            self.assertEqual(len(self.writes), 1)
            self.assertEqual(self.writes[0][1][0][0][0], [DOC, mime, 1, "Requested"])
            self.assertEqual(self.events[-1]["sourceId"], core.SOURCE)

    async def test_check_and_skip(self):
        self.book[1].append([["other"], "web", [None] * 4 + [5], [None, 2]])
        result = await self.invoke("driveCheck", noBrowser=True)
        self.assertTrue(result["ok"], (result, self.calls))
        self.assertEqual(result["result"]["sources"], [dict(SYNC, title="Actual", status="ready", driveState="stale")])
        self.responses[RPC.CHECK_SOURCE_FRESHNESS] = []
        result = await self.invoke("driveSync", **SYNC)
        self.assertIs(result["result"]["synced"], False)
        self.assertEqual(result["result"]["driveState"], "fresh")
        self.assertFalse(self.writes or self.events)

    async def test_refresh_once_and_confirm(self):
        result = await self.invoke("driveSync", **SYNC)
        self.assertTrue(result["ok"], (result, self.calls))
        self.assertIs(result["result"]["synced"], True)
        self.assertEqual(self.calls.count(RPC.CHECK_SOURCE_FRESHNESS), 2)
        self.assertEqual(self.writes, [(RPC.REFRESH_SOURCE, [None, [core.SOURCE], [2]])])
        self.assertEqual(self.events[-1]["sourceId"], core.SOURCE)

    async def test_nested_reply_and_internal_identity(self):
        self.responses[RPC.CHECK_SOURCE_FRESHNESS] = [[None, False, [core.SOURCE]]]
        self.after = [[None, True, [core.SOURCE]]]
        identity = "ab" * 32
        execute = drive.execute

        async def after_worker_validation(client, request, progress, boundary):
            internal = dict(request, expectedIdentity=identity)
            drive.validate(internal)
            result = await execute(client, internal, progress, boundary)
            self.assertNotIn("expectedIdentity", boundary.expected)
            return result

        with patch.object(drive, "execute", after_worker_validation):
            result = await self.invoke("driveSync", **SYNC)
        self.assertIs(result["result"]["synced"], True)
        self.assertEqual(len(self.writes), 1)
        output = json.dumps([result, self.events, self.writes])
        self.assertNotIn(identity, output)
        self.assertNotIn("expectedIdentity", output)

    async def test_ambiguous_freshness_never_authorizes_refresh(self):
        stale = [None, False, [core.SOURCE]]
        for payload in ([[None, False, ["other"]]], [stale, stale], [stale, [None, True, ["other"]]],
                        [[None, False]], [[None, False, []]], [[None, False, [core.SOURCE, "other"]]],
                        [[None, False, core.SOURCE]], [[None, 0, [core.SOURCE]]],
                        [[1, False, [core.SOURCE]]], [stale + [None]]):
            with self.subTest(payload=payload):
                self.responses[RPC.CHECK_SOURCE_FRESHNESS] = payload
                result = await self.invoke("driveCheck", **SYNC)
                self.assertEqual(result["result"]["sources"][0]["driveState"], "unknown")
                result = await self.invoke("driveSync", **SYNC)
                self.assertEqual(result["error"]["remoteState"], "notStarted")
                self.assertFalse(self.writes or self.events)

    async def test_wrong_id_cannot_confirm_refresh(self):
        self.after = [[None, True, ["other"]]]
        with patch.object(drive.asyncio, "sleep", side_effect=TimeoutError):
            result = await self.invoke("driveSync", **SYNC)
        self.assertEqual(result["error"]["remoteState"], "unknown")
        self.assertEqual(len(self.writes), 1)

    async def test_drift_and_health_never_write(self):
        for health, state in [(None, "unknown"), (1, "inaccessible"), (2, "syncing"),
                              (4, "deleted"), (5, "gen_ai_access_denied"), (99, "unknown")]:
            self.book[1] = [reference(health=health)]
            check = await self.invoke("driveCheck", **SYNC)
            self.assertEqual(check["result"]["sources"][0]["driveState"], state)
            self.assertFalse((await self.invoke("driveSync", **SYNC))["ok"])
        for row in (reference(document=None), reference(code=5), reference(code=4)):
            self.book[1] = [row]
            self.assertFalse((await self.invoke("driveSync", **SYNC))["ok"])
        self.assertNotIn(RPC.CHECK_SOURCE_FRESHNESS, self.calls)
        self.book[1] = [reference()]
        self.responses[RPC.CHECK_SOURCE_FRESHNESS] = [[None, 0]]
        self.assertFalse((await self.invoke("driveSync", **SYNC))["ok"])
        self.assertFalse(self.writes)

    async def test_owner_and_identity(self):
        self.book[1].append(reference(document="another-doc"))
        self.assertFalse((await self.invoke("driveSync", **SYNC))["ok"])
        self.book[1] = [self.row]
        self.assertFalse((await self.invoke("driveSync", sourceId="other"))["ok"])
        self.book[5] = [SharePermission.EDITOR.value]
        self.assertFalse((await self.invoke("sourceDrive", **ADD))["ok"])
        self.assertFalse(self.writes)

    async def test_replaced_after_write_is_unknown(self):
        self.replacement = reference(document="another-doc")
        for action, fields in (("driveSync", SYNC), ("sourceDrive", ADD)):
            if action == "sourceDrive":
                self.book[1] = []
            result = await self.invoke(action, **fields)
            self.assertEqual(result["error"]["remoteState"], "unknown")
        self.assertEqual(len(self.writes), 2)

    async def test_wrong_path_and_unapproved_refresh_blocked_before_transport(self):
        from notebook_transport import Boundary

        check = Boundary.check

        def tamper(boundary, request):
            if request.url.params.get("rpcids") == RPC.CHECK_SOURCE_FRESHNESS:
                request.url = request.url.copy_add_param("source-path", "/notebook/other")
            return check(boundary, request)

        with patch.object(Boundary, "check", tamper):
            result = await self.invoke("driveSync", **SYNC)
        self.assertEqual(result["error"]["code"], "REQUEST_BLOCKED")
        self.assertFalse(self.writes)
        self.assertNotIn(RPC.CHECK_SOURCE_FRESHNESS, self.calls)

    async def test_refresh_rejection_not_success(self):
        self.rejected = True
        result = await self.invoke("driveSync", **SYNC)
        self.assertEqual(result["error"]["remoteState"], "unknown")
        self.assertEqual(len(self.writes), 1)
        self.assertEqual(self.calls.count(RPC.CHECK_SOURCE_FRESHNESS), 1)

    async def test_sync_unconfirmed(self):
        self.after = False
        with patch.object(drive.asyncio, "sleep", side_effect=TimeoutError):
            result = await self.invoke("driveSync", **SYNC)
        self.assertEqual(result["error"]["remoteState"], "unknown")
        self.assertEqual(result["error"]["sourceId"], core.SOURCE)
        self.assertEqual(len(self.writes), 1)
        self.assertEqual(self.calls.count(RPC.CHECK_SOURCE_FRESHNESS), 2)

    async def test_no_replay(self):
        for action, fields in (("driveSync", SYNC), ("sourceDrive", ADD)):
            for self.status in (0, 401, 403, 429, 500, 302, 307, 308):
                self.writes.clear()
                result = await self.invoke(action, **fields)
                self.assertEqual(result["error"]["remoteState"], "unknown", result)
                self.assertEqual(len(self.writes), 1)

    def test_invalid(self):
        for fields in (dict(ADD, driveId="https://example.invalid"), dict(ADD, mimeType="text/plain"),
                       dict(ADD, title=" "), dict(ADD, sourceId="extra")):
            with self.assertRaises(Failure):
                drive.validate(dict(core.REQUEST, action="sourceDrive", **fields))
        with self.assertRaises(Failure):
            drive.validate(dict(core.REQUEST, action="driveSync"))

    def test_exact_permits(self):
        request = dict(core.REQUEST, action="driveSync", **SYNC, sourceIds=[core.SOURCE])
        params = [None, [core.SOURCE], [2]]
        self.assertFalse(drive.matches("driveSync", request, RPC.REFRESH_SOURCE, params))
        self.assertTrue(drive.matches("driveSync", request, RPC.CHECK_SOURCE_FRESHNESS, params))
        for invalid in ([None, ["other"], [2]], params + [1], [None, [core.SOURCE], [2.0]]):
            self.assertFalse(drive.matches("driveSync", request, RPC.CHECK_SOURCE_FRESHNESS, invalid))
        request = dict(core.REQUEST, action="sourceDrive", **ADD)
        data = [[DOC, ADD["mimeType"], 1, ADD["title"]], *([None] * 9), 1]
        params = [[data], core.BOOK, [2], [1, *([None] * 9), [1]]]
        self.assertTrue(drive.matches("sourceDrive", request, RPC.ADD_SOURCE, params))
        for index, value in enumerate(("another", "text/plain", True, "wrong")):
            changed = json.loads(json.dumps(params))
            changed[0][0][0][index] = value
            self.assertFalse(drive.matches("sourceDrive", request, RPC.ADD_SOURCE, changed))
