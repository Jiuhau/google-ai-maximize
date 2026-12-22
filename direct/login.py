"""Interactive enrollment only. Never take credentials from arguments, pipes or env."""

import asyncio
import argparse
import contextlib
import os
import getpass
import sys
import warnings
from pathlib import Path

if __name__ == "__main__":
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from vault import Failure, Vault


async def verify(state):
    from sdk_bridge import authenticated
    async with authenticated(state):
        pass


def login():
    if not (sys.stdin.isatty() and sys.stderr.isatty()):
        raise Failure("TTY_REQUIRED", "请在本机交互终端运行登录命令。")
    parser = argparse.ArgumentParser(description="Gemini 专用浏览器登录")
    parser.add_argument("--account", default="personal", help="本地账号别名")
    parser.add_argument("--personal", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--check", action="store_true", help="只读检查专用会话")
    parser.add_argument("--configure-existing", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.check and args.configure_existing:
        raise Failure("INVALID_REQUEST", "请只选择一种操作。")
    warnings.simplefilter("error", getpass.GetPassWarning)
    if not os.getenv("GAM_HOME"):
        os.environ["GAM_HOME"] = str(Path(os.environ["LOCALAPPDATA"]) / "Google AI Maximize Direct")
    vault = Vault(args.account)
    if not args.check:
        if input("即将为此账号配置专用登录，输入 YES 继续，直接回车退出：") != "YES":
            raise Failure("LOGIN_REQUIRED", "未确认专用登录。")
    with vault.locked(create=not args.check):
        if args.check:
            state = vault.load()
        elif args.configure_existing:
            state = vault.credentials(
                getpass.getpass("本应用专用会话凭据 __Secure-1PSID（隐藏输入）："),
                getpass.getpass("本应用专用时间凭据 __Secure-1PSIDTS（隐藏输入，可留空）："),
            )
        else:
            from dedicated_browser import interactive_login, collect
            interactive_login(vault)
            state = vault.credentials(*asyncio.run(collect(vault), loop_factory=asyncio.SelectorEventLoop))
            state["dedicatedBrowser"] = True
        if not args.check:
            state.pop("loginRequired", None)

        async def check_session():
            if args.check:
                from sdk_bridge import authenticated_account
                async with authenticated_account(vault, state):
                    pass
            else:
                await verify(state)

        with (open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink),
              contextlib.redirect_stderr(sink)):
            asyncio.run(check_session(), loop_factory=asyncio.SelectorEventLoop)
        if not args.check:
            vault.save(state)
    print("专用 SDK 会话已通过只读认证。" if args.check else "专用登录成功，本地绑定已加密保存。")
    if not args.check:
        print("如需让 AI 建提醒，账号登记后运行 "
              f"node src/accounts-cli.js tasks-connect {args.account} 关联 Google Tasks（可选）。")


if __name__ == "__main__":
    try:
        login()
    except Failure as exc:
        sys.exit(f'{exc.error["message"]} [{exc.error["code"]}]')
    except (Exception, KeyboardInterrupt):
        sys.exit("专用登录未完成。")
