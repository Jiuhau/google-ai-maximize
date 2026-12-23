"""Offline checks of the music page rules, on a scripted window."""

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import aistudio as studio
import aistudio_music as music
from aistudio import BUTTON, EDIT, TEXT, Node
from test_aistudio import WorkerCase, button, root

MP3 = b"ID3 song"


class MusicWindow:
    """Plays the music page: Lyria 4 has its prompt box in place, older models open it with their title."""

    def __init__(self, downloads, steps=("Stop", "Stop", "done"), old=False, view="Text", files=(("Quiet.mp3", MP3),), model=None):
        self.downloads, self.steps, self.old, self.view, self.files = downloads, list(steps), old, view, files
        self.model = model or ("lyria-3.5" if old else "lyria-4")
        self.open, self.text, self.sent, self.saves, self.pressed = not old, "", 0, 0, []

    def nodes(self):
        card = button(f"Lyria {self.model} words", "model-selector-card")
        if not self.open:
            return [root(), button("Describe the music", "empty-state__title-button"), card]
        step = "idle"
        if self.sent:
            step = self.steps.pop(0) if len(self.steps) > 1 else self.steps[0]
        shown = [root()]
        if self.old:
            shown += [Node(music.RADIO, name, cls="toggle-button" + (" ms-button-active" if name == self.view else ""))
                      for name in ("Text", "Composer")]
        if step in ("Stop", "Stop composing", "done"):
            shown += [Node(TEXT, self.text)]
        if step == "done":
            shown += [Node(EDIT, "Song title", cls="song-title"), button("下载", "download-button")]
        if isinstance(step, tuple):  # a dialog hides the page
            return [root(), Node(TEXT, step[0], cls="mat-mdc-dialog-title")]
        if self.view == "Text":
            shown.append(Node(EDIT, "Prompt input", cls="cdk-textarea-autosize"))
        shown += [button("No API key selected", "paid-api-key-button"),
                  button(step if step.startswith("Stop") else "Generate Ctrl", "ctrl-enter-submits", bool(self.text)), card]
        if step not in ("idle", "Stop", "Stop composing", "done", "quiet"):
            shown.append(Node(TEXT, step))
        return shown

    def press(self, choose):
        node = choose(self.nodes())
        if not node:
            return False
        self.pressed.append(node.name)
        if node.name == "Describe the music":
            self.open = True
        elif node.type == music.RADIO:
            self.view = node.name
        elif node.name.startswith("Generate"):
            self.sent += 1
        elif node.name == "下载":
            self.saves += 1
            for name, data in self.files:
                (self.downloads / name).write_bytes(data)
        return True

    def fill(self, text, box=None):
        self.text = text

    def filled(self, box=None):
        return "Quiet Keys" if box is music.song_title else self.text


