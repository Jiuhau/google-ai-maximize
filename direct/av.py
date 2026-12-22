"""Music and video generation: one submission, then free reads of that conversation.

`submit` sends a single message with the native tool switched on and records the
conversation it created. `read` never sends a message: it looks at that conversation
only, and downloads the finished file when there is one.

The request rewrite, the media download and the file hand-off to Node are minimal local
versions. 集成时改用 direct-media 公共层。

Payload layout follows ntthanh2603/gemini-web-to-api@766a3e5 (gemini_music.go, gemini_video.go).
"""

import asyncio
import json
import re
import secrets
import time
from contextlib import contextmanager
from urllib.parse import urljoin, urlsplit

from vault import Failure, data_root, digest, valid

TOOLS = {"gemini.music": ("song", "instrumental"), "gemini.video": ("generate",)}
ASPECTS = {"16:9": (1, 16), "9:16": (2, 17)}  # aspect code, web tool chip
VOCALS = {"song": (2, 27), "instrumental": (1, 26)}  # vocal code, web tool chip
MAX_BYTES = 64 * 1024 * 1024
MEDIA_HOSTS = (".google.com", ".googleusercontent.com")
# Replies that mean no file is coming. A later file still wins: every read checks for it first.
DECLINED = re.compile(
    r"can(?:'|no)t (?:generate|create|make)|unable to (?:generate|create)|can't help with"
    r"|reached your (?:\w+ )?limit|limit resets|too many requests"
    r"|无法(?:生成|创建|制作)|(?:达到|超出)[^。]{0,12}(?:上限|限额)", re.IGNORECASE)


def validate(data, state):
    """Return the stored record for a read, or None for a new submission."""
    bad = Failure("INVALID_REQUEST", "Invalid media request.")
    if not isinstance(data, dict) or data.get("tool") not in TOOLS:
        raise bad
    tool, cid = data["tool"], data.get("externalConversationId")
    if data.get("operation") == "read":
        record = state.get("media", {}).get(cid) if valid(cid) else None
        if not record or record["tool"] != tool:
            # Never a general history reader.
            raise Failure("TURN_MISMATCH", "Conversation was not started by this binding.")
        return record
    if (data.get("operation") != "submit" or data.get("kind") not in TOOLS[tool] or cid is not None
            or not all(valid(data.get(k)) for k in ("prompt", "requestId"))
            or (tool == "gemini.video") != (data.get("aspectRatio") in ASPECTS)):
        raise bad
    if state["pending"]:
        raise Failure("PENDING", "Prior submission is unresolved.", "unknown")
    if digest(data["requestId"]) in state["requests"]:
        raise Failure("DUPLICATE", "Request already submitted.", "unknown")
    return None


def tool_payload(inner, kind, aspect=None):
    """Turn the SDK's ordinary request body into the web client's tool request."""
    inner = inner + [None] * (99 - len(inner))
    inner[30], inner[68], inner[91], inner[96], inner[98] = [4, 16], 2, 0, 0, 1
    inner[45] = None  # completion is read back from the saved conversation
    message = inner[0] + [None] * (10 - len(inner[0]))
    message[1] = message[1] or 0
    message[6] = 0
    options = [None] * 7
    if kind == "generate":
        code, chip = ASPECTS[aspect]
        options[6] = [[None, None, None, code]]
        inner[49] = 11
    else:
        code, chip = VOCALS[kind]
        options[6] = [None, None, [None, code]]
        inner[49], inner[67] = 21, 0
    inner[55] = [[chip]]
    message[9] = options
    inner[0] = message
    return inner


@contextmanager
def tool_mode(session, kind, aspect):
    """Rewrite the one generation request of this process. 集成时改用 direct-media 公共层钩子。"""
    from gemini_webapi.constants import MODEL_HEADER_KEY, Endpoint

    original = session.request

    async def request(method, url, **kwargs):
        if method == "POST" and url == Endpoint.GENERATE:
            body = dict(kwargs["data"])
            outer = json.loads(body["f.req"])
            outer[1] = json.dumps(tool_payload(json.loads(outer[1]), kind, aspect),
                                  ensure_ascii=False, separators=(",", ":"))
            body["f.req"] = json.dumps(outer, ensure_ascii=False, separators=(",", ":"))
            kwargs["data"] = body
            headers = dict(kwargs.get("headers") or {})
            if MODEL_HEADER_KEY in headers:  # advertise the web tool features
                header = json.loads(headers[MODEL_HEADER_KEY])
                header[8] = [4, 5, 6, 8, 16]
                headers[MODEL_HEADER_KEY] = json.dumps(header, separators=(",", ":"))
                kwargs["headers"] = headers
        return await original(method, url, **kwargs)

    session.request = request
    try:
        yield
    finally:
        del session.request


def pick_model(models):
    """Tool requests carry a model header, so `Auto` still has to name a model."""
    names = list(models)
    if not names:
        raise Failure("MODEL_UNAVAILABLE", "Model unavailable for this account.")
    return models[next((n for n in names if "flash" in n.lower() and "lite" not in n.lower()), names[0])]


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


