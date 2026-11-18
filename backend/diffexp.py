"""Differential expression between two levels of one categorical .obs column.

Contract
--------
POST /api/diffexp
    {dataset, field, group_a, group_b, min_total?, method?, section_filter?,
     within_field?, within_level?, atlas_composition?}
  -> {status: "ok", summary: {..., test, n_sections_a, n_sections_b, scope},
      genes: [{gene, log2fc, pval, fdr, nlfdr, mean_a, mean_b, pct_a,
      pct_b}, ...]}

POST /api/diffexp_values
    {dataset, field, group_a, group_b, min_total?, method?, section_filter?,
     within_field?, within_level?, atlas_composition?, genes: [...]}
  -> {status: "ok", genes: [{gene, a: {n, n_zero, mean, pct, values: [...]},
      b: {...}}, ...]}
  The per-cell values are ONLY returned for the handful of genes the violin
  plots currently show, and each group is capped by a deterministic stride
  sample. The expression matrix itself never reaches the browser. The two
  groups are the cells /api/diffexp compares for the same body.

POST /api/diffexp_totals
    {dataset, field, group_a, group_b, section_filter?, within_field?,
     within_level?, atlas_composition?}
  -> {status: "ok", max, integer, edges: [...], a: {n, counts: [...]},
      b: {n, counts: [...]}}
  Histograms of each group's per-cell total (`_stored_totals`) over shared
  edges, equal steps of log1p from 0 to the largest total of the two groups.
  `integer` says every total is a whole number (a counts matrix).

Scope
-----
In an atlas a request compares the sections the browser shows
(`atlas_composition`, attached by ATLAS.tag), every cell of each, whatever
level of detail the browser draws them at (backend/atlas.py
statistics_meta); a request without a composition reads every section.
Cache entries are keyed on the rows read (atlas.composition_key), so two
choices of sections never share one, and the level of detail never matters.

`section_filter` restricts both groups to one section: a section id, or its
position among the sections the request reads (an integer from 0, the
`section_idx` the browser's cells carry). A section the dataset does not
have, or one the browser hides, is refused.

`within_field` + `within_level` restrict both groups to the cells of one
level of another category (one cell type, say, when the groups are two
conditions).

Section covariates
------------------
An atlas's section covariates (meta.section_covariates: condition, embryo,
batch ...) are categories too, under the field name the browser gives them
(`cat_sec_<name>`, frontend/js/atlas.js): a cell's level is its section's.

Across sections (pseudobulk)
----------------------------
Cells of one section are not independent replicates, so a comparison whose
cells come from several sections (an atlas, or a dataset whose cells carry
`section_idx`) uses the sections as replicates where it can (`summary.test`):

* Two levels of a per-cell annotation ("pseudobulk_paired_t"). A section
  where each group has at least PSEUDOBULK_MIN_CELLS cells is usable. With at
  least PSEUDOBULK_MIN_PAIRED usable sections, each gives, per gene and per
  group, the mean of log1p(CP10K) over the group's cells; the per-section
  differences A - B are tested with a two-sided paired t-test. With fewer,
  or with one section, the cells are compared one by one ("wilcoxon", below,
  over every cell of the two groups).
* Two levels of a section covariate ("pseudobulk_welch"). Each section with
  at least PSEUDOBULK_MIN_CELLS cells is one replicate (the mean of
  log1p(CP10K) over its cells), and the two sets of sections are compared
  with Welch's t-test. At least PSEUDOBULK_MIN_SECTIONS sections are needed
  on each side; fewer are refused.

In both, `mean_a`/`mean_b` are the means over the replicate sections of the
per-section means, `pct_a`/`pct_b` the means of the per-section shares of
cells expressing the gene, log2fc is the formula below on those means, and
BH runs over the tested genes. A t statistic needs the replicates to vary:
a gene whose differences (paired) or section means (both sides, Welch) are
all equal is reported with p = 1. `method: "wilcoxon"` asks for the per-cell
test of a per-cell annotation whatever its sections. `n_cells_a`/`n_cells_b`
count the cells the test reads (in a pseudobulk, those of the replicate
sections), and the violins are drawn from the same cells.

Minimum total
-------------
`min_total` (default 0) keeps, in both groups, only the cells whose total is
at least that value. The total is the sum of the cell's values as the matrix
stores them: its total count for a counts matrix (the totals the CP10K
normalisation divides by), otherwise the sum of the stored values, logged
where the matrix holds a log1p. The filter applies to the test, the table and
the violin values alike, and a positive `min_total` is part of the cache key.

Method
------
Wilcoxon rank-sum (Mann-Whitney U), the established default for single-cell
differential expression (it is what scanpy's `rank_genes_groups` uses by
default), applied to CP10K + log1p normalized expression.

Why rank-sum: expression is zero-inflated and far from normal, so a t-test's
assumptions do not hold. The rank-sum test only assumes independent samples
and is therefore robust to the zero inflation and to outlier cells.

Normalization: the stored matrix holds RAW integer counts (meta.genes.source
== "X"). Each cell is scaled to 10,000 total counts and log1p'ed:

    x_norm = log1p(count / total_counts_of_cell * 1e4)

`total_counts_of_cell` comes from the per-cell continuous field written at
conversion time when present, otherwise from a single pass over the matrix
(cached on disk). Cells with a zero total are dropped from both groups: they
carry no expression at all and their size factor is undefined.

A dataset whose matrix is not counts — normalised by the import's CP10K / log1p,
or already normalised in the file (backend/expression.py: meta.genes.values, and
the same transform record with in_file) — must not be normalised on top of it.
`_read_gene` undoes the log (base e or 2), so every reader here gets the linear
value (counts, or CP10K / CPM), and
`_total_counts` gives values normalised per cell (CP10K, CPM) the total they
were normalised to — 10,000 for CP10K (size factor 1), 1,000,000 for CPM — for
every cell that expresses anything, ignoring a totals column of the raw counts.
The file's own normalisation is kept as it is, as Scanpy keeps it: a matrix whose
genes were cut to a panel after normalising no longer sums to the target, and
normalising it again over the genes left would rescale every cell by what it
happens to express of them. The same formula then gives the same numbers as
without the transform, up to f32 rounding, in every analysis that reads through
these two (this module, moran, lr, similar_genes, communities, region, and the
browser's tools through backend/expression.py norm_stats).

log2 fold change: computed the way scanpy does, on the linear scale recovered
from the log means, with a pseudocount that keeps an all-zero group finite:

    log2fc = log2(expm1(mean_log_A) + PSEUDOCOUNT)
           - log2(expm1(mean_log_B) + PSEUDOCOUNT)

POSITIVE log2fc therefore always means "higher in group A". That sign
convention is fixed here and must not be re-derived anywhere else.

FDR: Benjamini-Hochberg over all TESTED genes, implemented here because
statsmodels is not part of the server environment. Genes that are entirely
zero in both groups are not tested at all (there is nothing to test); they are
reported with pval = fdr = 1.0 and log2fc = 0.0 so the table stays complete.

Genes a section did not measure: a multi-section dataset whose sections came
from different panels keeps the union of the genes (see GenePanels below). A
gene is tested over the cells whose section measured it — its group sizes,
means and percentages are taken over those cells only — and a gene either
group has fewer than MIN_GROUP_CELLS measured cells for is not tested at all.
Such a row carries `n_a`/`n_b` (the measured cells it was compared over), and
the summary counts both kinds (`n_genes_partial`, `n_genes_not_measured`,
plus the untestable names). An unmeasured cell is never a zero here.

Results are cached under `datasets/<name>/de_cache/<sha1(params)>.json`, the
same pattern colocalize.py uses, because a run reads the whole gene matrix.

Shared core
-----------
`compute_diffexp` / `compute_diffexp_values` take two boolean CELL MASKS and
know nothing about where those came from. `diffexp` / `diffexp_values` above
resolve a field and two levels into masks and call them; backend/communities.py
resolves a cached UMAP-community id into masks and calls the same two. Every
number in this file — the normalization, the rank-sum, the BH correction, the
log2FC sign convention — therefore has exactly one implementation, whatever
defined the groups. `compute_pseudobulk_diffexp` is the across-section
counterpart: the same masks plus each cell's section, the same normalization,
BH and log2FC formula, and the result in the same shape.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import threading
from collections import OrderedDict
from typing import Optional

import numpy as np

from backend import genecodec
from backend.hierarchy import cell_type_level_codes, cell_type_levels
from backend.expression import (_stamp, linear_of, require_expression,
                                stored_of, values_of)

# ---------------------------------------------------------------------------
# Constants. Every magic number the calculation depends on lives here.
# ---------------------------------------------------------------------------
TARGET_SUM = 1e4           # CP10K, the scanpy default
PSEUDOCOUNT = 1e-9         # keeps log2 finite when a group mean is exactly 0
CACHE_VERSION = 3          # bump when the numbers a cache entry holds change.
VALUE_SAMPLE_CAP = 3_000   # per group per gene, for the violin payload only.
                           # The violin list has no fixed length, so the
                           # payload grows with it; 3k sorted samples pin a
                           # 64-point KDE exactly and keep the zero fraction,
                           # while a many-gene view stays small.
EXPR_SAMPLE_CAP = 3_000    # per group per gene, for the expressing-cells view.
                           # Thinning `values` walks the ZERO-INFLATED array, so a
                           # gene expressed in 0.1% of cells lands ~4 non-zero
                           # samples out of 3k — far too few to draw. This second
                           # sample is drawn from the non-zero values alone, so
                           # what the expressing-cells view needs survives the
                           # thinning that the default view is happy with.
MIN_GROUP_CELLS = 3        # below this a rank-sum p-value is meaningless
PSEUDOBULK_MIN_CELLS = 10  # cells of a group a section needs to stand as a
                           # replicate of it (module docstring, pseudobulk)
PSEUDOBULK_MIN_PAIRED = 3  # usable sections a paired comparison needs; with
                           # fewer the cells are compared one by one
PSEUDOBULK_MIN_SECTIONS = 2  # sections on each side of a section-covariate
                             # comparison (a variance needs two)
DESIGN_VERSION = 1         # the scope and test rules a field comparison's
                           # cache entry was computed under; bump with them
TOTAL_BINS = 64            # bins of the minimum-total histograms
MAX_VALUE_GENES = 40       # runaway guard on the violin payload, not a UI limit
MAX_LISTED_UNMEASURED = 200  # names of untestable, not-measured genes in a summary;
                             # the count beside it is always the full number
SCAN_ENTRIES = 8_000_000   # entries a whole-matrix pass decodes at once
                           # (genecodec.decode_blocks): memory, never a number
READ_AHEAD_ENTRIES = 1 << 18  # entries of whole blocks an atlas shard decodes
                              # ahead in a gene-by-gene pass (memory only)

_NP_DTYPE = {
    "u8": np.uint8, "u16": np.uint16, "u32": np.uint32,
    "i8": np.int8, "i16": np.int16, "i32": np.int32,
    "f32": np.float32, "f64": np.float64,
}


class DiffExpError(ValueError):
    """Structured error surfaced to the client as HTTP 400."""

    def __init__(self, code: str, message: str, **details):
        super().__init__(message)
        self.code = code
        self.details = details

    def result(self) -> dict:
        return {"status": "error", "code": self.code, "error": str(self),
                **self.details}


GENE_LAYOUT_CODE = "gene_layout"


class GeneLayoutDiffExpError(DiffExpError, genecodec.GeneLayoutError):
    """A gene file that is not in the packed layout (backend/genecodec.py), as
    the 400 every analysis route answers a DiffExpError with: code
    "gene_layout" and the codec's message, which says to convert the dataset
    again from its source.

    Also a GeneLayoutError, on purpose. DiffExpError is a ValueError, and code
    that turns a ValueError or a DiffExpError into "no result" (region.py's
    marker scan) lets this one through with `except GeneLayoutError: raise`:
    a dataset not in the packed layout must say so, never read as one without
    genes.
    """

    def __init__(self, message: str):
        super().__init__(GENE_LAYOUT_CODE, message)


def check_gene_index(gi: dict, what: str = "gene_index.json") -> None:
    """genecodec.check_index, raised as a GeneLayoutDiffExpError: refuses an
    index that is not in the packed layout, or has no value dtype it knows."""
    try:
        genecodec.check_index(gi, what)
    except genecodec.GeneLayoutError as exc:
        raise GeneLayoutDiffExpError(str(exc)) from None


# ---------------------------------------------------------------------------
# Dataset access. Mirrors colocalize._load_cells_bin so the two stay consistent.
# ---------------------------------------------------------------------------
def _load_meta(dataset_dir: str) -> dict:
    with open(os.path.join(dataset_dir, "meta.json"), "r") as f:
        return json.load(f)


def _load_cells_bin(dataset_dir: str, meta: dict) -> dict[str, np.ndarray]:
    """The per-cell fields: every column of cells.bin (an atlas's composed
    ones), plus the codes of each coarser cell-type level, derived from
    cell_type_idx (backend/hierarchy.py cell_type_level_codes)."""
    if meta.get("atlas"):
        from backend.atlas import compose_cells, default_composition
        comp = meta.get("_composition") or default_composition(meta)
        return _with_cell_type_levels(meta, compose_cells(dataset_dir, meta, comp))
    n_cells = int(meta["n_cells"])
    layout = meta["record_layout"]
    np_fields = [(c["name"], _NP_DTYPE[c["dtype"]]) for c in layout]
    arr = np.memmap(os.path.join(dataset_dir, "cells.bin"),
                    dtype=np.dtype(np_fields), mode="r", shape=(n_cells,))
    return _with_cell_type_levels(meta, {name: arr[name] for name, _ in np_fields})


def _with_cell_type_levels(meta: dict, fields: dict) -> dict:
    leaf = fields.get("cell_type_idx")
    if leaf is not None:
        for name, codes in cell_type_level_codes(meta, leaf).items():
            fields.setdefault(name, codes)
    return fields


def _is_full_composition(dataset_dir: str, meta: dict) -> bool:
    """Does the bound composition cover the whole dataset, in dataset order?

    Judged against the PRISTINE meta.json on disk — not against the caller's
    meta dict, because every field of it that could answer the question is
    rewritten by some composition binder: communities overwrites
    meta["n_cells"], and serve._apply_atlas_composition additionally replaces
    meta["sections"] with the composition-filtered subset, so a
    section-subset composition compared against the caller's own sections
    list looks "full". Flat datasets and unbound atlases are always full;
    the disk read is cheap and only the composition-bound atlas path
    pays it.
    """
    comp = meta.get("_composition")
    if not meta.get("atlas") or comp is None:
        return True
    try:
        sections = _load_meta(dataset_dir).get("sections") or []
    except (OSError, ValueError):
        return False
    if len(comp) != len(sections):
        return False
    for entry, sec in zip(comp, sections):
        if entry.get("section_id") != sec.get("section_id"):
            return False
        count = entry.get("count")
        if count is not None and int(count) < int(sec.get("n_cells") or 0):
            return False
    return True


def refuse_atlas_percell(meta: dict, what: str) -> None:
    """Refuse a per-cell payload on a sharded atlas.

    On an atlas the browser's composed cell order depends on which sections
    are loaded at which level of detail, and the endpoints this guards do not
    receive that composition — so index *i* of their output would be painted
    onto a different cell than it was computed for. A silent misdraw would be
    worse than an error, so these requests fail with an explanation until the
    requests carry (and the caches key on) the composition.
    """
    if meta.get("atlas"):
        raise DiffExpError(
            "atlas_percell_unsupported",
            f"{what} returns one value per cell, and on a multi-section "
            "atlas the browser's composed cell order depends on the loaded "
            "sections and detail level, which this request does not carry — "
            "the result would be painted onto the wrong cells. Run it on a "
            "single converted section, or from a script where you bind "
            "meta['_composition'] explicitly.")


def categorical_fields(meta: dict) -> list[dict]:
    """Every categorical .obs column usable as a comparison grouping.

    Deliberately the same set the frontend's getCategoricalDescriptors()
    offers: the cell-type column, each coarser level of a cell-type hierarchy
    (cell_type_level_<k>, coarse -> fine; per-cell codes from _load_cells_bin),
    plus every entry of meta.extra_categorical. Continuous columns are never
    included.
    """
    out = []
    if meta.get("cell_types"):
        out.append({
            "field": "cell_type_idx",
            "label": meta.get("celltype_obs") or "Cell Types",
            "levels": list(meta["cell_types"]),
            "colors": meta.get("cell_type_colors") or {},
            # 65535 on >254-type datasets, where cell_type_idx is u16 and
            # index 255 is a real type; 255 otherwise.
            "missing_idx": int(meta.get("cell_type_missing_idx", 255)),
        })
        for lvl in cell_type_levels(meta):
            out.append({
                "field": lvl["field"],
                "label": lvl["source_obs"],
                "levels": list(lvl["labels"]),
                "colors": lvl["colors"],
                "missing_idx": lvl["missing_idx"],
            })
    for c in (meta.get("extra_categorical") or []):
        if c.get("name") == "cell_type_idx" or not c.get("levels"):
            continue
        out.append({
            "field": c["name"],
            "label": c.get("source_obs") or c["name"],
            "levels": list(c["levels"]),
            "colors": c.get("colors") or {},
            "missing_idx": int(c.get("missing_idx", 255)),
        })
    return out


def _level_text(value) -> str:
    """A covariate value as the browser writes it (String(v) in JS): whole
    numbers without a decimal point, booleans in lower case."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def covariate_field_name(name: str) -> str:
    """The per-cell field the browser gives a section covariate
    (frontend/js/atlas.js): cat_sec_ and the name, each run of characters
    outside [A-Za-z0-9_.-] made one underscore."""
    return "cat_sec_" + re.sub(r"[^A-Za-z0-9_.-]+", "_", str(name))


