"""NotebookLM web Studio. The worker owns authentication, quota and the one-write gate."""

import asyncio
import re

import httpx
from notebooklm.exceptions import AuthError, RateLimitError, RPCTimeoutError
from notebooklm._app.language import SUPPORTED_LANGUAGES
from notebooklm._web.rows.artifacts import ArtifactRow, decode_artifact
from notebooklm.types import Artifact

from notebook_learning import FILES, bound_output, remember, report_options, revision_context, study_options
from notebook_studio_files import download, stage_for
from vault import Failure, valid

_VISUAL = {"video": "video", "mind_map": "mindMap", "infographic": "infographic"}
_KINDS = {"quiz": "quiz", "flashcards": "flashcards", "data_table": "dataTable",
          "audio": "audio", "slide_deck": "slides", "report": "report", **_VISUAL}
_CREATE = {"studioQuiz": "quiz", "studioFlashcards": "flashcards", "studioReviseSlide": "slides",
           "studioAudio": "audio", "studioSlides": "slides", "studioReport": "report",
           "studioVideo": "video", "studioMindMap": "mindMap", "studioInfographic": "infographic"}
_LANGUAGES = {code.casefold(): code for code in SUPPORTED_LANGUAGES}
_LANGUAGES.update(zh_cn="zh_Hans", zh_tw="zh_Hant")
_GET = "请用原账号、原笔记本和作品编号调用 notebook.studio get 查询，勿重复生成。"
_LIST = "请用原账号和原笔记本调用 notebook.studio list 核对，勿重复生成。"


def _id(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,256}", value)


def _error(ids, code, message, state="unknown"):
    exc = Failure(code, message, state)
    exc.error.update(ids)
    return exc


def normalize_language(value):
    """Return the same provider code for quota checks and generation."""
    code = _LANGUAGES.get(value.replace("-", "_").casefold()) if isinstance(value, str) else None
    if not code:
        raise Failure("INVALID_REQUEST", "不支持该语言，请使用 NotebookLM 语言代码，例如 zh_Hans。")
    return code


def _options(request):
    code = normalize_language(request.get("language", "zh_Hans"))
    instructions = request.get("instructions")
    if "instructions" in request and not valid(instructions):
        raise Failure("INVALID_REQUEST", "请提供非空的作品生成要求。")
    return dict(language=code, instructions=instructions, later=False)


async def _sources(client, notebook, request):
    selected = request.get("sourceIds")
    if "sourceIds" in request and not (isinstance(selected, list) and selected and all(map(_id, selected))):
        raise Failure("INVALID_REQUEST", "请提供非空的本笔记本来源编号列表。")
    rows = await client.sources.list(notebook, strict=True)
    ready = {row.id for row in rows if row.is_ready and _id(row.id)}
    ids = list(dict.fromkeys(selected if selected else [row.id for row in rows]))
    if not ids or not ready.issuperset(ids):
        raise Failure("SOURCE_NOT_READY", "来源为空、不在本笔记本或尚未就绪，请先用 notebook.sources list 检查。")
    return ids


def _classified(exc, ids, state, *, downloading=False):
    # The SDK may wrap HTTP errors. Never put URLs or raw SDK messages in a task.
    timed_out = False
    seen = set()
    pending = [exc]
    while pending:
        exc = pending.pop()
        if not isinstance(exc, BaseException) or id(exc) in seen:
            continue
        seen.add(id(exc))
        if isinstance(exc, Failure):
            return _error(ids, exc.error["code"], exc.error["message"], state)
        status = getattr(exc, "status_code", None) or getattr(getattr(exc, "response", None), "status_code", None)
        if status == 403:
            return _error(ids, "PERMISSION_DENIED", "访问被拒绝，请本人核对权限。", state)
        if isinstance(exc, AuthError) or status == 401:
            return _error(ids, "LOGIN_REQUIRED", "请本人确认 Notebook 登录状态。", state)
        if isinstance(exc, RateLimitError) or status == 429:
            return _error(ids, "RATE_LIMITED", "Notebook 限流，请稍后只读核对。", state)
        timed_out |= isinstance(exc, (TimeoutError, httpx.TimeoutException, RPCTimeoutError))
        pending.extend((exc.__context__, getattr(exc, "original_error", None),
                        getattr(exc, "cause", None), exc.__cause__))
    if downloading and timed_out:
        return _error(ids, "DOWNLOAD_TIMEOUT", "作品已完成，取件超时。" + _GET, state)


