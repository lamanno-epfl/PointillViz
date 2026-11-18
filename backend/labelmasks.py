"""
Trace integer label masks into the outlines ``backend/polygonpack.py`` tiles.

A label mask has one channel and one whole number per pixel: the id of the cell
there, 0 for background. It is opened through ``backend/imagefiles.py``'s probe,
so what it reads is what the image route reads: TIFF and OME-TIFF (flat or
pyramidal, tiled or stripped) and OME-Zarr, including ``labels/<name>`` inside an
image store. Lossless PNG rides along. Pyramids: level 0, always.

Product: for each mask, ``coords`` (N, 2) and ``offsets`` (rows + 1,), the same
two arrays ``uns/polygons/<kind>`` holds, one open ring per obs row. polygonpack
turns them into the same PGB2 tiles. There is no second format.

Design:

  * The outline is ``cv2.findContours(CHAIN_APPROX_SIMPLE)``: integer vertices on
    the centres of the label's boundary pixels. That is how contour-derived
    ``uns/polygons`` stores are made, so a mask and such a store describe a cell
    with the same ring, and ``cv2.fillPoly`` of the ring gives the label's pixels
    back. It runs half a pixel inside the pixel edges, in the frame cell centroids
    are computed in (a pixel's centre is its index).
  * Chunks. A raster is read in bands of rows, in workers, and each band becomes
    run-length records (label, row, x start, x end). The rest works on runs, so
    memory follows the number of runs (about label height x label count), not the
    pixels, and a label crossing a band edge needs no special case: its runs are
    merged by id before any tracing starts. One pass over the file.
  * One ring per cell, because the wire format has one per obs row. A label in
    several pieces keeps its largest piece. A hole is not traced: the outer ring
    is the outline, and a fill covers the hole. Both are counted in the report.
  * A ring has to fit the format: at most 254 distinct vertices (``counts`` is u8
    and holds the closing repeat), edges split at polygonpack's _MAX_EDGE. A ring
    over that is simplified (Douglas-Peucker, growing tolerance) until it fits, and
    counted. A label whose box alone is too long a way round for any ring in that
    budget is dropped and counted: a whole-tissue region, or a background that was
    not stored as 0. Labels under 3 vertices are dropped and counted.
  * Frame. One meta.polygons holds one frame: stored integer x world_scale +
    world_offset. A mask's pixels ARE the stored integers whenever they can be, so
    its outline survives a scale that is not 1 (µm cells over a px mask) instead of
    being rounded to whole µm. See plan_frame().
  * Link, judged at Inspect on what was actually read, never by name alone:
      column     an obs column (or obs_names) holding the label ids;
      position   each cell takes the label under its own coordinates (several
                 cells on one label: the nearest to its centroid keeps it; a cell
                 left over may take a free label whose centroid is within reach);
      row_order  the k-th smallest label is the k-th obs row, only when there are
                 exactly as many labels as cells. A wrong link is worse than none,
                 so this refuses rather than guesses when the counts differ.
    Cells with no label get no ring (polygonpack's n_empty convention). Labels
    with no cell are counted and dropped: an id has nowhere else to go.
  * Registration. Given a column, label centroids and cell coordinates are known
    pairs, so scale and offset are fitted from them and offered. Without one, the
    raster's size and pixel size against the cells' extent give a hint.
  * Input that is not a label mask is refused at Inspect, in one sentence: colour,
    several channels, a yes/no mask, decimal values, lossy compression, and a stain
    stored as integers. That last one is judged on the pixels: in a mask a label is
    a compact blob and neighbouring pixels mostly agree; in a stain a value is
    scattered everywhere and neighbours rarely agree.
"""

from __future__ import annotations

import math
import multiprocessing as mp
import os
import re
import time

import numpy as np

from backend import imagefiles
from backend.imagefiles import ImageFileError
from backend.polygonpack import _MAX_EDGE

try:
    import cv2
except Exception:                       # refused when tracing, not at import
    cv2 = None

# Distinct vertices one ring may have: counts is u8 and holds the closing repeat.
MAX_RING_VERTICES = 254
# Half the longest way round any ring in that budget can go, in stored pixels. No
# closed curve around a box is shorter than twice (width + height).
MAX_LABEL_SPAN = MAX_RING_VERTICES * _MAX_EDGE // 2

_WORKERS = 16                  # reading is the bottleneck past this, not the CPU
_BAND_PX = 16_000_000          # pixels per scan task, when the storage allows it
_SAMPLE_BLOCK = 1024           # edge of an Inspect block, in pixels
_SAMPLE_WHOLE_PX = 32_000_000  # a raster this small is read whole at Inspect
_SAMPLE_BUDGET_PX = 256_000_000
_SAMPLE_ENOUGH = 2000          # labels that settle the question
_MIN_MEAN_RUN = 2.0            # below this, neighbours rarely agree: a stain
_MIN_FILL = 0.1                # median label area / box area; below: scattered values
_MIN_UNIQUE = 0.9              # share of distinct ids a link column must have

# Names a label-id column goes by. They only ever break a tie between columns
# that already match the mask equally well.
_LINK_NAMES = ("mask_label", "cell_labels", "cell_label", "labels", "label", "instance_id",
               "mask_id", "cellid", "cell_id", "object_id", "objectnumber", "segmentation_id",
               "seg_id", "nucleus_label", "nucleus_id")
_OBS_NAMES = "\0obs_names"     # obs_names among the columns; no column can be called this
_FREE = object()               # "propose a transform", as opposed to None = identity


class LabelMaskError(Exception):
    """A problem with the mask the user can act on (said in one sentence)."""


# ---------------------------------------------------------------------------
# Opening: what is this file, and can it be a label mask at all?
# ---------------------------------------------------------------------------

def _base(path):
    return os.path.basename(str(path).rstrip("/"))


def label_images(path):
    """Names under ``<path>/labels`` of an OME-Zarr store, [] when it has none."""
    p = str(path).rstrip("/")
    if not os.path.isdir(os.path.join(p, "labels")):
        return []
    try:
        lab = imagefiles.open_zarr(p)["labels"]
        attrs = lab.attrs.get("ome") or lab.attrs      # NGFF 0.5 nests under "ome"
        named = attrs.get("labels")
        names = [str(n) for n in named] if isinstance(named, (list, tuple)) else sorted(lab.group_keys())
        return [n for n in names if n in lab]
    except Exception:
        return []     # no store we can list: opening it says so next


def _one_channel_sentence(name, n):
    return (f"{name}: this image has {n} channels. A label mask has one channel with one whole "
            f"number per cell.")


