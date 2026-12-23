"""AI Studio transcription worker: one audio file per process, on the page's speech-to-text models.

The window, the start of the page and the reply lines are those of aistudio.py. The transcript
goes into `stagingDir` as transcript.json, as it can be far longer than a reply line should be.
"""

import hashlib
import json
import re
import sys
import time
from pathlib import Path
from urllib.parse import quote

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import aistudio as studio
import dedicated_browser as browser
from aistudio import BUTTON, COMBO, TEXT, clean, find, has, wait_for
from vault import Failure, Vault, valid

DETECT = "Detect"
TOKENS_PER_SECOND = 32  # what the page counts for audio of any format (seen 2026-12-23)
# The limits in Google's documentation of these models.
LONGEST = 8 * 3600
LONGEST_WITH_SPEAKERS = 15 * 60
UPLOAD_SECONDS = 1200
WORDS_SECONDS = 600  # for the word times of all segments together
SENTENCE_SECONDS = 30
# Word times fill the model's output: with them, 17 minutes of dense Chinese speech were cut off
# after 11:39 (seen 2026-12-23). Left to choose, the worker asks for them up to this length.
WORDS_UP_TO = 10 * 60
# What the page writes behind a transcript that ran into that limit.
CUT_OFF = re.compile(r"\W*(?:转写内容已被截断|Transcri\w+ (?:\w+ ){0,3}(?:truncated|cut off))[^\n]*", re.I)
RANGE = re.compile(r"\s*([\d:.]+)\s*[-–]\s*([\d:.]+)\s*")


# ---- What a page snapshot says. ----

def upload_button(nodes):
    return find(nodes, BUTTON, cls="upload-file-menu-item")


def start_button(nodes):
    return find(nodes, BUTTON, cls="stt-transcribe-button")


def language_box(nodes):
    return find(nodes, COMBO, cls="mat-mdc-select-multiple")


def languages(nodes):
    """Every language offered, with whether it is chosen."""
    return {n.name: has(n, "mdc-list-item--selected") for n in nodes
            if has(n, "mat-mdc-option") and not has(n, "select-all-option")}


def language(name):
    return lambda nodes: next((n for n in nodes if has(n, "mat-mdc-option") and n.name == name), None)


def switch(name):
    return lambda nodes: find(nodes, BUTTON, name, "mdc-switch")


def audio_tokens(nodes):
    """How many tokens the page counts for the chosen file. None while it is still being read."""
    start = next((i for i, n in enumerate(nodes) if has(n, "record-audio-menu-item")), len(nodes))
    end = next((i for i in range(start, len(nodes)) if has(nodes[i], "stt-transcribe-button")), None)
    if end is None or not nodes[end].enabled:
        return None
    counts = [re.fullmatch(r"([\d,.\s]+) tokens?", n.name) for n in nodes[start:end] if n.type == TEXT]
    return next((int(re.sub(r"\D", "", m[1])) for m in counts if m), None)


def seconds(clock):
    total = 0.0
    for part in clock.split(":"):
        total = total * 60 + float(part)
    return round(total, 2)


def span(text):
    match = RANGE.fullmatch(text)
    try:
        return (seconds(match[1]), seconds(match[2])) if match else None
    except ValueError:
        return None


def segments(nodes):
    """The transcript as the page lays it out: a time range, the speaker if it names one, the words."""
    found = []
    for node in studio.answer(nodes):
        times = has(node, "stt-time-range") and span(node.name)
        if times:
            found.append(dict(start=times[0], end=times[1], text=""))
        elif node.type == TEXT and node.name.strip():
            if CUT_OFF.fullmatch(node.name):
                continue
            name = re.fullmatch(r"(?:Speaker|说话人|发言人) ?\d{1,2}", node.name.strip())
            if not found or name and (found[-1]["text"] or "speaker" in found[-1]):  # without times
                found.append(dict(start=None, end=None, text=""))
            if name:
                found[-1]["speaker"] = name[0]
            else:
                found[-1]["text"] += node.name
    for segment in found:
        segment["text"] = segment["text"].strip()
    return [segment for segment in found if segment["text"]]


def cut_off(nodes, found, length):
    """The page says so, or the last words come long before the end, which silence can also cause."""
    end = found[-1]["end"]
    return end is not None and length - end > max(60, length / 10) or any(node.type == TEXT and CUT_OFF.fullmatch(node.name) for node in studio.answer(nodes))


