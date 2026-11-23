"""
Build a deck.gl-ready image tile pyramid from the rasters an .h5ad stores in
``uns/spatial/<section_id>/images/*``.

On-disk contract (the frontend's TileLayer reads nothing else):

    <out_dir>/images/<layer>/<level>/<x>_<y>.<ext>      level 0 = full res
                                                        deck z = -level

Everything else — level dimensions, grid sizes, which tiles exist — travels in
the dict this module returns, which the caller stores verbatim as
``meta["images"]``.  There is deliberately NO manifest file on disk: a ``*.json``
sidecar under ``/datasets/`` is served ``no-store`` and would be re-downloaded
on every view, while the tiles themselves are served ``immutable``.

Format:

  * JPEG tiles: they decode faster in the browser than WebP and are far cheaper
    to encode.  WebP remains a builder flag, off by default.
  * RGB layers: quality 85, 4:2:0.  4:2:0 is smaller than 4:4:4 at a
    negligible quality cost, and 4:4:4 decodes slower.
  * Grayscale layers: quality 90, single-component SOF0: higher fidelity than
    85 at no extra encode cost.  Grayscale gets no saving from chroma
    subsampling.
  * 512 px tiles: fewer requests per viewport than smaller tiles, less texture
    memory and texel overdraw than larger ones.  Total pyramid bytes are
    nearly flat in tile size — tile size is free on disk.
  * Levels stop when ``max(w, h) <= tile_size``; dimensions FLOOR-halve.  The
    banded downsample below is bit-exact against a whole-image resize only for
    even dsize, so floor halving is the exact path.  The cost is that the top
    levels under-cover the canvas slightly — sub-screen-pixel at those zooms,
    and recorded per level as ``world_width``/``world_height`` rather than
    hidden by padding.
  * Edge tiles are CROPPED, not padded — no fake white/black border outside the
    canvas, and fewer bytes.  The client derives bounds from the level dims.
  * Near-blank tiles are OMITTED and reported in a per-level bitmask.  They
    are few bytes but a large share of all *requests*, which dominate the
    client cost.  The mask is mandatory, not an optimisation: a missing tile
    must resolve to null client-side BEFORE any fetch, because a 404 makes
    deck.gl's TileLayer log an error.

Build strategy:

  * ONE persistent process pool reused across every stage of every layer.
  * Level 0 is decompressed straight out of the HDF5 chunk cache with
    ``read_direct_chunk`` + ``zlib.decompress`` into /dev/shm, avoiding h5py
    slab reads, which serialise on h5py's global lock.  RGB rasters land
    PLANAR ``(3, H, W)``: the fast path takes chunks of one channel each
    (``(rows, cols, 1)``), so one chunk is one channel of one band, and planar
    is the layout that needs no transpose on the way in.
  * uint16 rasters are folded to uint8 through a 65536-entry LUT during the
    load (faster than float math, bit-identical).
  * Levels 1..N come from ONE banded pass over the level above
    (``cv2.resize`` INTER_AREA, fx=fy=0.5), never by re-reading the HDF5 per
    level.  INTER_AREA rather than INTER_LINEAR (faster but aliases).
  * Tile + encode + write for ALL levels goes into one flat task list so the
    tiny top levels load-balance against L0 instead of trailing it.
  * ``cv2.setNumThreads(1)`` in every worker — the process pool already
    saturates the machine.

Channel order is the error-prone part.  ``cv2.imencode`` reads a 3-channel
buffer as BGR, so the encoder is fed ``tile[:, :, c] = plane[2 - c]``.  Feeding
it RGB produces a file that a browser (and PIL) decodes with red and blue
swapped — and it looks *plausible* on H&E.  Verify with PIL only.
``cv2.imread`` applies the same swap on the way back in and cancels the error
exactly, hiding it.

Bit order of ``tile_mask_b64``: base64 of a bit-per-tile bitmask, row-major,
x fastest, 1 = present, LSB-first within each byte.  Tile (x, y) at a level
with ``cols`` columns is bit ``i = y * cols + x``, i.e. in JS:
``(bytes[i >> 3] >> (i & 7)) & 1``.

CLI:
    python -m backend.imagepyramid --h5ad <file.h5ad> --out-dir datasets/<name>
"""

from __future__ import annotations

import argparse
import base64
import json
import multiprocessing as mp
import os
import re
import shutil
import time
import zlib
from multiprocessing import shared_memory

import numpy as np

# ---------------------------------------------------------------------------
# Defaults
# ---------------------------------------------------------------------------

