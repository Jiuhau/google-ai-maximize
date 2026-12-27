"""Validate Studio output inside the worker's per-request staging directory."""

import asyncio
import os
import wave
from pathlib import Path
from tempfile import TemporaryDirectory

from media import staging
from vault import Failure, data_root


def stage_for(path):
    try:
        stage = staging(path)
        root = data_root() / "staging"
        if (stage != Path(path) or stage.parent != root or any(stage.iterdir())
                or any(p.is_symlink() or p.is_junction() for p in (stage, root, root.parent))):
            raise ValueError
        return stage
    except (Failure, OSError, ValueError, TypeError):
        raise Failure("INVALID_REQUEST", "下载暂存目录无效，请检查服务数据目录和写入权限。") from None


def _boxes(stream, start, end):
    """Walk ISO BMFF boxes without reading media payloads into memory."""
    count = 0
    while start < end:
        count += 1
        if count > 10000:
            raise ValueError
        stream.seek(start)
        header = stream.read(8)
        if len(header) != 8:
            raise ValueError
        size = int.from_bytes(header[:4])
        if size == 1:
            size = int.from_bytes(stream.read(8))
        elif size == 0:
            size = end - start
        start += size
        if not stream.tell() <= start <= end:
            raise ValueError
        yield header[4:], stream.tell(), start


def _handlers(stream, start, end, levels=(b"trak", b"mdia")):
    for tag, body, stop in _boxes(stream, start, end):
        if levels and tag == levels[0]:
            yield from _handlers(stream, body, stop, levels[1:])
        elif not levels and tag == b"hdlr" and stop >= body + 12:
            stream.seek(body + 8)
            yield stream.read(4)


def _check_m4a(stream, size):
    handlers = set()
    media = False
    for kind, body, end in _boxes(stream, 0, size):
        if kind == b"mdat" and body < end:
            media = True
        if kind == b"moov":
            handlers.update(_handlers(stream, body, end))
    if not media or b"soun" not in handlers or b"vide" in handlers:
        raise ValueError


def _format(path, kind, size):
    with path.open("rb") as stream:
        head = stream.read(12)
        if kind == "slides":
            stream.seek(max(0, size - 1024))
            if head.startswith(b"%PDF-") and stream.read().rstrip().endswith(b"%%EOF"):
                return "slides.pdf", "application/pdf"
        elif head[4:8] == b"ftyp":
            _check_m4a(stream, size)
            return "overview.m4a", "audio/mp4"
        elif head[:4] == b"RIFF" and head[8:] == b"WAVE" and int.from_bytes(head[4:8], "little") + 8 == size:
            stream.seek(0)
            with wave.open(stream, "rb") as wav:
                if wav.getnframes() and wav.readframes(1):
                    return "overview.wav", "audio/wav"
    raise ValueError("Unexpected Studio file format")


async def download(api, stage, notebook, artifact, kind):
    stage_for(str(stage))
    with TemporaryDirectory(dir=stage) as scratch:
        path = Path(scratch) / "output"
        async with asyncio.timeout(180):
            if kind == "audio":
                await api.download_audio(notebook, str(path), artifact_id=artifact)
            else:
                await api.download_slide_deck(notebook, str(path), artifact_id=artifact, output_format="pdf")
        if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1:
            raise ValueError
        size = path.stat().st_size
        name, mime = _format(path, kind, size)
        # Publish exclusively. Never overwrite a file left by another caller.
        os.link(path, stage / name)
        return dict(name=name, mimeType=mime, sizeBytes=size)
