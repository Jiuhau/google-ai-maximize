"""gemini.schedule: Gemini's scheduled actions.

Creation is an ordinary chat message and often gets no reply although the task exists, so
success is decided by the scheduled list, never by the reply, and nothing is resent.
Google picks the time zone from the exit IP; the requested zone is written into the
prompt and then enforced with the edit RPC.

A one-off time is corrected with HRoTod, exactly as before. A repeat rule lives in the
native task object itself, so it is written with xrJXie (the RPC that also pauses and
resumes), carrying the row the list returned with only the recurrence slots rewritten.
The encodings are the web client's own, recorded in 抓请求-周期提醒.md.
"""

import asyncio
import json

import media
from longrun.common import at, bad, check_new, foreign, rpc, send, settle, uncertain
from vault import Failure, digest, valid

NAME = "gemini.schedule"
CAPABILITIES = ("create", "list", "get", "update", "pause", "resume", "delete")
CHANGES = ("update", "pause", "resume", "delete")
PAGE = "/scheduled"
ACTIVE, PAUSED = 1, 2
CREATE_TIMEOUT = 75
# Where one repeat rule sits in the native task object, by mode.
RECUR = {"daily": 3, "weekly": 4, "hourly": 17, "monthly": 18, "yearly": 19}
# Everything the timing of a task can occupy: cleared before a new rule is written.
SLOTS = (3, 4, 13, 14, 17, 18, 19, 20)
END = 14
WIDTH = 25
MINUTES = (0, 15, 30, 45)
WEEKDAY_NAMES = ("周一", "周二", "周三", "周四", "周五", "周六", "周日")


def valid_when(when):
    return (isinstance(when, dict) and set(when) == {"date", "time", "timeZone", "epoch"}
            and valid(when["timeZone"]) and type(when["epoch"]) is int
            and isinstance(when["date"], list) and len(when["date"]) == 3
            and isinstance(when["time"], list) and len(when["time"]) == 2
            and all(type(n) is int and n >= 0 for n in when["date"] + when["time"]))


class UnknownRepeat(ValueError):
    """A repeat rule this client did not write and cannot describe: an hourly rule on an odd
    minute, a clock with minutes in it, days in an order the web client never uses. Such a task
    is listed and read as it stands, and never rewritten: rewriting means retiming it blind."""


def clock_hour(stored):
    """The hour a repeat rule runs at. This client writes whole hours only, so a clock that
    carries a minute as well belongs to a rule it did not make."""
    if not stored:
        return 0
    if len(stored) != 1 or type(stored[0]) is not int:
        raise UnknownRepeat("Unexpected clock")
    return stored[0]


def valid_repeat(repeat):
    """A repeat rule the web client could have produced, and nothing else."""
    if not isinstance(repeat, dict) or repeat.get("mode") not in RECUR or not valid(repeat.get("timeZone")):
        return False
    if set(repeat) - {"mode", "timeZone", "hour", "minute", "weekdays", "dayOfMonth", "month",
                      "endEpoch", "endDate"}:
        return False
    # endDate is only the wording for the message that creates the task; endEpoch is what travels.
    end, label = repeat.get("endEpoch"), repeat.get("endDate")
    if end is not None and type(end) is not int or (label is not None and not valid(label)):
        return False
    mode = repeat["mode"]
    if mode == "hourly":
        return repeat.get("minute") in MINUTES and "hour" not in repeat
    if type(repeat.get("hour")) is not int or not 0 <= repeat["hour"] <= 23 or "minute" in repeat:
        return False
    if mode == "weekly":
        days = repeat.get("weekdays")
        return (isinstance(days, list) and len(days) > 0 and days == sorted(set(days))
                and all(type(day) is int and 1 <= day <= 7 for day in days)
                and repeat.get("dayOfMonth") is None and repeat.get("month") is None)
    if repeat.get("weekdays") is not None:
        return False
    if mode in ("monthly", "yearly"):
        day = repeat.get("dayOfMonth")
        if type(day) is not int or not 1 <= day <= 31:
            return False
        month = repeat.get("month")
        return type(month) is int and 1 <= month <= 12 if mode == "yearly" else month is None
    return repeat.get("dayOfMonth") is None and repeat.get("month") is None


