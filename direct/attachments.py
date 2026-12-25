"""Files of one analysis message, staged by Node. Twin of src/gemini/attachments.js.

Node has already judged the contents and refused credentials. This side only takes what
matches the size and digest it was told, under the accepted names and limits.
"""

import hashlib
import mimetypes
import re
import unicodedata

from vault import Failure

MAX_FILES = 10
MAX_FILE = 20 * 1024 * 1024
MAX_TOTAL = 40 * 1024 * 1024
MAX_TEXT = 1024 * 1024
UPLOAD_TIME = 180  # seconds allowed on top of the reply limit

TEXT = "txt md csv tsv json py js ts java c cpp h go rs html css xml yaml yml sql log".split()
BINARY = {
    "pdf": "application/pdf", "png": "image/png", "jpg": "image/jpeg", "jpeg": "image/jpeg",
    "webp": "image/webp", "gif": "image/gif",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "mp3": "audio/mpeg", "wav": "audio/wav", "m4a": "audio/mp4", "mp4": "video/mp4", "mov": "video/quicktime",
}
# The SDK labels an upload by guessing from its name, and Windows guesses some of these badly
# (.ts as video, .csv as a spreadsheet) or not at all.
TYPES = {**{extension: "text/plain" for extension in TEXT},
         "md": "text/markdown", "csv": "text/csv", "tsv": "text/tab-separated-values", **BINARY}
PUNCTUATION = frozenset(" ._()[]（）【】+,&=@'!#$%~-")
ENDING = re.compile(r"[A-Za-z0-9]{1,5}")


def extension_of(name):
    """The lower-case extension of an acceptable file name, or None.

    The same rule as `fileName` in attachments.js. Its letters, marks and numbers are Unicode
    categories: `\\w` here would leave out the combining marks of Thai or decomposed accents.
    """
    stem, dot, extension = name.rpartition(".")
    if not dot or not ENDING.fullmatch(extension) or not 0 < len(stem) <= 151:
        return None
    if stem[0] != "_" and unicodedata.category(stem[0])[0] not in "LN":
        return None
    if any(char not in PUNCTUATION and unicodedata.category(char)[0] not in "LMN" for char in stem[1:]):
        return None
    return extension.lower()


def invalid():
    return Failure("INVALID_REQUEST", "Invalid attachment.")


def staged(stage, files):
    """(paths, digest) of the staged files, numbered folders in the given order."""
    if not isinstance(files, list) or not 0 < len(files) <= MAX_FILES:
        raise invalid()
    paths, digests, names, total = [], [], set(), 0
    for index, file in enumerate(files):
        try:
            name, size, expected = file["name"], file["sizeBytes"], file["sha256"]
            extension = extension_of(name)
            limit = MAX_TEXT if extension in TEXT else MAX_FILE
            path = stage / str(index) / name
            if extension not in TYPES or name.lower() in names or not 0 < size <= limit:
                raise invalid()
            if path.stat().st_size != size:
                raise invalid()
            if hashlib.sha256(path.read_bytes()).hexdigest() != expected:
                raise invalid()
        except (AttributeError, KeyError, TypeError, ValueError, OSError):
            raise invalid() from None
        mimetypes.add_type(TYPES[extension], "." + extension)
        names.add(name.lower())
        paths.append(path)
        digests.append(expected)
        total += size
    if total > MAX_TOTAL:
        raise invalid()
    # The same rule as `combined` in attachments.js.
    digest = digests[0] if len(digests) == 1 else hashlib.sha256("\n".join(sorted(digests)).encode()).hexdigest()
    return paths, digest
