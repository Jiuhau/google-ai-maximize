"""One process, one SDK session. All 2.1.1-specific isolation lives here."""

import asyncio
from contextlib import asynccontextmanager, suppress
from importlib import import_module
from importlib.metadata import version
from unittest.mock import patch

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


class BoundSession(AsyncSession):
    sent = False
    before_post = None
    rejected = None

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