def recur_value(repeat):
    """(native index, value) of one repeat rule, written the way the web client writes it."""
    mode = repeat["mode"]
    if mode == "hourly":
        # Zero is written as an empty message, as everywhere else in this object.
        return RECUR[mode], ([repeat["minute"]] if repeat["minute"] else [])
    clock = [repeat["hour"]] if repeat["hour"] else []
    if mode == "daily":
        return RECUR[mode], [clock]
    if mode == "weekly":
        return RECUR[mode], [list(repeat["weekdays"]), clock]
    if mode == "monthly":
        return RECUR[mode], [[repeat["dayOfMonth"]], clock]
    return RECUR[mode], [[None, repeat["month"], repeat["dayOfMonth"]], clock]


def read_repeat(task):
    """The repeat rule a native task holds, or None when it runs once."""
    if at(task, RECUR["daily"]) is not None:
        rule = dict(mode="daily", hour=clock_hour(at(task, 3, 0)))
    elif at(task, RECUR["weekly"]) is not None:
        rule = dict(mode="weekly", hour=clock_hour(at(task, 4, 1)), weekdays=at(task, 4, 0) or [])
    elif at(task, RECUR["hourly"]) is not None:
        rule = dict(mode="hourly", minute=at(task, 17, 0) or 0)
    elif at(task, RECUR["monthly"]) is not None:
        rule = dict(mode="monthly", hour=clock_hour(at(task, 18, 1)), dayOfMonth=at(task, 18, 0, 0))
    elif at(task, RECUR["yearly"]) is not None:
        rule = dict(mode="yearly", hour=clock_hour(at(task, 19, 1)),
                    month=at(task, 19, 0, 1), dayOfMonth=at(task, 19, 0, 2))
    else:
        return None
    rule["timeZone"] = at(task, 6)
    end = at(task, END, 0)
    rule["endEpoch"] = end if type(end) is int else None
    if not valid_repeat(rule):
        raise UnknownRepeat("Unexpected recurrence")
    return rule


def bare(repeat):
    """One rule in the one shape worth comparing: no wording, and no end means none."""
    if repeat is None:
        return None
    plain = {key: value for key, value in repeat.items() if key != "endDate"}
    plain.setdefault("endEpoch", None)
    return plain


def same_repeat(stored, wanted):
    """What Google kept against what was asked. Google echoes the end instant unchanged,
    so it is compared as it was sent; the wording of the end date never travels."""
    return bare(stored) == bare(wanted)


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
        if not all(valid(data.get(k)) for k in ("prompt", "requestId")) or not timed(data):
            raise bad()
    elif op in CHANGES:
        if not all(valid(data.get(k)) for k in ("externalId", "expectedVersionId")):
            raise bad()
        if op == "update" and not (timed(data) and all(
                data.get(k) is None or valid(data[k]) for k in ("title", "prompt"))):
            raise bad()
    else:
        raise bad()
    check_new(data, state)
    return None


def timed(data):
    """Exactly one timing: a one-off instant or a repeat rule."""
    when, repeat = data.get("when"), data.get("repeat")
    if when is not None and repeat is not None:
        return False
    return valid_when(when) if repeat is None else valid_repeat(repeat)


def stamp_of(task):
    """When a one-off task runs. Google writes it in one of two places."""
    stamp = at(task, 13, 0)
    return at(task, 20, 0, 0) if stamp is None else stamp


