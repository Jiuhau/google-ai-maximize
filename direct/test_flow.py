"""Offline checks of the Flow workers: the protocol, the request rules, and the page rules on
made-up page snapshots of both of Flow's layouts. Nothing here opens a browser or calls Google."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import flow
import flow_read
from aistudio import BUTTON, EDIT, LINK, OPTION, TEXT, Node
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


UPSCALE = dict(accountId="a", action="upscale", projectId="00000000-0000-4000-8000-000000000001",
               mediaId="00000000-0000-4000-8000-000000000002", resolution="1080p", maxCredits=60)

CHANGE = dict(accountId="a", projectId="00000000-0000-4000-8000-000000000001",
              mediaId="00000000-0000-4000-8000-000000000002", model="omni-1.2-flash",
              count=1, prompt="把杯子换成深蓝色的", maxCredits=30)
CHANGE_EDIT = dict(CHANGE, action="edit")
CHANGE_EXTEND = dict(CHANGE, action="extend", durationSeconds=4)


def item(name):
    return Node(flow.MENU_ITEM, name, cls="mat-mdc-menu-item flow-internal-menu-item")


class Once(list):
    """A frame the page only holds for a moment: the next look already sees the one after it."""


class Panel:
    """A made-up Flow window for the upload steps, written as the pages it goes through.

    A page stays up until something is pressed on it, however often it is looked at — which is how
    a real page behaves, and keeps these tests from depending on how many times a step happens to
    look. An `Once` page is the exception, for what the page shows only in passing. Every press is
    written down by name, and a press of something that is not there says so, as the real one does.
    """

    def __init__(self, pages):
        self.pages, self.at, self.pressed = pages, 0, []

    def nodes(self):
        page = self.pages[self.at]
        if isinstance(page, Once) and self.at < len(self.pages) - 1:
            self.at += 1
        return page

    def press(self, choose):
        found = choose(self.nodes())
        if found is None:
            return False
        self.pressed.append(found.name)
        self.at = min(self.at + 1, len(self.pages) - 1)
        return True

    def pick_file(self, choose, path):
        return self.press(choose)


def panel(chips=()):
    """The material panel, open, with whatever is already standing in the prompt box."""
    return [root(), Node(BUTTON, "在提示框中添加素材", cls="add-menu-trigger"),
            Node(BUTTON, "上传媒体", cls="sidebar-upload-btn"), *chips]


def uploading(name="ref-1.png"):
    """The bytes are still going up: the row is listed already, under a name that holds the file
    name all the same, and the detail panel's button is dead."""
    return [root(), Node(BUTTON, "上传媒体", cls="sidebar-upload-btn"),
            Node(OPTION, f"正在上传 {name} 图片", cls="asset-item"),
            Node(BUTTON, "添加到提示", cls="detail-add-to-prompt", enabled=False)]


def listed(name="ref-1.png", chips=()):
    """The upload is over and the row is pressable."""
    return [root(), Node(BUTTON, "上传媒体", cls="sidebar-upload-btn"),
            Node(OPTION, f"{name} 图片", cls="asset-item"), *chips]


def detail(shown="ref-1.png", live=True):
    """Pressed, and all that happened is the detail panel opened on some picture."""
    return [*listed(), Node(flow.IMAGE, f"“{shown}”的预览", cls="detail-preview-image"),
            Node(BUTTON, "添加到提示", cls="detail-add-to-prompt", enabled=live)]


def box(many=1):
    """The pictures stand in the prompt box and the material panel is closed again."""
    return [root(), *[Node(BUTTON, "素材", cls="chip-container") for _ in range(many)],
            Node(BUTTON, "在提示框中添加素材", cls="add-menu-trigger"),
            Node(EDIT, "描述您的目标", cls="ProseMirror"),
            Node(BUTTON, "开始生成", cls="generate-icon-button")]


# The window Flow shows before an account's first upload.
CONSENT = [root(), Node(flow.WINDOW, "此图片的使用权", cls="mat-mdc-dialog-container"),
           Node(BUTTON, "取消"), Node(BUTTON, "我同意")]
# The two presses every round opens with: the panel, then the file dialog.
OPENING = [panel(), panel()]


