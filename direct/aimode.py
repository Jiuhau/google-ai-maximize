"""Google AI Mode worker: one request per process. Asking is not written yet; reading is in aimode_read.py.

src/aimode.js runs it as `python -I direct/aimode.py`, the same way as direct/aistudio.py:

stdin   one JSON line: {"accountId": "<alias>", "action": "search", "query": "..."}
        or {"accountId": "<alias>", "action": "get", "conversationId": "..."}, which only reads
        (aimode_read.py): no question, no "submitted" line, result as below plus "conversationId",
        "title", "createdAt", and "turns" when there is more than one
stdout  optionally {"event":"submitted"} on a line of its own, written just before the query leaves
        this machine and never for a request that is not sent; then one reply line, either
        {"ok": true, "result": {"text": "...", "sources": [{"title": "...", "url": "https://..."}],
                                "model": "..."}}          model only when Google says which one
        {"ok": false, "error": {"code": "...", "message": "...", "retryable": false,
                                "remoteState": "notStarted" | "completed" | "unknown"}}
        An allowance that is used up is QUOTA_EXHAUSTED, with "partial": true in the error when
        part of an answer came all the same. A human check or "unusual traffic" page is
        VERIFICATION_REQUIRED, which rests the whole pool: never click or retry it here.
environment  GAM_HOME, GAM_PROXY and the usual proxy variables. stderr is not read.

The account's saved session and dedicated browser are reached through vault.Vault(accountId), under
its lock, as in the other workers. Nothing here is ever sent a second time.
"""

import json
import os
import sys
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vault import Failure, valid


def search(request, announce):
    """Ask AI Mode `request["query"]` on the account `request["accountId"]`.

    Call `announce()` once, just before sending; return the "result" of the reply, or raise
    Failure(code, message, remoteState).
    """
    raise Failure("NOT_IMPLEMENTED", "AI Mode 的传输层还没有接。")


def read(request):
    from aimode_read import get
    from vault import Vault

    return get(Vault(request["accountId"]), request["conversationId"])


def handle(request, announce):
    if (isinstance(request, dict) and request.get("action") == "get"
            and valid(request.get("conversationId")) and valid(request.get("accountId"))):
        return read(request)
    if not (isinstance(request, dict) and request.get("action") == "search"
            and valid(request.get("query")) and valid(request.get("accountId"))):
        raise Failure("INVALID_REQUEST", "Invalid AI Mode request.")
    return search(request, announce)


def process(request, announce=lambda: None):
    sent = False

    def mark():
        nonlocal sent
        sent = True
        announce()

    try:
        return {"ok": True, "result": handle(request, mark)}
    except Failure as exc:
        return {"ok": False, "error": exc.error}
    except Exception:
        state = "unknown" if sent else "notStarted"
        return {"ok": False, "error": Failure("WORKER_ERROR", "AI Mode worker failed.", state).error}


def main():
    # Third-party code must not write into the reply.
    out = os.dup(1)
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    try:
        request = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
    except Exception:
        request = None
    reply = process(request, lambda: os.write(out, b'{"event":"submitted"}\n'))
    with os.fdopen(out, "wb") as stream:
        stream.write(json.dumps(reply, ensure_ascii=False).encode() + b"\n")


if __name__ == "__main__":
    main()
