"""The flow.google.com session the Flow pool reads its credits with, kept apart from the vault.

Same arrangement as aimode_session.py: the Gemini vault holds only the __Secure-* cookies, while
Flow's batchexecute endpoints want the whole set (SID, HSID, SSID, APISID, SAPISID, NID ...).
It is read headlessly from the account's own dedicated browser and saved beside the vault, one
file per account: DPAPI, current user only, its own entropy. The vault itself is only read here.
No value ever reaches a message, a log or the command line.
"""

import asyncio
import json
import os
import re
import tempfile
import time
from urllib.parse import urlsplit

import dedicated_browser as browser
from vault import Failure, digest, login_required, shared_file

PAGE = "https://flow.google.com/"
HOST = "flow.google.com"
DOMAINS = (".google.com", HOST, "." + HOST)


def session_path(vault):
    return vault.path.with_suffix(".flow.dpapi")


def _entropy(path):
    return ("gam-flow-v1:" + os.path.normcase(str(path))).encode()


def usable(cookies, now=None):
    """The cookies Chrome would send to flow.google.com/, as [name, value, domain] rows."""
    now = time.time() if now is None else now
    rows = []
    for cookie in cookies:
        name, value, domain = cookie.get("name"), cookie.get("value"), cookie.get("domain")
        expires = cookie.get("expires", -1)
        if (not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", name)
                or not isinstance(value, str) or not value or len(value) > 4096
                or any(not 33 <= ord(c) <= 126 or c == ";" for c in value)
                or domain not in DOMAINS or cookie.get("path") != "/" or cookie.get("partitionKey")
                or (type(expires) in (int, float) and 0 < expires <= now)):
            continue
        rows.append([name, value, domain])
    return rows


def checked(rows, sid):
    """A full set that belongs to the account the vault was enrolled with."""
    named = {name: value for name, value, domain in rows if domain == ".google.com"}
    if "SID" not in named or "__Secure-1PSID" not in named:
        raise login_required()
    if named["__Secure-1PSID"] != sid:
        raise Failure("BINDING_CHANGED", "专用浏览器里登录的不是这个账号原来的会话，请用新账号别名重新登录。")
    return rows


def save(vault, sid, rows):
    import win32crypt

    path = session_path(vault)
    clear = json.dumps({"version": 1, "identity": digest(sid), "savedAt": time.time(), "cookies": rows})
    blob = win32crypt.CryptProtectData(clear.encode(), "GAM Flow", _entropy(path), None, None, 1)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete_on_close=False, suffix=".tmp") as tmp:
        tmp.write(blob)
        tmp.flush()
        os.fsync(tmp.fileno())
        tmp.close()
        shared_file(lambda: os.replace(tmp.name, path))


def load(vault, sid):
    """The saved set, or None when there is none for this account's current session."""
    import win32crypt

    path = session_path(vault)
    try:
        _, clear = win32crypt.CryptUnprotectData(shared_file(path.read_bytes), _entropy(path), None, None, 1)
        saved = json.loads(clear)
        if saved["version"] != 1 or saved["identity"] != digest(sid):
            return None
        return [[str(name), str(value), str(domain)] for name, value, domain in saved["cookies"]] or None
    except Exception:
        return None


def enrolled(vault):
    """The session identity of the account, read without taking it."""
    with vault.reading():
        return vault.load()["sid"]


async def _read_cookies(cdp, session):
    page = await cdp.call("Runtime.evaluate", {"expression": "location.href", "returnByValue": True}, session)
    address = urlsplit(str(page["result"]["value"]))
    if address.path.startswith("/sorry"):
        raise Failure("VERIFICATION_REQUIRED", "打开 Flow 时被要求人机验证。")
    if address.hostname == "accounts.google.com":
        raise login_required()
    return (await cdp.call("Network.getCookies", {"urls": [PAGE]}, session))["cookies"]


def refresh(vault):
    """Read the set again from the dedicated browser. Takes the account for those few seconds, and
    raises ACCOUNT_BUSY rather than waiting when something else has it."""
    with vault.locked():
        sid = vault.load()["sid"]
        cookies = asyncio.run(browser.collect(vault, PAGE, _read_cookies),
                              loop_factory=asyncio.SelectorEventLoop)
        rows = checked(usable(cookies), sid)
        save(vault, sid, rows)
        return rows
