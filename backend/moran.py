"""Spatial autocorrelation of gene expression: Global and Local Moran's I.

Contract
--------
POST /api/moran
    {dataset, k?, min_pct?, section_filter?, atlas_composition?}
  -> {status: "ok", summary: {...}, genes: [{gene, moran_i, pval, qval, pct}, ...]}

moran_local(dataset_dir, {gene, k?, min_pct?, alpha?, atlas_composition?})
  -> {status: "ok", gene, summary: {...}, counts: {...},
      classes: [<one small int per cell of the cells analysed>]}

Local Moran's I has no route of its own: the app does not show the per-cell
classes. It is the server-side source of a gene's HOTSPOT (its significant
High-High cells), which annotation_match.py and similar_genes.py compare, and
it is computed for ONE gene at a time — never for every gene in advance.

Which cells
-----------
On an atlas every statistic here reads the sections the request shows
(`atlas_composition`, the browser's view), every row of each, whatever level
of detail the browser draws them at (backend/atlas.py statistics_meta); every
section when the request names none. Other datasets: all their cells.

Spatial weights
---------------
k-nearest neighbours (default k = 6) on the dataset's REAL spatial coordinates,
2D or 3D depending on `meta.spatial.mode`. Never an embedding: UMAP/t-SNE
distances say nothing about physical proximity, which is the whole point here.

The graph is built PER SECTION and stacked, so a cell never has a neighbour in
another section — sections are separate physical specimens (or separate cuts)
and joining them would invent adjacency across a gap.

Weights are row-standardised: every cell's k edges carry 1/k and sum to 1. That
is the usual convention for KNN weights and makes the spatial lag a plain
neighbour mean, which is what the Local Moran quadrants are read against.

Global Moran's I
----------------
With z = x - mean(x) and row-standardised W (so S0 = sum(w) = n):

    I = (n / S0) * (z' W z) / (z' z) = (z' W z) / (z' z)

Significance uses the RANDOMISATION null distribution in closed form rather
than permutations: at ~5,000 genes, 999 permutations each would be millions of
sparse products for no extra rigour. E[I] = -1/(n-1), and Var[I] follows the
standard randomisation formula (Cliff & Ord), which needs S0, S1, S2 from the
graph — computed once and shared by every gene — plus the gene's own kurtosis.
The two-sided normal z-test then gives the p-value, and Benjamini-Hochberg
across all tested genes gives q.

Several sections: stratified
----------------------------
z is centred PER SECTION (z_i = x_i - mean of x over i's section), then the
whole vector is scaled to unit norm as above. A difference between the
sections' means is then no part of z, and the graph never joins two sections,
so it cannot pass for a spatial pattern. With c_s = sum_{i in s} z_i^2 / z'z
(sum_s c_s = 1) and I_s the statistic of section s alone (its own centring, the
graph restricted to s):

    I = sum_s c_s I_s

and the null randomises the values WITHIN each section, which fixes every c_s
and makes the I_s independent:

    E[I] = sum_s c_s E[I_s],      Var[I] = sum_s c_s^2 Var[I_s]

E[I_s] and Var[I_s] are the formulas above with section s's own n, S0, S1, S2
and kurtosis. A section where the gene is constant has c_s = 0; a section of
fewer than four cells has no randomisation variance and is left out of the
gene's statistic. One section: exactly the unstratified statistic.

Local Moran's I (LISA, Anselin 1995)
------------------------------------
    I_i = (z_i / m2) * sum_j w_ij z_j,     m2 = sum(z^2) / n

Several sections: z is centred and m2, the kurtosis and n are taken within
cell i's own section, so each cell is tested against its own section. The
Benjamini-Hochberg step below runs across every cell of every section.

Each cell is classified by the signs of z_i and its spatial lag, and only kept
if its own test is significant:

    z_i > 0, lag > 0  ->  High-High   (hotspot)
    z_i < 0, lag < 0  ->  Low-Low     (coldspot)
    z_i > 0, lag < 0  ->  High-Low    (high-expression outlier)
    z_i < 0, lag > 0  ->  Low-High    (low-expression outlier)

Local significance uses Anselin's conditional-randomisation moments, again in
closed form, followed by Benjamini-Hochberg ACROSS CELLS. Without a correction
a 200,000-cell dataset would paint ~10,000 cells significant by chance alone at
alpha 0.05, which would read as a pattern where there is none.

Normalisation
-------------
The stored matrix holds raw integer counts, so expression is CP10K + log1p
normalised exactly as backend/diffexp.py does — the same convention, so a gene
ranked here and a gene compared there speak about the same numbers.

Why this is fast
----------------
Written naively, one gene costs a full sparse matrix-vector product: n*k work
regardless of how few cells express the gene. Expanded around the mean it
collapses to terms that only touch the NON-ZERO entries:

    z'Wz = x'Wx - mean * T          with T = sum_j x_j c_j, c = in-degree weight

and x'Wx = sum_i x_i (Wx)_i only has contributions where x_i != 0. So the work
per gene is O(nnz_gene * k) instead of O(n * k). c, S0, S1 and S2 depend only on
the graph and are computed once. Per section the same expansion holds with the
section's own mean, because every edge stays inside one section; the sums
over the non-zero entries are binned by section.

z'z is deliberately NOT collapsed the same way: sum(x^2) - S^2/n subtracts two
nearly equal large numbers, which leaves a rounding residue instead of exactly
zero for a constant gene and lets it pass the "no variance" guard with a
meaningless I. It is summed over the deviations instead, which stays exact.

Caching
-------
`datasets/<name>/moran_cache/<sha1(params)>.json` for the global ranking and
`.../local_<sha1(params, gene)>.json` per gene, the same on-disk pattern
colocalize.py and diffexp.py use. On an atlas the params carry the key of the
rows read (atlas.composition_key), so different section choices never share
an entry and the level of detail the browser draws at never forks one.
"""