def open_mask(path, *, label_image=None, series=None, z=None):
    """(src, info): a picklable read description and the probe's description.

    Refuses, in one sentence, what the file's own metadata already rules out.
    What only the pixels can tell is _gate_sample's.
    """
    p = str(path).rstrip("/")
    name = _base(p)
    if label_image:
        if label_image not in label_images(p):
            raise LabelMaskError(f"{name}: no label image called {label_image!r} under labels/")
        p = os.path.join(p, "labels", label_image)
        name = f"{name}/labels/{label_image}"
    try:
        info = imagefiles.probe(p, series=series, z=z)
    except ImageFileError as e:
        raise LabelMaskError(str(e))
    except Exception as e:
        raise LabelMaskError(f"{name}: could not be read ({type(e).__name__}: {e})")
    if info["format"] == "raster" and not p.lower().endswith(".png"):
        raise LabelMaskError(f"{name}: a {info['flavor'].upper()} cannot hold a label mask. Masks are "
                             f"stored lossless: TIFF, OME-TIFF, OME-Zarr or PNG.")
    if info["kind"] == "brightfield":
        raise LabelMaskError(f"{name}: this is a colour image, not a label mask. A label mask has one "
                             f"channel with one whole number per cell.")
    if info["format"] == "raster" and len(info["shape"]) != 2:
        raise LabelMaskError(_one_channel_sentence(name, info["shape"][2]))
    if len(info["channels"]) != 1:
        raise LabelMaskError(_one_channel_sentence(name, len(info["channels"])))
    kind = np.dtype(info["dtype"]).kind
    if kind == "b":
        raise LabelMaskError(f"{name}: this is a yes/no mask. A label mask gives each cell its own "
                             f"number, so that an outline can be tied to a cell.")
    if kind not in "iuf":
        raise LabelMaskError(f"{name}: {info['dtype']} pixels cannot hold label ids.")
    comp = str(info.get("compression") or "").upper()
    if ("JPEG" in comp and "LOSSLESS" not in comp) or "WEBP" in comp:
        raise LabelMaskError(f"{name}: it is stored with lossy {comp} compression, which changes label "
                             f"ids. Save the mask without it (zlib or LZW are fine).")
    if info["channels"][0].get("missing"):
        raise LabelMaskError(f"{name}: the file holding its pixels is not next to it.")
    r = info["_reader"]
    src = {"reader": r["reader"], "path": r["path"], "mode": r["mode"], "H": int(info["height"]),
           "W": int(info["width"]), "name": name}
    if r["reader"] == "zarr":
        src.update(array=r.get("array"), axes=r["axes"], fixed=r["fixed"],
                   unit_rows=int(r.get("chunk_rows") or 256))
    elif r["reader"] == "tiff":
        src.update(series=r["series"], axes=r["axes"], fixed=r["fixed"], chan_ax=r.get("chan_ax"),
                   page=info["channels"][0].get("page", 0))
    return src, info


def _tiff_memmap(page, byteorder):
    """The page as a memory map when its pixels lie one after another uncompressed
    (what a plain ``imwrite(path, mask)`` makes: one strip of the whole image, where
    any read would otherwise be a read of everything), else None."""
    kf = page.keyframe
    if int(kf.compression) != 1 or kf.is_tiled or int(kf.samplesperpixel) != 1:
        return None
    off = np.asarray(page.dataoffsets, np.int64)
    cnt = np.asarray(page.databytecounts, np.int64)
    H, W = int(kf.imagelength), int(kf.imagewidth)
    dt = np.dtype(kf.dtype)
    if (off.size == 0 or int(cnt.sum()) != H * W * dt.itemsize
            or (off.size > 1 and np.any(off[1:] != off[:-1] + cnt[:-1]))):
        return None
    return np.memmap(page.parent.filehandle.path, mode="r", dtype=dt.newbyteorder(byteorder),
                     offset=int(off[0]), shape=(H, W))


