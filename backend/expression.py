"""The one scale every statistic in PointillViz reads gene expression on.

    log1p(CP10K): each cell scaled to 10,000 counts, then log1p
                  — Scanpy's normalize_total(target_sum=1e4) followed by log1p.

Differential expression, Moran's I and the similar-gene search, Cell
Communication, the UMAP community markers, the region summary, multi-omics RNA
and the pathway score all compute it the same way (diffexp._read_gene,
_total_counts, _size_factors). This module records WHAT a dataset stores, so
that whatever arrived — raw counts, a matrix the import normalised, or one that
was already normalised in the file — ends up on that same scale:

  meta.genes.values = {
    "kind":       "counts" | "cp10k" | "log1p_cp10k" | "log1p_counts" | "scaled",
    "target_sum": for the cp10k kinds, the per-cell total the values were
                  normalised to (10,000 for CP10K, 1,000,000 for CPM, or the
                  median measured when it is neither),
    "log_base":   for the log kinds, "e" (log1p) or 2 (log2(x + 1)),
    "origin":     "file" (the matrix arrived like this) or "import" (the
                  converter's own CP10K / log1p made it),
  }

How each kind reaches the scale:
  counts         x -> log1p(x * 1e4 / the cell's total counts)
  cp10k          already per-cell normalised: the same formula on the stored
                 values only rescales them (a cell's total is the target sum)
  log1p_cp10k    undo the log, then as cp10k
  log1p_counts   undo the log, then as counts
  scaled         z-scores, residuals: negative values, no zeros that mean "not
                 expressed" — there is no way back to expression, and every
                 analysis that needs it refuses with a sentence (require_expression)

A matrix normalised in the file also carries meta.genes.transform (and the gene
index's) = {cp10k, log1p, target_sum?, log_base?, in_file: true}: the record
the converter writes when IT normalises, so every reader that undoes a stored
log1p or skips the totals column of CP10K values handles it the same way.

detect_* decide the kind from the data — at import, to prefill the wizard's
choice; and for a converted dataset without the record
(scripts/record_value_kind.py).
"""

from __future__ import annotations

import base64
import json
import os
import threading
from collections import OrderedDict

import numpy as np

KINDS = ("counts", "cp10k", "log1p_cp10k", "log1p_counts", "scaled")
TARGET_SUM = 1e4
#: Per-cell totals that agree within this coefficient of variation are "the
#: same total": a normalised matrix (float32 rounding keeps it well below).
CONSTANT_CV = 0.01
#: The largest stored value a log-scale matrix plausibly holds (log1p of a
#: CPM of 1e12 is 27.6); beyond it a matrix is not on a log scale.
LOG_MAX = 30.0
#: Rows (cells) a detection reads from an in-memory matrix.
SAMPLE_ROWS = 2000
#: Values that are whole numbers in at least this share are counts with a few
#: corrections (a stray fraction, ambient-RNA adjusted cells), not normalised.
MOSTLY_INTEGRAL = 0.99
#: Scaled values (z-scores, residuals) are negative wherever a gene is below
#: its mean — mostly; a few negatives in a matrix of counts are glitches, which
#: the import's transform counts as zeros.
SCALED_NEGATIVE_SHARE = 0.25

LABELS = {
    "counts": "Raw counts",
    "cp10k": "Normalised (CP10K, CPM…)",
    "log1p_cp10k": "Log-normalised (log1p of CP10K, CPM…)",
    "log1p_counts": "Log of raw counts",
    "scaled": "Scaled or residuals",
}


# ===========================================================================
# What a dataset stores
# ===========================================================================
def values_of(meta: dict) -> dict:
    """meta.genes.values, completed. A dataset without the field is read from
    its transform: the import's CP10K / log1p made those values; without one,
    the values are counts."""
    g = (meta or {}).get("genes") or {}
    v = g.get("values")
    if isinstance(v, dict) and v.get("kind") in KINDS:
        out = {"kind": v["kind"], "origin": v.get("origin") or "file"}
        if "cp10k" in out["kind"]:
            out["target_sum"] = float(v.get("target_sum") or TARGET_SUM)
        if out["kind"].startswith("log1p"):
            out["log_base"] = 2 if v.get("log_base") in (2, "2") else "e"
        return out
    tr = g.get("transform") or {}
    if tr.get("cp10k") or tr.get("log1p"):
        kind = ("log1p_cp10k" if tr.get("cp10k") and tr.get("log1p")
                else "cp10k" if tr.get("cp10k") else "log1p_counts")
        out = {"kind": kind, "origin": "file" if tr.get("in_file") else "import"}
        if tr.get("cp10k"):
            out["target_sum"] = float(tr.get("target_sum") or TARGET_SUM)
        if tr.get("log1p"):
            out["log_base"] = 2 if tr.get("log_base") in (2, "2") else "e"
        return out
    return {"kind": "counts", "origin": "file"}


