"""One process, one SDK session. All 2.1.1-specific isolation lives here."""

import asyncio
import json
import os
import time
from contextlib import AsyncExitStack, asynccontextmanager, contextmanager, nullcontext, suppress
from importlib import import_module
from importlib.metadata import version
from unittest.mock import patch
from urllib.parse import urlsplit

import timing
from vault import Failure, busy, login_required, session_set, split_key

if version("gemini-webapi") != "2.1.1":
    raise Failure("SDK_VERSION", "Install the locked direct environment.")

from curl_cffi import CurlOpt
from curl_cffi.requests import AsyncSession
from gemini_webapi import GeminiClient
from gemini_webapi.constants import GRPC, AccountStatus, Endpoint
from gemini_webapi.exceptions import AuthError, UsageLimitExceededError
from gemini_webapi.types import AvailableModel, RPCData
from gemini_webapi.utils import (
    extract_deep_research_document, extract_deep_research_plan,
    extract_json_from_response, get_nested_value,
)
from loguru import logger

# Plain conversation turns (chat, search, analysis): a web lookup can stay silent for
# minutes, far beyond the SDK's 90 s stall watchdog.
IDLE = 180  # seconds without reply data before giving up
TIMEOUT = 240

# The SDK reads until Google closes the connection. A finished turn needs no such wait.
TAIL = 3  # seconds a finished reply may still add something
# Free reads normally answer within a second or two, yet one check took 22 s and ended without
# an answer (2026-12-22). One that stalls is asked once more over a fresh connection. Never a write.
STALL = {GRPC.GET_USER_STATUS: 4, GRPC.GET_USAGE_INFO: 4, GRPC.READ_USER_PREFERENCES: 4,
         GRPC.LIST_CONVERSATION_TURNS: 12}
STALL_INIT = 8

logger.remove()
auth = import_module("gemini_webapi.utils.get_access_token")
sdk = import_module("gemini_webapi.client")
rotation = import_module("gemini_webapi.utils.rotate_1psidts")


ULTRA = 198  # capability flag of a Google AI Ultra account
sdk_tier = AvailableModel.compute_capacity


def tier(tier_flags, capability_flags):
    """(capacity, capacity_field) every request declares: the SDK's answer, except for Ultra.

    SDK 2.1.1 does not know Ultra and falls back to calling it free. The web client
    (20261218.13) declares 6 for an account with this capability.
    """
    known = sdk_tier(tier_flags, capability_flags)
    return (6, 12) if known == (1, 12) and ULTRA in capability_flags else known


def google_proxy():
    """Project proxy for Google requests only: GAM_PROXY, else HTTPS_PROXY, else direct."""
    for key in ("GAM_PROXY", "HTTPS_PROXY", "https_proxy"):
        value = os.getenv(key, "").strip()
        if value:
            if urlsplit(value).scheme not in ("http", "https", "socks5", "socks5h"):
                raise Failure("INVALID_PROXY", "代理地址无效，请检查 GAM_PROXY。")
            return value
    return None


async def hang_up(response):
    """Drop an open reply. curl_cffi's own aclose() would wait for Google to end it."""
    task, response.astream_task = getattr(response, "astream_task", None), None
    if task:
        task.cancel()
        with suppress(asyncio.CancelledError, Exception):
            await task


def model_of(line):
    """The model name of one reply frame, at [42] of its payload (seen 2026-12-25), or None."""
    if not line.startswith(b'[["wrb.fr"'):
        return None
    try:
        name = get_nested_value(json.loads(json.loads(line)[0][2]), [42])
    except (ValueError, TypeError, IndexError, KeyError):
        return None
    return name if isinstance(name, str) and 0 < len(name) <= 64 else None


