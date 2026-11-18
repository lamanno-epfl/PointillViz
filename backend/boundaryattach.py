"""
Cell boundaries added to a dataset that is already converted ("post-hoc boundaries").

A converted dataset keeps no cell identifiers: a cell is its row in cells.bin and its
world coordinates (meta.record_layout; world = file coordinates x pixel size when the
dataset has one). So the one hard question is which cell a new outline belongs to, and
the answer is never taken on trust:

  * Label masks (TIFF, OME-TIFF, OME-Zarr including labels/<name> of a store, PNG),
    read and traced by backend/labelmasks.py with THE DATASET as the table: its rows
    are the cells, its coordinates their world coordinates. Linked by "position" (the
    label under each cell, labelmasks' tie rules) or "row_order" (only with exactly one
    label per cell). By an obs column or obs_names only when the table those come
    from verifies as this dataset's source.
  * Shapes of a SpatialData store (shapes/<name>, spatialstore.ShapeSource): by the
    table's instance key or obs_names when the store's table verifies; otherwise by
    position, each outline taking the cell inside it (_position_rows).
  * uns/polygons/<kind> of an .h5ad: one outline per obs row, so only when that .h5ad
    verifies as this dataset's source; the link is then the obs row itself.

A table VERIFIES when it has as many rows as the dataset has cells and its
obsm[<the dataset's spatial key>], placed the way conversion placed it (pixel size,
layout shift), lands on every cell of cells.bin to float32 precision. Anything less
and the row of a cell there need not be the row of the same cell here; a wrong link
is worse than none, so the column links are then not offered at all.

Frame. meta.polygons holds ONE frame for every kind (polygonpack: world = stored *
world_scale + world_offset, stored integer). An existing frame is kept: the new rings
are rounded into it, and when they reach below its origin the origin moves down by
whole stored units, so every existing integer shifts exactly and no existing vertex
moves in the world. With no polygons yet, the new source plans its own frame, as
conversion would have: labelmasks.plan_frame for a mask, the ShapeSource's own frame
for shapes, and for uns/polygons the file's pixels as they are, on the canvas of the
.h5ad's images.

Re-pack. Every existing kind is rebuilt from its own lod0 tiles (eps 0, so lod0 is a
faithful, complete copy of what was packed; polygonpack.tile_rings reads it back as
exact integers), with its label, mask_obs and source kept, and the whole block goes
into a NEW folder polygons/b<token>/<kind>/: meta.json is switched to it in one atomic
write, and only after that are the old folders removed. Any failure before the switch
removes the new folder and leaves meta.json, the manifest and every old tile as they
were. A re-pack reproduces every cell and nucleus tile byte for byte (lod0 to lod2),
because the packer is deterministic and the source rings are integral.
"""

from __future__ import annotations

import base64
import contextlib
import datetime
import json
import math
import os
import re
import shutil
import sys
import time
import traceback
import uuid

import numpy as np

from backend import labelmasks, polygonpack, spatialstore
from backend.imagefiles import ImageFileError
# The refusals before any work (atlas, not 2D, sections side by side) are worded once,
# for every layer, in backend/posthoc.py; the viewer's sheet shows the server's sentence.
from backend.posthoc import refusal

_KIND_RE = re.compile(r"[^a-z0-9_-]+")      # convert's rule for a kind, which is a folder name
_BUILD_RE = re.compile(r"^b[0-9a-f]{10}$")  # polygons/b<token>: one post-hoc build
_MAX_KIND = 64
# Largest stored coordinate a frame may reach: polygonpack's fast triangulation keys
# on 21 bits per axis (_KEY_BITS), and a grid that wide is 1,024 tiles across already.
_MAX_STORED = 1 << 21
_SAMPLE = 4000            # cells an Inspect judges a shapes or uns link on
_ORPHAN_AGE_S = 3600      # a build folder nothing names, this old, is a crashed attach
_TILE_PX = 2048           # polygonpack's default, in stored units
_IDENTITY = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]


class BoundaryAttachError(Exception):
    """A problem the user can act on, said in one plain sentence."""


def _normal_kind(kind):
    return _KIND_RE.sub("_", str(kind or "").lower()).strip("_")


def _kinds_taken(meta):
    return [str(k.get("name")) for k in ((meta.get("polygons") or {}).get("kinds") or []) if k.get("name")]


def _check_kind(kind, meta):
    k = _normal_kind(kind)
    if not k:
        raise BoundaryAttachError("Give these boundaries a kind, such as cell or nucleus, in letters, "
                                  "digits, - or _.")
    if len(k) > _MAX_KIND:
        raise BoundaryAttachError(f"A kind is at most {_MAX_KIND} characters long.")
    if k in _kinds_taken(meta):
        raise BoundaryAttachError(f"This dataset already has {k} boundaries. Give these another kind.")
    return k


def _scale_offset(scale, offset):
    """(s, ox, oy) the user set, or None for "propose one". Same sentences as labelmasks."""
    if scale in (None, "") and offset in (None, ""):
        return None
    try:
        if isinstance(scale, bool):
            raise TypeError
        s = 1.0 if scale in (None, "") else float(scale)
        o = offset if offset not in (None, "") else (0.0, 0.0)
        ox, oy = float(o[0]), float(o[1])
    except (TypeError, ValueError, IndexError, KeyError):
        raise BoundaryAttachError("Scale and Offset must be numbers.")
    if not (s > 0 and math.isfinite(s) and math.isfinite(ox) and math.isfinite(oy)):
        raise BoundaryAttachError("Scale must be a positive number of the cells' units per mask pixel, "
                                  "and Offset a number.")
    return s, ox, oy


# ---------------------------------------------------------------------------
# The dataset: its cells, its frame
# ---------------------------------------------------------------------------

def _read_meta(dataset_dir):
    path = os.path.join(dataset_dir, "meta.json")
    try:
        with open(path) as f:
            return json.load(f)
    except FileNotFoundError:
        raise BoundaryAttachError(f"{os.path.basename(dataset_dir)} is not a converted dataset: it has "
                                  f"no meta.json.")
    except ValueError as e:
        raise BoundaryAttachError(f"The dataset's meta.json could not be read ({e}).")


def _cells_world(dataset_dir, meta):
    """(n, 2) float32: every cell's world x, y, in row order, as cells.bin holds them."""
    n = int(meta.get("n_cells") or 0)
    rec = int(meta.get("record_size") or 0)
    lay = {c.get("role"): c for c in (meta.get("record_layout") or [])}
    if "x" not in lay or "y" not in lay or rec <= 0:
        raise BoundaryAttachError("The dataset's meta.json does not say where its cells' x and y are.")
    path = os.path.join(dataset_dir, "cells.bin")
    try:
        size = os.path.getsize(path)
    except OSError:
        raise BoundaryAttachError("The dataset has no cells.bin.")
    if size != n * rec:
        raise BoundaryAttachError(f"The dataset's cells.bin holds {size:,} bytes, and its meta.json "
                                  f"says {n:,} cells of {rec} bytes.")
    if n == 0:
        raise BoundaryAttachError("The dataset has no cells to give outlines to.")
    dt = np.dtype({"names": ["x", "y"], "formats": ["<f4", "<f4"],
                   "offsets": [int(lay["x"]["offset"]), int(lay["y"]["offset"])], "itemsize": rec})
    mm = np.memmap(path, dtype=dt, mode="r", shape=(n,))
    try:
        return np.column_stack((np.asarray(mm["x"]), np.asarray(mm["y"]))).astype(np.float32)
    finally:
        del mm


def _pixel_size(meta):
    v = (meta.get("spatial") or {}).get("pixel_size_um")
    try:
        ps = float(v) if v not in (None, "") and not isinstance(v, bool) else None
    except (TypeError, ValueError):
        return None
    return ps if ps is not None and math.isfinite(ps) and ps > 0 else None


def _layout_shift(meta):
    """The world shift conversion gave the cells: (0, 0) unless the dataset has several
    section levels with one section on the grid. meta.sections are world units."""
    from backend.convert import _layout_shift as shift
    sections = meta.get("sections") or []
    dx, dy = shift(sections, "2d", len(meta.get("section_levels") or []),
                   section_id=sections[0].get("section_id") if sections else None)
    return float(dx), float(dy)


def _source_placement(meta):
    """(s, ox, oy): world = source coordinates * s + (ox, oy), the way conversion placed
    the cells and an .h5ad's uns/polygons."""
    dx, dy = _layout_shift(meta)
    return (_pixel_size(meta) or 1.0), dx, dy


# ---------------------------------------------------------------------------
# Is a table this dataset's source?
# ---------------------------------------------------------------------------

