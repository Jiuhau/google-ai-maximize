"""gemini.music: the web client's music tool (inner[49]=21)."""

import media
from features import av

NAME = "gemini.music"
OPERATIONS = ("song", "instrumental")
READS = ("get",)
TIMEOUT = av.TIMEOUT
DEFERRED = True
VOCALS = {"song": (2, 27), "instrumental": (1, 26)}  # vocal code, web tool chip
LENGTHS = {"short": (4, 42), "standard": (5, 43)}  # length code, web tool chip (read 2026-12-25)

default_model = media.auto_model


def accepts(data):
    return data.get("length") in (None, *LENGTHS)


def meta(data):
    return dict(kind=data["operation"])


def layout(inner, headers):
    inner[67] = 0


def rewrite(data):
    code, chip = VOCALS[data["operation"]]
    length, *chips = LENGTHS.get(data.get("length"), (None,))
    return av.rewrite(21, [*chips, chip], [None] * 6 + [[None, None, [length, code]]], layout)


def prompt(data):
    return data["prompt"]


async def collect(ctx, turn, meta):
    return await av.collect(ctx, turn, meta, "mp3", lambda parsed: next(
        (item.mp3_url or item.url for item in parsed[5] if item.mp3_url or item.url), None))
