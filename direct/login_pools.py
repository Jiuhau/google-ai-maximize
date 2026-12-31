"""Verify the dedicated profile, then save only sessions bound to the same Google account."""

import asyncio
import json
import os
import re
import sqlite3
import sys
from contextlib import closing

import dedicated_browser as browser
import flowmusic_session as music
from vault import Failure, digest, login_required

# Only these pools have a separate enrollment path. Notebook shares the direct account.
LABELS = {"gemini": "Gemini", "aimode": "AI Mode", "flow": "Flow",
          "flowmusic": "Flow Music", "aistudio": "AI Studio"}
ALL_LABELS = {**LABELS, "notebook": "Notebook"}
# Their pages are worked through Windows UI Automation (aistudio.py). Same list and same switch
# as src/platform.js.
WINDOWS_ONLY = ("aimode", "flow", "aistudio")


def supported(name):
    return sys.platform == "win32" or name not in WINDOWS_ONLY or os.environ.get("GAM_ALL_POOLS") == "1"


def config(home, name):
    try:
        return json.loads((home / (name + ".json")).read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return {}


def accounts(home):
    return {row["id"]: row for row in config(home, "accounts").get("accounts", [])
            if row.get("transport") == "gemini-webapi"}


def enabled(home, account, registered):
    if registered and not registered.get("enabled"):
        return []
    off = set()
    db = home / "tasks.sqlite"
    if db.exists():
        with closing(sqlite3.connect(db.as_uri() + "?mode=ro", uri=True)) as con:
            off = {row[0] for row in con.execute(
                "SELECT id FROM preferences WHERE kind='pool' AND enabled=0")}
    pools = []
    for name in ALL_LABELS:
        if name in off or (home / (name + ".off")).exists():
            continue
        if not supported(name):
            continue
        if name not in ("gemini", "notebook") and registered and name not in registered.get("automatic", {}).get("pendingPools", []):
            data = config(home, name)
            if account not in data.get("accountIds", [data.get("accountId")]):
                continue
        pools.append(name)
    return pools


def email(value):
    if isinstance(value, str) and re.fullmatch(r"[\w.+-]{1,128}@[\w.-]{1,128}", value):
        return value.lower()


def profile_email(vault):
    """A hint for the terminal only. Chrome preferences cannot authorize a rebind."""
    try:
        path = vault.profile / "data" / "Default" / "Preferences"
        info = json.loads(path.read_text(encoding="utf-8")).get("account_info", [])
        if len(info) == 1:
            return email(info[0]["email"])
    except (OSError, ValueError, IndexError, KeyError, TypeError, AttributeError):
        pass


# Read only Google's current account field and the Google account switcher's
# accessible label. Never search document text, forms or arbitrary script values.
ACCOUNT_INFO = """(() => {
  if (location.origin !== 'https://gemini.google.com') return null;
  const labels = Array.from(document.querySelectorAll('a[href*="SignOutOptions"][aria-label*="@"]'))
    .filter(a => a.origin === 'https://accounts.google.com' && a.pathname === '/SignOutOptions')
    .map(a => a.ariaLabel);
  const current = window.WIZ_global_data?.oPEP7c;
  return {current: typeof current === 'string' ? current : null, labels};
})()"""

LABEL_EMAIL = re.compile(r"(?<![\w.+@-])([\w.+-]{1,128}@[a-z0-9-]+(?:\.[a-z0-9-]+)+)(?![\w@-])",
                         re.ASCII | re.IGNORECASE)


def account_email(info):
    if not isinstance(info, dict):
        return None
    addresses = {email(info.get("current"))}
    for label in info.get("labels") or []:
        if isinstance(label, str):
            addresses.update(email(value) for value in LABEL_EMAIL.findall(label))
    addresses.discard(None)
    # Don't choose a convenient match when two sources disagree.
    return next(iter(addresses)) if len(addresses) == 1 else None


async def google_page(cdp, session):
    """Allow a slow account control to load without waiting on a localized label."""
    address = None
    for attempt in range(40):
        result = await cdp.call("Runtime.evaluate", {
            "expression": ACCOUNT_INFO, "returnByValue": True}, session)
        address = account_email(result["result"].get("value"))
        if address:
            break
        if attempt < 39:
            await asyncio.sleep(.5)
    cookies = await cdp.call("Network.getCookies", {"urls": [browser.GEMINI]}, session)
    return browser.session_cookies(cookies["cookies"]), address


async def same_account(client, previous, address):
    """Only interactive login may replace a rotated SID. Never trust the profile name."""
    if previous.get("googleEmailHash"):
        return bool(address and digest(address) == previous["googleEmailHash"])
    # Only these sections are indexed by private conversation ID. A request
    # digest, browser profile or unverified email is never evidence of ownership.
    known = {cid for section in ("chats", "media", "research", "opened", "agents", "analyses")
             for cid in previous.get(section, {})}
    if known:
        from reconcile import recent
        rows, _ = await recent(client, 0)
        return any(cid in known for cid, _ in rows)
    return False


def save(write, *args):
    try:
        write(*args)
    except Failure:
        raise
    except Exception:
        raise Failure("SAVE_FAILED", "保存会话失败。") from None


async def check_google(vault, cookies, address, registered, check_gemini):
    from sdk_bridge import authenticated
    previous = None
    if vault.path.exists():
        with vault.reading():  # include late records without modifying the original binding
            previous = vault.load()
    if registered and (not previous or registered["identity"] != previous["identity"]):
        raise Failure("BINDING_CHANGED", "登记身份不一致。")
    changed = previous and previous["sid"] != cookies[0]
    # Never attach a different session to saved account data before verifying ownership.
    candidate = dict(sid=cookies[0], timestamp=cookies[1], cookies=cookies[3])
    if check_gemini:
        async with authenticated(candidate) as client:
            if changed and not address and previous.get("googleEmailHash"):
                raise Failure("GOOGLE_EMAIL_UNAVAILABLE", "无法核对新会话的 Google 邮箱。")
            if changed and not await same_account(client, previous, address):
                raise Failure("BINDING_CHANGED", "无法核实原账号。")
    elif not address:
        raise Failure("GOOGLE_EMAIL_UNAVAILABLE", "无法核对 Google 邮箱。")
    elif changed and previous.get("googleEmailHash") != digest(address):
        raise Failure("BINDING_CHANGED", "无法核实原账号。")
    if previous and address and previous.get("googleEmailHash", digest(address)) != digest(address):
        raise Failure("BINDING_CHANGED", "Google 账号不一致。")
    state = vault.credentials(*cookies, verified_previous=previous["sid"] if changed else None)
    if address:
        if state.get("googleEmailHash", digest(address)) != digest(address):
            raise Failure("BINDING_CHANGED", "Google 账号不一致。")
        state["googleEmailHash"] = digest(address)
    state["dedicatedBrowser"] = True
    state.pop("loginRequired", None)
    save(vault.save, state)
    return state["sid"]


async def check_pool(name, vault, sid, address, cdp, session):
    if name == "flowmusic":
        if not address:
            raise Failure("GOOGLE_EMAIL_UNAVAILABLE", "读不到 Google 邮箱。")
        import flowmusic_api as api
        found, key = await music._read(cdp, session)
        if not music.fresh(found, margin=0):
            # The service can already have renewed a session that Chrome still sees as expired.
            found = music.load(vault.account, sid)
            if not music.fresh(found, margin=0):
                raise login_required()
        state = vault.load()
        if state["sid"] != sid or state.get("googleEmailHash") != digest(address):
            raise Failure("BINDING_CHANGED", "无法核对 Google 账号。")
        if not music.session_email(found):
            raise Failure("MUSIC_EMAIL_UNAVAILABLE", "读不到 Flow Music 邮箱。")
        music.check_account(found, state["googleEmailHash"])
        with closing(api.Client(found["access_token"])) as client:
            try:
                api.credits(client)
            except api.Stale:
                raise login_required() from None
        saved = music.kept(found, key or (music.load(vault.account, sid) or {}).get("apikey"))
        if not saved:
            raise login_required()
        save(music.save, vault.account, sid, saved)
        return

    if name == "aimode":
        import aimode_session as site
        import aimode_read as reader
        verify = reader.threads
    elif name == "flow":
        import flow_session as site
        import flow_read as reader
        verify = reader.balance
    else:
        raise Failure("CHECK_FAILED", "没有独立登录检查。")
    await cdp.call("Page.navigate", {"url": site.PAGE}, session)
    for _ in range(30):
        await asyncio.sleep(.3)
        try:
            result = await cdp.call("Runtime.evaluate", {
                "expression": "document.readyState !== 'loading' && location.origin",
                "returnByValue": True}, session)
        except Failure:
            continue  # the old page's execution context went away during navigation
        if result["result"].get("value") in (site.PAGE.rstrip("/"), "https://accounts.google.com"):
            break
    rows = site.checked(site.usable(await site._read_cookies(cdp, session)), sid)
    client = reader.Client(rows)
    with closing(client.http):
        try:
            verify(client)
        except reader.Stale as stale:
            raise stale.failure from None
    save(site.save, vault, sid, rows)
