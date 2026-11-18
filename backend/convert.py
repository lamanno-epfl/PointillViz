"""
Convert an .h5ad + a wizard-style "schema mapping" into the on-disk binary
dataset that the frontend reads.

The schema mapping is a JSON object with this shape:

    {
      "name": "user-given-name",            # filesystem-safe folder name
      "title": "Human-readable title",
      "spatial": {
        "mode": "2d" | "3d" | "none",
        "obsm_key": "X_spatial" | null,     # required for spatial modes
        "units": "µm" | "mm" | null,
        "pixel_size_um": 0.2125             # OPTIONAL, spatial modes only: µm per
                                            # unit of the file's coordinates. Every
                                            # layer is placed in the file's coordinates
                                            # as without it, then the whole world is
                                            # multiplied by it: x, y, z, images, polygons,
                                            # boundaries, image files, masks, transcripts,
                                            # display.cell_radius (a layer's own "scale"
                                            # stays relative to the file), not embeddings.
                                            # meta.spatial.units is then "µm" and
                                            # meta.spatial.pixel_size_um records it.
                                            # Absent -> nothing is scaled.
      },
      "section_obs": "section_id" | null,   # optional categorical splitting into sub-panels
      "celltype_obs": "cluster",            # main categorical to color by
      "celltype_hierarchy_obs": ["class", "subclass"],
                                            # OPTIONAL coarser levels above celltype_obs
                                            # (any order; sorted coarse -> fine by
                                            # category count, at most 4 -> 5 levels).
      "celltype_hierarchy_shared": "split", # OPTIONAL, "split" (the default) | "drop":
                                            # a category under more than one category
                                            # of the level above becomes one category
                                            # per parent ("Unspecified - enterocyte"),
                                            # or its cells are left out of the import.
      "niche_hierarchy_obs": ["niche_coarse", "niche_fine"],
                                            # OPTIONAL 2-5 niche columns forming one
                                            # hierarchy; each is also encoded as a niche.
                                            # Either hierarchy is kept only if every
                                            # category maps to exactly one category of
                                            # the level above, after the repair above
                                            # for cell types (backend/hierarchy.py);
                                            # otherwise it is dropped with a WARN and
                                            # meta.json has no "hierarchies" entry for it.
      "extra_categorical_obs": ["other_col1"],
      "color_obs": {                        # OPTIONAL predefined category colors.
        # Keyed by the CATEGORY column name, so one structure covers Cell Types,
        # Niches and custom categoricals identically — there is no separate
        # per-kind representation. Value may be a bare column name, or:
        "cluster": {"column": "cluster_color",
                    "on_conflict": "fallback"},   # "fallback" | "auto"
        # "fallback": keep every unambiguous predefined color, auto-generate
        #             colors only for categories that are missing one or that
        #             disagree about theirs.
        # "auto":     a category with conflicting colors reverts the WHOLE
        #             annotation to the automatic palette.
        # A column named here is never itself encoded as a categorical field
        # unless the user also listed it in extra_categorical_obs.
      },
      "extra_continuous_obs": ["score1"],
      "genes": {
        "enabled": true,
        "source": "X" | "raw" | "layers/<name>",
        "value_dtype": "u16" | "f32",       # auto: u16 if X looks like counts.
                                            # u16 is kept only if it keeps every
                                            # value (_write_gene_counts): on the
                                            # first gene it would change, the file
                                            # is written as f32, with a WARN, and
                                            # meta.genes.value_dtype says f32.
        "values": {"kind": "counts"}        # OPTIONAL: what the matrix holds —
                                            # counts | cp10k | log1p_cp10k |
                                            # log1p_counts | scaled, with target_sum
                                            # (cp10k kinds) and log_base ("e" | 2).
                                            # The wizard's choice; detected from the
                                            # data when absent (backend/expression.py).
                                            # Recorded as meta.genes.values; a matrix
                                            # normalised in the file also gets the
                                            # transform record (in_file: true).
        "transform": {"cp10k": true, "log1p": true}
                                            # OPTIONAL, per cell, CP10K first; either
                                            # alone. Writes f32, whatever value_dtype
                                            # says, and meta.genes.transform records it.
                                            # A zero stays a zero, a negative or non-finite
                                            # source value counts as zero (a WARN). QC reads
                                            # the untransformed totals (qc_source.npz).
                                            # Absent or both off -> no transform.
      },
      "obsm_matrices": [                    # additional dense per-cell matrices
        {"name": "IFQUANT", "channel_names": [...], "z_score_per_channel": true,
         "label": "Multi-dimensional"}
        # channel_names null -> DataFrame columns / uns['modalities'][m]
        # .feature_names / uns['<key>_names'] / uns['<key>_channel_names' |
        # '<key>_stainpanel' | '<key>_channels'] / var_names (n_cols ==
        # n_vars) / ch_i. The matrix may be dense, a DataFrame or scipy.sparse;
        # the wizard offers 2 to 32,768 columns (introspect.OBSM_MAX_CHANNELS).
        # label: what the viewer calls the matrix (meta.obsm_matrices[i].label;
        # the key stays its id). The wizard sends what its field says, starting
        # from "Multi-dimensional". Absent / null / "" -> none, and the viewer
        # shows the key. Matrices that would read the same in a list get
        # " (key)" appended to the later ones (_unique_obsm_labels).
      ],
      "embeddings": [                       # 2D embeddings displayed as scatter tabs
        {"name": "UMAP", "obsm_key": "X_umap"}
      ],
      "modalities": [                       # OPTIONAL named modalities (multi-omics)
        {"name": "ATAC", "source": "X" | "raw" | "layers/<k>" | "obsm/<k>",
         "kind": "rna" | "protein" | "chromatin" | "other",
         "mark": "accessibility" | "active" | "repressive" | null,
         "kind_label": "Metabolome",        # optional; display text of the type
         "aliases": {"CD140a": "Pdgfra"}}  # optional; else from uns
        # Or the string "auto" = uns['modalities'] as written by
        # scripts/muxseq_to_h5ad.py. Absent / [] -> no meta.modalities key.
        # `kind` is behaviour (how values are transformed), `kind_label` only
        # what the viewer calls it. Each becomes meta.modalities[i] = {name, key,
        # kind, mark, kind_label?, source, n_features, counts, product,
        # aliases?}; product is {"kind":"genes"}
        # (source == genes.source), {"kind":"dense", bin, index, matrix} (dense
        # obsm <= 2048 features, also listed in obsm_matrices) or
        # {"kind":"sparse", bin: "mod_<key>_counts.bin", index:
        # "mod_<key>_index.json", value_dtype, file_size} in gene_index.json's
        # layout (the packed one, backend/genecodec.py).
      ],
      "images": [                           # OPTIONAL image-pyramid selection.
        {"source": "uns.spatial.<sid>.images.hires", "key": "hires", ...}
        # The candidate rows introspect() returns as `images_candidates`,
        # echoed back by the wizard. Bare strings ("hires") work too.
        # Key ABSENT / null -> build every image the h5ad carries.
        # Key present but EMPTY -> build nothing.
      ],
      "image_files": [                      # OPTIONAL images tiled from FILES
        {"path": "/abs/morphology_focus/ch0000_dapi.ome.tif",
         "name": "morphology", "label": "Morphology",
         "channels": ["DAPI", "CD3E"],      # names or indices; absent -> all
         "scale": 1.0, "offset": [0, 0]}    # world units per image pixel
        # A TIFF / OME-TIFF (one file of a multi-file set stands for the set),
        # an OME-Zarr or a PNG / JPEG — see backend/imagefiles.py. Added to
        # meta.images after whatever "images" built; single-section 2D only.
      ],
      "polygons": [                         # OPTIONAL segmentation-polygon selection.
        {"source": "uns.polygons.cell", "kind": "cell", ...}
        # Same three-state convention as "images", over introspect()'s
        # `polygon_candidates`. Independent of "boundaries" above, which
        # describes the uns.spatial[<sid>].boundaries product.
      ],
      "polygon_files": [                    # OPTIONAL outlines traced from label masks
        {"path": "/abs/cells.ome.tif",      # TIFF, OME-TIFF, OME-Zarr or PNG; see
         "kind": "cell",                    # backend/labelmasks.py
         "label_image": "cells",            # labels/<name> of an OME-Zarr store
         "link": {"by": "column", "column": "mask_label"},
                                            # by: column | obs_names | position |
                                            # row_order. Absent -> what Inspect
                                            # would propose; none fits -> a WARN.
         "scale": 1.0, "offset": [0, 0]}    # world units per mask pixel, as for
                                            # image_files ("affine" too)
        # {"path": "/abs/store.zarr", "shapes": "cell_boundaries", "kind": "cell",
        #  "affine": [...]} is the same thing from a SpatialData store's polygons
        # (backend/spatialstore.py).
        # Added to what "polygons" built, in the same tiles; a file names its kind
        # and takes it over from uns. Single-section 2D only; key absent -> nothing.
      ],
      "transcripts": {                      # OPTIONAL molecule table -> TXB1
        "path": "/abs/transcripts.parquet", # .parquet | .csv | .csv.gz
        "format": "auto",                   # or the extension's own format
        "columns": {"x": "x_location", "y": "y_location",
                    "gene": "feature_name", "qv": "qv", "cell_id": "cell_id"},
                                            # absent key = auto-detect,
                                            # qv/cell_id null = none
        "scale": 1.0                        # multiplies x/y into cell coords
        # Key ABSENT -> meta.json has no "transcripts" key at all; present
        # -> meta.transcripts is the backend.transcripts summary, or null if
        # the build failed (a WARN).
      },
      "display": {                          # OPTIONAL viewer defaults
        "cell_radius": 10.0                 # data units; e.g. half a DBiT/Visium
                                            # spot. Absent -> sized from spacing.
      },
      "provenance": {                       # free-form, copied to meta.json
        "organism": "Mus musculus",
        "tissue": "...",
        "modality": "...",
        "source_h5ad": "..."
      }
    }
"""

from __future__ import annotations

import argparse
import colorsys
import contextlib
import hashlib
import json
import math
import os
import re
import struct
import sys
import threading
import warnings
from typing import Any

import numpy as np

from backend import genecodec
from backend.thumbnail import render_thumbnail

warnings.filterwarnings("ignore")

# High-contrast palette, used for categorical colors
_HC_COLORS = [
    "#e6194b", "#3cb44b", "#ffe119", "#4363d8", "#f58231",
    "#911eb4", "#42d4f4", "#f032e6", "#bfef45", "#fabed4",
    "#469990", "#dcbeff", "#9a6324", "#fffac8", "#800000",
    "#aaffc3", "#808000", "#ffd8b1", "#000075", "#a9a9a9",
    "#e6beff", "#1abc9c", "#ff6348", "#7bed9f", "#ff4757",
    "#70a1ff", "#ffa502", "#2ed573", "#5352ed", "#ff6b81",
    "#dfe6e9", "#fd79a8", "#00cec9", "#e17055", "#0984e3",
    "#6c5ce7", "#fdcb6e", "#fab1a0", "#74b9ff", "#a29bfe",
]


def _hsl_to_hex(h: float, s: float, l: float) -> str:
    r, g, b = colorsys.hls_to_rgb((h % 360) / 360.0, l, s)
    return "#{:02x}{:02x}{:02x}".format(int(r * 255), int(g * 255), int(b * 255))


def _palette_for_n(n: int) -> list[str]:
    """Categorical palette of length n; uses _HC_COLORS first, then HSL wheel."""
    if n <= len(_HC_COLORS):
        return _HC_COLORS[:n]
    out = list(_HC_COLORS)
    for i in range(n - len(_HC_COLORS)):
        h = (i / max(1, n - len(_HC_COLORS))) * 360.0
        out.append(_hsl_to_hex(h, 0.7, 0.55))
    return out


def _safe_name(s: str) -> str:
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", s).strip("_") or "dataset"


def _dataset_name(s: str) -> str:
    """A dataset's folder name: _safe_name's rule, with no leading "." as well.
    "." and ".." are datasets/ itself and its parent, and the server answers no
    other name starting with "." (a hidden folder: serve._is_safe_dataset_name),
    so a dataset named that way could be listed but never renamed or deleted.
    (_safe_name itself keeps a leading ".": it also names files a dataset's keys
    map to, which the viewer derives with the same rule.)"""
    return _safe_name(s).lstrip(".").strip("_") or "dataset"


# ---------------------------------------------------------------------------
# Predefined categorical colors (.obs colour columns)
# ---------------------------------------------------------------------------

def validate_category_colors(cat_series, color_series) -> dict:
    """
    Derive `category label -> colour` from the two paired .obs columns.

    Returns a report dict::

        {"mapping": {label: "#rrggbb"},        # only unambiguous categories
         "conflicts": {label: ["#a", "#b"]},   # >1 distinct colour observed
         "missing": [label, ...],              # no valid colour anywhere
         "n_invalid_values": int}              # distinct unparseable strings

    Cost is dominated by one `drop_duplicates()` over two columns, so it stays
    flat as cell count grows: an annotation collapses to its distinct
    (category, colour) pairs before any per-group work happens. Colour
    normalization runs once per DISTINCT raw string, never once per cell.
    """
    import pandas as pd

    from backend.colorspec import is_blank, normalize_color

    cat = pd.Series(cat_series).astype("object")
    col = pd.Series(color_series).astype("object")

    # One normalization per distinct raw value (see colorspec.normalize_unique).
    raw_uniques = pd.unique(col[col.notna()])
    norm_by_raw = {v: normalize_color(v) for v in raw_uniques}
    # "Invalid" means genuinely unparseable — blanks are merely absent, and
    # counting them as malformed would misrepresent a sparsely-filled column.
    n_invalid_values = sum(1 for v, n in norm_by_raw.items()
                           if n is None and not is_blank(v))

    pairs = pd.DataFrame({
        "cat": cat.where(cat.notna()).astype("object"),
        "col": col.map(lambda v: norm_by_raw.get(v)),
    })
    # Cells with no category at all are irrelevant: a missing category never
    # becomes a legend entry, so it can neither receive nor conflict over a
    # colour.
    pairs = pairs[pairs["cat"].notna()]
    pairs["cat"] = pairs["cat"].astype(str)
    valid = pairs[pairs["col"].notna()].drop_duplicates()

    mapping: dict[str, str] = {}
    conflicts: dict[str, list[str]] = {}
    for label, colours in valid.groupby("cat", observed=True)["col"]:
        uniq = sorted(set(colours))
        if len(uniq) == 1:
            mapping[label] = uniq[0]
        else:
            conflicts[label] = uniq

    seen = set(pairs["cat"].unique())
    missing = sorted(seen - set(mapping) - set(conflicts))
    return {"mapping": mapping, "conflicts": conflicts,
            "missing": missing, "n_invalid_values": int(n_invalid_values)}


def _fallback_palette(n_needed: int, avoid: set[str]) -> list[str]:
    """
    `n_needed` deterministic colours that avoid `avoid` where possible.

    Walks the SAME ordered palette `_palette_for_n` produces, skipping entries
    already used by predefined colours, then falls back to allowing repeats if
    the palette is exhausted. Deterministic in both directions: the same dataset
    imported twice yields identical assignments, and adding a colour column
    never reshuffles the colours of categories that already had one.
    """
    out: list[str] = []
    pool = _palette_for_n(max(n_needed * 2, len(_HC_COLORS)))
    for c in pool:
        if len(out) >= n_needed:
            break
        if c not in avoid:
            out.append(c)
    if len(out) < n_needed:                     # palette exhausted — allow reuse
        out.extend(_palette_for_n(n_needed)[: n_needed - len(out)])
    return out[:n_needed]


def colors_for_levels(levels, cat_series=None, color_series=None,
                      *, on_conflict: str = "fallback",
                      report_sink: list | None = None,
                      label: str = "") -> dict[str, str]:
    """
    THE single place a categorical field's `{level: colour}` map is built —
    used identically for Cell Types, Niches and custom categorical fields.

    With no colour column (`color_series is None`) this is
    `_palette_for_n(len(levels))` zipped onto the levels.

    With a colour column, every category that resolves to exactly one valid
    colour keeps it; only categories that are missing a colour — or, under
    ``on_conflict="fallback"``, that disagree about it — receive deterministic
    palette colours. ``on_conflict="auto"`` discards the whole column and
    reverts the annotation to the automatic palette, which is the wizard's
    "return to automatic palette" choice.
    """
    levels = [str(l) for l in levels]
    if color_series is None or cat_series is None:
        return dict(zip(levels, _palette_for_n(len(levels))))

    report = validate_category_colors(cat_series, color_series)
    report["field"] = label
    report["n_levels"] = len(levels)

    if on_conflict == "auto" and report["conflicts"]:
        report["applied"] = "auto-palette (conflicts)"
        report["n_predefined"] = 0
        report["n_fallback"] = len(levels)
        if report_sink is not None:
            report_sink.append(report)
        return dict(zip(levels, _palette_for_n(len(levels))))

    mapping = {lvl: report["mapping"][lvl] for lvl in levels if lvl in report["mapping"]}
    needs = [lvl for lvl in levels if lvl not in mapping]
    fills = _fallback_palette(len(needs), set(mapping.values()))
    for lvl, c in zip(needs, fills):
        mapping[lvl] = c

    report["applied"] = "predefined + fallback" if needs else "predefined"
    report["n_predefined"] = len(levels) - len(needs)
    report["n_fallback"] = len(needs)
    if report_sink is not None:
        report_sink.append(report)
    # Ordered exactly like `levels` so the mapping is stable across imports.
    return {lvl: mapping[lvl] for lvl in levels}


# ---------------------------------------------------------------------------
# Field encoding
# ---------------------------------------------------------------------------

