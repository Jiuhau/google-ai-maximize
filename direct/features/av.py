"""Shared part of gemini.music and gemini.video, both rendered on Google's side.

These are deferred features (see direct/media.py): the submission only records the
conversation, and every later read looks at that one conversation for the finished file.

Request layout follows ntthanh2603/gemini-web-to-api@766a3e5 (gemini_music.go, gemini_video.go).
"""

import re

import media
from vault import Failure

MAX_BYTES = 64 * 1024 * 1024
TIMEOUT = 240
# Replies that mean no file is coming. A later file still wins: every read checks for it first.
DECLINED = re.compile(
    r"can(?:'|no)t (?:generate|create|make)|unable to (?:generate|create)|can't help with"
    r"|reached your (?:\w+ )?limit|limit resets|too many requests"
    r"|无法(?:生成|创建|制作)|(?:达到|超出)[^。]{0,12}(?:上限|限额)", re.IGNORECASE)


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
        if DECLINED.search(text):
            return dict(result, state="failed", notice=text[:500])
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
