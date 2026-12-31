"""Reuse the enrolled Google profile without opening an interactive login."""

import asyncio
import os
import time
from pathlib import Path
from urllib.parse import urlsplit

import httpx
from notebooklm import NotebookLMClient
from notebooklm.auth import AuthTokens
from notebooklm.options import ClientConfig, RetryOptions, WebBackendConfig, WebRequestOptions

import dedicated_browser as browser
import login_pools
from notebook_transport import ORIGIN
from vault import Failure, default_home, digest


def environment():
    for name in list(os.environ):
        if name.lower() in ("http_proxy", "https_proxy", "all_proxy") or name.upper().startswith("NOTEBOOKLM_"):
            del os.environ[name]
    if not os.getenv("GAM_PROXY") and (Path(default_home()) / "legacy-proxy").is_file():
        os.environ["GAM_PROXY"] = "http://127.0.0.1:7897"


def missing():
    return Failure("LOGIN_REQUIRED", "请本人在专用浏览器确认 Google 登录并打开 Notebook 完成首次设置。")


def unverified():
    return Failure("GOOGLE_EMAIL_UNAVAILABLE", "未读到唯一的 Google 账号地址，身份待核。请检查页面加载和原账号后再做只读检查，无需重新登录。")


def mismatch():
    return Failure("BINDING_CHANGED", "专用浏览器和已登记账号不一致，请本人核对登录账号。")


ACCOUNT = login_pools.ACCOUNT_INFO.replace("https://gemini.google.com", ORIGIN)
PAGE = r"""(() => {
  const data = window.WIZ_global_data || {};
  const text = document.body?.innerText || "";
  return {url: location.href, account: ACCOUNT_EXPR, csrf: data.SNlM0e, session: data.FdrFJe,
    verify: /验证您|我不是机器人|verify you|unusual traffic/i.test(text) ||
      !!document.querySelector('iframe[src*=recaptcha][title*=challenge]'),
    consent: !!document.querySelector('[aria-modal=true],dialog[open],mat-dialog-container') ||
      /同意并|我同意|接受条款|I agree|购买点数|自动充值/i.test(text)};
})()""".replace("ACCOUNT_EXPR", ACCOUNT)


async def read_page(cdp, session, *, navigating=False):
    address = None
    for _ in range(60):
        page = (await cdp.call("Runtime.evaluate", {
            "expression": PAGE, "returnByValue": True}, session))["result"].get("value") or {}
        url = urlsplit(page.get("url", ""))
        if page.get("verify") or url.path.startswith(("/sorry", "/challenge")):
            raise Failure("VERIFICATION_REQUIRED", "请本人先在专用浏览器完成 Google 验证。")
        if navigating and url.hostname == "gemini.google.com":
            await asyncio.sleep(.25)
            continue
        if url.scheme != "https" or url.netloc != "notebook.google.com":
            raise missing()
        if page.get("consent"):
            raise Failure("CONSENT_REQUIRED", "请本人先在专用浏览器检查 Notebook 的提示或条款。")
        address = login_pools.account_email(page.get("account"))
        if address and isinstance(page.get("csrf"), str) and page["csrf"] and page.get("session"):
            cookies = await cdp.call("Network.getCookies", {"urls": [ORIGIN + "/"]}, session)
            return dict(address=address, csrf=page["csrf"], session=str(page["session"]),
                        cookies=cookies["cookies"], observed=time.time())
        await asyncio.sleep(.25)
    if not address:
        raise unverified()
    raise missing()


def authenticated(snapshot, state):
    address = login_pools.email(snapshot.get("address"))
    expected = state.get("googleEmailHash") or snapshot.get("verified")
    if not address or not expected:
        raise unverified()
    if expected != digest(address):
        raise mismatch()
    jar = httpx.Cookies()
    cookies = {}
    for row in snapshot["cookies"]:
        name, domain, path = row["name"], row["domain"], row["path"]
        if domain not in (".google.com", "notebook.google.com", ".notebook.google.com"):
            continue
        if row.get("partitionKey") or 0 < row.get("expires", -1) <= time.time():
            continue
        value = row["value"]
        if name.startswith("__Secure-") and not row.get("secure"):
            raise missing()
        if name == "__Secure-1PSID" and value != state["sid"]:
            raise mismatch()
        cookies[name, domain, path] = value
        jar.set(name, value, domain=domain, path=path)
    if not all(cookies.get((key, ".google.com", "/")) for key in ("SID", "__Secure-1PSID", "__Secure-1PSIDTS")):
        raise missing()
    return AuthTokens(cookies, snapshot["csrf"], snapshot["session"], cookie_jar=jar,
                      authuser=0, account_email=address)


async def legacy_page(cdp, session, sid):
    # Verify both default account pages within one locked browser lifetime.
    cookies, address = await login_pools.google_page(cdp, session)
    if cookies[0] != sid:
        raise mismatch()
    if not address:
        raise unverified()
    await cdp.call("Page.navigate", {"url": ORIGIN + "/"}, session)
    snapshot = await read_page(cdp, session, navigating=True)
    snapshot["verified"] = digest(address)
    return snapshot


def _bound_state(vault, expected_identity):
    state = vault.load()
    if expected_identity is not None and state.get("identity") != expected_identity:
        raise Failure("BINDING_CHANGED", "账号绑定已改变，请本人核对原账号。")
    return state


async def credentials(vault, no_browser, expected_identity=None):
    # Only the dedicated profile can populate this account-bound, sealed (seal.py)
    # snapshot. Quota always comes from the server, including in noBrowser mode.
    path = vault.path.with_suffix(".notebook.dpapi")
    if no_browser:
        with vault.reading():
            state = _bound_state(vault, expected_identity)
            try:
                snapshot = vault._read(path)
                if snapshot.get("identity") != state["identity"] or not 0 <= time.time() - snapshot["observed"] < 1200:
                    raise ValueError
            except Exception:
                raise Failure("SESSION_EXPIRED", "请允许一次后台浏览器检查以刷新 Notebook 会话。") from None
            return authenticated(snapshot, state)

    with vault.locked():
        state = _bound_state(vault, expected_identity)
        if state.get("googleEmailHash"):
            snapshot = await browser.collect(vault, ORIGIN + "/", read_page)
        else:
            async def read_legacy(cdp, session):
                return await legacy_page(cdp, session, state["sid"])
            snapshot = await browser.collect(vault, browser.GEMINI, read_legacy)
        snapshot["identity"] = state["identity"]
        auth = authenticated(snapshot, state)
        vault._write(path, snapshot)
        return auth


def client_for(auth):
    request = WebRequestOptions(base_url=ORIGIN, transport="httpx")
    config = ClientConfig(backend=WebBackendConfig(request=request),
                          retry=RetryOptions(rate_limit_max_retries=0, server_error_max_retries=0))
    return NotebookLMClient(auth, config=config)
