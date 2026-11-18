"""Export build — one folder of the Export sheet, written as an AnnData bundle.

    <folder>.zip
    ├── <dataset>_<folder>.h5ad      obs/obsm/uns as described below
    ├── figures/NN_<title>.png|pdf   every view, figure and document, in
    │                                folder order
    ├── manifest.json                what is in the file and where it came from
    ├── pointillviz_schema.json      the wizard mapping, so the file can be
    │                                opened in PointillViz again with no
    │                                questions asked
    └── README.txt

THE ROWS are the folder's scope: every cell, the cells that were visible when
"Visible" was chosen (frozen then, as an asset), or the cells of one selection
item. The base is the ORIGINAL .h5ad the dataset was converted from — sliced
to the scope, so X, var, layers and the original uns all come along — or,
when that file is no longer where meta.json says, the converted binaries
(cells.bin, gene_counts.bin, the embeddings), which hold the expression
matrix and every column the viewer shows but no var metadata. The manifest
says which.

THE COLUMNS the folder adds carry the `pv_` prefix: one per frozen per-cell
column of its result and selection items (obs), every selection as a 1/0
column, `pv_region` when the selections do not overlap, `pv_opacity` for a
frozen Visible scope. Result tables and geometry go to uns under the same
prefix, and `uns["pointillviz"]` mirrors the manifest. A name that collides
with an existing obs column gets a numeric suffix and a note in the manifest;
nothing is overwritten.

NOTHING IS RECOMPUTED. Every number comes from an asset the item froze when
it was added (export_folders.py). The build reads those bytes from disk and
subsets them to the scope; a missing asset fails the build with its item
named, never with a quietly shorter column.
"""
from __future__ import annotations

import io
import json
import os
import re
import time
import zipfile

from backend import export_folders as XF

SCHEMA = "pointillviz.export-bundle"
# An atlas's cells are composed from its sections at a level of detail, so a
# folder's frozen columns and scopes count other rows than the dataset holds:
# the plan reports this and the build refuses.
ATLAS_REFUSAL = "An atlas cannot be written to a file yet."
SCHEMA_VERSION = 1
PREFIX = "pv_"

_NP = None


def _np():
    global _NP
    if _NP is None:
        import numpy as np
        _NP = np
    return _NP


class BuildError(ValueError):
    """A build that cannot proceed; the message is meant for the user."""


class Cancelled(Exception):
    pass


def _slug(s: str, fallback: str = "item") -> str:
    out = re.sub(r"[^A-Za-z0-9]+", "_", str(s or "")).strip("_").lower()
    return out or fallback


def _colname(s: str) -> str:
    """The registry's own column naming (exportProviders.js colName), so an
    exclusion recorded against a provider column finds the obs column."""
    return _slug(s, "value")


# ------------------------------------------------------------------ scope ----
def _read_asset(dataset_dir: str, ref: dict, dtype: str | None = None, length: int | None = None):
    np = _np()
    if not ref or not isinstance(ref, dict):
        raise BuildError("an item refers to no asset")
    path = XF.asset_path(dataset_dir, ref.get("id", ""), ref.get("ext", ""))
    if not os.path.isfile(path):
        raise BuildError(f"a frozen asset is missing on the server ({ref.get('id')}.{ref.get('ext')}); "
                         f"remove the item and add it again")
    if ref.get("ext") == "json":
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    if ref.get("ext") != "bin":
        with open(path, "rb") as fh:
            return fh.read()
    arr = np.fromfile(path, dtype=np.dtype(dtype or "uint8"))
    if length is not None and arr.shape[0] != length:
        raise BuildError(f"a frozen column holds {arr.shape[0]} values where {length} were expected")
    return arr


def resolve_scope(dataset_dir: str, folder: dict, n_cells: int):
    """(indices or None, opacity or None, description)."""
    np = _np()
    scope = folder.get("scope") or {"mode": "all"}
    mode = scope.get("mode", "all")
    if mode == "visible":
        idx = _read_asset(dataset_dir, scope.get("cells"), "uint32").astype(np.int64)
        if idx.size and (idx.min() < 0 or idx.max() >= n_cells):
            raise BuildError("the frozen Visible cells do not belong to this dataset")
        idx = np.unique(idx)
        opacity = None
        if scope.get("opacity"):
            op = _read_asset(dataset_dir, scope["opacity"], "uint8", n_cells)
            opacity = (op.astype(np.float32) / 255.0)[idx]
        return idx, opacity, f"visible cells, frozen {scope.get('frozen_at') or ''} ({idx.size} of {n_cells})"
    if mode == "selection":
        item = next((it for it in folder.get("items", []) if it.get("id") == scope.get("item")), None)
        if item is None:
            raise BuildError("the folder's scope points at a selection that is no longer in it — choose Cells again")
        col = next((c for c in (item.get("payload") or {}).get("columns", []) if c.get("type") == "bool"), None)
        if col is None:
            raise BuildError(f"“{item.get('title')}” holds no membership column")
        inside = _read_asset(dataset_dir, col.get("asset"), col.get("dtype", "uint8"), n_cells)
        idx = np.flatnonzero(inside)
        return idx, None, f"selection “{item.get('title')}” ({idx.size} of {n_cells})"
    return None, None, f"all {n_cells} cells"


# ------------------------------------------------------------------- base ----
def _load_meta(dataset_dir: str) -> dict:
    with open(os.path.join(dataset_dir, "meta.json"), "r", encoding="utf-8") as fh:
        return json.load(fh)