def has_expression(meta: dict) -> bool:
    return values_of(meta)["kind"] != "scaled"


def require_expression(meta: dict, what: str = "This analysis") -> None:
    """Refuse, with a sentence, an analysis that needs expression values on a
    matrix that holds none (scaled values, residuals)."""
    if has_expression(meta):
        return
    from backend.diffexp import DiffExpError
    raise DiffExpError(
        "scaled_values",
        f"{what} needs expression values — counts, or counts normalised to "
        "CP10K / CPM, logged or not. This dataset stores scaled values "
        "(z-scores or residuals), which cannot be taken back to expression. "
        "Import a counts matrix (often .raw.X or a 'counts' layer) instead.")


def transform_record(values: dict) -> dict | None:
    """The gene transform record a matrix normalised IN THE FILE carries, so the
    readers that undo a stored log1p (and skip the totals column of CP10K
    values) treat it as they treat the import's own; None for counts and
    scaled values."""
    kind = values.get("kind")
    if kind not in ("cp10k", "log1p_cp10k", "log1p_counts"):
        return None
    tr = {"cp10k": "cp10k" in kind, "log1p": kind.startswith("log1p"), "in_file": True}
    if tr["cp10k"]:
        tr["target_sum"] = float(values.get("target_sum") or TARGET_SUM)
    if tr["log1p"] and values.get("log_base") in (2, "2"):
        tr["log_base"] = 2
    return tr


def linear_of(val: np.ndarray, transform: dict | None) -> np.ndarray:
    """Stored values back on the linear scale (counts, or CP10K / CPM)."""
    tr = transform or {}
    if not tr.get("log1p"):
        return val
    if tr.get("log_base") in (2, "2"):
        return np.exp2(val) - 1.0
    return np.expm1(val)


def stored_of(val: np.ndarray, transform: dict | None) -> np.ndarray:
    """Linear values back to what the matrix stores: the inverse of linear_of."""
    tr = transform or {}
    if not tr.get("log1p"):
        return val
    if tr.get("log_base") in (2, "2"):
        return np.log2(val + 1.0)
    return np.log1p(val)


# ===========================================================================
# Detection
# ===========================================================================
def _cv(x: np.ndarray) -> float:
    x = x[np.isfinite(x) & (x > 0)]
    if x.size < 3:
        return float("inf")
    m = float(np.mean(x))
    return float(np.std(x) / m) if m > 0 else float("inf")


def _round_target(t: float) -> float:
    for ref in (1e4, 1e6, 1e5, 1e3):
        if abs(t - ref) <= 0.01 * ref:
            return ref
    return float(f"{t:.3g}")


def _whole(v: np.ndarray) -> np.ndarray:
    return np.abs(v - np.round(v)) <= 1e-4 * np.maximum(1.0, np.abs(v))


def _integral(v: np.ndarray) -> bool:
    return bool(v.size == 0 or np.all(_whole(v)))


