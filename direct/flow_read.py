"""Read Flow's credits and model list over plain HTTP. Nothing here generates anything.

Flow is a Google Boq application: every call is one POST to

    /_/AiSandboxAngularFrontend/data/batchexecute?rpcids=<method>&source-path=%2F&bl=<build>&f.sid=<session>
    f.req=[[["<method>","<parameters as JSON text>",null,"generic"]]]&at=<xsrf>

`at`, `bl` and `f.sid` come out of the home page's HTML (SNlM0e, cfb2h, FdrFJe); no script has to
run for them. Only the read-only methods are called here:

    nzlxg   the credit balance, the plan tier and when the monthly credits come back
    yBhWQ   which models this account may use

Everything that generates (video, image, audio, upload, import) wants a reCAPTCHA Enterprise token
the page computes for that one action, so it cannot be done this way and is not attempted. See
direct/flow.py, which works the real page instead.

One JSON line in, one JSON line out, the same protocol as direct/aistudio.py.
"""

import json
import os
import re
import sys
from pathlib import Path
from urllib.parse import quote, urlsplit

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import flow_session as session
from submission_risk import ACTIVITY
from vault import Failure, Vault, login_required

BASE = "https://flow.google.com"
APP = "/_/AiSandboxAngularFrontend"
TIMEOUT = 45
CREDITS, MODELS = "nzlxg", "yBhWQ"
TIERS = {2: "pro", 3: "ultra"}
# Model keys only some plans have, read back so that the pool can refuse a request before sending.
CAPABILITIES = {
    "omni": "macaron_cookie",
    "veoLite": "veo_3_1_lite",
    "veoLiteLowPriority": "veo_3_1_lite_low_priority",
    "upsample4k": "upsample_4k",
    "upsample2k": "upsample_2k",
    "upsample1080p": "veo_3_1_upsampler_1080p",
}


class Stale(Exception):
    """Google did not take the session: worth reading it again from the browser, once."""

    def __init__(self, failure):
        super().__init__()
        self.failure = failure


def changed(what):
    return Failure("PAGE_CHANGED", f"Flow 返回的内容和预期不一样（{what}）。")


def challenged():
    return Failure("VERIFICATION_REQUIRED", "读取 Flow 时被要求人机验证或被限流。")


def unreadable(what):
    return Failure("READ_FAILED", f"没能从 Flow 读到内容（{what}），可以稍后再试。")


def proxy():
    for key in ("GAM_PROXY", "HTTPS_PROXY", "https_proxy"):
        value = os.getenv(key, "").strip()
        if value:
            if urlsplit(value).scheme not in ("http", "https", "socks5", "socks5h"):
                raise Failure("INVALID_PROXY", "代理地址无效，请检查 GAM_PROXY。")
            return value
    return None


class Client:
    """One saved session on flow.google.com. No redirect is followed."""

    def __init__(self, rows):
        from curl_cffi.requests import Cookies, Session

        jar = Cookies()
        for name, value, domain in rows:
            jar.set(name, value, domain=domain, secure=True)
        self.http = Session(cookies=jar, impersonate="chrome", proxy=proxy(), trust_env=False)
        self.page = None

    def _send(self, method, url, **kwargs):
        try:
            response = self.http.request(method, url, allow_redirects=False, timeout=TIMEOUT, **kwargs)
            status, body = response.status_code, response.text
            location = response.headers.get("location") or ""
        except Exception:
            raise unreadable("网络错误或超时") from None
        if status == 429 or "/sorry/" in location or (status >= 400 and ACTIVITY.search(body)):
            raise challenged()
        if status == 200:
            return body
        if urlsplit(location).hostname == "accounts.google.com" or status in (401, 403):
            raise Stale(login_required())
        # A session Google no longer takes and a format it no longer takes both end in 400;
        # reading the cookies again from the browser tells the two apart.
        if status == 400:
            raise Stale(changed("请求被拒 400"))
        if status >= 500:
            raise unreadable(f"Flow 返回 {status}")
        raise changed(f"HTTP {status}")

    def _tokens(self):
        """(xsrf, build, session) out of the home page, read once per client."""
        if self.page is None:
            body = self._send("GET", BASE + "/", headers={"Referer": BASE + "/"})
            if "accounts.google.com/ServiceLogin" in body[:4000]:
                raise Stale(login_required())
            found = {}
            for name in ("SNlM0e", "cfb2h", "FdrFJe"):
                match = re.search(r'"' + name + r'"\s*:\s*"((?:[^"\\]|\\.){1,400})"', body)
                if not match:
                    raise Stale(changed(f"首页里没有 {name}"))
                found[name] = json.loads('"' + match.group(1) + '"')
            self.page = (found["SNlM0e"], found["cfb2h"], found["FdrFJe"])
        return self.page

    def call(self, method, parameters):
        """One batchexecute method. Returns the parsed payload of its wrb.fr row."""
        at, build, sid = self._tokens()
        url = (f"{BASE}{APP}/data/batchexecute?rpcids={quote(method, safe='')}&source-path=%2F"
               f"&bl={quote(build, safe='')}&f.sid={quote(sid, safe='')}&hl=en&_reqid=1&rt=c")
        payload = json.dumps([[[method, json.dumps(parameters, separators=(",", ":")), None, "generic"]]],
                             separators=(",", ":"))
        body = self._send("POST", url, data={"f.req": payload, "at": at},
                          headers={"Referer": BASE + "/",
                                   "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
                                   "X-Same-Domain": "1"})
        return payload_of(body, method)