def replied(nodes):
    """Whether the model's turn is over, with or without words in it."""
    turns = studio.turns(nodes, "model")
    return bool(turns) and studio.strip(turns[-1]) < len(turns[-1])


def bubbles(nodes):
    """The words with their times in every bubble that a time range opened: one may outlast the next."""
    found = []
    for start in (i for i, n in enumerate(nodes) if has(n, "stt-word-timestamps-popover")):
        words = []
        inside = iter(nodes[start + 1:])
        for node in inside:
            times = node.type == TEXT and span(node.name)
            word = next(inside, None) if times else None
            if not word or word.type != TEXT:
                break
            words.append(dict(start=times[0], end=times[1], text=word.name))
        if words:
            found.append(words)
    return found


def bare(text):
    return re.sub(r"\s+", "", text)


def sentences(text, words):
    """One long segment cut after its sentences, at pauses, and before it gets too long to be of use."""
    parts, at, first = [], 0, None
    for i, word in enumerate(words):
        begin = text.find(word["text"].strip(), at)
        if begin < 0:
            return None
        first = begin if first is None else first
        start = parts[-1]["next"] if parts else 0
        at = begin + len(word["text"].strip())
        after = words[i + 1] if i + 1 < len(words) else None
        ended = re.search(r"[。！？!?…]\W*$", word["text"]) or re.search(r"\.\W*$", word["text"]) and text[at:at + 1].isspace()
        if (not after or ended or after["start"] - word["end"] >= 1.5
                or after["end"] - words[start]["start"] > SENTENCE_SECONDS):
            parts.append(dict(start=words[start]["start"], end=word["end"], text=text[first:at].strip(), next=i + 1))
            first = None
    return [{key: part[key] for key in ("start", "end", "text")} for part in parts]


# ---- One file. ----

def look(window):
    nodes = window.nodes()
    problem = studio.blocked(nodes)
    if problem:
        raise problem
    if studio.dialog(nodes):
        raise Failure("CONSENT_REQUIRED", "AI Studio 弹出了需要本人处理的窗口：" + clean(studio.dialog(nodes).name))
    return nodes


def flip(window, name, wanted):
    """The page keeps its switches from one visit to the next, so each is set every time."""
    now = switch(name)(window.nodes())
    if not now or not now.enabled:
        if wanted:
            raise Failure("UNSUPPORTED_SETTING", f"页面上没有可用的 {name} 开关。")
        return
    if has(now, "mdc-switch--selected") == wanted:
        return
    window.press(switch(name))
    if not wait_for(lambda: (n := switch(name)(window.nodes())) and has(n, "mdc-switch--selected") == wanted, 5):
        raise Failure("PAGE_CHANGED", f"{name} 开关没有切换成功。")


def choose_languages(window, wanted):
    """None means that the page finds out by itself."""
    wanted = wanted or [DETECT]
    box = language_box(window.nodes())
    if not box:
        raise Failure("PAGE_CHANGED", "没有找到选语言的地方。")
    if wanted == [DETECT] and box.name == DETECT:
        return
    window.press(language_box)
    offered = wait_for(lambda: languages(window.nodes()), 5)
    if not offered:
        raise Failure("PAGE_CHANGED", "语言列表没有打开。")
    names = {name.casefold(): name for name in offered}
    unknown = [name for name in wanted if name.casefold() not in names]
    if unknown:
        raise Failure("UNSUPPORTED_SETTING", "页面上没有这些语言：" + "、".join(unknown) + "。")
    target = {names[name.casefold()] for name in wanted}
    chosen = lambda: {name for name, on in languages(window.nodes()).items() if on}
    # Choosing a language clears Detect and the other way round, so those wanted come first.
    for add in (True, False):
        for name in offered:
            if (name in target) == add and (name in chosen()) != add:
                window.press(language(name))
                wait_for(lambda: (name in chosen()) == add, 3)
    if chosen() != target:
        raise Failure("PAGE_CHANGED", "语言没有选成功。")


