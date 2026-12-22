"""Search answers and file analysis: one chat turn each, sharing chat's submission guards.

Both consume the ordinary conversation quota. The caller reads the file; this module only
accepts its bytes and never opens a path. The vault keeps the file digest, never content.
"""

import base64
import binascii
import hashlib
import re

from research import report
from vault import Failure, valid

TIMEOUT = 180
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
    follow = data["operation"] == "followUp"
    previous = validate_chat(dict(data, operation="continue" if follow else "new"), state)
    # A follow-up stays inside an analysis this binding started, with the same original file.
    cid = data.get("externalConversationId")
    if follow and (not valid(cid) or state.get("analyses", {}).get(cid) != attachment[2]):
        raise Failure("TURN_MISMATCH", "Analysis conversation or file does not match this binding.")
    return previous, attachment


def remember(digest):
    def record(state, cid, output):
        state.setdefault("analyses", {})[cid] = digest
        return {}
    return record


def grounding(state, cid, output):
    """Source links the reply itself published. An empty list is a normal reply."""
    try:
        found = report(dict(content=output.text, sources=[
            item.model_dump() for item in output.candidates[output.chosen].citations]))
    except Exception:
        return dict(sources=[], citations=[])
    return dict(sources=found["sources"], citations=found["citations"])