def classify(row_sums: dict, values: np.ndarray) -> dict:
    """The kind of a matrix from (a) a sample of its non-zero values and (b) the
    per-cell totals of those cells under each reading of the values:
    row_sums = {"raw": Σv, "e": Σexpm1(v), "2": Σ(2^v − 1)} (arrays over the
    same sampled cells; "e"/"2" may be None when the values are too large to
    be logs).

    {kind, target_sum?, log_base?, confident, evidence}. `confident` is False
    when no reading gives every cell the same total and the values are not
    (mostly) whole numbers: a normalised matrix whose genes were cut afterwards
    looks like that, and so do linear measurements that are not counts (protein
    intensities); the guess is then a log scale for small values, else counts,
    and the person is asked."""
    v = np.asarray(values, dtype=np.float64)
    v = v[np.isfinite(v)]
    ev = {"n_values": int(v.size), "min": float(v.min()) if v.size else 0.0,
          "max": float(v.max()) if v.size else 0.0}
    if v.size == 0:
        return {"kind": "counts", "confident": False, "evidence": ev}
    neg = v < -1e-6
    if neg.any():
        ev["negative_share"] = round(float(neg.mean()), 5)
        if ev["negative_share"] >= SCALED_NEGATIVE_SHARE:
            return {"kind": "scaled", "confident": True, "evidence": ev}
        v = v[~neg]
    if _integral(v) and float(v.max()) >= 1:
        return {"kind": "counts", "confident": True, "evidence": ev}
    cvs = {k: _cv(np.asarray(s, dtype=np.float64)) if s is not None else float("inf")
           for k, s in row_sums.items()}
    ev["cv"] = {k: (round(c, 5) if np.isfinite(c) else None) for k, c in cvs.items()}
    med = lambda k: float(np.median(np.asarray(row_sums[k], dtype=np.float64)[np.asarray(row_sums[k]) > 0]))
    logs_ok = float(v.max()) <= LOG_MAX
    if logs_ok and cvs.get("e", float("inf")) < CONSTANT_CV:
        return {"kind": "log1p_cp10k", "target_sum": _round_target(med("e")), "log_base": "e",
                "confident": True, "evidence": ev}
    if logs_ok and cvs.get("2", float("inf")) < CONSTANT_CV:
        return {"kind": "log1p_cp10k", "target_sum": _round_target(med("2")), "log_base": 2,
                "confident": True, "evidence": ev}
    if cvs.get("raw", float("inf")) < CONSTANT_CV:
        return {"kind": "cp10k", "target_sum": _round_target(med("raw")), "confident": True, "evidence": ev}
    if logs_ok and _integral(np.expm1(v)) and float(np.expm1(v).max()) >= 1:
        return {"kind": "log1p_counts", "log_base": "e", "confident": True, "evidence": ev}
    if logs_ok and _integral(np.exp2(v) - 1.0) and float((np.exp2(v) - 1.0).max()) >= 1:
        return {"kind": "log1p_counts", "log_base": 2, "confident": True, "evidence": ev}
    ev["whole_share"] = round(float(_whole(v).mean()), 5)
    if ev["whole_share"] >= MOSTLY_INTEGRAL and float(v.max()) >= 1:
        return {"kind": "counts", "confident": True, "evidence": ev}
    # Decimals with no common total: the best guess, for the person to confirm —
    # small values a log scale (normalised, genes cut afterwards), larger ones
    # linear values read like counts, normalised per cell by the statistics.
    if logs_ok and float(v.max()) <= 20:
        return {"kind": "log1p_cp10k", "log_base": "e", "confident": False, "evidence": ev}
    return {"kind": "counts", "confident": False, "evidence": ev}


def _row_sums_of(rows_vals: list[np.ndarray]) -> dict:
    raw = np.array([float(r.sum()) for r in rows_vals])
    allv = np.concatenate(rows_vals) if rows_vals else np.zeros(0)
    if allv.size and float(np.nanmax(allv)) <= LOG_MAX:
        e = np.array([float(np.expm1(r).sum()) for r in rows_vals])
        two = np.array([float((np.exp2(r) - 1.0).sum()) for r in rows_vals])
    else:
        e = two = None
    return {"raw": raw, "e": e, "2": two}


def detect_matrix(X, n_rows: int = SAMPLE_ROWS, seed: int = 0) -> dict:
    """classify() over up to `n_rows` cells of an in-memory matrix (sparse or
    dense, cells as rows)."""
    import scipy.sparse as sp
    n = int(X.shape[0])
    if n == 0:
        return classify({"raw": np.zeros(0), "e": None, "2": None}, np.zeros(0))
    rng = np.random.default_rng(seed)
    rows = np.sort(rng.choice(n, size=min(n, n_rows), replace=False))
    if sp.issparse(X):
        S = X[rows].tocsr() if not sp.isspmatrix_csr(X) else X[rows]
        rows_vals = [np.asarray(S.data[S.indptr[i]:S.indptr[i + 1]], dtype=np.float64)
                     for i in range(S.shape[0])]
    else:
        D = np.asarray(X[rows], dtype=np.float64)
        rows_vals = [r[r != 0] for r in D]
    rows_vals = [r[np.isfinite(r)] for r in rows_vals]
    keep = [r for r in rows_vals if r.size]
    vals = np.concatenate(keep) if keep else np.zeros(0)
    return classify(_row_sums_of(keep), vals)


