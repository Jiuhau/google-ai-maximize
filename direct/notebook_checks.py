"""Input and metering checks shared by Notebook chat and Studio."""

import asyncio
import hashlib
import ipaddress
import math
import ntpath
import os
import re
import socket
import stat
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import patch
from urllib.parse import urlsplit

from notebooklm import _settings
from notebooklm._web import usage as web_usage
from notebooklm._web.rows.notebooks import decode_notebook
from notebooklm._web.rows.usage import UsageActionRow, UsageSummaryRow
from notebooklm._web.sources.listing import SourceLister
from notebooklm.exceptions import DecodingError
from notebooklm.types import Notebook, SharePermission, UsageActionKind, UsageWindowKind, SourceStatus

import attachments
from vault import Failure, data_root

RESEARCH = {"researchStart", "researchStatus", "researchImport"}
GENERATIONS = {"studioQuiz": UsageActionKind.QUIZ, "studioFlashcards": UsageActionKind.FLASHCARDS,
               "studioReviseSlide": UsageActionKind.SLIDES_EDITING,
               "ask": UsageActionKind.QNA, "studioAudio": UsageActionKind.AUDIO_OVERVIEW,
               "studioSlides": UsageActionKind.SLIDES, "studioReport": UsageActionKind.REPORTS,
               "studioVideo": UsageActionKind.VIDEO_OVERVIEW, "studioMindMap": UsageActionKind.MINDMAP,
               "studioInfographic": UsageActionKind.INFOGRAPHIC}
ESTIMATES = {
    UsageActionKind.QNA: "ask", UsageActionKind.AUDIO_OVERVIEW: "audio",
    UsageActionKind.SLIDES: "slides", UsageActionKind.VIDEO_OVERVIEW: "video",
    UsageActionKind.MINDMAP: "mindMap", UsageActionKind.INFOGRAPHIC: "infographic",
    UsageActionKind.REPORTS: "report", UsageActionKind.QUIZ: "quiz",
    UsageActionKind.FLASHCARDS: "flashcards", UsageActionKind.SLIDES_EDITING: "reviseSlide",
    UsageActionKind.FAST_RESEARCH: "researchFast", UsageActionKind.DEEP_RESEARCH: "researchDeep",
}
DRIVE = {"sourceDrive", "driveCheck", "driveSync"}
TIERS = {2: "Pro", 3: "Ultra", 6: "Ultra"}


def invalid():
    return Failure("INVALID_REQUEST", "Notebook 参数无效，请核对编号、内容和文件格式。")


def field(value, limit=None):
    if not isinstance(value, str) or not value.strip() or "\0" in value or (limit and len(value) > limit):
        raise invalid()
    return value


def identifier(value):
    if not re.fullmatch(r"[A-Za-z0-9_-]{1,256}", field(value)):
        raise invalid()
    return value


def validate(request):
    if not isinstance(request, dict) or "file" in request or "later" in request:
        raise invalid()
    action = field(request.get("action"))
    for key in ("expectedIdentity", "fileSha256"):
        if key in request and not re.fullmatch(r"[0-9a-f]{64}", field(request[key])):
            raise invalid()
    if "fileSha256" in request and action != "sourceFile":
        raise invalid()
    if action not in {"quota", "notebookList", "notebookCreate", "notebookGet", "sourceList",
                      "sourceText", "sourceUrl", "sourceFile", "studioGet", "studioList", *DRIVE, *RESEARCH, *GENERATIONS}:
        raise invalid()
    if action not in ("quota", "notebookList", "notebookCreate"):
        identifier(request.get("notebookId"))
    if action == "notebookList" and (type(request.get("limit", 20)) is not int
                                     or not 1 <= request.get("limit", 20) <= 100):
        raise invalid()
    if action in ("notebookCreate", "sourceText"):
        field(request.get("title"), 500)
    if action == "sourceText":
        field(request.get("text"), 100000)
    if action == "ask":
        field(request.get("question"), 10000)
        if "conversationId" in request:
            identifier(request["conversationId"])
    if action == "notebookList" and "query" in request:
        field(request["query"], 500)
    if action in RESEARCH:
        import notebook_research
        notebook_research.validate(request)
    if action == "studioReviseSlide":
        identifier(request.get("parentArtifactId"))
        field(request.get("instructions"), 10000)
        if (type(request.get("page")) is not int or request["page"] < 1
                or any(key in request for key in ("artifactId", "sourceIds", "language"))):
            raise invalid()
    elif "parentArtifactId" in request or "page" in request:
        raise invalid()
    if "reportType" in request:
        from notebook_learning import report_options
        if action != "studioReport":
            raise invalid()
        report_options(request)
    if action in DRIVE:
        import notebook_drive
        notebook_drive.validate(request)
    if "format" in request and (action not in ("studioGet", "studioSlides", "studioReviseSlide")
                                or request["format"] not in ("pdf", "pptx")):
        raise invalid()
    if "expectedKind" in request and (action != "studioGet" or request["expectedKind"] not in
                                      ("audio", "slides", "report", "video", "mindMap", "infographic",
                                       "dataTable", "quiz", "flashcards")):
        raise invalid()
    if "requireRevisionReceipt" in request and (
            action != "studioGet" or request["requireRevisionReceipt"] is not True
            or request.get("expectedKind") != "slides"):
        raise invalid()
    if action == "studioGet":
        identifier(request.get("artifactId"))
    if "sourceIds" in request:
        ids = request["sourceIds"]
        if not isinstance(ids, list) or not ids or len({identifier(x) for x in ids}) != len(ids):
            raise invalid()
    wait = request.get("waitSeconds", 0)
    if type(wait) is not int or not 0 <= wait <= 900 or type(request.get("noBrowser", False)) is not bool:
        raise invalid()
    if request.get("noBrowser") and action not in ("quota", "studioGet", "driveCheck", "researchStatus"):
        raise invalid()
    return action


