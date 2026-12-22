"""Registry of direct file-producing features. A new feature adds one module and one line here.

A module provides NAME, OPERATIONS (send), READS (public free operations), TIMEOUT,
default_model(models), meta(data), rewrite(data), prompt(data) and
`async collect(ctx, turn, meta)`, which returns the payload or None when the reply
carries no deliverable. Optional: `accepts(data)`, `chat_options(data)` and `DEFERRED`.
Contract: docs/direct-media.md.
"""

from features import canvas, image, learning, music, slides, video

ACTIONS = {
    "image": image,
    "canvas": canvas,
    "slides": slides,
    "music": music,
    "video": video,
    "learning": learning,
}


def capabilities():
    return {feature.NAME: [*feature.OPERATIONS, *feature.READS] for feature in ACTIONS.values()}
