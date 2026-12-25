"""Search answers and file analysis: one chat turn each, sharing chat's submission guards.

Both consume the ordinary conversation quota. The caller reads the file; this module only
accepts its bytes and never opens a path. The vault keeps the file digest, never content.
"""

import base64
import binascii
import hashlib
import re
from urllib.parse import urlsplit

import attachments
from research import report
from vault import Failure, valid

# The web client's "在 Google 上搜索" tool, for inner[49] (see media.web_tool). Seen 2026-12-23:
# the web stores it as the turn's tool, in the same slot where Canvas stores its own 2.
SEARCH_TOOL = 13
LIMITS = {".txt": 64 * 1024, ".pdf": 4 * 1024 * 1024, ".png": 4 * 1024 * 1024}
SIGNATURES = {".pdf": b"%PDF-", ".png": b"\x89PNG\r\n\x1a\n"}
NAME = re.compile(r"[^\W_][\w .-]{0,110}(\.txt|\.pdf|\.png)", re.IGNORECASE)


def invalid():
    return Failure("INVALID_REQUEST", "Invalid search or analysis request.")


def validate_search(data, state, validate_chat):
    if not isinstance(data, dict) or data.get("operation") != "search" or "file" in data:
        raise invalid()
    if data.get("externalConversationId") is not None or data.get("expectedTurnId") is not None:
        raise invalid()
    return validate_chat(dict(data, operation="new"), state)


def decode(file):
    try:
        name = file["name"]
        extension = NAME.fullmatch(name).group(1).lower()
        if len(file["data"]) > LIMITS[extension] * 4 // 3 + 4:
            raise invalid()
        content = base64.b64decode(file["data"], validate=True)
        if (not 0 < len(content) <= LIMITS[extension]
                or not content.startswith(SIGNATURES.get(extension, b""))):
            raise invalid()
        if extension == ".txt" and (b"\0" in content or not content.decode("utf-8").strip()):
            raise invalid()
    except (AttributeError, KeyError, TypeError, ValueError, binascii.Error):
        raise invalid() from None
    return name, content, hashlib.sha256(content).hexdigest()


def validate_analyze(data, state, validate_chat):
    if not isinstance(data, dict) or data.get("operation") not in ("analyze", "followUp"):
        raise invalid()
    attachment = decode(data.get("file"))
    return analysis_turn(data, state, validate_chat, attachment[2]), attachment


def validate_bundle(data, state, validate_chat, stage):
    """Several files, or one of the wider types, already staged: (paths, None, digest)."""
    if data.get("operation") not in ("analyze", "followUp") or "file" in data:
        raise invalid()
    paths, digest = attachments.staged(stage, data["files"])
    return analysis_turn(data, state, validate_chat, digest), (paths, None, digest)


def analysis_turn(data, state, validate_chat, digest):
    follow = data["operation"] == "followUp"
    previous = validate_chat(dict(data, operation="continue" if follow else "new"), state)
    # A follow-up stays inside an analysis this binding started, with the same original file.
    cid = data.get("externalConversationId")
    if follow and (not valid(cid) or state.get("analyses", {}).get(cid) != digest):
        raise Failure("TURN_MISMATCH", "Analysis conversation or file does not match this binding.")
    return previous


def remember(digest):
    def record(state, cid, output, candidate):
        state.setdefault("analyses", {})[cid] = digest
        return {}
    return record


def at(node, *path):
    for index in path:
        if not isinstance(node, list) or len(node) <= index:
            return None
        node = node[index]
    return node


def listed(node):
    return node if isinstance(node, list) else []


def grounding(state, cid, output, candidate):
    """Source links the reply itself published. An empty list is a normal reply.

    Gemini Apps publishes them in places SDK 2.1.1 does not read (observed 2026-12-22):
    candidate[2][1] ties a span of the answer to the pages backing it, and
    candidate[37][1][n][7] lists the pages a search step visited.
    """
    sources, citations = {}, []

    def source(url, title):
        try:
            parts = urlsplit(url)
            if (parts.scheme not in ("http", "https") or not parts.hostname or parts.username
                    or parts.password or len(url) > 4096):
                return None
        except (TypeError, ValueError, AttributeError):
            return None
        return sources.setdefault(url, dict(sourceId=str(len(sources) + 1), url=url,
                                            title=title if valid(title) else parts.hostname))["sourceId"]

    def cite(number, span):
        item = dict(sourceId=number, answerSpan=span)
        if number and valid(span) and span in output.text and item not in citations:
            citations.append(item)

    for entry in listed(at(candidate, 2, 1)):
        for page in listed(at(entry, 2)):
            cite(source(at(page, 0), at(page, 1)), at(entry, 0, 0))
    try:  # the other observed form: [cite: N] markers
        marked = report(dict(content=output.text, sources=[
            item.model_dump() for item in output.candidates[output.chosen].citations]))
    except Exception:
        marked = dict(sources=[], citations=[])
    numbers = {item["sourceId"]: source(item["url"], item["title"]) for item in marked["sources"]}
    for item in marked["citations"]:
        cite(numbers[item["sourceId"]], item["answerSpan"])
    if not sources:  # visited pages only: links without any claim about the answer
        for step in listed(at(candidate, 37, 1)):
            for page in listed(at(step, 7)):
                source(at(page, 1), at(page, 2))
    return dict(sources=list(sources.values())[:50], citations=citations[:200])
