"""Which existing biological annotation best matches a gene's spatial hotspot?

Contract
--------
POST /api/annotation_match
    {dataset, gene, k?, min_pct?, alpha?, atlas_composition?}
  -> {status: "ok", summary: {...}, best: {...} | null, matches: [...],
      annotations: [...], cached: bool}

On an atlas the hotspot and every level are counted over the sections the
request shows, every cell of each (moran._scope).

The hotspot is the set of SIGNIFICANT High-High cells of the currently selected
gene, taken from the Local Moran result that is already cached. Nothing here
recomputes Global or Local Moran's I; it only compares one existing cell set
against annotation levels.

Candidate annotations
---------------------
The same set the frontend's getCategoricalDescriptors() offers — the cell-type
column plus every entry of meta.extra_categorical (niches and user categories).
That is deliberate: this feature inherits the project's existing definition of
"a biological annotation" instead of inventing a second one.

An ANNOTATION is dropped when it
  * has fewer than two levels (nothing to compare), or
  * looks like technical metadata by name (see _TECHNICAL), or
  * is a boolean QC flag (two levels drawn from true/false/yes/no/pass/fail/0/1).

A high level count is NOT a reason to drop an annotation. A cell-type column
with hundreds of levels is still biology, so it stays; the UI only warns that
it is large.

A LEVEL is dropped when it holds fewer than MIN_HOTSPOT_CELLS cells. Below that a
hypergeometric test has no power and the ranking fills up with tiny categories
that overlap the hotspot by chance. How many levels this removed is reported,
never hidden.

Metrics
-------
The primary score is the Jaccard index of the two cell sets:

    J = |hotspot ∩ level| / |hotspot ∪ level|

It is symmetric, bounded in [0, 1], and penalises both a level far larger than
the hotspot and one that only clips its edge. Alongside it, and shown next to
it because J alone hides WHICH way a match fails:

    precision  = |∩| / |hotspot|     how much of the hotspot the level explains
    coverage   = |∩| / |level|       how much of the level lies in the hotspot
    enrichment = precision / (|level| / n)      versus chance

A rare level can reach 100% coverage — it lies entirely inside the hotspot —
while still accounting for a few percent of it, which is exactly the case a
single number would hide.

Significance is a one-sided hypergeometric test: the probability of seeing at
least this much overlap when a level of that size is drawn at random from the
same cells. Benjamini-Hochberg across every tested level turns it into q.

The metric is a swappable function (see METRICS) with a stable signature, so
Dice/F1 or another measure can replace or join Jaccard without touching the
ranking, the endpoint or the UI.

Ranking and what counts as a match
----------------------------------
q ascending, Jaccard descending, enrichment descending, then annotation and
level name as deterministic tie-breakers. A result is only PRESENTED as a match
when it clears both floors: at least MIN_OVERLAP_CELLS overlapping cells and
q < MATCH_ALPHA. Otherwise the top of a meaningless ranking is not passed off
as a finding.

Caching
-------
`datasets/<name>/moran_cache/match_<sha1(params, gene)>.json`, keyed by the same
parameters the Local Moran result is keyed by, so changing the gene or any
Moran parameter produces its own entry.
"""

from __future__ import annotations

import json
import os
import re
from typing import Callable, Optional

import numpy as np

from backend.diffexp import (
    DiffExpError, _load_cells_bin, benjamini_hochberg, categorical_fields,
)
from backend.moran import (
    CLASS_HIGH_HIGH, CLASS_NOT_ELIGIBLE, CLASS_NOT_MEASURED, _cache_file, _hash,
    _params, _read_cache, _scope, _write_cache, moran_local, DEFAULT_ALPHA,
)
from backend.overlap_metrics import (
    DEFAULT_METRIC, MATCH_ALPHA, METRICS, MIN_HOTSPOT_CELLS, MIN_OVERLAP_CELLS,
    dice, jaccard,
)

# ---------------------------------------------------------------------------
# Constants. Every filtering and significance choice lives here.
# ---------------------------------------------------------------------------
# The floors and the metrics are SHARED with similar_genes.py — see
# backend/overlap_metrics.py. They describe a set of cells, not an annotation,
# so they carry set-shaped names and live in one place.
LARGE_ANNOTATION = 100   # UI warning threshold ONLY — never an exclusion rule

