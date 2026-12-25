"""JSON line worker. Run with the locked external interpreter, one request per process."""

import asyncio
import json
import os
import sys
import time
from datetime import datetime
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import ask
import attachments
import catalog
import cleanup
import features
import longrun
import media
import reconcile
import research
import timing
from vault import Failure, Vault, digest, valid


# Signing in, reading the quota and preparing a request normally take 2-4 s. Together they may
# take this long, then the request ends as not started. Generation has its own limits.
PREPARE = {"probe": 60}
PREPARE_SUBMIT = 90


def read_only(request):
    """Whether this request only looks: it may then run beside the worker holding the account."""
    action, data = request["action"], request.get("input")
    return action == "probe" or (action in ("research", *features.ACTIONS, *longrun.ACTIONS)
                                 and isinstance(data, dict) and data.get("operation") == "read")


# Set once a request of this process has left: from then on an unexpected error is never "not started".
posted = False


def now():
    return time.time_ns() // 1_000_000


async def usage(client, sid):
    try:
        from quota import observe_usage
        result = await observe_usage(client)
        return {key: result[key] for key in (
            "windows", "paidFallbackDisabled", "checkedAt", "expiresAt"
        )}
    except Exception:
        checked = now()
        return dict(windows=[], paidFallbackDisabled=None, checkedAt=checked,
                    expiresAt=checked + 15_000, quotaUnavailable=True)
    finally:
        client.confirm(sid)


def ready(sample):
    instant = now()
    try:
        windows = sample["windows"]
        if (sample["paidFallbackDisabled"] is not True
                or not sample["checkedAt"] <= instant < sample["expiresAt"]
                or len(windows) != 2 or {w["kind"] for w in windows} != {"5h", "week"}):
            return False
        for window in windows:
            value = window["remainingPercent"]
            if type(value) not in (int, float) or not 0 < value <= 100:
                return False
            if "resetAt" in window:
                reset = datetime.fromisoformat(window["resetAt"])
                if reset.tzinfo is None or reset.timestamp() * 1000 <= instant:
                    return False
        return True
    except (KeyError, ValueError, TypeError, OverflowError, OSError):
        return False


def validate_chat(data, state):
    bad = Failure("INVALID_REQUEST", "Invalid chat request.")
    if not isinstance(data, dict) or not all(valid(data.get(k)) for k in ("prompt", "requestId")):
        raise bad
    if state["pending"]:
        raise Failure("PENDING", "Prior submission is unresolved.", "unknown")
    if digest(data["requestId"]) in state["requests"]:
        raise Failure("DUPLICATE", "Request already submitted.", "unknown")
    if data.get("operation") == "new":
        if any(data.get(k) is not None for k in ("externalConversationId", "expectedTurnId")):
            raise bad
        return None
    if data.get("operation") != "continue":
        raise bad
    cid, turn = data.get("externalConversationId"), data.get("expectedTurnId")
    if not valid(cid) or not valid(turn):
        raise bad
    previous = state["chats"].get(cid)
    if not previous or previous[0] != cid or previous[2] != turn:
        raise Failure("TURN_MISMATCH", "Conversation or turn does not match this binding.")
    return previous


async def restore(client, previous, model):
    chat = client.start_chat(metadata=previous, model=model)
    if previous:
        if chat.metadata != previous:
            raise Failure("TURN_MISMATCH", "Could not restore native metadata.")
        history = await chat.read_history(limit=1)
        latest = history.turns[0] if history and history.turns else None
        output = latest.model_output if latest and latest.role == "model" else None
        if (not output or history.cid != chat.cid or output.metadata[:2] != previous[:2]
                or output.rcid != chat.rcid):
            raise Failure("TURN_MISMATCH", "Latest native turn could not be confirmed.")
    return chat


def check_binding(state, expected):
    if not valid(expected) or expected != state["identity"]:
        raise Failure("BINDING_CHANGED", "Account binding changed.")