def detect_dataset(dataset_dir: str, meta: dict) -> dict:
    """classify() over a converted dataset's stored gene matrix: every cell's
    totals in one pass (diffexp._scan_matrix), values sampled as they go. The
    values are read AS STORED — a recorded transform is not undone here, since
    the kind describes what is stored."""
    from backend.diffexp import _gene_index, _scan_matrix
    gi, counts_path = _gene_index(dataset_dir, meta)
    gi = dict(gi)
    gi.pop("transform", None)                  # read the stored values, not linear ones
    if gi.get("_atlas_reader") is not None:
        gi["_atlas_reader"].transform = None
    n = int(gi.get("n_cells") or meta.get("n_cells") or 0)
    raw = np.zeros(n)
    e = np.zeros(n)
    two = np.zeros(n)
    big = False
    sample = []
    taken = 0
    rng = np.random.default_rng(0)
    for idx, val in _scan_matrix(gi, counts_path):
        if not idx.size:
            continue
        val = np.asarray(val, dtype=np.float64)
        np.add.at(raw, idx, val)
        if not big:
            if float(np.nanmax(val)) > LOG_MAX:
                big = True
            else:
                np.add.at(e, idx, np.expm1(val))
                np.add.at(two, idx, np.exp2(val) - 1.0)
        if taken < 200_000:
            k = min(val.size, 20_000)
            pick = val if val.size <= k else val[rng.choice(val.size, size=k, replace=False)]
            sample.append(pick)
            taken += pick.size
    vals = np.concatenate(sample) if sample else np.zeros(0)
    has = raw > 0
    return classify({"raw": raw[has], "e": None if big else e[has], "2": None if big else two[has]}, vals)


# ===========================================================================
# The normalisation the browser needs (pathway score, Compare, markers, colours)
# ===========================================================================
#: Bumped whenever what norm_stats returns changes meaning (disk cache name).
NORM_VERSION = 1
_NORM: "OrderedDict[tuple, dict]" = OrderedDict()
_NORM_LOCK = threading.Lock()
_NORM_KEEP = 4      # answers kept in memory: one per cell can be large
#: (scale, means) over the rows of one composition, shared by every answer
#: whose means are taken over those rows, whatever cells it scales.
_OVER: "OrderedDict[tuple, tuple]" = OrderedDict()


def _stamp(dataset_dir: str) -> tuple:
    """The dataset's meta.json and gene_index.json as they are now (mtime,
    size): a re-conversion, or a newly recorded value kind, changes it."""
    out = []
    for name in ("meta.json", "gene_index.json"):
        try:
            st = os.stat(os.path.join(dataset_dir, name))
            out.append((st.st_mtime_ns, st.st_size))
        except OSError:
            out.append(None)
    return tuple(out)


def _b64(a, dtype: str) -> str:
    return base64.b64encode(np.ascontiguousarray(a, dtype=dtype).tobytes()).decode("ascii")


class NormError(Exception):
    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status

    def result(self) -> dict:
        return {"status": "error", "code": self.code, "error": self.message}


def _rows_of(meta: dict):
    """The rows a meta binds: its composition's (section, row count) list for
    an atlas, None for any other dataset (every row of its one file)."""
    comp = meta.get("_composition")
    if comp is None:
        return None
    return [[str(c.get("section_id")), int(c.get("count") or 0)] for c in comp]


def _made_for(meta: dict) -> str:
    """What an answer is computed FOR: a value kind recorded after it
    (scripts/record_value_kind.py) changes how the stored values read."""
    return json.dumps({"values": values_of(meta),
                       "transform": (meta.get("genes") or {}).get("transform")},
                      sort_keys=True)


def _scale_of(dataset_dir: str, meta: dict) -> np.ndarray:
    """10,000 / each cell's total over the cells `meta` binds, float32."""
    from backend.diffexp import _load_cells_bin, _total_counts
    fields = _load_cells_bin(dataset_dir, meta)
    totals = _total_counts(dataset_dir, meta, fields)
    scale = np.zeros(int(totals.shape[0]), dtype=np.float64)
    has = totals > 0
    scale[has] = TARGET_SUM / totals[has]
    return scale