async def public_url(value):
    try:
        url = urlsplit(field(value))
        if (url.scheme != "https" or not url.hostname or url.username is not None
                or url.port not in (None, 443) or "\\" in value or "%" in url.netloc
                or any(ord(c) <= 32 or ord(c) == 127 for c in value)
                or url.hostname.rstrip(".").lower().endswith((".local", ".internal", ".localhost"))):
            raise invalid()
        async with asyncio.timeout(8):
            rows = await asyncio.get_running_loop().getaddrinfo(url.hostname, 443, type=socket.SOCK_STREAM)
        addresses = [ipaddress.ip_address(row[4][0]) for row in rows]
        if not addresses or any(not ip.is_global or ip.is_multicast for ip in addresses):
            raise invalid()
    except (ValueError, OSError, UnicodeError):
        raise Failure("INVALID_REQUEST", "请提供能解析到公网地址、无凭据的 HTTPS 链接。") from None
    return value


@contextmanager
def staged_file(request):
    stage = Path(field(request.get("stagingDir")))
    name = field(request.get("filename"))
    ext = attachments.extension_of(name)
    root = data_root() / "staging"
    if (stage.parent != root or not re.fullmatch(r"[a-fA-F0-9-]{36}", stage.name)
            or stage.resolve(strict=True) != stage or ntpath.isreserved(name)
            or ext not in ("txt", "pdf")):
        raise invalid()
    path = stage / name
    if path.resolve(strict=True) != path or not path.is_file():
        raise invalid()
    handle = hold_for_reading(path)
    try:
        info = path.stat()
        if info.st_nlink != 1 or not 0 < info.st_size <= 10 * 1024 * 1024:
            raise invalid()
        data = path.read_bytes()
        if "fileSha256" in request and hashlib.sha256(data).hexdigest() != request["fileSha256"]:
            raise Failure("INVALID_REQUEST", "文件内容与批量预检时不一致，请重新检查原文件。")
        if ext == "pdf":
            if not data.startswith(b"%PDF-"):
                raise invalid()
        else:
            try:
                field(data.decode("utf-8-sig"))
            except UnicodeError:
                raise invalid() from None
        yield path, attachments.TYPES[ext]
    finally:
        handle.Close()


class _Held:
    def __init__(self, fd):
        self.fd = fd

    def Close(self):
        os.close(self.fd)


def hold_for_reading(path):
    """Keep writers and deleters out until the SDK finishes streaming this file.

    Windows refuses them outright. Elsewhere nothing can: the file sits in a directory made for
    this one request, open to this user only, and what is held here is at least the very file
    that was checked, never one a link leads to.
    """
    if os.name == "nt":
        import win32file
        return win32file.CreateFile(str(path), win32file.GENERIC_READ, win32file.FILE_SHARE_READ,
                                    None, win32file.OPEN_EXISTING, 0, None)
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        raise invalid() from None
    try:
        import fcntl
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise invalid()
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
    except OSError:
        os.close(fd)
        raise invalid() from None
    except BaseException:
        os.close(fd)
        raise
    return _Held(fd)


def unknown_quota():
    return Failure("QUOTA_UNAVAILABLE", "无法确认 Notebook 订阅或可用额度，请在原账号检查设置中的用量。")


def _estimate_rows(rows):
    # Web 0.8.7 rejects the entire summary on one malformed action, then
    # projects absent availability to False. Filter only the read-only view.
    if not isinstance(rows, list):
        return []
    unique = {}
    for raw in rows:
        code = UsageActionRow(raw).action_code
        if type(code) is int and code in ESTIMATES:
            unique[code] = None if code in unique else raw
    result = []
    for raw in unique.values():
        if raw is None:
            continue
        try:
            row = web_usage._decode_action(raw)
        except DecodingError:
            continue
        if type(row.has_sufficient_quota) is bool:
            result.append(raw)
    return result