# Technical metadata, matched case-insensitively against the field name AND the
# source .obs name. These describe how a sample was produced, not what a cell
# is, so an overlap with them says nothing biological.
_TECHNICAL = frozenset({
    "sample", "samples", "donor", "donors", "patient", "patients", "subject",
    "batch", "batches", "replicate", "rep", "slide", "run", "well", "barcode",
    "lane", "library", "experiment", "section", "sections", "colour", "color",
    "colours", "colors", "qc", "pass", "passed", "filter", "filtered",
    "outlier", "outliers", "doublet", "doublets", "index",
    # Deliberately NOT "id"/"idx": `cluster_id` and `celltype_idx` are ordinary
    # annotations, and `sample_id` is already caught by "sample".
})
# A two-level column drawn from these reads as a flag, not an annotation.
_BOOLEANISH = {"true", "false", "yes", "no", "pass", "fail", "0", "1",
               "t", "f", "y", "n", "ok", "bad", "good"}


# ---------------------------------------------------------------------------
# Annotation eligibility
# ---------------------------------------------------------------------------
def _is_technical(entry: dict) -> bool:
    """Word-boundary match, not substring.

    A plain `"run" in name` would reject an annotation called "Brunner glands",
    and `"index"` would reject anything ending in "…index". Matching whole
    tokens keeps the rule from quietly eating real biology.
    """
    # The LABEL only, never the internal field name: that one is a storage
    # convention (`cell_type_idx`, `cat_niche_medium`) whose suffixes would
    # otherwise reject the most important annotation there is.
    tokens = set(re.split(r"[^a-z0-9]+", str(entry.get("label", "")).lower())) - {""}
    return bool(tokens & _TECHNICAL)


def _is_booleanish(levels: list) -> bool:
    if len(levels) != 2:
        return False
    return all(str(l).strip().lower() in _BOOLEANISH for l in levels)


def eligible_annotations(meta: dict) -> tuple[list[dict], list[dict]]:
    """Split the shared categorical set into usable annotations and rejects.

    Returns (kept, rejected); each reject carries the reason, so the UI can say
    what was left out instead of silently narrowing the search.
    """
    kept, rejected = [], []
    for entry in categorical_fields(meta):
        levels = entry.get("levels") or []
        if len(levels) < 2:
            rejected.append({**entry, "reason": "only one level"})
        elif _is_technical(entry):
            rejected.append({**entry, "reason": "technical metadata"})
        elif _is_booleanish(levels):
            rejected.append({**entry, "reason": "boolean flag"})
        else:
            kept.append(entry)
    return kept, rejected


