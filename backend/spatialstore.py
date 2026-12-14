"""
A SpatialData store, as the things this app already reads.

A store is a Zarr folder holding the same layers an import needs, each under its
own group:

    tables/<name>    an AnnData                 -> a temporary .h5ad
    images/<name>    OME-NGFF multiscales       -> schema["image_files"]
    labels/<name>    OME-NGFF label images      -> schema["polygon_files"], as a mask
    shapes/<name>    GeoParquet                 -> schema["polygon_files"], read here
    points/<name>    a folder of Parquet parts  -> schema["transcripts"]

Nothing past this module knows a store exists, so the wizard's fields, the converter
and the viewer behave as they do for an .h5ad. Two generations are read: Zarr v2 with
NGFF 0.4 (older releases) and Zarr v3 with NGFF 0.5 (current ones), through
``backend/zarrlite.py``, because the environment pins zarr-python below 3.

Design:

  * The table is copied element by element into a real .h5ad, not converted through
    AnnData. The two encodings are the same tree with the same attributes, so every
    encoding AnnData has is carried over without being interpreted, nothing has to be
    held in memory at once, and every route that reads an .h5ad works unchanged. The
    copy is a cache: it is rebuilt on demand and removed after a conversion.
  * uns is copied as far as it can be read. The app reads only a few known entries of
    it, so an entry it cannot read is left out and named (left_out()), and the import
    goes on; anything else in the table that cannot be read still stops it.
  * Coordinates. An element maps to a coordinate system through its own transform, so
    "where a layer goes" is a 2x3 affine read from the store, not a guess. Cells follow
    the element their table annotates: obsm['spatial'] is in that element's frame, and
    is moved into the chosen coordinate system in the copy. A table without it gets
    the centroids of what it annotates.
  * Polygons from shapes keep their vertices. Integer vertices are stored as they are,
    and otherwise a frame fine enough for the outline is chosen (polygonpack's
    world_scale), because that format stores whole numbers: a cell in µm rounded to
    whole µm is no outline.
  * A shape in several pieces keeps its largest piece, and a hole is covered by the
    outer ring, as for label masks. A circle becomes a regular polygon.
  * A pixel's centre stays its index, as for any other mask or image here, rather than
    SpatialData's half-pixel. That half pixel is too small to see on a mask that lines
    up with its cells, and it would make every outline of a whole-pixel mask fractional.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import sys
import threading
import time

import numpy as np

from backend import fileroot, zarrlite

_HERE = os.path.dirname(os.path.abspath(__file__))
CACHE_DIR = os.path.join(os.path.dirname(_HERE), "uploads", "spatialdata")
_LEFT_OUT = "pointillviz-left-out"   # an attribute of the copy: what its uns could not give
_GROUPS = ("images", "labels", "points", "shapes", "tables", "table")
_MAX_TILES_ACROSS = 200         # a shape frame stays under about 40,000 tiles
_TILE_SIZE = 2048               # polygonpack's
_CIRCLE_VERTICES = 32
_IDENTITY = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]]

_locks = {}
_locks_guard = threading.Lock()


class StoreError(Exception):
    """A problem with the store the user can act on, in one sentence."""


# ---------------------------------------------------------------------------
# What is this folder?
# ---------------------------------------------------------------------------

def is_store(path) -> bool:
    """Is this folder a SpatialData store, as opposed to an image or a plain Zarr?"""
    p = str(path).rstrip("/")
    if not os.path.isdir(p) or zarrlite.node_format(p) is None:
        return False
    try:
        root = zarrlite.open(p)
    except zarrlite.ZarrError:
        return False
    if not isinstance(root, zarrlite.Group):
        return False
    # An image with its labels/ beside it, or one element of a store.
    ome = root.attrs.get("ome", root.attrs)
    if (isinstance(ome, dict) and "multiscales" in ome) or "encoding-type" in root.attrs:
        return False
    return "spatialdata_attrs" in root.attrs or any(g in root for g in _GROUPS)


def _stem(path):
    name = os.path.basename(str(path).rstrip("/"))
    return re.sub(r"\.(sdata\.)?zarr$", "", name, flags=re.I) or name


# ---------------------------------------------------------------------------
# Transforms: every element, into each coordinate system it knows
# ---------------------------------------------------------------------------

def _axis_names(spec):
    return [a.get("name") if isinstance(a, dict) else str(a) for a in (spec or [])]


def _matrix(t, in_axes=None, out_axes=None):
    """A coordinateTransformations entry as a 3x3 over (x, y). Other axes are dropped."""
    kind = t.get("type")
    src = _axis_names((t.get("input") or {}).get("axes")) or in_axes or ["x", "y"]
    dst = _axis_names((t.get("output") or {}).get("axes")) or out_axes or src
    M = np.eye(3)
    if kind == "identity":
        return M
    if kind == "sequence":
        for step in t.get("transformations") or []:
            M = _matrix(step, src, dst) @ M
        return M
    if kind == "scale":
        v = t["scale"]
        M[0, 0], M[1, 1] = float(v[src.index("x")]), float(v[src.index("y")])
        return M
    if kind == "translation":
        v = t["translation"]
        M[0, 2], M[1, 2] = float(v[src.index("x")]), float(v[src.index("y")])
        return M
    if kind == "mapAxis":
        m = t["mapAxis"]                     # output axis -> the input axis it reads
        M[:2] = 0.0
        for i, out in enumerate("xy"):
            M[i, "xy".index(m[out])] = 1.0
        return M
    if kind == "affine":
        a = np.asarray(t["affine"], np.float64)
        for i, out in enumerate("xy"):
            r = a[dst.index(out)]
            M[i, 0], M[i, 1], M[i, 2] = r[src.index("x")], r[src.index("y")], r[-1]
        return M
    raise StoreError(f"a transform of type {kind!r} is not supported")


def _element_transforms(attrs, raster):
    """{coordinate system: 2x3 affine} of one element."""
    if raster:
        ome = attrs.get("ome", attrs)
        ms = (ome.get("multiscales") or [{}])[0]
        items, axes = ms.get("coordinateTransformations") or [], _axis_names(ms.get("axes"))
        # The first level's own scale, which is 1 unless the writer says otherwise.
        level = np.eye(3)
        for t in ((ms.get("datasets") or [{}])[0].get("coordinateTransformations") or []):
            if t.get("type") in ("scale", "translation"):
                level = _matrix(t, axes) @ level
    else:
        items, axes, level = attrs.get("coordinateTransformations") or [], attrs.get("axes"), np.eye(3)
        axes = _axis_names(axes)
    out = {}
    for t in items:
        cs = (t.get("output") or {}).get("name") or "global"
        out[str(cs)] = (_matrix(t, axes) @ level)[:2].tolist()
    return out or {"global": level[:2].tolist()}


def _is_identity(T):
    return T is None or all(abs(T[i][j] - _IDENTITY[i][j]) < 1e-12 for i in range(2) for j in range(3))


def _flat(T):
    return [T[0][0], T[0][1], T[0][2], T[1][0], T[1][1], T[1][2]]


def _apply(T, xy):
    if _is_identity(T):
        return np.asarray(xy, np.float64)
    xy = np.asarray(xy, np.float64)
    return np.column_stack((T[0][0] * xy[:, 0] + T[0][1] * xy[:, 1] + T[0][2],
                            T[1][0] * xy[:, 0] + T[1][1] * xy[:, 1] + T[1][2]))


# ---------------------------------------------------------------------------
# What a store holds
# ---------------------------------------------------------------------------

def _scalar_list(node):
    """A string or a list of strings out of a table's uns (array or scalar)."""
    v = node[...] if isinstance(node, zarrlite.Array) else None
    if v is None:
        return []
    return [str(x) for x in (np.atleast_1d(v).tolist())]