def _base_from_original(path: str, n_cells: int, idx, include_x: bool, progress):
    import anndata as ad
    progress(10, "Reading the original .h5ad")
    a = ad.read_h5ad(path, backed="r")
    try:
        if a.n_obs != n_cells:
            return None, f"the original file holds {a.n_obs} cells, this dataset {n_cells}"
        progress(25, "Slicing to the scope" if idx is not None else "Loading into memory")
        sub = (a[idx] if idx is not None else a).to_memory()
    finally:
        try:
            a.file.close()
        except Exception:
            pass
    if not include_x:
        sub = ad.AnnData(obs=sub.obs, var=sub.var, obsm=dict(sub.obsm), uns=dict(sub.uns))
    else:
        sub.raw = None
    return sub, None


_NP_DTYPE = {"f32": "float32", "f64": "float64", "u8": "uint8", "u16": "uint16", "u32": "uint32",
             "i8": "int8", "i16": "int16", "i32": "int32"}


def _base_from_converted(dataset_dir: str, meta: dict, idx, include_x: bool, progress):
    """The converted binaries: every column the viewer shows, the coordinates,
    the embeddings and the gene matrix — but no var metadata, layers or
    original uns."""
    np = _np()
    import pandas as pd
    import anndata as ad
    n = meta["n_cells"]
    layout = meta["record_layout"]
    rec = np.dtype([(c["name"], _NP_DTYPE[c["dtype"]]) for c in layout])
    arr = np.memmap(os.path.join(dataset_dir, "cells.bin"), dtype=rec, mode="r", shape=(n,))
    rows = idx if idx is not None else np.arange(n)
    progress(12, "Reading cells.bin")
    obs = pd.DataFrame(index=pd.Index([f"cell_{i}" for i in rows], name="cell_index"))
    obs["pv_source_row"] = rows.astype(np.int64)
    cats = {c["name"]: c for c in meta.get("extra_categorical", []) if c.get("name")}
    conts = {c["name"]: c for c in meta.get("extra_continuous", []) if c.get("name")}
    spatial = {}
    for c in layout:
        name, role = c["name"], c.get("role")
        col = np.asarray(arr[name])[rows]
        if role in ("x", "y", "z"):
            spatial[role] = col.astype(np.float32)
        elif name in cats:
            entry = cats[name]
            levels = list(entry.get("levels") or [])
            codes = col.astype(np.int64)
            codes[(codes < 0) | (codes >= len(levels))] = -1
            obs[entry.get("source_obs") or name] = pd.Categorical.from_codes(codes, categories=levels)
        elif name in conts:
            obs[conts[name].get("source_obs") or name] = col.astype(np.float64)
        elif role == "section" or name == "section_idx":
            levels = list(meta.get("section_levels") or [])
            codes = col.astype(np.int64)
            codes[(codes < 0) | (codes >= len(levels))] = -1
            obs[meta.get("section_obs") or "section"] = pd.Categorical.from_codes(codes, categories=levels)
        else:
            obs[name] = col
    obsm = {}
    if "x" in spatial and "y" in spatial:
        cols = [spatial["x"], spatial["y"]] + ([spatial["z"]] if "z" in spatial else [])
        obsm[(meta.get("spatial") or {}).get("obsm_key") or "spatial"] = np.column_stack(cols)
    for e in meta.get("embeddings") or []:
        nm = e.get("name") if isinstance(e, dict) else str(e)
        p = os.path.join(dataset_dir, f"embedding_{nm}.csv")
        if not nm or not os.path.isfile(p):
            continue
        try:
            emb = np.loadtxt(p, delimiter=",", skiprows=1, dtype=np.float32)
            if emb.ndim == 2 and emb.shape[0] == n:
                obsm[(e.get("obsm_key") if isinstance(e, dict) else None) or f"X_{nm.lower()}"] = emb[rows]
        except Exception:
            continue
    X = None
    var = None
    gi_path = os.path.join(dataset_dir, "gene_index.json")
    if include_x and os.path.isfile(gi_path):
        import scipy.sparse as sp
        with open(gi_path, "r", encoding="utf-8") as fh:
            gi = json.load(fh)
        genes = gi.get("genes") or []
        # gene_counts.bin is in the packed layout; backend/genecodec.py decodes it.
        from backend import genecodec
        genecodec.check_index(gi, gi_path)
        keep = np.full(n, -1, dtype=np.int64)
        keep[rows] = np.arange(rows.size)
        data_parts, row_parts, col_parts = [], [], []
        progress(20, f"Reading the gene matrix ({len(genes)} genes)")
        with open(os.path.join(dataset_dir, "gene_counts.bin"), "rb") as fh:
            for g in range(len(genes)):
                if gi["nnz"][g] == 0 or gi["lengths"][g] == 0:
                    continue
                ci, vals = genecodec.read_gene(fh, gi, g)
                r = keep[ci.astype(np.int64)]
                m = r >= 0
                if not m.any():
                    continue
                row_parts.append(r[m])
                col_parts.append(np.full(int(m.sum()), g, dtype=np.int64))
                data_parts.append(vals[m].astype(np.float32))
                if g % 500 == 0:
                    progress(20 + int(25 * g / max(1, len(genes))), f"Reading the gene matrix ({g} of {len(genes)})")
        if data_parts:
            X = sp.csr_matrix((np.concatenate(data_parts), (np.concatenate(row_parts), np.concatenate(col_parts))),
                              shape=(rows.size, len(genes)), dtype=np.float32)
        else:
            X = sp.csr_matrix((rows.size, len(genes)), dtype=np.float32)
        var = pd.DataFrame(index=pd.Index([str(g) for g in genes], name="gene"))
    a = ad.AnnData(X=X, obs=obs, var=var, obsm=obsm)
    return a