def section_covariate_fields(meta: dict) -> list[dict]:
    """Every section covariate of an atlas with two levels or more, as a
    comparison category in the shape categorical_fields() gives, plus
    `covariate` (its name in meta.section_covariates and in each section's
    `covariates`). A cell's level is its section's (_field_codes)."""
    out, seen = [], set()
    for cov in meta.get("section_covariates") or []:
        name = cov.get("name")
        levels = [_level_text(v) for v in cov.get("levels") or []]
        if not name or len(levels) < 2 or len(levels) > 254:
            continue
        field = covariate_field_name(name)
        if field in seen:
            continue
        seen.add(field)
        colors = {_level_text(k): v for k, v in (cov.get("colors") or {}).items()}
        out.append({"field": field, "label": str(name), "levels": levels,
                    "colors": colors, "missing_idx": 255, "covariate": str(name)})
    return out


def _resolve_field(meta: dict, field: str) -> dict:
    for entry in categorical_fields(meta) + section_covariate_fields(meta):
        if entry["field"] == field:
            return entry
    raise DiffExpError(
        "unknown_field",
        f"{field!r} is not a categorical column of this dataset. "
        "Pick one of the offered categories.")


def _level_index(entry: dict, name: str, which: str) -> int:
    try:
        return entry["levels"].index(name)
    except ValueError:
        raise DiffExpError(
            "unknown_level",
            f"Group {which} ({name!r}) is not a level of "
            f"{entry['label']!r}. Reselect the groups.")


# ---------------------------------------------------------------------------
# Size factors for CP10K.
# ---------------------------------------------------------------------------
def _total_counts(dataset_dir: str, meta: dict,
                  fields: dict[str, np.ndarray]) -> np.ndarray:
    """Per-cell total counts, used as the CP10K size factor.

    Prefers the continuous column written at conversion time; falls back to one
    pass over the gene matrix, cached on disk because that pass is expensive.
    Values already normalised per cell (CP10K, CPM) total the target sum they
    were normalised to, for every cell with any expression: a column of true
    totals would scale them a second time, and their own sums would renormalise
    a matrix whose genes were cut after normalising (see the module docstring).
    The pass still runs for them, to know which cells express nothing.

    Every analysis that normalises comes through here, so a matrix of scaled
    values (z-scores, residuals) is refused here, once, with a sentence.
    """
    require_expression(meta)
    kind = values_of(meta)
    cp10k = "cp10k" in kind["kind"]
    for name in () if cp10k else ("cont_transcript_counts", "cont_total_counts", "cont_n_counts"):
        arr = fields.get(name)
        if arr is not None:
            totals = np.asarray(arr, dtype=np.float64)
            if np.isfinite(totals).all() and totals.max() > 0:
                return totals

    # The composed length, not meta["n_cells"]: for an atlas under a partial
    # or LOD composition the cell arrays are shorter than the full dataset,
    # and the totals must be indexable by the same composed indices.
    n = int(fields["x"].shape[0]) if "x" in fields else int(meta["n_cells"])
    # `full` must NOT be decided from the caller's meta dict: the
    # composition binders overwrite meta["n_cells"] (communities) and even
    # meta["sections"] (serve). The composition is checked against the
    # pristine on-disk meta instead — see _is_full_composition.
    full = _is_full_composition(dataset_dir, meta)

    cache = os.path.join(dataset_dir, "de_cache", "total_counts.npy")
    if full and os.path.exists(cache):
        totals = np.load(cache)
        if totals.shape[0] == n:
            return _normalised_totals(totals.astype(np.float64), kind) if cp10k else totals.astype(np.float64)

    gi, counts_path = _gene_index(dataset_dir, meta)
    totals = np.zeros(n, dtype=np.float64)
    # Many genes per decode (_scan_matrix). np.add.at adds in the order given,
    # and each cell still takes its genes in gene order, so these are the
    # float64 sums of a gene-by-gene pass over _read_gene, bit for bit.
    for idx, val in _scan_matrix(gi, counts_path):
        if idx.size:
            np.add.at(totals, idx, val)
    # Cache only the full-composition pass: a partial composition's totals
    # are request-specific and would poison every later full-dataset read.
    if full:
        os.makedirs(os.path.dirname(cache), exist_ok=True)
        np.save(cache, totals)
    return _normalised_totals(totals, kind) if cp10k else totals


def _normalised_totals(sums: np.ndarray, kind: dict) -> np.ndarray:
    """Values normalised per cell: the target sum for every cell that expresses
    anything, 0 for one that expresses nothing (left out, as a cell of zero
    counts is)."""
    return np.where(sums > 0, float(kind.get("target_sum") or TARGET_SUM), 0.0)


_STORED: "OrderedDict[tuple, np.ndarray]" = OrderedDict()
_STORED_LOCK = threading.Lock()
_STORED_KEEP = 4           # per-cell arrays kept in memory


def _stored_totals(dataset_dir: str, meta: dict,
                   fields: dict[str, np.ndarray]) -> np.ndarray:
    """Per-cell sum of the matrix's values as stored, the quantity `min_total`
    is compared with (module docstring, Minimum total).

    A counts matrix gives `_total_counts`, the totals CP10K divides by. Any
    other matrix takes one pass, in which the readers' linear values are put
    back on the stored scale, so a log1p matrix sums its logged values. That
    pass is kept in memory and, for a full composition, on disk.
    """
    kind = values_of(meta)
    if kind["kind"] == "counts":
        return _total_counts(dataset_dir, meta, fields)
    n = int(fields["x"].shape[0]) if "x" in fields else int(meta["n_cells"])
    comp = meta.get("_composition")
    key = (os.path.realpath(dataset_dir),
           json.dumps(comp, sort_keys=True) if comp else None,
           _stamp(dataset_dir), n)
    with _STORED_LOCK:
        hit = _STORED.get(key)
        if hit is not None:
            _STORED.move_to_end(key)
            return hit
    full = _is_full_composition(dataset_dir, meta)
    made_for = json.dumps({"values": kind,
                           "transform": (meta.get("genes") or {}).get("transform")},
                          sort_keys=True)
    cache = os.path.join(dataset_dir, "de_cache", "stored_totals.npz")
    totals = None
    if full and os.path.exists(cache):
        try:
            with np.load(cache) as z:
                if z["totals"].shape[0] == n and str(z["made_for"]) == made_for:
                    totals = z["totals"].astype(np.float64)
        except (OSError, ValueError, KeyError):
            totals = None
    if totals is None:
        gi, counts_path = _gene_index(dataset_dir, meta)
        reader = gi.get("_atlas_reader")
        tr = reader.transform if reader is not None else gi.get("transform")
        totals = np.zeros(n, dtype=np.float64)
        for idx, val in _scan_matrix(gi, counts_path):
            if idx.size:
                totals += np.bincount(idx, weights=stored_of(val, tr), minlength=n)[:n]
        if full:
            os.makedirs(os.path.dirname(cache), exist_ok=True)
            tmp = cache + ".tmp.npz"
            np.savez(tmp, totals=totals, made_for=np.array(made_for))
            os.replace(tmp, cache)
    with _STORED_LOCK:
        _STORED[key] = totals
        while len(_STORED) > _STORED_KEEP:
            _STORED.popitem(last=False)
    return totals


def _min_total_of(body: dict) -> float:
    """`min_total` of a request: a number of 0 or more, 0 when absent."""
    raw = body.get("min_total")
    if raw is None:
        return 0.0
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise DiffExpError("bad_min_total",
                           "The minimum total expression must be a number of 0 or more.")
    value = float(raw)
    if not np.isfinite(value) or value < 0:
        raise DiffExpError("bad_min_total",
                           "The minimum total expression must be a number of 0 or more.")
    return value


