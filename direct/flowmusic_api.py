"""The Flow Music endpoints, over plain HTTP. No browser, no page script.

All of these were read off the wire from the site's own pages on 2026-12-26 (the request the chat
box makes was recorded with the request itself stopped, so it cost nothing). The shape of the
conversation call also matches what the public project deluxebear/flowmusic-cli (MIT) describes for
the older, non-`mono` form of the same API; nothing was copied from it.

The site has no reCAPTCHA, no Turnstile and no BotGuard (measured 2026-12-26), so nothing here has
to be computed by a page, and nothing here forges a check value.
"""

import json
import math
import os
import re
import time
import uuid
from urllib.parse import urlsplit

from vault import Failure

BASE = "https://www.flowmusic.app/__api"
MEDIA = "https://media.flowmusic.app/clips"
ORIGIN = "https://www.flowmusic.app"
TIMEOUT = 90
# What one song costs, measured on both accounts on 2026-12-26 (10,525 -> 10,520; 30,530 -> 30,525).
SONG_CREDITS = 5
# The two models the site offers, by the name its own requests carry.
MODELS = {"lyria-4": "Lyria 4", "lyria-3.5": "Lyria 3.5"}
FORMATS = {"wav": "audio/wav", "m4a": "audio/mp4"}
# Splitting a song always gives these four tracks; the site offers no choice of which to make.
STEM_TYPES = ("vocals", "drums", "bass", "other")
# A stem only ever exists as M4A: the `.wav` the clip record points at answers 404 (measured
# 2026-12-26 on both stems of a split). So stems are saved as M4A whatever the caller asked for.
STEM_FORMAT = "m4a"
# What a split costs, measured on 2026-12-26: nothing. The balance did not move across a split,
# and the account's own billing summary gained no row for it. The balance is still read before
# and after, so the result carries real numbers rather than this assumption.
STEM_CREDITS = 0
MAX_AUDIO_BYTES = 200 * 1024 * 1024


class Stale(Exception):
    """Flow Music did not take the token: worth renewing it once."""


def failed(code, message, state="notStarted"):
    return Failure(code, message, state)


def proxy():
    for key in ("GAM_PROXY", "HTTPS_PROXY", "https_proxy"):
        value = os.getenv(key, "").strip()
        if value:
            if urlsplit(value).scheme not in ("http", "https", "socks5", "socks5h"):
                raise Failure("INVALID_PROXY", "代理地址无效，请检查 GAM_PROXY。")
            return value
    return None


class Client:
    """One session against Flow Music, with one access token."""

    def __init__(self, token, state="notStarted"):
        from curl_cffi.requests import Session

        self.state = state  # what an error here means for the request that is under way
        self.http = Session(impersonate="chrome", proxy=proxy(), trust_env=False, headers={
            "Authorization": "Bearer " + token,
            "Origin": ORIGIN,
            "Referer": ORIGIN + "/",
            "content-type": "application/json",
        })

    def close(self):
        try:
            self.http.close()
        except Exception:
            pass

    def _answer(self, reply, what):
        status = reply.status_code
        if status == 200:
            try:
                return reply.json()
            except Exception:
                raise failed("API_CHANGED", f"Flow Music 的 {what} 回复不是 JSON。", self.state) from None
        if status in (401, 403):
            raise Stale()
        if status == 429:
            raise failed("RATE_LIMITED", "Flow Music 暂时限流了，稍后再试。", self.state)
        if status >= 500:
            raise failed("READ_FAILED", f"Flow Music 返回 {status}（{what}），可以稍后再试。", self.state)
        detail = ""
        try:
            detail = str(reply.json().get("detail", ""))[:200]
        except Exception:
            detail = reply.text[:200]
        raise failed("API_CHANGED", f"Flow Music 拒绝了 {what}（HTTP {status}{'：' + detail if detail else ''}）。",
                     self.state)

    def get(self, path, what):
        try:
            reply = self.http.get(BASE + path, timeout=TIMEOUT)
        except Exception:
            raise failed("READ_FAILED", f"连不上 Flow Music（{what}）。", self.state) from None
        return self._answer(reply, what)

    def post(self, path, body, what, state=None):
        try:
            reply = self.http.post(BASE + path, data=json.dumps(body).encode("utf-8"), timeout=TIMEOUT,
                                   allow_redirects=path != "/mono/conversation")
        except Exception:
            raise failed("READ_FAILED", f"连不上 Flow Music（{what}）。", state or self.state) from None
        return self._answer(reply, what)

    def asking(self, path, body, what):
        """A POST that may spend. Anything but a refused token means the outcome is not known."""
        was, self.state = self.state, "unknown"
        try:
            return self.post(path, body, what, state="unknown")
        finally:
            self.state = was

    def download(self, url, limit=MAX_AUDIO_BYTES):
        """The finished audio, straight from the site's media host. No token is needed there, and
        none is sent: the media host is not the API, and the token has no business leaving it."""
        try:
            reply = self.http.get(url, timeout=TIMEOUT,
                                  headers={"content-type": None, "Authorization": None})
        except Exception:
            return None
        if reply.status_code != 200 or not reply.content or len(reply.content) > limit:
            return None
        return reply.content


