"""Offline checks of the AI Studio image page, on a scripted window."""

import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import aistudio as studio
import aistudio_image as image
from aistudio import COMBO, EDIT, MENU_ITEM, OPTION, TEXT, Node
from test_aistudio import DIALOG, LAID_OUT, WorkerCase, button, page, reply, root, turn

PAINTER = "gemini-nano-banana-3"
PNG = b"\x89PNG\r\n\x1a\nmade up"
JPG = b"\xff\xd8\xffmade up"
ASKED = turn("user", LAID_OUT, Node(TEXT, "一只猫，配额 quota"), Node(6, "own.png", cls="loaded-image"))
THOUGHT = turn("model", button("Thought", "steps-header"))


def picture(name="Generated Image.jpg", ready=True):
    return [button("Upscale", "upscale-button"), button("下载", "download-button"),
            *([Node(6, name, cls="loaded-image")] if ready else [])]


class ImageWindow:
    """Plays the image page. `steps` is what it shows after Run, one look after another."""

    def __init__(self, downloads, steps=(), files=(JPG,), ratios=("Auto", "1:1", "16:9"), sizes=("1K", "2K"),
                 backgrounds=("Auto", "Opaque", "Transparent"), model=PAINTER):
        self.downloads, self.steps, self.made, self.model = downloads, list(steps), list(files), model
        self.lists = {"Aspect ratio": ratios, "Resolution": sizes}
        self.now = {"Aspect ratio": "16:9", "Resolution": "2K"}  # as left by an earlier visit
        self.backgrounds, self.background, self.search = backgrounds, "Transparent", True
        self.open = self.menu = None
        self.text, self.sent, self.saves, self.files, self.pressed = "", 0, [], [], []

    def nodes(self):
        if self.sent:
            step = self.steps.pop(0) if len(self.steps) > 1 else self.steps[0]
            return step if step is DIALOG else page(*step, model=self.model)
        shown = page(model=self.model, enabled=bool(self.text))
        at = next(i for i, n in enumerate(shown) if n.type == EDIT) + 1
        chips = [part for name in self.files for part in (Node(TEXT, name), button("Remove media", "action-button"))]
        shown[at:at] = [*chips, button("Insert files", "mat-mdc-menu-trigger ms-button-filter-chip")]
        for name, options in self.lists.items():
            if options:
                shown += [Node(TEXT, name), Node(COMBO, name), Node(26, "", cls="trigger"), Node(TEXT, self.now[name])]
        if self.backgrounds:
            shown += [Node(TEXT, "Background"), Node(26, "Background", cls="toggle-group"),
                      *(Node(image.RADIO, name, cls="toggle-button" + (" ms-button-active" if name == self.background else ""))
                        for name in self.backgrounds), Node(TEXT, "Thinking level")]
        shown.append(button("Grounding with Google Search", "mdc-switch" + (" mdc-switch--selected" if self.search else "")))
        if self.open:
            shown += [Node(OPTION, name, cls="mat-mdc-option") for name in self.lists[self.open]]
        if self.menu:
            shown.append(Node(MENU_ITEM, "Upload files", cls="upload-file-menu-item"))
        return shown

    def press(self, choose):
        nodes = self.nodes()
        node = choose(nodes)
        if not node:
            return False
        self.pressed.append(node.name)
        if node.type == COMBO:
            self.open = node.name
        elif node.type == OPTION:
            self.now[self.open], self.open = node.name, None
        elif node.type == image.RADIO:
            self.background = node.name
        elif node.name.startswith("Grounding"):
            self.search = not self.search
        elif node.name == "Insert files":
            self.menu = True
        elif node.name.startswith("Run"):
            self.sent += 1
        elif node.name == "下载":
            index = [n is node for n in nodes if n.name == "下载"].index(True)
            self.saves.append(index)
            if self.made[index]:
                (self.downloads / f"Generated Image {len(self.saves)}.jpg").write_bytes(self.made[index])
        return True

    def pick_file(self, choose, path):
        assert choose(self.nodes()).name == "Upload files"
        self.files.append(path)
        self.menu = None
        return True

    def fill(self, text):
        self.text = text

    def filled(self):
        return self.text