def _total_edges(hi: float, integer: bool) -> np.ndarray:
    """Edges of the minimum-total histograms: equal steps of log1p from 0 to
    `hi`, so the bulk of the cells and the long upper tail both have room.
    Whole-number totals get whole-number edges, at least 1 apart, so no bin
    falls between two consecutive totals."""
    if not hi > 0:
        return np.array([0.0, 1.0])
    edges = np.expm1(np.linspace(0.0, np.log1p(hi), TOTAL_BINS + 1))
    if integer:
        edges = np.unique(np.round(edges))
    edges[0] = 0.0
    edges[-1] = hi
    return edges


# ---------------------------------------------------------------------------
# Gene matrix access. gene_counts.bin is gene-major: for every gene one block
# of its cell indices and values in the packed layout of backend/genecodec.py,
# which `_read_gene` decodes back to exactly the arrays that were written. An
# index not marked `"layout": "packed"` is refused (GeneLayoutDiffExpError),
# never read as a dataset without genes.
#
# Two dataset shapes reach this API. A convert.py dataset has ONE root
# gene_index.json / gene_counts.bin pair. A sharded atlas has one pair PER
# SECTION under sections/<sid>/ and no root pair at all. For an atlas,
# `_gene_index` returns a gene-index-shaped dict for the SAME composition the
# cell arrays were composed with (compose_cells), plus a reader `_read_gene`
# dispatches to, so every reader of the gene matrix (this module, moran, lr,
# similar_genes, ...) keeps the same open(counts_path) + _read_gene(fh, gi, g)
# pattern for both shapes.
# ---------------------------------------------------------------------------


# ---------------------------------------------------------------------------
# Genes a section did not measure.
#
# A multi-section dataset whose sections were measured on different panels (a
# Xenium 5K section beside a ~500-gene MERFISH one) keeps the UNION of the
# genes: backend/atlas.py and convert.py's multi-section import. A section
# holds an EMPTY column for a gene it did not measure, so `_read_gene` returns
# nothing for those cells — exactly what it returns for a measured zero. The
# difference is recorded beside the matrix, as each section's
# `unmeasured_genes` in meta.json, and GenePanels turns it into per-cell masks
# so an analysis can leave those cells out of a gene's statistic instead of
# counting them as zero expression.
#
# Cost model: the cells a gene is missing from are always WHOLE sections, so a
# gene's missingness is the tuple of sections lacking it (its "signature"), and
# a dataset has only as many distinct signatures as it has distinct panels.
# Everything per-cell is computed once per signature and cached; a gene every
# section measured costs a dict lookup.
# ---------------------------------------------------------------------------
class GenePanels:
    """Which cells' sections did not measure which gene, for one gene index.

    `groups` holds one entry per section that lacks some gene, in the index
    space the gene reads live in: {"section_id", "range": (lo, hi)} for an
    atlas composition (a shard is one contiguous run of composed cells), or
    {"section_id", "code"} for a flat dataset, whose cells carry their section
    as `section_idx`. `by_gene` maps a gene index to the positions in `groups`
    lacking it; a gene it does not list was measured everywhere.
    """

    def __init__(self, n_cells: int, groups=(), by_gene=None,
                 section_codes=None):
        self.n_cells = int(n_cells)
        self.groups = list(groups)
        self._by_gene = dict(by_gene or {})
        self._section_codes = section_codes     # callable -> per-cell section_idx
        self._codes = None
        self._masks: dict = {}

    @property
    def partial(self) -> bool:
        """True when some gene is missing from some cells of this dataset."""
        return bool(self._by_gene)

    def lacking(self, gene_idx: int) -> tuple:
        """The signature of one gene: positions in `groups` that did not
        measure it. () — falsy — when every section did."""
        return self._by_gene.get(int(gene_idx), ())

    def section_ids(self, sig) -> list:
        return [self.groups[k]["section_id"] for k in sig]

    def mask(self, sig) -> np.ndarray:
        """Boolean over cells, True where the cell's section is in `sig`
        (i.e. did not measure a gene with that signature). Cached."""
        hit = self._masks.get(sig)
        if hit is not None:
            return hit
        out = np.zeros(self.n_cells, dtype=bool)
        for k in sig:
            grp = self.groups[k]
            if "range" in grp:
                lo, hi = grp["range"]
                out[lo:hi] = True
            else:
                if self._codes is None:
                    self._codes = np.asarray(self._section_codes())
                out |= self._codes == grp["code"]
        self._masks[sig] = out
        return out

    def unmeasured_mask(self, gene_idx: int):
        """Boolean over cells, True where `gene_idx` was not measured; None
        when every cell's section measured it (the common case, no array)."""
        sig = self.lacking(gene_idx)
        return self.mask(sig) if sig else None

    def measured_sizes(self, sig, *cell_masks) -> tuple:
        """For each boolean mask, how many of its cells measured a gene with
        signature `sig`. Callers keep the answer per signature: there are as
        few signatures as there are distinct panels."""
        if not sig:
            return tuple(int(m.sum()) for m in cell_masks)
        um = self.mask(sig)
        return tuple(int((m & ~um).sum()) for m in cell_masks)


_NO_PANELS = GenePanels(0)


def gene_panels(gi: dict) -> GenePanels:
    """The GenePanels a `_gene_index` dict carries; an empty one (every gene
    measured everywhere) for a dict that has none."""
    return gi.get("_panels") or _NO_PANELS


def _flat_panels(dataset_dir: str, meta: dict, n_cells: int) -> GenePanels:
    """GenePanels for a convert.py dataset: its meta.json `sections[]` carry
    `unmeasured_genes` (indices into gene_index.json's `genes`) when a
    multi-section import joined different panels."""
    if meta is None:
        try:
            meta = _load_meta(dataset_dir)
        except (OSError, ValueError):
            return GenePanels(n_cells)
    groups, by_gene = [], {}
    for s in meta.get("sections") or []:
        miss = s.get("unmeasured_genes")
        if not miss:
            continue
        k = len(groups)
        groups.append({"section_id": s.get("section_id"), "code": int(s.get("index") or 0)})
        for g in miss:
            by_gene.setdefault(int(g), []).append(k)
    if not groups:
        return GenePanels(n_cells)
    return GenePanels(
        n_cells, groups, {g: tuple(v) for g, v in by_gene.items()},
        section_codes=lambda: _load_cells_bin(dataset_dir, meta)["section_idx"])


def _gene_index(dataset_dir: str, meta: dict = None) -> tuple[dict, str]:
    """(gene index dict, counts path) for flat AND sharded-atlas datasets.

    For an atlas the returned dict mimics the flat schema (genes, nnz,
    lengths, max_counts, n_cells, ...) computed for the current composition,
    and carries a private `_atlas_reader` that `_read_gene` dispatches to.
    The returned path is os.devnull so `open(counts_path, "rb")` at every
    existing call site stays valid — and unused.

    `meta` matters for atlases: pass the SAME dict the cell arrays were
    composed from, so a caller-bound composition (`meta["_composition"]`, set
    by serve.py's _apply_atlas_composition and by communities.py) yields gene
    vectors in the same composed index space as `_load_cells_bin`'s output.
    With meta=None the meta is read from disk, which can only ever produce
    the default composition (every section, full detail).

    Both shapes carry `_panels`, a GenePanels: which cells' sections did not
    measure which gene. Read it with `gene_panels(gi)`.

    An index (root or shard) that is not in the packed layout raises a
    GeneLayoutDiffExpError (code "gene_layout"): the dataset has to be
    converted again from its source.
    """
    root = os.path.join(dataset_dir, "gene_index.json")
    if os.path.exists(root):
        with open(root, "r") as f:
            gi = json.load(f)
        check_gene_index(gi, "gene_index.json")
        gi["_panels"] = _flat_panels(dataset_dir, meta, int(gi.get("n_cells") or 0))
        return gi, os.path.join(dataset_dir, "gene_counts.bin")
    if meta is None:
        meta = _load_meta(dataset_dir)
    if meta.get("atlas"):
        from backend.atlas import default_composition
        comp = meta.get("_composition") or default_composition(meta)
        reader = _AtlasGeneReader(dataset_dir, meta, comp)
        return reader.as_gene_index(), os.devnull
    # Not an atlas and no root index: the open() raises FileNotFoundError.
    with open(root, "r") as f:
        json.load(f)
    raise DiffExpError("no_gene_index",
                       f"{dataset_dir} has no gene_index.json.")


