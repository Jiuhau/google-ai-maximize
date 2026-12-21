"""Interactive enrollment only. Never take credentials from arguments, pipes or env."""

import asyncio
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
    if sys.argv[1:] not in ([], ["--check"], ["--personal"]) or not (sys.stdin.isatty() and sys.stderr.isatty()):
        raise Failure("TTY_REQUIRED", "Use a local interactive console.")
    warnings.simplefilter("error", getpass.GetPassWarning)
    account = "personal" if sys.argv[1:] == ["--personal"] else getpass.getpass("本地账号别名（隐藏输入）：")
    vault = Vault(account)
    check = sys.argv[1:] == ["--check"]
    if not check:
        print("这里只能配置已有的本应用专用授权，无法首次登录 Google 获得授权。请勿使用其他客户端的凭据，也不要向 AI 提供任何秘密。", file=sys.stderr)
        if input("已有本应用专用授权？输入 YES 继续配置，直接回车退出：") != "YES":
            raise Failure("LOGIN_REQUIRED", "No existing app-specific authorization confirmed.")
    with vault.locked(create=not check):
        if check:
            state = vault.load()
        else:
            state = vault.credentials(
                getpass.getpass("本应用专用会话凭据 __Secure-1PSID（隐藏输入）："),
                getpass.getpass("本应用专用时间凭据 __Secure-1PSIDTS（隐藏输入，可留空）："),
            )
        with (open(os.devnull, "w") as sink, contextlib.redirect_stdout(sink),
              contextlib.redirect_stderr(sink)):
            asyncio.run(verify(state), loop_factory=asyncio.SelectorEventLoop)
        if not check:
            vault.save(state)
    print("Authenticated SDK session." if check else "Authenticated. Local binding saved.")


if __name__ == "__main__":
    try:
        login()
    except Failure as exc:
        sys.exit(exc.error["code"])
    except (Exception, KeyboardInterrupt):
        sys.exit("Local SDK login unavailable.")