from __future__ import annotations

import hashlib
import json
import os
from typing import Optional

import numpy as np

from backend.diffexp import (
    DiffExpError, TARGET_SUM, _gene_index, _load_cells_bin, _load_meta,
    _read_gene, _size_factors, _total_counts, benjamini_hochberg, gene_panels,
    refuse_atlas_percell,
)

# ---------------------------------------------------------------------------
# Constants. Every choice the numbers depend on lives here.
# ---------------------------------------------------------------------------
DEFAULT_K = 6              # neighbours per cell; the usual default for 2D tissue
DEFAULT_MIN_PCT = 0.01     # a gene must be seen in >= 1% of eligible cells.
                           # Below that, Moran's I is dominated by a handful of
                           # cells and the ranking fills up with noise.
DEFAULT_ALPHA = 0.05       # local significance level, applied to BH q-values
CACHE_VERSION = 3
MIN_SECTION_CELLS = 4      # the randomisation variance needs n >= 4
MAX_LOCAL_CACHE = 64       # per-gene local files kept per dataset

# Class codes returned per cell. 0 keeps "not significant" as the default so an
# untouched array already means "nothing to show".
CLASS_NOT_SIGNIFICANT = 0
CLASS_HIGH_HIGH = 1
CLASS_LOW_LOW = 2
CLASS_HIGH_LOW = 3
CLASS_LOW_HIGH = 4
CLASS_NOT_ELIGIBLE = 5     # no coordinates, or filtered out of the graph
CLASS_NOT_MEASURED = 6     # the cell's section did not measure this gene
                           # (sections of different panels; diffexp.GenePanels)

CLASS_LABELS = {
    CLASS_NOT_SIGNIFICANT: "Not significant",
    CLASS_HIGH_HIGH: "High–High",
    CLASS_LOW_LOW: "Low–Low",
    CLASS_HIGH_LOW: "High–Low",
    CLASS_LOW_HIGH: "Low–High",
    CLASS_NOT_ELIGIBLE: "Not eligible",
    CLASS_NOT_MEASURED: "Not measured",
}

_graph_cache: dict = {}
_GRAPH_CACHE_MAX = 4


# ---------------------------------------------------------------------------
# Spatial neighbour graph
# ---------------------------------------------------------------------------
def _coords_and_sections(meta: dict, fields: dict) -> tuple[np.ndarray, np.ndarray, int]:
    """Real spatial coordinates plus a per-cell section id.

    Uses x/y (and z when the dataset is 3D). Never an embedding.
    """
    if "x" not in fields or "y" not in fields:
        raise DiffExpError(
            "no_coordinates",
            "This dataset has no spatial coordinates, so spatial patterns "
            "cannot be computed.")
    parts = [np.asarray(fields["x"], dtype=np.float64),
             np.asarray(fields["y"], dtype=np.float64)]
    if (meta.get("spatial") or {}).get("mode") == "3d" and "z" in fields:
        parts.append(np.asarray(fields["z"], dtype=np.float64))
    coords = np.stack(parts, axis=1)
    n = coords.shape[0]
    sect = (np.asarray(fields["section_idx"], dtype=np.int64)
            if "section_idx" in fields else np.zeros(n, dtype=np.int64))
    return coords, sect, coords.shape[1]