class _AtlasGeneReader:
    """Per-gene reads across every shard of a composed atlas.

    Mirrors atlas.compose_gene_vector, but is built ONCE per (dataset,
    composition): each shard's gene_index.json is parsed a single time and
    the per-gene retained-entry cut for the composition's count is
    precomputed, so a full-matrix scan (compute_diffexp, _total_counts,
    moran's global pass) costs one JSON parse per shard instead of one per
    shard PER GENE.

    Returned indices live in the composed index space compose_cells builds
    for the same composition: shard-local row plus the cumulative count of
    the shards before it. Shard rows are a seeded permutation with
    ascending-sorted CSC indices, so an LOD prefix of `count` rows keeps
    exactly the first `cut` entries of each gene's column.
    """

    def __init__(self, dataset_dir: str, meta: dict, composition):
        from backend.atlas import _gene_cuts_for_count
        from backend.convert import _safe_name

        g_meta = meta.get("genes") or {}
        self.genes = list(g_meta.get("genes") or [])
        self.value_dtype = g_meta.get("value_dtype", "u16")
        # A recorded transform (the file's): values come back linear, as from
        # _read_gene. None for counts. expression.detect_dataset clears it to
        # read the values as stored.
        self.transform = g_meta.get("transform") or None
        sec_cells = {s.get("section_id"): int(s.get("n_cells") or 0)
                     for s in meta.get("sections") or []}
        # Looked up by section_id, not position: a composition-bound meta
        # (serve._apply_atlas_composition) lists only the composed sections.
        sec_missing = {s.get("section_id"): s.get("unmeasured_genes")
                       for s in meta.get("sections") or []
                       if s.get("unmeasured_genes")}
        groups, by_gene = [], {}
        self._parts = []            # (bin path, shard gi, base index, cuts)
        pos = 0
        for entry in composition:
            sid = entry["section_id"]
            count = int(entry.get("count") or 0)
            sec_dir = os.path.join(dataset_dir, "sections", _safe_name(sid))
            gi = None
            try:
                with open(os.path.join(sec_dir, "gene_index.json"), "r") as fh:
                    gi = json.load(fh)
            except (OSError, ValueError):
                pass
            if gi is not None:
                # Outside the try: a shard not in the packed layout is refused,
                # never composed as a shard without a gene index (empty genes).
                check_gene_index(gi, f"sections/{_safe_name(sid)}/gene_index.json")
                # compose_cells' exact rule: an absent or ZERO count means
                # the full shard (`entry.get("count") or on_disk`); a
                # NEGATIVE count clamps to zero rows (`max(0, min(...))`).
                if count == 0:
                    count = int(gi["n_cells"])
                count = max(0, min(count, int(gi["n_cells"])))
                if not self.genes:
                    # Shard gene lists are identical by construction
                    # (build_atlas writes every shard over the atlas's union
                    # list; a gene a section lacks is an empty column).
                    self.genes = list(gi.get("genes") or [])
                cuts = _gene_cuts_for_count(sec_dir, gi, count,
                                            len(gi["genes"]))
                self._parts.append(
                    (os.path.join(sec_dir, "gene_counts.bin"), gi, pos,
                     np.asarray(cuts, dtype=np.int64)))
            else:
                # No readable gene index: compose_cells would still compose
                # the shard, so mirror its row count via the section's
                # declared size or the base offsets of every later shard
                # shift and gene values land on other sections' cells.
                if count == 0:
                    count = sec_cells.get(sid, 0)
                count = max(0, count)
            if sec_missing.get(sid) and count > 0:
                k = len(groups)
                groups.append({"section_id": sid, "range": (pos, pos + count)})
                for g in sec_missing[sid]:
                    by_gene.setdefault(int(g), []).append(k)
            pos += count
        self.n_cells = pos
        self.panels = GenePanels(pos, groups,
                                 {g: tuple(v) for g, v in by_gene.items()})
        # Read-ahead for a pass over the genes (read): per part, the run it
        # decoded ahead, (first gene, end gene, indptr, indices, values), the
        # shard's cumulative nnz, and whether it reads directly from now on.
        self._last, self._streak = -2, 0
        self._ahead = [None] * len(self._parts)
        self._cum = [None] * len(self._parts)
        self._direct = [False] * len(self._parts)

    def read(self, gene_idx: int) -> tuple[np.ndarray, np.ndarray]:
        """(composed cell indices uint32, values float64) for one gene.

        In a pass over the genes (the third gene in a row asked for right
        after the one before it) each shard decodes a run of genes ahead
        (_run_ahead), and genes a held run covers come from it; any other
        request reads its blocks directly. The same arrays either way."""
        g = int(gene_idx)
        self._streak = self._streak + 1 if g == self._last + 1 else 0
        self._last = g
        sequential = self._streak >= 2
        idx_parts, val_parts = [], []
        for p, (path, gi, base, cuts) in enumerate(self._parts):
            nnz, length = gi["nnz"][g], gi["lengths"][g]
            if (nnz == 0) != (length == 0):
                # read_gene's rule, also where the cut below would skip it.
                raise genecodec.GeneLayoutError(
                    f"gene {g}: {nnz} entries with a {length}-byte block")
            cut = int(cuts[g])
            if cut <= 0:
                continue
            run = self._ahead[p]
            if (run is None or not run[0] <= g < run[1]) and sequential and not self._direct[p]:
                run = self._run_ahead(p, g)
            if run is not None and run[0] <= g < run[1]:
                a, b = run[2][g - run[0]], run[2][g - run[0] + 1]
                idx, val = run[3][a:b], run[4][a:b]
            else:
                with open(path, "rb") as fh:
                    # The first `cut` entries, reading only their bytes.
                    idx, val = genecodec.read_gene(fh, gi, g, cut=cut)
            idx_parts.append(idx + np.uint32(base))
            val_parts.append(val.astype(np.float64))
        if not idx_parts:
            return np.zeros(0, dtype=np.uint32), np.zeros(0, dtype=np.float64)
        val = np.concatenate(val_parts)
        if self.transform and self.transform.get("log1p"):
            val = linear_of(val, self.transform)
        return np.concatenate(idx_parts), val

    def _run_ahead(self, p: int, g: int):
        """Part p's genes from g on, about READ_AHEAD_ENTRIES entries of whole
        blocks decoded at once (genecodec.decode_blocks) and cut to each gene's
        first `cut` entries, held in place of the part's last run. On a block
        that does not decode, None and direct reads for this part from then on,
        so a broken gene still raises when it is read."""
        path, gi, base, cuts = self._parts[p]
        if self._cum[p] is None:
            self._cum[p] = np.cumsum(np.asarray(gi["nnz"], dtype=np.int64))
        cum = self._cum[p]
        end = int(np.searchsorted(cum, (cum[g - 1] if g else 0) + READ_AHEAD_ENTRIES, side="right"))
        end = min(len(cuts), max(end, g + 1))
        cut = cuts[g:end]
        nnz = np.asarray(gi["nnz"][g:end], dtype=np.int64)
        want = g + np.flatnonzero(cut > 0)
        try:
            indptr, idx, val = genecodec.decode_blocks(_file_bytes(path), gi, want)
        except (genecodec.GeneLayoutError, KeyError):
            self._ahead[p], self._direct[p] = None, True
            return None
        take = np.clip(np.minimum(cut, nnz), 0, None)       # read_gene's min(cut, nnz)
        counts = np.diff(indptr)
        if not np.array_equal(take[want - g], counts):
            within = np.arange(idx.size, dtype=np.int64) - np.repeat(indptr[:-1], counts)
            keep = within < np.repeat(take[want - g], counts)
            idx, val = idx[keep], val[keep]
        ptr = np.zeros(end - g + 1, dtype=np.int64)
        np.cumsum(take, out=ptr[1:])
        run = (g, end, ptr, idx, val)
        self._ahead[p] = run
        return run

    def scan(self):
        """What `read` returns for every gene, (composed cell indices uint32,
        values float64), shard by shard and many genes per decode: for a pass
        that only sums per cell (_scan_matrix). A cell lies in one shard, so
        its sums still take its genes in gene order.

        Whole blocks are decoded and cut to each gene's retained entries, the
        same first `cut` entries `read` takes. Every gene is checked first,
        those the cuts skip too, as `read` checks them."""
        n_genes = len(self.genes)
        for path, gi, base, cuts in self._parts:
            _check_entries(gi, n_genes)
            cut = cuts[np.arange(n_genes)]
            want = np.flatnonzero(cut > 0)
            if not want.size:
                continue
            raw = _file_bytes(path)
            for run in _gene_runs(want, gi["nnz"]):
                indptr, idx, val = genecodec.decode_blocks(raw, gi, run)
                counts = np.diff(indptr)
                within = np.arange(idx.size, dtype=np.int64) - np.repeat(indptr[:-1], counts)
                keep = within < np.repeat(cut[run], counts)
                out = val[keep].astype(np.float64)
                if self.transform and self.transform.get("log1p"):
                    out = linear_of(out, self.transform)
                yield idx[keep] + np.uint32(base), out

    def scan_genes(self, cells=None):
        """`scan`, keeping each entry's gene and its value as stored: (genes
        int64, indptr int64, composed cell indices uint32, stored values,
        transform), gene genes[j]'s entries at indptr[j]:indptr[j+1];
        `_linear_values` turns stored values into what `read` returns. A gene
        comes once per shard holding any of its retained entries, with
        exactly the entries `read` returns there. With `cells` (a boolean
        mask over the composed cells) a shard holding none of them is not
        read at all."""
        n_genes = len(self.genes)
        bases = [part[2] for part in self._parts] + [self.n_cells]
        for k, (path, gi, base, cuts) in enumerate(self._parts):
            if cells is not None and not cells[base:bases[k + 1]].any():
                continue
            _check_entries(gi, n_genes)
            cut = cuts[np.arange(n_genes)]
            want = np.flatnonzero(cut > 0)
            if not want.size:
                continue
            raw = _file_bytes(path)
            for run in _gene_runs(want, gi["nnz"]):
                indptr, idx, val = genecodec.decode_blocks(raw, gi, run)
                counts = np.diff(indptr)
                take = np.minimum(cut[run], counts)
                if not np.array_equal(take, counts):
                    within = np.arange(idx.size, dtype=np.int64) - np.repeat(indptr[:-1], counts)
                    keep = within < np.repeat(take, counts)
                    idx, val = idx[keep], val[keep]
                    indptr = np.zeros(run.size + 1, dtype=np.int64)
                    np.cumsum(take, out=indptr[1:])
                yield run, indptr, idx + np.uint32(base), val, self.transform

    def check_entries(self) -> None:
        """read_gene's rule over every shard's index at once (_check_entries):
        for a pass that skips genes by their counts and never reads them."""
        n_genes = len(self.genes)
        for _path, gi, _base, _cuts in self._parts:
            _check_entries(gi, n_genes)

    def as_gene_index(self) -> dict:
        """A dict shaped like a root gene_index.json, for this composition.

        `nnz` counts the entries retained at the composition's LOD cuts (the
        entries `read` actually returns), and `lengths` is synthesized from
        it so loops shaped `range(len(gi["lengths"]))` keep working. There
        are deliberately NO `offsets`: byte offsets have no meaning across
        shards, and any code that seeks with them instead of calling
        `_read_gene` should fail loudly rather than read garbage.
        """
        n_genes = len(self.genes)
        nnz = np.zeros(n_genes, dtype=np.int64)
        mx = np.zeros(n_genes, dtype=np.float64)
        item = 2 if self.value_dtype == "u16" else 4
        for _path, gi, _base, cuts in self._parts:
            nnz += cuts[:n_genes]
            mx = np.maximum(mx, np.asarray(gi["max_counts"][:n_genes],
                                           dtype=np.float64))
        return {
            "atlas": True,
            "n_cells": int(self.n_cells),
            "n_genes": n_genes,
            "genes": self.genes,
            "value_dtype": self.value_dtype,
            "nnz": nnz.tolist(),
            "lengths": (nnz * (4 + item)).tolist(),
            "max_counts": mx.tolist(),
            "total_nnz": int(nnz.sum()),
            "_atlas_reader": self,
            "_panels": self.panels,
        }


def _read_gene(fh, gi: dict, gene_idx: int) -> tuple[np.ndarray, np.ndarray]:
    """(cell indices uint32, values float64) of one gene, linear (a log1p
    transform undone). An empty gene of a flat dataset is (uint32[0],
    float32[0]); of an atlas, (uint32[0], float64[0])."""
    reader = gi.get("_atlas_reader")
    if reader is not None:
        return reader.read(gene_idx)
    if gi.get("layout") != genecodec.LAYOUT:
        check_gene_index(gi)          # an index loaded without the check
    length = gi["lengths"][gene_idx]
    nnz = gi["nnz"][gene_idx]
    if length == 0 and nnz == 0:
        return np.zeros(0, dtype=np.uint32), np.zeros(0, dtype=np.float32)
    # Only one of the two 0 is a broken index entry: read_gene raises GeneLayoutError.
    idx, val = genecodec.read_gene(fh, gi, gene_idx)
    val = val.astype(np.float64)
    # Stored as log1p(x) (base e or 2) by a gene transform, the import's or the
    # file's: the readers here want x (module docstring).
    tr = gi.get("transform")
    if tr and tr.get("log1p"):
        val = linear_of(val, tr)
    return idx, val


def _check_entries(gi: dict, n: Optional[int] = None) -> None:
    """genecodec.read_gene's rule over a whole index (its first `n` genes): an
    entry with exactly one of nnz and length 0 raises GeneLayoutError, never
    reads as an empty gene, also in a pass that skips genes by their counts."""
    nnz = np.asarray(gi["nnz"][:n], dtype=np.int64)
    lengths = np.asarray(gi["lengths"][:n], dtype=np.int64)
    bad = np.flatnonzero((nnz == 0) != (lengths == 0))
    if bad.size:
        g = int(bad[0])
        raise genecodec.GeneLayoutError(
            f"gene {g}: {int(nnz[g])} entries with a {int(lengths[g])}-byte block")


def _gene_runs(genes, nnz, limit: int = SCAN_ENTRIES) -> list:
    """`genes` cut into consecutive pieces of about `limit` entries (by `nnz`);
    a gene with more is a piece of its own. Bounds the memory of a decode of
    many genes at once."""
    genes = np.asarray(genes, dtype=np.int64)
    cum = np.cumsum(np.asarray(nnz, dtype=np.int64)[genes])
    out, s = [], 0
    while s < genes.size:
        e = int(np.searchsorted(cum, (cum[s - 1] if s else 0) + limit, side="right"))
        e = min(genes.size, max(e, s + 1))
        out.append(genes[s:e])
        s = e
    return out


def _file_bytes(path: str) -> np.ndarray:
    """A whole gene file as a read-only uint8 memmap (np.memmap refuses an
    empty file, which holds no block: an empty array then)."""
    if os.path.getsize(path) == 0:
        return np.zeros(0, dtype=np.uint8)
    return np.memmap(path, dtype=np.uint8, mode="r")


def _scan_matrix(gi: dict, counts_path: str):
    """Every gene's entries as `_read_gene` gives them (cell indices uint32,
    linear values float64), concatenated a run of genes at a time and decoded
    together (genecodec.decode_blocks): for a pass that only sums per cell,
    which adds each cell's genes in gene order either way."""
    reader = gi.get("_atlas_reader")
    if reader is not None:
        yield from reader.scan()
        return
    if gi.get("layout") != genecodec.LAYOUT:
        check_gene_index(gi)          # an index loaded without the check
    raw = _file_bytes(counts_path)
    tr = gi.get("transform") or {}
    for run in _gene_runs(np.arange(len(gi["lengths"])), gi["nnz"]):
        _, idx, val = genecodec.decode_blocks(raw, gi, run)
        val = val.astype(np.float64)
        if tr.get("log1p"):
            val = linear_of(val, tr)
        yield idx, val


def _scan_genes(gi: dict, counts_path: str, cells=None):
    """`_scan_matrix`, keeping each entry's gene and its value as stored:
    (genes int64, indptr int64, cell indices uint32, stored values,
    transform), gene genes[j]'s entries at indptr[j]:indptr[j+1], the entries
    `_read_gene` returns for it; `_linear_values` turns any subset of the
    stored values into its values. An atlas gives a gene once per shard
    (_AtlasGeneReader.scan_genes), and skips the shards holding none of
    `cells` (a boolean mask) when given one."""
    reader = gi.get("_atlas_reader")
    if reader is not None:
        yield from reader.scan_genes(cells)
        return
    if gi.get("layout") != genecodec.LAYOUT:
        check_gene_index(gi)          # an index loaded without the check
    raw = _file_bytes(counts_path)
    tr = gi.get("transform") or None
    for run in _gene_runs(np.arange(len(gi["lengths"])), gi["nnz"]):
        indptr, idx, val = genecodec.decode_blocks(raw, gi, run)
        yield run, indptr, idx, val, tr


