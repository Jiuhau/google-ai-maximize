"""The Flow Music sign-in, kept apart from the Gemini vault.

Flow Music (www.flowmusic.app) is not a Google Boq application: it has its own account, issued by
Supabase after the owner signed in with Google once. The browser keeps that session in two split
cookies (`sb-sb-auth-token.0` and `.1`); the access token lasts an hour and comes with a refresh
token and the site's public `apikey`.

So the session is read once, headlessly, from the account's own dedicated browser, and saved under
the data directory: DPAPI, current user only, its own entropy, one file per account. From then on
it renews itself over HTTP and the browser is not needed. Nothing here reaches a message, a log or
the command line. The service's own data directory is only read for the dedicated browser.

A renewal rotates the refresh token, which leaves the copy in the browser's cookies behind. Should
that copy ever be refused, the owner signs in again in the dedicated browser; the other way round,
a session read from the browser replaces ours. See docs/flowmusic.md.
"""

import asyncio
import base64
import json
import os
import re
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

import dedicated_browser as browser
from vault import Failure, busy, digest, shared_file, default_home

PAGE = "https://www.flowmusic.app/"
# What the site's own pages call: the Supabase gateway on its domain.
AUTH = "https://sb.flowmusic.app/auth/v1"
# Renew this long before the hour is up, so a generation never starts on a token about to die.
MARGIN = 10 * 60
VERSION = 1


def login_required(why="Flow Music 的登录已失效"):
    return Failure("LOGIN_REQUIRED",
                   f"{why}，请本人在该账号的专用浏览器里打开 https://www.flowmusic.app/ 用 Google 重新登录。")


def store_path(account):
    root = Path(default_home())
    if not root.is_absolute():
        raise Failure("INVALID_HOME", "Use an absolute application data root.")
    return root.resolve() / "flowmusic" / (digest(account) + ".dpapi")


def _entropy(path):
    return ("gam-flowmusic-v1:" + os.path.normcase(str(path))).encode()


def _claim(token):
    """The body of a JWT, without checking its signature: used for expiry and account matching."""
    try:
        part = token.split(".")[1]
        part += "=" * (-len(part) % 4)
        claims = json.loads(base64.urlsafe_b64decode(part))
        return claims if isinstance(claims, dict) else {}
    except Exception:
        return {}


def session_email(session):
    address = _claim(session["access_token"]).get("email")
    if isinstance(address, str) and re.fullmatch(r"[\w.+-]{1,128}@[\w.-]{1,128}", address):
        return address.lower()


def check_account(session, expected):
    """Never adopt a browser sign-in without a matching Google binding."""
    address = session_email(session)
    if not expected or not address or digest(address) != expected:
        raise Failure("BINDING_CHANGED", "无法确认 Flow Music 与已登记的 Google 账号一致。")


def session_of(cookies):
    """The Supabase session the page keeps, from the split cookies Chrome holds for the site."""
    parts = {}
    for cookie in cookies:
        name = cookie.get("name", "")
        value = cookie.get("value")
        if (not isinstance(value, str) or not value
                or not re.fullmatch(r"sb-[A-Za-z0-9_-]{1,40}-auth-token\.\d{1,2}", name)):
            continue
        parts[int(name.rsplit(".", 1)[1])] = value
    if not parts:
        return None
    raw = "".join(parts[index] for index in sorted(parts))
    if raw.startswith("base64-"):
        padded = raw[len("base64-"):]
        padded += "=" * (-len(padded) % 4)
        try:
            raw = base64.urlsafe_b64decode(padded).decode("utf-8")
        except Exception:
            return None
    try:
        saved = json.loads(raw)
    except Exception:
        return None
    return kept(saved)


def kept(saved, apikey=None):
    """Only the few fields that are used, and only when they look like what they should be."""
    if not isinstance(saved, dict):
        return None
    access, refresh = saved.get("access_token"), saved.get("refresh_token")
    for value in (access, refresh):
        if not isinstance(value, str) or not value or len(value) > 8192 or any(
                not 33 <= ord(letter) <= 126 for letter in value):
            return None
    expires = saved.get("expires_at")
    if type(expires) not in (int, float):
        expires = _claim(access).get("exp")
    if type(expires) not in (int, float):
        return None
    if apikey is not None and (not isinstance(apikey, str) or not apikey
                               or len(apikey) > 4096
                               or any(not 33 <= ord(letter) <= 126 for letter in apikey)):
        return None
    return {"access_token": access, "refresh_token": refresh, "expires_at": int(expires),
            **({"apikey": apikey} if apikey else {})}