def _build_graph(dataset_dir: str, meta: dict, k: int,
                 section_filter: Optional[int]) -> dict:
    """k-nearest-neighbour graph, built per section and stacked.

    Returns the neighbour index matrix plus everything derived from the graph
    alone, so the per-gene loop never touches the geometry again.
    """
    try:
        from scipy.spatial import cKDTree
    except ImportError:
        raise DiffExpError("no_scipy", "scipy is required for spatial analysis.")

    fields = _load_cells_bin(dataset_dir, meta)
    coords, sect, dims = _coords_and_sections(meta, fields)
    n_all = coords.shape[0]

    # Cells without coordinates take part in nothing: their neighbourhood is
    # undefined and including them would distort every neighbour mean nearby.
    eligible = np.isfinite(coords).all(axis=1)
    if section_filter is not None:
        eligible &= (sect == int(section_filter))
    idx_all = np.flatnonzero(eligible)
    n = idx_all.size
    if n < k + 1:
        raise DiffExpError(
            "too_few_cells",
            f"Only {n} cells have usable spatial coordinates; at least {k + 1} "
            "are needed to build a neighbourhood graph.")

    nbr = np.zeros((n, k), dtype=np.int64)
    mask = np.zeros((n, k), dtype=bool)
    local_of_global = np.full(n_all, -1, dtype=np.int64)
    local_of_global[idx_all] = np.arange(n)

    # One tree PER SECTION. Querying a single tree over all sections would hand
    # a cell neighbours from a different specimen whenever the sections happen
    # to overlap in coordinate space.
    for s in np.unique(sect[idx_all]):
        rows = np.flatnonzero(eligible & (sect == s))
        if rows.size < 2:
            continue                                  # a lone cell has no lag
        sub = coords[rows]
        kk = min(k, rows.size - 1)                    # never ask for more than exist
        tree = cKDTree(sub)
        # k+1 because the first hit is always the cell itself.
        _, found = tree.query(sub, k=kk + 1)
        found = np.atleast_2d(found)[:, 1:kk + 1]
        loc = local_of_global[rows]
        nbr[loc[:, None], np.arange(kk)[None, :]] = local_of_global[rows[found]]
        mask[loc[:, None], np.arange(kk)[None, :]] = True

    deg = mask.sum(axis=1).astype(np.float64)
    deg[deg == 0] = 1.0                               # isolated cell -> zero lag
    # Row-standardised weight of every edge of row i.
    wrow = 1.0 / deg

    # In-degree weight c_j = sum_i w_ij, needed by the mean-expansion trick.
    c = np.zeros(n, dtype=np.float64)
    np.add.at(c, nbr[mask], np.repeat(wrow, mask.sum(axis=1)))

    # S0/S1/S2 for the randomisation variance. Row standardisation makes
    # S0 = n exactly; S1 and S2 need the symmetric part of W.
    s0 = float(n)
    # S1 = 1/2 * sum_ij (w_ij + w_ji)^2 = sum_ij w_ij^2 + sum_ij w_ij w_ji
    row_w2 = wrow ** 2 * mask.sum(axis=1)
    sum_w2 = float(row_w2.sum())
    # sum_ij w_ij*w_ji: only mutual pairs contribute.
    mutual = 0.0
    row_mut = np.zeros(n, dtype=np.float64)
    flat_i = np.repeat(np.arange(n), mask.sum(axis=1))
    flat_j = nbr[mask]
    key = flat_i.astype(np.int64) * n + flat_j
    rev = flat_j.astype(np.int64) * n + flat_i
    both = np.isin(rev, key, assume_unique=False)
    if both.any():
        pair = wrow[flat_i[both]] * wrow[flat_j[both]]
        mutual = float(pair.sum())
        np.add.at(row_mut, flat_i[both], pair)
    s1 = sum_w2 + mutual
    row_s2 = (1.0 + c) ** 2
    s2 = float(row_s2.sum())
    row_s1 = row_w2 + row_mut

    # The graph's sections, numbered 0..S-1 in the order of their section
    # code, and each row's. Every edge stays inside one section, so a
    # section's own n, S1 and S2 are its rows' sums of the per-row terms.
    codes, sec = np.unique(sect[idx_all], return_inverse=True)
    sec = sec.astype(np.int64).ravel()
    n_sec = int(codes.size)

    return {"nbr": nbr, "mask": mask, "wrow": wrow, "deg": deg, "c": c,
            "eligible": eligible, "idx_all": idx_all, "n": n, "n_all": n_all,
            "dims": dims, "k": k, "s0": s0, "s1": s1, "s2": s2,
            # Per-row S1/S2 terms. Every edge stays inside one section, so
            # a section's own S1/S2 are its rows' sums (`sec_s1`, `sec_s2`),
            # and the graph restricted to the sections that measured a gene
            # is those sections' blocks (_measured_sections).
            "row_s1": row_s1, "row_s2": row_s2,
            "n_sections": n_sec,
            "sec": sec,
            "sec_n": np.bincount(sec, minlength=n_sec).astype(np.float64),
            "sec_s1": np.bincount(sec, weights=row_s1, minlength=n_sec),
            "sec_s2": np.bincount(sec, weights=row_s2, minlength=n_sec)}


def _measured_sections(g: dict, measured: np.ndarray) -> np.ndarray:
    """Per section of the graph: did every one of its rows measure the gene?

    For a gene some section did not measure (diffexp.GenePanels): its
    statistic is computed over the cells that measured it, on the graph those
    cells form. Neighbours never cross a section, so the restricted graph is
    the measured sections' own blocks, unchanged — each section's n, S1 and S2
    are its own (`sec_n`, `sec_s1`, `sec_s2`). `measured` is one bool per row.
    """
    lacking = np.bincount(g["sec"], weights=(~measured).astype(np.float64),
                          minlength=g["n_sections"])
    return lacking == 0


def _scope(dataset_dir: str, body: dict) -> tuple[dict, str]:
    """(meta, rows key) a statistic runs on.

    An atlas: the sections the request shows, every row of each
    (atlas.statistics_meta), and the key of those rows
    (atlas.composition_key) for the caches. Other datasets: their meta and
    an empty key."""
    from backend.atlas import composition_key, statistics_meta
    meta = statistics_meta(_load_meta(dataset_dir), body)
    comp = meta.get("_composition")
    return meta, (composition_key(comp) if meta.get("atlas") and comp else "")


