"""One request per isolated process. Only protocol messages may reach stdout."""

import asyncio
import json
import logging
import os
import re
import sys
from pathlib import Path
from unittest.mock import patch

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    output = sys.stdout.buffer
    sys.stdout = sys.stderr = open(os.devnull, "w")
    logging.disable(logging.CRITICAL)
    for key in list(os.environ):
        if key.upper().startswith("NOTEBOOKLM_"):
            del os.environ[key]

from notebooklm._web.rows import chat_stream
from notebooklm.exceptions import AuthError, NotFoundError, RateLimitError
from notebooklm.types import SharePermission, SourceStatus

from notebook_checks import (DRIVE, GENERATIONS, RESEARCH, TIERS, bind_sources, identifier, invalid, public_url,
                             quota, require_owner, select_sources, staged_file, unknown_quota, validate)
from notebook_session import client_for, credentials, environment, missing
from notebook_transport import Boundary, WRITES, blocked
from vault import Failure, Vault


def encode(message):
    return (json.dumps(message, ensure_ascii=False, allow_nan=False) + "\n").encode()


def emit(message):
    output.write(encode(message))
    output.flush()


class Progress:
    def __init__(self, request, send):
        self.send = send
        self.submitted = False
        self.ready = False
        self.ids = {key: identifier(request[key]) for key in ("notebookId", "conversationId", "artifactId", "researchId")
                    if key in request}

    def announce(self, *, ready=False, **ids):
        if ready and not (ids.get("notebookId") and ids.get("artifactId")):
            raise invalid()
        for key, value in ids.items():
            if key not in ("notebookId", "sourceId", "conversationId", "artifactId", "researchId"):
                raise invalid()
            if key in self.ids and self.ids[key] != value:
                raise blocked()
            identifier(value)
        if self.submitted and self.ids.items() >= ids.items() and (not ready or self.ready):
            return
        self.ids.update(ids)
        self.ready |= ready
        self.submitted = True
        event = dict(event="submitted", **self.ids)
        if self.ready:
            event["ready"] = True
        self.send(event)


def book_info(book):
    return dict(notebookId=identifier(book.id), title=book.title or "")


def source_info(source):
    return dict(sourceId=identifier(source.id), title=source.title or "", status=source.status.name.lower())


async def add_source(client, request, progress):
    action = request["action"]
    book = request["notebookId"]
    if action == "sourceText":
        source = await client.sources.add_text(book, request["title"], request["text"],
                                               wait=False, idempotent=False)
    elif action == "sourceUrl":
        source = await client.sources.add_url(book, request["url"], wait=False)
    else:
        with staged_file(request) as (path, mime):
            source = await client.sources.add_file(book, path, mime_type=mime, wait=False)
    progress.announce(sourceId=source.id)
    # The create response can be a stub. Only the in-book listing establishes readiness.
    try:
        async with asyncio.timeout(35):
            while True:
                rows = await client.sources.list(book, strict=True)
                current = next((row for row in rows if row.id == source.id), None)
                if current and current.status == SourceStatus.READY:
                    return dict(notebookId=book, **source_info(current))
                if current and current.status == SourceStatus.ERROR:
                    raise Failure("SOURCE_FAILED", "来源处理失败，请在原笔记本检查来源。", "completed")
                await asyncio.sleep(2)
    except TimeoutError:
        raise Failure("NOT_READY", "来源已登记，尚未就绪，请用原账号调用 notebook.sources list 查询。",
                      "unknown") from None