class MusicTests(WorkerCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.environ["GAM_HOME"])
        self.stage = self.home / "stage"
        self.stage.mkdir()
        self.enterContext(patch.object(studio.browser, "browser_profile", return_value=(Path("chrome.exe"), self.home / "data")))
        self.downloads = self.home / "downloads"

    def compose(self, window, **fields):
        return self.ask(window, **dict(dict(action="music", model=window.model, prompt="钢琴\r\n独奏", stagingDir=str(self.stage)), **fields))

    def test_one_description_becomes_one_file(self):
        for window in (MusicWindow(self.downloads), MusicWindow(self.downloads, steps=["Stop composing"] * 60 + ["done"], old=True, view="Composer")):
            self.announced = 0
            reply = self.compose(window)
            self.assertTrue(reply["ok"], reply)
            self.assertEqual((window.text, window.view, window.sent, window.saves, self.announced), ("钢琴\n独奏", "Text", 1, 1, 1))
            file = reply["result"]["file"]
            self.assertEqual((self.stage / file["name"]).read_bytes(), MP3)
            self.assertEqual((file["name"], reply["result"]["title"]), ("song.mp3", "Quiet Keys"))
            self.assertEqual(list(self.downloads.iterdir()), [])
        # Counted to the moment the song was there, although the button had another name meanwhile.
        self.assertGreater(reply["result"]["generationSeconds"], 25)

    def test_sections_need_a_page_that_has_them(self):
        window = MusicWindow(self.downloads)
        error = self.compose(window, sections=True)["error"]
        self.assertEqual((error["code"], error["remoteState"], window.sent, window.text), ("UNSUPPORTED_SETTING", "notStarted", 0, ""))
        self.assertTrue(self.compose(MusicWindow(self.downloads, old=True), sections=True)["ok"])

    def test_the_welcome_page_is_left_by_opening_again(self):
        self.welcomes = 1
        self.assertTrue(self.compose(MusicWindow(self.downloads))["ok"])
        self.assertEqual(self.opened, 2)

    def test_errors_after_run_are_final(self):
        for steps, code, state in [
                (["Stop", ("Quota limit reached, change access method to continue",)], "STUDIO_QUOTA_EXHAUSTED", "completed"),
                (["Stop", ("Something new",)], "STUDIO_UNCONFIRMED", "unknown"),
                (["Stop", "Generation failed with code 13"], "STUDIO_ERROR", "completed"),
                (["Stop", "Generation failed: The caller does not have permission"], "PERMISSION_DENIED", "completed"),
                # The page takes the message back without a word.
                (["Stop", "quiet"], "STUDIO_EMPTY", "completed"), (["quiet"], "STUDIO_UNCONFIRMED", "unknown"),
                (["Stop"], "REPLY_TIMEOUT", "unknown"), (["Stop composing"], "REPLY_TIMEOUT", "unknown")]:
            window = MusicWindow(self.downloads, steps=steps)
            error = self.compose(window)["error"]
            self.assertEqual((error["code"], error["remoteState"], window.sent), (code, state, 1), steps)

    def test_a_limit_after_the_song_began_is_not_sent_to_another_account(self):
        dialog, words = ("Quota limit reached, change access method to continue",), "You've reached your daily limit"
        for steps, partial in [(["Stop", dialog], None), (["Stop composing", words], None), (["done", dialog], True), (["done", words], True),
                               (["Stop"] * 60 + [dialog], True), (["Stop composing"] * 60 + [words], True), ([("Something new daily limit",)], None)]:
            window = MusicWindow(self.downloads, steps=steps)
            error = self.compose(window)["error"]
            self.assertEqual((error["code"], error["remoteState"], error.get("partial"), window.sent), ("STUDIO_QUOTA_EXHAUSTED", "completed", partial, 1), steps[-2:])

    def test_words_of_the_prompt_are_not_errors(self):
        self.assertTrue(self.compose(MusicWindow(self.downloads), prompt="A song called daily limit")["ok"])
        nodes = [root(), Node(TEXT, "A song called\ndaily limit")]
        self.assertIsNone(music.complaint(nodes, frozenset(), "A song called daily limit"))

    def test_a_failed_download_is_asked_for_again_but_never_generated_again(self):
        for files in ((), (("a.mp3.crdownload", MP3),), (("a.mp3", b""),)):
            window = MusicWindow(self.downloads, files=files)
            error = self.compose(window)["error"]
            self.assertEqual((error["code"], error["remoteState"], window.sent, window.saves), ("DOWNLOAD_FAILED", "completed", 1, 2))
            self.assertEqual(list(self.downloads.iterdir()), [])

    def test_bad_requests_open_no_browser(self):
        for fields in (dict(prompt=" "), dict(sections="x"), dict(stagingDir="missing")):
            self.assertEqual(self.compose(MusicWindow(self.downloads), **fields)["error"]["code"], "INVALID_REQUEST")
        self.assertEqual(self.opened, 0)


if __name__ == "__main__":
    unittest.main()
