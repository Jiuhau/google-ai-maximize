"""Flow web page worker: one request per process, driven through Windows UI Automation.

A request is a description of a video or of a picture, an enlargement of a video already made, or
a change to one: rewriting it from a description, or carrying it on for a few more seconds.
Flow has no form for the settings any more: the agent is told what to make in one sentence,
repeats back what it understood, and for a video asks "要消耗 N 个点数…" before it spends anything.
This worker reads that sentence and that number, and only presses 批准 when both match the request
and N is within the caller's cap; it presses 拒绝 otherwise, which costs nothing. The model, the
aspect ratio and the number of outputs are also set in the agent's own default settings and read
back, so they are not left to the text.

An enlargement goes a different way: it is not the agent's work but an entry of the finished
piece's own download menu ("1080p 已高清重塑", "4K 已高清重塑 · 消耗 50 个点数"), and the page
writes the price into that entry's label rather than asking afterwards. So the label is read
first, checked against the caller's cap, and the entry is only pressed when it fits; a question
asked after the press all the same is answered the same way as the agent's.

Rewriting a piece and carrying it on go back through the agent: the editor's own 「Edit in chat」
hands the clip to a new conversation of the project as material standing in the prompt box, and
from there it is the ordinary way: one sentence, a restatement, "要消耗 N 个点数…", and nothing is
spent until that number fits. The editor also has a prompt box of its own and a 「延续镜头」 mode,
and both of those start generating the moment they are used, without ever asking — this worker
never types into either of them.

Every request works in a project of its own, created for it: Flow restores the last conversation
of a project when it is opened again, and an older turn's pending question must never be answered
by this one.

Generating wants a reCAPTCHA Enterprise token the page computes for that one action, so there is
no way round the real browser; the credits themselves are read over HTTP in flow_read.py. The
account's dedicated browser profile is opened in an ordinary Chrome window outside the screen,
without a debugging port, and closed again afterwards.

One JSON line in; out come an optional {"event":"submitted"} line, written just before the spend
is approved, and one reply line.
"""

import hashlib
import json
import os
import re
import sys
import time
from contextlib import suppress
from pathlib import Path
from urllib.parse import urlsplit

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

import aistudio
from flow_confirmation import confirms_frames, confirms_material, total
import dedicated_browser as browser
from aistudio import BUTTON, EDIT, LINK, MENU_ITEM, TEXT, clean, find, has, opened, wait_for
from submission_risk import ACTIVITY
from vault import Failure, Vault, valid

HOST = "flow.google.com"
HOME = f"https://{HOST}/"
# UI Automation control types, minus 50000, beyond the ones aistudio.py names.
IMAGE, RADIO, STATUS, GROUP, WINDOW = 6, 13, 17, 26, 32

READY_SECONDS = 60
PROJECT_SECONDS = 45
SETTING_SECONDS = 10
# The agent reads the request, says what it will do and asks about the credits.
CONFIRM_SECONDS = 240
# From 批准 to the finished media.
GENERATE_SECONDS = 900
DOWNLOAD_SECONDS = 180
EDITOR_SECONDS = 45
# One reference picture, from the file dialog to the page having read it.
UPLOAD_SECONDS = 180
# From pressing the row to the picture standing in the prompt box.
ATTACH_SECONDS = 90
# "这可能需要几分钟", says the page while it enlarges.
UPSCALE_SECONDS = 900

MODELS = {"omni-1.2-flash": "Omni 1.2 Flash", "veo-3.1-lite": "Veo 3.1 - Lite"}
# Which of them may change a piece already made. Veo is priced by the clip rather than by the
# second, and no one has seen it change a piece, so a request naming it is not carried out.
CHANGE_MODELS = ("omni-1.2-flash",)
IMAGE_MODELS = {"nano-banana-3": "🍌 Nano Banana 3", "nano-banana-2.1": "🍌 Nano Banana 2.1",
                "nano-banana-2-lite": "🍌 Nano Banana 2 Lite"}
RATIOS = ("16:9", "9:16")
IMAGE_RATIOS = ("8:1", "4:1", "21:9", "16:9", "3:2", "4:3", "5:4", "1:8", "1:4", "9:16", "2:3", "3:4", "4:5", "1:1")
RESOLUTIONS = ("360p", "720p")
IMAGE_RESOLUTIONS = ("1K", "2K")
THINKING = {"low": "低", "medium": "中", "high": "高"}
# What a video may be enlarged to, smallest first. Which of them a piece is offered depends on
# the size it was made at and on the plan, so the page's own menu has the last word.
UPSCALES = ("720p", "1080p", "2K", "4K")
# What the page's own 「延续镜头」 offers to add to a piece (read 2026-12-26 off its slider).
EXTEND_SECONDS = range(3, 11)
REFERENCE_TYPES = (".png", ".jpg", ".jpeg", ".webp")
MAX_REFERENCES = 3

APPROVE = ("批准", "Approve")
REJECT = ("拒绝", "Decline", "Reject")
ALWAYS = ("在项目中一律批准", "Always approve in this project")
SKIP = ("跳过", "Skip")
GOT_IT = ("开始使用", "Get started")
BACK = ("返回", "Back")
CLOSE = ("关闭", "Close")
CANCEL = ("取消", "Cancel")
CONFIRM_ALWAYS = ("始终", "Always")
DOWNLOAD = ("下载媒体内容", "Download media")
OPEN_VIDEO = ("在编辑器中打开视频", "Open video in editor")
# What the material panel calls a row whose bytes are still going up.
UPLOADING = ("正在上传", "Uploading")
ADD_TO_PROMPT = ("添加到提示", "Add to prompt")
# What hands the piece in the editor to a conversation of the project, as material in the prompt.
EDIT_IN_CHAT = ("Edit in chat", "在对话中编辑")

PIECES = re.compile(r"开始生成这\s*(\d+)\s*个|generate\s+(?:(?:these|this)\s+)?(\d+)\b", re.I)
RECEIPT = re.compile(r"(\d+)\s*cr\b", re.I)
DURATION_SHOWN = re.compile(r"\d{2}:\d{2}:\d{2}")
# "4K 已高清重塑 · 消耗 50 个点数": what it enlarges to, and what the page says that costs.
UPSCALED = re.compile(r"已高清重塑|高清重塑|upscal|remaster", re.I)
MENU_COST = re.compile(r"消耗\s*(\d+)\s*个点数|(\d+)\s*credits?\b", re.I)
# A free step says nothing about cost at all ("1080p 已高清重塑"). A step that talks about cost
# but whose number cannot be read is never pressed, so a changed wording cannot spend by accident.
MENU_PRICED = re.compile(r"消耗|点数|credit|point", re.I)
MENU_SIZE = re.compile(r"^\s*(\d{3,4})[pP]\b|^\s*([248])\s*[kK]\b")


# ---- What a page snapshot says. ----

def prompt_box(nodes):
    return find(nodes, EDIT, cls="ProseMirror")


def prompt_boxes(nodes):
    """Every prompt box the page is showing.

    The finished piece's editor has one of its own under the picture, of the same kind, and that
    one starts spending the moment it is written in — no price, no question. So a page with more
    than one box is a page where the first one found may be the wrong one.
    """
    return [n for n in nodes if n.type == EDIT and has(n, "ProseMirror")]


def generate_button(nodes):
    return find(nodes, BUTTON, cls="generate-icon-button")


def stop_button(nodes):
    return find(nodes, BUTTON, cls="stop-icon-button")


def thinking(nodes):
    return find(nodes, STATUS, cls="thinking-indicator")


def new_project_button(nodes):
    return find(nodes, BUTTON, cls="projects-grid-new-project-button")


def add_material_button(nodes):
    """What opens the panel of material that can be put in the prompt."""
    return find(nodes, BUTTON, cls="add-menu-trigger")


def upload_button(nodes):
    return find(nodes, BUTTON, cls="sidebar-upload-btn")