async def ask(client, request, selected, progress):
    book = request["notebookId"]
    conversation = request.get("conversationId")
    if conversation and await client.chat.get_conversation_id(book) != conversation:
        raise Failure("INVALID_REQUEST", "只能继续该笔记本的当前会话，请核对编号。")
    # 0.8.7 can return the longest partial answer on a truncated stream.
    # Observe the SDK's own decoded frames without re-parsing the response.
    extract = chat_stream._extract_chunks_with_parseable
    final = None

    def observe(line):
        nonlocal final
        for frame in extract(line):
            if frame.is_final_response and frame.is_answer:
                final = frame.text
            yield frame

    with patch.object(chat_stream, "_extract_chunks_with_parseable", observe):
        reply = await client.chat.ask(book, request["question"], source_ids=list(selected),
                                      conversation_id=conversation)
    progress.announce(conversationId=reply.conversation_id)
    if final != reply.answer:
        raise Failure("INCOMPLETE_DELIVERABLE", "未收到完整回答，请在原笔记本检查会话。", "unknown")
    if not reply.answer or not reply.answer.strip():
        raise Failure("NO_ANSWER", "Notebook 未返回回答，请在原笔记本检查会话。", "completed")
    citations = []
    for ref in reply.references:
        if ref.source_id not in selected:
            raise Failure("INVALID_RESPONSE", "引用与所选来源不符，请在原笔记本核对回答。", "completed")
        item = dict(sourceId=ref.source_id, title=selected[ref.source_id].title)
        for key, attr in (("number", "citation_number"), ("text", "cited_text"),
                          ("startChar", "start_char"), ("endChar", "end_char")):
            if (value := getattr(ref, attr, None)) is not None:
                item[key] = value
        citations.append(item)
    return dict(notebookId=book, answer=reply.answer, conversationId=reply.conversation_id,
                citations=citations)


async def execute(client, request, progress, boundary):
    action = request["action"]
    if action == "notebookList":
        books = await client.notebooks.list()
        owned = [book_info(b) for b in books if b.role == SharePermission.OWNER]
        if "query" in request:
            query = request["query"].strip().casefold()
            owned = [row for row in owned if query in row["title"].casefold()]
            return dict(notebooks=owned[:request.get("limit", 20)], total=len(owned))
        return dict(notebooks=owned[:request.get("limit", 20)])
    tier = None
    if action == "quota" or action in WRITES:
        limits = await client.settings.get_account_limits()
        tier = TIERS.get(limits.tier)
        if action == "quota":
            return await quota(client, action, tier)
        if not tier:
            raise unknown_quota()
    if action == "notebookCreate":
        boundary.authorize(request)
        book = await client.notebooks.create(request["title"])
        progress.announce(notebookId=book.id)
        return book_info(book)

    book_id = request["notebookId"]
    book = await client.notebooks.get(book_id)
    require_owner(book, book_id)
    if action in RESEARCH:
        import notebook_research
        return await notebook_research.execute(client, request, progress, boundary, tier)
    if action in DRIVE:
        import notebook_drive
        return await notebook_drive.execute(client, request, progress, boundary)
    if action == "studioReviseSlide":
        from notebook_learning import revision_context
        ids, _ = await revision_context(client.artifacts, request)
        select_sources(await client.sources.list(book_id, strict=True), ids)
        request = dict(request, sourceIds=ids)
        await quota(client, action, tier)
    elif action in ("notebookGet", "sourceList") or action in GENERATIONS:
        sources = await client.sources.list(book_id, strict=True)
        if action in ("notebookGet", "sourceList"):
            result = book_info(book) if action == "notebookGet" else dict(notebookId=book_id)
            return dict(result, sources=[source_info(s) for s in sources])
        selected = select_sources(sources, request.get("sourceIds"))
        request = dict(request, sourceIds=list(selected))
        if action.startswith("studio"):
            import notebook_studio
            request["language"] = notebook_studio.normalize_language(request.get("language", "zh_Hans"))
        await quota(client, action, tier)
    if action in WRITES:
        boundary.authorize(request)
    if action.startswith("studio"):
        import notebook_studio
        if action in ("studioGet", "studioReviseSlide", "studioQuiz"):
            # Use only the authenticated principal, never a caller-provided binding.
            from vault import digest
            binding = request.pop("expectedIdentity", "")
            request = dict(request, _principal=digest(boundary.account.casefold() + ":" + binding))
        return await notebook_studio.execute(client, request, boundary.studio_progress)
    if action == "ask":
        return await ask(client, request, selected, progress)
    return await add_source(client, request, progress)


