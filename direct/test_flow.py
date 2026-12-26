"""Offline checks of the Flow workers: the protocol, the request rules, and the page rules on
made-up page snapshots of both of Flow's layouts. Nothing here opens a browser or calls Google."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flow
import flow_read
from aistudio import BUTTON, EDIT, LINK, TEXT, Node
from vault import Failure

VIDEO = dict(accountId="a", action="video", prompt="一只纸船", model="omni-1.2-flash", aspectRatio="16:9",
             count=1, durationSeconds=3, resolution="360p", maxCredits=5)
PICTURE = dict(accountId="a", action="image", prompt="一只橘猫", model="nano-banana-3", aspectRatio="16:9",
               count=1, resolution="1K")
PROJECT = "https://flow.google.com/project/made-up-project"
EDITOR = PROJECT + "/edit/made-up-media"


def run(script, line):
    """The worker as Node starts it: the request on stdin, the reply on stdout."""
    done = subprocess.run([sys.executable, "-I", str(Path(script.__file__))], input=line.encode("utf-8"),
                          capture_output=True, timeout=60, env=dict(os.environ), check=True)
    return [json.loads(part) for part in done.stdout.decode("utf-8").splitlines()]


def root(url=PROJECT):
    return Node(30, "Google Flow", value=url)


def text(words):
    return Node(TEXT, words)


def tile(name="一只纸船", picture=False):
    """One piece as the project's library lists it, in either layout."""
    return [Node(flow.GROUP, name, cls="mat-context-menu-trigger media-card fluid-media-card clickable"),
            Node(flow.IMAGE, "显示用户图片的图块" if picture else "生成的视频缩略图",
                 cls="image clickable fluid-image" if picture else "thumbnail clickable fluid-media")]


def library(pieces=1, picture=False):
    return [root(), Node(flow.GROUP, "", cls="cdk-virtual-scroll-viewport tiles-container"),
            text("今天"), *[n for _ in range(pieces) for n in tile(picture=picture)],
            Node(EDIT, "描述您的目标", cls="ProseMirror"),
            Node(BUTTON, "开始生成", cls="generate-icon-button")]


def editor(url=EDITOR):
    return [root(url), Node(BUTTON, "返回按钮，用于前往上一页"), text("360P"),
            Node(BUTTON, "下载媒体内容"), text("总时长："), text("00:00:03")]


class Requests(unittest.TestCase):
    def test_worker_refuses_a_request_it_cannot_carry_out(self):
        for bad in ('{"action":"dance"}', '{"action":"video"}', "not json"):
            [reply] = run(flow, bad + "\n")
            self.assertIs(reply["ok"], False)
            self.assertEqual(reply["error"]["remoteState"], "notStarted")
        [reply] = run(flow_read, '{"action":"video"}\n')
        self.assertEqual(reply["error"]["code"], "INVALID_REQUEST")

    def test_check_takes_a_whole_request_only(self):
        with tempfile.TemporaryDirectory() as folder:
            flow.check({**VIDEO, "stagingDir": folder})
            flow.check({**PICTURE, "stagingDir": folder})
            for change in (dict(count=5), dict(count=0), dict(model="veo-9"), dict(aspectRatio="4:3"),
                           dict(resolution="1080p"), dict(durationSeconds=20), dict(durationSeconds=3.5),
                           dict(maxCredits=0), dict(maxCredits=None), dict(prompt="  ")):
                with self.assertRaises(Failure):
                    flow.check({**VIDEO, "stagingDir": folder, **change})
            # One picture at a time in this first round.
            with self.assertRaises(Failure):
                flow.check({**PICTURE, "stagingDir": folder, "count": 2})
            with self.assertRaises(Failure):
                flow.check({**VIDEO, "stagingDir": folder + "-gone"})

    def test_the_sentence_names_everything_that_was_asked_for(self):
        said = flow.sentence(VIDEO)
        for word in ("Omni 1.2 Flash", "1 段", "16:9", "每段 3 秒", "360p", "一只纸船"):
            self.assertIn(word, said)
        self.assertIn("1 张 16:9、1K 的图片", flow.sentence(PICTURE))
        # Whatever the agent repeats back has to contain these for the spend to be approved.
        self.assertEqual(flow.wants(VIDEO), ["Omni 1.2 Flash", "16:9", "3 秒", "360p"])