def project(task):
    """The public view of one native task object."""
    status, stamp = at(task, 9), stamp_of(task)
    paused = status == PAUSED
    view = dict(
        externalId=at(task, 0), externalConversationId=at(task, 11), title=at(task, 1) or "",
        prompt=at(task, 7) or "", timeZone=at(task, 6), epoch=stamp,
        state="paused" if paused else "active",
    )
    try:
        repeat = read_repeat(task)
    except UnknownRepeat:
        # Readable, listable, and not ours to rewrite. Saying so beats passing it off as one-off.
        repeat = None
        view["repeatUnknown"] = True
    parts = [str(view[k]) for k in ("externalId", "title", "prompt", "timeZone", "epoch", "state")]
    # A one-off task keeps the version it had before repeat rules existed.
    if repeat is not None:
        view["repeat"] = repeat
        parts.append(json.dumps(repeat, sort_keys=True, ensure_ascii=False, separators=(",", ":")))
    elif view.get("repeatUnknown"):
        parts.append("repeatUnknown")
    view["versionId"] = digest("\0".join(parts))[:32]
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


def retimed(task, prompt, title, zone):
    """The native row with every timing slot cleared, ready for one new rule."""
    native = list(task) + [None] * max(0, WIDTH - len(task))
    native[2] = None  # the enabled flag never travels with a change
    for slot in SLOTS:
        native[slot] = None
    native[1], native[6], native[7] = title, zone, prompt
    return native


def repeat_payload(task, prompt, title, repeat):
    """The whole native row with only the timing rewritten, as the web client sends it."""
    native = retimed(task, prompt, title, repeat["timeZone"])
    index, value = recur_value(repeat)
    native[index] = value
    if repeat.get("endEpoch") is not None:
        native[END] = [repeat["endEpoch"]]
    return [native]


def single_payload(task, prompt, title, when):
    """Back to one run only. The web client drops the rule and writes the instant here."""
    native = retimed(task, prompt, title, when["timeZone"])
    native[20] = [[when["epoch"]]]
    return [native]


def matches(task, when):
    return at(task, 6) == when["timeZone"] and at(task, 13, 0) == when["epoch"]


def single(task, when):
    """A task that now runs once, at the asked instant, wherever Google filed it."""
    try:
        return (read_repeat(task) is None and at(task, 6) == when["timeZone"]
                and stamp_of(task) == when["epoch"])
    except ValueError:
        return False


def repeats(task, repeat):
    try:
        return at(task, 6) == repeat["timeZone"] and same_repeat(read_repeat(task), repeat)
    except ValueError:
        return False


def kept(task, data):
    """Whether a task now carries the timing a request asked for, and nothing besides: a rule
    left on a task that was asked to run once would repeat for ever behind a reported success."""
    repeat = data.get("repeat")
    return repeats(task, repeat) if repeat else single(task, data["when"])


def repeat_text(repeat):
    zone = repeat["timeZone"]
    mode = repeat["mode"]
    if mode == "hourly":
        return f"每小时的第 {repeat['minute']} 分钟各执行一次（时区 {zone}）"
    clock = f"{repeat['hour']:02d}:00"
    if mode == "daily":
        return f"每天 {clock} 执行（24 小时制，时区 {zone}）"
    if mode == "weekly":
        days = "、".join(WEEKDAY_NAMES[day - 1] for day in repeat["weekdays"])
        return f"每周的 {days} {clock} 执行（24 小时制，时区 {zone}）"
    if mode == "monthly":
        return f"每月 {repeat['dayOfMonth']} 日 {clock} 执行（24 小时制，时区 {zone}）"
    return f"每年 {repeat['month']} 月 {repeat['dayOfMonth']} 日 {clock} 执行（24 小时制，时区 {zone}）"