def hurried():
    """The real waits are minutes long; offline there is nothing to wait for."""
    return unittest.mock.patch.multiple(flow, SETTING_SECONDS=1, UPLOAD_SECONDS=1, ATTACH_SECONDS=1)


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

    def test_an_enlargement_names_one_piece_of_this_account(self):
        with tempfile.TemporaryDirectory() as folder:
            flow.check({**UPSCALE, "stagingDir": folder})
            flow.check({**UPSCALE, "stagingDir": folder, "resolution": None})
            for change in (dict(projectId="not-a-uuid"), dict(mediaId=""), dict(mediaId=None),
                           dict(resolution="8K"), dict(resolution="360p"), dict(maxCredits=-1),
                           dict(maxCredits="60"), dict(projectId="../../etc")):
                with self.assertRaises(Failure):
                    flow.check({**UPSCALE, "stagingDir": folder, **change})

    def test_changing_a_piece_names_one_piece_and_a_length_flow_offers(self):
        with tempfile.TemporaryDirectory() as folder:
            flow.check({**CHANGE_EDIT, "stagingDir": folder})
            flow.check({**CHANGE_EDIT, "stagingDir": folder, "durationSeconds": 15})
            flow.check({**CHANGE_EXTEND, "stagingDir": folder})
            for change in (dict(projectId="not-a-uuid"), dict(mediaId=""), dict(prompt="  "),
                           dict(model="veo-9"), dict(count=2), dict(maxCredits=0),
                           # Veo is priced by the clip, not by the second, and has never been
                           # seen to change a piece: a change naming it is not carried out.
                           dict(model="veo-3.1-lite"),
                           # Neither of these reaches the page when a piece is changed.
                           dict(resolution="360p"), dict(aspectRatio="16:9"),
                           dict(durationSeconds=2), dict(durationSeconds=16), dict(durationSeconds=3.5)):
                with self.assertRaises(Failure):
                    flow.check({**CHANGE_EDIT, "stagingDir": folder, **change})
            # An edit may leave the length to the piece; an extension never may, and only the
            # lengths Flow's own 「延续镜头」 offers are accepted.
            flow.check({**CHANGE_EDIT, "stagingDir": folder, "durationSeconds": None})
            for seconds in (None, 2, 11, 3.5, "4"):
                with self.assertRaises(Failure):
                    flow.check({**CHANGE_EXTEND, "stagingDir": folder, "durationSeconds": seconds})

    def test_changing_a_piece_is_told_in_one_sentence(self):
        said = flow.sentence(CHANGE_EXTEND)
        for word in ("Omni 1.2 Flash", "提示框里附带的那段视频", "在结尾延长 4 秒", "把杯子换成深蓝色的"):
            self.assertIn(word, said)
        # The picture size is Flow's own to pick here, so it is neither asked for nor checked.
        self.assertNotIn("分辨率", said)
        self.assertEqual(flow.wants(CHANGE_EXTEND), ["Omni 1.2 Flash", "4 秒"])
        self.assertEqual(flow.wants({**CHANGE_EDIT, "durationSeconds": None}), ["Omni 1.2 Flash"])
        self.assertIn("改出来的新片 6 秒", flow.sentence({**CHANGE_EDIT, "durationSeconds": 6}))

    def test_reference_pictures_are_staged_names_and_nothing_else(self):
        with tempfile.TemporaryDirectory() as folder:
            (Path(folder) / "ref-1.png").write_bytes(b"x")
            flow.check({**VIDEO, "stagingDir": folder, "referenceFiles": ["ref-1.png"]})
            for files in ([], ["ref-1.png"] * 4, ["gone.png"], ["ref-1.png", "gone.png"],
                          [r"C:\Users\someone\ref-1.png"], ["../ref-1.png"], ["ref-1.exe"], "ref-1.png"):
                with self.assertRaises(Failure):
                    flow.check({**VIDEO, "stagingDir": folder, "referenceFiles": files})
            image = {**PICTURE, "stagingDir": folder, "referenceFiles": ["ref-1.png"]}
            flow.check(image)
            self.assertIn("1 张图片为参考", flow.sentence(image))
            flow.check({**image, **VIDEO, "frameMode": "first"})
            for request in ({**image, "frameMode": "first"}, {**image, **VIDEO, "frameMode": "firstLast"},
                            {**image, **VIDEO, "frameMode": "last"}):
                with self.assertRaises(Failure):
                    flow.check(request)
            chip = Node(flow.GROUP, "", cls="chip-container")
            flow.check_material([*library(), chip], image)
            for page in (library(), [*library(), chip, chip], [*editor(), chip]):
                with self.assertRaises(Failure):
                    flow.check_material(page, image)

    def test_the_sentence_names_everything_that_was_asked_for(self):
        said = flow.sentence(VIDEO)
        for word in ("Omni 1.2 Flash", "1 段", "16:9", "每段 3 秒", "360p", "一只纸船"):
            self.assertIn(word, said)
        self.assertIn("1 张 16:9、1K 的图片", flow.sentence(PICTURE))
        # Whatever the agent repeats back has to contain these for the spend to be approved.
        self.assertEqual(flow.wants(VIDEO), ["Omni 1.2 Flash", "16:9", "3 秒", "360p"])
        # Reference pictures are named so the agent knows to use them, and nothing else changes.
        self.assertNotIn("参考", said)
        with_refs = flow.sentence({**VIDEO, "referenceFiles": ["ref-1.png", "ref-2.jpg"]})
        self.assertIn("以提示框里附带的 2 张图片为参考", with_refs)
        self.assertEqual(with_refs.replace("，以提示框里附带的 2 张图片为参考", ""), said)