# ---- the calls themselves -------------------------------------------------------------------

def credits(client):
    """Credits left, and the grants that put them there."""
    body = client.get("/billing/credits", "余额")
    data = body.get("data") if isinstance(body, dict) else None
    if not isinstance(data, dict) or type(data.get("credits_remaining")) not in (int, float):
        raise failed("API_CHANGED", "Flow Music 的余额回复和预期不一样。", client.state)
    grants = []
    for row in body.get("add_token_transactions") or []:
        if isinstance(row, dict) and isinstance(row.get("type"), str):
            grants.append({"type": row["type"], "credits": row.get("credits"), "at": row.get("created_at")})
    return {"credits": float(data["credits_remaining"]),
            "tokens": float(data.get("tokens_remaining") or 0), "grants": grants[:10]}


def tier(client):
    body = client.get("/billing/subscription", "档位")
    data = body.get("data") if isinstance(body, dict) else {}
    name = (data or {}).get("subscription_tier") or body.get("has_g1_entitlement")
    return str(name) if isinstance(name, str) else None


def models(client):
    body = client.get("/models", "模型表")
    return [row.get("public_name") for row in (body.get("models") or []) if isinstance(row, dict)]


def new_conversation(client):
    body = client.post("/conversation/create", {}, "新建对话")
    found = body.get("conversation_id") if isinstance(body, dict) else None
    if not isinstance(found, str) or not found:
        raise failed("API_CHANGED", "Flow Music 没有给出对话编号。", client.state)
    return found


def client_context(model):
    """What the site's own pages send beside every request: which model is picked and what this
    client can display. Byte for byte the same for a song and for a split."""
    return {
        "current_song_id": None,
        "song_queue": [],
        "selected_model": model,
        "lyrics_id_map": {},
        "ghostwriter_version": "standard",
        "onboarding_variant": None,
        "client_platform": "web",
        "supports_ab_comparison": False,
        "clarifying_questions": {"supports_question_options": True,
                                 "supports_multi_question_options": True},
        "is_mono_app": True,
    }


def remix_charge(client, conversation_id):
    """Producer usage is grouped by conversation, even if other songs are running concurrently."""
    body = client.get("/billing/summary", "改编用量")
    events = body.get("events") if isinstance(body, dict) else None
    if not isinstance(events, list):
        raise failed("API_CHANGED", "Flow Music 的用量流水格式有变化。", client.state)
    return sum(row["amount"] for row in events if isinstance(row, dict)
               and row.get("conversation_id") == conversation_id and row.get("type") == "producer-usage"
               and type(row.get("amount")) in (int, float) and row["amount"] > 0)