def upload(window, path, longest):
    """Hand over the file and return its length in seconds."""
    known = frozenset(n.name for n in window.nodes())

    def failed(words=""):
        seen = studio.notice(window.nodes(), known)
        return Failure("UPLOAD_FAILED", words or (seen[1] if seen else ""))
    if not window.pick_file(upload_button, path):
        raise failed()
    if not wait_for(lambda: start_button(look(window)), 30):
        raise failed("页面没有收下这个文件，可能不是它支持的音频。")
    counted = lambda: (nodes := look(window)) and (audio_tokens(nodes) or not start_button(nodes) and "gone")
    tokens = wait_for(counted, UPLOAD_SECONDS, every=1)
    if not tokens or tokens == "gone":
        raise failed()
    length = tokens / TOKENS_PER_SECOND
    if length > longest * 1.01:
        raise Failure("UNSUPPORTED_SETTING", f"音频约 {length / 60:.0f} 分钟，超过上限 {longest // 60} 分钟"
                      + ("（区分说话人时）。" if longest == LONGEST_WITH_SPEAKERS else "。"))
    return length


def prepare(window, request):
    """Settings as asked and the file taken in. Nothing is sent here."""
    speakers, words = request["speakers"], request.get("wordTimestamps")
    flip(window, "Smart transcription", False)  # it rules out the other two
    flip(window, "Speaker labels", speakers)
    choose_languages(window, request.get("languages"))
    length = upload(window, request["file"], LONGEST_WITH_SPEAKERS if speakers else LONGEST)
    words = length <= WORDS_UP_TO if words is None else words
    flip(window, "Word timestamps", words)
    nodes = look(window)
    if not audio_tokens(nodes):
        raise Failure("PAGE_CHANGED", "转写按钮不可用。")
    if not studio.shows(nodes, request["model"]):
        raise Failure("MODEL_UNAVAILABLE", f"AI Studio 没有切到模型 {request['model']}。")
    if not studio.unpaid(nodes):
        raise Failure("PAID_KEY", "页面没有显示“No API key selected”，可能会用付费密钥，未发送。")
    for name, wanted in (("Smart transcription", False), ("Word timestamps", words), ("Speaker labels", speakers)):
        now = switch(name)(nodes)
        if (has(now, "mdc-switch--selected") if now else False) != wanted:
            raise Failure("PAGE_CHANGED", f"{name} 开关自己变了，没有发送。")
    return nodes, length, words


def transcribe(window, before, length):
    """Press the button once and wait for the transcript. Never presses it again."""
    known = frozenset(n.name for n in before)
    if not window.press(start_button):
        raise Failure("STUDIO_UNCONFIRMED", "没有确认转写按钮是否按下。", "unknown")
    started = time.monotonic()
    # 17 minutes of audio took 39 seconds.
    limit = 300 + length / 10
    last, quiet, finished, began = None, 0, 0, False
    while True:
        time.sleep(.5)
        nodes = window.nodes()
        elapsed = time.monotonic() - started
        problem = studio.blocked(nodes)
        if problem:
            raise Failure(problem.error["code"], problem.error["message"], "unknown")
        if elapsed > limit:
            raise Failure("TRANSCRIPT_TIMEOUT", f"等了 {limit / 60:.0f} 分钟。", "unknown")
        if studio.declines_drive(nodes):
            studio.attempt(window, studio.declines_drive)
            continue
        if studio.dialog(nodes):
            raise studio.unexpected(nodes, began)
        found = segments(nodes)
        began = began or bool(found)
        # The words of a transcript are no error messages, whatever they say. An error has no times.
        sure = any(segment["start"] is not None for segment in found) or sum(len(segment["text"]) for segment in found) > 300
        seen = None if sure else studio.notice(nodes, known)
        state = found, seen
        ended = bool(found or seen or replied(nodes))
        quiet = quiet + 1 if ended and state == last else 0
        finished = finished if quiet else elapsed
        last = state
        if quiet >= 4:
            if seen:
                # The message itself is read as a segment, too.
                raise studio.told(seen, partial=clean(" ".join(segment["text"] for segment in found)) not in ("", seen[1]))
            if found:
                return found, finished, cut_off(nodes, found, length)
            if elapsed > studio.START_SECONDS:
                raise Failure("STUDIO_EMPTY", "没有转写出文字，音频里可能没有人说话。", "completed")
        if elapsed > studio.START_SECONDS and not studio.turns(nodes, "user") and start_button(nodes):
            raise Failure("STUDIO_UNCONFIRMED", "按下转写后页面没有反应。", "unknown")