class BoundSession(AsyncSession):
    sent = False
    before_post = None
    before_upload = None
    uploads = 0  # upload requests still allowed for the files of the current message
    rejected = None
    # Feature hooks (direct/media.py). Both are None outside the single call that sets them.
    rewrite = None  # edits the generation request body and headers in place
    permit = None  # allows extra (method, url) pairs: media downloads
    deadline = None  # when the open reply may be left, on the loop clock; None while it may not
    answered_by = None  # the model name the reply itself carries, see `listen`

    async def request(self, method, url, **kwargs):
        # Reject preflight/guest fallback before network I/O. No redirect may
        # replay the POST. The pinned SDK uses just these URLs here; the upload
        # endpoint opens once per file the current message carries.
        if not self.cookies.get("__Secure-1PSID", domain=".google.com"):
            raise AuthError()
        if method == "POST" and url == Endpoint.GENERATE:
            if self.sent or self.before_post is None:
                raise AuthError()
            try:
                self.before_post()
            except Failure as exc:
                self.rejected = exc
                raise
            self.sent = True
            if self.rewrite:
                self.rewrite(kwargs)
        elif method == "POST" and url == Endpoint.UPLOAD:
            return await self.upload(url, kwargs)
        elif ((method, url) not in (("GET", Endpoint.INIT), ("POST", Endpoint.BATCH_EXEC))
                and not (self.permit and self.permit(method, url))):
            raise AuthError()
        kwargs["allow_redirects"] = False
        if method == "POST" and url == Endpoint.GENERATE:
            timing.mark("sent")
            response = await super().request(method, url, **kwargs)
            timing.mark("opened")
            self.listen(response)
            if self.deadline:
                self.bound(response)
            return response
        patience = STALL_INIT if url == Endpoint.INIT else (
            STALL.get((kwargs.get("params") or {}).get("rpcids")) if url == Endpoint.BATCH_EXEC else None)
        if patience:
            limit = asyncio.timeout(patience)
            try:
                async with limit:
                    return await super().request(method, url, **kwargs)
            except TimeoutError:
                if not limit.expired():
                    raise
            # Leave the stalled connection for good: the generation must not land on it either.
            timing.mark("stalled")
            self.curl_options = {**(self.curl_options or {}), CurlOpt.FRESH_CONNECT: 1}
        return await super().request(method, url, **kwargs)

    def listen(self, response):
        """Note which model the reply says it comes from. SDK 2.1.1 drops that field."""
        source = response.aiter_content

        async def content(*args, **kwargs):
            tail = b""
            async for chunk in source(*args, **kwargs):
                *lines, tail = (tail + chunk).split(b"\n")
                # The last frame may have no newline after it, and the reply may be left early.
                for line in (*lines, *((tail,) if tail.endswith(b"]]") else ())):
                    self.answered_by = model_of(line) or self.answered_by
                yield chunk

        response.aiter_content = content

    def bound(self, response):
        """End the reply stream at `deadline`, not whenever Google closes the connection.

        The same goes for our own time limits: leaving the stream must never wait for Google.
        """
        response.aclose = lambda: hang_up(response)
        source, deadline = response.aiter_content, self.deadline

        async def content():
            chunks = source()
            while True:
                limit = asyncio.timeout_at(deadline())
                try:
                    async with limit:
                        chunk = await anext(chunks)
                except StopAsyncIteration:
                    return
                except TimeoutError:
                    if not limit.expired():
                        raise
                    timing.mark("left")
                    return
                timing.mark("firstData")
                timing.mark("lastData", last=True)
                yield chunk

        response.aiter_content = content

    async def upload(self, url, kwargs):
        gate = self.before_upload
        if gate is None or self.sent or self.uploads < 1:
            raise AuthError()
        self.uploads -= 1
        try:
            gate.check()
            kwargs["allow_redirects"] = False
            response = await super().request("POST", url, **kwargs)
            if response.status_code != 200 or not response.text.strip():
                raise Failure("UPLOAD_FAILED", "File upload was not accepted.")
            await gate.refresh()
        except Failure as exc:
            self.rejected = exc
            raise
        return response


