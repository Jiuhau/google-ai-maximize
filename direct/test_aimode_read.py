"""Offline checks of reading AI Mode conversations. Every value here is made up.

The vault, its encryption and its lock are real; only the last HTTP call and the browser are not.
"""

import html
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

sys.path.insert(0, str(Path(__file__).resolve().parent))
import aimode
import aimode_read as read
import aimode_session as session
import dedicated_browser
from curl_cffi.requests import Session
from vault import Failure, Vault

SID, TOKEN, MTID = "fake-sid-value", "fake-mstk-value", "fakeConversation01"
CREATED = 1_700_000_000
SECRETS = (SID, TOKEN, "fake-SID-cookie", "fake-srtst", "fake-xsrf", MTID)


def cookie(name, value, domain=".google.com", **more):
    return dict(name=name, value=value, domain=domain, path="/", expires=-1, **more)


BROWSER = [cookie("SID", "fake-SID-cookie"), cookie("__Secure-1PSID", SID), cookie("NID", "fake-nid", "www.google.com"),
           cookie("OSID", "fake-osid", "mail.google.com")]


def row(mtid=MTID, prompt="假问题一", created=CREATED):
    params = [["mtid", mtid], ["csuir", "1"], ["mstk", TOKEN], ["udm", "50"]]
    value = [None] * 23
    value[0], value[1], value[5], value[6] = [TOKEN, mtid], "假标题", [created, 0], [created + 5, 0]
    value[20], value[22] = prompt, params
    return value


def listing(*rows):
    return ")]}'\n\n" + json.dumps([list(rows), None, 1], ensure_ascii=False)


PAGE = ('<html><div data-ei="other-ei"></div><div data-ei="fake-ei" data-garc="fake-garc" data-lro-signature="fake-sig" '
        'data-lro-token="fake-lro" data-srtst="fake-srtst" data-xsrf-folwr-token="fake-xsrf:1"></div>'
        '<div data-elrc="fake-elrc"></div></html>')


def chip(name, url):
    return (f'<span class="chip"><span aria-hidden="true">{name}<bdi>+2</bdi></span>'
            f'<a href="{url}" aria-label="{name}"></a><button><span>{name}</span></button></span>')


def turn(query, answer, *, cards="", done=True, column="5", side="7"):
    """One question and its answer the way the stream brings it: a frame, then fragments."""
    frame = (f'<div data-scope-id="turn"><div><h3>AI 模式针对“{query}”的回复</h3></div>'
             f'<div data-container-id="main-col"><div data-container-id="{column}"></div></div>'
             f'<div data-container-id="rhs-col"><div data-container-id="{side}"></div></div></div>')
    widget = f'<div data-sn-op="2" data-target-container-id="{side}"><div><h1>已分享</h1></div></div>'
    body = f'<div data-sn-op="2" data-target-container-id="{column}">{answer}</div>'
    panel = (f'<div data-sn-op="2" data-target-container-id="{side}"><div data-xid="aim-aside-initial">'
             f'<ul>{cards}</ul><span>全部显示</span></div></div>') if cards else ""
    toolbar = (f'<div data-sn-op="2" data-target-container-id="{column}"><div data-xid="Gd7Hsc">'
               f'<span>已复制到剪贴板</span><button>分享</button></div></div>') if done else ""
    return frame + widget + body + panel + toolbar


ANSWER = (
    '<style>.line{display:block;margin:0}.flat{display:contents}</style>'
    '<div>第一段，<div style="display: contents;" data-container-id="slot-1">占位</div>是&nbsp;<mark>'
    '<span>[突显文字开始]</span><strong>42</strong><span>[突显文字结束]</span></mark>。'
    + chip("甲站", "https://a.example/page#:~:text=quoted") + '</div>'
    '<div data-sn-op="1" data-target-container-id="slot-1"><div class="flat"><a href="https://word.example/">链接词</a></div></div>'
    '<ul><li><div></div></li><li><strong>一。</strong>甲<span style="display:none">藏</span>\u2060</li><li>乙</li></ul>'
    '<ol><li>先</li><li>后</li></ol>'
    '<table><tr><th>名</th><th>值</th></tr><tr><td>x</td><td>1</td></tr></table>'
    '<pre><code>if a:\n    b  =  1\n</code></pre>'
    '<div>公式：<div data-xpm-math-type="block"><img aria-hidden="true" data-xpm-latex="\\frac{a}{b}  c">'
    '<math><mi>a</mi><annotation>a 除以 b</annotation></math><svg></svg></div></div>'
    '<div>追问：<span class="line">问甲</span><span class="line">问乙</span></div>'
    '<script>secret()</script>'
)
CARD = ('<li><div><a href="https://a.example/page" aria-label="甲站的整页标题"></a><div><span>甲站</span>'
        '<span>摘要</span></div></div></li><li><a href="https://b.example/" aria-label="乙站标题"></a></li>')
