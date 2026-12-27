"""Guided opening of AI Studio for one account: `accounts-cli.js aistudio-setup <alias>`.

A new account first meets AI Studio's terms, and later, with its first upload, a notice about
media. This shows both in the terminal in the page's own words and agrees only after the owner
typed yes there. Optional boxes are never ticked. Requests made through the service go through
aistudio.py, which agrees to nothing.
"""

import argparse
import json
import os
import re
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import urlsplit

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import aistudio as studio
from aistudio import BUTTON, LINK, TEXT, find, has
from vault import Failure, Vault, default_home

CHECKBOX = 2
MODEL = "gemini-4-hydrogen"
WORD = "maple"
STEP_SECONDS = 30
LEAVE_SECONDS = 60
SETTLE_SECONDS = 3


# ---- What the pages say. ----

def terms_button(nodes):
    return find(nodes, BUTTON, cls="continue-button")


def onward(nodes):
    """What leads to the terms: the start button, then the way past the question about one's plans."""
    return find(nodes, BUTTON, cls="get-started-button") or find(nodes, BUTTON, cls="skip-button")


def terms(nodes):
    """The part of the page with the terms, from its headline to its buttons. Empty if not there."""
    start = next((i for i, n in enumerate(nodes) if has(n, "consent-headline")), None)
    if start is None or not terms_button(nodes):
        return []
    return nodes[start:next(i for i in range(start, len(nodes)) if nodes[i].type == BUTTON)]


def media_notice(nodes):
    """The notice shown with the first upload. Empty for any other dialog."""
    start = next((i for i, n in enumerate(nodes) if n.id == "copyright-acknowledgement-dialog"), None)
    if start is None or not media_button(nodes):
        return []
    return nodes[start + 1:next(i for i in range(start, len(nodes)) if nodes[i].type == BUTTON)]


def media_button(nodes):
    """Its button to agree, and no other dialog's."""
    start = next((i for i, n in enumerate(nodes) if n.id == "copyright-acknowledgement-dialog"), len(nodes))
    return find(nodes[start:], BUTTON, cls="ms-button-primary")


def boxes(part):
    """(name, whether it must be ticked) for every check box: the page marks those with a star."""
    found = []
    for i, node in enumerate(part):
        if node.type == CHECKBOX:
            after = next((n.name.strip() for n in part[i + 1:] if n.type == TEXT and n.name.strip()), "")
            found.append((node.name, after == "*"))
    return found


def wording(part):
    """The words to agree to, as lines. Links carry their address, boxes what is done with them."""
    lines, joined = [], False
    marks = iter(boxes(part))
    after_box = False
    for node in part:
        words = " ".join(node.name.split())
        if node.type == CHECKBOX:
            lines.append("[必须确认，会替你勾上] " if next(marks)[1] else "[可选，不会勾] ")
            after_box = joined = True
        elif node.type == LINK and words and lines:
            address = urlsplit(node.value)
            lines[-1] += words + (f"（{address.scheme}://{address.netloc}{address.path}{'#' + address.fragment if address.fragment else ''}）"
                                  if address.scheme == "https" else "")
            joined = True
        elif node.type == TEXT and words and not (after_box and words == "*"):
            # A link stands in the middle of its sentence, so what follows it goes on in the same line.
            if joined:
                lines[-1] += words
            else:
                lines.append(words)
            joined = after_box = False
    return "\n".join(line.strip() for line in lines)


# ---- The steps. ----