def _table_cells(path, key):
    """(n_obs, obsm[key][:, :2] as float32 or None), read with h5py: obs and one key only."""
    import h5py
    with h5py.File(path, "r") as f:
        obs = f["obs"]
        idx = obs.attrs.get("_index", "_index")
        idx = idx.decode() if isinstance(idx, bytes) else str(idx)
        node = obs[idx]
        n = int(node.shape[0] if isinstance(node, h5py.Dataset) else node["codes"].shape[0])
        if not key or "obsm" not in f or key not in f["obsm"]:
            return n, None
        node = f["obsm"][key]
        if isinstance(node, h5py.Dataset):
            arr = node[...]
        else:                                   # an obsm DataFrame
            arr = _read_elem(node)
        # As convert reads it: float32 first, then the first two columns.
        arr = np.asarray(arr, dtype=np.float32)
        if arr.ndim != 2 or arr.shape[1] < 2 or arr.shape[0] != n:
            return n, None
        return n, arr[:, :2]


def _read_elem(node):
    try:
        from anndata.io import read_elem
    except ImportError:                                   # pragma: no cover
        from anndata.experimental import read_elem
    return read_elem(node)


def _read_obs(h5ad_path):
    import h5py
    with h5py.File(h5ad_path, "r") as f:
        return _read_elem(f["obs"])


def _n_misplaced(want, xy):
    """Rows whose expected world position is not the cell's, to float32 precision.

    The tolerance is a few float32 steps at the largest coordinate (conversion does
    its arithmetic in float32) or a millionth of the extent, whichever is larger:
    0.018 at an extent of 18,000 px. A non-finite position must be non-finite in both.
    """
    have = xy.astype(np.float64)
    a = np.isfinite(want).all(axis=1)
    b = np.isfinite(have).all(axis=1)
    bad = a != b
    both = a & b
    if both.any():
        h = have[both]
        extent = float((h.max(axis=0) - h.min(axis=0)).max())
        top = float(np.abs(h).max())
        tol = max(1e-6 * extent, 8.0 * float(np.spacing(np.float32(top))), 1e-9)
        bad[both] = (np.abs(want[both] - h) > tol).any(axis=1)
    return int(bad.sum())


def _verify(h5ad_path, meta, xy):
    """(True, None) when this .h5ad's cells are the dataset's cells, row for row; else
    (False, why). `why` reads after "...: " and on its own once capitalised."""
    p = str(h5ad_path or "")
    if not p:
        return False, "the dataset does not record the file its cells came from"
    if not os.path.isfile(p):
        return False, f"it is no longer at {p}"
    key = (meta.get("spatial") or {}).get("obsm_key")
    try:
        n_obs, src = _table_cells(p, key)
    except Exception as e:
        return False, f"it could not be read ({type(e).__name__}: {e})"
    n = int(xy.shape[0])
    if n_obs != n:
        return False, f"it has {n_obs:,} cells, and this dataset has {n:,}"
    if src is None:
        return False, f"it has no obsm['{key}'], which placed this dataset's cells"
    s, dx, dy = _source_placement(meta)
    want = src.astype(np.float64) * s + np.array([dx, dy], np.float64)
    bad = _n_misplaced(want, xy)
    if bad:
        return False, f"its cells are not where this dataset's cells are ({bad:,} of {n:,} differ)"
    return True, None


def _sentence(why):
    return (why[:1].upper() + why[1:] + ".") if why else None


def _recorded(meta):
    prov = meta.get("provenance") or {}
    sd = prov.get("source_spatialdata")
    if isinstance(sd, dict) and sd.get("path"):
        return "spatialdata", sd
    if prov.get("source_h5ad"):
        return "h5ad", str(prov["source_h5ad"])
    return None


def _same_path(a, b):
    try:
        return bool(a) and bool(b) and os.path.realpath(str(a).rstrip("/")) == os.path.realpath(str(b).rstrip("/"))
    except Exception:
        return False


def _store_table(store, meta, xy, cache_dir=None):
    """The table of a SpatialData store, judged: {verified, reason, path, h5ad, d}.

    The dataset's own store is read in the table and coordinate system it was
    converted from; another store in its defaults (a copy of the same store verifies
    the same way). `d` is the store's description, also when it has no usable table.
    `cache_dir` is where its temporary .h5ad goes: spatialstore's shared cache when
    None (Inspect, in the server's own process, where materialize's lock holds), a
    folder of the attach's own otherwise (see attach).
    """
    rec = _recorded(meta)
    table = cs = None
    if rec and rec[0] == "spatialdata" and _same_path(rec[1].get("path"), store):
        table, cs = rec[1].get("table"), rec[1].get("coordinate_system")
    d, why = None, None
    try:
        d = spatialstore.describe(store, table, cs)
    except spatialstore.StoreError as e:
        why = str(e)
    if d is None:
        try:
            d = spatialstore.describe(store, require_table=False)
        except spatialstore.StoreError as e:
            raise BoundaryAttachError(str(e))
    out = {"verified": False, "reason": None, "path": d["path"], "h5ad": None, "d": d}
    if why or not d.get("table"):
        out["reason"] = f"its table cannot be used ({why or 'the store has no table'})"
        return out
    try:
        h5 = spatialstore.materialize(d["path"], d["table"], d["coordinate_system"],
                                      cache_dir=cache_dir, d=d)
    except spatialstore.StoreError as e:
        out["reason"] = f"its table cannot be used ({e})"
        return out
    ok, why = _verify(h5, meta, xy)
    out.update(verified=ok, reason=why, h5ad=h5 if ok else None)
    if why:
        out["reason"] = f"{why} (table {d['table']!r} of {os.path.basename(d['path'])})"
    return out


def _recorded_table(meta, xy, cache_dir=None):
    """The dataset's own source table, judged, for linking a mask by a column."""
    rec = _recorded(meta)
    if rec is None:
        return {"verified": False, "reason": "the dataset does not record the file its cells came from",
                "path": None, "h5ad": None}
    if rec[0] == "spatialdata":
        try:
            return _store_table(rec[1]["path"], meta, xy, cache_dir=cache_dir)
        except BoundaryAttachError as e:
            return {"verified": False, "reason": f"its source store cannot be read ({e})",
                    "path": rec[1]["path"], "h5ad": None}
    ok, why = _verify(rec[1], meta, xy)
    return {"verified": ok, "reason": why, "path": rec[1], "h5ad": rec[1] if ok else None}


def _table_reply(tbl):
    return {"verified": bool(tbl.get("verified")), "reason": _sentence(tbl.get("reason")),
            "path": tbl.get("path")}


# ---------------------------------------------------------------------------
# What a path is
# ---------------------------------------------------------------------------

def _is_hdf5(path):
    try:
        with open(path, "rb") as f:
            return f.read(8) == b"\x89HDF\r\n\x1a\n"
    except OSError:
        return False


def _resolve(path, label_image=None, shapes=None, h5ad_kind=None):
    """(path, type, label_image, shapes): type is "h5ad", "store" or "mask". An
    element of a store (<store>/shapes/<name>, <store>/labels/<name>) names its store,
    so it is placed by the store's own transform and linked through its table."""
    if not isinstance(path, str) or not path.strip():
        raise BoundaryAttachError("Give the path of a label mask, a SpatialData store or an .h5ad.")
    p = os.path.abspath(os.path.expanduser(path.strip()))
    if not os.path.exists(p):
        raise BoundaryAttachError(f"{p}: no such file or folder.")
    group, store = os.path.basename(os.path.dirname(p)), os.path.dirname(os.path.dirname(p))
    if (os.path.isdir(p) and group in ("shapes", "labels") and not shapes and not label_image
            and spatialstore.is_store(store)):
        if group == "shapes":
            shapes = os.path.basename(p)
        else:
            label_image = os.path.basename(p)
        p = store
    if os.path.isfile(p) and (p.lower().endswith(".h5ad") or _is_hdf5(p)):
        kind = "h5ad"
    elif os.path.isdir(p) and spatialstore.is_store(p):
        kind = "store"
    else:
        kind = "mask"
    name = os.path.basename(p)
    if h5ad_kind and kind != "h5ad":
        raise BoundaryAttachError(f"{name}: uns/polygons are read from an .h5ad, and this is not one.")
    if shapes and kind != "store":
        raise BoundaryAttachError(f"{name}: shapes are read from a SpatialData store, and this is not one.")
    return p, kind, label_image, shapes


# ---------------------------------------------------------------------------
# Transforms
# ---------------------------------------------------------------------------

