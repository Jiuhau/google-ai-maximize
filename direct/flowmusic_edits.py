"""Single-region Flow Music edits, in seconds. A submitted request is never retried."""

import math

import flowmusic_api as api
from vault import Failure


def prepare(client, clip_id, mode, *, start=None, end=None, add=None):
    """Use the existing ownership, region, eligibility and completed audio checks."""
    clip = api.remix_source(client, clip_id)
    parts = api.remix_parts(clip)
    args = parts[0]["args"]
    seconds = args["remix_duration_s"]
    rounded = math.floor(seconds + .5)
    if mode == "extend" and start is None and end is None:
        # The compose form rounds the slider but anchors the mask to actual audio.
        if type(add) is not int or not 1 <= add <= 164:
            raise Failure("INVALID_REQUEST", "延长时间超出范围或格式有误，请填 1 到 164 的整数秒。")
        args.update(remix_extend_from_s=rounded, remix_extend_add_s=add,
                    remix_replace_start_s=0, remix_replace_end_s=rounded)
        left, right = max(0, seconds - 2), seconds + add
    elif mode == "replace" and add is None:
        if (type(start) is not int or type(end) is not int or not 0 <= start <= end - 2
                or end > seconds or (start == 0 and end >= rounded)):
            raise Failure("INVALID_REQUEST", "请在原曲内选至少 2 秒的局部区间，用整数秒填写起止位置。")
        args.update(remix_replace_start_s=start, remix_replace_end_s=end,
                    remix_extend_from_s=rounded, remix_extend_add_s=0)
        left, right = start, end
    else:
        raise Failure("INVALID_REQUEST", "延长只填增加秒数，局部替换只填起止秒数。")
    args.update(remix_mode=mode, region_edits=[{"start_s": left, "end_s": right}])
    return parts


# One measured edit of each kind. This is a preflight minimum, never the final bill.
MIN_TOKENS = {"extend": 60, "replace": 60}


def check_budget(client, mode, tokens):
    me = client.get("/users/me", "核对音乐积分购买权限")
    if not isinstance(me, dict) or me.get("is_top_up_available_in_region") is not False:
        raise Failure("REMIX_UNAVAILABLE", "无法排除付费补充，未发送。请先核对音乐积分设置。")
    if type(tokens) not in (int, float) or not math.isfinite(tokens) or tokens < MIN_TOKENS[mode]:
        raise Failure("CREDITS_EXHAUSTED", "音乐余额不足或无法核实，未发送。请等余额至少有 60 token 后再试。")


def confirmed(parts, receipt, clip):
    """The model can move the transition. Report the actual region separately."""
    wanted = parts[0]["args"]
    mode, source = wanted["remix_mode"], wanted["remix_clip_id"]
    fields = ("remix_mode", "remix_clip_id", "reference_clip_ids", "region_edits")
    mismatch = Failure("UNCONFIRMED_EDIT", "没核对上编辑区间或原曲，请按原对话取回，不要重发。", "unknown")
    if not isinstance(receipt, dict) or any(receipt.get(k) != wanted[k] for k in fields):
        raise mismatch
    op = clip.get("operation") or {}
    actual = op.get("edit_regions")
    if (not clip.get("id") or clip["id"] == source or op.get("source_clip_ids") != [source]
            or not isinstance(actual, list) or len(actual) != 1 or not isinstance(actual[0], dict)):
        raise mismatch
    start, end = actual[0].get("start_s"), actual[0].get("end_s")
    requested = wanted["region_edits"][0]
    seconds = wanted["remix_duration_s"]
    if not all(type(n) in (int, float) and math.isfinite(n) for n in (start, end)) or not 0 <= start < end:
        raise mismatch
    duration = clip.get("duration")
    if not isinstance(duration, dict) or duration.get("status", "completed") != "completed":
        raise mismatch
    raw = duration.get("value")
    if type(raw) not in (float, int, str):
        raise mismatch
    try:
        length = float(raw)
    except (ValueError, OverflowError):
        raise mismatch from None
    # Waveform selection and duration are rounded independently. Allow a
    # tenth of a second at the boundary, never a missing stretch of audio.
    if not math.isfinite(length) or length <= 0 or start >= length or end > length + .1:
        raise mismatch
    if mode == "extend":
        if not (max(0, requested["start_s"] - 2) <= start <= seconds < end
                and abs(end - requested["end_s"]) <= 2 and length > seconds and abs(length - end) <= .5):
            raise mismatch
    elif abs(length - seconds) > .1 or (start, end) != (requested["start_s"], requested["end_s"]):
        raise mismatch
    return {"operation": mode, "startSeconds": start, "endSeconds": end,
            "sourceDurationSeconds": seconds, "requestedRegion": requested}


def verify(client, conversation, parts, clip_id, ready_seconds=None):
    body = client.get(f"/mono/conversations/{conversation}?limit=80", "核对编辑回执")
    forms = [part.get("args") for message in body["messages"] for part in message.get("parts") or []
             if part.get("part_kind") == "tool-call" and part.get("tool_name") == "synthetic__compose_form_edited"]
    found = client.post("/clips", {"clip_ids": [clip_id]}, "核对成品区间", state="unknown")
    clip = found["clips"][clip_id]
    receipt = forms[0] if len(forms) == 1 and clip.get("id") == clip_id else None
    result = confirmed(parts, receipt, clip)
    if ready_seconds is not None:
        confirmed(parts, receipt, {**clip, "duration": {"value": ready_seconds}})
    return result
