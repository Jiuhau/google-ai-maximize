"""Offline contract tests against the pinned web client and HTTPX transport."""

import asyncio
import json
import logging
import os
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace
from pathlib import Path

from unittest.mock import AsyncMock, patch
from uuid import uuid4

import httpx
from notebooklm.types import SharePermission

import notebook_session as session
import notebook_worker as worker
from notebook_checks import public_url, staged_file
from notebook_transport import Boundary, RPC, UPLOAD_URL
from vault import Failure, Vault, digest

BOOK = "test-book"
SOURCE = "00000000-0000-0000-0000-000000000001"
ADDRESS = "fake@example.invalid"
STATE = dict(sid="fake-sid", googleEmailHash=digest(ADDRESS))
REQUEST = dict(accountId="test-account", notebookId=BOOK)


def snapshot():
    return dict(address=ADDRESS, csrf="fake-token", session="fake-session", observed=time.time(),
                cookies=[dict(name=name, domain=".google.com", path="/", value="fake-sid", secure=True)
                         for name in ("SID", "__Secure-1PSID", "__Secure-1PSIDTS", "HSID", "SSID", "SAPISID")])


def usage():
    reset = [int(time.time()) + 3600]
    return [1, [[None] * 4 + [2, reset, None, 100], [None] * 4 + [1, reset, .125, 99.875]],
            None, [[1, True, 3, 3, None, 8.5], [6, True, 3, 2, None, 5.5], [18, True, None, 1, None, .25]]]


