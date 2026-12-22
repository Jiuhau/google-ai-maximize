"""gemini.podcast: an Audio Overview of one of this binding's deep research reports.

The only web entry point is the report's "Create > Audio Overview". Asking for an audio
overview in an ordinary chat makes Gemini write a song instead, so no free text source
is accepted here.
"""

import asyncio
import hashlib
import struct
import time

import media
from longrun.common import at, bad, check_new, foreign, history, send, settle, uncertain, web_model
from vault import Failure, digest, valid

NAME = "gemini.podcast"
CAPABILITIES = ("generate", "get")
TIMEOUT = 180
MAX_AUDIO = 100 * 1024 * 1024
PROMPT = "生成音频概览"
MODEL_NUMBER = 6  # the web client's automatic model
# History shows the reply's opening sentence before the card is attached to it.
CARD_WAIT, CARD_POLL = 90, 5
CHIP = "http://googleusercontent.com/audio_gen_chip/"
TYPES = {"audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/mp4": "m4a", "audio/wav": "wav",
         "audio/x-wav": "wav", "audio/ogg": "ogg"}


def validate(data, state):
    if not isinstance(data, dict) or data.get("operation") not in ("generate", "read"):
        raise bad()
    cid = data.get("externalConversationId")
    if not valid(cid) or data.get("prompt") is not None:
        raise bad()
    if data["operation"] == "read":
        record = state.get("podcasts", {}).get(data.get("externalId"))
        if not record or record["cid"] != cid:
            raise foreign()
        return record
    if cid not in state.get("research", {}):
        raise foreign()
    check_new(data, state)
    return None


def report(turns):
    """The research report document attached to one of the conversation's turns."""
    for turn in turns:
        item = at(turn, 3, 0, 0, 30, 0)
        if at(item, 3) and isinstance(at(item, 4), str) and item[4].strip():
            return item
    return None


def web_source(item):
    """The report as the web client's Create menu attaches it (inner[42], one document)."""
    return [[at(item, 0), "", at(item, 2), None, at(item, 4), at(item, 5), None, None, at(item, 8)]]


def rewrite(cid, item):
    def edit(inner, headers):
        # The web protobuf repeats a message here, so StreamGenerate wants the extra level
        # (a flat ["audio_gen_tool"] is refused with HTTP 400).
        inner[9] = [["audio_gen_tool"]]
        inner[17] = [[2]]
        inner[42] = web_source(item)
        inner[71] = [cid, None, None, None, None, None, None, ""]
    return media.web_tool(1, edit)


def audio_entries(node):
    """Media entries are [.., name at 2, .., [_, url] at 7, .., mime at 11, ..]."""
    if isinstance(node, list):
        mime, link = at(node, 11), at(node, 7, 1)
        if isinstance(mime, str) and mime.startswith("audio/") and isinstance(link, str) and link:
            yield node
            return
        children = node
    elif isinstance(node, dict):
        children = node.values()
    else:
        return
    for child in children:
        yield from audio_entries(child)


def chip(candidate):
    """(present, progress code). Code 1 was observed while generating."""
    for extra in at(candidate, 12) or []:
        link = at(extra, "61", 0, 0)
        if isinstance(link, str) and link.startswith(CHIP):
            return True, at(extra, "61", 3)
    return False, None


def is_audio_turn(turn):
    candidate = at(turn, 3, 0, 0)
    return chip(candidate)[0] or any(True for _ in audio_entries(candidate))


def stamp(entry):
    for index in (16, 17):
        seconds, nanos = at(entry, index, 0, 0), at(entry, index, 0, 1)
        if type(seconds) is int and seconds >= 0:
            return seconds * 1000 + (nanos or 0) // 1_000_000
    return 0


def measure(data):
    """Duration in milliseconds read from the file, for entries that do not state it."""
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        fmt, body = data.find(b"fmt "), data.find(b"data")
        rate = struct.unpack_from("<I", data, fmt + 16)[0] if fmt > 0 else 0
        return struct.unpack_from("<I", data, body + 4)[0] * 1000 // rate if rate and body > 0 else 0
    header = data.find(b"mvhd")
    if header > 0:
        wide = data[header + 4] == 1
        scale, length = struct.unpack_from(">IQ" if wide else ">II", data, header + (24 if wide else 16))
        return length * 1000 // scale if scale else 0
    return mpeg_duration(data)


