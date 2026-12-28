"""Process-local HTTP boundary for one Notebook worker and one action."""

import json
import os
import re
from contextlib import contextmanager
from urllib.parse import parse_qs
from unittest.mock import patch

import httpx
from notebooklm._web.params import artifacts as payload
from notebooklm.rpc.types import BATCHEXECUTE_URL, QUERY_URL, UPLOAD_URL, RPCMethod as RPC

from vault import Failure

ORIGIN = "https://notebook.google.com"
READS = {
    RPC.GET_ACCOUNT, RPC.GET_USER_SETTINGS, RPC.LIST_QUOTA_SUMMARY,
    RPC.LIST_NOTEBOOKS, RPC.GET_NOTEBOOK, RPC.GET_LAST_CONVERSATION_ID,
    RPC.GET_CONVERSATION_TURNS, RPC.LIST_ARTIFACTS,
}
# Upload registers a source, starts a session, then finalizes the bytes.
# Each stage has a separate, non-renewable permit, including on connection loss.
WRITES = {
    "notebookCreate": (RPC.CREATE_NOTEBOOK,),
    "sourceText": (RPC.ADD_SOURCE,),
    "sourceUrl": (RPC.ADD_SOURCE,),
    "sourceFile": (RPC.ADD_SOURCE_FILE, "start", "upload, finalize"),
    "ask": ("ask",),
    "studioSlides": (RPC.CREATE_ARTIFACT,),
    "studioAudio": (RPC.CREATE_ARTIFACT,),
    "researchStart": (RPC.START_FAST_RESEARCH,),
    "researchImport": (RPC.IMPORT_RESEARCH,),
    "studioQuiz": (RPC.CREATE_ARTIFACT,),
    "studioFlashcards": (RPC.CREATE_ARTIFACT,),
    "studioReviseSlide": (RPC.REVISE_SLIDE,),
    "studioReport": (RPC.CREATE_ARTIFACT,),
    "studioVideo": (RPC.CREATE_ARTIFACT,),
    "studioMindMap": (RPC.CREATE_ARTIFACT,),
    "studioInfographic": (RPC.CREATE_ARTIFACT,),
    "sourceDrive": (RPC.ADD_SOURCE,),
    "driveSync": (RPC.REFRESH_SOURCE,),
}


def blocked():
    return Failure("REQUEST_BLOCKED", "已拦截意外请求或重复提交，请在原账号只读核对结果。")


def rpc_method(request):
    try:
        rpc_id, = request.url.params.get_list("rpcids")
        body, = parse_qs(request.content.decode())["f.req"]
        batch, = json.loads(body)
        call, = batch
        if call[0] == rpc_id:
            return RPC(rpc_id), json.loads(call[1])
    except (KeyError, IndexError, TypeError, ValueError, httpx.RequestNotRead):
        pass
    raise blocked()


MAX_DOWNLOAD = 256 * 1024 * 1024


class LimitedStream(httpx.AsyncByteStream):
    def __init__(self, stream, boundary):
        self.stream = stream
        self.boundary = boundary

    async def __aiter__(self):
        async for chunk in self.stream:
            self.boundary.remaining -= len(chunk)
            if self.boundary.remaining < 0:
                raise blocked()
            yield chunk

    async def aclose(self):
        await self.stream.aclose()