def _encode_categorical(series, max_card_warn: int = 255) -> tuple[np.ndarray, list, str]:
    """
    Map a pandas Series → (idx array, level list, dtype-str).
    Levels are sorted by frequency descending (most common = 0). dtype is
    "u8" if card <= 254, "u16" if <= 65535, else error.
    NaN / missing becomes index 255 (u8) or 65535 (u16) -- the top value of
    the dtype, which is why 254 (not 255) is the u8 ceiling: index 255 is
    reserved for the sentinel.
    """
    import pandas as pd

    s = series.astype("object")
    # Replace NaN with a sentinel so it sorts last
    notna = s.notna()
    s_known = s[notna]
    vc = s_known.value_counts()
    levels = [str(k) for k in vc.index]
    n = len(levels)
    if n > 65535:
        raise ValueError(f"Categorical {series.name!r} has {n} levels (>65535)")
    dtype = "u8" if n <= 254 else "u16"
    np_dtype = np.uint8 if dtype == "u8" else np.uint16
    missing = _missing_idx_for(dtype)
    level_to_idx = {lvl: i for i, lvl in enumerate(levels)}
    idx = np.full(len(s), missing, dtype=np_dtype)
    for i, v in enumerate(s.values):
        if notna.values[i]:
            idx[i] = level_to_idx[str(v)]
    return idx, levels, dtype


# ---------------------------------------------------------------------------
# Layout: arrange sections in a grid
# ---------------------------------------------------------------------------

def _compute_grid_layout(sections_info: list[dict], gap_fraction: float = 0.08) -> dict:
    import math

    n = len(sections_info)
    if n <= 2:
        ncols = max(n, 1)
    elif n <= 4:
        ncols = 2
    else:
        ncols = 3
    nrows = max(1, math.ceil(n / ncols))

    col_widths = [0.0] * ncols
    row_heights = [0.0] * nrows
    for i, sec in enumerate(sections_info):
        c, r = i % ncols, i // ncols
        col_widths[c] = max(col_widths[c], sec["width"])
        row_heights[r] = max(row_heights[r], sec["height"])

    avg_dim = (sum(col_widths) + sum(row_heights)) / max(1, len(col_widths) + len(row_heights))
    gap = avg_dim * gap_fraction

    col_offsets = [0.0]
    for c in range(1, ncols):
        col_offsets.append(col_offsets[-1] + col_widths[c - 1] + gap)
    row_offsets = [0.0]
    for r in range(1, nrows):
        row_offsets.append(row_offsets[-1] + row_heights[r - 1] + gap)

    for i, sec in enumerate(sections_info):
        c, r = i % ncols, i // ncols
        sec["offset_x"] = col_offsets[c] + (col_widths[c] - sec["width"]) / 2.0
        sec["offset_y"] = row_offsets[r] + (row_heights[r] - sec["height"]) / 2.0

    return {
        "total_width": (col_offsets[-1] + col_widths[-1]) if col_offsets else 0,
        "total_height": (row_offsets[-1] + row_heights[-1]) if row_offsets else 0,
        "grid_cols": ncols,
        "grid_rows": nrows,
        "gap": gap,
    }


# ---------------------------------------------------------------------------
# Gene matrix writer (sparse CSC over cells, in the packed layout)
# ---------------------------------------------------------------------------
#
# One block per gene, back to back in gene order; backend/genecodec.py lays a
# block out and says why. What is stored: f32 values cast to float32, u16 values
# clipped to 0..65,535 and truncated — but u16 only while that changes nothing
# (_u16_cast): a gene whose values it would change turns the whole file into
# f32. NaN and ±inf are stored as they are; the index stays strict JSON
# (max_counts is the largest finite value, json.dump with allow_nan=False) and
# carries the file's SHA-1 (`checksum`), which the browser's cache key is built
# from. backend/atlas.py writes its shards through the same _write_gene_blocks.

U16_MAX = 65535


def _u16_cast(vals: np.ndarray) -> tuple[np.ndarray, bool]:
    """(`vals` as uint16, whether every value came through unchanged).

    The cast clips to 0..65,535 and then truncates. It changes nothing when
    every value is a finite whole number from 0 to 65,535; for an integer
    source dtype only the range can fail."""
    with np.errstate(invalid="ignore", over="ignore"):
        u = np.clip(vals, 0, U16_MAX).astype(np.uint16, copy=False)
        return u, bool((u == vals).all())


def _num(x) -> str:
    return f"{float(x):,.6g}"


def _u16_reason(vals: np.ndarray) -> str:
    """Why u16 would change one of `vals` (an array _u16_cast did not keep)."""
    v = np.asarray(vals)
    with np.errstate(invalid="ignore"):
        if v.dtype.kind == "f":
            bad = ~np.isfinite(v)
            if bad.any():
                return f"a value that is not finite ({_num(v[bad][0])})"
        neg = v < 0
        if neg.any():
            return f"a negative value ({_num(v[neg].min())})"
        big = v > U16_MAX
        if big.any():
            return f"a value above 65,535 ({_num(v[big].max())})"
        if v.dtype.kind == "f":
            frac = v != np.trunc(v)
            if frac.any():
                return f"a value that is not a whole number ({_num(v[frac][0])})"
    return "a value u16 cannot hold"


def _largest_finite(vals: np.ndarray) -> float:
    """max_counts of one gene: its largest finite value, 0.0 when it has none.
    NaN and ±inf are not JSON numbers. Finite data take one pass (the plain
    maximum)."""
    m = vals.max()
    if not np.isfinite(m):
        fin = vals[np.isfinite(vals)]
        m = fin.max() if fin.size else 0.0
    return float(m)


class _NotU16(Exception):
    """_write_gene_blocks met a gene whose values u16 would change: `gene` is its
    column, `reason` the first problem _u16_reason names."""

    def __init__(self, gene: int, reason: str):
        super().__init__(f"column {gene}: {reason}")
        self.gene, self.reason = gene, reason


def _write_gene_blocks(X_csc, bin_path: str, value_dtype: str) -> dict:
    """Write each column of the CSC matrix as one packed block, in column order,
    to `bin_path`, and return the index's per-gene lists (offsets, lengths, nnz,
    n_esc_idx, n_esc_val, max_counts) and the file's `checksum`: the lowercase hex
    SHA-1 of every byte written, hashed block by block as it is written.

    Cell indices are kept in the matrix's order. f32 values are stored as
    float32, NaN and ±inf included, bit for bit; u16 values as _u16_cast makes
    them, and a column that cast would change raises _NotU16 before any of it is
    written. max_counts is each gene's largest finite value (_largest_finite). An
    empty column has a block of length 0 at the running offset, and max_counts 0.0."""
    if value_dtype not in genecodec.VALUE_DTYPES:
        raise ValueError(f"unsupported value_dtype {value_dtype!r}")
    indptr, indices, data = X_csc.indptr, X_csc.indices, X_csc.data
    offsets, lengths, nnzs, n_esc_idx, n_esc_val, maxs = [], [], [], [], [], []
    offset = 0
    sha1 = hashlib.sha1()
    with open(bin_path, "wb") as f:
        for g in range(X_csc.shape[1]):
            start, end = int(indptr[g]), int(indptr[g + 1])
            if end == start:
                offsets.append(offset); lengths.append(0); nnzs.append(0)
                n_esc_idx.append(0); n_esc_val.append(0); maxs.append(0.0)
                continue
            raw = data[start:end]
            if value_dtype == "u16":
                vals, kept = _u16_cast(raw)
                if not kept:
                    raise _NotU16(g, _u16_reason(raw))
            else:
                vals = raw.astype(np.float32, copy=False)
            block, ne, nv = genecodec.encode_block(indices[start:end], vals, value_dtype)
            f.write(block)
            sha1.update(block)
            offsets.append(offset); lengths.append(len(block)); nnzs.append(end - start)
            n_esc_idx.append(ne); n_esc_val.append(nv)
            maxs.append(_largest_finite(vals))
            offset += len(block)
    return {"offsets": offsets, "lengths": lengths, "nnz": nnzs,
            "n_esc_idx": n_esc_idx, "n_esc_val": n_esc_val, "max_counts": maxs,
            "checksum": sha1.hexdigest()}


def _write_gene_blocks_checked(X_csc, bin_path: str, value_dtype: str):
    """_write_gene_blocks with the u16 rule: (per-gene lists and checksum, the
    value dtype written, None or (column, reason) of the gene that made u16 into
    f32). The file is started again from its first gene as f32, never mixed, and
    the checksum is then the f32 file's."""
    try:
        return _write_gene_blocks(X_csc, bin_path, value_dtype), value_dtype, None
    except _NotU16 as e:
        return _write_gene_blocks(X_csc, bin_path, "f32"), "f32", (e.gene, e.reason)


def _u16_switch_message(what: str, name: str, reason: str, written_as: str) -> str:
    return (f"  WARN: {what} {name!r} has {reason}, which u16 would change: "
            f"{written_as} as f32")


def _write_gene_counts(X, gene_names: list[str], out_dir: str, value_dtype: str = "u16",
                       stem: str = "gene", transform: dict = None, warn=None) -> dict:
    """
    Write `<stem>_counts.bin` in the packed layout (backend/genecodec.py: one
    block per gene, back to back in gene order) and `<stem>_index.json`: the
    blocks' `offsets` and `lengths`, per gene `nnz`, `n_esc_idx`, `n_esc_val` and
    `max_counts` (the largest finite value), `"layout": "packed"`, the file's
    value dtype, size and `checksum` (hex SHA-1 of its bytes). The index is strict
    JSON. The default stem is gene_counts.bin / gene_index.json; sparse modalities
    use the same format under `mod_<key>`.

    `value_dtype` is the one asked for, "u16" or "f32". u16 is kept only if it
    keeps every value (_u16_cast: finite whole numbers from 0 to 65,535). On the
    first gene it would change, the whole file is written again as f32, and
    `warn(message)` (stderr when None) names the gene and the reason. The
    returned `value_dtype` is the one written: it is what meta.json records.

    `transform` says what X already is (_transform_gene_matrix): it goes into the
    index, so whoever reads the values knows, and is absent otherwise.
    """
    import scipy.sparse as sp

    if not sp.issparse(X):
        X = sp.csr_matrix(X)
    X_csc = X.tocsc()

    n_cells, n_genes = X_csc.shape
    if len(gene_names) != n_genes:
        raise ValueError(f"gene_names length ({len(gene_names)}) != X.shape[1] ({n_genes})")
    if value_dtype not in genecodec.VALUE_DTYPES:
        raise ValueError(f"unsupported value_dtype {value_dtype!r}")

    bin_path = os.path.join(out_dir, f"{stem}_counts.bin")
    cols, value_dtype, switch = _write_gene_blocks_checked(X_csc, bin_path, value_dtype)
    if switch:
        msg = _u16_switch_message("gene" if stem == "gene" else "feature", gene_names[switch[0]],
                                  switch[1], f"{stem}_counts.bin is written")
        if warn is None:
            sys.stderr.write(msg.strip() + "\n")
        else:
            warn(msg)

    total_nnz = int(sum(cols["nnz"]))
    file_size = os.path.getsize(bin_path)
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
        "total_nnz": total_nnz,
        "file_size": int(file_size),
        "checksum": cols["checksum"],
        **({"transform": transform} if transform else {}),
    }
    with open(os.path.join(out_dir, f"{stem}_index.json"), "w") as f:
        # Strict JSON: the browser's JSON.parse refuses NaN / Infinity tokens.
        json.dump(index, f, separators=(",", ":"), allow_nan=False)
    return {"n_genes": n_genes, "total_nnz": total_nnz, "file_size": file_size, "value_dtype": value_dtype}


_TRANSFORM_BLOCK_NNZ = 8_000_000     # stored values per step: bounds the temporaries


def _gene_transform_of(genes_cfg: dict) -> dict | None:
    """schema genes.transform as {"cp10k": bool, "log1p": bool}, or None when neither
    is on: then nothing differs from a dataset without the key."""
    tr = genes_cfg.get("transform")
    if not isinstance(tr, dict):
        return None
    out = {"cp10k": bool(tr.get("cp10k")), "log1p": bool(tr.get("log1p"))}
    return out if (out["cp10k"] or out["log1p"]) else None


def _sparse_blocks(X):
    """Walk a CSR or CSC matrix a slice at a time: (rows, columns) of the stored
    values, the values, and where they sit in X.data. Slices end on a whole row
    (CSC: column), so one holds about _TRANSFORM_BLOCK_NNZ values, or one row."""
    by_row = X.format == "csr"
    ptr = X.indptr
    major = len(ptr) - 1
    a = 0
    while a < major:
        b = int(np.searchsorted(ptr, int(ptr[a]) + _TRANSFORM_BLOCK_NNZ, side="right")) - 1
        b = min(major, max(b, a + 1))
        p0, p1 = int(ptr[a]), int(ptr[b])
        along = np.repeat(np.arange(a, b, dtype=np.int64), np.diff(ptr[a:b + 1]))
        across = X.indices[p0:p1]
        yield (along, across) if by_row else (across, along), X.data[p0:p1], p0, p1
        a = b


def _transform_gene_matrix(X, transform: dict):
    """(X per cell through CP10K then log1p, as sparse f32; the untransformed
    totals QC reads; how many source values were negative or not finite; whether
    u16 keeps every source value, _write_gene_counts' rule, so the caller can say
    what the untransformed matrix would have been written as).

    The library of a cell is the sum of its positive finite values over the whole
    matrix, so over a union of gene panels it is the sum over what that cell's
    section measured: the others are empty columns. A cell with none stays all
    zero, with no division. A negative or non-finite value counts as zero: no
    count is negative, and log1p of one under -1 would be NaN. The result is
    sparse whatever X was, with the same zeros, and X itself is not touched.
    """
    import scipy.sparse as sp
    from backend.qc import SourceCounts

    if not sp.issparse(X):
        X = sp.csr_matrix(X)
    elif X.format not in ("csr", "csc"):
        X = X.tocsr()
    if not X.has_canonical_format:              # a cell's entry is logged once, whole
        X = X.copy()
        X.sum_duplicates()
    n_cells, n_genes = X.shape
    source = SourceCounts(n_cells, n_genes)
    library = np.zeros(n_cells, dtype=np.float64)
    n_bad = 0
    u16_kept = True
    for (rows, cols), vals, _p0, _p1 in _sparse_blocks(X):
        if u16_kept:
            u16_kept = _u16_cast(vals)[1]
        v = vals.astype(np.float64, copy=False)
        source.add(rows, cols, v)
        fin = np.isfinite(v)
        n_bad += int(np.count_nonzero(~fin | (v < 0)))
        if transform["cp10k"]:
            pos = fin & (v > 0)
            library += np.bincount(rows[pos], weights=v[pos], minlength=n_cells)[:n_cells]
    factor = None
    if transform["cp10k"]:
        factor = np.divide(1e4, library, out=np.zeros(n_cells, dtype=np.float64), where=library > 0)
    data = np.empty(X.data.size, dtype=np.float32)
    for (rows, _cols), vals, p0, p1 in _sparse_blocks(X):
        v = vals.astype(np.float64, copy=False)
        v = np.where(np.isfinite(v) & (v > 0), v, 0.0)
        if factor is not None:
            v = v * factor[rows]
        if transform["log1p"]:
            v = np.log1p(v)
        data[p0:p1] = v
    cls = sp.csr_matrix if X.format == "csr" else sp.csc_matrix
    if np.count_nonzero(data) == data.size:
        out = cls((data, X.indices, X.indptr), shape=X.shape)   # shares X's index arrays
    else:
        out = cls((data, X.indices.copy(), X.indptr.copy()), shape=X.shape)
        out.eliminate_zeros()
    return out, source, n_bad, u16_kept


def _auto_value_dtype(X, finite_only: bool = False) -> str:
    """"u16" when a sample of X is integer counts that u16 can hold (all values
    between 0 and 65,535, max >= 1), else "f32".  A negative or larger value
    would be clipped by the u16 writer, so it keeps f32.
    It is only the request: _write_gene_counts checks every value it writes and
    makes the file f32 where the sample was wrong.

    `finite_only` ignores NaN / inf in the sample: a dense modality marks an
    unmeasured spot with NaN, and one such spot in the first 1000 rows would
    otherwise demote integer ADT counts to 'as-is' (no CLR). Only for a flag — a
    writer that casts to u16 must keep the default, so NaN stays f32."""
    import scipy.sparse as sp
    if sp.issparse(X):
        sample = X.data[:5000]
    elif hasattr(X, "iloc"):                    # DataFrame obsm
        sample = X.iloc[:1000].to_numpy(dtype=np.float64, na_value=np.nan).ravel()
    else:
        sample = np.asarray(X[:1000]).ravel()
    if finite_only:
        sample = sample[np.isfinite(sample)]
    if not sample.size:
        return "f32"
    is_int = (np.allclose(sample, np.round(sample), atol=1e-6) and float(sample.max()) >= 1
              and float(sample.min()) >= 0 and float(sample.max()) <= 65535)
    return "u16" if is_int else "f32"


# ---------------------------------------------------------------------------
# Dense obsm matrix writer (any numeric per-cell channels, z-scored on request)
# ---------------------------------------------------------------------------

_OBSM_BLOCK_BYTES = 256 << 20   # densify sparse / DataFrame obsm this much at a time
_OBSM_WHOLE_MAX_CHANNELS = 2048 # a plain array up to this wide is written as one block
_OBSM_STATS_BYTES = 4 << 20     # channel ranges are computed this much at a time