def _estimates(actions):
    # Server estimates do not identify a window and are not actual debits.
    if not isinstance(actions, (list, tuple)):
        return []
    result = []
    for kind, operation in ESTIMATES.items():
        rows = [row for row in actions if getattr(row, "kind", None) is kind]
        if len(rows) != 1:
            continue
        percent = getattr(rows[0], "estimated_cost_percent", None)
        sufficient = getattr(rows[0], "has_sufficient_quota", None)
        if type(percent) in (int, float) and 0 < percent <= 100 and type(sufficient) is bool:
            result.append(dict(operation=operation, percent=percent, sufficient=sufficient))
    return result


def meter(usage, action, tier):
    if not usage.available or len(usage.windows) != 2:
        raise unknown_quota()
    now = datetime.now(UTC)
    windows = []
    for code, kind in ((UsageWindowKind.FIVE_HOUR, "5h"), (UsageWindowKind.WEEKLY, "week")):
        row = usage.window(code)
        if (not row or not 0 <= row.remaining_percent <= 100 or not 0 <= row.used_percent <= 100
                or not math.isclose(row.remaining_percent + row.used_percent, 100, abs_tol=1e-6)
                or row.resets_at <= now):
            raise unknown_quota()
        windows.append(dict(kind=kind, remainingPercent=row.remaining_percent, resetAt=row.resets_at.isoformat()))
    if action in GENERATIONS:
        rows = [row for row in usage.actions if row.kind == GENERATIONS[action]]
        if len(rows) != 1 or not tier:
            raise unknown_quota()
        # The advertised percentage is an estimate, not a priority or a
        # price. No deferred allowance is spendable by this worker. The wire
        # doesn't specify which window it refers to, so require room in both.
        cost = rows[0].estimated_cost_percent
        remaining = min(w["remainingPercent"] for w in windows)
        if type(cost) not in (int, float) or not 0 < cost <= 100:
            raise unknown_quota()
        if type(rows[0].has_sufficient_quota) is not bool:
            raise unknown_quota()
        if not rows[0].has_sufficient_quota or cost > remaining:
            raise Failure("QUOTA_EXHAUSTED", "Notebook 此项额度不足，请等用量恢复后再操作。")
    result = dict(windows=windows, observedAt=now.isoformat())
    if action == "quota" and (estimates := _estimates(getattr(usage, "actions", None))):
        result["estimates"] = estimates
    if tier:
        result["tier"] = tier
    return result


async def quota(client, action, tier):
    # 0.8.7 fills in either missing percentage by subtraction. Keep get_usage's
    # eligibility check and decoder, but reject ambiguous rows before projection.
    decode = _settings.decode_usage_summary

    def strict(raw):
        for window in raw.windows:
            if window.remaining_percent is None or (
                    window.used_percent is None and window.remaining_percent != 100):
                raise unknown_quota()
        if action in GENERATIONS:
            # 0.8.7 converts a missing flag to False in the public projection.
            rows = [r for r in raw.actions if r.action_code == GENERATIONS[action].value]
            if len(rows) != 1 or type(rows[0].has_sufficient_quota) is not bool:
                raise unknown_quota()
        return decode(raw)

    with patch.object(_settings, "decode_usage_summary", strict):
        if action == "quota":
            original = UsageSummaryRow.actions
            filtered = property(lambda view: _estimate_rows(original.__get__(view)))
            with patch.object(UsageSummaryRow, "actions", filtered):
                usage = await client.settings.get_usage()
        else:
            try:
                usage = await client.settings.get_usage()
            except DecodingError:
                raise unknown_quota() from None
    return meter(usage, action, tier)


def require_owner(book, expected):
    if book.id != expected or book.role != SharePermission.OWNER:
        raise Failure("PERMISSION_DENIED", "请核对原账号和笔记本编号，只支持本人拥有的笔记本。")


@contextmanager
def bind_sources(expected):
    # SourceLister validates individual rows but drops their enclosing project.
    # Verify each response before rows reach any caller, including Studio and
    # the SDK's own upload polling. Use the pinned SDK's notebook decoder.
    extract = SourceLister._extract_sources_list

    def checked(lister, notebook_id, notebook, *, strict):
        if notebook_id != expected or not notebook or not isinstance(notebook[0], list):
            raise invalid()
        require_owner(decode_notebook(Notebook, notebook[0]), expected)
        return extract(lister, notebook_id, notebook, strict=strict)

    with patch.object(SourceLister, "_extract_sources_list", checked):
        yield


def select_sources(sources, requested):
    rows = {identifier(source.id): source for source in sources}
    if len(rows) != len(sources):
        raise invalid()
    ids = requested if requested is not None else [key for key, row in rows.items() if row.status == SourceStatus.READY]
    if not ids or any(key not in rows or rows[key].status != SourceStatus.READY for key in ids):
        raise Failure("SOURCE_NOT_READY", "请用原账号列出本内来源，选择已就绪的来源。")
    return {key: rows[key] for key in ids}
