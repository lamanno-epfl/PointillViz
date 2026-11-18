"""
Introspect an arbitrary AnnData (.h5ad) and return a JSON description of every
field that could become a UI tab.

Output schema (one dict):
    {
      "path": "/abs/path/source.h5ad",
      "n_cells": int, "n_genes": int,
      "X": {"dtype": "int32"|"float32"|...,
            "sparse": bool,
            "looks_like_counts": bool,   # heuristic
            "value_kind": {"kind", "target_sum"?, "log_base"?, "confident",
                           "evidence"},  # backend/expression.py, per matrix
                                         # (X, each layer, .raw.X): the
                                         # wizard's "Values in this matrix"
            "min": float, "max": float, "nnz": int},
      "obs": [
        {"name": "cluster",
         "dtype": "category"|"int"|"float"|"bool"|"str",
         "cardinality": int,
         "is_categorical_like": bool,
         "is_numeric": bool,
         "min": float|null, "max": float|null,
         "sample_values": [...]}
      ],
      "var": ["gene1", "gene2", ...],     # full list; or sample if huge
      "var_columns": [{"name", "dtype", ...}],
      "obsm": [
        {"name": "X_spatial", "shape": [n, 2], "dtype": "float64",
         "min": [...], "max": [...]}
      ],
      "layers": [{"name": "raw_counts", "dtype": "int32", "sparse": bool, ...}],
      "uns": {"keys": [...], "spatial_info": {...}},  # selected scalars
      "spatial_mode": "2d"|"3d"|"none",
      "spatial_candidates": [{"obsm_key": "X_spatial", "ndim": 2}, ...],
      "embedding_candidates": [{"obsm_key": "X_umap", "ndim": 2}, ...],
      "dense_matrix_candidates": [{"obsm_key": "IFQUANT", "n_channels": 20,
                                   "channel_names_source": "uns.IFQUANT_stainpanel"|null,
                                   "label": "Multi-dimensional",
                                   "checked": true}, ...],
      "images_candidates": [               # tile-pyramid sources, h5py-only
        {"source": "uns.spatial.<sid>.images.hires", "section_id": ..., "key": ...,
         "shape": [h, w, c], "dtype": ..., "chunks": [...],
         "scalef": 1.0, "display_range": [lo, hi]|null}
      ],
      "polygon_candidates": [              # segmentation polygon sources
        {"source": "uns.polygons.cell", "kind": "cell", "n_rows": ...,
         "n_vertices": ..., "verts_per_poly_p50": ..., "verts_per_poly_max": ...,
         "n_empty": ...}
      ],
      "modality_candidates": [             # named cells x features matrices
        {"source": "X"|"raw"|"layers/<k>"|"obsm/<k>", "n_features": int,
         "dtype": ..., "sparse": bool, "feature_names_available": bool,
         "feature_names_source": "var"|"columns"|"uns.<k>_names"|...|null,
         "declared": bool,                  # listed in uns['modalities']
         "suggested": {"name": "RNA", "kind": "rna"|"protein"|"chromatin"|"other",
                       "mark": "accessibility"|"active"|"repressive"|null}}
      ]
    }
    obsm rows also carry "sparse" (+ "nnz"), and DataFrame obsm rows carry
    "channel_names" (their columns). So does a dense candidate whose names
    the file holds elsewhere (uns['<key>_stainpanel'] and the other rules of
    multiomics.obsm_feature_names), with "channel_names_source" saying where;
    the convert default for its names is what the candidate row reports.
    dense_matrix_candidates is every numeric 2-D obsm with 2 to
    OBSM_MAX_CHANNELS columns, whatever else it is also a candidate for: its
    "label" is what the wizard's field starts from, editable, and "checked"
    whether the wizard ticks it unasked (4 to 2048 columns, so neither a
    coordinate matrix nor a huge one is imported by default). Convert itself
    adds no label: a schema row without one shows the key. Obsm wider than
    2048 columns report "min_all"/"max_all" instead of per-column lists; wider
    than OBSM_MAX_CHANNELS they are modality candidates only.

Every one of the descriptors above may additionally carry a "preview" key —
see "Bounded previews" below. Nothing else in this docstring's shape depends
on it: "preview" never changes the value of any other key.

---------------------------------------------------------------------------
Bounded previews (wizard field inspector)
---------------------------------------------------------------------------
The wizard's field inspector (frontend/js/wizardInspector.js) compares every
detected candidate for a field side by side, using real loaded data rather
than fabricated examples. The comparisons it needs — "what does this
coordinate matrix look like", "does this layer look like counts" — cannot be
answered from the existing summary fields alone (shape/dtype/min/max), so each
relevant descriptor below additionally carries a small, BOUNDED "preview"
block computed once here, during the introspection AnnData is already read
into memory for:

  * obsm entries with ndim in (2, 3): {"kind": "points", "sample": [[x,y]... ],
    "n_sampled": int, "n_total": int} — an evenly-strided sample of at most
    POINT_PREVIEW_MAX rows, never all of them.
  * obs columns: numeric columns get {"kind": "histogram", "bin_edges": [...],
    "counts": [...], "missing_pct": float}; categorical-like columns get
    {"kind": "categories", "top": [[label, count], ...], "missing_pct": float}
    (reusing the "sample_values" this module already computes).
  * X and every layer: {"kind": "values", "bin_edges": [...], "counts": [...],
    "zero_fraction": float, "integer_fraction": float, "negative_fraction":
    float, "n_sampled": int} — derived from the SAME bounded sample
    `_describe_X` already draws for its `looks_like_counts` heuristic (first
    VALUE_SAMPLE_MAX nonzeros for a sparse matrix, first VALUE_SAMPLE_ROWS rows
    for a dense one), so this never reads more of a large matrix than that
    heuristic does.

The wizard's textual detection explanations ("Spatial 2D was recommended
because...") are composed in the frontend registry from the summary fields
this module already returns (name, shape, dtype, min/max, looks_like_counts,
cardinality, missing counts) — see wizardInspector.js FIELD_REGISTRY. Only the
preview payloads, which need the underlying arrays, are computed here.
"""