async def _items(api, notebook, kind=None, pptx=False, target=None, sources=None, request=None):
    # Use one owned Studio snapshot per poll. The SDK rechecks before downloading.
    items = {}
    seen = set()
    for raw in await api._list_raw(notebook):
        entry = ArtifactRow(raw)
        if entry.type_code not in (1, 2, 3, 4, 7, 8, 9):
            continue
        if type(entry.type_code) is not int or len(raw) < 5 or type(raw[4]) is not int:
            raise Failure("INVALID_RESPONSE", "作品类型或状态异常，请在原笔记本核对作品。")
        row = decode_artifact(Artifact, raw)
        if not _id(row.id) or row.id in seen:
            raise Failure("INVALID_RESPONSE", "作品编号异常，请在原笔记本核对作品。")
        seen.add(row.id)
        if entry.type_code == 4 and not row.is_interactive_mind_map:
            # Do not expose incomplete variants or conflicting map content as a quiz.
            if not (row.is_quiz or row.is_flashcards) or (len(raw[9]) > 3 and raw[9][3]):
                continue
        actual = _KINDS.get(row.kind)
        if not actual or (kind and kind != actual):
            continue
        status = row.status_str
        if row.id == target and sources and row.source_ids and set(row.source_ids) != set(sources):
            raise Failure("SOURCE_MISMATCH", "作品来源与所选来源不符，请在原笔记本核对，勿重复生成。",
                          "completed" if status in ("completed", "failed") else "unknown")
        bound = row.id == target and request and bound_output(request, row)
        if status == "completed":
            available = actual in ("report", "mindMap", *FILES) or row.url
            if actual == "slides" and pptx:
                if row.id == target and row.url and not entry.slide_deck_pptx_url:
                    raise Failure("FORMAT_UNAVAILABLE", "幻灯片已完成，暂无 PowerPoint 地址。" + _GET, "completed")
                available = entry.slide_deck_pptx_url
            status = "ready" if available else "in_progress"
        item = dict(artifactId=row.id, kind=actual, status=status)
        if valid(row.title) and not re.search(r"(?i)://|www\.|@|[\x00-\x1f]", row.title):
            item["title"] = row.title[:256]
        if bound:
            item["_bound"] = raw
        items[row.id] = item
    return items


async def _wait(api, ids, kind, seconds, expected, pptx, sources, request):
    """A get always reads once. Only a positive budget authorizes further polling."""
    async with asyncio.timeout(seconds or 30):
        delay = 2
        while True:
            items = await _items(api, ids["notebookId"], kind, pptx, ids["artifactId"], sources, request)
            item = items.get(ids["artifactId"])
            if item and (item["status"] in ("ready", "failed") or (expected and item["kind"] != expected)):
                return item
            if not seconds:
                return None
            await asyncio.sleep(delay)
            delay = min(15, delay * 2)


async def _submit(client, request, ids, kind, announce):
    options = _options(request)
    notebook = ids["notebookId"]
    api = client.artifacts
    revision = request["action"] == "studioReviseSlide"
    if revision:
        sources, existing = await revision_context(api, request)
        if sources != request.get("sourceIds"):
            raise Failure("SOURCE_MISMATCH", "原幻灯片的来源已变化，请核对后再修改。")
    else:
        sources = await _sources(client, notebook, request)
    announce(**ids)
    try:
        if revision:
            receipt = await api.revise_slide(notebook, request["parentArtifactId"], request["page"] - 1,
                                             request["instructions"])
        elif kind in _VISUAL.values():
            import notebook_visual
            receipt = await notebook_visual.generate(client, notebook, kind, sources, options)
        else:
            if kind == "report":
                generate = api.generate_report
                options.pop("instructions")
                options.update(report_options(request))
            elif kind in ("quiz", "flashcards"):
                generate = api.generate_quiz if kind == "quiz" else api.generate_flashcards
                options.update(study_options(kind))
            else:
                generate = api.generate_audio if kind == "audio" else api.generate_slide_deck
            receipt = await generate(notebook, source_ids=sources, **options)
        if not _id(receipt.task_id) or (revision and receipt.task_id in existing):
            raise ValueError
        if revision or kind == "quiz":
            remember(request, receipt.task_id, "slide_deck" if revision else "quiz", sources)
        ids["artifactId"] = receipt.task_id
        announce(**ids)
        return receipt.status, sources
    except Exception as exc:
        if error := _classified(exc, ids, "unknown"):
            raise error from None
        hint = _GET if "artifactId" in ids else _LIST
        raise _error(ids, "SUBMISSION_UNKNOWN", "提交后未能确认生成结果。" + hint) from None


