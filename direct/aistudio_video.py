"""AI Studio video worker: one prompt per process, with local pictures if wanted, one MP4 back.

The window, the start of the page and the reply lines are those of aistudio.py. The page only
makes videos for accounts that save their chats in Google Drive; that is never turned on here.
"""

import hashlib
import re
import sys
import time
from contextlib import suppress
from pathlib import Path
from urllib.parse import quote

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import aistudio as studio
import dedicated_browser as browser
from aistudio import BUTTON, COMBO, OPTION, TEXT, clean, find, has, wait_for
from vault import Failure, Vault, valid

SLIDER, NUMBER = 15, 16
ASPECTS = ("Auto", "16:9", "9:16")
RESOLUTIONS = ("360p", "720p", "1080p", "4k")
SHORTEST, LONGEST = 3, 15
# How long the page may stand still after a run before the lack of a video counts.
SETTLE_SECONDS = 8
DOWNLOAD_SECONDS = 180


# ---- What a page snapshot says. ----

def duration(kind):
    return lambda nodes: find(nodes, kind, "Video duration in seconds")


def arrived(nodes):
    return studio.prompt_box(nodes) and studio.run_button(nodes) and duration(SLIDER)(nodes)


def shown(nodes, name):
    """What a drop-down stands on."""
    at = next((i for i, n in enumerate(nodes) if n.type == COMBO and n.name == name), None)
    return None if at is None else next((n.name for n in nodes[at:at + 4] if n.type == TEXT), None)


def video_button(nodes):
    """The download button of the finished video."""
    return next((n for turn in studio.turns(nodes, "model") for n in turn
                 if n.type == BUTTON and has(n, "download-button") and n.enabled), None)


def stalled(nodes):
    """The page's own remark that nothing has come from the model for a while."""
    return next((n.name for n in nodes if n.type == TEXT and n.name.startswith("No new activity")), "")


def complaint(nodes, known):
    """An error message. The page names the chat after the prompt, whose words are none."""
    return studio.notice([n for n in nodes if not has(n, "mode-title")], known)


def drive_off(nodes):
    title = studio.dialog(nodes)
    return bool(title) and title.name.startswith("Temporary Chat is not supported")


# ---- One video. ----

def choose(window, name, label):
    if shown(window.nodes(), name) == label:
        return
    box = lambda nodes: find(nodes, COMBO, name)
    now = box(window.nodes())
    if not now or not now.enabled:
        raise Failure("UNSUPPORTED_SETTING", f"页面上不能设置 {name}。")
    window.press(box)
    options = wait_for(lambda: [n.name for n in window.nodes() if has(n, "mat-mdc-option")], 5) or []
    if label not in options:
        raise Failure("UNSUPPORTED_SETTING", f"页面上的 {name} 只有：" + "、".join(options) + "。")
    window.press(lambda nodes: find(nodes, OPTION, label, "mat-mdc-option"))
    if not wait_for(lambda: (n := window.nodes()) and shown(n, name) == label and not any(has(x, "mat-mdc-option") for x in n), 5):
        raise Failure("PAGE_CHANGED", f"{name} 没有切换成功。")


def number(window, kind):
    element = window.element(duration(kind))
    return element and window._pattern(element, 10003, "IUIAutomationRangeValuePattern")


def lasts(window, seconds):
    """Whether both the slider and the number beside it say so."""
    return all((pattern := number(window, kind)) and round(pattern.CurrentValue) == seconds for kind in (SLIDER, NUMBER))


def choose_duration(window, seconds):
    """By the slider: the page ignores what is put into the number field this way."""
    if lasts(window, seconds):
        return
    slider = number(window, SLIDER)
    if slider:
        slider.SetValue(seconds)
    if not wait_for(lambda: lasts(window, seconds), 5):
        raise Failure("PAGE_CHANGED", "视频时长没有设置成功。")


def prepare(window, request):
    """Settings as asked, the prompt and the pictures. Nothing is sent here."""
    wanted = {"Aspect ratio": request["aspectRatio"], "Video Resolution": request["resolution"]}
    # Left on something by an earlier visit it would rule out the others.
    if shown(window.nodes(), "Video Task") is not None:
        wanted["Video Task"] = "Unspecified"
    for name, label in wanted.items():
        choose(window, name, label)
    choose_duration(window, request["durationSeconds"])
    studio.enter(window, request["prompt"])
    if request.get("files"):
        studio.attach(window, request["files"])
    nodes = studio.ready_to_run(window, request["model"])
    if any(shown(nodes, name) != label for name, label in wanted.items()) or not lasts(window, request["durationSeconds"]):
        raise Failure("PAGE_CHANGED", "视频设置自己变了，没有发送。")
    return nodes


class Watched:
    """The window, noting whether the page ever showed that it is generating."""

    def __init__(self, window):
        self.window, self.press, self.started = window, window.press, False

    def nodes(self):
        nodes = self.window.nodes()
        self.started = self.started or studio.running(nodes)
        return nodes


