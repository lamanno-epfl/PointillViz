"""
Live (but bounded) AnnData structure browsing for the Sample Quality Control
view's "AnnData data model" panel.

This is the "live but bounded" counterpart to `introspect.py`'s "full but
one-shot" contract: `introspect()` fully loads an .h5ad once, at import-wizard
time, to build a rich one-time schema description. This module instead gets
hit repeatedly while a user idly clicks around a diagram of an ALREADY
CONVERTED dataset, so every read it does must be independently bounded by the
size of what the user actually asked to see, never by the size of the file.

The converted dataset itself (cells.bin/gene_counts.bin/meta.json/qc.json)
does not retain `var` columns, `varm`, `obsp`, `varp`, full `uns`, or sample
values — this module re-opens the ORIGINAL .h5ad, whose path is recorded (not
copied) at meta.json's `provenance.source_h5ad`. That path is best-effort: it
can be stale (file moved/deleted, converted on a different machine).
`resolve_source_h5ad` is the single place that checks this and reports a
typed reason rather than raising, so callers can render a calm "not
available" state instead of an error for something the user didn't cause.
An atlas's sections each name the file they were read from
(`resolve_atlas_section`); a section that is one value of an .obs column of
a shared file is that file seen through its rows — every reader below takes
`rows`, and reads only those.

I/O strategy — three tiers, each strictly more expensive and strictly
opt-in over the last:

  1. `get_structure()` — h5py header reads ONLY (group/dataset shapes,
     dtypes, `encoding-type`/`shape` attrs, and for categorical columns the
     `categories` list, whose size is bounded by DISTINCT values, not row
     count). No per-cell data is ever touched. Deliberately does NOT use
     `anndata.read_h5ad()` (backed or not) or the experimental `read_lazy()`
     — both make it too easy for a later `.min()`/`.nunique()`/`np.asarray()`
     call to silently turn into a full scan; going through raw h5py keeps
     every read in this module visibly, individually bounded.
  2. `get_preview()` — a `.head()`-like sample of ONE entry the user opened,
     hard-capped at MAX_PREVIEW_ROWS × MAX_PREVIEW_COLS. Dense reads slice
     only the needed block; sparse (CSR/CSC) reads slice `indptr` for the
     needed rows/cols, then `indices`/`data` only across the byte range those
     rows/cols actually span — never the full nnz.
  3. `get_stats()` — the only tier that reads an entire selected field, and
     only once the user explicitly clicks "Calculate statistics" on it (never
     automatically). Even then it never materializes the field at once:
     numeric/matrix stats stream in bounded chunks with running min/max/sum/
     count; categorical stats accumulate per-code counts via chunked
     `np.bincount`; free-text stats accumulate a chunked `Counter`. Peak
     memory is one chunk, not the field.

Scope: `X`, `obs`, `var`, `obsm`, `layers`, `uns` get full entry listings +
bounded previews (+ stats where numeric/categorical/matrix-shaped).
`varm`/`obsp`/`varp` get presence/emptiness detection only
(`detail_available: false`).
"""

from __future__ import annotations

import json
import os
from collections import Counter
from typing import Any, Callable, Optional

import numpy as np

from backend.introspect import _safe_float

MAX_LIST_ENTRIES = 2000    # cap obs/var/obsm/layers/uns entry lists
MAX_PREVIEW_ROWS = 20      # hard server-side cap, independent of client `limit`
MAX_PREVIEW_COLS = 20
MAX_UNS_SAMPLE = 20        # cap dict-keys/list-items shown inside one uns entry

# Chunk sizes for get_stats()'s bounded scans — picked so one chunk is a few
# MB at typical dtypes, never the whole field. Rows for 2-D dense matrices
# (a row is already n_genes wide), elements for everything 1-D (a column, or
# a sparse matrix's flat `data` array).
STATS_CHUNK_ROWS = 4096
STATS_CHUNK_ELEMENTS = 200_000
STATS_TOP_N = 8

# Categories offered a bounded preview. varm/obsp/varp are
# deliberately excluded — see module docstring.
_PREVIEWABLE = ("X", "obs", "var", "obsm", "layers", "uns")
# Categories offered on-demand statistics — the suitable fields
# (numeric/categorical columns, matrices). uns is excluded: its entries
# already render their full (bounded) content in the structure/preview
# response, so a stats button adds nothing there.
_STATS_CATEGORIES = ("X", "obs", "var", "obsm", "layers")

# "nullable-string-array" is what anndata ≥ 0.11 with pandas' string dtype
# writes for text columns AND for the obs/var index itself ({values, mask},
# mask True meaning missing) — the default for anndata 0.13 + pandas 3.
_NULLABLE_ENCODINGS = ("nullable-integer", "nullable-boolean", "nullable-string-array")
_SPARSE_ENCODINGS = ("csr_matrix", "csc_matrix")


# =============================================================================
# Source resolution
# =============================================================================
def resolve_source_h5ad(dataset_dir: str) -> dict:
    """Best-effort resolution of a converted dataset's original .h5ad.

    {"ok": True, "path": p}
    {"ok": False, "reason": "no_provenance", "path": None}
    {"ok": False, "reason": "source_missing", "path": p}   # recorded but gone
    """
    meta_path = os.path.join(dataset_dir, "meta.json")
    try:
        with open(meta_path) as f:
            meta = json.load(f)
    except (OSError, ValueError):
        return {"ok": False, "reason": "no_provenance", "path": None}
    path = (meta.get("provenance") or {}).get("source_h5ad")
    if not path:
        return {"ok": False, "reason": "no_provenance", "path": None}
    store = (meta.get("provenance") or {}).get("source_spatialdata")
    if store:
        # A SpatialData store: its table is read through a copy, rebuilt when needed.
        from backend import spatialstore
        try:
            return {"ok": True, "path": spatialstore.materialize(
                store.get("path"), store.get("table"), store.get("coordinate_system"))}
        except spatialstore.StoreError:
            return {"ok": False, "reason": "source_missing", "path": path}
    if not os.path.isfile(path):
        return {"ok": False, "reason": "source_missing", "path": path}
    return {"ok": True, "path": path}


def resolve_atlas_section(meta: dict, section: Optional[str] = None) -> dict:
    """resolve_source_h5ad for one section of an atlas: the file the section
    was read from (meta.sections[].source_file) and, when that file held
    several sections, the section's rows in it (its `source_split`).

    Every answer names the atlas's sections and the one it is about, for a
    client to choose among: {"sections": [{section_id, label, n_cells}],
    "section", ...}. `section` None is the first. A SpatialData store is
    read through the .h5ad copy its import read (backend/spatialstore.py).
    Reasons as resolve_source_h5ad's, plus "unknown_section" and
    "open_failed" (the section's rows could not be found in the file)."""
    secs = [s for s in meta.get("sections") or [] if s.get("section_id")]
    out: dict = {"sections": [{"section_id": s["section_id"], "label": s.get("label") or s["section_id"],
                               "n_cells": s.get("n_cells")} for s in secs], "rows": None}
    if not secs:
        return {**out, "ok": False, "reason": "no_provenance", "path": None}
    pick = secs[0] if not section else next((s for s in secs if s["section_id"] == section), None)
    if pick is None:
        return {**out, "ok": False, "reason": "unknown_section", "path": None}
    out["section"] = pick["section_id"]
    src = pick.get("source_file")
    if not src:
        return {**out, "ok": False, "reason": "no_provenance", "path": None}
    path = src
    if os.path.isdir(src):
        from backend import spatialstore
        given = meta.get("schema_input") or {}
        store = next((f.get("store") for f in given.get("files") or []
                      if f.get("section_id") == pick["section_id"] and f.get("store")), None) or {}
        try:
            path = spatialstore.materialize(
                src, store.get("table") or given.get("table"),
                store.get("coordinate_system") or given.get("coordinate_system"))
        except spatialstore.StoreError:
            return {**out, "ok": False, "reason": "source_missing", "path": src}
    elif not os.path.isfile(src):
        return {**out, "ok": False, "reason": "source_missing", "path": src}
    split = pick.get("source_split")
    if split:
        out["split"] = split
        try:
            out["rows"] = section_rows(path, split)
        except Exception as exc:                            # noqa: BLE001
            return {**out, "ok": False, "reason": "open_failed", "path": path, "detail": str(exc)[:200]}
    return {**out, "ok": True, "path": path}