def _transform(so):
    """The 2x3 source -> world affine of (s, ox, oy), None for identity."""
    if so is None:
        return None
    s, ox, oy = so
    return None if (s == 1.0 and ox == 0.0 and oy == 0.0) else [[s, 0.0, ox], [0.0, s, oy]]


def _compose(T, s, ox, oy):
    """world = s * T(xy) + (ox, oy), as a 2x3."""
    (a, b, c), (d, e, f) = T if T is not None else _IDENTITY
    return [[s * a, s * b, s * c + ox], [s * d, s * e, s * f + oy]]


def _plain(T):
    """(s, ox, oy) of a uniform scale and shift, else None."""
    (a, b, c), (d, e, f) = T if T is not None else _IDENTITY
    if abs(b) > 1e-12 or abs(d) > 1e-12 or a <= 0 or abs(a - e) > 1e-12 * max(1.0, abs(a)):
        return None
    return float(a), float(c), float(f)


def _flat(T):
    (a, b, c), (d, e, f) = T if T is not None else _IDENTITY
    return [a, b, c, d, e, f]


def _to_frame(T, q, origin):
    """Source -> stored affine of the frame (q, origin), None when it is the identity
    (the source's own pixels are the stored integers: nothing is rounded)."""
    (a, b, c), (d, e, f) = T if T is not None else _IDENTITY
    ox, oy = origin
    A = ((a / q, b / q, (c - ox) / q), (d / q, e / q, (f - oy) / q))
    ident = ((1.0, 0.0, 0.0), (0.0, 1.0, 0.0))
    same = all(abs(A[i][j] - ident[i][j]) < 1e-9 for i in range(2) for j in range(3))
    return None if same else A


# ---------------------------------------------------------------------------
# Outlines as shapely geometry: shapes linked by position, and Inspect's judging
# ---------------------------------------------------------------------------

def _ring_polys(world, lens):
    """(polys object (n,), cent (n, 2), reach (n,), some): one shapely polygon per
    ring of at least 3 vertices (None otherwise), its centroid and half its box."""
    import shapely
    n = int(lens.size)
    polys = np.full(n, None, dtype=object)
    cent = np.full((n, 2), np.nan)
    reach = np.zeros(n)
    some = np.flatnonzero(lens >= 3)
    if some.size:
        starts = np.zeros(n, np.int64)
        np.cumsum(lens[:-1], out=starts[1:])
        pts = np.asarray(world, np.float64)[np.repeat(starts[some], lens[some]) + spatialstore._ramp(lens[some])]
        made = shapely.polygons(shapely.linearrings(pts, indices=np.repeat(np.arange(some.size), lens[some])))
        polys[some] = made
        c = shapely.centroid(made)
        cent[some, 0], cent[some, 1] = shapely.get_x(c), shapely.get_y(c)
        b = shapely.bounds(made)
        reach[some] = np.maximum(b[:, 2] - b[:, 0], b[:, 3] - b[:, 1]) / 2.0
    return polys, cent, reach, some


def _position_rows(geo, xy, unit):
    """The obs row of each outline, by cell position (-1: none).

    labelmasks._link_rows' position rule, for outlines instead of labels: each
    outline takes the cell inside it, the cell nearest its centroid when several are;
    a cell inside two overlapping outlines stays with the one whose centroid is
    nearer. Then a cell inside none (or one that lost a tie) may take the nearest
    outline nobody claimed, if that outline's centroid is within its own reach (half
    its box, plus one stored unit). Vectorised but for the leftovers, which are few.
    """
    import shapely
    from scipy.spatial import cKDTree
    polys, cent, reach, some = geo
    rows = np.full(polys.size, -1, np.int64)
    ok = np.flatnonzero(np.isfinite(xy).all(axis=1))
    if not some.size or not ok.size:
        return rows
    tree = shapely.STRtree(polys[some])
    pi, gi = tree.query(shapely.points(xy[ok].astype(np.float64)), predicate="intersects")
    cell, shape = ok[pi], some[gi]
    if cell.size:
        d = np.hypot(xy[cell, 0] - cent[shape, 0], xy[cell, 1] - cent[shape, 1])
        o = np.lexsort((d, shape))
        cell, shape, d = cell[o], shape[o], d[o]
        first = np.r_[True, shape[1:] != shape[:-1]]
        cell, shape, d = cell[first], shape[first], d[first]
        o = np.lexsort((d, cell))
        cell, shape = cell[o], shape[o]
        first = np.r_[True, cell[1:] != cell[:-1]]
        rows[shape[first]] = cell[first]
    free_shape = some[(rows[some] < 0) & np.isfinite(cent[some]).all(axis=1)]
    taken = np.zeros(xy.shape[0], bool)
    taken[rows[rows >= 0]] = True
    free_cell = ok[~taken[ok]]
    if free_shape.size and free_cell.size:
        dist, j = cKDTree(cent[free_shape]).query(xy[free_cell].astype(np.float64), k=1)
        near = np.flatnonzero(dist <= reach[free_shape[j]] + unit)
        for c in near[np.argsort(dist[near], kind="stable")]:
            k = free_shape[j[c]]
            if rows[k] < 0:
                rows[k] = free_cell[c]
    return rows


def _sample(xy):
    ok = np.flatnonzero(np.isfinite(xy).all(axis=1))
    if ok.size <= _SAMPLE:
        return ok
    return np.sort(np.random.default_rng(0).choice(ok, _SAMPLE, replace=False))


def _on_share(geo, xy, sample):
    """(share of the sampled cells inside some outline, how many were sampled)."""
    import shapely
    polys, _cent, _reach, some = geo
    if not some.size or not sample.size:
        return None, int(sample.size)
    tree = shapely.STRtree(polys[some])
    pi, _gi = tree.query(shapely.points(xy[sample].astype(np.float64)), predicate="intersects")
    return float(np.unique(pi).size / sample.size), int(sample.size)


def _agree(rows_of_shape, geo, xy, sample):
    """Of the sampled cells some outline is linked to, the share inside their own."""
    import shapely
    polys = geo[0]
    owner = np.full(xy.shape[0], -1, np.int64)
    k = np.flatnonzero(rows_of_shape >= 0)
    owner[rows_of_shape[k][::-1]] = k[::-1]           # a repeated row: the first outline
    s = sample[owner[sample] >= 0]
    has = np.array([polys[i] is not None for i in owner[s]], bool) if s.size else np.zeros(0, bool)
    s = s[has]
    if not s.size:
        return None, 0
    inside = shapely.intersects(polys[owner[s]], shapely.points(xy[s].astype(np.float64)))
    return float(np.mean(inside)), int(s.size)


def _rows_by_ids(obs, ids, column, region_key=None, name=None):
    """spatialstore._link_columns for one way of linking: the obs row of each shape
    (-1 for none), by `column` (restricted to the rows annotating this element) or by
    obs_names when `column` is None."""
    rows = np.arange(len(obs))
    if column is None:
        vals = np.asarray(obs.index, dtype=object)
    else:
        if region_key and region_key in obs and name is not None:
            m = np.asarray(obs[region_key].astype(str)) == name
            if m.any():
                rows = np.flatnonzero(m)
        vals = obs[column].values[rows]
    at = spatialstore._rows_of(ids, vals)
    hit = at >= 0
    shape_row = np.full(len(ids), -1, np.int64)
    shape_row[at[hit][::-1]] = rows[hit][::-1]
    return shape_row


# ---------------------------------------------------------------------------
# Inspect
# ---------------------------------------------------------------------------

_MASK_KEYS = ("flavor", "width", "height", "dtype", "pixel_size_um", "n_labels", "n_labels_exact",
              "n_cells", "sampled_fraction", "link", "link_options", "scale", "offset", "fitted",
              "alignment", "suggested_scale", "ratio", "warnings")


def _mask_data(tbl, xy):
    """labelmasks' link data with THE DATASET as the table: its rows, its world
    coordinates, and columns only from a table that verified."""
    data = {"n_rows": int(xy.shape[0]), "columns": {}, "index": None, "coords": xy.astype(np.float64)}
    if tbl.get("verified") and tbl.get("h5ad"):
        d = labelmasks.link_data(_read_obs(tbl["h5ad"]))
        data["columns"], data["index"] = d["columns"], d["index"]
    return data