def _linear_values(val: np.ndarray, transform) -> np.ndarray:
    """Stored values as `_read_gene` returns them: float64, a log1p transform
    undone. Element by element, so a subset converts to the same numbers."""
    out = val.astype(np.float64)
    if transform and transform.get("log1p"):
        out = linear_of(out, transform)
    return out


# ---------------------------------------------------------------------------
# Statistics.
# ---------------------------------------------------------------------------
def _rank_sum_p(v_a: np.ndarray, v_b: np.ndarray,
                n_a: int, n_b: int) -> tuple[float, float]:
    """Two-sided Wilcoxon rank-sum p-value with the zeros left IMPLICIT.

    `v_a`/`v_b` hold only the NON-ZERO normalized values of each group; the
    remaining cells are zeros. Materializing those zeros would cost one array
    the size of both groups per gene, so instead they are handled analytically:
    every zero ties at the bottom of the ranking and therefore shares the
    average rank (n_zero + 1) / 2.

    Returns (z, p). The sign of z follows group A: z > 0 means A ranks higher.
    """
    from scipy.stats import rankdata, norm

    n = n_a + n_b
    k_a, k_b = v_a.size, v_b.size
    n_zero = n - k_a - k_b
    if n_zero < 0:                        # defensive: more values than cells
        raise DiffExpError("internal", "value count exceeds group size")

    # Ranks of the non-zero values, offset past the zero block.
    if k_a + k_b:
        ranks = rankdata(np.concatenate([v_a, v_b])) + n_zero
        r_a_nonzero = float(ranks[:k_a].sum())
    else:
        r_a_nonzero = 0.0
    r_a = (n_a - k_a) * (n_zero + 1) / 2.0 + r_a_nonzero

    u_a = r_a - n_a * (n_a + 1) / 2.0
    mu = n_a * n_b / 2.0

    # Tie correction, including the single big tie group formed by the zeros.
    tie_term = 0.0
    if n_zero > 1:
        tie_term += n_zero ** 3 - n_zero
    if k_a + k_b:
        _, counts = np.unique(np.concatenate([v_a, v_b]), return_counts=True)
        tied = counts[counts > 1].astype(np.float64)
        if tied.size:
            tie_term += float((tied ** 3 - tied).sum())
    var = n_a * n_b / 12.0 * ((n + 1) - tie_term / (n * (n - 1)))
    if var <= 0:                          # every value identical -> no evidence
        return 0.0, 1.0
    # Continuity correction: U is discrete, the normal is not, so shrink the
    # deviation by half a step before comparing. This is scipy's default for
    # mannwhitneyu(method="asymptotic") and makes the p-value slightly more
    # conservative; the test cross-checks against scipy for exactly this
    # reason. Never let the correction push the deviation past zero.
    dev = u_a - mu
    corrected = np.sign(dev) * max(abs(dev) - 0.5, 0.0)
    z = corrected / np.sqrt(var)
    p = float(2.0 * norm.sf(abs(z)))
    return float(z), p


def _neg_log10_two_sided(z: float) -> float:
    """-log10 of the two-sided normal p for z, computed in LOG space.

    2 * norm.sf(|z|) underflows to exactly 0 past |z| ~ 38, which a large
    comparison reaches for hundreds of genes; norm.logsf does not, so the
    evidence stays finite and ordered however strong it is. 0 for z = 0.
    """
    from scipy.stats import norm
    lp = float(np.log(2.0) + norm.logsf(abs(z)))
    return max(0.0, -lp / float(np.log(10.0)))


def bh_neg_log10(nlp: np.ndarray) -> np.ndarray:
    """Benjamini-Hochberg on -log10 p, returning -log10 q.

    The same step-up as benjamini_hochberg(), in log space: rank by p
    ascending (-log10 p descending), q_(i) = min over j >= i of p_(j) * n / j,
    i.e. -log10 q_(i) = max over j >= i of (-log10 p_(j) - log10(n / j)),
    clipped at 0 (q <= 1). Exact where the linear q underflows to 0.
    """
    v = np.asarray(nlp, dtype=np.float64)
    n = v.size
    if n == 0:
        return v
    order = np.argsort(-v, kind="stable")
    ranks = np.arange(1, n + 1, dtype=np.float64)
    adj = v[order] - np.log10(n / ranks)
    adj = np.maximum.accumulate(adj[::-1])[::-1]
    out = np.empty(n, dtype=np.float64)
    out[order] = np.maximum(adj, 0.0)
    return out


def benjamini_hochberg(pvals: np.ndarray) -> np.ndarray:
    """Benjamini-Hochberg FDR. statsmodels is not in the server environment.

    Standard step-up procedure: sort ascending, scale each p by n/rank, then
    enforce monotonicity from the largest p downwards so a q-value is never
    smaller than one belonging to a larger p. Clipped to 1.
    """
    p = np.asarray(pvals, dtype=np.float64)
    n = p.size
    if n == 0:
        return p
    order = np.argsort(p, kind="stable")
    ranked = p[order] * n / np.arange(1, n + 1)
    ranked = np.minimum.accumulate(ranked[::-1])[::-1]
    out = np.empty(n, dtype=np.float64)
    out[order] = np.clip(ranked, 0.0, 1.0)
    return out


# ---------------------------------------------------------------------------
# Cache.
# ---------------------------------------------------------------------------
def _param_hash(params: dict) -> str:
    """Stable sha1 of everything that changes the numbers.

    Excludes the dataset name — the cache already lives under that dataset.
    """
    keys = ("field", "group_a", "group_b", "method", "section_filter", "version")
    src = {k: params.get(k) for k in keys}
    # Present only when cells are filtered, so an unfiltered comparison keeps
    # the key it has without the filter.
    if params.get("min_total"):
        src["min_total"] = float(params["min_total"])
    # Present only when a caller sets them (a field comparison always sets
    # `design`), so a caller that never does (communities.py) keeps its keys:
    # the test rules, the rows an atlas request reads (composition_key) and
    # the category the groups are restricted to.
    for k in ("design", "composition", "within"):
        if params.get(k) is not None:
            src[k] = params[k]
    blob = json.dumps(src, sort_keys=True, default=str).encode("utf-8")
    return hashlib.sha1(blob).hexdigest()


def _cache_paths(dataset_dir: str, key: str) -> str:
    return os.path.join(dataset_dir, "de_cache", f"{key}.json")


# ---------------------------------------------------------------------------
# Group resolution, shared by the three endpoints.
# ---------------------------------------------------------------------------
def _request_meta(dataset_dir: str, body: dict) -> tuple[dict, dict]:
    """(the dataset's meta.json, the meta a request computes on). For an
    atlas the second is bound to the sections the request shows, every row of
    each (backend/atlas.py statistics_meta), or to every section when the
    request names none; for any other dataset the two are the same dict."""
    from backend.atlas import statistics_meta
    disk = _load_meta(dataset_dir)
    try:
        return disk, statistics_meta(disk, body)
    except ValueError as exc:
        raise DiffExpError("unknown_section", str(exc)) from None


def _section_codes(meta: dict, fields: dict) -> tuple[np.ndarray, list]:
    """Per cell, the position of its section among the sections the request
    reads (int64), and those sections' ids in that order. An atlas's composed
    cells carry it as `section_idx`, in composition order. A flat dataset's
    cells carry their section's `index` as `section_idx` when it has several
    sections; otherwise every cell is in its one section."""
    n = int(fields["x"].shape[0]) if "x" in fields else int(meta["n_cells"])
    if meta.get("atlas"):
        from backend.atlas import default_composition
        comp = meta.get("_composition") or default_composition(meta)
        return (np.asarray(fields["section_idx"], dtype=np.int64),
                [str(c["section_id"]) for c in comp])
    secs = meta.get("sections") or []
    raw = fields.get("section_idx")
    if raw is None:
        ids = [str(secs[0].get("section_id"))] if len(secs) == 1 else ["all"]
        return np.zeros(n, dtype=np.int64), ids
    codes = np.asarray(raw, dtype=np.int64)
    by_index = {int(s.get("index", k)): str(s.get("section_id")) for k, s in enumerate(secs)}
    count = max([len(secs)] + [i + 1 for i in by_index]
                + ([int(codes.max()) + 1] if codes.size else []))
    return codes, [by_index.get(i, str(i)) for i in range(count)]


def _field_codes(meta: dict, fields: dict, entry: dict,
                 sec: np.ndarray, ids: list) -> np.ndarray:
    """Per-cell level codes of a comparison category: the stored column, or
    for a section covariate each cell's section's level (missing_idx where
    the section has none)."""
    cov = entry.get("covariate")
    if cov is None:
        col = fields.get(entry["field"])
        if col is None:
            raise DiffExpError("missing_column",
                               f"This dataset has no per-cell column {entry['field']!r}.")
        return np.asarray(col)
    by_id = {str(s.get("section_id")): s for s in meta.get("sections") or []}
    per = np.full(max(1, len(ids)), int(entry["missing_idx"]), dtype=np.int64)
    for i, sid in enumerate(ids):
        value = ((by_id.get(sid) or {}).get("covariates") or {}).get(cov)
        if value is not None and _level_text(value) in entry["levels"]:
            per[i] = entry["levels"].index(_level_text(value))
    return per[sec]


def _section_filter(body: dict, disk_meta: dict, ids: list) -> Optional[int]:
    """The position, among the sections a request reads, of the one section
    `section_filter` names (a section id, or that position as an integer);
    None without one. A section the request cannot read is refused."""
    raw = body.get("section_filter")
    if raw is None:
        return None
    if isinstance(raw, (bool, np.bool_)) or not isinstance(raw, (int, np.integer, str)):
        raise DiffExpError(
            "bad_section",
            "section_filter must be a section id, or a section's position "
            "among the sections shown (an integer from 0).")
    if not isinstance(raw, str):
        raw = int(raw)
        if 0 <= raw < len(ids):
            return raw
        raise DiffExpError(
            "unknown_section",
            f"There is no section {raw}: this comparison reads {len(ids)} "
            f"section{'' if len(ids) == 1 else 's'}, numbered from 0.")
    if raw in ids:
        return ids.index(raw)
    if raw in {str(s.get("section_id")) for s in disk_meta.get("sections") or []}:
        raise DiffExpError(
            "unknown_section",
            f"Section {raw!r} is not among the sections shown. Show it to "
            "compare within it.")
    raise DiffExpError("unknown_section", f"This dataset has no section {raw!r}.")


def _method_of(body: dict) -> str:
    """`method` of a request: "auto" (the default: sections as replicates
    where the design allows) or "wilcoxon" (cells compared one by one)."""
    raw = body.get("method")
    if raw in (None, "", "auto"):
        return "auto"
    if raw == "wilcoxon":
        return "wilcoxon"
    raise DiffExpError("bad_method",
                       'method must be "auto" or "wilcoxon".')


class _Comparison:
    """What one request compares, resolved once for the three endpoints.

    meta          the meta the request computes on (_request_meta)
    entry         the category (categorical_fields / section_covariate_fields)
    fields        the per-cell fields of the cells read
    sections      per-cell section position (_section_codes); `section_ids`
                  the sections' ids in that order
    mask_a/mask_b the cells compared; for a pseudobulk only those of the
                  replicate sections
    totals        CP10K totals (_total_counts)
    test          "wilcoxon" | "pseudobulk_paired_t" | "pseudobulk_welch"
    params        the cache key's parameters
    """

    def __init__(self, **kw):
        self.__dict__.update(kw)

    @property
    def n_a(self) -> int:
        return int(self.mask_a.sum())

    @property
    def n_b(self) -> int:
        return int(self.mask_b.sum())

    def scope(self) -> dict:
        """The sections the request reads, for the summary: their ids in
        order, how many the dataset has, the one `section_filter` kept, and
        the category the groups were restricted to."""
        total = len(self.disk_meta.get("sections") or []) if self.meta.get("atlas") \
            else len(self.section_ids)
        out = {"sections": list(self.section_ids),
               "n_sections": len(self.section_ids),
               "n_sections_total": max(total, len(self.section_ids)),
               "section_filter": (None if self.section_pos is None
                                  else self.section_ids[self.section_pos]),
               "all_cells": True}
        if self.within:
            out["within"] = dict(self.within)
        return out

    def labels(self) -> dict:
        e = self.entry
        return {"field": e["field"], "field_label": e["label"],
                "group_a": self.group_a, "group_b": self.group_b,
                "color_a": e["colors"].get(self.group_a),
                "color_b": e["colors"].get(self.group_b)}

    def describe(self) -> dict:
        """The summary keys every test adds: which test, how many sections
        each group's cells come from, and the scope."""
        sec = self.sections
        a = np.unique(sec[self.mask_a]) if self.n_a else np.zeros(0, dtype=np.int64)
        b = np.unique(sec[self.mask_b]) if self.n_b else np.zeros(0, dtype=np.int64)
        out = {"test": self.test,
               "n_sections_a": int(a.size), "n_sections_b": int(b.size),
               "n_sections": int(np.union1d(a, b).size),
               "scope": self.scope()}
        if self.section_pos is not None:
            # Also at the top, where the analysis ledger reads it.
            out["section_filter"] = self.section_ids[self.section_pos]
        if self.test == "wilcoxon":
            # Why the cells were compared one by one, in numbers: how many
            # sections hold PSEUDOBULK_MIN_CELLS of each group (a per-cell
            # test asked for by `method` says so instead).
            out["method_requested"] = self.method
            out["n_sections_usable"] = int(self.n_usable)
            out["pseudobulk_min_cells"] = PSEUDOBULK_MIN_CELLS
            out["pseudobulk_min_sections"] = PSEUDOBULK_MIN_PAIRED
        return out


