"""Find out what became of a submission whose outcome is unknown. See docs/accounts.md.

Read-only on Google's side: it lists recent conversations by time, reads the ones that could
hold the submission and compares the message with the one this service sent. Conversations
that do not match are dropped at once; nothing about them is returned or kept.
"""

import asyncio
from types import SimpleNamespace

import ask
import features
import media
import research
from longrun import agent, podcast, schedule
from longrun.common import at, rpc
from vault import Failure, digest, valid

SKEW = 60  # seconds Google's clock may differ from ours
PAGE, PAGES = 30, 5
READS = 12  # conversations looked into per check
TURNS = 10
NEAR = 60  # a new conversation this soon after the submission is suspicious even if its text differs
# After this long nothing is still being generated: a reply is judged by what it holds.
OVER = 30 * 60
CHANGES = ("update", "pause", "resume", "delete")
ACTIONS = ("chat", "search", "analyze", "research", "agent", "podcast", "schedule", *features.ACTIONS)


def validate(data):
    request = data.get("request") if isinstance(data, dict) else None
    if (not isinstance(request, dict) or data.get("operation") not in ("read", "release")
            or not valid(request.get("requestId"))
            or data["operation"] == "read" and (
                data.get("action") not in ACTIONS or type(data.get("attemptedAt")) is not int
                or data.get("externalConversationId") is not None and not valid(data["externalConversationId"]))):
        raise Failure("INVALID_REQUEST", "Invalid reconciliation request.")


def keys(request_id):
    return digest(request_id), research.confirm_key(request_id)


def settle(state, request_id):
    """The outcome is known, so the submission stops blocking the account. It is never sent again."""
    key, confirm = keys(request_id)
    state["requests"][key] = True
    if state["pending"] in (key, confirm):
        if state["pending"] == confirm:
            state["requests"][confirm] = True
        state["pending"] = None


def release(vault, state, request_id, confirmed=False):
    """After a person (`confirmed`) or repeated complete checks established the outcome. Local only.

    A person looked at the whole account, so that also clears a marker left by an older request.
    """
    settle(state, request_id)
    if confirmed and state["pending"]:
        state["requests"][state["pending"]] = True
        state["pending"] = None
    record = state.get("scheduleCreate")
    if record and record["key"] == digest(request_id):
        del state["scheduleCreate"]
    vault.save(state)
    return dict(outcome="released")


def message(action, request):
    """The text of the message as the submission sent it."""
    if action in features.ACTIONS:
        return features.ACTIONS[action].prompt(request)
    if action == "podcast":
        return podcast.PROMPT
    return request["prompt"] + (agent.GUARD if action == "agent" else "")


def same(sent, stored):
    return isinstance(stored, str) and " ".join(sent.split()) == " ".join(stored.split())


async def turns_of(client, cid):
    """Native turns, newest first, in the layout the feature readers expect."""
    body = await rpc(client, "hNvQHb", [cid, TURNS, None, 1, [1], [4], None, 1])
    turns = at(body, 0) or []
    if any(at(turn, 0, 0) != cid for turn in turns):
        raise ValueError("Unexpected conversation")
    return turns


async def recent(client, since):
    """IDs of conversations active since then, and whether the list reached back that far."""
    found = []
    for pinned in (1, 0):
        token, last = None, None
        for _ in range(PAGES):
            body = await rpc(client, "MaZiqc", [PAGE, token, [pinned, None, 1]])
            if not isinstance(body, list):
                raise ValueError("Missing conversation list")
            rows = [(at(row, 0), at(row, 5, 0)) for row in at(body, 2) or []]
            if not all(valid(cid) and type(stamp) is int for cid, stamp in rows):
                raise ValueError("Unexpected conversation list")
            found += [row for row in rows if row[1] >= since and row not in found]
            token, previous, last = at(body, 1), last, rows
            if not rows or not valid(token) or rows[-1][1] < since:
                break
            if rows == previous:
                return found, False
        else:
            return found, False
    return found, True