def _get_graph(dataset_dir: str, meta: dict, k: int,
               section_filter: Optional[int]) -> dict:
    comp = meta.get("_composition") if meta.get("atlas") else None
    if comp:
        from backend.atlas import composition_key
        rows = composition_key(comp)
    else:
        rows = ""
    key = (dataset_dir, k, section_filter, meta.get("n_cells"), rows)
    hit = _graph_cache.get(key)
    if hit is not None:
        return hit
    g = _build_graph(dataset_dir, meta, k, section_filter)
    _graph_cache[key] = g
    while len(_graph_cache) > _GRAPH_CACHE_MAX:
        _graph_cache.pop(next(iter(_graph_cache)))
    return g


# ---------------------------------------------------------------------------
# Per-gene statistics
# ---------------------------------------------------------------------------
def _lag_at(scratch: np.ndarray, g: dict, rows: np.ndarray) -> np.ndarray:
    """Spatial lag (neighbour mean) at the given rows only.

    `scratch` is a dense buffer holding the gene's values; it is filled at the
    non-zero positions and cleared again by the caller, so no per-gene
    allocation of a full-length array happens.
    """
    vals = scratch[g["nbr"][rows]] * g["mask"][rows]
    return vals.sum(axis=1) * g["wrow"][rows]


def _gene_stats(scratch: np.ndarray, g: dict, rows: np.ndarray,
                vals: np.ndarray, measured: Optional[np.ndarray] = None) -> Optional[dict]:
    """Global Moran's I and its randomisation z-score for one gene.

    Only the non-zero entries are touched; the zeros enter through closed-form
    sums (see the module docstring). `measured` is one bool per section of
    the graph, the sections that measured the gene (_measured_sections);
    every section when None. A graph of several sections takes the
    stratified statistic (_stratified_stats).
    """
    if g["n_sections"] > 1:
        return _stratified_stats(scratch, g, rows, vals, measured)
    if measured is not None and not measured.all():
        return None
    gs = g
    n = gs["n"]
    s = float(vals.sum())
    mean = s / n
    n_zero = n - rows.size
    dev = vals - mean
    # Two-pass form on purpose. The algebraic shortcut sum(x^2) - S^2/n cancels
    # two nearly equal large numbers, so a gene that is CONSTANT comes out with
    # a rounding residue of ~1e-12 instead of exactly zero and then sails
    # through the guard below with a meaningless I. Summing the deviations
    # keeps every term small and the result exact enough to test against.
    ss = float((dev ** 2).sum()) + n_zero * mean * mean
    # Relative floor: "no variance" has to be judged against the gene's own
    # scale, not against an absolute epsilon.
    scale = float((vals ** 2).sum()) + n_zero * mean * mean
    if ss <= 1e-12 * max(scale, 1.0):
        return None                                    # constant gene: no signal

    # x'Wx over the non-zero rows only.
    lag_nz = _lag_at(scratch, g, rows)
    xwx = float((vals * lag_nz).sum())
    t = float((vals * g["c"][rows]).sum())             # sum_i (Wx)_i
    zwz = xwx - mean * t
    moran = zwz / ss

    # Kurtosis term of the randomisation variance.
    sum_z4 = float((dev ** 4).sum()) + n_zero * mean ** 4
    b2 = n * sum_z4 / (ss * ss)

    s0, s1, s2 = gs["s0"], gs["s1"], gs["s2"]
    if n < 4:
        return None
    a = n * ((n * n - 3 * n + 3) * s1 - n * s2 + 3 * s0 * s0)
    b = b2 * ((n * n - n) * s1 - 2 * n * s2 + 6 * s0 * s0)
    denom = (n - 1) * (n - 2) * (n - 3) * s0 * s0
    e_i = -1.0 / (n - 1)
    var = (a - b) / denom - e_i * e_i
    if not (var > 0):
        return None
    return {"moran": moran, "z": (moran - e_i) / np.sqrt(var)}


def _randomisation_moments(n, s1, s2, b2):
    """E[I] and Var[I] under randomisation (Cliff & Ord) for a row-standardised
    graph (S0 = n); scalars or one entry per section."""
    s0 = n
    a = n * ((n * n - 3 * n + 3) * s1 - n * s2 + 3 * s0 * s0)
    b = b2 * ((n * n - n) * s1 - 2 * n * s2 + 6 * s0 * s0)
    denom = (n - 1) * (n - 2) * (n - 3) * s0 * s0
    e_i = -1.0 / (n - 1)
    return e_i, (a - b) / denom - e_i * e_i