# =============================================================================
# h5ad-on-h5py primitives — the on-disk encoding this module reads directly.
#
# An AnnData .h5ad stores obs/var as an h5py Group with attrs `_index`
# (the index column's key) and `column-order` (the other columns, in
# DataFrame order); each column is either a plain Dataset (`encoding-type`
# "array"/"string-array"), a "categorical" Group ({categories, codes}, codes
# using -1 for missing), or a "nullable-integer"/"nullable-boolean" Group
# ({values, mask}, mask True meaning missing). X/layers/obsm entries are
# either a plain 2-D Dataset ("array") or a "csr_matrix"/"csc_matrix" Group
# ({data, indices, indptr}, attrs["shape"] = [n_obs, n_var] regardless of
# format). uns entries are scalars ("numeric-scalar"/"string"), 1-D arrays
# ("string-array"/"array"), or nested "dict" groups. This matches
# anndata's actual h5ad 0.1/0.2 writer output, not just its spec doc.
# =============================================================================
def _h5_decode(v):
    """bytes -> str (h5py hands back bytes for both vlen and fixed-width
    HDF5 string encodings); anything else passes through unchanged."""
    return v.decode("utf-8", "replace") if isinstance(v, bytes) else v


def _encoding_type(node) -> Optional[str]:
    v = node.attrs.get("encoding-type")
    return _h5_decode(v) if v is not None else None


def _index_key(group) -> str:
    v = group.attrs.get("_index", "_index")
    return _h5_decode(v) if v is not None else "_index"


def _column_order(group) -> list:
    order = group.attrs.get("column-order")
    idx_key = _index_key(group)
    if order is None:
        return [k for k in group.keys() if k != idx_key]
    return [_h5_decode(c) if isinstance(c, bytes) else str(c) for c in order]


def _index_values_node(idx_node):
    """The 1-D dataset holding an index's labels: the node itself, or its
    `values` dataset when the index is a {values, mask} group (see
    _NULLABLE_ENCODINGS)."""
    import h5py

    if isinstance(idx_node, h5py.Group):
        return idx_node.get("values")
    return idx_node


def _n_rows(group, index_key: str) -> int:
    idx = _index_values_node(group.get(index_key))
    return int(idx.shape[0]) if idx is not None else 0


def _bounded_labels(idx_node, n: int, rows=None) -> list:
    """First `n` index labels — bounded to exactly what a preview shows,
    never the full obs_names/var_names column (which itself can be millions
    of strings on an atlas-scale dataset). Of the rows `rows` (see
    _rows_slice) when given."""
    if n <= 0:
        return []
    values = _index_values_node(idx_node)
    if values is None:
        return [str(int(i)) for i in (rows[:n] if rows is not None else range(n))]
    return [_h5_decode(v) for v in _rows_slice(values, rows, 0, n).tolist()]


# =============================================================================
# One section of a file: an atlas built from one file split by an .obs column
# reads only that section's rows. `rows` is the ascending file rows of the
# section, or None for every row; every reader below takes it.
# =============================================================================
_SECTION_ROWS: dict = {}
_SECTION_ROWS_MAX = 8


def section_rows(h5ad_path: str, split: dict) -> np.ndarray:
    """The ascending rows of the cells whose `split["obs"]` is
    `split["value"]` (backend/atlas.py's own reading), kept for the last few
    files: a panel asks for one section many times."""
    import h5py

    from backend.atlas import _section_rows

    st = os.stat(h5ad_path)
    key = (os.path.realpath(h5ad_path), st.st_size, st.st_mtime_ns,
           str(split.get("obs")), str(split.get("value")))
    hit = _SECTION_ROWS.get(key)
    if hit is None:
        with h5py.File(h5ad_path, "r") as f:
            hit = np.asarray(_section_rows(f["obs"], split), dtype=np.int64)
        _SECTION_ROWS[key] = hit
        while len(_SECTION_ROWS) > _SECTION_ROWS_MAX:
            _SECTION_ROWS.pop(next(iter(_SECTION_ROWS)))
    return hit


def _rows_slice(ds, rows, start: int, stop: int, cols=None):
    """Positions start:stop along `ds`'s first axis: of its own rows, or of
    the subset `rows` when given — one window read where the subset is dense
    in it, else the rows themselves (h5py's point selection). `cols`, a
    slice, bounds a 2-D read's columns."""
    tail = () if cols is None else (cols,)
    if rows is None:
        return np.asarray(ds[(slice(start, stop),) + tail])
    sel = rows[start:stop]
    if not sel.size:
        return np.asarray(ds[(slice(0, 0),) + tail])
    a, b = int(sel[0]), int(sel[-1]) + 1
    if b - a <= 4 * sel.size:
        return np.asarray(ds[(slice(a, b),) + tail])[sel - a]
    return np.asarray(ds[(sel,) + tail])


def _n_first(ds, rows) -> int:
    """The length of `ds`'s first axis, or of the subset."""
    return int(rows.size) if rows is not None else int(ds.shape[0])


def _csr_rows_nnz(group, rows) -> int:
    """Stored values in the subset's rows of a CSR matrix: its indptr only."""
    ip = group["indptr"]
    a, b = int(rows[0]), int(rows[-1]) + 2
    if b - a <= 4 * rows.size + 2:
        w = np.asarray(ip[a:b], dtype=np.int64)
        return int((w[rows - a + 1] - w[rows - a]).sum())
    return int((np.asarray(ip[rows + 1], dtype=np.int64) - np.asarray(ip[rows], dtype=np.int64)).sum())


def _csr_row_windows(group, rows, max_rows: int):
    """(data, local row of each value) for the subset's rows of a CSR matrix,
    one window of at most `max_rows` consecutive file rows at a time, only
    windows that hold a subset row."""
    ip_ds, data_ds = group["indptr"], group["data"]
    keep = np.zeros(int(rows[-1]) + 1, dtype=bool)
    keep[rows] = True
    i = 0
    while i < rows.size:
        a = int(rows[i])
        b = min(int(rows[-1]) + 1, a + max_rows)
        ip = np.asarray(ip_ds[a:b + 1], dtype=np.int64)
        data = np.asarray(data_ds[int(ip[0]):int(ip[-1])])
        row_of = np.repeat(np.arange(a, b), np.diff(ip))
        yield data[keep[row_of]]
        i = int(np.searchsorted(rows, b, side="left"))


