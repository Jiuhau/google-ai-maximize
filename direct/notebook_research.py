"""One-shot web research. Persist only a local, identity-bound proof of the start."""
import hashlib
import hmac
import json
import re
from unittest.mock import patch
from urllib.parse import parse_qsl, urlsplit

from notebooklm._web import sharing
from notebooklm._web.rows import research_task
from notebooklm.exceptions import DecodingError, NetworkError, ServerError
from notebooklm.rpc.types import RPCMethod as RPC
from notebooklm.types import SharePermission, SourceStatus, SourceType, UsageActionKind

from notebook_checks import GENERATIONS, field, identifier, invalid, public_url, quota, unknown_quota
from notebook_transport import blocked
from vault import Failure, data_root

MODES = {"fast": (1, RPC.START_FAST_RESEARCH, UsageActionKind.FAST_RESEARCH),
         "deep": (5, RPC.START_DEEP_RESEARCH, UsageActionKind.DEEP_RESEARCH)}
FIELDS = {"researchStart": {"query", "mode"}, "researchStatus": {"researchId", "noBrowser"},
          "researchImport": {"researchId", "resultIds"}}


def validate(request):
    action = request["action"]
    if (action not in FIELDS or request.keys() - FIELDS[action] - {
            "accountId", "expectedIdentity", "action", "notebookId"}
            or not re.fullmatch("[a-f0-9]{64}", field(request.get("expectedIdentity")))):
        raise invalid()
    identifier(request.get("notebookId"))
    if action == "researchStart":
        field(request.get("query"), 2000)
        if field(request.get("mode")) not in MODES:
            raise invalid()
    else:
        identifier(request.get("researchId"))
    if action == "researchImport":
        ids = request.get("resultIds")
        if (not isinstance(ids, list) or not 1 <= len(ids) <= 50
                or any(not re.fullmatch("[a-f0-9]{64}", field(i)) for i in ids)):
            raise invalid()


def matches(action, expected, method, params):
    book = expected["notebookId"]
    if action == "researchStart":
        mode = expected["mode"]
        if method != MODES[mode][1]:
            return False
        query = [expected["query"], 1]  # Web only. Drive has a different corpus tag.
        allowed = [query, None, 1, book] if mode == "fast" else [None, [1], query, 5, book]
    elif action == "researchImport" and method == RPC.IMPORT_RESEARCH and expected.get("selected"):
        entries = [[None, None, [url, title], *([None] * 7), 2] for url, title in expected["selected"]]
        allowed = [None, [1], expected["researchId"], book, entries]
    else:
        return False
    return json.dumps(params) == json.dumps(allowed)


async def _private(client, book, account):
    # The SDK's display decoder treats malformed public flags as private and
    # silently skips non-list collaborators. Never use those defaults as proof.
    decode = sharing.decode_share_status

    def checked(cls, raw, notebook_id, **kwargs):
        if (not isinstance(raw, list) or len(raw) < 2 or not isinstance(raw[0], list)
                or len(raw[0]) > 1 or (raw[1] is not None and (
                    not isinstance(raw[1], list) or not raw[1] or any(x is not False for x in raw[1])))):
            raise denied()
        return decode(cls, raw, notebook_id, require_user_permissions=True, **kwargs)

    with patch.object(sharing, "decode_share_status", checked):
        status = await client.sharing.get_status(book)
    if (status.notebook_id != book or status.is_public is not False
            or any(u.permission != SharePermission.OWNER or u.email.casefold() != account.casefold()
                   for u in status.shared_users)):
        raise denied()


def denied():
    return Failure("PERMISSION_DENIED", "请使用原账号本人拥有且未公开、未共享的私有笔记本。")


def mismatch():
    return Failure("RESEARCH_MISMATCH", "研究回执或所选网页不一致，请用原账号、原本和原研究编号只读核对。")


def _digest(*args):
    return hashlib.sha256(json.dumps(args, separators=(",", ":")).encode()).hexdigest()


