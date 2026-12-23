"""Read AI Mode conversations that already exist, over plain HTTP. Nothing here asks a question.

Three GETs, the way the web page makes them when a conversation is opened from the history:
  ListThreads     the account's conversations, each with the token needed to read it
  /search         the empty page of that conversation, which carries the request attributes
  /async/folwr    the saved conversation, replayed as a stream of HTML fragments
The page also adds a `req_hash` it computes in script. That is not sent and not computed here:
reading works without it (tried 2026-12-23). Should Google ever require it, this way ends at
PAGE_CHANGED and stays ended.

No request made here carries a question, and none may. The neighbouring /async/folif takes `q`,
and with the token of a conversation that asks it again as a new turn (found out 2026-12-23).
"""

import html
import json
import os
import re
from datetime import datetime, timezone
from html.parser import HTMLParser
from urllib.parse import parse_qs, urlencode, urlsplit

import aimode_session as session
from vault import Failure, login_required

BASE = "https://www.google.com"
LIST_URL = (BASE + "/httpservice/web/AimThreadsService/ListThreads?"
            + urlencode({"udm": "50", "reqpld": "[null,null,0]", "msc": "gwsclient", "opi": "89978449"}))
TIMEOUT = 60
VOID = frozenset("area base br col embed hr img input link meta source track wbr param".split())
SKIPPED = frozenset("script style svg noscript template button annotation".split())
BLOCKS = frozenset("address article aside blockquote caption dd div dl dt figure footer h1 h2 h3 h4 h5 h6 "
                   "header hr li main nav ol p pre section table tbody tfoot thead tr ul".split())
# The row under each answer: copy, share, feedback. Its presence also says the answer finished.
TOOLBAR_ID, TOOLBAR_CLASS = "Gd7Hsc", "HN5tSb"
DATA = "TgQPHd|"  # how a comment with page data begins


class Stale(Exception):
    """Google did not take the session: worth reading it again from the browser, once."""

    def __init__(self, failure):
        super().__init__()
        self.failure = failure


def changed(what):
    return Failure("PAGE_CHANGED", f"读到的内容和预期不一样（{what}）。")


def challenged():
    return Failure("VERIFICATION_REQUIRED", "读取被要求人机验证或被限流。")


def unreadable(what):
    return Failure("READ_FAILED", f"没能从 Google 读到内容（{what}），可以稍后再试。")


def proxy():
    for key in ("GAM_PROXY", "HTTPS_PROXY", "https_proxy"):
        value = os.getenv(key, "").strip()
        if value:
            if urlsplit(value).scheme not in ("http", "https", "socks5", "socks5h"):
                raise Failure("INVALID_PROXY", "代理地址无效，请检查 GAM_PROXY。")
            return value
    return None


class Client:
    """GETs on www.google.com with one saved session. No redirect is followed."""

    def __init__(self, rows):
        from curl_cffi.requests import Cookies, Session

        jar = Cookies()
        for name, value, domain in rows:
            jar.set(name, value, domain=domain, secure=True)
        self.http = Session(cookies=jar, impersonate="chrome", proxy=proxy(), trust_env=False)

    def get(self, url):
        try:
            response = self.http.get(url, allow_redirects=False, timeout=TIMEOUT,
                                     headers={"Referer": BASE + "/"})
            status, body = response.status_code, response.text
            location = response.headers.get("location") or ""
        except Exception:
            raise unreadable("网络错误或超时") from None
        if status == 429 or "/sorry/" in location:
            raise challenged()
        if status == 200:
            return body
        if urlsplit(location).hostname == "accounts.google.com" or status in (401, 403):
            raise Stale(login_required())
        # An incomplete cookie set is answered with 400, and so is a request in a format Google no
        # longer takes: a fresh session tells the two apart.
        if status == 400:
            raise Stale(changed("请求被拒 400"))
        if status >= 500:
            raise unreadable(f"Google 返回 {status}")
        raise changed(f"HTTP {status}")