def _get_index_node(f, category: str):
    grp = f.get(category)
    if grp is None:
        return None
    return grp.get(_index_key(grp))


def _is_string_kind(dtype) -> bool:
    return dtype.kind in ("O", "S", "U")


# =============================================================================
# uns — the one category with no fixed shape, classified per entry
# =============================================================================
def _safe_scalar_h5(v):
    v = _h5_decode(v)
    if isinstance(v, (np.bool_,)):
        return bool(v)
    if isinstance(v, (np.integer,)):
        return int(v)
    if isinstance(v, (float, np.floating)):
        return _safe_float(v)
    if isinstance(v, str) and len(v) > 200:
        return v[:200] + "…"
    return v


def _describe_uns_entry_h5(name: str, node, limit: int = MAX_UNS_SAMPLE) -> dict:
    """Classifies `kind` and builds a bounded preview straight from h5py —
    a large dense array someone stashed in uns (e.g. a precomputed
    embedding) gets shape/dtype only, never its values, same "never
    densify" rule the rest of the panel follows for X/layers/obsm."""
    import h5py

    enc = _encoding_type(node)
    if isinstance(node, h5py.Group):
        if enc in _SPARSE_ENCODINGS:
            shape = [int(v) for v in node.attrs.get("shape", [])]
            data = node.get("data")
            return {"name": name, "kind": "array",
                    "preview": {"shape": shape, "dtype": str(data.dtype) if data is not None else ""}}
        keys = list(node.keys())
        return {"name": name, "kind": "dict",
                "preview": {"keys": [str(k) for k in keys[:limit]], "n_keys": len(keys)}}

    # A scalar encoding is trusted only on a scalar dataset: a file that tags
    # a large array "numeric-scalar"/"string" falls through to the bounded
    # list/array handling below instead of being read whole by node[()].
    is_scalar_ds = getattr(node, "shape", None) == ()
    if enc == "numeric-scalar" and is_scalar_ds:
        try:
            return {"name": name, "kind": "scalar", "preview": _safe_scalar_h5(node[()])}
        except Exception:
            return {"name": name, "kind": "scalar", "preview": None}
    if enc == "string" and is_scalar_ds:
        try:
            return {"name": name, "kind": "scalar", "preview": _safe_scalar_h5(node[()])}
        except Exception:
            return {"name": name, "kind": "scalar", "preview": None}
    if enc == "string-array":
        n = int(node.shape[0]) if node.shape else 0
        items = [_h5_decode(x) for x in node[:limit].tolist()] if n else []
        return {"name": name, "kind": "list", "preview": {"items": items, "n_items": n}}

    shape = node.shape
    # h5ad round-trips a short Python list into a 1-D numpy array — still a
    # "list" in spirit (small, flat, scalar entries), so it gets the same
    # bounded item preview as a real list rather than being reduced to a bare
    # shape/dtype line, which is reserved for genuinely array-like content.
    if len(shape) <= 1 and (shape[0] if shape else 0) <= 64:
        n = shape[0] if shape else 0
        try:
            items = node[:n].tolist() if n else []
        except Exception:
            items = []
        safe_items = [_safe_scalar_h5(x) for x in items[:limit]]
        return {"name": name, "kind": "list", "preview": {"items": safe_items, "n_items": len(items)}}
    return {"name": name, "kind": "array",
            "preview": {"shape": [int(v) for v in shape], "dtype": str(node.dtype)}}


# =============================================================================
# Structure — header-only reads across the whole 9-category shape
# =============================================================================
def _describe_column_structure(name: str, node) -> dict:
    """ONLY facts readable from HDF5 headers/attrs, or a `categories` list
    whose size is the column's cardinality by construction (not a function of
    row count) — never a per-cell nunique/value_counts/missing-count/min/max/
    mean. Those move to get_stats(), computed only on explicit request."""
    import h5py

    enc = _encoding_type(node)
    if isinstance(node, h5py.Group) and enc == "categorical":
        cats, codes = node.get("categories"), node.get("codes")
        return {
            "name": name, "dtype": "category",
            "is_categorical_like": True, "is_numeric": False,
            "cardinality": int(cats.shape[0]) if cats is not None else 0,
            "n_total": int(codes.shape[0]) if codes is not None else 0,
        }
    if isinstance(node, h5py.Group) and enc in _NULLABLE_ENCODINGS:
        values = node.get("values")
        dtype = values.dtype if values is not None else np.dtype("float64")
        return {
            "name": name, "dtype": "str" if _is_string_kind(dtype) else str(dtype),
            "is_categorical_like": False, "is_numeric": dtype.kind in "iuf",
            "nullable": True,
            "n_total": int(values.shape[0]) if values is not None else 0,
        }
    kind = node.dtype.kind
    if kind == "b":
        dtype_label = "bool"
    elif _is_string_kind(node.dtype):
        dtype_label = "str"
    else:
        dtype_label = str(node.dtype)
    return {
        "name": name, "dtype": dtype_label,
        "is_categorical_like": False, "is_numeric": kind in "iuf",
        "n_total": int(node.shape[0]),
    }


def _list_columns_h5(group) -> dict:
    if group is None:
        return {"count": 0, "entries": [], "truncated": False}
    names = _column_order(group)
    total = len(names)
    limited = names[:MAX_LIST_ENTRIES]
    entries = []
    for n in limited:
        node = group.get(n)
        if node is None:
            entries.append({"name": n, "available": False, "error": "missing"})
            continue
        try:
            entries.append(_describe_column_structure(n, node))
        except Exception as exc:
            entries.append({"name": n, "available": False, "error": str(exc)[:200]})
    return {"count": total, "entries": entries, "truncated": total > len(limited)}


def _describe_matrixlike_structure(node) -> dict:
    import h5py

    enc = _encoding_type(node)
    if isinstance(node, h5py.Group) and enc in _SPARSE_ENCODINGS:
        shape = [int(v) for v in node.attrs.get("shape", [])]
        data = node.get("data")
        return {
            "shape": shape, "dtype": str(data.dtype) if data is not None else "",
            "sparse": True, "sparse_format": enc.replace("_matrix", ""),
            "nnz": int(data.shape[0]) if data is not None else 0,
        }
    return {"shape": [int(v) for v in node.shape], "dtype": str(node.dtype), "sparse": False}


def _describe_X_structure(f) -> dict:
    node = f.get("X")
    if node is None:
        return {"available": False}
    try:
        out = _describe_matrixlike_structure(node)
        out["available"] = True
        return out
    except Exception as exc:
        return {"available": False, "error": str(exc)[:200]}


def _describe_obsm_structure(name: str, node) -> dict:
    d = _describe_matrixlike_structure(node)
    out = {"name": name, "shape": d["shape"], "dtype": d["dtype"], "ndim": len(d["shape"])}
    if d["sparse"]:
        out["sparse"] = True
        out["sparse_format"] = d["sparse_format"]
        out["nnz"] = d["nnz"]
    return out


def _describe_layer_structure(name: str, node) -> dict:
    d = _describe_matrixlike_structure(node)
    out = {"name": name, "shape": d["shape"], "dtype": d["dtype"], "sparse": d["sparse"]}
    if d["sparse"]:
        out["sparse_format"] = d["sparse_format"]
        out["nnz"] = d["nnz"]
    return out