def asset_items(nodes):
    """Every piece of material the panel lists, in the order it shows them (newest first)."""
    return [n for n in nodes if has(n, "asset-item")]


def chips(nodes):
    """The material already standing in the prompt box."""
    return [n for n in nodes if has(n, "chip-container")]


def uploaded_asset(stem):
    """The row for this upload, but only once the upload itself has finished.

    While the bytes are still going up the panel already lists the row, under the name
    「正在上传 <文件名> 图片」 — which holds the file name too. Pressing it then does nothing at
    all, so that frame must not be taken for the picture having arrived.
    """
    return lambda nodes: next((n for n in asset_items(nodes)
                               if stem in n.name and not any(w in n.name for w in UPLOADING)), None)


def previewing(stem):
    """Whether the detail panel is showing this upload rather than whichever was chosen before.

    The panel remembers the last material picked, across sessions, so a preview being there says
    nothing about which one it is. The name on it does: 「“<文件名>”的预览」.
    """
    return lambda nodes: next((n for n in nodes if has(n, "detail-preview-image") and stem in n.name), None)


def add_to_prompt_button(nodes):
    """The detail panel's own way of putting the material in the prompt.

    An equal second entrance, used when pressing the row alone did not do it. It stays disabled
    until the upload has finished, which is what makes it safe to wait on.
    """
    return next((n for n in nodes if n.type == BUTTON and any(n.name.startswith(w) for w in ADD_TO_PROMPT)), None)


def edit_in_chat_button(nodes):
    """The editor's own way of taking this piece to the agent.

    It opens a new conversation of the project with the clip already standing in the prompt box
    as material, which is what makes the agent's price question apply to this very piece.
    """
    return (find(nodes, BUTTON, cls="edit-in-chat-chip")
            or named(nodes, BUTTON, EDIT_IN_CHAT))


def menu_items(nodes):
    return [n for n in nodes if n.type in (MENU_ITEM, RADIO) and has(n, "mat-mdc-menu-item")]


def upscale_offers(nodes):
    """(size, credits, label) for every enlargement the download menu offers.

    `credits` is None when the step says it costs something but the number cannot be read.
    """
    found = []
    for node in menu_items(nodes):
        size = MENU_SIZE.match(node.name)
        if not UPSCALED.search(node.name) or not size:
            continue
        cost = MENU_COST.search(node.name)
        price = int(cost.group(1) or cost.group(2)) if cost else (None if MENU_PRICED.search(node.name) else 0)
        found.append((f"{size.group(1)}p" if size.group(1) else f"{size.group(2)}K",
                      price, clean(node.name)))
    return found


def upscaling(nodes):
    """The line the page shows while it is enlarging."""
    return next((n for n in nodes if n.type == TEXT and UPSCALED.search(n.name) and "正在" in n.name), None)


def settings_button(nodes):
    """The agent settings: a labelled button in the new layout, an icon in the old one."""
    return (find(nodes, BUTTON, cls="agent-settings-button")
            or named(nodes, BUTTON, ("智能体设置", "Agent settings")))


def defaults_row(kind):
    return lambda nodes: find(nodes, BUTTON, cls=f"{kind}-defaults-row")


def named(nodes, type, names):
    return next((n for n in nodes if n.type == type and n.name in names), None)


def by_name(type, names):
    return lambda nodes: named(nodes, type, names)


def option_rows(nodes):
    """The agent's own choices, the credit question among them."""
    return [n for n in nodes if n.type == RADIO and has(n, "option-row")]


def awaiting_choice(nodes):
    rows = option_rows(nodes)
    return bool(rows) and not any(has(row, "read-only") for row in rows)


def tour(nodes):
    """What closes the product tour that is placed over the page."""
    dialog = find(nodes, WINDOW, cls="walkthrough-dialog")
    return named(nodes[nodes.index(dialog):], BUTTON, SKIP) if dialog else None


def changelog(nodes):
    """What closes the release notes window."""
    if find(nodes, GROUP, cls="change-log-modal-content"):
        return named(nodes, BUTTON, GOT_IT)
    return None


def modal(nodes):
    """A window over the page that this worker did not open."""
    found = find(nodes, WINDOW, cls="mat-mdc-dialog-container")
    return None if found and find(nodes, GROUP, cls="change-log-modal-content") else found


def address(nodes):
    return urlsplit(nodes[0].value) if nodes else urlsplit("")


def blocked(nodes):
    """Why this page can never take a request, if that is already certain."""
    where = address(nodes)
    if where.hostname == "accounts.google.com":
        return Failure("LOGIN_REQUIRED", "Flow 要求重新登录。")
    if "/sorry/" in where.path:
        return Failure("VERIFICATION_REQUIRED", "Google 要求人机验证。")
    return None


def project_id(nodes):
    parts = address(nodes).path.strip("/").split("/")
    return parts[1] if len(parts) > 1 and parts[0] == "project" else None


def media_id(nodes):
    parts = address(nodes).path.strip("/").split("/")
    return parts[3] if len(parts) > 3 and parts[2] == "edit" else None


def group_options(nodes, label):
    """The radio buttons under one heading of a settings panel, in page order."""
    start = next((i for i, n in enumerate(nodes) if n.type == GROUP and n.name == label), None)
    if start is None:
        return []
    found = []
    for node in nodes[start + 1:]:
        if node.type == RADIO:
            found.append(node)
        elif node.type == GROUP and node.name and node.name != label:
            break
    return found


def option_named(nodes, label, name):
    """An option of that group whose name is, or begins with, `name`."""
    for node in group_options(nodes, label):
        if node.name == name or node.name.split(" ")[0] == name:
            return node
    return None


def chat_slice(nodes):
    """Only the conversation. The older layout shows the project's whole library beside it."""
    start = next((i for i, n in enumerate(nodes)
                  if has(n, "scroll-viewport") or has(n, "feed-scroller")), None)
    return nodes[start:] if start is not None else nodes


def turn_text(nodes):
    """Every line the page shows in the conversation, in order."""
    chat = chat_slice(nodes)
    end = next((i for i, n in enumerate(chat) if n.type == EDIT and has(n, "ProseMirror")), len(chat))
    return [n.name.strip() for n in chat[:end] if n.type == TEXT and n.name.strip()]


def receipt_credits(nodes):
    """What the turn's own receipt says this cost, when the layout has one."""
    note = find(nodes, BUTTON, cls="turn-receipt-summary")
    found = RECEIPT.search(note.name) if note else None
    return int(found.group(1)) if found else None


def video_ready(nodes):
    """The still a finished video gets in the conversation.

    The older layout gives it a class of its own; the newer one puts the piece on a card whose
    picture is only there to be clicked once the video exists.
    """
    return [n for n in chat_slice(nodes) if n.type == IMAGE
            and (has(n, "video-thumbnail") or (has(n, "fluid-media") and has(n, "clickable")))]


def image_outputs(nodes):
    """The picture a finished turn shows, told apart the same way as a finished video."""
    return [n for n in chat_slice(nodes) if n.type == IMAGE
            and (has(n, "image-thumbnail") or (has(n, "fluid-image") and has(n, "clickable")))]


def failure_notice(nodes, before=frozenset()):
    """A line of the conversation that says this went wrong, if there is one."""
    # A failure may be a toast outside the conversation, following a generic error.
    for node in nodes:
        if node.type == TEXT and ACTIVITY.search(node.name) and node.name.strip() not in before:
            return "VERIFICATION_REQUIRED", "Google 检测到异常活动。"
    for line in turn_text(nodes):
        if line in before:
            continue
        for code, pattern in NOTICES:
            if pattern.search(line):
                return code, clean(line)
    return None


