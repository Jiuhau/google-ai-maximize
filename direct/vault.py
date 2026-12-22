"""Current-user DPAPI storage. No account identifiers in filenames or messages."""

import hashlib
import json
import os
import math
import secrets
import re
import tempfile
from contextlib import contextmanager
from pathlib import Path


class Failure(Exception):
    def __init__(self, code, message, state="notStarted"):
        super().__init__(message)
        self.error = dict(code=code, message=message, remoteState=state, retryable=False)


def login_required():
    return Failure("LOGIN_REQUIRED", "专用会话已失效，请运行 direct-check.cmd --login 重新登录。")


HOST = "gemini.google.com"
COOKIE_KEY = re.compile(r"(?:gemini\.google\.com\|)?__Secure-[A-Za-z0-9_-]{1,64}")


def split_key(key):
    """Saved cookie key -> (name, domain). Host-only Gemini cookies carry a host prefix."""
    if key.startswith(HOST + "|"):
        return key[len(HOST) + 1:], HOST
    return key, ".google.com"


def digest(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def valid(value):
    return isinstance(value, str) and bool(value.strip()) and "\0" not in value


def default_home():
    """Same rule as src/data-home.js: one directory, never a mix of the two."""
    root = os.getenv("GAM_HOME")
    if root:
        return root
    base = Path(os.environ["LOCALAPPDATA"])
    service, legacy = base / "Google AI Maximize Direct", base / "Google AI Maximize"

    def has_accounts(home):
        return (home / "accounts.json").exists() or (home / "direct").exists()

    return str(legacy if not has_accounts(service) and has_accounts(legacy) else service)


def data_root():
    root = default_home()
    if not Path(root).is_absolute():
        raise Failure("INVALID_HOME", "Use an absolute application data root.")
    return Path(root).resolve() / "direct"


class Vault:
    def __init__(self, account):
        if (not isinstance(account, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", account)
                or re.fullmatch(r"con|prn|aux|nul|com[1-9]|lpt[1-9]", account, re.IGNORECASE)):
            raise Failure("INVALID_REQUEST", "Invalid local account alias.")
        root = data_root()
        self.account = account
        self.path = root / (digest(account) + ".dpapi")
        self.profile = root / "browser-profiles" / account
        self.entropy = ("gam-direct-v1:" + os.path.normcase(str(self.path))).encode()

    @contextmanager
    def locked(self, *, create=False):
        if not create and not self.path.is_file():
            raise login_required()
        import msvcrt

        if create:
            self.path.parent.mkdir(parents=True, exist_ok=True)
        # Windows releases the byte-range lock even if the parent kills this worker.
        with self.path.with_suffix(".lockfile").open("a+b") as lock:
            lock.seek(0)
            try:
                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                raise Failure("ACCOUNT_BUSY", "Account in use by another worker.") from None
            yield

    def load(self):
        import win32crypt

        try:
            _, clear = win32crypt.CryptUnprotectData(
                self.path.read_bytes(), self.entropy, None, None, 1
            )
            state = json.loads(clear)
            if state["version"] != 1 or not valid(state["sid"]):
                raise ValueError
            return state
        except Exception:
            raise login_required() from None

    def save(self, state):
        import win32crypt

        blob = win32crypt.CryptProtectData(
            json.dumps(state, allow_nan=False).encode(), "GAM direct", self.entropy,
            None, None, 1  # CRYPTPROTECT_UI_FORBIDDEN, current user only
        )
        with tempfile.NamedTemporaryFile(dir=self.path.parent, delete_on_close=False,
                                         suffix=".tmp") as tmp:
            tmp.write(blob)
            tmp.flush()
            os.fsync(tmp.fileno())
            tmp.close()
            os.replace(tmp.name, self.path)

    def credentials(self, sid, timestamp, timestamp_expires=None, cookies=None):
        if not valid(sid) or not isinstance(timestamp, str) or any(
            not 33 <= ord(c) <= 126 or c in ';,"' for c in sid + timestamp
        ):
            raise login_required()
        if cookies is not None:
            # Whole device-bound session set (__Secure-* only); sid/ts stay authoritative.
            cookies = dict(cookies, **{"__Secure-1PSID": sid})
            if timestamp:
                cookies["__Secure-1PSIDTS"] = timestamp
            for name, value in cookies.items():
                if (not COOKIE_KEY.fullmatch(name) or not valid(value)
                        or any(not 33 <= ord(c) <= 126 or c in ';,"' for c in value)):
                    raise login_required()
        if self.path.exists():
            state = self.load()
            if not secrets.compare_digest(state["sid"], sid):
                raise Failure("BINDING_CHANGED", "会话身份已改变，请用新账号别名重新登录。")
        else:
            state = dict(version=1, sid=sid, identity=secrets.token_hex(32),
                         chats={}, requests={}, pending=None)
        state["timestamp"] = timestamp
        if cookies is not None:
            state["cookies"] = cookies
        else:
            state.pop("cookies", None)
        if (type(timestamp_expires) in (int, float) and math.isfinite(timestamp_expires)
                and timestamp_expires > 0):
            state["timestampExpires"] = timestamp_expires
        else:
            state.pop("timestampExpires", None)
        return state


def session_set(state):
    """Cookies sent to Google: the full saved set, or sid/timestamp for legacy states."""
    cookies = state.get("cookies")
    if isinstance(cookies, dict) and cookies:
        return dict(cookies)
    base = {"__Secure-1PSID": state["sid"]}
    if state.get("timestamp"):
        base["__Secure-1PSIDTS"] = state["timestamp"]
    return base
