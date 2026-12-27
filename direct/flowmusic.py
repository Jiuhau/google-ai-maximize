"""One Flow Music request, one process. See docs/flowmusic.md and src/flowmusic.js.

stdin  one JSON line:
  {"accountId": "...", "action": "quota"}
  {"accountId": "...", "action": "create", "prompt": "...", "model": "Lyria 4",
   "format": "wav", "stagingDir": "...", "waitSeconds": 420}
  {"accountId": "...", "action": "remix", "clipId": "...", "prompt": "...", "model": "Lyria 4",
   "format": "wav", "stagingDir": "...", "waitSeconds": 420}
  {"accountId": "...", "action": "get", "clipId"|"conversationId": "...",
   "format": "wav", "stagingDir": "..."}
  {"accountId": "...", "action": "stems", "clipId": "...", "model": "Lyria 4",
   "tracks": ["vocals", ...], "stagingDir": "...", "waitSeconds": 420}
  {"accountId": "...", "action": "stems", "conversationId": "...", "tracks": [...],
   "stagingDir": "..."}
stdout at most one `{"event":"submitted", ...}` line, then one reply line:
  {"ok": true, "result": {...}} | {"ok": false, "error": {code, message, remoteState, retryable}}

After submission, never report notStarted. A confirmed job waiting on a
login lock remains submitted, with its conversation ID for read-back.
"""

import hashlib
import json
import os
import sys
import time
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import flowmusic_api as api
import flowmusic_edits as edits
import flowmusic_session as session
from vault import Failure, Vault, valid

WAIT_SECONDS = 420
LOCK_WAIT = 15  # below the 20-second quota query budget


class Access:
    """The token to use, renewed or re-read from the browser as needed."""

    def __init__(self, vault):
        self.vault = vault
        with vault.reading():
            state = vault.load()
        self.sid = state["sid"]
        self.expected = state.get("googleEmailHash")
        self.saved = None
        self.refused = None
        self.renewal_refused = False
        self.read_browser = False

    def _plain(self):
        from curl_cffi.requests import Session

        return Session(impersonate="chrome", proxy=api.proxy(), trust_env=False)

    def disk(self):
        saved = session.load(self.vault.account, self.sid)
        if saved:
            if self.expected:
                session.check_account(saved, self.expected)
            self.saved = saved
            if session.fresh(saved) and saved["access_token"] != self.refused:
                return saved["access_token"]

    def token(self):
        """Look for another worker's renewal before locking and again under the lock."""
        if session.fresh(self.saved) and self.saved["access_token"] != self.refused:
            return self.saved["access_token"]
        deadline = time.monotonic() + LOCK_WAIT
        while True:
            available = self.disk()
            if available:
                return available
            try:
                with session.renewing(self.vault):
                    state = self.vault.load()
                    if state["sid"] != self.sid:
                        raise session.login_required()
                    self.expected = state.get("googleEmailHash")
                    available = self.disk()
                    if available:
                        return available
                    if self.saved and self.saved.get("apikey") and not self.renewal_refused:
                        with self._plain() as http:
                            renewed = session.renew(http, self.vault.account, self.sid, self.saved,
                                                    expected=self.expected)
                        if renewed:
                            self.saved = renewed
                            return renewed["access_token"]
                        self.renewal_refused = True
                    return self.from_browser()
            except Failure as exc:
                left = deadline - time.monotonic()
                if exc.error["code"] != "ACCOUNT_BUSY" or left <= 0:
                    raise
                time.sleep(min(.25, left))

    def from_browser(self):
        if self.read_browser:
            raise session.login_required()
        self.saved = session.from_browser(self.vault)
        self.read_browser = True
        return self.saved["access_token"]

    def again(self):
        """Flow Music refused the token: get another one, once."""
        if self.saved:
            self.refused = self.saved["access_token"]
        return self.token()