def _proof(request, *args):
    return hmac.digest(bytes.fromhex(request["expectedIdentity"]), _digest(*args).encode(), "sha256").hex()


def _receipt(request, run):
    root = data_root() / "notebook-research"
    if root.resolve() != root:
        raise mismatch()
    return root / _proof(request, request["accountId"], request["notebookId"], run)


def _remember(request, run):
    path = _receipt(request, run)
    proof = _proof(request, path.name, request["mode"], request["query"])
    path.parent.mkdir(parents=True, exist_ok=True)
    # Never replace a receipt, even if the server reuses an ID.
    with path.open("x", encoding="ascii") as stream:
        stream.write(request["mode"] + ":" + proof)


def _load(request):
    path = _receipt(request, request["researchId"])
    try:
        if path.resolve(strict=True) != path or path.stat().st_size > 128:
            raise mismatch()
        mode, proof = path.read_text("ascii").split(":")
        if mode not in MODES or not re.fullmatch("[a-f0-9]{64}", proof):
            raise mismatch()
        return mode, proof, path.name
    except (OSError, ValueError):
        raise mismatch() from None


async def _start(client, request, progress, boundary, tier):
    mode, book = request["mode"], request["notebookId"]
    _, method, kind = MODES[mode]
    if boundary.submitted or boundary.permits != [RPC.START_FAST_RESEARCH]:
        raise blocked()
    # Each worker handles one request. Reuse the strict per-action meter
    # without routing research through Studio's ready-source requirement.
    with patch.dict(GENERATIONS, researchStart=kind):
        await quota(client, "researchStart", tier)
    await _private(client, book, boundary.account)
    boundary.permits[0] = method
    boundary.authorize(request)
    start = await client.research.start(book, request["query"], source="web", mode=mode)
    if (not boundary.submitted or start.notebook_id != book or start.mode != mode
            or start.query != request["query"]):
        raise blocked()
    identifier(start.task_id)
    # In 0.8.7 deep's task_id is a session, not the ID seen by poll/import.
    run = identifier(start.report_id if mode == "deep" else start.task_id)
    try:
        _remember(request, run)
    except (OSError, Failure):
        progress.announce(researchId=run)
        raise Failure("RECEIPT_UNAVAILABLE", "研究已提交，无法保存回执，请在原本核对，勿重发。", "unknown") from None
    progress.announce(researchId=run)
    return dict(notebookId=book, researchId=run, mode=mode, status="submitted")


LABEL = re.compile(r"https?://[^\s<>\"']+", re.I)
HOST = re.compile(r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}")
PRIVATE = ("local", "localhost", "internal", "lan", "home", "test", "invalid", "onion",
           "home.arpa", "googleusercontent.com", "drive.google.com", "docs.google.com",
           "accounts.google.com", "drive.usercontent.google.com")
SECRET = re.compile(r"token|signature|credential|password|secret|api.?key|^key$|^sig$|^auth|^x-goog-|^x-amz-", re.I)


def _web(value):
    if (not isinstance(value, str) or len(value) > 4096 or not value.startswith("https://")
            or re.search(r"[\s\\\x00-\x1f\x7f]|%(?:00|0a|0d|5c)", value, re.I)):
        return None
    try:
        url = urlsplit(value)
        host = url.hostname
        if (not host or not HOST.fullmatch(host) or len(host) > 253
                or url.netloc.lower() not in (host, host + ":443")
                or any(host == s or host.endswith("." + s) for s in PRIVATE)
                or any(SECRET.search(k) for k, _ in parse_qsl(url.query, keep_blank_values=True))):
            return None
        return url._replace(netloc=host, path=url.path or "/", fragment="").geturl()
    except ValueError:
        return None