def mpeg_duration(data):
    """Sum MPEG-1/2 layer III frames."""
    position, total = 0, 0.0
    if data[:3] == b"ID3" and len(data) > 10:
        size = 0
        for byte in data[6:10]:
            size = size << 7 | byte & 0x7F
        position = 10 + size
    rates = {3: (0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320),
             2: (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160)}
    frequencies = {3: (44100, 48000, 32000), 2: (22050, 24000, 16000), 0: (11025, 12000, 8000)}
    while position + 4 <= len(data):
        head = data[position:position + 4]
        version, layer = head[1] >> 3 & 3, head[1] >> 1 & 3
        rate, frequency = head[2] >> 4, head[2] >> 2 & 3
        if head[0] != 0xFF or head[1] & 0xE0 != 0xE0 or layer != 1 or version == 1 \
                or rate in (0, 15) or frequency == 3:
            position += 1
            continue
        bitrate = rates[3 if version == 3 else 2][rate] * 1000
        hertz = frequencies[version][frequency]
        samples = 1152 if version == 3 else 576
        total += samples / hertz
        position += samples // 8 * bitrate // hertz + (head[2] >> 1 & 1)
    return int(total * 1000)


def turn_result(turn, cid):
    return dict(externalId=at(turn, 0, 1), externalConversationId=cid, turnId=at(turn, 3, 0, 0, 0))


async def deliver(ctx, turn, cid):
    candidate = at(turn, 3, 0, 0)
    base = turn_result(turn, cid)
    entry = next(audio_entries(candidate), None)
    notice = at(candidate, 1, 0)
    notice = notice.replace(CHIP + "0", "").strip() if isinstance(notice, str) else ""
    note = {"notice": notice[:2000]} if notice else {}
    if entry is None:
        present, code = chip(candidate)
        # A failed generation keeps the card and its in-progress code; only the reply
        # turns finished (candidate[8] 1 -> 2) with no audio in it.
        running = present and code in (None, 1) and at(candidate, 8, 0) != 2
        state = "generating" if running else "failed"
        return dict(base, state=state, **note)
    with media.transport(ctx.client, downloads=True):
        data = await media.download(ctx.client, entry[7][1], limit=MAX_AUDIO)
    extension = TYPES.get(entry[11])
    duration = stamp(entry) or measure(data)
    if not extension or duration <= 0:
        raise ValueError("Unsupported audio")
    name = f"audio-overview.{extension}"
    with (ctx.stage / name).open("xb") as stream:
        stream.write(data)
    return dict(base, state="done", durationMs=duration, mimeType=entry[11], files=[
        dict(name=name, sizeBytes=len(data), sha256=hashlib.sha256(data).hexdigest())])


async def run(ctx):
    data, state = ctx.data, ctx.state
    cid = data["externalConversationId"]
    if data["operation"] == "read":
        turn = next((t for t in await history(ctx.client, cid, 20) if at(t, 0, 1) == data["externalId"]), None)
        if turn is None:
            raise Failure("TURN_MISMATCH", "The audio overview turn is no longer in the conversation.")
        return await deliver(ctx, turn, cid)

    turns = await history(ctx.client, cid, 20)
    item = report(turns)
    if item is None:
        raise Failure("TURN_MISMATCH", "This research has no finished report yet.")
    newest = turns[0]
    before = {at(turn, 0, 1) for turn in turns}
    metadata = [cid, at(newest, 0, 1), at(newest, 3, 0, 0, 0), *([None] * 6), ""]
    chat = ctx.client.start_chat(metadata=metadata, model=web_model(ctx.models, MODEL_NUMBER))
    key = digest(data["requestId"])
    check = await ctx.gate(key)
    await send(ctx, chat, PROMPT, check, rewrite(cid, item), TIMEOUT)
    # The conversation decides what happened, whatever the stream said.
    deadline = time.monotonic() + CARD_WAIT
    while True:
        try:
            fresh = [turn for turn in await history(ctx.client, cid, 20) if at(turn, 0, 1) not in before]
        except Exception:
            raise uncertain() from None
        turn = next((t for t in fresh if is_audio_turn(t)), None)
        if turn is not None or time.monotonic() >= deadline:
            break
        await asyncio.sleep(CARD_POLL)
    turn = turn or (fresh[0] if fresh else None)
    if turn is None:
        raise uncertain()
    result = turn_result(turn, cid)
    if not all(valid(value) for value in result.values()):
        raise uncertain()
    settle(state, key)
    state["chats"][cid] = [cid, result["externalId"], result["turnId"], *([None] * 6), ""]
    if not is_audio_turn(turn):
        ctx.vault.save(state)
        notice = at(turn, 3, 0, 0, 1, 0)
        return dict(result, state="failed", notice=str(notice or "")[:2000])
    state.setdefault("podcasts", {})[result["externalId"]] = dict(cid=cid)
    ctx.vault.save(state)
    return dict(result, state="generating")
