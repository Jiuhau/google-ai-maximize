"""Offline checks of the AI Studio transcription page, on a scripted window."""

import json
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import aistudio as studio
import aistudio_transcribe as page
from aistudio import COMBO, OPTION, TEXT, TOOLBAR, Node
from test_aistudio import DIALOG, WELCOME, WorkerCase, button, reply, root, turn

MODEL = "gemini-3.5-transcribe"
SPOKEN = [("00:00 - 00:04", "Speaker 0", [("00:00.10 - 00:02.00", "你"), ("00:02.00 - 00:04.00", "好。")]),
          ("00:05 - 01:00:07", "Speaker 1", [("00:05.00 - 00:06.00", "用了 3"), ("00:06.00 - 01:00:07.50", " daily limit。")])]


def times(name):
    return button(name, "xap-inline-dialog stt-time-range has-word-timestamps")


class TranscribeWindow:
    """Plays the page. `steps` is what it shows after the button was pressed."""

    def __init__(self, steps=("busy", "done"), tokens="796 tokens", upload="done", key="No API key selected",
                 on=("Speaker labels", "Smart transcription"), words=True, names=True, model=MODEL, cut=False):
        self.steps, self.tokens, self.upload, self.key, self.words, self.names, self.model = list(steps), tokens, upload, key, words, names, model
        self.cut = cut
        self.on, self.chosen, self.listed, self.file, self.reads = set(on), {"Detect"}, False, None, 0
        self.sent, self.pressed, self.opened = 0, [], []

    def settings(self):
        shown = [Node(COMBO, ", ".join(sorted(self.chosen)), cls="mat-mdc-select mat-mdc-select-multiple"),
                 *(button(name, "mdc-switch" + (" mdc-switch--selected" if name in self.on else ""))
                   for name in ("Word timestamps", "Speaker labels", "Smart transcription")),
                 button(f"Transcribe {self.model} words", "model-selector-card")]
        if self.listed:
            shown += [Node(OPTION, "全选", cls="mat-mdc-option select-all-option")]
            shown += [Node(OPTION, name, cls="mat-mdc-option" + (" mdc-list-item--selected" if name in self.chosen else ""))
                      for name in ("Detect", "English", "Chinese (Simplified)")]
        return shown

    def nodes(self):
        if self.sent:
            step = self.steps.pop(0) if len(self.steps) > 1 else self.steps[0]
            asked = turn("user", Node(TEXT, "a.wav"), Node(TOOLBAR, "Prompt actions", cls="turn-action-strip"))
            if step == "busy":
                return [root(), *asked]
            if step != "done":
                return step if isinstance(step, list) else [root(), *asked, *reply(Node(TEXT, step))]
            bubble = [n for i in self.opened for n in (Node(26, "Word timestamps", cls="stt-word-timestamps-popover"),
                                                       *(Node(TEXT, part) for pair in SPOKEN[i][2] for part in pair))]
            inside = [n for clock, name, words in SPOKEN
                      for n in (times(clock), *([Node(TEXT, name)] if self.names else []), Node(TEXT, "".join(w for _, w in words)))]
            return [root(), *bubble, Node(TEXT, "cookies"), *asked,
                    *reply(*inside, *([Node(TEXT, "转写内容已被截断：已达到音频时长上限/输出 token 数量上限。")] if self.cut else []))]
        if self.file and self.upload == "consent":
            return [root(), Node(TEXT, "Start creating with media", cls="mat-mdc-dialog-title"), button("Agree", "ms-button-primary")]
        chip = []
        if self.file and self.upload != "ignored":
            self.reads += 1
            ready = self.reads > 3 and self.upload == "done"
            chip = [Node(TEXT, "Generated Audio.wav"), Node(TEXT, self.tokens if ready else "Loading..."),
                    button("Transcribe", "stt-transcribe-button", ready)]
        return [root(), button("Upload", "upload-file-menu-item"), button("Record Audio", "record-audio-menu-item"),
                button(self.key, "paid-api-key-button"), *chip, *self.settings()]

    def press(self, choose):
        node = choose(self.nodes() if not self.sent or self.steps[0] == "done" else self.steps[0])
        if not node:
            return False
        self.pressed.append(node.name)
        if node.type == COMBO:
            self.listed = True
        elif node.type == OPTION:
            if node.name == "Detect":
                self.chosen = {"Detect"}
            else:
                self.chosen = (self.chosen ^ {node.name}) - {"Detect"} or {"Detect"}
        elif studio.has(node, "mdc-switch"):
            self.on ^= {node.name}
        elif node.name == "Transcribe":
            self.sent += 1
        elif studio.has(node, "stt-time-range") and self.words:
            index = [clock for clock, *_ in SPOKEN].index(node.name)
            # A bubble stays until its own time range is pressed again.
            self.opened = [i for i in self.opened if i != index] if index in self.opened else [*self.opened, index]
        elif node.name == "Decline":
            self.steps.pop(0)
        return True

    def pick_file(self, choose, path):
        assert choose(self.nodes()).name == "Upload"
        self.file = path
        return True


