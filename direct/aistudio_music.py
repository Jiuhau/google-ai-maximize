"""The music page of AI Studio: a description in, one song out. Driven by aistudio.py.

Lyria 4 has a feed with its prompt box in place. The older models show a title first; pressing it
opens the prompt box, with a second view (Composer) that writes sections into the same text.
"""

import hashlib
import time
from contextlib import suppress
from pathlib import Path

import aistudio as studio
from aistudio import BUTTON, EDIT, TEXT, Failure, find, has, valid

RADIO = 13


# ---- What a page snapshot says. ----

def title_button(nodes):
    """What stands in for the prompt box of the older models until it is pressed."""
    return find(nodes, BUTTON, cls="empty-state__title-button")


def view(name):
    return lambda nodes: find(nodes, RADIO, name, "toggle-button")


def arrived(nodes):
    return title_button(nodes) or studio.prompt_box(nodes) and studio.run_button(nodes)


def composing(nodes):
    button = studio.run_button(nodes)
    return bool(button) and button.name.startswith(("Stop", "停止"))


def finished(nodes):
    button = studio.download_button(nodes)
    return bool(button and button.enabled) and not composing(nodes)


def song_title(nodes):
    return find(nodes, EDIT, cls="song-title")


def complaint(nodes, known, prompt):
    """An error message, as in studio.notice. The page repeats the prompt as plain text."""
    asked = " ".join(prompt.split())
    rest = [n for i, n in enumerate(nodes) if i == 0 or n.type != TEXT or " ".join(n.name.split()) not in asked]
    seen = studio.notice(rest, known)
    if seen:
        return seen
    failed = next((n for n in rest if n.type == TEXT and n.name not in known
                   and n.name.strip().startswith("Generation failed")), None)
    return failed and ("STUDIO_ERROR", studio.clean(failed.name))


# ---- One song. ----

def valid_request(request):
    return (valid(request.get("prompt")) and request.get("sections") in (None, True)
            and valid(request.get("stagingDir")) and Path(request["stagingDir"]).is_dir())


def prepare(window, request):
    """The prompt filled in. Nothing is sent here."""
    if title_button(window.nodes()):
        window.press(title_button)
        if not studio.wait_for(lambda: view("Text")(window.nodes()) or studio.prompt_box(window.nodes()), 8):
            raise Failure("PAGE_CHANGED", "音乐页面没有出现输入框。")
    nodes = window.nodes()
    if request.get("sections") and not view("Composer")(nodes):
        raise Failure("UNSUPPORTED_SETTING", "这个模型的页面没有分段编曲，请把段落写进 prompt。")
    text = view("Text")(nodes)
    if text and not has(text, "ms-button-active"):
        window.press(view("Text"))
    if not studio.wait_for(lambda: studio.prompt_box(window.nodes()), 5):
        raise Failure("PAGE_CHANGED", "音乐页面没有出现输入框。")
    studio.enter(window, request["prompt"])
    return studio.ready_to_run(window, request["model"])


class Watched:
    """The window, noting whether the page ever showed that it is composing.

    `follow` only passes on what the page shows once it has stopped.
    """

    def __init__(self, window):
        self.window, self.press, self.started = window, window.press, False

    def nodes(self):
        nodes = self.window.nodes()
        self.started = self.started or composing(nodes)
        return nodes


def compose(window, before, prompt):
    """Press Run once and wait for the song. Returns how long that took."""
    known = frozenset(n.name for n in before)
    pressed = time.monotonic()
    window, done = Watched(window), None

    def look(nodes, _):
        nonlocal done
        if not finished(nodes):
            done = None
            return composing(nodes), complaint(nodes, known, prompt)
        done = done or time.monotonic()
        return True, None

    def settled(state, nodes, elapsed):
        if done:
            return True
        busy, seen = state
        if seen:
            raise Failure(seen[0], seen[1], "completed")
        if busy or elapsed <= studio.START_SECONDS:
            return False
        # After most errors the page only takes the message back, without a word.
        if window.started:
            raise Failure("STUDIO_EMPTY", "页面停下来了，没有给出音乐，也没有说明原因。", "completed")
        raise Failure("STUDIO_UNCONFIRMED", "按下运行后页面没有反应。", "unknown")

    try:
        studio.follow(window, before, look, settled)
    except Failure as exc:
        # A limit told in a dialog when something had begun, or by the words below its title:
        # `follow` takes neither for sure.
        nodes = window.nodes() if exc.error["code"] == "STUDIO_UNCONFIRMED" else []
        seen = studio.dialog(nodes) and complaint(nodes, known, prompt)
        if seen:
            raise studio.told(seen, partial=True) from None
        raise
    return done - pressed


def save_song(window, downloads, stage):
    """Download the finished song and hand it over in `stage`. Asking twice generates nothing."""
    before = set(downloads.iterdir())
    sizes = {}

    def saved():
        for file in set(downloads.iterdir()) - before:
            # The browser gives a file its name once it is whole; the same size twice makes sure.
            if file.suffix.lower() in (".mp3", ".wav"):
                size = file.stat().st_size
                if size and sizes.get(file) == size:
                    return file.suffix.lower(), file.read_bytes()
                sizes[file] = size
        return None

    try:
        for _ in range(2):
            studio.attempt(window, studio.download_button)
            found = studio.wait_for(lambda: studio.quietly(saved), 20)
            if found:
                name = "song" + found[0]
                (stage / name).write_bytes(found[1])
                return dict(name=name, sizeBytes=len(found[1]), sha256=hashlib.sha256(found[1]).hexdigest())
        raise Failure("DOWNLOAD_FAILED", "", "completed")
    finally:
        for file in set(downloads.iterdir()) - before:
            with suppress(OSError):
                file.unlink()


def answered(window, request, announce, downloads):
    before = prepare(window, request)
    announce()
    try:
        seconds = compose(window, before, request["prompt"])
        result = dict(model=request["model"], generationSeconds=round(seconds, 1),
                      file=save_song(window, downloads, Path(request["stagingDir"])))
        with suppress(Exception):  # only a name; the song is safe
            title = window.filled(song_title).strip()
            if title:
                result["title"] = title[:200]
        return result
    except Failure:
        raise
    except Exception:
        raise Failure("WORKER_ERROR", "AI Studio 已提交，读取结果时出错。", "unknown") from None