def connected(access, work, state="notStarted"):
    """Run `work(client)`, and once more with a new token should Flow Music refuse this one."""
    token = access.token()
    for last in (False, True):
        client = api.Client(token, state)
        try:
            return work(client)
        except api.Stale:
            if last:
                raise session.login_required("Flow Music 不再接受这个登录") from None
            token = access.again()
        finally:
            client.close()


def staged(stage, name, data):
    (stage / name).write_bytes(data)
    return {"name": name, "sizeBytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}


def refill_times(grants):
    """When each kind of grant last arrived. The site does not publish the next one, so only what
    was actually seen is reported."""
    seen = {}
    for grant in grants:
        kind = grant.get("type")
        if isinstance(kind, str) and kind not in seen and grant.get("at"):
            seen[kind] = {"at": grant["at"], "credits": grant.get("credits")}
    return seen


def balance(client):
    left = api.credits(client)
    return {"credits": left["credits"], "tokens": left["tokens"],
            "lastRefills": refill_times(left["grants"])}


# Flow Music takes the credits off a few seconds after the song is there (seen 2026-12-26: read
# right away it was still the old figure, 20 seconds later it had gone down by 5). So the reading
# after a song waits for it to move, rather than reporting a spend of nothing.
SETTLE_TRIES = 8
SETTLE_PAUSE = 2.5


def settled_balance(client, before, tries=None, pause=None):
    tries = SETTLE_TRIES if tries is None else tries
    pause = SETTLE_PAUSE if pause is None else pause
    after = balance(client)
    for _ in range(tries):
        if after["credits"] < before:
            return after, True
        time.sleep(pause)
        after = balance(client)
    return after, after["credits"] < before


# What one song costs in the tokens the usage ledger is kept in: 5 credits, 12 tokens each.
SONG_TOKENS = api.SONG_CREDITS * 12


def settled_remix(client, conversation, before, minimum=SONG_TOKENS):
    """Wait for this conversation's own usage, and for the balance to have moved with it.

    The bill is read off the conversation rather than off the balance, because other songs of the
    same account may be running and theirs move the balance too. A row for this conversation can
    also be posted in parts: a first small one, the song's own 60 tokens later. Anything under one
    song's worth is therefore a ledger still being written, not the bill, and is waited out.

    Reading any of this can fail — a timeout, a 429, a 500, a shape that changed. By then the song
    is made and the credits are gone, and losing the song over the bookkeeping would be the worse
    outcome of the two. So a failed reading only ends that round: the newest balance that was read
    is kept, the bill is left unsaid, and the caller is handed the song marked `creditsSettled`
    false. A refused token is not caught here — that is renewed a level up.
    """
    after = before
    for attempt in range(SETTLE_TRIES + 1):
        if attempt:
            time.sleep(SETTLE_PAUSE)
        try:
            charged = api.remix_charge(client, conversation)
            after = balance(client)
        except Failure:
            continue
        if charged >= minimum and before["tokens"] - after["tokens"] >= charged:
            return after, charged
    return after, None


def quota(access):
    def work(client):
        out = balance(client)
        out["tier"] = api.tier(client)
        out["models"] = api.models(client)
        out["songCredits"] = api.SONG_CREDITS
        return out
    return connected(access, work)


def collect(client, clip, want, stage):
    """Save the audio. Falls back to the other format the site keeps, rather than nothing."""
    for form in (want, "m4a" if want == "wav" else "wav"):
        data = client.download(api.media_url(clip, form))
        if data:
            return form, staged(stage, f"song.{form}", data)
    return None, None


def described(clip, form, file, extra=None):
    out = {"clipId": clip["clipId"], "title": clip.get("title"),
           "durationSeconds": clip.get("durationSeconds"), "format": form,
           "lyrics": clip.get("lyrics"), "soundPrompt": clip.get("soundPrompt"),
           "description": clip.get("description"), "createdAt": clip.get("createdAt"),
           "file": file}
    out.update(extra or {})
    return out


def create(access, request, announce):
    """Send once, then wait for the song. The sending and the waiting are kept apart, so that a
    token refused in between can be renewed without the prompt going out a second time."""
    stage = Path(request["stagingDir"])
    want = request.get("format", "wav")
    asked = request.get("waitSeconds")
    deadline = time.monotonic() + (WAIT_SECONDS if asked is None else max(0, min(int(asked), 900)))

    action = request.get("action")
    edit = action in edits.MIN_TOKENS
    remix = action == "remix" or edit

    def start(client):
        source = api.remix_source(client, request["clipId"]) if action == "remix" else None
        parts = edits.prepare(client, request["clipId"], action, start=request.get("startSeconds"),
                              end=request.get("endSeconds"), add=request.get("addSeconds")) if edit else None
        before = balance(client)
        if edit:
            edits.check_budget(client, action, before["tokens"])
        elif before["credits"] < api.SONG_CREDITS or (remix and before["tokens"] < api.SONG_CREDITS * 12):
            raise Failure("CREDITS_EXHAUSTED",
                          f"Flow Music 这个账号只剩 {before['credits']:.0f} 个积分，一首要 "
                          f"{api.SONG_CREDITS} 个，没有发送。")
        conversation = api.new_conversation(client)
        # A refusal of the token by either call above means Flow Music did not take it: nothing
        # has left yet, so running this again is safe. From the line below on it may have, so the
        # conversation is announced first and every way `ask` can end badly reports `unknown`:
        # a prompt that did reach Flow Music must never be reported as never sent, or the caller
        # sends it again and pays twice.
        announce(conversation)
        api.ask(client, conversation, request["prompt"], request["model"], source=source, edit_parts=parts)
        return before, conversation, parts

    before, conversation, parts = connected(access, start)

    def finish(client):
        client.state = "unknown"
        state, ready = api.wait_for(client, conversation, deadline)
        # Only a song is waited out: with no song there is nothing to be taken off.
        charged = None
        if edit and not ready:
            if state["failure"]:
                raise Failure("GENERATION_FAILED", "音乐编辑失败，请核对原对话和流水。", "completed")
            raise Failure("REPLY_TIMEOUT", "还没取到编辑结果，请用原对话编号取回，不要重发。", "unknown")
        if remix and ready:
            after, charged = settled_remix(client, conversation, before, edits.MIN_TOKENS.get(action, SONG_TOKENS))
            settled = charged is not None
        else:
            after, settled = settled_balance(client, before["credits"]) if ready else (balance(client), True)
        spent = round(before["credits"] - after["credits"], 2)
        common = {"conversationId": conversation, "model": request["model"],
                  "creditsBefore": before["credits"], "creditsAfter": after["credits"],
                  "creditsSpent": spent, "creditsLeft": after["credits"],
                  "lastRefills": after["lastRefills"], **({} if settled else {"creditsSettled": False})}
        if edit:
            common["edit"] = edits.verify(client, conversation, parts, ready[0]["clipId"], ready[0]["durationSeconds"])
        if remix:
            common.update(sourceClipId=request["clipId"], tokensBefore=before["tokens"],
                          tokensLeft=after["tokens"])
            if ready and settled:
                spent = round(charged / 12, 2)
                common.update(tokensSpent=charged, creditsSpent=spent)
            else:
                common.pop("creditsSpent")
        # Every way out from here names the conversation, and the song where there is one: those
        # two numbers are what the caller reads the work back by, and the advice to do so is
        # worth nothing without them.
        where = f"对话编号 {conversation}"
        # A remix's own bill comes off the conversation's usage; the balance alone would also hold
        # whatever else this account was doing, so it is not quoted as this song's price.
        cost = (f"本对话用量 {charged} token" if charged is not None
                else "本对话用量还没入账，请按对话编号核对流水" if remix
                else f"扣了 {spent} 个积分")
        if state["failure"]:
            raise Failure("GENERATION_FAILED",
                          f"Flow Music 没有做出这首歌：{state['failure']}（{where}，{cost}）。", "completed")
        if not ready:
            # The producer may answer with a question instead of a song — for a remix as much as
            # for a new one. What it said is the whole of the answer, so it is passed on.
            said = state["said"] or "没有开始生成"
            if not state["clips"]:
                raise Failure("NO_SONG",
                              f"Flow Music 回了话但没有生成歌曲：{said}（{where}，{cost}）。", "completed")
            raise Failure("REPLY_TIMEOUT",
                          f"已经发出，到时限还没有生成完。歌曲编号 {state['clips'][0]}，{where}，"
                          f"用 operation=get 再取一次，不要重发。它说：{said}", "unknown")
        clip = ready[0]
        form, file = collect(client, clip, want, stage)
        if not file:
            raise Failure("DOWNLOAD_FAILED",
                          f"歌曲已经生成（编号 {clip['clipId']}，{where}，{cost}），音频没有下载下来，"
                          f"用 operation=get 再取一次。", "completed")
        return described(clip, form, file, {**common,
                                            **({"alternates": [one["clipId"] for one in ready[1:]]}
                                               if len(ready) > 1 else {})})

    return connected(access, finish, state="unknown")


def gather_stems(client, conversation, found, wanted, stage, before):
    """Download the tracks that were asked for and describe them. Nothing here spends."""
    # Asked-for tracks come back in the order they were asked for; otherwise in the site's.
    made = {stem["stemType"]: stem for stem in found}
    picked = [made[kind] for kind in wanted if kind in made] if wanted else list(found)
    if not picked:
        raise Failure("NO_STEMS",
                      f"这次拆出来的是 {'、'.join(stem['stemType'] for stem in found)}，"
                      f"没有要的 {'、'.join(wanted)}。", "completed")
    detail = {clip["clipId"]: clip for clip in api.clips(client, [stem["clipId"] for stem in picked])}
    out, source = [], None
    for stem in picked:
        clip = detail.get(stem["clipId"])
        if not clip:
            raise Failure("CLIP_NOT_FOUND",
                          f"拆出来的音轨 {stem['clipId']} 取不回来。", "completed")
        if clip.get("deletedAt"):
            # Flow Music keeps one split per song: asking again for a song that was split before
            # answers with those same tracks, deleted ones included, and never makes new ones.
            raise Failure("NO_STEMS",
                          f"这首歌以前拆过，而拆出来的音轨 {stem['clipId']} 已经删掉了。"
                          "Flow Music 对同一首歌只留一份拆分结果，删掉就取不回来了，再拆也只会回同样的编号。",
                          "completed")
        if not clip["ready"]:
            raise Failure("NOT_READY",
                          f"音轨 {stem['clipId']} 还在生成，用 operation=stems 加 "
                          f"conversationId {conversation}（和同一个 accountId）再取一次。",
                          "completed")
        source = source or clip.get("sourceClipId")
        # A stem only exists as M4A; the clip record's `.wav` answers 404 (measured 2026-12-26).
        data = client.download(api.media_url(clip, api.STEM_FORMAT))
        if not data:
            raise Failure("DOWNLOAD_FAILED",
                          f"音轨 {stem['clipId']} 没有下载下来，用 operation=stems 加 "
                          f"conversationId {conversation}（和同一个 accountId）再取一次。",
                          "completed")
        out.append({"stemType": stem["stemType"], "clipId": clip["clipId"], "title": clip.get("title"),
                    "durationSeconds": clip.get("durationSeconds"), "format": api.STEM_FORMAT,
                    "file": staged(stage, f"stem-{stem['stemType']}.{api.STEM_FORMAT}", data)})
    after = balance(client)
    return {"conversationId": conversation, "sourceClipId": source, "stems": out,
            **({"creditsBefore": before["credits"], "creditsAfter": after["credits"],
                "creditsSpent": round(before["credits"] - after["credits"], 2)} if before else {}),
            "creditsLeft": after["credits"], "lastRefills": after["lastRefills"]}


def split(access, request, announce):
    """Split one song into vocals, drums, bass and other. Sent once, never twice."""
    stage = Path(request["stagingDir"])
    wanted = [one for one in (request.get("tracks") or []) if one in api.STEM_TYPES]
    asked = request.get("waitSeconds")
    deadline = time.monotonic() + (WAIT_SECONDS if asked is None else max(0, min(int(asked), 900)))

    def start(client):
        before = balance(client)
        # A song this account cannot see is simply never answered: the split is accepted and then
        # nothing comes back, so the caller would wait out the whole limit for nothing. One free
        # read settles it first, and the answer also carries the song's own name and length.
        source = api.clips(client, [request["clipId"]])
        if not source:
            raise Failure("CLIP_NOT_FOUND",
                          "没有找到这首歌（编号不对，或这个账号看不到它），没有发送。")
        conversation = api.new_conversation(client)
        # Everything above can be run again safely: Flow Music has taken nothing yet. The line
        # below may leave this machine, so the conversation is announced first and every way the
        # call can end badly reports `unknown`.
        announce(conversation)
        api.split_stems(client, conversation, request["clipId"], request["model"])
        return before, source[0], conversation

    before, source, conversation = connected(access, start)

    def finish(client):
        client.state = "unknown"
        state = api.wait_for_stems(client, conversation, deadline)
        if state["failure"]:
            raise Failure("SPLIT_FAILED", f"Flow Music 没有拆开这首歌：{state['failure']}。", "completed")
        if not state["stems"]:
            # The song was there when this started, so silence means it is not done rather than
            # that it will never be. Anything after the send is `unknown`: read it back, never
            # send it again.
            raise Failure("SPLIT_TIMEOUT",
                          f"已经发出，到时限还没有拆完{'：' + state['said'] if state['said'] else ''}。"
                          f"对话编号 {conversation}，用 operation=stems 加 conversationId 和同一个 "
                          f"accountId 再取一次，不要重发。", "unknown")
        return {**gather_stems(client, conversation, state["stems"], wanted, stage, before),
                "sourceTitle": source.get("title"),
                "sourceDurationSeconds": source.get("durationSeconds")}

    return connected(access, finish, state="unknown")


def fetch_stems(access, request):
    """Read back a split that already ran. Nothing is sent and nothing is charged."""
    stage = Path(request["stagingDir"])
    wanted = [one for one in (request.get("tracks") or []) if one in api.STEM_TYPES]

    def work(client):
        state = api.read_split(client, request["conversationId"])
        if state["failure"]:
            raise Failure("SPLIT_FAILED", f"这条对话里的拆分失败了：{state['failure']}。", "completed")
        if not state["stems"]:
            raise Failure("NOT_READY" if state["running"] else "NO_STEMS",
                          "这条对话里还没有拆出音轨。", "completed")
        return gather_stems(client, request["conversationId"], state["stems"], wanted, stage, None)

    return connected(access, work)


def fetch(access, request):
    """Read back a song that already exists. Nothing is sent and nothing is charged."""
    stage = Path(request["stagingDir"])
    want = request.get("format", "wav")

    def work(client):
        if valid(request.get("clipId")):
            clip_ids = [request["clipId"]]
        else:
            state, _ = api.wait_for(client, request["conversationId"], time.monotonic())
            if state["failure"]:
                raise Failure("GENERATION_FAILED", f"这条对话里的生成失败了：{state['failure']}。", "completed")
            if not state["clips"]:
                raise Failure("CLIP_NOT_FOUND", "这条对话里还没有生成出歌曲。", "completed")
            clip_ids = state["clips"][:2]
        found = api.clips(client, clip_ids)
        if not found:
            raise Failure("CLIP_NOT_FOUND", "没有找到这首歌（编号不对，或不属于这个账号）。", "completed")
        clip = found[0]
        if not clip["ready"]:
            raise Failure("NOT_READY", f"这首歌还在生成（编号 {clip['clipId']}），稍后再取。", "completed")
        form, file = collect(client, clip, want, stage)
        if not file:
            raise Failure("DOWNLOAD_FAILED", f"这首歌在（编号 {clip['clipId']}），音频没有下载下来。", "completed")
        left = balance(client)
        return described(clip, form, file, {"creditsLeft": left["credits"],
                                            "lastRefills": left["lastRefills"],
                                            **({"conversationId": request["conversationId"]}
                                               if valid(request.get("conversationId")) else {})})

    return connected(access, work)


def handle(request, announce):
    if not isinstance(request, dict) or not valid(request.get("accountId")):
        raise Failure("INVALID_REQUEST", "Invalid Flow Music request.")
    action = request.get("action")
    access = Access(Vault(request["accountId"]))
    if action == "quota":
        if request.get("noBrowser") is True:
            access.read_browser = True  # disallow the fallback, including after a refused renewal
        return quota(access)
    if not (valid(request.get("stagingDir")) and Path(request["stagingDir"]).is_dir()):
        raise Failure("INVALID_REQUEST", "Invalid Flow Music request.")
    if action == "stems":
        # A stem has only one format, so this action carries none.
        if valid(request.get("conversationId")):
            return fetch_stems(access, request)
        if not (valid(request.get("clipId")) and request.get("model") in api.MODELS.values()):
            raise Failure("INVALID_REQUEST", "Invalid Flow Music request.")
        return split(access, request, announce)
    if request.get("format") not in api.FORMATS:
        raise Failure("INVALID_REQUEST", "Invalid Flow Music request.")
    if action in ("create", "remix", *edits.MIN_TOKENS):
        if action != "create" and not (valid(request.get("clipId")) and request.get("model") == "Lyria 4"):
            raise Failure("INVALID_REQUEST", "改编需要原曲编号和 Lyria 4。")
        if not (valid(request.get("prompt")) and request.get("model") in api.MODELS.values()):
            raise Failure("INVALID_REQUEST", "Invalid Flow Music request.")
        return create(access, request, announce)
    if action == "get":
        if not (valid(request.get("clipId")) or valid(request.get("conversationId"))):
            raise Failure("INVALID_REQUEST", "Invalid Flow Music request.")
        return fetch(access, request)
    raise Failure("INVALID_REQUEST", "Invalid Flow Music request.")


def process(request, announce=lambda conversation: None):
    sent = None

    def mark(conversation):
        nonlocal sent
        sent = conversation
        announce(conversation)

    try:
        return {"ok": True, "result": handle(request, mark)}
    except Failure as exc:
        # Once it has left, nothing may say it never did: that would allow sending it again.
        if sent and exc.error["code"] == "ACCOUNT_BUSY":
            # The lock can block a read-back or login recovery after a refused
            # token. It says nothing about whether the producer finished.
            operation = "stems" if request.get("action") == "stems" else "get"
            exc = Failure("ACCOUNT_BUSY", f"请稍后用 operation={operation}、conversationId {sent} "
                          "和原账号取回。", "submitted")
        if sent and exc.error["remoteState"] == "notStarted":
            exc.error["remoteState"] = "unknown"
        return {"ok": False, "error": exc.error}
    except Exception:
        return {"ok": False, "error": Failure("WORKER_ERROR", "Flow Music worker failed.",
                                              "unknown" if sent else "notStarted").error}


def main():
    # Third-party code must not write into the reply.
    out = os.dup(1)
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    try:
        request = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
    except Exception:
        request = None

    def announce(conversation):
        os.write(out, json.dumps({"event": "submitted", "conversationId": conversation},
                                 separators=(",", ":")).encode() + b"\n")

    reply = process(request, announce)
    with os.fdopen(out, "wb") as stream:
        stream.write(json.dumps(reply, ensure_ascii=False).encode() + b"\n")


if __name__ == "__main__":
    main()
