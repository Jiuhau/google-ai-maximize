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
    account = "personal" if sys.argv[1:] == ["--personal"] else getpass.getpass("Local account alias (hidden): ")
    vault = Vault(account)
    check = sys.argv[1:] == ["--check"]
    with vault.locked(create=not check):
        if check:
            state = vault.load()
        else:
            state = vault.credentials(
                getpass.getpass("App-only __Secure-1PSID (hidden): "),
                getpass.getpass("App-only __Secure-1PSIDTS (hidden, optional): "),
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
