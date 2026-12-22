"""Delete conversations this service opened. See docs/cleanup.md.

Node decides which ones from the service's records. Nothing here lists, searches or guesses:
every ID arrives in the request. Each is read before and after, and no message is sent.
"""

import asyncio
import re
from contextlib import suppress

from longrun.common import at, history, rpc
from vault import Failure, valid

CONVERSATION = re.compile(r"c_[A-Za-z0-9_-]{1,128}")
BATCH = 10
SETTLE = 1.5  # seconds between the deletion and reading it back
TURNS = 50


def validate(data):
    items = data.get("conversations") if isinstance(data, dict) else None
    if (not isinstance(data, dict) or data.get("operation") != "delete" or not isinstance(items, list)
            or not 1 <= len(items) <= BATCH or not all(
                isinstance(item, dict) and isinstance(item.get("id"), str)
                and CONVERSATION.fullmatch(item["id"]) and isinstance(item.get("turnIds"), list)
                and all(valid(turn) for turn in item["turnIds"]) for item in items)):
        raise Failure("INVALID_REQUEST", "Invalid cleanup request.")
    return items


def has_report(turn):
    from gemini_webapi.utils import extract_deep_research_document

    candidate = at(turn, 3, 0, 0)
    return bool(candidate and extract_deep_research_document(candidate))


def all_ours(state, cid, turns, turn_ids):
    """Whether the service produced every turn. Reading a conversation back proves nothing
    about who wrote its latest turn, so the vault's chat metadata is not used.
    """
    known = set(turn_ids)
    report = None
    record = state.get("research", {}).get(cid)
    if record and record.get("stage") in ("confirmed", "completed"):
        known.update((record.get("planTurn"), record["metadata"][2]))  # from the two messages
        # Google adds the report for the confirmed research. Only the first one is ours.
        report = next((turn for turn in reversed(turns) if has_report(turn)), None)
    # Turns of the audio overviews this service asked for.
    audio = {rid for rid, entry in state.get("podcasts", {}).items() if entry.get("cid") == cid}
    return all(at(turn, 3, 0, 0, 0) in known or at(turn, 0, 1) in audio or turn is report
               for turn in turns)


async def read(client, cid):
    """Turns, newest first. An empty answer is asked twice before it counts."""
    turns = await history(client, cid, TURNS)
    if not turns:
        await asyncio.sleep(SETTLE)
        turns = await history(client, cid, TURNS)
    return turns


async def remove(client, state, item):
    cid = item["id"]
    try:
        turns = await read(client, cid)
    except Exception:
        return "unreadable"
    if not turns:
        # Gone after an earlier deletion request means that request took effect.
        return "deleted" if item.get("attempted") is True else "unreadable"
    # A single turn is the one that opened the conversation. With more, someone may have gone
    # on talking there on the web, and that content is theirs.
    if len(turns) > 1 and (len(turns) >= TURNS or not all_ours(state, cid, turns, item["turnIds"])):
        return "changed"
    # The web client's two calls, once each. The read-back decides what happened.
    with suppress(Exception):
        await rpc(client, "GzXR5e", [cid])
    with suppress(Exception):
        await rpc(client, "qWymEb", [cid, [1, None, 0, 1]])
    await asyncio.sleep(SETTLE)
    try:
        return "stillPresent" if await read(client, cid) else "deleted"
    except Exception:
        return "unconfirmed"


async def run(client, state, items):
    return dict(conversations=[dict(id=item["id"], status=await remove(client, state, item))
                               for item in items])
