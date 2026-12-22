"""One process, one SDK session. All 2.1.1-specific isolation lives here."""

import asyncio
import json
import os
import time
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from importlib import import_module
from importlib.metadata import version
from unittest.mock import patch
from urllib.parse import urlsplit

from vault import Failure, login_required, session_set, split_key

if version("gemini-webapi") != "2.1.1":
    raise Failure("SDK_VERSION", "Install the locked direct environment.")

from curl_cffi.requests import AsyncSession
from gemini_webapi import GeminiClient
from gemini_webapi.constants import GRPC, AccountStatus, Endpoint
from gemini_webapi.exceptions import AuthError, UsageLimitExceededError
from gemini_webapi.types import RPCData
from gemini_webapi.utils import (
    extract_deep_research_document, extract_deep_research_plan,
    extract_json_from_response, get_nested_value,
)
from loguru import logger

logger.remove()
auth = import_module("gemini_webapi.utils.get_access_token")
sdk = import_module("gemini_webapi.client")
rotation = import_module("gemini_webapi.utils.rotate_1psidts")


def google_proxy():
    """Project proxy for Google requests only: GAM_PROXY, else HTTPS_PROXY, else direct."""
    for key in ("GAM_PROXY", "HTTPS_PROXY", "https_proxy"):
        value = os.getenv(key, "").strip()
        if value:
            if urlsplit(value).scheme not in ("http", "https", "socks5", "socks5h"):
                raise Failure("INVALID_PROXY", "代理地址无效，请检查 GAM_PROXY。")
            return value
    return None


class BoundSession(AsyncSession):
    sent = False
    before_post = None
    rejected = None
    # Feature hooks (direct/media.py). Both are None outside the single call that sets them.
    rewrite = None  # edits the generation request body and headers in place
    permit = None  # allows one extra (method, url), such as an upload or a media download

    async def request(self, method, url, **kwargs):
        # Reject preflight/guest fallback before network I/O. No redirect may
        # replay the POST. The pinned SDK uses just these three URLs here.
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
        elif ((method, url) not in (("GET", Endpoint.INIT), ("POST", Endpoint.BATCH_EXEC))
                and not (self.permit and self.permit(method, url))):
            raise AuthError()
        kwargs["allow_redirects"] = False
        return await super().request(method, url, **kwargs)


class DirectClient(GeminiClient):
    """Limit initialization to status/model discovery. Never preload private chats."""

    initialized_once = False
    generating = False
    research_cid = None  # own conversation whose confirmation is being sent
    observed_cid = None  # conversation the interrupted stream already named
    frames = None  # (rcid, native candidate) pairs, kept only when a feature asks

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
            yield client
        finally:
            with suppress(Exception):
                await client.close()


@asynccontextmanager
async def authenticated_account(vault, state):
    """Renew only before yielding a client, never after a request was submitted."""
    if state.get("loginRequired"):
        raise login_required()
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
        legacy = bool(state.get("dedicatedBrowser")) and not state.get("cookies")
        client = None if expired or legacy else await checked(state)
        candidate = state
        if client is None:
            if not state.get("dedicatedBrowser"):
                raise login_required()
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
        if state.get("dedicatedBrowser") and candidate.get("cookies"):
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


async def send_once(client, chat, prompt, before_post, *, deep_research=False, files=None,
                    timeout=100, definite_refusal=False):
    session = client.client
    session.before_post = before_post
    client.generating = True
    if deep_research:
        client.research_cid = chat.cid or None
    # 2.1.1 forwards this kwarg through send_message into @running(retry=5).
    # BoundSession independently caps the number of generation requests.
    try:
        async with asyncio.timeout(timeout):
            return await chat.send_message(prompt, files=files or None, deep_research=deep_research,
                                           current_retry=0)
    except UsageLimitExceededError:
        # An explicit refusal from Google. Chat keeps it uncertain; research and features do not.
        if deep_research or definite_refusal:
            raise Failure("QUOTA_EXHAUSTED", "Gemini declined: usage limit reached.") from None
        raise
    except Exception:
        # The SDK wraps exceptions from the transport in APIError.
        if session.rejected:
            raise session.rejected from None
        raise
    finally:
        session.before_post = None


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
            if isinstance(row, list) and len(row) > 2 and row[1] == rpc and row[2]]
    if len(rows) != 1:
        raise ValueError("Missing conversation response")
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
