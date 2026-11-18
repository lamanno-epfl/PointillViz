"""
Build image tile pyramids from image FILES and attach them to a dataset.

``backend/imagepyramid.py`` tiles the rasters an .h5ad carries in
``uns/spatial/<section>/images``. That is the right door for a registered H&E,
and the wrong one for a multiplexed stain: a protein run can be dozens of
uint16 channels of gigapixels each, and no .h5ad should carry that. Here the
source stays a file on disk and only the tiles are written.

Two file families, because between them they are what spatial-omics platforms
hand over:

  * TIFF  (``.tif .tiff .btf .qptiff``, OME-TIFF included)  through ``tifffile``.
    Single-file multi-channel, MULTI-FILE OME sets (Xenium ``morphology_focus/``
    is one file per channel, tied together by the OME-XML of each), pyramidal or
    flat, tiled or stripped, grayscale or RGB. Compressed segments need
    ``imagecodecs`` (JPEG 2000 for Xenium, JPEG for an H&E scan, LZW); the error
    names the package when it is missing.
  * OME-Zarr  (NGFF 0.1-0.4 multiscales, a directory or a ``.zip``)  through
    ``zarr`` 2.x. This is also what a SpatialData store keeps under
    ``images/<name>``.

PNG / JPEG rasters ride along through OpenCV, which the tile encoder already
needs.

On-disk contract, the same as imagepyramid.py's — one layer per channel:

    <dataset>/images/<layer>/<level>/<x>_<y>.jpg       level 0 = full res

What this module adds travels in meta.json only, and every key is optional,
so a dataset written by imagepyramid.py alone needs none of them:

    meta.images.groups[]   one entry per image: {id, label, kind, layers[],
                           transform?}. kind is "fluorescence" (channels that
                           add) or "brightfield" (one RGB layer).
    layer.group / .kind    which image a layer is a channel of
    layer.encoding         how the 8-bit tile code c maps back to source
                           intensity v, with t = c/255 and R = hi - lo:
                             {type:"linear", range:[lo, hi]}
                                 v = lo + t*R
                             {type:"sqrt", range:[lo, hi], floor:f}
                                 v = lo + (t*(sqrt(R+f) - sqrt(f)) + sqrt(f))^2 - f
    layer.window           default display window, source units
    layer.auto_window      percentile window, source units
    layer.stats            min / max / percentiles of level 0, source units
    layer.histogram        256 counts of the level-0 CODES
    layer.color            "#rrggbb", only when the file names one
    layer.info             free-form facts from the file (long name, purpose...)

Encoding choices:

  * Tiles stay 8-bit JPEG. The browser has no native 16-bit decode path that
    reaches a WebGL texture intact, and the source can be gigapixels a channel.
    What the 8 bits are SPENT on is the design.
  * The RANGE is fitted to the channel, not to its dtype, and that matters more
    than anything else here. A file's suggested display window can be a small
    part of the observed range: a linear 8-bit code over the observed range
    resolves that window into a handful of grey levels, over the fitted range
    into many more. The range is
    [min(window.lo, p2), max(p99.99, window.hi + 3*span)], clipped to what was
    observed and never narrower than 255 counts. Pixels above it saturate in
    the tiles — the price of the precision underneath — and stats.max records
    what was there.
  * The CURVE is a square root with a floor (the generalised Anscombe
    transform), code ~ sqrt(v - lo + floor). Fluorescence noise grows as the
    square root of the signal above a constant floor, so this spends fine steps
    where the signal is dim and coarse ones where it is bright and noisy
    anyway. The floor is solved, not assumed: it is the one value for which the
    measured pixel noise spans CODES_PER_SIGMA (2) code steps at the black end.
    Any finer and the codes resolve the noise itself, which JPEG then has to
    carry. Nothing in that depends on the unit, so a float image scaled 0-1
    gets the same code as the same image in counts; and when the range is only
    a few sigmas wide the solution is a straight line, and a linear code is
    what is written.
  * The pixel noise is the median |a[x+1] - a[x]| over non-padding pixels
    (x 1.4826/sqrt(2)), not the width of the histogram. The width grows with how
    much of the image is signal; the difference between neighbouring pixels
    does not.
  * JPEG quality 80 for coded channels: the trade-off between tile bytes and
    the display error at narrow windows. Higher qualities cost more in bytes
    than they save in error.
  * Levels are downsampled in INTENSITY, and only then coded. Averaging codes
    is not averaging light: one bright pixel among three dark ones is a quarter
    as bright, but its square-root code averaged over the four decodes to a
    sixteenth, so a punctate stain would dim as you zoom out. The level blocks
    therefore keep the source dtype and the code is applied per tile.
  * An 8-bit grayscale source is stored as it is (linear, range 0-255, quality
    90): there is nothing to fit and re-coding it would only lose levels.
  * The histogram and the percentiles are EXACT, over every level-0 pixel
    (one bincount pass over the block that is already in memory), not a
    sample. The 256-bin code histogram is that same count pushed through the
    code table, so the panel's histogram and the tiles cannot disagree.

Registration. ``transform`` is a 2x3 affine from image pixels to the dataset's
world coordinates and is recorded, never baked in — the pixels are not
resampled and the client applies it as the layer's model matrix. Absent means
identity: image pixel == world unit, the convention imagepyramid.py requires.

CLI:
    python -m backend.imagefiles probe  <image>
    python -m backend.imagefiles attach --dataset datasets/<name> --image <image>
           [--name ID] [--label TEXT] [--channels DAPI,CD3E | 0,3] [--exclude ...]
           [--scale S | --scale auto] [--offset X,Y] [--affine a,b,c,d,e,f]
           [--kind fluorescence|brightfield] [--series N] [--z N]
           [--tile-size 512] [--workers N]
    python -m backend.imagefiles remove --dataset datasets/<name> --name ID
"""

from __future__ import annotations

import argparse
import json
import math
import multiprocessing as mp
import os
import re
import shutil
import time
from multiprocessing import shared_memory

import numpy as np

from backend.imagepyramid import (
    BLANK_GRAY_MAX,
    BLANK_HIRES_MIN,
    DEFAULT_WORKERS,
    TILE_SIZE,
    _encode_params,
    _level_shapes,
    _pack_mask,
    _Reporter,
)

# JPEG quality of a coded (non-8-bit) channel; see the module docstring.
JPEG_QUALITY_CODED = 80
# Code steps one sigma of the pixel noise spans at the black end of the code.
CODES_PER_SIGMA = 2.0
# Percentiles recorded in layer.stats, as (key, fraction).
_STAT_PCTS = (("p1", 0.01), ("p50", 0.50), ("p99", 0.99),
              ("p99.9", 0.999), ("p99.99", 0.9999))
# Auto window: [p2, p99.8] of the pixels that are not the padding value.
_AUTO_LO, _AUTO_HI = 0.02, 0.998
# 1.4826 turns a median absolute deviation into a sigma; the sqrt(2) is because
# the deviation measured is a DIFFERENCE of two pixels.
_MAD_SIGMA = 1.4826 / math.sqrt(2.0)
# The observed minimum is treated as padding (and left out of the auto window)
# when it alone holds more than this share of the image — the zero border a
# stitched scan is padded with, not a measurement.
_PAD_SHARE = 0.02

TIFF_EXT = (".tif", ".tiff", ".btf", ".qptiff", ".tf8", ".tf2")
RASTER_EXT = (".png", ".jpg", ".jpeg", ".bmp", ".webp")


class ImageFileError(Exception):
    """A problem with the image the user can act on (said in one sentence)."""


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

def _slug(s, fallback="x"):
    s = re.sub(r"[^A-Za-z0-9]+", "_", str(s or "")).strip("_").lower()
    return s[:40] or fallback


def _pretty(s):
    s = re.sub(r"[_\-]+", " ", str(s or "")).strip()
    return s[:1].upper() + s[1:] if s else s


def _um_factor(unit):
    """Multiply a length in `unit` by this to get micrometres (None if unknown)."""
    u = (unit or "").strip().lower().replace("μ", "µ")
    return {"µm": 1.0, "um": 1.0, "micron": 1.0, "microns": 1.0, "micrometer": 1.0,
            "micrometre": 1.0, "nm": 1e-3, "nanometer": 1e-3, "mm": 1e3,
            "millimeter": 1e3, "cm": 1e4, "centimeter": 1e4, "m": 1e6,
            "pixel": None, "": None}.get(u)


def _ome_color(v):
    """OME Channel/@Color (signed 32-bit RGBA) -> '#rrggbb', or None."""
    try:
        c = int(v) & 0xFFFFFFFF
    except (TypeError, ValueError):
        return None
    return "#{:02x}{:02x}{:02x}".format((c >> 24) & 255, (c >> 16) & 255, (c >> 8) & 255)


def _hex_color(v):
    """'00FF00' / '#0f0' / [r,g,b] -> '#rrggbb', or None."""
    if isinstance(v, (list, tuple)) and len(v) >= 3:
        try:
            r, g, b = (float(x) for x in v[:3])
        except (TypeError, ValueError):
            return None
        if max(r, g, b) <= 1.0:
            r, g, b = r * 255, g * 255, b * 255
        return "#{:02x}{:02x}{:02x}".format(*(int(max(0, min(255, round(x)))) for x in (r, g, b)))
    if not isinstance(v, str):
        return None
    s = v.strip().lstrip("#")
    if len(s) == 3:
        s = "".join(ch * 2 for ch in s)
    if len(s) >= 6 and re.fullmatch(r"[0-9a-fA-F]{6}", s[:6]):
        return "#" + s[:6].lower()
    return None


def _num(v):
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return f if math.isfinite(f) else None


def _json_num(v):
    """A float that prints as an int when it is one (meta.json stays readable)."""
    f = float(v)
    return int(f) if f.is_integer() and abs(f) < 2 ** 53 else float(f"{f:.6g}")


