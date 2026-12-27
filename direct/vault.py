"""Current-user DPAPI storage. No account identifiers in filenames or messages."""

import hashlib
import json
import os
import math
import secrets
import re
import tempfile
import time
from contextlib import contextmanager, suppress
from copy import deepcopy
from pathlib import Path


class Failure(Exception):
    def __init__(self, code, message, state="notStarted"):
        super().__init__(message)
        self.error = dict(code=code, message=message, remoteState=state, retryable=False)


def login_required():
    return Failure("LOGIN_REQUIRED", "专用会话缺失或已失效。")


def busy():
    return Failure("ACCOUNT_BUSY", "Account in use by another worker.")


def shared_file(work):
    """Readers take no lock, so on Windows a replace or delete can meet an open file. Both
    sides only need a moment: try again."""
    for _ in range(100):
        try:
            return work()
        except PermissionError:
            time.sleep(.02)
    return work()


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


# State kept per conversation, request or run. A request that gave the account back early may
# still add to these; everything else is only ever written while holding the account.
LATE = ("chats", "requests", "media", "research", "agents", "analyses", "scheduleCreate")


class Vault:
    announce = None  # tells the caller that the account is free again, see worker.dispatch_gate
    _lock = None
    _base = None  # the state as it was when the account was given back
    shared = False  # reading beside the worker that holds the account, see `reading`
    _seen = None  # in that mode, the state as loaded: nothing may differ from it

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
                raise busy() from None
            self._lock = lock
            try:
                yield
            finally:
                self._lock = None

    @contextmanager
    def reading(self):
        """Read without taking the account, so a long generation does not hold a lookup back.

        Nothing is written in this mode: the saved state belongs to whoever holds the account.
        A step that would change it ends with ACCOUNT_BUSY and is repeated in its turn.
        """
        if not self.path.is_file():
            raise login_required()
        self.shared = True
        try:
            yield
        finally:
            self.shared = False

    def give_back(self, state):
        """Save, then let the next request use the account while this one receives its reply.

        From here on `save` only leaves a note of what this request added (see `absorb`): the
        saved state belongs to whoever holds the account now.
        """
        import msvcrt

        self.save(state)
        self._base = deepcopy(state)
        self._lock.seek(0)
        msvcrt.locking(self._lock.fileno(), msvcrt.LK_UNLCK, 1)

    def absorb(self, state):
        """Take over what earlier requests noted after giving the account back."""
        notes = self._notes()
        self._apply(state, notes)
        if notes:
            self.save(state)
            for _, path, _ in notes:
                # A note that stays is applied again later, over newer records: try hard.
                with suppress(PermissionError):
                    shared_file(lambda: path.unlink(missing_ok=True))

    def _notes(self):
        notes = []
        for path in self.path.parent.glob(self.path.stem + ".*.late"):
            with suppress(Exception):
                notes.append((path.stat().st_mtime_ns, path, self._read(path)))
        return sorted(notes, key=lambda item: item[0])

    @staticmethod
    def _apply(state, notes):
        for _, _, note in notes:
            for section, rows in note.items():
                state[section] = {**(state.get(section) or {}), **rows}

    def _read(self, path):
        import win32crypt

        blob = shared_file(path.read_bytes)
        _, clear = win32crypt.CryptUnprotectData(blob, self.entropy, None, None, 1)
        return json.loads(clear)

    def load(self):
        try:
            # Notes first: whoever absorbs one in between has already saved it in the state.
            notes = self._notes() if self.shared else []
            state = self._read(self.path)
            if state["version"] != 1 or not valid(state["sid"]):
                raise ValueError
            if self.shared:
                self._apply(state, notes)
                self._seen = deepcopy(state)
            return state
        except Exception:
            raise login_required() from None

    def save(self, state):
        if self.shared:
            if state != self._seen:
                raise busy()
            return
        if self._base is None:
            return self._write(self.path, state)
        note = {}
        for section in LATE:
            before = self._base.get(section) or {}
            rows = {key: value for key, value in (state.get(section) or {}).items() if before.get(key) != value}
            if rows:
                note[section] = rows
        if note:
            self._write(self.path.with_suffix(f".{secrets.token_hex(8)}.late"), note)

    def _write(self, path, state):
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
            shared_file(lambda: os.replace(tmp.name, path))

    def credentials(self, sid, timestamp, timestamp_expires=None, cookies=None, *, verified_previous=None):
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
                if verified_previous and secrets.compare_digest(state["sid"], verified_previous):
                    state["sid"] = sid
                else:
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
