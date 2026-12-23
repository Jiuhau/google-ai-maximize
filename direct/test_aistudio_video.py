"""Offline checks of the video page rules, on a scripted window."""

import os
import sys
import unittest
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import aistudio as studio
import aistudio_video as video
from aistudio import COMBO, EDIT, MENU_ITEM, OPTION, TEXT, Node
from test_aistudio import LAID_OUT, WELCOME, WorkerCase, button, page, reply, root, turn

MODEL = "gemini-omni-1.2-flash"
MP4 = b"made up video"
ASKED = turn("user", LAID_OUT, Node(TEXT, "daily limit 是什么"))
DRIVE = [root(), Node(TEXT, "Temporary Chat is not supported", cls="mat-mdc-dialog-title x"),
         button("取消", "ms-button-borderless"), button("Enable Google Drive", "ms-button-primary")]
CONSENT = [root(), Node(TEXT, "Start creating with media", cls="mat-mdc-dialog-title"), button("Agree", "ms-button-primary")]


LIMIT = [root(), Node(TEXT, "Quota limit reached, change access method to continue", cls="mat-mdc-dialog-title")]


class VideoWindow:
    """Plays the video page: its slider moves the number beside it, but not the other way round."""

    def __init__(self, downloads, steps=("Stop", "Stop", "done"), drive=True, stuck=False, consent=False,
                 resolutions=("360p", "720p", "1080p", "4k"), key="No API key selected", data=MP4, late=False):
        self.downloads, self.steps, self.drive, self.stuck, self.consent = downloads, list(steps), drive, stuck, consent
        self.options = {"Aspect ratio": ("Auto", "16:9", "9:16"), "Video Resolution": resolutions,
                        "Video Task": ("Unspecified", "Edit Video")}
        # As an earlier visit may have left them.
        self.shown = {"Aspect ratio": "9:16", "Video Resolution": "360p", "Video Task": "Edit Video"}
        self.key, self.data, self.late = key, data, late
        self.seconds = {video.SLIDER: 10, video.NUMBER: 10}
        self.open, self.menu, self.refused, self.text, self.files = None, False, False, "", []
        self.sent, self.saves, self.pressed = 0, 0, []

    def nodes(self):
        if self.refused:
            return DRIVE
        if self.consent and self.files:
            return CONSENT
        shown, run = [], "Run Ctrl"
        if self.sent:
            step = self.steps.pop(0) if len(self.steps) > 1 else self.steps[0]
            if step == "limit":
                return LIMIT
            run = "Stop" if step == "Stop" else run
            shown = [[Node(TEXT, "Daily limit reached", cls="mode-title")], ASKED]
            if step == "done":
                shown.append(reply(Node(TEXT, "0:00 / 0:10"), button("Download video", "download-button")))
            elif step == "ignored":
                shown = []
            elif step == "Stop":
                shown.append(turn("model", Node(TEXT, "No new activity for 6m 13s.")))
            else:
                shown.append(reply(*([LAID_OUT] if step.startswith("I can") else []), Node(TEXT, step)))
        nodes = page(*shown, model=MODEL, run=run, enabled=bool(self.text), key=self.key)
        at = next(i for i, n in enumerate(nodes) if n.type == EDIT) + 1
        chips = [n for _ in self.files for n in (Node(TEXT, "258 tokens"), button("Remove media", "action-button"))]
        nodes[at:at] = [*chips, button("Insert", "mat-mdc-menu-trigger ms-button-filter-chip")]
        for name, label in self.shown.items():
            nodes += [Node(COMBO, name), Node(26, ""), Node(TEXT, label)]
        nodes += [Node(kind, "Video duration in seconds") for kind in self.seconds]
        nodes += [Node(OPTION, name, cls="mat-mdc-option") for name in self.options.get(self.open, ())]
        return nodes + ([Node(MENU_ITEM, "Upload files", cls="upload-file-menu-item")] if self.menu else [])

    def press(self, choose):
        node = choose(self.nodes())
        if not node:
            return False
        self.pressed.append(node.name)
        if node.type == COMBO:
            self.open = node.name
        elif node.type == OPTION:
            self.shown[self.open], self.open = node.name, None
        elif node.name == "Insert":
            self.menu, self.refused = self.drive, not self.drive
        elif node.name.startswith("Run"):
            self.refused = not self.drive
            self.sent += self.drive
        elif node.name == "Download video":
            self.saves += 1
            if self.data and not (self.late and self.saves == 1):
                (self.downloads / f"Generated Video {self.saves}.mp4").write_bytes(self.data)
        return True

    def pick_file(self, choose, path):
        assert choose(self.nodes()).name == "Upload files"
        self.menu = False
        self.files.append(path)
        return True

    def fill(self, text, box=studio.prompt_box):
        self.text = text

    def filled(self, box=studio.prompt_box):
        return self.text

    def element(self, choose):
        return choose(self.nodes())

    def _pattern(self, element, number, name):
        def put(value):
            if not self.stuck:
                self.seconds.update({element.type: value, video.NUMBER: value})
        return SimpleNamespace(CurrentValue=float(self.seconds[element.type]), SetValue=put)