def _mask_entry(m, path, user_link=None):
    out = {"type": "mask", "path": path, "label_image": m.get("label_image"), "name": m.get("name"),
           "kind_guess": m.get("kind_guess")}
    out.update({k: m.get(k) for k in _MASK_KEYS})
    out["warnings"] = list(out.get("warnings") or [])
    # labelmasks falls back to "ids alone" when no transform makes a column agree with
    # the cells' positions. At import the mask and the table come together, so that is
    # a fair guess; a mask added later may be another segmentation reusing the same
    # numbers, and then ids that put cells on other cells' labels are a wrong link,
    # which is worse than none. Position, when the cells do sit on labels, is not.
    link, al = out.get("link"), out.get("alignment") or {}
    if (not user_link and isinstance(link, str) and (link.startswith("column:") or link == "obs_names")
            and al.get("agree") is not None and al["agree"] < 0.5):
        pos = next((o for o in out.get("link_options") or [] if o.get("value") == "position"), None)
        on = (pos or {}).get("agree")
        out["link"] = "position" if on is not None and on >= 0.5 else None
        out["fitted"] = False
        name = "obs_names" if link == "obs_names" else link[7:]
        out["warnings"].append(f"The ids in {name} do not put the cells on their own labels, so they are "
                               f"not proposed" + (": linking by cell position instead." if out["link"]
                                                  else "."))
    return out


def _mask_entries(p, tbl, meta, xy, *, label_image, link, so, data=None):
    data = data if data is not None else _mask_data(tbl, xy)
    kw = {"link": link, "data": data, "units": (meta.get("spatial") or {}).get("units")}
    if so is not None:
        kw.update(scale=so[0], offset=[so[1], so[2]])
    try:
        res = labelmasks.inspect_path(p, label_image=label_image, **kw)
    except (labelmasks.LabelMaskError, ImageFileError) as e:
        raise BoundaryAttachError(str(e))
    return [_mask_entry(m, p, link) for m in res["masks"]]


def _store_label_entry(store, el, d, tbl, meta, xy, *, link, so, data):
    """A label image of a store, as a mask placed by the store's own transform into the
    coordinate system the table's cells are in, unless the user set Scale and Offset."""
    T_cs = el["transforms"].get(d["coordinate_system"])
    warnings = []
    use = so
    if so is None:
        s, dx, dy = _source_placement(meta)
        T = _compose(T_cs, s, dx, dy)
        plain = _plain(T)
        if plain is None:
            warnings.append("This label image is turned or sheared in the store; Scale and Offset "
                            "cannot say that, so it is placed by the scale and offset proposed here.")
        elif plain != (1.0, 0.0, 0.0):
            use = plain
    kw = {"link": link, "data": data, "units": (meta.get("spatial") or {}).get("units")}
    if use is not None:
        kw.update(scale=use[0], offset=[use[1], use[2]])
    try:
        m = labelmasks.inspect_mask(store, label_image=el["name"], **kw)
    except (labelmasks.LabelMaskError, ImageFileError) as e:
        raise BoundaryAttachError(str(e))
    out = _mask_entry(m, store, link)
    out["warnings"] = warnings + out["warnings"]
    return out


def _shapes_entry(store, el, d, tbl, meta, xy, *, link, so, obs=None):
    """One shapes element of a store, judged on a sample of the cells under the
    transform the user set, or the better of the store's own transform composed with
    the dataset's placement and that transform alone."""
    name = el["name"]
    T_cs = el["transforms"].get(d["coordinate_system"])
    if so is not None:
        cands = [_transform(so)]
    else:
        s, dx, dy = _source_placement(meta)
        base = _compose(T_cs, s, dx, dy)
        cands = [base] + ([T_cs] if T_cs is not None and not np.allclose(T_cs, base) else [])
    sample = _sample(xy)
    best = None
    for T in cands:
        try:
            src = spatialstore.ShapeSource(store, name, affine=_flat(T))
        except spatialstore.StoreError as e:
            raise BoundaryAttachError(str(e))
        geo = _ring_polys(src.world, src.lens)
        on, n_s = _on_share(geo, xy, sample)
        if best is None or (on or 0.0) > (best[2] or 0.0):
            best = (T, src, on, n_s, geo)
    T, src, on, n_s, geo = best

    options, judged = [], {}
    t = spatialstore.table_of(d) if d.get("table") else {}
    if tbl.get("verified"):
        obs = obs if obs is not None else _read_obs(tbl["h5ad"])
        ik = t.get("instance_key")
        ways = ([("column:" + ik, ik, ik)] if ik and ik in obs else []) + [("obs_names", None, "obs_names")]
        for value, column, label in ways:
            rows = _rows_by_ids(obs, src.ids, column, t.get("region_key"), name)
            share = float((rows >= 0).mean()) if rows.size else 0.0
            ag, _n = _agree(rows, geo, xy, sample)
            judged[value] = (share, ag)
            if share > 0:
                options.append({"value": value, "label": label, "share": share, "agree": ag})
    options.append({"value": "position", "label": "Cell position in the outlines", "agree": on})

    # labelmasks._propose's order: ids that put cells inside their own outline; then
    # ids alone, when nearly every outline finds its row (a nucleus need not hold its
    # cell's centroid); then position.
    pick = link
    if not pick:
        pick = next((v for v, (share, ag) in judged.items()
                     if share >= 0.5 and ag is not None and ag >= 0.5), None)
    if not pick:
        by_ids = [v for v, (share, _ag) in judged.items() if share >= 0.9]
        pick = max(by_ids, key=lambda v: judged[v][0]) if by_ids else None
    if not pick and (on or 0.0) >= 0.5:
        pick = "position"
    agree = judged.get(pick, (None, None))[1] if pick in judged else None
    n_on = int(round((on or 0.0) * n_s))
    alignment = {"n_cells": n_s, "n_on_label": n_on, "on_label": on, "agree": agree}

    warnings = []
    if not pick:
        warnings.append("These outlines do not link to the cells: the store's table is not this "
                        "dataset's cells, and the cells do not fall inside the outlines at this scale. "
                        "Set Scale and Offset and check again.")
    elif agree is not None and agree < 0.5:
        warnings.append("Most sampled cells do not fall inside their own outline. Check Scale, Offset "
                        "and the link.")
    elif pick == "position" and (on or 0.0) < 0.5:
        warnings.append("Most sampled cells fall inside no outline. Check Scale and Offset.")
    plain = _plain(T)
    if plain is None:
        # attach(scale=None, offset=None) places them by `affine` (the store's own
        # transform, with the dataset's pixel size and shift): the numbers below only
        # describe it, so a sheet sends them back only when the user changed them.
        warnings.append("These outlines are turned or sheared in the store, which Scale and Offset "
                        "cannot say. Leave them as they are to keep the store's own placement.")
        s0 = math.sqrt(abs(T[0][0] * T[1][1] - T[0][1] * T[1][0]))
        plain = (s0, T[0][2], T[1][2])
    return {"type": "shapes", "path": store, "shapes": name, "name": f"shapes/{name}",
            "kind_guess": spatialstore._guess_kind(name), "n_labels": int(len(src.ids)),
            "n_labels_exact": True, "n_cells": int(xy.shape[0]), "link": pick, "link_options": options,
            "scale": plain[0], "offset": [plain[1], plain[2]], "affine": _flat(T), "fitted": False,
            "alignment": alignment, "warnings": warnings}


def _store_entries(store, tbl, meta, xy, *, label_image, shapes, link, so):
    d = tbl["d"]
    cs = d["coordinate_system"]
    if label_image:
        els = [("labels", e) for e in d["labels"] if e["name"] == label_image]
        if not els:
            raise BoundaryAttachError(f"{os.path.basename(store)}: no label image called {label_image!r}.")
    elif shapes:
        els = [("shapes", e) for e in d["shapes"] if e["name"] == shapes]
        if not els:
            raise BoundaryAttachError(f"{os.path.basename(store)}: no shapes called {shapes!r}.")
    else:                       # the wizard's order: polygons, then label images, circles last
        els = ([("shapes", e) for e in d["shapes"] if not e.get("circles")]
               + [("labels", e) for e in d["labels"]]
               + [("shapes", e) for e in d["shapes"] if e.get("circles")])
    els = [(g, e) for g, e in els if cs in e["transforms"]]
    if not els:
        raise BoundaryAttachError(f"{os.path.basename(store)}: no label image or shapes can be placed in "
                                  f"its coordinate system {cs!r}.")
    obs = _read_obs(tbl["h5ad"]) if tbl.get("verified") else None
    data = None
    out, first_error = [], None
    for group, el in els:
        try:
            if group == "shapes":
                out.append(_shapes_entry(store, el, d, tbl, meta, xy, link=link, so=so, obs=obs))
            else:
                if data is None:
                    data = _mask_data(tbl, xy)
                out.append(_store_label_entry(store, el, d, tbl, meta, xy, link=link, so=so, data=data))
        except BoundaryAttachError as e:
            first_error = first_error or e
    if not out:
        raise first_error
    return out