NOTICES = [
    ("VERIFICATION_REQUIRED", re.compile(r"unusual traffic|not a robot|异常流量|人机身份验证", re.I)),
    ("FLOW_CREDITS_EXHAUSTED", re.compile(
        r"点数不足|积分不足|点数已用完|没有足够的点数|out of credits|not enough credits|insufficient credits", re.I)),
    ("FLOW_IMAGE_QUOTA_EXHAUSTED", re.compile(
        r"今日(?:的)?图片(?:生成)?(?:额度|次数).{0,6}(?:已)?(?:用完|用尽|达到上限)|daily image limit|image quota", re.I)),
    ("FLOW_REFUSED", re.compile(
        r"无法生成|不能生成|违反.{0,8}政策|内容政策|cannot generate|can't generate|policy", re.I)),
    ("FLOW_ERROR", re.compile(
        r"出了点问题|生成失败|发生错误|请稍后再试|something went wrong|failed to generate|try again later", re.I)),
]


# ---- Steps. ----

def press(window, choose, what):
    if not window.press(choose):
        raise Failure("PAGE_CHANGED", f"Flow 页面上找不到或按不动{what}。")


def settle(window, want, seconds, what):
    nodes = wait_for(lambda: (n := window.nodes()) and want(n) and n, seconds)
    if not nodes:
        nodes = window.nodes()
        problem = blocked(nodes)
        if problem:
            raise problem
        shown = modal(nodes)
        if shown:
            raise Failure("CONSENT_REQUIRED", "Flow 弹出了需要本人处理的窗口：" + clean(shown.name))
        raise Failure("PAGE_CHANGED", f"Flow 页面没有出现{what}。")
    return nodes


def clear_overlays(window):
    """Close the release notes and the product tour. Nothing else is ever pressed away."""
    for _ in range(4):
        nodes = window.nodes()
        problem = blocked(nodes)
        if problem:
            raise problem
        choose = changelog(nodes) and changelog or (tour(nodes) and tour)
        if not choose:
            return nodes
        window.press(choose)
        time.sleep(1.2)
    return window.nodes()


def open_project(window):
    """A project of this request's own, so that no older turn of the account's is in the way."""
    settle(window, new_project_button, READY_SECONDS, "项目列表")
    clear_overlays(window)
    press(window, new_project_button, "新建项目")
    nodes = settle(window, lambda n: project_id(n) and prompt_box(n) and generate_button(n),
                   PROJECT_SECONDS, "新项目的提示框")
    clear_overlays(window)
    return project_id(nodes)


def choose_option(window, label, name, what):
    """Pick one radio of a settings group and read back that it took."""
    choose = lambda nodes: option_named(nodes, label, name)
    nodes = window.nodes()
    if not choose(nodes):
        offered = "、".join(n.name for n in group_options(nodes, label)) or "（没有这一项）"
        raise Failure("UNSUPPORTED_SETTING", f"Flow 的{what}里没有 {name}，只有：{offered}。")
    if window.chosen(choose) is True:
        return
    press(window, choose, what)
    if not wait_for(lambda: window.chosen(choose) is True, SETTING_SECONDS):
        raise Failure("UNSUPPORTED_SETTING", f"Flow 的{what}没有切到 {name}。")


def choose_ratio_menu(window, ratio):
    """The picture aspect ratio, which the panel offers as a menu rather than as toggles."""
    trigger = lambda nodes: find(nodes, BUTTON, cls="aspect-ratio-menu-trigger")
    nodes = window.nodes()
    shown = trigger(nodes)
    if not shown:
        raise Failure("UNSUPPORTED_SETTING", "Flow 的图片默认设置里没有宽高比。")
    if shown.name.endswith("：" + ratio) or shown.name.endswith(": " + ratio):
        return
    press(window, trigger, "宽高比")
    item = lambda nodes: next((n for n in nodes if n.type in (RADIO, MENU_ITEM)
                               and has(n, "mat-mdc-menu-item") and n.name.split(" ")[0] == ratio), None)
    if not wait_for(lambda: item(window.nodes()), SETTING_SECONDS):
        raise Failure("UNSUPPORTED_SETTING", f"Flow 的宽高比菜单里没有 {ratio}。")
    press(window, item, "宽高比选项")
    if not wait_for(lambda: (n := trigger(window.nodes())) and n.name.split("：")[-1].split(": ")[-1] == ratio,
                    SETTING_SECONDS):
        raise Failure("UNSUPPORTED_SETTING", f"Flow 的宽高比没有切到 {ratio}。")


def leave_settings(window):
    """Back out of the settings, however this layout nests them."""
    for _ in range(4):
        nodes = window.nodes()
        if prompt_box(nodes) and generate_button(nodes) and not settings_panel(nodes):
            return
        choose = (named(nodes, BUTTON, BACK) and by_name(BUTTON, BACK)) or (named(nodes, BUTTON, CLOSE) and by_name(BUTTON, CLOSE))
        if not choose:
            break
        window.press(choose)
        time.sleep(1)
    settle(window, lambda n: prompt_box(n) and generate_button(n) and not settings_panel(n),
           SETTING_SECONDS, "提示框（关闭设置后）")


def settings_panel(nodes):
    """Anything of the agent settings being open, in either layout."""
    return (find(nodes, WINDOW, cls="agent-settings-popover") or find(nodes, GROUP, cls="settings-nav")
            or find(nodes, TEXT, cls="defaults-title") or find(nodes, BUTTON, cls="video-defaults-row")
            or find(nodes, GROUP, cls="aspect-ratio-toggles"))


def open_settings(window):
    press(window, settings_button, "智能体设置")
    return settle(window, lambda n: find(n, BUTTON, cls="video-defaults-row"), SETTING_SECONDS, "智能体设置面板")


def check_confirmation(window, nodes):
    """The agent must still be set to ask before it spends. This worker never changes that."""
    always = lambda n: option_named(n, "生成前先确认", "始终") \
        or next((x for x in n if x.type == RADIO and x.name.startswith(CONFIRM_ALWAYS)), None)
    if not always(nodes):
        raise Failure("PAGE_CHANGED", "Flow 的智能体设置里找不到“生成前先确认”。")
    if window.chosen(always) is not True:
        raise Failure("FLOW_CONFIRM_OFF",
                      "这个项目的“生成前先确认”不是“始终”，没有确认框就守不住点数上限，未发送。"
                      "请本人在 Flow 的智能体设置里改回“始终”。")


def set_video_defaults(window, request):
    open_settings(window)
    check_confirmation(window, window.nodes())
    press(window, defaults_row("video"), "视频默认设置")
    settle(window, lambda n: group_options(n, "模型"), SETTING_SECONDS, "视频默认设置")
    choose_option(window, "模型", MODELS[request["model"]], "视频模型")
    choose_option(window, "宽高比", request["aspectRatio"], "视频宽高比")
    choose_option(window, "输出数量", f"x{request['count']}", "视频输出数量")
    leave_settings(window)


def set_image_defaults(window, request):
    open_settings(window)
    # A picture is free, so there is nothing here to cap. The setting is checked all the same:
    # it is what makes the agent stop and ask should it decide to make something that does cost.
    check_confirmation(window, window.nodes())
    press(window, defaults_row("image"), "图片默认设置")
    settle(window, lambda n: group_options(n, "模型"), SETTING_SECONDS, "图片默认设置")
    choose_option(window, "模型", IMAGE_MODELS[request["model"]], "图片模型")
    choose_ratio_menu(window, request["aspectRatio"])
    choose_option(window, "输出数量", f"x{request['count']}", "图片输出数量")
    choose_option(window, "分辨率", request["resolution"], "图片分辨率")
    if request.get("thinking"):
        choose_option(window, "思考等级", THINKING[request["thinking"]], "图片思考等级")
    leave_settings(window)


def set_change_defaults(window, request):
    """What has to hold before a piece already made is changed or carried on.

    Only two things are touched: that the agent still asks before it spends — without that
    question there is no cap — and that it makes one output, because the price goes up with
    their number. The aspect ratio is deliberately left alone: the new piece follows the one it
    came from, and this worker has no business changing a setting of the account's over it.
    """
    open_settings(window)
    check_confirmation(window, window.nodes())
    press(window, defaults_row("video"), "视频默认设置")
    settle(window, lambda n: group_options(n, "模型"), SETTING_SECONDS, "视频默认设置")
    choose_option(window, "模型", MODELS[request["model"]], "视频模型")
    choose_option(window, "输出数量", "x1", "视频输出数量")
    leave_settings(window)