import os
import json
import argparse
import numpy as np

# Bounded-sampling limits shared by every preview below. Keep these small: the
# inspector renders one preview per candidate, and a field can have several
# candidates open for comparison at once.
POINT_PREVIEW_MAX = 500      # obsm point-cloud preview: at most this many rows
VALUE_SAMPLE_MAX = 50_000    # sparse X/layer: first N nonzeros (matches the
                              # existing looks_like_counts heuristic)
VALUE_SAMPLE_ROWS = 1_000    # dense X/layer: first N rows
HISTOGRAM_BINS = 16


def _histogram_preview(data):
    """Bounded numeric preview: a small fixed-size histogram plus a few
    derived fractions. `data` is already a bounded sample (see module
    docstring) — this never re-reads or resamples the source array."""
    data = np.asarray(data)
    data = data[np.isfinite(data)]
    if data.size == 0:
        return None
    counts, edges = np.histogram(data, bins=HISTOGRAM_BINS)
    is_integral = np.allclose(data, np.round(data), atol=1e-6)
    return {
        "kind": "values",
        "bin_edges": [_safe_float(v) for v in edges.tolist()],
        "counts": [int(c) for c in counts.tolist()],
        "n_sampled": int(data.size),
        "zero_fraction": float(np.mean(data == 0)),
        "integer_fraction": float(np.mean(np.isclose(data, np.round(data), atol=1e-6))),
        "negative_fraction": float(np.mean(data < 0)),
        "min": _safe_float(data.min()),
        "max": _safe_float(data.max()),
        "looks_integral": bool(is_integral),
    }


def _sample_matrix_values(mat):
    """The one place a matrix's values are sampled for a heuristic or a
    preview — shared by `_describe_X` and `_describe_layer` so the two never
    drift apart or re-read more of a large matrix than the other. Returns a
    1-D numpy array, bounded to VALUE_SAMPLE_MAX (sparse) / VALUE_SAMPLE_ROWS
    (dense) as documented in the module docstring."""
    import scipy.sparse as sp

    if sp.issparse(mat):
        return np.asarray(mat.data[:VALUE_SAMPLE_MAX])
    try:
        return np.asarray(mat[:VALUE_SAMPLE_ROWS]).ravel()
    except Exception:
        return np.array([])


MATRIX_SAMPLE_ROWS = 5   # bounded matrix "Head" preview: real leading rows...
MATRIX_SAMPLE_COLS = 6   # ...and columns, never a full row or column.


def _matrix_head(mat, row_labels=None, col_labels=None):
    """A real HEAD (leading rows/columns, never sampled/strided) of a 2-D
    matrix — dense or sparse — sliced to at most MATRIX_SAMPLE_ROWS x
    MATRIX_SAMPLE_COLS BEFORE any densification, so a multi-million-cell
    expression matrix or a wide channel matrix never has more than 30 values
    materialized for this preview, regardless of its real size. `row_labels`/
    `col_labels`, when given, are real names (obs_names / var_names / channel
    names) truncated to the same bound — never fabricated ones."""
    import scipy.sparse as sp

    n_rows, n_cols = mat.shape[0], mat.shape[1]
    rn, cn = min(MATRIX_SAMPLE_ROWS, n_rows), min(MATRIX_SAMPLE_COLS, n_cols)
    if rn == 0 or cn == 0:
        return None
    try:
        sub = mat[:rn, :cn]
        arr = np.asarray(sub.todense()) if sp.issparse(sub) else np.asarray(sub)
    except Exception:
        return None
    return {
        "rows": [[_safe_float(v) for v in row] for row in arr.tolist()],
        "row_labels": [str(v) for v in row_labels[:rn]] if row_labels is not None else None,
        "col_labels": [str(v) for v in col_labels[:cn]] if col_labels is not None else None,
        "n_rows_total": int(n_rows),
        "n_cols_total": int(n_cols),
    }