def _h5ad_entries(p, meta, xy, ok, why, *, h5ad_kind, so):
    import h5py
    import shapely
    name = os.path.basename(p)
    s, ox, oy = so if so is not None else _source_placement(meta)
    n = int(xy.shape[0])
    with h5py.File(p, "r") as h5:
        kinds = list(h5["uns/polygons"].keys()) if "uns/polygons" in h5 else []
        if not kinds:
            raise BoundaryAttachError(f"{name}: this .h5ad has no uns/polygons, so it holds no outlines "
                                      f"to add.")
        if h5ad_kind is not None and h5ad_kind not in kinds:
            raise BoundaryAttachError(f"{name}: no uns/polygons/{h5ad_kind} (it has {', '.join(kinds)}).")
        out = []
        for k in ([h5ad_kind] if h5ad_kind is not None else kinds):
            try:
                coords, offsets = polygonpack._read_kind(h5, k)
            except Exception as e:
                if h5ad_kind is not None or len(kinds) == 1:
                    raise BoundaryAttachError(f"{name}: uns/polygons/{k} cannot be read ({e}).")
                continue
            lens = np.diff(offsets)
            warnings, align, agree = [], None, None
            if not ok:
                warnings.append(f"This .h5ad is not this dataset's source: {why}.")
            elif lens.size != n:
                warnings.append(f"uns/polygons/{k} has outlines for {lens.size:,} rows, and this "
                                f"dataset has {n:,} cells.")
            else:
                sample = _sample(xy)
                sample = sample[lens[sample] >= 3]
                if sample.size:
                    starts = offsets[:-1]
                    pts = coords[np.repeat(starts[sample], lens[sample])
                                 + spatialstore._ramp(lens[sample])].astype(np.float64) * s + (ox, oy)
                    polys = shapely.polygons(shapely.linearrings(
                        pts, indices=np.repeat(np.arange(sample.size), lens[sample])))
                    inside = shapely.intersects(polys, shapely.points(xy[sample].astype(np.float64)))
                    agree = float(np.mean(inside))
                    align = {"n_cells": int(sample.size), "n_on_label": int(inside.sum()),
                             "on_label": agree, "agree": agree}
                    if agree < 0.5:
                        warnings.append("Most sampled cells do not fall inside their own outline. "
                                        "Check Scale and Offset.")
            out.append({"type": "h5ad", "path": p, "h5ad_kind": k, "name": f"uns/polygons/{k}",
                        "kind_guess": _normal_kind(k) or "cell", "n_labels": int((lens > 0).sum()),
                        "n_labels_exact": True, "n_cells": n,
                        "link": "obs_row" if ok and lens.size == n else None,
                        "link_options": [{"value": "obs_row", "label": "Obs rows (the dataset's source)",
                                          "agree": agree}],
                        "scale": float(s), "offset": [float(ox), float(oy)], "fitted": False,
                        "alignment": align, "warnings": warnings})
        if not out:
            raise BoundaryAttachError(f"{name}: none of its uns/polygons can be read.")
    return out


def inspect(dataset_dir, path, *, label_image=None, shapes=None, h5ad_kind=None,
            link=None, scale=None, offset=None) -> dict:
    """Every usable source of outlines at `path`, judged against this dataset's cells.

    {"sources": [entry, ...], "kinds_taken": [...], "source_table": {verified, reason,
    path}}: a store or an OME-Zarr can give several label images and shapes, an .h5ad
    one entry per uns/polygons kind. `source_table` is the table the links by id come
    from: the .h5ad itself, the store's own table, or (for a mask file) the dataset's
    recorded source. `link`, `scale` and `offset` are values the user set, to be
    judged; absent, the best the data supports is proposed. Raises
    BoundaryAttachError.
    """
    dataset_dir = os.path.abspath(str(dataset_dir))
    meta = _read_meta(dataset_dir)
    why = refusal(meta)
    if why:
        raise BoundaryAttachError(why)
    so = _scale_offset(scale, offset)
    p, typ, label_image, shapes = _resolve(path, label_image, shapes, h5ad_kind)
    xy = _cells_world(dataset_dir, meta)
    out = {"sources": [], "kinds_taken": _kinds_taken(meta), "source_table": None}
    try:
        if typ == "h5ad":
            ok, why = _verify(p, meta, xy)
            out["source_table"] = {"verified": ok, "reason": _sentence(why), "path": p}
            out["sources"] = _h5ad_entries(p, meta, xy, ok, why, h5ad_kind=h5ad_kind, so=so)
        elif typ == "store":
            tbl = _store_table(p, meta, xy)
            out["source_table"] = _table_reply(tbl)
            out["sources"] = _store_entries(p, tbl, meta, xy, label_image=label_image, shapes=shapes,
                                            link=link, so=so)
        else:
            tbl = _recorded_table(meta, xy)
            out["source_table"] = _table_reply(tbl)
            out["sources"] = _mask_entries(p, tbl, meta, xy, label_image=label_image, link=link, so=so)
    except (labelmasks.LabelMaskError, ImageFileError, spatialstore.StoreError) as e:
        raise BoundaryAttachError(str(e))
    return out


# ---------------------------------------------------------------------------
# Attach: trace the new kind
# ---------------------------------------------------------------------------

def _sub(report, lo, hi):
    """A builder's progress(pct, msg) or progress(msg), onto lo..hi of ours."""
    def cb(*args):
        pct, msg = (None, args[0]) if len(args) == 1 else (args[0], args[1]) if args else (None, "")
        frac = 0.0
        if isinstance(pct, (int, float)) and not isinstance(pct, bool):
            frac = float(pct) / 100.0 if float(pct) > 1.0 else float(pct)
        report(int(lo + (hi - lo) * max(0.0, min(1.0, frac))), msg)
    return cb


def _one(entries, what, where):
    if len(entries) == 1:
        return entries[0]
    names = ", ".join(str(e.get("label_image") or e.get("shapes") or e.get("h5ad_kind") or e.get("name"))
                      for e in entries)
    raise BoundaryAttachError(f"{where} holds several {what} ({names}): choose one.")


def _trace_mask(p, label_image, link, so, tbl, meta, xy, frame0, report):
    try:
        _src, info = labelmasks.open_mask(p, label_image=label_image)
    except (labelmasks.LabelMaskError, ImageFileError) as e:
        raise BoundaryAttachError(str(e))
    T = _transform(so)
    W, H = int(info["width"]), int(info["height"])
    if frame0 is not None:
        A, frame = _to_frame(T, frame0[0], frame0[1]), None
    else:
        q, corner, As = labelmasks.plan_frame([(T, W, H)])
        A, frame = As[0], (q, corner, None)
    by, column = labelmasks._normal_link(link)
    if by in ("column", "obs_names") and not tbl.get("verified"):
        what = "obs_names" if by == "obs_names" else f"the column {column}"
        raise BoundaryAttachError(f"Linking by {what} needs the table this dataset was converted from, "
                                  f"and that table cannot be used: {tbl.get('reason')}.")
    # Position and row order need no obs columns: do not read a big table for them.
    data = _mask_data(tbl if by in (None, "column", "obs_names") else {}, xy)
    where = f"{os.path.basename(p)}" + (f"/labels/{label_image}" if label_image else "")
    report(5, f"Tracing polygon mask {where} into outlines")
    co, off, rep = labelmasks.trace_mask(p, data=data, label_image=label_image, link=link,
                                         transform=T, A=A, progress=_sub(report, 5, 50))
    return co, off, rep, frame, None, where


def _trace_shapes(store, name, link, so, tbl, meta, xy, frame0, report, T=None):
    """`T` is the store's own placement Inspect proposed, when Scale and Offset were
    left empty (it may turn the outlines, which (s, ox, oy) cannot)."""
    d = tbl["d"]
    el = next((e for e in d["shapes"] if e["name"] == name), None)
    if el is None:
        raise BoundaryAttachError(f"{os.path.basename(store)}: no shapes called {name!r}.")
    T = _transform(so) if so is not None else T
    try:
        src = spatialstore.ShapeSource(store, name, affine=_flat(T))
    except spatialstore.StoreError as e:
        raise BoundaryAttachError(str(e))
    if frame0 is not None:
        q0, (ox0, oy0) = frame0[0], frame0[1]
        A = _to_frame([[src.q, 0.0, src.x0], [0.0, src.q, src.y0]], q0, (ox0, oy0))
        frame = None
    else:
        A, frame = None, (src.q, (src.x0, src.y0), None)
    where = f"{os.path.basename(store)}/shapes/{name}"
    report(5, f"Reading {where} into outlines")
    by, column = labelmasks._normal_link(link)
    t = spatialstore.table_of(d) if d.get("table") else {}
    if by in ("column", "obs_names"):
        if not tbl.get("verified"):
            what = "obs_names" if by == "obs_names" else f"the column {column}"
            raise BoundaryAttachError(f"Linking by {what} needs the store's table to be this dataset's "
                                      f"cells, and it cannot be used: {tbl.get('reason')}.")
        obs = _read_obs(tbl["h5ad"])
        if by == "column" and column not in obs:
            raise BoundaryAttachError(f"The store's table has no column {column!r}.")
        co, off, rep = src.trace(obs, link=link, A=A, instance_key=t.get("instance_key"),
                                 region_key=t.get("region_key"))
    elif by == "position":
        report(25, f"  {where}: linking {len(src.ids):,} outlines to the cells inside them")
        rows = _position_rows(_ring_polys(src.world, src.lens), xy, src.q)
        co, off, rep = src.trace(int(xy.shape[0]), link="position", A=A, shape_rows=rows)
    else:
        raise BoundaryAttachError("Shapes link to cells by the store's table or by cell position; "
                                  "row order is for label masks.")
    return co, off, rep, frame, None, where