class Pages(unittest.TestCase):
    def test_the_credit_question_is_read_as_a_number(self):
        found = flow.COST.search("要消耗 3 个点数，开始生成这 1 个视频吗？")
        self.assertEqual(found.group(1), "3")
        self.assertEqual(flow.PIECES.search("要消耗 6 个点数，开始生成这 2 个视频吗？").group(1), "2")
        self.assertEqual(flow.COST.search("This will use 20 credits.").group(2), "20")

    def test_a_question_already_answered_is_not_taken_for_this_one(self):
        asking = [Node(flow.RADIO, "批准", cls="option-row"), Node(flow.RADIO, "拒绝", cls="option-row")]
        answered = [Node(flow.RADIO, "批准", cls="option-row selected read-only"),
                    Node(flow.RADIO, "拒绝", cls="option-row read-only")]
        self.assertTrue(flow.awaiting_choice(asking))
        self.assertFalse(flow.awaiting_choice(answered))
        self.assertFalse(flow.awaiting_choice([]))

    def test_a_finished_video_is_recognised_in_either_layout(self):
        older = [root(), Node(flow.GROUP, "", cls="scroll-viewport"),
                 Node(BUTTON, "在编辑器中打开视频", cls="video-container clickable"),
                 Node(flow.IMAGE, "一只纸船", cls="video-thumbnail")]
        newer = [root(), Node(flow.GROUP, "", cls="feed-scroller"), *tile()]
        self.assertEqual(len(flow.video_ready(older)), 1)
        self.assertEqual(len(flow.video_ready(newer)), 1)
        # The project's own library sits before the conversation and is not an output of the turn.
        beside = [root(), Node(flow.IMAGE, "生成的视频缩略图", cls="thumbnail fluid-media"),
                  Node(flow.IMAGE, "显示用户图片的图块", cls="image fluid-image"),
                  Node(flow.GROUP, "", cls="scroll-viewport")]
        self.assertEqual(flow.video_ready(beside), [])
        self.assertEqual(flow.image_outputs(beside), [])
        # A card that is there from the moment generating starts, before there is anything to show.
        making = [root(), Node(flow.GROUP, "", cls="feed-scroller"),
                  Node(flow.GROUP, "", cls="media-card fluid-media-card mat-context-menu-trigger-disabled")]
        self.assertEqual(flow.video_ready(making), [])

    def test_a_finished_picture_is_recognised_in_either_layout(self):
        older = [root(), Node(flow.GROUP, "", cls="scroll-viewport"),
                 Node(BUTTON, "在编辑器中打开图片", cls="image-container clickable"),
                 Node(flow.IMAGE, "一只橘猫", cls="image-thumbnail")]
        newer = [root(), Node(flow.GROUP, "", cls="feed-scroller"), *tile(picture=True)]
        self.assertEqual(len(flow.image_outputs(older)), 1)
        self.assertEqual(len(flow.image_outputs(newer)), 1)

    def test_the_receipt_says_what_the_turn_cost(self):
        self.assertEqual(flow.receipt_credits([Node(BUTTON, "摘要 · 1 个视频 · 3 cr", cls="turn-receipt-summary")]), 3)
        self.assertIsNone(flow.receipt_credits([Node(BUTTON, "摘要 · 1 个视频", cls="turn-receipt-summary")]))
        self.assertIsNone(flow.receipt_credits([]))

    def test_the_library_lists_the_pieces_of_the_project(self):
        self.assertEqual(len(flow.library_tiles(library(pieces=2))), 2)
        self.assertEqual(flow.library_tiles([root()]), [])
        # The conversation beside the library has cards of its own; they are not counted twice.
        page = library(pieces=1)
        page.insert(-2, Node(flow.GROUP, "", cls="scroll-viewport"))
        page.insert(-2, Node(flow.GROUP, "一只纸船", cls="mat-context-menu-trigger media-card"))
        self.assertEqual(len(flow.library_tiles(page)), 1)

    def test_the_editor_says_what_the_piece_is(self):
        page = editor()
        self.assertEqual(flow.media_id(page), "made-up-media")
        self.assertTrue(flow.in_editor(page))
        self.assertEqual(flow.editor_facts(page), dict(resolutionShown="360P", durationShown="00:00:03"))
        self.assertFalse(flow.in_editor(library()))
        self.assertIsNotNone(flow.back_button(page))
        self.assertIsNotNone(flow.library_button([Node(LINK, "所有媒体", cls="library-nav-item")]))

    def test_a_page_that_can_never_take_a_request(self):
        self.assertEqual(flow.blocked([root("https://accounts.google.com/signin")]).error["code"], "LOGIN_REQUIRED")
        self.assertEqual(flow.blocked([root("https://flow.google.com/sorry/index")]).error["code"],
                         "VERIFICATION_REQUIRED")
        self.assertIsNone(flow.blocked([root()]))

    def test_what_the_conversation_says_went_wrong(self):
        for line, code in (("点数不足，无法生成。", "FLOW_CREDITS_EXHAUSTED"),
                           ("今日图片额度已用完，请明天再试。", "FLOW_IMAGE_QUOTA_EXHAUSTED"),
                           ("我无法生成这个内容。", "FLOW_REFUSED"),
                           ("出了点问题，请稍后再试。", "FLOW_ERROR")):
            page = [root(), Node(flow.GROUP, "", cls="feed-scroller"), text(line)]
            self.assertEqual(flow.failure_notice(page)[0], code)
        # A line that was already there before this turn says nothing about this turn.
        page = [root(), Node(flow.GROUP, "", cls="feed-scroller"), text("出了点问题，请稍后再试。")]
        self.assertIsNone(flow.failure_notice(page, frozenset(["出了点问题，请稍后再试。"])))

    def test_only_the_two_windows_this_worker_may_close(self):
        notes = [Node(flow.GROUP, "", cls="change-log-modal-content"), Node(BUTTON, "开始使用")]
        self.assertIsNotNone(flow.changelog(notes))
        self.assertIsNone(flow.modal([Node(flow.WINDOW, "", cls="mat-mdc-dialog-container"), *notes]))
        other = [Node(flow.WINDOW, "请确认你的身份", cls="mat-mdc-dialog-container")]
        self.assertIsNotNone(flow.modal(other))


