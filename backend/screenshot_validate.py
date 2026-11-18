"""Server-side validation for an assistant "attach current view" screenshot.

The browser's own capture (`SCREENSHOT._captureThumbnail640x400()`,
frontend/js/screenshot.js) already refuses a blank/cleared frame before it
ever produces a blob — but that check runs in the tab that is asking to be
believed, and the requirement this module exists for is explicit: the
screenshot must be validated as PNG and rejected on an empty or black capture
BY THE SERVER, not merely by the client that captured it.

Deliberately no Pillow (matching `agent_tools._image_format`'s convention:
"the check has to hold with no optional dependency installed"). What this
DOES decode, with the stdlib alone, is exactly the shape a canvas's own
`toBlob("image/png")` always produces — 8-bit RGBA, non-interlaced — because
that shape is fully determined by the HTML5 Canvas spec's PNG serialization,
not guessed at. Anything else (16-bit, indexed, interlaced, a different
color type) is refused outright: a legitimate capture from this app's own
screenshot pipeline is never any of those, so refusing them costs nothing
genuine and closes the door on a crafted file trying to slip past a decoder
this module does not implement.
"""

from __future__ import annotations

import zlib

PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"

#: What `_captureThumbnail640x400()` always produces — enforced exactly, the
#: same way the dataset-thumbnail upload route enforces its own fixed size.
EXPECTED_WIDTH = 640
EXPECTED_HEIGHT = 400

#: Every size the app's own capture produces: 640x400 for "Attach view" and
#: the assistant's small `capture_view`, 1280x800 for its large one. Each is
#: still enforced exactly; anything else is refused.
ALLOWED_SIZES = ((EXPECTED_WIDTH, EXPECTED_HEIGHT), (1280, 800))

#: Same thresholds as the browser's own `_hasThumbnailContent` — see
#: screenshot.js — so a frame the client would have accepted is not refused
#: here by a stricter standard, and vice versa.
_A_MIN = 16
_MIN_CONTENT = 60


def png_dimensions(data: bytes):
    """(width, height) from the IHDR chunk, or None if not a well-formed PNG."""
    if len(data) < 24 or data[:8] != PNG_SIGNATURE or data[12:16] != b"IHDR":
        return None
    return (int.from_bytes(data[16:20], "big"), int.from_bytes(data[20:24], "big"))


def _chunks(data: bytes):
    pos = 8
    n = len(data)
    while pos + 8 <= n:
        length = int.from_bytes(data[pos:pos + 4], "big")
        ctype = data[pos + 4:pos + 8]
        start = pos + 8
        end = start + length
        if end + 4 > n:
            return
        yield ctype, data[start:end]
        pos = end + 4                # skip the 4-byte CRC


def _paeth(a: int, b: int, c: int) -> int:
    p = a + b - c
    pa, pb, pc = abs(p - a), abs(p - b), abs(p - c)
    if pa <= pb and pa <= pc:
        return a
    return b if pb <= pc else c


def decode_rgba8(data: bytes):
    """(width, height, rgba_bytes) for an 8-bit, non-interlaced RGBA PNG, or
    None when the file is malformed OR simply not that shape — see the module
    docstring for why "not that shape" is a refusal, not a fallback."""
    if len(data) < 33 or data[:8] != PNG_SIGNATURE or data[12:16] != b"IHDR":
        return None
    width = int.from_bytes(data[16:20], "big")
    height = int.from_bytes(data[20:24], "big")
    bit_depth, color_type, _comp, _filt, interlace = data[24:29]
    if bit_depth != 8 or color_type != 6 or interlace != 0:
        return None
    if width <= 0 or height <= 0 or width * height > 4_000_000:
        return None
    idat = bytearray()
    for ctype, payload in _chunks(data):
        if ctype == b"IDAT":
            idat += payload
        elif ctype == b"IEND":
            break
    try:
        raw = zlib.decompress(bytes(idat))
    except zlib.error:
        return None
    bpp = 4
    stride = width * bpp
    if len(raw) != (stride + 1) * height:
        return None
    out = bytearray(width * height * bpp)
    prev = bytearray(stride)
    pos = 0
    for row in range(height):
        ftype = raw[pos]
        pos += 1
        line = bytearray(raw[pos:pos + stride])
        pos += stride
        if ftype == 1:                                  # Sub
            for i in range(bpp, stride):
                line[i] = (line[i] + line[i - bpp]) & 0xFF
        elif ftype == 2:                                 # Up
            for i in range(stride):
                line[i] = (line[i] + prev[i]) & 0xFF
        elif ftype == 3:                                 # Average
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + ((a + prev[i]) >> 1)) & 0xFF
        elif ftype == 4:                                 # Paeth
            for i in range(stride):
                a = line[i - bpp] if i >= bpp else 0
                c = prev[i - bpp] if i >= bpp else 0
                line[i] = (line[i] + _paeth(a, prev[i], c)) & 0xFF
        elif ftype != 0:                                 # unknown filter
            return None
        out[row * stride:(row + 1) * stride] = line
        prev = line
    return width, height, bytes(out)


def has_content(width: int, height: int, rgba: bytes) -> bool:
    """Same statistical test as the browser's `_hasThumbnailContent`: not a
    fully transparent frame, and not a uniform (cleared/black) opaque one.
    Sampled, not exhaustive — matching the browser's own stride cap — because
    this runs on every attached screenshot, synchronously, on an HTTP thread.
    """
    n = width * height
    if n <= 0:
        return False
    stride = max(1, n // 200000)
    content = 0
    transparent = 0
    colors = set()
    for i in range(0, n, stride):
        o = i * 4
        r, g, b, a = rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3]
        if a == 0:
            transparent += 1
        if a > _A_MIN:
            content += 1
        colors.add((r >> 4, g >> 4, b >> 4, a >> 6))
    return content >= _MIN_CONTENT and (transparent > 0 or len(colors) >= 2)


def validate(data: bytes) -> tuple[bool, str]:
    """(ok, reason). `reason` is empty on success, else a message safe to
    return to the caller (never includes file bytes or a path)."""
    dims = png_dimensions(data)
    if dims is None:
        return False, "not a valid PNG"
    if dims not in ALLOWED_SIZES:
        sizes = " or ".join(f"{w}x{h}" for w, h in ALLOWED_SIZES)
        return False, f"expected {sizes}, got {dims[0]}x{dims[1]}"
    decoded = decode_rgba8(data)
    if decoded is None:
        return False, "not a decodable 8-bit RGBA PNG"
    width, height, rgba = decoded
    if not has_content(width, height, rgba):
        return False, "blank or empty capture"
    return True, ""