async def submit(client, vault, state, data, model, gate):
    """Send exactly one message. `gate` performs the shared quota and binding checks."""
    from gemini_webapi.exceptions import UsageLimitExceededError
    from sdk_bridge import send_once

    key = digest(data["requestId"])
    chat = client.start_chat(model=model)
    seen = track_conversation(chat)
    check = await gate(key)
    records = state.get("media", {})

    def fresh(cid):
        return valid(cid) and cid not in records and cid not in state["chats"] \
            and cid not in state.get("research", {})

    try:
        with tool_mode(client.client, data["kind"], data.get("aspectRatio")):
            await send_once(client, chat, data["prompt"], check)
        if not check.started:
            raise ValueError
        cid = chat.cid
        if not fresh(cid):
            raise ValueError
    except UsageLimitExceededError:
        if check.started:  # an explicit refusal: nothing is running remotely
            state["requests"][key] = True
            state["pending"] = None
            vault.save(state)
        raise Failure("QUOTA_EXHAUSTED", "Gemini declined: usage limit reached.") from None
    except (Exception, asyncio.CancelledError):
        if not check.started:
            raise
        cid = client.observed_cid or (seen[0] if seen else chat.cid)
        if not fresh(cid):
            raise Failure("UNCERTAIN", "Generation outcome unknown. Do not resend.", "unknown") from None
    # The conversation is known, so later reads decide the outcome. Nothing is resent.
    state["media"] = records
    records[cid] = dict(key=key, tool=data["tool"], kind=data["kind"])
    state["requests"][key] = True
    state["pending"] = None
    vault.save(state)
    return dict(externalConversationId=cid, mediaState="generating")


async def newest_reply(client, cid):
    """Newest turn of one known conversation, or None. A single call, no SDK retry."""
    from sdk_bridge import read_turns

    turns = await read_turns(client, cid, 2)
    return turns[0] if turns else None


def trusted_media_url(url):
    """集成时改用 direct-media 公共层的媒体地址放行。"""
    try:
        parts = urlsplit(url)
        host = parts.hostname or ""
        return (parts.scheme == "https" and not parts.username and not parts.password
                and parts.port in (None, 443) and host.endswith(MEDIA_HOSTS))
    except (ValueError, TypeError, AttributeError):
        return False


async def download(session, url):
    """Bytes of a finished file, or None while Google is still rendering it (HTTP 206)."""
    from gemini_webapi.constants import Headers

    session.media_url = trusted_media_url  # sdk_bridge allows GET only for these, only here
    try:
        for _ in range(8):
            if not trusted_media_url(url):
                raise Failure("DOWNLOAD_FAILED", "媒体地址不在 Google 域名内")
            async with asyncio.timeout(150):
                response = await session.request("GET", url, headers=Headers.REFERER.value)
            status = response.status_code
            if status in (301, 302, 303, 307, 308):
                url = urljoin(url, response.headers.get("location", ""))
                continue
            if status == 206:
                return None
            kind = response.headers.get("content-type", "").lower()
            if status != 200 or kind.startswith("text/") or "json" in kind:
                raise Failure("DOWNLOAD_FAILED", f"HTTP {status} {kind.split(';')[0]}".strip())
            if not 0 < len(response.content) <= MAX_BYTES:
                raise Failure("DOWNLOAD_FAILED", "文件为空或超过大小上限")
            return response.content
        raise Failure("DOWNLOAD_FAILED", "跳转次数过多")
    finally:
        session.media_url = None


def hand_off(content):
    """Leave the bytes where Node picks them up. 集成时改用 direct-media 公共层。"""
    directory = data_root() / "media"
    directory.mkdir(parents=True, exist_ok=True)
    for old in directory.glob("*.bin"):
        if old.stat().st_mtime < time.time() - 3600:
            old.unlink(missing_ok=True)
    name = secrets.token_hex(16) + ".bin"
    (directory / name).write_bytes(content)
    return name


async def read(client, data, record):
    """Current state of one submission; the finished file is downloaded on the way."""
    cid = data["externalConversationId"]
    result = dict(externalConversationId=cid, kind=record["kind"])
    reply = await newest_reply(client, cid)
    if not reply:
        return dict(result, mediaState="unknown")
    result["turnId"] = reply["rcid"]
    if record["tool"] == "gemini.video":
        url = next((v.url for v in reply["videos"] if v.url), None)
    else:
        url = next((m.mp3_url or m.url for m in reply["media"] if m.mp3_url or m.url), None)
    text = reply["text"].strip()
    if not url:
        if DECLINED.search(text):
            return dict(result, mediaState="failed", notice=text[:500])
        return dict(result, mediaState="generating", **({"notice": text[:500]} if text else {}))
    try:
        content = await download(client.client, url)
    except Failure as exc:
        return dict(result, mediaState="downloadFailed",
                    notice="成片已生成，下载失败：" + exc.error["message"])
    except Exception:  # transport errors may carry signed URLs; keep them out
        return dict(result, mediaState="downloadFailed", notice="成片已生成，下载连接失败")
    if content is None:
        return dict(result, mediaState="generating")
    return dict(result, mediaState="completed", file=hand_off(content))