def _stratified_stats(scratch: np.ndarray, g: dict, rows: np.ndarray,
                      vals: np.ndarray, measured: Optional[np.ndarray]) -> Optional[dict]:
    """Global Moran's I of a graph of several sections, centred per section,
    with its randomisation-within-sections z-score (module docstring).

    The same closed-form sums as the one-section statistic, binned by the
    section of each non-zero entry: per section its mean, z'z, z'Wz and
    fourth moment. A section enters when it measured the gene, holds at least
    MIN_SECTION_CELLS cells, and the gene is not constant in it."""
    S = g["n_sections"]
    sr = g["sec"][rows]
    n_s = g["sec_n"]
    nnz_s = np.bincount(sr, minlength=S)
    mean_s = np.bincount(sr, weights=vals, minlength=S) / n_s
    dev = vals - mean_s[sr]
    zeros_s = n_s - nnz_s
    ss_s = np.bincount(sr, weights=dev * dev, minlength=S) + zeros_s * mean_s * mean_s
    scale_s = np.bincount(sr, weights=vals * vals, minlength=S) + zeros_s * mean_s * mean_s
    use = (n_s >= MIN_SECTION_CELLS) & (ss_s > 1e-12 * np.maximum(scale_s, 1.0))
    if measured is not None:
        use &= measured
    if not use.any():
        return None                                    # constant in every section
    lag_nz = _lag_at(scratch, g, rows)
    xwx_s = np.bincount(sr, weights=vals * lag_nz, minlength=S)
    t_s = np.bincount(sr, weights=vals * g["c"][rows], minlength=S)
    zwz_s = xwx_s - mean_s * t_s
    z4_s = np.bincount(sr, weights=dev ** 4, minlength=S) + zeros_s * mean_s ** 4

    ss = float(ss_s[use].sum())
    moran = float(zwz_s[use].sum()) / ss
    c = ss_s[use] / ss                                 # each section's share of z'z
    n = n_s[use]
    b2 = n * z4_s[use] / (ss_s[use] * ss_s[use])
    e_s, var_s = _randomisation_moments(n, g["sec_s1"][use], g["sec_s2"][use], b2)
    e_i = float((c * e_s).sum())
    var = float((c * c * var_s).sum())
    if not (var > 0):
        return None
    return {"moran": moran, "z": (moran - e_i) / np.sqrt(var)}


# ---------------------------------------------------------------------------
# Local Moran's I per section
# ---------------------------------------------------------------------------
def _local_stratified(dense: np.ndarray, g: dict,
                      meas: Optional[np.ndarray]) -> Optional[dict]:
    """Local Moran's I of a graph of several sections, each cell against its
    own section: z centred, m2, the kurtosis and n within the section.

    `meas` is one bool per row (the cells that measured the gene), or None.
    Returns {z, lag, local_i, pvals, tested}, where `tested` marks the rows
    whose own test exists (a measured section of at least MIN_SECTION_CELLS
    cells in which the gene is not constant; pvals is 1 elsewhere), or None
    when no section has a test."""
    from scipy.stats import norm
    S = g["n_sections"]
    sec = g["sec"]
    n_s = g["sec_n"]
    use = n_s >= MIN_SECTION_CELLS
    if meas is not None:
        use &= np.bincount(sec, weights=(~meas).astype(np.float64), minlength=S) == 0
    mean_s = np.bincount(sec, weights=dense, minlength=S) / n_s
    z = dense - mean_s[sec]
    in_use = use[sec]
    z[~in_use] = 0.0
    ss_s = np.bincount(sec, weights=z * z, minlength=S)
    scale_s = np.bincount(sec, weights=dense * dense, minlength=S)
    use &= ss_s > 1e-12 * np.maximum(scale_s, 1.0)
    if not use.any():
        return None
    in_use = use[sec]
    z[~in_use] = 0.0
    z4_s = np.bincount(sec, weights=z ** 4, minlength=S)
    lag = (z[g["nbr"]] * g["mask"]).sum(axis=1) * g["wrow"]
    with np.errstate(divide="ignore", invalid="ignore"):
        m2_s = np.where(use, ss_s / n_s, 1.0)
        b2_s = np.where(use, n_s * z4_s / (ss_s * ss_s), 0.0)
    m2 = m2_s[sec]
    local_i = np.where(in_use, z * lag / m2, 0.0)
    n_r = n_s[sec]
    b2 = b2_s[sec]
    wi2 = (g["wrow"] ** 2) * g["mask"].sum(axis=1)          # sum_j w_ij^2
    wikh = 1.0 - wi2                                        # (sum_j w_ij)^2 - sum_j w_ij^2
    tested = in_use.copy()
    pvals = np.ones(g["n"], dtype=np.float64)
    nt = n_r[tested]
    e_i = -1.0 / (nt - 1)
    var = (wi2[tested] * (nt - b2[tested]) / (nt - 1)
           + 2.0 * wikh[tested] * (2 * b2[tested] - nt) / ((nt - 1) * (nt - 2))
           - e_i * e_i)
    good = var > 0
    zs = np.zeros(nt.size, dtype=np.float64)
    zs[good] = (local_i[tested][good] - e_i[good]) / np.sqrt(var[good])
    pt = np.ones(nt.size, dtype=np.float64)
    pt[good] = 2.0 * norm.sf(np.abs(zs[good]))
    pvals[tested] = pt
    return {"z": z, "lag": lag, "local_i": local_i, "pvals": pvals, "tested": tested}


