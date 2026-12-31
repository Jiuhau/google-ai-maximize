"""Guided, optional connection of Google Tasks to one account's Gemini.

The owner does the consenting in the account's own dedicated browser. This script opens
the page beside a local explanation, waits for the window to close, then reads the same
page headlessly. Nothing is sent to Gemini and no generation quota is used.
"""

import argparse
import asyncio
import json
import re
import sys
import time
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from dedicated_browser import OwnerSignal, browser_profile, closing_step, collect, launch, owned_processes, quit_browser
from vault import Failure, Vault

TASKS_PAGE = "https://gemini.google.com/customize/connectors/connector_google_tasks"
OPEN_WAIT, CLOSE_WAIT, PAGE_WAIT, POLL = 20, 30 * 60, 25, 1.0
# Button labels as the page words them, Chinese or English. "Connect" is followed by the
# quoted app name in the accessible label.
CONNECT = re.compile(r"^(?:关联|連結|连接|connect)\s*[“\"']?\s*Google Tasks", re.IGNORECASE)
DISCONNECT = re.compile(r"^(?:取消关联|取消連結|解除关联|断开|disconnect|unlink)", re.IGNORECASE)
LABELS = """JSON.stringify([location.href, [...document.querySelectorAll('button,[role=button],[role=switch]')]
  .map(b => (b.getAttribute('aria-label') || b.innerText || '').trim()).filter(Boolean)])"""

GUIDE = """<!doctype html><meta charset="utf-8"><title>关联 Google Tasks（可选）</title>
<body style="font:16px/1.7 system-ui;max-width:46em;margin:3em auto;padding:0 1em">
<h1>关联 Google Tasks（可选）</h1>
<p>账号别名：<b>{account}</b>。只有要让 AI 在 Gemini 里建提醒 / 计划任务时才需要。</p>
<p><b>请先看清授权范围，再决定是否关联：</b></p>
<ul>
<li>授权框的标题是「要将 Google Workspace 关联到 Gemini 吗？」，授权的是<b>整套 Google Workspace</b>
（邮件、云端硬盘、日历、文档、Keep、Tasks 等），不能只选 Tasks。</li>
<li>Gemini 与 Workspace 之间会共享邮件、文件、活动、设备信息、对话、位置等数据。</li>
<li>Google 写明会对数据进行<b>人工审核</b>，并可能用于改进服务、<b>训练生成式 AI 模型</b>。</li>
<li>以后可以随时在 Gemini 设置里取消关联。</li>
</ul>
<p>是否关联由你自己决定。<b>不关联只影响这个账号建提醒</b>，其他工具照常使用。</p>
<h2>怎么做</h2>
<ol>
<li>切到旁边的 Gemini 标签页（或<a href="{page}">点这里打开</a>）。要求登录就先登录这个账号。</li>
<li>确认页面右上角的账号是你想关联的那个。</li>
<li>点 Google Tasks 的「关联」，看完授权框，同意就点「关联」，不同意就点「取消」。</li>
<li><b>{closing}</b>，回到终端看核验结果。</li>
</ol>
<p>手动路径：左侧「自定义」→「关联应用」→「Google Workspace」→「Google Tasks」→「关联」。</p>
"""


def say(text):
    print(text, file=sys.stderr, flush=True)


def write_guide(vault):
    guide = vault.profile / "connect-tasks.html"
    guide.write_text(GUIDE.format(account=vault.account, page=TASKS_PAGE,
                                  closing=closing_step("浏览器")), encoding="utf-8")
    return guide


def classify(url, labels):
    """'connected', 'not-connected', 'signed-out' or None while the page tells neither."""
    if url.startswith("https://accounts.google.com/"):
        return "signed-out"
    if not url.startswith(TASKS_PAGE):
        return None
    if any(CONNECT.match(label) for label in labels):
        return "not-connected"
    if any(DISCONNECT.match(label) for label in labels):
        return "connected"
    return None


async def read_page(cdp, session):
    state = None
    deadline = time.monotonic() + PAGE_WAIT
    while state is None and time.monotonic() < deadline:
        try:
            page = await cdp.call("Runtime.evaluate",
                                  {"expression": LABELS, "returnByValue": True}, session)
            state = classify(*json.loads(page["result"]["value"]))
        except (KeyError, ValueError, TypeError, Failure):
            pass
        if state is None:
            await asyncio.sleep(POLL)
    return state or "unknown"


def wait_for_owner(exe, profile):
    """Until the owner has closed every window of this dedicated profile.

    Where the browser outlives its windows, until they quit it or ask here to have it quit.
    """
    opened = time.monotonic() + OPEN_WAIT
    while not owned_processes(exe, profile):
        if time.monotonic() > opened:
            raise Failure("BROWSER_UNAVAILABLE", "专用浏览器没有打开。")
        time.sleep(POLL)
    deadline = time.monotonic() + CLOSE_WAIT
    owner = OwnerSignal()
    while owned_processes(exe, profile):
        if time.monotonic() > deadline:
            raise Failure("ACCOUNT_BUSY", "等待超时，专用浏览器还开着。关掉窗口后重新运行本命令。")
        if owner.wait(POLL):
            quit_browser(exe, profile)


def connect(account, *, check_only=False):
    vault = Vault(account)
    try:
        with vault.locked():
            exe, profile = browser_profile(vault)
            if owned_processes(exe, profile):
                raise Failure("ACCOUNT_BUSY", "这个账号的专用浏览器已经开着（服务正在重取会话，或之前的窗口没关）。"
                              "关掉它或稍等一会儿再试。")
            if not check_only:
                guide = write_guide(vault)
                # Without background mode the processes end with the last window.
                launch(exe, profile, "--disable-background-mode", guide.as_uri(), TASKS_PAGE)
                say("已打开专用浏览器。请照说明页操作，完成（或决定不关联）后" + closing_step("浏览器") + "。")
                wait_for_owner(exe, profile)
            say("正在只读核验关联状态（不向 Gemini 发消息）……")
            return asyncio.run(collect(vault, TASKS_PAGE, read_page), loop_factory=asyncio.SelectorEventLoop)
    except Failure as exc:
        if exc.error["code"] == "ACCOUNT_BUSY" and exc.error["message"].startswith("Account in use"):
            raise Failure("ACCOUNT_BUSY", "服务正在使用这个账号，稍等它做完再运行本命令。") from None
        raise


def main():
    parser = argparse.ArgumentParser(description="引导把 Google Tasks 关联到 Gemini")
    parser.add_argument("--account", required=True, help="本地账号别名")
    parser.add_argument("--check", action="store_true", help="只核验当前状态，不打开窗口")
    args = parser.parse_args()
    try:
        print(json.dumps({"state": connect(args.account, check_only=args.check)}))
    except Failure as exc:
        say(f'{exc.error["message"]} [{exc.error["code"]}]')
        sys.exit(1)
    except (Exception, KeyboardInterrupt):
        say("关联流程没有完成。")
        sys.exit(1)


if __name__ == "__main__":
    main()