class DirectClient(GeminiClient):
    """Limit initialization to status/model discovery. Never preload private chats."""

    initialized_once = False
    generating = False
    research_cid = None  # own conversation whose confirmation is being sent
    observed_cid = None  # conversation the interrupted stream already named
    frames = None  # (rcid, native candidate) pairs, kept only when a feature asks
    parsed_at = 0  # loop time of the latest candidate
    candidates = None  # raw reply candidates of this request, for fields 2.1.1 drops

    async def init(self, **kwargs):
        if self.initialized_once:  # SDK decorators can reinitialize a closed session
            raise AuthError()
        self.initialized_once = True
        await super().init(**kwargs)

    async def _init_rpc(self):
        # The SDK constructor defaults to AVAILABLE, even on an empty RPC.
        self.account_status = AccountStatus.UNAUTHENTICATED
        if self.access_token and self._cookie_source == "Base Cookies":
            await self._fetch_user_status()

    async def read_chat(self, cid, limit=10):
        # SDK recovery may adopt an unrelated latest answer from history. A research
        # confirmation is the exception: it normally ends without a final marker, and
        # the SDK only accepts a turn newer than the plan in this same conversation.
        if self.generating and cid != self.research_cid:
            self.observed_cid = cid
            raise Failure("UNCERTAIN", "Unconfirmed stream.", "unknown")
        return await super().read_chat(cid, limit=limit)

    def _parse_candidate(self, candidate_data, cid, rid, rcid):
        if self.candidates is None:
            self.candidates = {}
        self.candidates[rcid] = candidate_data
        self.parsed_at = asyncio.get_running_loop().time()
        if self.frames is not None:
            self.frames.append((rcid, candidate_data))
        return super()._parse_candidate(candidate_data, cid, rid, rcid)

    def confirm(self, sid):
        if (self.account_status == AccountStatus.UNAUTHENTICATED or not self.access_token
                or self.client is None or self._cookie_source != "Base Cookies"
                or self.cookies.get("__Secure-1PSID", domain=".google.com") != sid):
            raise login_required()
        if self.account_status != AccountStatus.AVAILABLE:
            raise Failure("ACCOUNT_UNAVAILABLE", "Gemini access is unavailable.")
        if not self.list_models():
            raise Failure("STATUS_UNAVAILABLE", "No authenticated model registry.")

    async def _fetch_usage_info(self):
        # Each worker needs only one pre-send snapshot. The SDK normally
        # refreshes a second time after generation, even on the last turn.
        if not self.generating and not self.usage_info:
            await super()._fetch_usage_info()


def reply_deadline(client, chat, opened=None):
    """When the reply being received may be left, as a callable for BoundSession.deadline.

    A turn is over once Google has saved it (it hands out the conversation context) and marked
    every candidate of it finished. A reply still open while Google renders is received to its end:
    leaving it early can leave the conversation with no reply at all (music, 2026-12-23).

    `opened(cid)` is called once Google has taken the message: it named the new conversation or,
    in an existing one, began to answer.
    """
    before, context = set(client.candidates or ()), chat.metadata[9]
    existing = chat.cid

    def deadline():
        if chat.cid:
            timing.mark("conversation")
        fresh = [value for key, value in (client.candidates or {}).items() if key not in before]
        if fresh:
            timing.mark("answer")
        if opened and chat.cid and (fresh or not existing):
            opened(chat.cid)
        if (fresh and chat.metadata[9] and chat.metadata[9] != context
                and all(get_nested_value(value, [8, 0]) == 2 for value in fresh)):
            timing.mark("finished")
            return client.parsed_at + TAIL
        return None

    return deadline


