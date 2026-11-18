"""
Plinth — the assets behind the home page's Showcase surface.

The right-hand surface of the home showcase photographs the selected dataset as
one physical object under one lamp (frontend/js/specimen.js draws it with
frontend/js/plinthScene.js): a glass slide for a 2D section, a free-standing
point cloud for a 3D volume, a tray of identical slides for an atlas. This
module builds, once per dataset, everything that scene draws, from the
CONVERTED dataset only (meta.json, cells.bin, sections/<id>/cells.bin):

    datasets/<name>/plinth/
      plinth.json        the sidecar: kind, geometry, physical dimensions,
                         scale bar, palette, files, and the fingerprint of the
                         inputs it was built from
      composite-color.png  2D  every cell, 2048 px long side: each pixel's
                               dominant cell type, indexed against the
                               recorded palette
      composite-alpha.png  2D  its coverage (the client recombines the two)
      shadow-soft.png      2D  the coverage at 512 px, blurred σ 14
      shadow-crisp.png     2D  the same, σ 5 (grey value = shadow alpha)
      points.bin           3D  little-endian u16 records (x, y, z, type), at
                               most 80,000 cells, stratified
      footprint.png        3D  the xy footprint of EVERY cell, blurred σ 6
      tray-color.png       atlas  every section drawn to fill an identical
      tray-alpha.png              cell of one 2048 px sheet

Data honesty. Positions are the dataset's own coordinates and colours are its
recorded `cell_type_colors`, drawn by the same deterministic splatting and
stratified sampling as backend/thumbnail.py. A cell whose type is missing
(the u8/u16 sentinel, or any index past the palette) is drawn in the
thumbnail's missing grey — never in the colour of whichever type happens to
sit at the end of the palette. The only depth a 2D section is given is the
declared glass slide the client draws it on.

Mark size. Where cells lie closer together than a decal can resolve, their
splats merge into tissue and one fixed radius is right. Where they do not — a
spot array, a section of a few thousand cells — each cell is drawn as a disc
of its own size: the radius the dataset declares (`meta.display.cell_radius`,
the radius the viewer draws), else half the distance to its nearest neighbour.
See `_lay_out`; the sidecar records what was drawn under `mark`.

Dependencies. numpy only; PNGs are written with the stdlib zlib encoder below,
blurs are exact separable Gaussians in numpy. serve.sh treats numpy as
optional, so the server imports this module lazily and reports a missing numpy
as "unavailable" — the surface then shows the dataset's thumbnail instead.

Freshness. The sidecar records a fingerprint of meta.json and every cells.bin
it read (size + mtime) plus GENERATOR_VERSION. A palette edit (meta_patch), a
re-import, or a change to this generator therefore makes the stored assets
stale, and the next request rebuilds them. A build writes into a private
temporary directory and swaps it in whole, so a reader never sees half of one.

CLI backfill:
    python -m backend.plinth --dataset <name> [--force]
    python -m backend.plinth --all [--force]
"""

from __future__ import annotations

import argparse
import binascii
import hashlib
import json
import math
import os
import shutil
import struct
import sys
import time
import traceback
import uuid
import zlib
from typing import Any, Callable, Optional

import numpy as np

from backend.thumbnail import (
    MISSING_RGBA, NEUTRAL_COLOR, _cells_dtype, _hex_to_rgb, _stratified_indices,
)

# Bump when the output of any builder below changes: every stored sidecar then
# reads back as stale and is rebuilt on its next request.
GENERATOR_VERSION = 3

ASSET_DIR = "plinth"
SIDECAR = "plinth.json"

COMPOSITE_LONG = 2048          # 2D decal, px on the long side
SHADOW_LONG = 512              # baked shadows, px on the long side
SHADOW_PAD = 56                # transparent margin so a blur never clips
POINTS_BUDGET = 80_000         # 3D: points drawn, at most
COMPOSITE_CAP = 1_500_000      # 2D: cells drawn, at most (the decal has 3.3 M px)
SECTION_CAP = 60_000           # atlas: cells drawn per section, at most
TRAY_W = 2048                  # atlas sheet width
RASTER_CHUNK = 40_000          # points splatted per pass (bounds peak memory)
STAMP_TAPS = 3_000_000         # kernel taps stamped per pass (the same bound for discs)
MISSING_T = 0xFFFF             # points.bin type code for "no cell type"
CELL_ALPHA = 0.9               # a typed cell's splat weight (a missing one: MISSING_RGBA[3])
NN_SAMPLE = 1024               # cells whose nearest neighbour is measured, at most
NN_TAPS = 60_000_000           # distances one spacing measurement may cost
NN_BLOCK = 4_000_000           # distances held in memory at once while measuring
MARK_MAX_SPAN = 1 / 12         # a disc's radius, at most this share of the long side
MARK_TAPS = 120_000_000        # kernel taps one decal's discs may cost
SPLAT_PER_SPACING = 1.8        # atlas slide: a splat's radius per nearest-neighbour distance
SPLAT_MAX_PX = 6.0             # atlas slide: a splat's radius, at most (px)

SCALE_BAR_CHOICES = [(100, "100 µm"), (200, "200 µm"), (500, "500 µm"),
                     (1000, "1 mm"), (2000, "2 mm"), (5000, "5 mm"),
                     (10000, "1 cm")]

_PNG_SIG = b"\x89PNG\r\n\x1a\n"


class PlinthError(Exception):
    """A dataset this builder cannot describe (the message says why)."""


# =========================================================================
# PNG (stdlib only)
# =========================================================================
PNG_FILTER_BLOCK = 256         # rows filtered per pass (bounds peak memory)


def _png_filter_rows(x: np.ndarray, prev: np.ndarray, bpp: int) -> np.ndarray:
    """Filter a block of scanlines given the raw row above it.

    Each row gets whichever of None / Sub / Up / Paeth leaves the smallest sum
    of absolute (signed) residuals — the heuristic libpng uses. A row's filter
    depends only on the raw image, so a whole block is filtered at once."""
    x = x.astype(np.int16)
    h, n = x.shape
    up = np.vstack([prev.astype(np.int16)[None, :], x[:-1]])
    left = np.zeros_like(x)
    left[:, bpp:] = x[:, :-bpp]
    upleft = np.zeros_like(x)
    upleft[:, bpp:] = up[:, :-bpp]
    p = left + up - upleft
    pa, pb, pc = np.abs(p - left), np.abs(p - up), np.abs(p - upleft)
    paeth = np.where((pa <= pb) & (pa <= pc), left, np.where(pb <= pc, up, upleft))
    codes = np.array([0, 1, 2, 4], dtype=np.uint8)     # None, Sub, Up, Paeth
    stack = np.stack([x, x - left, x - up, x - paeth]).astype(np.uint8)   # wraps mod 256
    cost = np.abs(stack.view(np.int8).astype(np.int16)).sum(axis=2)
    pick = np.argmin(cost, axis=0)
    out = np.empty((h, n + 1), dtype=np.uint8)
    out[:, 0] = codes[pick]
    out[:, 1:] = stack[pick, np.arange(h)]
    return out