TILE_SIZE = 512
JPEG_QUALITY_RGB = 85
JPEG_QUALITY_GRAY = 90
WEBP_QUALITY = 80
BLANK_HIRES_MIN = 240      # RGB tile is "blank" when every channel is >= this
BLANK_GRAY_MAX = 2         # grayscale tile is "blank" when its max is <= this
DEFAULT_WORKERS = 48

# Image keys that are stored copies of another layer rather than layers in
# their own right. `lowres` is a scaled-down `hires`, so it must never be
# tiled.
SKIP_KEYS = ("lowres",)

# Presentation names for the keys we know. A name the file gives in
# uns/spatial/<section>/metadata/<key>_label comes first; anything else falls
# back to a title-cased version of the key. The same metadata can give a
# layer's colour (<key>_color, "#rrggbb") and whether it opens visible
# (<key>_visible); the viewer takes them as the channel's colour and
# visibility, as it does for an image file's own channel colours.
LAYER_LABELS = {
    "hires": "H&E",
    "fullres": "Full resolution",
    "xenium_dapi": "Xenium DAPI",
    "dapi": "DAPI",
    "he": "H&E",
}


# ---------------------------------------------------------------------------
# Optional heavy dependencies, imported the way the rest of backend/ does it
# ---------------------------------------------------------------------------

def _deps():
    """Return ``(h5py, cv2, None)``, or ``(None, None, reason)``."""
    try:
        import h5py  # noqa: WPS433
    except Exception as e:                                    # pragma: no cover
        return None, None, f"h5py unavailable: {e!r}"
    try:
        import cv2  # noqa: WPS433
    except Exception as e:                                    # pragma: no cover
        return None, None, f"cv2 (opencv) unavailable: {e!r}"
    return h5py, cv2, None


class _Reporter:
    """Monotonic relay onto convert.py's ``progress(pct, msg)`` convention.

    ``pct`` is 0..100 of the pyramid build; a caller folding this into a larger
    pipeline remaps it into its own band (convert.py's stage 5b is 36 -> 44).
    It never decreases, so a WARN raised late does not rewind the caller's bar,
    and a progress callback that throws never takes the build down with it.
    """

    def __init__(self, cb):
        self.cb = cb
        self.pct = 0

    def __call__(self, pct, msg):
        self.pct = self.pct if pct is None else max(self.pct, int(pct))
        if self.cb is None:
            return
        try:
            self.cb(self.pct, str(msg))
        except Exception:
            pass

    def warn(self, msg):
        self(None, f"  WARN: {msg}")


# ---------------------------------------------------------------------------
# Worker side. One fork'd pool, reused across load / downsample / tile stages
# for every layer, so the h5py handle and the /dev/shm attachments are paid for
# once. Every task is a plain tuple whose first element selects the stage.
# ---------------------------------------------------------------------------

_W: dict = {}


def _w_init(h5ad_path, specs):
    import cv2
    import h5py
    cv2.setNumThreads(1)     # the pool already saturates; nested threads thrash
    _W["cv2"] = cv2
    _W["specs"] = specs
    _W["h5"] = h5py.File(h5ad_path, "r", rdcc_nbytes=4 * 1024 * 1024)
    _W["did"] = {}
    _W["dset"] = {}
    for name, sp in specs.items():
        d = _W["h5"][sp["path"]]
        _W["dset"][name] = d
        _W["did"][name] = d.id
    _W["lut"] = {}
    _W["shm"] = {}
    _W["gen"] = 0


def _w_arr(name, shape):
    """Attach once per worker to a level's /dev/shm block and cache the view."""
    got = _W["shm"].get(name)
    if got is None:
        s = shared_memory.SharedMemory(name=name)
        got = (s, np.ndarray(tuple(shape), np.uint8, buffer=s.buf))
        _W["shm"][name] = got
    return got[1]


def _w_gen(gen):
    """Release the previous layer's /dev/shm mappings before a new layer starts.

    ``unlink()`` in the parent only removes the *name*; the tmpfs pages stay
    allocated as long as any worker still has them mapped. Without this the
    second layer's pyramid is allocated while the first layer's is still
    mapped in every worker, and peak RSS is the sum instead of the max.
    """
    if _W.get("gen") == gen:
        return
    for s, _ in _W["shm"].values():
        try:
            s.close()
        except Exception:
            pass
    _W["shm"].clear()
    _W["gen"] = gen