def remix_source(client, clip_id):
    """Only the account's own, finished, remixable songs can be used."""
    me = client.get("/users/me", "账号")
    if not isinstance(me, dict) or me.get("is_in_restricted_remix_region") is not False:
        raise failed("REMIX_UNAVAILABLE", "这个账号所在地区无法改编，或无法核实改编权限。")
    body = client.post("/clips", {"clip_ids": [clip_id]}, "查原曲")
    clip = body.get("clips", {}).get(clip_id)
    if not isinstance(clip, dict) or not me.get("id") or clip.get("author_id") != me["id"] or clip.get("deleted_at"):
        raise failed("CLIP_NOT_FOUND", "找不到这个账号自己的原曲，没有发送。")
    duration = clip.get("duration") or {}
    if (duration.get("status") != "completed" or clip.get("id") != clip_id
            or not str(clip.get("audio_url")).startswith(MEDIA + "/")):
        raise failed("NOT_READY", "原曲还没准备好，没有发送。")
    try:
        seconds = float(duration["value"])
        if not math.isfinite(seconds) or seconds <= 0:
            raise ValueError
    except (KeyError, TypeError, ValueError):
        raise failed("NOT_READY", "原曲时长无效，没有发送。") from None
    if clip.get("is_remix_eligible") is not True:
        raise failed("REMIX_UNAVAILABLE", "Flow Music 不允许改编这首歌，没有发送。")
    return clip


def remix_parts(clip):
    """The Remix button attaches the full song to the prompt as a pair of compose events."""
    seconds = float(clip["duration"]["value"])
    title = clip.get("title") or ""
    args = {
        "title": title, "lyrics": "", "sound_prompt": "",
        "remix_clip_id": clip["id"], "reference_clip_ids": [clip["id"]],
        "remix_title": title, "remix_audio_url": clip["audio_url"], "remix_duration_s": seconds,
        "remix_mode": "full", "region_edits": [],
        "remix_replace_start_s": round(seconds / 4), "remix_replace_end_s": round(seconds * 3 / 4),
        "remix_extend_from_s": math.ceil(seconds), "remix_extend_add_s": 30,
        "instructions": "Tool indicating that the user has edited the compose form. The inputs correspond to the\n"
                        "create compose input fields representing the user's UI form.\n\n"
                        "NOTE: The agent does not have access to this tool directly.",
    }
    event = {"tool_name": "synthetic__compose_form_edited", "tool_call_id": str(uuid.uuid4())}
    return [{**event, "part_kind": "tool-call", "args": args},
            {**event, "part_kind": "tool-return", "content": None}]


def ask(client, conversation_id, text, model, *, source=None, edit_parts=None):
    """Send the prompt. From here on the request has left this machine."""
    attached = edit_parts if edit_parts is not None else remix_parts(source) if source else []
    body = {
        "parts": [*attached, {"content": text, "part_kind": "user-prompt"}],
        "reply_to": None,
        "onboarding_pick_version": None,
        "client_context": client_context(model),
        "model_name": "producer:standard",
        "mode": "standard",
        "client_send_id": str(uuid.uuid4()),
        "conversation_id": conversation_id,
    }
    # Once this request is handed to the network nobody can tell from here whether Flow Music
    # took it: a timeout, a reset, a 429 or a 500 may all follow a prompt that did arrive. Every
    # one of them is reported as `unknown`, so the caller never resends and pays twice. Only a
    # refused token (401/403) still raises Stale, which means the request was not taken.
    try:
        answer = client.asking("/mono/conversation", body, "发送")
    except Stale:
        if source is None and edit_parts is None:
            raise
        # A remix is never submitted twice, even on a refused token.
        raise failed("LOGIN_REQUIRED", "改编请求已发出，登录被拒，请按对话编号核对。", "unknown") from None
    job = answer.get("job_id") if isinstance(answer, dict) else None
    if not isinstance(job, str) or not job:
        raise failed("API_CHANGED", "Flow Music 没有给出任务编号。", "unknown")
    return job


# The producer does not always call the same tool: with Lyria 4 it was `lyria__generate_song_async`
# and with Lyria 3.5 `audio__create_song_async` (both seen 2026-12-26). The name is matched loosely,
# and anything that still carries a clip number is taken as a song rather than thrown away: paying
# for a song and then reporting none is the one outcome worth guarding against.
SONG_TOOLS = ("lyria__generate_song_async", "lyria__generate_song",
              "audio__create_song_async", "audio__create_song")
SONG_NAME = re.compile(r"(?:generate|create)_song")