class VideoTests(WorkerCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.environ["GAM_HOME"])
        self.stage, self.downloads = self.home / "stage", self.home / "downloads"
        self.stage.mkdir()
        self.enterContext(patch.object(studio.browser, "browser_profile", return_value=(Path("chrome.exe"), self.home / "data")))

    def make(self, window, **fields):
        @contextmanager
        def opened(exe, profile, url, downloads=None):
            self.opened += 1
            yield window if self.opened > self.welcomes else SimpleNamespace(nodes=lambda: WELCOME)

        def announce():
            self.assertEqual(window.sent, 0)
            self.announced += 1
        request = dict(action="video", accountId="personal", model=MODEL, prompt="quota 说明", durationSeconds=4,
                       aspectRatio="16:9", resolution="720p", stagingDir=str(self.stage))
        with patch.object(studio, "opened", opened):
            return studio.process(request | fields, announce, video.handle)

    def fails(self, window, code, state, sent, **fields):
        error = self.make(window, **fields)["error"]
        self.assertEqual((error["code"], error["remoteState"], window.sent), (code, state, sent), error)
        return error["message"]

    def test_one_prompt_gives_one_file_with_the_settings_asked_for(self):
        self.welcomes = 1
        window = VideoWindow(self.downloads)
        image = self.file("a.png")
        answer = self.make(window, files=[image])
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(window.shown, {"Aspect ratio": "16:9", "Video Resolution": "720p", "Video Task": "Unspecified"})
        self.assertEqual((set(window.seconds.values()), window.files, window.text), ({4}, [image], "quota 说明"))
        self.assertEqual((window.sent, window.saves, self.announced, self.opened), (1, 1, 1, 2))
        file = answer["result"]["file"]
        self.assertEqual((self.stage / file["name"]).read_bytes(), MP4)
        self.assertEqual(list(self.downloads.iterdir()), [])

    def test_saving_to_drive_is_never_turned_on_here(self):
        for fields in ({}, dict(files=[self.file("a.png")])):
            window = VideoWindow(self.downloads, drive=False)
            self.assertIn("Google Drive", self.fails(window, "CONSENT_REQUIRED", "notStarted", 0, **fields))
            self.assertNotIn("Enable Google Drive", window.pressed)

    def test_nothing_is_sent_when_the_page_is_not_as_asked(self):
        for options, code in [(dict(resolutions=("360p",)), "UNSUPPORTED_SETTING"), (dict(stuck=True), "PAGE_CHANGED"),
                              (dict(key="My key"), "PAID_KEY"), (dict(consent=True), "CONSENT_REQUIRED")]:
            with self.subTest(code):
                window = VideoWindow(self.downloads, **options)
                self.fails(window, code, "notStarted", 0, files=[self.file("a.png")])
                self.assertNotIn("Agree", window.pressed)
        self.assertEqual(self.announced, 0)

    def test_errors_after_run_are_final(self):
        for step, code, state, words in [
                ("You've reached your daily limit", "STUDIO_QUOTA_EXHAUSTED", "completed", "daily limit"),
                ("limit", "STUDIO_QUOTA_EXHAUSTED", "completed", "Quota limit reached"),
                ("I can't make this video", "STUDIO_EMPTY", "completed", "I can't make"),
                ("ignored", "STUDIO_UNCONFIRMED", "unknown", ""), ("Stop", "REPLY_TIMEOUT", "unknown", "已经开始生成。No new activity")]:
            with self.subTest(step):
                self.assertIn(words, self.fails(VideoWindow(self.downloads, steps=[step]), code, state, 1))

    def test_a_limit_after_the_video_began_is_not_sent_to_another_account(self):
        used_up = "You've reached your daily limit"
        # "Stop" comes with the page's remark that nothing has come from the model for a while.
        for steps, partial in [([used_up], None), (["limit"], None), (["Stop", used_up], True), (["Stop", "limit"], True)]:
            error = self.make(VideoWindow(self.downloads, steps=steps))["error"]
            self.assertEqual((error["code"], error.get("partial")), ("STUDIO_QUOTA_EXHAUSTED", partial), steps)

    def test_a_video_that_shows_up_a_little_late_is_still_taken(self):
        steps = ["Stop"] * 60 + ["An internal error has occurred"] * 6 + ["done"]
        self.assertTrue(self.make(VideoWindow(self.downloads, steps=steps))["ok"])

    def test_the_download_is_asked_for_again_only_if_none_began(self):
        window = VideoWindow(self.downloads, late=True)
        self.assertTrue(self.make(window)["ok"])
        self.assertEqual((window.sent, window.saves), (1, 2))
        self.fails(VideoWindow(self.downloads, data=None), "DOWNLOAD_FAILED", "completed", 1)

    def test_an_unexpected_fault_says_whether_it_was_sent(self):
        with patch.object(video, "save_video", side_effect=RuntimeError):
            self.fails(VideoWindow(self.downloads), "WORKER_ERROR", "unknown", 1)
        with patch.object(video, "prepare", side_effect=RuntimeError):
            self.fails(VideoWindow(self.downloads), "WORKER_ERROR", "notStarted", 0)

    def test_bad_requests_open_no_browser(self):
        for change in (dict(durationSeconds=2), dict(durationSeconds=16), dict(durationSeconds=4.0), dict(aspectRatio="1:1"),
                       dict(resolution="8k"), dict(files=["a.png"]), dict(prompt=" "), dict(action="speech"), dict(stagingDir="x")):
            self.fails(VideoWindow(self.downloads), "INVALID_REQUEST", "notStarted", 0, **change)
        self.fails(VideoWindow(self.downloads), "UPLOAD_FAILED", "notStarted", 0, files=[str(self.home / "gone.png")])
        self.assertEqual(self.opened, 0)


if __name__ == "__main__":
    unittest.main()