def _make_lut(lo, hi):
    """65536-entry uint16 -> uint8 window, rounded.

    Bit-identical to ``clip(v, lo, hi)`` then ``(v - lo) * 255 / (hi - lo)``
    rounded to nearest, but faster because it collapses to a single gather in
    the load loop.
    """
    v = np.clip(np.arange(65536, dtype=np.float32), float(lo), float(hi))
    span = float(hi) - float(lo)
    if span <= 0:
        span = 1.0
    return ((v - float(lo)) * (255.0 / span) + 0.5).astype(np.uint8)


def _w_lut(layer):
    sp = _W["specs"][layer]
    if not sp["needs_lut"]:
        return None
    lut = _W["lut"].get(layer)
    if lut is None:
        lo, hi = sp["display_range"]
        lut = _make_lut(lo, hi)
        _W["lut"][layer] = lut
    return lut


def _t_load(t):
    """Decompress full-res rows [r0, r1) of one layer into its level-0 block.

    Fast path: pull the raw deflate stream of each HDF5 chunk and inflate it
    directly. h5py's own slab read holds a global lock, so N processes doing
    that serialise; inflating the raw chunks does not.
    """
    _, gen, layer, shm_name, shape, r0, r1 = t
    _w_gen(gen)
    sp = _W["specs"][layer]
    out = _w_arr(shm_name, shape)
    H, W = sp["shape"][0], sp["shape"][1]
    lut = _w_lut(layer)
    dt = np.dtype(sp["dtype"])
    nbytes = 0

    if sp["raw_chunks"]:
        did = _W["did"][layer]
        chr_, chc = sp["chunks"][0], sp["chunks"][1]
        ncc = (W + chc - 1) // chc
        nraw = chr_ * chc * dt.itemsize
        for a0 in range(r0, r1, chr_):
            a1 = min(a0 + chr_, H)
            for cc in range(ncc):
                c0 = cc * chc
                c1 = min(c0 + chc, W)
                if sp["planar"]:
                    for cz in range(3):
                        fmask, raw = did.read_direct_chunk((a0, c0, cz))
                        nbytes += len(raw)
                        # filter_mask bit set => that chunk was stored unfiltered
                        blob = raw if fmask else zlib.decompress(raw, 15, nraw)
                        buf = np.frombuffer(blob, dt).reshape(chr_, chc)
                        out[cz, a0:a1, c0:c1] = buf[:a1 - a0, :c1 - c0]
                else:
                    fmask, raw = did.read_direct_chunk((a0, c0))
                    nbytes += len(raw)
                    blob = raw if fmask else zlib.decompress(raw, 15, nraw)
                    buf = np.frombuffer(blob, dt).reshape(chr_, chc)[:a1 - a0, :c1 - c0]
                    out[a0:a1, c0:c1] = buf if lut is None else lut[buf]
    else:
        # Fallback for rasters that are not plain gzip-chunked (shuffle,
        # scaleoffset, contiguous, ...). Correct but much slower.
        d = _W["dset"][layer]
        blk = d[r0:r1]
        if sp["planar"]:
            for cz in range(3):
                out[cz, r0:r1, :] = blk[:, :, cz]
        else:
            out[r0:r1, :] = blk if lut is None else lut[blk]
        nbytes = int(blk.nbytes)
    return nbytes


def _t_ds(t):
    """Halve rows [o0, o1) of one level into the next.

    Band-split INTER_AREA halving is bit-exact against the whole-image resize,
    which is what lets the bands run in parallel. It is exact only because
    dsize is exactly half of an even source extent — hence floor-halved level
    dims.
    """
    _, gen, layer, sname, sshape, dname, dshape, o0, o1 = t
    _w_gen(gen)
    cv2 = _W["cv2"]
    src = _w_arr(sname, sshape)
    dst = _w_arr(dname, dshape)
    if _W["specs"][layer]["planar"]:
        ow = dshape[2]
        for c in range(3):
            cv2.resize(src[c, o0 * 2:o1 * 2, :ow * 2], (ow, o1 - o0),
                       dst=dst[c, o0:o1], interpolation=cv2.INTER_AREA)
    else:
        ow = dshape[1]
        cv2.resize(src[o0 * 2:o1 * 2, :ow * 2], (ow, o1 - o0),
                   dst=dst[o0:o1], interpolation=cv2.INTER_AREA)
    return 0


