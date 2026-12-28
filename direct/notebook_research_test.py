"""Offline integration through the Notebook worker and pinned Web SDK."""
import json
import unittest
from unittest.mock import patch

import httpx
import notebooklm
from notebooklm.types import SharePermission

import notebook_research as research
import test_notebook_core as core
from notebook_transport import RPC, rpc_method

RUN = "sample-run"
QUERY = "example topic"
PUBLIC = "https://example.org/article"
IDENTITY = "a" * 64
START = dict(query=QUERY, mode="fast")
STATUS = dict(researchId=RUN)


def page(url, title="example"):
    return [url, title, None, 1]


def source(key, url):
    return [[key], "example", [None] * 4 + [5, None, None, [url]], [None, 2]]


class Research(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        core.Core.setUp(self)
        self.assertEqual(notebooklm.__version__, "0.8.7")
        self.responses[RPC.LIST_QUOTA_SUMMARY][3].extend([[15, True, 1, 1, None, 8], [17, True, 1, 1, None, 1]])
        self.responses[RPC.GET_SHARE_STATUS] = [[[core.ADDRESS, SharePermission.OWNER.value]], None, 1000, True]
        self.responses[RPC.START_FAST_RESEARCH] = [RUN]
        self.responses[RPC.START_DEEP_RESEARCH] = ["sample-session", RUN]
        self.pages = [page(PUBLIC)]
        self.info = [None, [QUERY, 1], 1, [self.pages, "summary"], 2]
        self.responses[RPC.POLL_RESEARCH] = [[[RUN, self.info]]]
        self.imported = source("sample-added", PUBLIC)
        self.responses[RPC.IMPORT_RESEARCH] = [[self.imported]]
        self.writes = []
        self.lose = False
        self.ip = "93.184.216.34"
        wire = httpx.AsyncHTTPTransport.handle_async_request

        async def intercept(transport, request):
            method, params = rpc_method(request)
            if method in (RPC.START_FAST_RESEARCH, RPC.START_DEEP_RESEARCH, RPC.IMPORT_RESEARCH):
                self.writes.append((method, params))
                if self.lose:
                    raise httpx.ReadTimeout("private diagnostic")
                if method == RPC.IMPORT_RESEARCH:
                    self.book[1].append(self.imported)
            return await wire(transport, request)

        async def dns(*args, **kwargs):
            return [(None, None, None, None, (self.ip, 443))]

        self.enterContext(patch.object(httpx.AsyncHTTPTransport, "handle_async_request", intercept))
        self.enterContext(patch("asyncio.BaseEventLoop.getaddrinfo", dns))

    async def invoke(self, action, **fields):
        fields.setdefault("expectedIdentity", IDENTITY)
        return await core.Core.invoke(self, action, **fields)

    async def start(self, mode="fast"):
        result = await self.invoke("researchStart", mode=mode, query=QUERY)
        self.assertTrue(result["ok"], (result, self.calls))
        self.assertEqual(result["result"], dict(STATUS, notebookId=core.BOOK, status="submitted", mode=mode))
        self.assertEqual(self.events[-1]["researchId"], RUN)

    async def status_result(self):
        response = await self.invoke("researchStatus", noBrowser=True, **STATUS)
        self.assertTrue(response["ok"], (response, self.calls))
        return response["result"]

    async def test_fast_selected_import_and_duplicate(self):
        self.pages.extend([page(PUBLIC + "#anchor"), page("https://example.org/other")])
        await self.start()
        self.assertEqual(self.writes, [(RPC.START_FAST_RESEARCH, [[QUERY, 1], None, 1, core.BOOK])])
        status = await self.status_result()
        self.assertEqual(status["status"], "completed")
        self.assertEqual(len(status["results"]), 2)
        self.assertEqual(status["summary"], "summary")
        key = status["results"][0]["resultId"]
        result = await self.invoke("researchImport", resultIds=[key, key], **STATUS)
        self.assertTrue(result["ok"], (result, self.calls))
        self.assertEqual(result["result"]["sourceIds"], ["sample-added"])
        self.assertEqual(self.writes[-1], (RPC.IMPORT_RESEARCH, [None, [1], RUN, core.BOOK,
                         [[None, None, [PUBLIC, "example"], *([None] * 7), 2]]]))
        again = await self.invoke("researchImport", resultIds=[key], **STATUS)
        self.assertEqual(again["result"]["skipped"], 1)
        self.assertEqual(len(self.writes), 2)

    async def test_deep_report_id_and_read_only(self):
        self.info[2] = 5
        self.pages.append([None, ["example", "sample report"], None, 5])
        await self.start("deep")
        self.assertEqual(self.writes, [(RPC.START_DEEP_RESEARCH, [None, [1], [QUERY, 1], 5, core.BOOK])])
        status = await self.status_result()
        self.assertEqual(status["report"], "sample report")
        self.assertEqual(len(status["results"]), 1)
        self.assertTrue(status["untrusted"])
        for code, state in [(1, "in_progress"), (3, "failed"), (None, "unknown")]:
            self.info[4] = code
            result = await self.status_result()
            self.assertEqual(result["status"], state)
            self.assertFalse(result["results"] or result["report"])
        self.responses[RPC.POLL_RESEARCH] = []
        self.assertEqual((await self.status_result())["status"], "unknown")
        self.assertEqual(len(self.writes), 1)
        self.assertEqual(self.calls.count(RPC.LIST_QUOTA_SUMMARY), 1)