async def locate(ctx, data, sent, settled):
    """(conversation, turn, whether the search was complete). No turn means no trace of it."""
    state, age = ctx.state, data["age"]
    since = data["attemptedAt"] / 1000 - SKEW
    key = digest(ctx.data["requestId"])
    # Settled before, but the answer never reached the service: the record names the conversation.
    own = next((cid for cid, item in state.get("media", {}).items() if item.get("key") == key), None) \
        or next((cid for cid, owner in state.get("opened", {}).items() if owner == key), None)
    cid, complete = data.get("externalConversationId") or own, True
    if cid:
        cids = [cid]
    else:
        found, complete = await recent(ctx.client, since)
        # Conversations of other submissions. A settled one may already be on record itself.
        known = set() if settled else {
            *(cid for kind in ("chats", "media", "research", "agents", "opened") for cid in state.get(kind, {})),
            *(entry.get("cid") for entry in state.get("podcasts", {}).values())}
        found = sorted((row for row in found if row[0] not in known), key=lambda row: row[1])
        complete = complete and len(found) <= READS
        cids = [cid for cid, _ in found[:READS]]
    hits, near = [], False
    # A continued conversation: what stood there before the message is not its answer, even if the
    # same words were sent moments earlier.
    expected = ctx.data.get("expectedTurnId")
    asked = set(state.get("podcasts", {})) if not settled else set()
    for cid in cids:
        stored = turns = await turns_of(ctx.client, cid)
        older = next((i for i, turn in enumerate(turns) if expected and at(turn, 3, 0, 0, 0) == expected), None)
        if older is not None:
            turns = turns[:older]
        elif expected:
            complete = False
        turns = [turn for turn in turns if at(turn, 0, 1) not in asked]
        if not stored and age < 2 * OVER:
            complete = False  # Google stores a turn only once it is over
        if older is None and len(stored) == TURNS and (at(stored[-1], 4, 0) or 0) >= since:
            complete = False
        for turn in turns:
            stamp = at(turn, 4, 0) or since
            if stamp >= since and same(sent, at(turn, 2, 0, 0)):
                hits.append((cid, turn))
            elif -5 <= stamp - data["attemptedAt"] / 1000 <= NEAR:
                near = True
    if len(hits) > 1:
        raise Failure("AMBIGUOUS", "Several conversations match.")
    if near and not hits:
        # Should Google ever store the text differently, "no trace" would be wrong. A person decides.
        raise Failure("LOOKALIKE", "Another message was sent at the same moment.")
    return (*hits[0], True) if hits else (None, None, complete)


async def created_schedule(ctx, record):
    """A creation is decided by the scheduled list alone. Nothing is corrected here."""
    tasks = [task for task in await schedule.listing(ctx.client) if task[0] not in record["before"]]
    if record.get("cid"):
        tasks = [task for task in tasks if at(task, 11) == record["cid"]]
    elif record.get("when"):
        # Google may have used another time zone, which only the live request corrects.
        timed = [task for task in tasks if at(task, 13, 0) == record["when"]["epoch"]]
        if tasks and not timed:
            raise Failure("LOOKALIKE", "A new scheduled task has another time.")
        tasks = timed
    elif tasks:
        # A repeat rule leaves no next-run stamp, so nothing tells these apart.
        raise Failure("AMBIGUOUS", "A new scheduled task cannot be identified.")
    if len(tasks) > 1:
        raise Failure("AMBIGUOUS", "Several scheduled tasks match.")
    return tasks[0] if tasks else None


