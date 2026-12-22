"""Shared pieces: free batchexecute calls, history reads and the single generation send."""

import asyncio
import json

import media
from vault import Failure, digest, valid


def bad(message="Invalid task request."):
    return Failure("INVALID_REQUEST", message)


def foreign():
    # Never a general reader of the account's conversations.
    return Failure("TURN_MISMATCH", "Object was not started by this binding.")


def uncertain():
    return Failure("UNCERTAIN", "Outcome unknown. Do not resend.", "unknown")


def check_new(data, state):
    """Guards for every operation that changes something remotely."""
    if not valid(data.get("requestId")):
        raise bad()
    if state["pending"]:
        raise Failure("PENDING", "Prior submission is unresolved.", "unknown")
    if digest(data["requestId"]) in state["requests"]:
        raise Failure("DUPLICATE", "Request already submitted.", "unknown")


def settle(state, key):
    state["requests"][key] = True
    if state["pending"] == key:
        state["pending"] = None


def at(value, *path):
    """value[path[0]][path[1]]... or None."""
    for index in path:
        if isinstance(value, list) and isinstance(index, int) and 0 <= index < len(value):
            value = value[index]
        elif isinstance(value, dict) and str(index) in value:
            value = value[str(index)]
        else:
            return None
    return value


def web_model(models, number):
    """The account's model whose header selects one web mode (auto 6, task mode 1).

    Tool modes are refused without the matching model header.
    """
    for model in models.values():
        if model.model_number == number:
            return model
    raise Failure("MODEL_UNAVAILABLE", "The web model for this mode is not available.")


async def rpc(client, rpcid, payload, source_path="/app"):
    """One batchexecute call with no SDK retry. None means Google returned no body."""
    from gemini_webapi import GeminiClient
    from gemini_webapi.types import RPCData
    from gemini_webapi.utils import extract_json_from_response

    # Several of these RPC ids are newer than the SDK's enum, hence model_construct.
    request = RPCData.model_construct(
        rpcid=rpcid, identifier="generic",
        payload=json.dumps(payload, ensure_ascii=False, separators=(",", ":")))
    async with asyncio.timeout(60):
        reply = await GeminiClient._batch_execute.__wrapped__(
            client, [request], source_path=source_path, close_on_error=False, allow_redirects=False)
    rows = [row for row in extract_json_from_response(reply.text)
            if isinstance(row, list) and len(row) > 2 and row[1] == rpcid]
    if len(rows) != 1:
        raise ValueError("Missing RPC response")
    return json.loads(rows[0][2]) if rows[0][2] else None


async def history(client, cid, limit=10):
    """Native turns of one known conversation, newest first."""
    body = await rpc(client, "hNvQHb", [cid, limit, None, 1, [0], [4], None, 1])
    turns = at(body, 0) or []
    if any(at(turn, 0, 0) != cid for turn in turns):
        raise ValueError("Unexpected conversation")
    return turns


async def send(ctx, chat, prompt, check, rewrite, timeout):
    """Send exactly one message. Returns (output, cid); output is None when the reply was lost.

    Raises only when nothing was submitted or Google explicitly refused.
    """
    from sdk_bridge import send_once

    client = ctx.client
    session = client.client  # the SDK drops its own reference when it closes on an error
    seen = media.track_conversation(chat)
    session.rewrite = rewrite

    async def keep_open(delay=0):
        """The SDK closes itself on an unfinished reply; the read-back still needs the session."""

    client.close = keep_open
    try:
        output = await send_once(client, chat, prompt, check, timeout=timeout, idle=timeout,
                                 definite_refusal=True)
        if not check.started:
            raise ValueError("Request was not sent")
    except (Exception, asyncio.CancelledError) as exc:
        if not check.started:
            raise
        if isinstance(exc, Failure) and exc.error["code"] == "QUOTA_EXHAUSTED":
            if ctx.state["pending"]:  # otherwise settled when the conversation opened
                settle(ctx.state, ctx.state["pending"])
            ctx.vault.save(ctx.state)
            raise
        output = None
    finally:
        session.rewrite = None
        del client.close
    cid = client.observed_cid or (seen[0] if seen else chat.cid)
    return output, cid if valid(cid) else None
