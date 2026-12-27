"""Read saved sessions without locks, refresh, browser fallback or quota calls."""

import json
import re
import sys
from contextlib import closing
from pathlib import Path
from urllib.parse import urlsplit

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import aimode_read
import flow_read
import flowmusic_api
import flowmusic_session
from vault import Vault, digest, session_set, split_key


def google_status(pool, response, expected):
    location = urlsplit(response.headers.get("location", ""))
    if response.status_code in (301, 302, 303, 307, 308) and location.hostname == "accounts.google.com":
        if pool == "flow" and re.search(r"/(?:challenge|error|captcha)(?:/|$)", location.path, re.I):
            return "unknown"
        if re.search(r"/(?:ServiceLogin|signin)(?:/|$)", location.path, re.I):
            return "loginRequired"
    if response.status_code != 200:
        return "unknown"
    if pool == "aimode":
        try:
            aimode_read.parse_list(response.text)
        except aimode_read.Stale:
            return "loginRequired"
        return "ok"
    body = response.text
    if pool == "flow" and re.search(
            r"<title[^>]*>[^<]*(?:error|verify|challenge|错误|验证)|/sorry/index|g-recaptcha-response",
            body, re.I):
        return "unknown"
    match = re.search(r'"oPEP7c"\s*:\s*("[^"\\]+@[^"\\]+")', body)
    if expected and match and digest(json.loads(match[1]).lower()) == expected:
        return "ok"
    # A sign-in link in a 200 page also appears on errors and challenges.
    return "unknown"


def probe(vault, state, pool):
    sid, expected = state["sid"], state.get("googleEmailHash")
    if pool == "flowmusic":
        saved = flowmusic_session.load(vault.account, sid)
        if not flowmusic_session.fresh(saved) or not expected:
            return "unknown"  # a short-lived access token tells us nothing about renewal
        flowmusic_session.check_account(saved, expected)
        with closing(flowmusic_api.Client(saved["access_token"])) as client:
            reply = client.http.get(flowmusic_api.BASE + "/users/me", allow_redirects=False, timeout=10)
            # Even a rejected access token may still be renewable.
            return "ok" if reply.status_code == 200 and reply.json().get("id") else "unknown"
    if pool == "gemini":
        if state.get("loginRequired") is True:
            return "loginRequired"
        rows = [(name, value, domain) for key, value in session_set(state).items()
                for name, domain in [split_key(key)]]
        url = "https://gemini.google.com/app"
    elif pool in ("aimode", "flow"):
        reader = aimode_read if pool == "aimode" else flow_read
        rows = reader.session.load(vault, sid)
        url = aimode_read.LIST_URL if pool == "aimode" else flow_read.BASE + "/"
    else:
        return "unknown"
    if not rows:
        return "unknown"
    with closing(flow_read.Client(rows).http) as http:
        reply = http.get(url, allow_redirects=False, timeout=10)
        return google_status(pool, reply, expected)


def check(request):
    vault = Vault(request["accountId"])
    with vault.reading():
        state = vault.load()
        results = {}
        for pool in request["pools"]:
            try:
                results[pool] = probe(vault, state, pool)
            except Exception:
                results[pool] = "unknown"
        return results


if __name__ == "__main__":
    try:
        print(json.dumps(check(json.loads(sys.stdin.buffer.readline()))))
    except Exception:
        print("{}")