async def _poll(client, book, run):
    # SDK 0.8.7 defaults absent and malformed src[3] to WEB. Check each
    # POLL_RESEARCH task_info[3][0] row before that lossy conversion, on
    # both status and import. One isolated worker handles exactly one call.
    parse = research_task._parse_source_row

    def checked(src, *, task_id, report_found=False):
        row = research_task.ResearchResultRow(src)
        tag = row.result_type_slot if row.is_well_formed else None
        if type(tag) is not int:
            return None, ""
        if tag == research_task.RESEARCH_RESULT_TYPE_WEB:
            if not isinstance(row.url_slot, str) or not row.url_slot or row.report_markdown:
                return None, ""
        elif tag != research_task.RESEARCH_RESULT_TYPE_REPORT or row.url_slot is not None:
            return None, ""
        return parse(src, task_id=task_id, report_found=report_found)

    with patch.object(research_task, "_parse_source_row", checked):
        return await client.research.poll(book, task_id=run)


def _results(task, request, proof):
    found = {}
    seen = set()
    for row in task.sources:
        if (type(row.result_type) is not int or row.result_type != 1 or row.report_markdown
                or row.research_task_id != task.task_id):
            continue
        url = _web(row.url)
        if not url or url in seen:
            continue
        seen.add(url)
        title = LABEL.sub("[链接已隐藏]", row.title).replace("\0", "")[:500] or urlsplit(url).hostname
        key = _proof(request, proof, row.url, row.title)
        found[key] = (url, title)
        if len(found) > 500:
            break
    return found


async def _sources(client, book):
    rows = await client.sources.list(book, strict=True)
    by_id = {identifier(row.id): row for row in rows}
    if len(rows) != len(by_id):
        raise mismatch()
    return by_id


def _source_url(row):
    if row.kind in (SourceType.WEB_PAGE, SourceType.YOUTUBE, SourceType.PDF) and not row.drive_document_id:
        return _web(row.url)
    return None


def _unconfirmed(detail="网页导入缺少可靠回执。"):
    return Failure("IMPORT_UNCONFIRMED", detail + "请用原账号在原本调用 notebook.sources list 核对，勿重发导入。",
                   "unknown")


def _source_error(state):
    return Failure("IMPORT_SOURCE_ERROR", "原本新增的匹配网页处理失败（error），不可作为就绪来源。"
                   "请用原账号在原本调用 notebook.sources list 核对，勿重发导入。", state)


async def _reconcile(client, book, boundary, before, pending):
    # A matching list delta cannot prove who issued the write. Report only
    # observations, never turn a lost receipt into success or another import.
    try:
        await _private(client, book, boundary.account)
        after = await _sources(client, book)
    except Exception:
        return _unconfirmed("导入回执丢失，未能只读核对来源。")
    if any(i not in after or (row.kind, row.url, row.drive_document_id) !=
           (after[i].kind, after[i].url, after[i].drive_document_id) for i, row in before.items()):
        return _unconfirmed()
    fresh = [after[i] for i in after.keys() - before.keys()]
    if (len(fresh) != len(pending) or any(_source_url(row) != row.url for row in fresh)
            or {row.url for row in fresh} != {url for url, _ in pending}):
        return _unconfirmed()
    if any(row.status == SourceStatus.ERROR for row in fresh):
        return _source_error("unknown")
    if all(row.status == SourceStatus.READY for row in fresh):
        return _unconfirmed("已看到匹配的新增就绪来源，但无法确认来自本次导入。")
    return _unconfirmed("已看到匹配的新增来源，尚未确认全部就绪。")