def _comparison(dataset_dir: str, body: dict, *, for_totals: bool = False) -> _Comparison:
    """Resolve a request into the two groups' cells and the test.

    Scope (module docstring): the sections the request shows at full detail,
    then `section_filter`, `within_field`/`within_level`, cells with a zero
    total left out, and `min_total`. Then the design: a section covariate is
    compared between sections (Welch), a per-cell annotation between paired
    section means when enough sections hold both groups, else cell by cell.

    `for_totals` stops before `min_total` and the design, with the masks over
    every cell of the two groups in scope: what the minimum-total histograms
    describe.
    """
    field = body.get("field")
    if not field or not isinstance(field, str):
        raise DiffExpError("missing_field", "Select a category first.")
    disk_meta, meta = _request_meta(dataset_dir, body)
    entry = _resolve_field(meta, field)

    name_a = body.get("group_a")
    name_b = body.get("group_b")
    if not name_a or not name_b:
        raise DiffExpError("missing_groups", "Select both comparison groups.")
    if name_a == name_b:
        raise DiffExpError(
            "identical_groups",
            "Group A and Group B must be different levels of the same category.")

    idx_a = _level_index(entry, name_a, "A")
    idx_b = _level_index(entry, name_b, "B")
    method = _method_of(body)

    fields = _load_cells_bin(dataset_dir, meta)
    sections, ids = _section_codes(meta, fields)
    col = _field_codes(meta, fields, entry, sections, ids)
    section_pos = _section_filter(body, disk_meta, ids)

    within = None
    wf, wl = body.get("within_field"), body.get("within_level")
    if wf is not None or wl is not None:
        if not wf or not isinstance(wf, str) or not wl or not isinstance(wl, str):
            raise DiffExpError(
                "bad_within",
                "To compare within one category, give both within_field and "
                "within_level.")
        if wf == field:
            raise DiffExpError(
                "bad_within",
                "The cells to compare within must come from another category "
                "than the two groups.")
        w_entry = _resolve_field(meta, wf)
        try:
            w_idx = w_entry["levels"].index(wl)
        except ValueError:
            raise DiffExpError(
                "unknown_level",
                f"{wl!r} is not a level of {w_entry['label']!r}.") from None
        within = {"field": w_entry["field"], "field_label": w_entry["label"],
                  "level": wl,
                  "mask": _field_codes(meta, fields, w_entry, sections, ids) == w_idx}

    if not meta.get("genes", {}).get("n_genes"):
        raise DiffExpError(
            "no_expression",
            "This dataset carries no gene-expression matrix, so differential "
            "expression cannot be computed.")

    totals = _total_counts(dataset_dir, meta, fields)
    # A zero total means the cell has no counted transcripts at all; its size
    # factor would be undefined, so it takes part in neither group.
    usable = totals > 0
    if section_pos is not None:
        usable &= sections == section_pos
    if within is not None:
        usable &= within["mask"]
    min_total = 0.0 if for_totals else _min_total_of(body)
    if min_total > 0:
        usable &= _stored_totals(dataset_dir, meta, fields) >= min_total
    # Missing values never join a group: the sentinel is its own level index
    # and can equal neither idx_a nor idx_b, so the masks already exclude it.
    mask_a = (col == idx_a) & usable
    mask_b = (col == idx_b) & usable

    params = {"field": field, "group_a": name_a, "group_b": name_b,
              "method": method,
              "section_filter": None if section_pos is None else ids[section_pos],
              "version": CACHE_VERSION, "min_total": min_total,
              "design": DESIGN_VERSION,
              "within": [within["field"], within["level"]] if within else None}
    if meta.get("atlas"):
        from backend.atlas import composition_key
        params["composition"] = composition_key(meta.get("_composition"))

    cmp = _Comparison(
        meta=meta, disk_meta=disk_meta, entry=entry, fields=fields,
        sections=sections, section_ids=ids, section_pos=section_pos,
        within=None if within is None else {k: within[k] for k in ("field", "field_label", "level")},
        group_a=name_a, group_b=name_b, mask_a=mask_a, mask_b=mask_b,
        totals=totals, min_total=min_total, method=method, test="wilcoxon",
        n_usable=0, params=params)
    if for_totals:
        return cmp
    _choose_test(cmp)
    return cmp


def _choose_test(cmp: _Comparison) -> None:
    """The design (module docstring, Across sections): set `test`, and for a
    pseudobulk keep only the replicate sections' cells in the masks. Refuses
    a section covariate without PSEUDOBULK_MIN_SECTIONS sections on each side,
    and groups too small for the per-cell test."""
    n_sec = max(1, len(cmp.section_ids))
    per_a = np.bincount(cmp.sections[cmp.mask_a], minlength=n_sec)
    per_b = np.bincount(cmp.sections[cmp.mask_b], minlength=n_sec)
    label = cmp.entry["label"]
    if cmp.entry.get("covariate") is not None:
        if cmp.method == "wilcoxon":
            raise DiffExpError(
                "covariate_per_cell",
                f"{label} is a property of whole sections, so it is compared "
                "between sections, each one replicate; a per-cell test would "
                "count the cells of one section as independent samples.")
        reps_a = np.flatnonzero(per_a >= PSEUDOBULK_MIN_CELLS)
        reps_b = np.flatnonzero(per_b >= PSEUDOBULK_MIN_CELLS)
        if reps_a.size < PSEUDOBULK_MIN_SECTIONS or reps_b.size < PSEUDOBULK_MIN_SECTIONS:
            short, k = ((cmp.group_a, reps_a.size) if reps_a.size < PSEUDOBULK_MIN_SECTIONS
                        else (cmp.group_b, reps_b.size))
            cov = cmp.entry["covariate"]
            values = [(s.get("covariates") or {}).get(cov)
                      for s in cmp.disk_meta.get("sections") or []]
            in_dataset = sum(1 for v in values if v is not None and _level_text(v) == short)
            advice = (f"Show more sections of {short}."
                      if in_dataset > k and in_dataset >= PSEUDOBULK_MIN_SECTIONS else
                      f"The dataset has {in_dataset} section{'' if in_dataset == 1 else 's'} "
                      f"of {short}; compare a per-cell annotation instead.")
            raise DiffExpError(
                "too_few_sections",
                f"{label} is compared between sections, each section one "
                f"replicate, and needs at least {PSEUDOBULK_MIN_SECTIONS} "
                f"sections with {PSEUDOBULK_MIN_CELLS} or more cells on each "
                f"side: {cmp.group_a} has {int(reps_a.size)}, {cmp.group_b} has "
                f"{int(reps_b.size)}. {advice}",
                n_sections_a=int(reps_a.size), n_sections_b=int(reps_b.size))
        keep = np.isin(cmp.sections, np.concatenate([reps_a, reps_b]))
        cmp.mask_a = cmp.mask_a & keep
        cmp.mask_b = cmp.mask_b & keep
        cmp.test = "pseudobulk_welch"
        return
    usable = np.flatnonzero((per_a >= PSEUDOBULK_MIN_CELLS) & (per_b >= PSEUDOBULK_MIN_CELLS))
    cmp.n_usable = int(usable.size)
    if cmp.method == "auto" and usable.size >= PSEUDOBULK_MIN_PAIRED:
        keep = np.isin(cmp.sections, usable)
        cmp.mask_a = cmp.mask_a & keep
        cmp.mask_b = cmp.mask_b & keep
        cmp.test = "pseudobulk_paired_t"
        return
    n_a, n_b = cmp.n_a, cmp.n_b
    if n_a < MIN_GROUP_CELLS or n_b < MIN_GROUP_CELLS:
        if cmp.min_total > 0:
            raise DiffExpError(
                "too_few_cells",
                f"Not enough cells to compare: with a total expression of at "
                f"least {cmp.min_total:g}, group A has {n_a} cells and group B has "
                f"{n_b}, and at least {MIN_GROUP_CELLS} are needed in each. "
                "Lower the minimum total or pick larger groups.",
                n_a=n_a, n_b=n_b)
        raise DiffExpError(
            "too_few_cells",
            f"Not enough cells to compare: group A has {n_a}, group B has "
            f"{n_b}, and at least {MIN_GROUP_CELLS} are needed in each. "
            "Pick larger groups.",
            n_a=n_a, n_b=n_b)


def diffexp_totals(dataset_dir: str, body: dict) -> dict:
    """Histograms of the two groups' per-cell totals (`_stored_totals`), over
    shared edges, for the minimum-total control. Any `min_total` in the body is
    ignored: these are the distributions the threshold is chosen from."""
    cmp = _comparison(dataset_dir, body, for_totals=True)
    meta, fields, mask_a, mask_b = cmp.meta, cmp.fields, cmp.mask_a, cmp.mask_b
    stored = _stored_totals(dataset_dir, meta, fields)
    t_a, t_b = stored[mask_a], stored[mask_b]
    both = np.concatenate([t_a, t_b])
    hi = float(both.max()) if both.size else 0.0
    integer = bool(np.all(both == np.round(both)))
    edges = _total_edges(hi, integer)
    return {
        "status": "ok",
        "max": hi,
        "integer": integer,
        "edges": [float(e) for e in edges],
        "a": {"n": int(t_a.size), "counts": np.histogram(t_a, bins=edges)[0].tolist()},
        "b": {"n": int(t_b.size), "counts": np.histogram(t_b, bins=edges)[0].tolist()},
    }


def _size_factors(totals: np.ndarray) -> np.ndarray:
    """CP10K scale factor per cell: count -> count * 1e4 / total."""
    with np.errstate(divide="ignore", invalid="ignore"):
        sf = TARGET_SUM / totals
    sf[~np.isfinite(sf)] = 0.0
    return sf


# ---------------------------------------------------------------------------
# Main entry point.
# ---------------------------------------------------------------------------
def diffexp(dataset_dir: str, body: dict) -> dict:
    cmp = _comparison(dataset_dir, body)
    key = _param_hash(cmp.params)
    cache_file = _cache_paths(dataset_dir, key)
    if os.path.exists(cache_file):
        try:
            with open(cache_file, "r") as f:
                cached = json.load(f)
            cached["cached"] = True
            return cached
        except (json.JSONDecodeError, OSError):
            pass                                  # corrupt entry -> recompute

    if cmp.test == "wilcoxon":
        result = compute_diffexp(dataset_dir, cmp.meta, cmp.mask_a, cmp.mask_b,
                                 cmp.totals, cmp.n_a, cmp.n_b, labels=cmp.labels())
    else:
        result = compute_pseudobulk_diffexp(
            dataset_dir, cmp.meta, cmp.sections, cmp.mask_a, cmp.mask_b, cmp.totals,
            design="paired" if cmp.test == "pseudobulk_paired_t" else "welch",
            section_ids=cmp.section_ids, labels=cmp.labels())
    result["summary"].update(cmp.describe())
    if cmp.min_total > 0:
        result["summary"]["min_total"] = cmp.min_total
    try:
        os.makedirs(os.path.dirname(cache_file), exist_ok=True)
        with open(cache_file, "w") as f:
            json.dump(result, f)
    except OSError:
        pass                                      # a cache miss is not an error
    return result