def forget_crash(profile):
    """Clear the mark Chrome leaves when it was killed, as by closing the terminal half way.

    With it Chrome opens a second window, offering to restore pages, which would be taken for
    the browser's own. Only while the browser is closed: it writes its settings back at the end.
    """
    file = profile / "Default" / "Preferences"
    try:
        settings = json.loads(file.read_text(encoding="utf-8"))
        if settings["profile"].get("exit_type") in (None, "Normal"):
            return
        settings["profile"]["exit_type"] = "Normal"
        temporary = file.with_name("Preferences.gam")
        temporary.write_text(json.dumps(settings, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        os.replace(temporary, file)
    except (OSError, ValueError, KeyError, AttributeError, TypeError):
        return  # the page check that follows says what is wrong, if anything is

def confirm(window, shown, read, ask, title, remark):
    """Whether the owner agreed to exactly what still stands on the page."""
    words = wording(shown)
    if not words:
        raise Failure("PAGE_CHANGED", "没能读出要同意的内容。")
    if not ask(title, words, remark):
        return False
    if wording(read(window.nodes())) != words:
        raise Failure("PAGE_CHANGED", "确认期间页面内容变了，没有点同意，请重新运行。")
    return True


def stay(window):
    """Raise if the page is still about to send a new account to its first pages."""
    end = time.monotonic() + SETTLE_SECONDS
    while time.monotonic() < end:
        problem = studio.blocked(window.nodes())
        if problem:
            raise problem
        time.sleep(.4)


def box(name):
    return lambda nodes: find(nodes, CHECKBOX, name)


def accept_terms(window, ask):
    end = time.monotonic() + STEP_SECONDS
    while not (part := terms(window.nodes())):
        if time.monotonic() > end:
            raise Failure("PAGE_CHANGED", "没有找到 AI Studio 的条款页。")
        studio.attempt(window, onward)
        time.sleep(1)
    time.sleep(1)
    part = terms(window.nodes())
    remark = ("注意：按上面的说明，同意后 Google 会给这个账号建一把免费的 Gemini API 密钥。本工具不用它。"
              if re.search("API 密钥|API key", wording(part)) else "")
    if not confirm(window, part, terms, ask, "AI Studio 欢迎页条款", remark):
        raise Failure("CONSENT_REQUIRED", "没有同意欢迎页条款，AI Studio 不能用。")
    for name, needed in boxes(part):
        if window.ticked(box(name)) != needed:
            window.press(box(name))
            if not studio.wait_for(lambda: window.ticked(box(name)) == needed, 5):
                raise Failure("PAGE_CHANGED", "条款页的勾选框没有设成功，没有点同意。")
    if not studio.wait_for(lambda: (n := terms_button(window.nodes())) and n.enabled, 5):
        raise Failure("PAGE_CHANGED", "条款页的“继续”按钮不可用。")
    window.press(terms_button)
    if not studio.wait_for(lambda: (n := window.nodes()) and not terms(n), LEAVE_SECONDS):
        raise Failure("PAGE_CHANGED", "点了“继续”，但 AI Studio 没有往下走，请稍后重新运行。")
    time.sleep(3)  # the page still stores the answer


def allow_uploads(window, file, ask):
    """Upload the small file, which brings up the notice if nobody agreed to it yet.

    "had" if it was agreed to before, "now" if just now, None if the owner declined.
    """
    window.press(studio.attach_menu)
    if not studio.wait_for(lambda: studio.upload_item(window.nodes()), 5):
        raise Failure("PAGE_CHANGED", "没有找到上传文件的菜单。")
    if not window.pick_file(studio.upload_item, str(file)):
        raise Failure("UPLOAD_FAILED", "检查用的小文件没有传上去。")
    state = "had"
    nodes = studio.wait_for(lambda: (n := window.nodes()) and (studio.dialog(n) or studio.attachments(n)[0]) and n, 30)
    if nodes and studio.dialog(nodes):
        time.sleep(1)
        nodes = window.nodes()
        part = media_notice(nodes)
        if not part:
            title = studio.dialog(nodes)
            raise Failure("CONSENT_REQUIRED", "上传时弹出了不认识的窗口，没有点：" + studio.clean(title.name if title else ""))
        remark = "另外，附上的文件会存进这个账号的 Google Drive。不同意也能用 AI Studio，只是不能附文件。"
        if not confirm(window, part, media_notice, ask, "AI Studio 上传声明", remark):
            return None
        window.press(media_button)
        state = "now"
    if not studio.wait_for(lambda: studio.attachments(window.nodes()) == (1, True), 30):
        raise Failure("UPLOAD_FAILED", "检查用的小文件没有传上去。")
    time.sleep(1.5)  # its label may come a moment after the file itself
    return state


def setup(account, ask, say, *, terms_only=False):
    vault = Vault(account)
    with vault.locked(), tempfile.TemporaryDirectory() as folder:
        file = Path(folder) / "ai-studio-check.txt"
        file.write_text(f"The word is {WORD}.\n", encoding="utf-8")
        exe, profile = studio.browser.browser_profile(vault)
        studio.browser.require_closed(exe, profile)
        forget_crash(profile)
        uploads, agreed, stray = True, [], 0
        while True:
            with studio.opened(exe, profile, studio.PAGE + MODEL) as window:
                try:
                    studio.arrive(window, MODEL, False)
                    stay(window)
                except studio.Welcome:
                    stray += 1
                    if stray < studio.OPENINGS:
                        continue
                    raise
                except studio.Onboarding:
                    if agreed:
                        raise Failure("CONSENT_REQUIRED", "已经替你同意条款，但 AI Studio 仍然停在新手页，请稍后重新运行。") from None
                    accept_terms(window, ask)
                    agreed.append("条款")
                    say("欢迎页条款：已同意。")
                    continue
                if terms_only:
                    return None, False
                if uploads:
                    state = allow_uploads(window, file, ask)
                    if state is None:
                        # The notice covers the page: go on without it in a new window.
                        uploads = False
                        continue
                    if state == "now":
                        agreed.append("上传声明")
                        say("上传声明：已同意。")
                if not agreed:
                    say("已开通，不用再同意什么。" if uploads else "上传声明：没有同意，附文件暂时不能用。")
                say("正在发一条最小的消息验证……")
                return verify(window, uploads), uploads


def verify(window, uploads):
    prompt = "Reply with only the word given in the attached file." if uploads else "Reply with only the word OK."
    before = studio.prepare(window, dict(model=MODEL, prompt=prompt, webSearch=False))
    seconds = studio.generate(window, before)
    text = studio.text_of(studio.answer(window.nodes()))
    if uploads and WORD not in text.lower():
        raise Failure("UPLOAD_FAILED", "收到了回复，但回复里没有附件的内容：" + studio.clean(text), "completed")
    return round(seconds, 1)


def ask_owner(title, words, remark):
    print(f"\n==== {title}（网页原文）====\n{words}\n==== 原文完 ====", flush=True)
    if remark:
        print(remark, flush=True)
    return input("由账号本人决定。同意请输入 yes（不分大小写），直接回车或其他输入跳过：").strip().casefold() == "yes"


def main():
    parser = argparse.ArgumentParser(description="开通 AI Studio")
    parser.add_argument("--account", required=True, help="本地账号别名")
    args = parser.parse_args()
    try:
        if not (sys.stdin.isatty() and sys.stdout.isatty()):
            raise Failure("TTY_REQUIRED", "请由账号本人在本机交互终端里运行开通命令。")
        os.environ["GAM_HOME"] = default_home()
        print("正在后台打开这个账号的专用浏览器，检查 AI Studio……", flush=True)
        seconds, _ = setup(args.account, ask_owner, lambda text: print(text, flush=True))
        print(f"验证通过，生成用时 {seconds} 秒。", flush=True)
    except Failure as exc:
        sys.exit(f'{exc.error["message"]} [{exc.error["code"]}]')
    except (Exception, KeyboardInterrupt, EOFError):
        sys.exit("开通没有完成。[SETUP_ERROR]")


if __name__ == "__main__":
    main()