def _png_bytes(img: np.ndarray, palette: Optional[np.ndarray] = None) -> bytes:
    """Encode uint8 pixels as an 8-bit PNG.

    (h, w) with `palette` (k × 3 uint8) → indexed; (h, w) → grey;
    (h, w, 2) → grey + alpha; (h, w, 3) → RGB; (h, w, 4) → RGBA."""
    img = np.ascontiguousarray(img, dtype=np.uint8)
    h, w = img.shape[:2]
    bpp = 1 if img.ndim == 2 else img.shape[2]
    if palette is not None:
        if img.ndim != 2 or not 0 < len(palette) <= 256:
            raise ValueError("an indexed PNG needs (h, w) indices and 1–256 colours")
        ctype = 3
    else:
        ctype = {1: 0, 2: 4, 3: 2, 4: 6}.get(bpp)
        if ctype is None:
            raise ValueError(f"unsupported image shape {img.shape}")
    rows = img.reshape(h, w * bpp)
    comp = zlib.compressobj(9)
    parts = []
    if ctype == 3:
        # The PNG spec's advice for palette images: no filtering (an index
        # difference means nothing).
        for s in range(0, h, PNG_FILTER_BLOCK):
            block = rows[s:s + PNG_FILTER_BLOCK]
            raw = np.zeros((block.shape[0], w + 1), dtype=np.uint8)
            raw[:, 1:] = block
            parts.append(comp.compress(raw.tobytes()))
    else:
        prev = np.zeros(w * bpp, dtype=np.uint8)
        for s in range(0, h, PNG_FILTER_BLOCK):
            block = rows[s:s + PNG_FILTER_BLOCK]
            parts.append(comp.compress(_png_filter_rows(block, prev, bpp).tobytes()))
            prev = block[-1]
    parts.append(comp.flush())

    def chunk(typ: bytes, payload: bytes) -> bytes:
        crc = binascii.crc32(typ + payload) & 0xFFFFFFFF
        return struct.pack(">I", len(payload)) + typ + payload + struct.pack(">I", crc)

    out = [_PNG_SIG, chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, ctype, 0, 0, 0))]
    if ctype == 3:
        out.append(chunk(b"PLTE", np.asarray(palette, dtype=np.uint8).reshape(-1, 3).tobytes()))
    out += [chunk(b"IDAT", b"".join(parts)), chunk(b"IEND", b"")]
    return b"".join(out)


def _write_png(path: str, img: np.ndarray, palette: Optional[np.ndarray] = None) -> int:
    data = _png_bytes(img, palette)
    with open(path, "wb") as f:
        f.write(data)
    return len(data)


# =========================================================================
# Splatting — thumbnail.py's kernel, accumulated in bounded chunks
# =========================================================================
DENSITY_K = 1.6                # same density → coverage curve as thumbnail.py
ALPHA_LEVELS = 32              # decal alpha is stored with this many levels


def _splat(px: np.ndarray, py: np.ndarray, w: int, h: int, radius: float,
           alpha, types: Optional[np.ndarray] = None):
    """Anti-aliased Gaussian splats → (coverage alpha (h, w) float, dominant
    type (h, w) int or None).

    The kernel and the density → coverage curve are backend.thumbnail's, but
    the weights are accumulated RASTER_CHUNK points at a time with bincount,
    so peak memory is set by the chunk, not by the number of cells.

    Colour is the DOMINANT type at each pixel — the type contributing the most
    kernel weight there — not a weighted average of the neighbours' colours.
    An average invents colours no cell has, and snapping an average back to the
    nearest palette entry can land on a third, unrelated type (red + blue →
    a purple type that is not there). A dominant type is always one that is.
    `alpha` (scalar or per point) scales a point's weight, so missing cells,
    which are fainter, dominate only where nothing else is."""
    npx = w * h
    acc_w = np.zeros(npx, dtype=np.float64)
    best_w = np.zeros(npx, dtype=np.float32) if types is not None else None
    best_t = np.zeros(npx, dtype=np.int64) if types is not None else None
    sigma = max(radius * 0.5, 0.5)
    half = int(np.ceil(sigma * 2.5))
    offs = np.arange(-half, half + 1)
    kdx, kdy = (a.ravel() for a in np.meshgrid(offs, offs))
    alpha = np.broadcast_to(np.asarray(alpha, dtype=np.float32), (px.shape[0],))
    for s in range(0, px.shape[0], RASTER_CHUNK):
        e = s + RASTER_CHUNK
        cx, cy = px[s:e], py[s:e]
        ix = np.floor(cx).astype(np.int64)
        iy = np.floor(cy).astype(np.int64)
        fx = (cx - ix).astype(np.float32)
        fy = (cy - iy).astype(np.float32)
        dx = kdx[None, :].astype(np.float32) - fx[:, None]
        dy = kdy[None, :].astype(np.float32) - fy[:, None]
        wgt = np.exp(-(dx * dx + dy * dy) / np.float32(2.0 * sigma * sigma))
        wgt *= alpha[s:e, None]
        tx = ix[:, None] + kdx[None, :]
        ty = iy[:, None] + kdy[None, :]
        ok = (tx >= 0) & (tx < w) & (ty >= 0) & (ty < h)
        flat = (ty * w + tx)[ok]
        ww = wgt[ok]
        acc_w += np.bincount(flat, weights=ww, minlength=npx)
        if types is not None:
            tt = np.broadcast_to(types[s:e, None], wgt.shape)[ok]
            # heaviest contribution per pixel in this chunk: sort by pixel, then
            # by weight, and keep each pixel's last entry (lexsort is stable,
            # so ties resolve the same way on every run)
            order = np.lexsort((ww, flat))
            fs = flat[order]
            last = np.empty(fs.shape[0], dtype=bool)
            last[:-1] = fs[1:] != fs[:-1]
            last[-1:] = True
            pix, wmax, tmax = fs[last], ww[order][last], tt[order][last]
            win = wmax > best_w[pix]
            best_w[pix[win]] = wmax[win]
            best_t[pix[win]] = tmax[win]
    cover = (1.0 - np.exp(-DENSITY_K * acc_w)).reshape(h, w)
    return cover, (best_t.reshape(h, w) if types is not None else None)


