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
        self.after_loss = None
        self.denied = False
        self.followups = []
        self.ip = "93.184.216.34"
        wire = httpx.AsyncHTTPTransport.handle_async_request

        async def intercept(transport, request):
            method, params = rpc_method(request)
            if self.writes and self.writes[-1][0] == RPC.IMPORT_RESEARCH:
                self.followups.append(method)
            if method in (RPC.START_FAST_RESEARCH, RPC.START_DEEP_RESEARCH, RPC.IMPORT_RESEARCH):
                self.writes.append((method, params))
                if self.denied:
                    return httpx.Response(403)
                if self.lose:
                    if self.after_loss:
                        self.after_loss()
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

    async def test_deny_public_shared_or_unverified(self):
        for raw in ([[], [True]], [[], 0], [[], [None]], [[[core.ADDRESS, SharePermission.EDITOR.value]], None],
                    [[[core.ADDRESS, SharePermission.OWNER.value], []], None]):
            self.responses[RPC.GET_SHARE_STATUS] = raw
            result = await self.invoke("researchStart", **START)
            self.assertEqual(result["error"]["code"], "PERMISSION_DENIED", result)
        self.book[5][0] = SharePermission.EDITOR.value
        self.assertEqual((await self.invoke("researchStart", **START))["error"]["code"], "PERMISSION_DENIED")
        self.assertFalse(self.writes or self.events)

    async def test_research_meter_is_mode_specific(self):
        usage = self.responses[RPC.LIST_QUOTA_SUMMARY]
        usage[3][-2][1] = False
        result = await self.invoke("researchStart", query=QUERY, mode="deep")
        self.assertEqual(result["error"]["code"], "QUOTA_EXHAUSTED")
        usage[3].pop()
        result = await self.invoke("researchStart", **START)
        self.assertEqual(result["error"]["code"], "QUOTA_UNAVAILABLE")
        self.assertFalse(self.writes or self.events)

    async def test_receipt_cannot_transfer_or_change(self):
        await self.start()
        for changed in [dict(accountId="fake-b"), dict(expectedIdentity="b" * 64), dict(researchId="other")]:
            result = await self.invoke("researchStatus", **dict(STATUS, **changed))
            self.assertEqual(result["error"]["code"], "RESEARCH_MISMATCH")
        self.assertNotIn(RPC.POLL_RESEARCH, self.calls)
        for index, replacement in [(1, [QUERY, 2]), (1, ["other", 1]), (2, 5)]:
            original, self.info[index] = self.info[index], replacement
            result = await self.invoke("researchStatus", **STATUS)
            self.assertEqual(result["error"]["code"], "RESEARCH_MISMATCH")
            self.info[index] = original
        self.responses[RPC.POLL_RESEARCH][0].append([RUN, self.info])
        result = await self.invoke("researchStatus", **STATUS)
        self.assertEqual(result["error"]["code"], "RESEARCH_MISMATCH")
        self.assertEqual(len(self.writes), 1)

    async def test_untrusted_urls_and_changed_selection(self):
        self.pages.extend(page(url) for url in [
            "http://example.org/", "https://127.0.0.1/", "https://example.org:8080/", "https://example.local/",
            "https://drive.google.com/", "https://user@example.org/", PUBLIC + "?%74oken=sample-secret"])
        self.pages.append([PUBLIC + "/drive", "example", None, 2])
        self.info[3][1] = "https://example.org/?token=sample-secret"
        await self.start()
        status = await self.status_result()
        self.assertNotIn("sample-secret", json.dumps(status))
        self.assertEqual(len(status["results"]), 1)
        ids = [status["results"][0]["resultId"]]
        self.ip = "127.0.0.1"
        rejected = await self.invoke("researchImport", resultIds=ids, **STATUS)
        self.assertEqual(rejected["error"]["remoteState"], "notStarted")
        self.ip = "93.184.216.34"
        self.pages[0][1] = "replacement"
        rejected = await self.invoke("researchImport", resultIds=ids, **STATUS)
        self.assertEqual(rejected["error"]["code"], "RESEARCH_MISMATCH")
        self.info[4] = 1
        rejected = await self.invoke("researchImport", resultIds=ids, **STATUS)
        self.assertEqual(rejected["error"]["code"], "RESEARCH_NOT_READY")
        self.assertEqual(len(self.writes), 1)

    async def test_only_web_corpus_and_exact_import(self):
        result = await self.invoke("researchStart", source="drive", **START)
        self.assertEqual(result["error"]["code"], "INVALID_REQUEST")
        self.assertFalse(self.calls)
        expected = dict(START, notebookId=core.BOOK)
        self.assertFalse(research.matches("researchStart", expected, RPC.START_FAST_RESEARCH,
                                          [[QUERY, 2], None, 1, core.BOOK]))
        await self.start()
        status = await self.status_result()
        with patch("notebooklm._web.research.WebResearchAPI._build_web_import_entry", return_value=[None, None]):
            result = await self.invoke("researchImport", resultIds=[status["results"][0]["resultId"]], **STATUS)
        self.assertEqual(result["error"]["code"], "REQUEST_BLOCKED")
        self.assertEqual(len(self.writes), 1)

    async def test_no_retry_after_lost_start(self):
        self.lose = True
        result = await self.invoke("researchStart", **START)
        self.assertEqual(result["error"]["remoteState"], "unknown")
        self.assertNotIn("private diagnostic", json.dumps(result))
        self.assertEqual(len(self.writes), 1)

    async def test_no_retry_after_lost_import(self):
        await self.start()
        status = await self.status_result()
        self.lose = True
        result = await self.invoke("researchImport", resultIds=[status["results"][0]["resultId"]], **STATUS)
        self.assertEqual(result["error"]["remoteState"], "unknown")
        self.assertEqual(len(self.writes), 2)

    async def test_mismatched_import_readback_is_not_success(self):
        await self.start()
        status = await self.status_result()
        self.imported = source("sample-added", PUBLIC + "/other")
        result = await self.invoke("researchImport", resultIds=[status["results"][0]["resultId"]], **STATUS)
        self.assertEqual(result["error"]["code"], "IMPORT_UNCONFIRMED")
        self.assertEqual(result["error"]["remoteState"], "unknown")
        self.assertEqual(len(self.writes), 2)

    async def test_no_false_duplicate_from_non_web_source(self):
        self.book[1].append([["unrelated"], "example", [None] * 4 + [4, None, None, [PUBLIC]], [None, 2]])
        await self.start()
        result = await self.status_result()
        imported = await self.invoke("researchImport", resultIds=[result["results"][0]["resultId"]], **STATUS)
        self.assertEqual(imported["result"]["sourceIds"], ["sample-added"])

    async def test_import_rechecks_private_access_and_usage(self):
        await self.start()
        status = await self.status_result()
        ids = [status["results"][0]["resultId"]]
        self.responses[RPC.LIST_QUOTA_SUMMARY][1][0][6:] = [100, 0]
        result = await self.invoke("researchImport", resultIds=ids, **STATUS)
        self.assertEqual(result["error"]["code"], "QUOTA_EXHAUSTED")
        self.responses[RPC.GET_SHARE_STATUS][1] = [True]
        result = await self.invoke("researchImport", resultIds=ids, **STATUS)
        self.assertEqual(result["error"]["code"], "PERMISSION_DENIED")
        self.assertEqual(len(self.writes), 1)

    async def test_no_overwrite_and_no_plaintext_receipts(self):
        await self.start()
        request = dict(core.REQUEST, expectedIdentity=IDENTITY, **START)
        path = research._receipt(request, RUN)
        saved = path.read_text("ascii")
        self.assertNotIn(QUERY, saved)
        self.assertNotIn(IDENTITY, saved)
        with self.assertRaises(FileExistsError):
            research._remember(dict(request, query="replacement"), RUN)
        self.assertEqual(saved, path.read_text("ascii"))
        self.assertEqual((await self.status_result())["status"], "completed")

    async def test_poll_only_explicit_web_rows_survive_to_import(self):
        ambiguous = [[PUBLIC + "/missing", "sample-hidden", None]]
        for i, tag in enumerate((None, {}, [], True, 1.0, "", "1", 2, 5, 99)):
            ambiguous.append([PUBLIC + f"/row-{i}", "sample-hidden", None, tag])
        self.pages[:0] = ambiguous
        await self.start()
        status = await self.status_result()
        self.assertEqual(len(status["results"]), 1)
        self.assertNotIn("sample-hidden", json.dumps(status))
        ids = [status["results"][0]["resultId"]]
        result = await self.invoke("researchImport", resultIds=ids, **STATUS)
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.writes[-1][0], RPC.IMPORT_RESEARCH)
        self.assertEqual([entry[2] for entry in self.writes[-1][1][4]], [[PUBLIC, "example"]])

    async def test_import_rechecks_raw_tag_even_if_url_and_title_match(self):
        await self.start()
        ids = [(await self.status_result())["results"][0]["resultId"]]
        for tail in ([], [None], [{}], [True], [1.0], [2], [5]):
            self.pages[0][3:] = tail
            result = await self.invoke("researchImport", resultIds=ids, **STATUS)
            self.assertEqual(result.get("error", {}).get("code"), "RESEARCH_MISMATCH")
            self.assertEqual(len(self.writes), 1)

    async def lost_import(self, change):
        await self.start()
        ids = [(await self.status_result())["results"][0]["resultId"]]
        self.lose = True
        self.after_loss = change
        result = await self.invoke("researchImport", resultIds=ids, **STATUS)
        self.assertEqual(result["error"]["remoteState"], "unknown")
        self.assertIn("notebook.sources list", result["error"]["message"])
        self.assertNotIn("private diagnostic", json.dumps(result))
        self.assertNotIn(PUBLIC, json.dumps(result))
        self.assertEqual([method for method, _ in self.writes], [RPC.START_FAST_RESEARCH, RPC.IMPORT_RESEARCH])
        return result["error"]

    async def test_timeout_new_error_only_once(self):
        self.imported[3][1] = 3
        error = await self.lost_import(lambda: self.book[1].append(self.imported))
        self.assertEqual(error["code"], "IMPORT_SOURCE_ERROR")
        self.assertEqual(self.followups, [RPC.GET_SHARE_STATUS, RPC.GET_NOTEBOOK])

    async def test_timeout_new_ready_is_observation_only(self):
        error = await self.lost_import(lambda: self.book[1].append(self.imported))
        self.assertEqual(error["code"], "IMPORT_UNCONFIRMED")
        self.assertIn("新增就绪来源", error["message"])
        self.assertEqual(self.followups, [RPC.GET_SHARE_STATUS, RPC.GET_NOTEBOOK])

    async def test_timeout_changed_original_set(self):
        self.imported[3][1] = 3
        def replace_original():
            self.book[1][:] = [self.imported]

        error = await self.lost_import(replace_original)
        self.assertEqual(error["code"], "IMPORT_UNCONFIRMED")

    async def test_timeout_different_query_not_a_match(self):
        self.imported = source("sample-added", PUBLIC + "?version=2")
        self.imported[3][1] = 3
        error = await self.lost_import(lambda: self.book[1].append(self.imported))
        self.assertEqual(error["code"], "IMPORT_UNCONFIRMED")

    async def test_timeout_shared_book_stops_before_listing(self):
        def share():
            self.responses[RPC.GET_SHARE_STATUS][1] = [True]
        error = await self.lost_import(share)
        self.assertEqual(error["code"], "IMPORT_UNCONFIRMED")
        self.assertEqual(self.followups, [RPC.GET_SHARE_STATUS])

    async def test_error_never_counts_as_added_or_skipped(self):
        await self.start()
        ids = [(await self.status_result())["results"][0]["resultId"]]
        self.imported[3][1] = 3
        result = await self.invoke("researchImport", resultIds=ids, **STATUS)
        self.assertEqual(result["error"]["code"], "IMPORT_SOURCE_ERROR")
        self.assertEqual(result["error"]["remoteState"], "completed")
        duplicate = await self.invoke("researchImport", resultIds=ids, **STATUS)
        self.assertEqual(duplicate["error"]["code"], "SOURCE_ERROR")
        self.assertEqual(duplicate["error"]["remoteState"], "notStarted")
        self.assertEqual(len(self.writes), 2)

    async def test_timeout_ambiguous_extra_sources(self):
        self.imported[3][1] = 3
        error = await self.lost_import(lambda: self.book[1].extend([self.imported, source("another", PUBLIC)]))
        self.assertEqual(error["code"], "IMPORT_UNCONFIRMED")

    async def test_no_read_after_access_denial(self):
        await self.start()
        ids = [(await self.status_result())["results"][0]["resultId"]]
        self.denied = True
        result = await self.invoke("researchImport", resultIds=ids, **STATUS)
        self.assertEqual(result["error"]["code"], "VERIFICATION_REQUIRED")
        self.assertEqual(len(self.writes), 2)
        self.assertFalse(self.followups)

    async def test_empty_receipt_and_error(self):
        await self.start()
        ids = [(await self.status_result())["results"][0]["resultId"]]
        self.imported[3][1] = 3
        self.responses[RPC.IMPORT_RESEARCH] = []
        result = await self.invoke("researchImport", resultIds=ids, **STATUS)
        self.assertEqual(result["error"]["code"], "IMPORT_SOURCE_ERROR")
        self.assertEqual(result["error"]["remoteState"], "unknown")
        self.assertEqual(self.followups, [RPC.GET_SHARE_STATUS, RPC.GET_NOTEBOOK])
        self.assertEqual(len(self.writes), 2)