def _trace_h5ad(p, h5ad_kind, so, meta, xy, frame0, report):
    import h5py
    ok, why = _verify(p, meta, xy)
    if not ok:
        raise BoundaryAttachError(f"This .h5ad is not this dataset's source: {why}.")
    name = os.path.basename(p)
    with h5py.File(p, "r") as h5:
        kinds = list(h5["uns/polygons"].keys()) if "uns/polygons" in h5 else []
        if not kinds:
            raise BoundaryAttachError(f"{name}: this .h5ad has no uns/polygons, so it holds no outlines "
                                      f"to add.")
        if h5ad_kind is None:
            if len(kinds) > 1:
                raise BoundaryAttachError(f"{name} holds several uns/polygons kinds ({', '.join(kinds)}): "
                                          f"choose one.")
            h5ad_kind = kinds[0]
        if h5ad_kind not in kinds:
            raise BoundaryAttachError(f"{name}: no uns/polygons/{h5ad_kind} (it has {', '.join(kinds)}).")
        try:
            coords, offsets = polygonpack._read_kind(h5, h5ad_kind)
        except Exception as e:
            raise BoundaryAttachError(f"{name}: uns/polygons/{h5ad_kind} cannot be read ({e}).")
        mask_obs = polygonpack._mask_obs_for(h5, h5ad_kind)
        canvas = polygonpack._canvas_from_images(h5)
    n = int(xy.shape[0])
    if offsets.size - 1 != n:
        raise BoundaryAttachError(f"uns/polygons/{h5ad_kind} has outlines for {offsets.size - 1:,} rows, "
                                  f"and this dataset has {n:,} cells.")
    where = f"{name}/uns/polygons/{h5ad_kind}"
    report(5, f"Reading {where} into outlines")
    s, ox, oy = so if so is not None else _source_placement(meta)
    if frame0 is not None:
        q0, (ox0, oy0) = frame0[0], frame0[1]
        S, tx, ty = s / q0, (ox - ox0) / q0, (oy - oy0) / q0
        if abs(S - 1.0) < 1e-12 and abs(tx - round(tx)) < 1e-9 and abs(ty - round(ty)) < 1e-9:
            # The frame the source would choose itself, up to whole units: no rounding.
            stored = coords + np.array([round(tx), round(ty)], np.float32)
        else:
            stored = np.rint(coords.astype(np.float64) * S + (tx, ty)).astype(np.float32)
        frame = None
    else:
        # The conversion's rule: the file's pixels as they are, on its images' canvas.
        stored, frame = coords, (float(s), (float(ox), float(oy)), canvas)
    lens = np.diff(offsets)
    done = int((lens > 0).sum())
    rep = {"file": name, "format": "h5ad", "element": f"uns/polygons/{h5ad_kind}",
           "link": {"by": "obs_row"}, "transform": _transform((s, ox, oy)),
           "n_labels": done, "n_labels_no_cell": 0, "n_cells_with_outline": done,
           "n_cells_no_label": n - done, "n_rows_same_label": 0}
    return stored, offsets, rep, frame, mask_obs, where


# ---------------------------------------------------------------------------
# Attach: the existing kinds, re-read from their own tiles
# ---------------------------------------------------------------------------

def _existing_kinds(dataset_dir, pg):
    """{kind: build_polygon_tiles extra_kinds entry} of every kind meta.polygons has,
    re-read from its lod0 tiles: obs-row order, closing repeats off, stored integers."""
    out = {}
    if not pg:
        return out
    cols, rows_n = int(pg.get("grid_cols") or 0), int(pg.get("grid_rows") or 0)
    ext = pg.get("ext") or "pgb.gz"
    for km in pg.get("kinds") or []:
        name = str(km.get("name"))
        n_rows = int(km.get("n_polys") or 0)
        lv = next((L for L in (km.get("levels") or []) if int(L.get("lod", -1)) == 0), None)
        if lv is None:
            raise BoundaryAttachError(f"The dataset's {name} boundaries have no finest level to keep them "
                                      f"from.")
        bits = np.unpackbits(np.frombuffer(base64.b64decode(lv.get("tile_mask_b64") or ""), np.uint8),
                             bitorder="little")[:cols * rows_n]
        base = os.path.join(dataset_dir, *str(km.get("path") or f"polygons/{name}").split("/"))
        ids_l, cnt_l, xy_l = [], [], []
        for i in np.flatnonzero(bits):
            ty, tx = divmod(int(i), cols)
            f = next((c for c in (os.path.join(base, d, f"{tx}_{ty}.{ext}") for d in ("lod0", "0"))
                      if os.path.isfile(c)), None)
            if f is None:
                raise BoundaryAttachError(f"A tile of the dataset's {name} boundaries is missing "
                                          f"({tx}_{ty}), so they cannot be kept.")
            with open(f, "rb") as fh:
                try:
                    ids, counts, xy = polygonpack.tile_rings(fh.read())
                except (ValueError, OSError) as e:
                    raise BoundaryAttachError(f"A tile of the dataset's {name} boundaries cannot be read "
                                              f"({tx}_{ty}: {e}).")
            ids_l.append(ids)
            cnt_l.append(counts)
            xy_l.append(xy)
        ids = np.concatenate(ids_l) if ids_l else np.zeros(0, np.int64)
        counts = np.concatenate(cnt_l) if cnt_l else np.zeros(0, np.int64)
        xy = np.concatenate(xy_l) if xy_l else np.zeros((0, 2), np.int64)
        if ids.size and (int(ids.min()) < 0 or int(ids.max()) >= n_rows or np.unique(ids).size != ids.size):
            raise BoundaryAttachError(f"The dataset's {name} boundaries name a cell twice or a cell it does "
                                      f"not have, so they cannot be kept.")
        if "n_empty" in km and ids.size != n_rows - int(km["n_empty"]):
            raise BoundaryAttachError(f"The dataset's {name} boundaries are incomplete: {ids.size:,} "
                                      f"outlines on disk for {n_rows - int(km['n_empty']):,} cells.")
        # Every stored ring is pre-closed (polygonpack): its last vertex is its first.
        keep = np.ones(xy.shape[0], bool)
        keep[np.cumsum(counts)[counts > 0] - 1] = False
        xy_open, lens = xy[keep], np.maximum(counts - 1, 0)
        lens_row = np.zeros(n_rows, np.int64)
        lens_row[ids] = lens
        offsets = np.zeros(n_rows + 1, np.int64)
        np.cumsum(lens_row, out=offsets[1:])
        start = np.cumsum(lens) - lens
        order = np.argsort(ids, kind="stable")
        order = order[lens[order] > 0]                      # _ramp needs lengths above 0
        coords = xy_open[np.repeat(start[order], lens[order]) + spatialstore._ramp(lens[order])]
        out[name] = {"coords": coords.astype(np.float32), "offsets": offsets,
                     "label": km.get("label"), "mask_obs": km.get("mask_obs"),
                     **({"source": km["source"]} if "source" in km else {})}
    return out


# ---------------------------------------------------------------------------
# Attach: the commit
# ---------------------------------------------------------------------------

def _canon(o):
    return json.dumps(o, sort_keys=True, default=str)