def is_song_tool(name):
    return isinstance(name, str) and (name in SONG_TOOLS or bool(SONG_NAME.search(name)))


def _ids(value, into):
    """Every clip id a tool's answer carries, whatever it nests them in."""
    if isinstance(value, dict):
        for key, item in value.items():
            if key in ("clip_id", "clip_id_b") and isinstance(item, str) and item:
                into.append(item)
            elif key == "clip_ids" and isinstance(item, list):
                into.extend(one for one in item if isinstance(one, str) and one)
            else:
                _ids(item, into)
    elif isinstance(value, list):
        for item in value:
            _ids(item, into)


def read_conversation(client, conversation_id):
    """What the producer has done so far: the clips it made, whether it is still working, and the
    last thing it said."""
    body = client.get(f"/mono/conversations/{conversation_id}?limit=80", "读对话")
    if not isinstance(body, dict) or not isinstance(body.get("messages"), list):
        raise failed("API_CHANGED", "Flow Music 的对话回复和预期不一样。", client.state)
    clips, other, said, running, failure = [], [], "", False, None
    source = None
    for message in body["messages"]:
        for part in (message.get("parts") or []):
            if not isinstance(part, dict):
                continue
            kind = part.get("part_kind")
            if kind == "tool-call" and part.get("tool_name") == "synthetic__compose_form_edited":
                args = part.get("args")
                if isinstance(args, dict) and args.get("remix_clip_id"):
                    source = args["remix_clip_id"]
                    clips, other, failure, said, running = [], [], None, "", False
            elif kind == "text" and isinstance(part.get("content"), str):
                said = part["content"]
            elif kind == "tool-call" and is_song_tool(part.get("tool_name")):
                running = True
            elif kind == "tool-return":
                content = part.get("content")
                inner = content.get("tool_name") if isinstance(content, dict) else None
                song = is_song_tool(part.get("tool_name")) or is_song_tool(inner)
                found = []
                _ids(content, found)
                if found:
                    (clips if song else other).extend(found)
                elif not song:
                    continue
                outcome = content.get("outcome") if isinstance(content, dict) else None
                status = content.get("status") if isinstance(content, dict) else None
                if outcome in ("failed", "error") or status in ("failed", "error"):
                    failure = str(content.get("message") or outcome or status)[:300]
    return {"clips": [one for one in dict.fromkeys(clips or other) if one != source],
            "said": said[:600], "running": running,
            "failure": failure, "title": body.get("title")}


# ---- splitting a song into its four tracks -------------------------------------------------

SPLIT_TOOL = "audio__split_stems"


def split_stems(client, conversation_id, clip_id, model):
    """Ask for the four stems of one song. From here on the request has left this machine.

    This is the same call the site's own menu makes: a tool call, not a message to the producer,
    so nothing is said in words and nothing has to be read back out of a reply.
    """
    body = {
        "conversation_id": conversation_id,
        "part": {"tool_name": SPLIT_TOOL, "args": {"clip_id": clip_id},
                 "part_kind": "tool-call", "tool_call_id": str(uuid.uuid4())},
        "client_context": client_context(model),
    }
    # As with `ask`: once this has been handed to the network, a timeout, a reset, a 429 or a 500
    # says nothing about whether Flow Music took it. All of them come back as `unknown`.
    answer = client.asking("/mono/tool-call", body, "拆音轨")
    job = answer.get("job_id") if isinstance(answer, dict) else None
    if not isinstance(job, str) or not job:
        raise failed("API_CHANGED", "Flow Music 没有给出任务编号。", "unknown")
    return job


