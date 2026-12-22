"""Deep research on one bound conversation: plan, confirm, read.

Each worker process performs at most one of these steps. Only `plan` and `confirm` send
a message; `read` is free, never resends, and accepts only conversations this binding
started itself. The vault keeps native identifiers and stages, never report or plan text.
"""

import asyncio
import re
from urllib.parse import urlsplit

from vault import Failure, digest, valid

OPERATIONS = ("plan", "confirm", "read")
# An unanswered confirmation this old was not accepted; the request itself ends after 100 s.
CONFIRM_LAPSE_MS = 10 * 60_000
MARKER = re.compile(r"\[cite:\s*([\d,\s]+)\]")


def confirm_key(request_id):
    return digest("research-confirm\0" + request_id)


def validate(data, state):
    """Return the stored research record, or None for a new plan."""
    bad = Failure("INVALID_REQUEST", "Invalid research request.")
    if not isinstance(data, dict) or data.get("operation") not in OPERATIONS:
        raise bad
    op, cid = data["operation"], data.get("externalConversationId")
    records = state.get("research", {})
    if op == "plan":
        if not all(valid(data.get(k)) for k in ("prompt", "requestId")) or any(
                data.get(k) is not None for k in ("externalConversationId", "expectedTurnId")):
            raise bad
    elif not valid(cid) or data.get("prompt") is not None:
        raise bad
    elif cid not in records:
        # Never a general history reader.
        raise Failure("TURN_MISMATCH", "Conversation was not started by this binding.")
    if op == "read":
        return records[cid]
    if op == "confirm" and not all(valid(data.get(k)) for k in ("requestId", "expectedTurnId")):
        raise bad
    if state["pending"]:
        raise Failure("PENDING", "Prior submission is unresolved.", "unknown")
    if op == "plan":
        if digest(data["requestId"]) in state["requests"]:
            raise Failure("DUPLICATE", "Request already submitted.", "unknown")
        return None
    record = records[cid]
    if confirm_key(data["requestId"]) in state["requests"]:
        raise Failure("DUPLICATE", "Research already confirmed.", "unknown")
    if (record["stage"] != "planned" or record["key"] != digest(data["requestId"])
            or record["planTurn"] != data["expectedTurnId"]):
        raise Failure("TURN_MISMATCH", "Research plan does not match this binding.")
    return record


def plan_text(plan):
    lines = [plan.get("title"), *(f"{n}. {step}" for n, step in enumerate(plan.get("steps") or [], 1)),
             plan.get("eta_text")]
    return "\n".join(line for line in lines if line) or plan.get("response_text") or ""


def report(document):
    """Report body plus sources and the text spans its [cite: N] markers support."""
    text = document["content"]
    sources = {}
    for item in document["sources"]:
        try:
            url = urlsplit(item["url"])
            if (url.scheme not in ("http", "https") or not url.hostname or url.username
                    or url.password or len(item["url"]) > 4096):
                continue
        except ValueError:
            continue
        title = item.get("title")
        sources[str(item["id"])] = dict(sourceId=str(item["id"]), url=item["url"],
                                        title=title if valid(title) else url.hostname)
    citations, seen, end = [], set(), 0
    for marker in MARKER.finditer(text):
        line = text[max(end, text.rfind("\n", 0, marker.start()) + 1):marker.start()].strip()
        end = marker.end()
        span = line if valid(line) else marker.group(0)
        for number in re.findall(r"\d+", marker.group(1)):
            if number in sources and (number, span) not in seen and len(citations) < 10_000:
                seen.add((number, span))
                citations.append(dict(sourceId=number, answerSpan=span))
    return dict(reportText=text, title=document.get("title"), sources=list(sources.values()),
                citations=citations)


def settle(state, record):
    """The submission outcome is known, so it no longer blocks the account."""
    key = record["confirmKey"] if record["stage"] == "confirming" else record["key"]
    state["requests"][key] = True
    if state["pending"] == key:
        state["pending"] = None