def _scale_and_means(dataset_dir: str, meta: dict) -> tuple:
    """(scale float32 per cell, means float64 per gene) over the cells `meta`
    binds. Kept in memory per rows read, and on disk for a full composition."""
    from backend.atlas import composition_key
    from backend.diffexp import _gene_index, _is_full_composition, _read_gene
    rows = _rows_of(meta)
    made_for = _made_for(meta)
    key = (os.path.realpath(dataset_dir), composition_key(meta.get("_composition"))
           if rows is not None else None, _stamp(dataset_dir), made_for)
    with _NORM_LOCK:
        if key in _OVER:
            _OVER.move_to_end(key)
            return _OVER[key]
    full = _is_full_composition(dataset_dir, meta)
    cache = os.path.join(dataset_dir, "de_cache", f"expression_norm_v{NORM_VERSION}.npz")
    gi, counts_path = _gene_index(dataset_dir, meta)
    n_genes = len(gi["genes"])
    scale = means = None
    if full and os.path.exists(cache):
        try:
            with np.load(cache) as z:
                if z["means"].shape[0] == n_genes and str(z["made_for"]) == made_for:
                    scale, means = z["scale"], z["means"]
        except (OSError, ValueError, KeyError):
            scale = means = None
    if scale is None:
        scale = _scale_of(dataset_dir, meta)
        n = int(scale.shape[0])
        means = np.zeros(n_genes, dtype=np.float64)
        with open(counts_path, "rb") as fh:
            for g in range(n_genes):
                idx, val = _read_gene(fh, gi, g)
                if idx.size:
                    means[g] = float(np.log1p(val * scale[idx]).sum()) / max(1, n)
        scale = scale.astype(np.float32)
        if full:
            os.makedirs(os.path.dirname(cache), exist_ok=True)
            tmp = cache + ".tmp.npz"
            np.savez(tmp, scale=scale, means=means, made_for=np.array(made_for))
            os.replace(tmp, cache)
    with _NORM_LOCK:
        _OVER[key] = (scale, means)
        while len(_OVER) > _NORM_KEEP:
            _OVER.popitem(last=False)
    return scale, means


def norm_stats(dataset_dir: str, meta: dict, means_meta: dict | None = None) -> dict:
    """What the browser needs to put expression on the analysis scale:

      scale  10,000 / each cell's total (0 for a cell with none), so a stored
             value v, made linear first, becomes log1p(v * scale): log1p(CP10K);
      means  each gene's mean of that over every cell of `means_meta`, zeros
             included — the average expression Scanpy's score_genes ranks
             genes by.

    The totals are diffexp._total_counts': the stored total-counts column when
    there is one (standing in for the matrix's own row sums, which is what
    normalize_total takes), else one pass over the matrix; for
    values a transform (the import's, or the file's) normalised, the matrix's
    own sums, so CPM and CP10K alike come out as CP10K. `meta` is bound to the
    atlas composition the browser shows (serve._apply_atlas_composition), so
    `scale` is in its cell order. `means_meta` is the one a statistic reads
    (atlas.statistics_meta: every row of the sections shown), so the means do
    not depend on the level of detail the browser draws; `meta` when it is not
    given. A scaled matrix is refused.

    {status, version, target_sum, values (the kind record), n_cells, n_genes,
     means_n_cells (the cells the means are over), scale_b64 (<f4 per cell),
     means_b64 (<f8 per gene)}. Cached in memory, and on disk for a full
    composition."""
    from backend.diffexp import DiffExpError
    over = meta if means_meta is None else means_meta
    comp = meta.get("_composition")
    over_rows = _rows_of(over)
    key = (os.path.realpath(dataset_dir),
           json.dumps(comp, sort_keys=True) if comp else None,
           json.dumps(over_rows) if over_rows is not None else None, _stamp(dataset_dir))
    with _NORM_LOCK:
        if key in _NORM:
            _NORM.move_to_end(key)
            return _NORM[key]
    try:
        require_expression(meta, "Normalising to log1p(CP10K)")
        over_scale, means = _scale_and_means(dataset_dir, over)
        # The cells the browser holds are the rows the means were taken over
        # (every dataset but an atlas drawn at a lower level of detail): their
        # scale is the same array. Otherwise it is computed for those cells.
        same = over is meta or _rows_of(meta) == over_rows
        scale = over_scale if same else _scale_of(dataset_dir, meta).astype(np.float32)
    except DiffExpError as exc:
        raise NormError(exc.code or "no_matrix", str(exc), 400)
    out = {"status": "ok", "version": NORM_VERSION, "target_sum": TARGET_SUM,
           "values": values_of(meta),
           "n_cells": int(scale.shape[0]), "n_genes": int(means.shape[0]),
           "means_n_cells": int(over_scale.shape[0]),
           "scale_b64": _b64(scale, "<f4"), "means_b64": _b64(means, "<f8")}
    with _NORM_LOCK:
        _NORM[key] = out
        while len(_NORM) > _NORM_KEEP:
            _NORM.popitem(last=False)
    return out