class ImageTests(WorkerCase):
    def setUp(self):
        super().setUp()
        self.home = Path(os.environ["GAM_HOME"])
        self.stage = self.home / "stage"
        self.stage.mkdir()
        self.enterContext(patch.object(studio.browser, "browser_profile", return_value=(Path("chrome.exe"), self.home / "data")))
        self.downloads = self.home / "downloads"

    def draw(self, window, **fields):
        return self.ask(window, **{"action": "image", "model": PAINTER, "stagingDir": str(self.stage), **fields})

    def test_settings_are_made_every_time_and_one_picture_is_saved(self):
        window = ImageWindow(self.downloads, [(ASKED, THOUGHT), (ASKED, THOUGHT, reply(*picture()))])
        answer = self.draw(window)
        self.assertTrue(answer["ok"], answer)
        # Nothing asked for: what an earlier visit left is undone, the page's resolution stays.
        self.assertEqual((window.now, window.background, window.search),
                         ({"Aspect ratio": "Auto", "Resolution": "2K"}, "Auto", False))
        self.assertEqual((window.sent, window.saves, self.announced), (1, [0], 1))
        result = answer["result"]
        self.assertEqual([f["name"] for f in result["files"]], ["image-1.jpg"])
        self.assertEqual((self.stage / "image-1.jpg").read_bytes(), JPG)
        self.assertEqual(result.keys(), {"model", "generationSeconds", "files"})
        self.assertEqual(list(self.downloads.iterdir()), [])

    def test_pictures_go_along_and_several_come_back_with_the_words(self):
        own = self.file("own.png")
        both = reply(LAID_OUT, Node(TEXT, "改好了，配额 quota"), *picture(), *picture("2.png"))
        window = ImageWindow(self.downloads, [(ASKED, both)], files=[JPG, PNG])
        answer = self.draw(window, files=[own], aspectRatio="1:1", resolution="1K", background="transparent", webSearch=True)
        self.assertTrue(answer["ok"], answer)
        self.assertEqual(window.files, [own])
        self.assertEqual((window.now, window.background, window.search),
                         ({"Aspect ratio": "1:1", "Resolution": "1K"}, "Transparent", True))
        self.assertEqual([f["name"] for f in answer["result"]["files"]], ["image-1.jpg", "image-2.png"])
        self.assertEqual(answer["result"]["text"], "改好了，配额 quota")

    def test_what_the_model_does_not_offer_sends_nothing(self):
        for fields, window, words in [
                (dict(aspectRatio="4:1"), {}, "1:1、16:9"), (dict(resolution="8K"), {}, "1K、2K"),
                (dict(resolution="1K"), dict(sizes=()), "分辨率"), (dict(background="opaque"), dict(backgrounds=()), "背景")]:
            window = ImageWindow(self.downloads, **window)
            error = self.draw(window, **fields)["error"]
            self.assertEqual((error["code"], error["remoteState"], window.sent, self.announced), ("UNSUPPORTED_SETTING", "notStarted", 0, 0))
            self.assertIn(words, error["message"])

    def test_a_limit_after_the_picture_began_is_not_sent_to_another_account(self):
        used_up = Node(TEXT, "You've reached your daily limit")
        shown = reply(Node(6, "Generated Image.jpg", cls="loaded-image"))
        for step, partial in [((ASKED, reply(used_up)), None), ((ASKED, shown, reply(used_up)), True), ((ASKED, reply(LAID_OUT, Node(TEXT, "好的")), [used_up]), True)]:
            window = ImageWindow(self.downloads, [step])
            error = self.draw(window)["error"]
            self.assertEqual((error["code"], error.get("partial"), window.sent), ("STUDIO_QUOTA_EXHAUSTED", partial, 1))

    def test_no_picture_is_final_and_says_what_the_model_said(self):
        refused = reply(LAID_OUT, Node(TEXT, "我不能画这个"))
        for step, code, state in [((ASKED, refused), "STUDIO_EMPTY", "completed"),
                                  ((ASKED, reply(Node(TEXT, "You've reached your daily limit"))), "STUDIO_QUOTA_EXHAUSTED", "completed"),
                                  ((ASKED, reply(Node(TEXT, "Failed to generate content: permission denied"))), "PERMISSION_DENIED", "completed"),
                                  ((), "STUDIO_UNCONFIRMED", "unknown")]:
            window = ImageWindow(self.downloads, [step])
            error = self.draw(window)["error"]
            self.assertEqual((error["code"], error["remoteState"], window.sent, window.saves), (code, state, 1, []))
        window = ImageWindow(self.downloads, [(ASKED, refused)])
        self.assertIn("我不能画这个", self.draw(window)["error"]["message"])

    def test_a_failed_download_is_asked_for_again_but_never_generated_again(self):
        window = ImageWindow(self.downloads, [(ASKED, reply(*picture()))], files=[b"<html>"])
        error = self.draw(window)["error"]
        self.assertEqual((error["code"], error["remoteState"], window.sent, window.saves), ("DOWNLOAD_FAILED", "completed", 1, [0, 0]))
        self.assertEqual(list(self.downloads.iterdir()), [])
        # What did arrive is kept.
        window = ImageWindow(self.downloads, [(ASKED, reply(*picture(), *picture()))], files=[JPG, None])
        result = self.draw(window)["result"]
        self.assertEqual((len(result["files"]), result["missingImages"]), (1, 1))

    def test_the_drive_offer_is_declined_and_bad_requests_open_nothing(self):
        window = ImageWindow(self.downloads, [DIALOG, DIALOG, (ASKED, reply(*picture()))])
        self.assertTrue(self.draw(window)["ok"])
        self.assertIn("Decline", window.pressed)
        opened = self.opened
        for fields in (dict(prompt=" "), dict(background="red"), dict(files="a.png"), dict(stagingDir="Z:/none"), dict(aspectRatio=1)):
            self.assertEqual(self.draw(window, **fields)["error"]["code"], "INVALID_REQUEST")
        self.assertEqual(self.draw(window, files=["C:/gone/a.png" if os.name == "nt" else "/gone/a.png"])["error"]["code"], "UPLOAD_FAILED")
        self.assertEqual(self.opened, opened)


if __name__ == "__main__":
    unittest.main()