def read_split(client, conversation_id):
    """What the split has produced so far, from the tool call's own answer in the conversation."""
    body = client.get(f"/mono/conversations/{conversation_id}?limit=80", "读对话")
    if not isinstance(body, dict) or not isinstance(body.get("messages"), list):
        raise failed("API_CHANGED", "Flow Music 的对话回复和预期不一样。", client.state)
    stems, running, failure, said = [], False, None, ""
    for message in body["messages"]:
        for part in (message.get("parts") or []):
            if not isinstance(part, dict):
                continue
            kind = part.get("part_kind")
            if kind == "text" and isinstance(part.get("content"), str):
                said = part["content"]
            elif kind == "tool-call" and part.get("tool_name") == SPLIT_TOOL:
                running = True
            elif kind == "tool-return":
                content = part.get("content")
                if not isinstance(content, dict):
                    continue
                found = content.get("stems")
                if isinstance(found, list):
                    for one in found:
                        if isinstance(one, dict) and isinstance(one.get("clip_id"), str) and one["clip_id"]:
                            stems.append({"clipId": one["clip_id"],
                                          "stemType": one.get("stem_type") or "other"})
                status = content.get("status") or content.get("outcome")
                if status in ("failed", "error"):
                    failure = str(content.get("message") or status)[:300]
    # A conversation can hold more than one split (the site lets a person split again in the same
    # one). Only the newest answer for each kind is kept, so two splits never give two files of
    # the same name.
    seen, newest = set(), {}
    for stem in stems:
        if stem["clipId"] not in seen:
            seen.add(stem["clipId"])
            newest[stem["stemType"]] = stem
    kept_stems = [stem for stem in stems if newest.get(stem["stemType"]) is stem]
    return {"stems": kept_stems, "running": running, "failure": failure, "said": said[:600]}


def wait_for_stems(client, conversation_id, deadline, every=3.0):
    """Read the conversation until the split has answered or the time is up."""
    while True:
        state = read_split(client, conversation_id)
        if state["failure"] or state["stems"]:
            return state
        if time.monotonic() >= deadline:
            return state
        time.sleep(min(every, max(0.5, deadline - time.monotonic())))


def clips(client, clip_ids):
    """The finished songs: title, length, lyrics and where the audio is."""
    body = client.post("/clips", {"clip_ids": list(clip_ids)}, "取件")
    found = body.get("clips") if isinstance(body, dict) else None
    if not isinstance(found, dict):
        raise failed("API_CHANGED", "Flow Music 的取件回复和预期不一样。", client.state)
    out = []
    for clip_id in clip_ids:
        clip = found.get(clip_id)
        if not isinstance(clip, dict):
            continue
        duration = clip.get("duration") or {}
        lyrics = (clip.get("lyrics") or {}).get("value") or {}
        seconds = None
        if duration.get("status") == "completed":
            try:
                seconds = float(duration.get("value"))
            except (TypeError, ValueError):
                seconds = None
        out.append({
            "clipId": clip_id,
            "title": clip.get("title"),
            "durationSeconds": seconds,
            "ready": bool(clip.get("wav_url") or clip.get("audio_url")) and seconds is not None,
            # A deleted clip comes back as a record of nothing but its number and this time.
            "deletedAt": clip.get("deleted_at"),
            "lyrics": lyrics.get("text") if isinstance(lyrics, dict) else None,
            "soundPrompt": (clip.get("operation") or {}).get("sound_prompt"),
            # A stem points to the song it was split out of.
            "sourceClipId": (clip.get("operation") or {}).get("source_clip_id"),
            "description": clip.get("short_description"),
            "createdAt": clip.get("created_at"),
            "wavUrl": clip.get("wav_url"),
            "audioUrl": clip.get("audio_url"),
        })
    return out


def media_url(clip, want):
    """Where the audio lives. The site keeps a lossless WAV and an M4A beside it."""
    saved = clip.get("wavUrl") if want == "wav" else clip.get("audioUrl")
    if isinstance(saved, str) and saved.startswith(MEDIA + "/"):
        return saved
    return f"{MEDIA}/{clip['clipId']}.{want}"


def wait_for(client, conversation_id, deadline, every=3.0):
    """Read the conversation until it has a finished song, said it failed, or the time is up."""
    while True:
        state = read_conversation(client, conversation_id)
        if state["failure"]:
            return state, None
        if state["clips"]:
            ready = [clip for clip in clips(client, state["clips"][:2]) if clip["ready"]]
            if ready:
                return state, ready
        if time.monotonic() >= deadline:
            return state, None
        time.sleep(min(every, max(0.5, deadline - time.monotonic())))
