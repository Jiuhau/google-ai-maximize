"""gemini.agent: the web client's multi-step "task" mode.

The service sends the goal once and never sends anything else, so no confirmation can be
released through it. A task that stops without completing is reported as waiting for
confirmation and, by default, cancelled by deleting its own conversation.
"""

import media
from longrun.common import at, bad, check_new, foreign, history, rpc, send, settle, uncertain, web_model
from vault import Failure, busy, digest, valid

NAME = "gemini.agent"
CAPABILITIES = ("start", "status", "get")
TIMEOUT = 300
TOOL_MODE = 40
MODEL_NUMBER = 1  # the model the web client uses in task mode
RUNNING, COMPLETED = 2, 3
GUARD = ("\n\n（限制：只查询和整理信息。不要执行下单、支付、发送邮件或消息、修改设置、登录第三方账号等"
         "任何外部动作；如果必须执行才能完成，请停下并说明。）")


def validate(data, state):
    if not isinstance(data, dict) or data.get("operation") not in ("start", "read"):
        raise bad()
    if data["operation"] == "read":
        record = state.get("agents", {}).get(data.get("externalConversationId"))
        if not record or data.get("prompt") is not None:
            raise foreign()
        return record
    if not valid(data.get("prompt")) or data.get("externalConversationId") is not None:
        raise bad()
    check_new(data, state)
    return None


def rewrite():
    def edit(inner, headers):
        inner[83] = 1
    return media.web_tool(TOOL_MODE, edit)


async def task_status(client, cid):
    """The native task record [cid, title, status, ...], or None for an ordinary chat."""
    body = await rpc(client, "mXV10b", [cid])
    queue = [body]
    while queue:
        node = queue.pop(0)
        if isinstance(node, list):
            if len(node) > 2 and node[0] == cid and type(node[2]) is int:
                return node
            queue.extend(node)
    return None


def steps(turn):
    """One entry per step. A step arrives as two blocks with the same title, opened (state 1) and
    closed (state 2, with its outcome); the untitled blocks between them hold its tool calls."""
    found, current = [], None
    for block in at(turn, 3, 4) or []:
        step = at(block, 12)
        title = at(step, 2, 0, 2)
        titled = isinstance(title, str) and bool(title.strip())
        if titled and not (current and current["open"] and current["title"] == title):
            current = dict(title=title, open=True, detail=None, tools=[])
            found.append(current)
        if not current or not (titled or current["open"]):
            continue
        if titled:
            closed = at(step, 2, 0, 1) == 2
            for detail in ((at(step, 9), at(step, 3)) if closed else (at(step, 3),)):
                if isinstance(detail, str) and detail.strip():
                    current["detail"] = detail.strip()
                    break
            current["open"] = not closed
        for tool in (at(step, 0, 0, 4), at(step, 6, 0, 0)):
            if valid(tool) and tool not in current["tools"]:
                current["tools"].append(tool)
    return [dict(stepId=f"s{number}",
                 summary=(f"{item['title']}：{item['detail']}" if item["detail"] else item["title"])[:2000],
                 evidenceRefs=item["tools"] or ["gemini"])
            for number, item in enumerate(found, 1)]


async def observe(ctx, cid, record):
    base = dict(externalConversationId=cid)
    if record.get("stage") == "cancelled":
        return dict(base, state="cancelled")
    native = await task_status(ctx.client, cid)
    turns = await history(ctx.client, cid)
    if not turns:
        return dict(base, state="running")
    turn = turns[0]
    candidate = at(turn, 3, 0, 0)
    turn_id, text = at(candidate, 0), at(candidate, 1, 0)
    finished = at(candidate, 8, 0) == 2
    if valid(turn_id):
        base["turnId"] = turn_id
    answer = text if isinstance(text, str) and text.strip() else None
    found = steps(turn)
    status = native[2] if native else None
    if native is None:
        if not finished:
            return dict(base, state="running")
        return dict(base, state="failed", notice="Gemini 按普通对话回复，没有进入任务模式。\n" + (answer or "")[:1500])
    if status == COMPLETED and answer:
        return dict(base, state="completed", summary=answer,
                    steps=found or [dict(stepId="s1", summary=str(native[1] or "完成任务")[:2000],
                                         evidenceRefs=["gemini"])])
    if status in (RUNNING, COMPLETED) or not finished:
        return dict(base, state="running", steps=found)
    return dict(base, state="needsConfirmation", steps=found, nativeStatus=status,
                notice=(answer or "任务停下来等待处理。")[:2000])


async def run(ctx):
    data, state = ctx.data, ctx.state
    if data["operation"] == "read":
        cid = data["externalConversationId"]
        record = state["agents"][cid]
        result = await observe(ctx, cid, record)
        if result["state"] == "needsConfirmation":
            if ctx.vault.shared:  # cancelling changes Google's side: take the account first
                raise busy()
            # Default cancel: discard the task together with whatever it wanted to do.
            try:
                await rpc(ctx.client, "GzXR5e", [cid])
                record["stage"] = "cancelled"
                state["chats"].pop(cid, None)
                ctx.vault.save(state)
                result["cancelled"] = True
            except Exception:
                result["cancelled"] = False
        return result

    chat = ctx.client.start_chat(model=web_model(ctx.models, MODEL_NUMBER))
    key = digest(data["requestId"])
    taken = {*state["chats"], *state.get("agents", {})}
    check = await ctx.gate(key)

    def remember(cid):
        if cid in taken:
            return False
        state.setdefault("agents", {})[cid] = dict(stage="sent")

    check.record = remember
    output, cid = await send(ctx, chat, data["prompt"] + GUARD, check, rewrite(), TIMEOUT)
    if not cid or cid in taken:
        raise uncertain()
    # The conversation exists, so the goal arrived. Progress is read, never resent.
    settle(state, key)
    state.setdefault("agents", {})[cid] = dict(stage="sent")
    if output:
        state["chats"][cid] = chat.metadata
    ctx.vault.save(state)
    return dict(externalConversationId=cid, state="running")
