"""Validate Studio output inside the worker's per-request staging directory."""

import asyncio
import os
import re
import wave
import zipfile
from xml.etree import ElementTree
from pathlib import Path
from tempfile import TemporaryDirectory

from notebook_learning import FILES, content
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


_PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
_PRESENTATION = "{http://schemas.openxmlformats.org/presentationml/2006/main}"


def _check_pptx(path, size):
    # Inspect in place. Bound the archive and individual XML documents before
    # reading data, and never extract server-controlled names to the filesystem.
    if not 0 < size <= 256 * 1024 * 1024:
        raise ValueError
    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        if len(entries) > 10000 or sum(e.file_size for e in entries) > 512 * 1024 * 1024:
            raise ValueError
        names = set()
        for entry in entries:
            name = entry.filename.casefold()
            if (name in names or name.startswith("/") or ".." in name.split("/") or "\\" in name
                    or ":" in name or name.endswith("vbaproject.bin") or entry.flag_bits & 1
                    or entry.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)):
                raise ValueError
            names.add(name)

        def xml(name):
            if archive.getinfo(name).file_size > 8 * 1024 * 1024:
                raise ValueError
            content = archive.read(name).decode("utf-8-sig")
            if "<!DOCTYPE" in content or "<!ENTITY" in content:
                raise ValueError
            return ElementTree.fromstring(content)

        manifest = xml("[Content_Types].xml")
        if not any(part.get("PartName") == "/ppt/presentation.xml"
                   and part.get("ContentType") == _PPTX + ".main+xml" for part in manifest):
            raise ValueError
        if xml("ppt/presentation.xml").tag != _PRESENTATION + "presentation":
            raise ValueError
        slide = next((n for n in archive.namelist() if re.fullmatch(r"ppt/slides/slide[0-9]+\.xml", n)), None)
        if not slide or xml(slide).tag != _PRESENTATION + "sld" or archive.testzip() is not None:
            raise ValueError


def _format(path, kind, size, output_format="pdf"):
    if kind == "report":
        if not 0 < size <= 16 * 1024 * 1024:
            raise ValueError
        body = path.read_text(encoding="utf-8-sig").strip()
        if (not body or re.search(r"[\x00-\x08\x0b\x0c\x0e-\x1f]", body)
                or re.match(r"(?i)<(?:!doctype|html|head|body|script|\?xml)\b", body)):
            raise ValueError
        return "report.md", "text/markdown"
    if kind == "slides" and output_format == "pptx":
        _check_pptx(path, size)
        return "slides.pptx", _PPTX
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


async def download(api, stage, notebook, artifact, kind, output_format="pdf", *, sources=None, bound=None):
    stage_for(str(stage))
    with TemporaryDirectory(dir=stage) as scratch:
        path = Path(scratch) / "output"
        async with asyncio.timeout(180):
            if kind in FILES:
                data = await content(api, notebook, artifact, kind, sources, single=bound is not None)
                if not 0 < len(data) <= 16 * 1024 * 1024:
                    raise ValueError
                with path.open("xb") as stream:
                    stream.write(data)
            elif kind == "audio":
                await api.download_audio(notebook, str(path), artifact_id=artifact)
            elif kind == "report":
                await api.download_report(notebook, str(path), artifact_id=artifact)
            elif kind == "slides" and output_format in ("pdf", "pptx"):
                # Download from the exact list snapshot checked against the revision receipt.
                extra = {"artifacts_data": [bound]} if bound is not None else {}
                await api.download_slide_deck(notebook, str(path), artifact_id=artifact,
                                              output_format=output_format, **extra)
            else:
                raise ValueError
        if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1:
            raise ValueError
        size = path.stat().st_size
        name, mime = FILES[kind] if kind in FILES else _format(path, kind, size, output_format)
        # Publish exclusively. Never overwrite a file left by another caller.
        os.link(path, stage / name)
        return dict(name=name, mimeType=mime, sizeBytes=size)