def _list_group_h5(group, describe_fn: Callable[[str, Any], dict]) -> dict:
    if group is None:
        return {"count": 0, "entries": [], "truncated": False}
    names = list(group.keys())
    total = len(names)
    limited = names[:MAX_LIST_ENTRIES]
    entries = []
    for n in limited:
        try:
            entries.append(describe_fn(n, group[n]))
        except Exception as exc:
            entries.append({"name": n, "available": False, "error": str(exc)[:200]})
    return {"count": total, "entries": entries, "truncated": total > len(limited)}


def _section_structure(f, out: dict, rows) -> dict:
    """A file's structure as the subset `rows` sees it: every size along the
    cell axis is the subset's, and a CSR matrix's stored values are counted
    over its rows (its indptr only). A CSC matrix's count would need every
    stored value read, so it is left out."""
    n = int(rows.size)
    out["n_cells"] = n
    cats = out["categories"]

    def resize(d, node):
        if not d or not d.get("shape"):
            return
        d["shape"] = [n] + list(d["shape"][1:])
        if d.get("sparse"):
            if d.get("sparse_format") == "csr" and node is not None:
                d["nnz"] = _csr_rows_nnz(node, rows)
            else:
                d.pop("nnz", None)

    if cats["X"].get("available"):
        resize(cats["X"], f.get("X"))
    for e in cats["obs"]["entries"]:
        if "n_total" in e:
            e["n_total"] = n
    for cat in ("obsm", "layers"):
        grp = f.get(cat)
        for e in cats[cat]["entries"]:
            resize(e, grp.get(e["name"]) if grp is not None and e.get("name") else None)
    return out


def get_structure(h5ad_path: str, rows=None) -> dict:
    """Lightweight, h5py-only structural listing — dtypes/shapes/counts/
    encoding from HDF5 headers, never `anndata.read_h5ad()`/`read_lazy()`
    and never a per-cell/per-column read. See module docstring. Of one
    section's rows when `rows` is given (_section_structure)."""
    import h5py

    with h5py.File(h5ad_path, "r") as f:
        obs_grp, var_grp = f.get("obs"), f.get("var")
        n_cells = _n_rows(obs_grp, _index_key(obs_grp)) if obs_grp is not None else 0
        n_genes = _n_rows(var_grp, _index_key(var_grp)) if var_grp is not None else 0

        x_desc = _describe_X_structure(f)
        if not obs_grp and not var_grp and x_desc.get("available"):
            n_cells, n_genes = x_desc["shape"]  # obs/var absent — fall back to X's own shape

        categories = {
            "X": x_desc,
            "obs": _list_columns_h5(obs_grp),
            "var": _list_columns_h5(var_grp),
            "obsm": _list_group_h5(f.get("obsm"), _describe_obsm_structure),
            "layers": _list_group_h5(f.get("layers"), _describe_layer_structure),
            "uns": _list_group_h5(f.get("uns"), _describe_uns_entry_h5),
        }
        # Presence/emptiness only — see module docstring.
        for cat in ("varm", "obsp", "varp"):
            g = f.get(cat)
            keys = list(g.keys()) if isinstance(g, h5py.Group) else []
            categories[cat] = {"count": len(keys), "entries": [], "detail_available": False}

        out = {"n_cells": int(n_cells), "n_genes": int(n_genes), "categories": categories}
        return _section_structure(f, out, rows) if rows is not None else out


# =============================================================================
# Preview — bounded, per-category dispatch (allowlisted, re-checked live)
# =============================================================================
def _preview_dense_h5(node, row_labels: list, col_labels: list, rn: int, cn: int, rows=None) -> dict:
    n_rows, n_cols = _n_first(node, rows), node.shape[1]
    sub = _rows_slice(node, rows, 0, rn, slice(0, cn))
    is_int = np.issubdtype(sub.dtype, np.integer)
    values = [[int(v) if is_int else _safe_float(v) for v in row] for row in sub.tolist()]
    return {
        "kind": "matrix", "shape": [int(n_rows), int(n_cols)], "dtype": str(node.dtype),
        "sparse": False,
        "sample": {"row_labels": row_labels, "col_labels": col_labels, "values": values},
        "clipped": {"rows": rn < n_rows, "cols": cn < n_cols},
    }


def _preview_sparse_h5(group, sparse_format: str, row_labels: list, col_labels: list,
                        rn: int, cn: int, rows=None) -> dict:
    """CSR/CSC bounded preview — only `indptr[:rn+1]` (or `[:cn+1]`) plus the
    slice of `indices`/`data` those entries actually span gets read, never
    the full nnz. Of the subset `rows` when given: a CSR reads each of its
    first rn rows' own slice; a CSC keeps, from its first cn columns, the
    values those rows hold."""
    shape = [int(v) for v in group.attrs.get("shape", [])]
    n_rows, n_cols = shape
    data_ds = group["data"]
    dtype = data_ds.dtype
    out = np.zeros((rn, cn), dtype=dtype)
    indptr_ds = group["indptr"]
    if sparse_format == "csr" and rows is not None:
        for i, r in enumerate(rows[:rn].tolist()):
            a, b = (int(v) for v in indptr_ds[r:r + 2])
            row_idx, row_dat = np.asarray(group["indices"][a:b]), np.asarray(data_ds[a:b])
            mask = row_idx < cn
            out[i, row_idx[mask]] = row_dat[mask]
    elif sparse_format == "csr":
        indptr = np.asarray(indptr_ds[: rn + 1]) if rn else np.zeros(1, dtype=np.int64)
        start, end = int(indptr[0]), int(indptr[-1])
        indices = np.asarray(group["indices"][start:end])
        data = np.asarray(data_ds[start:end])
        local = indptr - start
        for i in range(rn):
            a, b = int(local[i]), int(local[i + 1])
            row_idx, row_dat = indices[a:b], data[a:b]
            mask = row_idx < cn
            out[i, row_idx[mask]] = row_dat[mask]
    else:  # csc
        indptr = np.asarray(indptr_ds[: cn + 1]) if cn else np.zeros(1, dtype=np.int64)
        start, end = int(indptr[0]), int(indptr[-1])
        indices = np.asarray(group["indices"][start:end])
        data = np.asarray(data_ds[start:end])
        local = indptr - start
        want = rows[:rn] if rows is not None else None
        for j in range(cn):
            a, b = int(local[j]), int(local[j + 1])
            col_idx, col_dat = indices[a:b], data[a:b]
            if want is None:
                mask = col_idx < rn
                out[col_idx[mask], j] = col_dat[mask]
            elif want.size:
                pos = np.searchsorted(want, col_idx)
                hit = (pos < want.size) & (want[np.minimum(pos, want.size - 1)] == col_idx)
                out[pos[hit], j] = col_dat[hit]
    is_int = np.issubdtype(out.dtype, np.integer)
    values = [[int(v) if is_int else _safe_float(v) for v in row] for row in out.tolist()]
    n_sel = n_rows if rows is None else int(rows.size)
    res = {
        "kind": "matrix", "shape": [int(n_sel), int(n_cols)], "dtype": str(dtype),
        "sparse": True,
        "sample": {"row_labels": row_labels, "col_labels": col_labels, "values": values},
        "clipped": {"rows": rn < n_sel, "cols": cn < n_cols},
    }
    if rows is None:
        res["nnz"] = int(data_ds.shape[0])
    elif sparse_format == "csr":
        res["nnz"] = _csr_rows_nnz(group, rows)
    return res