@asynccontextmanager
async def authenticated(state):
    # init/close otherwise scan and persist plaintext cookies. Scope all hooks
    # to this process's single request, including failures during initialization.
    with (
        patch.object(auth, "AsyncSession", BoundSession),
        patch.object(auth, "load_browser_cookies", lambda **kw: {}),
        patch.object(auth, "_get_cookies_cache_path", lambda *a, **kw: None),
        patch.object(rotation, "_get_cookies_cache_path", lambda *a, **kw: None),
        patch.object(sdk, "save_cookies", lambda *a, **kw: None),
        patch.object(AvailableModel, "compute_capacity", staticmethod(tier)),
    ):
        client = DirectClient(secure_1psid=state["sid"], secure_1psidts=state["timestamp"],
                              proxy=google_proxy())
        for key, value in session_set(state).items():  # full device-bound session set
            name, domain = split_key(key)
            client._cookies.set(name, value, domain=domain, secure=True)
        try:
            try:
                async with asyncio.timeout(35):
                    await client.init(auto_refresh=False, timeout=90, verbose=False)
            except AuthError:
                raise login_required() from None
            client.confirm(state["sid"])
            timing.mark("signedIn")
            yield client
        finally:
            with suppress(Exception):
                await client.close()


def dedicated_login(vault, state):
    """Whether this account can re-read its session from its own browser profile.

    Vaults written without the flag still have the registration that only interactive
    enrollment creates in the profile, so either one is enough.
    """
    return bool(state.get("dedicatedBrowser")) or (vault.profile / "browser.json").is_file()


@asynccontextmanager
async def authenticated_account(vault, state):
    """Renew only before yielding a client, never after a request was submitted."""
    if state.get("loginRequired"):
        raise login_required()
    dedicated = dedicated_login(vault, state)
    async with AsyncExitStack() as stack:
        async def checked(candidate):
            try:
                return await stack.enter_async_context(authenticated(candidate))
            except Failure as error:
                if error.error["code"] != "LOGIN_REQUIRED":
                    raise
                return None

        expires = state.get("timestampExpires")
        expired = type(expires) in (int, float) and 0 < expires <= time.time()
        # Legacy vaults hold only sid/timestamp, which Google rejects for device-bound
        # sessions. Re-read the whole set from the dedicated profile instead.
        legacy = dedicated and not state.get("cookies")
        client = None if expired or legacy else await checked(state)
        candidate = state
        if client is None:
            if not dedicated:
                raise login_required()
            if vault.shared:  # renewing the session needs the account and its browser profile
                raise busy()
            from dedicated_browser import collect
            try:
                candidate = vault.credentials(*await collect(vault))
                client = await checked(candidate)
                if client is None:
                    raise login_required()
            except Failure as error:
                if error.error["code"] not in ("LOGIN_REQUIRED", "BINDING_CHANGED"):
                    raise
                state["loginRequired"] = True
                vault.save(state)
                raise login_required() from None
        # Responses may carry newer values for cookies we already hold. Rotation by
        # the SDK alone is not relied on (device binding); this only keeps what Google sent.
        if dedicated and candidate.get("cookies") and not vault.shared:
            current = {}
            for key in candidate["cookies"]:
                name, domain = split_key(key)
                with suppress(Exception):
                    current[key] = client.cookies.get(name, domain=domain)
            current = {name: value for name, value in current.items() if value}
            if current and current != candidate["cookies"] and "__Secure-1PSID" in current:
                timestamp = current.get("__Secure-1PSIDTS", candidate["timestamp"])
                expiry = candidate.get("timestampExpires")
                if timestamp != candidate["timestamp"]:
                    expiry = next((cookie.expires for cookie in client.cookies.jar
                                   if cookie.name == "__Secure-1PSIDTS" and cookie.domain == ".google.com"), None)
                candidate = vault.credentials(candidate["sid"], timestamp, expiry, current)
        if candidate != state:
            vault.save(candidate)
            state.clear()
            state.update(candidate)
        yield client


@contextmanager
def named_upload(name):
    """2.1.1 names in-memory files input_N.txt, which would mislabel a PNG or PDF."""
    upload = sdk.upload_file

    async def named(file, **kwargs):
        return await upload(file, filename=name, **kwargs)

    with patch.object(sdk, "upload_file", named), patch.object(sdk, "parse_file_name", lambda file: name):
        yield