def _channel_ranges(blk: np.ndarray) -> tuple[list, list, list, list]:
    """(min, max, p1, p99) per column of a float32 block, over its finite values;
    all 0.0 for a column with none. Several whole columns at a time where they
    are all finite, the same numbers as column by column but far faster on a wide
    matrix; a small piece, because a partition across a full-width array misses
    the cache on every value."""
    n, k = blk.shape
    out = ([0.0] * k, [0.0] * k, [0.0] * k, [0.0] * k)
    step = max(1, _OBSM_STATS_BYTES // max(1, 4 * n))
    for c0 in range(0, k if n else 0, step):
        sub = blk[:, c0:c0 + step]
        whole = np.isfinite(sub).all(axis=0)
        where = c0 + np.flatnonzero(whole)
        if where.size:
            cols = sub if whole.all() else sub[:, whole]
            # A scalar q keeps float32, as a single column's percentile does.
            found = (cols.min(axis=0), cols.max(axis=0),
                     np.percentile(cols, 1, axis=0), np.percentile(cols, 99, axis=0))
            for lst, vals in zip(out, found):
                for c, v in zip(where.tolist(), vals.tolist()):
                    lst[c] = v
        for c in (c0 + np.flatnonzero(~whole)).tolist():
            col = blk[:, c]
            valid = col[np.isfinite(col)]
            if valid.size:
                found = (valid.min(), valid.max(), np.percentile(valid, 1), np.percentile(valid, 99))
                for lst, v in zip(out, found):
                    lst[c] = float(v)
    return out


def _write_obsm_matrix(mat: np.ndarray, channel_names: list[str], out_dir: str,
                       name: str, z_score: bool = False, label: str = None) -> dict:
    """
    Write a (n_cells × n_channels) float32 matrix as per-channel byte ranges.
    Layout: for each channel c, write n_cells × f32 values. (Dense, not sparse.)

    `mat` may also be a pandas DataFrame, a scipy.sparse matrix or a plain array
    wider than _OBSM_WHOLE_MAX_CHANNELS. Those are densified one block of
    channels at a time (_OBSM_BLOCK_BYTES), never whole: np.asarray on a csr
    raises, a 10k-spot × 2048-channel block is already 80 MB, and a 32,768-channel
    float64 array would otherwise be copied whole to float32 and read across its
    full width for every channel. A narrower plain ndarray is written in a
    single block.

    `label` is the display name for meta.obsm_matrices only: it goes into the
    returned summary, right after the name, and never into the files.
    """
    import scipy.sparse as sp

    is_frame = hasattr(mat, "iloc")
    n_cells, n_ch = mat.shape
    plain_whole = False
    if sp.issparse(mat):
        mat = mat.tocsc()                       # cheap column slices
        block = lambda c0, c1: mat[:, c0:c1].toarray().astype(np.float32, copy=False)
    elif is_frame:
        block = lambda c0, c1: mat.iloc[:, c0:c1].to_numpy(dtype=np.float32, na_value=np.nan)
    elif n_ch > _OBSM_WHOLE_MAX_CHANNELS:
        block = lambda c0, c1: np.array(mat[:, c0:c1], dtype=np.float32)
    else:
        mat = np.asarray(mat, dtype=np.float32)
        block = lambda c0, c1: mat[:, c0:c1]
        plain_whole = True
    if len(channel_names) != n_ch:
        # generate names ch_0, ch_1, ...
        channel_names = [f"ch_{i}" for i in range(n_ch)]
    step = n_ch if plain_whole else max(1, _OBSM_BLOCK_BYTES // max(1, 4 * n_cells))

    safe = _safe_name(name)
    bin_path = os.path.join(out_dir, f"obsm_{safe}.bin")
    offsets, lengths, mins, maxs, p1s, p99s = [], [], [], [], [], []
    with open(bin_path, "wb") as f:
        offset = 0
        for c0 in range(0, n_ch, step):
            blk = block(c0, min(n_ch, c0 + step))
            if z_score:                         # per channel, so per block is exact
                mu = np.nanmean(blk, axis=0, keepdims=True)
                sd = np.nanstd(blk, axis=0, keepdims=True)
                sd[sd == 0] = 1.0
                blk = (blk - mu) / sd
            blk = blk.astype(np.float32, copy=False)
            for c in range(blk.shape[1]):
                col = blk[:, c]
                f.write(col.tobytes())
                length = col.nbytes
                offsets.append(offset); lengths.append(length)
                offset += length
            for lst, vals in zip((mins, maxs, p1s, p99s), _channel_ranges(blk)):
                lst.extend(vals)

    index = {
        "name": name,
        "n_cells": int(n_cells),
        "n_channels": int(n_ch),
        "value_dtype": "f32",
        "channels": channel_names,
        "offsets": offsets,
        "lengths": lengths,
        "min": mins,
        "max": maxs,
        "p1": p1s,
        "p99": p99s,
        "z_scored": bool(z_score),
        "file_size": int(os.path.getsize(bin_path)),
    }
    with open(os.path.join(out_dir, f"obsm_{safe}_index.json"), "w") as f:
        json.dump(index, f, separators=(",", ":"))
    return {"name": name, **({"label": label} if label else {}),
            "n_channels": n_ch, "file_size": index["file_size"]}


def _obsm_channel_names(a, key: str) -> tuple[list[str], str | None]:
    """(default channel names for obsm[key], where they came from): DataFrame
    columns, then the uns['modalities'] / uns['<key>_names'] / stain-panel /
    var_names rule of backend.multiomics.obsm_feature_names, then ch_i
    (source None)."""
    from backend.multiomics import declared_modalities, obsm_feature_names
    decl = next((d for d in declared_modalities(a.uns) if d["source"] == f"obsm/{key}"), None)
    try:
        names, src = obsm_feature_names(a, key, decl)
    except Exception:
        names, src = None, None
    if not names:
        return [f"ch_{i}" for i in range(a.obsm[key].shape[1])], None
    return names, src


def _obsm_matrix_label(mat_cfg: dict) -> str | None:
    """meta.obsm_matrices[i].label for one schema row: its own "label", or
    None (absent, null or "") and the viewer shows the key."""
    label = str(mat_cfg.get("label") or "").strip()
    return label if label and label != mat_cfg["name"] else None


def _unique_obsm_labels(summaries: list, progress=None) -> None:
    """Every list in the viewer names a matrix by its label, or its key without
    one, so two that read the same could not be told apart: in place, the later
    ones get " (key)" appended. The key stays each matrix's id."""
    seen = set()
    for i, s in enumerate(summaries):
        name = s["name"]
        shown = want = s.get("label") or name
        while shown in seen:
            shown = f"{shown} ({name})"
        seen.add(shown)
        if shown != want:
            summaries[i] = {"name": name, "label": shown,
                            **{k: v for k, v in s.items() if k not in ("name", "label")}}
            if progress:
                progress(78, f"  obsm '{name}': label {want!r} is already in use; shown as {shown!r}")


def _align_section_channels(adatas: list, section_ids: list, progress) -> set:
    """Before a multi-file concat: put each section's obsm columns in the first
    section's order when their uns name arrays (the stain panel) list the same
    channels in another order. The order is per file: two files can list the
    same stain panel in different orders, so stacking the rows as they are
    would put two stains in one column under one name.

    A section whose names are not a reordering of the first section's is a
    WARN; the obsm keys returned have their uns names dropped by the caller,
    so those channels stay ch_i rather than carry another file's stains.
    DataFrame obsm needs nothing: concat lines frames up by column name.
    """
    import pandas as pd
    from backend.multiomics import obsm_feature_names
    unnamed = set()
    a0 = adatas[0]
    for key in list(a0.obsm.keys()):
        if any(key not in a.obsm for a in adatas[1:]) or isinstance(a0.obsm[key], pd.DataFrame):
            continue
        try:
            names0, src0 = obsm_feature_names(a0, key)
        except Exception:
            continue
        if not names0 or not str(src0 or "").startswith("uns."):
            continue
        for sid, a_i in zip(section_ids[1:], adatas[1:]):
            try:
                names_i, _ = obsm_feature_names(a_i, key)
            except Exception:
                names_i = None
            if names_i == names0:
                continue
            if (names_i and len(names_i) == len(names0) and len(set(names0)) == len(names0)
                    and set(names_i) == set(names0)):
                pos = {nm: j for j, nm in enumerate(names_i)}
                a_i.obsm[key] = a_i.obsm[key][:, [pos[nm] for nm in names0]]
                progress(12, f"  section {sid!r}: obsm['{key}'] columns put in the "
                             f"first section's {src0} order")
            else:
                progress(12, f"  WARN: section {sid!r} names obsm['{key}']'s channels "
                             f"differently from the first section ({src0}); its "
                             "channels are written unnamed (ch_i)")
                unnamed.add(key)
    return unnamed


def _widen_section_genes(a_i, union: list, raw_union):
    """One section's AnnData over the dataset's UNION of genes.

    The genes this section did not measure become EMPTY columns of X and of
    every layer (and of .raw over `raw_union`, when every section has one), in
    union order, so the sections stack under one gene list. Empty is also what
    a measured zero looks like; convert() records which genes each section
    lacked, so they read as "not measured" (backend/atlas.py's docstring).
    Only what convert() reads is carried over: obs, obsm and uns as they are,
    no var annotations, varm or obsp.
    """
    import anndata as ad
    import pandas as pd
    import scipy.sparse as sp
    from backend.atlas import _widen_columns

    def widen(M, names, full):
        if M is None:
            return None
        pos = {g: j for j, g in enumerate(names)}
        present = [k for k, g in enumerate(full) if g in pos]
        cols = np.asarray([pos[full[k]] for k in present], dtype=np.int64)
        if sp.issparse(M):
            sub = sp.csc_matrix(M)[:, cols]
            return _widen_columns(sub.tocsc(), present, len(full)).tocsr()
        M = np.asarray(M)
        out = np.zeros((M.shape[0], len(full)), dtype=M.dtype)
        out[:, present] = M[:, cols]
        return out

    names = list(map(str, a_i.var_names))
    b = ad.AnnData(
        X=widen(a_i.X, names, union),
        obs=a_i.obs,
        var=pd.DataFrame(index=pd.Index(union, dtype=object)),
        obsm={k: v for k, v in a_i.obsm.items()},
        layers={k: widen(v, names, union) for k, v in a_i.layers.items()},
        uns=a_i.uns)
    if raw_union is not None and a_i.raw is not None:
        b.raw = ad.AnnData(
            X=widen(a_i.raw.X, list(map(str, a_i.raw.var_names)), raw_union),
            obs=pd.DataFrame(index=a_i.obs_names),
            var=pd.DataFrame(index=pd.Index(raw_union, dtype=object)))
    return b


# ---------------------------------------------------------------------------
# Named modalities
# ---------------------------------------------------------------------------

def _as_csc_blocked(mat):
    """CSC of a sparse, DataFrame or dense matrix, converting one block of
    columns at a time so a wide dense matrix is never copied whole."""
    import scipy.sparse as sp
    if sp.issparse(mat):
        return mat.tocsc()
    n, n_feat = mat.shape
    step = max(1, _OBSM_BLOCK_BYTES // max(1, 4 * n))
    if hasattr(mat, "iloc"):
        get = lambda c0, c1: mat.iloc[:, c0:c1].to_numpy(dtype=np.float32, na_value=0.0)
    else:
        get = lambda c0, c1: np.asarray(mat[:, c0:c1], dtype=np.float32)
    parts = [sp.csc_matrix(np.nan_to_num(get(c0, min(n_feat, c0 + step))))
             for c0 in range(0, n_feat, step)]
    return sp.hstack(parts, format="csc") if parts else sp.csc_matrix((n, 0), dtype=np.float32)


def _modality_source_matrix(a, src: str):
    """(matrix, feature names) for an X / raw / layers/<k> modality source."""
    if src == "X":
        return a.X, list(map(str, a.var_names))
    if src == "raw":
        if a.raw is None:
            raise ValueError("adata.raw is None")
        return a.raw.X, list(map(str, a.raw.var_names))
    if src.startswith("layers/"):
        return a.layers[src.split("/", 1)[1]], list(map(str, a.var_names))
    raise ValueError(f"unknown modality source {src!r}")


def _write_modalities(a, schema, out_dir, *, gene_summary, obsm_summaries, progress):
    """Stage 7b: write each declared modality's product; return
    meta["modalities"], or None when the schema declares none.

    Products, cheapest first:
      * source == genes.source           -> {"kind": "genes"}: gene_counts.bin
      * dense obsm with <= 2048 features -> {"kind": "dense"}: the obsm format,
        appended to `obsm_summaries` so the Obsm tab and Compare list it
      * anything else (sparse, wider, X/raw/layers) -> {"kind": "sparse"}:
        mod_<key>_counts.bin + mod_<key>_index.json in gene_index.json's shape
    A modality that fails is a WARN and is left out: it never fails an ingest.
    """
    import scipy.sparse as sp
    from backend.multiomics import (DENSE_MAX_FEATURES, declared_modalities,
                                    modality_key, normalise_kind, numeric_frame,
                                    obsm_feature_names)

    spec = schema.get("modalities")
    declared = declared_modalities(a.uns)
    if spec == "auto":
        wanted = [dict(d) for d in declared]
    elif isinstance(spec, list):
        wanted = [dict(m) for m in spec if isinstance(m, dict) and m.get("source")]
    else:
        wanted = []
    if not wanted:
        return None
    by_source = {d["source"]: d for d in declared}
    genes_src = (gene_summary or {}).get("source")
    used: set = set()
    out = []
    for i, m in enumerate(wanted):
        src = str(m["source"])
        decl = by_source.get(src) or {}
        name = str(m.get("name") or decl.get("name") or src).strip()
        # An explicit "mark": null is the wizard's "—" (no mark); only a row
        # without the key inherits the uns declaration.
        kind, mark = normalise_kind(m.get("kind") or decl.get("kind"),
                                    m["mark"] if "mark" in m else decl.get("mark"))
        pct = 72 + (6 * i) // len(wanted)
        key = modality_key(name, used)
        # Display text only, and no key without one. `kind` alone decides the
        # transform.
        kind_label = str(m.get("kind_label") or "").strip()
        entry = {"name": name, "key": key, "kind": kind, "mark": mark,
                 **({"kind_label": kind_label} if kind_label else {}), "source": src}
        try:
            if src == genes_src:
                entry.update(n_features=int(gene_summary["n_genes"]),
                             product={"kind": "genes"},
                             counts=gene_summary.get("value_dtype") == "u16")
            else:
                obsm_key = src[len("obsm/"):] if src.startswith("obsm/") else None
                if obsm_key is not None:
                    mat, dropped = numeric_frame(a.obsm[obsm_key])
                    if dropped:
                        progress(pct, f"  WARN: modality {name!r}: non-numeric column(s) "
                                      f"{', '.join(dropped)} left out")
                    if not mat.shape[1]:
                        raise ValueError(f"obsm['{obsm_key}'] has no numeric column")
                    names, _ = obsm_feature_names(a, obsm_key, decl)
                    names = names or [f"ch_{j}" for j in range(mat.shape[1])]
                else:
                    mat, names = _modality_source_matrix(a, src)
                n_feat = int(mat.shape[1])
                if obsm_key is not None and not sp.issparse(mat) and n_feat <= DENSE_MAX_FEATURES:
                    safe = _safe_name(obsm_key)
                    if not any(s["name"] == obsm_key for s in obsm_summaries):
                        progress(pct, f"Writing modality {name} (obsm_{safe}.bin)")
                        obsm_summaries.append(_write_obsm_matrix(mat, names, out_dir, name=obsm_key))
                    else:
                        with open(os.path.join(out_dir, f"obsm_{safe}_index.json")) as f:
                            if json.load(f).get("z_scored"):
                                # The Obsm tab asked for per-channel z-scores;
                                # the modality needs the stored values (CLR,
                                # depth), so it gets its own file, not listed
                                # as an obsm matrix.
                                safe = _safe_name(f"mod_{key}")
                                progress(pct, f"Writing modality {name} (obsm_{safe}.bin)")
                                _write_obsm_matrix(mat, names, out_dir, name=f"mod_{key}")
                    entry.update(n_features=n_feat,
                                 product={"kind": "dense", "bin": f"obsm_{safe}.bin",
                                          "index": f"obsm_{safe}_index.json",
                                          "matrix": obsm_key},
                                 counts=_auto_value_dtype(mat, finite_only=True) == "u16")
                else:
                    progress(pct, f"Writing modality {name} (mod_{key}_counts.bin, sparse CSC)")
                    X = _as_csc_blocked(mat)
                    # A stored NaN / inf must never be cast to u16.
                    vd = _auto_value_dtype(X) if np.isfinite(X.data).all() else "f32"
                    s = _write_gene_counts(X, names, out_dir, value_dtype=vd, stem=f"mod_{key}",
                                           warn=lambda msg: progress(pct, msg))
                    vd = s["value_dtype"]       # f32 where u16 would have changed a value
                    entry.update(n_features=n_feat,
                                 product={"kind": "sparse", "bin": f"mod_{key}_counts.bin",
                                          "index": f"mod_{key}_index.json",
                                          "value_dtype": vd, "file_size": s["file_size"]},
                                 counts=vd == "u16")
            aliases = m.get("aliases") or decl.get("aliases")
            if aliases:
                entry["aliases"] = {str(k): str(v) for k, v in dict(aliases).items()}
        except Exception as e:
            progress(pct, f"  WARN: modality {name!r} ({src}) skipped: {type(e).__name__}: {e}")
            continue
        out.append(entry)
    return out


# ---------------------------------------------------------------------------
# Embedding writer (2-col obsm, e.g. UMAP)
# ---------------------------------------------------------------------------

def _write_embedding(mat: np.ndarray, out_dir: str, name: str) -> dict:
    """Write a 2-column float32 embedding as a CSV (small, easy for the frontend)."""
    mat = np.asarray(mat, dtype=np.float32)
    if mat.shape[1] != 2:
        raise ValueError("embedding must have 2 columns")
    safe = _safe_name(name)
    csv_path = os.path.join(out_dir, f"embedding_{safe}.csv")
    with open(csv_path, "w") as f:
        f.write("x,y\n")
        for i in range(mat.shape[0]):
            f.write(f"{mat[i, 0]:.4f},{mat[i, 1]:.4f}\n")
    return {"name": name, "file_size": int(os.path.getsize(csv_path)), "n_cells": int(mat.shape[0])}


# ---------------------------------------------------------------------------
# Polygon boundaries writer
# ---------------------------------------------------------------------------

def _coerce_polys_container(polys):
    """Normalize ``uns.spatial[<sid>][<key>]`` into a flat iterable of polygons.

    AnnData round-trips ``list[ndarray]`` as a Python list (preferred) or a
    numpy object/3-D ndarray (when all polygons share a vertex count). Dicts
    (``sid -> arr``) are also accepted. Returns ``None`` if the value doesn't
    look like a polygon container.
    """
    if polys is None:
        return None
    if isinstance(polys, dict):
        polys = list(polys.values())
    if isinstance(polys, (list, tuple)):
        return polys if len(polys) > 0 else None
    if isinstance(polys, np.ndarray):
        if polys.ndim == 3 and polys.shape[-1] == 2 and polys.shape[0] > 0:
            return [polys[i] for i in range(polys.shape[0])]
        if polys.ndim == 1 and polys.dtype == object and polys.size > 0:
            return [polys[i] for i in range(polys.size)]
    return None


def _collect_boundaries_from_uns(a, sec_levels):
    """Walk ``adata.uns['spatial'][sid]`` looking for in-h5ad polygon stores.

    Returns ``{section_id: [poly_ndarray_or_None, ...]}`` where each poly is a
    validated (n_vertices ≥ 3, 2-column float32) ndarray, or ``None`` for
    entries that failed validation (used to preserve per-row alignment with
    the section's obs subset). All exceptions are swallowed — when in doubt,
    return ``{}`` rather than partial/garbage data.
    """
    out = {}
    try:
        spatial = a.uns.get("spatial", {})
        if not isinstance(spatial, dict):
            return out
        for sid, sd in spatial.items():
            if not isinstance(sd, dict):
                continue
            sid_str = str(sid)
            polys_raw = None
            for key in ("boundaries", "polygons", "segmentations"):
                polys_raw = _coerce_polys_container(sd.get(key))
                if polys_raw is not None:
                    break
            if polys_raw is None:
                continue
            cleaned = []
            for p in polys_raw:
                try:
                    arr = np.asarray(p, dtype=np.float32)
                    if arr.ndim != 2 or arr.shape[1] != 2 or arr.shape[0] < 3:
                        cleaned.append(None)
                        continue
                    cleaned.append(arr)
                except Exception:
                    cleaned.append(None)
            if any(c is not None for c in cleaned):
                out[sid_str] = cleaned
    except Exception:
        return {}
    return out


def _write_boundaries_bin(a, out_dir, sections_info, sec_idx, n_cells,
                          apply_layout_shift=True, world_scale=None, section_keep=None):
    """Detect in-h5ad polygon boundaries and write ``boundaries.bin``.

    Layout (little-endian):
        [uint32 n_polys]
        [uint32 vertex_offsets[n_polys + 1]]   # cumulative vertex counts
        [float32 vertices[total_vertices * 2]] # interleaved x, y
        [uint32 cell_idx[n_polys]]             # 1:1 row → polygon (or 0xFFFFFFFF)

    Per-section layout shifts (``offset_x``/``offset_y`` from ``sections_info``
    relative to the section's ``x_min``/``y_min``) are applied so polygons line
    up with the cell scatter in the multi-section grid layout — but only when
    ``apply_layout_shift`` says convert() shifted the scatter too. Shifting
    unconditionally would be wrong: a single-section 2D dataset keeps raw source
    coordinates for its cells, so shifting its polygons by (-x_min, -y_min)
    would move them clean off the cells they outline.

    `world_scale` is the pixel size (_pixel_size_um): this file holds world
    coordinates, so it is multiplied in here, after the shift, as it is for the
    cells. `sections_info` stays in the file's coordinates.

    `section_keep` ({section id: keep mask over the section's rows in the
    file}) is given when cells were left out of the import: a section's list,
    one entry per row of the file, keeps the entries of the rows kept.

    Returns ``{"n_polys", "total_vertices", "file_size", "source"}`` or
    ``None`` if no usable boundaries were found.
    """
    sec_levels = [s["section_id"] for s in sections_info]
    polys_by_sec = _collect_boundaries_from_uns(a, sec_levels)
    if not polys_by_sec:
        return None

    flat_polys = []   # list[np.ndarray] vertex arrays (already shifted)
    cell_idx_l = []   # list[int] cell row in obs index

    SENTINEL = np.uint32(0xFFFFFFFF)

    for s in sections_info:
        sid_str = str(s["section_id"])
        polys = polys_by_sec.get(sid_str)
        if not polys:
            continue
        kept = (section_keep or {}).get(sid_str)
        if kept is not None and len(polys) == kept.size:
            polys = [p for p, k in zip(polys, kept) if k]
        sec_mask = sec_idx == s["index"]
        sec_rows = np.flatnonzero(sec_mask)
        # Layout shift: subtract this section's (x_min, y_min) and add the
        # grid's per-section (offset_x, offset_y). Mirrors what convert()
        # does for the scatter coordinates in x_layout / y_layout — including
        # the condition under which it does it at all (_layout_shift).
        if apply_layout_shift:
            x_min = float(s.get("x_min", 0.0))
            y_min = float(s.get("y_min", 0.0))
            off_x = float(s.get("offset_x", 0.0))
            off_y = float(s.get("offset_y", 0.0))
        else:
            x_min = y_min = off_x = off_y = 0.0
        n_cells_in_sec = sec_rows.size

        for i, p in enumerate(polys):
            if p is None:
                continue
            arr = np.asarray(p, dtype=np.float32).copy()
            arr[:, 0] = arr[:, 0] - x_min + off_x
            arr[:, 1] = arr[:, 1] - y_min + off_y
            if world_scale:
                arr = _scale_coord(arr, world_scale)
            # Best-effort row mapping: assume polys are ordered same as the
            # section's obs subset. If the per-section poly list has the
            # exact same length as the section's cell count, the mapping
            # is unambiguous; otherwise emit the sentinel.
            if len(polys) == n_cells_in_sec and i < n_cells_in_sec:
                cell_row = int(sec_rows[i])
            else:
                cell_row = int(SENTINEL)
            flat_polys.append(arr)
            cell_idx_l.append(cell_row)

    if not flat_polys:
        return None

    # Pack into the on-disk layout.
    n_polys = len(flat_polys)
    vertex_counts = np.fromiter((p.shape[0] for p in flat_polys),
                                 dtype=np.uint32, count=n_polys)
    vertex_offsets = np.zeros(n_polys + 1, dtype=np.uint32)
    vertex_offsets[1:] = np.cumsum(vertex_counts, dtype=np.uint64).astype(np.uint32)
    total_vertices = int(vertex_offsets[-1])

    vertices = np.empty((total_vertices, 2), dtype=np.float32)
    pos = 0
    for p in flat_polys:
        k = p.shape[0]
        vertices[pos:pos + k] = p
        pos += k
    cell_idx = np.asarray(cell_idx_l, dtype=np.uint32)

    path = os.path.join(out_dir, "boundaries.bin")
    with open(path, "wb") as f:
        f.write(struct.pack("<I", n_polys))
        f.write(vertex_offsets.astype("<u4", copy=False).tobytes(order="C"))
        f.write(vertices.astype("<f4", copy=False).tobytes(order="C"))
        f.write(cell_idx.astype("<u4", copy=False).tobytes(order="C"))

    file_size = os.path.getsize(path)
    # Sanity-check: 4 + 4*(n_polys+1) + 4*total_vertices*2 + 4*n_polys
    expected = 4 + 4 * (n_polys + 1) + 4 * total_vertices * 2 + 4 * n_polys
    if file_size != expected:
        # If this ever trips, we have a write bug. Remove the partial file
        # rather than report a corrupt manifest.
        try:
            os.remove(path)
        except Exception:
            pass
        return None

    return {
        "n_polys": int(n_polys),
        "total_vertices": int(total_vertices),
        "file_size": int(file_size),
        "source": "uns.spatial",
    }


# ---------------------------------------------------------------------------
# Image pyramid + segmentation polygon tiles (ingest stage 5b)
#
# Both products are optional, additive, and independent of everything cells.bin
# does: they write their own subtrees under out_dir and hand back their meta.json
# blocks. Neither may ever break an ingest, so the builder modules are imported
# lazily (a dataset with no images must convert on a machine where
# backend/imagepyramid.py is missing or broken) and every failure becomes a
# progress() WARN.
# ---------------------------------------------------------------------------

def _layout_shift(sections_info, spatial_mode, n_section_levels, section_id=None):
    """The (dx, dy) convert() adds to the cell scatter, for one section.

    convert() shifts coordinates ONLY for the multi-section 2D grid layout
    (see x_layout / y_layout below): a single-section 2D dataset keeps raw
    source pixels. Images and polygons live in exactly that raw space, so this
    conditional has to be reproduced, not guessed — on a single-section slide
    an unconditional shift puts them (-x_min, -y_min) off their cells.

    The shift is never folded into the coordinates themselves; it is reported
    as meta.images.world_offset / meta.polygons.world_offset and added by the
    client. Quantised polygon coords must stay integers (the int8 delta
    encoding depends on it) and x_min is a float.

    `offset_x` / `offset_y` exist only for spatial_mode '2d' (they come from
    _compute_grid_layout), hence the .get() defaults.
    """
    if not (spatial_mode == "2d" and n_section_levels > 1):
        return 0.0, 0.0
    s = None
    if section_id is not None:
        s = next((x for x in sections_info
                  if str(x.get("section_id")) == str(section_id)), None)
    if s is None:
        s = sections_info[0] if sections_info else None
    if s is None:
        return 0.0, 0.0
    return (-float(s.get("x_min", 0.0)) + float(s.get("offset_x", 0.0)),
            -float(s.get("y_min", 0.0)) + float(s.get("offset_y", 0.0)))


# ---------------------------------------------------------------------------
# The pixel size (schema spatial.pixel_size_um)
#
# Every layer is placed in the file's coordinates exactly as it is without one,
# and then the whole world is multiplied by it. So nothing above this line, and no
# builder, knows about it: coords, sections_info and every registration hint stay
# in the file's coordinates, and each layer's own scale stays relative to them. What
# changes is what is written about the world, each layer by its own contract:
#   cells.bin, boundaries.bin   hold world coordinates: the values are multiplied.
#   meta.images                 a group's affine (image px -> world).
#   meta.polygons               world_scale, and world_offset, tile_size, margin_px,
#                               min_scale, which are in world units already.
#   meta.transcripts            quant, t0, side, world_offset. The records are
#                               fractions of those, so they stay as they are.
# No tile is rewritten, so a layer scales by exactly the pixel size and costs nothing.
# ---------------------------------------------------------------------------

def _pixel_size_um(schema: dict, progress) -> float | None:
    """schema spatial.pixel_size_um as a float, None when it is not set; a value that
    is not a positive number stops the import before anything is read."""
    cfg = (schema or {}).get("spatial") or {}
    v = cfg.get("pixel_size_um")
    if v is None or v == "":
        return None
    try:
        if isinstance(v, bool):
            raise ValueError
        ps = float(v)
        if not (math.isfinite(ps) and ps > 0):
            raise ValueError
    except (TypeError, ValueError):
        raise ValueError(f"spatial.pixel_size_um must be a positive number, got {v!r}")
    if cfg.get("mode", "none") not in ("2d", "3d"):
        progress(1, "  WARN: pixel size ignored: this import has no spatial coordinates")
        return None
    return ps


def _scale_coord(values, ps: float) -> np.ndarray:
    """Coordinates in f32 multiplied by the pixel size: the product in f64, so the
    only rounding is the writer's own."""
    return (np.asarray(values, dtype=np.float64) * ps).astype(np.float32)


def _scale_sections(sections_info: list, ps: float) -> list:
    keys = ("x_min", "x_max", "y_min", "y_max", "width", "height",
            "offset_x", "offset_y", "z_min", "z_max")
    return [{k: (v * ps if k in keys else v) for k, v in s.items()} for s in sections_info]


def _scale_images(images: dict, ps: float) -> dict:
    """meta.images in the scaled world. A layer's pixels are placed by its group's
    affine, the contract image files already use, so an image from `uns` gets one
    too, from its world_offset. Those carry no groups, so the ones the viewer would
    infer (imagetiles.js _initGroups) are written out here with the same ids, labels
    and kinds: an RGB layer is an image, one-channel layers of one size are the
    channels of one image."""
    o = (list(images.get("world_offset") or []) + [0.0, 0.0])[:2]
    ox, oy = float(o[0]), float(o[1])

    def T(t=None):
        rows = t or [[1.0, 0.0, ox], [0.0, 1.0, oy]]
        return [[float(v) * ps for v in row] for row in rows]

    out = dict(images)
    out["world_offset"] = [ox * ps, oy * ps]
    layers = []
    for l in images.get("layers") or []:
        l = dict(l)
        if l.get("bounds"):
            l["bounds"] = [float(v) * ps for v in l["bounds"]]
        l["levels"] = [{**L, **{k: float(L[k]) * ps for k in ("world_width", "world_height") if k in L}}
                       for L in (l.get("levels") or [])]
        layers.append(l)
    out["layers"] = layers

    groups = [{**g, "transform": T(g.get("transform"))} for g in images.get("groups") or []]
    grouped = {n for g in groups for n in (g.get("layers") or [])}
    by_size: dict = {}
    for l in layers:
        if l.get("name") in grouped:
            continue
        kind = l.get("kind")
        if kind not in ("brightfield", "fluorescence"):
            kind = "brightfield" if (l.get("channels") or 3) >= 3 else "fluorescence"
        if kind == "brightfield":
            groups.append({"id": l["name"], "label": l.get("label") or l["name"], "kind": kind,
                           "layers": [l["name"]], "transform": T()})
        else:
            key = ("group", str(l["group"])) if l.get("group") is not None else (
                "size", f"{l.get('width')}x{l.get('height')}")
            by_size.setdefault(key, []).append(l)
    used = {g["id"] for g in groups}
    for (how, val), members in by_size.items():
        if len(members) == 1:
            gid, label = members[0]["name"], members[0].get("label") or members[0]["name"]
        elif how == "group":
            gid, label = val, val
        else:
            gid, label = "channels", "Channels"
        base, k = re.sub(r"_\d+$", "", gid), 2
        while gid in used:
            gid, k = f"{base}_{k}", k + 1
        used.add(gid)
        groups.append({"id": gid, "label": label, "kind": "fluorescence",
                       "layers": [m["name"] for m in members], "transform": T()})
    out["groups"] = groups
    return out


def _scale_polygons(polygons: dict, ps: float) -> dict:
    """meta.polygons in the scaled world: world = stored * world_scale + world_offset,
    and tile_size, margin_px and min_scale are world units (polygonpack's docstring)."""
    out = dict(polygons)
    q = float(polygons.get("world_scale") or 1.0) * ps
    out.pop("world_scale", None)
    if q != 1.0:
        out["world_scale"] = q
    out["world_offset"] = [float(v) * ps for v in polygons.get("world_offset") or (0.0, 0.0)]
    out["tile_size"] = polygons["tile_size"] * ps
    out["margin_px"] = polygons["margin_px"] * ps
    out["lods"] = [{**L, "min_scale": L["min_scale"] / ps} for L in polygons.get("lods") or []]
    return out


def _scale_transcripts(tx: dict, ps: float) -> dict:
    """meta.transcripts in the scaled world: x = quant.x0 + qx/65535 * (x1 - x0), and
    a tile's x = quant.x0 + tx*side + qx/65535 * side, so these numbers are the frame."""
    out = dict(tx)
    out["quant"] = {k: float(v) * ps for k, v in tx["quant"].items()}
    out["world_offset"] = [float(v) * ps for v in tx.get("world_offset") or (0.0, 0.0)]
    out["t0"] = tx["t0"] * ps
    out["levels"] = [{**L, "side": L["side"] * ps} for L in tx.get("levels") or []]
    return out


def _display_defaults(schema):
    """schema["display"] reduced to the keys the viewer reads, or None.

    Only a finite, positive ``cell_radius`` survives; anything else is dropped
    rather than written, so a typo cannot hide every cell.
    """
    disp = schema.get("display") if isinstance(schema, dict) else None
    if not isinstance(disp, dict):
        return None
    out = {}
    try:
        r = float(disp.get("cell_radius"))
        if math.isfinite(r) and r > 0:
            out["cell_radius"] = r
    except (TypeError, ValueError):
        pass
    return out or None


def _selection_tokens(sel):
    """Lower-cased tokens naming what the user ticked, or None for "all".

    Accepts the candidate descriptors introspect() emits (echoed back by the
    wizard, carrying `source` / `key` / `kind`) and bare strings, so a
    hand-written schema can just say ["hires"] or ["cell"]. Returns None for an
    absent key (build everything found) and an empty set for an empty list
    (build nothing) — the two are NOT the same.
    """
    if sel is None:
        return None
    toks = set()
    for item in (sel or []):
        if isinstance(item, str):
            if item.strip():
                toks.add(item.strip().lower())
        elif isinstance(item, dict):
            for k in ("source", "key", "kind", "name", "layer"):
                v = item.get(k)
                if isinstance(v, str) and v.strip():
                    toks.add(v.strip().lower())
    return toks


def _selected(tokens, *names):
    """True when `tokens` is None (everything) or names any of `names`."""
    if tokens is None:
        return True
    return any(n and str(n).strip().lower() in tokens for n in names)


def _sub_progress(progress, lo, hi, label):
    """Adapt a builder's progress callback onto convert()'s (pct, msg).

    The builders are separate modules and only `progress=None` is frozen in the
    shared signature, so accept progress(msg) and progress(pct, msg) alike: a
    TypeError raised in here would discard an otherwise finished build.
    """
    def _cb(*args, **kwargs):
        pct, msg = None, ""
        if len(args) == 1:
            msg = args[0]
        elif len(args) >= 2:
            pct, msg = args[0], args[1]
        frac = 0.0
        if isinstance(pct, (int, float)) and not isinstance(pct, bool):
            frac = float(pct) / 100.0 if float(pct) > 1.0 else float(pct)
        frac = max(0.0, min(1.0, frac))
        progress(int(lo + (hi - lo) * frac), f"{label}: {msg}")
    return _cb


def _write_images(h5ad_path, out_dir, schema, *, sections_info, spatial_mode,
                  n_section_levels, section_paths=None, progress):
    """Build the tile pyramid under ``out_dir/images/``; return meta["images"].

    None when the schema switched images off, when the h5ad carries none, or on
    any failure (reported as a WARN — an image build must never fail an ingest).
    """
    try:
        # Tissue images are drawn only in the 2D spatial viewer (imagepanel.js:
        # not in 3D, embedding or Expression Landscape), so no pyramid is built
        # for any other mode — a safeguard behind the wizard, which already
        # sends no images then.
        if spatial_mode != "2d":
            if schema.get("images"):
                progress(36, "  Tissue images skipped: they are displayed only with 2D spatial coordinates")
            return None
        tokens = _selection_tokens(schema.get("images"))
        if tokens is not None and not tokens:
            return None                     # schema["images"] == [] → off

        from backend.introspect import _summarize_image_candidates

        # Candidates come from h5py on the FILE, never from the in-memory
        # AnnData: `hires` alone can be gigabytes on a full slide. For
        # multi-file ingest every input has to be scanned separately, because
        # ad.concat() drops uns entirely (uns_merge defaults to None).
        sources = list((section_paths or {}).items()) or [(None, h5ad_path)]
        picks = []          # (path, convert_sid, uns_sid, [layer keys])
        for convert_sid, path in sources:
            by_uns = {}
            for row in _summarize_image_candidates(path):
                if not _selected(tokens, row.get("source"), row.get("key")):
                    continue
                by_uns.setdefault(row.get("section_id"), []).append(row["key"])
            for uns_sid, keys in by_uns.items():
                picks.append((path, convert_sid, uns_sid, keys))
        if not picks:
            return None

        # meta.images describes ONE pyramid rooted at datasets/<name>/images/,
        # with no section dimension. Build the richest section and say out
        # loud what was left behind.
        picks.sort(key=lambda p: -len(p[3]))
        path, convert_sid, uns_sid, layers = picks[0]
        if len(picks) > 1:
            progress(36, f"  WARN: {len(picks)} sections carry images; meta.images "
                         f"holds one pyramid — building {uns_sid!r} "
                         f"({', '.join(layers)}), skipping the rest")

        dx, dy = _layout_shift(sections_info, spatial_mode, n_section_levels,
                               section_id=convert_sid or uns_sid)
        from backend.imagepyramid import build_image_pyramid
        progress(36, f"Building image pyramid: {uns_sid} · {', '.join(layers)}")
        summary = build_image_pyramid(
            path, out_dir, section_key=uns_sid, layers=layers,
            world_offset=(dx, dy),
            progress=_sub_progress(progress, 36, 40, "images"))
        return summary or None
    except Exception as e:
        progress(36, f"  WARN: image pyramid failed: {type(e).__name__}: {e}")
        return None


def _write_image_files(out_dir, schema, images_summary, *, spatial_mode,
                       n_section_levels, units, progress):
    """Tile schema["image_files"] into ``out_dir/images/``; return meta["images"].

    Each entry is one image file (backend/imagefiles.py). They are added to the
    block `_write_images` returned, or start one. A file that cannot be read is
    a WARN and the others still build — an image must never fail an ingest.
    """
    entries = schema.get("image_files") or []
    if not entries:
        return images_summary
    if spatial_mode != "2d" or n_section_levels > 1:
        progress(40, "  WARN: image_files need one 2D section (an image has one "
                     "coordinate frame); skipped")
        return images_summary
    try:
        from backend import imagefiles
    except Exception as e:
        progress(40, f"  WARN: image_files skipped: {type(e).__name__}: {e}")
        return images_summary
    fake_meta = {"spatial": {"units": units}}
    for i, ent in enumerate(entries):
        if isinstance(ent, str):
            ent = {"path": ent}
        path = (ent or {}).get("path")
        if not path:
            continue
        try:
            tile = int((images_summary or {}).get("tile_size") or ent.get("tile_size")
                       or imagefiles.TILE_SIZE)
            codec = (images_summary or {}).get("codec") or "jpeg"
            info = imagefiles.probe(path, series=ent.get("series"), z=ent.get("z"))
            transform = imagefiles.resolve_transform(
                fake_meta, info, ent.get("scale"), ent.get("offset"), ent.get("affine"))
            taken = {l.get("name") for l in ((images_summary or {}).get("layers") or [])}
            progress(40, f"Tiling image file {os.path.basename(str(path).rstrip('/'))}")
            group, layers = imagefiles.build_layers(
                path, out_dir, group=ent.get("name"), label=ent.get("label"),
                channels=ent.get("channels"), exclude=ent.get("exclude"),
                kind=ent.get("kind"), series=ent.get("series"), z=ent.get("z"),
                tile_size=tile, codec=codec, transform=transform, taken=taken,
                progress=_sub_progress(progress, 40, 44, "images"))
            images_summary, _ = imagefiles.merge_images(
                images_summary, group, layers, tile_size=tile, codec=codec)
        except Exception as e:
            progress(40, f"  WARN: image file {path!r} skipped: {type(e).__name__}: {e}")
    return images_summary


def _trace_polygon_files(files, uns_kinds, *, obs, coords, units, progress):
    """Trace schema["polygon_files"] (backend/labelmasks.py).

    Returns (extra_kinds for build_polygon_tiles, world_scale, (x, y) of the frame's
    corner). A mask that cannot be used is a WARN and the others still build — like
    an image, a mask must never fail an ingest.
    """
    from backend import imagefiles, labelmasks, spatialstore
    fake_meta = {"spatial": {"units": units}}
    plans, seen = [], set()
    for ent in files:
        ent = {"path": ent} if isinstance(ent, str) else (ent or {})
        path = ent.get("path")
        if not path:
            continue
        where = f"{os.path.basename(str(path).rstrip('/'))}" + (
            f"/labels/{ent['label_image']}" if ent.get("label_image") else
            f"/shapes/{ent['shapes']}" if ent.get("shapes") else "")
        shapes = None
        try:
            kind = re.sub(r"[^a-z0-9_-]+", "_", str(ent.get("kind") or labelmasks._guess_kind(where))
                          .lower()).strip("_") or "cell"
            if kind in seen:
                raise labelmasks.LabelMaskError(f"another mask already gave the {kind!r} polygons")
            if ent.get("shapes"):
                shapes = spatialstore.ShapeSource(path, ent["shapes"], affine=ent.get("affine"))
                T, W, H = shapes.transform(), shapes.W, shapes.H
            else:
                _src, info = labelmasks.open_mask(path, label_image=ent.get("label_image"),
                                                  series=ent.get("series"), z=ent.get("z"))
                T = imagefiles.resolve_transform(fake_meta, info, ent.get("scale"), ent.get("offset"),
                                                 ent.get("affine"))
                W, H = info["width"], info["height"]
        except (labelmasks.LabelMaskError, imagefiles.ImageFileError, spatialstore.StoreError) as e:
            progress(40, f"  WARN: polygon mask {where} skipped: {e}")
            continue
        seen.add(kind)
        plans.append((ent, kind, T, W, H, where, shapes))
    if not plans:
        return {}, 1.0, (0.0, 0.0)

    q, corner, As = labelmasks.plan_frame([(T, W, H) for _e, _k, T, W, H, _w, _s in plans],
                                          with_uns=any(k not in seen for k in uns_kinds))
    data = labelmasks.link_data(obs, coords)
    extra = {}
    for (ent, kind, T, _W, _H, where, shapes), A in zip(plans, As):
        progress(40, f"{'Reading' if shapes else 'Tracing polygon mask'} {where} into {kind!r} outlines")
        try:
            if shapes is not None:
                co, off, report = shapes.trace(obs, link=ent.get("link"), A=A,
                                               instance_key=ent.get("instance_key"),
                                               region_key=ent.get("region_key"))
            else:
                co, off, report = labelmasks.trace_mask(
                    ent["path"], data=data, label_image=ent.get("label_image"), link=ent.get("link"),
                    transform=T, A=A, series=ent.get("series"), z=ent.get("z"),
                    progress=_sub_progress(progress, 40, 44, "polygons"))
        except (labelmasks.LabelMaskError, imagefiles.ImageFileError) as e:
            progress(40, f"  WARN: polygon mask {where} skipped: {e}")
            continue
        except Exception as e:
            progress(40, f"  WARN: polygon mask {where} skipped: {type(e).__name__}: {e}")
            continue
        extra[kind] = {"coords": co, "offsets": off, "source": report}
        n = int(off.size - 1)
        done = report["n_cells_with_outline"]
        progress(44, f"  {where}: {done:,} of {n:,} cells have an outline; "
                     f"{report['n_labels_no_cell']:,} of {report['n_labels']:,} labels have no cell")
        if done < 0.5 * n:
            progress(44, f"  WARN: {where}: only {done:,} of {n:,} cells got an outline; "
                         f"check how its labels are linked to the cells")
        if report["n_labels_too_large"]:
            progress(44, f"  WARN: {where}: {report['n_labels_too_large']:,} label(s) too large for one "
                         f"outline were left out (a whole-tissue region, or a background not stored as 0)")
        if report["n_rows_same_label"]:
            progress(44, f"  WARN: {where}: {report['n_rows_same_label']:,} cell(s) repeat another "
                         f"cell's label id; the first one keeps the outline")
    return extra, q, corner


def _write_polygons(h5ad_path, out_dir, schema, *, sections_info, spatial_mode,
                    n_section_levels, section_paths=None, progress, obs=None, coords=None,
                    units=None, keep_rows=None):
    """Build PGB1 tiles under ``out_dir/polygons/``; return meta["polygons"].

    None when the schema switched polygons off, when the h5ad carries none, or
    on any failure (reported as a WARN). schema["polygon_files"] adds outlines
    traced from label masks, for which `obs` and `coords` are the cells.
    `keep_rows` (the file's rows kept, when cells were left out) re-indexes
    uns.polygons, which is stored by the file's obs row.
    """
    try:
        files = [f for f in (schema.get("polygon_files") or []) if f]
        # Polygon tiles are drawn only in the 2D spatial viewer.
        if spatial_mode != "2d":
            if schema.get("polygons") or files:
                progress(40, "  Polygon tiles skipped: they are displayed only with 2D spatial coordinates")
            return None
        tokens = _selection_tokens(schema.get("polygons"))
        if tokens is not None and not tokens and not files:
            return None                     # schema["polygons"] == [] → off

        # uns/polygons is one global store indexed by obs row, so multi-file
        # ingest cannot use it: ad.concat() drops uns, and row ids read from
        # file 2 would point at file 1's cells.
        if section_paths and len(section_paths) > 1:
            progress(40, "  WARN: skipping uns.polygons — multi-file ingest "
                         "renumbers obs rows and ad.concat() drops uns")
            return None

        from backend.introspect import _summarize_polygon_candidates
        kinds, seen = [], set()
        for row in _summarize_polygon_candidates(h5ad_path):
            if not _selected(tokens, row.get("source"), row.get("kind")):
                continue
            k = row.get("kind")
            if k and k not in seen:
                seen.add(k)
                kinds.append(k)
        if not kinds and not files:
            return None

        # meta.polygons carries a SINGLE world_offset, so it can only describe
        # a dataset whose cells all got the same layout shift. Two sections on
        # a grid would need one offset each; a wrong offset is worse than no
        # boundaries, so refuse rather than mis-register.
        shifted = (spatial_mode == "2d" and n_section_levels > 1)
        if shifted and len(sections_info) > 1:
            progress(40, f"  WARN: skipping uns.polygons — {len(sections_info)} "
                         f"sections are laid out on a grid and meta.polygons "
                         f"carries a single world_offset")
            return None

        sid = sections_info[0].get("section_id") if sections_info else None
        dx, dy = _layout_shift(sections_info, spatial_mode, n_section_levels,
                               section_id=sid)
        from backend.polygonpack import build_polygon_tiles
        frame = {}
        if files:
            extra, q, corner = _trace_polygon_files(files, kinds, obs=obs, coords=coords,
                                                    units=units, progress=progress)
            for k in kinds:
                if k in extra:
                    progress(40, f"  The {k!r} polygons of the file given replace uns.polygons.{k}")
            kinds = [k for k in kinds if k not in extra]
            if not kinds and not extra:
                return None
            if extra:
                frame = {"extra_kinds": extra, "world_scale": q, "uns_origin": corner}
                dx, dy = dx + corner[0], dy + corner[1]
        progress(40, f"Building polygon tiles: {', '.join(kinds + list(frame.get('extra_kinds') or {}))}")
        summary = build_polygon_tiles(
            h5ad_path, out_dir, kinds=tuple(kinds), world_offset=(dx, dy),
            progress=_sub_progress(progress, 40, 44, "polygons"), keep_rows=keep_rows, **frame)
        return summary or None
    except Exception as e:
        progress(40, f"  WARN: polygon tile builder failed: {type(e).__name__}: {e}")
        return None


def _write_transcripts(out_dir, schema, *, sections_info, spatial_mode,
                       n_section_levels, section_paths=None, progress):
    """Build TXB1 under ``out_dir/transcripts/``; return meta["transcripts"].

    None when the schema has no usable transcripts block, on a layout the
    single world_offset cannot describe, or on any failure (a WARN — a
    transcripts table must never fail an ingest).
    """
    try:
        cfg = schema.get("transcripts")
        if not isinstance(cfg, dict):
            return None
        # Transcripts are drawn only in the 2D spatial viewer (transcripts.js:
        # not in 3D, embedding or Expression Landscape): no tiles for any other
        # mode.
        if spatial_mode != "2d":
            progress(81, "  Transcripts skipped: they are displayed only with 2D spatial coordinates")
            return None
        path = cfg.get("path")
        if not path:
            progress(81, "  WARN: schema.transcripts has no path; skipping transcripts")
            return None
        # Same refusals as _write_polygons: one table is one coordinate frame,
        # and one world_offset can register it to one section only.
        if section_paths and len(section_paths) > 1:
            progress(81, "  WARN: skipping transcripts — multi-file ingest lays "
                         "sections out separately and meta.transcripts has one frame")
            return None
        shifted = (spatial_mode == "2d" and n_section_levels > 1)
        if shifted and len(sections_info) > 1:
            progress(81, f"  WARN: skipping transcripts — {len(sections_info)} "
                         f"sections are laid out on a grid and meta.transcripts "
                         f"carries a single world_offset")
            return None

        s0 = sections_info[0] if sections_info else {}
        dx, dy = _layout_shift(sections_info, spatial_mode, n_section_levels,
                               section_id=s0.get("section_id"))
        cell_extent = ({"x": [s0["x_min"], s0["x_max"]], "y": [s0["y_min"], s0["y_max"]]}
                       if s0 and spatial_mode in ("2d", "3d") else None)
        from backend.transcripts import build_transcripts
        progress(81, f"Building transcripts: {os.path.basename(str(path))}")
        summary = build_transcripts(
            path, out_dir, cfg, world_offset=(dx, dy), cell_extent=cell_extent,
            progress=_sub_progress(progress, 81, 89, "transcripts"))
        return summary or None
    except Exception as e:
        progress(81, f"  WARN: transcripts builder failed: {type(e).__name__}: {e}")
        return None


# ---------------------------------------------------------------------------
# cells.bin layout & writer
# ---------------------------------------------------------------------------

# Numeric mapping for record layout
_DTYPE_TO_NP = {"f32": np.float32, "u8": np.uint8, "u16": np.uint16, "f32": np.float32, "u32": np.uint32}
_DTYPE_SIZE = {"f32": 4, "u8": 1, "u16": 2, "u32": 4}

# The missing-value sentinel for a categorical code column: the largest value
# the dtype can hold. THE single source of truth -- _encode_categorical, the
# cell-type block and meta.json all route through it so they cannot drift.
_MISSING_IDX = {"u8": 255, "u16": 65535}


def _missing_idx_for(dtype: str) -> int:
    return _MISSING_IDX[dtype]


def _build_record_layout(spatial_mode: str, n_section_levels: int,
                         categorical_fields: list[tuple[str, str]],
                         continuous_fields: list[str]) -> list[dict]:
    """
    Return a list of {name, dtype, role, offset} describing the cells.bin record.
    `categorical_fields` is [(name, dtype), ...] in declaration order.
    """
    layout = []
    offset = 0

    def _add(name, dtype, role):
        nonlocal offset
        layout.append({"name": name, "dtype": dtype, "role": role, "offset": offset})
        offset += _DTYPE_SIZE[dtype]

    _add("x", "f32", "x")
    _add("y", "f32", "y")
    if spatial_mode == "3d":
        _add("z", "f32", "z")
    # Section (always u8; only present if >1 section)
    if n_section_levels > 1:
        _add("section_idx", "u8", "section")
    # Categorical obs fields
    for name, dtype in categorical_fields:
        _add(name, dtype, "categorical")
    # Continuous obs fields
    for name in continuous_fields:
        _add(name, "f32", "continuous")

    # Align to a multiple of 4 bytes for nice memory access (optional but helpful)
    pad = (4 - (offset % 4)) % 4
    for i in range(pad):
        _add(f"_pad{i}", "u8", "padding")

    return layout


def _write_cells_bin(out_dir: str, n_cells: int, layout: list[dict], buffers: dict[str, np.ndarray]) -> int:
    """
    Write a packed binary file of n_cells × record_size bytes.
    `buffers[name]` is a 1D numpy array of length n_cells with the right dtype.
    """
    # Compose a structured numpy dtype matching the layout
    np_fields = []
    for col in layout:
        np_fields.append((col["name"], "<" + col["dtype"].replace("u", "u").replace("f", "f")))
    # numpy interprets "<u1", "<u2", "<u4", "<f4"
    np_fields_fixed = []
    for col in layout:
        d = col["dtype"]
        m = {"f32": "<f4", "u8": "<u1", "u16": "<u2", "u32": "<u4"}[d]
        np_fields_fixed.append((col["name"], m))
    rec_dtype = np.dtype(np_fields_fixed)

    buf = np.zeros(n_cells, dtype=rec_dtype)
    for col in layout:
        name = col["name"]
        if name in buffers:
            buf[name] = buffers[name]
        # padding columns stay zero
    path = os.path.join(out_dir, "cells.bin")
    buf.tofile(path)
    return os.path.getsize(path)


# ---------------------------------------------------------------------------
# Main convert
# ---------------------------------------------------------------------------

def _chain_text(res: dict) -> str:
    return " › ".join(f"{c} ({n})" for c, n in zip(res["chain"], res["n_categories"]))


def _celltype_hierarchy(a, schema, progress):
    """
    The cell-type hierarchy, resolved before any field is encoded: a category
    under more than one category of the level above is repaired on the cells
    themselves, by the schema's `celltype_hierarchy_shared` ("split" unless
    "drop"; backend/hierarchy.py). "split" relabels the cell-type column of
    `a` in place; "drop" returns the cells it keeps, for the caller to subset.

    Returns (resolve_hierarchy's result, or None without a hierarchy; a keep
    mask over `a`'s rows, or None).
    """
    import pandas as pd

    from backend.hierarchy import drop_mask, resolve_hierarchy, shared_text, split_leaf

    leaf = schema.get("celltype_obs")
    cols = [c for c in (schema.get("celltype_hierarchy_obs") or []) if c and c != leaf]
    if not cols or not leaf or leaf not in a.obs.columns:
        return None, None
    res = resolve_hierarchy(a.obs, cols, leaf=leaf,
                            shared=schema.get("celltype_hierarchy_shared") or "split")
    applied = res.get("applied") if res["ok"] else None
    if not applied:
        return res, None
    progress(3, f"Cell-type hierarchy: {shared_text(res)}")
    if applied["policy"] == "split":
        a.obs[leaf] = pd.Categorical(split_leaf(a.obs, res["chain"], applied["leaf_map"]))
        return res, None
    return res, drop_mask(a.obs, applied["drop_labels"])


def _section_keep(obs, section_obs, keep) -> dict:
    """{section id: keep mask over that section's rows, in their order} — what
    the outlines stored per section in uns['spatial'] need once cells are left
    out. Section ids are spelt as _encode_categorical spells them."""
    import pandas as pd

    if not section_obs or section_obs not in obs.columns:
        return {"all": keep}
    vals = obs[section_obs].astype(object).to_numpy()
    return {str(s): keep[vals == s] for s in pd.unique(vals) if not pd.isna(s)}


def _build_hierarchies(obs, schema, *, celltype_obs, cell_types, type_idx, ct_missing,
                       extra_cat_meta, buffers, color_series_for, color_reports,
                       progress, ct_res=None) -> dict:
    """
    meta.json's `hierarchies` (format in backend/hierarchy.py): each requested
    cell-type / niche hierarchy that passes the nesting check. One that fails
    is dropped with a WARN naming the categories that break it — the import
    itself always carries on, as a flat annotation. `ct_res` is the cell-type
    hierarchy as _celltype_hierarchy resolved it, over the cells before any
    repair; without it the check runs here.
    """
    from backend.hierarchy import build_hierarchy_meta, resolve_hierarchy, shared_summary

    out: dict = {}

    ct_cols = [c for c in (schema.get("celltype_hierarchy_obs") or []) if c and c != celltype_obs]
    if ct_cols and not cell_types:
        progress(35, "  WARN: cell-type hierarchy ignored — there is no cell-type column")
    elif ct_cols:
        res = ct_res if ct_res is not None else resolve_hierarchy(obs, ct_cols, leaf=celltype_obs)

        # A coarser level is coloured like any categorical: from its colour
        # column when the user chose one, else the automatic palette.
        def level_colors(k, labels):
            col = res["chain"][k]
            series, on_conflict = color_series_for(col)
            if series is None:
                return colors_for_levels(labels)
            return colors_for_levels(labels, obs[col], series, on_conflict=on_conflict,
                                     report_sink=color_reports, label=col)
        try:
            if not res["ok"]:
                raise ValueError("; ".join(res["errors"]))
            h = build_hierarchy_meta(
                chain=res["chain"], parent_maps=res["parent_maps"], leaf_levels=cell_types,
                leaf_codes=type_idx, leaf_missing=ct_missing, level_colors=level_colors)
        except ValueError as e:
            progress(35, f"  WARN: cell-type hierarchy ignored — {e}")
        else:
            shared = shared_summary(res)
            out["cell_types"] = {"leaf_field": "cell_type_idx", **h,
                                 "n_categories": res["n_categories"],
                                 **({"shared": shared} if shared else {})}
            progress(35, f"Cell-type hierarchy: {_chain_text(res)}")

    nh_cols = list(dict.fromkeys(c for c in (schema.get("niche_hierarchy_obs") or []) if c))
    if nh_cols:
        niche_by_obs = {m["source_obs"]: m for m in extra_cat_meta if m.get("is_niche")}
        absent = [c for c in nh_cols if c not in niche_by_obs]
        try:
            if len(nh_cols) < 2:
                raise ValueError("a hierarchy needs at least two niche columns")
            if absent:
                raise ValueError("not encoded as a niche: " + ", ".join(repr(c) for c in absent))
            res = resolve_hierarchy(obs, nh_cols)
            if not res["ok"]:
                raise ValueError("; ".join(res["errors"]))
            leaf_e = niche_by_obs[res["chain"][-1]]
            level_es = [niche_by_obs[c] for c in res["chain"][:-1]]
            h = build_hierarchy_meta(
                chain=res["chain"], parent_maps=res["parent_maps"], leaf_levels=leaf_e["levels"],
                leaf_codes=buffers[leaf_e["name"]], leaf_missing=leaf_e["missing_idx"],
                level_labels=[e["levels"] for e in level_es])
        except ValueError as e:
            progress(35, f"  WARN: niche hierarchy ignored — {e}")
        else:
            # A niche level's labels and colours stay on its own field, where
            # every other view of that niche reads them; the hierarchy points there.
            out["niches"] = {
                "leaf_field": leaf_e["name"], "chain": h["chain"],
                "levels": [{"source_obs": e["source_obs"], "field": e["name"]} for e in level_es],
                "parents": h["parents"], "n_categories": res["n_categories"]}
            progress(35, f"Niche hierarchy: {_chain_text(res)}")
    return out


_RESERVE_LOCK = threading.Lock()


def reserve_unique_dataset_name(out_root: str, base: str) -> str:
    """Create `out_root/datasets/<name>/` for a name nothing else uses, and
    return that name: `base`, else `base_2`, `base_3`, ...

    A name is taken when its folder exists (a finished dataset, or the husk of
    a failed run) or when datasets/manifest.json lists it. Names compare
    case-insensitively, since `Sample` and `sample` are one folder on macOS and
    Windows. The folder is claimed with a plain os.mkdir, which fails if it
    already exists, so two concurrent imports cannot both win the same name.
    """
    datasets_dir = os.path.join(out_root, "datasets")
    os.makedirs(datasets_dir, exist_ok=True)
    base = _dataset_name(base)
    with _RESERVE_LOCK:
        taken = set()
        try:
            with open(os.path.join(datasets_dir, "manifest.json")) as f:
                taken = {str(e.get("name", "")).lower() for e in json.load(f).get("datasets", [])}
        except Exception:
            pass
        n = 1
        while True:
            cand = base if n == 1 else f"{base}_{n}"
            n += 1
            if cand.lower() in taken:
                continue
            try:
                os.mkdir(os.path.join(datasets_dir, cand))
            except FileExistsError:
                continue
            return cand


def update_manifest(datasets_dir: str, name: str, entry: dict, lock=None) -> None:
    """Set datasets/manifest.json's entry for `name` (convert step 11, atlas step 7).

    The read and the write happen under `lock` when the server passes its
    manifest lock, so a rename, a delete or a listing cannot interleave with
    them, and the file is replaced through a temporary one, so no reader ever
    sees half a manifest. Without a lock (the CLI) it is the same write."""
    path = os.path.join(datasets_dir, "manifest.json")
    with (lock if lock is not None else contextlib.nullcontext()):
        by_name = {}
        if os.path.exists(path):
            try:
                for e in json.load(open(path)).get("datasets", []):
                    by_name[e["name"]] = e
            except Exception:
                pass
        by_name[name] = entry
        tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
        with open(tmp, "w") as f:
            json.dump({"datasets": sorted(by_name.values(), key=lambda e: e["name"])}, f, indent=1)
        os.replace(tmp, path)


def convert(h5ad_path=None, schema=None, out_root=None, progress=None, h5ad_paths=None,
            unique_name=False, manifest_lock=None, on_name=None) -> dict:
    """
    Convert one or more .h5ad files into a single dataset.

    `unique_name=True` never reuses an existing dataset's name: a taken name
    gets a `_2`, `_3`, ... suffix (see reserve_unique_dataset_name) and the
    reply's `out_dir` / meta.json carry the name actually used. By default a
    re-conversion writes into the same folder.
    `manifest_lock` (the server's) is held around the manifest update
    (update_manifest). `on_name(name)` is called once with the dataset's final
    name, before anything is written into its folder (the server claims it
    there, so no rename or delete moves the folder while it is being written);
    if it raises, the import stops and a folder it reserved is removed.

    Args:
        h5ad_path: single .h5ad path (single-section import).
        h5ad_paths: list of {path, section_id} dicts for multi-section ingest.
            If both `h5ad_path` and `h5ad_paths` are given, `h5ad_paths` wins.
            When N > 1, the files are concatenated via anndata.concat() with
            `section_id` written to obs (overriding any schema.section_obs).

    Returns a dict summary; writes everything into
    `out_root/datasets/<schema['name']>/`.
    """
    import anndata as ad
    import pandas as pd

    if progress is None:
        progress = lambda pct, msg: print(f"  [{pct:3d}%] {msg}")

    # Before anything is read or a dataset folder is claimed for it.
    pixel_size = _pixel_size_um(schema, progress)

    # ---------- Load + (optionally) concatenate ----------
    section_panels: dict = {}
    if h5ad_paths:
        sections = [dict(s) if isinstance(s, dict) else {"path": s, "section_id": None} for s in h5ad_paths]
        # Read each and assign section_id. The sections' gene panels may
        # differ — a Xenium 5K section beside a ~500-gene MERFISH one — and the
        # dataset keeps the UNION of them, not the intersection, in
        # backend/atlas.py's order (union_gene_order): the first section's
        # genes, then each later section's new ones. Which genes each section
        # did NOT measure is written to meta.json's sections[] below, so a
        # gene's empty column there reads as "not measured", never as zero.
        from backend.atlas import union_gene_order
        adatas = []
        panels, raw_panels = [], []
        for i, sec in enumerate(sections):
            p = sec["path"]
            sid = sec.get("section_id") or _safe_name(os.path.splitext(os.path.basename(p))[0])
            sec["section_id"] = sid
            progress(2 + (i * 5 // max(1, len(sections))),
                     f"Reading section {sid} ({os.path.basename(p)})")
            a_i = ad.read_h5ad(p, backed=None)
            a_i.obs["section_id"] = pd.Categorical([sid] * a_i.n_obs)
            panels.append(list(map(str, a_i.var_names)))
            raw_panels.append(list(map(str, a_i.raw.var_names)) if a_i.raw is not None else None)
            adatas.append(a_i)
        union_vars = union_gene_order(panels)
        n_shared = len(set.intersection(*[set(v) for v in panels]))
        panels_differ = n_shared != len(union_vars)
        # Per section: the genes each matrix source holds there, for the
        # unmeasured lists written with the gene matrix (step 6).
        section_panels = {s["section_id"]: {"var": set(v), "raw": set(r) if r is not None else None}
                          for s, v, r in zip(sections, panels, raw_panels)}
        progress(12, f"Concatenating {len(adatas)} sections ("
                     + (f"{len(union_vars):,} genes, {n_shared:,} measured in every section)"
                        if panels_differ else f"×{len(union_vars)} genes)"))
        if len(adatas) == 1:
            a = adatas[0]
        else:
            # Channel order is per file; line the sections up while they are
            # still whole AnnData objects, not the views made below.
            unnamed = _align_section_channels(adatas, [s["section_id"] for s in sections], progress)
            # Different panels: widen every section's gene axis to the union
            # BEFORE the concat, so concat's inner join below lines up
            # identical gene lists and still intersects everything else (obs
            # columns, obsm keys, layers). An outer join would union those too,
            # and zero-fill a layer that one section does not have.
            raw_union = (union_gene_order(raw_panels)
                         if all(r is not None for r in raw_panels) else None)
            if panels_differ or (raw_union is not None
                                 and any(set(r) != set(raw_union) for r in raw_panels)):
                adatas = [_widen_section_genes(a_i, union_vars, raw_union) for a_i in adatas]
            # concat() drops uns; the modality declarations (kind / mark,
            # protein aliases, feature names) come from the first section,
            # the "first section wins" rule the image pyramid follows.
            from backend.multiomics import UNS_NAME_SUFFIXES, declared_modalities
            dropped_names = {f"{k}{s}" for k in unnamed for s in UNS_NAME_SUFFIXES}
            uns0 = {k: v for k, v in adatas[0].uns.items()
                    if k == "modalities" or (str(k).endswith(UNS_NAME_SUFFIXES)
                                             and k not in dropped_names)}
            decl0 = {d["source"]: d["aliases"] for d in declared_modalities(adatas[0].uns)}
            for sec, a_i in zip(sections[1:], adatas[1:]):
                di = {d["source"]: d["aliases"] for d in declared_modalities(a_i.uns)}
                if di and di != decl0:
                    progress(12, f"  WARN: section {sec['section_id']!r} declares different "
                                 "uns['modalities'] than the first section; the first "
                                 "section's are used")
            a = ad.concat(adatas, axis=0, label=None, index_unique="-", join="inner")
            a.uns.update(uns0)
            # concat() may drop obsm keys that aren't shared — preserve common ones
            # (anndata default keeps the intersection already).
        # Force the schema to use section_id as the section column
        schema = dict(schema or {})
        schema["section_obs"] = "section_id"
        h5ad_path = sections[0]["path"]
        # Keep every input path. The image / polygon builders read uns straight
        # off the file with h5py, and the ad.concat() above drops uns entirely
        # (uns_merge defaults to None), so sections[0]['path'] on its own
        # silently produces nothing for sections 2..N.
        section_paths = {s["section_id"]: s["path"] for s in sections}
        if len(sections) > 1:
            progress(12, "  WARN: uns is not merged across sections — an image "
                         "pyramid can only be built from one section's file, "
                         "and uns.polygons is skipped entirely (obs rows are "
                         "renumbered by the concat)")
    else:
        progress(2, f"Reading {os.path.basename(h5ad_path)}")
        a = ad.read_h5ad(h5ad_path, backed=None)
        section_paths = {}

    # A cell-type hierarchy is resolved first: a category under more than one
    # parent is repaired on the cells themselves — relabelled, or its cells left
    # out. Left-out cells take their outlines with them: the stores indexed by
    # obs row are re-indexed by the rows kept (keep_rows, section_keep).
    n_cells_source = int(a.n_obs)
    ct_res, keep = _celltype_hierarchy(a, schema, progress)
    keep_rows = section_keep = None
    if keep is not None:
        section_keep = _section_keep(a.obs, schema.get("section_obs"), keep)
        keep_rows = np.flatnonzero(keep)
        a = a[keep].copy()

    n_cells = int(a.n_obs)

    name = _dataset_name(schema.get("name") or os.path.splitext(os.path.basename(h5ad_path))[0])
    if unique_name:
        name = reserve_unique_dataset_name(out_root, name)
        if name != _dataset_name(schema.get("name") or ""):
            progress(4, f"Dataset name already in use; using {name!r}")
    if on_name is not None:
        try:
            on_name(name)
        except BaseException:
            if unique_name:                     # the empty folder reserved above
                try:
                    os.rmdir(os.path.join(out_root, "datasets", name))
                except OSError:
                    pass
            raise
    out_dir = os.path.join(out_root, "datasets", name)
    os.makedirs(out_dir, exist_ok=True)
    progress(5, f"Writing to {out_dir}")

    # --- 1. Spatial coordinates ---
    spatial_cfg = schema.get("spatial") or {}
    spatial_mode = spatial_cfg.get("mode", "none")
    if spatial_mode in ("2d", "3d"):
        sk = spatial_cfg["obsm_key"]
        if sk not in a.obsm:
            raise KeyError(f"obsm['{sk}'] not found")
        coords = np.asarray(a.obsm[sk], dtype=np.float32)
        if spatial_mode == "2d":
            if coords.shape[1] < 2:
                raise ValueError("2D spatial needs ≥2 columns in obsm")
            if coords.shape[1] > 2:
                progress(20, f"  WARN: {spatial_cfg.get('obsm_key')!r} has {coords.shape[1]} columns; "
                             "2D spatial uses only the first two (x, y)")
            coords = coords[:, :2]
        else:  # 3d
            if coords.shape[1] < 3:
                raise ValueError("3D spatial needs ≥3 columns in obsm")
            if coords.shape[1] > 3:
                progress(20, f"  WARN: {spatial_cfg.get('obsm_key')!r} has {coords.shape[1]} columns; "
                             "3D spatial uses only the first three (x, y, z)")
            coords = coords[:, :3]
    else:
        # No spatial — synthesize from default embedding if one was selected, else zeros
        embs = schema.get("embeddings") or []
        if embs and embs[0]["obsm_key"] in a.obsm:
            coords = np.asarray(a.obsm[embs[0]["obsm_key"]], dtype=np.float32)[:, :2]
        else:
            coords = np.zeros((n_cells, 2), dtype=np.float32)

    # --- 2. Sections ---
    section_obs = schema.get("section_obs")
    if section_obs and section_obs in a.obs.columns:
        sec_idx, sec_levels, sec_dtype = _encode_categorical(a.obs[section_obs])
        if sec_dtype != "u8":
            raise ValueError(f"section field {section_obs!r} has too many levels ({len(sec_levels)})")
    else:
        sec_idx = np.zeros(n_cells, dtype=np.uint8)
        sec_levels = ["all"]

    # Compute per-section bounds & layout for 2D
    sections_info = []
    for i, sid in enumerate(sec_levels):
        mask = sec_idx == i
        if not mask.any():
            continue
        sx, sy = coords[mask, 0], coords[mask, 1]
        # NaN-safe: a single non-finite centroid would otherwise poison every
        # bound, the grid layout, and meta.json's syntax (see _finite_minmax).
        x_min, x_max = _finite_minmax(sx)
        y_min, y_max = _finite_minmax(sy)
        if x_min is None:
            x_min = x_max = 0.0
        if y_min is None:
            y_min = y_max = 0.0
        info = {
            "index": int(i),
            "section_id": str(sid),
            "n_cells": int(mask.sum()),
            "x_min": x_min, "x_max": x_max,
            "y_min": y_min, "y_max": y_max,
            "width": x_max - x_min,
            "height": y_max - y_min,
        }
        if spatial_mode == "3d":
            z_min, z_max = _finite_minmax(coords[mask, 2])
            info["z_min"] = 0.0 if z_min is None else z_min
            info["z_max"] = 0.0 if z_max is None else z_max
        sections_info.append(info)
    n_nonfinite = int((~np.isfinite(coords)).any(axis=1).sum()) if len(coords) else 0
    if n_nonfinite:
        progress(6, f"  WARN: {n_nonfinite:,} cell(s) have a non-finite "
                    f"{spatial_cfg.get('obsm_key') or 'spatial'} coordinate; "
                    f"excluded from every bound, still written to cells.bin")

    def _span(axis):
        lo, hi = _finite_minmax(coords[:, axis]) if len(coords) else (None, None)
        return 0.0 if lo is None else hi - lo

    layout = _compute_grid_layout(sections_info) if spatial_mode == "2d" else {
        "total_width": _span(0), "total_height": _span(1),
        "grid_cols": 1, "grid_rows": 1, "gap": 0,
    }
    if spatial_mode == "3d" and len(coords):
        layout["total_depth"] = _span(2)

    # Compute layout-shifted x,y for 2D multi-section layout
    x_layout = coords[:, 0].astype(np.float32).copy()
    y_layout = coords[:, 1].astype(np.float32).copy()
    z_layout = coords[:, 2].astype(np.float32).copy() if spatial_mode == "3d" else None
    if spatial_mode == "2d" and len(sec_levels) > 1:
        for s in sections_info:
            mask = sec_idx == s["index"]
            x_layout[mask] = ((coords[mask, 0] - s["x_min"]) + s["offset_x"]).astype(np.float32)
            y_layout[mask] = ((coords[mask, 1] - s["y_min"]) + s["offset_y"]).astype(np.float32)

    # --- 2b. Polygon boundaries — optional ---
    # Look for per-cell polygon vertices in uns.spatial[<sid>].(boundaries|polygons|segmentations)
    # and, if present, write the layout-shifted polygons to boundaries.bin.
    boundaries_summary = None
    try:
        # The wizard's selection is honoured: an empty list builds nothing, an
        # absent key builds what is found. Polygons are drawn only in the 2D
        # spatial viewer, so no boundaries.bin is written for 3D or Non-spatial
        # imports.
        _bsel = _selection_tokens((schema or {}).get("boundaries"))
        if spatial_mode != "2d":
            if _bsel:
                progress(32, "  Cell boundaries skipped: they are displayed only with 2D spatial coordinates")
        elif _bsel is not None and not _bsel:
            pass                                    # schema["boundaries"] == [] → off
        else:
            boundaries_summary = _write_boundaries_bin(
                a, out_dir, sections_info, sec_idx, n_cells,
                # Shift the polygons exactly when the scatter above was shifted.
                apply_layout_shift=(spatial_mode == "2d" and len(sec_levels) > 1),
                world_scale=pixel_size, section_keep=section_keep)
        if boundaries_summary:
            progress(32, f"Wrote boundaries.bin "
                         f"({boundaries_summary['n_polys']:,} polys, "
                         f"{boundaries_summary['file_size']/1024/1024:.1f} MB)")
    except Exception as e:
        progress(32, f"  WARN: boundary writer failed: {e!r}")
        boundaries_summary = None

    # --- 3. Cell-type column ---
    celltype_obs = schema.get("celltype_obs")
    cell_types: list[str] = []
    cell_type_colors: dict[str, str] = {}
    # cell_type_idx stays u8 (missing sentinel 255) for the overwhelmingly
    # common case of <= 254 levels, and is promoted to u16 (sentinel 65535)
    # ONLY when a taxonomy genuinely exceeds one byte.
    ct_dtype = "u8"
    type_idx = np.full(n_cells, 255, dtype=np.uint8)

    # Optional predefined-colour associations, keyed by the CATEGORY column
    # name so one structure covers Cell Types, Niches and custom categoricals
    # alike (see the schema docstring). `_color_spec_for` accepts either the
    # object form or a bare column-name string.
    color_obs_map = dict(schema.get("color_obs", {}) or {})
    color_reports: list[dict] = []

    def _color_spec_for(obs_col):
        spec = color_obs_map.get(obs_col)
        if not spec:
            return None, "fallback"
        if isinstance(spec, str):
            return spec, "fallback"
        return spec.get("column") or None, (spec.get("on_conflict") or "fallback")

    def _color_series_for(obs_col):
        """(color series | None, on_conflict) — None whenever unusable."""
        col, on_conflict = _color_spec_for(obs_col)
        if not col or col not in a.obs.columns:
            return None, on_conflict
        return a.obs[col], on_conflict

    if celltype_obs and celltype_obs in a.obs.columns:
        type_idx, cell_types, ct_dtype = _encode_categorical(a.obs[celltype_obs])
        ct_color_series, ct_on_conflict = _color_series_for(celltype_obs)
        cell_type_colors = colors_for_levels(
            cell_types, a.obs[celltype_obs], ct_color_series,
            on_conflict=ct_on_conflict, report_sink=color_reports, label=celltype_obs)

    # --- 4. Extra categorical / continuous obs ---
    extra_cat: list[tuple[str, str]] = []
    extra_cat_meta: list[dict] = []
    buffers: dict[str, np.ndarray] = {
        "x": _scale_coord(x_layout, pixel_size) if pixel_size else x_layout,
        "y": _scale_coord(y_layout, pixel_size) if pixel_size else y_layout,
    }
    if z_layout is not None:
        buffers["z"] = _scale_coord(z_layout, pixel_size) if pixel_size else z_layout
    if len(sec_levels) > 1:
        buffers["section_idx"] = sec_idx

    if cell_types:
        buffers["cell_type_idx"] = type_idx
        extra_cat.append(("cell_type_idx", ct_dtype))
        extra_cat_meta.append({"name": "cell_type_idx", "source_obs": celltype_obs,
                               "levels": cell_types, "colors": cell_type_colors,
                               "dtype": ct_dtype,
                               "missing_idx": _missing_idx_for(ct_dtype)})

    # Niches are encoded as extra-categorical but flagged so the viewer can
    # promote them into their own Niches tab (multi-niche picker).
    niche_obs_list = list(schema.get("niche_obs", []) or [])
    custom_cat_list = list(schema.get("extra_categorical_obs", []) or [])
    # Every level of a niche hierarchy is a niche in its own right: the tree
    # reads its labels and colours from that field, and the Resolution picker
    # offers it. A level the user did not also tick in the Niche list is
    # encoded anyway rather than silently breaking the hierarchy.
    niche_hier_obs = [c for c in (schema.get("niche_hierarchy_obs") or []) if c]
    for c in niche_hier_obs:
        if c not in niche_obs_list:
            niche_obs_list.append(c)

    # Columns serving as a colour source for some other annotation. They hold
    # hex strings, not biology, so they must never turn into a viewer tab of
    # their own — the auto-detected Niche list is the real hazard here, since a
    # column called `niche_color` matches the same /niche/ name test as `niche`.
    # An explicitly user-selected custom categorical is still honoured.
    color_source_cols = {c for c, _ in (_color_spec_for(k) for k in color_obs_map) if c}

    def _add_cat_column(c, *, is_niche, is_user_custom):
        if c not in a.obs.columns or c == celltype_obs:
            return
        if c in color_source_cols and not is_user_custom:
            return
        idx, levels, dtype = _encode_categorical(a.obs[c])
        # Hard safety guard: anything over 1000 levels would render to a
        # massive legend / stats list and tank the browser. Skip + warn.
        if len(levels) > 1000:
            progress(35, f"  WARN: skipping {c!r} (cardinality={len(levels)} > 1000)")
            return
        field_name = f"cat_{_safe_name(c)}"
        buffers[field_name] = idx
        extra_cat.append((field_name, dtype))
        cat_color_series, cat_on_conflict = _color_series_for(c)
        colors = colors_for_levels(
            levels, a.obs[c], cat_color_series,
            on_conflict=cat_on_conflict, report_sink=color_reports, label=c)
        extra_cat_meta.append({"name": field_name, "source_obs": c,
                               "levels": levels, "colors": colors,
                               "dtype": dtype,
                               "missing_idx": _missing_idx_for(dtype),
                               "is_niche": bool(is_niche),
                               "is_user_custom": bool(is_user_custom)})

    for c in niche_obs_list:
        _add_cat_column(c, is_niche=True, is_user_custom=False)
    for c in custom_cat_list:
        # Don't double-encode a column already added as a niche.
        if any(m.get("source_obs") == c for m in extra_cat_meta):
            continue
        _add_cat_column(c, is_niche=False, is_user_custom=True)

    # --- 4a. Hierarchies (cell types, niches) — metadata only, see hierarchy.py
    hierarchies = _build_hierarchies(
        a.obs, schema, celltype_obs=celltype_obs, cell_types=cell_types, type_idx=type_idx,
        ct_missing=_missing_idx_for(ct_dtype), extra_cat_meta=extra_cat_meta,
        buffers=buffers, color_series_for=_color_series_for,
        color_reports=color_reports, progress=progress, ct_res=ct_res)

    extra_cont_meta: list[dict] = []
    for c in schema.get("extra_continuous_obs", []) or []:
        if c not in a.obs.columns:
            continue
        vals = pd.to_numeric(a.obs[c], errors="coerce").astype(np.float32).fillna(np.nan).values
        field_name = f"cont_{_safe_name(c)}"
        buffers[field_name] = vals
        valid = vals[np.isfinite(vals)]
        extra_cont_meta.append({
            "name": field_name, "source_obs": c, "dtype": "f32",
            "min": float(valid.min()) if valid.size else 0.0,
            "max": float(valid.max()) if valid.size else 0.0,
            "p1": float(np.percentile(valid, 1)) if valid.size else 0.0,
            "p99": float(np.percentile(valid, 99)) if valid.size else 0.0,
        })

    # --- 5. cells.bin record layout ---
    record_layout = _build_record_layout(
        spatial_mode=spatial_mode,
        n_section_levels=len(sec_levels),
        categorical_fields=extra_cat,
        continuous_fields=[m["name"] for m in extra_cont_meta],
    )
    rec_size = sum(_DTYPE_SIZE[c["dtype"]] for c in record_layout)
    # Safety guard: too many overlay fields make cells.bin huge and slow the
    # per-element DataView decode in the browser to a crawl (or crash on
    # low-memory devices). 512 bytes/cell is generous — well over a hundred
    # overlay columns. Past this we refuse with an actionable message.
    if rec_size > 512:
        raise ValueError(
            f"Record size {rec_size} bytes/cell exceeds the 512-byte limit. "
            f"You selected too many overlay columns. Trim the niche / "
            f"continuous / custom-categorical lists in the wizard."
        )
    progress(35, f"Writing cells.bin ({n_cells:,} cells, {rec_size} b/cell)")
    cells_bin_size = _write_cells_bin(out_dir, n_cells, record_layout, buffers)

    # --- 5b. Image pyramid + segmentation polygon tiles ---
    # Deliberately AFTER cells.bin, not before the cell-type work: the
    # record_size > 512 guard above raises, and raising there would throw away
    # a finished multi-second, multi-GB image build. Both products honour their
    # schema key explicitly — [] means "build nothing", absent means "build
    # whatever the h5ad carries".
    progress(36, "Scanning for image / polygon sources")
    # With a pixel size the file's coordinates are not in the µm the schema now
    # says: a layer registered against them must not read its scale from that.
    file_units = None if pixel_size else spatial_cfg.get("units")
    images_summary = _write_images(
        h5ad_path, out_dir, schema, sections_info=sections_info,
        spatial_mode=spatial_mode, n_section_levels=len(sec_levels),
        section_paths=section_paths, progress=progress)
    if images_summary:
        progress(40, f"Wrote {images_summary.get('total_tiles') or 0:,} image tiles "
                     f"({(images_summary.get('total_bytes') or 0) / 1024 / 1024:.1f} MB)")
    images_summary = _write_image_files(
        out_dir, schema, images_summary, spatial_mode=spatial_mode,
        n_section_levels=len(sec_levels), units=file_units, progress=progress)
    polygons_summary = _write_polygons(
        h5ad_path, out_dir, schema, sections_info=sections_info,
        spatial_mode=spatial_mode, n_section_levels=len(sec_levels),
        section_paths=section_paths, progress=progress, obs=a.obs, coords=coords,
        units=file_units, keep_rows=keep_rows)
    if polygons_summary:
        progress(44, f"Wrote {polygons_summary.get('total_files') or 0:,} polygon tiles "
                     f"({(polygons_summary.get('total_bytes') or 0) / 1024 / 1024:.1f} MB)")

    # --- 6. Genes ---
    gene_summary = None
    gene_matrix_for_thumbnail = None
    gene_names_for_thumbnail: list[str] = []
    genes_cfg = schema.get("genes", {}) or {}
    if genes_cfg.get("enabled", True):
        progress(45, "Writing gene_counts.bin (sparse CSC)")
        src = genes_cfg.get("source", "X")
        if src == "X":
            X = a.X
        elif src == "raw":
            if a.raw is None:
                raise ValueError("Schema requested .raw.X but adata.raw is None")
            X = a.raw.X
            # gene names may differ in .raw
            gene_names = list(map(str, a.raw.var_names))
        elif src.startswith("layers/"):
            key = src.split("/", 1)[1]
            X = a.layers[key]
        else:
            raise ValueError(f"unknown gene source {src!r}")
        if src != "raw":
            gene_names = list(map(str, a.var_names))
        transform = _gene_transform_of(genes_cfg)
        # What the matrix holds: the wizard's choice, else read off the data
        # (backend/expression.py). The import's own CP10K / log1p is for raw
        # counts only; values already normalised would be normalised twice.
        from backend.expression import KINDS, detect_matrix, transform_record
        declared = genes_cfg.get("values") if isinstance(genes_cfg.get("values"), dict) else None
        if declared and declared.get("kind") in KINDS:
            source_values = {k: declared[k] for k in ("kind", "target_sum", "log_base") if k in declared}
            sure = True
        else:
            found = detect_matrix(X)
            source_values = {k: found[k] for k in ("kind", "target_sum", "log_base") if k in found}
            sure = bool(found.get("confident"))
            progress(45, f"  Gene values read as {source_values['kind']}"
                         + ("" if sure else " (a best guess: set genes.values to be sure)"))
        if transform and source_values["kind"] != "counts":
            # Refused when the matrix is known not to hold counts: declared so,
            # or read off the data with confidence. On a best guess the
            # transform asked for is applied, and the log says so.
            if sure:
                raise ValueError(
                    f"genes.transform (CP10K / log1p) is for raw counts, and {src} holds "
                    f"{source_values['kind']} values: they would be normalised twice. "
                    "Choose a counts matrix, or leave the transform off. If this matrix "
                    'does hold raw counts, say so with genes.values = {"kind": "counts"}.')
            progress(45, f"  WARN: {src} may not hold raw counts (a best guess: "
                         f"{source_values['kind']}); CP10K / log1p applied as asked")
        if transform:
            stored_values = {
                "kind": ("log1p_cp10k" if transform["cp10k"] and transform["log1p"]
                         else "cp10k" if transform["cp10k"] else "log1p_counts"),
                "origin": "import"}
            if transform["cp10k"]:
                stored_values["target_sum"] = 1e4
            if transform["log1p"]:
                stored_values["log_base"] = "e"
        else:
            stored_values = dict(source_values, origin="file")
        file_transform = None if transform else transform_record(stored_values)
        # Re-converting into a folder whose matrix meant something else: QC's totals
        # and the sum differential expression cached of it no longer apply.
        source_counts = os.path.join(out_dir, "qc_source.npz")
        if transform or os.path.exists(source_counts):
            for stale in (source_counts, os.path.join(out_dir, "de_cache", "total_counts.npy"),
                          os.path.join(out_dir, "de_cache", "stored_totals.npz")):
                if os.path.exists(stale):
                    os.remove(stale)
        if transform:
            progress(45, "Applying " + " then ".join(
                k for k, on in (("CP10K", transform["cp10k"]), ("log1p", transform["log1p"])) if on)
                + " per cell")
            if genes_cfg.get("value_dtype") == "u16":
                progress(45, "  A gene transform writes f32: value_dtype u16 is not used")
            X_t, source, n_bad, u16_kept = _transform_gene_matrix(X, transform)
            if n_bad:
                progress(45, f"  WARN: {n_bad:,} value(s) of {src} are negative or not finite; "
                             "they count as zero in the gene transform")
            # What the untransformed matrix would have been written as: the
            # sample's choice, then the writer's rule over every value.
            source.save(out_dir, value_dtype="u16" if _auto_value_dtype(X) == "u16" and u16_kept
                         else "f32")
            gene_summary = _write_gene_counts(X_t, gene_names, out_dir, value_dtype="f32",
                                              transform=transform, warn=lambda m: progress(45, m))
            del X_t, source
        else:
            # Auto-detect from a sample of values; the writer keeps u16 only if
            # it keeps every value, and returns the dtype it wrote. A matrix
            # normalised in the file is stored as it is, with the transform
            # record that tells every reader how to undo its log.
            value_dtype = genes_cfg.get("value_dtype") or _auto_value_dtype(X)
            gene_summary = _write_gene_counts(X, gene_names, out_dir, value_dtype=value_dtype,
                                              transform=file_transform,
                                              warn=lambda m: progress(45, m))
        gene_summary["source"] = src
        if transform:
            gene_summary["transform"] = transform
        elif file_transform:
            gene_summary["transform"] = file_transform
        gene_summary["values"] = stored_values
        # Multi-section import over different panels: each section records the
        # genes of THIS matrix it did not measure (indices into
        # gene_index.json's `genes`), the same `unmeasured_genes` an atlas
        # section carries. Absent means every gene was measured.
        lacking = set()
        for info in sections_info:
            panel = section_panels.get(info["section_id"])
            held = panel and (panel["raw"] if src == "raw" else panel["var"])
            if held is None:
                continue
            miss = [j for j, g in enumerate(gene_names) if g not in held]
            if miss:
                info["unmeasured_genes"] = miss
                lacking.update(miss)
        if lacking:
            gene_summary["n_shared"] = len(gene_names) - len(lacking)
            progress(46, f"  {len(gene_names):,} genes across the sections, "
                         f"{gene_summary['n_shared']:,} measured in every section")
        # Keep references so the thumbnail can pick the top-nnz gene if no
        # cell-type column was provided. We're not copying — just a reference.
        gene_matrix_for_thumbnail = X
        gene_names_for_thumbnail = gene_names

    # --- 7. obsm dense matrices ---
    obsm_summaries = []
    from backend.multiomics import numeric_frame
    for mat_cfg in schema.get("obsm_matrices", []) or []:
        k = mat_cfg["name"]
        if k not in a.obsm:
            continue
        # A non-numeric DataFrame column (a categorical fov) is left out, and
        # a matrix that still cannot be written is a WARN rather than an
        # abort of the whole ingest after the gene stage.
        mat, dropped = numeric_frame(a.obsm[k])
        if dropped:
            progress(70, f"  WARN: obsm '{k}': non-numeric column(s) {', '.join(dropped)} left out")
        ch_names, ch_src = mat_cfg.get("channel_names"), "schema"
        if not ch_names:
            ch_names, ch_src = _obsm_channel_names(a, k)
        progress(70, f"Writing obsm_{_safe_name(k)}.bin"
                     + (f" (channel names from {ch_src})" if ch_src and ch_src.startswith("uns.") else ""))
        try:
            if not mat.shape[1]:
                raise ValueError("no numeric column")
            s = _write_obsm_matrix(mat, ch_names, out_dir,
                                   name=k, z_score=mat_cfg.get("z_score_per_channel", False),
                                   label=_obsm_matrix_label(mat_cfg))
        except Exception as e:
            progress(70, f"  WARN: obsm '{k}' skipped: {type(e).__name__}: {e}")
            continue
        obsm_summaries.append(s)

    # --- 7b. Named modalities ---
    # Only when the schema declares them: a dataset without modalities gets
    # no modality entry in meta.json or in the obsm_matrices list.
    modalities_summary = None
    if schema.get("modalities"):
        modalities_summary = _write_modalities(
            a, schema, out_dir, gene_summary=gene_summary,
            obsm_summaries=obsm_summaries, progress=progress)
        if modalities_summary is not None:
            progress(78, f"Wrote {len(modalities_summary)} modalities: "
                         + ", ".join(m["name"] for m in modalities_summary))
    # After the modalities, which can add a matrix to the list.
    _unique_obsm_labels(obsm_summaries, progress)

    # --- 8. Embeddings (2D) ---
    embedding_summaries = []
    for emb in schema.get("embeddings", []) or []:
        k = emb["obsm_key"]
        if k not in a.obsm:
            continue
        progress(80, f"Writing embedding {emb.get('name', k)}")
        s = _write_embedding(a.obsm[k][:, :2], out_dir, name=emb.get("name", k))
        embedding_summaries.append(s)

    # --- 8b. Transcripts table -> TXB1 ---
    # After cells.bin like images/polygons, and only when the schema asks: a
    # dataset without a table must not grow a meta.json key.
    transcripts_summary = None
    if schema.get("transcripts"):
        transcripts_summary = _write_transcripts(
            out_dir, schema, sections_info=sections_info, spatial_mode=spatial_mode,
            n_section_levels=len(sec_levels), section_paths=section_paths,
            progress=progress)
        if transcripts_summary:
            progress(89, f"Wrote {transcripts_summary['n_total']:,} transcripts "
                         f"({transcripts_summary['total_bytes'] / 1024 / 1024:.1f} MB)")

    # --- 9. uns scalars (small, included verbatim) ---
    uns_keep = {}
    for k in a.uns.keys():
        v = a.uns[k]
        if isinstance(v, (str, int, float, bool)):
            uns_keep[k] = v
        elif isinstance(v, (list, tuple)) and len(v) < 64 and all(isinstance(x, (str, int, float, bool)) for x in v):
            uns_keep[k] = list(v)

    # --- 9b. Thumbnail (rendered before meta.json so we can record its info) ---
    progress(90, "Rendering thumbnail")
    thumb_info = render_thumbnail(
        out_dir,
        x_layout=x_layout,
        y_layout=y_layout,
        z=z_layout,
        spatial_mode=spatial_mode,
        cell_types=cell_types,
        type_idx=type_idx if cell_types else None,
        cell_type_colors=cell_type_colors if cell_types else None,
        gene_matrix=gene_matrix_for_thumbnail,
        gene_names=gene_names_for_thumbnail,
    )

    # --- 10. meta.json ---
    record_size = sum(_DTYPE_SIZE[c["dtype"]] for c in record_layout)
    # The world from here on: everything below was built in the file's coordinates
    # (the section above "The pixel size").
    world_sections, world_range, display = sections_info, (lambda r: r), _display_defaults(schema)
    if pixel_size:
        world_sections = _scale_sections(sections_info, pixel_size)
        world_range = lambda r: None if r is None else [r[0] * pixel_size, r[1] * pixel_size]
        for k in ("total_width", "total_height", "total_depth"):
            if k in layout:
                layout[k] = layout[k] * pixel_size
        if display:
            display = {**display, "cell_radius": display["cell_radius"] * pixel_size}
        images_summary = _scale_images(images_summary, pixel_size) if images_summary else images_summary
        polygons_summary = _scale_polygons(polygons_summary, pixel_size) if polygons_summary else polygons_summary
        transcripts_summary = _scale_transcripts(transcripts_summary, pixel_size) if transcripts_summary else transcripts_summary
    meta = {
        "name": name,
        "title": schema.get("title") or name,
        "provenance": {**(schema.get("provenance") or {}),
                       "source_h5ad": (schema.get("spatialdata") or {}).get("path") or os.path.abspath(h5ad_path),
                       **({"source_spatialdata": schema["spatialdata"]} if schema.get("spatialdata") else {}),
                       "uns_scalars": uns_keep,
                       "n_cells_source": n_cells_source,
                       "n_genes_source": int(a.n_vars)},
        "spatial": {
            "mode": spatial_mode,
            "units": "µm" if pixel_size else spatial_cfg.get("units"),
            **({"pixel_size_um": pixel_size} if pixel_size else {}),
            "obsm_key": spatial_cfg.get("obsm_key"),
            # NaN-safe (see _finite_minmax): a null range is already the
            # "unknown" case the frontend handles for `z` on 2D datasets.
            "ranges": {
                "x": world_range(_range_or_null(coords, 0)),
                "y": world_range(_range_or_null(coords, 1)),
                "z": (world_range(_range_or_null(coords, 2))
                      if spatial_mode == "3d" else None),
            },
        },
        "n_cells": n_cells,
        "record_size": record_size,
        "record_layout": record_layout,
        "sections": world_sections,
        "section_obs": section_obs,
        "section_levels": sec_levels,
        "celltype_obs": celltype_obs,
        "cell_types": cell_types,
        "cell_type_colors": cell_type_colors,
        # Sentinel for "this cell has no cell-type label". 255 while
        # cell_type_idx is u8; 65535 once >254 levels force it to u16, where
        # 255 becomes a LEGITIMATE type index. Consumers must read this rather
        # than assume 255. Absent means 255 -- read it as
        # `meta.get("cell_type_missing_idx", 255)`.
        "cell_type_missing_idx": _missing_idx_for(ct_dtype) if cell_types else 255,
        "extra_categorical": extra_cat_meta,
        "extra_continuous": extra_cont_meta,
        # Present only when a hierarchy was asked for AND passed the nesting
        # check; no other dataset's meta.json has the key.
        **({"hierarchies": hierarchies} if hierarchies else {}),
        "layout": {
            "total_width": layout["total_width"],
            "total_height": layout["total_height"],
            "grid_cols": layout["grid_cols"],
            "grid_rows": layout["grid_rows"],
            **({"total_depth": layout["total_depth"]} if "total_depth" in layout else {}),
        },
        "genes": gene_summary,
        "obsm_matrices": obsm_summaries,
        "embeddings": embedding_summaries,
        # Named modalities (multi-omics); present only when the schema
        # declared some.
        **({"modalities": modalities_summary} if modalities_summary is not None else {}),
        "boundaries": boundaries_summary,  # {n_polys, total_vertices, file_size, source} or null
        # Same None-or-dict convention as `boundaries`, so the frontend can
        # keep testing truthiness to decide whether the product exists at all.
        "images": images_summary,
        "polygons": polygons_summary,
        # Unlike images/polygons the key exists only when the schema asked for
        # transcripts (null then means "asked, build failed"); a dataset
        # converted without a table has no such key.
        **({"transcripts": transcripts_summary} if schema.get("transcripts") else {}),
        # Viewer defaults the data knows better than the spacing heuristic: a
        # spot array's physical spot is half its pitch, which the 0.4 x
        # nearest-neighbour rule draws at ~a third of that. Key only when set.
        **({"display": display} if display else {}),
        "thumbnail": thumb_info,  # {path, var, n_drawn} or null on failure
        "schema_input": schema,  # full wizard input, for reproducibility
    }
    with open(os.path.join(out_dir, "meta.json"), "w") as f:
        # _json_finite, not just _json_default: a bare NaN/Infinity token makes
        # meta.json unparseable by the browser's JSON.parse, which takes the
        # WHOLE dataset offline. This is the last line of defence for any
        # field, behind the NaN-safe bounds above.
        json.dump(_json_finite(meta), f, indent=1, default=_json_default)

    # --- 10b. Per-cell QC summary (qc.json). Reads the just-written converted
    # files; never fatal — a QC failure must not break conversion. ---
    progress(92, "Computing QC summary")
    try:
        from backend.qc import compute_and_write_qc
        compute_and_write_qc(out_dir)   # never raises; logs + returns None on failure
    except Exception as exc:
        import sys as _sys
        _sys.stderr.write(f"[convert] QC summary failed: {type(exc).__name__}: {exc}\n")

    # --- 11. Update root manifest.json ---
    update_manifest(os.path.join(out_root, "datasets"), name, {
        "name": name,
        "title": meta["title"],
        "n_cells": n_cells,
        "n_genes": meta["genes"]["n_genes"] if meta.get("genes") else 0,
        "spatial_mode": spatial_mode,
        "n_sections": len(sections_info),
        "has_obsm": len(obsm_summaries) > 0,
        "has_embeddings": len(embedding_summaries) > 0,
        "has_modalities": bool(modalities_summary),
        "n_modalities": len(modalities_summary or []),
        "has_boundaries": bool(boundaries_summary),
        "has_images": bool(images_summary),
        "has_polygons": bool(polygons_summary),
        "has_transcripts": bool(transcripts_summary),
        **({"n_transcripts": transcripts_summary["n_total"]} if transcripts_summary else {}),
        "has_thumbnail": bool(thumb_info),
        **({"thumbnail_var": thumb_info["var"]} if thumb_info else {}),
    }, lock=manifest_lock)
    progress(100, f"Done. {out_dir}")

    return {"meta_path": os.path.join(out_dir, "meta.json"),
            "out_dir": out_dir,
            "n_cells": n_cells,
            "cells_bin_size": cells_bin_size,
            "gene_summary": gene_summary,
            "obsm": obsm_summaries,
            "embeddings": embedding_summaries,
            "modalities": modalities_summary,
            "boundaries": boundaries_summary,
            "images": images_summary,
            "polygons": polygons_summary,
            "transcripts": transcripts_summary,
            # Per kind that was built: its chain and category counts, and what a
            # repair of shared categories changed, for the import log. A
            # requested kind missing here was dropped (a WARN).
            "hierarchies": {k: {"chain": h["chain"], "n_categories": h["n_categories"],
                                **({"shared": h["shared"]} if h.get("shared") else {})}
                            for k, h in (hierarchies or {}).items()},
            # One entry per annotation that had a colour column, so the import
            # log can show what was honoured vs. what was filled in.
            "color_reports": [
                {k: v for k, v in r.items() if k != "mapping"} for r in color_reports
            ]}


def _json_default(o):
    if isinstance(o, (np.integer,)):
        return int(o)
    if isinstance(o, (np.floating,)):
        return _json_finite(float(o))
    if isinstance(o, np.ndarray):
        return _json_finite(o.tolist())
    raise TypeError(f"not JSON-serializable: {type(o)}")


def _json_finite(o):
    """Recursively replace non-finite floats with ``None``.

    ``json.dump`` writes the bare tokens ``NaN`` / ``Infinity`` by default.
    Those are legal Python-flavoured JSON and completely illegal JavaScript
    JSON: the browser's ``JSON.parse`` in ``apiGET`` throws a SyntaxError, so
    ONE of them anywhere in meta.json makes the whole dataset unopenable in
    the viewer; a single NaN centroid in obsm/spatial is enough to put such
    tokens there.

    ``null`` is the right substitute because every consumer of these numbers
    already handles a missing range (`spatial.ranges.z` is null for 2D).
    """
    if isinstance(o, float):
        return o if math.isfinite(o) else None
    if isinstance(o, dict):
        return {k: _json_finite(v) for k, v in o.items()}
    if isinstance(o, (list, tuple)):
        return [_json_finite(v) for v in o]
    return o


def _finite_minmax(arr):
    """(min, max) over the finite entries only; (None, None) if there are none.

    obsm/spatial is user data and may carry NaN — a cell with a NaN centroid,
    say. Plain ``float(sx.min())`` propagates that NaN into x_min,
    x_max, width, height, offset_x/offset_y and spatial.ranges, i.e. into the
    numbers _fitView(), the minimap and the section grid layout are built
    from, as well as into meta.json's syntax (see _json_finite).
    """
    a = np.asarray(arr, dtype=np.float64)
    a = a[np.isfinite(a)]
    if a.size == 0:
        return None, None
    return float(a.min()), float(a.max())


def _range_or_null(coords, axis):
    """``[min, max]`` over one coordinate axis, or ``None`` if there is none."""
    if not len(coords) or coords.shape[1] <= axis:
        return None
    lo, hi = _finite_minmax(coords[:, axis])
    return None if lo is None else [lo, hi]


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def main():
    p = argparse.ArgumentParser(description="Convert an .h5ad to PointillViz binary format")
    p.add_argument("--h5ad", default=None,
                   help="Single .h5ad (omit when passing --h5ad-section)")
    p.add_argument("--h5ad-section", action="append", default=[],
                   metavar="PATH:SECTION_ID",
                   help="Repeatable multi-section input, e.g. "
                        "--h5ad-section /data/s1.h5ad:slide1. Until now "
                        "multi-section ingest was reachable only over HTTP "
                        "(serve.py's /api/convert). Split on the LAST colon, "
                        "so absolute paths survive.")
    p.add_argument("--schema", required=True,
                   help="Path to schema JSON (or '-' for stdin)")
    p.add_argument("--out-root", default=None,
                   help="Output root (default: PointillViz/ directory)")
    args = p.parse_args()

    if args.schema == "-":
        import sys
        schema = json.load(sys.stdin)
    else:
        schema = json.load(open(args.schema))

    out_root = args.out_root or os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

    sections = []
    for spec in args.h5ad_section:
        path, sep, sid = spec.rpartition(":")
        if not sep:
            path, sid = spec, None
        sections.append({"path": path, "section_id": sid or None})
    if not sections and not args.h5ad:
        p.error("one of --h5ad or --h5ad-section is required")

    if sections:
        summary = convert(h5ad_paths=sections, schema=schema, out_root=out_root)
    else:
        summary = convert(args.h5ad, schema, out_root)
    print(json.dumps(summary, indent=2, default=_json_default))


if __name__ == "__main__":
    main()