class FakeWindow:
    """A page that answers `nodes()` and remembers which option was pressed."""

    def __init__(self, lines, asking=True):
        self.lines = list(lines)
        self.asking = asking
        self.pressed = []

    def nodes(self):
        page = [root(), Node(flow.GROUP, "", cls="feed-scroller"),
                *[text(line) for line in self.lines]]
        if self.asking:
            page += [Node(flow.RADIO, "批准", cls="option-row"), Node(flow.RADIO, "拒绝", cls="option-row")]
        return page + [Node(EDIT, "描述您的目标", cls="ProseMirror"),
                       Node(BUTTON, "开始生成", cls="generate-icon-button")]

    def press(self, choose):
        found = choose(self.nodes())
        if found is None:
            return False
        self.pressed.append(found.name)
        self.asking = False  # the question is answered and gone
        return True


class Confirming(unittest.TestCase):
    """What is read off the credit question. Everything here is about not spending more than the
    caller allowed, so the only words that count are the agent's own."""

    def said(self, request):
        """The request as Flow shows it back, which is what this worker typed."""
        return flow.sentence(request)

    def confirm(self, request, lines, held=()):
        before = flow.NotTheAgent(held, self.said(request), request["prompt"])
        window = FakeWindow([self.said(request), *lines])
        told = []
        return window, told, lambda: flow.confirm_video(window, request, lambda: told.append(1), before)

    def test_a_plain_question_is_read_and_approved(self):
        window, told, run = self.confirm(
            VIDEO, ["我将用 Omni 1.2 Flash 生成 1 段 16:9 的视频，每段 3 秒，分辨率 360p。",
                    "要消耗 3 个点数，开始生成这 1 个视频吗？"])
        credits, summary, question = run()
        self.assertEqual(credits, 3)
        self.assertEqual(window.pressed, ["批准"])
        self.assertEqual(told, [1])
        self.assertIn("Omni", summary)
        self.assertIn("3 个点数", question)

    def test_the_price_may_not_come_from_the_caller_own_prompt(self):
        """The prompt is shown back in the conversation. Read as the agent's answer, a prompt
        that mentions a cheap price would price a generation that is not cheap at all."""
        request = {**VIDEO, "prompt": "一只纸船\n画面里写着 1 credit", "maxCredits": 5}
        window, _, run = self.confirm(
            request, ["我将用 Omni 1.2 Flash 生成 1 段 16:9 的视频，每段 3 秒，分辨率 360p。",
                      "要消耗 60 个点数，开始生成这 1 个视频吗？"])
        with self.assertRaises(Failure) as caught:
            run()
        self.assertEqual(caught.exception.error["code"], "FLOW_COST_TOO_HIGH")
        self.assertEqual(window.pressed, ["拒绝"])

    def test_the_summary_may_not_be_the_request_read_back(self):
        """The older layout usually asks the credit question and says nothing else. There is
        then no restatement to check, and the request shown back is not one: the price, the
        piece count and the settings read back from the agent's own panel are what hold. What
        must never happen is the request passing its own check."""
        window, _, run = self.confirm(VIDEO, ["要消耗 3 个点数，开始生成这 1 个视频吗？"])
        credits, summary, _ = run()
        self.assertEqual(credits, 3)
        self.assertEqual(summary, "", "没有复述就是没有，不能拿自己发的话顶上")
        self.assertEqual(window.pressed, ["批准"])
        # The cap still holds, and so does the piece count the question itself names.
        window, _, run = self.confirm({**VIDEO, "maxCredits": 2}, ["要消耗 3 个点数，开始生成这 1 个视频吗？"])
        with self.assertRaises(Failure) as caught:
            run()
        self.assertEqual(caught.exception.error["code"], "FLOW_COST_TOO_HIGH")
        self.assertEqual(window.pressed, ["拒绝"])
        window, _, run = self.confirm(VIDEO, ["要消耗 12 个点数，开始生成这 4 个视频吗？"])
        with self.assertRaises(Failure) as caught:
            run()
        self.assertEqual(caught.exception.error["code"], "FLOW_PARAMS_MISMATCH")
        self.assertEqual(window.pressed, ["拒绝"])

    def test_a_longer_number_does_not_pass_for_a_shorter_one(self):
        request = {**VIDEO, "durationSeconds": 3}
        window, _, run = self.confirm(
            request, ["我将用 Omni 1.2 Flash 生成 1 段 16:9 的视频，每段 13 秒，分辨率 360p。",
                      "要消耗 3 个点数，开始生成这 1 个视频吗？"])
        with self.assertRaises(Failure) as caught:
            run()
        self.assertEqual(caught.exception.error["code"], "FLOW_PARAMS_MISMATCH")
        self.assertIn("3 秒", caught.exception.error["message"])
        self.assertEqual(window.pressed, ["拒绝"])

    def test_more_pieces_than_asked_for_are_refused(self):
        request = {**VIDEO, "count": 1, "maxCredits": 30}
        window, _, run = self.confirm(
            request, ["我将用 Omni 1.2 Flash 生成 1 段 16:9 的视频，每段 3 秒，分辨率 360p。",
                      "要消耗 12 个点数，开始生成这 4 个视频吗？"])
        with self.assertRaises(Failure) as caught:
            run()
        self.assertEqual(caught.exception.error["code"], "FLOW_PARAMS_MISMATCH")
        self.assertEqual(window.pressed, ["拒绝"])
        # More than one piece and no count said at all is refused too: the price moves with it.
        window, _, run = self.confirm(
            {**request, "count": 2}, ["我将用 Omni 1.2 Flash 生成 2 段 16:9 的视频，每段 3 秒，分辨率 360p。",
                                      "要消耗 6 个点数，继续吗？"])
        with self.assertRaises(Failure):
            run()

    def test_two_different_prices_in_one_turn_are_not_guessed_at(self):
        window, _, run = self.confirm(
            VIDEO, ["我将用 Omni 1.2 Flash 生成 1 段 16:9 的视频，每段 3 秒，分辨率 360p。",
                    "原本要消耗 30 个点数。", "要消耗 3 个点数，开始生成这 1 个视频吗？"])
        with self.assertRaises(Failure) as caught:
            run()
        self.assertEqual(caught.exception.error["code"], "FLOW_COST_UNCLEAR")
        self.assertEqual(window.pressed, ["拒绝"])

    def test_the_price_is_the_last_word_before_the_choice(self):
        window, _, run = self.confirm(
            VIDEO, ["这类视频一般要消耗 3 个点数。", "我将用 Omni 1.2 Flash 生成 1 段 16:9 的视频，每段 3 秒，分辨率 360p。",
                    "要消耗 3 个点数，开始生成这 1 个视频吗？"])
        credits, _, question = run()
        self.assertEqual(credits, 3)
        self.assertIn("开始生成", question)
        self.assertEqual(window.pressed, ["批准"])

    def test_the_caller_prompt_is_not_read_as_a_refusal(self):
        """`failure_notice` runs over the same conversation. A prompt about a policy, read as
        the agent's words, would end the turn as finished while the video is still being made —
        after the credits have gone."""
        request = {**VIDEO, "prompt": "一个政策标语，上面写着无法生成"}
        before = flow.NotTheAgent([], self.said(request), request["prompt"])
        page = [root(), Node(flow.GROUP, "", cls="feed-scroller"), text(self.said(request))]
        self.assertIsNone(flow.failure_notice(page, before))
        # The agent saying it for itself still counts.
        page.append(text("我无法生成这个内容。"))
        self.assertEqual(flow.failure_notice(page, before)[0], "FLOW_REFUSED")

    def test_a_picture_that_is_asked_about_credits_is_turned_down(self):
        window = FakeWindow(["要消耗 20 个点数，开始生成这 1 个视频吗？"])
        before = flow.NotTheAgent([], flow.sentence(PICTURE), PICTURE["prompt"])
        with self.assertRaises(Failure) as caught:
            flow.await_media(window, PICTURE, before, flow.image_outputs, 0.0, spent=False)
        self.assertEqual(caught.exception.error["code"], "FLOW_UNEXPECTED_COST")
        self.assertEqual(window.pressed, ["拒绝"])