class TranscribeTests(WorkerCase):
    def setUp(self):
        super().setUp()
        home = Path(os.environ["GAM_HOME"])
        self.stage = home / "stage"
        self.stage.mkdir()
        self.audio = self.file("a.wav")
        self.enterContext(patch.object(studio.browser, "browser_profile", return_value=(Path("chrome.exe"), home / "data")))
        self.enterContext(patch.object(studio, "handle", page.handle))

    def hear(self, window, **fields):
        return self.ask(window, **dict(dict(action="transcribe", model=MODEL, file=self.audio, speakers=True,
                                            wordTimestamps=True, stagingDir=str(self.stage)), **fields))

    def saved(self):
        return json.loads((self.stage / "transcript.json").read_text(encoding="utf-8"))

    def test_a_dialogue_gives_speakers_segments_and_words(self):
        window = TranscribeWindow(steps=["busy", DIALOG, "busy", "done"])
        result = self.hear(window, languages=["english", "Chinese (Simplified)"])
        self.assertTrue(result["ok"], result)
        self.assertEqual((window.on, window.chosen), ({"Word timestamps", "Speaker labels"}, {"English", "Chinese (Simplified)"}))
        self.assertEqual((window.sent, self.announced, result["result"]["audioSeconds"]), (1, 1, 24.9))
        self.assertNotIn("segmentsWithoutWords", result["result"])
        data = self.saved()
        self.assertEqual(data["segments"], [dict(start=0, end=4, text="你好。", speaker="Speaker 0"),
                                            dict(start=5, end=3607, text="用了 3 daily limit。", speaker="Speaker 1")])
        self.assertEqual(data["words"][-1], dict(start=6, end=3607.5, text=" daily limit。", speaker="Speaker 1"))
        self.assertEqual(data["text"], "你好。\n用了 3 daily limit。")

    def test_without_speakers_a_name_shown_all_the_same_is_left_out(self):
        window = TranscribeWindow()
        self.assertTrue(self.hear(window, speakers=False)["ok"])
        self.assertEqual((window.on, window.chosen), ({"Word timestamps"}, {"Detect"}))
        data = self.saved()
        self.assertFalse(any("speaker" in row for row in data["segments"] + data["words"]))
        self.assertEqual(data["segments"][0], dict(start=.1, end=4, text="你好。"))

    def test_missing_word_times_do_not_lose_the_transcript(self):
        result = self.hear(TranscribeWindow(words=False))
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["result"]["segmentsWithoutWords"], 2)
        self.assertEqual((len(self.saved()["segments"]), self.saved()["words"]), (2, []))
        window = TranscribeWindow()
        self.assertTrue(self.hear(window, wordTimestamps=False)["ok"])
        self.assertNotIn("Word timestamps", window.on)
        self.assertEqual(self.saved()["words"], [])

    def test_nothing_is_sent_when_the_page_or_file_is_not_as_asked(self):
        for window, fields, code in [
                (TranscribeWindow(tokens="29,200 tokens"), {}, "UNSUPPORTED_SETTING"),
                (TranscribeWindow(tokens="931,000 tokens"), dict(speakers=False), "UNSUPPORTED_SETTING"),
                (TranscribeWindow(), dict(languages=["Klingon"]), "UNSUPPORTED_SETTING"),
                (TranscribeWindow(upload="consent"), {}, "CONSENT_REQUIRED"), (TranscribeWindow(upload="ignored"), {}, "UPLOAD_FAILED"),
                (TranscribeWindow(upload="stuck"), {}, "UPLOAD_FAILED"), (TranscribeWindow(key="My key"), {}, "PAID_KEY"),
                (TranscribeWindow(model="other"), {}, "MODEL_UNAVAILABLE")]:
            with self.subTest(code, **fields):
                error = self.hear(window, **fields)["error"]
                self.assertEqual((error["code"], error["remoteState"], window.sent), (code, "notStarted", 0))
                self.assertNotIn("Agree", window.pressed)
        self.assertEqual(self.announced, 0)

    def test_a_transcript_cut_off_by_the_page_says_so(self):
        result = self.hear(TranscribeWindow(cut=True))["result"]
        self.assertEqual((result["cutOff"], result["transcribedSeconds"]), (True, 3607))
        self.assertNotIn("segmentsWithoutWords", result)
        self.assertEqual(self.saved()["text"], "你好。\n用了 3 daily limit。")
        # The same without the words of the page: 5 hours of audio, transcribed for one.
        self.assertTrue(self.hear(TranscribeWindow(tokens="576,000 tokens"), speakers=False)["result"]["cutOff"])

    def test_left_to_choose_long_audio_goes_without_word_times(self):
        for tokens, timed in [("19,000 tokens", True), ("20,000 tokens", False)]:
            window = TranscribeWindow(tokens=tokens)
            result = self.hear(window, wordTimestamps=None)["result"]
            self.assertEqual((result["wordTimestamps"], "Word timestamps" in window.on, window.sent), (timed, timed, 1))

    def test_fifteen_minutes_with_speakers_and_eight_hours_without_are_taken(self):
        self.assertTrue(self.hear(TranscribeWindow(tokens="28,810 tokens"))["ok"])
        self.assertTrue(self.hear(TranscribeWindow(tokens="920,408 tokens"), speakers=False)["ok"])

    def test_errors_after_the_button_are_final(self):
        silent = [root(), *turn("user", Node(TEXT, "a.wav")), *reply()]
        for step, code, state in [("You've reached your daily limit", "STUDIO_QUOTA_EXHAUSTED", "completed"),
                                  (silent, "STUDIO_EMPTY", "completed"), ("busy", "TRANSCRIPT_TIMEOUT", "unknown"),
                                  (WELCOME, "CONSENT_REQUIRED", "unknown")]:
            window = TranscribeWindow(steps=[step])
            error = self.hear(window)["error"]
            self.assertEqual((error["code"], error["remoteState"], window.sent), (code, state, 1))
            self.assertNotIn("partial", error)

    def test_a_limit_after_the_transcript_began_is_not_sent_to_another_account(self):
        used_up = "You've reached your daily limit"
        asked = turn("user", Node(TEXT, "a.wav"))
        half = [root(), *asked, *reply(Node(TEXT, "你好。")), Node(TEXT, used_up)]
        limit = [root(), Node(TEXT, "Quota limit reached", cls="mat-mdc-dialog-title")]
        for steps, code, partial in [([used_up], "STUDIO_QUOTA_EXHAUSTED", None), (["busy", limit], "STUDIO_QUOTA_EXHAUSTED", None),
                                     ([half], "STUDIO_QUOTA_EXHAUSTED", True), (["busy"] * 60 + [used_up], "STUDIO_QUOTA_EXHAUSTED", True),
                                     ([half, limit], "STUDIO_UNCONFIRMED", None)]:
            error = self.hear(TranscribeWindow(steps=steps))["error"]
            self.assertEqual((error["code"], error.get("partial")), (code, partial))

    def test_bad_requests_open_no_browser(self):
        for change in (dict(file="a.wav"), dict(speakers="yes"), dict(languages=[]), dict(stagingDir="x"), dict(action="generate")):
            self.assertEqual(self.hear(TranscribeWindow(), **change)["error"]["code"], "INVALID_REQUEST")
        self.assertEqual(self.hear(TranscribeWindow(), file=self.audio + ".gone.wav")["error"]["code"], "UPLOAD_FAILED")
        self.assertEqual(self.opened, 0)

    def test_speakers_without_times_are_still_told_apart(self):
        said = [Node(TEXT, words) for words in ("Speaker 0", "你好。", "Speaker 1", "再见。")]
        none = dict(start=None, end=None)
        self.assertEqual(page.segments([root(), *reply(*said)]), [dict(none, speaker="Speaker 0", text="你好。"), dict(none, speaker="Speaker 1", text="再见。")])

    def test_one_long_segment_is_cut_into_sentences(self):
        words = [dict(start=i, end=i + 1, text=text) for i, text in enumerate(["It is", "3.5", "m.", "Good", "bye?", "Yes"])]
        self.assertEqual([row["text"] for row in page.sentences("It is 3.5 m. Good bye? Yes", words)], ["It is 3.5 m.", "Good bye?", "Yes"])
        endless = [dict(start=i * 5, end=i * 5 + 5, text="啊") for i in range(20)]
        rows = page.sentences("啊" * 20, endless)
        self.assertLessEqual(max(row["end"] - row["start"] for row in rows), page.SENTENCE_SECONDS)
        self.assertEqual("".join(row["text"] for row in rows), "啊" * 20)
        self.assertIsNone(page.sentences("别的", words))


if __name__ == "__main__":
    unittest.main()
