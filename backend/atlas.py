"""
Atlas ingest — import MANY harmonized .h5ad sections as ONE dataset.

Where `convert.py` turns a single .h5ad into one monolithic
`datasets/<name>/{cells.bin, gene_counts.bin, ...}`, this module turns a
DIRECTORY of harmonized sections into a *sharded* dataset:

    datasets/<name>/
      meta.json                      atlas-level schema (see below)
      thumbnail.png                  card preview (montage of sections)
      obsm_<name>_index.json         a channel matrix's channels and their
                                     ranges over every section
      sections/<section_id>/
        cells.bin                    section-local coords, SHUFFLED row order
        gene_counts.bin              CSC over this section's cells, one packed
                                     block per gene (backend/genecodec.py)
        gene_index.json              per-gene byte ranges + LOD cut table
        embedding_<name>.bin         f32 interleaved xy, same row order
        obsm_<name>.bin              a dense channel matrix, one f32 block per
        obsm_<name>_index.json       channel (convert.py's layout), same row order
        thumbnail.png                rail thumbnail
        section.json                 per-section meta (also inlined in meta.json)

Three properties make this work at atlas scale (dozens of sections, millions
of cells):

1. **Sharding.** The viewer loads only the sections the user selected. A
   monolithic `cells.bin` would mean downloading and decoding every cell of
   the atlas before the first pixel.

2. **Section-local coordinates.** Each section's coords are stored with their
   own bounding box moved to the origin, and NO grid offset is baked in
   (unlike `convert.py`, which bakes `offset_x/offset_y` into cells.bin).
   The frontend lays out whatever subset is currently selected, so adding or
   removing a section re-flows the montage instead of leaving a hole.

3. **Deterministic shuffled row order + LOD.** Rows are written in a seeded
   random permutation, so *any prefix of the file is a uniform random sample
   of the section*. Showing 30 sections at once then costs a prefix read per
   section rather than the whole atlas. Because per-gene CSC indices are
   sorted ascending, the matching prefix of a gene's sparse column is its
   first `cut` entries — `gene_index.json` stores that cut per gene per LOD
   level, and in the packed layout the first `cut` entries decode from the
   block's header and escapes plus the first `cut` bytes of its gaps and of
   its values, so a subsampled gene fetch is still two Range requests.

The value dtype is one per atlas (meta.genes.value_dtype, which the browser
reads): u16 unless some shard holds a value u16 would change, and then f32 for
every shard (build_atlas).

Harmonization is *checked*, not assumed. Categorical levels are unioned across
sections (a cohort can have files missing a cluster entirely), and
obs columns that carry exactly one value per file are lifted out as SECTION
COVARIATES (condition, subject, genotype, ...) rather than encoded per cell.

Gene lists are UNIONED, not intersected. A cohort can mix technologies — a
Xenium 5K section next to a ~500-gene MERFISH section — and intersecting their
panels would throw away most of the larger one. The atlas gene list is the
first file's genes in that file's order, then each later file's new genes in
its own order. Every shard's gene_counts.bin covers that whole list, so one
gene index position means the same gene in every shard; a gene a section did
not measure is an EMPTY column there, which costs nothing on disk. Empty is
also what a measured zero looks like, so the difference is recorded beside the
matrix, never inferred from it:

    sections[i].unmeasured_genes = [gene indices]    (section.json + meta.json)

absent when the section measured every gene of the atlas. Readers turn an
unmeasured cell into "not measured" (NaN), never zero:
see diffexp.GenePanels and compose_gene_vector(unmeasured=True) below.
"""

from __future__ import annotations

import argparse
import concurrent.futures as _futures
import glob
import hashlib
import json
import math
import os
import re
import sys
import traceback
from collections import Counter
from typing import Any, Optional

import numpy as np

from backend import fileroot, genecodec
from backend.expression import KINDS, detect_dataset, transform_record
from backend.convert import (
    _DTYPE_SIZE,
    _dataset_name,
    _json_default,
    _missing_idx_for,
    _palette_for_n,
    _safe_name,
    _u16_switch_message,
    _write_gene_blocks_checked,
    _write_obsm_matrix,
    colors_for_levels,
    update_manifest,
)
from backend.thumbnail import render_thumbnail

# Fractions of each section retained at each level of detail. A prefix of a
# shuffled section of length round(n * frac) is a uniform random sample, so
# these double as both the cells.bin prefix lengths and the gene-column cut
# table in gene_index.json.
LOD_FRACTIONS = [0.05, 0.1, 0.25, 0.5, 1.0]

# A per-cell obs column with more levels than this is an identifier, not an
# annotation (a `cell_id` column has one level per cell). Never encoded.
#
# The ceiling is the code dtype's own: u8 holds 254 levels, u16 holds 65535,
# and there is no u32 categorical. Anything an identifier column realistically
# has (one level per cell, millions) is still orders of magnitude past this,
# while large taxonomies (a reference with over a thousand cell types) fit.
MAX_CATEGORICAL_LEVELS = 65535

# Columns never offered as annotations regardless of cardinality.
_OBS_BLOCKLIST = re.compile(
    r"^(_index|_scvi_|.*_color$|.*_colors$)", re.IGNORECASE)

# One file split into sections by an .obs column (scan_source): at most this many
# sections, each its own shard folder.
MAX_SPLIT_SECTIONS = 1000

# The section column a single file is split by is suggested by its name — the
# regular import's rule (frontend/js/wizard.js, WIZ_SECTION_NAME_RULE).
_SECTION_NAME_RULE = re.compile(r"^(section|slide|sample|library)", re.IGNORECASE)

# A section that takes its rows from a larger file reads its row-major matrix
# in windows of at most this many stored values (data + indices), so a section
# never holds more of the file than its own rows plus one window.
_ROWS_WINDOW_NNZ = 32_000_000

# Dense matrices are read in blocks of this many rows for the same reason.
_ROWS_WINDOW_DENSE = 8192

# Dense .obsm matrices the import offers as channel matrices (a stain panel, a
# latent space): at least this many columns (two are an embedding) and at most
# as many as a single dataset takes (introspect.OBSM_MAX_CHANNELS).
OBSM_MIN_MATRIX_COLS = 3
OBSM_MAX_MATRIX_COLS = 32768

# Where a matrix's channel names are found in .uns: uns['<key><suffix>'], the
# suffixes a single dataset reads (multiomics.UNS_NAME_SUFFIXES).
_UNS_NAME_SUFFIXES = ("_names", "_channel_names", "_stainpanel", "_channels")

# Stored values read per expression source to tell integer counts from
# normalized values.
_VALUE_SAMPLE = 200_000


# ---------------------------------------------------------------------------
# h5ad metadata reading (h5py only — never materializes the matrix)
# ---------------------------------------------------------------------------

def _dec(v) -> str:
    return v.decode() if isinstance(v, (bytes, bytearray)) else str(v)


def _index_key(g) -> str:
    return _dec(g.attrs.get("_index", "_index"))


def _index_object(g):
    """The object holding a dataframe's index.

    AnnData writes an index as a plain string DATASET, but a file whose index
    was a pandas Categorical or a nullable (masked) string column carries it as
    a GROUP instead — "categories"/"codes" for the first, "values"/"mask" for
    the second. Both are valid .h5ad; `g[key][:]` raises TypeError on them.

    `h5py` is imported lazily throughout this module, so a group is recognised
    by duck typing rather than isinstance.
    """
    return g[_index_key(g)]


def _index_len(g) -> int:
    """How many rows a dataframe's index names, in any of those encodings."""
    obj = _index_object(g)
    if not hasattr(obj, "keys"):
        return int(obj.shape[0])
    for sub in ("codes", "values"):
        if sub in obj:
            return int(obj[sub].shape[0])
    raise ValueError(f"unrecognised index encoding: {sorted(obj.keys())}")


def _read_str_index(g) -> list[str]:
    obj = _index_object(g)
    if not hasattr(obj, "keys"):
        return [_dec(v) for v in obj[:]]
    if "categories" in obj and "codes" in obj:
        cats = [_dec(v) for v in obj["categories"][:]]
        return [cats[c] if c >= 0 else "" for c in obj["codes"][:]]
    if "values" in obj:
        return [_dec(v) for v in obj["values"][:]]
    raise ValueError(f"unrecognised index encoding: {sorted(obj.keys())}")


def _obs_column_kind(obs, name) -> tuple[str, Optional[list[str]], Optional[np.ndarray]]:
    """(kind, levels, codes) for one obs column. Codes are read for categoricals
    (int8/int16 — cheap) so global level frequencies can be accumulated."""
    import h5py

    o = obs[name]
    if isinstance(o, h5py.Group):
        if _dec(o.attrs.get("encoding-type", "")) == "categorical":
            return "categorical", [_dec(v) for v in o["categories"][:]], o["codes"][:]
        return "unknown", None, None
    if o.dtype.kind in "iuf":
        return "numeric", None, None
    if o.dtype.kind == "b":
        return "bool", None, None
    if o.dtype.kind in "OSU":
        return "string", None, None
    return "unknown", None, None


def _uns_name_list(ds, n: int) -> Optional[list[str]]:
    """`ds` (an .uns entry) as n distinct, non-empty names, else None."""
    import h5py

    if not isinstance(ds, h5py.Dataset) or ds.ndim != 1 or ds.shape[0] != n:
        return None
    try:
        vals = ds[()]
    except Exception:
        return None
    if getattr(vals, "dtype", None) is None or vals.dtype.kind not in "OSU":
        return None
    names = [_dec(v) for v in vals]
    if not all(names) or len(set(names)) != n:
        return None
    return names


def _obsm_names(f, key: str, n: int, section_value=None) -> tuple[Optional[list[str]], Optional[str]]:
    """(channel names, where they were found) for obsm[key], which has `n`
    columns, or (None, None).

    The rule of a single dataset (multiomics.obsm_feature_names):
    uns['<key>_names' | '<key>_channel_names' | '<key>_stainpanel' |
    '<key>_channels'], then var_names when the column count is the gene count.
    A file that holds several sections can keep .uns per section, one
    sub-dictionary each: with `section_value`, that section's own (named after
    the value, or the value plus "_uns") is read first; otherwise names that
    every sub-dictionary agrees on."""
    uns = f.get("uns")
    if uns is not None:
        for sfx in _UNS_NAME_SUFFIXES:
            k = f"{key}{sfx}"
            if k in uns:
                names = _uns_name_list(uns[k], n)
                if names:
                    return names, f"uns/{k}"
        found = []
        for sub in uns.keys():
            g = uns[sub]
            if not hasattr(g, "keys"):
                continue
            for sfx in _UNS_NAME_SUFFIXES:
                k = f"{key}{sfx}"
                names = _uns_name_list(g[k], n) if k in g else None
                if names:
                    found.append((sub, k, names))
                    break
        if found:
            if section_value is not None:
                sv = str(section_value)
                own = [x for x in found if x[0] in (sv, f"{sv}_uns")]
                if own:
                    return own[0][2], f"uns/{own[0][0]}/{own[0][1]}"
            if len({tuple(x[2]) for x in found}) == 1:
                return found[0][2], f"uns/{found[0][0]}/{found[0][1]}"
    var = f.get("var")
    if var is not None:
        try:
            genes = _read_str_index(var)
        except Exception:
            genes = []
        if len(genes) == n:
            return genes, "var"
    return None, None