def matches(action, expected, method, params):
    if action in ("researchStart", "researchImport"):
        import notebook_research
        return notebook_research.matches(action, expected, method, params) is True
    if action == "studioReviseSlide":
        allowed = payload.build_revise_slide_params(
            expected["parentArtifactId"], expected["page"] - 1, expected["instructions"])
        return method == RPC.REVISE_SLIDE and json.dumps(params) == json.dumps(allowed)
    book = expected.get("notebookId")
    sources = [[s] for s in expected.get("sourceIds", [])]
    if action in ("sourceDrive", "driveSync", "driveCheck"):
        import notebook_drive
        return notebook_drive.matches(action, expected, method, params) is True
    if method == RPC.CREATE_NOTEBOOK:
        return params[0] == expected["title"]
    if method == "ask":
        return (params[7] == book and params[0] == [[s] for s in sources]
                and params[1] == expected["question"] and params[4] == expected.get("conversationId"))
    if len(params) != 3 or params[1] != book:
        return False
    if method == RPC.CREATE_ARTIFACT:
        if not sources:
            return False
        if action in ("studioVideo", "studioMindMap", "studioInfographic"):
            import notebook_visual
            return notebook_visual.matches(action, expected, method, params) is True
        # Rebuild the entire immediate payload from authorized values. A
        # partial match could allow other variants or deferred generation.
        args = (book, expected["sourceIds"])
        options = dict(language=expected.get("language", "zh_Hans"), instructions=expected.get("instructions"))
        if action == "studioReport":
            from notebook_learning import report_options
            allowed = payload.build_report_artifact_params(
                *args, language=options["language"], **report_options(expected))
        elif action in ("studioQuiz", "studioFlashcards"):
            from notebook_learning import study_options
            options.update(study_options("quiz" if action == "studioQuiz" else "flashcards"))
            build = (payload.build_quiz_artifact_params if action == "studioQuiz"
                     else payload.build_flashcards_artifact_params)
            allowed = build(*args, **options, quantity=None, difficulty=None)
        elif action == "studioAudio":
            allowed = payload.build_audio_artifact_params(*args, **options, audio_format=None, audio_length=None)
        elif action == "studioSlides":
            allowed = payload.build_slide_deck_artifact_params(*args, **options, slide_format=None, slide_length=None)
        else:
            return False
        return json.dumps(params) == json.dumps(allowed)
    if method == RPC.ADD_SOURCE_FILE:
        return params[0] == [[expected["filename"]]]
    entry, = params[0]
    if action == "sourceText":
        return entry[1] == [expected["title"], expected["text"]]
    return [expected["url"]] in (entry[2], entry[7])


def content_host(host):
    labels = host.split(".")
    return (len(host) <= 253 and host.endswith(".googleusercontent.com")
            and all(re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                    and not label.startswith("xn--") for label in labels))


def media_path(path):
    # HTTPX has already decoded one layer. Reject ambiguous encodings and
    # interactive routes even under a locale or product prefix.
    return (path.strip("/") and not path.startswith("//")
            and not re.search(r"[%\\\x00-\x20\x7f]", path)
            and not re.search(r"(?:^|/)(?:accounts?|servicelogin|signin|login|challenge|verify|verification|"
                              r"consent|oauth2?|auth|authorize|authorization|captcha|recaptcha)(?:[./;_-]|$)",
                              path, re.I)
            and not any(part in (".", "..") for part in path.split("/")))