def _write_atomic(path, data):
    """Write bytes or a JSON object to `path` through a temporary file and os.replace,
    so a reader sees the old file or the new one, never half of one."""
    from backend.convert import _json_default            # numpy scalars, as meta.json takes them
    tmp = f"{path}.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    try:
        with open(tmp, "wb" if isinstance(data, (bytes, bytearray)) else "w") as f:
            if isinstance(data, (bytes, bytearray)):
                f.write(data)
            else:
                json.dump(data, f, indent=1, default=_json_default)
            f.flush()
            os.fsync(f.fileno())
        os.replace(tmp, path)
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def _commit(dataset_dir, new_pg, start_pg, commit_lock, report):
    """Switch meta.json (and the manifest entry) to the new block, or refuse."""
    from backend.convert import _json_finite
    from backend.transcripts import _with_key_after
    meta_path = os.path.join(dataset_dir, "meta.json")
    man_path = os.path.join(os.path.dirname(dataset_dir), "manifest.json")
    with (commit_lock if commit_lock is not None else contextlib.nullcontext()):
        with open(meta_path, "rb") as f:
            meta_bytes = f.read()
        meta = json.loads(meta_bytes)
        if _canon(meta.get("polygons") or None) != _canon(start_pg or None):
            raise BoundaryAttachError("The dataset's boundaries changed while these were being added. "
                                      "Try again.")
        new_meta = _json_finite(_with_key_after(meta, "polygons", new_pg,
                                                ("images", "boundaries", "embeddings")))
        new_man = None
        try:
            with open(man_path, "rb") as f:
                man = json.loads(f.read())
        except FileNotFoundError:
            man = None
            report(96, f"  WARN: no manifest at {man_path}; manifest not patched")
        if man is not None:
            # By folder name only: a folder copied by hand still carries the original's
            # meta.name, and must not patch the original's entry.
            name = os.path.basename(dataset_dir)
            entries = man.get("datasets", [])
            hit = next((i for i, e in enumerate(entries) if e.get("name") == name), None)
            if hit is None:
                report(96, f"  WARN: {name!r} is not in {man_path}; manifest not patched")
            elif entries[hit].get("has_polygons") is not True:
                entries[hit] = _with_key_after(entries[hit], "has_polygons", True,
                                               ("has_images", "has_boundaries"))
                new_man = man
        _write_atomic(meta_path, new_meta)
        if new_man is None:
            return
        try:
            _write_atomic(man_path, new_man)
        except BaseException as err:
            try:
                _write_atomic(meta_path, meta_bytes)      # meta.json back as it was
            except Exception:
                # Neither went through (a full disk): meta.json names the new block, so
                # these boundaries ARE the dataset's now and their folders stay. Say so,
                # rather than fail an attach the dataset already shows.
                report(97, f"  WARN: the dataset list could not be updated ({type(err).__name__}: "
                           f"{err}), and meta.json could not be put back: it names the new boundaries")
                if not isinstance(err, Exception):
                    raise err                             # an interrupt still interrupts
                return
            raise


def _referenced(dataset_dir):
    """Real paths of the kind folders meta.json names at this moment, or None when it
    cannot be read, and then nothing may be removed."""
    try:
        with open(os.path.join(dataset_dir, "meta.json")) as f:
            pg = (json.load(f) or {}).get("polygons") or {}
        kinds = [k for k in (pg.get("kinds") or []) if isinstance(k, dict)]
    except (OSError, ValueError, AttributeError):
        return None
    return {os.path.realpath(os.path.join(dataset_dir, *str(k.get("path") or
                                                            f"polygons/{k.get('name')}").split("/")))
            for k in kinds}


def _removable(path, referenced):
    """May the folder `path` go? Only when meta.json, as just re-read, names nothing in
    it and nothing it is in."""
    if referenced is None:
        return False
    p = os.path.realpath(path)
    return not any(r == p or r.startswith(p + os.sep) or p.startswith(r + os.sep) for r in referenced)


def _remove_old(dataset_dir, old_pg, report):
    """After the switch: the folders the old meta.polygons used, and build folders of
    attaches that died before their switch. Only what meta.json, re-read here, does not
    name: whatever happened since the switch, a folder it names stays."""
    referenced = _referenced(dataset_dir)
    if referenced is None:
        report(99, "  WARN: meta.json could not be read back, so the old boundary folders were kept")
        return
    poly_root = os.path.realpath(os.path.join(dataset_dir, "polygons"))

    def inside(p):
        return p.startswith(poly_root + os.sep)

    gone = set()
    for km in (old_pg or {}).get("kinds") or []:
        p = os.path.realpath(os.path.join(dataset_dir, *str(km.get("path") or
                                                            f"polygons/{km.get('name')}").split("/")))
        if inside(p) and _removable(p, referenced):
            shutil.rmtree(p, ignore_errors=True)
            gone.add(os.path.dirname(p))
    for parent in gone:                                   # an emptied polygons/b<token>
        if parent != poly_root and inside(parent) and _removable(parent, referenced):
            with contextlib.suppress(OSError):
                os.rmdir(parent)
    now = time.time()
    with contextlib.suppress(OSError):
        for e in os.scandir(poly_root):
            if (_BUILD_RE.match(e.name) and e.is_dir() and _removable(e.path, referenced)
                    and now - e.stat().st_mtime > _ORPHAN_AGE_S):
                shutil.rmtree(e.path, ignore_errors=True)
                report(99, f"  removed {e.name}, left behind by an attach that did not finish")


def sweep_builds(dataset_dir):
    """Remove the polygons/b<token> build folders meta.json (re-read) does not name,
    whatever their age. Only for a caller that knows no boundaries attach is running
    on this dataset: the server, after its own job on it ended without a commit and
    before it lets go of the dataset's claim. (_remove_old waits _ORPHAN_AGE_S for
    the same folders, because it cannot know that.)"""
    referenced = _referenced(dataset_dir)
    if referenced is None:
        return
    with contextlib.suppress(OSError):
        for e in os.scandir(os.path.join(dataset_dir, "polygons")):
            if _BUILD_RE.match(e.name) and e.is_dir() and _removable(e.path, referenced):
                shutil.rmtree(e.path, ignore_errors=True)


def _combined_source(old, new):
    tokens = [t for t in str((old or {}).get("source") or "").split("+") if t] + [new]
    order = {"uns.polygons": 0, "label_masks": 1}
    seen = []
    for t in sorted(dict.fromkeys(tokens), key=lambda t: order.get(t, 2)):
        seen.append(t)
    return "+".join(seen)


# ---------------------------------------------------------------------------
# Attach
# ---------------------------------------------------------------------------

