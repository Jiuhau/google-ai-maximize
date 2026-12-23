"""The image page of AI Studio: makes a picture from words, or changes pictures sent along.

Called by aistudio.py, which has the window, the settings all pages share and the one press of Run.
"""

import hashlib
import re
from contextlib import suppress
from pathlib import Path
from urllib.parse import quote

import aistudio as studio
from aistudio import BUTTON, COMBO, TEXT, Failure, browser, clean, find, has, valid, wait_for

RADIO = 13
BACKGROUNDS = {"auto": "Auto", "opaque": "Opaque", "transparent": "Transparent"}
SAVE_SECONDS = 60  # for one picture; those in 8K are large


# ---- What a page snapshot says. ----

def replies(nodes):
    """The turns of the reply, without the thoughts: those have no toolbar."""
    return [turn[:studio.strip(turn)] for turn in studio.turns(nodes, "model") if studio.strip(turn) < len(turn)]


def pictures(nodes):
    """The download button of every finished picture, in order."""
    return [n for turn in replies(nodes) for n in turn
            if n.type == BUTTON and has(n, "download-button") and n.enabled]


def loaded(nodes):
    return sum(has(n, "loaded-image") for turn in replies(nodes) for n in turn)


def words(nodes):
    return "\n\n".join(filter(None, map(studio.text_of, replies(nodes))))


def shown(nodes, name):
    """What a drop-down list of the settings stands at. None if the model does not have it."""
    at = next((i for i, n in enumerate(nodes) if n.type == COMBO and n.name == name), None)
    return None if at is None else next((n.name for n in nodes[at + 1:at + 6] if n.type == TEXT), "")


def choices(nodes, name):
    """The buttons of a setting that has them side by side."""
    at = next((i for i, n in enumerate(nodes) if n.name == name and has(n, "toggle-group")), None)
    found = []
    for node in nodes[at + 1:] if at is not None else []:
        if node.type != RADIO:
            break
        found.append(node)
    return found


# ---- Settings. ----

def choose(window, name, title, wanted):
    """Pick from a drop-down list, or say what it offers. Nothing is sent here."""
    now = shown(window.nodes(), name)
    if now == wanted:
        return
    if now is None:
        raise Failure("UNSUPPORTED_SETTING", f"这个模型不能选{title}。")
    options = lambda nodes: [n for n in nodes if has(n, "mat-mdc-option")]
    window.press(lambda nodes: find(nodes, COMBO, name))
    offered = [n.name for n in wait_for(lambda: options(window.nodes()), 5) or []]
    if wanted not in offered:
        raise Failure("UNSUPPORTED_SETTING", f"这个模型的{title}只有：" + "、".join(offered) + "。")
    window.press(lambda nodes: next((n for n in options(nodes) if n.name == wanted), None))
    if not wait_for(lambda: (n := window.nodes()) and not options(n) and shown(n, name) == wanted, 5):
        raise Failure("PAGE_CHANGED", f"{title}没有切换成功。")


def choose_background(window, wanted):
    label = BACKGROUNDS[wanted]
    pick = lambda nodes: next((n for n in choices(nodes, "Background") if n.name == label), None)
    now = pick(window.nodes())
    if not now or not now.enabled:
        if wanted == "auto":
            return
        raise Failure("UNSUPPORTED_SETTING", "这个模型不能选背景。")
    if has(now, "ms-button-active"):
        return
    window.press(pick)
    if not wait_for(lambda: (n := pick(window.nodes())) and has(n, "ms-button-active"), 5):
        raise Failure("PAGE_CHANGED", "背景没有切换成功。")


def prepare(window, request):
    """Every setting is made each time, whatever an earlier visit may have left."""
    choose(window, "Aspect ratio", "比例", request.get("aspectRatio") or "Auto")
    if request.get("resolution"):
        choose(window, "Resolution", "分辨率", request["resolution"])
    choose_background(window, request.get("background") or "auto")
    studio.choose_search(window, bool(request.get("webSearch")))
    studio.enter(window, request["prompt"])
    # Last, as the page stores them in the account's Drive at once.
    if request.get("files"):
        studio.attach(window, request["files"])
    return studio.ready_to_run(window, request["model"])


# ---- The pictures. ----