def _value_sample(m) -> Optional[dict]:
    """{"integer", "dtype"} from up to _VALUE_SAMPLE stored values of a matrix
    (a sparse group or a dense dataset), or None when it cannot be read.
    `integer`: every sampled value is a non-negative whole number."""
    try:
        if hasattr(m, "keys"):
            if "data" not in m:
                return None
            ds = m["data"]
            v = np.asarray(ds[:min(_VALUE_SAMPLE, ds.shape[0])])
        else:
            if m.ndim != 2 or not m.shape[0]:
                return None
            rows = max(1, min(m.shape[0], _VALUE_SAMPLE // max(1, m.shape[1])))
            v = np.asarray(m[:rows]).ravel()
    except Exception:
        return None
    if v.dtype.kind in "iub":
        return {"integer": bool(v.size == 0 or v.min() >= 0), "dtype": str(v.dtype)}
    if v.dtype.kind != "f":
        return None
    v = v[np.isfinite(v)]
    integer = bool(v.size == 0 or (v.min() >= 0 and np.all(v == np.floor(v))))
    return {"integer": integer, "dtype": str(v.dtype)}


def _dense_rows(ds, rows=None) -> np.ndarray:
    """A dense 2-D dataset as an array, only `rows` (ascending) when given,
    read in blocks of at most _ROWS_WINDOW_DENSE consecutive file rows."""
    if rows is None:
        return np.asarray(ds[:])
    out = np.empty((rows.size,) + tuple(ds.shape[1:]), dtype=ds.dtype)
    i = 0
    while i < rows.size:
        j = int(np.searchsorted(rows, rows[i] + _ROWS_WINDOW_DENSE, side="left"))
        r = rows[i:j]
        block = np.asarray(ds[int(r[0]):int(r[-1]) + 1])
        out[i:j] = block[r - r[0]]
        i = j
    return out


def scan_file(path: str) -> dict:
    """Metadata-only scan of one .h5ad (no matrix reads)."""
    import h5py

    out: dict[str, Any] = {"path": os.path.abspath(path),
                           "file": os.path.basename(path)}
    with h5py.File(path, "r") as f:
        obs = f["obs"]
        out["n_cells"] = _index_len(obs)
        out["genes"] = _read_str_index(f["var"])

        cols: dict[str, dict] = {}
        for k in obs.keys():
            if k == _index_key(obs) or _OBS_BLOCKLIST.match(k):
                continue
            kind, levels, codes = _obs_column_kind(obs, k)
            entry: dict[str, Any] = {"kind": kind}
            if kind == "categorical":
                entry["n_levels"] = len(levels)
                entry["constant"] = len(levels) == 1
                if len(levels) == 1:
                    entry["value"] = levels[0]
                # Identifier-like columns (one level per cell) are counted but
                # never materialized — see the same guard in scan_directory.
                if len(levels) <= MAX_CATEGORICAL_LEVELS:
                    entry["levels"] = levels
                    # bincount over the file's own codes; -1 marks missing.
                    valid = codes[codes >= 0]
                    counts = np.bincount(valid, minlength=len(levels)) if valid.size \
                        else np.zeros(len(levels), dtype=np.int64)
                    entry["counts"] = counts.tolist()
            cols[k] = entry
        out["obs"] = cols

        out["obsm"] = {k: list(f["obsm"][k].shape)
                       for k in f.get("obsm", {}).keys()
                       if hasattr(f["obsm"][k], "shape")}
        out["obsm_names"] = {}
        for k, shape in out["obsm"].items():
            if len(shape) == 2 and OBSM_MIN_MATRIX_COLS <= shape[1] <= OBSM_MAX_MATRIX_COLS:
                names, src = _obsm_names(f, k, int(shape[1]))
                if names:
                    out["obsm_names"][k] = {"names": names, "source": src}

        X = f.get("X")
        if X is not None:
            if hasattr(X, "keys"):
                out["X"] = {"encoding": _dec(X.attrs.get("encoding-type", "")),
                            "nnz": int(X["data"].shape[0]),
                            "dtype": str(X["data"].dtype)}
            else:
                out["X"] = {"encoding": "dense", "shape": list(X.shape),
                            "dtype": str(X.dtype)}
        out["layers"] = list(f["layers"].keys()) if "layers" in f else []
        out["has_raw"] = "raw" in f
        # Where the expression can be read from, and whether each holds counts.
        sources = {}
        if X is not None:
            sources["X"] = _value_sample(X)
        for k in out["layers"]:
            sources[f"layers/{k}"] = _value_sample(f["layers"][k])
        out["value_sources"] = {k: v for k, v in sources.items() if v}
    return out


def _level_text(v) -> str:
    """A numeric section value as a section name: whole numbers without a point."""
    v = float(v)
    return str(int(v)) if v.is_integer() else repr(v)


def _split_codes(obs, name: str) -> tuple[list[str], np.ndarray]:
    """The levels of the .obs column a file is split into sections by, and each
    cell's code into them (-1: no value). A categorical gives its categories, a
    numeric column its distinct values as text. Raises ValueError for any other
    column."""
    import h5py

    if name not in obs:
        raise ValueError(f"there is no .obs column {name!r}")
    o = obs[name]
    if isinstance(o, h5py.Group):
        if _dec(o.attrs.get("encoding-type", "")) != "categorical":
            raise ValueError(f".obs column {name!r} cannot name sections")
        return ([_dec(v) for v in o["categories"][:]],
                np.asarray(o["codes"][:], dtype=np.int64))
    if o.dtype.kind in "iuf":
        vals = np.asarray(o[:], dtype=np.float64)
        ok = np.isfinite(vals)
        uniq, inv = np.unique(vals[ok], return_inverse=True)
        codes = np.full(vals.shape[0], -1, dtype=np.int64)
        codes[ok] = inv
        return [_level_text(u) for u in uniq], codes
    raise ValueError(f".obs column {name!r} cannot name sections")


def split_candidates(path: str) -> list[dict]:
    """The .obs columns that can split one file into sections: categorical, or
    whole numbers, with 2..MAX_SPLIT_SECTIONS values in use. The first named
    like a section column is `suggested`; it leads the list."""
    import h5py

    out = []
    with h5py.File(path, "r") as f:
        obs = f["obs"]
        idx = _index_key(obs)
        for k in obs.keys():
            if k == idx or _OBS_BLOCKLIST.match(k):
                continue
            o = obs[k]
            if isinstance(o, h5py.Group):
                if _dec(o.attrs.get("encoding-type", "")) != "categorical":
                    continue
            elif o.dtype.kind not in "iu":
                continue
            try:
                _, codes = _split_codes(obs, k)
            except ValueError:
                continue
            used = int(np.unique(codes[codes >= 0]).size)
            if 2 <= used <= MAX_SPLIT_SECTIONS:
                out.append({"obs": k, "n_sections": used,
                            "n_missing": int((codes < 0).sum()), "suggested": False})
    named = [c for c in out if _SECTION_NAME_RULE.match(c["obs"])]
    if named:
        named[0]["suggested"] = True
    out.sort(key=lambda c: (not c["suggested"], not _SECTION_NAME_RULE.match(c["obs"]),
                            c["n_sections"], c["obs"]))
    return out


def _unique_id(sid: str, taken: set) -> str:
    out, k = sid, 2
    while out in taken:
        out, k = f"{sid}_{k}", k + 1
    taken.add(out)
    return out


def scan_split(path: str, split_obs: str, base: dict = None) -> tuple[list[dict], int]:
    """The scans of the sections one file holds, one per value of `split_obs`
    that has cells. Each reads as scan_file would read that section on its own:
    its .obs levels and counts over its own cells, so a column with one value
    per section (a condition, a batch) is a section-level covariate here exactly
    as it is in a folder of files. Returns (scans, n_missing): cells with no value
    in `split_obs` belong to no section. `base` is the file's own scan_file."""
    import h5py

    base = base or scan_file(path)
    h5 = base["path"]
    with h5py.File(h5, "r") as f:
        obs = f["obs"]
        levels, codes = _split_codes(obs, split_obs)
        present = np.unique(codes[codes >= 0])
        if present.size > MAX_SPLIT_SECTIONS:
            raise ValueError(f"{split_obs!r} has {present.size} values; a file splits into "
                             f"at most {MAX_SPLIT_SECTIONS} sections")
        if not present.size:
            raise ValueError(f"no cell has a value in {split_obs!r}")
        n_sec = int(present.size)
        pos = np.full(len(levels), -1, dtype=np.int64)
        pos[present] = np.arange(n_sec)
        sec_of = np.where(codes >= 0, pos[np.maximum(codes, 0)], -1)
        n_cells = np.bincount(sec_of[sec_of >= 0], minlength=n_sec)

        # Each column's levels and counts per section, one column at a time.
        per_col: dict[str, list[dict]] = {}
        for k in base["obs"]:
            kind, lv, cd = _obs_column_kind(obs, k)
            if kind != "categorical":
                per_col[k] = [{"kind": kind}] * n_sec
                continue
            L = len(lv)
            if L > MAX_CATEGORICAL_LEVELS:
                per_col[k] = [{"kind": kind, "n_levels": L, "constant": False}] * n_sec
                continue
            ok = (sec_of >= 0) & (cd >= 0)
            if n_sec * L <= 50_000_000:
                counts = np.bincount(sec_of[ok] * L + cd[ok],
                                     minlength=n_sec * L).reshape(n_sec, L)
            else:
                counts = np.stack([np.bincount(cd[ok & (sec_of == j)], minlength=L)
                                   for j in range(n_sec)])
            entries = []
            for j in range(n_sec):
                used = np.flatnonzero(counts[j])
                e = {"kind": kind, "n_levels": int(used.size), "constant": used.size == 1,
                     "levels": [lv[i] for i in used], "counts": counts[j, used].tolist()}
                if used.size == 1:
                    e["value"] = lv[used[0]]
                entries.append(e)
            per_col[k] = entries

        # Each section's channel names: a file can keep .uns per section.
        mat_keys = [k for k, shp in base["obsm"].items()
                    if len(shp) == 2 and OBSM_MIN_MATRIX_COLS <= shp[1] <= OBSM_MAX_MATRIX_COLS]
        names_of = []
        for li in present:
            found = {}
            for k in mat_keys:
                names, src = _obsm_names(f, k, int(base["obsm"][k][1]), section_value=levels[li])
                if names:
                    found[k] = {"names": names, "source": src}
            names_of.append(found)

        # Stored values per section, from the row pointer of a row-major matrix.
        nnz = None
        X = f.get("X")
        if X is not None and hasattr(X, "keys") and "indptr" in X \
                and _dec(X.attrs.get("encoding-type", "")) == "csr_matrix":
            row_nnz = np.diff(np.asarray(X["indptr"][:], dtype=np.int64))
            ok = sec_of >= 0
            nnz = np.bincount(sec_of[ok], weights=row_nnz[ok], minlength=n_sec)

    total_nnz = int((base.get("X") or {}).get("nnz", 0))
    n_total = max(int(codes.shape[0]), 1)
    scans, taken = [], set()
    for j, li in enumerate(present):
        level = levels[li]
        n = int(n_cells[j])
        X_info = dict(base.get("X") or {})
        if X_info:
            X_info["nnz"] = int(nnz[j]) if nnz is not None else int(round(total_nnz * n / n_total))
        scan = {
            "path": h5,
            "file": f"{base['file']} · {level}",
            "section_id": _unique_id(_safe_name(level) or f"section_{j + 1}", taken),
            "split": {"obs": split_obs, "value": level},
            "n_cells": n,
            "genes": base["genes"],
            "obs": {k: per_col[k][j] for k in per_col},
            "obsm": {k: [n] + list(v[1:]) for k, v in base["obsm"].items()},
            "obsm_names": names_of[j],
            "X": X_info,
            "layers": base["layers"],
            "has_raw": base["has_raw"],
            "value_sources": base.get("value_sources") or {},
        }
        for key in ("source", "store"):
            if key in base:
                scan[key] = base[key]
        scans.append(scan)
    return scans, int((codes < 0).sum())


def _scan_store(path: str, table=None, coordinate_system=None) -> dict:
    """scan_file of a SpatialData store's table, read through the .h5ad copy the
    regular import reads (backend/spatialstore.py): cells in the chosen
    coordinate system, or at the centroids of what the table annotates. One
    section, named after the store."""
    from backend import spatialstore

    d = spatialstore.describe(path, table, coordinate_system)
    s = scan_file(spatialstore.materialize(d["path"], d=d))
    s["file"] = os.path.basename(d["path"])
    s["section_id"] = _default_section_id(d["path"])
    s["source"] = d["path"]
    s["store"] = {"path": d["path"], "table": d["table"],
                  "coordinate_system": d["coordinate_system"]}
    s["store_options"] = {"tables": [t["name"] for t in d["tables"]],
                          "coordinate_systems": list(d["coordinate_systems"])}
    return s


def _stores_in(source_dir: str) -> list[str]:
    from backend import spatialstore

    out = []
    limit = fileroot.root()
    for name in sorted(os.listdir(source_dir)):
        p = os.path.join(source_dir, name)
        if name.startswith(".") or not fileroot.allowed(p, limit):
            continue
        if os.path.isdir(p) and spatialstore.is_store(p):
            out.append(os.path.abspath(p))
    return out


def _stores_report(scans: list[dict], table=None, coordinate_system=None) -> Optional[dict]:
    """What the stores of a scan offer: every table and coordinate system any of
    them holds, and the one each was read in (the asked-for one, else the
    store's own default — shown as None when the stores differ)."""
    stores = [s for s in scans if s.get("store")]
    if not stores:
        return None
    opts = [s.get("store_options") or {} for s in stores]
    chosen_t = {s["store"]["table"] for s in stores}
    chosen_c = {s["store"]["coordinate_system"] for s in stores}
    return {
        "n": len({s["store"]["path"] for s in stores}),
        "tables": sorted({t for o in opts for t in o.get("tables", [])}),
        "coordinate_systems": sorted({c for o in opts for c in o.get("coordinate_systems", [])}),
        "table": table or (chosen_t.pop() if len(chosen_t) == 1 else None),
        "coordinate_system": coordinate_system or (chosen_c.pop() if len(chosen_c) == 1 else None),
    }


def _default_section_id(path: str) -> str:
    return _safe_name(os.path.splitext(os.path.basename(path.rstrip("/")))[0])


def union_gene_order(panels) -> list[str]:
    """The union of several gene lists: the first list in its own order, then
    each later list's NEW genes in that list's order.

    Deterministic and stable under re-import, and an identical-panel cohort
    gets exactly the first file's order — the list an intersection gave. A name
    repeated within one list is kept once. Shared with convert.py's
    multi-section import, so both multi-section paths order genes alike.
    """
    out: list[str] = []
    seen: set = set()
    for names in panels:
        for g in names:
            if g not in seen:
                seen.add(g)
                out.append(g)
    return out


def unmeasured_indices(union: list[str], panel) -> list[int]:
    """Positions in `union` of the genes `panel` does not hold, ascending —
    the `unmeasured_genes` list a section records (module docstring)."""
    have = set(panel)
    return [j for j, g in enumerate(union) if g not in have]


def _widen_columns(X_csc, present: list[int], n_total: int):
    """A CSC matrix over the measured genes, widened to the whole union.

    `present[k]` is the union position of column k, ascending. The genes in
    between become empty columns: only `indptr` grows, the index and value
    arrays are reused as they are, so an unmeasured gene costs nothing.
    """
    import scipy.sparse as sp

    counts = np.zeros(n_total, dtype=np.int64)
    counts[np.asarray(present, dtype=np.int64)] = np.diff(X_csc.indptr)
    indptr = np.concatenate([[0], np.cumsum(counts)]).astype(X_csc.indptr.dtype)
    return sp.csc_matrix((X_csc.data, X_csc.indices, indptr),
                         shape=(X_csc.shape[0], n_total))


def scan_directory(source_dir: str, pattern: str = "*.h5ad",
                   progress=None, table=None, coordinate_system=None) -> dict:
    """
    Scan a directory of harmonized sections — .h5ad files and SpatialData
    stores, one section each — and report what an atlas built from them would
    look like. Metadata only for the files; a store's table is read through its
    .h5ad copy (`_scan_store`), in `table` and `coordinate_system` when given.

    Returns a report the wizard renders and then hands back (as
    `schema["files"]` plus the user's field choices) to `build_atlas`.
    """
    if progress is None:
        progress = lambda pct, msg: None

    fileroot.check(source_dir)
    fileroot.check_pattern(pattern)
    limit = fileroot.root()
    folder = glob.escape(source_dir) if limit is not None else source_dir
    files = sorted(p for p in glob.glob(os.path.join(folder, pattern)) if fileroot.allowed(p, limit))
    stores = _stores_in(source_dir)
    if not files and not stores:
        raise ValueError(f"No files matching {pattern!r} and no SpatialData stores "
                         f"in {source_dir}")

    items = [(p, False) for p in files] + [(p, True) for p in stores]
    scans = []
    for i, (p, is_store) in enumerate(items):
        progress(int(2 + 60 * i / len(items)), f"Scanning {os.path.basename(p)}")
        try:
            scans.append(_scan_store(p, table, coordinate_system) if is_store else scan_file(p))
        except Exception as exc:
            scans.append({"path": os.path.abspath(p),
                          "file": os.path.basename(p),
                          "error": f"{type(exc).__name__}: {exc}"})
    report = _report_from_scans(scans, source_dir, pattern, progress)
    # Embeddings and matrices of separate files were fitted file by file.
    report["default_shared"] = False
    stores_info = _stores_report(scans, table, coordinate_system)
    if stores_info:
        report["stores"] = stores_info
    return report


def scan_source(path: str, split_obs=None, table=None, coordinate_system=None,
                progress=None) -> dict:
    """
    Scan ONE .h5ad file or SpatialData store as an atlas whose sections are the
    values of an .obs column (`scan_split`). `split_obs` None takes the column
    suggested by `split_candidates`; "" keeps the whole file as one section.

    The report is scan_directory's, plus `source_file` and `split`: the column
    used, every column that could be used, and how many cells have no value in
    it (they belong to no section).
    """
    if progress is None:
        progress = lambda pct, msg: None
    from backend import spatialstore

    p = fileroot.check(os.path.abspath(str(path)).rstrip("/"))
    if os.path.isdir(p):
        if not spatialstore.is_store(p):
            raise ValueError(f"{os.path.basename(p)}: not a SpatialData store")
        progress(5, f"Reading {os.path.basename(p)}")
        base = _scan_store(p, table, coordinate_system)
    elif os.path.isfile(p) and p.endswith(".h5ad"):
        progress(5, f"Scanning {os.path.basename(p)}")
        base = scan_file(p)
    else:
        raise ValueError(f"{os.path.basename(p)}: not an .h5ad file or a SpatialData store")
    candidates = split_candidates(base["path"])
    if split_obs is None:
        split_obs = next((c["obs"] for c in candidates if c["suggested"]), "")
    n_missing = 0
    if split_obs:
        progress(30, f"Splitting by {split_obs}")
        scans, n_missing = scan_split(base["path"], split_obs, base=base)
    else:
        base.setdefault("section_id", _default_section_id(p))
        scans = [base]
    report = _report_from_scans(scans, os.path.dirname(p), None, progress)
    report["source_file"] = p
    report["split"] = {"obs": split_obs or None, "candidates": candidates,
                       "n_missing": n_missing}
    # One file holds one fit over all its cells (a UMAP of the whole object),
    # so its embeddings and matrices are shared across the sections.
    report["default_shared"] = True
    stores_info = _stores_report(scans, table, coordinate_system)
    if stores_info:
        report["stores"] = stores_info
    return report


def _report_from_scans(scans: list[dict], source_dir: str, pattern, progress) -> dict:
    """Harmonize per-section scans into the atlas report (scan_directory)."""
    good = [s for s in scans if "error" not in s]
    if not good:
        raise ValueError("Every file failed to scan; see per-file errors.")

    progress(70, "Harmonizing")

    # --- genes: the UNION — the first file's genes in its order, then each
    # later file's new genes in their own order (module docstring) ----------
    gene_sets = [set(s["genes"]) for s in good]
    genes = union_gene_order([s["genes"] for s in good])
    n_shared = len(set.intersection(*gene_sets))

    # --- obs columns present in EVERY section -------------------------------
    common = set.intersection(*[set(s["obs"].keys()) for s in good])

    categoricals: dict[str, dict] = {}
    covariates: dict[str, dict] = {}
    numerics: list[str] = []

    for c in sorted(common):
        kinds = {s["obs"][c]["kind"] for s in good}
        if kinds == {"numeric"} or kinds == {"bool"}:
            numerics.append(c)
            continue
        if kinds != {"categorical"}:
            continue
        per_file = [s["obs"][c] for s in good]
        if any("levels" not in e for e in per_file):
            # At least one section blew the cardinality cap → identifier.
            categoricals[c] = {
                "levels": [], "n_levels": max(e["n_levels"] for e in per_file),
                "counts": [], "identical_across_sections": False,
                "per_file_n_levels": [e["n_levels"] for e in per_file],
                "too_many": True,
            }
            continue
        if max(e["n_levels"] for e in per_file) <= 1:
            # At most one value per file → a section-level covariate.
            #
            # `<= 1`, not `== 1`: a categorical can carry ZERO categories in a
            # section (the column exists but every cell is NA). Those
            # sections have no value for the covariate, which is missing data,
            # not a scan failure; `.get("value")` yields None and build_atlas
            # already drops Nones when it derives the level set. Reading
            # e["value"] unconditionally would raise KeyError here and abort
            # the whole scan.
            vals = [e.get("value") for e in per_file]
            present = sorted({v for v in vals if v is not None})
            covariates[c] = {"values": vals,
                             "levels": present,
                             "n_levels": len(present),
                             "n_missing": sum(1 for v in vals if v is None)}
            continue
        # Per-cell annotation: union the levels, order by TOTAL frequency
        # descending (matches convert.py's single-file convention).
        #
        # Over-cardinality columns are reported but their level list is NOT
        # retained: an identifier column such as `cell_id` has one level per
        # cell, and keeping them would turn this report — which is also the
        # /api/atlas/scan response body — into a huge payload for a field
        # that can never be encoded anyway.
        n_union = len(set().union(*[set(e["levels"]) for e in per_file]))
        identical = len({tuple(e["levels"]) for e in per_file}) == 1
        if n_union > MAX_CATEGORICAL_LEVELS:
            categoricals[c] = {
                "levels": [], "n_levels": n_union, "counts": [],
                "identical_across_sections": identical,
                "per_file_n_levels": [e["n_levels"] for e in per_file],
                "too_many": True,
            }
            continue
        total = Counter()
        for e in per_file:
            for lvl, n in zip(e["levels"], e["counts"]):
                total[lvl] += int(n)
        levels = [lvl for lvl, _ in total.most_common()]
        categoricals[c] = {
            "levels": levels,
            "n_levels": len(levels),
            "identical_across_sections": identical,
            "per_file_n_levels": [e["n_levels"] for e in per_file],
            "counts": [int(total[l]) for l in levels],
            "too_many": False,
        }

    obsm_common = set.intersection(*[set(s["obsm"].keys()) for s in good])
    obsm = {}
    for k in sorted(obsm_common):
        dims = {s["obsm"][k][1] for s in good if len(s["obsm"][k]) > 1}
        obsm[k] = {"n_dims": (dims.pop() if len(dims) == 1 else -1),
                   "consistent": len(dims) == 0}
        # A channel matrix's names: the same in every section, or the first
        # section's with `names_differ` (its channels may not line up).
        if OBSM_MIN_MATRIX_COLS <= obsm[k]["n_dims"] <= OBSM_MAX_MATRIX_COLS:
            per = [(s.get("obsm_names") or {}).get(k) or {} for s in good]
            lists = [tuple(e.get("names") or ()) for e in per]
            first = next((i for i, l in enumerate(lists) if l), None)
            if first is not None:
                obsm[k]["channel_names"] = list(lists[first])
                obsm[k]["names_source"] = per[first].get("source")
                if len(set(lists)) > 1:
                    obsm[k]["names_differ"] = True

    # Where the expression can be read from: the sources every section has, and
    # whether each holds integer counts in every section. The default is the
    # first that does — X, then a layer whose name says counts, then any layer —
    # else X.
    common_src = set.intersection(*[set((s.get("value_sources") or {}).keys()) for s in good])
    order = (["X"] if "X" in common_src else []) + sorted(k for k in common_src if k != "X")
    sources = [{"source": k,
                "integer": all(s["value_sources"][k].get("integer") for s in good),
                "dtype": good[0]["value_sources"][k].get("dtype")}
               for k in order]
    ints = [e["source"] for e in sources if e["integer"]]
    countish = [k for k in ints if k != "X" and re.search(r"count", k, re.IGNORECASE)]
    default_src = ("X" if "X" in ints else (countish or ints or ["X"])[0])

    # Section ids name shard folders, so they are unique: two sources whose
    # names reduce to the same id (a.h5ad beside a.zarr) get a suffix.
    taken: set = set()
    section_ids = [_unique_id(s.get("section_id") or _default_section_id(s["path"]), taken)
                   for s in good]

    report = {
        "source_dir": os.path.abspath(source_dir),
        "pattern": pattern,
        "n_files": len(scans),
        "n_ok": len(good),
        "errors": [{"file": s["file"], "error": s["error"]}
                   for s in scans if "error" in s],
        "total_cells": int(sum(s["n_cells"] for s in good)),
        "total_nnz": int(sum(s.get("X", {}).get("nnz", 0) for s in good)),
        # `names` is what build_atlas writes: the union. `n_common` counts the
        # genes every file measured; the import screen reports both, and each
        # file's own panel size below.
        "genes": {"n_common": n_shared,
                  "n_union": len(genes),
                  "identical_order": len({tuple(s["genes"]) for s in good}) == 1,
                  "names": genes},
        "categoricals": categoricals,
        "section_covariates": covariates,
        "numeric_obs": sorted(numerics),
        "obsm": obsm,
        "expression": {"sources": sources, "default": default_src},
        "layers": sorted(set().union(*[set(s["layers"]) for s in good])),
        "files": [{"path": s["path"],
                   "file": s["file"],
                   "section_id": section_ids[k],
                   # Where the section comes from, when that is not `path`
                   # itself: a store (read through its .h5ad copy), or the
                   # rows of a file that holds several sections.
                   **({"source": s["source"]} if s.get("source") else {}),
                   **({"store": s["store"]} if s.get("store") else {}),
                   **({"split": s["split"]} if s.get("split") else {}),
                   "n_cells": s["n_cells"],
                   "nnz": s.get("X", {}).get("nnz", 0),
                   # This file's own panel, and how much of the union it lacks.
                   "n_genes": len(gene_sets[k]),
                   "n_genes_unmeasured": len(genes) - len(gene_sets[k]),
                   # `.get`: a section whose categorical is empty has no value
                   # for that covariate — see the `<= 1` branch above.
                   "covariates": {c: s["obs"][c].get("value")
                                  for c in covariates if c in s["obs"]}}
                  for k, s in enumerate(good)],
    }
    progress(100, f"Scanned {len(good)} sections · {report['total_cells']:,} cells")
    return report


# ---------------------------------------------------------------------------
# Per-section shard writer
# ---------------------------------------------------------------------------

def _record_layout(spatial_mode: str,
                   categorical_fields: list[tuple[str, str]],
                   continuous_fields: list[str]) -> list[dict]:
    """
    cells.bin record layout for an atlas shard.

    Deliberately has NO `section` field: the section is implied by which shard
    the record came from, and the frontend synthesizes a section index while
    composing. Otherwise identical in spirit to convert._build_record_layout
    (4-byte tail alignment included) so the frontend's decoder is shared.
    """
    layout: list[dict] = []
    offset = 0

    def add(name, dtype, role):
        nonlocal offset
        layout.append({"name": name, "dtype": dtype, "role": role, "offset": offset})
        offset += _DTYPE_SIZE[dtype]

    add("x", "f32", "x")
    add("y", "f32", "y")
    if spatial_mode == "3d":
        add("z", "f32", "z")
    for name, dtype in categorical_fields:
        add(name, dtype, "categorical")
    for name in continuous_fields:
        add(name, "f32", "continuous")
    pad = (4 - (offset % 4)) % 4
    for i in range(pad):
        add(f"_pad{i}", "u8", "padding")
    return layout


def _write_cells_bin(path: str, n: int, layout: list[dict],
                     buffers: dict[str, np.ndarray]) -> int:
    m = {"f32": "<f4", "u8": "<u1", "u16": "<u2", "u32": "<u4"}
    rec = np.dtype([(c["name"], m[c["dtype"]]) for c in layout])
    buf = np.zeros(n, dtype=rec)
    for c in layout:
        if c["name"] in buffers:
            buf[c["name"]] = buffers[c["name"]]
    buf.tofile(path)
    return os.path.getsize(path)


def _lod_counts(n_cells: int) -> list[int]:
    """Prefix length of the shuffled section at each LOD level."""
    return [int(min(n_cells, max(1, round(n_cells * f)))) if f < 1.0 else int(n_cells)
            for f in LOD_FRACTIONS]


def _atlas_values(out_dir: str, meta: dict, schema: dict, value_dtype: str, progress) -> dict:
    """meta.genes.values for a new atlas: declared, integers, or detected."""
    declared = (schema.get("genes") or {}).get("values")
    if isinstance(declared, dict) and declared.get("kind") in KINDS:
        out = {k: declared[k] for k in ("kind", "target_sum", "log_base") if k in declared}
    elif value_dtype == "u16":
        out = {"kind": "counts"}
    else:
        found = detect_dataset(out_dir, meta)
        out = {k: found[k] for k in ("kind", "target_sum", "log_base") if k in found}
        progress(95, f"Gene values read as {out['kind']}"
                     + ("" if found.get("confident") else " (a best guess: set genes.values to be sure)"))
    out["origin"] = "file"
    return out


def _genes_summary(total_nnz: int, file_size: int, value_dtype: str, checksum: str) -> dict:
    """A section's `genes` entry (section.json and meta.sections[]), one shape
    for every shard whichever way it was written. `checksum` is the shard's
    gene_counts.bin SHA-1, as in its gene_index.json: the browser keys the
    shard's URLs on this entry, so they change with the content."""
    return {"total_nnz": int(total_nnz), "file_size": int(file_size), "checksum": checksum,
            "value_dtype": value_dtype, "layout": genecodec.LAYOUT}


def _write_gene_counts(X_csc, gene_names, out_dir, value_dtype, lod_cells):
    """
    This shard's gene_counts.bin in the packed layout — one block per gene, in
    gene order (backend/genecodec.py) — and its gene_index.json, with the LOD
    cut table and the keys convert._write_gene_counts writes (max_counts the
    largest finite value, `checksum` the file's SHA-1; strict JSON).

    Row indices are already in shuffled space and sorted ascending within each
    column, so for LOD level L (keep cells `< lod_cells[L]`) the retained
    entries are exactly the first `cut` of them. Those cuts are recorded per
    gene per level; the first `cut` entries of a block decode from its header,
    its escapes and the first `cut` bytes of its gaps and values, which is what
    makes a subsampled gene fetch two Range requests instead of a full-column
    download plus a client-side filter.

    `value_dtype` is the atlas's request. u16 is kept only if it keeps every
    value of this shard (convert._u16_cast); otherwise the shard is written
    again, whole, as f32, and the returned summary carries `u16_switch`
    ({gene, reason}, never stored) so build_atlas makes the whole atlas f32.
    Returns the section's genes summary (_genes_summary).
    """
    n_cells, n_genes = X_csc.shape
    bin_path = os.path.join(out_dir, "gene_counts.bin")
    cols, value_dtype, switch = _write_gene_blocks_checked(X_csc, bin_path, value_dtype)

    cuts = [[] for _ in lod_cells]
    for g in range(n_genes):
        s, e = X_csc.indptr[g], X_csc.indptr[g + 1]
        nnz = int(e - s)
        if nnz == 0:
            for L in range(len(lod_cells)):
                cuts[L].append(0)
            continue
        idx = X_csc.indices[s:e].astype(np.uint32, copy=False)
        for L, k in enumerate(lod_cells):
            cuts[L].append(int(np.searchsorted(idx, k, side="left"))
                           if k < n_cells else nnz)

    index = {
        "n_cells": int(n_cells),
        "n_genes": int(n_genes),
        "layout": genecodec.LAYOUT,
        "value_dtype": value_dtype,
        "index_dtype": "u4",
        "genes": gene_names,
        "offsets": cols["offsets"],
        "lengths": cols["lengths"],
        "nnz": cols["nnz"],
        "n_esc_idx": cols["n_esc_idx"],
        "n_esc_val": cols["n_esc_val"],
        "max_counts": cols["max_counts"],
        "lod_fractions": LOD_FRACTIONS,
        "lod_cells": lod_cells,
        "lod_cuts": cuts,
        "total_nnz": int(sum(cols["nnz"])),
        "file_size": int(os.path.getsize(bin_path)),
        "checksum": cols["checksum"],
    }
    with open(os.path.join(out_dir, "gene_index.json"), "w") as f:
        # Strict JSON: the browser's JSON.parse refuses NaN / Infinity tokens.
        json.dump(index, f, separators=(",", ":"), allow_nan=False)
    out = _genes_summary(index["total_nnz"], index["file_size"], value_dtype, index["checksum"])
    if switch:
        out["u16_switch"] = {"gene": gene_names[switch[0]], "reason": switch[1]}
    return out


def _reencode_shard_f32(sec_dir: str) -> dict:
    """Write one u16 shard's gene_counts.bin again as f32, from its own values,
    so that it shares the atlas's dtype once another shard had to be f32.

    Its values are exact: u16 was kept only because it kept every source value
    (convert._u16_cast), and every u16 integer is a float32, so the result is
    the shard a build in f32 writes (a stored -0.0 comes back as 0.0, the same
    value). Indices, nnz, max_counts and the LOD cuts do not change; the blocks,
    offsets, lengths, escapes, file size and checksum (the SHA-1 of the f32 file,
    hashed as it is written) do, in gene_index.json and in section.json's genes
    summary, which is returned.
    """
    gi_path = os.path.join(sec_dir, "gene_index.json")
    bin_path = os.path.join(sec_dir, "gene_counts.bin")
    with open(gi_path) as fh:
        gi = json.load(fh)
    genecodec.check_index(gi, gi_path)
    if gi["value_dtype"] != "u16":
        raise ValueError(f"{gi_path}: value_dtype {gi['value_dtype']!r}, not u16")
    offsets, lengths, n_esc_idx, n_esc_val = [], [], [], []
    offset = 0
    sha1 = hashlib.sha1()
    tmp = f"{bin_path}.{os.getpid()}.f32.tmp"
    try:
        with open(bin_path, "rb") as src, open(tmp, "wb") as dst:
            for g in range(int(gi["n_genes"])):
                idx, vals = genecodec.read_gene(src, gi, g)
                if not idx.size:
                    offsets.append(offset); lengths.append(0)
                    n_esc_idx.append(0); n_esc_val.append(0)
                    continue
                block, ne, nv = genecodec.encode_block(idx, vals.astype(np.float32), "f32")
                dst.write(block)
                sha1.update(block)
                offsets.append(offset); lengths.append(len(block))
                n_esc_idx.append(ne); n_esc_val.append(nv)
                offset += len(block)
        os.replace(tmp, bin_path)
        tmp = None
    finally:
        if tmp and os.path.exists(tmp):
            os.remove(tmp)
    gi.update(value_dtype="f32", offsets=offsets, lengths=lengths,
              n_esc_idx=n_esc_idx, n_esc_val=n_esc_val,
              file_size=int(os.path.getsize(bin_path)), checksum=sha1.hexdigest())
    with open(gi_path, "w") as f:
        json.dump(gi, f, separators=(",", ":"), allow_nan=False)
    summary = _genes_summary(gi["total_nnz"], gi["file_size"], "f32", gi["checksum"])
    sj = os.path.join(sec_dir, "section.json")
    with open(sj) as fh:
        info = json.load(fh)
    info["genes"] = summary
    with open(sj, "w") as fh:
        json.dump(info, fh, separators=(",", ":"), default=_json_default)
    return summary


def _write_embedding_bin(path: str, xy: np.ndarray) -> dict:
    """Interleaved f32 xy in the shard's shuffled row order.

    convert.py writes embeddings as CSV; at millions of cells that is a large
    text file parsed one line at a time. Binary is about a third of the size
    and a single typed-array view, so atlas shards use it and the frontend
    picks the format from the file extension recorded in meta.json.
    """
    arr = np.asarray(xy, dtype=np.float32)
    arr.tofile(path)
    finite = arr[np.isfinite(arr).all(axis=1)] if arr.size else arr
    return {
        "file_size": int(os.path.getsize(path)),
        "x_min": float(finite[:, 0].min()) if finite.size else 0.0,
        "x_max": float(finite[:, 0].max()) if finite.size else 0.0,
        "y_min": float(finite[:, 1].min()) if finite.size else 0.0,
        "y_max": float(finite[:, 1].max()) if finite.size else 0.0,
    }


def _section_rows(obs, split: dict) -> np.ndarray:
    """The rows (ascending) of the cells whose `split["obs"]` is `split["value"]`."""
    levels, codes = _split_codes(obs, split["obs"])
    value = str(split["value"])
    hits = [i for i, lvl in enumerate(levels) if lvl == value]
    if not hits:
        raise ValueError(f"no cell has {split['obs']} = {value!r}")
    rows = np.flatnonzero(codes == hits[0])
    if not rows.size:
        raise ValueError(f"no cell has {split['obs']} = {value!r}")
    return rows


def _obs_labels(obs, name: str, rows=None) -> np.ndarray:
    """One categorical .obs column's labels (str | None) for `rows` (every
    row when None), spelt as backend/hierarchy.py reads them."""
    import h5py

    o = obs[name]
    if not (isinstance(o, h5py.Group) and _dec(o.attrs.get("encoding-type", "")) == "categorical"):
        raise ValueError(f".obs column {name!r} is not categorical")
    levels = [_dec(v) for v in o["categories"][:]]
    codes = np.asarray(o["codes"][:], dtype=np.int64)
    if rows is not None:
        codes = codes[rows]
    return np.asarray(levels + [None], dtype=object)[np.where(codes < 0, len(levels), codes)]


def _hierarchy_fix(obs, rows, fix: dict, sid: str):
    """
    A repaired cell-type hierarchy (backend/hierarchy.py), on one section's
    cells: "drop" narrows `rows` to the cells kept; "split" gives each cell its
    finest label after the split. Returns (rows, per-cell labels or None).
    """
    import pandas as pd

    from backend.hierarchy import drop_mask, split_leaf

    frame = pd.DataFrame({c: _obs_labels(obs, c, rows) for c in fix["chain"]})
    if "drop" in fix:
        keep = drop_mask(frame, fix["drop"])
        rows = rows[keep] if rows is not None else np.flatnonzero(keep)
        if not rows.size:
            raise ValueError(f"section {sid}: every cell has a category that is left out")
        return rows, None
    return rows, split_leaf(frame, fix["chain"], {tuple(k): v for k, v in fix["leaf_map"]})


def _codes_onto(labels, levels, missing: int, np_dt) -> np.ndarray:
    """Per-cell labels (str | None) as indices into `levels`; `missing` for a
    cell with none, or with one `levels` does not have."""
    import pandas as pd

    k, u = pd.factorize(np.asarray(labels, dtype=object), use_na_sentinel=True)
    pos = {lvl: i for i, lvl in enumerate(levels)}
    lut = np.array([pos.get(str(x), missing) for x in u] + [missing], dtype=np_dt)
    return lut[np.where(k < 0, len(u), k)]


def _read_matrix(grp, rows=None):
    """The matrix at `grp` (a sparse group or a dense dataset) as CSR, only
    `rows` (ascending) when given.

    A row-major matrix is read in windows of stored values: a window covers
    consecutive file rows holding at most _ROWS_WINDOW_NNZ values, and only the
    wanted rows are kept from it — one read for a section stored contiguously,
    bounded memory for one whose cells are interleaved with others'. A
    column-major matrix cannot be read by rows; build_atlas gives split
    sections a row-major copy instead (`_row_major_copy`).
    """
    import scipy.sparse as sp

    if hasattr(grp, "keys") and "data" in grp:
        enc = _dec(grp.attrs.get("encoding-type", "csr_matrix"))
        shape = tuple(int(v) for v in grp.attrs["shape"])
        if rows is None or enc != "csr_matrix":
            cls = sp.csr_matrix if enc == "csr_matrix" else sp.csc_matrix
            X = cls((grp["data"][:], grp["indices"][:], grp["indptr"][:]), shape=shape)
            return X.tocsr() if rows is None else X.tocsr()[rows]
        indptr = np.asarray(grp["indptr"][:], dtype=np.int64)
        data_ds, ind_ds = grp["data"], grp["indices"]
        lens = indptr[rows + 1] - indptr[rows]
        out_ptr = np.zeros(rows.size + 1, dtype=np.int64)
        np.cumsum(lens, out=out_ptr[1:])
        data = np.empty(int(out_ptr[-1]), dtype=data_ds.dtype)
        ind = np.empty(int(out_ptr[-1]), dtype=ind_ds.dtype)
        i = 0
        while i < rows.size:
            lo = int(indptr[rows[i]])
            j = i + 1
            while j < rows.size and indptr[rows[j] + 1] - lo <= _ROWS_WINDOW_NNZ:
                j += 1
            hi = int(indptr[rows[j - 1] + 1])
            wd, wi = data_ds[lo:hi], ind_ds[lo:hi]
            starts = indptr[rows[i:j]] - lo
            seg = lens[i:j]
            if seg.sum():
                # Every kept position, as the window's own offsets.
                take = np.repeat(starts - np.concatenate(([0], np.cumsum(seg)[:-1])), seg) \
                    + np.arange(int(seg.sum()))
                data[out_ptr[i]:out_ptr[j]] = wd[take]
                ind[out_ptr[i]:out_ptr[j]] = wi[take]
            i = j
        return sp.csr_matrix((data, ind, out_ptr), shape=(rows.size, shape[1]))
    if rows is None:
        return sp.csr_matrix(np.asarray(grp[:]))
    # Blocks of at most _ROWS_WINDOW_DENSE consecutive FILE rows, so a block
    # never spans more of the file than that, however the rows interleave.
    blocks, i = [], 0
    while i < rows.size:
        j = int(np.searchsorted(rows, rows[i] + _ROWS_WINDOW_DENSE, side="left"))
        r = rows[i:j]
        block = np.asarray(grp[int(r[0]):int(r[-1]) + 1])
        blocks.append(sp.csr_matrix(block[r - r[0]]))
        i = j
    return sp.vstack(blocks, format="csr")


def _row_major_copy(path: str, source: str, out_dir: str) -> str:
    """A copy of `path` whose matrix at `source` is stored by rows (CSR), for a
    file split into sections whose matrix is stored by columns: every section
    then reads only its own rows (`_read_matrix`). Everything else is copied as
    it is."""
    import h5py

    os.makedirs(out_dir, exist_ok=True)
    out = os.path.join(out_dir, os.path.basename(path))
    with h5py.File(path, "r") as src, h5py.File(out, "w") as dst:
        for k, v in src.attrs.items():
            dst.attrs[k] = v
        for key in src.keys():
            if key == source.split("/")[0] and source != key:
                g = dst.create_group(key)
                for a, b in src[key].attrs.items():
                    g.attrs[a] = b
                for sub in src[key].keys():
                    if f"{key}/{sub}" != source:
                        src.copy(src[key][sub], g, name=sub)
                continue
            if key != source:
                src.copy(src[key], dst, name=key)
        X = _read_matrix(src[source])
        g = dst.create_group(source)
        g.attrs["encoding-type"] = "csr_matrix"
        g.attrs["encoding-version"] = "0.1.0"
        g.attrs["shape"] = np.asarray(X.shape, dtype=np.int64)
        g.create_dataset("data", data=X.data)
        g.create_dataset("indices", data=X.indices)
        g.create_dataset("indptr", data=X.indptr.astype(np.int64))
    return out


def _drop_copies(copies, dirs, stores=()) -> None:
    """Remove the copies build_atlas read sections from (stores' table copies,
    row-major copies), and every other copy of the same stores — those a scan
    made in a table or coordinate system the import did not keep. Never fatal."""
    import shutil

    if copies or stores:
        from backend import spatialstore
        for p in dict.fromkeys(copies):
            spatialstore.release(p)
        for p in dict.fromkeys(stores):
            spatialstore.release_all(p)
    for d in dirs:
        shutil.rmtree(d, ignore_errors=True)


def _stored_by_columns(path: str, source: str) -> bool:
    """Is the matrix at `source` in this .h5ad stored by columns (CSC)?"""
    import h5py

    with h5py.File(path, "r") as f:
        if source not in f:
            return False
        g = f[source]
        return (hasattr(g, "keys") and "data" in g
                and _dec(g.attrs.get("encoding-type", "")) == "csc_matrix")


def build_section(job: dict) -> dict:
    """
    Convert ONE .h5ad into `sections/<section_id>/` — or, with `job["split"]`,
    the rows of one that holds several sections.

    Runs in a worker process: `job` must be plain JSON-able data, and the
    return value is a per-section meta dict merged into meta.json by the
    parent. Never raises — a failed section is reported and skipped so one bad
    file cannot abort a whole cohort's import.
    """
    try:
        return _build_section_inner(job)
    except Exception as exc:
        return {"section_id": job.get("section_id"),
                "error": f"{type(exc).__name__}: {exc}",
                "traceback": traceback.format_exc(limit=6)}


def _build_section_inner(job: dict) -> dict:
    import h5py
    import scipy.sparse as sp

    path = job["path"]
    sid = job["section_id"]
    out_dir = job["out_dir"]
    spatial_mode = job["spatial_mode"]
    os.makedirs(out_dir, exist_ok=True)

    cat_specs = job["categoricals"]          # [{obs, field, levels, dtype}]
    cont_specs = job["continuous"]           # [{obs, field}]
    emb_specs = job["embeddings"]            # [{name, obsm_key, file}]
    layout = job["record_layout"]
    genes_cfg = job["genes"]

    split = job.get("split")
    fix = job.get("hierarchy_fix")
    with h5py.File(path, "r") as f:
        obs = f["obs"]
        # A section that is part of a larger file reads only its own rows;
        # `pick` takes them from any per-cell array of the file. A repaired
        # cell-type hierarchy can leave cells out, so it comes first.
        rows = _section_rows(obs, split) if split else None
        new_leaf = None
        if fix:
            rows, new_leaf = _hierarchy_fix(obs, rows, fix, sid)
        n = int(rows.size) if rows is not None else _index_len(obs)
        pick = (lambda a: a[rows]) if rows is not None else (lambda a: a)

        # Deterministic permutation: seeded by the section id, so re-importing
        # the same cohort reproduces byte-identical shards.
        seed = int.from_bytes(sid.encode("utf-8")[:8].ljust(8, b"\0"), "little")
        perm = np.random.default_rng(seed % (2**63)).permutation(n)

        # --- coordinates (section-local: bbox moved to the origin) ---------
        coords = pick(np.asarray(f["obsm"][job["spatial_key"]][:], dtype=np.float64))
        ndim = 3 if spatial_mode == "3d" else 2
        coords = coords[:, :ndim]
        finite = np.isfinite(coords).all(axis=1)
        if not finite.any():
            raise ValueError(f"section {sid}: no finite spatial coordinates")
        mins = coords[finite].min(axis=0)
        maxs = coords[finite].max(axis=0)
        local = (coords - mins).astype(np.float32)

        buffers: dict[str, np.ndarray] = {
            "x": local[perm, 0], "y": local[perm, 1],
        }
        if ndim == 3:
            buffers["z"] = local[perm, 2]

        # --- categoricals, remapped onto the ATLAS-GLOBAL level order ------
        for spec in cat_specs:
            levels = spec["levels"]
            dtype = spec["dtype"]
            missing = _missing_idx_for(dtype)
            np_dt = np.uint8 if dtype == "u8" else np.uint16
            if new_leaf is not None and spec["field"] == job.get("celltype_field"):
                buffers[spec["field"]] = _codes_onto(new_leaf, levels, missing, np_dt)[perm]
                continue
            g = obs[spec["obs"]]
            local_levels = [_dec(v) for v in g["categories"][:]]
            codes = pick(g["codes"][:])
            # local level index -> global level index
            gmap = {lvl: i for i, lvl in enumerate(levels)}
            lut = np.full(len(local_levels) + 1, missing, dtype=np_dt)
            for i, lvl in enumerate(local_levels):
                if lvl in gmap:
                    lut[i] = gmap[lvl]
            safe = np.where(codes < 0, len(local_levels), codes)
            buffers[spec["field"]] = lut[safe][perm]

        # --- continuous ----------------------------------------------------
        for spec in cont_specs:
            v = pick(np.asarray(obs[spec["obs"]][:], dtype=np.float32))
            buffers[spec["field"]] = v[perm]

        cells_size = _write_cells_bin(
            os.path.join(out_dir, "cells.bin"), n, layout, buffers)

        # --- embeddings ----------------------------------------------------
        emb_out = []
        for spec in emb_specs:
            key = spec["obsm_key"]
            if key not in f["obsm"]:
                continue
            xy = pick(np.asarray(f["obsm"][key][:, :2], dtype=np.float32))[perm]
            info = _write_embedding_bin(os.path.join(out_dir, spec["file"]), xy)
            emb_out.append({"name": spec["name"], **info})

        # --- dense channel matrices ------------------------------------------
        # convert.py's layout, one per shard: each channel's values in the
        # shard's row order, so a channel's first `count` values are the cells
        # of the first `count` rows of cells.bin, at every level of detail.
        obsm_out = {}
        for spec in job.get("obsm_matrices") or []:
            key = spec["obsm_key"]
            if key not in f["obsm"]:
                continue
            mat = _dense_rows(f["obsm"][key], rows).astype(np.float32, copy=False)[perm]
            _write_obsm_matrix(mat, spec["channel_names"], out_dir, name=spec["name"])
            safe = _safe_name(spec["name"])
            with open(os.path.join(out_dir, f"obsm_{safe}_index.json")) as fh:
                idx = json.load(fh)
            obsm_out[spec["name"]] = {"file": f"obsm_{safe}.bin", "offsets": idx["offsets"]}
            del mat

        # --- genes ---------------------------------------------------------
        gene_summary = None
        u16_switch = None
        unmeasured: list[int] = []
        if genes_cfg.get("enabled", True):
            src = genes_cfg.get("source", "X")
            X = _read_matrix(f[src] if src != "X" else f["X"], rows)
            # Take this file's columns in ATLAS order, then apply the same row
            # permutation as cells.bin. The atlas list is the union of every
            # file's panel (module docstring), so a gene this file lacks gets
            # an empty column and its index goes on `unmeasured`.
            var_names = _read_str_index(f["var"])
            pos = {g: i for i, g in enumerate(var_names)}
            names = genes_cfg["names"]
            present = [j for j, g in enumerate(names) if g in pos]
            unmeasured = unmeasured_indices(names, pos)
            cols = np.array([pos[names[j]] for j in present], dtype=np.int64)
            X = X.tocsr()[perm][:, cols].tocsc()
            X.sort_indices()
            if unmeasured:
                X = _widen_columns(X, present, len(names))
            gene_summary = _write_gene_counts(
                X, names, out_dir,
                genes_cfg.get("value_dtype", "u16"), _lod_counts(n))
            # Which gene made this shard f32: for build_atlas's WARN, not stored.
            u16_switch = gene_summary.pop("u16_switch", None)

        # --- rail thumbnail -------------------------------------------------
        thumb = None
        if job.get("thumbnail", True):
            ct_field = job.get("celltype_field")
            thumb = render_thumbnail(
                out_dir,
                x_layout=buffers["x"], y_layout=buffers["y"],
                z=buffers.get("z"), spatial_mode=spatial_mode,
                cell_types=job.get("cell_types") or None,
                type_idx=buffers.get(ct_field) if ct_field else None,
                cell_type_colors=job.get("cell_type_colors") or None,
                width=320, height=200)

        # --- per-section summaries over every cell: cell-type counts for the
        # Atlas tab (composition, differential abundance); categorical counts
        # and continuous summaries for the Assistant's section index, the
        # p1/p99 also for each continuous field's global range -------------
        stats = {}
        ct_field = job.get("celltype_field")
        if ct_field and ct_field in buffers:
            n_levels = len(job.get("cell_types") or [])
            v = buffers[ct_field].astype(np.int64)
            v = v[v < n_levels]
            stats["cell_type_counts"] = np.bincount(
                v, minlength=n_levels).tolist()
        for spec in cat_specs:
            if spec["field"] == ct_field:
                continue
            n_levels = len(spec["levels"])
            v = buffers[spec["field"]].astype(np.int64)
            v = v[v < n_levels]
            stats.setdefault("categorical_counts", {})[spec["field"]] = \
                np.bincount(v, minlength=n_levels).tolist()
        for spec in cont_specs:
            v = buffers[spec["field"]]
            v = v[np.isfinite(v)]
            if v.size:
                stats.setdefault("continuous", {})[spec["field"]] = {
                    "median": float(np.median(v)),
                    "mean": float(v.mean()),
                    "p1": float(np.percentile(v, 1)),
                    "p99": float(np.percentile(v, 99)),
                }

    info = {
        "section_id": sid,
        "label": job.get("label") or sid,
        "index": job["index"],
        "dir": f"sections/{sid}",
        "n_cells": n,
        "x_min": 0.0, "x_max": float(maxs[0] - mins[0]),
        "y_min": 0.0, "y_max": float(maxs[1] - mins[1]),
        "width": float(maxs[0] - mins[0]),
        "height": float(maxs[1] - mins[1]),
        "source_bbox": [float(mins[0]), float(maxs[0]),
                        float(mins[1]), float(maxs[1])],
        "covariates": job.get("covariates", {}),
        "cells_bin_size": cells_size,
        "genes": gene_summary,
        # Only when this section's panel lacks some atlas genes: an absent key
        # means every gene was measured (module docstring).
        **({"unmeasured_genes": unmeasured} if unmeasured else {}),
        "embeddings": emb_out,
        **({"obsm": obsm_out} if obsm_out else {}),
        "lod_cells": _lod_counts(n),
        "has_thumbnail": bool(thumb),
        "stats": stats,
        "source_file": job.get("source") or os.path.abspath(path),
        # The .obs value that made this section, when its file held several.
        **({"source_split": dict(split)} if split else {}),
    }
    if ndim == 3:
        info["z_min"] = 0.0
        info["z_max"] = float(maxs[2] - mins[2])
    with open(os.path.join(out_dir, "section.json"), "w") as fh:
        json.dump(info, fh, separators=(",", ":"), default=_json_default)
    return {**info, "_u16_switch": u16_switch} if u16_switch else info


# ---------------------------------------------------------------------------
# The import's picture: a few points of each section
# ---------------------------------------------------------------------------
PREVIEW_POINTS_MAX = 2000         # every section together, per key
PREVIEW_POINTS_PER_SECTION = 500  # at most, as one file's (introspect.POINT_PREVIEW_MAX)


def preview_points(schema: dict, keys) -> dict:
    """
    Points of an import schema's sections (`files`, each its `split`'s rows or
    the whole file), for the picture the Convert step draws while it runs:
    {"points": {obsm key: {"kind": "points", "sample": [[x, y], ...],
    "n_sampled", "n_total"}}, "sections": [preview or None, one per file]}.

    Each section gives evenly spread rows, at most PREVIEW_POINTS_PER_SECTION
    and PREVIEW_POINTS_MAX in all, read from the file as it is. The spatial
    key's sections are laid out side by side in a grid, as the viewer lays
    them out, and `sections` holds each one's own sample of it; other keys
    share one space. A SpatialData store, a key that is not a 2-D array of two
    or more columns, and a file or section that cannot be read give no points.
    """
    import h5py

    files = list(schema.get("files") or [])
    spatial = (schema.get("spatial") or {}).get("obsm_key") or None
    keys = [k for k in dict.fromkeys(keys or []) if isinstance(k, str) and k]
    per_file = {k: [None] * len(files) for k in keys}
    n_rows = {k: [0] * len(files) for k in keys}
    if not files or not keys:
        return {"points": {}, "sections": [None] * len(files)}
    per = max(1, min(PREVIEW_POINTS_PER_SECTION, PREVIEW_POINTS_MAX // len(files)))

    by_path: dict = {}
    for i, f in enumerate(files):
        if isinstance(f, dict) and not f.get("store") and isinstance(f.get("path"), str):
            by_path.setdefault(f["path"], []).append(i)
    for path, members in by_path.items():
        try:
            fh = h5py.File(path, "r")
        except Exception:                                   # noqa: BLE001
            continue
        with fh:
            obsm = fh.get("obsm")
            for i in members:
                split = files[i].get("split")
                try:
                    rows = _section_rows(fh["obs"], split) if split else None
                except Exception:                           # noqa: BLE001
                    continue
                for k in keys:
                    ds = obsm.get(k) if obsm is not None else None
                    if not isinstance(ds, h5py.Dataset) or ds.ndim != 2 or ds.shape[1] < 2:
                        continue
                    n = int(rows.size) if rows is not None else int(ds.shape[0])
                    if not n:
                        continue
                    pick = np.unique(np.linspace(0, n - 1, num=min(per, n)).astype(np.int64))
                    try:
                        pts = np.asarray(ds[rows[pick] if rows is not None else pick],
                                         dtype=np.float64)[:, :2]
                    except Exception:                       # noqa: BLE001
                        continue
                    per_file[k][i] = pts[np.isfinite(pts).all(axis=1)]
                    n_rows[k][i] = n

    def preview(pts, n_total):
        return {"kind": "points", "sample": pts.tolist(),
                "n_sampled": int(len(pts)), "n_total": int(n_total)}

    out = {}
    for k in keys:
        parts = [p for p in per_file[k] if p is not None and len(p)]
        if not parts:
            continue
        if k == spatial and len(parts) > 1:
            parts = _side_by_side(parts)
        out[k] = preview(np.concatenate(parts), sum(n_rows[k]))
    sections = [preview(p, n_rows[spatial][i]) if p is not None and len(p) else None
                for i, p in enumerate(per_file.get(spatial) or [None] * len(files))]
    return {"points": out, "sections": sections}


def _side_by_side(parts: list) -> list:
    """Point sets moved into a near-square grid, each from its own corner, with
    8% of the mean section size between them (atlas.js computeLayout)."""
    lo = [p.min(axis=0) for p in parts]
    size = [p.max(axis=0) - q for p, q in zip(parts, lo)]
    w = max(float(s[0]) for s in size)
    h = max(float(s[1]) for s in size)
    gap = 0.08 * float(np.mean([max(float(s[0]), float(s[1])) for s in size]))
    cols = int(math.ceil(math.sqrt(len(parts))))
    return [p - q + np.array([(i % cols) * (w + gap), (i // cols) * (h + gap)])
            for i, (p, q) in enumerate(zip(parts, lo))]


# ---------------------------------------------------------------------------
# Atlas build
# ---------------------------------------------------------------------------

def build_atlas(schema: dict, out_root: str, progress=None,
                max_workers: int = 8, manifest_lock=None, on_name=None) -> dict:
    """Build a sharded atlas dataset from `schema` (see `_build_atlas`). The
    copies sections are read from (a store's table, a row-major copy of a file
    split into sections) are removed when it ends, however it ends."""
    temp = {"copies": [], "dirs": [], "stores": []}
    try:
        return _build_atlas(schema, out_root, progress, max_workers,
                            manifest_lock, on_name, temp)
    finally:
        _drop_copies(temp["copies"], temp["dirs"], temp["stores"])


def _build_atlas(schema: dict, out_root: str, progress, max_workers: int,
                 manifest_lock, on_name, temp: dict) -> dict:
    """
    Build a sharded atlas dataset from `schema`. `manifest_lock` (the server's)
    is held around the manifest update (convert.update_manifest); `on_name(name)`
    is called once with the target name before its folder is made (the server
    claims it there).

    schema = {
      "name", "title",
      "source_dir", "pattern",              # a folder of .h5ad files and stores,
      "source_file", "split_obs",           # or ONE file or store split by a column
      "table", "coordinate_system",         # the stores' table, coordinate system
      "files": [{"path", "section_id", "label", "covariates",
                 "split": {"obs", "value"},  # the rows of a file holding several
                 "store": {"path", "table", "coordinate_system"}}],
      "spatial": {"mode": "2d", "obsm_key": "spatial", "units": "µm"},
      "celltype_obs": "cell_type",
      "celltype_hierarchy_obs": ["class", "subclass"],   # optional; see backend/hierarchy.py
      "celltype_hierarchy_shared": "split",             # optional, or "drop" (convert.py)
      "extra_categorical_obs": [...],
      "extra_continuous_obs": [...],
      "section_covariate_obs": [...],
      "genes": {"enabled": true, "source": "X", "value_dtype": "u16"},
                                            # u16 (the default) or f32; u16 only
                                            # if every shard keeps every value,
                                            # else the whole atlas is f32 (3b)
      "embeddings": [{"name": "UMAP", "obsm_key": "X_umap_subject",
                      "shared": true}],
      "obsm_matrices": [{"name": "IFQUANT", "channel_names": [...],
                         "label": "Proteins", "shared": true}],
                                            # dense channel matrices; channel_names
                                            # default to the scan's
      "provenance": {...}
    }

    `shared` says whether an embedding or matrix is one fit over every section
    (a UMAP of the whole cohort) or fitted section by section. A shared one is
    shown for any selection of sections, a per-section one only while a single
    section is shown. Absent: the scan's `default_shared` — true for one file
    split into sections, false for a folder of files.
    """
    if progress is None:
        progress = lambda pct, msg: print(f"  [{pct:3d}%] {msg}", flush=True)

    name = _dataset_name(schema.get("name") or "atlas")
    if on_name is not None:
        on_name(name)
    out_dir = os.path.join(out_root, "datasets", name)
    sections_root = os.path.join(out_dir, "sections")
    os.makedirs(sections_root, exist_ok=True)

    # ---- 1. scan (reuse a cached report if the caller supplied one) --------
    # `source_file`: one file or store, split into sections by `split_obs`
    # (absent: the suggested column; null or "": the whole file as one).
    report = schema.get("_scan")
    if not report and schema.get("source_file"):
        progress(1, "Scanning the source file")
        split_obs = schema.get("split_obs") if "split_obs" in schema else None
        if "split_obs" in schema and not split_obs:
            split_obs = ""
        report = scan_source(schema["source_file"], split_obs=split_obs,
                             table=schema.get("table"),
                             coordinate_system=schema.get("coordinate_system"),
                             progress=lambda p, m: progress(1 + p // 12, m))
    elif not report:
        progress(1, "Scanning source directory")
        report = scan_directory(schema["source_dir"],
                                schema.get("pattern", "*.h5ad"),
                                progress=lambda p, m: progress(1 + p // 12, m),
                                table=schema.get("table"),
                                coordinate_system=schema.get("coordinate_system"))

    files = [dict(f) for f in (schema.get("files") or report["files"])]
    # A store supplies its own table. Check the source, including cached reports.
    if fileroot.root() is not None:
        for f in files:
            fileroot.check((f.get("store") or f)["path"])
    # What each section is READ from. A store's table is read through its .h5ad
    # copy, made here (never a path the caller sent); a file split into
    # sections whose matrix is stored by columns gets one row-major copy, so
    # each section still reads only its own rows. Both are removed after the
    # sections are written.
    genes_source = (schema.get("genes") or {}).get("source") or "X"
    temp_copies, temp_dirs, row_major = temp["copies"], temp["dirs"], {}
    for fspec in files:
        fspec.pop("source", None)            # recorded from the store or the file, below
        store = fspec.get("store")
        if store:
            from backend import spatialstore
            fspec["source"] = store["path"]
            fspec["path"] = spatialstore.materialize(
                store["path"], table=store.get("table"),
                coordinate_system=store.get("coordinate_system"))
            temp_copies.append(fspec["path"])
            temp["stores"].append(store["path"])
        if fspec.get("split"):
            p = fspec["path"]
            if p not in row_major:
                row_major[p] = p
                if _stored_by_columns(p, genes_source):
                    tmp = os.path.join(out_root, "uploads", "atlas_rows",
                                       hashlib.sha1(p.encode()).hexdigest()[:16])
                    progress(2, f"Storing {os.path.basename(p)} by rows for its sections")
                    row_major[p] = _row_major_copy(p, genes_source, tmp)
                    temp_dirs.append(tmp)
            fspec.setdefault("source", p)
            fspec["path"] = row_major[p]
    spatial_cfg = schema.get("spatial") or {}
    spatial_mode = spatial_cfg.get("mode", "2d")
    spatial_key = spatial_cfg.get("obsm_key", "spatial")

    # ---- 2. global field schema -------------------------------------------
    scan_cats = report["categoricals"]
    celltype_obs = schema.get("celltype_obs")

    # ---- 2a. cell-type hierarchy (backend/hierarchy.py) ---------------------
    # Checked over the union of every file's label combinations, so one
    # section that breaks the nesting drops it for the whole atlas, with a
    # WARN; the import itself carries on. A category under more than one
    # parent is repaired by the schema's policy, which changes the cell types
    # ("split") or the cells imported ("drop"): hence before any field is set
    # up. `hier_fix` is what each section then does to its own cells.
    hier_res, hier_warning, hier_fix = None, None, None
    hier_cols = [c for c in (schema.get("celltype_hierarchy_obs") or []) if c and c != celltype_obs]
    ct_info = scan_cats.get(celltype_obs) if celltype_obs else None
    if hier_cols and (not ct_info or ct_info["too_many"]):
        hier_warning = "cell-type hierarchy ignored — there is no cell-type column"
        progress(9, f"  WARN: {hier_warning}")
    elif hier_cols:
        from backend.hierarchy import resolve_hierarchy_files, shared_text
        progress(9, f"Checking the cell-type hierarchy across {len(files)} sections")
        # Each file once: a file split into sections is one set of labels.
        hier_res = resolve_hierarchy_files(
            list(dict.fromkeys(f["path"] for f in files)), hier_cols, leaf=celltype_obs,
            shared=schema.get("celltype_hierarchy_shared") or "split")
        if not hier_res["ok"]:
            hier_warning = "cell-type hierarchy ignored — " + "; ".join(hier_res["errors"])
            progress(9, f"  WARN: {hier_warning}")
            hier_res = None
        elif hier_res.get("applied"):
            progress(9, f"Cell-type hierarchy: {shared_text(hier_res)}")
    applied = (hier_res or {}).get("applied")
    if applied:
        hier_fix = {"chain": hier_res["chain"],
                    **({"leaf_map": [[list(k), v] for k, v in applied["leaf_map"].items()]}
                       if applied["policy"] == "split" else {"drop": applied["drop_labels"]})}

    cat_specs: list[dict] = []
    cat_meta: list[dict] = []

    def add_categorical(obs_col, *, is_celltype, levels=None, counts=None):
        info = scan_cats.get(obs_col)
        if not info or info["too_many"]:
            progress(9, f"  skip {obs_col!r} "
                        f"({'not harmonized' if not info else str(info['n_levels']) + ' levels'})")
            return None
        levels = info["levels"] if levels is None else levels
        dtype = "u8" if len(levels) <= 254 else "u16"
        field = "cell_type_idx" if is_celltype else f"cat_{_safe_name(obs_col)}"
        colors = colors_for_levels(levels)
        cat_specs.append({"obs": obs_col, "field": field,
                          "levels": levels, "dtype": dtype})
        cat_meta.append({"name": field, "source_obs": obs_col,
                         "levels": levels, "colors": colors, "dtype": dtype,
                         "missing_idx": _missing_idx_for(dtype),
                         "counts": info["counts"] if counts is None else counts,
                         "identical_across_sections":
                             info["identical_across_sections"],
                         "is_user_custom": not is_celltype})
        return field

    # The cell types after a repair, most cells first like every categorical:
    # split categories in place of the shared ones, or without the dropped ones.
    ct_levels = ct_counts = None
    if applied:
        lc = applied["leaf_counts"]
        ct_levels = (sorted(lc, key=lambda l: (-lc[l], l)) if applied["policy"] == "split"
                     else [l for l in ct_info["levels"] if lc.get(l)])
        ct_counts = [int(lc.get(l, 0)) for l in ct_levels]

    celltype_field = None
    cell_types: list[str] = []
    cell_type_colors: dict[str, str] = {}
    cell_type_missing_idx = 255
    if celltype_obs:
        celltype_field = add_categorical(celltype_obs, is_celltype=True,
                                         levels=ct_levels, counts=ct_counts)
        if celltype_field:
            cell_types = cat_meta[-1]["levels"]
            cell_type_colors = cat_meta[-1]["colors"]
            cell_type_missing_idx = cat_meta[-1]["missing_idx"]

    for c in schema.get("extra_categorical_obs", []) or []:
        if c == celltype_obs:
            continue
        add_categorical(c, is_celltype=False)

    # ---- 2b. the hierarchy's levels (metadata only) -------------------------
    hierarchies: dict = {}
    if hier_res is not None:
        from backend.hierarchy import build_hierarchy_meta, shared_summary
        try:
            h = build_hierarchy_meta(
                chain=hier_res["chain"], parent_maps=hier_res["parent_maps"],
                leaf_levels=cell_types,
                leaf_counts=ct_counts if applied else (ct_info.get("counts") or []),
                level_colors=lambda k, labels: colors_for_levels(labels))
        except ValueError as e:
            hier_warning = f"cell-type hierarchy ignored — {e}"
            progress(9, f"  WARN: {hier_warning}")
        else:
            shared = shared_summary(hier_res)
            hierarchies["cell_types"] = {"leaf_field": celltype_field, **h,
                                         "n_categories": hier_res["n_categories"],
                                         **({"shared": shared} if shared else {})}
            progress(9, "Cell-type hierarchy: " + " › ".join(
                f"{c} ({n})" for c, n in zip(hier_res["chain"], hier_res["n_categories"])))

    cont_specs, cont_meta = [], []
    for c in schema.get("extra_continuous_obs", []) or []:
        if c not in report["numeric_obs"]:
            continue
        field = f"cont_{_safe_name(c)}"
        cont_specs.append({"obs": c, "field": field})
        cont_meta.append({"name": field, "source_obs": c, "dtype": "f32"})

    layout = _record_layout(
        spatial_mode,
        [(s["field"], s["dtype"]) for s in cat_specs],
        [s["field"] for s in cont_specs])
    record_size = sum(_DTYPE_SIZE[c["dtype"]] for c in layout)

    genes_cfg = dict(schema.get("genes") or {})
    genes_cfg.setdefault("enabled", True)
    genes_cfg.setdefault("source", "X")
    # The request; u16 by default (null means the default too).
    # A shard keeps u16 only if it keeps every value, and one shard that cannot
    # makes the whole atlas f32 (step 3b). schema_input keeps what was asked.
    genes_cfg["value_dtype"] = genes_cfg.get("value_dtype") or "u16"
    if genes_cfg["value_dtype"] not in genecodec.VALUE_DTYPES:
        raise ValueError(f"unsupported genes.value_dtype {genes_cfg['value_dtype']!r} "
                         f"(one of {', '.join(genecodec.VALUE_DTYPES)})")
    genes_cfg["names"] = report["genes"]["names"]

    default_shared = bool(report.get("default_shared"))
    emb_specs = []
    for e in schema.get("embeddings", []) or []:
        safe = _safe_name(e.get("name") or e["obsm_key"])
        emb_specs.append({"name": e.get("name") or e["obsm_key"],
                          "obsm_key": e["obsm_key"],
                          "file": f"embedding_{safe}.bin",
                          "shared": bool(e["shared"]) if e.get("shared") is not None
                          else default_shared})

    mat_specs = []
    for m in schema.get("obsm_matrices", []) or []:
        key = m.get("obsm_key") or m["name"]
        info = (report.get("obsm") or {}).get(key)
        if not info or not info.get("consistent") \
                or not OBSM_MIN_MATRIX_COLS <= info.get("n_dims", 0) <= OBSM_MAX_MATRIX_COLS:
            raise ValueError(f"obsm[{key!r}] is not a channel matrix of the same width "
                             f"in every section")
        names = m.get("channel_names") or info.get("channel_names")
        if not names or len(names) != info["n_dims"]:
            names = [f"ch_{i}" for i in range(info["n_dims"])]
        label = str(m.get("label") or "").strip()
        mat_specs.append({"name": key, "obsm_key": key,
                          "channel_names": [str(x) for x in names],
                          "label": label if label and label != key else None,
                          "shared": bool(m["shared"]) if m.get("shared") is not None
                          else default_shared})

    # ---- 3. per-section jobs ----------------------------------------------
    jobs = []
    for i, fspec in enumerate(files):
        sid = _safe_name(fspec.get("section_id") or _default_section_id(fspec["path"]))
        jobs.append({
            "index": i,
            "path": fspec["path"],
            "source": fspec.get("source"),
            "split": fspec.get("split"),
            "section_id": sid,
            "label": fspec.get("label") or sid,
            "covariates": fspec.get("covariates", {}),
            "out_dir": os.path.join(sections_root, sid),
            "spatial_mode": spatial_mode,
            "spatial_key": spatial_key,
            "categoricals": cat_specs,
            "continuous": cont_specs,
            "embeddings": emb_specs,
            "obsm_matrices": mat_specs,
            "record_layout": layout,
            "genes": genes_cfg,
            "celltype_field": celltype_field,
            "cell_types": cell_types,
            "cell_type_colors": cell_type_colors,
            "hierarchy_fix": hier_fix,
        })

    n_left_out = applied["n_cells"] if applied and applied["policy"] == "drop" else 0
    progress(10, f"Converting {len(jobs)} sections "
                 f"({report['total_cells'] - n_left_out:,} cells) with {max_workers} workers")

    def switched(r, pct):
        # A shard that had to be f32 says which gene and why; never stored.
        sw = r.pop("_u16_switch", None)
        if sw:
            progress(pct, _u16_switch_message(
                f"section {r.get('section_id')!r}: gene", sw["gene"], sw["reason"],
                "the atlas's genes are written"))

    results: list[dict] = []
    done = 0
    if max_workers <= 1:
        for j in jobs:
            results.append(build_section(j))
            done += 1
            progress(10 + int(78 * done / len(jobs)),
                     f"[{done}/{len(jobs)}] {results[-1].get('section_id')}")
            switched(results[-1], 10 + int(78 * done / len(jobs)))
    else:
        with _futures.ProcessPoolExecutor(max_workers=max_workers) as ex:
            futs = {ex.submit(build_section, j): j for j in jobs}
            for fut in _futures.as_completed(futs):
                r = fut.result()
                results.append(r)
                done += 1
                tag = "ERROR " if r.get("error") else ""
                progress(10 + int(78 * done / len(jobs)),
                         f"[{done}/{len(jobs)}] {tag}{r.get('section_id')}"
                         + (f" — {r['error']}" if r.get("error") else ""))
                switched(r, 10 + int(78 * done / len(jobs)))

    failed = [r for r in results if r.get("error")]
    sections = sorted([r for r in results if not r.get("error")],
                      key=lambda r: r["index"])
    if not sections:
        raise RuntimeError("Every section failed to convert:\n" +
                           "\n".join(f"  {r['section_id']}: {r['error']}"
                                     for r in failed))
    for i, s in enumerate(sections):          # re-index after drops
        s["index"] = i

    # A repaired hierarchy changed the cell types or the cells themselves, so
    # each categorical's counts are those of the cells written, not the scan's.
    if hier_fix:
        for m in cat_meta:
            total = np.zeros(len(m["levels"]), dtype=np.int64)
            for s in sections:
                st = s.get("stats") or {}
                v = (st.get("cell_type_counts") if m["name"] == celltype_field
                     else (st.get("categorical_counts") or {}).get(m["name"])) or []
                v = np.asarray(v[:total.size], dtype=np.int64)
                total[:v.size] += v
            m["counts"] = total.tolist()

    # ---- 3b. one value dtype per atlas -------------------------------------
    # The browser reads meta.genes.value_dtype for every shard. Each worker
    # decided for its own shard, so once one of them had to write f32, the
    # shards still in u16 are written again as f32 from their own values —
    # exact, since u16 was kept only where it kept every value. Workers report
    # rather than pre-scan: a pre-scan would read every file's matrix a second
    # time on every build, to catch a case that costs nothing until it happens.
    value_dtype = genes_cfg["value_dtype"]
    if genes_cfg.get("enabled"):
        dtypes = {(s.get("genes") or {}).get("value_dtype") for s in sections if s.get("genes")}
        if "f32" in dtypes:
            value_dtype = "f32"
            stay = [s for s in sections if (s.get("genes") or {}).get("value_dtype") == "u16"]
            if stay:
                progress(88, f"Writing {len(stay)} u16 section(s) again as f32, "
                             "so every shard has the atlas's value dtype")
                dirs = [os.path.join(sections_root, s["section_id"]) for s in stay]
                if max_workers <= 1 or len(stay) == 1:
                    summaries = [_reencode_shard_f32(d) for d in dirs]
                else:
                    with _futures.ProcessPoolExecutor(
                            max_workers=min(max_workers, len(stay))) as ex:
                        summaries = list(ex.map(_reencode_shard_f32, dirs))
                for s, g in zip(stay, summaries):
                    s["genes"] = g

    # ---- 4. section covariates schema --------------------------------------
    cov_meta = []
    for c in schema.get("section_covariate_obs", []) or []:
        vals = [s["covariates"].get(c) for s in sections]
        levels = sorted({v for v in vals if v is not None})
        if len(levels) < 1:
            continue
        cov_meta.append({
            "name": c,
            "label": c.replace("_", " ").replace(".", " ").strip().title(),
            "levels": levels,
            "n_levels": len(levels),
            "colors": dict(zip(levels, _palette_for_n(len(levels)))),
            # A covariate with one value per section (subject id, slide id) is
            # an identifier, not a grouping — the UI offers it for labelling
            # but not for group comparisons.
            "is_grouping": 1 < len(levels) < len(sections),
        })

    # ---- 5. continuous global ranges (from per-section summaries) ----------
    for m in cont_meta:
        p1s = [s["stats"].get("continuous", {}).get(m["name"], {}).get("p1")
               for s in sections]
        p99s = [s["stats"].get("continuous", {}).get(m["name"], {}).get("p99")
                for s in sections]
        p1s = [v for v in p1s if v is not None]
        p99s = [v for v in p99s if v is not None]
        m["p1"] = float(min(p1s)) if p1s else 0.0
        m["p99"] = float(max(p99s)) if p99s else 0.0
        m["min"] = m["p1"]
        m["max"] = m["p99"]

    # ---- 6. meta.json ------------------------------------------------------
    total_cells = int(sum(s["n_cells"] for s in sections))
    # Genes every CONVERTED section measured (a failed file's panel does not
    # count), out of the union every shard is written over.
    lacking = set()
    for s in sections:
        lacking.update(s.get("unmeasured_genes") or [])
    n_shared = len(genes_cfg["names"]) - len(lacking)
    if lacking and genes_cfg.get("enabled"):
        progress(89, f"Genes: {len(genes_cfg['names']):,} across the sections, "
                     f"{n_shared:,} measured in every section")
    emb_meta = []
    for spec in emb_specs:
        per = [e for s in sections for e in s["embeddings"] if e["name"] == spec["name"]]
        if not per:
            continue
        emb_meta.append({
            "name": spec["name"], "file": spec["file"], "format": "bin",
            "shared": spec["shared"],
            "x_min": min(e["x_min"] for e in per),
            "x_max": max(e["x_max"] for e in per),
            "y_min": min(e["y_min"] for e in per),
            "y_max": max(e["y_max"] for e in per),
        })

    # Each channel matrix also gets an index at the atlas root, the file the
    # viewer reads for any dataset (obsm_<name>_index.json): the channels and
    # each channel's range over every section — the lowest 1st and highest 99th
    # percentile, as for continuous fields. The values themselves stay in the
    # shards (sections[].obsm[name].offsets).
    mat_meta = []
    for spec in mat_specs:
        safe = _safe_name(spec["name"])
        per = []
        for s in sections:
            p = os.path.join(sections_root, s["section_id"], f"obsm_{safe}_index.json")
            if spec["name"] in (s.get("obsm") or {}) and os.path.exists(p):
                with open(p) as fh:
                    per.append(json.load(fh))
        if not per:
            continue
        k = int(per[0]["n_channels"])
        reduce = lambda field, fn: [float(fn(x[field][c] for x in per)) for c in range(k)]
        index = {
            "name": spec["name"],
            "n_cells": int(sum(x["n_cells"] for x in per)),
            "n_channels": k,
            "value_dtype": "f32",
            "channels": list(spec["channel_names"]),
            "min": reduce("min", min),
            "max": reduce("max", max),
            "p1": reduce("p1", min),
            "p99": reduce("p99", max),
            "z_scored": False,
            "atlas": True,
            "shared": spec["shared"],
            "file_size": int(sum(x["file_size"] for x in per)),
        }
        with open(os.path.join(out_dir, f"obsm_{safe}_index.json"), "w") as fh:
            json.dump(index, fh, separators=(",", ":"))
        mat_meta.append({"name": spec["name"],
                         **({"label": spec["label"]} if spec["label"] else {}),
                         "n_channels": k, "file_size": index["file_size"],
                         "shared": spec["shared"]})

    meta = {
        "name": name,
        "title": schema.get("title") or name,
        "atlas": True,
        "atlas_version": 1,
        "provenance": {
            **(schema.get("provenance") or {}),
            "source_dir": report.get("source_dir"),
            **({"source_file": report["source_file"]} if report.get("source_file") else {}),
            **({"split_obs": report["split"]["obs"]}
               if (report.get("split") or {}).get("obs") else {}),
            **({"store_table": report["stores"]["table"],
                "store_coordinate_system": report["stores"]["coordinate_system"]}
               if report.get("stores") else {}),
            "n_sections_scanned": report["n_files"],
            "n_sections_converted": len(sections),
        },
        "spatial": {
            "mode": spatial_mode,
            "units": spatial_cfg.get("units"),
            "obsm_key": spatial_key,
        },
        "n_cells": total_cells,
        "n_sections": len(sections),
        "record_size": record_size,
        "record_layout": layout,
        "lod_fractions": LOD_FRACTIONS,
        "sections": [{k: v for k, v in s.items() if k not in ("stats",)}
                     for s in sections],
        "section_stats": {s["section_id"]: s["stats"] for s in sections},
        "section_covariates": cov_meta,
        "section_levels": [s["section_id"] for s in sections],
        "celltype_obs": celltype_obs,
        "celltype_field": celltype_field,
        "cell_types": cell_types,
        "cell_type_colors": cell_type_colors,
        # See convert.py: 255 while cell_type_idx is u8, 65535 once >254
        # levels force u16. Never assume 255.
        "cell_type_missing_idx": cell_type_missing_idx,
        "extra_categorical": cat_meta,
        "extra_continuous": cont_meta,
        # Only when asked for and it nests (see convert.py, same key).
        **({"hierarchies": hierarchies} if hierarchies else {}),
        "genes": ({"n_genes": len(genes_cfg["names"]),
                   "genes": genes_cfg["names"],
                   # == n_genes unless the sections' panels differ; which
                   # section lacks which gene is sections[].unmeasured_genes.
                   "n_shared": n_shared,
                   # What every shard holds: f32 once one shard could not be
                   # u16 (step 3b), whatever was asked.
                   "value_dtype": value_dtype,
                   "source": genes_cfg["source"],
                   "total_nnz": int(sum((s.get("genes") or {}).get("total_nnz", 0)
                                        for s in sections)),
                   "file_size": int(sum((s.get("genes") or {}).get("file_size", 0)
                                        for s in sections))}
                  if genes_cfg.get("enabled") else None),
        "obsm_matrices": mat_meta,
        "embeddings": emb_meta,
        "boundaries": None,
        # An atlas is a cohort of shards, not one canvas — it has no image
        # pyramid and no polygon tiles. Declared explicitly (not absent) so
        # the frontend's presence tests behave the same as for convert().
        "images": None,
        "polygons": None,
        "failed_sections": [{"section_id": r["section_id"], "error": r["error"]}
                            for r in failed],
        "schema_input": {k: v for k, v in schema.items() if k != "_scan"},
    }

    # Atlas card thumbnail: a MONTAGE of the cohort, coloured by cell type —
    # see render_atlas_thumbnail. Falls back to the largest section's rail
    # thumbnail if the montage cannot be rendered, so a card is never missing.
    import shutil
    biggest = max(sections, key=lambda s: s["n_cells"])
    progress(98, "Rendering atlas thumbnail")
    tinfo = render_atlas_thumbnail(out_dir, meta)
    if tinfo:
        meta["thumbnail"] = {"path": "thumbnail.png",
                             "var": meta.get("celltype_obs") or meta.get("celltype_field"),
                             "montage": len(meta.get("sections") or [])}
    else:
        src_thumb = os.path.join(sections_root, biggest["section_id"], "thumbnail.png")
        if os.path.exists(src_thumb):
            shutil.copyfile(src_thumb, os.path.join(out_dir, "thumbnail.png"))
            meta["thumbnail"] = {"path": "thumbnail.png",
                                 "var": meta.get("celltype_obs") or meta.get("celltype_field"),
                                 "from_section": biggest["section_id"]}

    # What the shards hold (backend/expression.py), so every statistic reads
    # them on one scale: the schema's genes.values when given; values every
    # shard kept as 16-bit integers are counts; otherwise they are read off the
    # shards just written. Values normalised in the files also get the
    # transform record the readers undo them by.
    if meta.get("genes"):
        meta["genes"]["values"] = _atlas_values(out_dir, meta, schema, value_dtype, progress)
        tr = transform_record(meta["genes"]["values"])
        if tr:
            meta["genes"]["transform"] = tr

    with open(os.path.join(out_dir, "meta.json"), "w") as f:
        json.dump(meta, f, indent=1, default=_json_default)
    progress(96, "Wrote meta.json")

    # Cohort-wide QC sidecar, computed over every cell in every shard (never
    # the LOD subsample). Non-fatal: a QC failure must not fail an import.
    progress(97, "Computing QC summary")
    try:
        from backend.qc import compute_and_write_qc
        compute_and_write_qc(out_dir)
    except Exception as exc:
        sys.stderr.write(f"[atlas] QC summary failed: {type(exc).__name__}: {exc}\n")

    # ---- 7. root manifest --------------------------------------------------
    update_manifest(os.path.join(out_root, "datasets"), name, {
        "name": name,
        "title": meta["title"],
        "n_cells": total_cells,
        "n_genes": len(genes_cfg["names"]) if genes_cfg.get("enabled") else 0,
        "spatial_mode": spatial_mode,
        "n_sections": len(sections),
        "atlas": True,
        "has_obsm": bool(mat_meta),
        "has_embeddings": bool(emb_meta),
        "has_boundaries": False,
        "has_images": False,
        "has_polygons": False,
        "has_thumbnail": "thumbnail" in meta,
        **({"thumbnail_var": meta["thumbnail"]["var"]} if "thumbnail" in meta else {}),
    }, lock=manifest_lock)

    progress(100, f"Done · {len(sections)} sections · {total_cells:,} cells → {out_dir}")
    return {"out_dir": out_dir, "meta_path": os.path.join(out_dir, "meta.json"),
            "n_sections": len(sections), "n_cells": total_cells,
            "failed": meta["failed_sections"],
            "hierarchies": {k: {"chain": h["chain"], "n_categories": h["n_categories"],
                                **({"shared": h["shared"]} if h.get("shared") else {})}
                            for k, h in hierarchies.items()},
            # The log the UI shows is a tail; the reason must not scroll away.
            **({"hierarchy_warning": hier_warning} if hier_warning else {})}


# ---------------------------------------------------------------------------
# Server-side composition (mirrors the frontend's ATLAS composer)
# ---------------------------------------------------------------------------

_NP_DTYPE = {"f32": "<f4", "u8": "<u1", "u16": "<u2", "u32": "<u4"}


def render_atlas_thumbnail(dataset_dir: str, meta: dict,
                           per_section: int = 9000) -> Optional[dict]:
    """
    Render an atlas's card thumbnail as a MONTAGE of its sections, coloured by
    cell type.

    One section's rail thumbnail would show one specimen for a dataset whose
    whole point is the cohort — and a cohort laid out in a grid is instantly
    recognisable as one, which a single section is not. This reads the shards
    back (their rows are a seeded permutation, so a prefix is a uniform
    sample), lays the sections out on the same grid the viewer composes at
    runtime, and rasterizes the result through the ordinary thumbnail
    renderer, so the palette is identical to what the viewer paints.

    Returns the meta["thumbnail"] dict, or None if it could not be rendered.
    """
    secs = meta.get("sections") or []
    if not secs:
        return None
    layout = meta.get("record_layout") or []
    rec = meta.get("record_size") or 0
    off = {c["name"]: c for c in layout}
    if not rec or "x" not in off or "y" not in off:
        return None
    ct_name = meta.get("celltype_field")
    ct_col = off.get(ct_name) if ct_name else None

    # Same grid the frontend builds (ATLAS.computeLayout): near-square, columns
    # sized to the widest section in each column.
    n = len(secs)
    ncols = max(n, 1) if n <= 2 else 2 if n <= 4 else 3 if n <= 9 else math.ceil(math.sqrt(n))
    nrows = max(1, math.ceil(n / ncols))
    col_w = [0.0] * ncols
    row_h = [0.0] * nrows
    for i, sec in enumerate(secs):
        c, r = i % ncols, i // ncols
        col_w[c] = max(col_w[c], float(sec.get("width") or 0))
        row_h[r] = max(row_h[r], float(sec.get("height") or 0))
    gap = (sum(col_w) + sum(row_h)) / max(1, len(col_w) + len(row_h)) * 0.08
    col_off, row_off = [0.0], [0.0]
    for c in range(1, ncols):
        col_off.append(col_off[c - 1] + col_w[c - 1] + gap)
    for r in range(1, nrows):
        row_off.append(row_off[r - 1] + row_h[r - 1] + gap)

    xs, ys, ts = [], [], []
    for i, sec in enumerate(secs):
        path = os.path.join(dataset_dir, "sections", sec["section_id"], "cells.bin")
        if not os.path.exists(path):
            continue
        take = int(min(per_section, sec.get("n_cells") or 0))
        if take <= 0:
            continue
        with open(path, "rb") as fh:
            raw = fh.read(take * rec)
        got = len(raw) // rec
        if got <= 0:
            continue
        buf = np.frombuffer(raw[:got * rec], dtype=np.uint8).reshape(got, rec)

        def col(spec):
            w = 4 if spec["dtype"] in ("f32", "u32") else 2 if spec["dtype"] == "u16" else 1
            dt = {"f32": "<f4", "u32": "<u4", "u16": "<u2", "u8": "u1"}[spec["dtype"]]
            return buf[:, spec["offset"]:spec["offset"] + w].copy().view(dt).ravel()

        c, r = i % ncols, i // ncols
        # Centre each section in its cell, exactly as ATLAS.computeLayout does.
        dx = col_off[c] + (col_w[c] - float(sec.get("width") or 0)) / 2
        dy = row_off[r] + (row_h[r] - float(sec.get("height") or 0)) / 2
        xs.append(col(off["x"]).astype(np.float32) + dx)
        ys.append(col(off["y"]).astype(np.float32) + dy)
        ts.append(col(ct_col).astype(np.int64) if ct_col is not None
                  else np.zeros(got, dtype=np.int64))

    if not xs:
        return None
    return render_thumbnail(
        dataset_dir,
        x_layout=np.concatenate(xs), y_layout=np.concatenate(ys),
        spatial_mode="2d",
        cell_types=meta.get("cell_types") or None,
        type_idx=np.concatenate(ts) if ct_col is not None else None,
        cell_type_colors=meta.get("cell_type_colors") or None,
        # 2x the usual thumbnail resolution. The rasterizer's dot radius floors
        # at 0.9px, which is sized for ONE specimen filling the frame; in a
        # montage each section occupies a small fraction of the width, so at
        # 640x400 those dots merge into unreadable blobs. Doubling the canvas
        # halves the dot size relative to each section and keeps the tissue
        # structure legible — and the specimen panel enlarges this image to
        # ~800px, where the extra resolution is used directly.
        width=1280, height=800,
        # ~7k points per section rather than 40k shared across all of them,
        # bounded so a large cohort stays a few seconds to rasterize.
        max_points=min(300_000, 7_000 * max(1, len(secs))))


def compose_cells(dataset_dir: str, meta: dict, composition) -> dict:
    """
    Reproduce the browser's composed cell arrays for an atlas dataset.

    `region.py` and `colocalize.py` memmap a single root `cells.bin`; an atlas
    has none. They call here instead, with the composition a request reads:
    the one the client sent, so backend and frontend agree on the index space
    exactly (cell index *i* means the same cell on both sides), or its full
    detail form for a statistic.

    composition = [{"section_id", "count", "offset_x", "offset_y"}, ...] in
    composition order. `count` is the number of rows read of the section (the
    LOD prefix the browser loaded, or every row for a statistic: see
    full_detail_composition), a prefix of the shard because shard rows are a
    random permutation. The offsets are the runtime grid layout, so the
    composed coordinates are the ones the user is looking at.
    """
    layout = [c for c in meta["record_layout"] if c["dtype"] in _NP_DTYPE]
    disk_layout = [c for c in layout if c.get("offset", 0) >= 0
                   and c["name"] != "section_idx"]
    rec = np.dtype([(c["name"], _NP_DTYPE[c["dtype"]]) for c in disk_layout])

    parts = []
    total = 0
    for entry in composition:
        sid = entry["section_id"]
        sec_dir = os.path.join(dataset_dir, "sections", _safe_name(sid))
        path = os.path.join(sec_dir, "cells.bin")
        if not os.path.isfile(path):
            raise FileNotFoundError(f"atlas section {sid!r} has no cells.bin")
        on_disk = os.path.getsize(path) // rec.itemsize
        count = int(entry.get("count") or on_disk)
        count = max(0, min(count, on_disk))
        arr = np.memmap(path, dtype=rec, mode="r", shape=(on_disk,))[:count]
        parts.append((entry, arr, count))
        total += count

    # Alignment padding is part of the record (so it must stay in `rec`), but
    # never a field anyone reads — materializing it would cost one array per
    # pad byte over the whole composition.
    real = [c for c in disk_layout if c.get("role") != "padding"]
    out: dict[str, np.ndarray] = {
        c["name"]: np.empty(total, dtype=_NP_DTYPE[c["dtype"]]) for c in real}
    out["section_idx"] = np.empty(total, dtype="<u2")

    pos = 0
    for si, (entry, arr, count) in enumerate(parts):
        for c in real:
            out[c["name"]][pos:pos + count] = arr[c["name"]]
        out["x"][pos:pos + count] += np.float32(entry.get("offset_x") or 0.0)
        out["y"][pos:pos + count] += np.float32(entry.get("offset_y") or 0.0)
        out["section_idx"][pos:pos + count] = si
        pos += count
    return out


def _gene_cuts_for_count(sec_dir: str, gi: dict, count: int, n_genes: int):
    """Per-gene retained-entry count when a shard is truncated to `count` rows.

    Uses the precomputed `lod_cuts` when `count` is one of the LOD levels (the
    only counts the frontend ever sends). Any other count still has an exact
    answer — CSC indices are sorted, so it is a binary search per gene — and
    computing it keeps this in step with `compose_gene_vector`, which always
    cuts exactly. Falling back to the full `nnz` here instead would inflate
    every gene's count and mis-rank `region.py`'s marker scan.
    """
    if count >= int(gi["n_cells"]):
        return gi["nnz"]
    cells = gi.get("lod_cells") or []
    cuts = gi.get("lod_cuts") or []
    for k, v in enumerate(cells):
        if v == count and k < len(cuts) and cuts[k]:
            return cuts[k]
    path = os.path.join(sec_dir, "gene_counts.bin")
    genecodec.check_index(gi, os.path.join(sec_dir, "gene_index.json"))
    # Many genes per decode (genecodec.decode_blocks), in runs of about 8M
    # entries to bound memory; the binary search stays per gene.
    raw = (np.memmap(path, dtype=np.uint8, mode="r") if os.path.getsize(path)
           else np.zeros(0, dtype=np.uint8))
    nnz = np.asarray([int(gi["nnz"][g]) for g in range(n_genes)], dtype=np.int64)
    out = [0] * n_genes
    live = np.flatnonzero(nnz)
    cum = np.cumsum(nnz[live])
    s = 0
    while s < live.size:
        e = int(np.searchsorted(cum, (cum[s - 1] if s else 0) + 8_000_000, side="right"))
        e = min(live.size, max(e, s + 1))
        run = live[s:e]
        indptr, idx, _vals = genecodec.decode_blocks(raw, gi, run)
        for j, g in enumerate(run):
            out[int(g)] = int(np.searchsorted(idx[indptr[j]:indptr[j + 1]], count, side="left"))
        s = e
    return out


def section_unmeasured(meta: dict) -> dict:
    """{section_id: frozenset of atlas gene indices that section did not
    measure}, for the sections that lack any (module docstring)."""
    return {s["section_id"]: frozenset(s["unmeasured_genes"])
            for s in meta.get("sections") or []
            if s.get("unmeasured_genes")}


def compose_gene_vector(dataset_dir: str, meta: dict, composition,
                        gene_name: str, unmeasured: bool = False):
    """(composed_cell_indices, values) for one gene across the composition.

    The vector is sparse, so a cell it does not list is a zero — for the
    sections that MEASURED the gene. With `unmeasured=True` a third element
    is returned: the composed [start, stop) ranges of the sections that did
    not, whose cells are "not measured", never zero (module docstring).
    """
    idx_parts, val_parts = [], []
    missing: list[tuple[int, int]] = []
    lacking = section_unmeasured(meta)
    names = (meta.get("genes") or {}).get("genes") or []
    g_atlas = names.index(gene_name) if gene_name in names else -1
    sec_cells = {s.get("section_id"): int(s.get("n_cells") or 0)
                 for s in meta.get("sections") or []}
    pos = 0
    for entry in composition:
        sid = entry["section_id"]
        sec_dir = os.path.join(dataset_dir, "sections", _safe_name(sid))
        try:
            gi = json.load(open(os.path.join(sec_dir, "gene_index.json")))
        except OSError:
            gi = None
        if gi is not None:
            genecodec.check_index(gi, os.path.join(sec_dir, "gene_index.json"))
        g = (gi["genes"].index(gene_name)
             if gi is not None and gene_name in gi["genes"] else -1)
        if g < 0 or g_atlas in lacking.get(sid, ()):
            # No reading for this gene here: skip the shard's cells, but keep
            # counting them — compose_cells composes the shard regardless, and
            # every later shard's indices start after it.
            count = int(entry.get("count") or (gi or {}).get("n_cells")
                        or sec_cells.get(sid, 0))
            if gi is not None:
                count = min(count, int(gi["n_cells"]))
            missing.append((pos, pos + count))
            pos += count
            continue
        count = int(entry.get("count") or gi["n_cells"])
        nnz = int(gi["nnz"][g])
        # Sorted CSC indices ⇒ the retained entries are the first `cut`; the
        # exact cut per LOD level was precomputed at import, and those entries
        # decode from the start of the block (genecodec.read_gene with `cut`).
        cut = nnz
        whole = None
        if count < gi["n_cells"]:
            cells = gi.get("lod_cells") or []
            cuts = gi.get("lod_cuts") or []
            match = next((k for k, v in enumerate(cells) if v == count), None)
            if match is not None and match < len(cuts) and cuts[match]:
                cut = int(cuts[match][g])
            else:
                # Any other count: the whole column, searched, then cut.
                with open(os.path.join(sec_dir, "gene_counts.bin"), "rb") as f:
                    whole = genecodec.read_gene(f, gi, g)
                cut = int(np.searchsorted(whole[0], count, side="left"))
        if cut > 0:
            if whole is not None:
                idx, vals = whole[0][:cut], whole[1][:cut]
            else:
                with open(os.path.join(sec_dir, "gene_counts.bin"), "rb") as f:
                    idx, vals = genecodec.read_gene(f, gi, g, cut=cut)
            idx_parts.append(idx.astype(np.uint32) + pos)
            val_parts.append(vals.astype(np.float32))
        pos += count

    if not idx_parts:
        out = (np.zeros(0, dtype=np.uint32), np.zeros(0, dtype=np.float32))
    else:
        out = (np.concatenate(idx_parts), np.concatenate(val_parts))
    return (*out, missing) if unmeasured else out


def composed_gene_index(dataset_dir: str, meta: dict, composition) -> dict:
    """A gene_index-shaped dict for the composition (nnz/max summed).

    `n_measured[g]` counts the composed cells whose section measured gene g:
    the denominator of any per-gene fraction or mean over this composition.
    It equals `n_cells` for a gene every section measured.
    """
    names = (meta.get("genes") or {}).get("genes") or []
    nG = len(names)
    nnz = np.zeros(nG, dtype=np.int64)
    mx = np.zeros(nG, dtype=np.float64)
    n_measured = np.zeros(nG, dtype=np.int64)
    lacking = section_unmeasured(meta)
    n_cells = 0
    for entry in composition:
        sec_dir = os.path.join(dataset_dir, "sections",
                               _safe_name(entry["section_id"]))
        try:
            gi = json.load(open(os.path.join(sec_dir, "gene_index.json")))
        except OSError:
            continue
        genecodec.check_index(gi, os.path.join(sec_dir, "gene_index.json"))
        count = int(entry.get("count") or gi["n_cells"])
        n_cells += count
        per = _gene_cuts_for_count(sec_dir, gi, count, nG)
        nnz += np.asarray(per[:nG], dtype=np.int64)
        mx = np.maximum(mx, np.asarray(gi["max_counts"][:nG], dtype=np.float64))
        n_measured += count
        miss = [g for g in lacking.get(entry["section_id"], ()) if g < nG]
        if miss:
            n_measured[np.asarray(miss, dtype=np.int64)] -= count
    return {"n_cells": int(n_cells), "n_genes": nG, "genes": names,
            "value_dtype": (meta.get("genes") or {}).get("value_dtype", "u16"),
            "nnz": nnz.tolist(), "max_counts": mx.tolist(),
            "n_measured": n_measured.tolist(), "atlas": True}


def default_composition(meta: dict) -> list:
    """Every section at full detail, in atlas order, with the import-time grid."""
    return [{"section_id": s["section_id"], "count": s["n_cells"],
             "offset_x": 0.0, "offset_y": 0.0} for s in meta.get("sections", [])]


def full_detail_composition(meta: dict, composition) -> list:
    """`composition` (the sections a request shows, in its order and at its
    layout offsets) with every row of each section. Statistics read all the
    cells of the sections shown; the browser's level of detail only decides how
    many of them it draws. ValueError for a section the atlas does not have."""
    by_id = {s["section_id"]: s for s in meta.get("sections", [])}
    out = []
    for c in composition or []:
        sid = c.get("section_id") if isinstance(c, dict) else None
        sec = by_id.get(sid)
        if sec is None:
            raise ValueError(f"This atlas has no section {sid!r}.")
        out.append({"section_id": sid, "count": int(sec["n_cells"]),
                    "offset_x": float(c.get("offset_x") or 0.0),
                    "offset_y": float(c.get("offset_y") or 0.0)})
    return out


def bind_composition(meta: dict, composition) -> dict:
    """An atlas meta bound to `composition`: `n_cells`, `sections` (each with
    its index and layout offset) and `section_levels` describe exactly those
    cells, and `_composition` tells compose_cells and the gene readers which
    rows to read. Every section at full detail when `composition` is empty.
    Other datasets come back unchanged."""
    if not meta.get("atlas"):
        return meta
    comp = composition or default_composition(meta)
    meta = dict(meta)
    meta["_composition"] = comp
    meta["n_cells"] = int(sum(int(c.get("count") or 0) for c in comp)) \
        or meta.get("n_cells", 0)
    meta["sections"] = [
        {**s, "index": i,
         "offset_x": c.get("offset_x", 0.0), "offset_y": c.get("offset_y", 0.0)}
        for i, c in enumerate(comp)
        for s in meta.get("sections", [])
        if s["section_id"] == c["section_id"]
    ]
    meta["section_levels"] = [c["section_id"] for c in comp]
    return meta


def statistics_meta(meta: dict, body: Optional[dict]) -> dict:
    """The meta a statistic runs on. For an atlas: the sections the request
    shows (`body["atlas_composition"]`, the browser's view, in its order and
    layout), every row of each, whatever level of detail they are drawn at;
    every section when the request names none. Other datasets: unchanged."""
    if not meta.get("atlas"):
        return meta
    shown = (body or {}).get("atlas_composition") or default_composition(meta)
    return bind_composition(meta, full_detail_composition(meta, shown))


def loaded_to_full_indices(indices, loaded, full) -> np.ndarray:
    """Positions in `full` of cells given by their positions in `loaded`, the
    composition the browser drew them in. Both list the same sections in the
    same order (full = full_detail_composition(meta, loaded)). A section's
    loaded rows are the first `count` rows of its shard, so each cell keeps its
    row within its section. ValueError for an index outside `loaded`."""
    if [c["section_id"] for c in loaded] != [c["section_id"] for c in full]:
        raise ValueError("The two compositions do not list the same sections.")
    idx = np.asarray(indices, dtype=np.int64).ravel()
    lc = np.asarray([int(c.get("count") or 0) for c in loaded], dtype=np.int64)
    fc = np.asarray([int(c.get("count") or 0) for c in full], dtype=np.int64)
    if np.any(lc > fc):
        raise ValueError("A loaded section holds more rows than the section has.")
    lend = np.cumsum(lc)
    if idx.size and (int(idx.min()) < 0 or int(idx.max()) >= int(lend[-1] if lend.size else 0)):
        raise ValueError("A cell index lies outside the composition it was drawn in.")
    sec = np.searchsorted(lend, idx, side="right")
    lstart = lend - lc
    fstart = np.cumsum(fc) - fc
    return fstart[sec] + (idx - lstart[sec])


def composition_key(composition) -> str:
    """A short key of the rows a composition reads (its sections, in order, and
    how many rows of each), for caches of results computed over it. Layout
    offsets are left out: no statistic depends on where a section is drawn."""
    rows = [[str(c.get("section_id")), int(c.get("count") or 0)] for c in composition or []]
    return hashlib.sha1(json.dumps(rows, separators=(",", ":")).encode()).hexdigest()[:16]


def section_on_disk_count(dataset_dir: str, meta: dict, section_id: str) -> int:
    """How many rows `sections/<section_id>/cells.bin` actually holds right now.

    Used to catch a bound composition whose recorded `count` for some section
    has gone stale — `compose_cells` silently clamps a shrunk shard to
    whatever is on disk (`count = max(0, min(count, on_disk))`), which would
    return fewer cells at DIFFERENT positions than the ones a stored
    selection expects. Same record-size arithmetic as `compose_cells`, kept
    in one place so the two never disagree about how big one row is.
    """
    layout = [c for c in meta["record_layout"] if c["dtype"] in _NP_DTYPE]
    disk_layout = [c for c in layout if c.get("offset", 0) >= 0
                   and c["name"] != "section_idx"]
    rec = np.dtype([(c["name"], _NP_DTYPE[c["dtype"]]) for c in disk_layout])
    path = os.path.join(dataset_dir, "sections", _safe_name(section_id), "cells.bin")
    return os.path.getsize(path) // rec.itemsize


def fingerprint_composition(dataset: str, composition_version, composition) -> str:
    """A stable fingerprint of one atlas composition, bound to a dataset+version.

    Anchors the assistant's atlas-selection security check (see
    `agent.Session._bind_selection`): a selection drawn while the browser had
    this exact composition loaded carries this fingerprint, and the backend
    recomputes it from whatever composition the selection's own artifact
    stored before ever composing cells from it — a mismatch means the
    composition drifted (reorder, LOD change, recompose) between the lasso
    and the tool call, and the selection is refused rather than silently
    reapplied to the wrong cell space.

    NOT a security boundary by itself — a client that controls both the
    composition and the selection it draws over it can compute a fingerprint
    for whatever it likes. Its job is catching DRIFT, not forgery: the browser
    computes the identical hash in `frontend/js/atlas.js`
    (`ATLAS.compositionFingerprint()`), and the two must never disagree over a
    float-formatting quirk — which is why offsets are scaled to integers
    before hashing rather than hashed as floats.
    """
    canon = [
        [str(entry.get("section_id")), int(entry.get("count") or 0),
         int(round(float(entry.get("offset_x") or 0.0) * 1000)),
         int(round(float(entry.get("offset_y") or 0.0) * 1000))]
        for entry in composition
    ]
    payload = f"{dataset}|{int(composition_version)}|" + \
        json.dumps(canon, separators=(",", ":"))
    digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()[:16]
    return f"sha256:{digest}"


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main():
    p = argparse.ArgumentParser(description="Import harmonized sections as a PointillViz atlas: "
                                            "a directory of .h5ad files and SpatialData stores, "
                                            "or one file or store split by an .obs column")
    sub = p.add_subparsers(dest="cmd", required=True)

    sp = sub.add_parser("scan", help="scan a directory, or one file or store, and print the "
                                     "harmonization report")
    sp.add_argument("source", help="a directory, or one .h5ad file or SpatialData store")
    sp.add_argument("--pattern", default="*.h5ad")
    sp.add_argument("--split", default=None,
                    help="one file: the .obs column whose values are the sections "
                         "(default: the suggested one; '' for one section)")
    sp.add_argument("--table", default=None, help="stores: the table to read")
    sp.add_argument("--coordinate-system", default=None, help="stores: the coordinate system")
    sp.add_argument("--out", default=None)

    tp = sub.add_parser("thumbnail",
                        help="re-render an existing atlas's card thumbnail (cohort montage)")
    tp.add_argument("dataset", help="dataset name under datasets/")
    tp.add_argument("--out-root", default=None)

    bp = sub.add_parser("build", help="build an atlas from a schema JSON")
    bp.add_argument("--schema", required=True, help="path to schema JSON, or '-' for stdin")
    bp.add_argument("--out-root", default=None)
    bp.add_argument("--workers", type=int, default=8)

    args = p.parse_args()
    out_root = getattr(args, "out_root", None) or \
        os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

    if args.cmd == "scan":
        from backend import spatialstore
        say = lambda pct, m: print(f"  [{pct:3d}%] {m}", file=sys.stderr)
        if os.path.isfile(args.source) or spatialstore.is_store(args.source):
            rep = scan_source(args.source, split_obs=args.split, table=args.table,
                              coordinate_system=args.coordinate_system, progress=say)
        else:
            rep = scan_directory(args.source, args.pattern, progress=say, table=args.table,
                                 coordinate_system=args.coordinate_system)
        text = json.dumps(rep, indent=1, default=_json_default)
        if args.out:
            open(args.out, "w").write(text)
            print(f"wrote {args.out}")
        else:
            print(text)
        return

    if args.cmd == "thumbnail":
        d = os.path.join(out_root, "datasets", args.dataset)
        mp = os.path.join(d, "meta.json")
        meta = json.load(open(mp))
        info = render_atlas_thumbnail(d, meta)
        if not info:
            print(f"could not render a montage for {args.dataset}", file=sys.stderr)
            sys.exit(1)
        meta["thumbnail"] = {"path": "thumbnail.png",
                             "var": meta.get("celltype_obs") or meta.get("celltype_field"),
                             "montage": len(meta.get("sections") or [])}
        with open(mp, "w") as fh:
            json.dump(meta, fh, indent=1, default=_json_default)
        print(json.dumps({"dataset": args.dataset, **info}, indent=1, default=_json_default))
        return

    schema = json.load(sys.stdin) if args.schema == "-" else json.load(open(args.schema))
    summary = build_atlas(schema, out_root, max_workers=args.workers)
    print(json.dumps(summary, indent=2, default=_json_default))


if __name__ == "__main__":
    main()