async def _import(client, request, boundary, tier, results, base):
    keys = list(dict.fromkeys(request["resultIds"]))
    if any(key not in results for key in keys):
        raise mismatch()
    selected = [results[k] for k in keys]
    book, run = base["notebookId"], base["researchId"]
    for url, _ in selected:
        await public_url(url)
    before = await _sources(client, book)
    existing = {}
    wanted = {url for url, _ in selected}
    for key, row in before.items():
        url = _source_url(row)
        if url in wanted:
            if row.status == SourceStatus.ERROR:
                raise Failure("SOURCE_ERROR", "原本已有同网址的失败来源，未导入。请用原账号 notebook.sources list 核对。")
            existing[url] = key
    pending = tuple(item for item in selected if item[0] not in existing)
    if pending:
        usage = await quota(client, "researchImport", tier)
        if any(w["remainingPercent"] <= 0 for w in usage["windows"]):
            raise Failure("QUOTA_EXHAUSTED", "Notebook 额度已用完，请等用量恢复后再操作。")
        await _private(client, book, boundary.account)
        boundary.authorize(dict(request, selected=pending))
        try:
            rows = await client.research.import_sources(book, run, [
                dict(url=url, title=title, research_task_id=run, result_type=1) for url, title in pending])
        except (NetworkError, ServerError, DecodingError, TimeoutError):
            if not boundary.submitted or boundary.failure or boundary.permits:
                raise
            raise await _reconcile(client, book, boundary, before, pending) from None

        # The SDK also returns an empty list for an unreadable import envelope.
        if not rows:
            if not boundary.submitted or boundary.failure or boundary.permits:
                raise blocked()
            raise await _reconcile(client, book, boundary, before, pending)

        # Successful imports require both a direct receipt and owned source IDs.
        try:
            ids = {identifier(row["id"]) for row in rows}
            after = await _sources(client, book)
        except (NetworkError, ServerError, DecodingError, TimeoutError, KeyError, TypeError):
            raise _unconfirmed() from None
        if (len(ids) != len(pending) or len(ids) != len(rows) or ids.intersection(before)
                or not ids.issubset(after) or {_source_url(after[i]) for i in ids} != {url for url, _ in pending}
                or any(i not in after or _source_url(after[i]) != url for url, i in existing.items())):
            raise _unconfirmed()
        if any(after[i].status == SourceStatus.ERROR for i in ids):
            raise _source_error("completed")
        if any(after[i].status == SourceStatus.ERROR for i in existing.values()):
            raise _unconfirmed("原本已有来源处理失败。")
        existing.update({_source_url(after[i]): i for i in ids})
    return dict(base, status="imported", sourceIds=[existing[url] for url, _ in selected],
                added=len(pending), skipped=len(selected) - len(pending))


async def execute(client, request, progress, boundary, tier):
    action, book = request["action"], request["notebookId"]
    if action != "researchStatus" and not tier:
        raise unknown_quota()
    if action == "researchStart":
        return await _start(client, request, progress, boundary, tier)

    mode, proof, key = _load(request)
    await _private(client, book, boundary.account)
    run = request["researchId"]
    task = await _poll(client, book, run)
    base = dict(notebookId=book, researchId=run, mode=mode)
    status = "unknown"
    if task.tasks:
        if (len(task.tasks) != 1 or task.task_id != run or task.source_type != 1
                or task.discovery_mode != MODES[mode][0]
                or not hmac.compare_digest(proof, _proof(request, key, mode, task.query))):
            raise mismatch()
        if task.status_code is not None:
            status = task.status.value
    results = _results(task, request, proof) if status == "completed" else {}
    truncated = len(results) > 500
    if truncated:
        results.popitem()
    if action == "researchImport":
        if status != "completed":
            raise Failure("RESEARCH_NOT_READY", "研究尚未确认完成，请先用 researchStatus 查询。")
        return await _import(client, request, boundary, tier, results, base)
    summary = LABEL.sub("[链接已隐藏]", task.summary) if status == "completed" else ""
    report = LABEL.sub("[链接已隐藏]", task.report) if status == "completed" else ""
    return dict(base, status=status, untrusted=True, summary=summary[:50000], report=report[:500000],
                truncated=truncated or len(summary) > 50000 or len(report) > 500000,
                results=[dict(resultId=k, url=url.partition("?")[0], title=title)
                         for k, (url, title) in results.items()])