def paint(window, before):
    def look(nodes, known):
        count = len(pictures(nodes))
        return count, loaded(nodes), words(nodes), None if count else studio.notice(nodes, known)

    def settled(state, nodes, elapsed):
        count, ready, text, seen = state
        if count and ready >= count:
            return True
        if seen:
            raise Failure(seen[0], seen[1], "completed")
        if elapsed > studio.START_SECONDS:
            if not studio.turns(nodes, "user"):
                raise Failure("STUDIO_UNCONFIRMED", "按下运行后页面没有出现这条消息。", "unknown")
            if not count:
                raise Failure("STUDIO_EMPTY", "没有给出图片。" + (f"模型说：{clean(text)}" if text else ""), "completed")
            return True  # it can be downloaded, even if the page does not show it
        return False
    return studio.follow(window, before, look, settled)


def kind(data):
    if data[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if data[:3] == b"\xff\xd8\xff":
        return "jpg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp"
    return None


def save(window, downloads, stage):
    """Download every picture into `stage`: (their files, how many could not be had).

    Asking twice generates nothing.
    """
    before = set(downloads.iterdir())
    new = lambda: set(downloads.iterdir()) - before

    def arrived():
        files = new()
        # The browser gives a file its own name only when it is complete.
        if any(file.suffix == ".crdownload" for file in files):
            return None
        return next(((data, kind(data)) for file in files if kind(data := file.read_bytes())), None)

    def fetch(index):
        for _ in range(2):
            if studio.declines_drive(window.nodes()):
                studio.attempt(window, studio.declines_drive)
            studio.attempt(window, lambda nodes: next(iter(pictures(nodes)[index:index + 1]), None))
            found = wait_for(lambda: studio.quietly(arrived), SAVE_SECONDS)
            if found:
                return found
        raise Failure("DOWNLOAD_FAILED", f"第 {index + 1} 张图没有下载下来。", "completed")

    def clear():
        for file in new():
            with suppress(OSError):
                file.unlink()
    saved, count = [], len(pictures(window.nodes()))
    try:
        for index in range(count):
            data, extension = fetch(index)
            name = f"image-{index + 1}.{extension}"
            (stage / name).write_bytes(data)
            saved.append(dict(name=name, sizeBytes=len(data), sha256=hashlib.sha256(data).hexdigest()))
            clear()
    except Failure:
        if not saved:
            raise
    finally:
        clear()
    if not saved:
        raise Failure("DOWNLOAD_FAILED", "", "completed")
    return saved, count - len(saved)


# ---- One request. ----

def accepted(request):
    files = request.get("files")
    return (valid(request.get("model")) and re.fullmatch(r"[a-z0-9.-]{1,64}", request["model"])
            and valid(request.get("prompt")) and request.get("webSearch") in (None, True, False)
            and all(request.get(key) is None or valid(request[key]) for key in ("aspectRatio", "resolution"))
            and request.get("background") in (None, *BACKGROUNDS)
            and (files is None or isinstance(files, list) and all(valid(f) and Path(f).is_absolute() for f in files))
            and valid(request.get("stagingDir")) and Path(request["stagingDir"]).is_dir())


def handle(request, announce):
    if not accepted(request):
        raise Failure("INVALID_REQUEST", "Invalid AI Studio request.")
    if not all(Path(file).is_file() for file in request.get("files") or []):
        raise Failure("UPLOAD_FAILED", "要附的文件已经不在原处。")
    vault = studio.Vault(request.get("accountId"))
    with vault.locked():
        exe, profile = browser.browser_profile(vault)
        downloads = profile.parent / "downloads"
        downloads.mkdir(exist_ok=True)
        for left in reversed(range(studio.OPENINGS)):
            with studio.opened(exe, profile, studio.PAGE + quote(request["model"], safe=""), downloads) as window:
                try:
                    studio.arrive(window, request["model"], False)
                except studio.Welcome:
                    if left:
                        continue
                    raise
                return answered(window, request, announce, downloads)


def answered(window, request, announce, downloads):
    before = prepare(window, request)
    announce()
    try:
        seconds = paint(window, before)
        text = words(window.nodes())
        files, missing = save(window, downloads, Path(request["stagingDir"]))
        result = dict(model=request["model"], generationSeconds=round(seconds, 1), files=files)
        return dict(result, **(dict(text=text) if text else {}), **(dict(missingImages=missing) if missing else {}))
    except Failure:
        raise
    except Exception:
        raise Failure("WORKER_ERROR", "AI Studio 已提交，读取结果时出错。", "unknown") from None