def with_session(vault, work):
    """Run `work(client)` with the saved session, reading it anew from the browser when there is none
    or Google no longer takes it. A read is harmless to repeat."""
    saved = session.load(vault, session.enrolled(vault))
    if saved:
        try:
            return work(Client(saved))
        except Stale:
            pass
    try:
        return work(Client(session.refresh(vault)))
    except Stale as stale:
        raise stale.failure from None


def _moment(value):
    return datetime.fromtimestamp(value[0], timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_list(body):
    """Rows of ListThreads, newest first. `token` is for reading only and never leaves the worker."""
    if not body.startswith(")]}'"):
        if "/sorry/" in body:
            raise challenged()
        raise changed("对话列表不是预期的格式")
    try:
        data = json.loads(body.split("\n", 1)[1])
        # Without a signed-in session the reply is 200 with an empty array, not an empty list of rows.
        if data == []:
            raise Stale(login_required())
        rows = []
        for row in data[0] or []:
            params = dict(row[22])
            rows.append({"conversationId": str(params["mtid"]), "token": str(params["mstk"]),
                         "title": str(row[1] or ""), "prompt": str(row[20] or row[1] or ""),
                         "createdAt": _moment(row[5]), "updatedAt": _moment(row[6] or row[5]),
                         "params": [(str(key), str(value)) for key, value in row[22]]})
        return rows
    except Stale:
        raise
    except Exception:
        raise changed("对话列表的字段对不上") from None


class Comment:
    def __init__(self, data):
        self.data = data


class Node:
    def __init__(self, tag, attrs, parent=None):
        self.tag, self.attrs, self.parent, self.children = tag, attrs, parent, []

    def walk(self):
        """This element and every element below it, in document order."""
        stack = [self]
        while stack:
            node = stack.pop()
            yield node
            stack.extend(child for child in reversed(node.children) if isinstance(child, Node))


class Tree(HTMLParser):
    def __init__(self, text):
        super().__init__(convert_charrefs=True)
        self.root = self.current = Node("#root", {})
        self.styles = []
        self.feed(text)
        self.close()

    def handle_starttag(self, tag, attrs):
        node = Node(tag, {key: value or "" for key, value in attrs}, self.current)
        self.current.children.append(node)
        if tag not in VOID:
            self.current = node

    def handle_startendtag(self, tag, attrs):
        self.current.children.append(Node(tag, {key: value or "" for key, value in attrs}, self.current))

    def handle_endtag(self, tag):
        node = self.current
        while node is not None and node.tag != tag:
            node = node.parent
        if node is not None and node.parent is not None:
            self.current = node.parent

    def handle_comment(self, data):
        # The page keeps what it has not drawn yet as data in comments, see `records`.
        if data.startswith(DATA):
            self.current.children.append(Comment(data))

    def handle_data(self, data):
        if self.current.tag == "style":
            self.styles.append(data)
        elif self.current.tag != "script":
            self.current.children.append(data)


def assemble(root):
    """Replay the stream the way the page does and return the turns.

    A fragment names the container it goes into: `data-sn-op` 2 appends to it, 1 replaces what is in
    it. Each turn brings its own containers, so a later one takes over the same names."""
    turns, containers = [], {}

    def place(node, parent):
        if not isinstance(node, Node):
            parent.children.append(node)
            return
        target = containers.get(node.attrs.get("data-target-container-id"))
        operation = node.attrs.get("data-sn-op")
        if target is not None and operation in ("1", "2"):
            if operation == "1":
                target.children = []
            for item in node.children:
                place(item, target)
            return
        node.parent = parent
        parent.children.append(node)
        if node.attrs.get("data-scope-id") == "turn":
            turns.append(node)
        if "data-container-id" in node.attrs:
            containers[node.attrs["data-container-id"]] = node
        children, node.children = node.children, []
        for item in children:
            place(item, node)

    top, root.children = root.children, []
    for item in top:
        place(item, root)
    return turns


def css_displays(styles):
    """Classes the reply itself styles as a line of their own, or as part of one."""
    block, inline = set(), set()
    for name, rules in re.findall(r"(?:^|(?<=\}))\s*\.([A-Za-z0-9_-]+)\{([^{}]*)\}", "\n".join(styles)):
        found = re.search(r"(?:^|;)display:\s*([a-z-]+)", rules)
        if found:
            (block if found[1] in ("block", "list-item", "flex", "grid") else
             inline if found[1] in ("inline", "contents", "inline-block") else set()).add(name)
    return block, inline


def hidden(node):
    return (node.tag in SKIPPED or "hidden" in node.attrs or node.attrs.get("aria-hidden") == "true"
            or re.search(r"display:\s*none", node.attrs.get("style", "")) is not None)


def is_toolbar(node):
    return node.attrs.get("data-xid") == TOOLBAR_ID or TOOLBAR_CLASS in node.attrs.get("class", "").split()


def plain(node):
    """The visible text of an element, without layout."""
    if isinstance(node, str):
        return node
    if isinstance(node, Comment):
        return ""
    return "" if hidden(node) else "".join(plain(child) for child in node.children)


def render(node, displays):
    """Visible text with the line breaks a reader would see."""
    block_classes, inline_classes = displays
    out, code = [], []

    def visit(item):
        if isinstance(item, str):
            out.append(re.sub(r"[ \t\r\n\f]+", " ", item))
            return
        if isinstance(item, Comment):
            return
        if hidden(item) or is_toolbar(item) or item.attrs.get("data-xid", "").startswith("aim-aside"):
            return
        if item.tag == "br":
            out.append("\n")
            return
        if item.tag == "li" and not plain(item).strip():
            return  # left over from streaming
        if "data-xpm-math-type" in item.attrs:
            # A formula is drawn as a picture beside its source: take the source.
            latex = next((n.attrs["data-xpm-latex"] for n in item.walk() if n.attrs.get("data-xpm-latex")), "")
            if latex:
                gap = "\n\n" if item.attrs["data-xpm-math-type"] == "block" else ""
                out.append(f"{gap}\x00{len(code)}\x00{gap}")
                code.append(f"${latex}$")
                return
        if item.tag == "pre":
            # Kept aside, so that tidying up the spaces does not touch code.
            out.append(f"\n\n\x00{len(code)}\x00\n\n")
            code.append(plain(item).strip("\n"))
            return
        classes = set(item.attrs.get("class", "").split())
        inline = re.search(r"display:\s*(?:contents|inline)", item.attrs.get("style", "")) or classes & inline_classes
        block = bool(classes & block_classes) or (item.tag in BLOCKS and not inline)
        if block:
            out.append("\n")
        if item.tag in ("li", "td", "th"):
            before = [x for x in item.parent.children[:item.parent.children.index(item)]
                      if isinstance(x, Node) and x.tag in ("li", "td", "th")]
            if item.tag == "li":
                out.append(f"{len(before) + 1}. " if item.parent.tag == "ol" else "- ")
            elif before:
                out.append(" | ")
        for child in item.children:
            # Highlighted words carry spoken labels around them: "[...start]" and "[...end]".
            if item.tag == "mark" and isinstance(child, Node) and re.fullmatch(r"\s*\[[^\]]*\]\s*", plain(child)):
                continue
            visit(child)
        if block and item.tag not in ("li", "tr"):
            out.append("\n" if item.tag == "div" else "\n\n")

    visit(node)
    text = re.sub("[\u200b\u2060\ufeff]", "", "".join(out).replace("\xa0", " "))
    text = "\n".join(re.sub(" {2,}", " ", line).strip() for line in text.split("\n"))
    text = re.sub(r"(?m)^(-|\d+\.) *\n+", r"\1 ", text)
    text = re.sub(r"\n{3,}", "\n\n", text).strip()
    return re.sub("\x00(\\d+)\x00", lambda found: code[int(found[1])], text)


def address_of(link):
    address = urlsplit(link)
    if address.path == "/url" and address.hostname in (None, "www.google.com"):
        link = parse_qs(address.query).get("q", [link])[0]
    return link.split("#:~:text=")[0]


def _is_address(value):
    return isinstance(value, str) and re.match(r"https?://", value) is not None


def records(data):
    """(title, address) of every source record in a piece of page data, whatever it is nested in:
    [title, snippet, icon, site address, [site name, ...], page address, ...]."""
    if isinstance(data, list):
        if (len(data) > 5 and isinstance(data[0], str) and data[0].strip() and not _is_address(data[0])
                and _is_address(data[2]) and _is_address(data[3]) and isinstance(data[4], list)
                and data[4] and all(isinstance(name, str) for name in data[4]) and _is_address(data[5])):
            yield data[0].strip(), data[5]
            return
        for item in data:
            yield from records(item)
    elif isinstance(data, dict):
        for item in data.values():
            yield from records(item)


def data_sources(turn):
    """The sources in the page data of a turn, hidden or not. A reply with many sources draws only
    some of them as links; the page makes the rest from this data."""
    for node in turn.walk():
        for child in node.children:
            if not isinstance(child, Comment) or "[" not in child.data:
                continue
            try:
                data = json.loads(html.unescape(child.data[child.data.index("["):]))
            except (ValueError, RecursionError):
                continue
            for title, url in records(data):
                url = address_of(url)
                if _is_address(url):
                    yield url, title


def sources_of(turn):
    """The same three kinds, in the same order, as the reading of the web page: site markers beside
    the sentences, links on words of the answer, then the cards of the source panel, which have the
    pages' own titles. Markers and cards are empty links that carry their title in `aria-label`.
    Last come the sources that are only in the page data, whose titles are the pages' own too."""
    marks, words, cards = [], [], []

    def visit(item, column):
        if hidden(item) or is_toolbar(item):
            return
        if item.attrs.get("data-container-id") == "main-col":
            column = True
        if item.attrs.get("data-xid", "").startswith("aim-aside"):
            column = False
        if item.tag == "a":
            url = address_of(item.attrs.get("href", ""))
            label, text = item.attrs.get("aria-label", "").strip(), plain(item).strip()
            if re.match(r"https?://", url):
                if text and column:
                    words.append((url, text))
                elif not text and label:
                    (marks if column else cards).append((url, label))
        for child in item.children:
            if isinstance(child, Node):
                visit(child, column)

    visit(turn, False)
    found = {}
    for url, title in marks + words:
        found.setdefault(url, title)
    found.update(cards)
    found.update(data_sources(turn))
    return [{"title": title, "url": url} for url, title in found.items()]


def parse_conversation(body):
    """The turns of a replayed conversation: [{"query"?, "text", "sources", "complete"}]."""
    tree = Tree(body)
    displays = css_displays(tree.styles)
    turns = []
    for turn in assemble(tree.root):
        column = next((node for node in turn.walk() if node.attrs.get("data-container-id") == "main-col"), None)
        if column is None:
            raise changed("找不到正文那一栏")
        heading = next((plain(node) for node in turn.walk() if node.tag == "h3"), "")
        asked = re.search("[“\"](.+)[”\"]", heading, re.DOTALL)
        turns.append({**({"query": asked[1]} if asked else {}), "text": render(column, displays),
                      "sources": sources_of(turn), "complete": any(is_toolbar(node) for node in turn.walk())})
    if not turns:
        if "/sorry/index" in body:
            raise challenged()
        raise changed("回复里没有任何一轮问答")
    if not turns[-1]["text"]:
        raise Failure("SEARCH_UNANSWERED", "这条对话最后一轮还没有回答内容。")
    return turns


def _attribute(page, name):
    found = re.search(r"\s" + name + r'="([^"]*)"', page)
    return html.unescape(found[1]) if found and found[1] else None


def replay_url(page, row):
    """The request the page makes for a saved conversation, from the attributes of its empty page."""
    element = re.search(r"<[^<>]*\sdata-lro-token=[^<>]*>", page)
    element = element[0] if element else ""
    values = {name: _attribute(element, "data-" + name)
              for name in ("srtst", "garc", "lro-token", "lro-signature", "ei", "xsrf-folwr-token")}
    elrc = _attribute(page, "data-elrc")
    if not all(values.values()) or not elrc:
        if "/sorry/index" in page:
            raise challenged()
        raise changed("对话页面缺少请求参数")
    return BASE + "/async/folwr?" + urlencode({
        "srtst": values["srtst"], "garc": values["garc"], "mlro": values["lro-token"],
        "mlros": values["lro-signature"], "ei": values["ei"], "yv": "3", "udm": "50", "cs": "0",
        "category": "search-201", "mstk": row["token"], "csuir": dict(row["params"]).get("csuir", "1"),
        "elrc": elrc, "async": "_fmt:adl,_xsrf:" + values["xsrf-folwr-token"]}, safe=",:_")


def threads(client):
    return parse_list(client.get(LIST_URL))


def replay(client, row):
    """The turns of a saved conversation."""
    page = client.get(BASE + "/search?" + urlencode(row["params"]))
    return parse_conversation(client.get(replay_url(page, row)))


def open_conversation(client, row):
    turns = replay(client, row)
    last = turns[-1]
    result = {"conversationId": row["conversationId"], "title": row["title"], "createdAt": row["createdAt"],
              "text": last["text"], "sources": last["sources"]}
    if not last["complete"]:
        result["complete"] = False
    if len(turns) > 1:
        result["turns"] = [{key: value for key, value in turn.items() if key != "complete"} for turn in turns]
    return result


def list_conversations(vault):
    """The account's conversations, without the tokens. Only the first page Google returns."""
    rows = with_session(vault, threads)
    return [{key: row[key] for key in ("conversationId", "title", "prompt", "createdAt", "updatedAt")} for row in rows]


def get(vault, conversation_id):
    def work(client):
        row = next((row for row in threads(client) if row["conversationId"] == conversation_id), None)
        if row is None:
            raise Failure("CONVERSATION_NOT_FOUND", "这个账号最近的 AI Mode 对话里没有这一条。")
        return open_conversation(client, row)

    return with_session(vault, work)


def matching(rows, prompt, sent_at, *, before=120, after=900):
    """The conversations that begin with exactly this question and were created around `sent_at`
    (seconds since the epoch), closest first. `before` allows for clocks that disagree."""
    def normal(text):
        return " ".join(str(text).split())

    found = []
    for row in rows:
        created = datetime.fromisoformat(row["createdAt"].replace("Z", "+00:00")).timestamp()
        if normal(row["prompt"]) == normal(prompt) and sent_at - before <= created <= sent_at + after:
            found.append((abs(created - sent_at), row))
    return [row for _, row in sorted(found, key=lambda item: item[0])]


def recover(vault, prompt, sent_at, conversation_id=None):
    """The answer to a question whose outcome is unknown, as {text, sources, conversationId}, or None.

    With the id the page had after sending, only that conversation will do. Without it, exactly one
    has to begin with this question and have been made just after `sent_at`: none or several settle
    nothing. An answer still being written is none either.
    """
    def work(client):
        rows = threads(client)
        found = ([row for row in rows if row["conversationId"] == conversation_id] if conversation_id
                 else matching(rows, prompt, sent_at, before=30, after=300))
        if len(found) != 1:
            return None
        # Ours is the first turn, whatever was asked after it since.
        turn = replay(client, found[0])[0]
        if not turn["complete"] or not turn["text"]:
            return None
        if not turn["sources"] and re.sub(r"\W", "", turn["text"]) == "出错了请稍后重试":
            return None
        return {"text": turn["text"], "sources": turn["sources"], "conversationId": found[0]["conversationId"]}

    return with_session(vault, work)


def find(vault, prompt, sent_at, **window):
    """For a question whose outcome is unknown: which conversation did it start? Exactly one match
    is an answer to read with `get`; none or several settle nothing."""
    return matching(list_conversations(vault), prompt, sent_at, **window)