REPLY = turn("假问题一", ANSWER, cards=CARD)

TEXT = ("第一段，链接词是 42。\n\n- 一。甲\n- 乙\n\n1. 先\n2. 后\n\n名 | 值\nx | 1\n\n"
        "if a:\n    b  =  1\n\n公式：\n\n$\\frac{a}{b}  c$\n\n追问：\n问甲\n\n问乙")


def record(title, url, *names):
    """A source record the way the page data keeps one."""
    return [title, "假摘要", "https://icon.example/i", "https://site.example", list(names or ["假站"]), url, None, 0]


def block(data):
    """Page data as the stream carries it: a comment in an element that is not shown."""
    written = html.escape(json.dumps(data, ensure_ascii=False).replace("=", "\\u003d"))
    return (f'<div data-sn-op="2" data-target-container-id="7"><div style="display:none;">'
            f'<!--TgQPHd|||fake|{written}--></div></div>')


class Reply:
    def __init__(self, status=200, text="", location=None):
        self.status_code, self.text = status, text
        self.headers = {"location": location} if location else {}


class Web:
    """The last layer: what Google would answer to each GET."""

    def __init__(self, listing_reply=None, page=None, folwr=None):
        self.replies = {"ListThreads": listing_reply or Reply(text=listing(row())), "search": page or Reply(text=PAGE),
                        "folwr": folwr or Reply(text=REPLY)}
        self.urls = []

    def get(self, client, url, **options):
        assert options["allow_redirects"] is False
        self.urls.append(url)
        kind = urlsplit(url).path.rsplit("/", 1)[-1]
        answer = self.replies[kind]
        if isinstance(answer, list):
            answer = answer.pop(0) if len(answer) > 1 else answer[0]
        if isinstance(answer, Exception):
            raise answer
        return answer


class ReadTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        env = patch.dict(os.environ, {"GAM_HOME": folder.name, "GAM_PROXY": "", "HTTPS_PROXY": "", "https_proxy": ""})
        env.start()
        self.addCleanup(env.stop)
        self.vault = Vault("fake")
        with self.vault.locked(create=True):
            self.vault.save(self.vault.credentials(SID, "fake-ts"))
        self.browser = BROWSER
        self.visits = []

        async def collect(vault, url=None, read=None):
            self.visits.append(url)
            return self.browser

        browser = patch.object(dedicated_browser, "collect", collect)
        browser.start()
        self.addCleanup(browser.stop)

    def web(self, **replies):
        web = Web(**replies)
        patched = patch.object(Session, "get", lambda client, url, **options: web.get(client, url, **options))
        patched.start()
        self.addCleanup(patched.stop)
        return web

    def get(self, conversation=MTID):
        return aimode.process(dict(accountId="fake", action="get", conversationId=conversation),
                              lambda: self.fail("a read is never announced as sent"))

    def assertFails(self, reply, code):
        self.assertFalse(reply["ok"], reply)
        self.assertEqual((reply["error"]["code"], reply["error"]["remoteState"]), (code, "notStarted"), reply)
        for secret in SECRETS:
            self.assertNotIn(secret, json.dumps(reply))

    def test_a_conversation_is_read_with_three_gets_and_the_saved_session(self):
        web = self.web()
        before = self.vault.path.read_bytes()
        reply = self.get()
        self.assertTrue(reply["ok"], reply)
        self.assertEqual(reply["result"], {
            "conversationId": MTID, "title": "假标题", "createdAt": "2023-11-14T22:13:20Z", "text": TEXT,
            "sources": [{"title": "甲站的整页标题", "url": "https://a.example/page"},
                        {"title": "链接词", "url": "https://word.example/"},
                        {"title": "乙站标题", "url": "https://b.example/"}]})
        self.assertNotIn(TOKEN, json.dumps(reply))
        self.assertEqual([urlsplit(url).path for url in web.urls],
                         ["/httpservice/web/AimThreadsService/ListThreads", "/search", "/async/folwr"])
        query = parse_qs(urlsplit(web.urls[-1]).query)
        # No question goes with a read: with one, Google would ask it again as a new turn.
        self.assertEqual({key: value[0] for key, value in query.items()}, {
            "srtst": "fake-srtst", "garc": "fake-garc", "mlro": "fake-lro", "mlros": "fake-sig", "ei": "fake-ei",
            "yv": "3", "udm": "50", "cs": "0", "category": "search-201", "mstk": TOKEN, "csuir": "1",
            "elrc": "fake-elrc", "async": "_fmt:adl,_xsrf:fake-xsrf:1"})
        self.assertNotIn("%E5%81%87", "".join(web.urls), "nothing of the question is in any request")
        # The full set is kept encrypted beside the vault, which was only read.
        saved = session.session_path(self.vault).read_bytes()
        for secret in (SID, "fake-SID-cookie", "fake-nid"):
            self.assertNotIn(secret.encode(), saved)
        self.assertEqual(sorted(name for name, _, _ in session.load(self.vault, SID)), ["NID", "SID", "__Secure-1PSID"])
        self.assertEqual(self.vault.path.read_bytes(), before)
        self.assertEqual(len(self.visits), 1)
        self.assertTrue(self.get()["ok"])
        self.assertEqual(len(self.visits), 1, "the saved session is enough")

    def test_a_saved_session_google_drops_is_read_again_once(self):
        self.web()
        self.assertTrue(self.get()["ok"])
        for dropped in [Reply(text=")]}'\n\n[]"), Reply(400), Reply(401),
                        Reply(302, location="https://accounts.google.com/x")]:
            self.web(listing_reply=[dropped, Reply(text=listing(row()))])
            visits = len(self.visits)
            self.assertTrue(self.get()["ok"])
            self.assertEqual(len(self.visits), visits + 1)
        for dropped, code in [(Reply(text=")]}'\n\n[]"), "LOGIN_REQUIRED"), (Reply(400), "PAGE_CHANGED"),
                              (Reply(403), "LOGIN_REQUIRED")]:
            web = self.web(listing_reply=dropped)
            self.assertFails(self.get(), code)
            self.assertEqual(len(web.urls), 2, "asked again once, no more")

    def test_human_checks_limits_and_outages_are_told_apart_and_not_retried(self):
        sorry = "https://www.google.com/sorry/index?continue=x"
        for failing, code in [(dict(listing_reply=Reply(429)), "VERIFICATION_REQUIRED"),
                              (dict(folwr=Reply(302, location=sorry)), "VERIFICATION_REQUIRED"),
                              (dict(page=Reply(text='<form action="/sorry/index">')), "VERIFICATION_REQUIRED"),
                              (dict(folwr=Reply(503)), "READ_FAILED"),
                              (dict(listing_reply=OSError("fake-sid-value leaked?")), "READ_FAILED"),
                              (dict(page=Reply(302, location="https://www.google.com/")), "PAGE_CHANGED")]:
            web = self.web(**failing)
            self.assertFails(self.get(), code)
            self.assertEqual(len(web.urls), len(set(web.urls)), "nothing was asked twice")

    def test_what_does_not_fit_is_a_changed_page(self):
        self.web()
        self.assertTrue(self.get()["ok"])
        for failing, code in [
                (dict(listing_reply=Reply(text="<html>")), "PAGE_CHANGED"),
                (dict(listing_reply=Reply(text=")]}'\n\n[[[1]],null,1]")), "PAGE_CHANGED"),
                (dict(page=Reply(text="<html></html>")), "PAGE_CHANGED"),
                (dict(folwr=Reply(text="<div>出错了。请稍后重试。</div>")), "PAGE_CHANGED"),
                (dict(folwr=Reply(text='<div data-scope-id="turn"><h3>x</h3></div>')), "PAGE_CHANGED"),
                (dict(folwr=Reply(text=turn("问", "<div></div>", done=False))), "SEARCH_UNANSWERED"),
                (dict(listing_reply=Reply(text=listing())), "CONVERSATION_NOT_FOUND")]:
            self.web(**failing)
            self.assertFails(self.get(), code)
        self.web()
        self.assertFails(self.get("anotherConversation"), "CONVERSATION_NOT_FOUND")

    def test_sources_that_are_only_in_the_page_data_are_read_too(self):
        data = (
            block([["fake-uuid-1", [record("甲站的整页标题", "https://a.example/page#:~:text=again")], 0]])
            + block([["fake-uuid-2", [record("丙站的整页标题", "https://c.example/?v=1&n=2")], 0]])
            + block([[record("丁视频", "https://d.example/watch", "视频站", "某频道"), {"u": [record("词语那页的标题", "https://word.example/")]}]])
            # A chip, a footnote and links that are no source records.
            + block([["fake-uuid-3", None, None, 0, "https://icon.example/i", "假站", 3, "https://chip.example/"]])
            + block([["fake-uuid-4", ["5"], None, 0, "https://note.example/", "https://icon.example/i", "假摘要"]])
            + block([["https://map.example/", "假标题", "假摘要", 1, "zh", "CN"], record("不是网页", "/search?q=x")])
            + '<div><!--TgQPHd|||fake|[[broken--><!--TgQPHd||||[]--><!--other-->正文后</div>')
        self.web(folwr=Reply(text=turn("假问题一", "<div>答<!--TgQPHd|||fake|[]-->一</div>" + data, cards=CARD)))
        result = self.get()["result"]
        self.assertEqual(result["text"], "答一\n\n正文后")
        self.assertEqual(result["sources"], [
            {"title": "甲站的整页标题", "url": "https://a.example/page"},
            {"title": "乙站标题", "url": "https://b.example/"},
            {"title": "丙站的整页标题", "url": "https://c.example/?v=1&n=2"},
            {"title": "丁视频", "url": "https://d.example/watch"},
            {"title": "词语那页的标题", "url": "https://word.example/"}])

    def test_several_turns_and_an_unfinished_one(self):
        later = turn("又一个问题", "<div>答二</div>", done=False, column="15", side="17")
        self.web(folwr=Reply(text=turn("假问题一", "<div>答一</div>", cards=CARD) + later))
        result = self.get()["result"]
        self.assertEqual((result["text"], result["sources"], result["complete"]), ("答二", [], False))
        self.assertEqual([(t["query"], t["text"], len(t["sources"])) for t in result["turns"]],
                         [("假问题一", "答一", 2), ("又一个问题", "答二", 0)])

    def test_a_redirect_link_gives_the_address_behind_it(self):
        self.assertEqual(read.address_of("/url?q=https://c.example/x%23:~:text=y&sa=U"), "https://c.example/x")

    def test_without_a_session_the_browser_must_be_free_and_hold_the_same_account(self):
        web = self.web()
        with self.vault.locked():
            self.assertFails(self.get(), "ACCOUNT_BUSY")
        self.assertEqual(self.visits, [])
        self.browser = [cookie("SID", "fake-SID-cookie"), cookie("__Secure-1PSID", "someone-else")]
        self.assertFails(self.get(), "BINDING_CHANGED")
        self.browser = [cookie("__Secure-1PSID", SID)]
        self.assertFails(self.get(), "LOGIN_REQUIRED")
        self.assertEqual(web.urls, [])
        self.assertFalse(session.session_path(self.vault).exists())
        # A saved session is used while another worker holds the account.
        self.browser = BROWSER
        self.assertTrue(self.get()["ok"])
        with self.vault.locked():
            self.assertTrue(self.get()["ok"])

    def test_the_session_of_an_earlier_sign_in_is_not_used(self):
        session.save(self.vault, "an-older-sid", [["SID", "old", ".google.com"]])
        self.assertIsNone(session.load(self.vault, SID))

    def test_only_cookies_that_go_to_google_search_are_kept(self):
        kept = session.usable([
            cookie("A", "1"), cookie("B", "2", "www.google.com"), cookie("C", "3", "accounts.google.com"),
            cookie("D", "a;b"), cookie("E", ""), dict(cookie("F", "1"), path="/x"),
            dict(cookie("G", "1"), expires=10), cookie("H", "1", partitionKey={"x": 1}), cookie("I J", "1")], now=100)
        self.assertEqual([name for name, _, _ in kept], ["A", "B"])

    def test_the_bad_proxy_is_refused_before_anything_leaves(self):
        web = self.web()
        with patch.dict(os.environ, {"GAM_PROXY": "ftp://x"}):
            self.assertFails(self.get(), "INVALID_PROXY")
        self.assertEqual(web.urls, [])

    def test_the_conversation_a_question_started_is_found_by_its_words_and_time(self):
        self.web(listing_reply=Reply(text=listing(
            row("fakeConversation03", "假问题\n一", CREATED + 300), row(prompt="假问题 一"), row("fakeConversation02", "假问题二"),
            row("fakeConversation04", "假问题一", CREATED - 3600))))
        listed = read.list_conversations(self.vault)
        self.assertEqual(len(listed), 4)
        self.assertNotIn(TOKEN, json.dumps(listed))
        ids = lambda found: [item["conversationId"] for item in found]
        sent = datetime.fromtimestamp(CREATED, timezone.utc).timestamp()
        self.assertEqual(ids(read.find(self.vault, "假问题 一", sent)), [MTID, "fakeConversation03"])
        self.assertEqual(ids(read.find(self.vault, "假问题 一", sent, after=60)), [MTID])
        self.assertEqual(read.find(self.vault, "假问题", sent), [])

    def sent(self):
        return datetime.fromtimestamp(CREATED, timezone.utc).timestamp() - 3

    def test_a_question_of_unknown_outcome_is_recovered_only_from_the_one_conversation(self):
        web = self.web()
        saved = read.recover(self.vault, "假问题一", self.sent())
        self.assertEqual((saved["conversationId"], saved["text"], len(saved["sources"])), (MTID, TEXT, 3))
        self.assertEqual(sorted(saved), ["conversationId", "sources", "text"])
        self.assertNotIn("%E5%81%87", "".join(web.urls), "nothing of the question is in any request")
        # Two that fit, none that fits, or one that is older than the question: nothing is settled.
        other = row("fakeConversation02", created=CREATED + 60)
        for rows in [(row(), other), (), (row("fakeConversation03", created=CREATED - 600),),
                     (row("fakeConversation04", created=CREATED + 600),), (row(prompt="假问题二"),)]:
            web = self.web(listing_reply=Reply(text=listing(*rows)))
            self.assertIsNone(read.recover(self.vault, "假问题一", self.sent()))
            self.assertEqual(len(web.urls), 1)
        # The id the page had settles which of two it was, and no other will do.
        self.web(listing_reply=Reply(text=listing(row(), other)))
        self.assertEqual(read.recover(self.vault, "假问题一", self.sent(), MTID)["conversationId"], MTID)
        self.web()
        self.assertIsNone(read.recover(self.vault, "假问题一", self.sent(), "anotherConversation"))

    def test_an_unfinished_answer_is_not_recovered_and_a_later_turn_is_not_ours(self):
        self.web(folwr=Reply(text=turn("假问题一", "<div>半截</div>", done=False)))
        self.assertIsNone(read.recover(self.vault, "假问题一", self.sent()))
        self.web(folwr=Reply(text=turn("假问题一", "<div>出错了。请稍后重试。</div>")))
        self.assertIsNone(read.recover(self.vault, "假问题一", self.sent()))
        later = turn("又一个问题", "<div>答二</div>", column="15", side="17")
        self.web(folwr=Reply(text=turn("假问题一", "<div>答一</div>") + later))
        self.assertEqual(read.recover(self.vault, "假问题一", self.sent())["text"], "答一")
        self.web(folwr=Reply(text=turn("假问题一", "<div>半截</div>", done=False) + later))
        self.assertIsNone(read.recover(self.vault, "假问题一", self.sent()))

    def test_find_reads_the_answer_of_a_question_sent_earlier(self):
        self.web()
        request = dict(accountId="fake", action="find", query="假问题一", sentAt=self.sent(), model="Neon")
        reply = aimode.process(request, lambda: self.fail("nothing is sent"))
        self.assertEqual((reply["result"]["text"], reply["result"]["model"], reply["result"]["conversationId"]),
                         (TEXT, "Neon", MTID))
        self.assertFails(aimode.process(dict(request, query="没问过")), "CONVERSATION_NOT_FOUND")
        for bad in [dict(sentAt="1"), dict(sentAt=True), dict(query=" "), dict(model="Argon")]:
            self.assertEqual(aimode.process({**request, **bad})["error"]["code"], "INVALID_REQUEST")

    def test_a_get_without_a_conversation_is_not_a_request(self):
        for more in [{}, {"conversationId": " "}, {"conversationId": 1}]:
            reply = aimode.process(dict(accountId="fake", action="get", **more))
            self.assertEqual(reply["error"]["code"], "INVALID_REQUEST")


if __name__ == "__main__":
    unittest.main()
