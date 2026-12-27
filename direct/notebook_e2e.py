"""Offline worker entry point for the Node contract test. Only credentials and HTTP are fake."""
import json
import runpy
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import httpx
import notebook_session
import test_notebook_visual as visual
from test_notebook_documents import deck as pptx
from notebook_drive_test import reference
import test_notebook_studio as studio
from notebook_transport import RPC, UPLOAD_URL, rpc_method
from test_notebook_core import BOOK, SOURCE, STATE, snapshot, usage

studio.URL = "https://test.googleusercontent.com/"
deck = studio.slides()
deck[16][3] = "https://contribution.usercontent.google.com/download?example=1"
source = [[SOURCE], "fixture", [None] * 4 + [4], [None, 2]]
responses = {
    RPC.GET_USER_SETTINGS: [[None, [None, 100, 50, None, 2]]],
    RPC.GET_ACCOUNT: [[None] * 4 + [[None] * 6 + [True]]],
    RPC.LIST_QUOTA_SUMMARY: usage(),
    RPC.GET_LAST_CONVERSATION_ID: [],
    RPC.CREATE_NOTEBOOK: ["fixture", [], BOOK],
    RPC.GET_NOTEBOOK: [["fixture", [source], BOOK, None, None, [1]]],
    RPC.ADD_SOURCE: [[source]],
    RPC.ADD_SOURCE_FILE: [SOURCE],
    RPC.LIST_ARTIFACTS: [[studio.audio(), deck]],
}


report = ["brief", "Summary", 2, [], 3, None, None, ["# Example"]]
responses[RPC.LIST_QUOTA_SUMMARY][3].extend([[i, True, 3, 2, None, 3] for i in (2, 5, 7, 11)])
responses[RPC.LIST_ARTIFACTS][0].extend([report, visual.row(3), visual.row(4), visual.row(7)])
responses[RPC.GET_INTERACTIVE_HTML] = [visual.row(4)]


async def wire(transport, request):
    command = request.headers.get("x-goog-upload-command")
    if command == "start":
        return httpx.Response(200, headers={"x-goog-upload-url": UPLOAD_URL + "?upload_id=fake"})
    if command == "upload, finalize":
        assert await request.aread() == "示例资料".encode()
        return httpx.Response(200)
    if request.method == "GET":
        assert sys.argv[-1] != "metadata"
        if str(request.url) == visual.URL:
            data = {"video": visual.video, "infographic": visual.png}[sys.argv[-1]]()
            return httpx.Response(200, stream=httpx.ByteStream(data))
        if sys.argv[-1] == "denied":
            return httpx.Response(403, stream=httpx.ByteStream(b""))
        if sys.argv[-1] == "bad-file":
            return httpx.Response(200, stream=httpx.ByteStream(b"invalid"))
        if sys.argv[-1] == "timeout":
            raise httpx.ReadTimeout("fixture")
        if request.url.path == "/pptx":
            return httpx.Response(200, stream=httpx.ByteStream(pptx()))
        chain = {
            ("test.googleusercontent.com", "/primary"): "https://lh3.google.com/fixture?media=audio",
            ("lh3.google.com", "/fixture"): "https://example.googleusercontent.com/stream",
            ("example.googleusercontent.com", "/stream"): "https://drum.usercontent.google.com/media?example=1",
        }
        key = (request.url.host, request.url.path)
        if request.url.host.endswith(".googleusercontent.com"):
            assert "cookie" not in request.headers
        if key in chain:
            return httpx.Response(302, headers={"Location": chain[key]},
                                  stream=httpx.ByteStream(b""))
        if request.url.host == "drum.usercontent.google.com":
            assert "SID=fake-sid" in request.headers.get("cookie", "")
            assert "authorization" not in request.headers
        data = {("contribution.usercontent.google.com", "/download"): studio.PDF,
                ("drum.usercontent.google.com", "/media"): studio.mp4()}[key]
        return httpx.Response(200, stream=httpx.ByteStream(data))
    if request.url.params.get("rpcids"):
        method, params = rpc_method(request)
        if sys.argv[-1] == "metadata":
            assert method != RPC.GET_INTERACTIVE_HTML
        if sys.argv[-1] == "recovery":
            assert method in (RPC.GET_NOTEBOOK, RPC.LIST_ARTIFACTS)
        if method in (RPC.CHECK_SOURCE_FRESHNESS, RPC.REFRESH_SOURCE) or (
                method == RPC.ADD_SOURCE and len(params) == 4):
            assert request.url.params.get_list("source-path") == ["/notebook/" + BOOK]
            if method == RPC.ADD_SOURCE:
                responses[RPC.GET_NOTEBOOK][0][1] = [reference()]
                return reply(method, [[reference()]])
            assert params == [None, [SOURCE], [2]]
            if method == RPC.REFRESH_SOURCE:
                assert responses[RPC.CHECK_SOURCE_FRESHNESS] == [[None, False, [SOURCE]]]
                responses[RPC.CHECK_SOURCE_FRESHNESS] = [[None, True, [SOURCE]]]
                return reply(method, None)
        if method == RPC.CREATE_ARTIFACT:
            desc = params[2]
            assert desc[3] == [[[SOURCE]]]
            if desc[2] == 1:
                options = desc[6][1]
                assert options[0] == "概述" and options[4] == "zh_Hans"
                return reply(method, [studio.audio(1)])
            if desc[2] == 2:
                return reply(method, [report])
            if desc[2] in (3, 4, 7):
                return reply(method, [visual.row(desc[2], 1)])
            assert desc[16][0][:2] == ["概述", "zh_Hans"]
            pending = studio.slides()
            pending[4] = 1
            return reply(method, [pending])
        return reply(method, responses[method])
    citation = [["part"], [None, None, .5, [[None, 1, 5]], None, [SOURCE]]]
    answer = ["fixture", None, ["test-chat"], None, [None, None, None, [citation], 1]]
    responses[RPC.GET_LAST_CONVERSATION_ID] = [[["test-chat"]]]
    return reply("ask", [answer, None, None, None, True])


def reply(method, result):
    row = ["wrb.fr", method, json.dumps(result), None, None, None, "generic"]
    return httpx.Response(200, text=")]}'\n\n" + json.dumps([row]) + "\n")


if __name__ == "__main__":
    if sys.argv[-1] == "recovery":
        for item in responses[RPC.LIST_ARTIFACTS][0]:
            item[3] = [[["other" if item[2] == 3 else SOURCE]]]
    if sys.argv[-1] in ("driveCheck", "driveSync"):
        responses[RPC.GET_NOTEBOOK][0][1] = [reference()]
        responses[RPC.CHECK_SOURCE_FRESHNESS] = [[None, False, [SOURCE]]]
    elif sys.argv[-1] == "sourceDrive":
        responses[RPC.GET_NOTEBOOK][0][1] = []
    auth = notebook_session.authenticated(snapshot(), STATE)
    with patch.object(notebook_session, "credentials", AsyncMock(return_value=auth)), \
            patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire):
        runpy.run_path(str(Path(__file__).with_name("notebook_worker.py")), run_name="__main__")
