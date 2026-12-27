"""Check actual media structure before publishing a visual Studio file."""

import struct
import zlib


def _png(stream, size):
    # Bound decompression by the exact number of scanline bytes, including
    # the filter byte per nonempty row of each Adam7 pass.
    decoder = zlib.decompressobj()
    remaining = None
    palette = False
    for _ in range(65536):
        header = stream.read(8)
        if len(header) != 8:
            raise ValueError
        length, tag = struct.unpack(">I4s", header)
        if length > size - stream.tell() - 4:
            raise ValueError
        data = stream.read(length)
        if zlib.crc32(data, zlib.crc32(tag)) != int.from_bytes(stream.read(4)):
            raise ValueError
        if remaining is None:
            if tag != b"IHDR":
                raise ValueError
            width, height, bits, color, compression, filtering, interlace = struct.unpack(">IIBBBBB", data)
            channels = {0: 1, 2: 3, 3: 1, 4: 2, 6: 4}.get(color)
            if (not width or not height or not channels or compression or filtering or interlace > 1
                    or bits not in (1, 2, 4, 8, 16) or (bits < 8 and color not in (0, 3))
                    or (color == 3 and bits == 16)):
                raise ValueError
            passes = [(0, 0, 1, 1)]
            if interlace:
                passes = [(0, 0, 8, 8), (4, 0, 8, 8), (0, 4, 4, 8), (2, 0, 4, 4),
                          (0, 2, 2, 4), (1, 0, 2, 2), (0, 1, 1, 2)]
            remaining = 0
            for x, y, dx, dy in passes:
                columns = len(range(x, width, dx))
                if columns:
                    remaining += len(range(y, height, dy)) * (1 + (columns * bits * channels + 7) // 8)
            if remaining > 256 * 1024 * 1024:
                raise ValueError
        elif tag == b"PLTE":
            palette = 0 < length <= 768 and length % 3 == 0
        elif tag == b"IDAT":
            if color == 3 and not palette:
                raise ValueError
            while data:
                remaining -= len(decoder.decompress(data, min(remaining + 1, 1024 * 1024)))
                if remaining < 0 or decoder.unused_data:
                    raise ValueError
                data = decoder.unconsumed_tail
        elif tag == b"IEND":
            if not length and not remaining and decoder.eof and stream.tell() == size:
                return "infographic.png", "image/png"
            raise ValueError
        elif tag[:1].isupper():
            raise ValueError
    raise ValueError


def _jpeg(stream, size):
    # Require a frame with dimensions, scan data and an exact end marker.
    frame = False
    for _ in range(1024):
        prefix, marker = stream.read(2)
        if prefix != 255 or marker in (0, 216, 217):
            raise ValueError
        length = int.from_bytes(stream.read(2))
        if length < 2 or stream.tell() + length > size:
            raise ValueError
        data = stream.read(length - 2)
        if marker in (192, 193, 194):
            _, height, width, components = struct.unpack(">BHHB", data[:6])
            frame = bool(height and width and components and len(data) == 6 + 3 * components)
        if marker == 218:
            if not frame or not data or not data[0] or len(data) != 4 + 2 * data[0] or stream.tell() >= size - 2:
                raise ValueError
            stream.seek(-2, 2)
            if stream.read() == b"\xff\xd9":
                return "infographic.jpg", "image/jpeg"
            raise ValueError
    raise ValueError


def media_format(path, size, kind):
    from notebook_studio_files import _boxes, _handlers

    if not 0 < size <= 256 * 1024 * 1024:
        raise ValueError
    with path.open("rb") as stream:
        head = stream.read(8)
        if kind == "infographic":
            if head == b"\x89PNG\r\n\x1a\n":
                return _png(stream, size)
            if head.startswith(b"\xff\xd8"):
                stream.seek(2)
                return _jpeg(stream, size)
        if kind == "video" and head[4:] == b"ftyp":
            media = video = False
            for tag, body, stop in _boxes(stream, 0, size):
                if tag == b"ftyp":
                    if stop - body < 8 or stream.read(4) not in (
                            b"isom", b"iso2", b"iso5", b"iso6", b"mp41", b"mp42", b"avc1", b"M4V "):
                        raise ValueError
                if tag == b"mdat" and body < stop:
                    media = True
                if tag == b"moov":
                    video |= b"vide" in set(_handlers(stream, body, stop))
            if media and video:
                return "overview.mp4", "video/mp4"
    raise ValueError