# ---------------------------------------------------------------------------
# THE statistical core, shared by every differential-expression caller.
#
# Takes two boolean cell masks and nothing else about WHERE they came from, so
# a grouping that is not a stored categorical column — UMAP Communities, see
# backend/communities.py — gets the identical normalization (CP10K + log1p),
# the identical Wilcoxon rank-sum, the identical BH correction and the
# identical log2FC sign convention, from this one implementation. `labels`
# supplies only the names and colours the summary is presented under; it can
# never change a number.
#
# Deliberately does NOT cache: the two callers key their caches differently
# (a field + two levels vs. a community result key + an id) and each owns its
# own entry, exactly as each owns its own error messages.
# ---------------------------------------------------------------------------
def compute_diffexp(dataset_dir: str, meta: dict, mask_a: np.ndarray,
                    mask_b: np.ndarray, totals: np.ndarray, n_a: int,
                    n_b: int, labels: dict) -> dict:
    sf = _size_factors(totals)
    cells_a = np.flatnonzero(mask_a)
    cells_b = np.flatnonzero(mask_b)
    # Lookup: cell -> 1 for group A, 2 for group B, 0 for neither. One pass over
    # a gene's non-zero indices then classifies them without a set membership
    # test per element.
    membership = np.zeros(mask_a.shape[0], dtype=np.uint8)
    membership[cells_a] = 1
    membership[cells_b] = 2

    # `meta` rather than a fresh read: for an atlas it may carry the caller's
    # bound composition (communities.py sets meta["_composition"]), and the
    # gene reads must live in the same composed index space as the masks.
    gi, counts_path = _gene_index(dataset_dir, meta)
    gene_names = gi["genes"]
    n_genes = len(gene_names)

    log2fc = np.zeros(n_genes, dtype=np.float64)
    pvals = np.ones(n_genes, dtype=np.float64)
    nlps = np.zeros(n_genes, dtype=np.float64)     # -log10 p, from log space
    mean_a = np.zeros(n_genes, dtype=np.float64)
    mean_b = np.zeros(n_genes, dtype=np.float64)
    pct_a = np.zeros(n_genes, dtype=np.float64)
    pct_b = np.zeros(n_genes, dtype=np.float64)
    tested = np.zeros(n_genes, dtype=bool)

    # A gene some section did not measure (see GenePanels) is compared over
    # the cells whose section DID measure it: those cells hold its real
    # values, zeros included, and the others hold no reading at all. Its
    # group sizes therefore shrink to the measured cells, per gene. A gene
    # either group has too few measured cells for is not tested and is named
    # in the summary, so the table never quietly loses it.
    panels = gene_panels(gi)
    sizes: dict = {}                     # signature -> (measured A, measured B)
    gene_n: dict = {}                    # gene -> (measured A, measured B), partial genes only
    not_comparable: list = []

    with open(counts_path, "rb") as fh:
        for g in range(n_genes):
            na, nb = n_a, n_b
            sig = panels.lacking(g)
            if sig:
                if sig not in sizes:
                    sizes[sig] = panels.measured_sizes(sig, mask_a, mask_b)
                na, nb = sizes[sig]
                if na < MIN_GROUP_CELLS or nb < MIN_GROUP_CELLS:
                    not_comparable.append(gene_names[g])
                    continue
            idx, val = _read_gene(fh, gi, g)
            if idx.size == 0:
                continue
            grp = membership[idx]
            sel = grp != 0
            if not sel.any():
                continue
            idx, val, grp = idx[sel], val[sel], grp[sel]
            # CP10K + log1p, per cell.
            norm = np.log1p(val * sf[idx])
            in_a = grp == 1
            v_a = norm[in_a]
            v_b = norm[~in_a]

            mean_a[g] = v_a.sum() / na           # zeros contribute log1p(0) = 0
            mean_b[g] = v_b.sum() / nb
            pct_a[g] = v_a.size / na
            pct_b[g] = v_b.size / nb
            log2fc[g] = (np.log2(np.expm1(mean_a[g]) + PSEUDOCOUNT)
                         - np.log2(np.expm1(mean_b[g]) + PSEUDOCOUNT))
            z, pvals[g] = _rank_sum_p(v_a, v_b, na, nb)
            nlps[g] = _neg_log10_two_sided(z)
            tested[g] = True
            if sig:
                gene_n[g] = (na, nb)

    # BH runs over the TESTED genes only; an untested gene is all-zero in both
    # groups and carries no evidence, so folding it in would only dilute.
    fdr = np.ones(n_genes, dtype=np.float64)
    nlfdr = np.zeros(n_genes, dtype=np.float64)
    if tested.any():
        fdr[tested] = benjamini_hochberg(pvals[tested])
        # The same correction in log space: what the volcano plots, so a gene
        # whose fdr underflowed to 0 still has its own height.
        nlfdr[tested] = bh_neg_log10(nlps[tested])

    genes = [{
        "gene": gene_names[g],
        "log2fc": round(float(log2fc[g]), 4),
        "pval": float(pvals[g]),
        "fdr": float(fdr[g]),
        "nlfdr": round(float(nlfdr[g]), 4),
        "mean_a": round(float(mean_a[g]), 4),
        "mean_b": round(float(mean_b[g]), 4),
        "pct_a": round(float(pct_a[g]), 4),
        "pct_b": round(float(pct_b[g]), 4),
        # Only for a gene compared over fewer cells than the groups hold.
        **({"n_a": gene_n[g][0], "n_b": gene_n[g][1]} if g in gene_n else {}),
    } for g in range(n_genes) if tested[g]]

    summary = {
        "field": labels["field"],
        "field_label": labels["field_label"],
        "group_a": labels["group_a"],
        "group_b": labels["group_b"],
        "color_a": labels.get("color_a"),
        "color_b": labels.get("color_b"),
        "n_cells_a": n_a,
        "n_cells_b": n_b,
        "n_genes_tested": int(tested.sum()),
        "n_genes_total": n_genes,
        "method": "wilcoxon",
        "method_label": "Wilcoxon rank-sum, BH-corrected",
        "normalization": "CP10K + log1p",
        "target_sum": TARGET_SUM,
    }
    if panels.partial:
        # Present only when the sections' panels differ; no other dataset's
        # payload carries these keys.
        summary["n_genes_partial"] = len(gene_n)
        summary["n_genes_not_measured"] = len(not_comparable)
        summary["genes_not_measured"] = not_comparable[:MAX_LISTED_UNMEASURED]
    return {
        "status": "ok",
        "summary": summary,
        "genes": genes,
        "cached": False,
    }


# ---------------------------------------------------------------------------
# Across sections: each section a replicate (module docstring, pseudobulk).
#
# The same per-cell normalization as compute_diffexp (CP10K + log1p, through
# _size_factors and the readers), the same BH correction and the same log2FC
# formula; only the unit of replication differs. Like compute_diffexp it takes
# cell masks and caches nothing; `diffexp` decides when it applies.
# ---------------------------------------------------------------------------
def _replicate_sums(gi: dict, counts_path: str, codes: np.ndarray, n_codes: int,
                    sf: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Per gene and per replicate code: the sum of log1p(CP10K) over the
    code's cells, and how many of them express the gene, as (n_genes,
    n_codes) arrays. `codes` (int64 per cell) is -1 for a cell in no
    replicate. One pass over the matrix, many genes per decode (_scan_genes),
    each run summed with two bincounts over gene x code."""
    n_genes = len(gi["genes"])
    sums = np.zeros((n_genes, n_codes), dtype=np.float64)
    expr = np.zeros((n_genes, n_codes), dtype=np.float64)
    member = codes >= 0                       # one byte per cell to gather
    for genes, indptr, idx, val, transform in _scan_genes(gi, counts_path, member):
        if not idx.size:
            continue
        at = np.flatnonzero(member[idx])
        if not at.size:
            continue
        local = np.searchsorted(indptr, at, side="right") - 1
        cell = idx[at]
        flat = local * n_codes + codes[cell]
        size = genes.size * n_codes
        norm = np.log1p(_linear_values(val[at], transform) * sf[cell])
        sums[genes] += np.bincount(flat, weights=norm,
                                   minlength=size).reshape(genes.size, n_codes)
        expr[genes] += np.bincount(flat, minlength=size).reshape(genes.size, n_codes)
    return sums, expr


def _measured_columns(gi: dict, n_genes: int, column_ids: list) -> np.ndarray:
    """(n_genes, n_columns) bool: did the section of each replicate column
    measure each gene (GenePanels)? All True when every section measured
    every gene."""
    out = np.ones((n_genes, len(column_ids)), dtype=bool)
    panels = gene_panels(gi)
    if not panels.partial:
        return out
    rows: dict = {}
    for g in range(n_genes):
        sig = panels.lacking(g)
        if not sig:
            continue
        if sig not in rows:
            lacking = set(panels.section_ids(sig))
            rows[sig] = np.array([sid not in lacking for sid in column_ids], dtype=bool)
        out[g] = rows[sig]
    return out


def _t_p(diff: np.ndarray, se2: np.ndarray, df: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Two-sided p and -log10 p of t = diff / sqrt(se2) on df degrees of
    freedom, per gene. -log10 p comes from the log survival function, so it
    stays finite and ordered where p underflows to 0 (past the range of
    scipy's t.logsf, from its tail t^-df). Where se2 is 0 the replicates did
    not vary and there is no t: p = 1, -log10 p = 0."""
    from scipy.special import gammaln
    from scipy.stats import t as t_dist
    p = np.ones(diff.shape, dtype=np.float64)
    nlp = np.zeros(diff.shape, dtype=np.float64)
    ok = se2 > 0
    if not ok.any():
        return p, nlp
    tt = np.abs(diff[ok]) / np.sqrt(se2[ok])
    nu = df[ok].astype(np.float64)
    p[ok] = np.minimum(1.0, 2.0 * t_dist.sf(tt, nu))
    with np.errstate(divide="ignore"):
        lsf = np.asarray(t_dist.logsf(tt, nu), dtype=np.float64)
    far = ~np.isfinite(lsf)
    if far.any():
        v, x = nu[far], tt[far]
        lsf[far] = (gammaln((v + 1) / 2) - gammaln(v / 2) - 0.5 * np.log(v * np.pi)
                    + (v - 1) / 2 * np.log(v) - v * np.log(x))
    nlp[ok] = np.maximum(0.0, -(np.log(2.0) + lsf) / np.log(10.0))
    return p, nlp