def _obsm_point_preview(mat, ndim):
    """Evenly-strided point-cloud sample for a 2- or 3-column obsm matrix —
    at most POINT_PREVIEW_MAX rows, so a multi-million-cell coordinate matrix
    is never densified or copied in full for a preview."""
    n = int(mat.shape[0])
    if n == 0:
        return None
    step = max(1, n // POINT_PREVIEW_MAX)
    try:
        # Stride FIRST, then convert: only the sampled rows are copied.
        sample = np.asarray(mat[::step][:POINT_PREVIEW_MAX], dtype=float)
    except Exception:
        return None
    finite = np.isfinite(sample).all(axis=1)
    pts = sample[finite]
    return {
        "kind": "points",
        "sample": [[_safe_float(v) for v in row] for row in pts.tolist()],
        "n_sampled": int(pts.shape[0]),
        "n_total": int(n),
        "n_non_finite_in_sample": int((~finite).sum()),
    }


# ---------------------------------------------------------------------------
# Per-field describers
# ---------------------------------------------------------------------------

_MAX_CATEGORICAL_CARD = 256  # u8 fits 255; anything below this is u8 or u16


def _is_categorical_like(s):
    """Heuristic: pandas dtype category, OR small-cardinality string/int."""
    import pandas as pd
    if isinstance(s.dtype, pd.CategoricalDtype):
        return True
    if s.dtype == bool:
        return True
    nu = s.nunique(dropna=True)
    if s.dtype == object or str(s.dtype).startswith("string"):
        return nu <= _MAX_CATEGORICAL_CARD
    # int columns with very small cardinality are likely cluster IDs
    if np.issubdtype(s.dtype, np.integer) and nu <= _MAX_CATEGORICAL_CARD and nu <= max(50, len(s) // 100):
        return True
    return False


def _describe_obs_column(name, series, sample_n=8):
    import pandas as pd
    is_cat = _is_categorical_like(series)
    is_numeric = pd.api.types.is_numeric_dtype(series) and not is_cat
    n_missing = int(series.isna().sum())
    n_total = int(len(series))
    out = {
        "name": name,
        "dtype": str(series.dtype),
        "cardinality": int(series.nunique(dropna=True)),
        "n_missing": n_missing,
        "missing_pct": (100.0 * n_missing / n_total) if n_total else 0.0,
        "is_categorical_like": bool(is_cat),
        "is_numeric": bool(is_numeric),
    }
    if is_numeric:
        try:
            vals = pd.to_numeric(series, errors="coerce").dropna()
            if len(vals):
                out["min"] = float(vals.min())
                out["max"] = float(vals.max())
                out["mean"] = float(vals.mean())
                hist = _histogram_preview(vals.to_numpy())
                if hist:
                    hist["missing_pct"] = out["missing_pct"]
                    # A few actual values (evenly strided across the finite
                    # ones, so a sorted-by-construction column still shows a
                    # representative spread) — the histogram bins answer
                    # "what's the distribution", this answers "what does one
                    # real value actually look like". Bounded to sample_n.
                    arr = vals.to_numpy()
                    step = max(1, arr.size // sample_n)
                    hist["sample"] = [_safe_float(v) for v in arr[::step][:sample_n].tolist()]
                    out["preview"] = hist
        except Exception:
            pass
    if is_cat or series.dtype == object or str(series.dtype).startswith("string"):
        try:
            vc = series.dropna().value_counts().head(sample_n)
            out["sample_values"] = [(str(k), int(v)) for k, v in vc.items()]
            non_null = series.dropna()
            step = max(1, len(non_null) // sample_n) if len(non_null) else 1
            out["preview"] = {
                "kind": "categories",
                "top": out["sample_values"],
                "n_categories": out["cardinality"],
                "missing_pct": out["missing_pct"],
                # Real per-cell values, evenly strided — distinct from `top`
                # (the aggregated frequency ranking): this is "what does an
                # actual row say", not "what wins overall".
                "sample": [str(v) for v in non_null.iloc[::step][:sample_n].tolist()],
            }
        except Exception:
            out["sample_values"] = []
        # Does this column hold COLOURS rather than labels? Decided from the
        # column's DISTINCT values (a colour column has few, however many cells
        # carry them), so this stays cheap on very large datasets. The wizard
        # uses it to decide which columns to offer as a colour source, and to
        # keep colour columns out of the auto-ticked Niche list.
        try:
            from backend.colorspec import looks_like_color_column, normalize_color

            uniques = pd.unique(series.dropna().astype(object))
            sample = list(uniques[:512])
            out["looks_like_colors"] = bool(sample) and looks_like_color_column(sample)
            out["n_distinct_colors"] = int(
                len({normalize_color(v) for v in sample} - {None})
            )
        except Exception:
            out["looks_like_colors"] = False
            out["n_distinct_colors"] = 0
    return out


def _describe_var_column(name, series, sample_n=8):
    """Same shape as `_describe_obs_column` (dtype/cardinality/n_missing/
    numeric stats/sample_values) — nothing in that logic is obs-specific, so
    `var` gets the same ".head()"-like richness as `obs`."""
    return _describe_obs_column(name, series, sample_n=sample_n)


_OBSM_MINMAX_MAX_COLS = 2048   # per-column min/max lists above this are
                                # megabytes of JSON nobody reads; a 48k-column
                                # gene-activity matrix reports min_all/max_all

OBSM_MIN_CHANNELS = 2           # dense_matrix_candidates: every numeric 2-D
OBSM_MAX_CHANNELS = 32768       # obsm with this many columns (wider stays a
                                # modality candidate only: the channel lists and
                                # the n x k x 4 bytes of the dense writer)
OBSM_TICKED_MIN, OBSM_TICKED_MAX = 4, 2048   # ticked by default in this range
OBSM_DEFAULT_LABEL = "Multi-dimensional"


def _obsm_names_in_file(a, key, mat):
    """(names, source) for a non-DataFrame channel matrix (OBSM_MIN_CHANNELS
    to OBSM_MAX_CHANNELS columns) by convert's own rule,
    multiomics.obsm_feature_names — a stain panel in uns['IFQUANT_stainpanel'],
    say — or None. Never raises: introspection must not fail over a name
    lookup."""
    import pandas as pd
    try:
        if isinstance(mat, pd.DataFrame) or getattr(mat, "ndim", 0) != 2 \
                or not OBSM_MIN_CHANNELS <= mat.shape[1] <= OBSM_MAX_CHANNELS:
            return None
        from backend.multiomics import declared_modalities, obsm_feature_names
        decl = next((d for d in declared_modalities(a.uns) if d["source"] == f"obsm/{key}"), None)
        names, src = obsm_feature_names(a, key, decl)
        return (names, src) if names else None
    except Exception:
        return None


def _describe_obsm(key, mat, obs_names=None, channel_names=None):
    """`channel_names`: (names, source) the file gives a non-DataFrame matrix
    (introspect() asks multiomics.obsm_feature_names), or None."""
    import pandas as pd
    import scipy.sparse as sp

    # A DataFrame has no .dtype and a sparse matrix breaks np.asarray: either
    # would fail the whole /api/introspect (Spatial-Mux-seq protein is a
    # DataFrame, its gene-activity matrices are CSR).
    is_frame = isinstance(mat, pd.DataFrame)
    is_sparse = sp.issparse(mat)
    shape = list(mat.shape)
    dropped = []
    if is_frame:
        # Only the numeric / bool columns are what the writers keep (a
        # categorical 'fov' would fail the float32 cast mid-ingest); the
        # frame is flagged so the candidate lists can leave it out.
        from backend.multiomics import numeric_frame
        mat, dropped = numeric_frame(mat)
        dtypes = list(mat.dtypes)
        try:
            dtype = str(np.result_type(*dtypes)) if dtypes else ("object" if dropped else "float32")
        except TypeError:
            dtype = "object"
    else:
        dtype = str(mat.dtype)
    out = {
        "name": key,
        "shape": shape,
        "dtype": dtype,
        "ndim": int(len(shape)),
        "sparse": bool(is_sparse),
    }
    if is_frame:
        out["numeric"] = not dropped
        if dropped:
            out["non_numeric_columns"] = dropped
    if is_sparse:
        out["nnz"] = int(mat.nnz)
    if is_frame and mat.shape[1] <= OBSM_MAX_CHANNELS:
        out["channel_names"] = [str(c) for c in mat.columns]
        out["channel_names_source"] = "columns"
    elif not is_frame and channel_names and channel_names[0] and len(shape) == 2 \
            and len(channel_names[0]) == shape[1] <= OBSM_MAX_CHANNELS:
        out["channel_names"] = list(channel_names[0])
        out["channel_names_source"] = channel_names[1]
    if out["ndim"] != 2:
        return out
    wide = mat.shape[1] > _OBSM_MINMAX_MAX_COLS
    try:
        if is_sparse and wide:
            # The scalar range straight from the stored values plus the
            # implicit zeros — no 48k-column reduction that nobody reads.
            mn = mx = np.asarray(mat.data, dtype=float)
            if mat.nnz < mat.shape[0] * mat.shape[1]:
                mn = mx = np.append(mn, 0.0)
        elif is_sparse:
            csc = mat.tocsc()
            mn = csc.min(axis=0).toarray().ravel()
            mx = csc.max(axis=0).toarray().ravel()
        else:
            # A wide float matrix is read where it lies: a cast to float64
            # would be a second copy of it (f32) just for one scalar range.
            arr = (mat.to_numpy(dtype=float) if is_frame
                   else mat if wide and isinstance(mat, np.ndarray) and mat.dtype.kind == "f"
                   else np.asarray(mat, dtype=float))
            axis = None if wide else 0
            # nanmin/nanmax so partial-NaN matrices (e.g. a UMAP that only
            # covers a subset of cells) don't poison the JSON with NaN
            # tokens that browsers reject.
            mn = np.nanmin(arr, axis=axis) if arr.size else arr.min(axis=axis)
            mx = np.nanmax(arr, axis=axis) if arr.size else arr.max(axis=axis)
        if wide:
            out["min_all"] = _safe_float(np.nanmin(mn)) if mn.size else None
            out["max_all"] = _safe_float(np.nanmax(mx)) if mx.size else None
        else:
            # If a column is entirely NaN, _safe_float will swap NaN → None.
            out["min"] = [_safe_float(v) for v in mn.tolist()]
            out["max"] = [_safe_float(v) for v in mx.tolist()]
    except Exception:
        pass
    if mat.ndim == 2 and mat.shape[1] in (2, 3):
        # A point-cloud preview only makes sense for something the inspector
        # can actually plot as x/y(/z) — 2 or 3 columns.
        preview = _obsm_point_preview(mat, mat.ndim)
        if preview:
            out["preview"] = preview
    elif mat.ndim == 2 and mat.shape[1] > 3:
        # Wider matrices (dense channel stacks, e.g. a stain panel) get a
        # bounded matrix HEAD instead — real leading rows/channels. Columns
        # are labelled only with names the file itself holds (a stain panel
        # in uns, say); otherwise they are left unlabeled rather than invented
        # (the wizard's own "Channel names" field is where the user supplies
        # them later).
        head = _matrix_head(mat, row_labels=obs_names,
                            col_labels=out.get("channel_names") if not is_frame else None)
        if head:
            out["preview"] = {"kind": "matrix", "head": head}
    return out


def _numeric_obsm(desc):
    """A described obsm whose values are numbers (bool counts: the writers cast
    it). A DataFrame's own check is in the row, "numeric"."""
    if "numeric" in desc:
        return bool(desc["numeric"])
    try:
        return np.dtype(desc["dtype"]).kind in "biuf"
    except TypeError:
        return False


def _safe_float(v):
    """Return v as a JSON-safe float (None for NaN / ±Inf)."""
    try:
        f = float(v)
        if not np.isfinite(f):
            return None
        return f
    except (TypeError, ValueError):
        return None


def _modality_candidates(a, obsm_descs, X_desc):
    """Every matrix that could be a named modality: X, raw, each layer, and
    each 2-D obsm that is a feature matrix — a DataFrame, a sparse matrix or
    more than 3 columns — but not the spatial coordinates or an embedding
    (X_pca_RNA has 30 columns and is not one).
    uns['modalities'] pre-fills name/kind/mark and can list anything,
    including a 3-antibody panel the column rule would miss."""
    import pandas as pd
    import scipy.sparse as sp
    from backend.multiomics import (declared_modalities, guess_kind,
                                    is_embedding_key, normalise_kind,
                                    obsm_feature_names)

    declared = {d["source"]: d for d in declared_modalities(a.uns)}

    def row(source, n_features, dtype, sparse, names_ok, fallback_name, names_src=None):
        d = declared.get(source)
        if d:
            suggested = {"name": d["name"], "kind": d["kind"], "mark": d["mark"]}
        else:
            kind, mark = (("rna", None) if source in ("X", "raw")
                          else guess_kind(fallback_name))
            if source.startswith("layers/") and kind == "other":
                kind = "rna"
            kind, mark = normalise_kind(kind, mark)
            suggested = {"name": fallback_name, "kind": kind, "mark": mark}
        return {"source": source, "n_features": int(n_features), "dtype": str(dtype),
                "sparse": bool(sparse), "feature_names_available": bool(names_ok),
                "feature_names_source": names_src, "declared": bool(d),
                "suggested": suggested}

    out = [row("X", a.n_vars, X_desc.get("dtype"), X_desc.get("sparse"), True, "RNA", "var")]
    if a.raw is not None:
        out.append(row("raw", a.raw.n_vars, a.raw.X.dtype, sp.issparse(a.raw.X),
                       True, "RNA (raw)", "raw.var"))
    for k, m in a.layers.items():
        out.append(row(f"layers/{k}", m.shape[1], m.dtype, sp.issparse(m), True, str(k), "var"))
    for d in obsm_descs:
        if d["ndim"] != 2:
            continue
        k = d["name"]
        src = f"obsm/{k}"
        low = k.lower()
        feature_like = (d.get("sparse") or d["shape"][1] > 3
                        or isinstance(a.obsm[k], pd.DataFrame))
        spatial_like = "spatial" in low or "coord" in low
        if src not in declared and (not feature_like or spatial_like or is_embedding_key(k)
                                    or d.get("numeric") is False):
            continue
        try:
            names, names_src = obsm_feature_names(a, k, declared.get(src))
        except Exception:
            names, names_src = None, None
        # A modality starts from the matrix's key, without X_: what the file
        # calls it, never a generic word and never a guess at what it holds.
        pretty = k[2:] if k.startswith("X_") else k
        # A declared frame with a categorical column: convert keeps only the
        # numeric columns, so count those.
        n_feat = len(names) if names_src == "columns" else d["shape"][1]
        out.append(row(src, n_feat, d["dtype"], d.get("sparse"),
                       names is not None, pretty, names_src))
    return out


def _describe_layer(key, mat, var_names=None, obs_names=None):
    import scipy.sparse as sp
    is_sparse = sp.issparse(mat)
    out = {
        "name": key,
        "shape": list(mat.shape),
        "dtype": str(mat.dtype),
        "sparse": is_sparse,
    }
    # Same bounded sample `_describe_X` draws for its counts heuristic, reused
    # here so the gene-source comparison can preview every layer, not only X.
    try:
        sample = _sample_matrix_values(mat)
        preview = _histogram_preview(sample) if sample.size else None
        preview = _correct_sparse_zero_fraction(preview, mat, is_sparse)
        if preview:
            head = _matrix_head(mat, row_labels=obs_names, col_labels=var_names)
            if head:
                preview["head"] = head
            out["preview"] = preview
            out["looks_like_counts"] = bool(
                preview["looks_integral"] and preview["max"] is not None and preview["max"] >= 1
                and preview["negative_fraction"] == 0
            )
    except Exception:
        pass
    _add_value_kind(out, mat)
    return out


def _add_value_kind(desc: dict, mat) -> None:
    """What the matrix holds — counts, CP10K / CPM, log1p of either, or scaled
    values — read off a sample of whole cells (backend/expression.py), for the
    wizard to prefill and the person to confirm. Absent when it cannot be read."""
    try:
        from backend.expression import detect_matrix
        desc["value_kind"] = detect_matrix(mat)
    except Exception:
        pass


def _coerce_polys_container(polys):
    """Normalize whatever ``uns.spatial[<sid>][<key>]`` returned into a flat
    iterable of polygon-like items, or ``None`` if it doesn't look like one.

    AnnData round-trips ``list[ndarray]`` as either a Python list (preferred)
    or a numpy object/3-D ndarray (when all polygons share a vertex count).
    Dicts (``sid -> arr``) are also accepted.
    """
    if polys is None:
        return None
    if isinstance(polys, dict):
        polys = list(polys.values())
    if isinstance(polys, (list, tuple)):
        return polys if len(polys) > 0 else None
    if isinstance(polys, np.ndarray):
        # 3-D dense (n_polys, n_verts, 2) — split along axis 0
        if polys.ndim == 3 and polys.shape[-1] == 2 and polys.shape[0] > 0:
            return [polys[i] for i in range(polys.shape[0])]
        # 1-D object array — each entry is a polygon
        if polys.ndim == 1 and polys.dtype == object and polys.size > 0:
            return [polys[i] for i in range(polys.size)]
    return None


def _detect_boundaries_in_uns(a):
    """Return list of (section_id, key, polys_list) for in-h5ad polygon stores.

    Looks at ``adata.uns['spatial'][<sid>][<key>]`` where ``<key>`` is one of
    ``"boundaries"``, ``"polygons"``, ``"segmentations"``. Polygons may be a
    list/tuple/ndarray of 2-column ndarrays, or a dict whose values are such
    arrays. All exceptions are swallowed — boundary detection must never
    break introspection of an otherwise-valid h5ad.
    """
    out = []
    try:
        spatial = a.uns.get("spatial", {})
        if not isinstance(spatial, dict):
            return out
        for sid, sd in spatial.items():
            if not isinstance(sd, dict):
                continue
            for key in ("boundaries", "polygons", "segmentations"):
                polys = _coerce_polys_container(sd.get(key))
                if polys is None:
                    continue
                out.append((str(sid), key, polys))
                break  # one key per section
    except Exception:
        pass
    return out


def _detect_boundaries_in_obsm(a):
    """Return a placeholder descriptor if ``adata.obsm['boundaries']`` exists.

    The exact in-obsm layout (ragged sparse) is rare and undefined enough that
    we only surface its presence here — the converter must handle the heavy
    lifting if it ever decides to process such a matrix.
    """
    try:
        if "boundaries" in a.obsm:
            mat = a.obsm["boundaries"]
            return {"obsm_key": "boundaries",
                    "shape": list(getattr(mat, "shape", []))}
    except Exception:
        pass
    return None


def _summarize_boundary_candidates(a):
    """Return the JSON-serializable list for the introspect output."""
    out = []
    try:
        # 1) per-section uns.spatial[s].(boundaries|polygons|segmentations)
        uns_hits = _detect_boundaries_in_uns(a)
        # Group hits by key name (boundaries/polygons/segmentations) so the
        # UI sees one row per source rather than one per section.
        by_key = {}
        for sid, key, polys in uns_hits:
            entry = by_key.setdefault(key, {
                "source": f"uns.spatial.<section_id>.{key}",
                "key": key,
                "sections": [],
                "n_polys_total": 0,
                "_vertex_counts": [],
            })
            n_here = 0
            for p in polys:
                try:
                    arr = np.asarray(p)
                    if arr.ndim == 2 and arr.shape[1] == 2 and arr.shape[0] >= 3:
                        n_here += 1
                        entry["_vertex_counts"].append(int(arr.shape[0]))
                except Exception:
                    continue
            entry["sections"].append({"section_id": sid, "n_polys": n_here})
            entry["n_polys_total"] += n_here

        for key, e in by_key.items():
            verts = e.pop("_vertex_counts")
            sections = e.pop("sections")
            out.append({
                "source": e["source"],
                "key": key,
                "n_sections_with_boundaries": len(sections),
                "section_ids": [s["section_id"] for s in sections],
                "n_polys_total": int(e["n_polys_total"]),
                "vertices_per_poly_p50": (int(np.median(verts)) if verts else 0),
                "vertices_per_poly_min": (int(np.min(verts)) if verts else 0),
                "vertices_per_poly_max": (int(np.max(verts)) if verts else 0),
            })

        # 2) obsm['boundaries'] — flag as TODO; loader currently doesn't process
        obsm_hit = _detect_boundaries_in_obsm(a)
        if obsm_hit is not None:
            out.append({
                "source": "obsm.boundaries",
                "key": "obsm",
                "shape": obsm_hit["shape"],
                "todo": "ragged obsm boundaries not yet supported by converter",
            })
    except Exception:
        pass
    return out


# ---------------------------------------------------------------------------
# Image-pyramid / segmentation-polygon candidates
#
# Both detectors take the FILE PATH, not the loaded AnnData. introspect()
# already pays for reading the whole object below, and a single full-res
# image inside uns/spatial/<sid>/images can be gigabytes on its own —
# these read dataset headers and one small offsets array, never a pixel.
# Exceptions are swallowed exactly like the boundary detectors above:
# detection must never break introspection of an otherwise-valid h5ad.
# ---------------------------------------------------------------------------

# `lowres` is a stored preview of `hires`, not a layer of its own; the
# pyramid builder derives every downsampled level itself.
_IMAGE_SKIP_KEYS = ("lowres",)


def _h5_value(node):
    """A JSON-safe scalar / list out of an h5py dataset, or None."""
    try:
        v = node[()]
    except Exception:
        return None
    if isinstance(v, bytes):
        return v.decode("utf-8", "replace")
    if isinstance(v, np.ndarray):
        return [_safe_float(x) for x in v.ravel().tolist()] if v.size else None
    if isinstance(v, (bool, np.bool_)):
        return bool(v)
    if isinstance(v, (int, float, np.integer, np.floating)):
        return _safe_float(v)
    return str(v)


def _summarize_image_candidates(h5ad_path):
    """One row per ``uns/spatial/<sid>/images/<key>`` array in the file.

    ``scalef`` is that image's stored size relative to the full-resolution
    canvas (``tissue_<key>_scalef`` or ``<key>_scalef`` in ``scalefactors``);
    1.0 means the image IS the canvas, which is what the pyramid's world
    coordinates assume. ``display_range`` is the linear window a single-channel
    image has to be viewed through (``metadata/<key>_display_range``), as
    [lo, hi].
    """
    out = []
    try:
        import h5py

        with h5py.File(h5ad_path, "r") as f:
            spatial = f.get("uns/spatial")
            if not isinstance(spatial, h5py.Group):
                return out
            for sid in spatial:
                sd = spatial.get(sid)
                if not isinstance(sd, h5py.Group):
                    continue
                imgs = sd.get("images")
                if not isinstance(imgs, h5py.Group):
                    continue
                scalef = sd.get("scalefactors")
                metadata = sd.get("metadata")
                for key in imgs:
                    if key in _IMAGE_SKIP_KEYS:
                        continue
                    d = imgs.get(key)
                    if not isinstance(d, h5py.Dataset) or d.ndim not in (2, 3):
                        continue
                    sf = None
                    if isinstance(scalef, h5py.Group):
                        for cand in (f"tissue_{key}_scalef", f"{key}_scalef"):
                            if cand in scalef:
                                sf = _h5_value(scalef[cand])
                                break
                    dr = None
                    if isinstance(metadata, h5py.Group):
                        cand = f"{key}_display_range"
                        if cand in metadata:
                            dr = _h5_value(metadata[cand])
                    out.append({
                        "source": f"uns.spatial.{sid}.images.{key}",
                        "section_id": str(sid),
                        "key": str(key),
                        "shape": [int(v) for v in d.shape],
                        "dtype": str(d.dtype),
                        "chunks": ([int(v) for v in d.chunks] if d.chunks else None),
                        "scalef": sf,
                        "display_range": dr,
                    })
    except Exception:
        pass
    return out


def _summarize_polygon_candidates(h5ad_path):
    """One row per ``uns/polygons/<kind>/{coords,offsets}`` store.

    Only ``offsets`` is read; ``coords``, one pair per vertex, stays on disk.
    ``n_parts``, where present, is deliberately ignored — it is informational,
    not a ring delimiter (each obs run is exactly one contour). The per-polygon
    vertex percentiles are over NON-EMPTY runs, because a store can carry many
    empty ones.
    """
    out = []
    try:
        import h5py

        with h5py.File(h5ad_path, "r") as f:
            polys = f.get("uns/polygons")
            if not isinstance(polys, h5py.Group):
                return out
            for kind in polys:
                g = polys.get(kind)
                if not isinstance(g, h5py.Group):
                    continue
                coords, offsets = g.get("coords"), g.get("offsets")
                if not isinstance(coords, h5py.Dataset) or not isinstance(offsets, h5py.Dataset):
                    continue
                if coords.ndim != 2 or coords.shape[1] != 2 or offsets.ndim != 1:
                    continue
                off = np.asarray(offsets[:], dtype=np.int64)
                if off.size < 2:
                    continue
                lens = np.diff(off)
                nz = lens[lens > 0]
                out.append({
                    "source": f"uns.polygons.{kind}",
                    "kind": str(kind),
                    "n_rows": int(off.size - 1),
                    "n_vertices": int(coords.shape[0]),
                    "verts_per_poly_p50": (int(np.median(nz)) if nz.size else 0),
                    "verts_per_poly_max": (int(nz.max()) if nz.size else 0),
                    "n_empty": int((lens <= 0).sum()),
                    "dtype": str(coords.dtype),
                })
    except Exception:
        pass
    return out


def _summarize_uns_preview(h5ad_path):
    """One bounded preview entry per top-level ``.uns`` key — the Wizard's
    own read-only "review the whole `.uns` metadata container" card (Units
    field, wizardFieldRegistry.js) needs a type-appropriate, bounded preview
    for EVERY key (scalars, short/long lists, dicts, arrays, images), not
    just the plain scalars ``uns_scalars`` captures elsewhere in this file
    for an unrelated purpose (the Units default).

    Reuses backend/adata_model.py's OWN ``_describe_uns_entry_h5`` — the
    exact function the "AnnData contents" explorer already uses to preview
    ``.uns`` for an already-converted dataset — rather than inventing a
    second, incompatible convention here. The import is deferred (inside
    this function, not at module load time) because adata_model.py itself
    imports ``_safe_float`` FROM this module at ITS OWN top level; importing
    the other direction there too would be circular. Read straight from the
    file with h5py (never via the already-loaded AnnData object) so an
    array/image-like value's real data is never densified or sent — only
    its shape/dtype, the same "never densify" rule the rest of this file's
    own bounded previews already follow.
    """
    from backend.adata_model import _describe_uns_entry_h5

    out = []
    try:
        import h5py

        with h5py.File(h5ad_path, "r") as f:
            uns = f.get("uns")
            if not isinstance(uns, h5py.Group):
                return out
            for key in uns:
                node = uns.get(key)
                if node is None:
                    continue
                try:
                    out.append(_describe_uns_entry_h5(str(key), node))
                except Exception:
                    # An honest "we cannot preview this" beats a silent drop
                    # or a crash — the key still gets a row, just an
                    # unsupported one, never a fabricated value.
                    out.append({"name": str(key), "kind": "unsupported",
                                "preview": {"type": type(node).__name__}})
    except Exception:
        pass
    return out


def _correct_sparse_zero_fraction(preview, mat, is_sparse):
    """`_histogram_preview`'s zero_fraction is computed from the bounded
    SAMPLE it was handed — for a sparse matrix that sample is `mat.data`,
    i.e. only the STORED (in general nonzero) entries, so it structurally
    cannot see the unstored zeros that make up the matrix's real sparsity.
    Overwrite it here with the true value from the matrix's own shape and
    nnz (already known, no extra I/O), the same correction
    backend/adata_model.py's stats path applies. The histogram BINS
    themselves are deliberately left as-is: a distribution of only the
    stored/nonzero values is the informative view for sparse expression
    data — a single dominant zero bar would tell the user nothing a
    separate zero_fraction number doesn't already say better."""
    if not preview or not is_sparse:
        return preview
    total = mat.shape[0] * mat.shape[1]
    if total:
        preview["zero_fraction"] = 1.0 - (mat.nnz / total)
    return preview


def _describe_X(X, var_names=None, obs_names=None):
    import scipy.sparse as sp
    is_sparse = sp.issparse(X)
    out = {
        "dtype": str(X.dtype),
        "sparse": bool(is_sparse),
        "shape": list(X.shape),
    }
    # Sample first 50k nonzeros (sparse) / 1k rows (dense) to decide
    # counts-vs-normalized. Shared with _describe_layer via
    # _sample_matrix_values so the two heuristics can never drift apart.
    data = _sample_matrix_values(X)
    if data.size:
        is_integral = np.issubdtype(data.dtype, np.integer) or np.allclose(
            data, np.round(data), atol=1e-6
        )
        out["looks_like_counts"] = bool(is_integral and float(data.max()) >= 1)
        out["min"] = float(np.min(data))
        out["max"] = float(np.max(data))
        # The same bounded sample above, summarized as a small histogram
        # for the wizard's gene-source comparison. It does not change
        # looks_like_counts/min/max above, which other callers depend on.
        preview = _histogram_preview(data)
        preview = _correct_sparse_zero_fraction(preview, X, is_sparse)
        if preview:
            head = _matrix_head(X, row_labels=obs_names, col_labels=var_names)
            if head:
                preview["head"] = head
            out["preview"] = preview
    else:
        out["looks_like_counts"] = False
    if is_sparse:
        out["nnz"] = int(X.nnz)
    _add_value_kind(out, X)
    return out


# ---------------------------------------------------------------------------
# Top-level
# ---------------------------------------------------------------------------

def _describe_pairwise_and_varm(a):
    """Name/shape listing of .raw, .varm, .obsp and .varp.

    Deliberately shallow: the wizard ("PointillViz interpretation" rows, the
    .raw.X gene source) only needs to know WHICH entries exist, never their
    values.
    """
    def _shape(m):
        return [int(x) for x in getattr(m, "shape", ())]

    def _entries(mapping):
        out = []
        try:
            for k in mapping.keys():
                out.append({"name": str(k), "shape": _shape(mapping[k])})
        except Exception:
            pass
        return out

    raw = {"present": False, "n_vars": 0, "var_columns": []}
    try:
        if a.raw is not None:
            import scipy.sparse as sp
            raw = {"present": True, "n_vars": int(a.raw.n_vars),
                   "shape": _shape(a.raw.X),
                   "dtype": str(getattr(a.raw.X, "dtype", "")),
                   "sparse": bool(sp.issparse(a.raw.X)),
                   "var_columns": [str(c) for c in a.raw.var.columns]}
    except Exception:
        pass
    return raw, _entries(a.varm), _entries(a.obsp), _entries(a.varp)


def introspect(h5ad_path):
    """Return a JSON-serializable dict describing the h5ad."""
    import anndata as ad

    a = ad.read_h5ad(h5ad_path, backed=None)
    n_cells, n_genes = a.shape

    # var
    var_names = list(map(str, a.var_names))
    var_columns = [_describe_var_column(c, a.var[c]) for c in a.var.columns]

    # obs
    obs_descs = [_describe_obs_column(c, a.obs[c]) for c in a.obs.columns]
    # Bounded to MATRIX_SAMPLE_ROWS real names, for the X/layers/dense-obsm
    # matrix-head previews below — never the full obs_names array.
    obs_names_head = list(map(str, a.obs_names[:MATRIX_SAMPLE_ROWS]))

    # obsm
    obsm_descs = []
    for k, m in a.obsm.items():
        obsm_descs.append(_describe_obsm(k, m, obs_names=obs_names_head,
                                         channel_names=_obsm_names_in_file(a, k, m)))

    # layers
    layer_descs = []
    for k, m in a.layers.items():
        layer_descs.append(_describe_layer(k, m, var_names=var_names, obs_names=obs_names_head))

    # X
    X_desc = _describe_X(a.X, var_names=var_names, obs_names=obs_names_head)

    # uns: only scalars / small lists
    uns_keys = list(a.uns.keys())
    uns_scalars = {}
    for k in uns_keys:
        v = a.uns[k]
        if isinstance(v, (str, int, float, bool)):
            uns_scalars[k] = v
        elif isinstance(v, (list, tuple)) and len(v) < 64 and all(
            isinstance(x, (str, int, float, bool)) for x in v
        ):
            uns_scalars[k] = list(v)

    # Spatial / embedding / dense candidates
    spatial_candidates = []
    embedding_candidates = []
    dense_candidates = []
    for d in obsm_descs:
        if d["ndim"] != 2 or d.get("numeric") is False:
            continue        # a frame with a categorical column is no matrix
        n, k = d["shape"]
        if k == 2 and ("spatial" in d["name"].lower() or "coord" in d["name"].lower()):
            spatial_candidates.append({"obsm_key": d["name"], "ndim": 2})
        elif k == 3 and "spatial" in d["name"].lower():
            spatial_candidates.append({"obsm_key": d["name"], "ndim": 3})
        elif k in (2, 3) and any(
            tok in d["name"].lower() for tok in ("umap", "tsne", "pca", "embed")
        ):
            embedding_candidates.append({"obsm_key": d["name"], "ndim": k})
        elif k in (2, 3):
            # ambiguous 2- or 3-col matrix — list as both embedding & spatial.
            # (A 1-column matrix, e.g. a pseudotime, is neither: the converter
            # writes embeddings from two columns and would fail on it.)
            embedding_candidates.append({"obsm_key": d["name"], "ndim": k})
            spatial_candidates.append({"obsm_key": d["name"], "ndim": k})
        # Every numeric matrix in range can be imported as channels, whatever
        # else it is also offered as; only the OBSM_TICKED_* range is ticked
        # unasked, so coordinates and a 30k-column matrix (n x k x 4 bytes in
        # the dense writer) wait to be asked for. Wider than OBSM_MAX_CHANNELS
        # (a 48k-gene activity score) it is a modality candidate only.
        if OBSM_MIN_CHANNELS <= k <= OBSM_MAX_CHANNELS and _numeric_obsm(d):
            # Left empty, convert takes the names from the file (null source = ch_i).
            dense_candidates.append({"obsm_key": d["name"], "n_channels": k,
                                     "channel_names_source": d.get("channel_names_source"),
                                     "label": OBSM_DEFAULT_LABEL,
                                     "checked": OBSM_TICKED_MIN <= k <= OBSM_TICKED_MAX})

    spatial_mode = "none"
    if any(c["ndim"] == 3 for c in spatial_candidates):
        spatial_mode = "3d"
    elif spatial_candidates:
        spatial_mode = "2d"

    # Boundary candidates. Always returns a list — empty if none.
    boundaries_candidates = _summarize_boundary_candidates(a)

    # Image-pyramid / polygon-tile candidates. Read from the PATH with h5py,
    # never from `a` — see the detectors above.
    images_candidates = _summarize_image_candidates(h5ad_path)
    polygon_candidates = _summarize_polygon_candidates(h5ad_path)
    uns_preview = _summarize_uns_preview(h5ad_path)
    raw_desc, varm_descs, obsp_descs, varp_descs = _describe_pairwise_and_varm(a)
    if raw_desc.get("present"):
        _add_value_kind(raw_desc, a.raw.X)

    # Named-modality candidates (multi-omics). Never allowed to break
    # introspection of an otherwise-valid h5ad.
    try:
        modality_candidates = _modality_candidates(a, obsm_descs, X_desc)
    except Exception:
        modality_candidates = []

    return {
        "path": os.path.abspath(h5ad_path),
        "n_cells": int(n_cells),
        "n_genes": int(n_genes),
        "X": X_desc,
        "obs": obs_descs,
        "var": var_names,
        "var_columns": var_columns,
        "obsm": obsm_descs,
        "layers": layer_descs,
        "uns_keys": uns_keys,
        "uns_scalars": uns_scalars,
        # Bounded, type-appropriate preview for EVERY top-level .uns key;
        # uns_keys/uns_scalars above are separate and read by other code
        # (the Units default). Organism, tissue and modality are the user's
        # to type: nothing fills them from uns.
        "uns_preview": uns_preview,
        "spatial_mode": spatial_mode,
        "spatial_candidates": spatial_candidates,
        "embedding_candidates": embedding_candidates,
        "dense_matrix_candidates": dense_candidates,
        "boundaries_candidates": boundaries_candidates,
        # Key names are the wizard/convert contract — the asymmetric
        # plural is deliberate, don't "fix" it.
        "images_candidates": images_candidates,
        "polygon_candidates": polygon_candidates,
        "modality_candidates": modality_candidates,
        # Content listing for the wizard ("PointillViz interpretation", gene source).
        "raw": raw_desc,
        "varm": varm_descs,
        "obsp": obsp_descs,
        "varp": varp_descs,
    }


def main():
    p = argparse.ArgumentParser(description="Introspect an .h5ad file")
    p.add_argument("h5ad", help="Path to .h5ad")
    p.add_argument("--out", default=None, help="Write JSON output to this path (default stdout)")
    args = p.parse_args()
    desc = introspect(args.h5ad)
    s = json.dumps(desc, indent=2)
    if args.out:
        with open(args.out, "w") as f:
            f.write(s)
        print(f"Wrote {args.out}")
    else:
        print(s)


if __name__ == "__main__":
    main()
