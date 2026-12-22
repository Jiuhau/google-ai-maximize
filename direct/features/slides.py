"""gemini.slides: a presentation generated through the Canvas tool.

Google exposes no known PPTX/PDF export request, so the canvas source itself is the
deliverable (HTML, Markdown or JSON, whatever Gemini wrote) with its page list.
"""

import json
import re
from html.parser import HTMLParser

import media
from features import canvas

NAME = "gemini.slides"
OPERATIONS = ("create",)
READS = ("get",)
TIMEOUT = 300

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta",
        "source", "track", "wbr"}
HEADINGS = ("h1", "h2", "h3", "h4")
PAGE_CLASSES = {"slide", "slide-container"}  # Gemini's own decks use the latter

default_model = canvas.default_model


def meta(data):
    return {}


def rewrite(data):
    return media.web_tool(canvas.TOOL_MODE, canvas.layout)


def prompt(data):
    count, theme, title = data.get("slideCount"), data.get("theme"), data.get("title")
    return "".join((
        "请使用 Canvas 制作一份演示文稿（幻灯片）。",
        # Unasked, Gemini appends an "Image Sources" page to decks that use web pictures.
        f"一共正好 {count} 页，不要另外加图片来源、参考资料或致谢页（要注明来源就写在对应页面里）。" if count else "",
        f"视觉风格：{theme}。" if theme else "",
        f"标题：{title}。" if title else "",
        "主题与要求：\n", data["prompt"],
    ))


class Pages(HTMLParser):
    """Outermost <section>, class="slide" or class="slide-container" elements and their headings."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.stack, self.pages, self.page, self.skip = [], [], None, 0

    def handle_starttag(self, tag, attrs):
        if tag in VOID:
            return
        self.stack.append(tag)
        if tag in ("script", "style"):
            self.skip += 1
        classes = (dict(attrs).get("class") or "").split()
        if self.page is None and (tag == "section" or PAGE_CLASSES.intersection(classes)):
            self.page = dict(depth=len(self.stack), heading=[], text=[], level=None, done=False)
        elif self.page is not None and tag in HEADINGS and not self.page["done"]:
            self.page["level"] = len(self.stack)

    def handle_endtag(self, tag):
        if tag in VOID or tag not in self.stack:
            return
        while self.stack:
            closed = self.stack.pop()
            if closed in ("script", "style"):
                self.skip -= 1
            page = self.page
            if page is not None:
                if page["level"] is not None and len(self.stack) < page["level"]:
                    page["level"], page["done"] = None, bool(page["heading"])
                if len(self.stack) < page["depth"]:
                    self.pages.append(page)
                    self.page = None
            if closed == tag:
                break

    def handle_data(self, data):
        text = " ".join(data.split())
        if text and self.page is not None and not self.skip:
            self.page["text"].append(text)
            if self.page["level"] is not None:
                self.page["heading"].append(text)


def from_html(content):
    parser = Pages()
    parser.feed(content)
    parser.close()
    if parser.page is not None:
        parser.pages.append(parser.page)
    return [" ".join(page["heading"]) or page["text"][0] for page in parser.pages if page["text"]]


def from_json(content):
    try:
        value = json.loads(content)
    except ValueError:
        return []
    pages = value.get("slides") if isinstance(value, dict) else value
    if not isinstance(pages, list):
        return []
    titles = [page.get("title") for page in pages if isinstance(page, dict)]
    return titles if len(titles) == len(pages) and all(
        isinstance(title, str) and title.strip() for title in titles) else []


def from_markdown(content):
    """Pages separated by --- rules, else one page per second-level (or first-level) heading."""
    blocks = [block.strip() for block in re.split(r"(?m)^\s*---+\s*$", content) if block.strip()]
    if len(blocks) < 2:
        for level in ("##", "#"):
            blocks = [block.strip() for block in re.split(rf"(?m)^(?={level} )", content)
                      if block.strip().startswith(level + " ")]
            if len(blocks) >= 2:
                break
        else:
            return []
    titles = []
    for block in blocks:
        lines = [line.strip() for line in block.splitlines() if line.strip()]
        heading = next((line for line in lines if line.startswith("#")), lines[0])
        titles.append(heading.lstrip("#").strip().strip("*") or lines[0])
    return titles


def pages(content):
    """(form, extension, titles) of a presentation source, or None."""
    head = content.lstrip()[:1]
    if head in "{[" and (titles := from_json(content)):
        return "json", "json", titles
    if re.search(r"<(!doctype|html|body|section|div)\b", content, re.IGNORECASE):
        titles = from_html(content)
        return ("html", "html", titles) if titles else None
    titles = from_markdown(content)
    return ("markdown", "md", titles) if titles else None


async def collect(ctx, turn, meta):
    found = canvas.pick(turn.frames)
    if not found:
        return None
    item, whole = found
    if not whole:
        return dict(media.INCOMPLETE)
    content = canvas.describe(item)["content"]
    found = pages(content)
    if not found:
        return None
    form, extension, titles = found
    return dict(
        files=[media.write_file(ctx.stage, f"slides.{extension}", content.encode("utf-8"))],
        form=form,
        slides=[dict(slideId=f"s{index}", index=index, title=title[:300])
                for index, title in enumerate(titles, 1)],
    )