# ---------------------------------------------------------------------------
# Probing: what is in this file?  Returns a plain, JSON-safe description plus
# the private `_reader` block the workers need to read rows out of it.
# ---------------------------------------------------------------------------

def image_format(path):
    p = str(path).rstrip("/")
    low = p.lower()
    if low.endswith(".zarr") or low.endswith(".zarr.zip") or os.path.isdir(p):
        return "zarr"
    if low.endswith(TIFF_EXT):
        return "tiff"
    if low.endswith(RASTER_EXT):
        return "raster"
    return None


def probe(path, *, series=None, z=None):
    """Describe an image file: size, channels, pixel size, how it is stored."""
    fmt = image_format(path)
    if fmt is None:
        raise ImageFileError(
            f"{os.path.basename(str(path))}: not a TIFF, an OME-Zarr or a PNG/JPEG "
            f"(TIFF: {', '.join(TIFF_EXT[:4])}; OME-Zarr: a .zarr directory or .zarr.zip)")
    if not os.path.exists(path):
        raise ImageFileError(f"{path}: no such file")
    if fmt == "tiff":
        return _probe_tiff(path, series, z)
    if fmt == "zarr":
        return _probe_zarr(path, series, z)
    return _probe_raster(path)


def _need_tifffile():
    try:
        import tifffile  # noqa: WPS433
    except Exception as e:                                    # pragma: no cover
        raise ImageFileError(f"reading TIFF needs the tifffile package ({e!r}); "
                             f"pip install tifffile imagecodecs")
    # tifffile logs "OME series cannot read multi-file pyramids" once per open,
    # which is once per worker per channel. Only level 0 is read here, so the
    # limitation it reports does not apply.
    import logging
    logging.getLogger("tifffile").setLevel(logging.ERROR)
    return tifffile


def _ome_meta(xml, image_index):
    """({pixel_size_um, channels:[{name,color,info,window,observed}]}) from OME-XML."""
    import xml.etree.ElementTree as ET

    out = {"pixel_size_um": None, "channels": []}
    try:
        root = ET.fromstring(xml)
    except Exception:
        return out
    ns = root.tag.split("}")[0] + "}" if root.tag.startswith("{") else ""
    images = root.findall(f"{ns}Image")
    if not images:
        return out
    img = images[image_index] if 0 <= image_index < len(images) else images[0]
    px = img.find(f"{ns}Pixels")
    if px is None:
        return out
    f = _um_factor(px.get("PhysicalSizeXUnit") or "µm")
    psx = _num(px.get("PhysicalSizeX"))
    if psx and f:
        out["pixel_size_um"] = psx * f
    notes = {}
    sa = root.find(f"{ns}StructuredAnnotations")
    if sa is not None:
        for ma in sa.findall(f"{ns}MapAnnotation"):
            val = ma.find(f"{ns}Value")
            if val is None:
                continue
            notes[ma.get("ID")] = {m.get("K"): (m.text or "").strip()
                                   for m in val.findall(f"{ns}M") if m.get("K")}
    for ch in px.findall(f"{ns}Channel"):
        kv = {}
        for ref in ch.findall(f"{ns}AnnotationRef"):
            kv.update(notes.get(ref.get("ID"), {}))
        rec = {"name": (ch.get("Name") or "").strip() or None,
               "color": _ome_color(ch.get("Color")) if ch.get("Color") is not None else None}
        # 10x writes its own display suggestion per channel; it is what their
        # viewer opens with, so it is the default window here too.
        lo, hi = _num(kv.get("Suggested LUT min")), _num(kv.get("Suggested LUT max"))
        if lo is not None and hi is not None and hi > lo:
            rec["window"] = [lo, hi]
        info = {}
        for src, dst in (("Long name", "long_name"), ("Purpose", "purpose"),
                         ("Protein subpanel", "subpanel"), ("Cycle", "cycle"),
                         ("Channel", "band"), ("Pixel value offset", "offset")):
            if kv.get(src) not in (None, ""):
                info[dst] = kv[src]
        fl = ch.get("Fluor")
        if fl:
            info["fluor"] = fl
        for src, dst in (("EmissionWavelength", "emission_nm"),
                         ("ExcitationWavelength", "excitation_nm")):
            if _num(ch.get(src)) is not None:
                info[dst] = _num(ch.get(src))
        if info:
            rec["info"] = info
        out["channels"].append(rec)
    return out


def _qpi_channel(desc):
    """(name, color) from one PerkinElmer/Akoya QPTIFF page description."""
    if not desc or "PerkinElmer-QPI" not in desc[:400]:
        return None, None
    m = re.search(r"<Name>([^<]*)</Name>", desc)
    c = re.search(r"<Color>(\d+),(\d+),(\d+)</Color>", desc)
    col = "#{:02x}{:02x}{:02x}".format(*(int(x) for x in c.groups())) if c else None
    return (m.group(1).strip() if m else None), col


def _tiff_resolution_um(page):
    """µm per pixel from the baseline resolution tags, or None."""
    try:
        xr = page.tags.get("XResolution")
        unit = page.tags.get("ResolutionUnit")
        if xr is None or unit is None:
            return None
        num, den = xr.value
        if not num or not den:
            return None
        per_unit = num / den                       # pixels per unit
        u = int(unit.value)
        size = {2: 25400.0, 3: 10000.0}.get(u)     # inch, centimetre -> µm
        if size is None or per_unit <= 0:
            return None
        um = size / per_unit
        # 72 dpi (352.8 µm) is the "nobody set this" default, not a pixel size.
        return um if 0.01 <= um <= 100.0 else None
    except Exception:
        return None


def suggest_scale(info, cell_extent, units=None):
    """{suggested_scale, ratio}: how a raster should sit on the cells, from sizes.

    `ratio` is the cells' span over the raster's (geometric mean of x and y). A
    tissue fills a good part of its image, so the file's pixel size is the answer
    when the cells fit under it and the units or the span say they are in µm; 1 is
    the answer when they fit at 1 and fill a fair part of the raster. Otherwise the
    ratio that makes the spans agree is what is left to offer: a hint, never applied
    by itself. Empty for a missing extent.
    """
    try:
        (cx0, cx1), (cy0, cy1) = cell_extent["x"], cell_extent["y"]
        W, H = float(info["width"]), float(info["height"])
        r = math.sqrt((cx1 - cx0) / W * (cy1 - cy0) / H)
    except Exception:
        return {}
    if not (math.isfinite(r) and r > 0):
        return {}

    def fits(s):
        mx, my = 0.05 * s * W, 0.05 * s * H
        return cx0 >= -mx and cx1 <= s * W + mx and cy0 >= -my and cy1 <= s * H + my

    u = str(units or "").strip().lower().replace("μ", "µ")
    px = info.get("pixel_size_um")
    if px and abs(px - 1.0) > 1e-3 and fits(px):
        in_um = u in ("µm", "um", "micron", "microns")
        if in_um or (u not in ("px", "pixel", "pixels") and 0.2 <= r / px <= 1.2):
            return {"suggested_scale": float(px), "ratio": float(f"{r:.4g}")}
    if fits(1.0) and r >= 0.2:
        return {"suggested_scale": 1.0, "ratio": float(f"{r:.4g}")}
    return {"suggested_scale": float(f"{r:.4g}"), "ratio": float(f"{r:.4g}")}


def inspect_image(path, *, cell_extent=None, units=None, series=None, z=None):
    """Describe an image file for the import wizard: the probe, without its private
    read block, plus suggest_scale() when the cells' extent is known."""
    info = probe(path, series=series, z=z)
    out = {k: v for k, v in info.items() if k != "_reader"}
    hint = suggest_scale(info, cell_extent, units) if cell_extent else {}
    out["suggested_scale"] = hint.get("suggested_scale")
    out["ratio"] = hint.get("ratio")
    out["default_name"] = _default_label(info)
    return out