def _preview_matrixlike_bounded(node, obs_idx_node, var_idx_node, limit: int, rows=None) -> dict:
    import h5py

    enc = _encoding_type(node)
    if isinstance(node, h5py.Group) and enc in _SPARSE_ENCODINGS:
        n_rows, n_cols = [int(v) for v in node.attrs.get("shape", [])]
        if rows is not None:
            n_rows = int(rows.size)
        rn = min(int(limit), MAX_PREVIEW_ROWS, n_rows)
        cn = min(int(limit), MAX_PREVIEW_COLS, n_cols)
        return _preview_sparse_h5(node, enc.replace("_matrix", ""),
                                   _bounded_labels(obs_idx_node, rn, rows),
                                   _bounded_labels(var_idx_node, cn), rn, cn, rows)
    n_rows, n_cols = _n_first(node, rows), node.shape[1]
    rn = min(int(limit), MAX_PREVIEW_ROWS, int(n_rows))
    cn = min(int(limit), MAX_PREVIEW_COLS, int(n_cols))
    return _preview_dense_h5(node, _bounded_labels(obs_idx_node, rn, rows),
                              _bounded_labels(var_idx_node, cn), rn, cn, rows)


def _preview_obsm_bounded(node, obs_idx_node, limit: int, rows=None) -> dict:
    import h5py

    enc = _encoding_type(node)
    if isinstance(node, h5py.Group) and enc in _SPARSE_ENCODINGS:
        n_rows, n_cols = [int(v) for v in node.attrs.get("shape", [])]
        if rows is not None:
            n_rows = int(rows.size)
        rn = min(int(limit), MAX_PREVIEW_ROWS, n_rows)
        cn = min(int(limit), MAX_PREVIEW_COLS, n_cols)
        out = _preview_sparse_h5(node, enc.replace("_matrix", ""),
                                  _bounded_labels(obs_idx_node, rn, rows),
                                  [str(i) for i in range(cn)], rn, cn, rows)
        out["kind"] = "array"
        return out
    if getattr(node, "ndim", 2) != 2:
        # Rare (e.g. a 3-D obsm blob) — report shape/dtype only, no densify.
        shape = [int(v) for v in node.shape]
        if rows is not None and shape:
            shape[0] = int(rows.size)
        return {"kind": "array", "shape": shape, "dtype": str(node.dtype),
                "sample": None, "clipped": {"rows": False, "cols": False},
                "note": "only 2-D obsm entries are sampled in this version"}
    n_rows, n_cols = _n_first(node, rows), node.shape[1]
    rn = min(int(limit), MAX_PREVIEW_ROWS, int(n_rows))
    cn = min(int(limit), MAX_PREVIEW_COLS, int(n_cols))
    out = _preview_dense_h5(node, _bounded_labels(obs_idx_node, rn, rows),
                             [str(i) for i in range(cn)], rn, cn, rows)
    out["kind"] = "array"
    return out


def _preview_column_h5(name: str, node_or_group, idx_node, limit: int, rows=None) -> dict:
    import h5py

    enc = _encoding_type(node_or_group)
    cardinality = None
    nullable = False

    if isinstance(node_or_group, h5py.Group) and enc == "categorical":
        cats_ds, codes_ds = node_or_group["categories"], node_or_group["codes"]
        n_total = _n_first(codes_ds, rows)
        rn = min(int(limit), MAX_PREVIEW_ROWS, n_total)
        codes = _rows_slice(codes_ds, rows, 0, rn).tolist()
        cardinality = int(cats_ds.shape[0])
        # Decode only the categories these rows use — never the whole
        # categories array, which for an ID-like categorical column can be as
        # long as the column itself.
        used = sorted({int(c) for c in codes if 0 <= c < cardinality})
        lut = dict(zip(used, (_h5_decode(v) for v in cats_ds[used].tolist()))) if used else {}
        head = [lut.get(int(c)) for c in codes]
        dtype_label, is_numeric, is_cat = "category", False, True

    elif isinstance(node_or_group, h5py.Group) and enc in _NULLABLE_ENCODINGS:
        values_ds, mask_ds = node_or_group["values"], node_or_group["mask"]
        n_total = _n_first(values_ds, rows)
        rn = min(int(limit), MAX_PREVIEW_ROWS, n_total)
        raw = _rows_slice(values_ds, rows, 0, rn).tolist()
        mask = _rows_slice(mask_ds, rows, 0, rn).tolist()
        kind = values_ds.dtype.kind
        if _is_string_kind(values_ds.dtype):
            head = [None if m else _h5_decode(v) for v, m in zip(raw, mask)]
        elif kind == "b":
            head = [None if m else bool(v) for v, m in zip(raw, mask)]
        elif kind in "iu":
            head = [None if m else int(v) for v, m in zip(raw, mask)]
        else:
            head = [None if m else _safe_float(v) for v, m in zip(raw, mask)]
        dtype_label = "str" if _is_string_kind(values_ds.dtype) else str(values_ds.dtype)
        is_numeric, is_cat = kind in "iuf", False
        nullable = True

    else:
        node = node_or_group
        n_total = _n_first(node, rows)
        rn = min(int(limit), MAX_PREVIEW_ROWS, n_total)
        raw = _rows_slice(node, rows, 0, rn)
        kind = node.dtype.kind
        if _is_string_kind(node.dtype):
            head = [_h5_decode(v) for v in raw.tolist()]
            dtype_label, is_numeric = "str", False
        elif kind == "b":
            head = [bool(v) for v in raw.tolist()]
            dtype_label, is_numeric = "bool", False
        elif kind in "iu":
            head = [int(v) for v in raw.tolist()]
            dtype_label, is_numeric = str(node.dtype), True
        else:
            head = [_safe_float(v) for v in raw.tolist()]
            dtype_label, is_numeric = str(node.dtype), True
        is_cat = False

    out = {
        "kind": "column", "name": name, "dtype": dtype_label,
        "is_categorical_like": is_cat, "is_numeric": is_numeric, "nullable": nullable,
        "n_total": n_total, "head": head,
        "head_row_labels": _bounded_labels(idx_node, len(head), rows),
    }
    # The categories a column defines, which the panel shows as its distinct
    # values: for one section of a shared file they are the file's, so the
    # section's own count is left to its statistics.
    if cardinality is not None and rows is None:
        out["cardinality"] = cardinality
    return out