def attach(dataset_dir, path, *, kind, label_image=None, shapes=None, h5ad_kind=None,
           link=None, scale=None, offset=None, progress=None, commit_lock=None) -> dict:
    """Add one kind of outlines to a converted dataset. Returns the new meta["polygons"].

    `link` and `scale` / `offset` are what Inspect proposed or the user chose; absent,
    Inspect's proposal is used. `commit_lock` (a context manager, or None) is held
    around the final re-read of meta.json, its atomic rewrite and the manifest patch.
    Raises BoundaryAttachError; a failure leaves meta.json, the manifest and every
    existing tile untouched and removes what was written.
    """
    report = polygonpack._mk_reporter(progress)
    t0 = time.time()
    dataset_dir = os.path.abspath(str(dataset_dir))
    meta = _read_meta(dataset_dir)
    why = refusal(meta)
    if why:
        raise BoundaryAttachError(why)
    kind = _check_kind(kind, meta)
    so = _scale_offset(scale, offset)
    p, typ, label_image, shapes = _resolve(path, label_image, shapes, h5ad_kind)
    pg0 = meta.get("polygons") or None
    build_dir, tbl, T_shapes = None, {}, None
    poly_root = os.path.join(dataset_dir, "polygons")
    made_root = not os.path.isdir(poly_root)
    # A store's table is read through a temporary .h5ad. Attach jobs run in a process of
    # their own, where materialize's per-process lock does not see the server's, so a
    # copy in the shared cache could be built twice at once (or removed under the
    # wizard): this attach makes its own, beside it, and removes only that. A folder a
    # crash leaves there goes with spatialstore.sweep, like the wizard's.
    table_cache = os.path.join(spatialstore.CACHE_DIR, f"attach-{uuid.uuid4().hex[:10]}")
    try:
        xy = _cells_world(dataset_dir, meta)
        n = int(xy.shape[0])
        report(1, f"Adding {kind!r} boundaries from {os.path.basename(p)} to {n:,} cells")
        frame0 = None
        if pg0:
            frame0 = (float(pg0.get("world_scale") or 1.0),
                      tuple(float(v) for v in (pg0.get("world_offset") or (0.0, 0.0))[:2]))
            # First, so that boundaries which cannot be kept refuse before any tracing.
            report(2, f"Reading the existing boundaries: {', '.join(_kinds_taken(meta))}")
        kinds = _existing_kinds(dataset_dir, pg0)

        # ---- which source, linked how, in which frame ---------------------------
        if typ == "h5ad":
            if link not in (None, "", "obs_row"):
                raise BoundaryAttachError("The outlines of an .h5ad link to its own obs rows; no other "
                                          "link applies.")
            co, off, rep, frame, mask_obs, where = _trace_h5ad(p, h5ad_kind, so, meta, xy, frame0, report)
            new_source = "uns.polygons"
        else:
            if typ == "store":
                tbl = _store_table(p, meta, xy, cache_dir=table_cache)
                report(3, f"  {os.path.basename(p)}'s table: "
                          + ("this dataset's cells" if tbl["verified"] else _sentence(tbl["reason"])))
                if not shapes and not label_image:
                    picked = _one(_store_entries(p, tbl, meta, xy, label_image=None, shapes=None,
                                                 link=link, so=so), "label images and shapes",
                                  os.path.basename(p))
                    shapes, label_image = picked.get("shapes"), picked.get("label_image")
            else:
                tbl = _recorded_table(meta, xy, cache_dir=table_cache)
                if not tbl["verified"]:
                    report(3, f"  The dataset's source table cannot link by id: {tbl['reason']}")
            # What the user left open, Inspect's proposal fills: the same rule twice.
            if not link or so is None:
                if shapes:
                    entries = _store_entries(p, tbl, meta, xy, label_image=None, shapes=shapes,
                                             link=link or None, so=so)
                elif typ == "store":
                    entries = _store_entries(p, tbl, meta, xy, label_image=label_image, shapes=None,
                                             link=link or None, so=so)
                else:
                    entries = _mask_entries(p, tbl, meta, xy, label_image=label_image,
                                            link=link or None, so=so)
                e = _one(entries, "label images", os.path.basename(p))
                label_image = label_image or e.get("label_image")
                link = link or e.get("link")
                if so is None and e.get("type") == "shapes":
                    a = e["affine"]
                    T_shapes = [[a[0], a[1], a[2]], [a[3], a[4], a[5]]]
                elif so is None:
                    so = (float(e["scale"]), float(e["offset"][0]), float(e["offset"][1]))
                if not link:
                    raise BoundaryAttachError("No way to link these outlines to the cells was found. Choose "
                                              "how they link, or set Scale and Offset and check again.")
            if shapes:
                co, off, rep, frame, mask_obs, where = _trace_shapes(p, shapes, link, so, tbl, meta, xy,
                                                                     frame0, report, T=T_shapes)
            else:
                co, off, rep, frame, mask_obs, where = _trace_mask(p, label_image, link, so, tbl, meta, xy,
                                                                   frame0, report)
            new_source = "label_masks"

        done = int(rep["n_cells_with_outline"])
        report(50, f"  {where}: {done:,} of {n:,} cells have an outline; "
                   f"{rep.get('n_labels_no_cell', 0):,} of {rep.get('n_labels', 0):,} labels have no cell")
        if done == 0:
            raise BoundaryAttachError("No cell got an outline: check Scale, Offset and how the labels link "
                                      "to the cells.")
        if done < 0.5 * n:
            report(50, f"  WARN: {where}: only {done:,} of {n:,} cells got an outline; check how its "
                       f"labels are linked to the cells")
        if rep.get("n_labels_too_large"):
            report(50, f"  WARN: {where}: {rep['n_labels_too_large']:,} label(s) too large for one outline "
                       f"were left out (a whole-tissue region, or a background not stored as 0)")
        if rep.get("n_rows_same_label"):
            report(50, f"  WARN: {where}: {rep['n_rows_same_label']:,} cell(s) repeat another cell's label "
                       f"id; the first one keeps the outline")

        # ---- the frame, and every kind in it -------------------------------------
        if frame0 is not None:
            q, origin, canvas = frame0[0], frame0[1], None
            tile_px = int(round(float(pg0.get("tile_size") or _TILE_PX * q) / q)) or _TILE_PX
            grid0 = (int(pg0.get("grid_cols") or 1), int(pg0.get("grid_rows") or 1))
            lod_eps = [float(L.get("eps", 0.0)) for L in (pg0.get("lods") or [])] or [0.0, 1.0, 2.0]
            tri = pg0["triangulation"] if "triangulation" in pg0 else ("cdt" if pg0.get("has_triangles") else None)
        else:
            q, origin, canvas = frame
            tile_px, grid0, lod_eps, tri = _TILE_PX, None, [0.0, 1.0, 2.0], "cdt"
        source = {**rep, "path": p, "added": datetime.datetime.now(datetime.timezone.utc)
                  .replace(microsecond=0).isoformat()}
        kinds[kind] = {"coords": np.asarray(co, np.float32), "offsets": np.asarray(off, np.int64),
                       "mask_obs": mask_obs, "source": source}

        # Below the origin: move it down by whole stored units, every integer with it.
        lo = np.array([np.inf, np.inf])
        for ent in kinds.values():
            c = ent["coords"]
            if c.size:
                lo = np.minimum(lo, np.rint(c.min(axis=0).astype(np.float64)))
        kx, ky = (int(max(0.0, -v)) if math.isfinite(v) else 0 for v in lo)
        if kx or ky:
            report(52, f"  The new outlines reach below the boundaries' origin: it moves by "
                       f"({kx * q:g}, {ky * q:g})")
            shift = np.array([kx, ky], np.float32)
            for ent in kinds.values():
                ent["coords"] = ent["coords"] + shift
            origin = (origin[0] - kx * q, origin[1] - ky * q)
        hi = max((float(ent["coords"].max()) for ent in kinds.values() if ent["coords"].size), default=0.0)
        if hi >= _MAX_STORED:
            raise BoundaryAttachError("These outlines reach too far from the dataset's other boundaries "
                                      "for one boundary grid. Check Scale and Offset.")
        min_grid = None
        if grid0 is not None:
            min_grid = (-(-(grid0[0] * tile_px + kx) // tile_px), -(-(grid0[1] * tile_px + ky) // tile_px))
        elif canvas:
            min_grid = (-(-(int(canvas[0]) + kx) // tile_px), -(-(int(canvas[1]) + ky) // tile_px))

        # ---- build the whole block in a new folder -------------------------------
        while True:
            token = uuid.uuid4().hex[:10]
            build_dir = os.path.join(dataset_dir, "polygons", f"b{token}")
            if not os.path.exists(build_dir):
                break
        os.makedirs(build_dir)
        report(55, f"Building polygon tiles: {', '.join(kinds)}")
        warns = []
        sub = _sub(report, 55, 95)

        def build_progress(pct, msg):
            if "WARN" in str(msg):
                warns.append(str(msg).strip())
            sub(pct, msg)
        summary = polygonpack.build_polygon_tiles(
            None, dataset_dir, kinds=(), extra_kinds=kinds, lod_eps=lod_eps, tile_size=tile_px,
            world_offset=origin, world_scale=q, triangulate=tri, min_grid=min_grid,
            subdir=f"polygons/b{token}", progress=build_progress)
        if not summary:
            raise BoundaryAttachError("The boundary tiles could not be built"
                                      + (f": {warns[-1].replace('WARN: ', '')}." if warns else "."))
        summary["source"] = _combined_source(pg0, new_source)

        # ---- switch meta.json to it, then let the old folders go -----------------
        report(96, "Writing meta.json")
        _commit(dataset_dir, summary, pg0, commit_lock, report)
        build_dir = None                                    # committed: never removed below
    except BaseException as e:
        # The new folder goes unless meta.json, read again now, names it: a commit that
        # went through and then failed to undo itself has made it the dataset's.
        if build_dir is not None and _removable(build_dir, _referenced(dataset_dir)):
            shutil.rmtree(build_dir, ignore_errors=True)
            if made_root:                                   # a polygons/ this attach made
                with contextlib.suppress(OSError):
                    os.rmdir(poly_root)
        if isinstance(e, BoundaryAttachError):
            raise
        if isinstance(e, (labelmasks.LabelMaskError, ImageFileError, spatialstore.StoreError)):
            raise BoundaryAttachError(str(e)) from e
        if isinstance(e, Exception):
            traceback.print_exc(file=sys.stderr)
            raise BoundaryAttachError(f"The boundaries could not be added ({type(e).__name__}: {e}).") from e
        raise
    finally:
        shutil.rmtree(table_cache, ignore_errors=True)
    _remove_old(dataset_dir, pg0, report)
    report(100, f"Added {kind!r} boundaries: {done:,} of {n:,} cells have an outline; "
                f"{summary['total_files']:,} tiles, {summary['total_bytes'] / 1e6:.1f} MB for "
                f"{len(summary['kinds'])} kind(s), {time.time() - t0:.1f}s")
    return summary