class Boundary:
    def __init__(self, action, announce, auth, book=None):
        self.action = action
        self.book = book
        self.announce = announce
        self.permits = list(WRITES.get(action, ()))
        self.submitted = False
        self.failure = None
        self.account = auth.account_email
        self.session_id = auth.session_id
        self.sid = auth.cookies["__Secure-1PSID", ".google.com", "/"]
        self.upload_url = None
        self.expected = None
        self.remaining = MAX_DOWNLOAD
        self.download_ready = False
        self.media_ready = False
        self.interactive_id = None
        self.media_redirect = None

    def studio_progress(self, *, media_kind=None, **event):
        # Studio reports readiness only after matching the artifact in the
        # owned notebook. Let Progress validate the IDs before enabling GET.
        self.announce(**event)
        if (event.get("ready") is True and event.get("artifactId")
                and self.book and event.get("notebookId") == self.book):
            self.download_ready = True
            self.media_ready = (media_kind in ("audio", "video", "infographic")
                                and self.action in ("studioGet", "studioAudio", "studioVideo", "studioInfographic"))
            if (media_kind in ("mindMap", "quiz", "flashcards")
                    and self.action in ("studioGet", "studioMindMap", "studioQuiz", "studioFlashcards")):
                self.interactive_id = event["artifactId"]

    def authorize(self, request):
        if self.expected is not None or request.get("notebookId") != self.book:
            raise blocked()
        self.expected = dict(request, sourceIds=list(request.get("sourceIds", ())))
        self.expected.pop("expectedIdentity", None)

    def check(self, request):
        redirect, self.media_redirect = self.media_redirect, None
        ticket = request.extensions.pop("notebook_media_redirect", None)
        if (redirect or ticket is not None) and request.method != "GET":
            raise blocked()
        url = request.url
        if url.scheme != "https" or url.port is not None or url.userinfo or url.fragment:
            raise blocked()
        host = url.host
        if request.method == "GET":
            if redirect or ticket is not None:
                if (not self.media_ready or not redirect or ticket is not redirect[0]
                        or str(url) != redirect[1] or not media_path(url.path)):
                    raise blocked()
                hop = redirect[2]
                if hop == 3:
                    # SDK 0.8.7's per-hop hook removes inherited Cookie headers
                    # and lets the live jar apply domain and path matching.
                    if "notebooklm.hop_cookie_jar" not in request.extensions:
                        request.headers.pop("cookie", None)
                    for name in ("authorization", "proxy-authorization", "x-goog-authuser", "referer"):
                        request.headers.pop(name, None)
                request.headers["Accept-Encoding"] = "identity"
                return hop
            if self.media_ready and host.endswith(".googleusercontent.com"):
                if not content_host(host) or not media_path(url.path):
                    raise blocked()
                request.headers["Accept-Encoding"] = "identity"
                return 0
            if ((self.action in ("studioGet", "studioAudio", "studioSlides")
                 or (self.download_ready and self.action == "studioReviseSlide")
                 or (self.media_ready and self.action in ("studioVideo", "studioInfographic")))
                    and url.path != "/" and "%" not in host and "\\" not in host and (
                host in ("notebook.google.com", "notebooklm.google.com", "drive.usercontent.google.com",
                         "storage.googleapis.com") or host.endswith((".googleusercontent.com", ".storage.googleapis.com"))
                or (self.download_ready and host == "contribution.usercontent.google.com"
                    and url.raw_path.split(b"?", 1)[0] == b"/download")
            )):
                request.headers["Accept-Encoding"] = "identity"
                return
            raise blocked()
        if request.method != "POST":
            raise blocked()

        sid = [part.strip() for part in request.headers.get("cookie", "").split(";")
               if part.strip().startswith("__Secure-1PSID=")]
        if sid != ["__Secure-1PSID=" + self.sid]:
            raise blocked()
        endpoint = str(url.copy_with(query=None))
        if endpoint in (BATCHEXECUTE_URL, QUERY_URL):
            if (url.params.get_list("authuser") != [self.account]
                    or url.params.get_list("f.sid") != [self.session_id]):
                raise blocked()
        if endpoint == BATCHEXECUTE_URL:
            method, params = rpc_method(request)
            if (method in (RPC.START_FAST_RESEARCH, RPC.START_DEEP_RESEARCH, RPC.IMPORT_RESEARCH,
                           RPC.POLL_RESEARCH, RPC.GET_SHARE_STATUS, RPC.REVISE_SLIDE, RPC.CREATE_ARTIFACT,
                           RPC.GET_INTERACTIVE_HTML, RPC.CHECK_SOURCE_FRESHNESS,
                           RPC.REFRESH_SOURCE) or (method == RPC.ADD_SOURCE and self.action == "sourceDrive")):
                if not self.book or url.params.get_list("source-path") != [f"/notebook/{self.book}"]:
                    raise blocked()
            if method == RPC.GET_SHARE_STATUS:
                if (self.action not in ("researchStart", "researchStatus", "researchImport")
                        or params != [self.book, [2]]):
                    raise blocked()
                return
            if method == RPC.POLL_RESEARCH:
                if self.action not in ("researchStatus", "researchImport") or params != [None, None, self.book]:
                    raise blocked()
                return
            if method == RPC.GET_INTERACTIVE_HTML:
                if not self.interactive_id or params != [self.interactive_id]:
                    raise blocked()
                return
            if method == RPC.CHECK_SOURCE_FRESHNESS:
                if (self.action not in ("driveCheck", "driveSync") or not self.expected
                        or not matches(self.action, self.expected, method, params)):
                    raise blocked()
                return
            if method in READS:
                index = {RPC.GET_NOTEBOOK: 0, RPC.LIST_ARTIFACTS: 1, RPC.GET_LAST_CONVERSATION_ID: 2}.get(method)
                if index is not None and (not self.book or params[index] != self.book):
                    raise blocked()
                if method == RPC.GET_CONVERSATION_TURNS and url.params.get("source-path") != f"/notebook/{self.book}":
                    raise blocked()
                return
        elif endpoint == QUERY_URL:
            method = "ask"
            body, = parse_qs(request.content.decode())["f.req"]
            params = json.loads(json.loads(body)[1])
        elif endpoint in (UPLOAD_URL, UPLOAD_URL.replace("notebook.", "notebooklm.")):
            if (request.headers.get("x-goog-authuser") != self.account
                    or url.params.get_list("authuser") not in ([], [self.account])):
                raise blocked()
            method = request.headers.get("x-goog-upload-command")
        else:
            raise blocked()
        if not self.expected or not self.permits or method != self.permits[0]:
            raise blocked()
        if method == "start":
            if json.loads(request.content)["PROJECT_ID"] != self.expected["notebookId"]:
                raise blocked()
        elif method == "upload, finalize":
            if url != self.upload_url:
                raise blocked()
        elif not matches(self.action, self.expected, method, params):
            raise blocked()
        self.permits.pop(0)
        if not self.submitted:
            self.announce()
            self.submitted = True
        elif method == "start":
            self.announce(sourceId=json.loads(request.content)["SOURCE_ID"])

    async def send(self, transport, request):
        if self.failure:
            raise self.failure
        try:
            try:
                hop = self.check(request)
            except (ValueError, IndexError, KeyError, TypeError, httpx.RequestNotRead):
                raise blocked() from None
            response = await transport.handle_async_request(request)
            status = response.status_code
            if (request.headers.get("x-goog-upload-command") == "start" and status == 200
                    and response.headers.get("x-goog-upload-url")):
                self.upload_url = httpx.URL(response.headers["x-goog-upload-url"])
            if request.method == "GET":
                if (response.headers.get("content-encoding", "identity") != "identity"
                        or int(response.headers.get("content-length", 0)) > self.remaining):
                    await response.aclose()
                    raise blocked()
                response.stream = LimitedStream(response.stream, self)
                # HTTPX carries extensions into its redirect request. Bind this
                # single hop to both the originating chain and exact Location.
                if self.media_ready and status in (301, 302, 303, 307, 308):
                    locations = response.headers.get_list("location")
                    target = (re.fullmatch(r"https://([a-z0-9.-]+)/[^#\\\s]+", locations[0])
                              if len(locations) == 1 else None)
                    host = target[1] if target else ""
                    if not ((hop == 0 and host == "lh3.google.com")
                            or (hop == 1 and content_host(host))
                            or (hop == 2 and host == "drum.usercontent.google.com")):
                        await response.aclose()
                        raise blocked()
                    ticket = object()
                    request.extensions["notebook_media_redirect"] = ticket
                    self.media_redirect = (ticket, locations[0], hop + 1)
            if request.method == "POST" and 300 <= status < 400:
                await response.aclose()
                raise blocked()
            if status in (401, 403, 429):
                await response.aclose()
                if status == 401 and not self.submitted and "www-authenticate" not in response.headers:
                    raise Failure("LOGIN_REQUIRED", "Notebook 登录已失效，请本人确认专用浏览器登录。")
                if status == 429:
                    raise Failure("RATE_LIMITED", "Notebook 限流，请稍后只读检查用量。")
                raise Failure("VERIFICATION_REQUIRED", "Google 拒绝访问，请本人检查专用浏览器的登录和验证。")
            return response
        except Failure as exc:
            self.failure = exc
            raise

    @contextmanager
    def install(self):
        # 0.8.7 creates its own HTTPX clients (including separate upload and
        # download clients). Bind every one to this boundary for this process.
        original = httpx.AsyncClient.__init__
        boundary = self
        proxy = os.getenv("GAM_PROXY", "").strip() or None

        class GuardedTransport(httpx.AsyncHTTPTransport):
            async def handle_async_request(self, request):
                return await boundary.send(super(), request)

        def guarded(client, *args, **kwargs):
            if any(kwargs.get(k) for k in ("mounts", "proxy", "transport")):
                raise blocked()
            kwargs["trust_env"] = False
            kwargs["transport"] = GuardedTransport(
                proxy=proxy, trust_env=False, retries=0, http2=False,
                limits=kwargs.get("limits", httpx.Limits()),
            )
            original(client, *args, **kwargs)

        with patch.object(httpx.AsyncClient, "__init__", guarded):
            yield