def get_preview(h5ad_path: str, category: str, key: Optional[str] = None,
                 limit: int = 10, rows=None) -> dict:
    """category in {"X","obs","var","obsm","layers","uns"} — varm/obsp/varp
    raise ValueError (not offered). Unknown key -> KeyError.
    `limit` is clamped server-side regardless of what the client sent.

    Category dispatch is an explicit allowlist re-checked against the LIVE
    h5py file on every call (never a forged/stale path reaching an
    unintended group), so a stale client-side structure listing can never
    steer a read outside what THIS call independently validates. Every read
    below is bounded to `limit`/MAX_PREVIEW_* — see module docstring."""
    if category not in _PREVIEWABLE:
        raise ValueError(f"preview not available for category {category!r}")
    limit = max(1, min(int(limit or 10), MAX_PREVIEW_ROWS))

    import h5py

    with h5py.File(h5ad_path, "r") as f:
        if category == "X":
            node = f.get("X")
            if node is None:
                raise KeyError("no X in this AnnData")
            return _preview_matrixlike_bounded(
                node, _get_index_node(f, "obs"), _get_index_node(f, "var"), limit, rows)

        if category in ("obs", "var"):
            grp = f.get(category)
            idx_key = _index_key(grp) if grp is not None else "_index"
            if grp is None or not key or key == idx_key or key not in grp:
                raise KeyError(f"unknown {category} column {key!r}")
            return _preview_column_h5(key, grp[key], grp.get(idx_key), limit,
                                      rows if category == "obs" else None)

        if category == "obsm":
            grp = f.get("obsm")
            if grp is None or not key or key not in grp:
                raise KeyError(f"unknown obsm key {key!r}")
            return _preview_obsm_bounded(grp[key], _get_index_node(f, "obs"), limit, rows)

        if category == "layers":
            grp = f.get("layers")
            if grp is None or not key or key not in grp:
                raise KeyError(f"unknown layer {key!r}")
            return _preview_matrixlike_bounded(
                grp[key], _get_index_node(f, "obs"), _get_index_node(f, "var"), limit, rows)

        # category == "uns" (only remaining allowlisted value)
        grp = f.get("uns")
        if grp is None or not key or key not in grp:
            raise KeyError(f"unknown uns key {key!r}")
        return _describe_uns_entry_h5(key, grp[key], limit=MAX_UNS_SAMPLE)


# =============================================================================
# Wizard preview — the same bounded reads, for a file still inside the upload
# wizard (no converted dataset yet). Called by serve.py's
# /api/wizard/adata_preview, whose path comes from the wizard's own trusted
# upload/source resolution. Everything below is a THIN layer over get_preview
# and the bounded primitives above — no second reader, no second format.
# =============================================================================
# Explicit allowlist. "obs_names"/"var_names" are the indexes (get_preview
# deliberately does not treat them as ordinary columns); "raw.X" is a fixed,
# explicit route — never a parsed HDF5 path; varm/obsp/varp get header-only
# structure (no data sample).
WIZARD_PREVIEW_CATEGORIES = ("obs_names", "var_names", "X", "raw.X", "obs", "var",
                             "obsm", "layers", "uns", "varm", "obsp", "varp")
_WIZARD_KEYED = ("obs", "var", "obsm", "layers", "uns", "varm", "obsp", "varp")
_WIZARD_STRUCTURE_ONLY = ("varm", "obsp", "varp")


def _direct_child(group, key) -> bool:
    """True only for an existing DIRECT child of `group`. h5py's own
    `key in group` also accepts nested paths ("spatial/s1/images"), absolute
    paths ("/X") and dot segments — none of which may reach a read here."""
    import h5py

    return (isinstance(group, h5py.Group) and isinstance(key, str) and key != ""
            and "/" not in key and key not in (".", "..") and key in set(group.keys()))


def _preview_index_h5(f, category: str, limit: int) -> dict:
    """obs_names / var_names: the total count plus the first `limit` labels —
    only that slice of the index is read, never the whole index."""
    grp = f.get(category)
    if grp is None:
        raise KeyError(f"no {category} in this AnnData")
    idx_key = _index_key(grp)
    idx_node = grp.get(idx_key)
    values = _index_values_node(idx_node)
    if values is None:
        raise KeyError(f"no index stored for {category}")
    n_total = int(values.shape[0])
    rn = min(int(limit), MAX_PREVIEW_ROWS, n_total)
    dtype = values.dtype
    return {
        "kind": "index", "name": f"{category}_names", "n_total": n_total,
        "dtype": "str" if _is_string_kind(dtype) else str(dtype),
        "head": [str(v) for v in _bounded_labels(idx_node, rn)],
    }


def _dataframe_entry_structure(node, category: str, key: str) -> dict:
    """A DataFrame-backed obsm/varm/obsp/varp entry (an h5 group with
    encoding-type "dataframe", e.g. a protein panel stored with its column
    names): its row count and column names, read from the index length and
    the column-order attribute only — no column values are sampled."""
    cols = _column_order(node)
    return {
        "kind": "structure", "name": key, "category": category,
        "shape": [_n_rows(node, _index_key(node)), len(cols)], "dtype": "DataFrame",
        "sparse": False, "storage": "DataFrame",
        "columns": [str(c) for c in cols[:MAX_PREVIEW_COLS]], "n_columns": len(cols),
        "note": "DataFrame-backed entry — its shape and column names are shown; no values are sampled.",
    }


def get_wizard_preview(h5ad_path: str, category: str, key: Optional[str] = None,
                       limit: int = 10) -> dict:
    """Bounded preview for one AnnData entry of a wizard upload.

    category ∈ WIZARD_PREVIEW_CATEGORIES (anything else → ValueError);
    for keyed categories `key` must be a DIRECT child of that container in the
    live file (anything else → KeyError). `limit` is clamped server-side to
    [1, MAX_PREVIEW_ROWS] rows; matrices are also capped at MAX_PREVIEW_COLS
    columns. Never reads a full matrix, column or index; never computes
    statistics. A missing/unreadable file → FileNotFoundError/OSError (the
    route answers those with an "unavailable" response)."""
    if category not in WIZARD_PREVIEW_CATEGORIES:
        raise ValueError(f"preview not available for category {category!r}")
    try:
        limit = int(limit if limit is not None else 10)
    except (TypeError, ValueError, OverflowError):   # OverflowError: JSON `Infinity`
        limit = 10
    limit = max(1, min(limit, MAX_PREVIEW_ROWS))
    if not os.path.isfile(h5ad_path):
        raise FileNotFoundError(h5ad_path)

    import h5py

    with h5py.File(h5ad_path, "r") as f:
        if category in ("obs_names", "var_names"):
            return _preview_index_h5(f, category[:3], limit)

        if category == "raw.X":
            raw = f.get("raw")
            if not isinstance(raw, h5py.Group) or not _direct_child(raw, "X"):
                raise KeyError("no raw.X in this AnnData")
            raw_var = raw.get("var")
            raw_var_idx = raw_var.get(_index_key(raw_var)) if isinstance(raw_var, h5py.Group) else None
            out = _preview_matrixlike_bounded(raw["X"], _get_index_node(f, "obs"), raw_var_idx, limit)
            out["name"] = "raw.X"
            return out

        if category in _WIZARD_KEYED:
            if key is None or not _direct_child(f.get(category), key):
                raise KeyError(f"unknown {category} key {key!r}")
            if category in ("obs", "var") and key == _index_key(f[category]):
                raise KeyError(f"{key!r} is the {category} index — use {category}_names")

        if category in ("obsm", "varm", "obsp", "varp"):
            node = f[category][key]
            if isinstance(node, h5py.Group) and _encoding_type(node) == "dataframe":
                return _dataframe_entry_structure(node, category, key)

        if category in _WIZARD_STRUCTURE_ONLY:
            node = f[category][key]
            d = _describe_matrixlike_structure(node)
            d.update({"kind": "structure", "name": key, "category": category,
                      "note": "Structural metadata only — no data sample is read for this container."})
            return d

    # X / obs / var / obsm / layers / uns: exactly the QC preview's own reads
    # (key already validated as a direct child above).
    return get_preview(h5ad_path, category, key, limit)


