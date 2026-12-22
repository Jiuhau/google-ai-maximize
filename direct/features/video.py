"""gemini.video: the web client's video tool (inner[49]=11)."""

import media
from features import av

NAME = "gemini.video"
OPERATIONS = ("generate",)
READS = ("get",)
TIMEOUT = av.TIMEOUT
HOLD = av.HOLD
DEFERRED = True
ASPECTS = {"16:9": (1, 16), "9:16": (2, 17)}  # aspect code, web tool chip

default_model = media.flash_model


def accepts(data):
    return data.get("aspectRatio") in ASPECTS


def meta(data):
    return dict(kind=data["operation"])


def rewrite(data):
    code, chip = ASPECTS[data["aspectRatio"]]
    return av.rewrite(11, chip, [None] * 6 + [[[None, None, None, code]]])


def prompt(data):
    return data["prompt"]


async def collect(ctx, turn, meta):
    return await av.collect(ctx, turn, meta, "mp4", lambda parsed: next(
        (item.url for item in parsed[4] if item.url), None))
