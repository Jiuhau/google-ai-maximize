"""Offline worker entry point for the Node contract test. Only credentials and HTTP are fake."""
import json
import runpy
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import httpx
import notebook_session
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


async def wire(transport, request):
    command = request.headers.get("x-goog-upload-command")
    if command == "start":
        return httpx.Response(200, headers={"x-goog-upload-url": UPLOAD_URL + "?upload_id=fake"})
    if command == "upload, finalize":
        assert await request.aread() == "示例资料".encode()
        return httpx.Response(200)
    if request.method == "GET":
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
        if method == RPC.CREATE_ARTIFACT:
            desc = params[2]
            assert desc[3] == [[[SOURCE]]]
            if desc[2] == 1:
                options = desc[6][1]
                assert options[0] == "概述" and options[4] == "zh_Hans"
                return reply(method, [studio.audio(1)])
            assert desc[16][0][:2] == ["概述", "zh_Hans"]
            return reply(method, [studio.slides()])
        return reply(method, responses[method])
    citation = [["part"], [None, None, .5, [[None, 1, 5]], None, [SOURCE]]]
    answer = ["fixture", None, ["test-chat"], None, [None, None, None, [citation], 1]]
    responses[RPC.GET_LAST_CONVERSATION_ID] = [[["test-chat"]]]
    return reply("ask", [answer, None, None, None, True])


def reply(method, result):
    row = ["wrb.fr", method, json.dumps(result), None, None, None, "generic"]
    return httpx.Response(200, text=")]}'\n\n" + json.dumps([row]) + "\n")


if __name__ == "__main__":
    auth = notebook_session.authenticated(snapshot(), STATE)
    with patch.object(notebook_session, "credentials", AsyncMock(return_value=auth)), \
            patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire):
        runpy.run_path(str(Path(__file__).with_name("notebook_worker.py")), run_name="__main__")