async def run(ctx, data, now):
    client, vault, state, request = ctx.client, ctx.vault, ctx.state, ctx.data
    action, request_id = data["action"], request["requestId"]
    key, confirm = keys(request_id)
    settled = key in state["requests"] and state["pending"] not in (key, confirm)
    records = state.get("research", {})
    record = next(((cid, item) for cid, item in records.items() if item["key"] == key), None)
    if not settled and state["pending"] not in (key, confirm):
        # The marker is written right before the message leaves, so this one never left.
        return dict(outcome="unsent")
    data = dict(data, age=now() / 1000 - data["attemptedAt"] / 1000)

    def finish(reply):
        settle(state, request_id)
        vault.save(state)
        return dict(outcome="done", reply=reply)

    if action == "schedule":
        if request["operation"] in CHANGES:
            current = await schedule.find(client, request["externalId"])
            if not schedule.applied(request, current):
                return dict(outcome="absent", complete=True)
            view = schedule.deleted(request["externalId"]) if current is None else schedule.project(current)
            return finish(dict(view, state="done", taskState=view["state"]))
        pending = state.get("scheduleCreate")
        if not pending or pending["key"] != key:
            return dict(outcome="unclear")
        task = await created_schedule(ctx, pending)
        if task is None:
            return dict(outcome="absent", complete=True)
        view = schedule.project(task)
        del state["scheduleCreate"]
        if not schedule.kept(task, pending):
            return finish(dict(state="mistimed"))
        return finish(dict(view, state="done", taskState=view["state"]))

    if action == "research" and record:
        result = await research.read(client, vault, state, dict(externalConversationId=record[0]), record[1], now)
        # Only this request's own marker: another one may hold the account by now.
        return dict(outcome="running") if state["pending"] in (key, confirm) else dict(outcome="done", reply=result)

    cid, turn, complete = await locate(ctx, data, message(action, request), settled)
    if turn is None:
        return dict(outcome="absent", complete=complete)
    rid, candidate = at(turn, 0, 1), at(turn, 3, 0, 0)
    rcid = at(candidate, 0)
    base = dict(externalConversationId=cid)

    if action == "research":
        state["research"] = records
        records[cid] = dict(key=key, stage="planning", planTurn=None, model=request.get("model", "Auto"),
                            metadata=[cid, "", "", *([None] * 6), ""])
        result = await research.read(client, vault, state, base, records[cid], now)
        return dict(outcome="running") if state["pending"] in (key, confirm) else dict(outcome="done", reply=result)
    if action == "agent":
        # The goal arrived; whatever it still does is read later by its own ID.
        result = await agent.observe(ctx, cid, {})
        state.setdefault("agents", {})[cid] = dict(stage="sent")
        return finish(result)

    over = data["age"] > OVER
    if at(candidate, 8, 0) != 2 and not over and action not in ("music", "video", "podcast"):
        return dict(outcome="running")
    if not valid(rid) or not valid(rcid):
        return finish(None) if over else dict(outcome="running")
    metadata = [cid, rid, rcid, *([None] * 6), ""]
    if action in ("chat", "search", "analyze"):
        parsed = client._parse_candidate(candidate, cid, rid, rcid)
        if not valid(parsed[0]):
            return finish(None)
        reply = dict(base, text=parsed[0], turnId=rcid, model=request.get("model", "Auto"))
        output = SimpleNamespace(text=parsed[0], chosen=0, candidates=[SimpleNamespace(citations=parsed[6])])
        if action == "search":
            reply.update(ask.grounding(state, cid, output, candidate))
        elif action == "analyze":
            state.setdefault("analyses", {})[cid] = request["fileDigest"]
        state["chats"][cid] = metadata
        return finish(reply)

    try:
        if action == "podcast":
            reply = await podcast.deliver(ctx, turn, cid)
        else:
            feature = features.ACTIONS[action]
            native = media.Turn(cid, rid, rcid, [candidate])
            if getattr(feature, "DEFERRED", False):
                reply = dict(base, turnId=rcid, **await media.fetch(feature, ctx, native, feature.meta(request)))
            else:
                reply = await media.deliver(feature, ctx, native, dict(meta=feature.meta(request)))
    except (Exception, asyncio.CancelledError):
        # A request that already gave the account back blocks nothing: the next look tries again.
        if not over or state.get("opened", {}).get(cid) == key:
            raise
        reply = None  # it exists but cannot be fetched; that must not block the account for good
    if action == "podcast":
        if reply is None or podcast.is_audio_turn(turn):
            state.setdefault("podcasts", {})[rid] = dict(cid=cid)
        state["chats"][cid] = metadata
    else:
        state.setdefault("media", {})[cid] = dict(tool=feature.NAME, key=key, meta=feature.meta(request), stage="done")
        if not getattr(feature, "DEFERRED", False):
            state["chats"].setdefault(cid, metadata)
    return finish(reply)
