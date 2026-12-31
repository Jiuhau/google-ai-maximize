"""What differs between Windows and macOS underneath the stores: sealing a small secret for the
current user, and the locks that keep two processes off one account.

Windows seals with the user's DPAPI. macOS has no call of that kind, so the blob is AES-256-GCM
under a key held in the user's login keychain: it opens for this user only, and only while they
are logged in. Both bind the blob to the place it is kept in through `entropy`.
"""

import hashlib
import hmac
import os
import secrets
import subprocess
import sys
import unicodedata

WINDOWS = sys.platform == "win32"
MAC = sys.platform == "darwin"

MAGIC = b"GAM1"
SERVICE, KEY_NAME = "Google AI Maximize", "vault-key-v1"
# Apple's own tool reads the key back without a prompt, whichever Python is installed later.
KEYCHAIN = "/usr/bin/security"
NOT_FOUND, DUPLICATE = 44, 45
_master = None


class SealError(OSError):
    """The secret store of this user cannot be used right now."""


def path_key(path):
    """One spelling per file, for a volume that does not tell upper case from lower."""
    if WINDOWS:
        return os.path.normcase(str(path))
    return unicodedata.normalize("NFC", str(path)).casefold() if MAC else str(path)


def _keychain(*args, feed=None):
    try:
        return subprocess.run([KEYCHAIN, *args], input=feed, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL, timeout=30)
    except (OSError, subprocess.SubprocessError):
        raise SealError("keychain unavailable") from None


def _master_key():
    global _master
    if _master is not None:
        return _master
    for _ in range(2):
        found = _keychain("find-generic-password", "-a", KEY_NAME, "-s", SERVICE, "-w")
        if found.returncode == 0:
            try:
                key = bytes.fromhex(found.stdout.decode("ascii").strip())
            except ValueError:
                key = b""
            if len(key) != 32:
                raise SealError("keychain entry unusable")
            _master = key
            return key
        if found.returncode != NOT_FOUND:
            # Locked, or no login keychain in this session, as over SSH.
            raise SealError("keychain locked or unavailable")
        # None yet. The new key is typed into the tool, so it never shows on a command line.
        # Another process may add its own at the same moment: whichever is found next counts.
        added = _keychain("-i", feed=(
            f'add-generic-password -a {KEY_NAME} -s "{SERVICE}" -l "{SERVICE}" '
            f'-j "Seals the Google AI Maximize session files of this user." '
            f"-w {secrets.token_hex(32)}\n").encode("ascii"))
        if added.returncode not in (0, DUPLICATE):
            raise SealError("keychain refused the new key")
    raise SealError("keychain entry missing")


def _file_key(entropy):
    return hmac.new(_master_key(), b"gam-seal-v1\0" + entropy, hashlib.sha256).digest()


def protect(clear, label, entropy):
    """`clear` as a blob only this user can open, and only with the same `entropy`."""
    if WINDOWS:
        import win32crypt
        return win32crypt.CryptProtectData(clear, label, entropy, None, None, 1)  # CRYPTPROTECT_UI_FORBIDDEN
    if not MAC:
        raise SealError("no secret store for this system")
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    nonce = secrets.token_bytes(12)
    return MAGIC + nonce + AESGCM(_file_key(entropy)).encrypt(nonce, clear, entropy)


def unprotect(blob, entropy):
    if WINDOWS:
        import win32crypt
        return win32crypt.CryptUnprotectData(blob, entropy, None, None, 1)[1]
    if not MAC:
        raise SealError("no secret store for this system")
    from cryptography.hazmat.primitives.ciphers.aead import AESGCM
    if blob[:4] != MAGIC or len(blob) < 32:
        raise ValueError("not a sealed file")
    return AESGCM(_file_key(entropy)).decrypt(blob[4:16], blob[16:], entropy)


def try_lock(handle):
    """Take the file for this process or raise OSError at once. Gone with the process, however
    it ends; a second open of the same file in the same process is refused like any other."""
    if WINDOWS:
        import msvcrt
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    else:
        import fcntl
        fcntl.flock(handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)


def unlock(handle):
    if WINDOWS:
        import msvcrt
        handle.seek(0)
        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
    else:
        import fcntl
        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)
