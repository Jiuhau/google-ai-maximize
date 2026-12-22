"""Shared part of gemini.music and gemini.video, both rendered on Google's side.

These are deferred features (see direct/media.py): the submission only records the
conversation, and every later read looks at that one conversation for the finished file.

Request layout follows ntthanh2603/gemini-web-to-api@766a3e5 (gemini_music.go, gemini_video.go).
"""

import re

import media
from longrun.common import at
from vault import Failure

MAX_BYTES = 64 * 1024 * 1024
TIMEOUT = 240
# The reply stream can stay open for the whole rendering, which would hold the account for minutes.
# Rendering goes on without it: a web page closed 5 s after sending still ended with a finished song
# (2026-12-22). The seconds after the conversation is known are for an immediate refusal.
HOLD = 10
# Replies that mean no file is coming, for a reply without its usual marker (see `over`).
# A later file still wins: every read checks for it first.
DECLINED = re.compile(
    r"can(?:'|no)t (?:generate|create|make)|unable to (?:generate|create)|can't help with"
    r"|reached your (?:\w+ )?limit|limit resets|too many requests"
    r"|无法(?:生成|创建|制作)|(?:达到|超出)[^。]{0,12}(?:上限|限额)", re.IGNORECASE)
# Google reporting that the generation itself failed, one sentence at a time. It words this
# differently every time; the first and third Chinese forms were observed (2026-12-22).
MAKING = r"(?:生成|创建|制作|创作)"
FAILED = re.compile(
    MAKING + r"[^。！？!?\n]{0,8}(?<![尚还])(?:没有|没能|未能|未)(?:成功|顺利)"
    r"|(?<![尚还])(?:没有|没能|未能|未)(?:能够?)?(?:成功|顺利)(?:地)?(?:完成)?[^。！？!?，,\n]{0,8}" + MAKING
    + r"|(?<![尚还])(?:没能|未能|无法)(?:成功|顺利)?(?:地)?(?:完成|输出|" + MAKING + r")"
    + r"|" + MAKING + r"(?:已经?)?失败|出了点问题"
    r"|\b(?:couldn't|could not|wasn't able to|was not able to|failed to)"
    r" (?:successfully )?(?:generate|create|finish|complete|make)\b"
    r"|\b(?:generation|creation) (?:has )?(?:failed|didn't complete|did not complete|was unsuccessful)\b"
    r"|\bsomething went wrong\b", re.IGNORECASE)
# "If it fails, try again" and "not finished yet" describe a generation that is still running.
OPEN = re.compile(r"正在" + MAKING + r"|如果|如若|若|假如|万一|一旦|要是|可能|尚未|还没|还未|\b(?:if|in case|when|may|might|yet)\b", re.IGNORECASE)


def gave_up(text):
    """Whether a reply without a file says outright that none is coming."""
    text = text.replace("’", "'")
    return bool(DECLINED.search(text)) or any(
        FAILED.search(sentence) and not OPEN.search(sentence)
        for sentence in re.split(r"[。！？!?\n]|\.\s", text))


def over(candidate, text):
    """Whether the turn has ended. Google marks it: 1 while working, 2 once the turn is over
    (video and failed music, 2026-12-22). The wording only counts when the marker is missing."""
    marker = at(candidate, 8, 0)
    return marker == 2 or marker is None and gave_up(text)


def rewrite(mode, chip, options, edit=None):
    """Tool mode plus the composer chip and the message options the web client sends."""
    def apply(inner, headers):
        inner[45] = None  # completion is read back from the saved conversation
        inner[55] = [[chip]]
        message = inner[0] + [None] * (10 - len(inner[0]))
        message[1], message[6], message[9] = message[1] or 0, 0, options
        inner[0] = message
        if edit:
            edit(inner, headers)
    return media.web_tool(mode, apply)


async def collect(ctx, turn, meta, extension, pick):
    """State of one submission; `pick(parsed)` finds the finished file's address."""
    parsed = ctx.client._parse_candidate(turn.frames[-1], turn.cid, turn.rid, turn.rcid)
    text = parsed[0].strip()
    result = dict(kind=meta["kind"])
    url = pick(parsed)
    if not url:
        if over(turn.frames[-1], text):  # without a file, that is a failure in whatever words
            return dict(result, state="failed", **({"notice": text[:500]} if text else {}))
        return dict(result, state="generating", **({"notice": text[:500]} if text else {}))
    try:
        with media.downloading(ctx.client):
            content = await media.download(ctx.client, url, MAX_BYTES)
    except media.StillRendering:
        return dict(result, state="generating")
    except (Failure, ValueError) as exc:  # fixed messages from the media layer, no addresses
        return dict(result, state="downloadFailed", notice=f"成片已生成，下载失败：{exc}"[:500])
    except Exception:  # transport errors may carry signed URLs; keep them out
        return dict(result, state="downloadFailed", notice="成片已生成，下载连接失败")
    file = media.write_file(ctx.stage, f"media.{extension}", content, MAX_BYTES)
    return dict(result, state="completed", files=[file])