def generate(window, before):
    """Press Run once and wait for the video. Returns how long that took."""
    window, stopped = Watched(window), None

    def look(nodes, known):
        nonlocal stopped
        if video_button(nodes):
            return True, "", None
        stopped = stopped or time.monotonic()
        return False, studio.text_of(studio.answer(nodes)), complaint(nodes, known)

    def settled(state, nodes, elapsed):
        ready, words, seen = state
        if ready:
            return True
        if time.monotonic() - stopped < SETTLE_SECONDS:
            return False
        if seen:
            raise Failure(seen[0], seen[1], "completed")
        if elapsed <= studio.START_SECONDS:
            return False
        if not studio.turns(nodes, "user"):
            raise Failure("STUDIO_UNCONFIRMED", "按下运行后页面没有出现这条消息。", "unknown")
        raise Failure("STUDIO_EMPTY", "没有给出视频，" + (f"只回了文字：{clean(words)}" if words else "也没有说明原因。"), "completed")

    try:
        return studio.follow(window, before, look, settled)
    except Failure as exc:
        nodes = window.nodes()
        seen = complaint(nodes, frozenset(n.name for n in before))
        # A limit told in a dialog when something had begun, or by the words below its title:
        # `follow` takes neither for sure.
        if exc.error["code"] == "STUDIO_UNCONFIRMED" and studio.dialog(nodes) and seen:
            raise studio.told(seen, partial=True) from None
        if exc.error["code"] == "REPLY_TIMEOUT":
            began = "页面显示远端已经开始生成。" if window.started else "页面没有显示远端开始生成。"
            raise Failure("REPLY_TIMEOUT", began + (seen[1] if seen else stalled(nodes)), "unknown") from None
        raise


def save_video(window, downloads, stage):
    """Download the finished video and hand it over in `stage`. Asking twice generates nothing."""
    before = set(downloads.iterdir())
    new = lambda: set(downloads.iterdir()) - before
    sizes = {}

    def saved():
        for file in new():
            # The browser gives a file its name once it is whole; the same size twice makes sure.
            if file.suffix.lower() == ".mp4":
                size = file.stat().st_size
                if size and sizes.get(file) == size:
                    return file.read_bytes()
                sizes[file] = size
        return None

    try:
        for _ in range(2):
            studio.attempt(window, video_button)
            if wait_for(new, 20):  # begun, so it is not asked for again
                data = wait_for(lambda: studio.quietly(saved), DOWNLOAD_SECONDS)
                if data:
                    (stage / "video.mp4").write_bytes(data)
                    return dict(name="video.mp4", sizeBytes=len(data), sha256=hashlib.sha256(data).hexdigest())
                break
        raise Failure("DOWNLOAD_FAILED", "", "completed")
    finally:
        for file in new():
            with suppress(OSError):
                file.unlink()


def accepted(request):
    files, seconds = request.get("files"), request.get("durationSeconds")
    return (request.get("action") == "video" and valid(request.get("model"))
            and re.fullmatch(r"[a-z0-9.-]{1,64}", request["model"]) and valid(request.get("prompt"))
            and request.get("aspectRatio") in ASPECTS and request.get("resolution") in RESOLUTIONS
            and type(seconds) is int and SHORTEST <= seconds <= LONGEST
            and (files is None or isinstance(files, list) and all(valid(f) and Path(f).is_absolute() for f in files))
            and valid(request.get("stagingDir")) and Path(request["stagingDir"]).is_dir())


def handle(request, announce):
    if not isinstance(request, dict) or not accepted(request):
        raise Failure("INVALID_REQUEST", "Invalid AI Studio request.")
    if not all(Path(file).is_file() for file in request.get("files") or []):  # it may have waited for hours
        raise Failure("UPLOAD_FAILED", "要附的图片已经不在原处。")
    vault = Vault(request.get("accountId"))
    with vault.locked():
        exe, profile = browser.browser_profile(vault)
        downloads = profile.parent / "downloads"
        downloads.mkdir(exist_ok=True)
        for left in reversed(range(studio.OPENINGS)):
            with studio.opened(exe, profile, studio.PAGE + quote(request["model"], safe=""), downloads) as window:
                try:
                    studio.load(window, request["model"], arrived)
                except studio.Welcome:
                    if left:
                        continue
                    raise
                return answered(window, request, announce, downloads)


def answered(window, request, announce, downloads):
    sent = False
    try:
        before = prepare(window, request)
        announce()
        sent = True
        seconds = generate(window, before)
        return dict(model=request["model"], generationSeconds=round(seconds, 1),
                    file=save_video(window, downloads, Path(request["stagingDir"])))
    except Failure as exc:
        # The page says so in place of the upload menu, or of a run: nothing was sent then.
        if exc.error["code"] in ("PAGE_CHANGED", "CONSENT_REQUIRED", "STUDIO_UNCONFIRMED") and drive_off(window.nodes()):
            raise Failure("CONSENT_REQUIRED", "视频要先由本人在 AI Studio 开启“保存到 Google Drive”"
                          "（页面提示 Temporary Chat is not supported）。") from None
        raise
    except Exception:
        raise Failure("WORKER_ERROR", "操作视频页面时出错。", "unknown" if sent else "notStarted") from None


if __name__ == "__main__":
    studio.main(handle)