# ---------------------------------------------------------------------------
# Main entry point
# ---------------------------------------------------------------------------
def annotation_match(dataset_dir: str, body: dict) -> dict:
    gene = body.get("gene")
    if not gene or not isinstance(gene, str):
        raise DiffExpError("missing_gene", "No gene selected.")
    metric_name = str(body.get("metric") or DEFAULT_METRIC)
    metric = METRICS.get(metric_name)
    if metric is None:
        raise DiffExpError("bad_metric", f"Unknown metric {metric_name!r}.")

    # The cells of the request's view (moran._scope): on an atlas the shown
    # sections, every row of each.
    meta, rows_key = _scope(dataset_dir, body)
    params = _params(body, rows_key)
    alpha = float(body.get("alpha") if body.get("alpha") is not None else DEFAULT_ALPHA)
    key = _hash({**params, "alpha": alpha, "metric": metric_name}, gene)
    path = _cache_file(dataset_dir, f"match_{key}.json")
    hit = _read_cache(path)
    if hit is not None:
        return hit

    # Reuses the CACHED Local Moran result; this never recomputes Moran's I.
    # Same-process consumer: the classes are aggregated here against
    # columns loaded in the same composition (the same request, _scope),
    # never painted by the browser's composed index — hence the guarded
    # endpoint's bypass.
    local = moran_local(dataset_dir, body, _same_index_space=True)
    classes = np.asarray(local["classes"], dtype=np.uint8)
    hotspot = classes == CLASS_HIGH_HIGH
    n_hot = int(hotspot.sum())

    kept, rejected = eligible_annotations(meta)

    summary = {
        "gene": gene,
        "n_hotspot": n_hot,
        "metric": metric_name,
        "min_overlap": MIN_OVERLAP_CELLS,
        "min_level_cells": MIN_HOTSPOT_CELLS,
        "match_alpha": MATCH_ALPHA,
        "large_annotation": LARGE_ANNOTATION,
        "n_annotations": len(kept),
        "annotations": [{"field": a["field"], "label": a["label"],
                         "n_levels": len(a["levels"]),
                         "large": len(a["levels"]) > LARGE_ANNOTATION}
                        for a in kept],
        "rejected": [{"label": r["label"], "reason": r["reason"]} for r in rejected],
        "n_levels_too_small": 0,
    }

    if n_hot == 0:
        result = {"status": "ok", "summary": summary, "best": None,
                  "matches": [], "reason": "no_hotspot", "cached": False}
        _write_cache(path, result)
        return result
    if not kept:
        result = {"status": "ok", "summary": summary, "best": None,
                  "matches": [], "reason": "no_annotations", "cached": False}
        _write_cache(path, result)
        return result

    fields = _load_cells_bin(dataset_dir, meta)
    # Cells not part of the Moran graph (no coordinates) are outside the
    # universe of this comparison, so both the hotspot and every level are
    # counted against the SAME population. So are cells whose section did
    # not measure the gene (sections of different panels): they could never
    # be in its hotspot, and counting them would deflate every level's
    # background rate.
    universe = (classes != CLASS_NOT_ELIGIBLE) & (classes != CLASS_NOT_MEASURED)
    n_universe = int(universe.sum())

    from scipy.stats import hypergeom

    rows = []
    too_small = 0
    for ann in kept:
        col = fields.get(ann["field"])
        if col is None:
            continue
        col = np.asarray(col)
        levels = ann["levels"]
        missing = int(ann.get("missing_idx", 255))
        n_levels = len(levels)
        # ONE pass per annotation, not per level: bincount over the whole
        # column and over the hotspot subset gives every level's size and
        # overlap at once. A column of hundreds of levels costs the same as a
        # 2-level one.
        valid = universe & (col != missing) & (col < n_levels)
        sizes = np.bincount(col[valid], minlength=n_levels)[:n_levels]
        overlaps = np.bincount(col[valid & hotspot], minlength=n_levels)[:n_levels]
        for i, name in enumerate(levels):
            size = int(sizes[i])
            if size < MIN_HOTSPOT_CELLS:
                if size > 0:
                    too_small += 1
                continue
            ov = int(overlaps[i])
            m = metric(ov, n_hot, size, n_universe)
            precision = ov / n_hot if n_hot else 0.0
            coverage = ov / size if size else 0.0
            background = size / n_universe if n_universe else 0.0
            enrichment = (precision / background) if background > 0 else 0.0
            # P(X >= ov) for a level of this size drawn at random.
            pval = float(hypergeom.sf(ov - 1, n_universe, n_hot, size)) if ov > 0 else 1.0
            rows.append({
                "annotation": ann["label"], "field": ann["field"],
                "level": str(name), "level_idx": i,
                "score": round(float(m["score"]), 4),
                "overlap": ov, "level_size": size,
                "precision": round(precision, 4),
                "coverage": round(coverage, 4),
                "enrichment": round(float(enrichment), 3),
                "pval": pval,
                **{k: v for k, v in m.items() if k != "score"},
            })

    summary["n_levels_too_small"] = too_small
    summary["n_levels_tested"] = len(rows)
    summary["n_cells"] = n_universe

    if not rows:
        result = {"status": "ok", "summary": summary, "best": None,
                  "matches": [], "reason": "no_levels", "cached": False}
        _write_cache(path, result)
        return result

    qvals = benjamini_hochberg(np.array([r["pval"] for r in rows]))
    for r, q in zip(rows, qvals):
        r["qval"] = float(q)

    # Documented order: q ascending, Jaccard descending, enrichment descending,
    # then the names — so the same input always produces the same table.
    rows.sort(key=lambda r: (r["qval"], -r["score"], -r["enrichment"],
                             r["annotation"], r["level"]))
    for rank, r in enumerate(rows, 1):
        r["rank"] = rank

    # A match is only PRESENTED when it clears both floors. Otherwise the top of
    # a meaningless ranking would be dressed up as a finding.
    best = None
    top = rows[0]
    if top["overlap"] >= MIN_OVERLAP_CELLS and top["qval"] < MATCH_ALPHA:
        best = top

    result = {
        "status": "ok", "summary": summary, "best": best, "matches": rows,
        "reason": None if best else "no_significant_match", "cached": False,
    }
    _write_cache(path, result)
    return result