def chunks(body):
    """The arrays of a batchexecute reply, parsed.

    After )]}' it is a run of blocks, each a length on its own line and then that much text. The
    counts have been seen to be a character off (2026-12-26), so the arrays themselves are read:
    nothing between them starts with a bracket.
    """
    text = body.lstrip()
    if not text.startswith(")]}'"):
        raise changed("回复不是 batchexecute 的格式")
    decoder = json.JSONDecoder()
    found = []
    at = 4
    while at < len(text):
        if text[at] != "[":
            at += 1
            continue
        try:
            value, at = decoder.raw_decode(text, at)
        except ValueError:
            at += 1
            continue
        found.append(value)
    return found


def payload_of(body, method):
    """The payload of `method`, parsed. Google wraps it as a JSON string inside the envelope."""
    for rows in chunks(body):
        for row in rows if isinstance(rows, list) else []:
            if isinstance(row, list) and len(row) > 2 and row[0] == "wrb.fr" and row[1] == method:
                if not isinstance(row[2], str):
                    raise changed(f"{method} 没有返回内容")
                try:
                    return json.loads(row[2])
                except ValueError:
                    raise changed(f"{method} 的内容不是 JSON") from None
    raise changed(f"回复里没有 {method}")


def number(value):
    return value if type(value) in (int, float) else None


def balance(client):
    """Credits, plan tier and when the monthly credits come back."""
    data = client.call(CREDITS, [])
    if not isinstance(data, list) or len(data) < 6:
        raise changed("余额字段对不上")
    credits = number(data[5])
    if credits is None:
        credits = number(data[0])
    if credits is None:
        raise changed("余额不是数字")
    tier = data[3] if type(data[3]) is int else None
    result = {"credits": credits, "tier": TIERS.get(tier, "unknown")}
    if tier is not None:
        result["tierCode"] = tier
    moment = data[6] if len(data) > 6 else None
    if isinstance(moment, list) and moment and type(moment[0]) is int:
        result["refreshAt"] = moment[0]
    return result


def capabilities(client):
    """Which of the model keys this account may use, by name."""
    raw = json.dumps(client.call(MODELS, []), ensure_ascii=False)
    return {name: ('"' + key + '"') in raw for name, key in CAPABILITIES.items()}


def with_session(vault, work):
    """Run `work(client)` with the saved session, reading it anew from the browser when there is
    none or Google no longer takes it. Nothing here changes anything, so a repeat is harmless."""
    saved = session.load(vault, session.enrolled(vault))
    if saved:
        try:
            return work(Client(saved))
        except Stale:
            pass
    try:
        return work(Client(session.refresh(vault)))
    except Stale as stale:
        raise stale.failure from None


def read(request):
    vault = Vault(request.get("accountId"))

    def work(client):
        result = balance(client)
        if request.get("models") is not False:
            result["models"] = capabilities(client)
        return result
    if request.get("noBrowser") is True:
        saved = session.load(vault, session.enrolled(vault))
        if not saved:
            raise session.login_required()
        try:
            return work(Client(saved))
        except Stale as stale:
            raise stale.failure from None
    return with_session(vault, work)


def handle(request, _announce):
    if not isinstance(request, dict) or request.get("action") != "balance":
        raise Failure("INVALID_REQUEST", "Invalid Flow read request.")
    return read(request)


def process(request, announce=lambda: None, work=None):
    try:
        return {"ok": True, "result": (work or handle)(request, announce)}
    except Failure as exc:
        return {"ok": False, "error": exc.error}
    except Exception:
        return {"ok": False, "error": Failure("READ_FAILED", "Flow 余额读取失败。").error}


def main(work=None):
    # Third-party code must not write into the reply.
    out = os.dup(1)
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    try:
        request = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
    except Exception:
        request = None
    reply = process(request, lambda: None, work)
    with os.fdopen(out, "wb") as stream:
        stream.write(json.dumps(reply, ensure_ascii=False).encode() + b"\n")


if __name__ == "__main__":
    main()