def _stamp(px: np.ndarray, py: np.ndarray, w: int, h: int, radius: float,
           opacity, types: np.ndarray):
    """Resolved cells as discs → (coverage (h, w) float, type (h, w) int).

    Every pixel within `radius` of a cell is that cell's — the nearest one's
    where discs overlap — at the cell's full `opacity`, with a one-pixel
    antialiased rim. Where _splat lets many faint cells add up to tissue, a
    stamped cell is an object: its disc is opaque on its own, so a spot array
    reads as the array it is, and a spot that is not there stays a hole.

    Each pixel is still exactly ONE cell's type (never a mix): the best-scoring
    disc there, by coverage first — so a fainter missing-type cell loses to any
    typed one, as in _splat — then by distance."""
    npx = w * h
    best_s = np.full(npx, -np.inf, dtype=np.float32)
    best_c = np.zeros(npx, dtype=np.float32)
    best_t = np.zeros(npx, dtype=np.int64)
    reach = np.float32(radius + 0.5)
    half = int(np.ceil(radius + 0.5))
    offs = np.arange(-half, half + 1)
    kdx, kdy = (a.ravel().astype(np.float32) for a in np.meshgrid(offs, offs))
    idx, idy = kdx.astype(np.int64), kdy.astype(np.int64)
    opacity = np.broadcast_to(np.asarray(opacity, dtype=np.float32), (px.shape[0],))
    step = max(1, STAMP_TAPS // kdx.shape[0])
    for s in range(0, px.shape[0], step):
        e = s + step
        cx, cy = px[s:e], py[s:e]
        ix = np.floor(cx).astype(np.int64)
        iy = np.floor(cy).astype(np.int64)
        dx = kdx[None, :] - (cx - ix).astype(np.float32)[:, None]
        dy = kdy[None, :] - (cy - iy).astype(np.float32)[:, None]
        d = np.sqrt(dx * dx + dy * dy)
        c = np.clip(reach - d, 0.0, 1.0) * opacity[s:e, None]
        tx = ix[:, None] + idx[None, :]
        ty = iy[:, None] + idy[None, :]
        ok = (c > 0) & (tx >= 0) & (tx < w) & (ty >= 0) & (ty < h)
        flat, cc = (ty * w + tx)[ok], c[ok]
        score = cc - np.float32(1e-3) * (d[ok] / reach)
        tt = np.broadcast_to(types[s:e, None], c.shape)[ok]
        # best disc per pixel in this pass: sort by pixel, then by score, keep
        # each pixel's last entry. The sort is stable, so an exact tie goes to
        # the later cell — within a pass and (>=) across passes alike, which
        # keeps the picture independent of how the cells fall into passes.
        order = np.lexsort((score, flat))
        fs = flat[order]
        last = np.empty(fs.shape[0], dtype=bool)
        last[:-1] = fs[1:] != fs[:-1]
        last[-1:] = True
        pix = fs[last]
        smax, cmax, tmax = score[order][last], cc[order][last], tt[order][last]
        win = smax >= best_s[pix]
        best_s[pix[win]], best_c[pix[win]], best_t[pix[win]] = smax[win], cmax[win], tmax[win]
    return best_c.reshape(h, w).astype(np.float64), best_t.reshape(h, w)


def _alpha_u8(cover: np.ndarray, levels: int = 0) -> np.ndarray:
    a = np.clip(cover, 0.0, 1.0)
    if levels:
        a = np.round(a * (levels - 1)) / (levels - 1)
    return np.clip(np.round(a * 255.0), 0, 255).astype(np.uint8)


def _write_decal(out: str, stem: str, cover: np.ndarray, dom: np.ndarray,
                 pal: list[list[int]]) -> dict:
    """A tissue decal as two PNGs the client recombines on a canvas:

      <stem>-color.png  each pixel's dominant type, indexed against the
                        recorded palette (exact colours, lossless); RGB when a
                        taxonomy is too large for 256 entries
      <stem>-alpha.png  coverage, grey + alpha with grey 0, ALPHA_LEVELS levels

    The pair is much smaller than one RGBA PNG of the same decal. Returns
    {role: bytes} for the sidecar."""
    lut = _colour_table(pal)
    a = _alpha_u8(cover, ALPHA_LEVELS)
    idx = np.where(a > 0, dom, 0)          # a constant under transparent pixels compresses
    sizes = {}
    if lut.shape[0] <= 256:
        sizes[f"{stem}_color"] = _write_png(os.path.join(out, f"{stem}-color.png"),
                                            idx.astype(np.uint8), palette=lut)
    else:
        sizes[f"{stem}_color"] = _write_png(os.path.join(out, f"{stem}-color.png"), lut[idx])
    ga = np.zeros(a.shape + (2,), dtype=np.uint8)
    ga[..., 1] = a
    sizes[f"{stem}_alpha"] = _write_png(os.path.join(out, f"{stem}-alpha.png"), ga)
    return sizes


# =========================================================================
# Blur / resample (exact, numpy only)
# =========================================================================
def _gaussian_blur(a: np.ndarray, sigma: float) -> np.ndarray:
    """Separable Gaussian with a ±4σ kernel and zero padding (the canvas is
    already padded with zeros, so this is the true blur of the silhouette)."""
    r = max(1, int(math.ceil(4 * sigma)))
    t = np.arange(-r, r + 1, dtype=np.float64)
    k = np.exp(-(t * t) / (2 * sigma * sigma))
    k /= k.sum()
    out = a.astype(np.float64)
    for axis in (0, 1):
        pad = [(0, 0), (0, 0)]
        pad[axis] = (r, r)
        win = np.lib.stride_tricks.sliding_window_view(np.pad(out, pad), 2 * r + 1, axis=axis)
        out = win @ k
    return out


def _box_down(a: np.ndarray, f: int) -> np.ndarray:
    """Area-average downsample by an integer factor (edges padded with zeros)."""
    h, w = a.shape
    H, W = -(-h // f), -(-w // f)
    p = np.zeros((H * f, W * f), dtype=np.float64)
    p[:h, :w] = a
    return p.reshape(H, f, W, f).mean(axis=(1, 3))


def _shadow(alpha_u8: np.ndarray, factor: int, sigma: float, pad: int):
    """Composite alpha → blurred, normalised shadow (grey u8) and its frame.

    `inner` is the rectangle the silhouette occupies inside the padded canvas,
    in canvas px; the client scales the shadow plane by width/inner so the
    silhouette lands exactly under the tissue."""
    h, w = alpha_u8.shape
    small = _box_down(alpha_u8.astype(np.float64) / 255.0, factor)
    sh, sw = small.shape
    canvas = np.zeros((sh + 2 * pad, sw + 2 * pad), dtype=np.float64)
    canvas[pad:pad + sh, pad:pad + sw] = small
    blur = _gaussian_blur(canvas, sigma)
    m = blur.max()
    if m > 0:
        blur /= m
    # a mild curve keeps the silhouette readable while the penumbra stays soft
    blur = np.clip(blur, 0, 1) ** 0.85
    grey = np.clip(np.round(blur * 255), 0, 255).astype(np.uint8)
    frame = {"width": sw + 2 * pad, "height": sh + 2 * pad,
             "inner": [pad, pad, w / factor, h / factor]}
    return grey, frame


# =========================================================================
# Inputs
# =========================================================================
def _read_meta(ddir: str) -> dict:
    with open(os.path.join(ddir, "meta.json")) as f:
        return json.load(f)


def _kind(ddir: str, meta: dict) -> str:
    if meta.get("atlas") or (not os.path.isfile(os.path.join(ddir, "cells.bin"))
                             and any(s.get("dir") for s in meta.get("sections") or [])):
        return "atlas"
    mode = (meta.get("spatial") or {}).get("mode") or "none"
    return mode if mode in ("2d", "3d") else "none"


def _section_files(ddir: str, meta: dict) -> list[str]:
    out = []
    for s in sorted(meta.get("sections") or [], key=lambda s: s.get("index", 0)):
        d = s.get("dir")
        if d:
            out.append(os.path.join(ddir, d, "cells.bin"))
    return out


def fingerprint(ddir: str) -> str:
    """Short hash of everything a build reads. Stale ⇔ it differs."""
    parts = [f"gen={GENERATOR_VERSION}"]
    meta_path = os.path.join(ddir, "meta.json")
    files = [meta_path]
    try:
        meta = _read_meta(ddir)
    except (OSError, ValueError):
        meta = {}
    root_cells = os.path.join(ddir, "cells.bin")
    if os.path.isfile(root_cells):
        files.append(root_cells)
    elif meta:
        files.extend(_section_files(ddir, meta))
    for p in files:
        try:
            st = os.stat(p)
            parts.append(f"{os.path.relpath(p, ddir)}:{st.st_size}:{st.st_mtime_ns}")
        except OSError:
            parts.append(f"{os.path.relpath(p, ddir)}:missing")
    return hashlib.sha1("|".join(parts).encode()).hexdigest()[:16]


def _palette(meta: dict) -> tuple[list[str], list[list[int]]]:
    """Recorded palette as 0–255 RGB, index = cell_type_idx. A type with no
    usable colour gets the thumbnail's neutral colour (never a guess)."""
    types = list(meta.get("cell_types") or [])
    cols = meta.get("cell_type_colors") or {}
    neutral = _hex_to_rgb(NEUTRAL_COLOR) or (0.56, 0.63, 0.70)
    pal = []
    for t in types:
        rgb = _hex_to_rgb(cols.get(t)) or neutral
        pal.append([int(round(c * 255)) for c in rgb])
    return types, pal


def _colour_table(pal: list[list[int]]) -> np.ndarray:
    """(n_types + 1) × 3 uint8: the recorded palette, then the missing grey."""
    missing = [int(round(c * 255)) for c in MISSING_RGBA[:3]]
    return np.asarray(list(pal) + [missing], dtype=np.uint8).reshape(-1, 3)


def _type_codes(t: np.ndarray, n_types: int):
    """Per-point colour-table index and splat alpha. A missing type (the
    u8/u16 sentinel, or anything past the palette) → the missing grey at the
    thumbnail's fainter missing alpha."""
    ti = np.asarray(t, dtype=np.int64)
    bad = (ti < 0) | (ti >= n_types)
    codes = np.where(bad, n_types, ti)
    alpha = np.where(bad, np.float32(MISSING_RGBA[3]), np.float32(CELL_ALPHA)).astype(np.float32)
    return codes, alpha


def _frame(xr, yr, long_side: int, pad: float = 0.02) -> dict:
    sx, sy = max(xr[1] - xr[0], 1e-9), max(yr[1] - yr[0], 1e-9)
    if sx >= sy:
        w, h = long_side, max(16, int(round(long_side * sy / sx)))
    else:
        h, w = long_side, max(16, int(round(long_side * sx / sy)))
    s = min(w * (1 - 2 * pad) / sx, h * (1 - 2 * pad) / sy)
    return {"width": int(w), "height": int(h), "scale": float(s),
            "offset": [float((w - sx * s) / 2), float((h - sy * s) / 2)],
            "x_range": [float(xr[0]), float(xr[1])],
            "y_range": [float(yr[0]), float(yr[1])], "pad_frac": pad}


def _to_px(x, y, fr):
    return ((x - fr["x_range"][0]) * fr["scale"] + fr["offset"][0],
            (y - fr["y_range"][0]) * fr["scale"] + fr["offset"][1])


def _cell_types_of(arr) -> np.ndarray:
    if "cell_type_idx" in (arr.dtype.names or ()):
        return arr["cell_type_idx"].astype(np.int64)
    return np.full(arr.shape[0], -1, dtype=np.int64)


def _scale_bar(long_side_um: float) -> dict:
    lo, hi = 0.12 * long_side_um, 0.22 * long_side_um
    best = next(((um, lab) for um, lab in SCALE_BAR_CHOICES if lo <= um <= hi), None)
    if best is None:
        best = min(SCALE_BAR_CHOICES, key=lambda c: abs(c[0] - 0.17 * long_side_um))
    return {"um": best[0], "label": best[1], "fraction": best[0] / long_side_um}


def _microns_per_unit(meta: dict, xr, yr):
    """µm per coordinate unit, and how that was decided (for provenance).

    µm coordinates are 1:1. Pixel coordinates are converted only when an image
    layer that records microns_per_pixel covers the cells — otherwise the scale
    is unknown and no dimension or scale bar is shown."""
    units = (meta.get("spatial") or {}).get("units") or "µm"
    if units in ("µm", "um", "micron", "microns"):
        return 1.0, "spatial.units is µm"
    if units == "px":
        for layer in (meta.get("images") or {}).get("layers") or []:
            mpp, b = layer.get("microns_per_pixel"), layer.get("bounds")
            if mpp and b and b[0] <= xr[0] and xr[1] <= b[2] and b[1] <= yr[0] and yr[1] <= b[3]:
                return float(mpp), (f"spatial.units is px; image layer {layer.get('label') or layer.get('name')!r} "
                                    f"covers the cells and records {mpp} µm/px")
        return None, "spatial.units is px and no image layer with microns_per_pixel covers the cells"
    return None, f"spatial.units is {units!r}, which has no known size"


# =========================================================================
# Marks — how large one cell is drawn, and the frame that holds them
# =========================================================================
def _declared_radius(meta: dict) -> Optional[float]:
    """meta.display.cell_radius (data units): the size the dataset says a cell
    or spot has, which is the radius the viewer draws it at."""
    try:
        r = float((meta.get("display") or {}).get("cell_radius"))
    except (TypeError, ValueError):
        return None
    return r if math.isfinite(r) and r > 0 else None


def _crowded(px: np.ndarray, py: np.ndarray, reach: float) -> bool:
    """True when most cells have a neighbour within `reach` px, decided without
    measuring one distance: two cells in the same square bin of diagonal
    `reach` are that close, so once more than half the cells share a bin the
    median nearest-neighbour distance cannot exceed it. (False proves nothing.)"""
    b = reach / math.sqrt(2.0)
    ix = np.floor(px / b).astype(np.int64)
    iy = np.floor(py / b).astype(np.int64)
    key = (ix - ix.min()) * (int(iy.max() - iy.min()) + 1) + (iy - iy.min())
    _, counts = np.unique(key, return_counts=True)
    return int(counts[counts > 1].sum()) * 2 > px.shape[0]


def _nn_spacing(px: np.ndarray, py: np.ndarray) -> Optional[float]:
    """Median distance from a cell to its nearest neighbour (px), exact for an
    evenly strided sample of the cells, each measured against every cell.
    Cells on the very same spot are not each other's neighbours. None when no
    two cells are apart."""
    n = px.shape[0]
    if n < 2:
        return None
    m = min(n, NN_SAMPLE, max(64, NN_TAPS // n))
    pick = np.unique(np.linspace(0, n - 1, m).astype(np.int64))
    ax, ay = px.astype(np.float32), py.astype(np.float32)
    best = np.empty(pick.shape[0], dtype=np.float32)
    rows = max(1, NN_BLOCK // n)
    for s in range(0, pick.shape[0], rows):
        i = pick[s:s + rows]
        d2 = (ax[i, None] - ax[None, :]) ** 2 + (ay[i, None] - ay[None, :]) ** 2
        d2[d2 <= 0] = np.inf
        best[s:s + rows] = d2.min(axis=1)
    best = best[np.isfinite(best)]
    return float(np.sqrt(np.median(best))) if best.size else None


def _lay_out(meta: dict, x: np.ndarray, y: np.ndarray, xr, yr, long_side: int,
             pad: float, floor: float):
    """Frame the cells and decide how each is drawn → (frame, px, py, mark).

    Splatting every cell at one fixed radius (`floor`) is right where cells
    lie closer together than the decal resolves — the splats merge into
    tissue — and wrong everywhere else: a 100 × 100 spot array, its spots
    20 px apart, would come out as specks on bare glass. So a cell is given the
    size it HAS: the radius the dataset declares (meta.display.cell_radius),
    else half the distance to its nearest neighbour, cells in a tissue being
    about as wide as they are far apart. Wider than `floor`, the cells are
    resolved and each is stamped as a disc of that radius (_stamp); otherwise
    each is splatted at `floor`.

    Discs reach past the outermost cell centres, so a resolved section is
    framed by its discs, not by their centres — else the decal's edge would
    cut the outer row in half.

    mark = {"shape": "splat" | "disc", "radius_px", "radius" (data units, the
    disc as drawn), "from"}."""
    fr = _frame(xr, yr, long_side, pad)
    px, py = _to_px(x, y, fr)
    n = int(x.shape[0])
    splat = {"shape": "splat", "radius_px": float(floor),
             "from": "fixed: cells lie closer together than the decal resolves"}
    if n == 0:
        return fr, px, py, splat
    declared = _declared_radius(meta)
    if declared is not None:
        radius, source = declared, "meta.display.cell_radius"
    elif n < 2 or _crowded(px, py, 2.0 * floor):
        return fr, px, py, splat
    else:
        nn = _nn_spacing(px, py)
        radius, source = (nn or 0.0) / 2.0 / fr["scale"], "half the median nearest-neighbour distance"
    if not radius * fr["scale"] > floor:
        return fr, px, py, splat
    span = max(xr[1] - xr[0], yr[1] - yr[0], 1e-9)
    asked = radius
    radius = min(radius, span * MARK_MAX_SPAN)
    fr = _frame((xr[0] - radius, xr[1] + radius), (yr[0] - radius, yr[1] + radius), long_side, pad)
    px, py = _to_px(x, y, fr)
    # a size the decal cannot afford to stamp is drawn as large as it can be
    r_px = min(radius * fr["scale"], (math.sqrt(MARK_TAPS / n) - 3.0) / 2.0)
    if not r_px > floor:
        fr = _frame(xr, yr, long_side, pad)
        return (fr, *_to_px(x, y, fr), splat)
    mark = {"shape": "disc", "radius_px": float(r_px), "radius": float(r_px / fr["scale"]), "from": source}
    if mark["radius"] < asked * (1 - 1e-9):
        mark["asked"] = float(asked)
    return fr, px, py, mark


def _draw(px, py, w: int, h: int, mark: dict, alpha, types):
    """The decal's coverage and dominant type, by whichever way `mark` says."""
    if mark["shape"] == "disc":
        return _stamp(px, py, w, h, mark["radius_px"], np.minimum(alpha / np.float32(CELL_ALPHA), 1.0), types)
    return _splat(px, py, w, h, mark["radius_px"], alpha, types)


# =========================================================================
# Builders — each writes into `out` and returns the sidecar entry
# =========================================================================
def _build_2d(ddir: str, meta: dict, out: str, progress) -> dict:
    arr = np.fromfile(os.path.join(ddir, "cells.bin"), dtype=_cells_dtype(meta["record_layout"]))
    x, y = arr["x"].astype(np.float64), arr["y"].astype(np.float64)
    t = _cell_types_of(arr)
    ok = np.isfinite(x) & np.isfinite(y)
    x, y, t = x[ok], y[ok], t[ok]
    n = int(x.shape[0])
    if n == 0:
        raise PlinthError("no cell has finite coordinates")
    types, pal = _palette(meta)
    xr, yr = (float(x.min()), float(x.max())), (float(y.min()), float(y.max()))
    if n > COMPOSITE_CAP:
        sel = _stratified_indices((x - xr[0]) / max(xr[1] - xr[0], 1e-9),
                                  (y - yr[0]) / max(yr[1] - yr[0], 1e-9), t, COMPOSITE_CAP)
        x, y, t = x[sel], y[sel], t[sel]
    progress(15, "drawing every cell")
    codes, alpha = _type_codes(t, len(pal))
    floor = max(1.0, (2.1 if x.shape[0] > 50_000 else 3.0) * (COMPOSITE_LONG / 1800.0))
    fr, px, py, mark = _lay_out(meta, x, y, xr, yr, COMPOSITE_LONG, 0.02, floor)
    cover, dom = _draw(px, py, fr["width"], fr["height"], mark, alpha, codes)
    sizes = _write_decal(out, "composite", cover, dom, pal)
    progress(70, "baking the shadow")
    factor = COMPOSITE_LONG // SHADOW_LONG
    a8 = _alpha_u8(cover)
    soft, sfr = _shadow(a8, factor, 14, SHADOW_PAD)
    crisp, _ = _shadow(a8, factor, 5, SHADOW_PAD)
    sizes["shadow_soft"] = _write_png(os.path.join(out, "shadow-soft.png"), soft)
    sizes["shadow_crisp"] = _write_png(os.path.join(out, "shadow-crisp.png"), crisp)

    upu, how = _microns_per_unit(meta, xr, yr)
    dims = [(xr[1] - xr[0]) * upu, (yr[1] - yr[0]) * upu] if upu else None
    return {
        "kind": "2d", "frame": fr, "shadow_frame": sfr, "mark": mark,
        "n_cells": n, "n_drawn": int(x.shape[0]),
        "units": (meta.get("spatial") or {}).get("units") or "µm",
        "um_per_unit": upu, "dims_um": dims,
        "scale_bar": _scale_bar(max(dims)) if dims and max(dims) > 0 else None,
        "palette": pal, "cell_types": types,
        "ranges": {"x": list(xr), "y": list(yr)},
        "files": {"composite_color": "composite-color.png", "composite_alpha": "composite-alpha.png",
                  "shadow_soft": "shadow-soft.png", "shadow_crisp": "shadow-crisp.png"},
        "bytes": sizes,
        "provenance": {
            "source": "cells.bin", "physical_scale": how,
            "method": ("every finite cell (stratified to "
                       f"{COMPOSITE_CAP:,} past that) drawn at {COMPOSITE_LONG} px — "
                       + ("stamped as a disc of its own radius (" + mark["from"] + ")"
                          if mark["shape"] == "disc" else
                          "splatted with backend.thumbnail's kernel")
                       + "; each pixel takes its dominant "
                       "cell type's colour from meta.cell_type_colors (indexed, exact); "
                       f"coverage alpha stored at {ALPHA_LEVELS} levels"),
            "shadows": (f"composite alpha → {SHADOW_LONG} px area average → pad {SHADOW_PAD} "
                        "→ Gaussian σ 14 (soft) / σ 5 (crisp) → normalised, gamma .85"),
        },
    }


def _build_3d(ddir: str, meta: dict, out: str, progress) -> dict:
    arr = np.fromfile(os.path.join(ddir, "cells.bin"), dtype=_cells_dtype(meta["record_layout"]))
    if "z" not in (arr.dtype.names or ()):
        raise PlinthError("a 3D dataset whose cells.bin has no z column")
    x, y, z = (arr[k].astype(np.float64) for k in ("x", "y", "z"))
    t = _cell_types_of(arr)
    ok = np.isfinite(x) & np.isfinite(y) & np.isfinite(z)
    x, y, z, t = x[ok], y[ok], z[ok], t[ok]
    n = int(x.shape[0])
    if n == 0:
        raise PlinthError("no cell has finite coordinates")
    types, pal = _palette(meta)
    xr, yr, zr = [(float(v.min()), float(v.max())) for v in (x, y, z)]
    span = lambda r: max(r[1] - r[0], 1e-9)   # noqa: E731
    progress(15, "sampling the volume")
    idx = (np.sort(_stratified_indices((x - xr[0]) / span(xr), (y - yr[0]) / span(yr), t, POINTS_BUDGET))
           if n > POINTS_BUDGET else np.arange(n))

    def q(v, r):
        return np.clip(np.round((v - r[0]) / span(r) * 65535), 0, 65535).astype("<u2")

    rec = np.zeros(idx.shape[0], dtype=np.dtype([("x", "<u2"), ("y", "<u2"), ("z", "<u2"), ("t", "<u2")]))
    rec["x"], rec["y"], rec["z"] = q(x[idx], xr), q(y[idx], yr), q(z[idx], zr)
    tt = t[idx]
    rec["t"] = np.where((tt < 0) | (tt >= len(pal)), MISSING_T, tt).astype("<u2")
    with open(os.path.join(out, "points.bin"), "wb") as f:
        f.write(rec.tobytes())
    progress(55, "casting the footprint")
    fr = _frame(xr, yr, SHADOW_LONG, pad=0.0)
    px, py = _to_px(x, y, fr)
    cover, _ = _splat(px, py, fr["width"], fr["height"], 1.4, 0.9)
    foot, sfr = _shadow(_alpha_u8(cover), 1, 6, SHADOW_PAD)
    sizes = {"points": int(rec.nbytes), "footprint": _write_png(os.path.join(out, "footprint.png"), foot)}
    units = (meta.get("spatial") or {}).get("units") or "µm"
    return {
        "kind": "3d", "n_cells": n, "n_drawn": int(idx.shape[0]), "units": units,
        "ranges": {"x": list(xr), "y": list(yr), "z": list(zr)},
        "dims": [span(xr), span(yr), span(zr)],
        "palette": pal, "cell_types": types,
        "footprint_frame": {"frame": fr, "shadow_frame": sfr},
        "record": "little-endian u16 x, y, z (0–65535 across ranges), u16 type (65535 = none)",
        "files": {"points": "points.bin", "footprint": "footprint.png"},
        "bytes": sizes,
        "provenance": {
            "source": "cells.bin",
            "method": (f"backend.thumbnail._stratified_indices (by type × xy grid) to "
                       f"{POINTS_BUDGET:,} when larger; coordinates quantised to u16 "
                       "within their real ranges; palette = meta.cell_type_colors"),
            "footprint": f"every cell projected on xy at {SHADOW_LONG} px, Gaussian σ 6, normalised",
        },
    }


def _sheet_grid(n: int) -> tuple[int, int]:
    cols = max(1, math.ceil(math.sqrt(n)))
    return cols, max(1, math.ceil(n / cols))


def _build_atlas(ddir: str, meta: dict, out: str, progress) -> dict:
    secs = sorted(meta.get("sections") or [], key=lambda s: s.get("index", 0))
    secs = [s for s in secs if s.get("dir")]
    n = len(secs)
    if n == 0:
        raise PlinthError("an atlas with no readable sections")
    types, pal = _palette(meta)
    # One IDENTICAL cell per section. The client shows every section in an
    # identical slide, each scaled to fill it, so a shared-scale montage would
    # spend most of the sheet on the largest sections and leave the smallest
    # a few dozen texels wide.
    cols, rows = _sheet_grid(n)
    cell = TRAY_W // cols
    sheet_w, sheet_h = cols * cell, rows * cell
    cover_sheet = np.zeros((sheet_h, sheet_w), dtype=np.float64)
    dom_sheet = np.zeros((sheet_h, sheet_w), dtype=np.int64)
    gutter = 2
    cells, n_total, n_drawn = [], 0, 0
    for i, s in enumerate(secs):
        sdir = os.path.join(ddir, s["dir"])
        layout = meta.get("record_layout")
        sj = os.path.join(sdir, "section.json")
        if os.path.isfile(sj):
            try:
                with open(sj) as f:
                    layout = json.load(f).get("record_layout") or layout
            except (OSError, ValueError):
                pass
        dtype = _cells_dtype(layout)
        total = int(s.get("n_cells") or os.path.getsize(os.path.join(sdir, "cells.bin")) // dtype.itemsize)
        # Atlas shards are written in a seeded random order (backend/atlas.py),
        # so a prefix IS a uniform sample — read only what is drawn.
        shuffled = bool(s.get("lod_cells"))
        arr = np.fromfile(os.path.join(sdir, "cells.bin"), dtype=dtype,
                          count=min(total, SECTION_CAP) if shuffled else -1)
        x, y = arr["x"].astype(np.float64), arr["y"].astype(np.float64)
        t = _cell_types_of(arr)
        ok = np.isfinite(x) & np.isfinite(y)
        x, y, t = x[ok], y[ok], t[ok]
        xr = (float(s.get("x_min", x.min() if x.size else 0)), float(s.get("x_max", x.max() if x.size else 1)))
        yr = (float(s.get("y_min", y.min() if y.size else 0)), float(s.get("y_max", y.max() if y.size else 1)))
        if not shuffled and x.shape[0] > SECTION_CAP:
            sel = np.sort(_stratified_indices((x - xr[0]) / max(xr[1] - xr[0], 1e-9),
                                              (y - yr[0]) / max(yr[1] - yr[0], 1e-9), t, SECTION_CAP))
            x, y, t = x[sel], y[sel], t[sel]
        n_total += total
        n_drawn += int(x.shape[0])
        floor = 0.95 if x.shape[0] > 20_000 else 1.4
        fr, px, py, mark = _lay_out(meta, x, y, xr, yr, cell - 2 * gutter, 0.0, floor)
        spacing = _nn_spacing(px, py) if mark["shape"] != "disc" else None
        if spacing:
            # Too close together to resolve at this size: splats as wide as the
            # drawn cells' spacing asks, so they merge into tissue as densely as
            # a single section's decal does, however small the sheet cell and
            # however few of the section's cells are drawn.
            mark = {**mark, "radius_px": float(max(floor, min(SPLAT_PER_SPACING * spacing, SPLAT_MAX_PX))),
                    "from": "the drawn cells' spacing: closer together than the slide resolves"}
        c, r = i % cols, i // cols
        ox = c * cell + gutter + (cell - 2 * gutter - fr["width"]) // 2
        oy = r * cell + gutter + (cell - 2 * gutter - fr["height"]) // 2
        if x.shape[0]:
            codes, alpha = _type_codes(t, len(pal))
            cover, dom = _draw(px, py, fr["width"], fr["height"], mark, alpha, codes)
            cover_sheet[oy:oy + fr["height"], ox:ox + fr["width"]] = cover
            dom_sheet[oy:oy + fr["height"], ox:ox + fr["width"]] = dom
        entry = {
            "i": i, "id": s.get("section_id"), "label": s.get("label") or s.get("section_id"),
            "n_cells": total, "n_drawn": int(x.shape[0]),
            # what the sheet cell frames: the cells' extent, or their discs'
            "w": fr["x_range"][1] - fr["x_range"][0], "h": fr["y_range"][1] - fr["y_range"][0],
            "uv": [ox / sheet_w, oy / sheet_h, (ox + fr["width"]) / sheet_w, (oy + fr["height"]) / sheet_h],
        }
        if mark["shape"] == "disc":
            entry["mark"] = mark
        cells.append(entry)
        progress(5 + int(85 * (i + 1) / n), f"section {i + 1} of {n}")
    sizes = _write_decal(out, "tray", cover_sheet, dom_sheet, pal)
    return {
        "kind": "atlas", "n_sections": n, "n_cells": int(n_total), "n_drawn": int(n_drawn),
        "units": (meta.get("spatial") or {}).get("units") or "µm",
        "sheet": {"width": sheet_w, "height": sheet_h, "cols": cols, "rows": rows, "cell": cell},
        "cells": cells, "palette": pal, "cell_types": types,
        "files": {"tray_color": "tray-color.png", "tray_alpha": "tray-alpha.png"},
        "bytes": sizes,
        "provenance": {
            "source": f"sections/<id>/cells.bin ({n} sections)",
            "method": (f"≤{SECTION_CAP:,} cells per section — the leading rows of a shuffled "
                       "shard, a uniform sample (backend/atlas.py) — each drawn to fill an "
                       "identical sheet cell at its own scale; palette = meta.cell_type_colors. "
                       "A section whose cells the sheet resolves is stamped as discs of "
                       "their own radius (cells[].mark), the rest splatted with a radius "
                       f"of {SPLAT_PER_SPACING} times the drawn cells' median nearest-"
                       "neighbour distance, so they merge into tissue at any sheet cell size. "
                       "Relative section size is therefore not preserved on the sheet; "
                       "cells[].w/h carry each section's real extent."),
        },
    }


# =========================================================================
# Build / status
# =========================================================================
def asset_dir(ddir: str) -> str:
    return os.path.join(ddir, ASSET_DIR)


def read_sidecar(ddir: str) -> Optional[dict]:
    try:
        with open(os.path.join(asset_dir(ddir), SIDECAR)) as f:
            obj = json.load(f)
        return obj if isinstance(obj, dict) else None
    except (OSError, ValueError):
        return None


def status(ddir: str) -> dict:
    """{"fresh": bool, "sidecar": dict|None, "fingerprint": str}.

    Fresh ⇔ a sidecar exists, was built from exactly these inputs, and every
    file it lists is still on disk."""
    fp = fingerprint(ddir)
    side = read_sidecar(ddir)
    fresh = bool(side) and side.get("fingerprint") == fp
    if fresh:
        for rel in (side.get("files") or {}).values():
            if not os.path.isfile(os.path.join(asset_dir(ddir), rel)):
                fresh = False
                break
    return {"fresh": fresh, "sidecar": side, "fingerprint": fp}


def build(ddir: str, progress: Optional[Callable[[int, str], None]] = None) -> dict:
    """Build every asset for one dataset and swap them in. Returns the sidecar.

    Raises on failure; nothing half-written is ever left in plinth/."""
    progress = progress or (lambda pct, msg: None)
    fp = fingerprint(ddir)
    meta = _read_meta(ddir)
    kind = _kind(ddir, meta)
    # A build killed mid-way (server stopped) leaves its private directory
    # behind; anything that old is nobody's any more.
    for leftover in os.listdir(ddir):
        if leftover.startswith(f".{ASSET_DIR}-") and leftover.endswith((".tmp", ".old")):
            path = os.path.join(ddir, leftover)
            try:
                if time.time() - os.path.getmtime(path) > 600:
                    shutil.rmtree(path, ignore_errors=True)
            except OSError:
                pass
    tmp = os.path.join(ddir, f".{ASSET_DIR}-{uuid.uuid4().hex[:8]}.tmp")
    os.makedirs(tmp)
    try:
        t0 = time.time()
        if kind == "2d":
            entry = _build_2d(ddir, meta, tmp, progress)
        elif kind == "3d":
            entry = _build_3d(ddir, meta, tmp, progress)
        elif kind == "atlas":
            entry = _build_atlas(ddir, meta, tmp, progress)
        else:
            entry = {"kind": "none", "files": {},
                     "reason": "the dataset has no spatial coordinates"}
        entry.update({
            "name": meta.get("name") or os.path.basename(ddir),
            "title": meta.get("title"),
            "tissue": (meta.get("provenance") or {}).get("tissue"),
            "generator_version": GENERATOR_VERSION,
            "fingerprint": fp,
            "built_at": time.strftime("%Y-%m-%dT%H:%M:%S"),
            "build_seconds": round(time.time() - t0, 2),
        })
        with open(os.path.join(tmp, SIDECAR), "w") as f:
            json.dump(entry, f, separators=(",", ":"))
        final = asset_dir(ddir)
        old = None
        if os.path.exists(final):
            old = os.path.join(ddir, f".{ASSET_DIR}-{uuid.uuid4().hex[:8]}.old")
            os.rename(final, old)
        os.rename(tmp, final)
        tmp = None
        if old:
            shutil.rmtree(old, ignore_errors=True)
        progress(100, "ready")
        return entry
    finally:
        if tmp and os.path.isdir(tmp):
            shutil.rmtree(tmp, ignore_errors=True)


def version_of(sidecar: dict) -> str:
    """Cache-bust token for the asset URLs: changes whenever the inputs do."""
    return str(sidecar.get("fingerprint") or "0")


# =========================================================================
# CLI
# =========================================================================
def _datasets_root() -> str:
    return os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "datasets")


def _safe_dataset_dir(root: str, name: str) -> Optional[str]:
    if not name or name in (".", "..") or "/" in name or "\\" in name or "\x00" in name:
        return None
    base = os.path.realpath(root)
    target = os.path.realpath(os.path.join(base, name))
    if target != base and not target.startswith(base + os.sep):
        return None
    return target if os.path.isfile(os.path.join(target, "meta.json")) else None


def _cli(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(prog="python -m backend.plinth",
                                 description="Build the home Showcase (Plinth) assets for converted datasets.")
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--dataset", help="dataset directory name under datasets/")
    g.add_argument("--all", action="store_true", help="every converted dataset")
    ap.add_argument("--force", action="store_true", help="rebuild even when fresh")
    a = ap.parse_args(argv)
    root = _datasets_root()
    if a.all:
        names = sorted(n for n in os.listdir(root) if _safe_dataset_dir(root, n))
    else:
        names = [a.dataset]
    rc = 0
    for name in names:
        ddir = _safe_dataset_dir(root, name)
        if ddir is None:
            print(f"{name}: not a converted dataset", file=sys.stderr)
            rc = 1
            continue
        if not a.force and status(ddir)["fresh"]:
            print(f"{name}: fresh")
            continue
        try:
            side = build(ddir)
            total = sum((side.get("bytes") or {}).values())
            print(f"{name}: {side['kind']} built in {side['build_seconds']} s, {total / 1e6:.2f} MB")
        except Exception as exc:                            # noqa: BLE001
            traceback.print_exc()
            print(f"{name}: FAILED — {type(exc).__name__}: {exc}", file=sys.stderr)
            rc = 1
    return rc


if __name__ == "__main__":
    sys.exit(_cli(sys.argv[1:]))