def _t_tile(t):
    """Encode + write one tile-row of one level.

    Returns ``(level, ty, n_written, n_blank, n_bytes, [tx, ...])`` — the tx
    list feeds the level's presence bitmask.
    """
    (_, gen, layer, name, shape, level, ty, ldir, ext, params, tile,
     blank_min, blank_max, skip) = t
    _w_gen(gen)
    cv2 = _W["cv2"]
    a = _w_arr(name, shape)
    planar = _W["specs"][layer]["planar"]
    H, W = (shape[1], shape[2]) if planar else (shape[0], shape[1])
    y0 = ty * tile
    y1 = min(y0 + tile, H)
    nx = (W + tile - 1) // tile
    d = os.path.join(ldir, str(level))
    os.makedirs(d, exist_ok=True)
    nw = nblank = nbytes = 0
    present = []
    for tx in range(nx):
        x0 = tx * tile
        x1 = min(x0 + tile, W)
        if planar:
            sub = a[:, y0:y1, x0:x1]
            if skip and int(sub.min()) >= blank_min:
                nblank += 1
                continue
            # Edge tiles are cropped, never padded.
            img = np.empty((y1 - y0, x1 - x0, 3), np.uint8)
            for c in range(3):
                img[:, :, c] = sub[2 - c]        # BGR: cv2.imencode reads memory as BGR
        else:
            sub = a[y0:y1, x0:x1]
            if skip and int(sub.max()) <= blank_max:
                nblank += 1
                continue
            img = np.ascontiguousarray(sub)
        ok, enc = cv2.imencode(ext, img, params)
        if not ok:
            continue
        b = enc.tobytes()
        with open(os.path.join(d, f"{tx}_{ty}.{ext[1:]}"), "wb") as fh:
            fh.write(b)
        nw += 1
        nbytes += len(b)
        present.append(tx)
    return (level, ty, nw, nblank, nbytes, present)


_DISPATCH = {"load": _t_load, "ds": _t_ds, "tile": _t_tile}


def _task(t):
    return _DISPATCH[t[0]](t)


# ---------------------------------------------------------------------------
# Probe: what is in this h5ad? Done with h5py ON THE PATH, never through an
# in-memory AnnData — a full-resolution raster is large decompressed, and
# introspect() already holds the rest of the file in memory.
# ---------------------------------------------------------------------------

def _scalar(g, key, default=None):
    try:
        v = g[key][()]
    except Exception:
        return default
    if isinstance(v, bytes):
        return v.decode("utf-8", "replace")
    try:
        return float(v)
    except Exception:
        return default