async def send_once(client, chat, prompt, before_post, *, deep_research=False, files=None,
                    upload_name=None, timeout=100, idle=None, definite_refusal=False):
    """Send one message. `files` open the upload endpoint once each; `idle` widens the
    SDK's stall watchdog; `upload_name` names a single in-memory file.
    """
    session = client.client
    if idle:
        # A web search can stay silent far longer than the SDK's 90 s stall watchdog,
        # which would cut the reply off and leave its outcome unknown.
        client.timeout = client.watchdog_timeout = session.timeout = idle
    session.before_post = before_post
    session.before_upload = before_post if files else None
    session.uploads = len(files or ())
    session.deadline = reply_deadline(client, chat, getattr(before_post, "opened", None))
    client.generating = True
    if deep_research:
        client.research_cid = chat.cid or None
    # 2.1.1 forwards this kwarg through send_message into @running(retry=5).
    # BoundSession independently caps the number of generation requests.
    try:
        with named_upload(upload_name) if upload_name else nullcontext():
            async with asyncio.timeout(timeout):
                return await chat.send_message(prompt, files=files or None,
                                               deep_research=deep_research, current_retry=0)
    except UsageLimitExceededError:
        # An explicit refusal from Google: nothing is running remotely. Plain chat keeps
        # its older, more cautious handling.
        if deep_research or definite_refusal:
            raise Failure("QUOTA_EXHAUSTED", "Gemini declined: usage limit reached.") from None
        raise
    except Exception:
        # The SDK wraps exceptions from the transport in APIError.
        if session.rejected:
            raise session.rejected from None
        if files and not before_post.started:
            raise Failure("UPLOAD_FAILED", "File upload failed. Nothing was submitted.") from None
        raise
    finally:
        session.before_post = session.before_upload = session.deadline = None
        session.uploads = 0


class NotStored(ValueError):
    """Google answered but has no such turn yet: it stores a turn only once it is over."""


async def read_rows(client, cid, limit=10):
    """Native turns of one known conversation, newest first. A single call, no SDK retry.

    Yields (rid, rcid, candidate) for each turn's first candidate.
    """
    rpc = GRPC.LIST_CONVERSATION_TURNS
    async with asyncio.timeout(60):
        reply = await GeminiClient._batch_execute.__wrapped__(
            client, [RPCData(rpcid=rpc, payload=json.dumps([cid, limit, None, 1, [1], [4], None, 1]))],
            close_on_error=False, allow_redirects=False,
        )
    rows = [row for row in extract_json_from_response(reply.text)
            if isinstance(row, list) and len(row) > 2 and row[1] == rpc]
    if len(rows) != 1:
        raise ValueError("Missing conversation response")
    if not rows[0][2]:
        raise NotStored("Conversation not stored yet")
    turns = []
    for native in json.loads(rows[0][2])[0] or []:
        if get_nested_value(native, [0, 0]) != cid:
            raise ValueError("Unexpected conversation")
        rid = get_nested_value(native, [0, 1])
        for candidate in (get_nested_value(native, [3, 0]) or [])[:1]:
            rcid = get_nested_value(candidate, [0])
            if rid and rcid:
                turns.append((rid, rcid, candidate))
    return turns


async def read_turns(client, cid, limit=10):
    """Read one known conversation, newest turn first.

    ChatMixin.read_chat drops research plans and hides unfinished turns, so parse the
    same RPC with the SDK's own extractors instead.
    """
    turns = []
    for rid, rcid, candidate in await read_rows(client, cid, limit):
        text = client._parse_candidate(candidate, cid, rid, rcid)[0]
        turns.append(dict(rid=rid, rcid=rcid, text=text,
                          finished=get_nested_value(candidate, [8, 0]) == 2,
                          plan=extract_deep_research_plan(candidate, fallback_text=text),
                          document=extract_deep_research_document(candidate)))
    return turns