def select_model(name, models):
    if not valid(name) or (name != "Auto" and name not in models):
        raise Failure("MODEL_UNAVAILABLE", "Model unavailable for this account.")
    return None if name == "Auto" else models[name]


async def dispatch_gate(client, vault, state, expected, key, mark=lambda: None):
    """Check quota now and return the callback that rechecks it right before the POST."""
    sample = await usage(client, state["sid"])
    quota_error = Failure("QUOTA_UNAVAILABLE", "Subscription usage or billing state not ready.")
    if not ready(sample):
        raise quota_error

    def check():
        current = vault.load()
        check_binding(current, expected)
        if current != state:
            raise Failure("BINDING_CHANGED", "Account state changed.")
        client.confirm(current["sid"])
        if not ready(sample):
            raise quota_error

    async def refresh():
        # An upload can outlast the 15 s snapshot. Observe again before generating.
        nonlocal sample
        client.preparing.reschedule(asyncio.get_running_loop().time() + PREPARE_SUBMIT)
        sample = await usage(client, state["sid"])

    def before_post():
        global posted
        # send_message can still perform a read before its POST. Recheck the
        # actual binding and snapshot at the transport boundary, under lock.
        check()
        mark()
        state["pending"] = key
        vault.save(state)
        before_post.started = posted = True
        client.preparing.reschedule(None)

    def opened(cid):
        """Google has the message and named its conversation, so the outcome can always be read.

        The request is on record and never sent again; the account is free for the next one
        while this process receives the rest of the reply.
        """
        if vault.announce is None or before_post.open or not valid(cid) or before_post.record(cid) is False:
            return
        state["requests"][key], state["pending"] = True, None
        # Tells this conversation from one whose submission got lost, see reconcile.locate.
        state.setdefault("opened", {})[cid] = key
        try:
            vault.give_back(state)
        except Exception:  # keep the account until the reply is over, as without this step
            state["pending"], vault.announce = key, None
            del state["requests"][key], state["opened"][cid]
            return
        before_post.open = True
        timing.mark("released")
        vault.announce(cid)

    before_post.started = before_post.open = False
    before_post.record = lambda cid: None  # what a feature must keep to find its conversation again
    before_post.check, before_post.refresh, before_post.opened = check, refresh, opened
    return before_post


async def submit(client, vault, state, data, previous, models, expected,
                 *, attachment=None, paths=None, extra=None, rewrite=None):
    """One conversation turn. `extra` marks search and analysis, which report precise causes.

    `rewrite` switches on a web tool in the request.
    """
    from sdk_bridge import IDLE, TIMEOUT, send_once

    model = data.get("model", "Auto")
    chosen = model != "Auto"
    chat = await restore(client, previous, select_model(model, models) or media.auto_model(models))
    key = digest(data["requestId"])
    before_post = await dispatch_gate(client, vault, state, expected, key)

    if chosen and rewrite is None:
        # In the SDK's own layout, Neon and Carbon answered harmless requests with a canned
        # refusal (Ultra, 2026-12-25). Auto keeps the request it always sent.
        rewrite = media.rewrite_generate(media.web_layout)
    session = client.client  # the SDK drops its own reference when it closes on an error
    try:
        session.rewrite = rewrite
        try:
            output = await send_once(
                client, chat, data["prompt"], before_post,
                # Several files take a while to upload, and Gemini can then stay silent while it goes
                # through them: ten files were cut off at the ordinary 180 s (2026-12-25).
                timeout=TIMEOUT + (attachments.UPLOAD_TIME if paths else 0),
                idle=TIMEOUT + attachments.UPLOAD_TIME if paths else IDLE,
                files=paths or ([attachment[1]] if attachment else None),
                upload_name=attachment[0] if attachment else None, definite_refusal=bool(extra) or chosen)
        finally:
            session.rewrite = None
        if not before_post.started:
            raise ValueError
        cid, rid, turn = chat.metadata[:3]
        if (not all(valid(v) for v in (cid, rid, turn, output.text))
                or output.metadata[:3] != [cid, rid, turn] or output.rcid != turn
                or (previous and (cid != previous[0] or rid == previous[1] or turn == previous[2]))
                or (not previous and cid in state["chats"])):
            raise ValueError
        state["chats"][cid] = chat.metadata
        state["requests"][key] = True
        state["pending"] = None
        candidate = (client.candidates or {}).get(turn)
        more = extra(state, cid, output, candidate) if extra else {}
        if chosen and session.answered_by:
            more["actualModel"] = session.answered_by
        vault.save(state)
        return dict(text=output.text, externalConversationId=cid, turnId=turn, model=model, **more)
    except (Exception, asyncio.CancelledError) as exc:
        if not before_post.started:
            raise
        if (extra or chosen) and isinstance(exc, Failure) and exc.error["code"] == "QUOTA_EXHAUSTED":
            state["requests"][key] = True
            state["pending"] = None
            vault.save(state)
            raise
        # Search and analysis name the cause; the outcome is just as unknown.
        code = "REPLY_LOST" if extra else "UNCERTAIN"
        raise Failure(code, "Generation outcome unknown. Do not resend.", "unknown") from None