def _probe(h5py_mod, h5ad_path, section_key, layers, warn):
    """Return ``(section_id, {layer_name: spec})`` for the tileable rasters."""
    specs: dict = {}
    with h5py_mod.File(h5ad_path, "r") as f:
        root = f.get("uns/spatial")
        if root is None:
            warn("uns/spatial is absent — nothing to tile")
            return None, {}
        sids = [k for k in root if isinstance(root.get(k), h5py_mod.Group)
                and isinstance(root[k].get("images"), h5py_mod.Group)]
        if not sids:
            warn("no uns/spatial/<section>/images group — nothing to tile")
            return None, {}
        if section_key is not None:
            if section_key not in sids:
                warn(f"section {section_key!r} has no images group "
                     f"(available: {sorted(sids)})")
                return None, {}
            sid = section_key
        else:
            sid = sorted(sids)[0]
            if len(sids) > 1:
                warn(f"{len(sids)} sections carry images; tiling {sid!r} only "
                     f"(pass section_key= to choose)")

        grp = f[f"uns/spatial/{sid}/images"]
        sfg = f.get(f"uns/spatial/{sid}/scalefactors")
        mdg = f.get(f"uns/spatial/{sid}/metadata")
        mpp_full = _scalar(sfg, "microns_per_pixel_fullres") if sfg is not None else None

        wanted = list(layers) if layers else [k for k in grp if k not in SKIP_KEYS]
        # `hires` first when present: it is the default layer and the one the
        # coordinate contract is stated against.
        wanted.sort(key=lambda k: (k != "hires", k))

        for key in wanted:
            d = grp.get(key)
            if d is None or not isinstance(d, h5py_mod.Dataset):
                warn(f"images/{key}: not a dataset, skipped")
                continue
            if key in SKIP_KEYS:
                warn(f"images/{key}: derived copy, skipped")
                continue
            if d.ndim == 3 and d.shape[2] == 3:
                planar, channels = True, 3
            elif d.ndim == 2:
                planar, channels = False, 1
            else:
                warn(f"images/{key}: shape {tuple(d.shape)} is neither (H,W) "
                     f"nor (H,W,3), skipped")
                continue

            # A layer stored at a different scale than the cell coordinates
            # cannot share the one coordinate space the whole design rests on,
            # and tiling it would put it visibly off-register.
            scalef = None
            if sfg is not None:
                for cand in (f"tissue_{key}_scalef", f"{key}_scalef"):
                    scalef = _scalar(sfg, cand)
                    if scalef is not None:
                        break
            if scalef is not None and abs(scalef - 1.0) > 1e-6:
                warn(f"images/{key}: scalef={scalef} != 1.0, would not register "
                     f"with obsm/spatial, skipped")
                continue

            dr = None
            if mdg is not None:
                for cand in (f"{key}_display_range", "display_range"):
                    try:
                        arr = np.asarray(mdg[cand][()], dtype=np.float64).ravel()
                    except Exception:
                        continue
                    if arr.size >= 2:
                        dr = [float(arr[0]), float(arr[1])]
                        break
            name = _scalar(mdg, f"{key}_label") if mdg is not None else None
            label = name.strip() if isinstance(name, str) and name.strip() else None
            hint = _scalar(mdg, f"{key}_color") if mdg is not None else None
            color = (hint.strip().lower() if isinstance(hint, str)
                     and re.fullmatch(r"#[0-9a-fA-F]{6}", hint.strip()) else None)
            vis = _scalar(mdg, f"{key}_visible") if mdg is not None else None
            visible = bool(vis) if isinstance(vis, float) else None
            needs_lut = d.dtype.itemsize > 1 and not planar
            if needs_lut and dr is None:
                info = np.iinfo(d.dtype) if d.dtype.kind in "ui" else None
                dr = [0.0, float(info.max) if info is not None else 1.0]
                warn(f"images/{key}: {d.dtype} with no display range in "
                     f"uns/spatial/{sid}/metadata; defaulting to {dr}")
            if d.dtype.itemsize > 1 and planar:
                warn(f"images/{key}: {d.dtype} RGB is not supported, skipped")
                continue

            chunks = tuple(d.chunks) if d.chunks else None
            # Fast path needs plain single-filter deflate and, for RGB, one
            # channel per chunk (which is what makes the planar layout free).
            raw_chunks = bool(
                chunks is not None
                and d.compression == "gzip"
                and not d.shuffle
                and d.scaleoffset is None
                and not d.fletcher32
                and (not planar or (len(chunks) == 3 and chunks[2] == 1))
            )
            if not raw_chunks:
                warn(f"images/{key}: not plain gzip-chunked "
                     f"(chunks={chunks}, compression={d.compression}); "
                     f"falling back to slab reads (~13x slower)")

            mpp = None
            if mpp_full is not None:
                mpp = mpp_full / scalef if scalef else mpp_full

            specs[key] = dict(
                path=f"uns/spatial/{sid}/images/{key}",
                shape=(int(d.shape[0]), int(d.shape[1])),
                chunks=chunks,
                dtype=d.dtype.str,
                planar=planar,
                channels=channels,
                needs_lut=bool(needs_lut),
                display_range=dr,
                label=label,
                color=color,
                visible=visible,
                microns_per_pixel=mpp,
                raw_chunks=raw_chunks,
                rows_per_task=int(chunks[0]) if chunks else 256,
            )
    return sid, specs


# ---------------------------------------------------------------------------
# Level geometry and the presence bitmask
# ---------------------------------------------------------------------------

