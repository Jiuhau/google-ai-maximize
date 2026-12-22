"""gemini.schedule: Gemini's scheduled actions.

Creation is an ordinary chat message and often gets no reply although the task exists, so
success is decided by the scheduled list, never by the reply, and nothing is resent.
Google picks the time zone from the exit IP; the requested zone is written into the
prompt and then enforced with the edit RPC.
"""

import asyncio

import media
from longrun.common import at, bad, check_new, foreign, rpc, send, settle, uncertain
from vault import Failure, digest, valid

NAME = "gemini.schedule"
CAPABILITIES = ("create", "list", "get", "update", "pause", "resume", "delete")
CHANGES = ("update", "pause", "resume", "delete")
PAGE = "/scheduled"
ACTIVE, PAUSED = 1, 2
CREATE_TIMEOUT = 75


def valid_when(when):
    return (isinstance(when, dict) and set(when) == {"date", "time", "timeZone", "epoch"}
            and valid(when["timeZone"]) and type(when["epoch"]) is int
            and isinstance(when["date"], list) and len(when["date"]) == 3
            and isinstance(when["time"], list) and len(when["time"]) == 2
            and all(type(n) is int and n >= 0 for n in when["date"] + when["time"]))


def validate(data, state):
    if not isinstance(data, dict):
        raise bad()
    op = data.get("operation")
    if op == "read":
        if data.get("externalId") is not None and not valid(data["externalId"]):
            raise bad()
        return None
    if op == "finish":
        record = state.get("scheduleCreate")
        if not record or not valid(data.get("requestId")) or record["key"] != digest(data["requestId"]):
            raise foreign()
        return record
    if op == "create":
        if not all(valid(data.get(k)) for k in ("prompt", "requestId")) or not valid_when(data.get("when")):
            raise bad()
    elif op in CHANGES:
        if not all(valid(data.get(k)) for k in ("externalId", "expectedVersionId")):
            raise bad()
        if op == "update" and not (valid_when(data.get("when")) and all(
                data.get(k) is None or valid(data[k]) for k in ("title", "prompt"))):
            raise bad()
    else:
        raise bad()
    check_new(data, state)
    return None


def project(task):
    """The public view of one native task object."""
    status, stamp = at(task, 9), at(task, 13, 0)
    paused = status == PAUSED
    view = dict(
        externalId=at(task, 0), externalConversationId=at(task, 11), title=at(task, 1) or "",
        prompt=at(task, 7) or "", timeZone=at(task, 6), epoch=stamp,
        state="paused" if paused else "active",
    )
    view["versionId"] = digest("\0".join(str(view[k]) for k in
                                         ("externalId", "title", "prompt", "timeZone", "epoch", "state")))[:32]
    return view


def deleted(task_id):
    return dict(externalId=task_id, state="deleted", versionId=digest(task_id + "\0deleted")[:32])


async def listing(client):
    body = await rpc(client, "Ey90Ac", [], PAGE)
    if not isinstance(body, list):
        raise ValueError("Missing scheduled list")
    tasks = body[0] or []
    if not all(valid(at(task, 0)) for task in tasks):
        raise ValueError("Unexpected scheduled task")
    return tasks


async def find(client, task_id):
    return next((task for task in await listing(client) if task[0] == task_id), None)


def edit_payload(task_id, prompt, title, when):
    hour, minute = when["time"]
    item = [[[hour] if minute == 0 else [hour, minute]], None, None, 1, None, when["date"], None,
            [when["timeZone"]]]
    return [task_id, [[prompt, None, title], None, [item], None, None, [1]],
            [["schedules", "notification_options"]]]


def matches(task, when):
    return at(task, 6) == when["timeZone"] and at(task, 13, 0) == when["epoch"]


def creation_prompt(data):
    when = data["when"]
    year, month, day = when["date"]
    hour, minute = when["time"]
    title = data.get("title")
    return "".join((
        "请创建一个计划任务，只执行一次，直接创建，不要追问。\n",
        f"执行时间：{year} 年 {month} 月 {day} 日 {hour:02d}:{minute:02d}（24 小时制，时区 {when['timeZone']}）。\n",
        f"任务标题：{title}。\n" if title else "",
        "到时要做的事：", data["prompt"],
    ))


async def create(ctx):
    data, state = ctx.data, ctx.state
    before = [task[0] for task in await listing(ctx.client)]
    chat = ctx.client.start_chat(model=media.auto_model(ctx.models))
    key = digest(data["requestId"])

    def mark():
        # Saved with the pending marker: enough to find the task if this process dies.
        state["scheduleCreate"] = dict(key=key, before=before, when=data["when"])

    check = await ctx.gate(key, mark)
    check.record = lambda cid: state["scheduleCreate"].update(cid=cid)
    output, cid = await send(ctx, chat, creation_prompt(data), check, None, CREATE_TIMEOUT)
    record = state["scheduleCreate"]
    record["cid"] = cid
    record["reply"] = bool(output)
    ctx.vault.save(state)
    result = dict(state="pending")
    if cid:
        result["externalConversationId"] = cid
    if output and output.text:
        result["notice"] = output.text[:2000]
    return result