def attach_references(window, stage, names):
    """Put the caller's own pictures into the prompt box as material, one after another.

    Flow takes an upload through the ordinary file dialog, the same way AI Studio does, and then
    lists it under 上传的内容; pressing its row puts a chip in the prompt. The row appears before
    the upload has finished, though, so this waits for the name to stop saying 正在上传 — pressing
    it any earlier does nothing — and then makes sure the chip really is in the prompt box, going
    by way of the detail panel's 「添加到提示」 if the row alone did not do it.

    Before the first upload of an account Flow asks the account holder to agree to something about
    the rights to the picture: this worker never answers that, it says no and stops.
    """
    for number, name in enumerate(names, 1):
        before = len(chips(window.nodes()))
        press(window, add_material_button, "在提示框中添加素材")
        if not wait_for(lambda: upload_button(window.nodes()), SETTING_SECONDS):
            raise Failure("PAGE_CHANGED", "Flow 的素材面板里没有“上传媒体”。")
        if not window.pick_file(upload_button, str(stage / name)):
            raise Failure("FLOW_UPLOAD_FAILED", f"第 {number} 张参考图没能交给 Flow 的选文件窗口。")
        stem = name.rsplit(".", 1)[0]
        row, shows = uploaded_asset(stem), previewing(stem)
        arrived = wait_for(lambda: (n := window.nodes()) and (modal(n) or row(n) or len(chips(n)) > before and n),
                           UPLOAD_SECONDS)
        shown = modal(window.nodes())
        if shown:
            # Agreeing to anything is the account holder's to do, so this says no and stops.
            window.press(by_name(BUTTON, CANCEL))
            raise Failure("CONSENT_REQUIRED",
                          "Flow 上传参考图前要本人同意一个窗口，服务不代点，已按取消，未上传："
                          + clean(shown.name))
        if not arrived:
            raise Failure("FLOW_UPLOAD_FAILED", f"第 {number} 张参考图传上去后，Flow 没有把它列出来。")
        attached = lambda: len(chips(window.nodes())) > before
        if not attached():
            press(window, row, f"第 {number} 张参考图")
            # Pressing the row is normally the whole of it, so that is given its own time to take
            # effect first: pressing anything else while it is still on its way would put the same
            # picture in twice.
            if not wait_for(attached, SETTING_SECONDS):
                # It did not, so there is the detail panel's own button — but only once the panel
                # stands open on this very picture and the button is live. Anything else and the
                # picture never went up at all.
                ready = lambda: (n := window.nodes()) and shows(n) \
                    and (b := add_to_prompt_button(n)) is not None and b.enabled
                if not wait_for(lambda: attached() or ready(), ATTACH_SECONDS):
                    raise Failure("FLOW_UPLOAD_FAILED", f"第 {number} 张参考图按下去之后没有反应。")
                # The row may have taken effect after all while that was being waited on, and then
                # there is nothing left to press.
                if not attached() and not window.press(add_to_prompt_button) and not attached():
                    raise Failure("PAGE_CHANGED", "Flow 页面上找不到或按不动详情面板里的“添加到提示”。")
                if not wait_for(attached, SETTING_SECONDS):
                    raise Failure("FLOW_UPLOAD_FAILED", f"第 {number} 张参考图没有进到提示框里。")
    settle(window, lambda n: prompt_box(n) and generate_button(n) and not upload_button(n),
           SETTING_SECONDS, "提示框（关掉素材面板后）")


def sentence(request):
    """What the agent is told. Everything the caller asked for is named, in one plain line."""
    if request["action"] in ("edit", "extend"):
        parts = [f"请使用 {MODELS[request['model']]} 模型"]
        if request["action"] == "edit":
            parts.append("按下面的说明修改提示框里附带的那段视频")
            if request.get("durationSeconds"):
                parts.append(f"改出来的新片 {request['durationSeconds']} 秒")
        else:
            parts.append(f"把提示框里附带的那段视频在结尾延长 {request['durationSeconds']} 秒")
        # No resolution is named: changing a piece, the agent neither reads one back nor goes by
        # one — asked plainly for 360p it still quoted the 720p price (2026-12-26). The picture
        # size is Flow's to pick here, and the cap is what the quoted price has to fit under.
        return "，".join(parts) + "。说明：" + request["prompt"].strip()
    if request["action"] == "image":
        parts = [f"请使用 {IMAGE_MODELS[request['model']]} 模型",
                 f"生成 {request['count']} 张 {request['aspectRatio']}、{request['resolution']} 的图片"]
    else:
        parts = [f"请使用 {MODELS[request['model']]} 模型",
                 f"生成 {request['count']} 段 {request['aspectRatio']} 的视频"]
        if request.get("durationSeconds"):
            parts.append(f"每段 {request['durationSeconds']} 秒")
        if request.get("resolution"):
            parts.append(f"分辨率 {request['resolution']}")
    if request.get("frameMode"):
        roles = "第1张图作为首帧" + ("、第2张图作为尾帧" if request["frameMode"] == "firstLast" else "")
        parts.append(f"按附件顺序使用帧模式，{roles}，无法使用就停止。"
                     "请先用一行纯文本复述模型、比例、时长、分辨率和帧位置，"
                     "然后直接发起视频生成工具的正式花点确认，费用以系统确认框为准")
    elif request.get("referenceFiles"):
        if request["model"] == "veo-3.1-lite":
            parts.append("每段 8 秒，请在报价前复述时长和参考图用途")
        parts.append(f"以提示框里附带的 {len(request['referenceFiles'])} 张图片为参考")
    return "，".join(parts) + "。内容：" + request["prompt"].strip()


class NotTheAgent:
    """The lines of the conversation that are not the agent answering this request.

    Those are the ones the page already held, and the request itself: Flow shows what was typed
    back as a line of its own, and that line names every setting and carries the caller's prompt
    word for word. Taken for the agent's answer it would confirm any request, price a generation
    from a sentence inside the prompt, or read a prompt that mentions a policy as a refusal. The
    exact lines are matched, and so is any line carrying the prompt, in case a layout wraps or
    trims what it shows.
    """

    def __init__(self, held, said, prompt):
        self.lines = frozenset(held) | {said.strip(), clean(said)} \
            | {line.strip() for line in said.splitlines() if line.strip()}
        self.prompt = [part for part in (prompt or "").strip().splitlines() if len(part.strip()) >= 12]

    def __contains__(self, line):
        return line in self.lines or any(part.strip() in line for part in self.prompt)


def enter_prompt(window, text):
    box = prompt_box
    window.fill(text, box)
    if not wait_for(lambda: window.filled(box).strip() == text.strip(), 10):
        raise Failure("PAGE_CHANGED", "提示词没有完整填进 Flow 的输入框。")


def wants(request):
    """The words the agent's own summary has to contain for this to be the right request."""
    needed = [MODELS[request["model"]]]
    # A piece being changed keeps the shape of the one it came from, so there is no ratio to name.
    if request.get("aspectRatio"):
        needed.append(request["aspectRatio"])
    if request.get("durationSeconds"):
        needed.append(f"{request['durationSeconds']} 秒")
    if request.get("resolution"):
        needed.append(request["resolution"])
    return needed


def says(line, word):
    """Whether the line really names this word, and not the tail of a longer number: "13 秒"
    holds "3 秒", and a 13-second video is not a 3-second one."""
    if word.endswith(" 秒"):
        return re.search(r"(?<![\d.])" + word.split()[0] + r"\s*(?:秒|s(?:ec(?:ond)?s?)?\b)", line, re.I) is not None
    return re.search(r"(?<![0-9A-Za-z])" + re.escape(word) + r"(?![0-9A-Za-z])", line, re.I) is not None


