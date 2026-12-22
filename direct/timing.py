"""When each stage of this worker's one request was reached, in ms. Stage names only, no content."""

import time

started, stages = time.monotonic(), {}


def reset():
    global started
    started = time.monotonic()
    stages.clear()


def mark(name, *, last=False):
    if last or name not in stages:
        stages[name] = round((time.monotonic() - started) * 1000)