def failure(exc):
    if isinstance(exc, Failure):
        return exc
    if isinstance(exc, AuthError):
        return missing()
    if isinstance(exc, NotFoundError):
        return Failure("NOT_FOUND", "未找到对象，请核对账号和编号。")
    if isinstance(exc, RateLimitError):
        return Failure("RATE_LIMITED", "Notebook 限流，请稍后只读核对用量。")
    if isinstance(exc, TimeoutError):
        return Failure("WORKER_TIMEOUT", "Notebook 等待超时，请从原账号只读核对结果。")
    return Failure("NOTEBOOK_ERROR", "Notebook 请求或解析失败，请检查网络及原账号的页面提示。")


# Never relay signed download URLs, including links in untrusted titles or model text.
LINK = re.compile(r"https?://[^\s<>\"']+", re.I)


def sanitize(value):
    if isinstance(value, str):
        return LINK.sub(lambda m: "[链接已隐藏]" if "?" in m[0] or "googleusercontent.com" in m[0].lower()
                        else m[0], value)
    if isinstance(value, list):
        return [sanitize(x) for x in value]
    if isinstance(value, dict):
        return {k: sanitize(v) for k, v in value.items() if k != "expectedIdentity"}
    return value


async def run(request, send=emit):
    progress = None
    try:
        action = validate(request)
        request = request.copy()
        expected_identity = request.get("expectedIdentity")
        if action not in RESEARCH and action not in ("studioGet", "studioReviseSlide", "studioQuiz"):
            request.pop("expectedIdentity", None)
        vault = Vault(request.get("accountId"))
        progress = Progress(request, send)
        if action == "sourceUrl":
            await public_url(request.get("url"))
        for cached in (True, False):
            boundary = None
            try:
                auth = await credentials(vault, cached, expected_identity)
                boundary = Boundary(action, progress.announce, auth, request.get("notebookId"))
                with boundary.install(), bind_sources(request.get("notebookId")):
                    async with client_for(auth) as client:
                        result = await execute(client, request, progress, boundary)
                if boundary.failure:
                    raise boundary.failure
                skipped = (action == "driveSync" and not boundary.submitted and result.get("synced") is False
                           and result.get("driveState") == "fresh" and result.get("sourceId") == request["sourceId"])
                if action == "researchImport" and not boundary.submitted:
                    skipped = result.get("added") == 0 and result.get("skipped", 0) > 0
                if action in WRITES and not skipped and (not boundary.submitted or boundary.permits):
                    raise blocked()
                response = dict(ok=True, result=sanitize(result))
                encode(response)
                return response
            except Exception as exc:
                # A transport denial is terminal, even if the SDK wrapped it
                # as a download failure. Progress determines remote completion.
                if boundary and boundary.failure:
                    raise boundary.failure from None
                error = failure(exc)
                code = error.error["code"]
                if (cached and not request.get("noBrowser") and not progress.submitted
                        and (code == "SESSION_EXPIRED" or (action not in WRITES and code == "LOGIN_REQUIRED"))):
                    continue
                raise error from None
    except Exception as exc:
        error = failure(exc).error
        if progress:
            if progress.ready:
                error["remoteState"] = "completed"
            elif progress.submitted and error["remoteState"] == "notStarted":
                error["remoteState"] = "unknown"
            error.update(progress.ids)
        try:
            encode(error)
        except (ValueError, TypeError, UnicodeError, RecursionError):
            error = Failure("INVALID_RESPONSE", "结果无法解析，请在原账号只读核对。",
                            error["remoteState"]).error
            if progress:
                error.update(progress.ids)
        return dict(ok=False, error=error)


if __name__ == "__main__":
    try:
        environment()
        request = json.loads(sys.stdin.buffer.readline(2_000_000).decode("utf-8"))
        emit(asyncio.run(run(request), loop_factory=asyncio.SelectorEventLoop))
    except Exception:
        emit(dict(ok=False, error=Failure("INVALID_RESPONSE", "请求或结果无法解析，请只读核对记录。", "unknown").error))