# ---------------------------------------------------------------------------
# Cache
# ---------------------------------------------------------------------------
def _params(body: dict, rows: str = "") -> dict:
    # Explicit None check, not `or`: k = 0 is invalid and must be refused,
    # never silently replaced by the default.
    raw_k = body.get("k")
    k = int(DEFAULT_K if raw_k is None else raw_k)
    if not (1 <= k <= 64):
        raise DiffExpError("bad_k", "k must be between 1 and 64.")
    min_pct = float(body.get("min_pct") if body.get("min_pct") is not None
                    else DEFAULT_MIN_PCT)
    if not (0.0 <= min_pct < 1.0):
        raise DiffExpError("bad_min_pct", "min_pct must be between 0 and 1.")
    sf = body.get("section_filter")
    if sf is not None and not isinstance(sf, int):
        raise DiffExpError("bad_section", "section_filter must be an integer or null.")
    out = {"k": k, "min_pct": min_pct, "section_filter": sf,
           "version": CACHE_VERSION}
    if rows:
        out["rows"] = rows               # an atlas: the rows read (_scope)
    return out


def _hash(params: dict, extra: str = "") -> str:
    blob = json.dumps({**params, "extra": extra}, sort_keys=True,
                      default=str).encode("utf-8")
    return hashlib.sha1(blob).hexdigest()


def _cache_file(dataset_dir: str, name: str) -> str:
    return os.path.join(dataset_dir, "moran_cache", name)


def _read_cache(path: str) -> Optional[dict]:
    if not os.path.exists(path):
        return None
    try:
        with open(path, "r") as f:
            out = json.load(f)
        out["cached"] = True
        return out
    except (json.JSONDecodeError, OSError):
        return None


def _write_cache(path: str, payload: dict) -> None:
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "w") as f:
            json.dump(payload, f)
    except OSError:
        pass                                           # a cache miss is not an error


# ---------------------------------------------------------------------------
# Global Moran's I
# ---------------------------------------------------------------------------
def moran_global(dataset_dir: str, body: dict) -> dict:
    meta, rows_key = _scope(dataset_dir, body)
    if not (meta.get("genes") or {}).get("n_genes"):
        raise DiffExpError(
            "no_expression",
            "This dataset carries no gene-expression matrix, so spatial gene "
            "patterns cannot be computed.")
    params = _params(body, rows_key)
    path = _cache_file(dataset_dir, f"global_{_hash(params)}.json")
    hit = _read_cache(path)
    if hit is not None:
        return hit

    g = _get_graph(dataset_dir, meta, params["k"], params["section_filter"])
    fields = _load_cells_bin(dataset_dir, meta)
    sf = _size_factors(_total_counts(dataset_dir, meta, fields))

    gi, counts_path = _gene_index(dataset_dir, meta)
    names = gi["genes"]
    n_genes = len(names)
    n = g["n"]
    min_cells = max(1, int(round(params["min_pct"] * n)))

    local_of_global = np.full(g["n_all"], -1, dtype=np.int64)
    local_of_global[g["idx_all"]] = np.arange(n)
    scratch = np.zeros(n, dtype=np.float64)

    # A gene some section did not measure (diffexp.GenePanels) is tested over
    # the cells that measured it, on the graph they form (_measured_sections):
    # its detection floor, means and variances are over those cells, and the
    # unmeasured ones are left out rather than counted as zeros. Judged once
    # per distinct set of sections lacking a gene.
    panels = gene_panels(gi)
    restricted: dict = {}
    n_partial = n_not_measured = 0

    out_names, out_i, out_p, out_pct = [], [], [], []
    skipped_low = 0
    from scipy.stats import norm
    with open(counts_path, "rb") as fh:
        for gene in range(n_genes):
            ms, n_meas, floor = None, n, min_cells
            sig = panels.lacking(gene)
            if sig:
                if sig not in restricted:
                    measured = ~panels.mask(sig)[g["idx_all"]]
                    # True: every cell of this view measured it (a section
                    # filter can isolate a measuring section) — the full
                    # graph's own numbers. False: no cell of the view did.
                    if measured.all():
                        restricted[sig] = True
                    elif not measured.any():
                        restricted[sig] = False
                    else:
                        msec = _measured_sections(g, measured)
                        restricted[sig] = (msec, int(g["sec_n"][msec].sum()))
                hit = restricted[sig]
                if hit is True:
                    sig = ()
                elif hit is False or hit[1] < MIN_SECTION_CELLS:
                    n_not_measured += 1
                    continue
                else:
                    ms, n_meas = hit
                    floor = max(1, int(round(params["min_pct"] * n_meas)))
            idx, val = _read_gene(fh, gi, gene)
            if idx.size == 0:
                continue
            rows = local_of_global[idx]
            keep = rows >= 0                            # drop ineligible cells
            if not keep.any():
                continue
            rows = rows[keep]
            if rows.size < floor:
                skipped_low += 1
                continue
            vals = np.log1p(val[keep] * sf[idx[keep]])
            scratch[rows] = vals
            st = _gene_stats(scratch, g, rows, vals, ms)
            scratch[rows] = 0.0                         # clear, O(nnz)
            if st is None:
                continue
            out_names.append(names[gene])
            out_i.append(st["moran"])
            out_p.append(float(2.0 * norm.sf(abs(st["z"]))))
            out_pct.append(rows.size / n_meas)
            if sig:
                n_partial += 1

    qvals = benjamini_hochberg(np.asarray(out_p)) if out_p else np.zeros(0)
    genes = [{
        "gene": out_names[i],
        "moran_i": round(float(out_i[i]), 5),
        "pval": float(out_p[i]),
        "qval": float(qvals[i]),
        "pct": round(float(out_pct[i]), 4),
    } for i in range(len(out_names))]
    # Deterministic default order: Moran's I descending, then q ascending, then
    # the gene name — so the same dataset always produces the same ranking.
    genes.sort(key=lambda d: (-d["moran_i"], d["qval"], d["gene"]))
    for rank, d in enumerate(genes, 1):
        d["rank"] = rank

    result = {
        "status": "ok",
        "summary": {
            "n_cells": n,
            "n_cells_total": int(g["n_all"]),
            "n_sections": g["n_sections"],
            "dims": g["dims"],
            "k": params["k"],
            "min_pct": params["min_pct"],
            # Recorded, as diffexp does, so a cached ranking says WHICH section
            # it was restricted to — n_cells alone says only "restricted".
            "section_filter": params["section_filter"],
            "n_genes_total": n_genes,
            "n_genes_tested": len(genes),
            "n_genes_skipped_low": skipped_low,
            "weights": "knn-row-standardised",
            "normalization": "CP10K + log1p",
            "centring": "per section",
            "method_label": (f"Global Moran's I · {params['k']}-NN · "
                             + ("centred per section · " if g["n_sections"] > 1 else "")
                             + "BH-corrected"),
            # An atlas: the sections read, in the order the request showed them.
            **({"section_ids": list(meta.get("section_levels") or [])}
               if meta.get("atlas") else {}),
            # Only when the sections' gene panels differ: genes tested over
            # the cells that measured them, and genes too few cells measured.
            **({"n_genes_partial": n_partial,
                "n_genes_not_measured": n_not_measured} if panels.partial else {}),
        },
        "genes": genes,
        "cached": False,
    }
    _write_cache(path, result)
    return result