class Pages(unittest.TestCase):
    def test_activity_response_does_not_ask_for_another_login(self):
        client = unittest.mock.Mock()
        client.http.request.return_value = unittest.mock.Mock(
            status_code=403, headers={}, text="PUBLIC_ERROR_UNUSUAL_ACTIVITY")
        with self.assertRaises(Failure) as caught:
            flow_read.Client._send(client, "GET", "https://example.invalid/")
        self.assertEqual(caught.exception.error["code"], "VERIFICATION_REQUIRED")
        client.http.request.assert_called_once()

    def test_activity_notices_are_not_content_failures_or_prompt_echoes(self):
        for words in ("PUBLIC_ERROR_UNUSUAL_ACTIVITY", "Unusual activity", "检测到异常活动", "不寻常的活动"):
            page = [root(), text(words), Node(flow.GROUP, "", cls="feed-scroller"), text("生成失败")]
            self.assertEqual(flow.failure_notice(page)[0], "VERIFICATION_REQUIRED")
            self.assertIsNone(flow.failure_notice([root(), text(words)], {words}))
        self.assertEqual(flow.failure_notice([root(), text("违反内容政策")])[0], "FLOW_REFUSED")


    def test_the_credit_question_is_read_as_a_number(self):
        self.assertEqual(flow.total(["要消耗 3 个点数，开始生成这 1 个视频吗？"]), 3)
        self.assertEqual(flow.PIECES.search("要消耗 6 个点数，开始生成这 2 个视频吗？").group(1), "2")
        self.assertEqual(flow.total(["This will use 20 credits."]), 20)
        self.assertEqual(flow.total(["Upscale this video for 50 credits?"], upscale=True), 50)
        self.assertIsNone(flow.total(["Estimate: 50 credits", "Continue?"], upscale=True))

    def test_the_download_menu_says_what_each_enlargement_costs(self):
        # What the page really showed on 2026-12-26: a 720p piece of an Ultra account.
        menu = editor() + [item("270p GIF 动画"), item("720p 原始尺寸"),
                           item("1080p 已高清重塑"), item("4K 已高清重塑 · 消耗 50 个点数")]
        self.assertEqual(flow.upscale_offers(menu), [("1080p", 0, "1080p 已高清重塑"),
                                                     ("4K", 50, "4K 已高清重塑 · 消耗 50 个点数")])
        # The piece's own size is not an enlargement, and neither is the animation.
        self.assertEqual(flow.upscale_offers(editor() + [item("360p 原始尺寸"), item("270p GIF 动画")]), [])

    def test_a_price_that_cannot_be_read_is_not_taken_for_free(self):
        """A changed wording must never let a step that costs something be pressed."""
        for label in ("4K 已高清重塑 · 50 个点数", "4K 已高清重塑 · 消耗 1,000 个点数",
                      "4K 已高清重塑 · costs some credits"):
            self.assertEqual(flow.upscale_offers(editor() + [item(label)]), [("4K", None, label)], label)
        # Saying nothing at all about cost is how the free ones really look, and stays free.
        self.assertEqual(flow.upscale_offers(editor() + [item("1080p 已高清重塑")]),
                         [("1080p", 0, "1080p 已高清重塑")])

    def test_which_enlargement_is_taken(self):
        offers = [("1080p", 0, "a"), ("4K", 50, "b"), ("720p", 0, "c")]
        # Asked for by name; unknown to this piece means nothing is taken.
        self.assertEqual(flow.pick_upscale(offers, "4K")[1], 50)
        self.assertIsNone(flow.pick_upscale(offers, "2K"))
        # Unasked: the cheapest, and the smallest of the ones that cost the same.
        self.assertEqual(flow.pick_upscale(offers, None)[0], "720p")
        self.assertEqual(flow.pick_upscale([("4K", 50, "b"), ("1080p", 1, "a")], None)[0], "1080p")
        # Unasked: one whose price cannot be read is never chosen on its own.
        self.assertEqual(flow.pick_upscale([("1080p", None, "a"), ("4K", 50, "b")], None)[0], "4K")
        self.assertIsNone(flow.pick_upscale([("1080p", None, "a")], None))

    def test_the_way_to_the_agent_is_the_editors_own_chip(self):
        """Not the editor's prompt box, and not 「延续镜头」: both of those spend without asking."""
        page = editor() + [Node(BUTTON, "Edit in chat", cls="edit-in-chat-chip"),
                           Node(EDIT, "Make a direct edit with Omni 1.2 Flash (up to 15s)", cls="ProseMirror")]
        self.assertIsNotNone(flow.edit_in_chat_button(page))
        self.assertIsNone(flow.edit_in_chat_button(editor()))

    def test_a_changed_piece_is_known_by_its_history_having_grown(self):
        """Flow keeps the piece and adds a version, so this is how the change is found again."""
        before = editor() + [Node(flow.GROUP, "", cls="history-step")]
        after = before + [Node(flow.GROUP, "", cls="history-step")]
        self.assertEqual(flow.history_steps(before), 1)
        self.assertEqual(flow.history_steps(after), 2)
        self.assertEqual(flow.history_steps(editor()), 0)

    def test_nothing_is_typed_while_the_editor_is_still_there(self):
        """The editor's own box spends the moment it is written in, and it is a ProseMirror too.

        So the page handed over by 「Edit in chat」 has to have left the editor behind entirely
        before a word goes anywhere: no piece open, no chip left to press, one box only.
        """
        box = Node(EDIT, "描述您的目标", cls="ProseMirror")
        chat = [root(), Node(flow.GROUP, "", cls="feed-scroller"), box,
                Node(BUTTON, "开始生成", cls="generate-icon-button")]
        flow.left_the_editor(chat)  # the ordinary case raises nothing
        self.assertEqual(len(flow.prompt_boxes(chat)), 1)
        # A conversation opened beside the editor: no piece address, no chip, but the editor's
        # own box is still on the page and comes first.
        beside = [root(), Node(flow.GROUP, "", cls="feed-scroller"),
                  Node(EDIT, "描述如何编辑此视频", cls="ProseMirror"), box,
                  Node(BUTTON, "开始生成", cls="generate-icon-button")]
        for page in (editor() + [box],  # the piece is still open, with its download button
                     editor(PROJECT) + [box, Node(BUTTON, "Edit in chat", cls="edit-in-chat-chip")],
                     beside):
            with self.assertRaises(Failure) as caught:
                flow.left_the_editor(page)
            self.assertEqual(caught.exception.error["code"], "PAGE_CHANGED")
            self.assertEqual(caught.exception.error["remoteState"], "notStarted")
        self.assertEqual(len(flow.prompt_boxes(beside)), 2)

    def test_the_page_says_while_it_is_enlarging(self):
        said = "正在对视频进行高清重塑。这可能需要几分钟。为获得最佳效果，不要同时启动多个高清重塑作业。"
        self.assertIsNotNone(flow.upscaling([text(said)]))
        self.assertIsNone(flow.upscaling([text("视频生成中，你可以稍后询问我进度。")]))

    def test_the_material_panel_and_its_chips_are_told_apart(self):
        panel = [root(), Node(BUTTON, "上传媒体", cls="sidebar-upload-btn"),
                 Node(OPTION, "ref-1.png 图片", cls="asset-item"),
                 Node(OPTION, "一只纸船 视频", cls="asset-item")]
        self.assertIsNotNone(flow.upload_button(panel))
        self.assertEqual(len(flow.asset_items(panel)), 2)
        self.assertEqual(flow.chips(panel), [])
        attached = panel + [Node(BUTTON, "素材", cls="chip-container")]
        self.assertEqual(len(flow.chips(attached)), 1)
        self.assertIsNotNone(flow.add_material_button([Node(BUTTON, "在提示框中添加素材", cls="add-menu-trigger")]))

    def test_a_picture_still_going_up_does_not_count_as_listed(self):
        # The frame that used to be taken for the upload being over: the row is already there and
        # its name holds the file name, but pressing it then does nothing at all.
        going_up = [root(), Node(OPTION, "正在上传 ref-1.png 图片", cls="asset-item"),
                    Node(OPTION, "一只纸船 视频", cls="asset-item")]
        self.assertIsNone(flow.uploaded_asset("ref-1")(going_up))
        self.assertEqual(len(flow.asset_items(going_up)), 2)
        done = [root(), Node(OPTION, "ref-1.png 图片", cls="asset-item")]
        self.assertIsNotNone(flow.uploaded_asset("ref-1")(done))
        # The English layout says it the other way round, and another upload is not this one.
        self.assertIsNone(flow.uploaded_asset("ref-1")([Node(OPTION, "Uploading ref-1.png", cls="asset-item")]))
        self.assertIsNone(flow.uploaded_asset("ref-2")(done))

    def test_which_picture_the_detail_panel_is_showing(self):
        # The panel remembers whatever was picked last, so a preview being there says nothing.
        other = [root(), Node(flow.IMAGE, "“ref-0.png”的预览", cls="detail-preview-image")]
        self.assertIsNone(flow.previewing("ref-1")(other))
        mine = [root(), Node(flow.IMAGE, "“ref-1.png”的预览", cls="detail-preview-image")]
        self.assertIsNotNone(flow.previewing("ref-1")(mine))

    def test_the_detail_panels_own_way_into_the_prompt(self):
        live = [root(), Node(BUTTON, "添加到提示", cls="detail-add-to-prompt")]
        self.assertIsNotNone(flow.add_to_prompt_button(live))
        self.assertTrue(flow.add_to_prompt_button(live).enabled)
        # It is dead until the upload has finished, which is what makes it safe to wait on.
        grey = [root(), Node(BUTTON, "添加到提示", cls="detail-add-to-prompt", enabled=False)]
        self.assertFalse(flow.add_to_prompt_button(grey).enabled)
        self.assertIsNotNone(flow.add_to_prompt_button([Node(BUTTON, "Add to prompt")]))
        self.assertIsNone(flow.add_to_prompt_button([Node(BUTTON, "在提示框中添加素材", cls="add-menu-trigger")]))

    def test_a_reference_picture_goes_in_only_once_the_upload_is_over(self):
        with hurried():
            window = Panel(OPENING + [Once(uploading()), listed(), box()])
            flow.attach_references(window, Path("."), ["ref-1.png"])
        # 按的是上传完成后的那一行，名字里没有「正在上传」；上传中的那一帧一下都没按。
        self.assertEqual(window.pressed, ["在提示框中添加素材", "上传媒体", "ref-1.png 图片"])

    def test_a_picture_that_never_finishes_uploading_is_a_failure(self):
        with hurried():
            window = Panel(OPENING + [uploading()])
            with self.assertRaises(Failure) as raised:
                flow.attach_references(window, Path("."), ["ref-1.png"])
        self.assertEqual(raised.exception.error["code"], "FLOW_UPLOAD_FAILED")
        self.assertIn("没有把它列出来", raised.exception.error["message"])

    def test_the_detail_button_is_used_when_the_row_alone_did_nothing(self):
        # The row was pressed and nothing came of it but the detail panel opening on this picture.
        with hurried():
            window = Panel(OPENING + [listed(), detail(), box()])
            flow.attach_references(window, Path("."), ["ref-1.png"])
        self.assertEqual(window.pressed[-2:], ["ref-1.png 图片", "添加到提示"])

    def test_the_row_is_given_its_own_time_before_anything_else_is_pressed(self):
        # The row did work. Pressing the second entrance as well would put the same picture in
        # the prompt twice, and Flow would then be paid for generating from both.
        with hurried():
            window = Panel(OPENING + [listed(), box()])
            flow.attach_references(window, Path("."), ["ref-1.png"])
        self.assertNotIn("添加到提示", window.pressed)

    def test_the_second_entrance_is_not_used_on_somebody_elses_picture(self):
        # The panel remembers the material picked last: a live button beside a preview of some
        # other picture must never be pressed, or that other picture goes into the prompt.
        with hurried():
            window = Panel(OPENING + [listed(), detail(shown="ref-0.png")])
            with self.assertRaises(Failure) as raised:
                flow.attach_references(window, Path("."), ["ref-1.png"])
        self.assertEqual(raised.exception.error["code"], "FLOW_UPLOAD_FAILED")
        self.assertNotIn("添加到提示", window.pressed)

    def test_the_second_entrance_is_not_used_while_it_is_still_grey(self):
        with hurried():
            window = Panel(OPENING + [listed(), detail(live=False)])
            with self.assertRaises(Failure) as raised:
                flow.attach_references(window, Path("."), ["ref-1.png"])
        self.assertEqual(raised.exception.error["code"], "FLOW_UPLOAD_FAILED")
        self.assertNotIn("添加到提示", window.pressed)

    def test_several_reference_pictures_go_in_one_after_another(self):
        with hurried():
            window = Panel(OPENING + [listed("ref-1.png"), box(1),
                                      panel(box(1)[1:2]), listed("ref-2.png", box(1)[1:2]), box(2)])
            flow.attach_references(window, Path("."), ["ref-1.png", "ref-2.png"])
        # Each round counts from the chips already standing there, so the second picture is not
        # taken for attached by the first one's chip.
        self.assertEqual([p for p in window.pressed if "ref-" in p],
                         ["ref-1.png 图片", "ref-2.png 图片"])

    def test_the_consent_window_still_stops_the_upload(self):
        with hurried():
            window = Panel(OPENING + [CONSENT])
            with self.assertRaises(Failure) as raised:
                flow.attach_references(window, Path("."), ["ref-1.png"])
        self.assertEqual(raised.exception.error["code"], "CONSENT_REQUIRED")
        self.assertEqual(window.pressed[-1], "取消")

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