def fresh(session, now=None, margin=MARGIN):
    now = time.time() if now is None else now
    return bool(session) and session["expires_at"] - now > margin


def save(account, sid, session):
    import win32crypt

    path = store_path(account)
    path.parent.mkdir(parents=True, exist_ok=True)
    clear = json.dumps({"version": VERSION, "identity": digest(sid), "savedAt": time.time(),
                        "session": session})
    blob = win32crypt.CryptProtectData(clear.encode(), "GAM Flow Music", _entropy(path), None, None, 1)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete_on_close=False, suffix=".tmp") as tmp:
        tmp.write(blob)
        tmp.flush()
        os.fsync(tmp.fileno())
        tmp.close()
        shared_file(lambda: os.replace(tmp.name, path))
    return session


def load(account, sid):
    """The saved session for this account's current Google sign-in, or None."""
    import win32crypt

    path = store_path(account)
    try:
        _, clear = win32crypt.CryptUnprotectData(shared_file(path.read_bytes), _entropy(path), None, None, 1)
        saved = json.loads(clear)
        if saved["version"] != VERSION or saved["identity"] != digest(sid):
            return None
        return kept(saved["session"], saved["session"].get("apikey"))
    except Exception:
        return None


def forget(account):
    try:
        store_path(account).unlink(missing_ok=True)
    except OSError:
        pass


async def _read(cdp, session):
    """Cookies plus the public apikey the site's own scripts send, seen once on the wire."""
    await cdp.call("Network.enable", {}, session)
    await cdp.call("Page.navigate", {"url": PAGE}, session)
    key = None
    for _ in range(40):
        await asyncio.sleep(.4)
        for event in cdp.drain("Network.requestWillBeSent"):
            request = event["params"]["request"]
            if not request["url"].startswith(AUTH + "/"):
                continue
            for name, value in (request.get("headers") or {}).items():
                if name.lower() == "apikey":
                    key = value
        cookies = (await cdp.call("Network.getCookies", {"urls": [PAGE]}, session))["cookies"]
        found = session_of(cookies)
        if found and key:
            return found, key
    return (session_of((await cdp.call("Network.getCookies", {"urls": [PAGE]}, session))["cookies"]), key)


def from_browser(vault):
    """Read the session again from the dedicated browser. Takes the account for those seconds, and
    reports ACCOUNT_BUSY rather than waiting when something else holds it."""
    with vault.locked():
        state = vault.load()
        sid = state["sid"]
        if not state.get("googleEmailHash"):
            raise login_required("请先通过本机登录命令核实 Google 账号")
        found, key = asyncio.run(browser.collect(vault, PAGE, _read, extra=("--mute-audio",)),
                                 loop_factory=asyncio.SelectorEventLoop)
        if not found:
            raise login_required("专用浏览器里没有 Flow Music 的登录")
        session = kept(found, key)
        if not session:
            raise login_required("专用浏览器里的 Flow Music 登录读不出来")
        check_account(session, state["googleEmailHash"])
        return save(vault.account, sid, session)


@contextmanager
def renewing(vault):
    """Serialize token rotation with interactive sign-in, independently of generations."""
    import msvcrt
    with vault.path.with_suffix(".music.lockfile").open("a+b") as lock:
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            raise busy() from None
        yield


def renew(http, account, sid, session, *, expected=None):
    """Trade the refresh token for a new hour.

    Returns None only when Supabase itself refused the refresh token, which is the one case
    where falling back to the browser is right. A timeout or a 5xx says nothing about the token,
    and must not send the caller off to overwrite a good session with the browser's older copy:
    those raise instead, and the request is simply tried again later.
    """
    key = session.get("apikey")
    if not key:
        return None
    try:
        reply = http.post(AUTH + "/token?grant_type=refresh_token",
                          headers={"content-type": "application/json", "apikey": key,
                                   "Authorization": "Bearer " + key,
                                   "Origin": "https://www.flowmusic.app"},
                          data=json.dumps({"refresh_token": session["refresh_token"]}).encode(),
                          timeout=30)
    except Exception:
        raise Failure("READ_FAILED", "连不上 Flow Music 的登录服务，没能续期，可以稍后再试。") from None
    if reply.status_code >= 500 or reply.status_code == 429:
        raise Failure("READ_FAILED",
                      f"Flow Music 的登录服务返回 {reply.status_code}，没能续期，可以稍后再试。")
    if reply.status_code != 200:
        return None
    try:
        got = kept(reply.json(), key)
    except Exception:
        return None
    if got and expected:
        check_account(got, expected)
    return save(account, sid, got) if got else None