def _probe_tiff(path, series, z):
    tifffile = _need_tifffile()
    try:
        tf = tifffile.TiffFile(path)
    except Exception as e:
        raise ImageFileError(f"{os.path.basename(path)}: not a readable TIFF ({e})")
    with tf:
        if not tf.series:
            raise ImageFileError(f"{os.path.basename(path)}: the TIFF has no image series")

        def area(s):
            ax = s.axes
            return (s.shape[ax.index("Y")] * s.shape[ax.index("X")]
                    if "Y" in ax and "X" in ax else 0)

        # The largest series is the image; the rest are thumbnails, labels and
        # macro shots (SVS, QPTIFF and some OME exports carry several).
        si = int(series) if series is not None else max(range(len(tf.series)),
                                                        key=lambda i: area(tf.series[i]))
        if not (0 <= si < len(tf.series)):
            raise ImageFileError(f"series {si} does not exist ({len(tf.series)} in the file)")
        s = tf.series[si]
        lvl = s.levels[0]
        axes, shape = lvl.axes, tuple(int(v) for v in lvl.shape)
        if "Y" not in axes or "X" not in axes:
            raise ImageFileError(f"{os.path.basename(path)}: series {si} has axes "
                                 f"{axes!r}, not an image")
        H, W = shape[axes.index("Y")], shape[axes.index("X")]
        pages = lvl.pages
        key = next((p for p in pages if p is not None), None)
        if key is None:
            raise ImageFileError(f"{os.path.basename(path)}: none of the series' files "
                                 f"could be opened")
        kf = key.keyframe
        spp = int(kf.samplesperpixel)
        photometric = getattr(kf.photometric, "name", str(kf.photometric))
        rgb = ("S" in axes and shape[axes.index("S")] in (3, 4)
               and photometric in ("RGB", "YCBCR"))
        compression = getattr(kf.compression, "name", str(kf.compression))

        # Every axis that is not Y, X or the sample axis indexes the pages.
        lead = [(a, shape[i]) for i, a in enumerate(axes) if a not in "YXS"]
        n_planes = int(np.prod([n for _, n in lead])) if lead else 1
        paged = len(pages) == n_planes
        chan_ax = next((a for a, n in lead if a == "C"), None)
        if chan_ax is None:
            # No explicit channel axis: a lone stack axis that is not depth or
            # time is the channels (ImageJ 'I', generic 'Q').
            cand = [a for a, n in lead if a not in "ZT" and n > 1]
            chan_ax = cand[0] if len(cand) == 1 else None
        fixed = {}
        for a, n in lead:
            if a == chan_ax:
                continue
            fixed[a] = (int(z) if (a == "Z" and z is not None) else (n // 2 if a == "Z" else 0))
            if not (0 <= fixed[a] < n):
                raise ImageFileError(f"--z {fixed[a]} is outside the stack (0..{n - 1})")
        n_chan = dict(lead).get(chan_ax, 1) if chan_ax else 1

        def page_index(c):
            idx, mult = 0, 1
            for a, n in reversed(lead):
                idx += (c if a == chan_ax else fixed[a]) * mult
                mult *= n
            return idx

        ome = {"pixel_size_um": None, "channels": []}
        if tf.is_ome:
            try:
                ome = _ome_meta(tf.ome_metadata, si)
            except Exception:
                pass
        ij = tf.imagej_metadata if tf.is_imagej else None
        px_um = ome["pixel_size_um"] or _tiff_resolution_um(kf)
        if ij and not ome["pixel_size_um"]:
            f = _um_factor(ij.get("unit"))
            try:
                xr = kf.tags["XResolution"].value
                if f and xr[0]:
                    px_um = (xr[1] / xr[0]) * f
            except Exception:
                pass

        channels = []
        if rgb:
            channels.append({"index": 0, "name": None, "page": page_index(0),
                             "file": os.path.basename(getattr(key.parent, "filename", path))})
        else:
            samples_as_channels = ("S" in axes and spp > 1 and n_chan == 1)
            count = spp if samples_as_channels else n_chan
            for c in range(count):
                pi = page_index(0 if samples_as_channels else c)
                pg = pages[pi] if (paged and pi < len(pages)) else (key if not paged else None)
                rec = {"index": c, "page": pi, "name": None,
                       "sample": c if samples_as_channels else None,
                       "missing": pg is None}
                if pg is not None:
                    rec["file"] = os.path.basename(getattr(pg.parent, "filename", path))
                o = ome["channels"][c] if c < len(ome["channels"]) else {}
                for k in ("name", "color", "window", "info"):
                    if o.get(k) is not None:
                        rec[k] = o[k]
                if rec["name"] is None and pg is not None:
                    try:
                        nm, col = _qpi_channel(pg.description)
                    except Exception:
                        nm, col = None, None
                    if nm:
                        rec["name"] = nm
                    if col and "color" not in rec:
                        rec["color"] = col
                if rec["name"] is None and ij:
                    labels = ij.get("Labels") or []
                    if c < len(labels) and str(labels[c]).strip():
                        rec["name"] = str(labels[c]).strip()
                if "window" not in rec and ij and ij.get("Ranges"):
                    rg = ij["Ranges"]
                    if 2 * c + 1 < len(rg) and rg[2 * c + 1] > rg[2 * c]:
                        rec["window"] = [float(rg[2 * c]), float(rg[2 * c + 1])]
                channels.append(rec)

        files = sorted({c.get("file") for c in channels if c.get("file")})
        multi_file = len(files) > 1 or any(c.get("missing") for c in channels)
        out = {
            "path": os.path.abspath(path),
            "format": "tiff",
            "flavor": ("ome-tiff" if tf.is_ome else "qptiff" if "PerkinElmer-QPI" in (key.description or "")[:400]
                       else "imagej" if tf.is_imagej else "tiff"),
            "kind": "brightfield" if rgb else "fluorescence",
            "width": int(W), "height": int(H),
            "dtype": str(lvl.dtype),
            "axes": axes, "shape": list(shape),
            "series": si, "n_series": len(tf.series),
            "levels": [[int(l.shape[l.axes.index("X")]), int(l.shape[l.axes.index("Y")])]
                       for l in s.levels],
            "compression": compression,
            "tiled": bool(kf.is_tiled),
            "pixel_size_um": px_um,
            "multi_file": bool(multi_file),
            "channels": channels,
            "notes": [],
        }
        if fixed.get("Z") is not None and dict(lead).get("Z", 1) > 1:
            out["notes"].append(f"z-stack of {dict(lead)['Z']} planes: using plane {fixed['Z']} "
                                f"(pass --z to choose another)")
        if not paged:
            # One page holding every plane (an uncompressed contiguous stack).
            out["notes"].append("planes are stored contiguously; the image is read whole")
        out["_reader"] = {"reader": "tiff", "path": os.path.abspath(path), "series": si,
                          "mode": "pages" if paged else "array",
                          "axes": axes, "fixed": fixed, "chan_ax": chan_ax, "rgb": bool(rgb)}
        return out


def open_zarr(path):
    """The node at `path`: a Zarr v3 folder through backend/zarrlite.py, because the
    environment's zarr-python cannot read one, and anything else through zarr-python."""
    from backend import zarrlite
    if zarrlite.is_v3(path):
        return zarrlite.open(path)
    import zarr  # noqa: WPS433
    return zarr.open(str(path), mode="r")


def _is_zarr_array(node):
    """A Zarr array, as opposed to a group, whichever library opened it."""
    return hasattr(node, "shape") and hasattr(node, "dtype")


def _probe_zarr(path, series, z):
    try:
        g = open_zarr(path)
    except Exception as e:
        raise ImageFileError(
            f"{os.path.basename(str(path).rstrip('/'))}: could not be opened as a Zarr store ({e})")
    raw_attrs = dict(getattr(g, "attrs", {}))
    attrs = raw_attrs.get("ome", raw_attrs)        # NGFF 0.5 nests under "ome"
    arr_path, scale, axes, unit = None, None, None, None
    if _is_zarr_array(g):
        arr = g
    else:
        ms = attrs.get("multiscales")
        if not ms:
            # A SpatialData store or a plate: point at the image inside it.
            inner = [k for k in ("images",) if k in g]
            hint = (f" It has an images/ group ({', '.join(list(g['images'].keys())[:6])}); "
                    f"pass one of those paths.") if inner else ""
            raise ImageFileError(f"{path}: no OME-NGFF 'multiscales' metadata here.{hint}")
        m = ms[int(series) if series is not None else 0]
        ds0 = m["datasets"][0]
        arr_path = ds0["path"]
        arr = g[arr_path]
        raw_axes = m.get("axes") or []
        axes = "".join((a["name"] if isinstance(a, dict) else str(a))[:1].upper()
                       for a in raw_axes) or None
        for a in raw_axes:
            if isinstance(a, dict) and a.get("name") == "x":
                unit = a.get("unit")
        for t in (ds0.get("coordinateTransformations") or []):
            if t.get("type") == "scale":
                scale = t.get("scale")
    shape = tuple(int(v) for v in arr.shape)
    if not axes or len(axes) != len(shape):
        axes = {2: "YX", 3: "CYX", 4: "CZYX", 5: "TCZYX"}.get(len(shape))
    if not axes or "Y" not in axes or "X" not in axes:
        raise ImageFileError(f"{path}: array of shape {shape} is not an image")
    H, W = shape[axes.index("Y")], shape[axes.index("X")]
    n_chan = shape[axes.index("C")] if "C" in axes else 1
    fixed = {}
    for i, a in enumerate(axes):
        if a in "CYX":
            continue
        n = shape[i]
        fixed[a] = int(z) if (a == "Z" and z is not None) else (n // 2 if a == "Z" else 0)
        if not (0 <= fixed[a] < n):
            raise ImageFileError(f"--z {fixed[a]} is outside the stack (0..{n - 1})")
    px_um = None
    # A SpatialData element's scale is relative to its own first level, and what it
    # means in the world is in its transform: only a unit it states is a pixel size.
    if scale and len(scale) == len(axes) and (unit or "spatialdata_attrs" not in raw_attrs):
        f = _um_factor(unit or "µm")
        sx = _num(scale[axes.index("X")])
        if sx and f:
            px_um = sx * f
    om = (attrs.get("omero") or {}).get("channels") or []
    # SpatialData keeps bare channel names next to (or instead of) omero.
    sd_names = attrs.get("channels_metadata", {}).get("channels") if isinstance(
        attrs.get("channels_metadata"), dict) else None
    channels = []
    for c in range(n_chan):
        rec = {"index": c, "name": None}
        o = om[c] if c < len(om) and isinstance(om[c], dict) else {}
        if o.get("label") not in (None, ""):
            rec["name"] = str(o["label"])
        elif sd_names and c < len(sd_names):
            lab = sd_names[c].get("label") if isinstance(sd_names[c], dict) else sd_names[c]
            if lab not in (None, ""):
                rec["name"] = str(lab)
        col = _hex_color(o.get("color"))
        if col:
            rec["color"] = col
        w = o.get("window") or {}
        lo, hi = _num(w.get("start")), _num(w.get("end"))
        if lo is not None and hi is not None and hi > lo:
            rec["window"] = [lo, hi]
        if o.get("active") is not None:
            rec["visible"] = bool(o.get("active"))
        channels.append(rec)
    # Three 8-bit channels named r/g/b (or unnamed) are a colour picture.
    names = [str(c.get("name") or "").lower() for c in channels]
    rgb = (n_chan == 3 and str(arr.dtype) == "uint8"
           and (names == ["r", "g", "b"] or names == ["red", "green", "blue"]
                or names == ["0", "1", "2"] or (not any(names) and not om)))
    levels = [[W, H]]
    if not _is_zarr_array(g):
        for ds in m["datasets"][1:]:
            try:
                a = g[ds["path"]]
                levels.append([int(a.shape[axes.index("X")]), int(a.shape[axes.index("Y")])])
            except Exception:
                break
    return {
        "path": os.path.abspath(str(path)),
        "format": "zarr", "flavor": "ome-zarr",
        "kind": "brightfield" if rgb else "fluorescence",
        "width": int(W), "height": int(H), "dtype": str(arr.dtype),
        "axes": axes, "shape": list(shape), "series": int(series or 0), "n_series": 1,
        "levels": levels,
        "compression": str(getattr(arr, "compressor", None) and arr.compressor.codec_id),
        "tiled": True, "pixel_size_um": px_um, "multi_file": False,
        "channels": ([{"index": 0, "name": None}] if rgb else channels),
        "notes": ([f"z-stack: using plane {fixed['Z']} (pass --z to choose another)"]
                  if "Z" in fixed and shape[axes.index("Z")] > 1 else []),
        "_reader": {"reader": "zarr", "path": os.path.abspath(str(path)), "array": arr_path,
                    "mode": "pages", "axes": axes, "fixed": fixed, "rgb": bool(rgb),
                    "chunk_rows": int(arr.chunks[axes.index("Y")]) if arr.chunks else 256},
    }


def _probe_raster(path):
    import cv2  # noqa: WPS433

    img = cv2.imread(path, cv2.IMREAD_UNCHANGED)
    if img is None:
        raise ImageFileError(f"{os.path.basename(path)}: OpenCV could not decode it")
    H, W = img.shape[:2]
    spp = 1 if img.ndim == 2 else img.shape[2]
    rgb = spp >= 3
    return {
        "path": os.path.abspath(path), "format": "raster",
        "flavor": os.path.splitext(path)[1].lstrip(".").lower(),
        "kind": "brightfield" if rgb else "fluorescence",
        "width": int(W), "height": int(H), "dtype": str(img.dtype),
        "axes": "YXS" if rgb else "YX", "shape": list(img.shape), "series": 0, "n_series": 1,
        "levels": [[int(W), int(H)]], "compression": None, "tiled": False,
        "pixel_size_um": None, "multi_file": False,
        "channels": [{"index": 0, "name": None}], "notes": [],
        "_reader": {"reader": "raster", "path": os.path.abspath(path), "mode": "array",
                    "rgb": bool(rgb)},
    }


# ---------------------------------------------------------------------------
# Reading. `pages` mode decodes only the segments a band of rows touches, in
# the workers; `array` mode reads the image once in the parent (small files,
# and the layouts whose planes are not addressable one at a time).
# ---------------------------------------------------------------------------

def _store_dtype(src_dtype, rgb):
    """What a level block holds: uint8, uint16 or float32."""
    dt = np.dtype(src_dtype)
    if rgb or dt == np.uint8:
        return np.dtype(np.uint8)
    if dt == np.uint16:
        return np.dtype(np.uint16)
    return np.dtype(np.float32)


def _to_store(a, store, rgb):
    """Cast a block of source pixels to the level-block dtype."""
    if rgb:
        if a.dtype == np.uint8:
            return a
        if a.dtype == np.uint16:
            return (a >> 8).astype(np.uint8)
        f = np.nan_to_num(a.astype(np.float32))
        return np.clip(f * (255.0 if f.max() <= 1.0 else 1.0), 0, 255).astype(np.uint8)
    if a.dtype == store:
        return a
    if store == np.float32:
        return np.nan_to_num(a.astype(np.float32), nan=0.0, posinf=0.0, neginf=0.0)
    return a.astype(store)


def _tiff_rows(page, r0, r1, out, sample=None):
    """Decode rows [r0, r1) of one TIFF page into `out` (pre-zeroed).

    `out` is (rows, W) for one plane or (rows, W, 3) for an RGB page. Only the
    tiles / strips that intersect the band are read and decoded.
    """
    kf = page.keyframe
    fh = page.parent.filehandle
    # tifffile parses the sibling files of a multi-file OME set and closes them
    # again; the page survives, its handle has to be reopened.
    if fh.closed:
        fh.open()
    H, W = int(kf.imagelength), int(kf.imagewidth)
    offsets, counts = page.dataoffsets, page.databytecounts
    spp = int(kf.samplesperpixel)
    separate = spp > 1 and int(kf.planarconfig) == 2
    planes = spp if separate else 1
    args = {}
    if int(kf.compression) in (6, 7, 34892, 33007):
        args["jpegtables"] = page.jpegtables
        args["jpegheader"] = kf.jpegheader
    decode = kf.decode
    if kf.is_tiled:
        tw, tl = int(kf.tilewidth), int(kf.tilelength)
        ntx = (W + tw - 1) // tw
        per_plane = ntx * ((H + tl - 1) // tl)
        wanted = [(s, s * per_plane + ty * ntx + tx)
                  for s in range(planes)
                  for ty in range(r0 // tl, (r1 - 1) // tl + 1)
                  for tx in range(ntx)]
    else:
        rps = int(kf.rowsperstrip) or H
        per_plane = (H + rps - 1) // rps
        wanted = [(s, s * per_plane + st)
                  for s in range(planes)
                  for st in range(r0 // rps, (r1 - 1) // rps + 1)]
    for s, idx in wanted:
        if idx >= len(offsets) or not counts[idx]:
            continue                               # a sparse segment is zeros
        fh.seek(offsets[idx])
        seg, pos, _ = decode(fh.read(counts[idx]), idx, **args)
        if seg is None:
            continue
        seg = seg[0]                               # depth 0 -> (h, w, samples)
        h0, w0 = int(pos[2]), int(pos[3])
        a0, a1 = max(h0, r0), min(h0 + seg.shape[0], r1)
        b1 = min(w0 + seg.shape[1], W)
        if a1 <= a0 or b1 <= w0:
            continue
        blk = seg[a0 - h0:a1 - h0, :b1 - w0]
        if out.ndim == 3:                          # RGB target
            if separate:
                if s < 3:
                    out[a0 - r0:a1 - r0, w0:b1, s] = blk[:, :, 0]
            else:
                out[a0 - r0:a1 - r0, w0:b1, :] = blk[:, :, :3]
        elif separate:
            if sample is None or s == sample:
                out[a0 - r0:a1 - r0, w0:b1] = blk[:, :, 0]
        else:
            out[a0 - r0:a1 - r0, w0:b1] = blk[:, :, sample or 0]


def _zarr_index(reader, c, r0, r1):
    idx = []
    for a in reader["axes"]:
        if a == "Y":
            idx.append(slice(r0, r1))
        elif a == "X":
            idx.append(slice(None))
        elif a == "C":
            idx.append(slice(None) if c is None else c)
        else:
            idx.append(reader["fixed"].get(a, 0))
    return tuple(idx)


def _read_whole(reader, channels):
    """`array` mode: the level-0 planes, read once in the parent.

    Returns {channel index: (H, W) array} for a fluorescence image, or
    {0: (H, W, 3) uint8-compatible array} for a colour one.
    """
    if reader["reader"] == "raster":
        import cv2  # noqa: WPS433
        img = cv2.imread(reader["path"], cv2.IMREAD_UNCHANGED)
        if img is None:
            raise ImageFileError(f"{reader['path']}: could not be decoded")
        if img.ndim == 3:
            return {0: np.ascontiguousarray(img[:, :, 2::-1])}     # BGR(A) -> RGB
        return {0: img}
    tifffile = _need_tifffile()
    with tifffile.TiffFile(reader["path"]) as tf:
        lvl = tf.series[reader["series"]].levels[0]
        arr = lvl.asarray()
        axes = lvl.axes
    if reader.get("rgb"):
        idx = tuple(slice(None) if a in "YXS" else reader["fixed"].get(a, 0) for a in axes)
        return {0: arr[idx][..., :3]}
    out = {}
    for ch in channels:
        idx = []
        for a in axes:
            if a in "YX":
                idx.append(slice(None))
            elif a == reader.get("chan_ax"):
                idx.append(ch["index"])
            elif a == "S":
                idx.append(ch.get("sample") or 0)
            else:
                idx.append(reader["fixed"].get(a, 0))
        out[ch["index"]] = arr[tuple(idx)]
    return out


# ---------------------------------------------------------------------------
# Worker side. One fork'd pool for every stage of every channel, the same shape
# as imagepyramid.py's: each task is a tuple whose first element is the stage.
# ---------------------------------------------------------------------------

_W: dict = {}


def _w_init():
    import cv2  # noqa: WPS433
    cv2.setNumThreads(1)             # the pool already saturates the machine
    _W.clear()
    _W.update(cv2=cv2, src={}, shm={}, gen=0)


def _w_gen(gen):
    """Drop the previous channel's /dev/shm mappings before the next one."""
    if _W.get("gen") == gen:
        return
    for s, _ in _W["shm"].values():
        try:
            s.close()
        except Exception:
            pass
    _W["shm"].clear()
    _W["gen"] = gen


def _w_arr(name, shape, dtype):
    got = _W["shm"].get(name)
    if got is None:
        s = shared_memory.SharedMemory(name=name)
        got = (s, np.ndarray(tuple(shape), np.dtype(dtype), buffer=s.buf))
        _W["shm"][name] = got
    return got[1]


def _w_source(reader):
    key = (reader["reader"], reader["path"], reader.get("series"), reader.get("array"))
    h = _W["src"].get(key)
    if h is None:
        if reader["reader"] == "tiff":
            tf = _need_tifffile().TiffFile(reader["path"])
            h = (tf, tf.series[reader["series"]].levels[0].pages)
        else:
            g = open_zarr(reader["path"])
            h = (g, g[reader["array"]] if reader.get("array") is not None else g)
        _W["src"][key] = h
    return h


def _t_load(t):
    """Read source rows [r0, r1) of one channel into its level-0 block."""
    _, gen, reader, chan, name, shape, dtype, r0, r1 = t
    _w_gen(gen)
    out = _w_arr(name, shape, dtype)
    rgb = bool(reader.get("rgb"))
    store = np.dtype(dtype)
    _, src = _w_source(reader)
    if reader["reader"] == "tiff":
        page = src[chan["page"]]
        kf = page.keyframe
        W = int(kf.imagewidth)
        buf = np.zeros((r1 - r0, W, 3) if rgb else (r1 - r0, W), kf.dtype)
        _tiff_rows(page, r0, r1, buf, sample=chan.get("sample"))
    else:
        buf = np.asarray(src[_zarr_index(reader, None if rgb else chan["index"], r0, r1)])
        if rgb:
            buf = np.moveaxis(buf, 0, -1)          # (3, rows, W) -> (rows, W, 3)
    buf = _to_store(buf, store, rgb)
    if rgb:
        for c in range(3):
            out[c, r0:r1, :] = buf[:, :, c]
    else:
        out[r0:r1, :] = buf
    return int(buf.nbytes)


def _t_stats(t):
    """Exact counts of level-0 rows [r0, r1): (hist, min, max, diff).

    `diff` describes |a[y, x+1] - a[y, x]| over pairs where neither pixel is
    zero (padding): a 256-bin histogram for integer data, a median for float.
    Its median is the pixel noise, and unlike the histogram's width it does not
    grow with how much of the image is signal.
    """
    _, gen, name, shape, dtype, r0, r1, frange = t
    _w_gen(gen)
    a = _w_arr(name, shape, dtype)[r0:r1]
    dt = np.dtype(dtype)
    if dt == np.float32:
        if frange is None:                         # first pass: the range
            return None, float(a.min()), float(a.max()), None
        h, _ = np.histogram(a, bins=65536, range=frange)
        sub = a[::4]
        d = np.abs(sub[:, 1:] - sub[:, :-1])[(sub[:, 1:] != 0) & (sub[:, :-1] != 0)]
        return (h.astype(np.int64), float(a.min()), float(a.max()),
                float(np.median(d)) if d.size else None)
    n = 256 if dt == np.uint8 else 65536
    sub = a[::2].astype(np.int32)
    d = np.abs(sub[:, 1:] - sub[:, :-1])[(sub[:, 1:] != 0) & (sub[:, :-1] != 0)]
    dh = np.bincount(np.minimum(d, 255), minlength=256).astype(np.int64)
    return (np.bincount(a.ravel(), minlength=n).astype(np.int64),
            float(a.min()), float(a.max()), dh)


def noise_sigma(diffs):
    """Pixel-noise sigma from the per-band `diff` results of _t_stats."""
    diffs = [d for d in diffs if d is not None]
    if not diffs:
        return 0.0
    if not isinstance(diffs[0], np.ndarray):
        return float(np.median(diffs)) * _MAD_SIGMA
    h = np.sum(diffs, axis=0).astype(np.float64)
    total = h.sum()
    if total <= 0:
        return 0.0
    c = np.cumsum(h)
    m = int(np.searchsorted(c, total / 2.0, side="left"))
    # Interpolate inside the integer bin: a median of 1 against 2 would
    # otherwise be the only two answers a clean image can give.
    below = c[m - 1] if m > 0 else 0.0
    med = max(0.0, m - 0.5 + (total / 2.0 - below) / max(h[m], 1.0))
    return med * _MAD_SIGMA


def _t_ds(t):
    """Halve rows [o0, o1) of one level into the next (INTER_AREA, in intensity)."""
    _, gen, sname, sshape, dname, dshape, dtype, planar, o0, o1 = t
    _w_gen(gen)
    cv2 = _W["cv2"]
    src = _w_arr(sname, sshape, dtype)
    dst = _w_arr(dname, dshape, dtype)
    if planar:
        ow = dshape[2]
        for c in range(3):
            cv2.resize(src[c, o0 * 2:o1 * 2, :ow * 2], (ow, o1 - o0),
                       dst=dst[c, o0:o1], interpolation=cv2.INTER_AREA)
    else:
        ow = dshape[1]
        cv2.resize(src[o0 * 2:o1 * 2, :ow * 2], (ow, o1 - o0),
                   dst=dst[o0:o1], interpolation=cv2.INTER_AREA)
    return 0


def _sqrt_ends(enc):
    """(sqrt(floor), sqrt(R + floor)) of a sqrt code, R = hi - lo."""
    lo, hi = float(enc["range"][0]), float(enc["range"][1])
    f = max(0.0, float(enc.get("floor") or 0.0))
    return math.sqrt(f), math.sqrt(max(hi - lo, 1e-12) + f)


def encode_values(a, enc):
    """Source intensities -> 8-bit tile codes (the inverse is in the docstring)."""
    lo, hi = float(enc["range"][0]), float(enc["range"][1])
    span = hi - lo if hi > lo else 1.0
    v = np.clip(np.asarray(a, dtype=np.float64) - lo, 0.0, span)
    if enc.get("type") == "sqrt":
        s0, s1 = _sqrt_ends(enc)
        t = (np.sqrt(v + s0 * s0) - s0) / (s1 - s0)
    else:
        t = v / span
    return (t * 255.0 + 0.5).astype(np.uint8)


def decode_codes(codes, enc):
    """8-bit tile codes -> source intensities (what the client's shader does)."""
    lo, hi = float(enc["range"][0]), float(enc["range"][1])
    t = np.asarray(codes, dtype=np.float64) / 255.0
    if enc.get("type") == "sqrt":
        s0, s1 = _sqrt_ends(enc)
        return lo + np.square(t * (s1 - s0) + s0) - s0 * s0
    return lo + t * (hi - lo)


def _t_tile(t):
    """Code + encode + write one tile-row of one level."""
    (_, gen, name, shape, dtype, planar, level, ty, ldir, ext, params, tile,
     blank_min, blank_max, enc, lut_name) = t
    _w_gen(gen)
    cv2 = _W["cv2"]
    a = _w_arr(name, shape, dtype)
    H, W = (shape[1], shape[2]) if planar else (shape[0], shape[1])
    lut = _w_arr(lut_name, (65536,), np.uint8) if lut_name else None
    identity = enc is None
    y0, y1 = ty * tile, min(ty * tile + tile, H)
    nx = (W + tile - 1) // tile
    d = os.path.join(ldir, str(level))
    os.makedirs(d, exist_ok=True)
    nw = nblank = nbytes = 0
    present = []
    for tx in range(nx):
        x0, x1 = tx * tile, min(tx * tile + tile, W)
        if planar:
            sub = a[:, y0:y1, x0:x1]
            if int(sub.min()) >= blank_min:
                nblank += 1
                continue
            img = np.empty((y1 - y0, x1 - x0, 3), np.uint8)
            for c in range(3):
                img[:, :, c] = sub[2 - c]          # cv2.imencode reads memory as BGR
        else:
            sub = a[y0:y1, x0:x1]
            if identity:
                img = np.ascontiguousarray(sub)
            elif lut is not None:
                img = lut[sub]
            else:
                img = encode_values(sub, enc)
            if int(img.max()) <= blank_max:
                nblank += 1
                continue
        ok, buf = cv2.imencode(ext, img, params)
        if not ok:
            continue
        b = buf.tobytes()
        with open(os.path.join(d, f"{tx}_{ty}.{ext[1:]}"), "wb") as fh:
            fh.write(b)
        nw += 1
        nbytes += len(b)
        present.append(tx)
    return (level, ty, nw, nblank, nbytes, present)


_DISPATCH = {"load": _t_load, "stats": _t_stats, "ds": _t_ds, "tile": _t_tile}


def _task(t):
    return _DISPATCH[t[0]](t)


# ---------------------------------------------------------------------------
# Statistics -> window -> code
# ---------------------------------------------------------------------------

def _percentile(hist, values, q, skip=None):
    """Value at cumulative share `q` of `hist` (bin `skip` left out)."""
    h = hist.astype(np.float64)
    if skip is not None and 0 <= skip < h.size:
        h = h.copy()
        h[skip] = 0.0
    total = h.sum()
    if total <= 0:
        return float(values[0])
    i = int(np.searchsorted(np.cumsum(h), q * total, side="left"))
    return float(values[min(i, values.size - 1)])


def channel_stats(hist, values):
    """Summary of one channel's exact level-0 histogram (`values` = bin values)."""
    nz = np.flatnonzero(hist)
    if nz.size == 0:
        return {"min": 0.0, "max": 0.0, "auto": [0.0, 1.0], "pad_bin": None}
    lo_i, hi_i = int(nz[0]), int(nz[-1])
    total = float(hist.sum())
    pad = lo_i if hist[lo_i] / total > _PAD_SHARE else None
    st = {"min": float(values[lo_i]), "max": float(values[hi_i]), "pad_bin": pad}
    for key, q in _STAT_PCTS:
        st[key] = _percentile(hist, values, q)
    a_lo = _percentile(hist, values, _AUTO_LO, skip=pad)
    a_hi = _percentile(hist, values, _AUTO_HI, skip=pad)
    if not a_hi > a_lo:
        a_lo, a_hi = st["min"], st["max"]
    if not a_hi > a_lo:
        a_hi = a_lo + 1.0
    st["auto"] = [a_lo, a_hi]
    return st


def choose_encoding(stats, window, store_dtype, sigma=0.0):
    """The code for one channel (see the module docstring).

    `sigma` is the pixel noise in source units (noise_sigma). The range comes
    from the window and the percentiles; the curve's floor is then the one
    value that makes that noise span CODES_PER_SIGMA code steps at the black
    end. Nothing here assumes a unit — a float image scaled 0-1 gets the same
    code as the same image in counts.
    """
    dt = np.dtype(store_dtype)
    if dt == np.uint8:
        return {"type": "linear", "range": [0.0, 255.0]}
    w_lo, w_hi = window
    span = max(w_hi - w_lo, 1e-9)
    a_lo, a_hi = stats["auto"]
    lo = max(stats["min"], min(w_lo, a_lo))
    hi = min(stats["max"], max(stats.get("p99.99", w_hi), w_hi + 3.0 * span, a_hi))
    if not hi > lo:
        lo, hi = stats["min"], max(stats["max"], stats["min"] + 1.0)
    if dt == np.uint16:
        lo, hi = float(math.floor(lo)), float(math.ceil(hi))
        # Never finer than one code per count: there is nothing below a count.
        hi = max(hi, lo + 255.0)
        sigma = max(float(sigma), 1.0)
    else:
        sigma = max(float(sigma), (hi - lo) / 65536.0)
    R = hi - lo
    # codes per sigma at the black end = 255*sigma / (2*(sqrt(f*(R+f)) - f));
    # setting that to K and solving for the floor f:
    A = 255.0 * sigma / (2.0 * CODES_PER_SIGMA)
    if R <= 2.2 * A:
        # The range is so few sigmas wide that a straight line already resolves
        # the noise; a curve would only spend codes on it.
        return {"type": "linear", "range": [lo, hi]}
    return {"type": "sqrt", "range": [lo, hi], "floor": A * A / (R - 2.0 * A)}


def _is_identity(enc):
    return enc is None or (enc.get("type") == "linear" and list(enc["range"]) == [0.0, 255.0])


# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------

def _shm_free():
    try:
        st = os.statvfs("/dev/shm")
        return st.f_bavail * st.f_frsize
    except Exception:
        return None


def _select_channels(info, channels, exclude):
    """The probe's channel records the user asked for, in file order."""
    chans = [c for c in info["channels"] if not c.get("missing")]

    def match(tokens):
        want_i = {int(t) for t in tokens if re.fullmatch(r"\d+", t)}
        want_n = {t.strip().lower() for t in tokens if not re.fullmatch(r"\d+", t)}
        return lambda c: (c["index"] in want_i
                          or str(c.get("name") or "").strip().lower() in want_n)

    if channels:
        keep = match([str(t) for t in channels])
        picked = [c for c in chans if keep(c)]
        if not picked:
            names = ", ".join(str(c.get("name") or c["index"]) for c in chans[:12])
            raise ImageFileError(f"none of the requested channels is in the image "
                                 f"(it has: {names}{'…' if len(chans) > 12 else ''})")
        chans = picked
    if exclude:
        drop = match([str(t) for t in exclude])
        chans = [c for c in chans if not drop(c)]
    return chans


def build_layers(image_path, out_dir, *, group=None, label=None, channels=None,
                 exclude=None, kind=None, series=None, z=None, tile_size=TILE_SIZE,
                 codec="jpeg", quality=None, workers=DEFAULT_WORKERS,
                 transform=None, taken=(), blank_hires_min=BLANK_HIRES_MIN,
                 blank_gray_max=BLANK_GRAY_MAX, progress=None):
    """Tile one image file into ``out_dir/images/<layer>/…``.

    Returns ``(group_record, [layer_record, ...])`` ready for meta.images, or
    raises ImageFileError. ``taken`` is the layer names already in use, so a
    second image never overwrites the first one's tiles.
    """
    t_all = time.perf_counter()
    rep = _Reporter(progress)
    import cv2  # noqa: WPS433

    info = probe(image_path, series=series, z=z)
    reader = info["_reader"]
    rgb = bool(reader.get("rgb"))
    if kind == "fluorescence" and rgb:
        raise ImageFileError("this file is a colour (RGB) image; it can only be attached "
                             "as brightfield")
    H, W = info["height"], info["width"]
    missing = [c for c in info["channels"] if c.get("missing")]
    for c in missing:
        rep.warn(f"channel {c['index']} ({c.get('name') or 'unnamed'}): its file is not "
                 f"next to {os.path.basename(image_path)}; skipped")
    chans = [info["channels"][0]] if rgb else _select_channels(info, channels, exclude)
    if not chans:
        raise ImageFileError("no readable channel in the image")

    gid = _slug(group) if group else _default_group(info)
    glabel = label or (_pretty(group) if group else _default_label(info))
    store = _store_dtype(info["dtype"], rgb)
    planar = rgb
    shapes = _level_shapes(H, W, planar, int(tile_size))
    need = sum(int(np.prod(s)) for s in shapes) * store.itemsize
    free = _shm_free()
    if free is not None and need > free:
        raise ImageFileError(
            f"the pyramid of one channel needs {need / 1e9:.1f} GB of /dev/shm and "
            f"{free / 1e9:.1f} GB is free (a container's default is 64 MB; raise --shm-size)")

    nworkers = max(1, min(int(workers), os.cpu_count() or 1))
    images_root = os.path.join(out_dir, "images")
    os.makedirs(images_root, exist_ok=True)
    rep(1, f"{os.path.basename(image_path)}: {info['flavor']}, {W}x{H} {info['dtype']}, "
           f"{len(chans)} channel(s), {info['compression'] or 'uncompressed'} "
           f"({nworkers} workers)")

    whole = None
    if reader["mode"] == "array":
        whole = _read_whole(reader, chans)

    # Warm the resource tracker before forking — see imagepyramid.py for why.
    _warm = shared_memory.SharedMemory(create=True, size=1)
    _warm.close()
    _warm.unlink()
    pool = mp.get_context("fork").Pool(nworkers, initializer=_w_init)
    layers, used = [], set(taken)
    try:
        for ci, ch in enumerate(chans):
            base = 2 + (ci * 96) // len(chans)
            name = _layer_name(gid, ch, rgb, used)
            used.add(name)
            lm = _build_channel(
                pool, cv2, reader, ch, name, glabel, info, store, planar, shapes,
                images_root, int(tile_size), codec, quality, nworkers, blank_hires_min,
                blank_gray_max, rep, base, ci + 1, whole)
            if lm is None:
                continue
            lm["group"] = gid
            layers.append(lm)
    finally:
        pool.close()
        pool.join()
    if not layers:
        raise ImageFileError("no channel produced tiles")

    grp = {"id": gid, "label": glabel,
           "kind": "brightfield" if rgb else "fluorescence",
           "layers": [l["name"] for l in layers],
           "source": {"file": os.path.basename(str(image_path).rstrip("/")),
                      "format": info["flavor"], "dtype": info["dtype"],
                      "pixel_size_um": info["pixel_size_um"]}}
    if transform is not None:
        grp["transform"] = [[_json_num(v) for v in row] for row in transform]
    n_tiles = sum(sum(L["n_tiles"] for L in l["levels"]) for l in layers)
    n_bytes = sum(sum(L["bytes"] for L in l["levels"]) for l in layers)
    rep(100, f"{glabel}: {len(layers)} layer(s), {n_tiles:,} tiles, {n_bytes / 1e6:.1f} MB, "
             f"{time.perf_counter() - t_all:.1f}s")
    return grp, layers


def _default_group(info):
    p = info["path"].rstrip("/")
    base = os.path.basename(p)
    stem = re.sub(r"(\.ome)?\.(tiff?|btf|qptiff|zarr(\.zip)?|png|jpe?g|bmp|webp)$", "",
                  base, flags=re.I)
    # A multi-file OME set is named by its folder: each file is one channel.
    if info.get("multi_file"):
        stem = os.path.basename(os.path.dirname(p)) or stem
    return _slug(stem, "image")


def _default_label(info):
    if info["kind"] == "brightfield":
        g = _default_group(info)
        return "H&E" if re.search(r"(^|_)h(_?and_?|_?&_?|_)?e(_|$)", g) else _pretty(g)
    return _pretty(_default_group(info))


def _layer_name(gid, ch, rgb, used):
    base = gid if rgb else f"{gid}_{ch['index']:02d}_{_slug(ch.get('name'), 'ch')}"
    name, k = base, 2
    while name in used:
        name, k = f"{base}_{k}", k + 1
    return name


def _build_channel(pool, cv2, reader, ch, lname, glabel, info, store, planar, shapes,
                   images_root, tile, codec, quality, nworkers, blank_min, blank_max,
                   rep, base_pct, gen, whole):
    H, W = info["height"], info["width"]
    nlv = len(shapes)
    ldir = os.path.join(images_root, lname)
    shutil.rmtree(ldir, ignore_errors=True)
    os.makedirs(ldir, exist_ok=True)
    # A colour picture, or the only channel of an image nobody named, is called
    # what the image is called.
    solo = planar or (len(info["channels"]) == 1 and not ch.get("name"))
    label = ch.get("name") or (glabel if solo else f"Channel {ch['index'] + 1}")
    dts = store.str

    shms, lut_shm = [], None
    try:
        names = []
        for sh in shapes:
            s = shared_memory.SharedMemory(create=True, size=int(np.prod(sh)) * store.itemsize)
            shms.append(s)
            names.append(s.name)

        # --- 1. level 0 -----------------------------------------------------
        t0 = time.perf_counter()
        if whole is not None:
            a0 = np.ndarray(shapes[0], store, buffer=shms[0].buf)
            src = _to_store(np.asarray(whole[0 if planar else ch["index"]]), store, planar)
            if planar:
                for c in range(3):
                    a0[c] = src[:, :, c]
            else:
                a0[:] = src
        else:
            rows = _band_rows(reader, info)
            bands = [(r, min(r + rows, H)) for r in range(0, H, rows)]
            pool.map(_task, [("load", gen, reader, ch, names[0], shapes[0], dts, a, b)
                             for a, b in bands], chunksize=1)
        t_load = time.perf_counter() - t0

        # --- 2. halve, level by level, in intensity -------------------------
        t0 = time.perf_counter()
        for L in range(nlv - 1):
            oh = shapes[L + 1][1] if planar else shapes[L + 1][0]
            nb = min(nworkers, max(1, oh // 64))
            edges = [round(i * oh / nb) for i in range(nb + 1)]
            pool.map(_task, [("ds", gen, names[L], shapes[L], names[L + 1], shapes[L + 1],
                              dts, planar, edges[i], edges[i + 1])
                             for i in range(nb) if edges[i + 1] > edges[i]], chunksize=1)
        t_ds = time.perf_counter() - t0

        # --- 3. exact level-0 statistics, then the window and the code ------
        enc = stats = window = auto = hist256 = None
        if not planar:
            t0 = time.perf_counter()
            nb = min(nworkers * 2, max(1, H // 256))
            edges = [round(i * H / nb) for i in range(nb + 1)]
            bands = [(edges[i], edges[i + 1]) for i in range(nb) if edges[i + 1] > edges[i]]
            frange = None
            if store == np.float32:
                mm = pool.map(_task, [("stats", gen, names[0], shapes[0], dts, a, b, None)
                                      for a, b in bands], chunksize=1)
                f_lo, f_hi = min(m[1] for m in mm), max(m[2] for m in mm)
                frange = (f_lo, f_hi if f_hi > f_lo else f_lo + 1.0)
            parts = pool.map(_task, [("stats", gen, names[0], shapes[0], dts, a, b, frange)
                                     for a, b in bands], chunksize=1)
            hist = np.sum([p[0] for p in parts], axis=0)
            sigma = noise_sigma([p[3] for p in parts])
            if store == np.float32:
                step = (frange[1] - frange[0]) / 65536.0
                values = frange[0] + (np.arange(65536) + 0.5) * step
            else:
                values = np.arange(hist.size, dtype=np.float64)
            stats = channel_stats(hist, values)
            auto = stats.pop("auto")
            stats.pop("pad_bin", None)
            hint = ch.get("window")
            window = ([float(hint[0]), float(hint[1])]
                      if hint and hint[1] > hint[0] else list(auto))
            enc = choose_encoding({**stats, "auto": auto}, window, store, sigma)
            stats["noise"] = sigma
            codes = encode_values(values, enc)
            hist256 = np.bincount(codes, weights=hist, minlength=256).astype(np.int64)
            if store == np.uint16:
                lut_shm = shared_memory.SharedMemory(create=True, size=65536)
                np.ndarray((65536,), np.uint8, buffer=lut_shm.buf)[:] = codes
            t_stats = time.perf_counter() - t0
        else:
            t_stats = 0.0

        # An 8-bit source is stored as it is: no table, no formula. (A 16-bit
        # one whose code happens to be linear 0-255 still goes through the
        # table: the encoder takes 8-bit pixels only.)
        task_enc = None if (planar or (store == np.uint8 and _is_identity(enc))) else enc
        if quality is None and task_enc is not None:
            quality = JPEG_QUALITY_CODED
        ext, params, mime, subsampling, q = _encode_params(
            cv2, codec, 3 if planar else 1, quality)

        # --- 4. tile + encode + write, every level in one flat list ---------
        t0 = time.perf_counter()
        tasks = []
        for L, sh in enumerate(shapes):
            hh = sh[1] if planar else sh[0]
            tasks += [("tile", gen, names[L], sh, dts, planar, L, ty, ldir, ext, params,
                       tile, blank_min, blank_max, task_enc,
                       lut_shm.name if lut_shm is not None else None)
                      for ty in range((hh + tile - 1) // tile)]
        out = pool.map(_task, tasks, chunksize=1)
        t_tile = time.perf_counter() - t0
    finally:
        for s in shms + ([lut_shm] if lut_shm is not None else []):
            try:
                s.close()
                s.unlink()
            except Exception:
                pass

    acc = {L: [0, 0, 0, []] for L in range(nlv)}
    for L, ty, nw, nblank, nbytes, present in out:
        a = acc[L]
        a[0] += nw
        a[1] += nblank
        a[2] += nbytes
        a[3] += [(tx, ty) for tx in present]
    levels = []
    for L, sh in enumerate(shapes):
        lh, lw = (sh[1], sh[2]) if planar else (sh[0], sh[1])
        cols, rows_ = (lw + tile - 1) // tile, (lh + tile - 1) // tile
        nw, nblank, nbytes, present = acc[L]
        levels.append({
            "level": L, "z": -L, "width": int(lw), "height": int(lh),
            "cols": int(cols), "rows": int(rows_),
            "world_width": float(lw * (2 ** L)), "world_height": float(lh * (2 ** L)),
            "n_tiles": int(nw), "bytes": int(nbytes),
            "tile_mask_b64": _pack_mask(present, cols, rows_),
        })
    n_tiles = sum(l["n_tiles"] for l in levels)
    n_bytes = sum(l["bytes"] for l in levels)
    rep(base_pct, f"  {label}: {nlv} levels, {n_tiles:,} tiles, {n_bytes / 1e6:.1f} MB "
                  f"[load {t_load:.1f}s halve {t_ds:.1f}s stats {t_stats:.1f}s "
                  f"tile {t_tile:.1f}s]"
                  + (f" window {_json_num(window[0])}-{_json_num(window[1])}"
                     f" code {_json_num(enc['range'][0])}-{_json_num(enc['range'][1])}"
                     if enc else ""))
    if n_tiles == 0:
        rep.warn(f"{label}: every tile is blank; the layer is left out")
        shutil.rmtree(ldir, ignore_errors=True)
        return None

    lm = {
        "name": lname, "label": label, "path": f"images/{lname}",
        "channels": 3 if planar else 1, "mime": mime, "quality": int(q),
        "subsampling": subsampling, "width": int(W), "height": int(H),
        "microns_per_pixel": info["pixel_size_um"],
        # imagepyramid.py's key for "the source range the 8-bit code spans".
        "display_range": ([_json_num(v) for v in enc["range"]] if enc else None),
        "n_levels": int(nlv), "min_z": -(nlv - 1), "max_z": 0,
        "bounds": [0.0, 0.0, float(W), float(H)],
        "kind": "brightfield" if planar else "fluorescence",
        "source_dtype": info["dtype"],
    }
    if enc:
        lm["encoding"] = {"type": enc["type"], "range": [_json_num(v) for v in enc["range"]]}
        if enc["type"] == "sqrt":
            lm["encoding"]["floor"] = _json_num(enc["floor"])
        lm["window"] = [_json_num(v) for v in window]
        lm["auto_window"] = [_json_num(v) for v in auto]
        lm["stats"] = {k: _json_num(v) for k, v in stats.items()}
        lm["histogram"] = [int(v) for v in hist256]
    for k in ("color", "info", "visible"):
        if ch.get(k) is not None:
            lm[k] = ch[k]
    lm["levels"] = levels
    return lm


def _band_rows(reader, info):
    """Rows per load task: whole storage units, so no segment is decoded twice."""
    if reader["reader"] == "zarr":
        return max(64, int(reader.get("chunk_rows") or 256))
    tifffile = _need_tifffile()
    with tifffile.TiffFile(reader["path"]) as tf:
        pages = tf.series[reader["series"]].levels[0].pages
        kf = next(p for p in pages if p is not None).keyframe
        if kf.is_tiled:
            return int(kf.tilelength)
        rps = int(kf.rowsperstrip) or info["height"]
        return rps * max(1, 256 // max(1, rps))


# ---------------------------------------------------------------------------
# meta.images: merge, attach, remove
# ---------------------------------------------------------------------------

def _atomic_json(path, obj):
    tmp = f"{path}.tmp-{os.getpid()}"
    with open(tmp, "w") as f:
        json.dump(obj, f, indent=1)
    os.replace(tmp, path)


def merge_images(existing, group, layers, *, tile_size, codec):
    """meta.images with one group added (or replaced, by id)."""
    im = dict(existing) if existing else {
        "source": "files", "tile_size": int(tile_size), "codec": codec,
        "ext": "jpg" if codec == "jpeg" else "webp", "world_offset": [0.0, 0.0],
        "default_layer": None, "layers": [], "groups": [],
    }
    old_groups = [g for g in (im.get("groups") or []) if g.get("id") != group["id"]]
    replaced = {n for g in (im.get("groups") or []) if g.get("id") == group["id"]
                for n in (g.get("layers") or [])}
    new_names = {l["name"] for l in layers}
    kept = [l for l in (im.get("layers") or [])
            if l.get("name") not in replaced and l.get("name") not in new_names]
    im["layers"] = kept + list(layers)
    im["groups"] = old_groups + [group]
    names = [l["name"] for l in im["layers"]]
    if im.get("default_layer") not in names:
        im["default_layer"] = names[0] if names else None
    im["total_tiles"] = int(sum(L["n_tiles"] for l in im["layers"] for L in l["levels"]))
    im["total_bytes"] = int(sum(L["bytes"] for l in im["layers"] for L in l["levels"]))
    return im, replaced - new_names


def resolve_transform(meta, info, scale=None, offset=None, affine=None):
    """The 2x3 image-px -> world affine the user asked for, or None for identity."""
    if affine is not None:
        a = [float(v) for v in affine]
        if len(a) != 6:
            raise ImageFileError("--affine takes six numbers: a,b,c,d,e,f "
                                 "(x' = a*x + b*y + c, y' = d*x + e*y + f)")
        m = [[a[0], a[1], a[2]], [a[3], a[4], a[5]]]
        if abs(m[0][0] * m[1][1] - m[0][1] * m[1][0]) < 1e-12:
            raise ImageFileError("--affine is singular (it collapses the image to a line)")
        return None if m == [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]] else m
    s = scale
    if isinstance(s, str) and s.strip().lower() == "auto":
        units = str(((meta or {}).get("spatial") or {}).get("units") or "").lower()
        um = units.replace("μ", "µ") in ("µm", "um", "micron", "microns")
        s = info["pixel_size_um"] if (um and info.get("pixel_size_um")) else 1.0
    s = 1.0 if s is None else float(s)
    if not (s > 0 and math.isfinite(s)):
        raise ImageFileError("--scale must be a positive number of world units per image pixel")
    ox, oy = (float(offset[0]), float(offset[1])) if offset else (0.0, 0.0)
    if s == 1.0 and ox == 0.0 and oy == 0.0:
        return None
    return [[s, 0.0, ox], [0.0, s, oy]]


def attach(dataset_dir, image_path, *, name=None, label=None, channels=None, exclude=None,
           kind=None, scale=None, offset=None, affine=None, series=None, z=None,
           tile_size=None, workers=DEFAULT_WORKERS, quality=None, progress=None):
    """Tile `image_path` into the dataset and patch meta.json + the manifest.

    Returns the new meta.images. meta.json is rewritten only after every tile
    is on disk, so a failed build leaves the dataset as it was.
    """
    dataset_dir = os.path.abspath(dataset_dir)
    meta_path = os.path.join(dataset_dir, "meta.json")
    try:
        with open(meta_path) as f:
            meta = json.load(f)
    except FileNotFoundError:
        raise ImageFileError(f"{dataset_dir} is not a converted dataset (no meta.json)")
    if meta.get("atlas"):
        raise ImageFileError("an atlas has one coordinate frame per section; images "
                             "attach to single-section datasets")
    existing = meta.get("images") or None
    # One tile size per dataset: the client reads it once, for every layer.
    have = (existing or {}).get("tile_size")
    if have and tile_size and int(tile_size) != int(have):
        raise ImageFileError(f"this dataset's images are tiled at {have} px; a second "
                             f"image has to match (drop --tile-size)")
    tile_size = int(have or tile_size or TILE_SIZE)
    if tile_size < 64 or tile_size & (tile_size - 1):
        raise ImageFileError("--tile-size must be a power of two, 64 or more")
    codec = (existing or {}).get("codec") or "jpeg"
    info = probe(image_path, series=series, z=z)
    transform = resolve_transform(meta, info, scale, offset, affine)
    gid = _slug(name) if name else _default_group(info)
    # Names of layers that belong to OTHER images: this one may reuse its own.
    own = {n for g in ((existing or {}).get("groups") or []) if g.get("id") == gid
           for n in (g.get("layers") or [])}
    taken = {l.get("name") for l in ((existing or {}).get("layers") or [])} - own
    group, layers = build_layers(
        image_path, dataset_dir, group=gid, label=label, channels=channels,
        exclude=exclude, kind=kind, series=series, z=z, tile_size=tile_size, codec=codec,
        quality=quality, workers=workers, transform=transform, taken=taken,
        progress=progress)

    with open(meta_path) as f:                     # re-read: it may have changed
        meta = json.load(f)
    im, dropped = merge_images(meta.get("images") or None, group, layers,
                               tile_size=tile_size, codec=codec)
    for n in dropped:                              # channels the image no longer has
        shutil.rmtree(os.path.join(dataset_dir, "images", n), ignore_errors=True)
    from backend.transcripts import _with_key_after
    _atomic_json(meta_path, _with_key_after(
        meta, "images", im, ("boundaries", "embeddings", "obsm_matrices")))
    _patch_manifest(dataset_dir, meta, True, _Reporter(progress))
    return im


def remove(dataset_dir, name, progress=None):
    """Drop one image (group) and its tiles. Returns the new meta.images or None."""
    dataset_dir = os.path.abspath(dataset_dir)
    meta_path = os.path.join(dataset_dir, "meta.json")
    with open(meta_path) as f:
        meta = json.load(f)
    im = meta.get("images") or {}
    gid = _slug(name)
    groups = im.get("groups") or []
    hit = next((g for g in groups if g.get("id") == gid), None)
    names = set(hit.get("layers") or []) if hit else (
        {name} if any(l.get("name") == name for l in im.get("layers") or []) else set())
    if not names:
        raise ImageFileError(f"no image {name!r} in this dataset")
    im["layers"] = [l for l in im.get("layers") or [] if l.get("name") not in names]
    im["groups"] = [g for g in groups if g.get("id") != gid]
    for n in names:
        shutil.rmtree(os.path.join(dataset_dir, "images", n), ignore_errors=True)
    if im["layers"]:
        left = [l["name"] for l in im["layers"]]
        if im.get("default_layer") not in left:
            im["default_layer"] = left[0]
        im["total_tiles"] = int(sum(L["n_tiles"] for l in im["layers"] for L in l["levels"]))
        im["total_bytes"] = int(sum(L["bytes"] for l in im["layers"] for L in l["levels"]))
        meta["images"] = im
    else:
        meta["images"] = None
    _atomic_json(meta_path, meta)
    _patch_manifest(dataset_dir, meta, bool(im["layers"]), _Reporter(progress))
    return meta["images"]


def _patch_manifest(dataset_dir, meta, has_images, rep):
    man_path = os.path.join(os.path.dirname(dataset_dir), "manifest.json")
    try:
        with open(man_path) as f:
            man = json.load(f)
    except FileNotFoundError:
        return
    name = os.path.basename(dataset_dir)
    for e in man.get("datasets", []):
        if e.get("name") in (name, meta.get("name")):
            e["has_images"] = bool(has_images)
            _atomic_json(man_path, man)
            return
    rep.warn(f"{name!r} is not in {man_path}; manifest not patched")


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _csv(v):
    return [s.strip() for s in str(v).split(",") if s.strip()] if v else None


def main(argv=None):
    p = argparse.ArgumentParser(
        prog="python -m backend.imagefiles",
        description="Tile an image file (TIFF / OME-TIFF / OME-Zarr / PNG / JPEG) "
                    "into a PointillViz dataset.")
    sub = p.add_subparsers(dest="cmd", required=True)
    pp = sub.add_parser("probe", help="describe an image file as JSON")
    pp.add_argument("image")
    pp.add_argument("--series", type=int, default=None)
    pp.add_argument("--z", type=int, default=None)
    pa = sub.add_parser("attach", help="tile an image into <dataset>/images and patch meta.json")
    pa.add_argument("--dataset", required=True, help="datasets/<name>")
    pa.add_argument("--image", required=True,
                    help="a TIFF / OME-TIFF (any one file of a multi-file set), an "
                         "OME-Zarr directory or .zarr.zip, or a PNG / JPEG")
    pa.add_argument("--name", default=None, help="id of the image (default: from the file)")
    pa.add_argument("--label", default=None, help="name shown in the viewer")
    pa.add_argument("--channels", default=None,
                    help="comma-separated channel names or indices to keep (default: all)")
    pa.add_argument("--exclude", default=None,
                    help="comma-separated channel names or indices to leave out")
    pa.add_argument("--kind", default=None, choices=("fluorescence", "brightfield"))
    pa.add_argument("--scale", default=None,
                    help="world units per image pixel (default 1: the image shares the "
                         "cells' pixel space). 'auto' uses the file's pixel size when the "
                         "dataset is in µm.")
    pa.add_argument("--offset", default=None, help="X,Y of the image's top-left corner, world units")
    pa.add_argument("--affine", default=None,
                    help="a,b,c,d,e,f: x' = a*x + b*y + c, y' = d*x + e*y + f (overrides "
                         "--scale / --offset)")
    pa.add_argument("--series", type=int, default=None)
    pa.add_argument("--z", type=int, default=None, help="plane of a z-stack (default: the middle)")
    pa.add_argument("--quality", type=int, default=None)
    pa.add_argument("--tile-size", type=int, default=None,
                    help=f"tile edge in px for a dataset's FIRST image (default {TILE_SIZE}; "
                         f"1024 quarters the files and requests of a many-channel image)")
    pa.add_argument("--workers", type=int, default=DEFAULT_WORKERS)
    pr = sub.add_parser("remove", help="drop one image and its tiles")
    pr.add_argument("--dataset", required=True)
    pr.add_argument("--name", required=True)
    args = p.parse_args(argv)

    def show(pct, msg):
        print(f"  [{pct:3d}%] {msg}", flush=True)

    try:
        if args.cmd == "probe":
            info = probe(args.image, series=args.series, z=args.z)
            info.pop("_reader", None)
            print(json.dumps(info, indent=2))
            return 0
        if args.cmd == "remove":
            remove(args.dataset, args.name, progress=show)
            print(f"removed {args.name}")
            return 0
        off = None
        if args.offset:
            try:
                off = [float(v) for v in args.offset.split(",")]
                assert len(off) == 2
            except Exception:
                p.error("--offset must be 'X,Y'")
        aff = None
        if args.affine:
            try:
                aff = [float(v) for v in args.affine.split(",")]
            except Exception:
                p.error("--affine must be six comma-separated numbers")
        im = attach(args.dataset, args.image, name=args.name, label=args.label,
                    channels=_csv(args.channels), exclude=_csv(args.exclude),
                    kind=args.kind, scale=args.scale, offset=off, affine=aff,
                    series=args.series, z=args.z, tile_size=args.tile_size,
                    workers=args.workers, quality=args.quality, progress=show)
        print(f"{len(im['layers'])} image layer(s) in {args.dataset}: "
              f"{im['total_tiles']:,} tiles, {im['total_bytes'] / 1e6:.1f} MB")
        return 0
    except ImageFileError as e:
        print(f"error: {e}")
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
