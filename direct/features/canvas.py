"""gemini.canvas: the web client's Canvas tool (inner[49]=2).

The canvas sits in candidate[30], one entry per canvas:
[id, _, title, _, content, ..., fileName(9), kind(10), ..., details(14), ...].
Source: ntthanh2603/gemini-web-to-api@766a3e5 gemini_canvas.go.
A presentation (kind 15, seen 2026-12-22) leaves content empty and carries
[plain HTML, HTML with viewer scripts] in slot 19.
Gemini may abandon a canvas halfway and start over in a second one within the same
reply (seen 2026-12-22). Both stay listed, oldest first; slot 34 was False on the
abandoned one and True on every finished one.
"""

import json
import re

from gemini_webapi.utils import get_nested_value

import media

NAME = "gemini.canvas"
OPERATIONS = ("create",)
READS = ("get",)
TIMEOUT = 300
TOOL_MODE = 2

PROMPTS = {
    "document": "请使用 Canvas 撰写一份文档。要求：\n",
    "code": "请使用 Canvas 编写代码，交付一个完整可运行的文件。要求：\n",
    "app": "请使用 Canvas 制作一个单文件网页应用（完整的 HTML）。要求：\n",
}
EXTENSIONS = {"html": "html", "css": "css", "javascript": "js", "js": "js", "typescript": "ts",
              "python": "py", "json": "json", "markdown": "md", "md": "md"}
FENCE = re.compile(r"^```[^\n]*\n(.*?)\n?```$", re.DOTALL)


default_model = media.flash_model


def layout(inner, headers):
    inner[67] = 0


def meta(data):
    return dict(kind=data.get("kind"))


def rewrite(data):
    return media.web_tool(TOOL_MODE, layout)


def prompt(data):
    if data.get("kind") not in PROMPTS:
        raise ValueError("Unknown canvas kind")
    title = data.get("title")
    return PROMPTS[data["kind"]] + data["prompt"] + (f"\n标题：{title}" if title else "")


def source(item):
    """The canvas text: slot 4 for documents and code, the plain HTML in slot 19 for slides."""
    for path in ([4], [19, 0]):
        value = get_nested_value(item, path)
        if isinstance(value, str) and value.strip():
            return value
    return ""


def entries(frames):
    """Latest state of every canvas, oldest canvas first. Only some frames carry content."""
    found = {}
    for frame in frames:
        for index, item in enumerate(get_nested_value(frame, [30]) or []):
            if isinstance(item, list) and source(item):
                found[get_nested_value(item, [0]) or index] = item
    return list(found.values())


def whole_html(content):
    text = content.lower()
    if "<html" in text:
        return "</html" in text
    # A fragment: no open script or style, and not cut inside a tag.
    return (all(text.rfind(f"<{tag}") <= text.rfind(f"</{tag}") for tag in ("script", "style"))
            and not re.search(r"<[a-z/][^<>]*$", text))


def complete(item):
    """Whether nothing shows that this canvas was cut off."""
    if get_nested_value(item, [34]) is False:
        return False
    raw = source(item).strip()
    if raw.startswith("```") and raw.count("```") % 2:
        return False
    canvas = describe(item)
    if is_html(canvas):
        return whole_html(canvas["content"])
    if canvas["language"] == "json":
        try:
            json.loads(canvas["content"])
        except ValueError:
            return False
    return True


def is_html(canvas):
    return (canvas["language"] == "html"
            or canvas["content"].lstrip().lower().startswith(("<!doctype html", "<html")))


def pick(frames, html=False):
    """(canvas entry, whether it is complete), or None without any canvas.

    The newest canvas counts; if it was cut off, an earlier complete one in the same
    language does. `html` prefers web pages over companion files.
    """
    found = entries(frames)
    if html:
        found = [item for item in found if is_html(describe(item))] or found
    if not found:
        return None
    if get_nested_value(frames[-1], [8, 0]) not in (None, 2):  # the reply itself is unfinished
        return found[-1], False
    language = describe(found[-1])["language"]
    whole = [item for item in found if describe(item)["language"] == language and complete(item)]
    return (whole[-1], True) if whole else (found[-1], False)


def describe(item):
    content = source(item).strip()
    fenced = FENCE.match(content)
    name = get_nested_value(item, [9]) or ""
    language = next((value for index in (1, 4)
                     if isinstance(value := get_nested_value(item, [14, index]), str) and value), "")
    if not language and "." in name:
        language = name.rsplit(".", 1)[1]
    return dict(
        content=(fenced.group(1) if fenced else content),
        kind="code" if get_nested_value(item, [10]) in (2, 15) else "document",
        language=language.lower(),
        title=str(get_nested_value(item, [2]) or ""),
    )


async def collect(ctx, turn, meta):
    found = pick(turn.frames, html=meta.get("kind") == "app")
    if not found:
        return None
    item, whole = found
    if not whole:
        return dict(media.INCOMPLETE)
    canvas = describe(item)
    content = canvas.pop("content")
    extension = EXTENSIONS.get(canvas["language"])
    if not extension:
        extension = "md" if canvas["kind"] == "document" else "txt"
    stem = "canvas" if extension != "txt" else "canvas-source"
    return dict(files=[media.write_file(ctx.stage, f"{stem}.{extension}", content.encode("utf-8"))],
                requestedKind=meta.get("kind"), **canvas)