def creation_prompt(data):
    title = data.get("title")
    repeat = data.get("repeat")
    if repeat:
        head = "请创建一个计划任务，按下面的规律重复执行，直接创建，不要追问。\n"
        line = f"执行时间：{repeat_text(repeat)}。\n"
        if repeat.get("endDate"):
            line += f"结束日期：{repeat['endDate']} 之后不再执行。\n"
    else:
        when = data["when"]
        year, month, day = when["date"]
        hour, minute = when["time"]
        head = "请创建一个计划任务，只执行一次，直接创建，不要追问。\n"
        line = f"执行时间：{year} 年 {month} 月 {day} 日 {hour:02d}:{minute:02d}（24 小时制，时区 {when['timeZone']}）。\n"
    return "".join((
        head, line,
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
        # A one-off creation records exactly what it always did.
        state["scheduleCreate"] = dict(key=key, before=before, when=data["when"]) if data.get("when") \
            else dict(key=key, before=before, repeat=data["repeat"])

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
    state = ctx.state
    when, repeat = record.get("when"), record.get("repeat")
    fresh = [task for task in await listing(ctx.client) if task[0] not in record["before"]]
    cid = record.get("cid")
    if cid:
        fresh = [task for task in fresh if at(task, 11) == cid]
    elif when:
        fresh = [task for task in fresh if at(task, 13, 0) == when["epoch"]]
    else:
        # A repeat rule leaves no next-run stamp to recognise the task by.
        fresh = []
    if len(fresh) != 1:
        if ctx.data.get("final") and record.get("reply") and not fresh:
            settle(state, record["key"])  # Gemini answered and made nothing
            del state["scheduleCreate"]
            ctx.vault.save(state)
            return dict(state="failed")
        return dict(state="pending")
    task = fresh[0]
    if not kept(task, record):
        if repeat:
            await rpc(ctx.client, "xrJXie", repeat_payload(task, task[7], task[1], repeat), PAGE)
        else:
            await rpc(ctx.client, "HRoTod", edit_payload(task[0], task[7], task[1], when), PAGE)
        task = await find(ctx.client, task[0])
        if task is None:
            return dict(state="pending")
    if not kept(task, record):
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
        return ((not data.get("when") or matches(now, data["when"]) or single(now, data["when"]))
                and (not data.get("repeat") or repeats(now, data["repeat"]))
                and (not data.get("prompt") or now[7] == data["prompt"])
                and (not data.get("title") or now[1] == data["title"]))
    return at(now, 9) == (PAUSED if op == "pause" else ACTIVE)


async def change(ctx):
    data, state = ctx.data, ctx.state
    op, task_id = data["operation"], data["externalId"]
    task = await find(ctx.client, task_id)
    if task is None or project(task)["versionId"] != data["expectedVersionId"]:
        raise Failure("TURN_MISMATCH", "Scheduled task changed. List it again.")
    # Before the gate marks anything pending: a change that cannot be made must cost nothing.
    # Every write carries the whole timing, so a rule that cannot be read cannot be written back.
    current = None
    if op == "update":
        try:
            current = read_repeat(task)
        except UnknownRepeat:
            raise Failure("UNSUPPORTED_SETTING",
                          "这个计划任务的重复规律不是本工具建的，读不懂，改了会把它的时间弄乱；"
                          "请在 Gemini 网页上改，或删掉重建。")
    key = digest(data["requestId"])
    check = await ctx.gate(key)
    check()  # rechecks binding and quota, then marks pending right before the write
    if op == "delete":
        rpcid, payload = "CK9lTc", [task_id]
        done = lambda now: now is None
    elif op == "update":
        repeat, when = data.get("repeat"), data.get("when")
        prompt, title = data.get("prompt") or task[7], data.get("title") or task[1]
        timed = kept
        if repeat:
            rpcid, payload = "xrJXie", repeat_payload(task, prompt, title, repeat)
        elif current is not None:
            # Dropping a rule needs the whole object; the time-only edit cannot clear it.
            rpcid, payload = "xrJXie", single_payload(task, prompt, title, when)
            timed = lambda now, _: single(now, when)
        else:
            rpcid, payload = "HRoTod", edit_payload(task_id, prompt, title, when)
        done = lambda now: (now is not None and timed(now, data)
                            and now[7] == prompt and now[1] == title)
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
