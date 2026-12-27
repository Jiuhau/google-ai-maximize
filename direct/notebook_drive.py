"""Drive references in one owned notebook. No Drive listing or settings writes."""

import asyncio
import json
import re
from unittest.mock import patch

from notebooklm._web import sources as web_sources
from notebooklm.exceptions import DecodingError, SourceAddError
from notebooklm.rpc.types import RPCMethod as RPC
from notebooklm.types import DriveMimeType, DriveSourceStatus, SourceStatus, SourceType

from notebook_checks import field, identifier, invalid
from vault import Failure

NATIVE = {
    DriveMimeType.GOOGLE_DOC.value: SourceType.GOOGLE_DOCS,
    DriveMimeType.GOOGLE_SLIDES.value: SourceType.GOOGLE_SLIDES,
    DriveMimeType.GOOGLE_SHEETS.value: SourceType.GOOGLE_SPREADSHEET,
}
DRIVE_KINDS = {*NATIVE.values(), SourceType.GOOGLE_DRIVE,
               SourceType.GOOGLE_DRIVE_AUDIO, SourceType.GOOGLE_DRIVE_VIDEO}
# Not constructible from worker input. A read permit alone never enables refresh.
_STALE = object()


def validate(request):
    identifier(request.get("notebookId"))
    action = request.get("action")
    allowed = {"action", "notebookId", "accountId", "noBrowser", "expectedIdentity"}
    if action == "sourceDrive":
        allowed.update(("driveId", "title", "mimeType"))
        identifier(request.get("driveId"))
        field(request.get("title"), 500)
        if field(request.get("mimeType")) not in NATIVE:
            raise invalid()
    elif action in ("driveCheck", "driveSync"):
        allowed.add("sourceId")
        if action == "driveSync" or "sourceId" in request:
            identifier(request.get("sourceId"))
    else:
        raise invalid()
    if request.keys() - allowed:
        raise invalid()


def matches(action, expected, method, params):
    """Match the entire 0.8.7 payload, including flags (JSON true is not 1)."""
    if expected.get("action") != action:
        return False
    if action == "sourceDrive" and method == RPC.ADD_SOURCE:
        doc = [expected["driveId"], expected["mimeType"], 1, expected["title"]]
        target = [[[doc, *([None] * 9), 1]], expected["notebookId"], [2],
                  [1, *([None] * 9), [1]]]
    elif action in ("driveCheck", "driveSync") and method in (RPC.CHECK_SOURCE_FRESHNESS, RPC.REFRESH_SOURCE):
        if method == RPC.REFRESH_SOURCE and (action != "driveSync" or expected.get("_stale") is not _STALE):
            return False
        if not isinstance(params, list) or len(params) != 3 or not isinstance(params[1], list) or len(params[1]) != 1:
            return False
        source = params[1][0]
        if source not in expected["sourceIds"] or expected.get("sourceId", source) != source:
            return False
        target = [None, [source], [2]]
    else:
        return False
    return json.dumps(params) == json.dumps(target)


async def _rows(api, book):
    rows = await api.list(book, strict=True)
    indexed = {identifier(row.id): row for row in rows}
    if len(indexed) != len(rows):
        raise invalid()
    return indexed


def _info(row):
    return dict(sourceId=row.id, title=row.title or "", status=row.status.name.lower())


def _drive(row):
    # PDF alone does not prove Drive origin. URLs and pasted text are never Drive references.
    return row.kind in DRIVE_KINDS or (row.kind == SourceType.PDF and bool(row.drive_document_id))


def _state(row):
    if row.drive_status in (DriveSourceStatus.INACCESSIBLE, DriveSourceStatus.DELETED,
                            DriveSourceStatus.GEN_AI_ACCESS_DENIED, DriveSourceStatus.SYNCING):
        return row.drive_status.name.lower()
    if (row.drive_status is not DriveSourceStatus.ACTIVE or row.url
            or not isinstance(row.drive_document_id, str)
            or not re.fullmatch(r"[A-Za-z0-9_-]{1,256}", row.drive_document_id)):
        return "unknown"
    if row.status is not SourceStatus.READY:
        return "notReady"
    return None