# ---------------------------------------------------------------------------
# Local Moran's I
# ---------------------------------------------------------------------------
def moran_local(dataset_dir: str, body: dict, *,
                _same_index_space: bool = False) -> dict:
    meta, rows_key = _scope(dataset_dir, body)
    # Per-cell classes painted by composed index — see refuse_atlas_percell.
    # `_same_index_space=True` is for INTERNAL callers that consume the
    # per-cell classes in the composition this module computes in — the
    # request's sections at full detail, _scope — (annotation_match
    # aggregates them server-side); a caller that would index them by
    # ANOTHER composition must never get this bypass.
    if not _same_index_space:
        refuse_atlas_percell(meta, "Local Moran's I")
    gene = body.get("gene")
    if not gene or not isinstance(gene, str):
        raise DiffExpError("missing_gene", "No gene selected.")
    params = _params(body, rows_key)
    alpha = float(body.get("alpha") if body.get("alpha") is not None else DEFAULT_ALPHA)
    if not (0.0 < alpha < 1.0):
        raise DiffExpError("bad_alpha", "alpha must be between 0 and 1.")
    path = _cache_file(dataset_dir,
                       f"local_{_hash({**params, 'alpha': alpha}, gene)}.json")
    hit = _read_cache(path)
    if hit is not None:
        return hit

    gi, counts_path = _gene_index(dataset_dir, meta)
    try:
        gene_idx = gi["genes"].index(gene)
    except ValueError:
        raise DiffExpError("unknown_gene",
                           f"{gene!r} is not a gene of this dataset.")

    g = _get_graph(dataset_dir, meta, params["k"], params["section_filter"])
    fields = _load_cells_bin(dataset_dir, meta)
    sf = _size_factors(_total_counts(dataset_dir, meta, fields))
    n, n_all = g["n"], g["n_all"]

    local_of_global = np.full(n_all, -1, dtype=np.int64)
    local_of_global[g["idx_all"]] = np.arange(n)

    with open(counts_path, "rb") as fh:
        idx, val = _read_gene(fh, gi, gene_idx)
    dense = np.zeros(n, dtype=np.float64)
    if idx.size:
        rows = local_of_global[idx]
        keep = rows >= 0
        dense[rows[keep]] = np.log1p(val[keep] * sf[idx[keep]])

    # A gene some section did not measure: the map is computed over the cells
    # that measured it (as moran_global ranks it), and the others are classed
    # CLASS_NOT_MEASURED — never "not significant", which would be a finding.
    # Their rows never neighbour a measured row: edges stay inside a section.
    unmeasured = gene_panels(gi).unmeasured_mask(gene_idx)
    meas = None if unmeasured is None else ~unmeasured[g["idx_all"]]
    if meas is not None and meas.all():
        meas = None             # e.g. section_filter isolated a section that measured it
    n_full = n
    if meas is not None:
        n = int(meas.sum())
        if n < 4:
            raise DiffExpError(
                "not_measured",
                f"{gene} was not measured in this view's sections (or in too "
                "few of their cells), so it has no local map.",
                n_cells=n)

    n_expr = int((dense > 0).sum())
    if n_expr < max(1, int(round(params["min_pct"] * n))):
        raise DiffExpError(
            "gene_excluded",
            f"{gene} is expressed in only {n_expr} of {n} cells, below the "
            f"{params['min_pct'] * 100:.0f}% floor this analysis uses. It has "
            "no ranking, so no local map can be shown.",
            n_expressing=n_expr, n_cells=n)

    if g["n_sections"] > 1:
        # Each cell against its own section (module docstring).
        st = _local_stratified(dense, g, meas)
        if st is None:
            raise DiffExpError("constant_gene",
                               f"{gene} has the same value in every cell of each section.")
        z, lag, pvals = st["z"], st["lag"], st["pvals"]
    else:
        if meas is None:
            z = dense - dense.mean()
        else:
            z = np.where(meas, dense - dense[meas].mean(), 0.0)
        m2 = float((z ** 2).sum()) / n
        if m2 <= 0:
            raise DiffExpError("constant_gene",
                               f"{gene} has the same value in every cell.")

        # Spatial lag for EVERY cell — one gene, so the full gather is affordable.
        lag = (z[g["nbr"]] * g["mask"]).sum(axis=1) * g["wrow"]
        local_i = z * lag / m2

        # Anselin's conditional-randomisation moments. With row-standardised
        # weights these depend only on the row's degree, so they are vectorised.
        b2 = n * float((z ** 4).sum()) / (float((z ** 2).sum()) ** 2)
        wi2 = (g["wrow"] ** 2) * g["mask"].sum(axis=1)          # sum_j w_ij^2
        wikh = 1.0 - wi2                                        # (sum_j w_ij)^2 - sum_j w_ij^2
        e_i = -1.0 / (n - 1)
        var = (wi2 * (n - b2) / (n - 1)
               + 2.0 * wikh * (2 * b2 - n) / ((n - 1) * (n - 2))
               - e_i * e_i)
        from scipy.stats import norm
        zscore = np.zeros(n_full, dtype=np.float64)
        good = var > 0
        if meas is not None:
            good &= meas
        zscore[good] = (local_i[good] - e_i) / np.sqrt(var[good])
        pvals = np.ones(n_full, dtype=np.float64)
        pvals[good] = 2.0 * norm.sf(np.abs(zscore[good]))
    # BH over the cells the map is about: an unmeasured cell is not a test.
    if meas is None:
        qvals = benjamini_hochberg(pvals)
    else:
        qvals = np.ones(n_full, dtype=np.float64)
        qvals[meas] = benjamini_hochberg(pvals[meas])

    classes_local = np.full(n_full, CLASS_NOT_SIGNIFICANT, dtype=np.uint8)
    sig = qvals < alpha
    hi_z, hi_lag = z > 0, lag > 0
    classes_local[sig & hi_z & hi_lag] = CLASS_HIGH_HIGH
    classes_local[sig & ~hi_z & ~hi_lag] = CLASS_LOW_LOW
    classes_local[sig & hi_z & ~hi_lag] = CLASS_HIGH_LOW
    classes_local[sig & ~hi_z & hi_lag] = CLASS_LOW_HIGH
    if meas is not None:
        classes_local[~meas] = CLASS_NOT_MEASURED

    # Expand back to the full dataset so the client can index by cell id.
    classes = np.full(n_all, CLASS_NOT_ELIGIBLE, dtype=np.uint8)
    classes[g["idx_all"]] = classes_local

    counts = {CLASS_LABELS[c]: int((classes_local == c).sum())
              for c in (CLASS_HIGH_HIGH, CLASS_LOW_LOW, CLASS_HIGH_LOW,
                        CLASS_LOW_HIGH, CLASS_NOT_SIGNIFICANT)}
    if meas is not None:
        counts[CLASS_LABELS[CLASS_NOT_MEASURED]] = int((~meas).sum())

    result = {
        "status": "ok",
        "gene": gene,
        "summary": {
            "n_cells": n,
            "n_significant": int(sig.sum()),
            "pct": round(n_expr / n, 4),
            "alpha": alpha,
            "k": params["k"],
            "section_filter": params["section_filter"],
            "n_sections": g["n_sections"],
            "method_label": f"Local Moran's I (LISA) · {params['k']}-NN · "
                            + ("per section · " if g["n_sections"] > 1 else "")
                            + f"BH-corrected at {alpha}",
        },
        "counts": counts,
        "classes": classes.tolist(),
        "cached": False,
    }
    _write_cache(path, result)
    _prune_local_cache(dataset_dir)
    return result


def _prune_local_cache(dataset_dir: str) -> None:
    """Keep the per-gene cache bounded; the global entry is never pruned."""
    folder = os.path.join(dataset_dir, "moran_cache")
    try:
        files = [f for f in os.listdir(folder) if f.startswith("local_")]
        if len(files) <= MAX_LOCAL_CACHE:
            return
        files.sort(key=lambda f: os.path.getmtime(os.path.join(folder, f)))
        for f in files[:len(files) - MAX_LOCAL_CACHE]:
            os.remove(os.path.join(folder, f))
    except OSError:
        pass