async def finish(ctx, record):
    """Find the task a creation made, correct its time and settle. Sends no message."""
    state, when = ctx.state, record["when"]
    fresh = [task for task in await listing(ctx.client) if task[0] not in record["before"]]
    cid = record.get("cid")
    if cid:
        fresh = [task for task in fresh if at(task, 11) == cid]
    else:
        fresh = [task for task in fresh if at(task, 13, 0) == when["epoch"]]
    if len(fresh) != 1:
        if ctx.data.get("final") and record.get("reply") and not fresh:
            settle(state, record["key"])  # Gemini answered and made nothing
            del state["scheduleCreate"]
            ctx.vault.save(state)
            return dict(state="failed")
        return dict(state="pending")
    task = fresh[0]
    if not matches(task, when):
        await rpc(ctx.client, "HRoTod", edit_payload(task[0], task[7], task[1], when), PAGE)
        task = await find(ctx.client, task[0])
        if task is None:
            return dict(state="pending")
    if not matches(task, when):
        # A reminder at the wrong time is worse than none.
        await rpc(ctx.client, "CK9lTc", [task[0]], PAGE)
        if await find(ctx.client, task[0]) is not None:
            raise uncertain()
        settle(state, record["key"])
        del state["scheduleCreate"]
        ctx.vault.save(state)
        return dict(state="failed", notice="时间没有按要求保存，任务已删除。")
    settle(state, record["key"])
    del state["scheduleCreate"]
    ctx.vault.save(state)
    return dict(project(task), state="done", taskState=project(task)["state"])


def applied(data, now):
    """Whether a requested change is what the scheduled list shows. Only what the request names counts."""
    op = data["operation"]
    if op == "delete":
        return now is None
    if now is None:
        return False
    if op == "update":
        return ((not data.get("when") or matches(now, data["when"]))
                and (not data.get("prompt") or now[7] == data["prompt"])
                and (not data.get("title") or now[1] == data["title"]))
    return at(now, 9) == (PAUSED if op == "pause" else ACTIVE)


async def change(ctx):
    data, state = ctx.data, ctx.state
    op, task_id = data["operation"], data["externalId"]
    task = await find(ctx.client, task_id)
    if task is None or project(task)["versionId"] != data["expectedVersionId"]:
        raise Failure("TURN_MISMATCH", "Scheduled task changed. List it again.")
    key = digest(data["requestId"])
    check = await ctx.gate(key)
    check()  # rechecks binding and quota, then marks pending right before the write
    if op == "delete":
        rpcid, payload = "CK9lTc", [task_id]
        done = lambda now: now is None
    elif op == "update":
        when = data["when"]
        prompt, title = data.get("prompt") or task[7], data.get("title") or task[1]
        rpcid, payload = "HRoTod", edit_payload(task_id, prompt, title, when)
        done = lambda now: now is not None and matches(now, when) and now[7] == prompt and now[1] == title
    else:
        target = PAUSED if op == "pause" else ACTIVE
        native = list(task)
        native[2], native[9] = None, target
        rpcid, payload = "xrJXie", [native]
        done = lambda now: now is not None and at(now, 9) == target
    try:
        await rpc(ctx.client, rpcid, payload, PAGE)
    except (Exception, asyncio.CancelledError):
        pass  # the list below says whether it took effect
    try:
        current = await find(ctx.client, task_id)
    except Exception:
        raise uncertain() from None
    settle(state, key)
    ctx.vault.save(state)
    if not done(current):
        raise Failure("WRITE_REJECTED", "The scheduled task was not changed.", "completed")
    view = deleted(task_id) if current is None else project(current)
    return dict(view, state="done", taskState=view["state"])


async def run(ctx):
    data = ctx.data
    if data["operation"] == "create":
        return await create(ctx)
    if data["operation"] == "finish":
        return await finish(ctx, ctx.state["scheduleCreate"])
    if data["operation"] == "read":
        tasks = await listing(ctx.client)
        task_id = data.get("externalId")
        if task_id is None:
            return dict(state="done", schedules=[project(task) for task in tasks])
        task = next((t for t in tasks if t[0] == task_id), None)
        view = deleted(task_id) if task is None else project(task)
        return dict(view, state="done", taskState=view["state"])
    return await change(ctx)