def approval_dialog(nodes):
    """Bind the final line to exactly one active set of one-time approval options."""
    rows = option_rows(nodes)
    if (not awaiting_choice(nodes) or len(rows) not in (2, 3)
            or rows[0].name not in APPROVE or rows[-1].name not in REJECT
            or (len(rows) == 3 and rows[1].name not in ALWAYS)
            or not rows[0].enabled or any(has(row, "selected") for row in rows)):
        return None
    chat = chat_slice(nodes)
    index = next((i for i, node in enumerate(chat) if node is rows[0]), None)
    if index is None:
        return None
    lines = turn_text(chat[:index])
    # Some accessibility trees repeat each radio's own label as a child text.
    if not lines or any(line not in (*APPROVE, *ALWAYS, *REJECT) for line in turn_text(chat[index:])):
        return None
    return lines, rows


def quote(window, nodes, before, unread, upscale=False):
    dialog = approval_dialog(nodes)
    if dialog:
        lines, _ = dialog
        if lines[-1] not in before:
            current = [line for line in lines if line not in before]
            price = total(current, upscale)
            if price is not None:
                return dialog, current, price
    turn_down(window)
    raise Failure("FLOW_COST_UNCLEAR", "确认选项前没有明确、唯一的本次总价，未批准。请在 Flow 核对报价。", unread)


def approve(window, dialog, announce):
    # window.press resolves its node against a fresh tree. Check that exact
    # tree before announcing submission or allowing a click.
    def choose(nodes):
        current = approval_dialog(nodes)
        if current != dialog:
            return None
        announce()
        return current[1][0]
    press(window, choose, "刚核对过报价的批准选项，请检查页面是否变化")


def confirm_video(window, request, announce, before, unread="notStarted"):
    """Read the agent's summary and its credit question, then approve or turn it down.

    `unread` is what a turn whose price could not be read is to be called. Asking the agent, a
    press that draws no question has spent nothing, so it is 「notStarted」. Changing a piece
    already made, the words were typed into a box found on the page, and a page that then says
    nothing is exactly the page where that box might have been the editor's own, which spends
    at once: there the caller is told the outcome is unknown and the piece read back.
    """
    def ready():
        nodes = window.nodes()
        seen = failure_notice(nodes, before)
        if seen and seen[0] == "VERIFICATION_REQUIRED":
            raise Failure(seen[0], seen[1], unread)
        if awaiting_choice(nodes):
            return nodes
        if seen:
            raise Failure(seen[0], seen[1], "notStarted")
        return None
    nodes = wait_for(ready, CONFIRM_SECONDS)
    if not nodes:
        nodes = window.nodes()
        if all(line in before for line in turn_text(nodes)):
            raise Failure("PAGE_CHANGED", "按下开始生成后，Flow 没有回话。", unread)
        raise Failure("FLOW_NO_CONFIRMATION",
                      "Flow 没有弹出花点确认，为免误扣没有继续：" + clean(" ".join(turn_text(nodes)[-2:])),
                      unread)

    # `before` holds this worker's own words as well as the lines that were already there, so
    # what is left is the agent's answer. The page shows back what was typed, and that names
    # every setting and carries the caller's prompt: read as the agent's own, it would agree
    # with any request, and a prompt that says "1 credit" would set the price.
    dialog, lines, credits = quote(window, nodes, before, unread)
    question = lines[-1]
    summary = (" ".join(lines[:-1]) if request.get("referenceFiles")
               else next((line for line in reversed(lines[:-1]) if len(line) > 6), ""))
    pieces = PIECES.search(question)
    count = int(pieces.group(1) or pieces.group(2)) if pieces else None

    # The older layout often asks the credit question and nothing else: there is no restatement
    # of its own to check against, and the request read back is not one. The settings that could
    # be checked that way are the ones already set in the agent's own panel and read back from
    # it, and what is left — the length and the resolution — moves the price, which the question
    # does state and `maxCredits` does cap. So a restatement is checked when there is one, and
    # its absence is reported rather than filled in with this worker's own words.
    missing = [word for word in wants(request) if not says(summary, word)] if summary else []
    # Said and wrong is a mismatch; left unsaid matters when more than one piece is being paid
    # for, because then the price moves with it.
    if count != request["count"] and (count is not None or request["count"] > 1):
        missing.append(f"{request['count']} 个输出（它说 {count if count is not None else '没说'}）")
    if request.get("referenceFiles") and not confirms_material(summary, request):
        turn_down(window)
        raise Failure("FLOW_PARAMS_MISMATCH", "智能体未明确确认参考图用途、帧位置或时长，未批准花点。请在 Flow 网页指定素材。")
    if missing:
        turn_down(window)
        raise Failure("FLOW_PARAMS_MISMATCH",
                      "Flow 复述的参数和请求对不上（缺 " + "、".join(missing) + "），没有批准，未花点。它说：" + clean(summary or question))
    if credits > request["maxCredits"]:
        turn_down(window)
        raise Failure("FLOW_COST_TOO_HIGH",
                      f"Flow 说这次要花 {credits} 点，超过本次上限 {request['maxCredits']} 点，没有批准，未花点。")

    approve(window, dialog, announce)
    if not wait_for(lambda: not awaiting_choice(window.nodes()), 20):
        raise Failure("FLOW_UNCONFIRMED", "按了批准，但确认框没有关上。", "unknown")
    return credits, summary, question


def turn_down(window):
    """Say no to the credit question. Nothing is spent; a failure here changes nothing either."""
    with suppress(Exception):
        if window.press(by_name(RADIO, REJECT)):
            wait_for(lambda: not awaiting_choice(window.nodes()), 15)


def await_media(window, request, before, ready, started, spent=True):
    """Wait until the turn is over and the outputs are there.

    `spent` says a credit question has already been read and answered. A picture is free and asks
    none; one appearing all the same means the agent has gone off to do something that is not the
    picture that was asked for, and nothing here has read a price or a cap. It is turned down.
    """
    def done():
        nodes = window.nodes()
        if not spent and awaiting_choice(nodes):
            turn_down(window)
            raise Failure("FLOW_UNEXPECTED_COST",
                          "作图不该花点，Flow 却问起了点数，已按拒绝，未花点。"
                          + clean(" ".join(line for line in turn_text(nodes) if line not in before)[:300]))
        if len(ready(nodes)) >= request["count"] and generate_button(nodes) and not stop_button(nodes) \
                and not thinking(nodes):
            return nodes
        seen = failure_notice(nodes, before)
        if seen:
            raise Failure(seen[0], seen[1], "completed")
        return None
    nodes = wait_for(done, GENERATE_SECONDS)
    if not nodes:
        nodes = window.nodes()
        if len(ready(nodes)) >= request["count"]:
            return nodes, time.monotonic() - started
        raise Failure("FLOW_TIMEOUT", "Flow 到时限还没有生成完，成品可能稍后才出现在这个项目里。", "unknown")
    return nodes, time.monotonic() - started


def in_editor(nodes):
    return bool(media_id(nodes)) and named(nodes, BUTTON, DOWNLOAD) is not None


def library_tiles(nodes):
    """Every piece the project holds, in the order it made them.

    A project is created for one request, so its library is that request's work. Both layouts
    lay the library out the same way, while the conversation itself differs, so the pieces are
    taken from here rather than from the turn.
    """
    start = next((i for i, n in enumerate(nodes) if has(n, "tiles-container")), None)
    if start is None:
        return []
    tiles = []
    for node in nodes[start + 1:]:
        if has(node, "scroll-viewport") or has(node, "feed-scroller") or has(node, "ProseMirror"):
            break  # the conversation beside or below the library
        if node.type == GROUP and has(node, "mat-context-menu-trigger"):
            tiles.append(node)
    return tiles


def library_button(nodes):
    return find(nodes, LINK, cls="library-nav-item")


