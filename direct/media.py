"""Shared layer for direct features that produce files. See docs/direct-media.md.

A feature module (direct/features/) supplies prompts and reads its artifact out of a
native reply. Everything with consequences lives here: the single generation request,
the upload and download gates, the pending marker and the files handed back to Node.
"""

import asyncio
import hashlib
import json
import re
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import urljoin, urlsplit

from vault import Failure, data_root, digest, valid

MAX_FILE = 20 * 1024 * 1024
MAX_INPUTS = 4
FILE_NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,100}")
MODEL_HEADER = "x-goog-ext-525001261-jspb"
WEB_PAYLOAD_LENGTH = 99
AUTO_MODE = "8c46e95b1a07cecc"  # the web client's default mode, 自动
INCOMPLETE = {"state": "incomplete"}  # what `collect` returns for a deliverable that was cut off


class StillRendering(ValueError):
    """The address exists but Google has not finished the file (HTTP 206)."""


def auto_model(models):
    """What Auto stands for: the web client's own automatic mode.

    Without a mode in the request Google picks its everyday one, whose light model may decline
    to use a tool ("I only generate text", images on 2026-12-23).
    """
    automatic = next((model for model in models.values() if model.model_id == AUTO_MODE), None)
    return automatic or next((model for name, model in models.items()
                              if "flash" in name.lower() and "lite" not in name.lower()),
                             next(iter(models.values()), None))


# ---- request rewrite -------------------------------------------------------

def rewrite_generate(edit):
    """Turn `edit(inner, headers)` into a BoundSession.rewrite hook."""
    def rewrite(kwargs):
        data, headers = dict(kwargs["data"]), dict(kwargs.get("headers") or {})
        outer = json.loads(data["f.req"])
        inner = json.loads(outer[1])
        edit(inner, headers)
        outer[1] = json.dumps(inner, ensure_ascii=False, separators=(",", ":"))
        data["f.req"] = json.dumps(outer, ensure_ascii=False, separators=(",", ":"))
        kwargs["data"], kwargs["headers"] = data, headers
    return rewrite


def web_layout(inner, headers):
    """Extend the SDK payload to the current web client's layout.

    Source: ntthanh2603/gemini-web-to-api@766a3e5, applyWebClientInner and
    applyWebToolModelHeader. Tool modes are set on top of this.
    """
    inner.extend([None] * (WEB_PAYLOAD_LENGTH - len(inner)))
    inner[30] = [4, 16]
    inner[68] = 2
    inner[91] = 0
    inner[96] = 0
    inner[98] = 1
    if MODEL_HEADER in headers:
        headers[MODEL_HEADER] = headers[MODEL_HEADER].replace("[4,5,6,8]", "[4,5,6,8,16]", 1)


def web_tool(mode, edit=None):
    """Select a web tool (inner[49]: canvas 2, video 11, search 13, image 14, music 21), plus feature fields."""
    def apply(inner, headers):
        web_layout(inner, headers)
        inner[49] = mode
        if edit:
            edit(inner, headers)
    return rewrite_generate(apply)


# ---- transport gates -------------------------------------------------------

def trusted_media(url):
    try:
        parts = urlsplit(url)
        host = (parts.hostname or "").lower()
        return (parts.scheme == "https" and not parts.username and parts.port in (None, 443)
                and host != "accounts.google.com"
                and any(host == d or host.endswith("." + d)
                        for d in ("google.com", "googleusercontent.com")))
    except ValueError:
        return False


@contextmanager
def downloading(client):
    """Open the session for GETs of trusted media addresses, and nothing else.

    Uploads have their own gate, opened by send_once for the files it is given.
    """
    session = client.client
    session.permit = lambda method, url: method == "GET" and trusted_media(str(url))
    try:
        yield
    finally:
        session.permit = None


async def download(client, url, limit=MAX_FILE):
    """Follow Google's HTTP and in-body redirects to the file bytes. Needs downloads=True."""
    from gemini_webapi.constants import Headers

    for _ in range(8):
        if not trusted_media(url):
            raise ValueError("Untrusted media host")
        response = await client.client.get(url, headers=Headers.REFERER.value, timeout=120)
        if response.status_code in (301, 302, 303, 307, 308):
            url = urljoin(url, response.headers["location"])
            continue
        if response.status_code == 206:
            raise StillRendering("Media is still rendering")
        body = response.content
        if response.status_code != 200:
            raise ValueError(f"HTTP {response.status_code}")
        if not body or len(body) > limit:
            raise ValueError("Media file is empty or too large")
        kind = str(response.headers.get("content-type") or "").split(";")[0].strip().lower()
        if kind == "text/html" or "json" in kind:  # an error page, never a media file
            raise ValueError(f"HTTP 200 {kind}")
        if kind == "text/plain" and len(body) < 4096 and body.startswith(b"https://"):
            url = body.decode("ascii").strip()
            continue
        return body
    raise ValueError("Too many media redirects")


