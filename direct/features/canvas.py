"""gemini.canvas: the web client's Canvas tool (inner[49]=2).

The canvas sits in candidate[30], one entry per canvas:
[id, _, title, _, content, ..., fileName(9), kind(10), ..., details(14), ...].
Source: ntthanh2603/gemini-web-to-api@766a3e5 gemini_canvas.go.
"""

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


def default_model(models):
    """Tool modes travel with a model header, so Auto needs a concrete model."""
    return next((model for name, model in models.items() if "flash" in name.lower()),
                next(iter(models.values()), None))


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


def entry(frames):
    """The newest canvas entry. Canvas content is streamed in some frames only."""
    for frame in reversed(frames):
        found = [item for item in (get_nested_value(frame, [30]) or [])
                 if isinstance(item, list) and len(item) > 4
                 and isinstance(item[4], str) and item[4].strip()]
        if found:
            return found[0]
    return None


def describe(item):
    content = item[4].strip()
    fenced = FENCE.match(content)
    name = get_nested_value(item, [9]) or ""
    language = next((value for index in (1, 4)
                     if isinstance(value := get_nested_value(item, [14, index]), str) and value), "")
    if not language and "." in name:
        language = name.rsplit(".", 1)[1]
    return dict(
        content=(fenced.group(1) if fenced else content),
        kind="code" if get_nested_value(item, [10]) == 2 else "document",
        language=language.lower(),
        title=str(get_nested_value(item, [2]) or ""),
    )


async def collect(ctx, turn, meta):
    item = entry(turn.frames)
    if not item:
        return None
    canvas = describe(item)
    content = canvas.pop("content")
    extension = EXTENSIONS.get(canvas["language"])
    if not extension:
        extension = "md" if canvas["kind"] == "document" else "txt"
    stem = "canvas" if extension != "txt" else "canvas-source"
    return dict(files=[media.write_file(ctx.stage, f"{stem}.{extension}", content.encode("utf-8"))],
                requestedKind=meta.get("kind"), **canvas)