class Shelf:
    """A project's library of many pieces, each tile opening into the editor of its own piece.

    Enough of a page to walk: the library lists one tile per piece, pressing a tile opens that
    piece, and the editor's back arrow comes back here. `deaf` is how many presses the library
    swallows while it is still being laid out, which is what really happens and does nothing.
    """

    def __init__(self, ids, steps=1, deaf=0):
        self.ids = list(ids)
        self.steps = steps
        self.deaf = deaf
        self.open = None
        self.opened = []

    def nodes(self):
        if self.open is not None:
            return (editor(PROJECT + "/edit/" + self.open)
                    + [Node(flow.GROUP, "", cls="history-step") for _ in range(self.steps)])
        shelf = [root(), Node(flow.GROUP, "", cls="cdk-virtual-scroll-viewport tiles-container"), text("今天")]
        for index in range(len(self.ids)):
            shelf += tile(name=f"片 {index}")
        return shelf + [Node(EDIT, "描述您的目标", cls="ProseMirror"),
                        Node(BUTTON, "开始生成", cls="generate-icon-button")]

    def press(self, choose):
        found = choose(self.nodes())
        if found is None:
            return False
        if self.open is not None:
            self.open = None  # the editor's back arrow
            return True
        if self.deaf:
            self.deaf -= 1
            return True  # the press lands; the page does not move
        self.open = self.ids[int(found.name.split()[1])]
        self.opened.append(self.open)
        return True