def _table_info(root, group, name):
    t = root[group][name]
    obs, var = t["obs"], t["var"]
    n_obs = obs[obs.attrs.get("_index", "_index")].shape[0]
    n_vars = var[var.attrs.get("_index", "_index")].shape[0]
    a = t.attrs
    region, region_key, instance_key = a.get("region"), a.get("region_key"), a.get("instance_key")
    if region is None and "uns" in t and "spatialdata_attrs" in t["uns"]:
        attrs = t["uns"]["spatialdata_attrs"]
        region = _scalar_list(attrs["region"]) if "region" in attrs else None
        region_key = (_scalar_list(attrs["region_key"]) or [None])[0] if "region_key" in attrs else None
        instance_key = (_scalar_list(attrs["instance_key"]) or [None])[0] if "instance_key" in attrs else None
    if isinstance(region, str):
        region = [region]
    return {"name": name, "group": group, "n_obs": int(n_obs), "n_vars": int(n_vars),
            "region": [str(r) for r in (region or [])],
            "region_key": str(region_key) if region_key else None,
            "instance_key": str(instance_key) if instance_key else None}


def _raster_info(root, group, name, path):
    node = root[group][name]
    attrs = node.attrs
    ome = attrs.get("ome", attrs)
    ms = (ome.get("multiscales") or [{}])[0]
    ds = (ms.get("datasets") or [{}])[0].get("path", "0")
    arr = node[ds]
    axes = "".join(a[:1] for a in _axis_names(ms.get("axes"))) or {2: "yx", 3: "cyx"}.get(arr.ndim, "")
    h = arr.shape[axes.index("y")] if "y" in axes else arr.shape[-2]
    w = arr.shape[axes.index("x")] if "x" in axes else arr.shape[-1]
    n_c = arr.shape[axes.index("c")] if "c" in axes else 1
    return {"name": name, "path": os.path.join(path, group, name), "height": int(h), "width": int(w),
            "n_channels": int(n_c), "dtype": str(arr.dtype), "levels": len(ms.get("datasets") or []),
            "transforms": _element_transforms(attrs, True)}


def _shapes_info(root, name, path):
    import pyarrow.parquet as pq
    f = os.path.join(path, "shapes", name, "shapes.parquet")
    md = pq.read_metadata(f)
    geo = json.loads((md.metadata or {}).get(b"geo", b"{}") or b"{}")
    col = geo.get("primary_column", "geometry")
    types = (geo.get("columns", {}).get(col) or {}).get("geometry_types") or []
    return {"name": name, "path": f, "n_rows": int(md.num_rows),
            "circles": bool(types) and all(str(t).startswith("Point") for t in types),
            "transforms": _element_transforms(root["shapes"][name].attrs, False)}


def _points_info(root, name, path):
    attrs = root["points"][name].attrs
    sd = attrs.get("spatialdata_attrs") or {}
    return {"name": name, "path": os.path.join(path, "points", name, "points.parquet"),
            "feature_key": sd.get("feature_key"), "instance_key": sd.get("instance_key"),
            "transforms": _element_transforms(attrs, False)}