def history_steps(nodes):
    """How many steps the editor's own history shows for the piece it has open.

    Flow does not save a rewritten or carried-on piece beside the old one: it keeps the same
    piece and adds a step, and the library tile then says 「2 个版本」. So one more step than
    before is how this worker knows the change really landed on this piece.
    """
    return sum(1 for n in nodes if has(n, "history-step"))


def back_button(nodes):
    """The editor's own back arrow. It is named for what it does and has no class of its own."""
    return next((n for n in nodes if n.type == BUTTON
                 and ("返回" in n.name or re.match(r"back\b", n.name.strip(), re.I))), None)


def open_library(window):
    """Show the project's library, which the newer layout keeps on a page of its own."""
    if library_tiles(window.nodes()):
        return
    press(window, library_button, "项目的媒体库")
    if not wait_for(lambda: library_tiles(window.nodes()), EDITOR_SECONDS):
        raise Failure("DOWNLOAD_FAILED", "Flow 的项目里没有列出成品。", "completed")


def open_piece(window, index):
    """Open one piece of the project in its editor and return the page there.

    The library fills in a moment after it is shown, and a press while it is being laid out
    does nothing, so both are waited for.
    """
    open_library(window)
    choose = lambda nodes: next(iter(library_tiles(nodes)[index:index + 1]), None)
    if not wait_for(lambda: choose(window.nodes()), EDITOR_SECONDS):
        raise Failure("DOWNLOAD_FAILED",
                      f"Flow 的项目里只列出了 {index} 件成品，其余的留在了这个项目里。", "completed")
    for _ in range(3):
        if window.press(choose):
            page = wait_for(lambda: (n := window.nodes()) and in_editor(n) and n, EDITOR_SECONDS)
            if page:
                return page
        time.sleep(1.5)
    raise Failure("DOWNLOAD_FAILED", "没能打开成品的编辑器。", "completed")


def leave_editor(window):
    """Back to the library, for the next piece."""
    press(window, back_button, "编辑器的返回按钮")
    if not wait_for(lambda: library_tiles(window.nodes()), EDITOR_SECONDS):
        raise Failure("DOWNLOAD_FAILED", "从编辑器返回后没能再看到项目里的成品。", "completed")


def editor_facts(nodes):
    """What the editor shows about this piece: its resolution and its length."""
    facts = {}
    for index, node in enumerate(nodes):
        if node.type == TEXT and re.fullmatch(r"\d{3,4}[Pp]", node.name.strip()):
            facts["resolutionShown"] = node.name.strip()
        if node.type == TEXT and node.name.strip().startswith(("总时长", "Total")):
            after = next((n.name.strip() for n in nodes[index + 1:index + 3]
                          if n.type == TEXT and DURATION_SHOWN.fullmatch(n.name.strip())), None)
            if after:
                facts["durationShown"] = after
    return facts


def download(window, downloads, stage, name):
    """Save the piece the editor is showing at its original size, under a name of our own."""
    before = set(downloads.iterdir())

    def arrived():
        for file in set(downloads.iterdir()) - before:
            if file.suffix.lower() in (".mp4", ".png", ".jpg", ".jpeg", ".webp") and file.stat().st_size > 0:
                return file
        return None

    press(window, by_name(BUTTON, DOWNLOAD), "下载媒体内容")
    original = lambda nodes: next((n for n in nodes if n.type in (MENU_ITEM, RADIO)
                                   and has(n, "mat-mdc-menu-item")
                                   and ("原始" in n.name or re.search(r"\boriginal\b", n.name, re.I))), None)
    if not wait_for(lambda: original(window.nodes()), 15):
        raise Failure("DOWNLOAD_FAILED", "Flow 的下载菜单里没有原始尺寸这一项。", "completed")
    press(window, original, "原始尺寸")
    file = wait_for(lambda: quietly(arrived), DOWNLOAD_SECONDS, every=.5)
    if not file:
        raise Failure("DOWNLOAD_FAILED", "Flow 的成品没有下载下来。", "completed")
    data = file.read_bytes()
    saved = name + file.suffix.lower()
    (stage / saved).write_bytes(data)
    with suppress(OSError):
        file.unlink()
    return dict(name=saved, sizeBytes=len(data), sha256=hashlib.sha256(data).hexdigest())


def quietly(check):
    with suppress(OSError):  # still being written or renamed
        return check()
    return None