def observe(state, cid, record, turns, now):
    """Derive the research state from its conversation, updating the stored record."""
    if not turns:
        return dict(researchState="planning" if record["stage"] == "planning" else "unknown")
    newest = turns[0]
    planned = next((t for t in turns if t["plan"] and record["planTurn"] in (None, t["rcid"])), None)
    result = dict(turnId=newest["rcid"])
    if planned:
        result.update(planId=planned["rcid"], planText=plan_text(planned["plan"]))
    done = next((t for t in turns if t["document"] and t["document"]["content"].strip()), None)

    if done:
        settle(state, record)
        record["stage"] = "completed"
        if state["chats"].get(cid, [None] * 3)[2] != newest["rcid"]:
            same = record["metadata"][2] == newest["rcid"]
            state["chats"][cid] = list(record["metadata"]) if same else [
                cid, newest["rid"], newest["rcid"], *([None] * 6), ""]
        return dict(result, researchState="completed", **report(done["document"]))

    if record["stage"] == "planning":
        if planned:
            settle(state, record)
            record.update(stage="planned", planTurn=planned["rcid"],
                          confirm=planned["plan"].get("confirm_prompt") or "Start research",
                          metadata=[cid, planned["rid"], planned["rcid"], *([None] * 6), ""])
            return dict(result, researchState="awaitingConfirmation")
        if newest["finished"]:
            settle(state, record)
            record["stage"] = "failed"
        else:
            return dict(result, researchState="planning")
    if record["stage"] == "failed":
        return dict(result, researchState="failed", notice=newest["text"][:2000])
    if record["stage"] == "planned":
        return dict(result, researchState="awaitingConfirmation")

    if newest["rcid"] == record["planTurn"]:
        # Confirmation sent, nothing new in the conversation yet.
        if record["stage"] == "confirming" and now - record["sentAt"] > CONFIRM_LAPSE_MS:
            settle(state, record)
            record["stage"] = "lapsed"
        return dict(result, researchState="failed" if record["stage"] == "lapsed" else "unknown")
    settle(state, record)
    record["stage"] = "confirmed"
    later = turns[:next((i for i, t in enumerate(turns) if t["rcid"] == record["planTurn"]), len(turns))]
    if any(t["document"] or not t["finished"] for t in later):
        return dict(result, researchState="researching")
    return dict(result, researchState="unknown", notice=newest["text"][:2000])


async def read(client, vault, state, data, record, now):
    from sdk_bridge import read_turns

    cid = data["externalConversationId"]
    turns = await read_turns(client, cid)
    result = observe(state, cid, record, turns, now())
    vault.save(state)
    return dict(result, externalConversationId=cid)


async def submit(client, vault, state, data, record, model, gate, now):
    """Send exactly one message. `gate` performs the shared quota and binding checks."""
    from sdk_bridge import send_once

    planning = record is None
    key = digest(data["requestId"]) if planning else confirm_key(data["requestId"])
    chat = client.start_chat(metadata=None if planning else record["metadata"], model=model)

    def mark():
        # Runs right before the POST, in the same save as the pending marker.
        if not planning:
            record.update(stage="confirming", confirmKey=key, sentAt=now())

    check = await gate(key, mark)
    records = state.get("research", {})
    taken = {*records, *state["chats"]} if planning else set()

    def remember(cid):
        if not planning:
            record["stage"] = "confirmed"  # Google began to answer the confirmation
        elif cid in taken:
            return False
        else:
            state["research"] = records
            records[cid] = dict(key=key, stage="planning", planTurn=None, model=data.get("model", "Auto"),
                                metadata=[cid, "", "", *([None] * 6), ""])

    check.record = remember
    try:
        output = await send_once(client, chat, data["prompt"] if planning else record["confirm"],
                                 check, deep_research=True)
        if not check.started:
            raise ValueError
        cid, rid, turn = chat.metadata[:3]
        if (not all(valid(v) for v in (cid, rid, turn)) or output.rcid != turn
                or cid in taken
                or (not planning and (cid != data["externalConversationId"] or turn == record["planTurn"]))):
            raise ValueError
    except (Exception, asyncio.CancelledError) as exc:
        if not check.started:
            raise
        if isinstance(exc, Failure) and exc.error["code"] == "QUOTA_EXHAUSTED":
            # Google explicitly refused this turn, so nothing is running remotely.
            state["requests"][key] = True
            state["pending"] = None
            if not planning:
                record["stage"] = "lapsed"
            vault.save(state)
            raise
        cid = client.observed_cid or chat.cid if planning else data["externalConversationId"]
        if not valid(cid) or cid in taken:
            raise Failure("UNCERTAIN", "Research outcome unknown. Do not resend.", "unknown") from None
        # Conversation known: leave the pending marker and let `read` decide.
        if planning:
            remember(cid)
        vault.save(state)
        return dict(externalConversationId=cid, researchState="planning" if planning
                    else "researching" if check.open else "unknown")

    if planning:
        plan = output.deep_research_plan
        state["research"] = records
        records[cid] = record = dict(
            key=key, stage="planned" if plan else "failed", planTurn=turn, metadata=list(chat.metadata),
            model=data.get("model", "Auto"), confirm=(plan and plan.confirm_prompt) or "Start research")
        settle(state, record)
        vault.save(state)
        result = dict(externalConversationId=cid, turnId=turn)
        if not plan:  # e.g. a clarifying question or a refusal in plain text
            return dict(result, researchState="failed", notice=output.text[:2000])
        return dict(result, researchState="awaitingConfirmation", planId=turn,
                    planText=plan_text(plan.model_dump()))
    settle(state, record)
    record.update(stage="confirmed", metadata=list(chat.metadata))
    vault.save(state)
    return dict(externalConversationId=cid, turnId=turn, researchState="researching")
