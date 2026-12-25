"""gemini.video: the web client's video tool (inner[49]=11)."""

import media
from features import av

NAME = "gemini.video"
OPERATIONS = ("generate",)
READS = ("get",)
TIMEOUT = av.TIMEOUT
DEFERRED = True
MAX_INPUTS = 10  # reference pictures, as many as the web client keeps on one message
ASPECTS = {"16:9": (1, 16), "9:16": (2, 17)}  # aspect code, web tool chip
# Seconds: duration code, web tool chip. Ten is Google's default and sends neither.
DURATIONS = {10: (None,), 15: (2, 14)}

default_model = media.auto_model


def accepts(data):
    return data.get("aspectRatio") in ASPECTS and data.get("durationSeconds", 10) in DURATIONS


def meta(data):
    return dict(kind=data["operation"])


def rewrite(data):
    code, chip = ASPECTS[data["aspectRatio"]]
    length, *chips = DURATIONS[data.get("durationSeconds", 10)]
    return av.rewrite(11, [*chips, chip], [None] * 6 + [[[None, None, length, code]]])


def prompt(data):
    return data["prompt"]


async def collect(ctx, turn, meta):
    return await av.collect(ctx, turn, meta, "mp4", lambda parsed: next(
        (item.url for item in parsed[4] if item.url), None))