# =============================================================================
# Statistics — the one operation that reads an entire field, gated behind an
# explicit user click ("Calculate statistics"), never triggered by opening
# the explorer, a preview, or a dataset switch. Every scan below is chunked
# with running aggregates — see module docstring for the memory contract.
# =============================================================================
def _stats_numeric_column_h5(node, rows=None) -> dict:
    n = _n_first(node, rows)
    n_missing = 0
    n_valid = 0
    mn = mx = None
    total = 0.0
    for start in range(0, n, STATS_CHUNK_ELEMENTS):
        chunk = np.asarray(_rows_slice(node, rows, start, start + STATS_CHUNK_ELEMENTS), dtype=np.float64)
        finite = np.isfinite(chunk)
        n_missing += int((~finite).sum())
        vals = chunk[finite]
        if vals.size:
            n_valid += vals.size
            cmin, cmax = float(vals.min()), float(vals.max())
            mn = cmin if mn is None else min(mn, cmin)
            mx = cmax if mx is None else max(mx, cmax)
            total += float(vals.sum())
    return {"kind": "numeric_column", "count": n, "n_missing": n_missing,
            "min": mn, "max": mx, "mean": (total / n_valid) if n_valid else None}


def _stats_nullable_numeric_h5(values_ds, mask_ds, rows=None) -> dict:
    n = _n_first(values_ds, rows)
    n_missing = 0
    n_valid = 0
    mn = mx = None
    total = 0.0
    for start in range(0, n, STATS_CHUNK_ELEMENTS):
        end = start + STATS_CHUNK_ELEMENTS
        vals = np.asarray(_rows_slice(values_ds, rows, start, end), dtype=np.float64)
        mask = np.asarray(_rows_slice(mask_ds, rows, start, end), dtype=bool)     # True = missing
        n_missing += int(mask.sum())
        present = vals[~mask]
        if present.size:
            n_valid += present.size
            cmin, cmax = float(present.min()), float(present.max())
            mn = cmin if mn is None else min(mn, cmin)
            mx = cmax if mx is None else max(mx, cmax)
            total += float(present.sum())
    return {"kind": "numeric_column", "count": n, "n_missing": n_missing,
            "min": mn, "max": mx, "mean": (total / n_valid) if n_valid else None}


def _stats_bool_column_h5(node, rows=None) -> dict:
    n = _n_first(node, rows)
    counts = np.zeros(2, dtype=np.int64)
    for start in range(0, n, STATS_CHUNK_ELEMENTS):
        chunk = np.asarray(_rows_slice(node, rows, start, start + STATS_CHUNK_ELEMENTS), dtype=bool)
        counts[1] += int(chunk.sum())
        counts[0] += chunk.size - int(chunk.sum())
    top = sorted([["false", int(counts[0])], ["true", int(counts[1])]], key=lambda kv: -kv[1])
    top = [kv for kv in top if kv[1] > 0]
    return {"kind": "categorical_column", "count": n, "n_missing": 0,
            "n_distinct": int((counts > 0).sum()), "top_values": top}


def _stats_nullable_bool_h5(values_ds, mask_ds, rows=None) -> dict:
    n = _n_first(values_ds, rows)
    counts = np.zeros(2, dtype=np.int64)
    n_missing = 0
    for start in range(0, n, STATS_CHUNK_ELEMENTS):
        end = start + STATS_CHUNK_ELEMENTS
        vals = np.asarray(_rows_slice(values_ds, rows, start, end), dtype=bool)
        mask = np.asarray(_rows_slice(mask_ds, rows, start, end), dtype=bool)
        n_missing += int(mask.sum())
        present = vals[~mask]
        counts[1] += int(present.sum())
        counts[0] += present.size - int(present.sum())
    top = sorted([["false", int(counts[0])], ["true", int(counts[1])]], key=lambda kv: -kv[1])
    top = [kv for kv in top if kv[1] > 0]
    return {"kind": "categorical_column", "count": n, "n_missing": n_missing,
            "n_distinct": int((counts > 0).sum()), "top_values": top}


def _stats_categorical_h5(cats_ds, codes_ds, rows=None) -> dict:
    """Per-code counts via chunked `np.bincount` — accumulates one
    n_categories-length int array (bounded by cardinality, not row count),
    never the decoded per-cell label column."""
    n_cats = int(cats_ds.shape[0])
    n = _n_first(codes_ds, rows)
    counts = np.zeros(max(n_cats, 1), dtype=np.int64)
    n_missing = 0
    for start in range(0, n, STATS_CHUNK_ELEMENTS):
        codes = _rows_slice(codes_ds, rows, start, start + STATS_CHUNK_ELEMENTS)
        neg = codes < 0
        n_missing += int(neg.sum())
        valid = codes[~neg]
        if valid.size:
            counts += np.bincount(valid, minlength=n_cats)[:n_cats]
    cats = [_h5_decode(v) for v in cats_ds[:].tolist()]
    order = np.argsort(-counts)[:STATS_TOP_N]
    top_values = [[cats[i], int(counts[i])] for i in order if counts[i] > 0]
    return {"kind": "categorical_column", "count": n, "n_missing": n_missing,
            "n_distinct": int((counts > 0).sum()), "top_values": top_values}


def _stats_text_column_h5(node, rows=None) -> dict:
    """Free-text/object column with no categorical encoding — a chunked
    `Counter` (one dataset chunk resident at a time; the counter itself
    scales with DISTINCT values, which is what "n_distinct" asks for)."""
    n = _n_first(node, rows)
    counter: Counter = Counter()
    n_missing = 0
    for start in range(0, n, STATS_CHUNK_ELEMENTS):
        raw = _rows_slice(node, rows, start, start + STATS_CHUNK_ELEMENTS)
        for v in raw.tolist():
            s = _h5_decode(v)
            if s is None or (isinstance(s, float) and not np.isfinite(s)):
                n_missing += 1
                continue
            counter[s] += 1
    return {"kind": "categorical_column", "count": n, "n_missing": n_missing,
            "n_distinct": len(counter),
            "top_values": [[k, c] for k, c in counter.most_common(STATS_TOP_N)]}


def _stats_text_column_nullable_h5(values_ds, mask_ds, rows=None) -> dict:
    n = _n_first(values_ds, rows)
    counter: Counter = Counter()
    n_missing = 0
    for start in range(0, n, STATS_CHUNK_ELEMENTS):
        end = start + STATS_CHUNK_ELEMENTS
        vals = _rows_slice(values_ds, rows, start, end).tolist()
        mask = _rows_slice(mask_ds, rows, start, end).tolist()
        for v, m in zip(vals, mask):
            if m:
                n_missing += 1
                continue
            counter[_h5_decode(v)] += 1
    return {"kind": "categorical_column", "count": n, "n_missing": n_missing,
            "n_distinct": len(counter),
            "top_values": [[k, c] for k, c in counter.most_common(STATS_TOP_N)]}