def read_words(window, found):
    """The words of each segment with their times, or None where the page does not show them."""
    deadline = time.monotonic() + WORDS_SECONDS
    words, failures = [], 0
    for index, segment in enumerate(found):
        nth = lambda nodes: next(iter([n for n in studio.answer(nodes) if has(n, "stt-time-range")][index:index + 1]), None)

        def shown():
            return next((own for own in bubbles(window.nodes())
                         if bare("".join(word["text"] for word in own)) == bare(segment["text"])
                         and segment["start"] - 1 <= own[0]["start"] <= segment["end"] + 1), None)
        got = None
        for _ in range(2):
            # When two segments failed, the others will too, and the account is kept waiting.
            if not got and failures < 2 and time.monotonic() < deadline:
                studio.attempt(window, nth)
                got = wait_for(shown, min(5 + len(segment["text"]) / 300, max(0, deadline - time.monotonic())), every=.2)
        failures = 0 if got else failures + 1
        if got and index + 1 < len(found):
            studio.attempt(window, nth)  # closes it again
        words.append(got)
    return words


def transcript(found, words, speakers):
    """What is handed over. Without speakers the page gives one segment for all, cut here into sentences."""
    if not speakers:
        found = [{key: value for key, value in segment.items() if key != "speaker"} for segment in found]
    rows, flat = [], []
    for segment, own in zip(found, words):
        flat += [dict(word, **({"speaker": segment["speaker"]} if "speaker" in segment else {})) for word in own or []]
        rows += (own and not speakers and sentences(segment["text"], own)) or [segment]
    return dict(text="\n".join(segment["text"] for segment in found), segments=rows, words=flat)


def accepted(request):
    names = request.get("languages")
    return (isinstance(request, dict) and request.get("action") == "transcribe" and valid(request.get("model"))
            and re.fullmatch(r"[a-z0-9.-]{1,64}", request["model"]) and valid(request.get("file")) and Path(request["file"]).is_absolute()
            and isinstance(request.get("speakers"), bool)
            and request.get("wordTimestamps") in (None, True, False)
            and (names is None or isinstance(names, list) and names and all(valid(name) for name in names))
            and valid(request.get("stagingDir")) and Path(request["stagingDir"]).is_dir())


def handle(request, announce):
    if not isinstance(request, dict) or not accepted(request):
        raise Failure("INVALID_REQUEST", "Invalid AI Studio request.")
    if not Path(request["file"]).is_file():  # it may have waited for hours
        raise Failure("UPLOAD_FAILED", "要转写的文件已经不在原处。")
    vault = Vault(request.get("accountId"))
    with vault.locked():
        exe, profile = browser.browser_profile(vault)
        downloads = profile.parent / "downloads"
        downloads.mkdir(exist_ok=True)
        for left in reversed(range(studio.OPENINGS)):
            # With a download folder it starts muted, as for speech: the page has a player.
            with studio.opened(exe, profile, studio.PAGE + quote(request["model"], safe=""), downloads) as window:
                try:
                    studio.load(window, request["model"], upload_button)
                except studio.Welcome:
                    if left:
                        continue
                    raise
                return answered(window, request, announce)


def answered(window, request, announce):
    before, length, timed = prepare(window, request)
    announce()
    try:
        found, taken, cut = transcribe(window, before, length)
        # From here on it is paid for: missing word times must not lose it.
        words = [None] * len(found)
        if timed:
            try:
                words = read_words(window, found)
            except Exception:
                pass
        data = json.dumps(transcript(found, words, request["speakers"]), ensure_ascii=False).encode()
        (Path(request["stagingDir"]) / "transcript.json").write_bytes(data)
        return dict(model=request["model"], generationSeconds=round(taken, 1), audioSeconds=round(length, 1), wordTimestamps=timed,
                    **(dict(segmentsWithoutWords=words.count(None)) if timed and None in words else {}),
                    **(dict(cutOff=True, transcribedSeconds=found[-1]["end"]) if cut else {}),
                    file=dict(name="transcript.json", sizeBytes=len(data), sha256=hashlib.sha256(data).hexdigest()))
    except Failure:
        raise
    except Exception:
        raise Failure("WORKER_ERROR", "AI Studio 已提交，读取结果时出错。", "unknown") from None


if __name__ == "__main__":
    studio.main(handle)
