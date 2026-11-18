"""Shared overlap statistics for comparing two sets of cells.

Used by both spatial comparisons that exist today:
  * annotation_match.py — a gene's hotspot against an annotation level;
  * similar_genes.py    — a gene's hotspot against another gene's hotspot.

Everything here is about two subsets of the SAME cell population, so the same
metrics, the same significance test and the same floors apply. Keeping one copy
means a change to what "similar" means lands in both places at once, and that
the numbers in the two panels are directly comparable.

Metric interface
----------------
    metric(overlap, size_a, size_b, n_cells) -> {"score": float, ...}

`score` is what the ranking and the UI read; any further keys are passed
through untouched, so a new metric can surface its own quantities without a
change to either caller.

Significance
------------
One-sided hypergeometric test: the probability of seeing at least this much
overlap if a set of size_b were drawn at random from the same n_cells. Then
Benjamini-Hochberg across every candidate tested in one request.
"""

from __future__ import annotations

from typing import Callable

import numpy as np

# ---------------------------------------------------------------------------
# Shared floors. Named for what they mean here — a set of cells — not for
# whichever caller happened to introduce them.
# ---------------------------------------------------------------------------
MIN_HOTSPOT_CELLS = 20   # below this a set is too small to test against
MIN_OVERLAP_CELLS = 20   # below this an overlap is not presented as a match
MATCH_ALPHA = 0.05       # q a result must clear to count as a match


def jaccard(overlap: int, size_a: int, size_b: int, n: int) -> dict:
    """|A ∩ B| / |A ∪ B|. Symmetric, in [0, 1], 1 only for identical sets."""
    union = size_a + size_b - overlap
    return {"score": (overlap / union) if union else 0.0}


def dice(overlap: int, size_a: int, size_b: int, n: int) -> dict:
    """2|A ∩ B| / (|A| + |B|). Same ordering as Jaccard, gentler on size gaps."""
    denom = size_a + size_b
    return {"score": (2.0 * overlap / denom) if denom else 0.0}


METRICS: dict[str, Callable[[int, int, int, int], dict]] = {
    "jaccard": jaccard,
    "dice": dice,
}
DEFAULT_METRIC = "jaccard"


def overlap_stats(overlap: int, size_a: int, size_b: int, n: int,
                  metric_fn: Callable[[int, int, int, int], dict]) -> dict:
    """Every quantity the two panels display, for one pair of sets.

    `size_a` is the reference set (the selected gene's hotspot), `size_b` the
    candidate. The two coverages are deliberately separate: a small candidate
    can lie entirely inside the reference (coverage_b = 1) while explaining only
    a sliver of it (coverage_a small), and a single number would hide that.
    """
    m = metric_fn(overlap, size_a, size_b, n)
    coverage_a = (overlap / size_a) if size_a else 0.0
    coverage_b = (overlap / size_b) if size_b else 0.0
    background = (size_b / n) if n else 0.0
    enrichment = (coverage_a / background) if background > 0 else 0.0
    return {
        "score": round(float(m["score"]), 4),
        "overlap": int(overlap),
        "size_a": int(size_a),
        "size_b": int(size_b),
        "coverage_a": round(float(coverage_a), 4),
        "coverage_b": round(float(coverage_b), 4),
        "enrichment": round(float(enrichment), 3),
        **{k: v for k, v in m.items() if k != "score"},
    }


def hypergeometric_p(overlaps: np.ndarray, size_a: int,
                     sizes_b: np.ndarray, n: int) -> np.ndarray:
    """P(X >= overlap) for every candidate at once.

    Vectorised because the gene comparison runs it over hundreds of candidates
    in one request. An overlap of zero is p = 1 by definition and is short-cut
    rather than handed to the survival function.
    """
    from scipy.stats import hypergeom
    out = np.ones(len(overlaps), dtype=np.float64)
    nz = overlaps > 0
    if nz.any():
        out[nz] = hypergeom.sf(overlaps[nz] - 1, n, size_a, sizes_b[nz])
    return out
