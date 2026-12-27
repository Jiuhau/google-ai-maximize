"""NotebookLM web Studio. The worker owns authentication, quota and the one-write gate."""

import asyncio
import re

from notebooklm._app.language import SUPPORTED_LANGUAGES
from notebooklm._web.rows.artifacts import ArtifactRow, decode_artifact
from notebooklm.types import Artifact

from notebook_studio_files import download, stage_for
from vault import Failure, valid

_VISUAL = {"video": "video", "mind_map": "mindMap", "infographic": "infographic"}
_KINDS = {"audio": "audio", "slide_deck": "slides", "report": "report", **_VISUAL}
_CREATE = {"studioAudio": "audio", "studioSlides": "slides", "studioReport": "report",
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


async def _items(api, notebook, kind=None, pptx=False):
    rows = []
    if kind in (None, "audio"):
        rows.extend(await api.list_audio(notebook))
    pptx_ids = set()
    if kind in (None, "slides"):
        if pptx:
            # The SDK's public slide URL only projects PDF. A completed deck
            # with just a PowerPoint URL is also available for this request.
            for raw in await api._list_raw(notebook):
                slide = ArtifactRow(raw)
                if slide.type_code == 8:
                    rows.append(decode_artifact(Artifact, raw))
                    if slide.slide_deck_pptx_url:
                        pptx_ids.add(slide.id)
        else:
            rows.extend(await api.list_slide_decks(notebook))
    if kind in (None, "report"):
        rows.extend(await api.list_reports(notebook))
    if kind is None or kind in _VISUAL.values():
        import notebook_visual
        rows.extend(await notebook_visual.rows(api, notebook, kind))
    items = {}
    for row in rows:
        actual = _KINDS.get(row.kind)
        if not actual or (kind and kind != actual) or not _id(row.id) or row.id in items:
            raise Failure("INVALID_RESPONSE", "作品类型或编号异常，请在原笔记本核对作品。")
        status = row.status_str
        # Match SDK polling: the terminal status can precede the media URL.
        if status == "completed":
            available = actual in ("report", "mindMap") or row.url or row.id in pptx_ids
            status = "ready" if available else "in_progress"
        item = dict(artifactId=row.id, kind=actual, status=status)
        if valid(row.title) and not re.search(r"(?i)://|www\.|@|[\x00-\x1f]", row.title):
            item["title"] = row.title[:256]
        items[row.id] = item
    return items


async def _wait(api, ids, kind, seconds, expected, pptx):
    """A get always reads once. Only a positive budget authorizes further polling."""
    async with asyncio.timeout(seconds or 30):
        delay = 2
        while True:
            items = await _items(api, ids["notebookId"], kind, pptx)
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
    sources = await _sources(client, notebook, request)
    api = client.artifacts
    announce(**ids)
    try:
        if kind in _VISUAL.values():
            import notebook_visual
            receipt = await notebook_visual.generate(client, notebook, kind, sources, options)
        else:
            if kind == "report":
                generate = api.generate_report
                options["extra_instructions"] = options.pop("instructions")
            else:
                generate = api.generate_audio if kind == "audio" else api.generate_slide_deck
            receipt = await generate(notebook, source_ids=sources, **options)
        if not _id(receipt.task_id):
            raise ValueError
        ids["artifactId"] = receipt.task_id
        announce(**ids)
        return receipt.status
    except Exception:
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
        if (action not in ("studioSlides", "studioGet") or request["format"] not in ("pdf", "pptx")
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
    if kind:
        status = await _submit(client, request, ids, kind, announce)
        if status == "failed":
            raise _error(ids, "GENERATION_FAILED", "生成失败，请在原笔记本检查来源和用量。", "completed")
        if not seconds and status != "completed":
            raise _error(ids, "NOT_READY", "已提交，作品尚未就绪。" + _GET)
    try:
        item = await _wait(client.artifacts, ids, kind, seconds, expected, request.get("format") == "pptx")
    except TimeoutError:
        item = None
    except Exception:
        raise _error(ids, "STATUS_UNKNOWN", "暂时无法读取作品状态。" + _GET) from None
    if not item:
        raise _error(ids, "NOT_READY", "本笔记本中尚未查到就绪作品。" + _GET)
    if expected and item["kind"] != expected:
        raise _error(ids, "INVALID_REQUEST", "作品类型与指定格式或原任务不符，请核对作品编号。", "notStarted")
    if item["status"] == "failed":
        raise _error(ids, "GENERATION_FAILED", "生成失败，请在原笔记本检查来源和用量。", "completed")
    if stage:
        try:
            announce(**ids, ready=True, media_kind=item["kind"])
            args = (client.artifacts, stage, notebook, ids["artifactId"], item["kind"])
            if item["kind"] in _VISUAL.values():
                import notebook_visual
                item["file"] = await notebook_visual.download(*args)
            else:
                item["file"] = await download(*args, request.get("format", "pdf"))
        except Exception:
            raise _error(ids, "DOWNLOAD_FAILED", "作品已完成，下载或文件格式校验失败。" + _GET, "completed") from None
    return dict(notebookId=notebook, **item)