def describe(path, table=None, coordinate_system=None, require_table=True) -> dict:
    """Everything an import can take from this store. Raises StoreError.

    `require_table` False lists the layers of a store that has no table (its
    "table" is then None): outlines added to a converted dataset need no table
    to be placed, only to be linked by id (backend/boundaryattach.py)."""
    p = os.path.abspath(str(path)).rstrip("/")
    if not is_store(p):
        raise StoreError(f"{os.path.basename(p)}: not a SpatialData store")
    try:
        root = zarrlite.open(p)
        out = {"path": p, "name": os.path.basename(p), "zarr_format": zarrlite.node_format(p),
               "version": str((root.attrs.get("spatialdata_attrs") or {}).get("version") or ""),
               "tables": [], "images": [], "labels": [], "shapes": [], "points": []}
        for group in ("tables", "table"):
            if group in root:
                for name in root[group].keys():
                    if root[group][name].attrs.get("encoding-type") == "anndata":
                        out["tables"].append(_table_info(root, group, name))
        for name in (root["images"].keys() if "images" in root else []):
            out["images"].append(_raster_info(root, "images", name, p))
        for name in (root["labels"].keys() if "labels" in root else []):
            out["labels"].append(_raster_info(root, "labels", name, p))
        for name in (root["shapes"].keys() if "shapes" in root else []):
            out["shapes"].append(_shapes_info(root, name, p))
        for name in (root["points"].keys() if "points" in root else []):
            out["points"].append(_points_info(root, name, p))
    except StoreError:
        raise
    except Exception as e:
        raise StoreError(f"{os.path.basename(p)}: could not be read ({type(e).__name__}: {e})")
    if not out["tables"] and require_table:
        raise StoreError(f"{os.path.basename(p)}: this store has no table, so it has no cells to "
                         f"import. A table holds the cells' measurements.")

    names = [t["name"] for t in out["tables"]]
    if table is not None and table not in names:
        raise StoreError(f"{os.path.basename(p)}: no table called {table!r} (it has {', '.join(names) or 'none'})")
    annotating = [t["name"] for t in out["tables"] if t["region"]]
    out["table"] = table or ("table" if "table" in names else (annotating or names or [None])[0])

    seen = {}
    for kind in ("images", "labels", "shapes", "points"):
        for el in out[kind]:
            for cs in el["transforms"]:
                seen[cs] = seen.get(cs, 0) + 1
    systems = sorted(seen, key=lambda c: (c != "global", -seen[c], c)) or ["global"]
    if coordinate_system is not None and coordinate_system not in systems:
        raise StoreError(f"{os.path.basename(p)}: no coordinate system called {coordinate_system!r} "
                         f"(it has {', '.join(systems)})")
    out["coordinate_systems"] = systems
    out["coordinate_system"] = coordinate_system or systems[0]
    return out


def table_of(d):
    return next(t for t in d["tables"] if t["name"] == d["table"])


def _element(d, name):
    for kind in ("shapes", "labels"):
        for el in d[kind]:
            if el["name"] == name:
                return kind, el
    return None, None


# ---------------------------------------------------------------------------
# The table, as a real .h5ad
# ---------------------------------------------------------------------------

def _copy_attrs(attrs, node):
    import h5py
    for k, v in attrs.items():
        if isinstance(v, (str, bool, int, float)):
            node.attrs[k] = v
        elif isinstance(v, list):
            if all(isinstance(x, str) for x in v):
                node.attrs[k] = np.array(v, dtype=h5py.string_dtype())
            elif all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in v):
                node.attrs[k] = np.asarray(v)


def _h5_record(dt):
    """A record type as an .h5ad holds one, the way AnnData writes it: text fields as
    variable-length strings, because h5py refuses numpy's fixed-length text."""
    import h5py
    fields = []
    for n in dt.names:
        f = dt.fields[n][0]
        if f.names is not None:
            f = _h5_record(f)
        elif f.kind in "OU":
            f = h5py.string_dtype()
        elif f.kind in "iufc":
            f = f.newbyteorder("=")
        fields.append((n, f))
    return np.dtype(fields)


