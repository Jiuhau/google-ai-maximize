"""Offline worker fixture. Use the locked SDK, synthetic auth and a closed HTTP transport."""
import html
import json
import runpy
import sys
from pathlib import Path
from unittest.mock import AsyncMock, patch

direct = Path(__file__).resolve().parents[1] / "direct"
sys.path.insert(0, str(direct))
import httpx
import notebooklm
from notebooklm.types import SharePermission
import notebook_e2e as fixture
from notebook_transport import RPC, rpc_method
from test_notebook_core import ADDRESS, SOURCE

assert notebooklm.__version__ == "0.8.7"


def interactive(kind, variant, data):
    body = '<div data-app-data="' + html.escape(json.dumps({kind: [data]})) + '"></div>'
    return [kind, "Example", 4, [[[SOURCE]]], 3] + [None] * 4 + [[body, [variant]]]


quiz = interactive("quiz", 2, dict(question="2+2?", answerOptions=[
    dict(text="4", isCorrect=True), dict(text="3", isCorrect=False)]))
cards = interactive("flashcards", 1, dict(f="2+2?", b="4"))
rows = [[0, 1, ["name", "value"]], [1, 2, ["a,b", "=1+2"]]]
payload = [[[[[None] * 4 + [[0, 0, rows]]]]]]
table = ["table", "Table", 9, [], 3] + [None] * 13 + [payload]
deck = fixture.deck
deck[3] = [[[SOURCE]]]
deck[16][2] = [[None, "One"], [None, "Two"]]
responses = fixture.responses
responses[RPC.LIST_ARTIFACTS] = [[quiz, cards, table, deck]]
responses[RPC.LIST_QUOTA_SUMMARY][3].extend([[i, True, 3, 2, None, 3] for i in (9, 10, 13, 15, 17)])
responses[RPC.GET_SHARE_STATUS] = [[[ADDRESS, SharePermission.OWNER.value]], None, 1000, True]
responses[RPC.START_FAST_RESEARCH] = ["example-run"]
responses[RPC.START_DEEP_RESEARCH] = ["example-session", "example-deep"]
url = "https://example.org/article"
info = [None, ["example topic", 1], 1, [[[url, "Example", None, 1]], "summary"], 2]
deep = [None, ["example topic", 1], 5, [[[url, "Example", None, 1],
        [None, ["Example", "example report"], None, 5]], "summary"], 2]
responses[RPC.POLL_RESEARCH] = [[["example-run", info], ["example-deep", deep]]]
imported = [["example-added"], "Example", [None] * 4 + [5, None, None, [url]], [None, 2]]
responses[RPC.IMPORT_RESEARCH] = [[imported]]
respond = fixture.reply


async def wire(transport, request):
    if request.url.params.get("rpcids"):
        method, params = rpc_method(request)
        if method == RPC.GET_INTERACTIVE_HTML:
            return respond(method, [{"quiz": quiz, "flashcards": cards}[params[0]]])
        if method == RPC.CREATE_ARTIFACT:
            return respond(method, [{1: cards, 2: quiz}[params[2][9][1][0]]])
        if method == RPC.REVISE_SLIDE:
            assert params == [[2], "deck", [[[1, "Example"]]]]
            responses[RPC.LIST_ARTIFACTS][0].append(["revised", *deck[1:]])
            return respond(method, [["revised", "Example", 8, [], 1]])
        if method == RPC.IMPORT_RESEARCH:
            responses[RPC.GET_NOTEBOOK][0][1].append(imported)
        return respond(method, responses[method])
    if request.method == "GET":
        return await fixture.wire(transport, request)
    assert b"CSV" in await request.aread()
    text = "East 128"
    fragment = [[[0, 8, [[[0, 8, [text]]]]]]]
    citation = [["part"], [None, None, .5, [[None, 0, 8]], fragment, [SOURCE]]]
    answer = ["地区,数值,引用\nEast,128,[1]", None, ["test-chat"], None, [None, None, None, [citation], 1]]
    responses[RPC.GET_LAST_CONVERSATION_ID] = [[["test-chat"]]]
    return respond("ask", [answer, None, None, None, True])


async def dns(*args, **kwargs):
    return [(None, None, None, None, ("93.184.216.34", 443))]


auth = fixture.notebook_session.authenticated(fixture.snapshot(), fixture.STATE)
with patch.object(fixture.notebook_session, "credentials", AsyncMock(return_value=auth)), \
        patch("asyncio.BaseEventLoop.getaddrinfo", dns), \
        patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire):
    runpy.run_path(str(direct / "notebook_worker.py"), run_name="__main__")
