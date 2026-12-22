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
TURNS = 20


def validate(data):
    items = data.get("conversations") if isinstance(data, dict) else None
    if (not isinstance(data, dict) or data.get("operation") != "delete" or not isinstance(items, list)
            or not 1 <= len(items) <= BATCH or not all(
                isinstance(item, dict) and isinstance(item.get("id"), str)
                and CONVERSATION.fullmatch(item["id"]) and isinstance(item.get("turnIds"), list)
                and all(valid(turn) for turn in item["turnIds"]) for item in items)):
        raise Failure("INVALID_REQUEST", "Invalid cleanup request.")
    return items


def known_turns(state, cid, turn_ids):
    """Reply IDs the service produced in this conversation: its records and the vault's."""
    known = set(turn_ids)
    chat = state["chats"].get(cid)
    if chat:
        known.add(chat[2])
    record = state.get("research", {}).get(cid)
    if record:
        known.update((record.get("planTurn"), record["metadata"][2]))
    return {turn for turn in known if valid(turn)}


async def remove(client, state, item):
    cid = item["id"]
    try:
        turns = await history(client, cid, TURNS)
    except Exception:
        return "unreadable"
    if not turns:
        # Empty after an earlier deletion request means that request took effect.
        return "deleted" if item.get("attempted") is True else "unreadable"
    # More than the opening turn, ending in a reply the service never saw: someone
    # went on talking there, and that content is theirs.
    if len(turns) > 1 and at(turns[0], 3, 0, 0, 0) not in known_turns(state, cid, item["turnIds"]):
        return "changed"
    # The web client's two calls, once each. The read-back decides what happened.
    with suppress(Exception):
        await rpc(client, "GzXR5e", [cid])
    with suppress(Exception):
        await rpc(client, "qWymEb", [cid, [1, None, 0, 1]])
    await asyncio.sleep(SETTLE)
    try:
        return "stillPresent" if await history(client, cid, 1) else "deleted"
    except Exception:
        return "unconfirmed"


async def run(client, state, items):
    return dict(conversations=[dict(id=item["id"], status=await remove(client, state, item))
                               for item in items])