# ----------------------------------------------------------------- columns ----
def _apply_excluded(a, meta: dict, folder: dict) -> list[str]:
    """Drop the dataset columns the folder's Columns setting left out.
    Exclusions are recorded against the registry's provider columns; each is
    matched to an obs column by the same sanitised name."""
    excluded = ((folder.get("columns") or {}).get("excluded")) or []
    if not excluded:
        return []
    wanted = set()
    for key in excluded:
        name = str(key).split("\x00")[-1]
        wanted.add(_colname(name))
    dropped = []
    for col in list(a.obs.columns):
        if _colname(col) in wanted and not col.startswith(PREFIX):
            del a.obs[col]
            dropped.append(col)
    return dropped


# ---------------------------------------------------------- the folder's columns ----
# folder.columns = { excluded: [key…], renames: {key: name}, order: [obs name…],
#                    excluded_var: [var column…], order_var: [var column…],
#                    excluded_obsm: [obsm key…] }
#   key   a dataset column: "<provider>\x00<name>" (the registry's recipe key);
#         an item's column:  "item:<item id>:<column name>"
#   order final obs names, in the order the file should carry them; names not
#         listed keep their default place after the listed ones.
def _columns_cfg(folder: dict) -> dict:
    cfg = folder.get("columns") or {}
    return {"excluded": set(cfg.get("excluded") or []),
            "renames": dict(cfg.get("renames") or {}),
            "order": [str(n) for n in (cfg.get("order") or [])],
            "excluded_var": {str(n) for n in (cfg.get("excluded_var") or [])},
            "order_var": [str(n) for n in (cfg.get("order_var") or [])],
            "excluded_obsm": {str(n) for n in (cfg.get("excluded_obsm") or [])}}


def _apply_var_obsm(a, cfg: dict) -> dict:
    """The folder's var columns and obsm matrices: leave out what is unticked,
    put the var columns in the chosen order (the rest keep their place after
    the listed ones). The gene names (var's index) are never touched."""
    out = {"var_dropped": [], "obsm_dropped": []}
    for name in list(a.var.columns):
        if name in cfg["excluded_var"]:
            del a.var[name]
            out["var_dropped"].append(name)
    order = [n for n in cfg["order_var"] if n in a.var.columns]
    if order:
        a.var = a.var[order + [c for c in a.var.columns if c not in order]]
    for key in list(a.obsm.keys()):
        if key in cfg["excluded_obsm"]:
            del a.obsm[key]
            out["obsm_dropped"].append(key)
    return out


def _item_key(item: dict, col: dict) -> str:
    return f"item:{item.get('id')}:{col.get('name')}"


def planned_item_columns(folder: dict, taken=None) -> list[dict]:
    """Every per-cell column the folder's items would add, with its final
    obs name (prefix + rename), whether it is included, and where it comes
    from. The writer and the plan read this one list.

    Two items whose columns would carry the same default name (a second
    lasso: in_lasso again) do not collide: the later one is numbered
    (pv_in_lasso_2, _3, …) and says so (`auto`). The same for a default name
    the dataset already has (`taken`). A name the user chose (a rename) is
    never changed — a collision between two chosen names is reported."""
    cfg = _columns_cfg(folder)
    used = set(taken or [])
    out = []
    for it in folder.get("items", []):
        for col in (it.get("payload") or {}).get("columns", []):
            key = _item_key(it, col)
            want = cfg["renames"].get(key)
            final = PREFIX + _colname(want if want else col.get("name"))
            included = key not in cfg["excluded"]
            auto = None
            if included and not want and final in used:
                k = 2
                while f"{final}_{k}" in used:
                    k += 1
                auto = f"{final}_{k}"
            if included:
                used.add(auto or final)
            out.append({"key": key, "item_id": it.get("id"), "item_title": it.get("title"),
                        "item_kind": it.get("kind"), "col": col, "name": auto or final,
                        "renamed": bool(want), "auto": bool(auto), "included": included})
    return out


def _duplicate_names(planned: list[dict]) -> list[str]:
    seen, dup = set(), []
    for p in planned:
        if not p["included"]:
            continue
        if p["name"] in seen and p["name"] not in dup:
            dup.append(p["name"])
        seen.add(p["name"])
    return dup


def _apply_order(a, order: list[str]) -> None:
    if not order:
        return
    cols = list(a.obs.columns)
    wanted = [n for n in order if n in cols] + [c for c in cols if c not in order]
    if wanted != cols:
        a.obs = a.obs[wanted]


def _unique_obs_name(a, name: str, notes: list) -> str:
    if name not in a.obs.columns:
        return name
    k = 2
    while f"{name}_{k}" in a.obs.columns:
        k += 1
    notes.append(f"obs['{name}'] already existed; the folder's column was written as obs['{name}_{k}']")
    return f"{name}_{k}"


