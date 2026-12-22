"""Registry of direct file-producing features. A new feature adds one module and one line here.

A module provides NAME, OPERATIONS (send), READS (public free operations), TIMEOUT,
default_model(models), meta(data), rewrite(data), prompt(data) and
`async collect(ctx, turn, meta)`, which returns the payload or None when the reply
carries no deliverable. Contract: docs/direct-media.md.
"""

from features import canvas, image, slides

ACTIONS = {
    "image": image,
    "canvas": canvas,
    "slides": slides,
}


def capabilities():
    return {feature.NAME: [*feature.OPERATIONS, *feature.READS] for feature in ACTIONS.values()}