async def run(request, announce=None):
    limit = asyncio.timeout(PREPARE.get(request.get("action"), PREPARE_SUBMIT) if isinstance(request, dict) else None)
    try:
        async with limit:
            return await handle(request, limit, announce)
    except TimeoutError:
        if not limit.expired():
            raise
        raise Failure("SDK_TIMEOUT", "Account check timed out. Nothing was submitted.") from None


async def handle(request, limit, announce=None):
    if not isinstance(request, dict) or request.get("action") not in (
            "probe", "chat", "research", "search", "analyze", "delete", "reconcile", *features.ACTIONS, *longrun.ACTIONS):
        raise Failure("INVALID_REQUEST", "Unknown direct action.")
    feature = features.ACTIONS.get(request["action"])
    task = longrun.ACTIONS.get(request["action"])  # podcast, schedule, agent
    vault = Vault(request.get("accountId"))
    shared = request.get("shared") is True
    if shared and not read_only(request):
        raise Failure("INVALID_REQUEST", "Only a read may run beside another worker.")
    with vault.reading() if shared else vault.locked():
        state = vault.load()
        if not shared:  # a shared load has merged the notes without touching them
            vault.absorb(state)
        # Only for messages that open a conversation or confirm a research plan (see direct.js).
        vault.announce = announce if request.get("early") is True else None
        data = request.get("input")
        expected = request.get("expectedIdentity")
        if request["action"] != "probe":
            check_binding(state, expected)
            attachment = None
            if request["action"] == "delete":
                removals = cleanup.validate(data)
            elif request["action"] == "reconcile":
                reconcile.validate(data)
                if data["operation"] == "release":
                    return reconcile.release(vault, state, data["request"]["requestId"],
                                             data.get("confirmed") is True)
                stage = media.staging(request.get("stagingDir"))
            elif task:
                task.validate(data, state)
                # Only the podcast writes a file; the others get no directory.
                stage = media.staging(request.get("stagingDir")) if task is longrun.ACTIONS["podcast"] else None
            elif feature:
                previous = media.validate(feature, data, state)
                stage = media.staging(request.get("stagingDir"))
            elif request["action"] == "chat":
                previous = validate_chat(data, state)
            elif request["action"] == "research":
                previous = research.validate(data, state)
            elif request["action"] == "search":
                previous = ask.validate_search(data, state, validate_chat)
            elif isinstance(data, dict) and "files" in data:
                previous, attachment = ask.validate_bundle(data, state, validate_chat,
                                                           media.staging(request.get("stagingDir")))
            else:
                previous, attachment = ask.validate_analyze(data, state, validate_chat)
            if data.get("accountId", request["accountId"]) != request["accountId"]:
                raise Failure("BINDING_CHANGED", "Account alias mismatch.")
        from sdk_bridge import authenticated_account
        async with authenticated_account(vault, state) as client:
            client.preparing = limit
            models = {m.model_name: m for m in client.list_models() if m.is_available and m.model_name}
            named = catalog.selectable(client.list_models())  # what a caller may ask for
            if request["action"] == "probe":
                sample = await usage(client, state["sid"])
                return dict(identity=state["identity"], authenticated=True, model="Auto",
                            models=list(named), capabilities={
                                "gemini.chat": ["new", "continue"],
                                "gemini.research": ["run", "followUp", "status", "get"],
                                "gemini.search": ["search"],
                                "gemini.analyze": ["analyze", "followUp"],
                                **features.capabilities(), **longrun.capabilities(),
                            }, **sample)
            if request["action"] in ("delete", "reconcile") or data["operation"] in ("read", "finish"):
                client.preparing.reschedule(None)  # nothing to send; the caller limits the whole read
            if request["action"] == "reconcile":
                context = media.Context(client, vault, state, data["request"], models, expected, stage, None)
                return await reconcile.run(context, data, now)
            if request["action"] == "delete":
                return await cleanup.run(client, state, removals)
            if task or feature:
                context = media.Context(
                    client, vault, state, data, models, expected, stage,
                    lambda key, mark=lambda: None: dispatch_gate(
                        client, vault, state, expected, key, mark))
                return await (task.run(context) if task else media.run(feature, context, previous))
            if request["action"] == "research":
                if data["operation"] == "read":
                    # Authentication may have replaced the state; address the live record.
                    return await research.read(client, vault, state, data, state["research"][
                        data["externalConversationId"]], now)
                record = previous and state["research"][data["externalConversationId"]]
                # Auto deliberately names no mode here, unlike the web client: with the
                # automatic mode the confirmation was answered by a light model that
                # refused to start the research (Ultra, 2026-12-23).
                model = select_model(record["model"] if record else data.get("model", "Auto"), models)
                return await research.submit(
                    client, vault, state, data, record, model,
                    lambda key, mark: dispatch_gate(client, vault, state, expected, key, mark), now)
            if data.get("model", "Auto") != "Auto":
                select_model(data["model"], named)  # refused here, before anything leaves
            options = {}
            if request["action"] == "search":
                options = dict(extra=ask.grounding, rewrite=media.web_tool(ask.SEARCH_TOOL))
            elif request["action"] == "analyze":
                options = dict(extra=ask.remember(attachment[2]))
                options["paths" if "files" in data else "attachment"] = (
                    attachment[0] if "files" in data else attachment[:2])
            return await submit(client, vault, state, data, previous, models, expected, **options)


def process(request, announce=None):
    global posted
    posted = False
    timing.reset()
    reply = attempt(request, announce)
    timing.mark("done")
    return {**reply, "timing": dict(timing.stages)}


def attempt(request, announce=None):
    try:
        return {"ok": True, "result": asyncio.run(run(request, announce), loop_factory=asyncio.SelectorEventLoop)}
    except Failure as exc:
        return {"ok": False, "error": exc.error}
    except Exception:
        if posted:
            return {"ok": False, "error": Failure("UNCERTAIN", "Generation outcome unknown. Do not resend.", "unknown").error}
        return {"ok": False, "error": Failure("SDK_UNAVAILABLE", "SDK check failed.").error}


def main():
    # Suppress native and Python output before importing any third-party code.
    out = os.dup(1)
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    try:
        request = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
    except Exception:
        request = None

    def announce(cid):
        os.write(out, json.dumps(dict(event="opened", externalConversationId=cid)).encode() + b"\n")

    reply = process(request, announce)
    with os.fdopen(out, "wb") as stream:
        stream.write(json.dumps(reply, ensure_ascii=False, allow_nan=False).encode() + b"\n")


if __name__ == "__main__":
    main()