class Collecting(unittest.TestCase):
    """Finding the changed piece again. The credits are already gone by the time any of this
    runs, so giving up early would mean losing something that was paid for."""

    def test_the_piece_is_looked_for_through_the_whole_library(self):
        shelf = Shelf([f"{index:08d}-0000-4000-8000-000000000000" for index in range(20)])
        wanted = shelf.ids[17]
        page = flow.open_piece_by_id(shelf, wanted)
        self.assertEqual(flow.media_id(page), wanted)
        self.assertEqual(len(shelf.opened), 18)
        # A piece the project does not hold is reported as not found, not as some other piece.
        other = Shelf([f"{index:08d}-0000-4000-8000-000000000000" for index in range(20)])
        self.assertIsNone(flow.open_piece_by_id(other, "ffffffff-0000-4000-8000-000000000000"))
        self.assertEqual(len(other.opened), 20)

    def test_a_press_the_library_swallowed_is_made_again(self):
        shelf = Shelf(["aaaaaaaa-0000-4000-8000-000000000000"], deaf=1)
        with unittest.mock.patch.object(flow, "EDITOR_SECONDS", .2):
            page = flow.open_piece_by_id(shelf, shelf.ids[0])
        self.assertEqual(flow.media_id(page), shelf.ids[0])

    def test_a_history_that_never_grows_is_not_called_a_failure_to_download(self):
        """The change may well have landed; what is unknown is which version is on the page.

        So nothing is downloaded, and the caller is given both numbers to read the piece back by.
        """
        shelf = Shelf(["aaaaaaaa-0000-4000-8000-000000000000"], steps=1)
        source = dict(mediaId=shelf.ids[0], steps=1, durationShown="00:00:03")
        with unittest.mock.patch.object(flow, "EDITOR_SECONDS", .2), self.assertRaises(Failure) as caught:
            flow.collect_change(shelf, CHANGE_EDIT, source, None, None)
        self.assertEqual(caught.exception.error["code"], "FLOW_UNCONFIRMED")
        self.assertEqual(caught.exception.error["remoteState"], "unknown")
        self.assertIn(source["mediaId"], str(caught.exception))
        self.assertIn(CHANGE_EDIT["projectId"], str(caught.exception))

    def test_a_history_one_step_longer_is_what_gets_saved(self):
        shelf = Shelf(["aaaaaaaa-0000-4000-8000-000000000000"], steps=2)
        source = dict(mediaId=shelf.ids[0], steps=1, durationShown="00:00:03")
        with unittest.mock.patch.object(flow, "download", lambda *rest: dict(name="flow-edit-1.mp4")):
            saved = flow.collect_change(shelf, CHANGE_EDIT, source, None, None)
        self.assertEqual(saved["versions"], 2)
        self.assertEqual(saved["sourceMediaId"], source["mediaId"])
        self.assertEqual(saved["sourceDurationShown"], "00:00:03")
        self.assertEqual(saved["pieces"][0]["mediaId"], source["mediaId"])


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

    def test_only_the_current_total_can_be_approved(self):
        quote = "要消耗 3 个点数，开始生成这 1 个视频吗？"
        for lines in (["Estimated 3 credits", "Proceed?"], ["This will use 3 credits.", "Approve this change?"],
                      ["预计" + quote], [quote, "已取消"], ["Cancelled", quote],
                      ["3 credits each, 6 credits total"], ["This will use 3 credits per second."],
                      ["This will use 1,003 credits."], ["This will use 3.5 credits."],
                      ["This will use 3 credits or 5 credits."], ["预计花费 6 点", quote],
                      ["Estimated 3 credits"], ["要消耗 3 个点数，取消吗？"], [quote, quote]):
            with self.subTest(lines=lines):
                window, told, run = self.confirm(VIDEO, lines)
                with self.assertRaises(Failure):
                    run()
                self.assertFalse(told)
                self.assertNotIn("批准", window.pressed)

    def test_choice_must_not_change_between_read_and_press(self):
        window, told, run = self.confirm(VIDEO, ["要消耗 3 个点数，开始生成这 1 个视频吗？"])
        press = window.press

        def changed(choose):
            window.lines[-1] = "要消耗 80 个点数，开始生成这 1 个视频吗？"
            return press(choose)

        window.press = changed
        with self.assertRaises(Failure):
            run()
        self.assertFalse(told)
        self.assertNotIn("批准", window.pressed)

    def test_cancelled_or_unrelated_choice_is_not_approval(self):
        window, told, run = self.confirm(VIDEO, ["This will use 3 credits."])
        original = window.nodes

        def cancelled():
            nodes = original()
            nodes[-3] = Node(flow.RADIO, "Cancel", cls="option-row")
            return nodes

        window.nodes = cancelled
        with self.assertRaises(Failure):
            run()
        self.assertFalse(told)
        self.assertEqual(window.pressed, [])

    def test_exact_totals_in_both_layouts_and_english(self):
        for lines in (["This will use 3 credits."], ["Generate 1 video for 3 credits?"],
                      ["Omni 1.2 Flash 16:9 3 seconds 360p", "This will use 3 credits. Generate 1 video?"],
                      ["要消耗 3 个点数，开始生成这 1 个视频吗？"]):
            window, told, run = self.confirm(VIDEO, lines)
            snapshot = window.nodes

            def page():
                nodes = snapshot()
                if window.asking:
                    nodes.insert(-3, Node(flow.RADIO, flow.ALWAYS[0], cls="option-row"))
                return nodes

            window.nodes = page
            self.assertEqual(run()[0], 3)
            self.assertEqual(told, [1])
            self.assertEqual(window.pressed, ["批准"])

    def test_no_fallback_or_reversal_of_material_roles(self):
        question = "要消耗 3 个点数，开始生成这 1 个视频吗？"
        base = "Omni 1.2 Flash 16:9 3 秒 360p "
        reference = {**VIDEO, "referenceFiles": ["first.png"]}
        first = {**reference, "frameMode": "first"}
        veo = {**reference, "model": "veo-3.1-lite", "durationSeconds": None, "resolution": None}
        for request, lines in ((first, [base + "第1张图作为首帧，实际采用默认开场"]),
                               (first, [base + "第1张图作为首帧", "改为随机画面"]),
                               (first, ["采用默认开场", base + "第1张图作为首帧"]),
                               (first, [base + "Use image 1 as the first frame, but use the default opening instead"]),
                               (first, [base + "Use image 1 as the first frame", "Ignore that."]),
                               (reference, [base]), (reference, [base + "使用参考图", "不用了"]),
                               (reference, [base + "Use 2 reference images"]),
                               (veo, ["Veo 3.1 - Lite 16:9 参考图无法使用，改为纯文字 8 秒"]),
                               (veo, ["Veo 3.1 - Lite 16:9 8s using the reference image", "Text only instead."])):
            with self.subTest(lines=lines):
                window, told, run = self.confirm(request, [*lines, question])
                with self.assertRaises(Failure):
                    run()
                self.assertFalse(told)
                self.assertNotIn("批准", window.pressed)
        pair = {**first, "referenceFiles": ["first.png", "last.png"], "frameMode": "firstLast"}
        for request, lines in ((first, [base + "第一张图片用作起始帧"]), (reference, [base + "使用附带的图片作为参考"]),
                               (pair, [base, "Use image 1 as the first frame and image 2 as the last frame."]),
                               (pair, [base, "First frame: image 1, last frame: image 2."]),
                               (pair, [base, "第1张和第2张分别作为首帧和尾帧"]),
                               (pair, [base, "Use images 1 and 2 as the first and last frames, respectively. No sound."]),
                               (first, [base + "第 1 张参考图作为首帧，保持主体不变"]),
                               (first, [base + "Use the first reference image as the start frame."]),
                               (veo, ["Veo 3.1 - Lite 16:9 8 seconds using the reference image"])):
            _, _, run = self.confirm(request, [*lines, question])
            self.assertEqual(run()[0], 3)

    def test_veo_ingredients_need_eight_seconds(self):
        request = {**VIDEO, "model": "veo-3.1-lite", "referenceFiles": ["input.png"]}
        del request["durationSeconds"], request["resolution"]
        self.assertIn("8 秒", flow.sentence(request))
        question = "要消耗 3 个点数，开始生成这 1 个视频吗？"
        for duration in ("4 秒", "18 秒", ""):
            _, told, run = self.confirm(request, ["Veo 3.1 - Lite 16:9 参考图 " + duration, question])
            with self.assertRaises(Failure):
                run()
            self.assertFalse(told)
        _, _, run = self.confirm(request, ["Veo 3.1 - Lite 16:9 参考图 8 秒", question])
        self.assertEqual(run()[0], 3)

    def test_frames_need_positive_ordered_confirmation(self):
        request = {**VIDEO, "frameMode": "firstLast", "referenceFiles": ["first.png", "last.png"]}
        base = "Omni 1.2 Flash 16:9 3 秒 360p "
        roles = "第1张图作为首帧，第2张图作为尾帧"
        question = "要消耗 3 个点数，开始生成这 1 个视频吗？"
        self.assertIn("第2张图作为尾帧", flow.sentence(request))
        self.assertTrue(flow.confirms_frames("第一张图片用作首帧", "first"))
        for line in ("", base, base + "第二张图作为首帧，第一张图作为尾帧", base + "不能" + roles,
                     base + roles + "，只作参考", base + "第1张图作为首帧"):
            window, told, run = self.confirm(request, [line, question])
            with self.assertRaises(Failure):
                run()
            self.assertFalse(told)
            self.assertNotIn("批准", window.pressed)
        _, _, run = self.confirm(request, [base + roles, question])
        self.assertEqual(run()[0], 3)
        _, told, run = self.confirm({**request, "maxCredits": 2}, [base + roles, question])
        with self.assertRaises(Failure):
            run()
        self.assertFalse(told)

    def test_frame_prompt_requests_the_system_dialog_only_for_frames(self):
        instruction = ("请先用一行纯文本复述模型、比例、时长、分辨率和帧位置，"
                       "然后直接发起视频生成工具的正式花点确认，费用以系统确认框为准")
        for mode in ("first", "firstLast"):
            self.assertIn(instruction, flow.sentence({**VIDEO, "frameMode": mode}))
        for request in (VIDEO, PICTURE, {**VIDEO, "referenceFiles": ["a.png"]}):
            self.assertNotIn("正式花点确认", flow.sentence(request))

    def test_attachment_frame_summary_still_needs_exact_roles_and_a_formal_quote(self):
        pair = {**VIDEO, "frameMode": "firstLast", "referenceFiles": ["a.png", "b.png"]}
        base = "我将使用 Omni 1.2 Flash 模型，以 16:9 比例、3 秒时长、360p 分辨率生成 1 段视频，并将"
        roles = "第 1 张附件图片作为首帧、第 2 张附件图片作为尾帧。"
        quote = "要消耗 3 个点数，开始生成这 1 个视频吗？"
        for phrase in (roles, roles.replace("附件图片", "附件图")):
            window, told, run = self.confirm(pair, [base + phrase, quote])
            self.assertEqual(run()[0], 3)
            self.assertEqual(told, [1])
            self.assertEqual(window.pressed, ["批准"])
        self.assertTrue(flow.confirms_frames("第一张附件图作为首帧", "first"))
        for lines in ([base + "不将" + roles, quote],
                      [base + "第2张附件图片作为首帧、第1张附件图片作为尾帧。", quote],
                      [base + roles, "还会加入第3张附件图", quote],
                      [base + roles, "共使用三张附件图片", quote],
                      [base + roles, "改为随机开场", quote],
                      [base + roles, "总价：3 积分（3 credits）", "请确认是否按以上配置开始生成。"],
                      [base + roles], [base + roles, quote.replace("3", "6")]):
            with self.subTest(lines=lines):
                window, told, run = self.confirm(pair, lines)
                with self.assertRaises(Failure):
                    run()
                self.assertFalse(told)
                self.assertNotIn("批准", window.pressed)
        window, told, run = self.confirm(pair, [base + roles, quote])
        window.asking = False
        with unittest.mock.patch.object(flow, "CONFIRM_SECONDS", .1), self.assertRaises(Failure) as error:
            run()
        self.assertEqual(error.exception.error["code"], "FLOW_NO_CONFIRMATION")
        self.assertFalse(told)
        self.assertNotIn("批准", window.pressed)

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

    def test_a_change_that_draws_no_question_is_not_called_unspent(self):
        """Asking the agent, a press that draws no question has spent nothing. Changing a piece
        already made, the words went into a box found on the page, and a page that then says
        nothing is the very page where that box might have been the editor's own — which spends
        at once. The same silence is therefore read differently in the two places."""
        said = self.said(CHANGE_EDIT)
        before = flow.NotTheAgent([], said, CHANGE_EDIT["prompt"])
        with unittest.mock.patch.object(flow, "CONFIRM_SECONDS", .2):
            window = FakeWindow([said, "好的，我这就开始。"], asking=False)
            with self.assertRaises(Failure) as unsure:
                flow.confirm_video(window, CHANGE_EDIT, lambda: None, before, unread="unknown")
            window = FakeWindow([said, "好的，我这就开始。"], asking=False)
            with self.assertRaises(Failure) as plain:
                flow.confirm_video(window, VIDEO, lambda: None, before)
        self.assertEqual(unsure.exception.error["code"], "FLOW_NO_CONFIRMATION")
        self.assertEqual(unsure.exception.error["remoteState"], "unknown")
        self.assertEqual(plain.exception.error["remoteState"], "notStarted")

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
    def test_no_browser_read_with_no_session_never_opens_chrome(self):
        from unittest.mock import patch
        with patch.object(flow_read.session, "enrolled", return_value="fixture"), patch.object(
                flow_read.session, "load", return_value=None), patch.object(
                flow_read.session, "refresh") as refresh, self.assertRaises(Failure):
            flow_read.read({"accountId": "example", "noBrowser": True})
        refresh.assert_not_called()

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