async def execute(client, request, announce):
    action = request.get("action")
    notebook = request.get("notebookId")
    if action not in (*_CREATE, "studioList", "studioGet") or not _id(notebook):
        raise Failure("INVALID_REQUEST", "请核对 Studio 操作和笔记本编号。")
    ids = dict(notebookId=notebook)
    kind = _CREATE.get(action)
    seconds = request.get("waitSeconds", 0)
    fetch = request.get("download", True)
    expected = request.get("expectedKind")
    if "format" in request:
        if (action not in ("studioSlides", "studioGet", "studioReviseSlide") or request["format"] not in ("pdf", "pptx")
                or expected not in (None, "slides")):
            raise Failure("INVALID_REQUEST", "仅幻灯片支持 pdf 或 pptx。")
        expected = "slides"
    if type(seconds) is not int or not 0 <= seconds <= 900 or type(fetch) is not bool:
        raise Failure("INVALID_REQUEST", "等待秒数须为 0–900 的整数，download 须为布尔值。")
    if action == "studioGet":
        if not _id(request.get("artifactId")):
            raise Failure("INVALID_REQUEST", "请提供有效的作品编号。")
        ids["artifactId"] = request["artifactId"]
    if (await client.notebooks.get(notebook)).id != notebook:
        raise Failure("INVALID_REQUEST", "笔记本编号不符，请用原账号核对笔记本列表。")
    if action == "studioList":
        return dict(**ids, items=list((await _items(client.artifacts, notebook)).values()))

    stage = stage_for(request.get("stagingDir")) if fetch else None
    sources = request.get("expectedSourceIds")
    if sources is not None and (action != "studioGet" or not isinstance(sources, list)
                                or not sources or not all(map(_id, sources))):
        raise Failure("INVALID_REQUEST", "请核对原任务的来源编号。")
    if kind:
        status, sources = await _submit(client, request, ids, kind, announce)
        if status == "failed":
            raise _error(ids, "GENERATION_FAILED", "生成失败，请在原笔记本检查来源和用量。", "completed")
        if not seconds and status != "completed":
            raise _error(ids, "NOT_READY", "已提交，作品尚未就绪。" + _GET)
    try:
        item = await _wait(client.artifacts, ids, kind, seconds, expected, request.get("format") == "pptx", sources, request)
    except TimeoutError:
        item = None
    except Failure as exc:
        exc.error.update(ids)
        raise
    except Exception as exc:
        if error := _classified(exc, ids, "unknown"):
            raise error from None
        raise _error(ids, "STATUS_UNKNOWN", "暂时无法读取作品状态。" + _GET) from None
    if not item:
        raise _error(ids, "NOT_READY", "本笔记本中尚未查到就绪作品。" + _GET)
    if expected and item["kind"] != expected:
        raise _error(ids, "INVALID_REQUEST", "作品类型与指定格式或原任务不符，请核对作品编号。", "notStarted")
    if item["status"] == "failed":
        raise _error(ids, "GENERATION_FAILED", "生成失败，请在原笔记本检查来源和用量。", "completed")
    bound = item.pop("_bound", None)
    if stage:
        try:
            announce(**ids, ready=True, media_kind=item["kind"])
            args = (client.artifacts, stage, notebook, ids["artifactId"], item["kind"])
            if item["kind"] in _VISUAL.values():
                import notebook_visual
                item["file"] = await notebook_visual.download(*args)
            elif item["kind"] in FILES:
                if bound is not None and not sources:
                    sources = ArtifactRow(bound).source_ids
                item["file"] = await download(*args, sources=sources, bound=bound)
            else:
                extra = {"bound": bound} if bound is not None else {}
                item["file"] = await download(*args, request.get("format", "pdf"), **extra)
        except Exception as exc:
            if error := _classified(exc, ids, "completed", downloading=True):
                raise error from None
            raise _error(ids, "DOWNLOAD_FAILED", "作品已完成，下载或文件格式校验失败。" + _GET, "completed") from None
    return dict(notebookId=notebook, **item)