# ---- files exchanged with Node --------------------------------------------

def staging(path):
    """The per-call directory Node created. Artifacts never travel over the reply line."""
    root = (data_root() / "staging").resolve()
    if not valid(path) or not Path(path).is_absolute():
        raise Failure("INVALID_REQUEST", "Invalid staging directory.")
    resolved = Path(path).resolve()
    if resolved.parent != root or not resolved.is_dir():
        raise Failure("INVALID_REQUEST", "Invalid staging directory.")
    return resolved


def write_file(stage, name, data, limit=MAX_FILE):
    if not FILE_NAME.fullmatch(name) or not data or len(data) > limit:
        raise ValueError("Invalid artifact")
    with (stage / name).open("wb") as stream:  # a later read-back may rewrite it
        stream.write(data)
    return dict(name=name, sizeBytes=len(data), sha256=hashlib.sha256(data).hexdigest())


def image_extension(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png"
    if data.startswith(b"\xff\xd8\xff"):
        return "jpg"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    raise ValueError("Not an image")


# ---- one feature call ------------------------------------------------------

@dataclass
class Context:
    client: object
    vault: object
    state: dict
    data: dict
    models: dict
    expected: str
    stage: Path
    gate: object  # (key, mark) -> before_post, from worker.dispatch_gate


@dataclass
class Turn:
    """One native reply: every captured frame of the same candidate, oldest first."""
    cid: str
    rid: str
    rcid: str
    frames: list

    def text(self, client):
        return client._parse_candidate(self.frames[-1], self.cid, self.rid, self.rcid)[0]


def validate(feature, data, state):
    bad = Failure("INVALID_REQUEST", "Invalid feature request.")
    if not isinstance(data, dict):
        raise bad
    op = data.get("operation")
    if op == "read":
        cid, version = data.get("externalConversationId"), data.get("versionId")
        if not valid(cid) or data.get("prompt") is not None or (version is not None and not valid(version)):
            raise bad
        record = state.get("media", {}).get(cid)
        if not record or record["tool"] != feature.NAME:
            # Never a general history reader.
            raise Failure("TURN_MISMATCH", "Conversation was not started by this binding.")
        return record
    if (op not in feature.OPERATIONS or not all(valid(data.get(k)) for k in ("prompt", "requestId"))
            or data.get("externalConversationId") is not None):
        raise bad
    files = data.get("files") or []
    if (not isinstance(files, list) or len(files) > getattr(feature, "MAX_INPUTS", MAX_INPUTS)
            or len(set(map(str, files))) != len(files)
            or not all(isinstance(n, str) and FILE_NAME.fullmatch(n) for n in files)):
        raise bad
    if not getattr(feature, "accepts", lambda data: True)(data):
        raise bad
    if state["pending"]:
        raise Failure("PENDING", "Prior submission is unresolved.", "unknown")
    if digest(data["requestId"]) in state["requests"]:
        raise Failure("DUPLICATE", "Request already submitted.", "unknown")
    return None


def settle(state, record):
    state["requests"][record["key"]] = True
    if state["pending"] == record["key"]:
        state["pending"] = None
    record["stage"] = "done"


def track_conversation(chat):
    """The SDK restores chat metadata after a broken stream. Remember the first ID it saw."""
    seen = []

    class Tracked(type(chat)):
        __slots__ = ()  # same layout as the SDK class, so the instance can be switched

        def __setattr__(self, name, value):
            super().__setattr__(name, value)
            if not seen and name in ("metadata", "cid") and valid(self.cid):
                seen.append(self.cid)

    chat.__class__ = Tracked
    return seen


async def submit(feature, ctx):
    """Send exactly one generation request, then hand its reply to the feature.

    A DEFERRED feature renders after the reply: the conversation is recorded as soon as
    it is known, and only later reads decide the outcome. Nothing is resent.
    """
    from sdk_bridge import send_once

    client, state, data = ctx.client, ctx.state, ctx.data
    paths = [ctx.stage / name for name in data.get("files") or []]
    if not all(path.is_file() and path.stat().st_size <= MAX_FILE for path in paths):
        raise Failure("INVALID_REQUEST", "Missing input file.")
    name = data.get("model", "Auto")
    if name != "Auto" and name not in ctx.models:
        raise Failure("MODEL_UNAVAILABLE", "Model unavailable for this account.")
    model = ctx.models[name] if name != "Auto" else feature.default_model(ctx.models)
    chat = client.start_chat(model=model, **getattr(feature, "chat_options", lambda data: {})(data))
    seen = track_conversation(chat)
    deferred = getattr(feature, "DEFERRED", False)
    key = digest(data["requestId"])

    taken = {cid for kind in ("chats", "media", "research") for cid in state.get(kind, {})}

    def fresh(cid):
        return valid(cid) and cid not in taken

    check = await ctx.gate(key)
    meta = feature.meta(data)

    def remember(cid):
        if not fresh(cid):
            return False
        state.setdefault("media", {})[cid] = dict(tool=feature.NAME, key=key, stage="pending", meta=meta)

    check.record = remember
    client.frames = []
    session = client.client  # the SDK drops its own reference when it closes on an error
    # Long generations stay silent well past the SDK's default stall limits.
    client.timeout = client.watchdog_timeout = session.timeout = feature.TIMEOUT
    try:
        session.rewrite = feature.rewrite(data)
        try:
            output = await send_once(client, chat, feature.prompt(data), check, files=paths,
                                     timeout=feature.TIMEOUT, definite_refusal=True)
        finally:
            session.rewrite = None
        if not check.started:
            raise ValueError
        cid, rid, turn = chat.metadata[:3] if not deferred else (chat.cid, None, None)
        if not fresh(cid) or not deferred and (not all(map(valid, (rid, turn))) or output.rcid != turn):
            raise ValueError
    except (Exception, asyncio.CancelledError) as exc:
        if not check.started:
            raise
        if isinstance(exc, Failure) and exc.error["code"] == "QUOTA_EXHAUSTED":
            # Google explicitly refused this turn, so nothing is running remotely.
            state["requests"][key] = True
            state["pending"] = None
            ctx.vault.save(state)
            raise
        cid = client.observed_cid or (seen[0] if seen else chat.cid)
        if not fresh(cid):
            raise Failure("UNCERTAIN", "Generation outcome unknown. Do not resend.", "unknown") from None
        if not deferred:
            # Conversation known: keep the pending marker and let `read` decide. Never resend.
            remember(cid)
            ctx.vault.save(state)
            return dict(state="pending", externalConversationId=cid)

    # The outcome is known from here on: a parsing or download failure must not block the account.
    record = dict(tool=feature.NAME, key=key, meta=meta)
    state.setdefault("media", {})[cid] = record
    if not deferred:
        state["chats"][cid] = chat.metadata
    settle(state, record)
    ctx.vault.save(state)
    if deferred:
        return dict(state="submitted", externalConversationId=cid)
    frames = [frame for rcid, frame in client.frames if rcid == turn]
    client.frames = None
    return await deliver(feature, ctx, Turn(cid, rid, turn, frames), record)


async def read(feature, ctx, record):
    """Re-read an own conversation. Free, never sends a message."""
    from gemini_webapi.utils import get_nested_value
    from sdk_bridge import NotStored, read_rows

    cid, wanted = ctx.data["externalConversationId"], ctx.data.get("versionId")
    try:
        rows = await read_rows(ctx.client, cid)
    except NotStored:
        rows = []
    row = next((r for r in rows if wanted in (None, r[1])), None)
    if getattr(feature, "DEFERRED", False):
        if not row:
            return dict(state="unknown", externalConversationId=cid)
        payload = await fetch(feature, ctx, Turn(cid, row[0], row[1], [row[2]]), record["meta"])
        return dict(externalConversationId=cid, turnId=row[1], **payload)
    if not row:
        if record["stage"] == "pending":
            return dict(state="pending", externalConversationId=cid)
        return dict(state="failed", externalConversationId=cid)
    rid, rcid, candidate = row
    turn = Turn(cid, rid, rcid, [candidate])
    result = await deliver(feature, ctx, turn, record)
    if record["stage"] == "pending":
        marker = get_nested_value(candidate, [8, 0])
        if result["state"] in ("failed", "incomplete") and marker != 2 or result["state"] == "downloadFailed" and marker == 1:
            return dict(state="pending", externalConversationId=cid)
        ctx.state["chats"].setdefault(cid, [cid, rid, rcid, *([None] * 6), ""])
        settle(ctx.state, record)
        ctx.vault.save(ctx.state)
    return result


async def fetch(feature, ctx, turn, meta):
    """`feature.collect` on a reply that already exists. Whatever goes wrong while fetching or
    storing its files, the generation happened: say so, so that it is read back, never resent."""
    try:
        return await feature.collect(ctx, turn, meta)
    except (Failure, ValueError) as exc:  # fixed messages from the media layer, no addresses
        return dict(state="downloadFailed", notice=f"成品已生成，下载失败：{exc}"[:500])
    except Exception:  # transport errors may carry signed URLs; keep them out
        return dict(state="downloadFailed", notice="成品已生成，下载连接失败")


async def deliver(feature, ctx, turn, record):
    base = dict(externalConversationId=turn.cid, turnId=turn.rcid)
    payload = await fetch(feature, ctx, turn, record["meta"]) if turn.frames else None
    if payload is None:
        notice = turn.text(ctx.client) if turn.frames else ""
        return dict(base, state="failed", **({"notice": notice[:2000]} if notice else {}))
    result = {**base, "state": "done", **payload}
    if result["state"] == "incomplete" and (notice := turn.text(ctx.client)):
        result["notice"] = notice[:2000]
    return result


async def run(feature, ctx, record):
    if ctx.data["operation"] == "read":
        return await read(feature, ctx, record)
    return await submit(feature, ctx)