def _level_shapes(H, W, planar, tile):
    """Floor-halving level shapes, stopping once ``max(w, h) <= tile``."""
    out = []
    h, w = H, W
    while True:
        out.append((3, h, w) if planar else (h, w))
        if max(h, w) <= tile:
            break
        h, w = max(1, h // 2), max(1, w // 2)
    return out


def _pack_mask(present, cols, rows):
    """base64 of a bit-per-tile bitmask, row-major, x fastest, LSB-first.

    JS side: ``(bytes[i >> 3] >> (i & 7)) & 1`` with ``i = y * cols + x``.
    """
    bits = np.zeros(cols * rows, dtype=np.uint8)
    for tx, ty in present:
        bits[ty * cols + tx] = 1
    return base64.b64encode(np.packbits(bits, bitorder="little").tobytes()).decode("ascii")


def _encode_params(cv2, codec, channels, quality):
    """``(ext, params, mime, subsampling, quality)`` for one layer."""
    if codec == "webp":
        q = WEBP_QUALITY if quality is None else int(quality)
        return ".webp", [cv2.IMWRITE_WEBP_QUALITY, q], "image/webp", None, q
    q = quality
    if q is None:
        q = JPEG_QUALITY_RGB if channels == 3 else JPEG_QUALITY_GRAY
    q = int(q)
    params = [cv2.IMWRITE_JPEG_QUALITY, q]
    sub = None
    if channels == 3:
        # 4:2:0 is already libjpeg's default, but pin it: it is smaller and
        # decodes faster than 4:4:4 at a negligible quality cost, and a
        # future OpenCV default change must not silently cost that.
        if hasattr(cv2, "IMWRITE_JPEG_SAMPLING_FACTOR"):
            params += [cv2.IMWRITE_JPEG_SAMPLING_FACTOR,
                       cv2.IMWRITE_JPEG_SAMPLING_FACTOR_420]
        sub = "4:2:0"
    return ".jpg", params, "image/jpeg", sub, q


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

def build_image_pyramid(h5ad_path, out_dir, *, section_key=None, layers=None,
                        tile_size=TILE_SIZE, codec="jpeg", quality=None,
                        workers=DEFAULT_WORKERS, world_offset=(0.0, 0.0),
                        blank_hires_min=BLANK_HIRES_MIN,
                        blank_gray_max=BLANK_GRAY_MAX,
                        progress=None) -> dict | None:
    """Tile every raster under ``uns/spatial/<section>/images`` into ``out_dir``.

    Writes ``<out_dir>/images/<layer>/<level>/<x>_<y>.<ext>`` and returns the
    dict the caller stores as ``meta["images"]``, or ``None`` if there is
    nothing to tile or the build failed. This function never raises;
    every failure is reported through ``progress(pct, msg)``.

    ``world_offset`` is the multi-section layout shift (``-x_min + offset_x``,
    likewise y) that ``convert()`` applies to the cell scatter. It is recorded,
    never baked in — the pixels are not resampled and the client adds it when
    it computes tile bounds.
    """
    t_all = time.perf_counter()
    rep = _Reporter(progress)
    warn = rep.warn

    h5py_mod, cv2, why = _deps()
    if h5py_mod is None:
        warn(f"image pyramid skipped — {why}")
        return None
    if codec not in ("jpeg", "webp"):
        warn(f"unknown codec {codec!r}; expected 'jpeg' or 'webp'")
        return None
    tile_size = int(tile_size)
    if tile_size < 16:
        warn(f"tile_size {tile_size} is too small")
        return None

    try:
        sid, specs = _probe(h5py_mod, h5ad_path, section_key, layers, warn)
    except Exception as e:
        warn(f"image probe failed: {e!r}")
        return None
    if not specs:
        return None

    # Cap at the machine we are actually on: oversubscribing a small box only
    # adds context switches.
    nworkers = max(1, min(int(workers), os.cpu_count() or 1))

    ox, oy = float(world_offset[0]), float(world_offset[1])
    images_root = os.path.join(out_dir, "images")
    os.makedirs(images_root, exist_ok=True)

    pool = None
    layers_meta = []
    total_tiles = total_bytes = 0
    try:
        rep(2, f"Image pyramid: {len(specs)} layer(s) from "
               f"uns.spatial.{sid}.images ({nworkers} workers)")
        # Warm multiprocessing's resource tracker BEFORE forking. A worker that
        # attaches to a /dev/shm block with no tracker inherited spawns one of
        # its own (one extra tracker process per worker), and each then reports
        # every block the parent already unlinked as "leaked" and makes the
        # interpreter exit non-zero. Creating and unlinking one byte here leaves
        # the parent's tracker running, so every child inherits it instead.
        _warm = shared_memory.SharedMemory(create=True, size=1)
        _warm.close()
        _warm.unlink()
        # fork, because workers attach the /dev/shm blocks by name. Each opens
        # its own h5py handle in the initializer, and the probe above already
        # closed the parent's file, so no HDF5 state crosses the fork.
        pool = mp.get_context("fork").Pool(nworkers, initializer=_w_init,
                                           initargs=(h5ad_path, specs))

        for li, (lname, sp) in enumerate(specs.items()):
            base_pct = 5 + (li * 90) // max(1, len(specs))
            span = 90 // max(1, len(specs))
            try:
                lm = _build_one_layer(
                    pool, cv2, lname, sp, images_root, tile_size, codec, quality,
                    nworkers, ox, oy, blank_hires_min, blank_gray_max,
                    rep, base_pct, span, li + 1)
            except Exception as e:
                warn(f"layer {lname!r} failed: {e!r}")
                continue
            if lm is None:
                continue
            layers_meta.append(lm)
            total_tiles += sum(L["n_tiles"] for L in lm["levels"])
            total_bytes += sum(L["bytes"] for L in lm["levels"])
    except Exception as e:
        warn(f"image pyramid failed: {e!r}")
        return None
    finally:
        if pool is not None:
            pool.close()
            pool.join()

    if not layers_meta:
        warn("no image layer produced tiles")
        return None

    build_seconds = round(time.perf_counter() - t_all, 3)
    default_layer = "hires" if any(l["name"] == "hires" for l in layers_meta) \
        else layers_meta[0]["name"]
    rep(100, f"Image pyramid: {total_tiles:,} tiles, {total_bytes / 1e6:.1f} MB, "
             f"{build_seconds:.2f}s")
    return {
        "source": f"uns.spatial.{sid}.images",
        "tile_size": tile_size,
        "codec": codec,
        "ext": "jpg" if codec == "jpeg" else "webp",
        "world_offset": [ox, oy],
        "default_layer": default_layer,
        "total_tiles": int(total_tiles),
        "total_bytes": int(total_bytes),
        "build_seconds": build_seconds,
        "layers": layers_meta,
    }


def _build_one_layer(pool, cv2, lname, sp, images_root, tile, codec, quality,
                     nworkers, ox, oy, blank_min, blank_max,
                     rep, base_pct, span, gen):
    """Load -> downsample -> tile one layer. Returns its ``meta.images.layers[i]``."""
    H, W = sp["shape"]
    planar = sp["planar"]
    ext, params, mime, subsampling, q = _encode_params(cv2, codec, sp["channels"], quality)

    ldir = os.path.join(images_root, lname)
    shutil.rmtree(ldir, ignore_errors=True)
    os.makedirs(ldir, exist_ok=True)

    shapes = _level_shapes(H, W, planar, tile)
    nlv = len(shapes)

    # One /dev/shm block per level, allocated up front and released before the
    # next layer starts: peak is one layer's pyramid, not both.
    shms = []
    try:
        names = []
        for sh in shapes:
            s = shared_memory.SharedMemory(create=True, size=int(np.prod(sh)))
            shms.append(s)
            names.append(s.name)

        # --- stage 1: inflate level 0 --------------------------------------
        t0 = time.perf_counter()
        rows = sp["rows_per_task"]
        bands = [(r, min(r + rows, H)) for r in range(0, H, rows)]
        comp = sum(pool.map(_task,
                            [("load", gen, lname, names[0], shapes[0], a, b) for a, b in bands],
                            chunksize=1))
        t_load = time.perf_counter() - t0
        rep(base_pct + span // 3,
            f"  {lname}: level 0 {W}x{H} in {t_load:.2f}s "
            f"({comp / 1e6:.0f} MB compressed)")

        # --- stage 2: halve, one banded pass per level, levels in order -----
        t0 = time.perf_counter()
        for L in range(nlv - 1):
            oh = shapes[L + 1][1] if planar else shapes[L + 1][0]
            nb = min(nworkers, max(1, oh // 64))
            edges = [round(i * oh / nb) for i in range(nb + 1)]
            pool.map(_task,
                     [("ds", gen, lname, names[L], shapes[L], names[L + 1], shapes[L + 1],
                       edges[i], edges[i + 1])
                      for i in range(nb) if edges[i + 1] > edges[i]],
                     chunksize=1)
        t_ds = time.perf_counter() - t0

        # --- stage 3: tile + encode + write, ALL levels in one flat list ----
        # Mixing levels is the point: the top level is a single tile and would
        # otherwise trail L0's many tiles by a whole scheduling round.
        t0 = time.perf_counter()
        tasks = []
        for L, sh in enumerate(shapes):
            hh = sh[1] if planar else sh[0]
            tasks += [("tile", gen, lname, names[L], sh, L, ty, ldir, ext, params,
                       tile, blank_min, blank_max, True)
                      for ty in range((hh + tile - 1) // tile)]
        stats = pool.map(_task, tasks, chunksize=1)
        t_tile = time.perf_counter() - t0
    finally:
        for s in shms:
            try:
                s.close()
                s.unlink()
            except Exception:
                pass

    # --- assemble this layer's meta ----------------------------------------
    acc = {L: [0, 0, 0, []] for L in range(nlv)}
    for L, ty, nw, nblank, nbytes, present in stats:
        a = acc[L]
        a[0] += nw
        a[1] += nblank
        a[2] += nbytes
        a[3] += [(tx, ty) for tx in present]

    levels = []
    for L, sh in enumerate(shapes):
        lh, lw = (sh[1], sh[2]) if planar else (sh[0], sh[1])
        cols = (lw + tile - 1) // tile
        rows_ = (lh + tile - 1) // tile
        nw, nblank, nbytes, present = acc[L]
        levels.append({
            "level": L,
            "z": -L,
            "width": int(lw),
            "height": int(lh),
            "cols": int(cols),
            "rows": int(rows_),
            # Floor halving means the top levels stop short of the canvas by a
            # sub-screen-pixel amount; record what each level actually covers
            # instead of pretending it is width*2^L exactly.
            "world_width": float(lw * (2 ** L)),
            "world_height": float(lh * (2 ** L)),
            "n_tiles": int(nw),
            "bytes": int(nbytes),
            "tile_mask_b64": _pack_mask(present, cols, rows_),
        })

    n_tiles = sum(l["n_tiles"] for l in levels)
    n_bytes = sum(l["bytes"] for l in levels)
    n_blank = sum(acc[L][1] for L in range(nlv))
    rep(base_pct + span,
        f"  {lname}: {nlv} levels, {n_tiles:,} tiles ({n_blank:,} blank skipped), "
        f"{n_bytes / 1e6:.1f} MB "
        f"[load {t_load:.2f}s downsample {t_ds:.2f}s tile {t_tile:.2f}s]")

    rec = {
        "name": lname,
        "label": sp.get("label") or LAYER_LABELS.get(lname, lname.replace("_", " ").strip().title()),
        "path": f"images/{lname}",
        "channels": int(sp["channels"]),
        "mime": mime,
        "quality": int(q),
        "subsampling": subsampling,
        "width": int(W),
        "height": int(H),
        "microns_per_pixel": sp["microns_per_pixel"],
        "display_range": sp["display_range"],
        "n_levels": int(nlv),
        "min_z": -(nlv - 1),
        "max_z": 0,
        # world [left, top, right, bottom]; world_offset is added here for the
        # same reason the client adds it to every tile's bounds.
        "bounds": [ox, oy, ox + float(W), oy + float(H)],
        "levels": levels,
    }
    if sp.get("color"):
        rec["color"] = sp["color"]
    if sp.get("visible") is not None:
        rec["visible"] = bool(sp["visible"])
    return rec


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main():
    p = argparse.ArgumentParser(
        prog="python -m backend.imagepyramid",
        description="Build the image tile pyramid for a PointillViz dataset.")
    p.add_argument("--h5ad", required=True, help="Source .h5ad")
    p.add_argument("--out-dir", required=True,
                   help="Dataset directory; tiles land in <out-dir>/images/")
    p.add_argument("--section", default=None,
                   help="uns/spatial key to tile (default: the only/first one)")
    p.add_argument("--layers", default=None,
                   help="Comma-separated image keys (default: all but lowres)")
    p.add_argument("--codec", default="jpeg", choices=("jpeg", "webp"),
                   help="jpeg (default; 2-3x faster to decode) or webp")
    p.add_argument("--quality", type=int, default=None,
                   help="Override the per-layer default (RGB 85 / gray 90)")
    p.add_argument("--tile-size", type=int, default=TILE_SIZE)
    p.add_argument("--workers", type=int, default=DEFAULT_WORKERS)
    p.add_argument("--world-offset", default="0,0",
                   help="X,Y added to image px to reach world px (recorded, not baked in)")
    p.add_argument("--json", default=None,
                   help="Write the meta.images summary here as well as to stdout")
    args = p.parse_args()

    try:
        wx, wy = (float(v) for v in args.world_offset.split(","))
    except Exception:
        p.error("--world-offset must be 'X,Y'")

    summary = build_image_pyramid(
        args.h5ad, args.out_dir,
        section_key=args.section,
        layers=[s for s in (args.layers or "").split(",") if s] or None,
        tile_size=args.tile_size, codec=args.codec, quality=args.quality,
        workers=args.workers, world_offset=(wx, wy),
        progress=lambda pct, msg: print(f"  [{pct:3d}%] {msg}", flush=True))

    if summary is None:
        print("no image pyramid produced")
        raise SystemExit(1)
    text = json.dumps(summary, indent=2)
    if args.json:
        with open(args.json, "w") as fh:
            fh.write(text)
    print(text)


if __name__ == "__main__":
    main()
