"""One process, one SDK session. All 2.1.1-specific isolation lives here."""

import asyncio
import time
from contextlib import AsyncExitStack, asynccontextmanager, suppress
from importlib import import_module
from importlib.metadata import version
from unittest.mock import patch
from types import SimpleNamespace

from vault import Failure, login_required

if version("gemini-webapi") != "2.1.1":
    raise Failure("SDK_VERSION", "Install the locked direct environment.")

from curl_cffi.requests import AsyncSession
from gemini_webapi import GeminiClient
from gemini_webapi.constants import AccountStatus, Endpoint
from gemini_webapi.exceptions import AuthError
from loguru import logger

logger.remove()
auth = import_module("gemini_webapi.utils.get_access_token")
sdk = import_module("gemini_webapi.client")
rotation = import_module("gemini_webapi.utils.rotate_1psidts")


class BoundSession(AsyncSession):
    sent = False
    before_post = None
    rejected = None
    allow_rotation = False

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
        elif self.allow_rotation and (method, url) == ("POST", Endpoint.ROTATE_COOKIES):
            pass
        elif (method, url) not in (("GET", Endpoint.INIT), ("POST", Endpoint.BATCH_EXEC)):
            raise AuthError()
        kwargs["allow_redirects"] = False
        return await super().request(method, url, **kwargs)


class DirectClient(GeminiClient):
    """Limit initialization to status/model discovery. Never preload private chats."""

    initialized_once = False
    generating = False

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
        # SDK recovery may adopt an unrelated latest answer from history.
        if self.generating:
            raise Failure("UNCERTAIN", "Unconfirmed stream.", "unknown")
        return await super().read_chat(cid, limit=limit)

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
        client = DirectClient(secure_1psid=state["sid"], secure_1psidts=state["timestamp"])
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


async def refresh_timestamp(state):
    """One SDK rotation, with no shared browser lookup or plaintext cache."""
    async with BoundSession(timeout=10) as session:
        session.allow_rotation = True
        session.cookies.set("__Secure-1PSID", state["sid"], domain=".google.com", secure=True)
        if state["timestamp"]:
            session.cookies.set("__Secure-1PSIDTS", state["timestamp"], domain=".google.com", secure=True)
        with (
            patch.object(rotation, "_get_cookies_cache_path", lambda *a, **kw: SimpleNamespace(is_file=lambda: False)),
            patch.object(rotation, "save_cookies", lambda *a, **kw: None),
        ):
            try:
                async with asyncio.timeout(12):
                    timestamp = await rotation.rotate_1psidts(session)
            except Exception:
                return None
            if session.cookies.get("__Secure-1PSID", domain=".google.com") != state["sid"]:
                return None
            if timestamp:
                expiry = next((cookie.expires for cookie in session.cookies.jar
                               if cookie.name == "__Secure-1PSIDTS" and cookie.domain == ".google.com"), None)
                return timestamp, expiry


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
        client = None if expired else await checked(state)
        candidate = state
        if client is None:
            if not state.get("dedicatedBrowser"):
                raise login_required()
            refreshed = await refresh_timestamp(state)
            if refreshed:
                candidate = vault.credentials(state["sid"], *refreshed)
                client = await checked(candidate)

        if client is None:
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
        # Normal SDK responses can also supply a newly rotated timestamp.
        timestamp = client.cookies.get("__Secure-1PSIDTS", domain=".google.com")
        if state.get("dedicatedBrowser") and timestamp and timestamp != candidate["timestamp"]:
            expiry = next((cookie.expires for cookie in client.cookies.jar
                           if cookie.name == "__Secure-1PSIDTS" and cookie.domain == ".google.com"), None)
            candidate = vault.credentials(candidate["sid"], timestamp, expiry)
        if candidate != state:
            vault.save(candidate)
            state.clear()
            state.update(candidate)
        yield client


async def send_once(client, chat, prompt, before_post):
    session = client.client
    session.before_post = before_post
    client.generating = True
    # 2.1.1 forwards this kwarg through send_message into @running(retry=5).
    # BoundSession independently caps the number of generation requests.
    try:
        async with asyncio.timeout(100):
            return await chat.send_message(prompt, current_retry=0)
    except Exception:
        # The SDK wraps exceptions from the transport in APIError.
        if session.rejected:
            raise session.rejected from None
        raise
    finally:
        session.before_post = None