def _copy_array(a, group, name):
    import h5py
    dt = a.dtype
    rec = dt.names is not None
    if dt.kind in "OU":
        vals = a[...]
        if not a.shape:
            ds = group.create_dataset(name, data=str(vals), dtype=h5py.string_dtype())
        else:
            flat = np.asarray(vals, dtype=object).ravel()
            out = np.empty(flat.size, dtype=object)
            out[:] = [v if isinstance(v, str) else str(v) for v in flat]
            ds = group.create_dataset(name, data=out.reshape(a.shape), dtype=h5py.string_dtype())
    elif not a.shape:
        if rec:
            ds = group.create_dataset(name, data=np.asarray(a[...]).astype(_h5_record(dt)))
        else:
            ds = group.create_dataset(name, data=a[...], dtype=dt)
    else:
        native = _h5_record(dt) if rec else dt.newbyteorder("=") if dt.kind in "iuf" else dt
        big = a.size * dt.itemsize > (1 << 20)
        ds = group.create_dataset(name, shape=a.shape, dtype=native,
                                  **({"chunks": True, "compression": "lzf"} if big else {}))
        row_bytes = dt.itemsize * max(1, a.size // max(a.shape[0], 1))
        unit = max(1, int(a.chunks[0]) if a.chunks else 1)
        rows = max(unit, (64 << 20) // max(row_bytes, 1) // unit * unit)
        for i in range(0, a.shape[0], rows):
            block = a[i:i + rows]
            ds[i:i + rows] = block.astype(native) if rec else block
    _copy_attrs(a.attrs, ds)


def _copy_node(node, parent, name):
    if node.attrs.get("encoding-type") == "null":
        return                       # how a newer AnnData writes "nothing here"
    if isinstance(node, zarrlite.Group):
        g = parent.create_group(name)
        _copy_attrs(node.attrs, g)
        for k in node.keys():
            _copy_node(node[k], g, k)
    else:
        _copy_array(node, parent, name)


def _copy_uns(group, key, parent, skipped, where=""):
    """Copy group[key], the table's uns or a part of it, as far as it can be read.

    PointillViz reads only a few known entries of uns, so one it cannot read is left
    out of the copy, with its path and the reason added to `skipped`, and the import
    goes on; everything outside uns still has to be read whole. A dict is copied entry
    by entry. Any other element (an array, a data frame, a sparse matrix) is copied
    whole or not at all, since AnnData cannot read one with a part missing."""
    path = f"{where}/{key}" if where else key
    try:
        node = group[key]
        if isinstance(node, zarrlite.Group) and node.attrs.get("encoding-type", "dict") == "dict":
            g = parent.create_group(key)
            _copy_attrs(node.attrs, g)
            for k in node.keys():
                _copy_uns(node, k, g, skipped, path)
        else:
            _copy_node(node, parent, key)
    except Exception as e:
        if key in parent:
            del parent[key]
        skipped.append({"entry": path, "reason": f"{type(e).__name__}: {e}"})


def left_out(h5ad_path):
    """What the copy at `h5ad_path` left out of the table's uns: [{"entry", "reason"}]."""
    import h5py
    try:
        with h5py.File(h5ad_path, "r") as f:
            raw = f.attrs.get(_LEFT_OUT)
        return json.loads(raw) if raw else []
    except (OSError, ValueError):
        return []


def _read_obs(h5):
    try:
        from anndata.io import read_elem
    except ImportError:                                   # pragma: no cover
        from anndata.experimental import read_elem
    return read_elem(h5["obs"])


def _place_cells(h5, d):
    """obsm['spatial'] of the copy: in the chosen coordinate system, or built from the
    element the table annotates when the table has none."""
    t = table_of(d)
    cs = d["coordinate_system"]
    obsm = h5.require_group("obsm")
    if "encoding-type" not in obsm.attrs:
        obsm.attrs["encoding-type"] = "dict"
        obsm.attrs["encoding-version"] = "0.1.0"
    regions = t["region"]
    obs = None
    if len(regions) > 1 or "spatial" not in obsm:
        obs = _read_obs(h5)
    row_region = None
    if len(regions) > 1 and t["region_key"] and t["region_key"] in obs:
        row_region = np.asarray(obs[t["region_key"]].astype(str))

    def transform_of(name):
        _kind, el = _element(d, name)
        return (el or {}).get("transforms", {}).get(cs)

    if "spatial" in obsm and np.asarray(obsm["spatial"].shape).size == 2 and obsm["spatial"].shape[1] >= 2:
        if not any(not _is_identity(transform_of(r)) for r in regions):
            return
        xy = np.asarray(obsm["spatial"][:], np.float64)
        out = xy.copy()
        for r in regions:
            T = transform_of(r)
            if T is None or _is_identity(T):
                continue
            m = np.ones(xy.shape[0], bool) if row_region is None else row_region == r
            out[m, :2] = _apply(T, xy[m, :2])
        obsm["spatial"][...] = out.astype(obsm["spatial"].dtype)
        return

    if "spatial" in obsm or not regions or not t["instance_key"] or t["instance_key"] not in obs:
        return                       # nothing to place them from: the wizard says so
    xy = np.full((t["n_obs"], 2), np.nan, np.float64)
    ids = obs[t["instance_key"]].values
    for r in regions:
        kind, el = _element(d, r)
        if el is None:
            continue
        if kind == "shapes":
            src_ids, centre = _shape_centroids(el["path"])
        else:
            src_ids, centre = _label_centroids(el["path"])
        m = np.ones(t["n_obs"], bool) if row_region is None else row_region == r
        rows = np.flatnonzero(m)
        at = _rows_of(src_ids, ids[rows])
        hit = at >= 0
        xy[rows[at[hit]]] = _apply(el["transforms"].get(cs), centre[hit])
    obsm.create_dataset("spatial", data=xy)
    obsm["spatial"].attrs["encoding-type"] = "array"
    obsm["spatial"].attrs["encoding-version"] = "0.2.0"


def _cache_key(p, table, cs):
    t = os.path.join(p, "tables", table)
    if not os.path.isdir(t):
        t = os.path.join(p, "table", table)
    stamp = 0
    for f in ("zarr.json", ".zattrs", ".zgroup"):
        try:
            stamp = max(stamp, os.stat(os.path.join(t, f)).st_mtime_ns)
        except OSError:
            pass
    return hashlib.sha1(f"{os.path.realpath(p)}|{table}|{cs}|{stamp}".encode()).hexdigest()[:20]


def materialize(path, table=None, coordinate_system=None, cache_dir=None, d=None) -> str:
    """The .h5ad of this store's table in this coordinate system, built if need be."""
    import h5py
    d = d or describe(path, table, coordinate_system)
    p, tname, cs = d["path"], d["table"], d["coordinate_system"]
    base = os.path.join(cache_dir or CACHE_DIR, _cache_key(p, tname, cs))
    out = os.path.join(base, f"{_stem(p)}.h5ad")
    with _locks_guard:
        lock = _locks.setdefault(out, threading.Lock())
    with lock:
        tmp = out + ".tmp"
        if fileroot.root() is not None and any(os.path.islink(p) for p in (base, out, tmp)):
            raise StoreError("The cached table must not be a symbolic link.")
        if os.path.isfile(out):
            return out
        os.makedirs(base, exist_ok=True)
        t = table_of(d)
        node = zarrlite.open(p)[t["group"]][tname]
        skipped = []
        try:
            with h5py.File(tmp, "w") as h5:
                _copy_attrs(node.attrs, h5)
                for k in node.keys():
                    if k == "uns":
                        _copy_uns(node, k, h5, skipped)
                    else:
                        _copy_node(node[k], h5, k)
                _place_cells(h5, d)
                if skipped:
                    h5.attrs[_LEFT_OUT] = json.dumps(skipped)
            os.replace(tmp, out)
        except Exception as e:
            if os.path.exists(tmp):
                os.remove(tmp)
            if isinstance(e, StoreError):
                raise
            raise StoreError(f"{d['name']}: its table {tname!r} could not be read "
                             f"({type(e).__name__}: {e})")
        for s in skipped:
            sys.stderr.write(f"[spatialdata] {d['name']}: {s['entry']} could not be read "
                             f"and was left out ({s['reason']})\n")
    return out


def release(h5ad_path):
    """Remove one copy, once a conversion no longer needs it."""
    base = os.path.dirname(str(h5ad_path))
    if os.path.dirname(base) == CACHE_DIR:
        shutil.rmtree(base, ignore_errors=True)


def release_all(path):
    """Remove every copy of this store's tables, in any coordinate system: an
    import that chose among them (backend/atlas.py) needs none once it ends.
    A copy is a cache, so one still wanted elsewhere is made again on demand."""
    try:
        d = describe(path)
    except StoreError:
        return
    for t in d["tables"]:
        for cs in d["coordinate_systems"]:
            shutil.rmtree(os.path.join(CACHE_DIR, _cache_key(d["path"], t["name"], cs)),
                          ignore_errors=True)


def sweep(max_age_s=86400):
    """Remove copies a wizard walked away from."""
    try:
        entries = list(os.scandir(CACHE_DIR))
    except OSError:
        return
    now = time.time()
    for e in entries:
        try:
            if now - e.stat().st_mtime > max_age_s:
                shutil.rmtree(e.path, ignore_errors=True)
        except OSError:
            pass


# ---------------------------------------------------------------------------
# Shapes
# ---------------------------------------------------------------------------

def _shape_table(parquet_path):
    """(geometries, ids, radius or None) of one shapes.parquet."""
    import pyarrow as pa
    import pyarrow.parquet as pq
    import shapely
    table = pq.read_table(parquet_path)
    md = table.schema.metadata or {}
    geo = json.loads(md.get(b"geo", b"{}") or b"{}")
    col = geo.get("primary_column", "geometry")
    column = table.column(col)
    if not (pa.types.is_binary(column.type) or pa.types.is_large_binary(column.type)):
        raise StoreError(f"{os.path.basename(os.path.dirname(parquet_path))}: its geometry column is "
                         f"not stored as WKB, which is what this version reads")
    geoms = shapely.from_wkb(column.to_numpy(zero_copy_only=False))
    index_cols = json.loads(md.get(b"pandas", b"{}") or b"{}").get("index_columns") or []
    named = [c for c in index_cols if isinstance(c, str) and c in table.column_names]
    ids = table.column(named[0]).to_numpy(zero_copy_only=False) if named else np.arange(len(geoms))
    radius = None
    if "radius" in table.column_names:
        radius = table.column("radius").to_numpy(zero_copy_only=False).astype(np.float64)
    return geoms, ids, radius


def _shape_rings(geoms, radius):
    """Open outer rings. (xy float64 (N, 2), lens int64 (n,), counts): a shape in several
    pieces keeps its largest; a hole is covered by the outer ring."""
    import shapely
    n = len(geoms)
    types = shapely.get_type_id(geoms)
    counts = {"split": 0, "holes": 0}
    polys = np.array(geoms, dtype=object)
    multi = np.flatnonzero(types == shapely.GeometryType.MULTIPOLYGON)
    if multi.size:
        parts, owner = shapely.get_parts(polys[multi], return_index=True)
        area = shapely.area(parts)
        order = np.lexsort((-area, owner))
        first = np.r_[True, owner[order][1:] != owner[order][:-1]]
        polys[multi[owner[order][first]]] = parts[order][first]
        counts["split"] = int((np.bincount(owner) > 1).sum())
    round_ = types == shapely.GeometryType.POINT
    lens = np.zeros(n, np.int64)
    xy = np.zeros((0, 2), np.float64)
    is_poly = np.flatnonzero(np.isin(types, (shapely.GeometryType.POLYGON, shapely.GeometryType.MULTIPOLYGON)))
    if is_poly.size:
        sel = polys[is_poly]
        counts["holes"] = int((shapely.get_num_interior_rings(sel) > 0).sum())
        rings = shapely.get_exterior_ring(sel)
        co, idx = shapely.get_coordinates(rings, return_index=True)
        per = np.bincount(idx, minlength=sel.size)
        ends = np.cumsum(per)
        keep = np.ones(co.shape[0], bool)
        keep[ends[per > 0] - 1] = False      # the closing repeat
        xy = co[keep]
        lens[is_poly] = np.maximum(per - 1, 0)
    if round_.any():
        if radius is None:
            raise StoreError("these shapes are points with no radius column, so they have no outline")
        if is_poly.size:
            raise StoreError("these shapes mix points and polygons, which this version does not read")
        c = shapely.get_coordinates(polys[round_])
        angle = 2.0 * np.pi * np.arange(_CIRCLE_VERTICES) / _CIRCLE_VERTICES
        r = radius[round_][:, None]
        xy = np.stack((c[:, 0, None] + r * np.cos(angle), c[:, 1, None] + r * np.sin(angle)), axis=-1).reshape(-1, 2)
        lens[round_] = _CIRCLE_VERTICES
    return xy, lens, counts


def _shape_centroids(parquet_path):
    import shapely
    geoms, ids, _radius = _shape_table(parquet_path)
    c = shapely.get_coordinates(shapely.centroid(geoms))
    return ids, c


def _label_centroids(path):
    from backend import labelmasks as LM
    src, _info = LM.open_mask(path)
    rd = LM._Reader(src)
    try:
        step = max(rd.unit_rows(), 4096 // rd.unit_rows() * rd.unit_rows())
        runs = [LM._runs(LM._as_labels(rd.block(y, min(y + step, src["H"]), 0, src["W"]), src["name"]), y, 0)
                for y in range(0, src["H"], step)]
    finally:
        rd.close()
    t = LM._label_table(*(np.concatenate([r[i] for r in runs]) for i in range(4)))
    return t["label"], np.column_stack((t["cx"], t["cy"]))


def _comparable(values):
    """Keep exact IDs. A numeric 5.0 still matches the text '5'."""
    import pandas as pd

    missing = object()  # Unique to this side of the join, so null IDs never match.

    def key(v):
        if isinstance(v, str):
            return v
        if pd.isna(v):
            return missing
        if isinstance(v, (float, np.floating)) and v.is_integer():
            v = int(v)
        return str(v)

    return np.fromiter(map(key, values), dtype=object, count=len(values))


def _rows_of(element_ids, row_ids):
    """For each row id, its position among element_ids, -1 for none. Both sides are
    normalized first."""
    import pandas as pd
    a, b = _comparable(element_ids), _comparable(row_ids)
    if a.dtype.kind != b.dtype.kind:
        a, b = np.asarray([str(x) for x in a], object), np.asarray([str(x) for x in b], object)
    index = pd.Index(a)
    if not index.is_unique:
        keep = ~index.duplicated()
        pos = np.flatnonzero(keep)
        at = pd.Index(a[keep]).get_indexer(b)
        return np.where(at >= 0, pos[at], -1)
    return index.get_indexer(b)


def _link_columns(obs, ids, instance_key, region_key=None, name=None):
    """(by, column, rows of each shape, share of shapes matched), best first.

    The instance key names a shape in the table's own terms, restricted to the rows
    that annotate this element; obs_names are the fallback."""
    n_rows = len(obs)
    tries = []
    if instance_key and instance_key in obs:
        rows = np.arange(n_rows)
        if region_key and region_key in obs and name is not None:
            m = np.asarray(obs[region_key].astype(str)) == name
            if m.any():
                rows = np.flatnonzero(m)
        tries.append(("column", instance_key, rows, obs[instance_key].values[rows]))
    tries.append(("obs_names", None, np.arange(n_rows), np.asarray(obs.index, dtype=object)))
    best = None
    for by, col, rows, vals in tries:
        at = _rows_of(ids, vals)
        hit = at >= 0
        shape_row = np.full(len(ids), -1, np.int64)
        shape_row[at[hit][::-1]] = rows[hit][::-1]         # a repeated id: the first row keeps it
        share = float((shape_row >= 0).mean()) if len(ids) else 0.0
        if best is None or share > best[3]:
            best = (by, col, shape_row, share, int(hit.sum() - np.unique(at[hit]).size))
        if share >= 0.5:
            break
    return best


def _nice_up(v):
    """The first of 1, 2, 5 x 10^n at or above v."""
    e = 10.0 ** math.floor(math.log10(v))
    for m in (1.0, 2.0, 5.0, 10.0):
        if m * e >= v * (1 - 1e-9):
            return m * e
    return 10.0 * e


def _frame_of(world, lens, source=None, T=None):
    """(q, x0, y0, W, H): stored = (world - (x0, y0)) / q fits the tile format."""
    if not world.size:
        return 1.0, 0.0, 0.0, 1, 1
    lo, hi = world.min(axis=0), world.max(axis=0)
    # Whole numbers under a plain scale and shift are stored as they are, as a mask's
    # pixels are: nothing to round.
    if (source is not None and T is not None and T[0][1] == 0 and T[1][0] == 0 and T[0][0] == T[1][1]
            and T[0][0] > 0 and np.all(np.abs(source - np.rint(source)) < 1e-6)):
        q = float(T[0][0])
        low = np.floor(source.min(axis=0))
        low = np.where(low > 0, 0.0, low)
        x0, y0 = T[0][2] + low[0] * q, T[1][2] + low[1] * q
        return q, x0, y0, int(math.ceil((hi[0] - x0) / q)) + 2, int(math.ceil((hi[1] - y0) / q)) + 2
    if np.all(np.abs(world - np.rint(world)) < 1e-6):
        q = 1.0
    else:
        # Fine enough for the outline, coarse enough to stay a sensible number of tiles.
        off = np.cumsum(lens)[:-1]
        d = np.abs(np.diff(world, axis=0)).max(axis=1)
        keep = np.ones(d.size, bool)
        keep[off[(off > 0) & (off <= d.size)] - 1] = False
        step = float(np.median(d[keep])) if keep.any() else 1.0
        extent = float((hi - lo).max())
        q = _nice_up(max(step / 16.0 if step > 0 else 1.0, extent / (_MAX_TILES_ACROSS * _TILE_SIZE), 1e-9))
        q = min(q, 1.0)
    x0 = 0.0 if lo[0] >= 0 else math.floor(lo[0] / q) * q
    y0 = 0.0 if lo[1] >= 0 else math.floor(lo[1] / q) * q
    W = int(math.ceil((hi[0] - x0) / q)) + 2
    H = int(math.ceil((hi[1] - y0) / q)) + 2
    return q, x0, y0, W, H


class ShapeSource:
    """One shapes element, in the coordinate system asked for. The counterpart of
    labelmasks.open_mask / trace_mask, for polygons that are already polygons."""

    def __init__(self, path, name, affine=None):
        self.path, self.name = str(path).rstrip("/"), name
        self.file = os.path.join(self.path, "shapes", name, "shapes.parquet")
        if not os.path.isfile(self.file):
            raise StoreError(f"{os.path.basename(self.path)}: no shapes called {name!r}")
        T = None
        if affine is not None:
            a = [float(v) for v in affine]
            T = [[a[0], a[1], a[2]], [a[3], a[4], a[5]]]
        geoms, self.ids, radius = _shape_table(self.file)
        xy, self.lens, self.counts = _shape_rings(geoms, radius)
        self.world = _apply(T, xy) if xy.size else xy
        self.q, self.x0, self.y0, self.W, self.H = _frame_of(self.world, self.lens, xy, T if T is not None else _IDENTITY)

    def transform(self):
        """The stored -> world affine this element would like, as a mask's transform."""
        if self.q == 1.0 and self.x0 == 0.0 and self.y0 == 0.0:
            return None
        return [[self.q, 0.0, self.x0], [0.0, self.q, self.y0]]

    def trace(self, obs, link=None, A=None, instance_key=None, region_key=None, shape_rows=None):
        """(coords float32 (N, 2), offsets int64 (rows + 1,), report), like trace_mask.

        `shape_rows` is the obs row of each shape (-1: none) when the caller has
        already decided it, as post-hoc boundaries do by cell position
        (backend/boundaryattach.py); `obs` then only has to have a length, and a
        row count does as well."""
        from backend import labelmasks as LM
        by, column = LM._normal_link(link)
        t0 = time.perf_counter()
        n_rows = int(obs) if isinstance(obs, (int, np.integer)) else len(obs)
        if shape_rows is not None:
            sr = np.asarray(shape_rows, np.int64)
            found = (by or "position", None, sr, float((sr >= 0).mean()) if sr.size else 0.0, 0)
        elif by in (None, "column") and (column or instance_key):
            found = _link_columns(obs, self.ids, column or instance_key,
                                  region_key=region_key, name=self.name)
        elif by == "obs_names":
            at = _rows_of(self.ids, np.asarray(obs.index, dtype=object))
            hit = at >= 0
            sr = np.full(len(self.ids), -1, np.int64)
            sr[at[hit][::-1]] = np.flatnonzero(hit)[::-1]
            found = ("obs_names", None, sr, float((sr >= 0).mean()) if len(sr) else 0.0,
                     int(hit.sum() - np.unique(at[hit]).size))
        else:
            found = _link_columns(obs, self.ids, None)
        by, column, shape_row, _share, tied = found

        # The stored integers: this element's frame, then the frame shared by all kinds.
        stored = (self.world - (self.x0, self.y0)) / self.q if self.world.size else self.world
        if A is not None and stored.size:
            stored = np.column_stack((A[0][0] * stored[:, 0] + A[0][1] * stored[:, 1] + A[0][2],
                                      A[1][0] * stored[:, 0] + A[1][1] * stored[:, 1] + A[1][2]))
        stored = np.rint(stored).astype(np.int64)

        starts = np.r_[0, np.cumsum(self.lens)]
        lens_row = np.zeros(n_rows, np.int64)
        rings_by_row = {}
        n_small = n_large = n_simplified = 0
        kept = np.flatnonzero(shape_row >= 0)
        # The rings that fit as they are go straight through; only the rest are looked at.
        small = self.lens[kept] < 3
        n_small = int(small.sum())
        kept = kept[~small]
        over = self._edge_budgets(stored, starts, self.lens)[kept] > LM.MAX_RING_VERTICES
        for i in np.flatnonzero(over):
            k = kept[i]
            ring = stored[starts[k]:starts[k + 1]]
            fit, simplified = LM._fit_ring(ring)
            if fit is None:
                n_large += 1
                continue
            n_simplified += int(simplified)
            rings_by_row[int(shape_row[k])] = fit
        plain = kept[~over]
        lens_row[shape_row[plain]] = self.lens[plain]
        for row, ring in rings_by_row.items():
            lens_row[row] = ring.shape[0]
        offsets = np.zeros(n_rows + 1, np.int64)
        np.cumsum(lens_row, out=offsets[1:])
        coords = np.zeros((int(offsets[-1]), 2), np.float32)
        if plain.size:
            n = self.lens[plain]
            src = np.repeat(starts[plain], n) + _ramp(n)
            dst = np.repeat(offsets[shape_row[plain]], n) + _ramp(n)
            coords[dst] = stored[src]
        for row, ring in rings_by_row.items():
            coords[offsets[row]:offsets[row + 1]] = ring

        n_shapes = len(self.ids)
        n_out = int((lens_row > 0).sum())
        report = {
            "file": os.path.basename(self.path), "format": "spatialdata",
            "element": f"shapes/{self.name}",
            "link": {"by": by, **({"column": column} if column else {})},
            "n_labels": int(n_shapes),
            "n_labels_no_cell": int((shape_row < 0).sum()),
            "n_cells_with_outline": n_out,
            "n_cells_no_label": int(n_rows - np.unique(shape_row[shape_row >= 0]).size),
            "n_rows_same_label": int(tied),
            "n_labels_split": self.counts["split"],
            "n_labels_with_holes": self.counts["holes"],
            "n_labels_too_small": n_small,
            "n_labels_too_large": n_large,
            "n_labels_simplified": n_simplified,
            "seconds": {"total": round(time.perf_counter() - t0, 2)},
        }
        return coords, offsets, report

    @staticmethod
    def _edge_budgets(stored, starts, lens):
        """Vertices each ring has once polygonpack has split its long edges."""
        from backend.polygonpack import _MAX_EDGE
        out = np.zeros(lens.size, np.int64)
        some = np.flatnonzero(lens > 0)
        if not some.size:
            return out
        nxt = np.arange(stored.shape[0]) + 1
        nxt[starts[some] + lens[some] - 1] = starts[some]       # the closing edge
        step = np.abs(stored[nxt] - stored).max(axis=1)
        need = np.maximum(1, -(-step // _MAX_EDGE))
        out[some] = np.add.reduceat(need, starts[some])
        return out


def _ramp(n):
    """0..n[0]-1, 0..n[1]-1, ... without a Python loop."""
    total = int(n.sum())
    out = np.ones(total, np.int64)
    if total == 0:
        return np.zeros(0, np.int64)
    ends = np.cumsum(n)[:-1]
    out[0] = 0
    out[ends] = 1 - n[:-1]
    return np.cumsum(out)


# ---------------------------------------------------------------------------
# The store, as the wizard's candidates
# ---------------------------------------------------------------------------

def _guess_kind(name):
    return "nucleus" if re.search(r"nuc", name, re.I) else "cell"


def _candidates(d):
    """(images_candidates, polygon_candidates) in the shape introspect() gives them."""
    cs = d["coordinate_system"]
    images = []
    for el in d["images"]:
        if cs not in el["transforms"]:
            continue
        images.append({"source": f"images/{el['name']}", "key": el["name"],
                       "shape": [el["height"], el["width"], el["n_channels"]],
                       "dtype": el["dtype"], "levels": el["levels"]})
    polys, taken = [], set()
    ranked = ([("shapes", el) for el in d["shapes"] if not el["circles"]]
              + [("labels", el) for el in d["labels"]]
              + [("shapes", el) for el in d["shapes"] if el["circles"]])
    for group, el in ranked:
        if cs not in el["transforms"]:
            continue
        kind = _guess_kind(el["name"])
        row = {"source": f"{group}/{el['name']}", "kind": kind, "label": f"{el['name']} ({kind})",
               "checked": kind not in taken}
        taken.add(kind)
        if group == "shapes":
            row["n_rows"] = el["n_rows"]
        else:
            row["detail"] = f"{el['width']:,} × {el['height']:,} px label image"
        polys.append(row)
    return images, polys


def summary(d, h5ad_path):
    t = table_of(d)
    cs = d["coordinate_system"]
    points = [{"name": el["name"], "path": el["path"], "feature_key": el["feature_key"],
               "instance_key": el["instance_key"]}
              for el in d["points"] if cs in el["transforms"]]
    return {"path": d["path"], "name": d["name"], "zarr_format": d["zarr_format"],
            "version": d["version"], "h5ad_path": h5ad_path,
            "tables": [x["name"] for x in d["tables"]], "table": d["table"],
            "coordinate_systems": d["coordinate_systems"], "coordinate_system": cs,
            "region": t["region"], "instance_key": t["instance_key"], "points": points,
            "left_out": left_out(h5ad_path)}


def introspect_store(path, table=None, coordinate_system=None, cache_dir=None) -> dict:
    """introspect() of the store's table, with the store's layers as its candidates."""
    from backend.introspect import introspect
    d = describe(path, table, coordinate_system)
    h5 = materialize(d["path"], d["table"], d["coordinate_system"], cache_dir=cache_dir, d=d)
    desc = introspect(h5)
    # The key this module placed in the chosen coordinate system comes first.
    desc["spatial_candidates"] = sorted(desc.get("spatial_candidates") or [],
                                        key=lambda c: c.get("obsm_key") != "spatial")
    images, polys = _candidates(d)
    desc["images_candidates"] = images + list(desc.get("images_candidates") or [])
    desc["polygon_candidates"] = polys + list(desc.get("polygon_candidates") or [])
    desc["spatialdata"] = summary(d, h5)
    return desc


def points_suggestion(path) -> dict:
    """Column names a store itself gives for a points table, {} for any other table."""
    p = str(path).rstrip("/")
    if os.path.basename(p) != "points.parquet":
        return {}
    el = os.path.dirname(p)
    if zarrlite.node_format(el) is None:
        return {}
    try:
        sd = zarrlite.open(el).attrs.get("spatialdata_attrs") or {}
    except zarrlite.ZarrError:
        return {}
    out = {}
    if sd.get("feature_key"):
        out["gene"] = sd["feature_key"]
    if sd.get("instance_key"):
        out["cell_id"] = sd["instance_key"]
    return out


def expand_schema(schema) -> tuple:
    """(schema an .h5ad import understands, the .h5ad's path), for a schema naming a store.

    Ticked store layers become image_files, polygon_files and the transcripts' transform.
    Everything else in the schema, and anything ticked from the table's own uns, is left
    alone. Raises StoreError.
    """
    sd = schema["spatialdata"]
    d = describe(sd.get("path"), sd.get("table"), sd.get("coordinate_system"))
    cs = d["coordinate_system"]
    t = table_of(d)
    out = dict(schema)
    out["spatialdata"] = {"path": d["path"], "table": d["table"], "coordinate_system": cs,
                          "region": t["region"], "instance_key": t["instance_key"],
                          "region_key": t["region_key"]}

    def token(item):
        return item if isinstance(item, str) else (item or {}).get("source")

    def split(key):
        chosen, rest = [], []
        for item in (schema.get(key) or []):
            (chosen if str(token(item)).startswith(("images/", "labels/", "shapes/")) else rest).append(item)
        return chosen, rest

    chosen_images, rest_images = split("images")
    files = list(schema.get("image_files") or [])
    taken = {f.get("name") for f in files if isinstance(f, dict)}
    for item in chosen_images:
        name = str(token(item)).split("/", 1)[1]
        el = next((e for e in d["images"] if e["name"] == name), None)
        if el is None or cs not in el["transforms"]:
            continue
        label, k = name, 2
        while label in taken:
            label, k = f"{name} {k}", k + 1
        taken.add(label)
        files.append({"path": el["path"], "name": label, "label": label, "affine": _flat(el["transforms"][cs])})
    if files:
        out["image_files"] = files
    if "images" in schema:
        out["images"] = rest_images

    chosen_polys, rest_polys = split("polygons")
    masks = list(schema.get("polygon_files") or [])
    kinds = {re.sub(r"[^a-z0-9_-]+", "_", str(f.get("kind") or "").lower()).strip("_")
             for f in masks if isinstance(f, dict)}
    kinds |= {str((p or {}).get("kind")).lower() for p in rest_polys if isinstance(p, dict)}
    for item in chosen_polys:
        group, name = str(token(item)).split("/", 1)
        kind = re.sub(r"[^a-z0-9_-]+", "_", str((item if isinstance(item, dict) else {}).get("kind")
                                                 or _guess_kind(name)).lower()).strip("_") or "cell"
        if kind in kinds:
            kind = re.sub(r"[^a-z0-9_-]+", "_", name.lower()).strip("_") or kind
        kinds.add(kind)
        el = next((e for e in d[group] if e["name"] == name), None)
        if el is None or cs not in el["transforms"]:
            continue
        ent = {"kind": kind, "affine": _flat(el["transforms"][cs])}
        if group == "shapes":
            ent.update(path=d["path"], shapes=name, instance_key=t["instance_key"],
                       region_key=t["region_key"])
        else:
            ent.update(path=el["path"])
            if t["instance_key"]:
                ent["link"] = {"by": "column", "column": t["instance_key"]}
        masks.append(ent)
    if masks:
        out["polygon_files"] = masks
    if "polygons" in schema:
        out["polygons"] = rest_polys

    tx = schema.get("transcripts")
    if isinstance(tx, dict) and tx.get("path"):
        el = next((e for e in d["points"] if os.path.abspath(str(tx["path"]).rstrip("/")) == e["path"]), None)
        if el is not None:
            T = el["transforms"].get(cs)
            if T is None:
                out["transcripts"] = None
            elif not _is_identity(T):
                out["transcripts"] = {**tx, "affine": _flat(T)}
    return out, materialize(d["path"], d["table"], cs, d=d)