class Reading(unittest.TestCase):
    def envelope(self, method, payload):
        return ")]}'\n\n123\n" + json.dumps([["wrb.fr", method, json.dumps(payload)]]) + "\n4\n[[\"e\"]]\n"

    def test_the_balance_is_read_out_of_the_envelope(self):
        body = self.envelope(flow_read.CREDITS, [0, None, None, 3, None, 10047, [1800194468]])
        parsed = flow_read.payload_of(body, flow_read.CREDITS)
        client = type("C", (), dict(call=lambda self, method, args: parsed))()
        self.assertEqual(flow_read.balance(client),
                         dict(credits=10047, tier="ultra", tierCode=3, refreshAt=1800194468))

    def test_a_reply_that_is_not_what_was_asked_for(self):
        for body in ("not a batchexecute reply", ")]}'\n[[\"wrb.fr\",\"other\",\"[]\"]]"):
            with self.assertRaises(Failure):
                flow_read.payload_of(body, flow_read.CREDITS)

    def test_which_models_this_account_may_use(self):
        client = type("C", (), dict(call=lambda self, method, args: [["macaron_cookie"], ["upsample_4k"]]))()
        said = flow_read.capabilities(client)
        self.assertTrue(said["omni"])
        self.assertTrue(said["upsample4k"])
        self.assertFalse(said["veoLite"])


if __name__ == "__main__":
    unittest.main()