class Core(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.enterContext(patch.dict(os.environ, GAM_HOME=temp.name, GAM_PROXY="", NOTEBOOKLM_HOME=temp.name))
        self.auth = session.authenticated(snapshot(), STATE)
        self.credentials = self.enterContext(patch.object(worker, "credentials", AsyncMock(return_value=self.auth)))
        self.addCleanup(logging.disable, logging.root.manager.disable)
        logging.disable(logging.CRITICAL)
        self.events = []
        self.calls = []
        self.responses = {
            RPC.GET_USER_SETTINGS: [[None, [None, 100, 50, None, 2]]],
            RPC.GET_ACCOUNT: [[None] * 4 + [[None] * 6 + [True]]],
            RPC.LIST_QUOTA_SUMMARY: usage(),
            RPC.GET_LAST_CONVERSATION_ID: [],
            RPC.CREATE_NOTEBOOK: ["fixture", [], BOOK],
            RPC.ADD_SOURCE_FILE: [SOURCE],
            RPC.CREATE_ARTIFACT: [["test-artifact", "fixture", 1, [], 1]],
            RPC.LIST_ARTIFACTS: [[]],
        }
        self.source = [[SOURCE], "fixture", [None] * 4 + [4], [None, 2]]
        self.book = ["fixture", [self.source], BOOK, None, None, [SharePermission.OWNER.value]]
        self.responses[RPC.GET_NOTEBOOK] = [self.book]
        self.responses[RPC.LIST_NOTEBOOKS] = [[self.book]]
        self.responses[RPC.ADD_SOURCE] = [[self.source]]
        self.status = 200
        self.final = True
        self.redirect = None

        async def wire(transport, request):
            method = request.url.params.get("rpcids") or request.headers.get("x-goog-upload-command")
            method = method or ("download" if request.method == "GET" else "ask")
            self.calls.append(method)
            if request.method == "GET":
                self.assertNotIn("cookie", request.headers)
                if self.redirect:
                    return httpx.Response(302, headers={"Location": self.redirect}, stream=httpx.ByteStream(b""))
                return httpx.Response(200, stream=httpx.ByteStream(b"fixture"))
            if method == "start":
                return httpx.Response(200, headers={"x-goog-upload-url": UPLOAD_URL + "?upload_id=fake"})
            if method == "upload, finalize":
                self.upload = await request.aread()
                return httpx.Response(200)
            if method == "ask" and self.status == 200:
                citation = [["part"], [None, None, .5, [[None, 1, 5]], None, [SOURCE]]]
                answer = ["fixture", None, ["test-chat"], None, [None, None, None, [citation], 1]]
                self.responses[method] = [answer, None, None, None, self.final]
                self.responses[RPC.GET_LAST_CONVERSATION_ID] = [[["test-chat"]]]
            if method in ("ask", RPC.CREATE_NOTEBOOK) and self.status != 200:
                if self.status == 0:
                    raise httpx.ReadTimeout("fake-secret")
                return httpx.Response(self.status, headers={"Location": str(request.url)}, text="fake-secret")
            if method == RPC.GET_NOTEBOOK and self.calls.count(method) == 2 and hasattr(self, "second"):
                self.responses[RPC.GET_NOTEBOOK] = [self.second]
            response = [["wrb.fr", method, json.dumps(self.responses[method]), None, None, None, "generic"]]
            return httpx.Response(200, text=")]}'\n\n" + json.dumps(response) + "\n")
        self.enterContext(patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire))

    async def invoke(self, action, **fields):
        request = dict(REQUEST, action=action)
        if action in ("quota", "notebookCreate", "notebookList"):
            del request["notebookId"]
        request.update(fields)
        return await worker.run(request, self.events.append)

    async def test_quota_reversed_and_unused(self):
        result = await self.invoke("quota", noBrowser=True)
        self.assertTrue(result["ok"], (result, self.calls))
        self.assertEqual([(x["kind"], x["remainingPercent"]) for x in result["result"]["windows"]],
                         [("5h", 99.875), ("week", 100)])
        self.assertEqual(result["result"]["tier"], "Pro")
        self.assertFalse(self.events)

    async def test_incomplete_or_exhausted(self):
        for remaining in (None, 99):
            self.responses[RPC.LIST_QUOTA_SUMMARY][1][0][7] = remaining
            result = await self.invoke("quota")
            self.assertEqual(result["error"]["code"], "QUOTA_UNAVAILABLE")
        self.responses[RPC.LIST_QUOTA_SUMMARY] = usage()
        self.responses[RPC.LIST_QUOTA_SUMMARY][3][-1][1] = False
        result = await self.invoke("ask", question="fixture")
        self.assertEqual(result["error"]["code"], "QUOTA_EXHAUSTED", (result, self.calls))
        self.assertFalse(self.events)

    async def test_manage(self):
        for action in ("notebookList", "notebookGet", "sourceList"):
            result = await self.invoke(action)
            self.assertTrue(result["ok"], (result, self.calls))
        self.assertFalse(self.events)
        result = await self.invoke("notebookCreate", title="fixture")
        self.assertTrue(result["ok"], (result, self.calls))
        self.assertEqual(self.events, [dict(event="submitted"), dict(event="submitted", notebookId=BOOK)])

    async def test_source_text_url(self):
        for action, fields in (("sourceText", dict(title="fixture", text="fixture")),
                               ("sourceUrl", dict(url="https://example.invalid/"))):
            with patch.object(worker, "public_url", AsyncMock()):
                result = await self.invoke(action, **fields)
            self.assertTrue(result["ok"], (result, self.calls))
            self.assertEqual(result["result"]["status"], "ready")
            self.assertEqual(self.events[-1]["sourceId"], SOURCE)

    def stage(self):
        path = Path(os.environ["GAM_HOME"]).resolve() / "direct" / "staging" / str(uuid4())
        path.mkdir(parents=True)
        return path

    async def test_file(self):
        path = self.stage()
        (path / "source.txt").write_bytes(b"fixture")
        result = await self.invoke("sourceFile", stagingDir=str(path), filename="source.txt")
        self.assertTrue(result["ok"], (result, self.calls, self.events))
        self.assertEqual(self.upload, b"fixture")
        self.assertEqual(self.calls.count("upload, finalize"), 1)
        self.assertEqual(len(self.events), 2)

    async def test_no_replay(self):
        for status in (0, 400, 401, 403, 429, 500, 307, 308):
            for action, method in (("ask", "ask"), ("notebookCreate", RPC.CREATE_NOTEBOOK)):
                self.status = status
                self.calls.clear()
                result = await self.invoke(action, question="fixture", title="fixture")
                self.assertEqual(self.calls.count(method), 1, (result, self.calls))
                self.assertEqual(result["error"]["remoteState"], "unknown")
                self.assertNotIn("fake-secret", repr(result))

    async def test_studio_wire(self):
        for action in ("studioAudio", "studioSlides"):
            progress = worker.Progress(REQUEST, self.events.append)
            gate = Boundary(action, progress.announce, self.auth, BOOK)
            gate.authorize(dict(REQUEST, sourceIds=[SOURCE]))
            with gate.install():
                async with session.client_for(self.auth) as client:
                    self.assertEqual(await client.artifacts.list_audio(BOOK), [])
                    self.assertEqual(await client.artifacts.list_slide_decks(BOOK), [])
                    generate = (client.artifacts.generate_audio if action == "studioAudio"
                                else client.artifacts.generate_slide_deck)
                    progress.announce(notebookId=BOOK)
                    receipt = await generate(BOOK, source_ids=[SOURCE], language="zh_Hans", later=False)
                    progress.announce(notebookId=BOOK, artifactId=receipt.task_id)
                    progress.announce()
                    self.assertEqual(self.events[-1]["artifactId"], "test-artifact")
                    with self.assertRaises(Exception):
                        await generate(BOOK, source_ids=[SOURCE], language="zh_Hans", later=False)
            self.assertEqual(self.calls.count(RPC.CREATE_ARTIFACT), 1)
            self.assertEqual(len(self.events), 2)
            self.events.clear()
            self.calls.clear()

    async def test_answer_and_truncation(self):
        for final in (True, False):
            self.final = final
            self.responses[RPC.GET_LAST_CONVERSATION_ID] = []
            result = await self.invoke("ask", question="fixture")
            if final:
                self.assertTrue(result["ok"], (result, self.calls))
                self.assertEqual(result["result"]["citations"][0]["sourceId"], SOURCE)
                self.assertEqual(result["result"]["conversationId"], "test-chat")
            else:
                self.assertEqual(result["error"]["code"], "INCOMPLETE_DELIVERABLE")
                self.assertEqual(result["error"]["remoteState"], "unknown")

    async def test_downloads(self):
        url = "https://test.googleusercontent.com/fake"
        audio = ["test-audio", "fixture", 1, [], 3, None, [None] * 5 + [[[url, 1, "audio/mp4"]]]]
        slides = ["test-slides", "fixture", 8, [], 3] + [None] * 11 + [[None, None, None, url]]
        self.responses[RPC.LIST_ARTIFACTS] = [[audio, slides]]
        gate = Boundary("studioGet", self.events.append, self.auth, BOOK)
        with gate.install():
            async with session.client_for(self.auth) as client:
                stage = self.stage()
                await client.artifacts.download_audio(BOOK, str(stage / "sample.m4a"), artifact_id=audio[0])
                self.assertEqual((stage / "sample.m4a").read_bytes(), b"fixture")
                await client.artifacts.download_slide_deck(BOOK, str(stage / "sample.pdf"),
                                                          artifact_id=slides[0], output_format="pdf")
                self.assertEqual((stage / "sample.pdf").read_bytes(), b"fixture")
                self.redirect = "https://accounts.google.com/signin"
                with self.assertRaises(Exception):
                    await client.artifacts.download_audio(BOOK, str(stage / "reject"), artifact_id=audio[0])
                self.assertFalse((stage / "reject").exists())
                self.assertIsNotNone(gate.failure, gate.action)
                self.assertEqual(self.calls.count("download"), 3)

    async def test_unauthorized_artifacts(self):
        for action, overrides in (("studioList", {}), ("studioSlides", {}),
                                  ("studioAudio", {"later": True}), ("studioAudio", {"source_ids": ["foreign"]})):
            gate = Boundary(action, self.events.append, self.auth, BOOK)
            gate.authorize(dict(REQUEST, sourceIds=[SOURCE]))
            with gate.install():
                async with session.client_for(self.auth) as client:
                    options = dict(source_ids=[SOURCE], language="zh_Hans", later=False)
                    options.update(overrides)
                    with self.assertRaises(Exception):
                        await client.artifacts.generate_audio(BOOK, **options)
            self.assertIsNotNone(gate.failure, gate.action)
        self.assertFalse(self.calls)
        self.assertFalse(self.events)

    async def test_reject_foreign_source_or_notebook(self):
        result = await self.invoke("ask", sourceIds=["foreign"], question="test")
        self.assertEqual(result["error"]["code"], "SOURCE_NOT_READY")
        self.source[3][1] = 1
        result = await self.invoke("ask", question="test")
        self.assertEqual(result["error"]["code"], "SOURCE_NOT_READY")
        self.book[5][0] = SharePermission.EDITOR.value
        result = await self.invoke("sourceList")
        self.assertEqual(result["error"]["code"], "PERMISSION_DENIED")
        self.book[5][0] = SharePermission.OWNER.value
        self.book[2] = "foreign"
        result = await self.invoke("sourceList")
        self.assertEqual(result["error"]["code"], "PERMISSION_DENIED")
        self.assertFalse(self.events)

    async def test_session_fallback(self):
        for no_browser in (True, False):
            self.credentials.side_effect = [Failure("SESSION_EXPIRED", "test"), self.auth]
            self.credentials.reset_mock()
            result = await self.invoke("quota", noBrowser=no_browser)
            self.assertEqual(result["ok"], not no_browser)
            self.assertEqual(self.credentials.await_count, 1 if no_browser else 2)
        self.credentials.side_effect = [Failure("VERIFICATION_REQUIRED", "test"), self.auth]
        result = await self.invoke("quota")
        self.assertEqual(result["error"]["code"], "VERIFICATION_REQUIRED")

    async def test_legacy_identity_and_encrypted_cache(self):
        vault = Vault("test-account")
        with vault.locked(create=True):
            vault.save(vault.credentials(STATE["sid"], "fake-ts"))
        page = snapshot()
        async def collect_page(vault, url, callback):
            return await callback(AsyncMock(), "session")
        with patch.object(session.browser, "collect", AsyncMock(side_effect=collect_page)) as collect, \
             patch.object(session.login_pools, "google_page", AsyncMock(return_value=((STATE["sid"],), ADDRESS))), \
             patch.object(session, "read_page", AsyncMock(return_value=page)):
            auth = await session.credentials(vault, False)
            self.assertEqual(auth.account_email, ADDRESS)
            self.assertEqual((await session.credentials(vault, True)).account_email, ADDRESS)
            self.assertEqual(collect.await_count, 1)
            self.assertNotIn(ADDRESS.encode(), vault.path.with_suffix(".notebook.dpapi").read_bytes())
            with patch.object(session.time, "time", return_value=page["observed"] + 1201):
                with self.assertRaises(Failure):
                    await session.credentials(vault, True)
        with patch.object(session.browser, "collect", AsyncMock(side_effect=collect_page)), \
             patch.object(session.login_pools, "google_page", AsyncMock(return_value=((STATE["sid"],), "other@example.invalid"))), \
             patch.object(session, "read_page", AsyncMock(return_value=page)):
            with self.assertRaises(Failure):
                await session.credentials(vault, False)
        for state in (dict(STATE, sid="wrong"), dict(STATE, googleEmailHash=digest("other@example.invalid"))):
            with self.assertRaises(Failure):
                session.authenticated(page, state)

    async def test_unsafe_input(self):
        with patch.object(asyncio.get_running_loop(), "getaddrinfo", AsyncMock(return_value=[
                (None, None, None, None, ("127.0.0.1", 443))])):
            for url in ("https://sample.invalid", "https://user@host.invalid", "file:///example"):
                with self.assertRaises(Failure):
                    await public_url(url)
        stage = self.stage()
        for name in ("../outside.txt", "source.exe", "bad.pdf", "bad.txt"):
            if name.startswith("bad"):
                (stage / name).write_bytes(b"\x00")
            with self.assertRaises(Failure):
                with staged_file(dict(stagingDir=str(stage), filename=name)):
                    self.fail("unsafe file")
        self.assertNotIn("secret", worker.sanitize("https://example.invalid/audio?key=secret"))

    async def test_source_envelope_binding(self):
        for index, wrong in ((2, "wrong-book"), (5, [SharePermission.EDITOR.value])):
            self.calls.clear()
            self.responses[RPC.GET_NOTEBOOK] = [self.book]
            self.second = self.book.copy()
            self.second[index] = wrong
            result = await self.invoke("ask", question="fixture")
            self.assertEqual(result["error"]["code"], "PERMISSION_DENIED")
            self.assertFalse(self.events)
            self.assertNotIn("ask", self.calls)

    async def test_cost_and_availability(self):
        for flag, cost in ((True, None), (True, -1), (True, 0), (True, 1.5), (None, .2), (False, .1)):
            raw = usage()
            raw[1][0][6:] = [99, 1]
            raw[3][-1] = [18, flag, 9, 1, None, cost]
            self.responses[RPC.LIST_QUOTA_SUMMARY] = raw
            result = await self.invoke("ask", question="fixture")
            self.assertIn(result["error"]["code"], ("QUOTA_UNAVAILABLE", "QUOTA_EXHAUSTED"))
        raw = usage()
        raw[3].append([18, False, None, 1, None, .1])
        self.responses[RPC.LIST_QUOTA_SUMMARY] = raw
        self.assertFalse((await self.invoke("ask", question="fixture"))["ok"])
        self.responses[RPC.LIST_QUOTA_SUMMARY] = usage()
        self.responses[RPC.GET_USER_SETTINGS][0][1][4] = 1
        self.assertFalse((await self.invoke("ask", question="fixture"))["ok"])
        self.assertFalse(self.events)
        self.assertNotIn("ask", self.calls)

    async def test_studio_handoff(self):
        async def generate(client, request, announce):
            self.assertEqual(request["language"], "zh_Hans")
            announce(notebookId=BOOK)
            receipt = await client.artifacts.generate_audio(BOOK, source_ids=request["sourceIds"],
                                                           language=request["language"], later=False)
            announce(notebookId=BOOK, artifactId=receipt.task_id)
            announce(notebookId=BOOK, artifactId=receipt.task_id, ready=True)
            return {"file": object()}  # local serialization fails after a ready receipt

        stub = SimpleNamespace(normalize_language=lambda lang: {"zh-CN": "zh_Hans"}[lang], execute=generate)
        with patch.dict(sys.modules, notebook_studio=stub):
            result = await self.invoke("studioAudio", language="zh-CN")
        self.assertFalse(result["ok"])
        self.assertEqual(result["error"]["remoteState"], "completed")
        self.assertEqual(result["error"]["artifactId"], "test-artifact")
        self.assertEqual(len(self.events), 3)
        self.assertTrue(self.events[-1]["ready"])

    async def test_serialization_after_submission(self):
        with patch.object(worker, "book_info", return_value={"title": float("nan")}):
            result = await self.invoke("notebookCreate", title="fixture")
        self.assertEqual(result["error"]["remoteState"], "unknown")
        self.assertEqual(result["error"]["notebookId"], BOOK)
        worker.encode(result)

    async def test_progress(self):
        progress = worker.Progress(dict(notebookId="a" * 256), self.events.append)
        progress.announce()
        progress.announce(artifactId="b" * 256)
        progress.announce()
        progress.announce(notebookId="a" * 256, artifactId="b" * 256, ready=True)
        progress.announce()
        self.assertEqual(len(self.events), 3)
        with self.assertRaises(Failure):
            progress.announce(sourceId="c" * 257)
        with self.assertRaises(Failure):
            progress.announce(artifactId="different")
        self.assertTrue(self.events[-1]["ready"])

    async def test_contribution_download_requires_verified_studio_receipt(self):
        host = "contribution.usercontent.google.com"
        url = f"https://{host}/download?example=1"
        for action in ("studioGet", "studioSlides", "studioList", "ask"):
            progress = worker.Progress(REQUEST, self.events.append)
            gate = Boundary(action, progress.announce, self.auth, BOOK)
            with self.assertRaises(Failure):
                gate.check(httpx.Request("GET", url))
            gate.studio_progress(notebookId=BOOK, artifactId="deck", ready=True)
            if action in ("studioList", "ask"):
                with self.assertRaises(Failure):
                    gate.check(httpx.Request("GET", url))
                continue
            gate.check(httpx.Request("GET", url))
            for bad in (f"http://{host}/download", f"https://{host}:8443/download",
                        f"https://user@{host}/download", f"https://{host}/other",
                        f"https://{host}/download/extra", f"https://sub.{host}/download",
                        f"https://{host}.example.invalid/download", "https://accounts.google.com/download",
                        "https://contributions.usercontent.google.com/download"):
                with self.assertRaises(Failure):
                    gate.check(httpx.Request("GET", bad))

    async def test_media_redirect_requires_exact_one_use_target(self):
        origin = "https://test.googleusercontent.com/audio"
        target = "https://lh3.google.com/media?example=1"
        gate = Boundary("studioGet", worker.Progress(REQUEST, self.events.append).announce, self.auth, BOOK)
        gate.studio_progress(notebookId=BOOK, artifactId="talk", ready=True, media_kind="audio")
        self.redirect = target
        with gate.install():
            async with httpx.AsyncClient() as client:
                with self.assertRaises(Failure):
                    gate.check(httpx.Request("GET", target))
                for method, url in (("GET", target + "2"), ("POST", target), ("GET", target)):
                    response = await client.get(origin)
                    extensions = response.next_request.extensions.copy()
                    request = httpx.Request(method, url, extensions=extensions)
                    if (method, url) == ("GET", target):
                        gate.check(request)
                    else:
                        with self.assertRaises(Failure):
                            gate.check(request)
                    with self.assertRaises(Failure):
                        gate.check(httpx.Request("GET", target, extensions=extensions))
                await client.get(origin)
                with self.assertRaises(Failure):
                    gate.check(httpx.Request("GET", target))

    async def test_media_redirect_rejects_untrusted_chains(self):
        origin = "https://test.googleusercontent.com/audio"
        target = "https://lh3.google.com/media"
        cases = [(origin, False, target), ("https://notebook.google.com/page", True, target)]
        cases.extend((origin, True, url) for url in (
            "http://lh3.google.com/media", "https://user@lh3.google.com/media",
            "https://lh3.google.com:443/media", "https://lh3.google.com:8443/media",
            "https://lh3.google.com/", "https://lh3.google.com/ServiceLogin",
            "https://lh3.google.com.example.invalid/media", "https://accounts.google.com/signin"))
        for start, ready, location in cases:
            gate = Boundary("studioGet", worker.Progress(REQUEST, self.events.append).announce, self.auth, BOOK)
            if ready:
                gate.studio_progress(notebookId=BOOK, artifactId="talk", ready=True, media_kind="audio")
            self.redirect = location
            self.calls.clear()
            with gate.install():
                async with httpx.AsyncClient(follow_redirects=True) as client:
                    with self.assertRaises(Failure):
                        await client.get(start)
            self.assertEqual(self.calls, ["download"])

        gate = Boundary("studioAudio", worker.Progress(REQUEST, self.events.append).announce, self.auth, BOOK)
        gate.studio_progress(notebookId=BOOK, artifactId="talk", ready=True, media_kind="audio")
        self.redirect = target
        self.calls.clear()
        with gate.install():
            async with httpx.AsyncClient() as client:
                first = await client.get(origin)
                self.redirect = "https://unknown.invalid/media"
                with self.assertRaises(Failure):
                    await client.send(first.next_request, follow_redirects=True)
        self.assertEqual(self.calls, ["download", "download"])

    async def test_audio_content_chain_is_bounded_and_cannot_be_forged(self):
        origin = "https://test.googleusercontent.com/audio"
        first = "https://lh3.google.com/media"
        second = "https://example.googleusercontent.com/stream"
        last = "https://drum.usercontent.google.com/media?example=1"

        async def rejected(chain, count, kind="audio", start=origin):
            calls = []

            async def wire(transport, request):
                calls.append(request.url.host)
                return httpx.Response(302, headers={"Location": chain[len(calls) - 1]},
                                      stream=httpx.ByteStream(b""))

            progress = worker.Progress(REQUEST, self.events.append)
            gate = Boundary("studioGet", progress.announce, self.auth, BOOK)
            gate.studio_progress(notebookId=BOOK, artifactId="talk", ready=True, media_kind=kind)
            with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire), gate.install():
                async with httpx.AsyncClient(follow_redirects=True) as client:
                    with self.assertRaises(Failure):
                        await client.get(start)
            self.assertEqual(len(calls), count)

        await rejected([], 0, start=last)
        await rejected([last], 1)
        await rejected([first, last], 2)
        await rejected([first], 1, kind="slides")
        await rejected([first, second, last, origin], 4)
        for host in ("other", "sub.drum", "-fake", "fake-", "fake..test", "fake_test", "a" * 64, "xn--test"):
            await rejected([first, second, f"https://{host}.usercontent.google.com/media"], 3)
        for host in ("-fake", "fake-", "fake..test", "fake_test", "a" * 64, "xn--test"):
            await rejected([first, f"https://{host}.googleusercontent.com/media"], 2)
        for bad in ("https://usercontent.google.com/media", "https://fakeusercontent.google.com/media",
                    "https://drum.usercontent.google.com.example.invalid/media",
                    "https://accounts.google.com/signin", last.replace("https:", "http:"),
                    last.replace(".com/", ".com:443/"), last.replace("drum", "user@drum")):
            await rejected([first, second, bad], 3)
        for path in ("", "v2/signin", "a/ServiceLogin", "oauth2/auth", "challenge", "verification",
                     "accounts", "login", "consent", "%61uthorize", "%252Flogin"):
            await rejected([first, second, "https://drum.usercontent.google.com/" + path], 3)

    async def test_audio_sdk_session_scope_and_terminal_denials(self):
        from test_notebook_studio import audio

        row = audio()
        urls = ["https://test.googleusercontent.com/audio", "https://lh3.google.com/media",
                "https://example.googleusercontent.com/stream", "https://drum.usercontent.google.com/media"]
        row[6][5][1][0] = urls[0]
        self.responses[RPC.LIST_ARTIFACTS] = [[row]]
        self.auth.cookie_jar.set("unrelated", "fixture", domain=".google.com", path="/private")
        original = httpx.AsyncHTTPTransport.handle_async_request

        async def wire(transport, request):
            if request.method != "GET":
                return await original(transport, request)
            index = len(seen)
            self.assertEqual(str(request.url), urls[index])
            self.assertNotIn("authorization", request.headers)
            if index in (0, 2):
                self.assertNotIn("cookie", request.headers)
            if index == 3:
                self.assertIn("SID=fake-sid", request.headers.get("cookie", ""))
                self.assertNotIn("unrelated", request.headers.get("cookie", ""))
                seen.append(str(request.url))
                return httpx.Response(status, stream=httpx.ByteStream(b""))
            seen.append(str(request.url))
            return httpx.Response(302, headers={"Location": urls[index + 1]}, stream=httpx.ByteStream(b""))

        with patch.object(httpx.AsyncHTTPTransport, "handle_async_request", wire):
            for status in (401, 403):
                seen = []
                stage = self.stage()
                self.credentials.reset_mock()
                result = await self.invoke("studioGet", artifactId="talk", stagingDir=str(stage))
                self.assertEqual(seen, urls)
                self.assertEqual(self.credentials.await_count, 1)
                self.assertEqual(result["error"]["remoteState"], "completed")
                self.assertEqual(result["error"]["code"], "LOGIN_REQUIRED" if status == 401 else "VERIFICATION_REQUIRED")
                self.assertEqual(result["error"]["artifactId"], "talk")
                self.assertFalse(list(stage.iterdir()))
                self.assertNotIn("fake-sid", repr(result))

    async def test_manual_media_headers_do_not_survive_redirects(self):
        progress = worker.Progress(REQUEST, self.events.append)
        gate = Boundary("studioGet", progress.announce, self.auth, BOOK)
        gate.studio_progress(notebookId=BOOK, artifactId="talk", ready=True, media_kind="audio")
        with gate.install():
            async with httpx.AsyncClient() as client:
                request = client.build_request("GET", "https://test.googleusercontent.com/audio")
                for self.redirect in ("https://lh3.google.com/media", "https://example.googleusercontent.com/stream",
                                      "https://drum.usercontent.google.com/media"):
                    request = (await client.send(request)).next_request
                for name in ("cookie", "authorization", "proxy-authorization", "x-goog-authuser", "referer"):
                    request.headers[name] = "fixture"
                gate.check(request)
                self.assertNotIn("fixture", request.headers.values())

    async def test_block_untrusted_download_and_size(self):
        for url in ("https://evil.invalid/x", "http://test.googleusercontent.com/x",
                    "https://test.googleusercontent.com.attacker.invalid/x", "https://user@storage.googleapis.com/x"):
            gate = Boundary("studioGet", self.events.append, self.auth, BOOK)
            with self.assertRaises(Failure):
                gate.check(httpx.Request("GET", url))
        gate = Boundary("studioGet", self.events.append, self.auth, BOOK)
        gate.remaining = 2
        with gate.install():
            async with httpx.AsyncClient() as client:
                with self.assertRaises(Failure):
                    await client.get("https://test.googleusercontent.com/artifact")
        self.assertEqual(self.calls, ["download"])

    async def test_account_and_batch_boundary(self):
        from notebooklm.rpc.types import BATCHEXECUTE_URL
        gate = Boundary("notebookList", self.events.append, self.auth)
        params = {"authuser": ADDRESS, "f.sid": "fake-session", "rpcids": RPC.LIST_NOTEBOOKS.value}
        call = [RPC.LIST_NOTEBOOKS.value, "[]", None, "generic"]

        def check(query, body, sid):
            gate.check(httpx.Request("POST", BATCHEXECUTE_URL, params=query, data={"f.req": json.dumps([body])},
                                     cookies={"__Secure-1PSID": sid}))

        check(params, [call], STATE["sid"])
        for query, body, sid in ((dict(params, authuser="wrong"), [call], STATE["sid"]),
                                 (params, [call, call], STATE["sid"]), (params, [call], "wrong")):
            with self.assertRaises(Failure):
                check(query, body, sid)

    async def test_stale_or_changed_account(self):
        self.credentials.side_effect = [Failure("BINDING_CHANGED", "test"), self.auth]
        self.assertFalse((await self.invoke("quota"))["ok"])
        self.assertEqual(self.credentials.await_count, 1)
        snap = snapshot()
        snap["cookies"][1]["expires"] = time.time() - 1
        with self.assertRaises(Failure):
            session.authenticated(snap, STATE)


if __name__ == "__main__":
    unittest.main()
