"""Studio learning files and slide revision validation for the pinned web SDK."""

import csv
import io
import json
import re
import unicodedata

from notebooklm._artifact.formatters import _extract_app_data
from notebooklm._web.artifact.table import _extract_data_table_rows, _parse_data_table
from notebooklm._web.rows.artifacts import ArtifactRow, decode_artifact
from notebooklm.rpc.types import RPCMethod as RPC
from notebooklm.types import Artifact, QuizQuestionType, ReportFormat

from vault import Failure, valid

REPORTS = {"briefingDoc": ReportFormat.BRIEFING_DOC, "studyGuide": ReportFormat.STUDY_GUIDE,
           "blogPost": ReportFormat.BLOG_POST, "conceptExplanation": ReportFormat.CUSTOM,
           "custom": ReportFormat.CUSTOM}
FILES = {"quiz": ("quiz.json", "application/json"), "flashcards": ("flashcards.json", "application/json"),
         "dataTable": ("dataTable.csv", "text/csv")}


def study_options(kind):
    # The delivered JSON contains text and answer choices, never remote images
    # or runnable HTML. Only request questions the reader can grade from it.
    options = dict(include_images=False)
    if kind == "quiz":
        options["question_types"] = [QuizQuestionType.MULTIPLE_CHOICE]
    return options


def report_options(request):
    kind = request.get("reportType", "briefingDoc")
    prompt = request.get("instructions")
    if (not isinstance(kind, str) or kind not in REPORTS
            or (("instructions" in request or kind == "custom") and not valid(prompt))):
        raise Failure("INVALID_REQUEST", "请核对报告类型，自定义报告必须提供生成要求。")
    # 0.8.7 exposes a concept enum, but the web encoder only accepts custom
    # reports for this template. Choose the prompt before the sole submission.
    if kind == "conceptExplanation":
        prompt = ("Explain the key concepts, definitions, connections, examples and misconceptions "
                  "using the selected sources." + ("\n\n" + prompt if prompt else ""))
    custom = REPORTS[kind] == ReportFormat.CUSTOM
    return dict(report_format=REPORTS[kind], custom_prompt=prompt if custom else None,
                extra_instructions=None if custom else prompt)


async def revision_context(api, request):
    from notebook_checks import identifier

    snapshot = await api._list_raw(request["notebookId"])
    existing = {identifier(r[0]) for r in snapshot}
    rows = [r for r in snapshot if r[0] == request["parentArtifactId"]]
    if (len(rows) != 1 or len(rows[0]) < 17 or type(rows[0][2]) is not int or rows[0][2] != 8
            or type(rows[0][4]) is not int or rows[0][4] != 3):
        raise Failure("INVALID_REQUEST", "请从原笔记本选择已完成的幻灯片。")
    raw = rows[0]
    entry = ArtifactRow(raw)
    slides = entry.slides
    if (not slides or len(slides) != len(raw[16][2]) or request["page"] > len(slides)
            or not entry.source_ids or len(set(entry.source_ids)) != len(raw[3])):
        raise Failure("INVALID_REQUEST", "请核对原幻灯片的页数和来源，页码从 1 开始。")
    return [identifier(value) for value in entry.source_ids], existing


def _text(value):
    if not valid(value):
        raise ValueError
    return re.sub(r'https?://[^\s<>"\']+', lambda m: "[链接已隐藏]" if "?" in m[0]
                  or "googleusercontent.com" in m[0].lower() else m[0], value, flags=re.I)


def _table(entry):
    payload = entry.data_table_raw_payload
    headers, rows = _parse_data_table(payload)
    if not rows or len(_extract_data_table_rows(payload)) != len(rows) + 1:
        raise ValueError
    output = io.StringIO(newline="")
    writer = csv.writer(output, quoting=csv.QUOTE_ALL)
    for row in (headers, *rows):
        if len(row) != len(headers) or not any(cell.strip() for cell in row):
            raise ValueError
        cells = []
        for cell in row:
            if cell.strip():
                cell = _text(cell)
            if "\0" in cell:
                raise ValueError
            normalized = unicodedata.normalize("NFKC", cell)
            first = next((c for c in normalized if not c.isspace() and unicodedata.category(c) != "Cf"), "")
            if first in ("=", "+", "@", "-") or cell.startswith(("\t", "\r", "\n")):
                cell = "'" + cell
            cells.append(cell)
        writer.writerow(cells)
    return output.getvalue().encode("utf-8-sig")


def _question(question):
    options = []
    for choice in question["answerOptions"]:
        if type(choice["isCorrect"]) is not bool:
            raise ValueError
        option = dict(text=_text(choice["text"]), isCorrect=choice["isCorrect"])
        if valid(choice.get("rationale")):
            option["rationale"] = _text(choice["rationale"])
        options.append(option)
    if len(options) < 2 or not any(o["isCorrect"] for o in options):
        raise ValueError
    result = dict(question=_text(question["question"]), answerOptions=options)
    if valid(question.get("hint")):
        result["hint"] = _text(question["hint"])
    return result


async def content(api, notebook, artifact, kind, sources):
    if kind == "dataTable":
        rows = await api._list_raw(notebook)
    else:
        # The SDK downloader extracts the HTML without checking the enclosing ID.
        rows = await api._rpc.rpc_call(RPC.GET_INTERACTIVE_HTML, [artifact],
                                       source_path=f"/notebook/{notebook}", allow_null=True)
    raw, = [r for r in rows if r and r[0] == artifact]
    item = decode_artifact(Artifact, raw)
    if (not item.is_completed or item.kind != ("data_table" if kind == "dataTable" else kind)
            or (sources and item.source_ids and set(sources) != set(item.source_ids))):
        raise ValueError
    if kind == "dataTable":
        return _table(ArtifactRow(raw))
    html = raw[9][0]
    if not isinstance(html, str) or len(html) > 16 * 1024 * 1024:
        raise ValueError
    data = _extract_app_data(html)
    result = dict(title=_text(item.title) if valid(item.title) else kind)
    if not isinstance(data[kind], list) or not data[kind]:
        raise ValueError
    if kind == "quiz":
        result["questions"] = [_question(q) for q in data[kind]]
    else:
        result["cards"] = [dict(front=_text(c["f"]), back=_text(c["b"])) for c in data[kind]]
    return json.dumps(result, ensure_ascii=False, indent=2).encode("utf-8")