def _stats_dense_matrix_h5(node, rows=None) -> dict:
    """NaN/±Inf-aware like _stats_numeric_column_h5 — a dense obsm/layers
    entry can genuinely be partial (e.g. a UMAP that only covers a subset
    of cells, the same case introspect.py's _describe_obsm docstring notes
    for its own nanmin/nanmax use), so a chunk's `.min()`/`.max()`/`.sum()`
    must skip those cells rather than propagating NaN into the whole
    result. A NaN cell counts toward neither n_nonzero (it is not a real
    nonzero MEASUREMENT) nor the mean's denominator (unlike a sparse
    matrix's structural zero, which is a genuine value, NaN represents a
    genuinely MISSING one)."""
    n_rows, n_cols = _n_first(node, rows), node.shape[1]
    total_cells = int(n_rows) * int(n_cols)
    nnz = 0
    n_finite = 0
    mn = mx = None
    total = 0.0
    for start in range(0, n_rows, STATS_CHUNK_ROWS):
        chunk = np.asarray(_rows_slice(node, rows, start, start + STATS_CHUNK_ROWS), dtype=np.float64)
        if chunk.size:
            finite = np.isfinite(chunk)
            vals = chunk[finite]
            if vals.size:
                n_finite += vals.size
                nnz += int((vals != 0).sum())
                cmin, cmax = float(vals.min()), float(vals.max())
                mn = cmin if mn is None else min(mn, cmin)
                mx = cmax if mx is None else max(mx, cmax)
                total += float(vals.sum())
    return {
        "kind": "matrix", "shape": [int(n_rows), int(n_cols)], "dtype": str(node.dtype),
        "sparse": False, "n_nonzero": nnz,
        "frac_nonzero": (nnz / total_cells) if total_cells else None,
        "min": mn, "max": mx, "mean": (total / n_finite) if n_finite else None,
    }


def _sparse_value_chunks(group, sparse_format: str, rows=None):
    """The stored values of a sparse matrix in bounded chunks: all of them, or
    those of the subset `rows`."""
    data_ds = group["data"]
    nnz = int(data_ds.shape[0])
    if rows is None:
        for start in range(0, nnz, STATS_CHUNK_ELEMENTS):
            yield data_ds[start:start + STATS_CHUNK_ELEMENTS]
        return
    if sparse_format == "csr":
        yield from _csr_row_windows(group, rows, STATS_CHUNK_ROWS)
        return
    keep = np.zeros(int(rows[-1]) + 1, dtype=bool)
    keep[rows] = True
    idx_ds = group["indices"]
    for start in range(0, nnz, STATS_CHUNK_ELEMENTS):
        idx = np.asarray(idx_ds[start:start + STATS_CHUNK_ELEMENTS], dtype=np.int64)
        hit = idx < keep.size
        hit[hit] = keep[idx[hit]]
        yield np.asarray(data_ds[start:start + STATS_CHUNK_ELEMENTS])[hit]


def _stats_sparse_matrix_h5(group, sparse_format: str, rows=None) -> dict:
    """Chunks straight over `data` (already just the stored nonzeros, so its
    size is bounded by nnz, not shape[0]×shape[1]) — a matrix that is mostly
    zero costs proportionally little to scan this way. Of the subset `rows`
    when given: a CSR's windows of consecutive rows that hold one of them, a
    CSC's values whose row is one of them."""
    shape = [int(v) for v in group.attrs.get("shape", [])]
    n_rows, n_cols = shape
    if rows is not None:
        n_rows = int(rows.size)
    total_cells = int(n_rows) * int(n_cols)
    data_ds = group["data"]
    nnz = 0
    mn = mx = None
    total = 0.0
    for chunk in _sparse_value_chunks(group, sparse_format, rows):
        chunk = np.asarray(chunk, dtype=np.float64)
        nnz += int(chunk.size)
        if chunk.size:
            # Sparse storage means every element here is a genuine stored
            # value (never a filler for a missing cell), but guard against a
            # NaN explicitly stored among them the same way the dense path
            # does — one bad chunk must not turn the whole min/max/mean NaN.
            finite = np.isfinite(chunk)
            vals = chunk[finite]
            if vals.size:
                cmin, cmax = float(vals.min()), float(vals.max())
                mn = cmin if mn is None else min(mn, cmin)
                mx = cmax if mx is None else max(mx, cmax)
                total += float(vals.sum())
    if total_cells and nnz < total_cells:
        # At least one structural (unstored) zero exists in the matrix —
        # it participates in min/max even though it was never in `data`.
        mn = 0.0 if mn is None else min(mn, 0.0)
        mx = 0.0 if mx is None else max(mx, 0.0)
    return {
        "kind": "matrix", "shape": [int(n_rows), int(n_cols)], "dtype": str(data_ds.dtype),
        "sparse": True, "sparse_format": sparse_format, "n_nonzero": nnz,
        "frac_nonzero": (nnz / total_cells) if total_cells else None,
        "min": mn, "max": mx, "mean": (total / total_cells) if total_cells else None,
    }


def _stats_matrixlike_h5(node, rows=None) -> dict:
    import h5py

    enc = _encoding_type(node)
    if isinstance(node, h5py.Group) and enc in _SPARSE_ENCODINGS:
        return _stats_sparse_matrix_h5(node, enc.replace("_matrix", ""), rows)
    if getattr(node, "ndim", 2) != 2:
        raise ValueError("statistics are only available for 2-D matrices")
    return _stats_dense_matrix_h5(node, rows)


def _stats_column_h5(node_or_group, rows=None) -> dict:
    import h5py

    enc = _encoding_type(node_or_group)
    if isinstance(node_or_group, h5py.Group) and enc == "categorical":
        return _stats_categorical_h5(node_or_group["categories"], node_or_group["codes"], rows)
    if isinstance(node_or_group, h5py.Group) and enc in _NULLABLE_ENCODINGS:
        values_ds, mask_ds = node_or_group["values"], node_or_group["mask"]
        kind = values_ds.dtype.kind
        if kind in "iuf":
            return _stats_nullable_numeric_h5(values_ds, mask_ds, rows)
        if kind == "b":
            return _stats_nullable_bool_h5(values_ds, mask_ds, rows)
        return _stats_text_column_nullable_h5(values_ds, mask_ds, rows)
    node = node_or_group
    kind = node.dtype.kind
    if kind == "b":
        return _stats_bool_column_h5(node, rows)
    if kind in "iuf":
        return _stats_numeric_column_h5(node, rows)
    return _stats_text_column_h5(node, rows)


def get_stats(h5ad_path: str, category: str, key: Optional[str] = None, rows=None) -> dict:
    """Exact, chunked statistics for ONE field the user explicitly asked
    for. `category` in {"X","obs","var","obsm","layers"} (ValueError
    otherwise); unknown `key` -> KeyError. Never reads any field besides the
    one requested. Of one section's rows when `rows` is given (var: every
    gene, whatever the rows)."""
    if category not in _STATS_CATEGORIES:
        raise ValueError(f"statistics not available for category {category!r}")

    import h5py

    with h5py.File(h5ad_path, "r") as f:
        if category == "X":
            node = f.get("X")
            if node is None:
                raise KeyError("no X in this AnnData")
            return _stats_matrixlike_h5(node, rows)

        if category in ("obs", "var"):
            grp = f.get(category)
            idx_key = _index_key(grp) if grp is not None else "_index"
            if grp is None or not key or key == idx_key or key not in grp:
                raise KeyError(f"unknown {category} column {key!r}")
            return _stats_column_h5(grp[key], rows if category == "obs" else None)

        # obsm | layers
        grp = f.get(category)
        if grp is None or not key or key not in grp:
            raise KeyError(f"unknown {category} key {key!r}")
        return _stats_matrixlike_h5(grp[key], rows)