async def _check(api, book, row):
    state = _state(row)
    if state:
        return state
    # The 0.8.7 web decoder discards the echoed ID and ignores extra rows.
    # Bind the raw reply before decoding, including on post-refresh reads.
    decode = web_sources.interpret_source_freshness
    fresh = None

    def checked(payload):
        nonlocal fresh
        if isinstance(payload, list) and payload:
            if (len(payload) != 1 or not isinstance(payload[0], list) or len(payload[0]) != 3
                    or payload[0][0] is not None or payload[0][2] != [row.id]):
                raise DecodingError("Ambiguous Drive freshness response")
        fresh = decode(payload)
        return fresh

    try:
        with patch.object(web_sources, "interpret_source_freshness", checked):
            await api.check_freshness(book, row.id)
    except DecodingError:
        return "unknown"
    return "fresh" if fresh is True else "stale" if fresh is False else "unknown"


async def _keep_title(rename, notebook_id, source, requested_title, logger):
    # 0.8.7 otherwise adds a second write when Drive supplies a different title.
    return source


def _pending():
    return Failure("NOT_READY", "尚未确认 Drive 更新，请本人在原账号核对权限并用 list 或 checkDrive 只读检查，勿重复提交。",
                   "unknown")


async def _confirm(api, book, source, document, kind, *, sync):
    try:
        async with asyncio.timeout(35):
            while True:
                row = (await _rows(api, book)).get(source)
                if row:
                    if row.kind != kind or row.drive_document_id != document:
                        raise _pending()
                    state = _state(row)
                    if state is None:
                        if not sync or await _check(api, book, row) == "fresh":
                            return dict(notebookId=book, **_info(row))
                    elif state != "syncing" and (state != "notReady" or row.status is SourceStatus.ERROR):
                        raise _pending()
                await asyncio.sleep(2)
    except TimeoutError:
        raise _pending() from None


async def execute(client, request, progress, boundary):
    request = {key: value for key, value in request.items() if key != "expectedIdentity"}
    api, book, action = client.sources, request["notebookId"], request["action"]
    rows = await _rows(api, book)
    if action == "sourceDrive":
        boundary.authorize(request)
        document, mime = request["driveId"], request["mimeType"]
        try:
            # Worker lifetime is one request. Keep the SDK's public add and its
            # transport safeguards, suppress only the optional post-add rename.
            with patch.object(web_sources, "honor_requested_title_if_fresh", _keep_title):
                added = await api.add_drive(book, document, request["title"], mime_type=mime, wait=False)
        except SourceAddError:
            raise _pending() from None
        source = identifier(added.id)
        if source in rows or (added.drive_document_id and added.drive_document_id != document):
            raise _pending()
        progress.announce(sourceId=source)
        return await _confirm(api, book, source, document, NATIVE[mime], sync=False)

    source = request.get("sourceId")
    if source:
        if source not in rows or not _drive(rows[source]):
            raise Failure("NOT_FOUND", "请指定原账号当前笔记本内的 Drive 来源。")
        rows = {source: rows[source]}
    else:
        rows = {key: row for key, row in rows.items() if _drive(row)}
    boundary.authorize(dict(request, sourceIds=[key for key, row in rows.items() if _state(row) is None]))
    if action == "driveCheck":
        items = [dict(_info(row), driveState=await _check(api, book, row)) for row in rows.values()]
        return dict(notebookId=book, sources=items)

    row = rows[source]
    state = await _check(api, book, row)
    if state == "fresh":
        return dict(notebookId=book, **_info(row), driveState=state, synced=False)
    if state != "stale":
        raise Failure("SOURCE_NOT_READY", f"Drive 来源状态为 {state}，未同步。请本人检查原文件权限和同步状态。")
    boundary.expected["_stale"] = _STALE
    await api.refresh(book, source)
    progress.announce(sourceId=source)
    result = await _confirm(api, book, source, row.drive_document_id, row.kind, sync=True)
    return dict(result, driveState="fresh", synced=True)
