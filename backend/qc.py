"""
Dataset-wide Sample Quality Control summaries (per-cell distributions).

Computes a small, precomputed `datasets/<name>/qc.json` from an already-converted
dataset — never the original .h5ad, never sampling, never densifying the
cells-by-genes matrix.

Two products are written, from ONE streaming pass (no recomputation, no second
definition of any metric):

  * `qc.json`        — histogram bins + summary statistics.
  * `qc_percell.bin` — the per-cell arrays that `_derive_expression_metrics`
                       already builds, persisted as contiguous little-endian
                       f32 blocks so the viewer can plot one point per cell
                       (Cell Complexity). Layout is self-described by the
                       `per_cell` block in qc.json; the sidecar is only
                       advertised there once the binary is safely on disk.

Persisting the arrays does not change any metric: the same values that feed
`_summarize()` are the ones written, at full precision (genes-detected and
transcript sums are integers far below f32's exact-integer limit).

Recognized metrics come from an explicit, deterministic registry (below) — NOT
from substring guessing, column order, or "the first numeric columns". Two
metrics are derived from the converted gene panel (genes_per_cell,
transcripts_per_cell); imported per-cell metrics (e.g. cell_area) are matched by
their original `source_obs` name against exact normalized aliases.

All metrics describe ALL cells in the dataset together — there is no
per-section handling.

A dataset converted with a gene transform (schema genes.transform: CP10K and / or
log1p) holds the transformed values in gene_counts.bin, and the sum of those is
not a transcript count. Its per-cell and per-gene totals are taken from the
untransformed matrix during conversion and kept in `qc_source.npz` (SourceCounts
below): 12 bytes per cell and 8 per gene, against a second copy of the counts.
Everything here then reads those, including a later backfill or --force, so the
QC of a transformed dataset is the QC of the same data without the transform.

CLI backfill for datasets without a qc.json:
    python -m backend.qc --dataset <name> [--force]
    python -m backend.qc --all-missing [--force]

The same backfill runs on demand from the server (POST /api/qc/compute) when a
dataset without qc.json is opened, which is why `compute_and_write_qc` accepts
an optional `progress` callback. It defaults to None; the import-time callers
in convert.py and atlas.py do not pass one.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import traceback
import uuid
from typing import Any, Callable, Optional

import numpy as np

from backend import genecodec


QC_VERSION = 1
PERCELL_FILE = "qc_percell.bin"   # per-cell sidecar (see module docstring)
PERCELL_DTYPE = "f32"
SOURCE_FILE = "qc_source.npz"     # totals of the untransformed counts (module docstring)
N_BINS = 40
ROBUST_PCT = (0.5, 99.5)          # histogram display range (deterministic)
MIN_VALID_FRACTION = 0.01         # below this a metric is "nearly empty"
COUNT_INT_TOL = 1e-6              # integer tolerance for count-likeness
SCAN_ENTRIES = 8_000_000          # entries the expression scan decodes at once
                                  # (genecodec.decode_blocks): memory only


# =========================================================================
# Explicit, deterministic QC metric registry
# =========================================================================
# Ordering here is the stable tie-break for default selection.
METRIC_REGISTRY: list[dict] = [
    {
        "id": "genes_per_cell",
        "label": "GENES PER CELL",
        "description": ("Number of genes in the converted gene panel with a "
                        "finite, non-zero expression value for a cell. Reflects "
                        "detected genes within the imported/selected panel — not "
                        "necessarily every gene from the original experiment."),
        "category": "complexity",
        "source": "derived_expression",
        "derived": "genes",
        "modalities": ["*"],
        "base_priority": 100,
        "color": "#6FE0BD",            # --phosphor
        "unit": "genes",
        "higher_is": "neutral",
        "requires_counts": False,
    },
    {
        "id": "transcripts_per_cell",
        "label": "TRANSCRIPTS PER CELL",
        "description": ("Sum of finite, non-zero count values across the "
                        "converted gene panel for a cell. Only defined when the "
                        "expression source is reliably count-like (raw, "
                        "non-negative integers)."),
        "category": "library_size",
        "source": "derived_expression",
        "derived": "transcripts",
        "modalities": ["*"],
        "base_priority": 95,
        "color": "#5B7BFF",            # --indigo
        "unit": "transcripts",
        "higher_is": "neutral",
        "requires_counts": True,
    },
    {
        "id": "cell_area",
        "label": "CELL AREA",
        "description": "Segmented cell area from imported per-cell metadata.",
        "category": "segmentation",
        "source": "continuous_obs",
        # matched against the ORIGINAL source_obs name (normalized), not cont_*.
        "aliases": ["cell_area", "cellarea", "cell_area_um2", "area_cell"],
        "modalities": ["*"],
        "base_priority": 70,
        "color": "#E2B25A",            # --edition
        "unit": "µm²",
        "higher_is": "neutral",
        "requires_counts": False,
    },
]

# Extension point: add recognized metrics here later (mito_pct, doublet_score,
# nucleus_area, transcript_quality, negative_control_counts, fragments_per_cell,
# tss_enrichment, frip, nucleosome_signal, …) with the same explicit shape.


def _norm(name: str) -> str:
    """Normalize a column name for exact alias matching (no substring logic)."""
    return "".join(ch for ch in str(name).lower() if ch.isalnum())


# =========================================================================
# Optional progress reporting
# =========================================================================
# One affine helper covers every level. A callback here is always
# `(value, message)`; `_sub_progress` hands the nested phase a callback that
# takes a 0..1 fraction of ITS OWN work and lands it in the [lo, hi] slice of
# the parent's scale. Because the map is affine it composes: the outermost
# wrapper converts fractions to percent (lo=0, hi=100) and every inner wrapper
# subdivides fractions, so no phase needs to know the total.
#
# Nothing here invents a number. The only real completion signal QC has is how
# far the per-gene scan has walked the panel, and that is what gets reported;
# the short tail (summarize / write) is announced by stage, not interpolated.
def _sub_progress(cb: Optional[Callable], lo: float, hi: float) -> Optional[Callable]:
    """Wrap `cb` so a nested phase reporting fraction f in 0..1 emits
    lo + (hi-lo)*f. Returns None when there is no callback, so callers can keep
    testing `if progress is not None` and skip the work entirely."""
    if cb is None:
        return None

    def _emit(frac: float, msg: str) -> None:
        f = float(frac)
        f = 0.0 if f < 0.0 else (1.0 if f > 1.0 else f)
        cb(lo + (hi - lo) * f, str(msg))

    return _emit


# =========================================================================
# Converted-dataset readers (gene panel + continuous obs) — no densify
# =========================================================================
def _cells_dtype(record_layout: list[dict]) -> np.dtype:
    m = {"f32": "<f4", "u8": "<u1", "u16": "<u2", "u32": "<u4"}
    return np.dtype([(c["name"], m[c["dtype"]]) for c in record_layout])


class SourceCounts:
    """The sums `_derive_expression_metrics` takes over gene_counts.bin, taken
    instead over the matrix a gene transform is about to change.

    Same definition as that scan's f32 path, in one place: a finite non-zero
    value is detected and summed, and integer non-negative values are what make
    a matrix count-like. convert.py feeds it blocks of (rows, columns, values)
    and saves it next to the dataset; `_read_source_counts` gives it back in the
    shape the scan returns.
    """

    def __init__(self, n_cells: int, n_genes: int):
        self.n_cells, self.n_genes = int(n_cells), int(n_genes)
        self.genes = np.zeros(self.n_cells, dtype=np.int64)
        self.transcripts = np.zeros(self.n_cells, dtype=np.float64)
        self.gene_totals = np.zeros(self.n_genes, dtype=np.float64)
        self.counts_like = True

    def add(self, rows: np.ndarray, cols: np.ndarray, vals: np.ndarray) -> None:
        v = np.asarray(vals, dtype=np.float64)
        keep = np.isfinite(v) & (v != 0)
        vv, rr = v[keep], rows[keep]
        if not vv.size:
            return
        self.genes += np.bincount(rr, minlength=self.n_cells)[:self.n_cells]
        self.transcripts += np.bincount(rr, weights=vv, minlength=self.n_cells)[:self.n_cells]
        self.gene_totals += np.bincount(cols[keep], weights=vv, minlength=self.n_genes)[:self.n_genes]
        if self.counts_like and (np.any(vv < 0)
                                 or not np.allclose(vv, np.round(vv), atol=COUNT_INT_TOL)):
            self.counts_like = False

    def save(self, dataset_dir: str, value_dtype: str) -> None:
        """`value_dtype` is what the matrix would have been written as untransformed."""
        path = os.path.join(dataset_dir, SOURCE_FILE)
        tmp = f"{path}.{os.getpid()}.{uuid.uuid4().hex}.tmp"
        try:
            with open(tmp, "wb") as f:
                np.savez(f, genes=self.genes.astype("<u4"),
                         transcripts=self.transcripts.astype("<f8"),
                         gene_totals=self.gene_totals.astype("<f8"),
                         counts_like=np.asarray(self.counts_like),
                         value_dtype=np.asarray(str(value_dtype)))
            os.replace(tmp, path)
            tmp = None
        finally:
            if tmp and os.path.isfile(tmp):
                os.remove(tmp)


def _read_source_counts(dataset_dir: str, gi: dict) -> Optional[dict]:
    """What the scan returns, from qc_source.npz; None when the file is not there
    or does not describe this gene index."""
    path = os.path.join(dataset_dir, SOURCE_FILE)
    if not os.path.isfile(path):
        return None
    n_cells, n_genes = int(gi["n_cells"]), int(gi["n_genes"])
    try:
        with np.load(path, allow_pickle=False) as z:
            genes, transcripts, totals = z["genes"], z["transcripts"], z["gene_totals"]
            counts_like, value_dtype = bool(z["counts_like"]), str(z["value_dtype"])
    except (OSError, ValueError, KeyError):
        return None
    if genes.shape != (n_cells,) or transcripts.shape != (n_cells,) or totals.shape != (n_genes,):
        return None
    return {"n_cells": n_cells, "value_dtype": value_dtype, "counts_like": counts_like,
            "genes": genes.astype(np.float64), "transcripts": transcripts.astype(np.float64),
            "gene_names": list(gi.get("genes") or []), "gene_totals": totals.astype(np.float64)}


def _derive_expression_metrics_atlas(dataset_dir: str, meta: dict,
                                     progress: Optional[Callable] = None) -> Optional[dict]:
    """Per-cell expression metrics for a sharded atlas, over EVERY cell.

    Concatenates each section's own scan in section order. QC describes the
    imported cohort, not whatever level of detail happens to be on screen, so
    this deliberately ignores LOD.

    `progress`, when given, is called with (fraction 0..1, message). Sections
    are weighted equally, which makes the percentage a count of shards
    FINISHED rather than of bytes read — shards are not uniform in size, so
    the rate varies section to section. The message names the section it is
    on, which is the part that actually tells you where the time is going.
    """
    sections = meta.get("sections", [])
    n_sec = len(sections)
    parts, n_total = [], 0
    for i, sec in enumerate(sections):
        sd = os.path.join(dataset_dir, "sections", sec["section_id"])
        sub = _sub_progress(progress, i / n_sec, (i + 1) / n_sec) if n_sec else None
        if sub is not None:
            # Name the shard in the message — on an atlas of many sections the
            # bare percentage says nothing about where the time is going.
            def _relabel(frac, msg, _emit=sub, _lbl=f"{sec['section_id']} ({i + 1}/{n_sec})"):
                _emit(frac, f"{msg} — section {_lbl}")
            sub = _relabel
        one = _derive_expression_metrics(
            sd, progress=sub, label=f"sections/{sec['section_id']}/gene_index.json")
        if one is None:
            return None
        parts.append(one)
        n_total += one["n_cells"]
    if not parts:
        return None
    return {
        "n_cells": n_total,
        "value_dtype": parts[0]["value_dtype"],
        "counts_like": all(p["counts_like"] for p in parts),
        # Per-cell arrays concatenate; per-gene totals sum (every shard carries
        # the same gene list in the same order, guaranteed by the importer's
        # gene union).
        "genes": np.concatenate([p["genes"] for p in parts]),
        "transcripts": np.concatenate([p["transcripts"] for p in parts]),
        "gene_names": parts[0]["gene_names"],
        "gene_totals": np.sum([p["gene_totals"] for p in parts], axis=0),
    }


def _derive_expression_metrics(dataset_dir: str,
                               progress: Optional[Callable] = None,
                               label: str = "gene_index.json") -> Optional[dict]:
    """
    Single streaming pass over gene_counts.bin (per-gene CSC blocks in the
    packed layout of backend/genecodec.py, decoded a run of genes at a time)
    accumulating per-cell genes-detected and transcript-sum via batched
    np.bincount — O(nnz), bounded memory, never densifies. Returns arrays +
    count-semantics, or None if there is no gene panel.

    An index not in the packed layout raises genecodec.GeneLayoutError, named
    by `label` (which file it is), before anything is read from it.

    `progress`, when given, is called with (fraction 0..1, message) as the scan
    walks the panel. This loop is essentially the entire cost of QC, so its gene
    index is the only genuine completion signal available.
    """
    # An atlas has no root gene blob — its per-gene CSC lives one file per
    # section. Each shard is scanned with this same routine and the per-cell
    # arrays are concatenated in section order, which is exactly the index
    # space a full-detail composition uses.
    meta_path = os.path.join(dataset_dir, "meta.json")
    if os.path.isfile(meta_path):
        try:
            with open(meta_path) as f:
                _meta = json.load(f)
        except (OSError, ValueError):
            _meta = {}
        if _meta.get("atlas"):
            return _derive_expression_metrics_atlas(dataset_dir, _meta, progress)

    gi_path = os.path.join(dataset_dir, "gene_index.json")
    bin_path = os.path.join(dataset_dir, "gene_counts.bin")
    if not os.path.isfile(gi_path) or not os.path.isfile(bin_path):
        return None
    with open(gi_path) as f:
        gi = json.load(f)
    # First, the transform branch below included: gene files not in the packed
    # layout are a dataset to convert again, which compute_and_write_qc reports.
    genecodec.check_index(gi, label)

    # A transformed matrix: its values are not counts, so nothing below applies.
    # Without the file the scan still runs, and reports it as not count-like.
    if gi.get("transform"):
        source = _read_source_counts(dataset_dir, gi)
        if source is not None:
            return source

    n_cells = int(gi["n_cells"])
    n_genes = int(gi["n_genes"])
    value_dtype = gi.get("value_dtype", "u16")
    nnz = np.asarray(gi["nnz"], dtype=np.int64)

    genes_per_cell = np.zeros(n_cells, dtype=np.int64)
    transcripts = np.zeros(n_cells, dtype=np.float64)
    # Per-GENE total counts, accumulated in the same pass as the per-cell
    # arrays (the loop already visits every gene's values). Same summands as
    # `transcripts`, grouped by gene instead of by cell, so the two agree by
    # construction: sum(gene_totals) == sum(transcripts).
    gene_totals = np.zeros(n_genes, dtype=np.float64)
    counts_like = True                      # u16 is count-like by construction

    data = np.memmap(bin_path, dtype=np.uint8, mode="r")

    FLUSH = 8_000_000
    b_idx: list[np.ndarray] = []
    b_val: list[np.ndarray] = []
    pending = 0

    def _flush():
        nonlocal pending
        if not b_idx:
            return
        ai = np.concatenate(b_idx)
        av = np.concatenate(b_val)
        genes_per_cell[:] += np.bincount(ai, minlength=n_cells)[:n_cells]
        transcripts[:] += np.bincount(ai, weights=av, minlength=n_cells)[:n_cells]
        b_idx.clear(); b_val.clear()
        pending = 0

    # Emit at most ~40 updates whatever the panel width (a few hundred genes
    # for a small MERFISH panel, thousands for Xenium 5K), so reporting never
    # becomes a cost.
    tick = max(1, n_genes // 40) if progress is not None else 0

    # Runs of consecutive genes, about SCAN_ENTRIES entries each, are decoded
    # together (genecodec.decode_blocks, which also checks every block and its
    # index entry). The per-gene work is the same, so every sum and every
    # flush is the one a gene-by-gene decode gives.
    cum = np.cumsum(nnz)
    g0 = 0
    while g0 < n_genes:
        g1 = int(np.searchsorted(cum, (cum[g0 - 1] if g0 else 0) + SCAN_ENTRIES, side="right"))
        g1 = min(n_genes, max(g1, g0 + 1))
        try:
            indptr, run_idx, run_vals = genecodec.decode_blocks(data, gi, range(g0, g1))
        except genecodec.GeneLayoutError as exc:
            raise genecodec.GeneLayoutError(f"{label}: {exc}") from None
        for g in range(g0, g1):
            if tick and g % tick == 0:
                progress(g / n_genes, f"reading gene counts ({g:,}/{n_genes:,} genes)")
            a, b = int(indptr[g - g0]), int(indptr[g - g0 + 1])
            if a == b:
                continue
            idx, vals = run_idx[a:b], run_vals[a:b]
            if value_dtype == "f32":
                finite = np.isfinite(vals)
                keep = finite & (vals != 0)
                iv = idx[keep]
                vv = vals[keep].astype(np.float64)
                if counts_like and vv.size and (
                    np.any(vv < 0) or not np.allclose(vv, np.round(vv), atol=COUNT_INT_TOL)
                ):
                    counts_like = False
            else:
                keep = vals != 0
                iv = idx[keep]
                vv = vals[keep].astype(np.float64)
            gene_totals[g] = vv.sum()
            if iv.size:
                b_idx.append(iv); b_val.append(vv); pending += iv.size
                if pending >= FLUSH:
                    _flush()
        g0 = g1
    _flush()

    return {
        "n_cells": n_cells,
        "value_dtype": value_dtype,
        "counts_like": bool(counts_like),
        "genes": genes_per_cell.astype(np.float64),
        "transcripts": transcripts,
        "gene_names": list(gi.get("genes") or []),
        "gene_totals": gene_totals,
    }


def _continuous_field(dataset_dir: str, meta: dict, aliases: list[str]) -> Optional[dict]:
    """Read a converted continuous obs field whose ORIGINAL source_obs name
    normalizes to one of `aliases`. Returns {values, source_field, source_obs}."""
    norm_aliases = {_norm(a) for a in aliases}
    match = None
    for m in (meta.get("extra_continuous") or []):
        if _norm(m.get("source_obs", "")) in norm_aliases:
            match = m
            break
    if match is None:
        return None
    layout = meta.get("record_layout")
    fname = match["name"]
    if meta.get("atlas"):
        # Concatenate the shards' column, in section order, over all cells.
        vals = []
        for sec in meta.get("sections", []):
            p = os.path.join(dataset_dir, "sections", sec["section_id"], "cells.bin")
            if not os.path.isfile(p):
                return None
            a = np.fromfile(p, dtype=_cells_dtype(
                [c for c in layout if c["name"] != "section_idx"]))
            if fname not in a.dtype.names:
                return None
            vals.append(np.asarray(a[fname], dtype=np.float64))
        if not vals:
            return None
        return {"values": np.concatenate(vals), "source_field": fname,
                "source_obs": match.get("source_obs")}
    cells_path = os.path.join(dataset_dir, "cells.bin")
    if not layout or not os.path.isfile(cells_path):
        return None
    if not any(c["name"] == fname for c in layout):
        return None
    arr = np.fromfile(cells_path, dtype=_cells_dtype(layout))
    return {
        "values": np.asarray(arr[fname], dtype=np.float64),
        "source_field": fname,
        "source_obs": match.get("source_obs"),
    }


# =========================================================================
# Availability + summary statistics + deterministic histogram
# =========================================================================
def _summarize(values: np.ndarray) -> dict:
    """Availability record + stats + a deterministic N_BINS histogram over the
    robust [p0.5,p99.5] range (out-of-range values clamped into the edge bins, so
    the bin counts sum to n_valid). NaN/±Inf are missing — never zero-filled."""
    n_cells = int(values.shape[0])
    finite_mask = np.isfinite(values)
    v = values[finite_mask]
    n_valid = int(v.size)
    n_missing = n_cells - n_valid

    rec: dict[str, Any] = {
        "n_cells": n_cells,
        "n_valid": n_valid,
        "n_missing": n_missing,
        "valid_fraction": (n_valid / n_cells) if n_cells else 0.0,
        "constant": False,
        "available": False,
        "reason": "",
    }
    if n_valid == 0:
        rec["reason"] = "no finite values"
        return {"availability": rec}

    vmin = float(v.min()); vmax = float(v.max())
    constant = vmax <= vmin
    rec["constant"] = bool(constant)

    lo, hi = (float(x) for x in np.percentile(v, ROBUST_PCT))
    if hi <= lo:                                   # degenerate/constant range
        lo, hi = vmin, vmax
    if hi <= lo:
        lo, hi = lo - 0.5, hi + 0.5
    edges = np.linspace(lo, hi, N_BINS + 1)
    counts, _ = np.histogram(np.clip(v, lo, hi), bins=edges)

    rec["available"] = True
    rec["reason"] = "ok"
    return {
        "availability": rec,
        "stats": {
            "min": vmin, "max": vmax,
            "mean": float(np.mean(v)), "median": float(np.median(v)),
            "p25": float(np.percentile(v, 25)), "p75": float(np.percentile(v, 75)),
        },
        "histogram": {
            "n_bins": N_BINS,
            "lo": lo, "hi": hi,
            "counts": [int(c) for c in counts],
        },
    }


# =========================================================================
# Deterministic default selection (≤3, ≤1 per category)
# =========================================================================
def _score(defn: dict, avail: dict) -> int:
    """base priority + finite-coverage bonus − constant penalty. Modality bonus
    is 0 (all current metrics are universal). Deterministic integer score."""
    s = int(defn["base_priority"])
    s += int(round(avail["valid_fraction"] * 10))       # 0..10 coverage bonus
    if avail.get("constant"):
        s -= 1000                                        # effectively excludes
    return s


def _select_defaults(available_defns: list[dict], metrics: dict) -> list[str]:
    reg_index = {d["id"]: i for i, d in enumerate(METRIC_REGISTRY)}
    cands = []
    for d in available_defns:
        av = metrics[d["id"]]["availability"]
        if av.get("constant") or av["valid_fraction"] < MIN_VALID_FRACTION:
            continue                                     # never default a constant/empty metric
        cands.append((-_score(d, av), reg_index[d["id"]], d))
    cands.sort()                                         # score desc, then registry order
    chosen: list[str] = []
    used_categories: set[str] = set()
    for _, _, d in cands:
        if d["category"] in used_categories:             # ≤1 per category (redundancy guard)
            continue
        chosen.append(d["id"])
        used_categories.add(d["category"])
        if len(chosen) >= 3:                             # never more than three
            break
    return chosen


# =========================================================================
# Compute + persist
# =========================================================================
def compute_qc(dataset_dir: str, _percell_out: Optional[dict] = None,
               progress: Optional[Callable] = None) -> Optional[dict]:
    """Build the qc summary dict for a converted dataset, or None if no metric
    is recognized/available. Never raises for expected data conditions.

    `_percell_out`, when given, is populated with the raw per-cell arrays from
    the single streaming pass so the caller can persist them WITHOUT running
    that O(nnz) pass a second time. Optional; a caller that does not persist
    the arrays omits it.

    `progress`, when given, is called with (percent 0..100, message) — the same
    (pct, msg) convention the atlas import uses. Also optional and defaulted.
    The expression scan owns 0..90 because it is the only phase whose cost
    scales with the dataset; the registry pass and gene ranking that follow are
    O(n_metrics) and O(n_genes log n_genes) and are announced, not interpolated.
    """
    meta_path = os.path.join(dataset_dir, "meta.json")
    if not os.path.isfile(meta_path):
        raise FileNotFoundError(f"meta.json not found in {dataset_dir}")
    with open(meta_path) as f:
        meta = json.load(f)

    modality = ((meta.get("spatial") or {}).get("mode")) or "none"

    metrics: dict[str, dict] = {}
    available_defns: list[dict] = []
    n_cells = int(meta.get("n_cells") or 0)
    counts_like = None
    value_dtype = None

    expr = _derive_expression_metrics(dataset_dir, _sub_progress(progress, 0.0, 90.0))
    if expr is not None:
        n_cells = expr["n_cells"]
        counts_like = expr["counts_like"]
        value_dtype = expr["value_dtype"]
        if _percell_out is not None:
            _percell_out["expr"] = expr

    if progress is not None:
        progress(90.0, "summarising per-cell distributions")

    for defn in METRIC_REGISTRY:
        mid = defn["id"]
        entry_base = {
            "label": defn["label"],
            "description": defn["description"],
            "category": defn["category"],
            "color": defn["color"],
            "unit": defn["unit"],
            "higher_is": defn["higher_is"],
            "source_type": defn["source"],
        }

        if defn["source"] == "derived_expression":
            if expr is None:
                continue                                 # no gene panel → metric not recognized here
            if defn.get("requires_counts") and not counts_like:
                # explicitly unavailable — never silently relabel a non-count sum
                metrics[mid] = {**entry_base, "source_field": "gene_panel",
                                "availability": {"n_cells": n_cells, "n_valid": 0,
                                                 "n_missing": n_cells, "valid_fraction": 0.0,
                                                 "constant": False, "available": False,
                                                 "reason": "expression source is not count-like"}}
                continue
            values = expr[defn["derived"]]
            summary = _summarize(values)
            metrics[mid] = {**entry_base, "source_field": "gene_panel", **summary}

        elif defn["source"] == "continuous_obs":
            got = _continuous_field(dataset_dir, meta, defn["aliases"])
            if got is None:
                continue                                 # not present → simply not offered
            summary = _summarize(got["values"])
            metrics[mid] = {**entry_base,
                            "source_field": got["source_field"],
                            "source_obs": got["source_obs"], **summary}
        else:
            continue

        if metrics[mid]["availability"].get("available"):
            available_defns.append(defn)

    available_ids = [d["id"] for d in available_defns]
    if not available_ids:
        return {
            "version": QC_VERSION, "n_cells": n_cells, "modality": modality,
            "counts_like": counts_like, "value_dtype": value_dtype,
            "metrics": metrics, "available": [], "defaults": [],
        }

    defaults = _select_defaults(available_defns, metrics)
    out = {
        "version": QC_VERSION,
        "n_cells": n_cells,
        "modality": modality,
        "counts_like": counts_like,
        "value_dtype": value_dtype,
        "metrics": metrics,
        "available": available_ids,
        "defaults": defaults,
    }
    if progress is not None:
        progress(94.0, "ranking genes by total counts")
    gb = _gene_totals_block(expr, counts_like)
    if gb:
        out["genes"] = gb
    return out


# =========================================================================
# Top genes by total counts (gene-level aggregate)
# =========================================================================
def _gene_totals_block(expr: Optional[dict], counts_like: Optional[bool]) -> Optional[dict]:
    """Rank every gene by its total counts across ALL cells.

    `grand_total` is the sum over the WHOLE panel, so a percentage computed as
    total/grand_total*100 is a share of the full dataset — never of whatever
    subset a table happens to display. Ranking is descending by total with a
    deterministic gene-name tie-break, so Top-N and All are the same list
    truncated, and no client ever needs to recompute a value.

    Emitted only for a count-like source: summing non-count expression would
    not be a 'total count' (same guard the transcripts metric uses).
    """
    if not expr or not counts_like:
        return None
    names = expr.get("gene_names") or []
    totals = expr.get("gene_totals")
    if totals is None or len(names) != len(totals):
        return None
    grand = float(np.sum(totals))
    order = sorted(range(len(names)), key=lambda i: (-float(totals[i]), str(names[i])))
    return {
        "source": "gene_panel",
        "grand_total": grand,
        "n_genes": len(names),
        "names": [str(names[i]) for i in order],
        "totals": [float(totals[i]) for i in order],
    }


def _write_percell(dataset_dir: str, expr: Optional[dict], summary: dict) -> Optional[dict]:
    """Atomically write the per-cell sidecar and return its self-describing
    descriptor (to be embedded in qc.json), or None when there is nothing safe
    to write.

    Only metrics that `compute_qc` itself judged AVAILABLE are included — in
    particular transcripts are omitted for a non-count-like expression source,
    exactly mirroring the guard in the summary path, so the sidecar can never
    advertise a per-cell array the summary refuses to report.
    """
    if not expr:
        return None
    metrics = summary.get("metrics") or {}

    def _ok(mid):
        return bool(((metrics.get(mid) or {}).get("availability") or {}).get("available"))

    fields, arrays = [], []
    for mid, key in (("genes_per_cell", "genes"), ("transcripts_per_cell", "transcripts")):
        if _ok(mid) and expr.get(key) is not None:
            fields.append(mid)
            arrays.append(np.ascontiguousarray(expr[key], dtype="<f4"))
    if not fields:
        return None

    n_cells = int(expr["n_cells"])
    if any(a.shape != (n_cells,) for a in arrays):
        return None                                   # never write a ragged sidecar

    tmp = os.path.join(dataset_dir, f".qc_percell.{os.getpid()}.{uuid.uuid4().hex}.tmp.bin")
    try:
        with open(tmp, "wb") as f:
            for a in arrays:
                f.write(a.tobytes(order="C"))
        expect = n_cells * 4 * len(arrays)
        if os.path.getsize(tmp) != expect:
            raise ValueError("unexpected per-cell sidecar size")
        os.replace(tmp, os.path.join(dataset_dir, PERCELL_FILE))
        tmp = None
    finally:
        if tmp and os.path.isfile(tmp):
            try: os.remove(tmp)
            except OSError: pass
    return {"file": PERCELL_FILE, "dtype": PERCELL_DTYPE,
            "n_cells": n_cells, "fields": fields}


def compute_and_write_qc(dataset_dir: str,
                         progress: Optional[Callable] = None) -> Optional[dict]:
    """Compute and atomically write `<dataset_dir>/qc.json` plus the per-cell
    sidecar. Returns the summary dict on success or None on failure. Raises
    one thing only: genecodec.GeneLayoutError, for gene files that are not in
    the packed layout (or do not decode). That is not a failure to log and
    forget but a dataset to convert again, and the message says so where the
    person is: the server's QC job reports it to the viewer and the CLI prints
    it. convert.py and atlas.py call this inside their own except-and-log, so
    a QC failure still never fails an import.

    `progress`, when given, is called with (percent 0..100, message). It is
    optional: the import-time callers (convert.py, atlas.py) do not pass one;
    the server's lazy-backfill job passes one to drive its poller. The
    callback runs on the caller's thread — keep it cheap, and note that
    anything it raises propagates into the same catch-all below and is
    reported as a QC failure.
    """
    tmp = None
    try:
        percell: dict = {}
        summary = compute_qc(dataset_dir, percell, progress)
        if summary is None:
            return None
        # Sidecar FIRST, then the json that advertises it — so qc.json can
        # never point at a binary that isn't fully on disk. A sidecar failure
        # is non-fatal: qc.json is still written, just without `per_cell`,
        # and the viewer falls back to its unavailable state.
        try:
            if progress is not None:
                progress(96.0, "writing per-cell sidecar")
            desc = _write_percell(dataset_dir, percell.get("expr"), summary)
            if desc:
                summary["per_cell"] = desc
        except Exception as exc:
            sys.stderr.write(f"[qc] per-cell sidecar failed for {dataset_dir}: "
                             f"{type(exc).__name__}: {exc}\n")
        if progress is not None:
            progress(98.0, "writing qc.json")
        payload = json.dumps(summary, allow_nan=False).encode("utf-8")
        tmp = os.path.join(dataset_dir, f".qc.{os.getpid()}.{uuid.uuid4().hex}.tmp.json")
        with open(tmp, "wb") as f:
            f.write(payload)
        if os.path.getsize(tmp) == 0:
            raise ValueError("empty qc payload")
        os.replace(tmp, os.path.join(dataset_dir, "qc.json"))
        tmp = None
        return summary
    except Exception as exc:
        layout = isinstance(exc, genecodec.GeneLayoutError)
        if not layout:
            sys.stderr.write(f"[qc] failed for {dataset_dir}: {type(exc).__name__}: {exc}\n")
            sys.stderr.write(traceback.format_exc())
        if tmp and os.path.exists(tmp):
            try:
                os.remove(tmp)
            except OSError:
                pass
        if layout:
            raise
        return None


# =========================================================================
# Path containment + CLI backfill (mirrors backend/thumbnail.py)
# =========================================================================
def _safe_dataset_dir(datasets_root: str, name: str) -> Optional[str]:
    if not name or name in (".", "..") or "/" in name or "\\" in name or "\x00" in name:
        return None
    root = os.path.realpath(datasets_root)
    target = os.path.realpath(os.path.join(root, name))
    if target != root and not target.startswith(root + os.sep):
        return None
    return target if os.path.isdir(target) else None


def _datasets_root() -> str:
    return os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "datasets")


def _has_qc(dataset_dir: str) -> bool:
    p = os.path.join(dataset_dir, "qc.json")
    return os.path.isfile(p) and os.path.getsize(p) > 0


def _is_converted(dataset_dir: str) -> bool:
    return os.path.isfile(os.path.join(dataset_dir, "meta.json"))


def _cli(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(
        prog="python -m backend.qc",
        description="Compute per-cell QC summaries (qc.json) for converted datasets.",
    )
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--dataset", help="dataset directory name under datasets/")
    g.add_argument("--all-missing", action="store_true",
                   help="compute for every converted dataset lacking qc.json")
    ap.add_argument("--force", action="store_true", help="overwrite an existing qc.json")
    args = ap.parse_args(argv)

    root = _datasets_root()
    explicit = bool(args.dataset)
    if explicit:
        targets = [args.dataset]
    else:
        targets = sorted(
            d for d in os.listdir(root)
            if os.path.isdir(os.path.join(root, d)) and _is_converted(os.path.join(root, d))
        )

    rc = 0
    for name in targets:
        ddir = _safe_dataset_dir(root, name)
        if ddir is None:
            unsafe = (not name or name in (".", "..") or "/" in name
                      or "\\" in name or "\x00" in name)
            sys.stderr.write(f"[qc] {name!r}: {'unsafe dataset name' if unsafe else 'dataset not found'}\n")
            if explicit:
                rc = 2
            continue
        if not _is_converted(ddir):
            sys.stderr.write(f"[qc] {name}: not a converted dataset (no meta.json)\n")
            if explicit:
                rc = 2
            continue
        if _has_qc(ddir) and not args.force:
            print(f"[qc] {name}: skip (qc.json exists; use --force)")
            continue
        try:
            summary = compute_and_write_qc(ddir)
        except genecodec.GeneLayoutError as exc:
            sys.stderr.write(f"[qc] {name}: FAILED — {exc}\n")
            rc = 1
            continue
        if summary is None:
            sys.stderr.write(f"[qc] {name}: FAILED — no qc.json produced\n")
            rc = 1
            continue
        print(f"[qc] {name}: OK — available={summary['available']} defaults={summary['defaults']}")
    return rc


if __name__ == "__main__":
    raise SystemExit(_cli(sys.argv[1:]))