def _tiff_block(page, y0, y1, x0, x1, out):
    """Decode rows [y0, y1), columns [x0, x1) of one single-sample TIFF page into
    `out` (pre-zeroed). Only the tiles or strips that touch the block are read."""
    kf = page.keyframe
    fh = page.parent.filehandle
    if fh.closed:
        fh.open()
    H, W = int(kf.imagelength), int(kf.imagewidth)
    offsets, counts = page.dataoffsets, page.databytecounts
    if kf.is_tiled:
        tw, tl = int(kf.tilewidth), int(kf.tilelength)
        ntx = (W + tw - 1) // tw
        wanted = [ty * ntx + tx for ty in range(y0 // tl, (y1 - 1) // tl + 1)
                  for tx in range(x0 // tw, (x1 - 1) // tw + 1)]
    else:
        rps = int(kf.rowsperstrip) or H
        wanted = range(y0 // rps, (y1 - 1) // rps + 1)
    for idx in wanted:
        if idx >= len(offsets) or not counts[idx]:
            continue                           # a sparse segment is zeros
        fh.seek(offsets[idx])
        seg, pos, _ = kf.decode(fh.read(counts[idx]), idx)
        if seg is None:
            continue
        seg = seg[0]                           # depth 0 -> (h, w, samples)
        h0, w0 = int(pos[2]), int(pos[3])
        a0, a1 = max(h0, y0), min(h0 + seg.shape[0], y1)
        b0, b1 = max(w0, x0), min(w0 + seg.shape[1], x1)
        if a1 > a0 and b1 > b0:
            out[a0 - y0:a1 - y0, b0 - x0:b1 - x0] = seg[a0 - h0:a1 - h0, b0 - w0:b1 - w0, 0]


class _Reader:
    """Random access to the plane of a mask. One per process, or per Inspect: a
    TiffFile handle seeks, so it is never shared. `whole` hands over a plane that
    has no addressable parts (PNG, one page holding a stack), read once."""

    def __init__(self, src, whole=None):
        self.src = src
        self.H, self.W = src["H"], src["W"]
        self.whole = whole
        self.tf = self.arr = self.page = self.mm = None
        if whole is not None:
            return
        if src["reader"] == "zarr":
            g = imagefiles.open_zarr(src["path"])
            self.arr = g[src["array"]] if src.get("array") is not None else g
        elif src["reader"] == "raster" or src["mode"] == "array":
            self.whole = np.asarray(imagefiles._read_whole(src, [{"index": 0, "sample": 0}])[0])
        else:
            import tifffile
            self.tf = tifffile.TiffFile(src["path"])
            self.page = self.tf.series[src["series"]].levels[0].pages[src["page"]]
            self.mm = _tiff_memmap(self.page, self.tf.byteorder)

    def block(self, y0, y1, x0, x1):
        if self.whole is not None:
            return self.whole[y0:y1, x0:x1]
        if self.arr is not None:
            idx = tuple(slice(y0, y1) if a == "Y" else slice(x0, x1) if a == "X"
                        else (0 if a == "C" else self.src["fixed"].get(a, 0))
                        for a in self.src["axes"])
            return np.asarray(self.arr[idx])
        if self.mm is not None:
            return np.asarray(self.mm[y0:y1, x0:x1])
        out = np.zeros((y1 - y0, x1 - x0), self.page.keyframe.dtype)
        _tiff_block(self.page, y0, y1, x0, x1, out)
        return out

    def unit_rows(self):
        """Rows of the storage unit a read should keep whole; 1 if any row is cheap."""
        if self.whole is not None or self.mm is not None:
            return 1
        if self.arr is not None:
            return max(1, int(self.src.get("unit_rows") or 256))
        kf = self.page.keyframe
        return int(kf.tilelength) if kf.is_tiled else max(1, int(kf.rowsperstrip) or self.H)

    def blocks_are_cheap(self):
        """Can a part of a row be read without decoding the rest of it?"""
        return (self.arr is not None or self.mm is not None
                or (self.page is not None and bool(self.page.keyframe.is_tiled)))

    def close(self):
        if self.tf is not None:
            self.tf.close()
            self.tf = None


def _as_labels(buf, name):
    """A block as integers. Whole numbers kept in a float image are fine (ImageJ
    saves label maps that way); anything else is not a label."""
    if buf.dtype.kind != "f":
        return buf
    r = np.rint(buf)
    if np.any(r != buf):                       # NaN differs from itself too
        raise LabelMaskError(f"{name}: this image holds decimal values, so it looks like a stain. "
                             f"A label mask has one whole number per cell.")
    return r.astype(np.int64)


def _runs(buf, y0=0, x0=0):
    """Run-length records of one block's labelled pixels (label > 0), row by row:
    (label int64, row int32, x start int32, x end int32, exclusive)."""
    rows, cols = buf.shape
    if not buf.size:
        return (np.zeros(0, np.int64), np.zeros(0, np.int32),
                np.zeros(0, np.int32), np.zeros(0, np.int32))
    chg = np.empty(buf.shape, bool)
    chg[:, 0] = True
    chg[:, 1:] = buf[:, 1:] != buf[:, :-1]
    yy, xx = np.nonzero(chg)
    ends = np.empty_like(xx)
    ends[:-1] = xx[1:]
    ends[-1] = cols
    ends[np.flatnonzero(yy[1:] != yy[:-1])] = cols
    vals = buf[yy, xx].astype(np.int64)        # after the cast: negative is background
    keep = vals > 0
    return (vals[keep], (yy[keep] + y0).astype(np.int32),
            (xx[keep] + x0).astype(np.int32), (ends[keep] + x0).astype(np.int32))


def _label_table(lab, row, xa, xb):
    """One entry per distinct label, ascending: {label, area, x0, x1, y0, y1 (the
    box, ends exclusive), cx, cy (centroid, a pixel's centre being its index),
    starts (each label's first run in `order`, plus the total), order}."""
    if lab.size == 0:
        z = np.zeros(0, np.int64)
        return {"label": z, "area": z, "x0": z, "x1": z, "y0": z, "y1": z,
                "cx": np.zeros(0), "cy": np.zeros(0), "starts": np.zeros(1, np.int64), "order": z}
    order = np.argsort(lab, kind="stable")     # stable: each label's runs stay in row order
    ls = lab[order]
    cuts = np.flatnonzero(np.r_[True, ls[1:] != ls[:-1]])
    rs, a, b = row[order], xa[order], xb[order]
    w = (b - a).astype(np.int64)
    area = np.add.reduceat(w, cuts)
    return {
        "label": ls[cuts], "area": area,
        "x0": np.minimum.reduceat(a, cuts).astype(np.int64),
        "x1": np.maximum.reduceat(b, cuts).astype(np.int64),
        "y0": np.minimum.reduceat(rs, cuts).astype(np.int64),
        "y1": np.maximum.reduceat(rs, cuts).astype(np.int64) + 1,
        "cx": np.add.reduceat(w * (a.astype(np.float64) + b - 1) / 2.0, cuts) / area,
        "cy": np.add.reduceat(w * rs.astype(np.float64), cuts) / area,
        "starts": np.r_[cuts, ls.size].astype(np.int64), "order": order,
    }


# ---------------------------------------------------------------------------
# Inspect: read a little, decide what it is and how it links
# ---------------------------------------------------------------------------

def _sample_plan(src, reader, n):
    """(y0, y1, x0, x1) of a grid of n x n blocks. A stripped file decodes whole
    rows anyway, so there a block is a band and more of the width is seen."""
    H, W = src["H"], src["W"]
    B = min(_SAMPLE_BLOCK, H, W)
    out = []
    if reader.blocks_are_cheap():
        for i in range(n):
            for j in range(n):
                y = min(int((i + 0.5) * H / n) // B * B, H - B)
                x = min(int((j + 0.5) * W / n) // B * B, W - B)
                out.append((y, y + B, x, x + B))
    else:
        unit = reader.unit_rows()
        rows = max(unit, min(B, max(16, 8_000_000 // max(W, 1))))
        for i in range(n):
            y = min(int((i + 0.5) * H / n) // rows * rows, max(0, H - rows))
            out.append((y, min(y + rows, H), 0, W))
    return sorted(set(out))


def _read_sample(src, reader):
    """Read blocks until enough labels are seen. {blocks [(box, pixels)], labels,
    px, run_px, n_runs, exact, n_est, fills, complete}: `complete` is the labels a
    block shows whole, the only honest centroids and areas."""
    H, W = src["H"], src["W"]
    whole = H * W <= _SAMPLE_WHOLE_PX
    blocks, seen, ids, fills, complete = [], set(), [], [], []
    px = run_px = n_runs = counted = 0
    for n in ([None] if whole else [4, 8, 16]):
        for b in ([(0, H, 0, W)] if whole else _sample_plan(src, reader, n)):
            y0, y1, x0, x1 = b
            # The budget never stops the first read: a file that is one big strip
            # can only be judged by reading it.
            if b in seen or (not whole and px and px + (y1 - y0) * (x1 - x0) > _SAMPLE_BUDGET_PX):
                continue
            seen.add(b)
            buf = _as_labels(reader.block(y0, y1, x0, x1), src["name"])
            blocks.append((b, buf))
            px += buf.size
            lab, row, xa, xb = _runs(buf)
            if not lab.size:
                continue
            run_px += int((xb - xa).sum())
            n_runs += int(lab.size)
            t = _label_table(lab, row, xa, xb)
            ids.append(t["label"])
            big = t["area"] >= 4
            box = (t["x1"] - t["x0"]) * (t["y1"] - t["y0"])
            fills.append(t["area"][big] / box[big])
            # Not touching the block's edge, unless that edge is the raster's.
            top_left = ((t["x0"] > 0) | (x0 == 0)) & ((t["y0"] > 0) | (y0 == 0))
            full = top_left & ((t["x1"] < x1 - x0) | (x1 == W)) & ((t["y1"] < y1 - y0) | (y1 == H))
            complete.append((t["label"][full], t["cx"][full] + x0, t["cy"][full] + y0, t["area"][full]))
            # A label is counted in the one block holding its top-left: no edge bias.
            counted += int(top_left.sum())
        if sum(a.size for a in ids) >= _SAMPLE_ENOUGH:
            break
    labels = np.unique(np.concatenate(ids)) if ids else np.zeros(0, np.int64)
    if complete:
        c_lab, c_x, c_y, c_area = (np.concatenate([c[i] for c in complete]) for i in range(4))
    else:
        c_lab, c_x, c_y, c_area = (np.zeros(0, np.int64), np.zeros(0), np.zeros(0), np.zeros(0, np.int64))
    n_est = int(labels.size) if whole else int(float(f"{counted * (H * W / px):.2g}"))
    return {"blocks": blocks, "labels": labels, "px": px, "run_px": run_px, "n_runs": n_runs,
            "exact": whole, "n_est": n_est,
            "fills": np.concatenate(fills) if fills else np.zeros(0),
            "complete": {"label": c_lab, "x": c_x, "y": c_y, "area": c_area}}


def _gate_sample(st, name):
    """Refuse what the pixels say is no label mask."""
    n = int(st["labels"].size)
    if n == 0:
        where = "" if st["exact"] else " in the parts read"
        raise LabelMaskError(f"{name}: no labels{where}: every pixel is 0 or negative. A label mask "
                             f"gives each cell its own positive number, with 0 for background.")
    if st["run_px"] / max(st["n_runs"], 1) < _MIN_MEAN_RUN:
        raise LabelMaskError(f"{name}: neighbouring pixels rarely share a value, so this looks like a "
                             f"stain, not a label mask. A label mask has one number per cell.")
    if n >= 8 and st["fills"].size and float(np.median(st["fills"])) < _MIN_FILL:
        raise LabelMaskError(f"{name}: each value is scattered across the image, so this looks like a "
                             f"stain, not a label mask. In a mask, each number is one compact cell.")
    if n == 1:
        raise LabelMaskError(f"{name}: only one label (value {int(st['labels'][0])}), so this looks "
                             f"like a yes/no mask. A label mask gives each cell its own number.")


def _load_sample(src):
    """_read_sample, with a read failure as a plain sentence. Returns (sample, the
    whole plane if the layout forced reading it, rows of the storage unit)."""
    reader = None
    try:
        reader = _Reader(src)
        st = _read_sample(src, reader)
        return st, reader.whole, reader.unit_rows()
    except LabelMaskError:
        raise
    except Exception as e:
        raise LabelMaskError(f"{src['name']}: could not be read ({type(e).__name__}: {e})")
    finally:
        if reader is not None:
            reader.close()


def _int_like(s):
    """A pandas Series as float64 ids (NaN where absent), or None if it is not ids:
    whole numbers, or strings that are whole numbers."""
    import pandas as pd
    if isinstance(s.dtype, pd.CategoricalDtype):
        s = s.astype(object)
    kind = getattr(s.dtype, "kind", "O")
    if kind == "b":
        return None
    if kind in "iuf":
        v = s.to_numpy(dtype=np.float64, na_value=np.nan)
    else:
        head = pd.to_numeric(pd.Series(s.iloc[:100]).astype(str), errors="coerce")
        if len(head) == 0 or head.notna().mean() < 0.9:
            return None
        v = pd.to_numeric(s.astype(str), errors="coerce").to_numpy(dtype=np.float64)
    ok = np.isfinite(v)
    if not ok.any() or np.any(v[ok] != np.rint(v[ok])):
        return None
    return v


def _names_one_cell_per_id(v):
    pos = v[np.isfinite(v) & (v > 0)]
    return pos.size >= 2 and np.unique(pos).size >= _MIN_UNIQUE * pos.size


def link_data(obs, coords=None):
    """What linking can use: {n_rows, columns {name: float64 ids}, index: float64
    ids from obs_names or None, coords (n, 2) float64 or None}.

    A column qualifies when it could name one cell per id: whole numbers, mostly
    distinct. Counts, areas and cluster numbers stop here, whatever their overlap
    with the mask would have been.
    """
    import pandas as pd
    cols = {}
    for name in obs.columns:
        v = _int_like(obs[name])
        if v is not None and _names_one_cell_per_id(v):
            cols[str(name)] = v
    idx = _int_like(pd.Series(np.asarray(obs.index, dtype=object)))
    if idx is not None and not _names_one_cell_per_id(idx):
        idx = None
    xy = None
    if coords is not None:
        xy = np.asarray(coords, np.float64)
        xy = xy[:, :2] if xy.ndim == 2 and xy.shape[1] >= 2 else None
    return {"n_rows": int(len(obs)), "columns": cols, "index": idx, "coords": xy}


def read_link_data(h5ad_path, spatial_key=None):
    """link_data() of an .h5ad, reading only obs and one obsm key from the file."""
    import h5py
    try:
        from anndata.io import read_elem
    except ImportError:                                   # pragma: no cover
        from anndata.experimental import read_elem
    with h5py.File(h5ad_path, "r") as f:
        obs = read_elem(f["obs"])
        coords = None
        if spatial_key and "obsm" in f and spatial_key in f["obsm"]:
            coords = np.asarray(read_elem(f["obsm"][spatial_key]), dtype=np.float64)
    return link_data(obs, coords)


def _simple_transform(s, ox, oy):
    return None if (s == 1.0 and ox == 0.0 and oy == 0.0) else [[s, 0.0, ox], [0.0, s, oy]]


def _inverse(T):
    """world -> pixel of a 2x3 pixel -> world affine (None = identity)."""
    if T is None:
        return None
    (a, b, c), (d, e, f) = T
    det = a * e - b * d
    return [[e / det, -b / det, (b * f - e * c) / det], [-d / det, a / det, (d * c - a * f) / det]]


def _world_to_px(xy, T):
    """Cell coordinates -> whole pixel indices (x, y), -1 where not finite."""
    inv = _inverse(T)
    if inv is None:
        u, v = xy[:, 0], xy[:, 1]
    else:
        u = inv[0][0] * xy[:, 0] + inv[0][1] * xy[:, 1] + inv[0][2]
        v = inv[1][0] * xy[:, 0] + inv[1][1] * xy[:, 1] + inv[1][2]
    ok = np.isfinite(u) & np.isfinite(v)
    ix = np.full(xy.shape[0], -1, np.int64)
    iy = np.full(xy.shape[0], -1, np.int64)
    ix[ok] = np.rint(u[ok]).astype(np.int64)
    iy[ok] = np.rint(v[ok]).astype(np.int64)
    return ix, iy


def _fit_transform(u, v, x, y):
    """Least-squares uniform scale + shift, x = s*u + ox, y = s*v + oy, with outliers
    trimmed. (s, ox, oy, median residual), or None if the points do not span enough."""
    if u.size < 8:
        return None
    keep = np.ones(u.size, bool)
    s = ox = oy = med = None
    for _ in range(3):
        ub, vb, xb, yb = u[keep].mean(), v[keep].mean(), x[keep].mean(), y[keep].mean()
        du, dv = u[keep] - ub, v[keep] - vb
        den = float(du @ du + dv @ dv)
        if den <= 0:
            return None
        s = float((du @ (x[keep] - xb) + dv @ (y[keep] - yb)) / den)
        if not (math.isfinite(s) and s > 0):
            return None
        ox, oy = xb - s * ub, yb - s * vb
        r = np.hypot(x - (s * u + ox), y - (s * v + oy))
        med = float(np.median(r[keep]))
        nxt = r <= max(3 * med, 1e-6)
        if nxt.sum() < 8:
            break
        keep = nxt
    return s, float(ox), float(oy), med


def _fit_column(st, v, xy, px_um):
    """The transform a link column implies: (True, T), T possibly None for identity,
    or (False, None) when the pairs say this column is not a real link."""
    c = st["complete"]
    if c["label"].size < 8:
        return False, None
    rows_ok = np.flatnonzero(np.isfinite(v) & (v > 0) & np.isfinite(xy).all(axis=1))
    if not rows_ok.size:
        return False, None
    order = np.argsort(v[rows_ok], kind="stable")
    ids = v[rows_ok][order].astype(np.int64)
    i = np.searchsorted(ids, c["label"])
    i[i >= ids.size] = 0
    m = ids[i] == c["label"]
    r = rows_ok[order[i[m]]]
    u, w, x, y = c["x"][m], c["y"][m], xy[r, 0], xy[r, 1]
    ft = _fit_transform(u, w, x, y)
    if ft is None:
        return False, None
    s, _ox, _oy, med = ft
    if med / s > float(np.sqrt(np.median(c["area"]) / math.pi)):
        return False, None                      # a false friend scatters by far more
    # As the plain numbers it almost certainly is.
    if abs(s - 1.0) < 0.002:
        s = 1.0
    elif px_um and abs(s / px_um - 1.0) < 0.005:
        s = float(px_um)
    else:
        s = float(f"{s:.5g}")
    ox, oy = float(np.median(x - s * u)), float(np.median(y - s * w))
    tol = max(2.0, 2.0 * s)                     # the centroid's frame, not a real shift
    ox = 0.0 if abs(ox) <= tol else float(f"{ox:.6g}")
    oy = 0.0 if abs(oy) <= tol else float(f"{oy:.6g}")
    return True, _simple_transform(s, ox, oy)


def _name_key(name, kind):
    """Larger is better; for ties only."""
    low = name.replace(_OBS_NAMES, "obs_names").lower()
    base = _LINK_NAMES.index(low) if low in _LINK_NAMES else len(_LINK_NAMES)
    return (0 if ("nuc" in low) == (kind == "nucleus") else -1, -base)


def _propose(st, info, data, kind, T=_FREE, link=None):
    """How this mask links to these cells, judged on the sample. `T` is a transform
    the user set, or _FREE to propose one. `link` is an option to keep and judge.
    {link, T, fitted, options, alignment, warnings}."""
    xy = data.get("coords")
    n_rows = int(data.get("n_rows") or 0)
    px_um = info.get("pixel_size_um")
    cols = dict(data.get("columns") or {})
    if data.get("index") is not None:
        cols[_OBS_NAMES] = data["index"]
    overlap = {c: float(np.isin(st["labels"], v[np.isfinite(v) & (v > 0)].astype(np.int64)).mean())
               for c, v in cols.items()}

    memo = {}

    def on_blocks(t):
        """(rows, labels) of every cell whose pixel falls in a block read."""
        key = repr(t)
        if key not in memo:
            ix, iy = _world_to_px(xy, t)
            rows, labs = [], []
            for (y0, y1, x0, x1), buf in st["blocks"]:
                m = np.flatnonzero((ix >= x0) & (ix < x1) & (iy >= y0) & (iy < y1))
                if m.size:
                    rows.append(m)
                    labs.append(buf[iy[m] - y0, ix[m] - x0].astype(np.int64))
            memo[key] = ((np.concatenate(rows), np.concatenate(labs)) if rows
                         else (np.zeros(0, np.int64), np.zeros(0, np.int64)))
        return memo[key]

    def agree(v, t):
        """Of the cells on a label, the share on the label `v` names; None if none."""
        rows, labs = on_blocks(t)
        on = labs > 0
        return float(np.mean(v[rows[on]] == labs[on])) if on.any() else None

    def near_centres(t):
        """Of the cells on a label, the share within 0.6 x its radius of its centre.
        A random spot in a disc scores 0.36. None if there is nothing to measure."""
        rows, labs = on_blocks(t)
        c = st["complete"]
        if not c["label"].size or not labs.size:
            return None
        order = np.argsort(c["label"])
        sl = c["label"][order]
        i = np.searchsorted(sl, labs)
        i[i >= sl.size] = 0
        hit = (labs > 0) & (sl[i] == labs)
        if hit.sum() < 10:
            return None
        ix, iy = _world_to_px(xy[rows[hit]], t)
        j = order[i[hit]]
        return float(np.mean(np.hypot(ix - c["x"][j], iy - c["y"][j])
                             <= 0.6 * np.sqrt(c["area"][j] / math.pi)))

    free = T is _FREE
    trial = [T] if not free else ([None] + ([_simple_transform(float(px_um), 0.0, 0.0)] if px_um else []))
    fits = {}
    if free and xy is not None:
        for c, v in cols.items():
            if overlap[c] >= 0.5:
                ok, t = _fit_column(st, v, xy, px_um)
                if ok:
                    fits[c] = t

    # A column whose ids land on the right cells under some transform.
    best = None
    if xy is not None:
        for c, v in cols.items():
            if overlap[c] < 0.5:
                continue
            for t in ([fits[c]] if c in fits else []) + trial:
                ag = agree(v, t)
                if ag is None:
                    continue
                key = (round(ag, 3), overlap[c], _name_key(c, kind))
                if best is None or key > best[0]:
                    best = (key, c, t, ag)

    pick, chosen = None, trial[0]
    if best is not None and best[3] >= 0.5:
        pick, chosen = best[1], best[2]
    else:
        # Ids alone (nothing to judge the position by, or the coordinates are off).
        by_ids = [c for c in cols if overlap[c] >= 0.9]
        if by_ids:
            pick = max(by_ids, key=lambda c: (overlap[c], _name_key(c, kind)))
            chosen = fits[pick] if pick in fits else trial[0]
        elif xy is not None:
            top = None
            for t in trial:
                rows, labs = on_blocks(t)
                if not rows.size:
                    continue
                on = float(np.mean(labs > 0))
                near = near_centres(t)
                if on >= 0.5 and near is not None and near >= 0.5 and (top is None or near > top[0]):
                    top = (near, t)
            if top is not None:
                pick, chosen = "position", top[1]
            elif n_rows:
                rows, labs = on_blocks(chosen)
                on = labs > 0
                if on.any() and float(np.mean(rows[on] + 1 == labs[on])) >= 0.8:
                    pick = "row_order"
    fitted = bool(free and pick in fits and fits[pick] == chosen)

    if pick in cols:
        pick = "obs_names" if pick == _OBS_NAMES else f"column:{pick}"
    if link:
        pick = link                                 # the user's choice stays

    # ---- every option, judged under the transform chosen ----------------------
    options = []
    for c, v in sorted(cols.items(), key=lambda kv: (-overlap[kv[0]], tuple(-x for x in _name_key(kv[0], kind)))):
        if overlap[c] < 0.01:
            continue
        options.append({"value": "obs_names" if c == _OBS_NAMES else f"column:{c}",
                        "label": "obs_names" if c == _OBS_NAMES else c,
                        "overlap": overlap[c],
                        "agree": agree(v, chosen) if xy is not None else None})
    row_agree = None
    alignment = None
    if xy is not None:
        rows, labs = on_blocks(chosen)
        on = labs > 0
        on_label = float(on.mean()) if rows.size else None
        if on.any():
            row_agree = float(np.mean(rows[on] + 1 == labs[on]))
        options.append({"value": "position", "label": "Cell position in the mask", "agree": on_label})
        alignment = {"n_cells": int(rows.size), "n_on_label": int(on.sum()), "on_label": on_label, "agree": None}
        if isinstance(pick, str):
            if pick.startswith("column:") and pick[7:] in cols:
                alignment["agree"] = agree(cols[pick[7:]], chosen)
            elif pick == "obs_names":
                alignment["agree"] = agree(cols[_OBS_NAMES], chosen)
            elif pick == "row_order":
                alignment["agree"] = row_agree
    options.append({"value": "row_order", "label": "Row order", "agree": row_agree})

    warnings = []
    if data and not pick:
        warnings.append("No .obs column holds these label ids, and the cells do not line up with the "
                        "mask at this scale. Choose how to link them, or set Scale and Offset and "
                        "check again.")
    if alignment and alignment["n_cells"]:
        if alignment["agree"] is not None and alignment["agree"] < 0.5:
            warnings.append("Most sampled cells do not fall on their own label. Check the coordinates "
                            "chosen, Scale, Offset and the link.")
    elif alignment:
        warnings.append("No cell falls on the parts of the mask read. Check the coordinates chosen, "
                        "Scale and Offset.")
    if n_rows and st["n_est"] and not 0.5 <= st["n_est"] / n_rows <= 2.0:
        warnings.append(f"The mask has about {st['n_est']:,} labels for {n_rows:,} cells.")
    return {"link": pick, "T": chosen, "fitted": fitted, "options": options,
            "alignment": alignment, "warnings": warnings}


def _guess_kind(name):
    return "nucleus" if re.search(r"nuc", name, re.I) else "cell"


def inspect_mask(path, *, label_image=None, link=None, scale=None, offset=None, data=None,
                 units=None, series=None, z=None):
    """Describe one label raster for the import wizard, or raise LabelMaskError.

    `data` is link_data() of the .h5ad being imported. `scale` / `offset` are values
    the user set, to be judged (a re-check); absent, the best the pixels support is
    proposed. `link` is an option to keep and judge.
    """
    src, info = open_mask(path, label_image=label_image, series=series, z=z)
    st, _whole, _unit = _load_sample(src)
    _gate_sample(st, src["name"])
    name = label_image or _base(path)
    kind = _guess_kind(name)

    T = _FREE
    if scale is not None or offset is not None:
        try:
            s = 1.0 if scale in (None, "") else float(scale)
            o = offset or (0.0, 0.0)
            ox, oy = float(o[0]), float(o[1])
        except (TypeError, ValueError, IndexError):
            raise LabelMaskError("Scale and Offset must be numbers.")
        if not (s > 0 and math.isfinite(s) and math.isfinite(ox) and math.isfinite(oy)):
            raise LabelMaskError("Scale must be a positive number of the cells' units per mask pixel, "
                                 "and Offset a number.")
        T = _simple_transform(s, ox, oy)
    plan = _propose(st, info, data or {}, kind, T=T, link=link)

    sc, off = 1.0, [0.0, 0.0]
    if plan["T"] is not None:
        sc, off = plan["T"][0][0], [plan["T"][0][2], plan["T"][1][2]]
    hint = None
    xy = (data or {}).get("coords")
    if T is _FREE and plan["T"] is None and not plan["fitted"] and xy is not None:
        ok = np.isfinite(xy).all(axis=1)
        if ok.any():
            hint = imagefiles.suggest_scale(info, {"x": [float(xy[ok, 0].min()), float(xy[ok, 0].max())],
                                                   "y": [float(xy[ok, 1].min()), float(xy[ok, 1].max())]},
                                            units)
    out = {k: v for k, v in info.items() if k != "_reader"}
    out.update({
        "path": os.path.abspath(str(path).rstrip("/")),
        "label_image": label_image or None,
        "name": name,
        "kind_guess": kind,
        "n_labels": int(st["n_est"]),
        "n_labels_exact": bool(st["exact"]),
        "n_cells": int((data or {}).get("n_rows") or 0) or None,
        "sampled_fraction": float(st["px"] / max(src["H"] * src["W"], 1)),
        "link": plan["link"],
        "link_options": plan["options"],
        "scale": sc,
        "offset": off,
        "fitted": plan["fitted"],
        "alignment": plan["alignment"],
        "suggested_scale": (hint or {}).get("suggested_scale"),
        "ratio": (hint or {}).get("ratio"),
        "warnings": list(info.get("notes") or []) + plan["warnings"],
    })
    return out


def inspect_path(path, **kw):
    """{masks: [one inspect_mask() per mask at this path]}.

    An OME-Zarr with a labels/ group offers each of them. One that is not a mask is
    left out, unless none is.
    """
    names = [] if kw.get("label_image") else label_images(path)
    if not names:
        return {"masks": [inspect_mask(path, **kw)]}
    masks, first_error = [], None
    for n in names:
        try:
            masks.append(inspect_mask(path, **{**kw, "label_image": n}))
        except LabelMaskError as e:
            first_error = first_error or e
    if not masks:
        raise first_error
    return {"masks": masks}


# ---------------------------------------------------------------------------
# The stored frame shared by every kind in one meta.polygons
# ---------------------------------------------------------------------------

def plan_frame(masks, with_uns=False):
    """(q, (ox, oy), [A per mask]): world = stored * q + (ox, oy).

    `masks` is [(transform or None, W, H), ...]. q is the finest pixel any mask has,
    the offset the corner of everything, so a stored integer is never below 0 (the
    tile grid starts there). A mask whose own pixels are that frame gets A None: its
    pixels are stored as they are and nothing is rounded. Rotation, or two masks on
    different grids, go through A and are rounded to q. With `with_uns`, polygons
    already in world units share the frame, so it has to reach their origin.
    """
    q = None
    xs, ys = [], []
    for T, W, H in masks:
        (a, b, c), (d, e, f) = T if T is not None else ((1.0, 0.0, 0.0), (0.0, 1.0, 0.0))
        size = min(abs(a), abs(e)) if (b == 0 and d == 0) else math.sqrt(abs(a * e - b * d))
        q = size if q is None else min(q, size)
        for px, py in ((0, 0), (W, 0), (0, H), (W, H)):
            xs.append(a * px + b * py + c)
            ys.append(d * px + e * py + f)
    ox, oy = min(xs), min(ys)
    if with_uns:
        ox, oy = min(ox, 0.0), min(oy, 0.0)
    identity = ((1.0, 0.0, 0.0), (0.0, 1.0, 0.0))
    As = []
    for T, _W, _H in masks:
        (a, b, c), (d, e, f) = T if T is not None else identity
        A = ((a / q, b / q, (c - ox) / q), (d / q, e / q, (f - oy) / q))
        same = all(abs(A[i][j] - identity[i][j]) < 1e-9 for i in range(2) for j in range(3))
        As.append(None if same else A)
    return float(q), (float(ox), float(oy)), As


# ---------------------------------------------------------------------------
# Tracing, at full size
# ---------------------------------------------------------------------------

_W = {}


def _w_scan_init(src, whole, cells):
    _W.clear()
    _W.update(reader=_Reader(src, whole=whole), cells=cells, name=src["name"])


def _w_scan_band(band):
    """One band: its runs, and the label under each cell that falls in it."""
    y0, y1 = band
    rd = _W["reader"]
    buf = _as_labels(rd.block(y0, y1, 0, rd.W), _W["name"])
    runs = _runs(buf, y0, 0)
    hits = None
    cells = _W.get("cells")
    if cells is not None:
        iy, ix, rows = cells
        a, b = np.searchsorted(iy, [y0, y1])
        if b > a:
            hits = (rows[a:b], buf[iy[a:b] - y0, ix[a:b]].astype(np.int64))
    return runs, hits


def _edge_budget(r):
    """Vertices the ring has once polygonpack._split_long_edges has been through it."""
    step = np.abs(np.roll(r, -1, axis=0) - r).max(axis=1)
    return int(np.maximum(1, -(-step // _MAX_EDGE)).sum())


def _fit_ring(r):
    """(ring, simplified?) within MAX_RING_VERTICES, or (None, True) if no ring of
    this shape can be. polygonpack's coarser levels only drop vertices, and by the
    triangle inequality that never raises the edge budget, so a fit here holds on
    every level."""
    if r.shape[0] <= MAX_RING_VERTICES and _edge_budget(r) <= MAX_RING_VERTICES:
        return r, False
    p = r.astype(np.int32).reshape(-1, 1, 2)
    eps, limit = 0.5, float(np.ptp(r, axis=0).max())
    while eps <= limit:
        s = cv2.approxPolyDP(p, eps, True).reshape(-1, 2).astype(np.int64)
        if 3 <= s.shape[0] <= MAX_RING_VERTICES and _edge_budget(s) <= MAX_RING_VERTICES:
            return s, True
        eps *= 1.5
    return None, True


def _w_trace_init(table, keep, A):
    # No cv2.setNumThreads here: findContours and approxPolyDP do not use OpenCV's
    # thread pool, and in a forked child that call hangs for good if the parent ever
    # ran a parallel OpenCV function (the pool's threads did not survive the fork).
    _W.clear()
    _W.update(t=table, keep=keep, A=A)


def _w_trace_chunk(task):
    """Trace labels keep[lo:hi]. (lo, ring lengths, rings int32 (V, 2), counts)."""
    lo, hi = task
    t, keep, A = _W["t"], _W["keep"], _W["A"]
    starts, row, xa, xb = t["starts"], t["row"], t["xa"], t["xb"]
    lens = np.zeros(hi - lo, np.int32)
    rings = []
    st = {"split": 0, "holes": 0, "small": 0, "large": 0, "simplified": 0}
    for n in range(lo, hi):
        k = keep[n]
        x0, y0 = int(t["x0"][k]), int(t["y0"][k])
        w, h = int(t["x1"][k]) - x0, int(t["y1"][k]) - y0
        if w + h > MAX_LABEL_SPAN:
            st["large"] += 1
            continue
        s, e = int(starts[k]), int(starts[k + 1])
        crop = np.zeros((h + 2, w + 2), np.uint8)      # 1 px margin: no contour hits the edge
        for r, a, b in zip((row[s:e] - y0 + 1).tolist(), (xa[s:e] - x0 + 1).tolist(),
                           (xb[s:e] - x0 + 1).tolist()):
            crop[r, a:b] = 1
        cs, hier = cv2.findContours(crop, cv2.RETR_CCOMP, cv2.CHAIN_APPROX_SIMPLE)
        outer = [c for c, f in zip(cs, hier[0]) if f[3] < 0]
        if len(cs) > len(outer):
            st["holes"] += 1
        if len(outer) > 1:
            st["split"] += 1
            best = max(outer, key=lambda c: (cv2.contourArea(c), len(c)))
        else:
            best = outer[0]
        ring = best.reshape(-1, 2).astype(np.int64) + (x0 - 1, y0 - 1)
        if ring.shape[0] < 3:
            st["small"] += 1
            continue
        if A is not None:
            ring = np.rint(np.column_stack((A[0][0] * ring[:, 0] + A[0][1] * ring[:, 1] + A[0][2],
                                            A[1][0] * ring[:, 0] + A[1][1] * ring[:, 1] + A[1][2]))
                           ).astype(np.int64)
        fit, simplified = _fit_ring(ring)
        if fit is None:
            st["large"] += 1
            continue
        st["simplified"] += int(simplified)
        lens[n - lo] = fit.shape[0]
        rings.append(fit.astype(np.int32))
    return lo, lens, (np.concatenate(rings) if rings else np.zeros((0, 2), np.int32)), st


def _normal_link(link):
    """A schema's link as (by, column): by is column / obs_names / position /
    row_order, or (None, None) to guess. {"by", "column"}, "column:<name>", or a
    bare name."""
    if link is None or link == "":
        return None, None
    if isinstance(link, dict):
        by = link.get("by")
        return (by, link.get("column")) if by else ("column", link.get("column"))
    s = str(link)
    if s in ("position", "row_order", "obs_names"):
        return s, None
    return "column", (s[7:] if s.startswith("column:") else s)


def _link_rows(by, column, table, data, hits, name, T):
    """rows_of_label int64[n_labels] (-1 = no cell) and how many rows lost a tie."""
    uniq = table["label"]
    n_rows = data["n_rows"]
    rows = np.full(uniq.size, -1, np.int64)
    if by in ("column", "obs_names"):
        v = data.get("index") if by == "obs_names" else (data.get("columns") or {}).get(column)
        if v is None:
            what = "obs_names" if by == "obs_names" else f"column {column!r}"
            raise LabelMaskError(f"{name}: {what} does not hold label ids (whole, mostly distinct numbers).")
        ok = np.flatnonzero(np.isfinite(v) & (v > 0))
        ids = v[ok].astype(np.int64)
        i = np.searchsorted(uniq, ids)
        i[i >= uniq.size] = 0
        m = uniq[i] == ids
        hit_rows, hit_lab = ok[m], i[m]
        rows[hit_lab[::-1]] = hit_rows[::-1]           # a repeated id: the first row keeps it
        return rows, int(hit_rows.size - np.unique(hit_lab).size)
    if by == "row_order":
        if uniq.size != n_rows:
            raise LabelMaskError(f"{name}: row order needs one label per cell, and there are "
                                 f"{uniq.size:,} labels for {n_rows:,} cells. Link by a column or by "
                                 f"cell position instead.")
        return np.arange(n_rows, dtype=np.int64), 0
    if by != "position":
        raise LabelMaskError(f"{name}: unknown link {by!r}.")
    # Position: the label under each cell, the nearest to its centroid keeping it.
    h_rows, h_lab = hits
    ix, iy = _world_to_px(data["coords"], T)
    i = np.searchsorted(uniq, h_lab)
    i[i >= uniq.size] = 0
    m = (h_lab > 0) & (uniq[i] == h_lab)
    r, lab = h_rows[m], i[m]
    d = np.hypot(ix[r] - table["cx"][lab], iy[r] - table["cy"][lab])
    order = np.lexsort((d, lab))
    r, lab = r[order], lab[order]
    first = np.r_[True, lab[1:] != lab[:-1]] if lab.size else np.zeros(0, bool)
    rows[lab[first]] = r[first]
    # Cells on no label (a concave cell's centroid) and labels nobody claimed:
    # nearest first, within the label's own reach.
    free_lab = np.flatnonzero(rows < 0)
    assigned = np.zeros(n_rows, bool)
    assigned[rows[rows >= 0]] = True
    free_cell = np.flatnonzero(~assigned & (ix >= 0) & (iy >= 0))
    if free_lab.size and free_cell.size:
        from scipy.spatial import cKDTree
        cent = np.column_stack((table["cx"][free_lab], table["cy"][free_lab]))
        dist, j = cKDTree(cent).query(np.column_stack((ix[free_cell], iy[free_cell])), k=1)
        reach = np.maximum(table["x1"] - table["x0"], table["y1"] - table["y0"])[free_lab[j]] / 2.0 + 1.0
        ok = np.flatnonzero(dist <= reach)
        for c in ok[np.argsort(dist[ok], kind="stable")]:
            k = free_lab[j[c]]
            if rows[k] < 0:
                rows[k] = free_cell[c]
    return rows, 0


def trace_mask(path, *, data, label_image=None, link=None, transform=None, A=None, series=None,
               z=None, workers=_WORKERS, progress=None):
    """Trace one mask at full resolution, in stored pixels.

    `data` is link_data(), `transform` the 2x3 pixel -> world affine (None =
    identity), `A` pixel -> stored from plan_frame(). Returns (coords float32 (N, 2),
    offsets int64 (rows + 1,), report). Raises LabelMaskError.
    """
    if cv2 is None:
        raise LabelMaskError("tracing a label mask needs OpenCV (opencv-python-headless)")
    say = progress or (lambda pct, msg: None)
    t0 = time.perf_counter()
    src, info = open_mask(path, label_image=label_image, series=series, z=z)
    H, W, name = src["H"], src["W"], src["name"]

    st, whole, unit = _load_sample(src)
    _gate_sample(st, name)

    by, column = _normal_link(link)
    if by is None:
        # A hand-written schema with no link: what Inspect would have proposed.
        by, column = _normal_link(_propose(st, info, data, _guess_kind(label_image or name),
                                           T=transform)["link"])
        if by is None:
            raise LabelMaskError(f"{name}: no way to link labels to cells: no .obs column holds these "
                                 f"ids, and the cells do not line up with the mask.")
        say(0, f"{name}: linking labels to cells by {column or by}")

    cells = None
    if by == "position":
        if data.get("coords") is None:
            raise LabelMaskError(f"{name}: linking by position needs the cells' coordinates.")
        ix, iy = _world_to_px(data["coords"], transform)
        inside = np.flatnonzero((ix >= 0) & (ix < W) & (iy >= 0) & (iy < H))
        order = inside[np.argsort(iy[inside], kind="stable")]
        cells = (iy[order], ix[order], order)

    # ---- one pass over the file: runs, and the label under each cell ---------
    rows_per = max(unit, int(round(_BAND_PX / max(W, 1) / unit)) * unit)
    bands = [(y, min(y + rows_per, H)) for y in range(0, H, rows_per)]
    n_workers = max(1, min(int(workers), os.cpu_count() or 1, len(bands)))
    say(5, f"{name}: {W:,} x {H:,} px, {info['dtype']}, {len(bands)} band(s), {n_workers} workers")
    t1 = time.perf_counter()
    ctx = mp.get_context("fork") if "fork" in mp.get_all_start_methods() else mp.get_context()
    parts, hit_rows, hit_labs = [], [], []
    with ctx.Pool(n_workers, initializer=_w_scan_init, initargs=(src, whole, cells)) as pool:
        for k, (runs, hits) in enumerate(pool.imap(_w_scan_band, bands, chunksize=1)):
            parts.append(runs)
            if hits is not None:
                hit_rows.append(hits[0])
                hit_labs.append(hits[1])
            if (k + 1) % max(1, len(bands) // 10) == 0:
                say(5 + (k + 1) * 45 // len(bands), f"{name}: read {k + 1} of {len(bands)} bands")
    del whole
    lab, row, xa, xb = (np.concatenate([p[i] for p in parts]) for i in range(4))
    del parts
    n_runs = int(lab.size)
    t2 = time.perf_counter()
    table = _label_table(lab, row, xa, xb)
    order = table.pop("order")
    table.update(row=row[order], xa=xa[order], xb=xb[order])
    del lab, row, xa, xb, order
    n_labels = int(table["label"].size)
    if not n_labels:
        raise LabelMaskError(f"{name}: no labels: every pixel is 0 or negative.")

    # ---- which cell each label is --------------------------------------------
    hits = None
    if by == "position":
        hits = ((np.concatenate(hit_rows), np.concatenate(hit_labs)) if hit_rows
                else (np.zeros(0, np.int64), np.zeros(0, np.int64)))
    rows_of, n_tied = _link_rows(by, column, table, data, hits, name, transform)
    keep = np.flatnonzero(rows_of >= 0)
    n_rows = int(data["n_rows"])

    # ---- trace ---------------------------------------------------------------
    t3 = time.perf_counter()
    say(55, f"{name}: {n_labels:,} labels, {n_runs:,} runs; tracing {keep.size:,}")
    n_trace = max(1, min(int(workers), os.cpu_count() or 1))
    size = max(256, int(keep.size) // (n_trace * 8) + 1)
    tasks = [(a, min(a + size, int(keep.size))) for a in range(0, int(keep.size), size)]
    results = []
    # Forked after the arrays exist: the workers read them without a copy.
    with ctx.Pool(n_trace, initializer=_w_trace_init, initargs=(table, keep, A)) as pool:
        for k, res in enumerate(pool.imap(_w_trace_chunk, tasks, chunksize=1)):
            results.append(res)
            if (k + 1) % max(1, len(tasks) // 10) == 0:
                say(55 + (k + 1) * 40 // len(tasks), f"{name}: traced {k + 1} of {len(tasks)} parts")
    t4 = time.perf_counter()

    # ---- obs-row order: the arrays uns/polygons would hold --------------------
    results.sort(key=lambda r: r[0])
    lens = np.concatenate([r[1] for r in results]) if results else np.zeros(0, np.int32)
    flat = np.concatenate([r[2] for r in results]) if results else np.zeros((0, 2), np.int32)
    src_off = np.zeros(keep.size + 1, np.int64)
    np.cumsum(lens, out=src_off[1:])
    lens_row = np.zeros(n_rows, np.int64)
    lens_row[rows_of[keep]] = lens
    offsets = np.zeros(n_rows + 1, np.int64)
    np.cumsum(lens_row, out=offsets[1:])
    by_row = np.argsort(rows_of[keep], kind="stable")
    ln = lens[by_row].astype(np.int64)
    dst = np.zeros(by_row.size, np.int64)
    if by_row.size > 1:
        np.cumsum(ln[:-1], out=dst[1:])
    sel = np.repeat(src_off[:-1][by_row] - dst, ln) + np.arange(int(ln.sum()), dtype=np.int64)
    coords = flat[sel].astype(np.float32)

    def count(k):
        return int(sum(r[3][k] for r in results))

    n_outlined = int((lens_row > 0).sum())
    report = {
        "file": _base(path), "format": info["flavor"], "dtype": info["dtype"],
        "width": W, "height": H,
        **({"label_image": label_image} if label_image else {}),
        "link": {"by": by, **({"column": column} if column else {})},
        "transform": transform,
        "n_labels": n_labels,
        "n_labels_no_cell": int(n_labels - keep.size),
        "n_cells_with_outline": n_outlined,
        "n_cells_no_label": int(n_rows - keep.size),
        "n_rows_same_label": n_tied,
        "n_labels_split": count("split"),
        "n_labels_with_holes": count("holes"),
        "n_labels_too_small": count("small"),
        "n_labels_too_large": count("large"),
        "n_labels_simplified": count("simplified"),
        "n_runs": n_runs,
        "seconds": {"read": round(t2 - t1, 2), "link": round(t3 - t2, 2),
                    "trace": round(t4 - t3, 2), "total": round(time.perf_counter() - t0, 2)},
    }
    say(100, f"{name}: {n_outlined:,} of {n_rows:,} cells have an outline; "
             f"{report['n_labels_no_cell']:,} of {n_labels:,} labels have no cell")
    return coords, offsets, report