def _add_column(a, dataset_dir: str, rec: dict, idx, n_cells: int, notes: list, name: str | None = None) -> str:
    np = _np()
    import pandas as pd
    name = _unique_obs_name(a, name or (PREFIX + _colname(rec.get("name"))), notes)
    values = _read_asset(dataset_dir, rec.get("asset"), rec.get("dtype", "float32"), n_cells)
    if idx is not None:
        values = values[idx]
    t = rec.get("type")
    if t == "category":
        cats = [str(c) for c in (rec.get("categories") or [])]
        codes = values.astype(np.int64)
        codes[(codes < 0) | (codes >= len(cats))] = -1
        a.obs[name] = pd.Categorical.from_codes(codes, categories=cats)
    elif t == "bool":
        a.obs[name] = values.astype(bool)
    else:
        a.obs[name] = values.astype(np.float64) if values.dtype.kind == "f" else values
    return name


def _uns_safe(v):
    """What anndata can write: dicts of scalars, strings and arrays. Lists of
    numbers become arrays; anything irregular becomes its JSON text."""
    np = _np()
    if v is None:
        return ""
    if isinstance(v, (bool, int, float, str)):
        return v
    if isinstance(v, dict):
        return {str(k): _uns_safe(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        if not v:
            return np.zeros(0, dtype=np.float64)
        if all(isinstance(x, (int, float)) and not isinstance(x, bool) for x in v):
            return np.asarray(v, dtype=np.float64)
        if all(isinstance(x, str) for x in v):
            return np.asarray(v, dtype=object)
        if all(isinstance(x, (list, tuple)) and all(isinstance(y, (int, float)) and not isinstance(y, bool) for y in x) for x in v) \
                and len({len(x) for x in v}) == 1:
            return np.asarray(v, dtype=np.float64)
        return json.dumps(v)
    return str(v)


def _table_frame(table: dict):
    """A frozen result table as a DataFrame; numeric columns where every
    non-empty value parses as a number."""
    np = _np()
    import pandas as pd
    cols = [str(c) for c in table.get("columns", [])]
    rows = table.get("rows", [])
    out = {}
    for j, c in enumerate(cols):
        raw = [r[j] if j < len(r) else None for r in rows]
        nums = []
        numeric = True
        for x in raw:
            if x is None or x == "":
                nums.append(np.nan)
                continue
            try:
                nums.append(float(x))
            except (TypeError, ValueError):
                numeric = False
                break
        out[c] = np.asarray(nums, dtype=np.float64) if numeric else np.asarray(["" if x is None else str(x) for x in raw], dtype=object)
    return pd.DataFrame(out, index=pd.Index([str(i) for i in range(len(rows))]))


# ------------------------------------------------------------------- build ----
def build(dataset_dir: str, folder: dict, *, include_x: bool = True, progress=None,
          should_cancel=None, out_dir: str | None = None) -> dict:
    """Write the folder. Returns {path, name, bytes, h5ad, n_cells, source,
    notes, manifest}. Raises BuildError for the user, Cancelled on cancel."""
    np = _np()
    import anndata as ad
    import pandas as pd

    def prog(pct, msg):
        if should_cancel and should_cancel():
            raise Cancelled()
        if progress:
            progress(pct, msg)

    meta = _load_meta(dataset_dir)
    if meta.get("atlas"):
        raise BuildError(ATLAS_REFUSAL)
    n_cells = int(meta["n_cells"])
    ds_name = meta.get("name") or os.path.basename(dataset_dir)
    prog(2, "Resolving the cells")
    idx, opacity, scope_desc = resolve_scope(dataset_dir, folder, n_cells)
    n_sel = int(idx.size) if idx is not None else n_cells
    if n_sel == 0:
        raise BuildError("the folder's scope holds no cells")

    notes = []
    source = None
    a = None
    src = (meta.get("provenance") or {}).get("source_h5ad")
    if src and os.path.isfile(src):
        try:
            a, why = _base_from_original(src, n_cells, idx, include_x, prog)
            if a is None:
                notes.append(f"the original .h5ad was not used: {why}")
            else:
                source = "original"
        except Cancelled:
            raise
        except Exception as exc:  # noqa: BLE001 — fall back, and say so
            notes.append(f"the original .h5ad could not be read ({type(exc).__name__}: {exc})")
    elif src:
        notes.append(f"the original .h5ad is no longer at {src}")
    else:
        notes.append("this dataset records no original .h5ad")
    if a is None:
        prog(10, "Building from the converted data")
        a = _base_from_converted(dataset_dir, meta, idx, include_x, prog)
        source = "converted"
        notes.append("built from the converted data: no var metadata, layers or original uns")

    prog(50, "Applying the Columns choice")
    dropped = _apply_excluded(a, meta, folder)
    cfg = _columns_cfg(folder)
    planned = planned_item_columns(folder, taken=set(a.obs.columns))
    for p in planned:
        if p.get("auto"):
            notes.append(f"the column of “{p['item_title']}” was written as obs['{p['name']}'] — its default name was taken")
    dup = _duplicate_names(planned)
    if dup:
        raise BuildError(f"two columns would both be called obs['{dup[0]}'] — rename one in the file view")
    by_key = {p["key"]: p for p in planned}

    # ---- the folder's own columns, tables, geometry and figures ----------------
    items_out = []
    figures = []           # (zip path, asset path)
    selection_cols = []    # (title, obs name)
    fig_n = 0
    for it in folder.get("items", []):
        prog(55, f"Adding “{it.get('title')}”")
        kind = it.get("kind")
        payload = it.get("payload") or {}
        assets = it.get("assets") or {}
        rec = {"id": it.get("id"), "kind": kind, "title": it.get("title"), "created": it.get("created"),
               "status": it.get("status"), "obs": [], "uns": [], "files": []}
        for col in payload.get("columns", []):
            p = by_key.get(_item_key(it, col))
            if p is not None and not p["included"]:
                continue
            name = _add_column(a, dataset_dir, col, idx, n_cells, notes, p["name"] if p else None)
            rec["obs"].append(name)
            if kind == "selection" and col.get("type") == "bool":
                selection_cols.append((it.get("title") or name, name))
        for t in payload.get("tables", []):
            data = _read_asset(dataset_dir, t.get("asset"))
            key = PREFIX + _slug(t.get("name"))
            k = 2
            while key in a.uns:
                key = f"{PREFIX}{_slug(t.get('name'))}_{k}"
                k += 1
            a.uns[key] = _table_frame(data)
            rec["uns"].append(key)
        for o in payload.get("objects", []):
            data = _read_asset(dataset_dir, o.get("asset"))
            key = PREFIX + _slug(o.get("name"))
            k = 2
            while key in a.uns:
                key = f"{PREFIX}{_slug(o.get('name'))}_{k}"
                k += 1
            a.uns[key] = _uns_safe(data)
            rec["uns"].append(key)
        # Every picture travels: a view's or figure's pixels, a plot's drawing
        # next to its numbers, a document's PDF.
        ref = assets.get("image") or (assets.get("file") if kind == "document" else None)
        if ref:
            fig_n += 1
            path = XF.asset_path(dataset_dir, ref.get("id", ""), ref.get("ext", ""))
            if not os.path.isfile(path):
                raise BuildError(f"the picture of “{it.get('title')}” is missing on the server; remove the item and add it again")
            zpath = f"figures/{fig_n:02d}_{_slug(it.get('title'))}.{ref.get('ext')}"
            figures.append((zpath, path))
            rec["files"].append(zpath)
            # An SVG plot travels as vectors too, beside its PNG.
            vec = assets.get("vector")
            if vec:
                vpath = XF.asset_path(dataset_dir, vec.get("id", ""), vec.get("ext", ""))
                if os.path.isfile(vpath):
                    vz = f"figures/{fig_n:02d}_{_slug(it.get('title'))}.svg"
                    figures.append((vz, vpath))
                    rec["files"].append(vz)
        if payload.get("provenance"):
            rec["provenance"] = payload["provenance"]
        if it.get("meta"):
            rec["meta"] = {k: v for k, v in it["meta"].items() if k != "source_key"}
        items_out.append(rec)

    # Selections that do not overlap also make one categorical column.
    region_col = None
    if len(selection_cols) >= 1:
        masks = [np.asarray(a.obs[c].values, dtype=bool) for _, c in selection_cols]
        total = np.sum(masks, axis=0) if masks else None
        if total is not None and total.max() <= 1:
            region_col = _unique_obs_name(a, PREFIX + "region", notes)
            labels = np.full(a.n_obs, -1, dtype=np.int64)
            for i, m in enumerate(masks):
                labels[m] = i
            a.obs[region_col] = pd.Categorical.from_codes(labels, categories=[str(t) for t, _ in selection_cols])
        elif total is not None:
            notes.append("the selections overlap, so no single pv_region column was written; use the 1/0 columns")
    if opacity is not None:
        a.obs[_unique_obs_name(a, PREFIX + "opacity", notes)] = opacity.astype(np.float32)
    _apply_order(a, cfg["order"])
    dropped_vo = _apply_var_obsm(a, cfg)

    # ---- the manifest, inside and beside the file ------------------------------
    now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    folder_slug = _slug(folder.get("name"), "export")
    h5ad_name = f"{_slug(ds_name)}_{folder_slug}.h5ad"
    manifest = {
        "schema": SCHEMA, "schema_version": SCHEMA_VERSION, "created_utc": now,
        "producer": {"app": "PointillViz", "module": "backend/export_build.py"},
        "dataset": {"name": ds_name, "title": meta.get("title"), "n_cells": n_cells,
                    "source_h5ad": src, "source_used": source},
        "folder": {"id": folder.get("id"), "name": folder.get("name"), "created": folder.get("created"),
                   "created_by": folder.get("created_by") or None, "format": folder.get("format"),
                   "scope": folder.get("scope"), "include_x": bool(include_x)},
        "cells": {"n_rows": int(a.n_obs), "scope": scope_desc,
                  "note": "obs rows are the scope's cells in dataset order; "
                          + ("obs['pv_source_row'] is each row's index in the dataset" if source == "converted"
                             else "the original obs index is kept")},
        "columns_dropped": dropped,
        "columns_excluded": sorted(cfg["excluded"]),
        "columns_renamed": {k: v for k, v in cfg["renames"].items()},
        "obs_order": list(a.obs.columns),
        "var_columns": list(a.var.columns), "var_dropped": dropped_vo["var_dropped"],
        "obsm_keys": list(a.obsm.keys()), "obsm_dropped": dropped_vo["obsm_dropped"],
        "prefix": PREFIX,
        "items": items_out,
        "region_column": region_col,
        "files": {"h5ad": h5ad_name, "figures": [z for z, _ in figures]},
        "notes": notes,
    }
    a.uns["pointillviz"] = {
        "schema": SCHEMA, "schema_version": SCHEMA_VERSION, "created_utc": now,
        "dataset": ds_name, "folder": str(folder.get("name") or ""), "scope": scope_desc,
        "source_used": source or "",
        "items": pd.DataFrame({
            "id": [str(i["id"]) for i in items_out], "kind": [str(i["kind"]) for i in items_out],
            "title": [str(i["title"]) for i in items_out],
            "obs": [", ".join(i["obs"]) for i in items_out], "uns": [", ".join(i["uns"]) for i in items_out],
            "files": [", ".join(i["files"]) for i in items_out],
        }, index=pd.Index([str(k) for k in range(len(items_out))])),
        "manifest_json": json.dumps(manifest, ensure_ascii=False),
    }

    # ---- writing ------------------------------------------------------------------
    out_dir = out_dir or XF.exports_dir(dataset_dir)
    os.makedirs(out_dir, exist_ok=True)
    stamp = time.strftime("%Y%m%d-%H%M%S", time.gmtime())
    zip_name = f"{folder_slug}_{stamp}.zip"
    zip_path = os.path.join(out_dir, zip_name)
    h5ad_path = os.path.join(out_dir, h5ad_name)
    prog(70, "Writing the .h5ad")
    # Strings in obs are written as plain strings; pandas' nullable types and
    # object columns are what trips anndata, so normalise first.
    for col in list(a.obs.columns):
        s = a.obs[col]
        if s.dtype == object:
            a.obs[col] = s.astype(str)
    a.write_h5ad(h5ad_path, compression="gzip")
    prog(88, "Packing the bundle")
    schema = dict(meta.get("schema_input") or {})
    schema["name"] = f"{ds_name}_{folder_slug}"
    schema["title"] = f"{meta.get('title') or ds_name} · {folder.get('name')}"
    tmp = zip_path + ".tmp"
    try:
        with zipfile.ZipFile(tmp, "w") as z:
            z.write(h5ad_path, h5ad_name, compress_type=zipfile.ZIP_STORED)
            for zpath, path in figures:
                z.write(path, zpath, compress_type=zipfile.ZIP_STORED)
            z.writestr("manifest.json", json.dumps(manifest, ensure_ascii=False, indent=2), compress_type=zipfile.ZIP_DEFLATED)
            z.writestr("pointillviz_schema.json", json.dumps(schema, ensure_ascii=False, indent=2), compress_type=zipfile.ZIP_DEFLATED)
            z.writestr("README.txt", _readme(manifest), compress_type=zipfile.ZIP_DEFLATED)
        os.replace(tmp, zip_path)
    finally:
        try:
            os.remove(tmp)
        except FileNotFoundError:
            pass
    prog(99, "Done")
    return {"path": zip_path, "name": zip_name, "bytes": os.path.getsize(zip_path),
            "h5ad": h5ad_path, "h5ad_name": h5ad_name, "n_cells": int(a.n_obs),
            "source": source, "notes": notes, "manifest": manifest, "schema": schema}


# ------------------------------------------------------------------- plan ----
def plan(dataset_dir: str, folder: dict, include_x: bool = True) -> dict:
    """The file as it WOULD be written — obs columns in order with their
    origin, obsm, var, uns, X, figures, and every problem the build would
    refuse on — without writing anything. The sheet's file view renders this
    and the writer follows the same functions, so the picture and the file
    cannot drift. Header reads only: the original .h5ad is listed through
    h5py (adata_model.get_structure), the converted dataset through meta."""
    np = _np()
    meta = _load_meta(dataset_dir)
    n_cells = int(meta["n_cells"])
    problems, notes = [], []
    if meta.get("atlas"):
        problems.append(ATLAS_REFUSAL)
    try:
        idx, opacity, scope_desc = resolve_scope(dataset_dir, folder, n_cells)
        n_sel = int(idx.size) if idx is not None else n_cells
    except BuildError as exc:
        problems.append(str(exc))
        idx, opacity, scope_desc, n_sel = None, None, "all cells", n_cells
    if n_sel == 0:
        problems.append("the folder's scope holds no cells")

    src = (meta.get("provenance") or {}).get("source_h5ad")
    source = "original" if (src and os.path.isfile(src)) else "converted"
    structure = None
    if source == "original":
        try:
            from backend.adata_model import get_structure
            structure = get_structure(src)
            if structure.get("n_cells") != n_cells:
                notes.append(f"the original file holds {structure.get('n_cells')} cells, this dataset {n_cells}: the converted data will be used")
                source, structure = "converted", None
        except Exception as exc:  # noqa: BLE001
            notes.append(f"the original .h5ad could not be listed ({type(exc).__name__}): the converted data will be used")
            source, structure = "converted", None

    # ---- obs: the dataset's own columns --------------------------------------------
    cfg = _columns_cfg(folder)
    excluded_names = {_colname(str(k).split("\x00")[-1]) for k in cfg["excluded"] if "\x00" in str(k)}
    obs = []
    if structure is not None:
        for e in structure["categories"]["obs"]["entries"]:
            nm = e.get("name")
            if not nm:
                continue
            obs.append({"name": nm, "key": _colname(nm), "dtype": e.get("dtype") or "", "origin": "dataset",
                        "levels": e.get("cardinality"), "included": _colname(nm) not in excluded_names})
    else:
        obs.append({"name": "pv_source_row", "key": "pv_source_row", "dtype": "int64", "origin": "dataset", "included": True, "fixed": True})
        for c in meta.get("extra_categorical") or []:
            nm = c.get("source_obs") or c.get("name")
            obs.append({"name": nm, "key": _colname(nm), "dtype": "category", "origin": "dataset",
                        "levels": len(c.get("levels") or []), "included": _colname(nm) not in excluded_names})
        for c in meta.get("extra_continuous") or []:
            nm = c.get("source_obs") or c.get("name")
            obs.append({"name": nm, "key": _colname(nm), "dtype": "float64", "origin": "dataset",
                        "included": _colname(nm) not in excluded_names})
        if meta.get("section_levels"):
            nm = meta.get("section_obs") or "section"
            obs.append({"name": nm, "key": _colname(nm), "dtype": "category", "origin": "dataset",
                        "levels": len(meta.get("section_levels") or []), "included": _colname(nm) not in excluded_names})
    dataset_names = {o["name"] for o in obs if o["included"]}

    # ---- obs: the folder's columns -------------------------------------------------
    planned = planned_item_columns(folder, taken=dataset_names)
    for d in _duplicate_names(planned):
        problems.append(f"two columns would both be called obs['{d}'] — rename one")
    taken = set(dataset_names)
    selections = []
    for p in planned:
        col = p["col"]
        entry = {"name": p["name"], "key": p["key"], "dtype": col.get("dtype") or "", "type": col.get("type"),
                 "origin": "item", "item_id": p["item_id"], "item_title": p["item_title"], "item_kind": p["item_kind"],
                 "original": col.get("name"), "renamed": p["renamed"], "auto": p.get("auto", False), "included": p["included"],
                 "levels": len(col.get("categories") or []) if col.get("categories") else None,
                 "unit": col.get("unit"), "sample": col.get("sample"), "stats": col.get("stats")}
        if p["included"]:
            if p["name"] in taken:
                entry["collides"] = True
                problems.append(f"obs['{p['name']}'] exists already — the column of “{p['item_title']}” needs another name")
            taken.add(p["name"])
            if p["item_kind"] == "selection" and col.get("type") == "bool":
                selections.append((p["item_title"], col))
        obs.append(entry)
    region = None
    if selections:
        try:
            masks = [np.asarray(_read_asset(dataset_dir, c.get("asset"), c.get("dtype", "uint8"), n_cells), dtype=bool) for _, c in selections]
            if idx is not None:
                masks = [m[idx] for m in masks]
            overlap = bool(np.sum(masks, axis=0).max() > 1) if masks else False
            if not overlap:
                region = {"name": PREFIX + "region", "key": "pv_region", "dtype": "category", "origin": "derived",
                          "levels": len(selections), "categories": [t for t, _ in selections], "included": True, "fixed": True}
                obs.append(region)
            else:
                notes.append("the selections overlap, so no single pv_region column will be written")
        except BuildError as exc:
            problems.append(str(exc))
    if opacity is not None:
        obs.append({"name": PREFIX + "opacity", "key": "pv_opacity", "dtype": "float32", "origin": "derived", "included": True, "fixed": True})

    # The order the file will carry.
    names = [o["name"] for o in obs if o["included"]]
    ordered = [n for n in cfg["order"] if n in names] + [n for n in names if n not in cfg["order"]]
    rank = {n: i for i, n in enumerate(ordered)}
    obs.sort(key=lambda o: (0, rank[o["name"]]) if o["included"] else (1, 0))

    # ---- the rest of the file --------------------------------------------------------
    obsm, var, uns, layers, X = [], {"n": 0, "columns": []}, [], [], None
    cfg_vo = _columns_cfg(folder)
    if structure is not None:
        cats = structure["categories"]
        obsm = [{"name": e.get("name"), "shape": e.get("shape")} for e in cats["obsm"]["entries"]]
        var = {"n": structure.get("n_genes", 0), "columns": [e.get("name") for e in cats["var"]["entries"]]}
        uns = [{"name": e.get("name"), "origin": "dataset"} for e in cats["uns"]["entries"]]
        layers = [{"name": e.get("name"), "shape": e.get("shape")} for e in cats["layers"]["entries"]] if include_x else []
        x = cats.get("X") or {}
        X = {"available": bool(x.get("available")), "shape": x.get("shape"), "sparse": x.get("sparse"), "nnz": x.get("nnz")} if include_x else None
    else:
        dims = 3 if (meta.get("spatial") or {}).get("mode") == "3d" else 2
        obsm = [{"name": (meta.get("spatial") or {}).get("obsm_key") or "spatial", "shape": [n_sel, dims]}]
        for e in meta.get("embeddings") or []:
            nm = e.get("name") if isinstance(e, dict) else str(e)
            if os.path.isfile(os.path.join(dataset_dir, f"embedding_{nm}.csv")):
                obsm.append({"name": (e.get("obsm_key") if isinstance(e, dict) else None) or f"X_{nm.lower()}", "shape": [n_sel, 2]})
        genes = meta.get("genes") or []
        var = {"n": len(genes) if isinstance(genes, list) else int(meta.get("n_genes") or 0), "columns": []}
        if include_x:
            try:
                with open(os.path.join(dataset_dir, "gene_index.json"), "r", encoding="utf-8") as fh:
                    gi = json.load(fh)
                X = {"available": True, "shape": [n_sel, gi.get("n_genes")], "sparse": True, "nnz": gi.get("total_nnz")}
                var["n"] = gi.get("n_genes") or var["n"]
            except (OSError, ValueError):
                X = {"available": False}
    if X is not None and idx is not None and X.get("shape"):
        X["shape"] = [n_sel, X["shape"][1]]
    for o in obsm:
        if o.get("shape") and idx is not None:
            o["shape"] = [n_sel] + list(o["shape"][1:])
        o["included"] = o.get("name") not in cfg_vo["excluded_obsm"]
    # var columns: the ones that stay, in the chosen order, then the ones left out.
    all_var = [c for c in (var.get("columns") or []) if c]
    keep = [c for c in all_var if c not in cfg_vo["excluded_var"]]
    ordered_var = [c for c in cfg_vo["order_var"] if c in keep] + [c for c in keep if c not in cfg_vo["order_var"]]
    var["column_rows"] = [{"name": c, "included": True} for c in ordered_var] + \
                         [{"name": c, "included": False} for c in all_var if c in cfg_vo["excluded_var"]]
    var["columns"] = ordered_var

    figures = []
    fig_n = 0
    for it in folder.get("items", []):
        payload = it.get("payload") or {}
        assets = it.get("assets") or {}
        for t in payload.get("tables", []):
            uns.append({"name": PREFIX + _slug(t.get("name")), "origin": "item", "item_id": it.get("id"), "item_title": it.get("title"),
                        "what": f"table · {t.get('n_rows')} rows × {len(t.get('columns') or [])} columns"})
        for o in payload.get("objects", []):
            uns.append({"name": PREFIX + _slug(o.get("name")), "origin": "item", "item_id": it.get("id"), "item_title": it.get("title"), "what": "geometry"})
        ref = assets.get("image") or (assets.get("file") if it.get("kind") == "document" else None)
        if ref:
            fig_n += 1
            figures.append({"path": f"figures/{fig_n:02d}_{_slug(it.get('title'))}.{ref.get('ext')}", "item_id": it.get("id"), "item_title": it.get("title"), "kind": it.get("kind")})
    uns.append({"name": "pointillviz", "origin": "derived", "what": "the manifest: items, scope, folder"})

    return {"n_obs": n_sel, "n_cells": n_cells, "n_vars": var["n"], "scope": scope_desc, "source": source,
            "include_x": bool(include_x), "obs": obs, "obsm": obsm, "var": var, "uns": uns, "layers": layers, "X": X,
            "figures": figures, "region_column": region["name"] if region else None,
            "order": [o["name"] for o in obs if o["included"]], "problems": problems, "notes": notes}


def estimate(dataset_dir: str, folder: dict, include_x: bool = True) -> dict:
    """A rough size, before anything is written: the source's bytes scaled
    to the scope, plus every asset the folder's items hold."""
    meta = _load_meta(dataset_dir)
    n = int(meta["n_cells"])
    scope = folder.get("scope") or {}
    n_sel = n
    if scope.get("mode") == "visible":
        n_sel = int(scope.get("count") or n)
    elif scope.get("mode") == "selection":
        n_sel = int(scope.get("count") or n)
    frac = max(0.0, min(1.0, n_sel / max(1, n)))
    src = (meta.get("provenance") or {}).get("source_h5ad")
    source = "original" if (src and os.path.isfile(src)) else "converted"
    base = 0
    if include_x:
        if source == "original":
            try:
                base = os.path.getsize(src) * frac
            except OSError:
                base = 0
        else:
            gi = os.path.join(dataset_dir, "gene_index.json")
            try:
                with open(gi, "r", encoding="utf-8") as fh:
                    base = int(json.load(fh).get("file_size") or 0) * frac
            except (OSError, ValueError):
                base = 0
    n_obs_cols = len(meta.get("extra_categorical") or []) + len(meta.get("extra_continuous") or []) + 4
    base += n_sel * n_obs_cols * 8
    assets = 0
    for it in folder.get("items", []):
        for ref in (it.get("assets") or {}).values():
            if not isinstance(ref, dict):
                continue
            try:
                p = XF.asset_path(dataset_dir, ref.get("id", ""), ref.get("ext", ""))
                size = os.path.getsize(p)
            except (XF.FolderError, OSError):
                continue
            assets += size * (frac if ref.get("ext") == "bin" else 1.0)
    return {"bytes": int(base + assets), "source": source, "n_cells": n_sel}


def _readme(m: dict) -> str:
    lines = [
        "PointillViz export",
        "==================",
        "",
        f"Dataset : {m['dataset']['name']}" + (f"  ({m['dataset']['title']})" if m['dataset'].get('title') else ""),
        f"Folder  : {m['folder']['name']}",
        f"Cells   : {m['cells']['n_rows']}  — {m['cells']['scope']}",
        f"Created : {m['created_utc']}",
        f"Source  : {m['dataset']['source_used']}",
        "",
        "FILES",
        "-----",
        f"  {m['files']['h5ad']}",
        "      obs: the dataset's columns, plus every column the folder added under",
        f"      the prefix '{m['prefix']}'. uns['pointillviz'] lists the items and holds",
        "      this manifest as JSON.",
    ]
    for f in m["files"]["figures"]:
        lines.append(f"  {f}")
    lines += [
        "  manifest.json           what is in the file and where it came from",
        "  pointillviz_schema.json the wizard mapping; open the .h5ad in PointillViz with it",
        "",
        "ITEMS",
        "-----",
    ]
    for it in m["items"]:
        where = ", ".join([f"obs['{c}']" for c in it["obs"]] + [f"uns['{u}']" for u in it["uns"]] + it["files"])
        lines.append(f"  [{it['kind']}] {it['title']}" + (f"  → {where}" if where else ""))
    if m.get("region_column"):
        lines.append(f"  obs['{m['region_column']}']: which selection each cell belongs to (they do not overlap)")
    if m["notes"]:
        lines += ["", "NOTES", "-----"] + [f"  - {n}" for n in m["notes"]]
    lines.append("")
    return "\n".join(lines)