def compute_pseudobulk_diffexp(dataset_dir: str, meta: dict, sections: np.ndarray,
                               mask_a: np.ndarray, mask_b: np.ndarray,
                               totals: np.ndarray, *, design: str, labels: dict,
                               section_ids=None) -> dict:
    """Differential expression with sections as replicates; the result in
    compute_diffexp's shape, `summary.test` naming the test.

    `sections` gives each cell's section (int, the index space of the masks);
    `section_ids` names them (position -> id), for the summary and for genes
    a section did not measure. `design`:
      "paired"  every section holding cells of both groups is one pair: per
                gene, the mean log1p(CP10K) of A's cells minus B's, tested with
                a two-sided paired t-test over the sections;
      "welch"   each section holding cells of a group is one replicate of it
                (no section may hold both): its mean log1p(CP10K), the two sets
                of sections compared with Welch's t-test.
    Which cells and sections qualify is the caller's (`diffexp` keeps
    sections with PSEUDOBULK_MIN_CELLS cells of a group); a design with fewer
    than PSEUDOBULK_MIN_PAIRED pairs, or PSEUDOBULK_MIN_SECTIONS sections a
    side, is refused. A gene the replicate sections measured too few of is
    not tested and is named in the summary, as compute_diffexp does.
    """
    sections = np.asarray(sections, dtype=np.int64)
    n_sec = int(sections.max()) + 1 if sections.size else 0
    ids = [str(s) for s in section_ids] if section_ids is not None \
        else [str(i) for i in range(n_sec)]
    if len(ids) < n_sec:
        ids += [str(i) for i in range(len(ids), n_sec)]
    per_a = np.bincount(sections[mask_a], minlength=n_sec)
    per_b = np.bincount(sections[mask_b], minlength=n_sec)
    codes = np.full(sections.shape[0], -1, dtype=np.int64)
    pos = np.full(max(1, n_sec), -1, dtype=np.int64)
    if design == "paired":
        reps = np.flatnonzero((per_a > 0) & (per_b > 0))
        if reps.size < PSEUDOBULK_MIN_PAIRED:
            raise DiffExpError(
                "too_few_sections",
                f"A paired comparison needs at least {PSEUDOBULK_MIN_PAIRED} "
                f"sections holding cells of both groups; {reps.size} do.")
        pos[reps] = np.arange(reps.size)
        p_cell = pos[sections]
        in_a, in_b = mask_a & (p_cell >= 0), mask_b & (p_cell >= 0)
        codes[in_a] = 2 * p_cell[in_a]
        codes[in_b] = 2 * p_cell[in_b] + 1
        n_codes = 2 * reps.size
        cols_a, cols_b = np.arange(0, n_codes, 2), np.arange(1, n_codes, 2)
        reps_a = reps_b = reps
        column_ids = [ids[s] for s in reps]          # one per pair
    elif design == "welch":
        reps_a, reps_b = np.flatnonzero(per_a > 0), np.flatnonzero(per_b > 0)
        if np.intersect1d(reps_a, reps_b).size:
            raise DiffExpError(
                "mixed_sections",
                "Each section is one replicate of one side, but some section "
                "holds cells of both groups.")
        if reps_a.size < PSEUDOBULK_MIN_SECTIONS or reps_b.size < PSEUDOBULK_MIN_SECTIONS:
            raise DiffExpError(
                "too_few_sections",
                f"Comparing sections needs at least {PSEUDOBULK_MIN_SECTIONS} "
                f"on each side; group A has {reps_a.size} and group B "
                f"{reps_b.size}.")
        pos[reps_a] = np.arange(reps_a.size)
        pos[reps_b] = reps_a.size + np.arange(reps_b.size)
        p_cell = pos[sections]
        in_a, in_b = mask_a & (p_cell >= 0), mask_b & (p_cell >= 0)
        codes[in_a] = p_cell[in_a]
        codes[in_b] = p_cell[in_b]
        n_codes = int(reps_a.size + reps_b.size)
        cols_a = np.arange(reps_a.size)
        cols_b = reps_a.size + np.arange(reps_b.size)
        column_ids = [ids[s] for s in reps_a] + [ids[s] for s in reps_b]
    else:
        raise ValueError(f"unknown design {design!r}")

    cells = np.bincount(codes[codes >= 0], minlength=n_codes).astype(np.float64)
    n_a, n_b = int(in_a.sum()), int(in_b.sum())

    gi, counts_path = _gene_index(dataset_dir, meta)
    gene_names = gi["genes"]
    n_genes = len(gene_names)
    sums, expr = _replicate_sums(gi, counts_path, codes, n_codes, _size_factors(totals))
    means = sums / cells                               # mean log1p(CP10K) per replicate
    shares = expr / cells                              # share of its cells expressing
    measured = _measured_columns(gi, n_genes, column_ids)

    if design == "paired":
        w = measured.astype(np.float64)                # (genes, pairs)
        n = w.sum(axis=1)
        nn = np.maximum(n, 1.0)
        m_a, m_b = means[:, cols_a], means[:, cols_b]
        mean_a, mean_b = (m_a * w).sum(1) / nn, (m_b * w).sum(1) / nn
        pct_a = (shares[:, cols_a] * w).sum(1) / nn
        pct_b = (shares[:, cols_b] * w).sum(1) / nn
        d = m_a - m_b
        dbar = (d * w).sum(1) / nn
        var = (((d - dbar[:, None]) ** 2) * w).sum(1) / np.maximum(n - 1.0, 1.0)
        pvals, nlps = _t_p(dbar, var / nn, n - 1.0)
        comparable = n >= PSEUDOBULK_MIN_PAIRED
        seen = ((expr[:, cols_a] + expr[:, cols_b]) * w).sum(1) > 0
        n_rep_a = n_rep_b = n
        meas_a = (w * cells[cols_a]).sum(1)
        meas_b = (w * cells[cols_b]).sum(1)
    else:
        w_a = measured[:, cols_a].astype(np.float64)
        w_b = measured[:, cols_b].astype(np.float64)
        n_rep_a, n_rep_b = w_a.sum(1), w_b.sum(1)
        na, nb = np.maximum(n_rep_a, 1.0), np.maximum(n_rep_b, 1.0)
        r_a, r_b = means[:, cols_a], means[:, cols_b]
        mean_a, mean_b = (r_a * w_a).sum(1) / na, (r_b * w_b).sum(1) / nb
        pct_a = (shares[:, cols_a] * w_a).sum(1) / na
        pct_b = (shares[:, cols_b] * w_b).sum(1) / nb
        v_a = (((r_a - mean_a[:, None]) ** 2) * w_a).sum(1) / np.maximum(n_rep_a - 1.0, 1.0)
        v_b = (((r_b - mean_b[:, None]) ** 2) * w_b).sum(1) / np.maximum(n_rep_b - 1.0, 1.0)
        q_a, q_b = v_a / na, v_b / nb
        se2 = q_a + q_b
        with np.errstate(divide="ignore", invalid="ignore"):
            df = se2 ** 2 / (q_a ** 2 / np.maximum(n_rep_a - 1.0, 1.0)
                             + q_b ** 2 / np.maximum(n_rep_b - 1.0, 1.0))
        df = np.where(np.isfinite(df), df, 1.0)
        pvals, nlps = _t_p(mean_a - mean_b, se2, df)
        comparable = (n_rep_a >= PSEUDOBULK_MIN_SECTIONS) & (n_rep_b >= PSEUDOBULK_MIN_SECTIONS)
        seen = ((expr[:, cols_a] * w_a).sum(1) + (expr[:, cols_b] * w_b).sum(1)) > 0
        meas_a = (w_a * cells[cols_a]).sum(1)
        meas_b = (w_b * cells[cols_b]).sum(1)

    # The same log2FC as compute_diffexp, on the means of the section means.
    log2fc = (np.log2(np.expm1(mean_a) + PSEUDOCOUNT)
              - np.log2(np.expm1(mean_b) + PSEUDOCOUNT))
    tested = comparable & seen
    not_comparable = [gene_names[g] for g in np.flatnonzero(~comparable)]
    partial = ~measured.all(axis=1)

    fdr = np.ones(n_genes, dtype=np.float64)
    nlfdr = np.zeros(n_genes, dtype=np.float64)
    if tested.any():
        fdr[tested] = benjamini_hochberg(pvals[tested])
        nlfdr[tested] = bh_neg_log10(nlps[tested])

    genes = [{
        "gene": gene_names[g],
        "log2fc": round(float(log2fc[g]), 4),
        "pval": float(pvals[g]),
        "fdr": float(fdr[g]),
        "nlfdr": round(float(nlfdr[g]), 4),
        "mean_a": round(float(mean_a[g]), 4),
        "mean_b": round(float(mean_b[g]), 4),
        "pct_a": round(float(pct_a[g]), 4),
        "pct_b": round(float(pct_b[g]), 4),
        # Only for a gene compared over fewer sections than the design holds.
        **({"n_a": int(meas_a[g]), "n_b": int(meas_b[g]),
            "n_sections_a": int(n_rep_a[g]), "n_sections_b": int(n_rep_b[g])}
           if partial[g] else {}),
    } for g in range(n_genes) if tested[g]]

    test = "pseudobulk_paired_t" if design == "paired" else "pseudobulk_welch"
    summary = {
        "field": labels["field"],
        "field_label": labels["field_label"],
        "group_a": labels["group_a"],
        "group_b": labels["group_b"],
        "color_a": labels.get("color_a"),
        "color_b": labels.get("color_b"),
        "n_cells_a": n_a,
        "n_cells_b": n_b,
        "n_genes_tested": int(tested.sum()),
        "n_genes_total": n_genes,
        "method": test,
        "method_label": ("Paired t-test over sections (pseudobulk), BH-corrected"
                         if design == "paired" else
                         "Welch's t-test between sections (pseudobulk), BH-corrected"),
        "normalization": "CP10K + log1p",
        "target_sum": TARGET_SUM,
        "test": test,
        "n_sections_a": int(reps_a.size),
        "n_sections_b": int(reps_b.size),
        "sections_a": [ids[s] for s in reps_a],
        "sections_b": [ids[s] for s in reps_b],
        "pseudobulk_min_cells": PSEUDOBULK_MIN_CELLS,
    }
    if gene_panels(gi).partial:
        summary["n_genes_partial"] = int((partial & tested).sum())
        summary["n_genes_not_measured"] = len(not_comparable)
        summary["genes_not_measured"] = not_comparable[:MAX_LISTED_UNMEASURED]
    return {
        "status": "ok",
        "summary": summary,
        "genes": genes,
        "cached": False,
    }


# ---------------------------------------------------------------------------
# Per-gene values for the violin plots.
# ---------------------------------------------------------------------------
def _stride_sample(values: np.ndarray, cap: int) -> np.ndarray:
    """Deterministic thinning that preserves the distribution's SHAPE.

    A stride sample, not a random one, so the same request always returns the
    same violin — and so zero-expression cells stay represented in proportion
    instead of being dropped.
    """
    if values.size <= cap:
        return values
    step = int(np.ceil(values.size / cap))
    return values[::step][:cap]


def _group_payload(nonzero: np.ndarray, n_cells: int) -> dict:
    """Violin payload for one group of one gene.

    `nonzero` holds only the cells with a non-zero count; the rest are exact
    zeros. Both are combined into one sorted array BEFORE thinning, so the
    sample mirrors the real distribution, zero inflation included.

    `expr_values` is a SECOND sample, drawn from the non-zero values on their
    own. It exists because thinning the combined array thins the two parts
    together: at 0.1% expressing cells, `values` carries a handful of non-zero
    entries and nothing can be drawn from them. Both samples describe the same
    cells; which one the client reads decides whether the zero inflation is
    part of the shape or reported separately as `pct`.
    """
    if n_cells <= 0:
        # No cell of the group measured this gene (its sections lack it): no
        # distribution at all, which is not the same as an all-zero one.
        return {"n": 0, "n_zero": 0, "mean": None, "pct": None,
                "values": [], "expr_values": [], "not_measured": True}
    n_zero = n_cells - int(nonzero.size)
    ordered = np.sort(nonzero)
    full = np.concatenate([np.zeros(n_zero, dtype=np.float64), ordered])
    sample = _stride_sample(full, VALUE_SAMPLE_CAP)
    expr = _stride_sample(ordered, EXPR_SAMPLE_CAP)
    return {
        "n": n_cells,
        "n_zero": n_zero,
        "mean": round(float(nonzero.sum() / n_cells), 4),
        "pct": round(float(nonzero.size / n_cells), 4),
        "values": [round(float(x), 4) for x in sample],
        "expr_values": [round(float(x), 4) for x in expr],
    }


def diffexp_values(dataset_dir: str, body: dict) -> dict:
    cmp = _comparison(dataset_dir, body)
    return compute_diffexp_values(dataset_dir, cmp.mask_a, cmp.mask_b, cmp.totals,
                                  cmp.n_a, cmp.n_b, body.get("genes") or [], meta=cmp.meta)


# The violin counterpart of compute_diffexp: same split, same reason. Both
# callers reach the ONE per-cell sampling path (stride sample, zero inflation
# materialized, second expressing-cells sample) rather than reimplementing it
# for a grouping that is not a stored column.
def compute_diffexp_values(dataset_dir: str, mask_a: np.ndarray,
                           mask_b: np.ndarray, totals: np.ndarray,
                           n_a: int, n_b: int, wanted: list,
                           meta: dict = None) -> dict:
    if not isinstance(wanted, list) or not wanted:
        raise DiffExpError("missing_genes", "No genes requested.")
    # The UI does not cap the violin list, so this is only a guard against a
    # runaway request, not a product limit.
    if len(wanted) > MAX_VALUE_GENES:
        raise DiffExpError(
            "too_many_genes",
            f"At most {MAX_VALUE_GENES} genes can be requested at once. "
            "Remove a few from the violin view.")

    # Same reason as compute_diffexp: the caller's meta may bind an atlas
    # composition, and the masks were built in that composed index space.
    gi, counts_path = _gene_index(dataset_dir, meta)
    by_name = {name: i for i, name in enumerate(gi["genes"])}
    sf = _size_factors(totals)
    cells_a = np.flatnonzero(mask_a)
    cells_b = np.flatnonzero(mask_b)
    membership = np.zeros(mask_a.shape[0], dtype=np.uint8)
    membership[cells_a] = 1
    membership[cells_b] = 2

    # Same rule as compute_diffexp: a gene some section did not measure is
    # described over the cells that measured it; a group with none of those
    # says so (`not_measured`) instead of drawing an all-zero violin.
    panels = gene_panels(gi)
    sizes: dict = {}
    out = []
    with open(counts_path, "rb") as fh:
        for name in wanted:
            g = by_name.get(name)
            if g is None:
                continue
            na, nb = n_a, n_b
            sig = panels.lacking(g)
            if sig:
                if sig not in sizes:
                    sizes[sig] = panels.measured_sizes(sig, mask_a, mask_b)
                na, nb = sizes[sig]
            idx, val = _read_gene(fh, gi, g)
            v_a = np.zeros(0); v_b = np.zeros(0)
            if idx.size:
                grp = membership[idx]
                sel = grp != 0
                idx, val, grp = idx[sel], val[sel], grp[sel]
                norm = np.log1p(val * sf[idx])
                v_a = norm[grp == 1]
                v_b = norm[grp == 2]
            # The returned sample is the FULL distribution — the zero-expression
            # cells are materialized alongside the non-zero ones before the
            # stride sample, so the density the client draws keeps the true
            # proportion of zeros instead of silently dropping them. That
            # proportion is the whole point of a split violin: a gene expressed
            # in 5% of one group must look different from one expressed in 80%.
            row = {
                "gene": name,
                "a": _group_payload(v_a, na),
                "b": _group_payload(v_b, nb),
            }
            if sig:
                row["partial"] = True
            out.append(row)
    return {"status": "ok", "genes": out}
