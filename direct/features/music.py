"""gemini.music: the web client's music tool (inner[49]=21)."""

import media
from features import av

NAME = "gemini.music"
OPERATIONS = ("song", "instrumental")
READS = ("get",)
TIMEOUT = av.TIMEOUT
HOLD = av.HOLD
DEFERRED = True
VOCALS = {"song": (2, 27), "instrumental": (1, 26)}  # vocal code, web tool chip

default_model = media.flash_model


def meta(data):
    return dict(kind=data["operation"])


def layout(inner, headers):
    inner[67] = 0


def rewrite(data):
    code, chip = VOCALS[data["operation"]]
    return av.rewrite(21, chip, [None] * 6 + [[None, None, [None, code]]], layout)


def prompt(data):
    return data["prompt"]


async def collect(ctx, turn, meta):
    return await av.collect(ctx, turn, meta, "mp3", lambda parsed: next(
        (item.mp3_url or item.url for item in parsed[5] if item.mp3_url or item.url), None))