def allow_repeat_downloads(profile):
    """Let a page here save more than one file without being asked.

    Chrome asks before a page's second download onwards, and nobody is watching this window to
    answer, so every piece after the first would be refused in silence. Only this account's own
    dedicated profile is touched, and only while its browser is closed: it writes its settings
    back when it ends.
    """
    file = profile / "Default" / "Preferences"
    try:
        settings = json.loads(file.read_text(encoding="utf-8"))
        values = settings.setdefault("profile", {}).setdefault("default_content_setting_values", {})
        if values.get("automatic_downloads") == 1:
            return
        values["automatic_downloads"] = 1  # 1 = allow, Chrome's own numbering
        temporary = file.with_name("Preferences.flow")
        temporary.write_text(json.dumps(settings, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        os.replace(temporary, file)
    except (OSError, ValueError, AttributeError):
        raise Failure("INVALID_PROFILE", "没能让专用浏览器连续保存成品。") from None


# ---- Making a finished piece larger. ----

def pick_upscale(offers, wanted):
    """The enlargement to take: the one asked for, or the cheapest, smallest one on offer.

    One whose price cannot be read is never chosen on its own.
    """
    if wanted is None:
        priced = [offer for offer in offers if offer[1] is not None]
        if not priced:
            return None
        return min(priced, key=lambda offer: (offer[1], UPSCALES.index(offer[0]) if offer[0] in UPSCALES else 9))
    return next((offer for offer in offers if offer[0].lower() == wanted.lower()), None)


def enlarge(window, request, announce, stage, downloads):
    """Read what the piece's download menu offers, take the one asked for, save the file."""
    nodes = settle(window, in_editor, READY_SECONDS, "这件作品的编辑器")
    clear_overlays(window)
    nodes = window.nodes()
    if media_id(nodes) != request["mediaId"] or project_id(nodes) != request["projectId"]:
        raise Failure("PAGE_CHANGED", "Flow 打开的不是请求里的那件作品，没有继续。")
    facts = editor_facts(nodes)
    # A choice already waiting here is not this request's: the question answered after the press
    # is told apart from the agent's own only by there being nothing pending before it.
    if awaiting_choice(nodes):
        raise Failure("PAGE_CHANGED", "这件作品的编辑器里还挂着一个没答的问题，没有按下放大，未花点。")
    press(window, by_name(BUTTON, DOWNLOAD), "下载媒体内容")
    if not wait_for(lambda: menu_items(window.nodes()), SETTING_SECONDS):
        raise Failure("PAGE_CHANGED", "Flow 的下载菜单没有打开。")
    offers = upscale_offers(window.nodes())
    wanted = request.get("resolution")
    if not offers:
        raise Failure("UNSUPPORTED_SETTING",
                      "Flow 没有给这件作品任何高清重塑的档位，只给了："
                      + "、".join(clean(n.name) for n in menu_items(window.nodes())))
    shown = "、".join(f"{size}（{'点数看不懂' if credits is None else f'{credits} 点'}）"
                     for size, credits, _ in offers)
    chosen = pick_upscale(offers, wanted)
    if not chosen:
        raise Failure("UNSUPPORTED_SETTING" if wanted else "FLOW_COST_UNCLEAR",
                      (f"Flow 给这件作品的高清重塑档位里没有 {wanted}，只有：{shown}" if wanted
                       else f"Flow 给的高清重塑档位都读不出要花多少点，没有按，未花点：{shown}"))
    size, credits, label = chosen
    if credits is None:
        raise Failure("FLOW_COST_UNCLEAR",
                      f"Flow 说放大到 {size} 要花点数，但读不出是多少，没有按，未花点：{label}")
    if credits > request["maxCredits"]:
        raise Failure("FLOW_COST_TOO_HIGH",
                      f"Flow 说放大到 {size} 要花 {credits} 点，超过本次上限 {request['maxCredits']} 点，没有按，未花点。")
    if credits:
        announce()
    started = time.monotonic()
    press(window, lambda n: next((x for x in menu_items(n) if clean(x.name) == label), None), f"{size} 高清重塑")
    # A question asked after the press is answered the same way as the agent's own.
    if wait_for(lambda: awaiting_choice(window.nodes()), 8):
        dialog, _, said = quote(window, window.nodes(), turn_text(nodes), "unknown", upscale=True)
        if said > request["maxCredits"]:
            turn_down(window)
            raise Failure("FLOW_COST_TOO_HIGH",
                          f"Flow 又说这次要 {said} 点，超过本次上限 {request['maxCredits']} 点，没有批准，未花点。")
        if said != credits:
            turn_down(window)
            raise Failure("FLOW_COST_UNCLEAR", "确认总价和放大菜单价格不同，未批准。请在 Flow 核对。", "unknown")
        approve(window, dialog, announce)
    saved = wait_for(lambda: quietly(lambda: arrived_file(downloads)), UPSCALE_SECONDS, every=1)
    if not saved:
        raise Failure("FLOW_TIMEOUT", "Flow 到时限还没有做完高清重塑，点可能已经扣了。", "unknown" if credits else "notStarted")
    data = saved.read_bytes()
    name = f"flow-upscale-{size.lower()}{saved.suffix.lower()}"
    (stage / name).write_bytes(data)
    with suppress(OSError):
        saved.unlink()
    return dict(projectId=request["projectId"], count=1, resolution=size, creditsQuoted=credits,
                confirmText=label, generationSeconds=round(time.monotonic() - started, 1),
                files=[dict(name=name, sizeBytes=len(data), sha256=hashlib.sha256(data).hexdigest())],
                pieces=[dict(mediaId=request["mediaId"], **facts)])


def arrived_file(downloads):
    for file in downloads.iterdir():
        if file.suffix.lower() == ".mp4" and file.stat().st_size > 0:
            return file
    return None


# ---- Changing a finished piece: rewriting it, or carrying it on. ----

def left_the_editor(nodes):
    """Make sure the piece's own editor is gone before a single word is typed.

    「Edit in chat」 is expected to take the whole page to a conversation of the project. Where it
    does not — a layout nobody has seen, or a press that did nothing — the editor stays, and the
    first prompt box found is then the editor's own, which spends the moment it is used and asks
    nothing. Three things have to agree that the editor is behind us: no piece open with its
    download button, no 「Edit in chat」 left to press, and one prompt box, not two.
    """
    boxes = len(prompt_boxes(nodes))
    if in_editor(nodes) or edit_in_chat_button(nodes) is not None or boxes != 1:
        raise Failure("PAGE_CHANGED",
                      "按了「在对话中编辑」之后还停在这件作品的编辑器上"
                      f"（页面上有 {boxes} 个提示框），怕写进编辑器自己那个一按就扣点的框，"
                      "没有发送，未花点。")


def change(window, request, announce, stage, downloads):
    """Hand the piece to the project's agent and ask for a new one made out of it.

    The editor has two ways of its own to do this — the prompt box under the picture and the
    「延续镜头」 mode — and both start spending the moment they are used, with no question asked.
    「Edit in chat」 is the third, and it is the one taken here: it opens a conversation of the
    project with this very clip standing in the prompt box, and from there the agent restates the
    request and asks "要消耗 N 个点数…" exactly as it does for a new video.

    What comes back is not a second piece: Flow keeps the piece and gives it another version, so
    the old one stays reachable in the editor's history while the number stays the same.
    """
    nodes = settle(window, in_editor, READY_SECONDS, "这件作品的编辑器")
    clear_overlays(window)
    nodes = window.nodes()
    if media_id(nodes) != request["mediaId"] or project_id(nodes) != request["projectId"]:
        raise Failure("PAGE_CHANGED", "Flow 打开的不是请求里的那件作品，没有继续。")
    # The history is what says afterwards that the change landed on this piece, and it is drawn a
    # moment after the editor itself. Read too early it reads nothing, and nothing would then be
    # worth comparing against; so it is waited for, and a piece without one is not sent at all.
    steps = wait_for(lambda: history_steps(window.nodes()), EDITOR_SECONDS)
    if not steps:
        raise Failure("PAGE_CHANGED",
                      "这件作品的编辑器里读不到历史记录，改完就分不清有没有多出一步，没有发送，未花点。")
    nodes = window.nodes()
    source = dict(mediaId=request["mediaId"], steps=steps, **editor_facts(nodes))
    # A question already waiting here belongs to an older turn; answering it would be approving
    # somebody else's spending.
    if awaiting_choice(nodes):
        raise Failure("PAGE_CHANGED", "这件作品的编辑器里还挂着一个没答的问题，没有继续，未花点。")
    press(window, edit_in_chat_button, "把这段视频交给对话的按钮")
    settle(window, lambda n: prompt_box(n) and generate_button(n) and chips(n),
           PROJECT_SECONDS, "带着这段视频的新对话")
    set_change_defaults(window, request)
    nodes = window.nodes()
    if not chips(nodes):
        raise Failure("PAGE_CHANGED", "翻过智能体设置之后，那段视频不在提示框里了，没有发送，未花点。")
    left_the_editor(nodes)

    said = sentence(request)
    before = NotTheAgent(turn_text(nodes), said, request["prompt"])
    enter_prompt(window, said)
    started = time.monotonic()
    press(window, generate_button, "开始生成")
    credits, summary, question = confirm_video(window, request, announce, before, unread="unknown")
    nodes, seconds = await_media(window, request, before, video_ready, started)

    result = dict(projectId=request["projectId"], count=1, creditsQuoted=credits,
                  agentSummary=clean(summary), confirmText=clean(question),
                  generationSeconds=round(seconds, 1))
    charged = receipt_credits(nodes)
    if charged is not None:
        result["creditsReceipt"] = charged
    result.update(collect_change(window, request, source, downloads, stage))
    return result


def collect_change(window, request, source, downloads, stage):
    """Open the piece again and save what the turn made of it.

    Flow keeps the changed piece under its own number — the library goes on showing one tile,
    now marked 「2 个版本」 — so what is saved is that piece, read back out of its own editor.
    The still in the conversation is no way in: it carries no pattern that can be pressed.
    """
    where = f"项目 {request['projectId']} 的作品 {source['mediaId']}"
    page = open_piece_by_id(window, source["mediaId"])
    if not page:
        raise Failure("DOWNLOAD_FAILED", f"改完之后没能在这个项目里重新打开{where}。", "completed")
    # The history grows a moment after the editor is drawn, so one step more is waited for rather
    # than read once. Not seeing it is not the same as it not having happened: the credits are
    # gone either way, and which version the editor is showing is then unknown, so nothing is
    # downloaded and the caller is given both numbers to read the piece back by.
    grown = wait_for(lambda: (n := window.nodes()) and in_editor(n)
                     and history_steps(n) > source["steps"] and n, EDITOR_SECONDS)
    if not grown:
        raise Failure("FLOW_UNCONFIRMED",
                      f"改完之后{where}的历史记录没有多出一步，分不清编辑器现在显示的是哪一版，"
                      "没有下载。点可能已经扣了，按这两个编号只读回读再定。", "unknown")
    page = grown
    name = f"flow-{request['action']}-1"
    return dict(files=[download(window, downloads, stage, name)],
                pieces=[dict(mediaId=source["mediaId"], **editor_facts(page))],
                sourceMediaId=source["mediaId"], versions=history_steps(page),
                sourceDurationShown=source.get("durationShown"))


def open_piece_by_id(window, media):
    """The editor of one named piece of this project, found by walking the library.

    There is no way to put an address in: the window is opened once, at the piece, and a turn of
    the agent leaves it in the conversation. So the library is opened and its tiles are tried in
    turn until the address says the right piece — every one of them, however many the project
    holds, because the piece being looked for is the one the credits were spent on. Opening a
    tile goes through `open_piece`, which waits for the library to be laid out and tries again:
    a press that lands while it is still moving does nothing at all.
    """
    open_library(window)
    index = 0
    while index < len(library_tiles(window.nodes())):
        page = open_piece(window, index)
        if media_id(page) == media:
            return page
        leave_editor(window)
        index += 1
    return None


# ---- One request. ----

def handle(request, announce):
    check(request)
    vault = Vault(request["accountId"])
    stage = Path(request["stagingDir"])
    downloads = stage / "downloads"
    downloads.mkdir(exist_ok=True)
    # Everything done to a piece already made starts in that piece's own editor.
    on_piece = request["action"] in ("upscale", "edit", "extend")
    start = f"{HOME}project/{request['projectId']}/edit/{request['mediaId']}" if on_piece else HOME
    with vault.locked():
        exe, profile = browser.browser_profile(vault)
        browser.require_closed(exe, profile)
        allow_repeat_downloads(profile)
        with opened(exe, profile, start, downloads) as window:
            if request["action"] == "upscale":
                return enlarge(window, request, announce, stage, downloads)
            if on_piece:
                return change(window, request, announce, stage, downloads)
            return produce(window, request, announce, stage, downloads)


def check_material(nodes, request):
    if (media_id(nodes) or edit_in_chat_button(nodes) or len(prompt_boxes(nodes)) != 1
            or len(chips(nodes)) != len(request["referenceFiles"])):
        raise Failure("FLOW_UPLOAD_FAILED", "无法核对对话框和附图数量，未发送。请检查 Flow 的素材面板和编辑器。")


def produce(window, request, announce, stage, downloads):
    video = request["action"] == "video"
    project = open_project(window)
    (set_video_defaults if video else set_image_defaults)(window, request)
    if request.get("referenceFiles"):
        attach_references(window, stage, request["referenceFiles"])
        check_material(window.nodes(), request)
    said = sentence(request)
    before = NotTheAgent(turn_text(window.nodes()), said, request["prompt"])
    enter_prompt(window, said)
    if request.get("referenceFiles"):
        check_material(window.nodes(), request)
    started = time.monotonic()
    if not video:
        announce()  # a picture starts at once: it spends from the daily picture allowance
    press(window, generate_button, "开始生成")

    result = dict(projectId=project, count=request["count"])
    if video:
        credits, summary, question = confirm_video(window, request, announce, before)
        result.update(creditsQuoted=credits, agentSummary=clean(summary), confirmText=clean(question))

    nodes, seconds = await_media(window, request, before, video_ready if video else image_outputs,
                                 started, spent=video)
    result["generationSeconds"] = round(seconds, 1)
    charged = receipt_credits(nodes)
    if charged is not None:
        result["creditsReceipt"] = charged

    outputs = collect(window, request, downloads, stage)
    if not video and request.get("referenceFiles"):
        # An upload may be present in the library before the new picture arrives.
        if any(hashlib.sha256((stage / name).read_bytes()).hexdigest() == outputs["files"][0]["sha256"]
               for name in request["referenceFiles"]):
            raise Failure("DOWNLOAD_FAILED", "取到的图片和参考图相同，请在 Flow 项目中核对成品，不要重发。", "unknown")
    result.update(outputs)
    return result


def collect(window, request, downloads, stage):
    """Open each piece of the project in its editor, note what it says and save the file."""
    kind = "video" if request["action"] == "video" else "image"
    files, pieces = [], []
    for index in range(request["count"]):
        if index:
            leave_editor(window)
        page = open_piece(window, index)
        pieces.append(dict(mediaId=media_id(page), **editor_facts(page)))
        files.append(download(window, downloads, stage, f"flow-{kind}-{index + 1}"))
    return dict(files=files, pieces=pieces)


UUID = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.I)


def check(request):
    """Only a request this worker can carry out exactly as it reads."""
    def bad():
        raise Failure("INVALID_REQUEST", "Invalid Flow request.")
    if not isinstance(request, dict) or request.get("action") not in ("video", "image", "upscale", "edit", "extend"):
        bad()
    if not valid(request.get("stagingDir")) or not Path(request["stagingDir"]).is_dir():
        bad()
    if "referenceFiles" in request and request["action"] not in ("image", "video"):
        bad()
    if "frameMode" in request:
        mode = request["frameMode"]
        if (request["action"] != "video" or mode not in ("first", "firstLast")
                or not isinstance(request.get("referenceFiles"), list)
                or len(request["referenceFiles"]) != (1 if mode == "first" else 2)):
            bad()
    if request["action"] in ("upscale", "edit", "extend"):
        for name in ("projectId", "mediaId"):
            if not valid(request.get(name)) or not UUID.fullmatch(request[name]):
                bad()
    if request["action"] == "upscale":
        if request.get("resolution") not in (None, *UPSCALES):
            bad()
        if type(request.get("maxCredits")) is not int or not 0 <= request["maxCredits"] <= 2000:
            bad()
        return
    if request["action"] in ("edit", "extend"):
        if not valid(request.get("prompt")) or request.get("count") != 1:
            bad()
        if request.get("model") not in CHANGE_MODELS:
            bad()
        # Neither of these reaches the page for a change, so neither is accepted here.
        if request.get("aspectRatio") is not None or request.get("resolution") is not None:
            bad()
        seconds = request.get("durationSeconds")
        if request["action"] == "extend":
            if type(seconds) is not int or seconds not in EXTEND_SECONDS:
                bad()
        elif seconds is not None and (type(seconds) is not int or not 3 <= seconds <= 15):
            bad()
        if type(request.get("maxCredits")) is not int or not 1 <= request["maxCredits"] <= 2000:
            bad()
        return
    if not valid(request.get("prompt")):
        bad()
    files = request.get("referenceFiles")
    if files is not None:
        if not isinstance(files, list) or not 0 < len(files) <= MAX_REFERENCES:
            bad()
        for name in files:
            if not valid(name) or Path(name).name != name or not name.lower().endswith(REFERENCE_TYPES) \
                    or not (Path(request["stagingDir"]) / name).is_file():
                bad()
    if request["action"] == "video":
        if request.get("count") not in (1, 2, 3, 4):
            bad()
        if request.get("model") not in MODELS or request.get("aspectRatio") not in RATIOS:
            bad()
        if request.get("resolution") not in (None, *RESOLUTIONS):
            bad()
        seconds = request.get("durationSeconds")
        if seconds is not None and (type(seconds) is not int or not 3 <= seconds <= 15):
            bad()
        if type(request.get("maxCredits")) is not int or not 1 <= request["maxCredits"] <= 2000:
            bad()
    else:
        # One picture at a time in this first round: the picture editor has no strip of pieces
        # to walk, so more than one could not be taken off the page.
        if request.get("count") != 1:
            bad()
        if request.get("model") not in IMAGE_MODELS or request.get("aspectRatio") not in IMAGE_RATIOS:
            bad()
        if request.get("resolution") not in IMAGE_RESOLUTIONS or request.get("thinking") not in (None, *THINKING):
            bad()


def process(request, announce=lambda: None, work=None):
    try:
        return {"ok": True, "result": (work or handle)(request, announce)}
    except Failure as exc:
        return {"ok": False, "error": exc.error}
    except Exception:
        return {"ok": False, "error": Failure("WORKER_ERROR", "Flow worker failed.").error}


def main(work=None):
    # Third-party code must not write into the reply.
    out = os.dup(1)
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    try:
        request = json.loads(sys.stdin.buffer.readline().decode("utf-8"))
    except Exception:
        request = None
    reply = process(request, lambda: os.write(out, b'{"event":"submitted"}\n'), work)
    with os.fdopen(out, "wb") as stream:
        stream.write(json.dumps(reply, ensure_ascii=False).encode() + b"\n")


if __name__ == "__main__":
    main()
