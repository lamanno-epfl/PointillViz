"""
Cell-type colocalization matrix endpoint backend.

For each ordered pair (A, B) of cell types, compute:

    coloc[A][B] = (# cells of type A whose neighborhood contains at least one
                   type B cell) / (# cells of type A)

The matrix may be asymmetric. Diagonal is always 1.0 (a cell's own neighborhood
trivially contains its own type).

Neighborhood definitions:
  - "knn"    : the k nearest neighbors of each cell (excluding self). An
               optional max_distance clips edges longer than the threshold.
  - "radius" : every other cell within `radius` Euclidean distance.

Neighbours never cross a section. A dataset of several sections (an atlas, or
a flat dataset whose cells carry `section_idx`) gets one KD-tree per section,
each cell is matched only against its own section's cells, and the counts are
pooled over the sections: present[A][B] and the n_A behind it are sums over
the sections. Where the sections are drawn (an atlas's layout offsets) never
matters. A section of n cells offers at most n - 1 neighbours, so its k is
min(k, n - 1).

Which cells: on an atlas, the sections the request shows
(`atlas_composition`), every row of each, whatever level of detail the browser
draws them at (backend/atlas.py statistics_meta); every section when the
request names none. The one exception is neighborhood_query, which answers
for one cell the browser drew, in the browser's own cell order.

Work is bounded per section and per chunk of query rows, not by the total
number of cells: a KNN search runs over at most _CHUNK_ENTRIES (rows x
neighbours) at a time, so k is limited by _KNN_K_MAX and by the total edges
over the sections read (_LIMITS_KNN_EDGE_BUDGET, a bound on time); a radius
search holds one section's pairs at a time (_RADIUS_PAIR_CAP per section,
_RADIUS_TOTAL_PAIR_CAP over the sections).

This is the pure-data layer; the HTTP handler in serve.py wraps the
JSON I/O. Results are cached on disk under
`datasets/<name>/coloc_cache/<sha1(params)>.json` so the (potentially
slow) KDTree query is only paid once per parameter set. On an atlas the name
also carries the key of the rows read (atlas.composition_key), so a section
choice is its own entry and the level of detail never forks one.

The ladder: every k, every radius, one search
---------------------------------------------
colocalize_ladder() (POST /api/colocalize_ladder) answers the same question
for EVERY rung of a K or radius slider at once, so the panel can scrub the
heatmap with no request per tick. One neighbour search at the largest rung
answers every smaller one:

  * KNN — the k nearest neighbours are a prefix of the k_max nearest, sorted
    by distance. For each cell and each type B, the RANK at which a B
    neighbour first appears decides every k at once: B is present at k
    exactly when that rank is <= k.
  * Radius — every pair within r_max, found once. For each cell and type B,
    the smallest rung whose radius reaches a B neighbour decides every
    radius at once.

A histogram of those first-rungs per (A, B), summed cumulatively over the
rungs, is present[r][A][B]; divided by n_A it is the matrix colocalize()
returns at that rung. It is EXACTLY that matrix, not an approximation:

  * the population is the same function (_population);
  * a radius pair is placed by `d^2 <= r^2`, with d^2 summed in the same order
    and r^2 formed the same way as cKDTree's own leaf test in
    query_ball_point, so the boundary falls on the same side;
  * for KNN, a tie in distance that straddles a rank boundary (or a
    zero-distance duplicate, which makes the "drop column 0 as self" rule
    ambiguous) could let cKDTree order a query for k+1 differently from the
    prefix of the k_max query. Those rows are re-queried at exactly that k,
    the way colocalize() queries them, and the difference is applied to that
    rung only. Such ties are rare in measured coordinates; on lattice data
    there are many, and the answer stays exact at the cost of speed.

Both run per section, so a rung is the per-section counts summed, exactly as
colocalize() sums them. The same budgets bound the one search: the KNN edge
budget at k_max, the radius pair caps at r_max. The result is a T x T x R count
array (uint16, or uint32 once a type has 65,536 cells) — counts, not
fractions, so the client forms present / n_A in float64 exactly as
colocalize() does and shows the n behind every square. Cached as
coloc_cache/ladder-v1-<sha1>.json.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import time
from collections import OrderedDict
from typing import Optional

import numpy as np

try:
    from scipy.spatial import cKDTree
except ImportError as exc:  # pragma: no cover - scipy is in the env
    cKDTree = None
    _SCIPY_IMPORT_ERROR = exc
else:
    _SCIPY_IMPORT_ERROR = None


# Match the dtype mapping in convert.py / region.py
_NP_DTYPE = {"f32": "<f4", "u8": "<u1", "u16": "<u2", "u32": "<u4"}

# Hard caps
_KNN_K_MAX = 50
_KNN_K_MIN = 1
_RADIUS_PAIR_CAP = 5_000_000          # refuse if one section's estimated pairs exceed this
_RADIUS_TOTAL_PAIR_CAP = 100_000_000  # ... or the sections' together
# Memory: a KNN search queries this many (rows x columns) at a time, and a
# radius ladder holds at most this many (cells x types) first-rung entries.
_CHUNK_ENTRIES = 4_000_000
_FIRST_MAX_ENTRIES = 64_000_000

# Dataset-dependent UI limits deliberately stay below the hard backend cap.
# They are computed once from the same filtered per-section cKDTrees the
# matrix uses, then persisted under coloc_cache/ for later sessions.
_LIMITS_CACHE_VERSION = 1
_LIMITS_PAIR_BUDGET = 4_000_000          # one section's pairs (memory)
_LIMITS_TOTAL_PAIR_BUDGET = 80_000_000   # every section's pairs (time)
_LIMITS_KNN_EDGE_BUDGET = 250_000_000    # n x k over the sections read (time)
_LIMITS_TARGET_MEAN_NEIGHBORS = 15
_LIMITS_RADIUS_PROBES = 40
_LIMITS_RADIUS_SAMPLE_CELLS = 2_048
_LIMITS_RADIUS_EXPANSIONS = 16
_LIMITS_RADIUS_BINARY_STEPS = 12
_LIMITS_RADIUS_DEFAULT_STEPS = 8

# The ladder (colocalize_ladder): the matrix at EVERY k or radius of the
# panel's slider, from one neighbour search. Its size is T x T x R counts;
# the rungs are thinned (never the types) when that would exceed this many,
# which is 3 MB of uint16 at the cap.
_LADDER_CACHE_VERSION = 1
_LADDER_MAX_ENTRIES = 1_500_000
# Part of every cache key: the neighbour search these numbers come from.
_NEIGHBOURS = "per-section"
# Pairs are binned in chunks: one numpy pass over tens of millions of pairs
# spends its time in allocation, not arithmetic.
_LADDER_PAIR_CHUNK = 2_000_000


class _ColocalizationBudgetError(ValueError):
    """Structured performance-guard error returned as HTTP 400."""

    def __init__(self, code: str, message: str, **details):
        super().__init__(message)
        self.code = code
        self.details = details

    def result(self) -> dict:
        return {"status": "error", "code": self.code,
                "error": str(self), **self.details}


def _load_cells_bin(dataset_dir: str, meta: dict) -> dict[str, np.ndarray]:
    """Memory-map cells.bin and return per-field arrays.

    Mirrors region._load_cells_bin so behavior stays consistent — including
    the atlas branch, which reassembles the client's current section
    composition rather than reading a root cells.bin that does not exist.
    """
    if meta.get("atlas"):
        from backend.atlas import compose_cells, default_composition
        comp = meta.get("_composition") or default_composition(meta)
        return compose_cells(dataset_dir, meta, comp)
    n_cells = int(meta["n_cells"])
    layout = meta["record_layout"]
    np_fields = [(c["name"], _NP_DTYPE[c["dtype"]]) for c in layout]
    rec_dtype = np.dtype(np_fields)
    arr = np.memmap(os.path.join(dataset_dir, "cells.bin"),
                    dtype=rec_dtype, mode="r", shape=(n_cells,))
    return {name: arr[name] for name, _ in np_fields}


def _bind_atlas(meta: dict, body: dict) -> dict:
    """`meta` bound to the cells the browser drew (the request's
    `atlas_composition`, at its level of detail): the index space of
    neighborhood_query's reference and neighbour indices. No-op otherwise."""
    from backend.atlas import bind_composition
    return bind_composition(meta, body.get("atlas_composition"))


def _stats_meta(meta: dict, body: dict) -> dict:
    """`meta` bound to the cells a matrix is computed over: on an atlas the
    sections the request shows, every row of each (atlas.statistics_meta)."""
    from backend.atlas import statistics_meta
    return statistics_meta(meta, body)


def _resolve_celltype_field(meta: dict, fields: dict[str, np.ndarray]
                            ) -> tuple[str, list[str], int]:
    """Pick the categorical field that represents 'cell type'.

    Preferred: the explicit `cell_type_idx` column populated from `celltype_obs`.
    Fallback: the first `extra_categorical` entry with non-empty levels — this
    lets the colocalization endpoint still return something useful for datasets
    that were converted without a true cell-type column (e.g. one that only
    carries a segmentation-method column).
    """
    # Preferred path: the dedicated cell-type column.
    if (meta.get("cell_types") and "cell_type_idx" in fields):
        # Find the matching extra_categorical entry so we can read
        # missing_idx (defaults to 255).
        ct_entry = None
        for c in meta.get("extra_categorical") or []:
            if c.get("name") == "cell_type_idx":
                ct_entry = c
                break
        missing_idx = int(ct_entry.get("missing_idx", 255)) if ct_entry else 255
        return "cell_type_idx", list(meta["cell_types"]), missing_idx

    # Fallback: first non-trivial extra_categorical with levels.
    for c in meta.get("extra_categorical") or []:
        name = c.get("name")
        levels = c.get("levels") or []
        if name and levels and name in fields:
            return name, list(levels), int(c.get("missing_idx", 255))

    return "", [], 255


def _normalize_params(body: dict) -> dict:
    """Normalize / validate the incoming request body.

    Raises ValueError on invalid input (the caller turns this into a 400).
    Returns a dict of canonical parameters used both for computation AND for
    the cache key (so the same query always hashes to the same file).
    """
    dataset = body.get("dataset")
    if not isinstance(dataset, str) or not dataset:
        raise ValueError("Missing 'dataset' parameter")

    mode = body.get("mode") or "knn"
    if mode not in ("knn", "radius"):
        raise ValueError(f"Unknown mode {mode!r}; expected 'knn' or 'radius'")

    section_filter = body.get("section_filter")
    if section_filter is not None and not isinstance(section_filter, int):
        raise ValueError("'section_filter' must be an integer section_idx or null")

    norm: dict = {"dataset": dataset, "mode": mode, "section_filter": section_filter}

    if mode == "knn":
        try:
            k = int(body.get("k", 10))
        except (TypeError, ValueError):
            raise ValueError(f"k must be an integer, got {body.get('k')!r}")
        if k < _KNN_K_MIN or k > _KNN_K_MAX:
            raise ValueError(
                f"k must be between {_KNN_K_MIN} and {_KNN_K_MAX} (got {k})")
        norm["k"] = k
        md = body.get("max_distance")
        if md is not None:
            try:
                md = float(md)
            except (TypeError, ValueError):
                raise ValueError(
                    f"max_distance must be numeric, got {body.get('max_distance')!r}")
            if md <= 0:
                raise ValueError(f"max_distance must be > 0 (got {md})")
        norm["max_distance"] = md
        norm["radius"] = None
    else:  # radius
        r = body.get("radius")
        if r is None:
            raise ValueError("'radius' is required for mode='radius'")
        try:
            r = float(r)
        except (TypeError, ValueError):
            raise ValueError(f"radius must be numeric, got {body.get('radius')!r}")
        if r <= 0:
            raise ValueError(f"radius must be > 0 (got {r})")
        norm["radius"] = r
        norm["k"] = None
        norm["max_distance"] = None

    return norm


def _param_hash(params: dict) -> str:
    """Stable sha1 of the parameters that affect the output.

    Excludes the dataset name (the cache lives under datasets/<name>/coloc_cache
    already) so changing dataset doesn't pollute the hash.
    """
    keys = ("mode", "k", "max_distance", "radius", "section_filter")
    blob = json.dumps({**{k: params.get(k) for k in keys}, "neighbours": _NEIGHBOURS},
                      sort_keys=True, default=str).encode("utf-8")
    return hashlib.sha1(blob).hexdigest()


def _section_rows(sec: Optional[np.ndarray], n: int) -> list:
    """Positions 0..n-1 grouped by section (ascending within each), in the
    order of the section codes; one group when `sec` is None."""
    if sec is None or n == 0:
        return [np.arange(n, dtype=np.int64)]
    sec = np.asarray(sec, dtype=np.int64)
    order = np.argsort(sec, kind="stable")
    bounds = np.flatnonzero(np.diff(sec[order])) + 1
    return np.split(order, bounds)


def _knn_guard(sizes: list, k: int) -> None:
    """The KNN work budget: n x k edges over the sections read, each
    section offering at most n_s - 1 neighbours."""
    est = int(sum(n_s * min(int(k), max(0, n_s - 1)) for n_s in sizes))
    if 0 < _LIMITS_KNN_EDGE_BUDGET < est:
        n = int(sum(sizes))
        safe_k = min(_KNN_K_MAX, _LIMITS_KNN_EDGE_BUDGET // max(1, n))
        raise _ColocalizationBudgetError(
            "knn_edge_budget_exceeded",
            f"k={k} would produce about {est} neighborhood "
            f"edges, which exceeds the {_LIMITS_KNN_EDGE_BUDGET} "
            f"Colocalization budget. Use k <= {safe_k}.",
            requested_k=int(k), estimated_edges=est,
            edge_budget=_LIMITS_KNN_EDGE_BUDGET, safe_max_k=int(safe_k))


def _radius_guard(trees: list, sizes: list, radius: float) -> None:
    """The radius budgets: each section's pairs, and all of them together.
    count_neighbors over a section's own tree returns ordered pairs (i->j and
    j->i) including self; the remainder after n_s is the directed work."""
    total = 0
    for tree, n_s in zip(trees, sizes):
        if tree is None:
            continue
        try:
            est = max(0, int(tree.count_neighbors(tree, float(radius))) - n_s)
        except Exception:
            continue
        total += est
        if 0 < _RADIUS_PAIR_CAP < est:
            raise _ColocalizationBudgetError(
                "radius_pair_cap_exceeded",
                f"radius={radius} would produce ~{est} neighbor pairs in one "
                f"section, which exceeds the {_RADIUS_PAIR_CAP} cap. "
                f"Use a smaller radius or KNN mode.",
                requested_radius=float(radius),
                estimated_pairs=int(est), pair_cap=_RADIUS_PAIR_CAP)
    if 0 < _RADIUS_TOTAL_PAIR_CAP < total:
        raise _ColocalizationBudgetError(
            "radius_pair_cap_exceeded",
            f"radius={radius} would produce ~{total} neighbor pairs over these "
            f"sections, which exceeds the {_RADIUS_TOTAL_PAIR_CAP} cap. "
            f"Use a smaller radius or KNN mode.",
            requested_radius=float(radius),
            estimated_pairs=int(total), pair_cap=_RADIUS_TOTAL_PAIR_CAP)


def _compute_present_matrix(
    coords: np.ndarray,
    ct: np.ndarray,
    n_types: int,
    mode: str,
    k: Optional[int],
    max_distance: Optional[float],
    radius: Optional[float],
    sec: Optional[np.ndarray] = None,
) -> tuple[np.ndarray, np.ndarray]:
    """Run the per-section KDTree queries and accumulate `present[A][B]`.

    `sec` is each cell's section (any integer code); cells of different
    sections are never neighbours. None: one section.

    Returns
    -------
    present : (n_types, n_types) int64 array
        present[A][B] = # cells of type A whose neighborhood contains ≥1
        cell of type B, summed over the sections.
    counts  : (n_types,) int64 array
        # cells of each type (excluding missing) — the denominator.
    """
    n_cells = coords.shape[0]
    T = n_types
    counts = np.bincount(ct, minlength=n_types)[:n_types].astype(np.int64)
    present = np.zeros((n_types, n_types), dtype=np.int64)
    if n_cells == 0 or n_types == 0:
        return present, counts
    groups = _section_rows(sec, n_cells)
    sizes = [int(g.size) for g in groups]

    if mode == "knn":
        _knn_guard(sizes, int(k))
        for rows in groups:
            n_s = rows.size
            if n_s < 2:
                continue                              # a lone cell has no neighbour
            cs, cts = coords[rows], ct[rows]
            tree = cKDTree(cs)
            # Query k+1 (drop self at index 0); never more than the section has.
            kq = min(int(k), max(1, n_s - 1))
            step = max(1, _CHUNK_ENTRIES // (kq + 1))
            for a in range(0, n_s, step):
                b = min(n_s, a + step)
                dists, idxs = tree.query(cs[a:b], k=kq + 1, workers=-1)
                # When kq+1 == 1 (only self), idxs is 1D; force 2D for uniformity.
                if idxs.ndim == 1:
                    idxs = idxs[:, None]
                    dists = dists[:, None]
                # Drop the self-column (column 0 — the nearest neighbor of a
                # point is always itself, distance 0).
                nbr_idx = idxs[:, 1:]
                nbr_d = dists[:, 1:]
                # Out-of-range / no-result slots from cKDTree.query come back
                # as idx == n_s and dist == inf; max_distance clips explicitly.
                valid = (nbr_idx < n_s) & np.isfinite(nbr_d)
                if max_distance is not None:
                    valid &= (nbr_d <= float(max_distance))
                nbr_types = np.where(valid, cts[np.minimum(nbr_idx, n_s - 1)], -1)
                # Each (row, neighbour type) once: pack it into one int key,
                # then count the distinct keys per (row type A, type B).
                row_ids = np.repeat(np.arange(b - a, dtype=np.int64), nbr_types.shape[1])
                tps = nbr_types.ravel()
                ok = tps >= 0
                if not ok.any():
                    continue
                key = np.unique(row_ids[ok] * np.int64(T) + tps[ok].astype(np.int64))
                A = cts[a + key // T].astype(np.int64)
                B = key % T
                present += np.bincount(A * T + B, minlength=T * T).reshape(T, T)

    else:  # radius
        # Every section's pair estimate BEFORE any ball query.
        trees = [cKDTree(coords[rows]) if rows.size else None for rows in groups]
        _radius_guard(trees, sizes, float(radius))
        for rows, tree in zip(groups, trees):
            if tree is None:
                continue
            cs, cts = coords[rows], ct[rows]
            for A in range(n_types):
                sel_rows = np.where(cts == A)[0]
                if sel_rows.size == 0:
                    continue
                # Ball query for just this type's cells
                ball = tree.query_ball_point(cs[sel_rows], float(radius))
                present_AB = np.zeros(n_types, dtype=np.int64)
                for row_local, nbrs in enumerate(ball):
                    me = sel_rows[row_local]
                    # Drop self
                    tps = np.array([cts[j] for j in nbrs if j != me],
                                   dtype=np.int64)
                    if tps.size == 0:
                        continue
                    unique = np.unique(tps)
                    unique = unique[unique >= 0]
                    present_AB[unique] += 1
                present[A, :] += present_AB

    return present, counts


# ---------------------------------------------------------------------------
# Single reference-cell neighborhood query — powers the Stats > Colocalization
# tab's interactive "click a cell to inspect its neighborhood" visualization.
# Deliberately a SEPARATE code path from colocalize()/_compute_present_matrix
# above (which is disk-cached and the source of truth for the A→B matrix) —
# this only ever answers "who are cell i's neighbors", never touches or
# recomputes the matrix.
#
# It reuses the EXACT SAME population rule as colocalize() (cell-type/
# categorical validity + optional section_filter — see _resolve_celltype_field
# and the `keep` mask below, which must stay in sync with colocalize()'s own),
# the same coordinate construction (x,y[,z] from cells.bin, 2D vs 3D decided
# by whether "z" is a field), and the same neighbor-finding semantics (KNN:
# query k+1 and positionally drop the self column, exactly like
# _compute_present_matrix's KNN branch; Radius: query_ball_point, i.e. d <= r,
# self dropped by identity; a cell's neighbours come from its own section's
# tree) — so a single-cell result is never a different distance definition
# than the full matrix it's illustrating. Its cells are the ones the browser
# drew (the request's composition, at its level of detail), because its
# reference and neighbour indices are positions in the browser's cell order.
# ---------------------------------------------------------------------------

_TREE_CACHE_MAX = 8
# In-process cache of (dataset_dir, section_filter, rows key) -> {sections:
# [{rows, tree}], coords, global_idx, sec, keep, dims}: one cKDTree per
# section. colocalize() builds its own trees on every computation (one per
# click of "Compute"), but the neighborhood endpoint is meant to be queried on
# every K/Radius slider tick — rebuilding O(n log n) trees per tick would make
# the slider feel laggy on large datasets, so the trees (not individual query
# results — those are never cached) are kept warm in memory for the life of
# the server process. Simple bounded FIFO eviction (oldest key dropped once
# the cap is exceeded) mirrors the same convention already used by the
# frontend's geneCache/obsmCache (frontend/js/viewer.js) — a dataset's
# cells.bin/meta.json never change while the server is running, so there's no
# invalidation to worry about beyond the size cap.
_tree_cache: "OrderedDict[tuple, dict]" = OrderedDict()


def _composition_key(meta: dict) -> str:
    """Stable identity of the rows an atlas request reads, for cache keys.

    A plain dataset's cells never change while the server runs, so its key is
    empty. An atlas's rows change with the sections selected and, for the
    browser's own cell order, with Detail; where the sections are drawn does
    not matter, because neighbours never cross a section
    (atlas.composition_key leaves the layout offsets out).
    """
    comp = meta.get("_composition")
    if not comp:
        return ""
    from backend.atlas import composition_key
    return composition_key(comp)


def _get_or_build_tree(dataset_dir: str, meta: dict, section_filter: Optional[int]) -> dict:
    key = (dataset_dir, section_filter, _composition_key(meta))
    entry = _tree_cache.get(key)
    if entry is not None:
        return entry

    fields = _load_cells_bin(dataset_dir, meta)
    ct_field_name, levels, missing_idx = _resolve_celltype_field(meta, fields)

    x = fields["x"][:]
    y = fields["y"][:]
    if "z" in fields:
        z = fields["z"][:]
        coords_full = np.stack([x, y, z], axis=1).astype(np.float64)
        dims = 3
    else:
        coords_full = np.stack([x, y], axis=1).astype(np.float64)
        dims = 2

    if levels:
        ct_full = fields[ct_field_name][:].astype(np.int64)
        keep = (ct_full != missing_idx) & (ct_full < len(levels))
    else:
        # No categorical column at all (mirrors colocalize()'s own fallback):
        # nothing to filter on, so every cell with coordinates is "valid".
        keep = np.ones(coords_full.shape[0], dtype=bool)
    # A cell with no position cannot be anybody's spatial neighbour, and
    # cKDTree refuses the whole array over a single one of them
    # ("data must be finite, check for nan or inf values" → HTTP 400). One
    # NaN row would otherwise disable colocalization for a whole dataset.
    keep = keep & np.isfinite(coords_full).all(axis=1)
    if section_filter is not None and "section_idx" in fields:
        keep = keep & (fields["section_idx"][:].astype(np.int64) == int(section_filter))

    coords = coords_full[keep]
    global_idx = np.where(keep)[0]  # ascending by construction — searchsorted-safe
    sec = (fields["section_idx"][:].astype(np.int64)[keep]
           if "section_idx" in fields else None)
    groups = _section_rows(sec, coords.shape[0]) if coords.shape[0] else []
    sections = [{"rows": rows, "tree": cKDTree(coords[rows])} for rows in groups if rows.size]
    # Each kept row's position in `sections`.
    sec_pos = np.zeros(coords.shape[0], dtype=np.int64)
    for p, part in enumerate(sections):
        sec_pos[part["rows"]] = p

    entry = {"sections": sections, "coords": coords, "global_idx": global_idx,
             "sec_pos": sec_pos, "keep": keep, "dims": dims}
    _tree_cache[key] = entry
    if len(_tree_cache) > _TREE_CACHE_MAX:
        _tree_cache.popitem(last=False)
    return entry


def _clean_limit_number(value: float):
    """Return a compact, stable JSON/HTML-range number."""
    value = float(value)
    nearest = round(value)
    if abs(value - nearest) <= max(1e-12, abs(value) * 1e-12):
        return int(nearest)
    return float(f"{value:.10g}")


def _nice_slider_step(target: float) -> float:
    """Choose a 1/2/5 × 10^n step at least as large as *target*."""
    if not np.isfinite(target) or target <= 0:
        return 1.0
    exponent = math.floor(math.log10(target))
    scale = 10.0 ** exponent
    fraction = target / scale
    if fraction <= 1:
        nice = 1.0
    elif fraction <= 2:
        nice = 2.0
    elif fraction <= 5:
        nice = 5.0
    else:
        nice = 10.0
    return nice * scale


def _limit_sections(entry: dict) -> list:
    """The entry's per-section [(coords, tree)], sections of one cell or more."""
    coords = entry["coords"]
    return [(coords[part["rows"]], part["tree"]) for part in entry.get("sections") or []
            if part["rows"].size]


def _derive_colocalization_limits(entry: dict) -> dict:
    """Derive safe UI limits from one already-cached spatial population.

    Radius seeds a bounded search from the sampled 15-neighbor scale, then
    brackets and bisects with scalar cKDTree pair counts, summed over the
    sections' own trees. Scalar counts are substantially cheaper than asking
    count_neighbors for dozens of bins at once on large populations. A radius
    fits when no section holds more than _LIMITS_PAIR_BUDGET pairs and all of
    them together no more than _LIMITS_TOTAL_PAIR_BUDGET. The returned slider
    maximum is rounded down from a counted-safe radius. K is bounded by the
    largest section's size and the total KNN edge budget, never by memory:
    the search runs per section and in chunks.
    """
    coords = entry["coords"]
    parts = _limit_sections(entry)
    n_cells = int(coords.shape[0])
    dims = int(entry["dims"])
    n_max = max((int(c.shape[0]) for c, _t in parts), default=0)

    k_by_population = max(0, n_max - 1)
    k_by_budget = (_LIMITS_KNN_EDGE_BUDGET // n_cells) if n_cells else 0
    k_max = min(_KNN_K_MAX, k_by_population, int(k_by_budget))
    knn_enabled = k_max >= _KNN_K_MIN
    knn = {
        "enabled": knn_enabled,
        "min": _KNN_K_MIN if knn_enabled else None,
        "max": int(k_max) if knn_enabled else None,
        "default": int(min(10, k_max)) if knn_enabled else None,
        "edge_budget": _LIMITS_KNN_EDGE_BUDGET,
    }
    if not knn_enabled:
        knn["reason"] = ("At least two valid cells are required."
                         if n_max < 2 else
                         "The valid population exceeds the KNN edge budget.")

    base = {
        "version": _LIMITS_CACHE_VERSION,
        "n_cells_used": n_cells,
        "n_sections": len(parts),
        "dims": dims,
        "hard_radius_pair_cap": _RADIUS_PAIR_CAP,
        "knn": knn,
    }
    if n_max < 2:
        base["radius"] = {
            "enabled": False, "min": None, "max": None, "step": None,
            "default": None, "pair_budget": _LIMITS_PAIR_BUDGET,
            "target_mean_neighbors": _LIMITS_TARGET_MEAN_NEIGHBORS,
            "probe_count": 0,
            "reason": "At least two valid cells are required.",
        }
        return base

    # The largest section's diagonal bounds every radius worth asking for;
    # where the sections are drawn does not enter.
    diagonal = max(float(np.linalg.norm(np.ptp(c, axis=0))) for c, _t in parts)
    if not np.isfinite(diagonal):
        raise ValueError("Colocalization coordinates have a non-finite extent")

    def counts_at(radius_value: float) -> tuple[int, int]:
        """(all sections' directed pairs, the largest section's). count_neighbors
        includes every self-pair; removing n_s leaves the same directed
        neighbor-pair estimate the matrix guard uses."""
        per = [max(0, int(t.count_neighbors(t, float(radius_value))) - int(c.shape[0]))
               for c, t in parts]
        return int(sum(per)), int(max(per))

    zero_pairs, zero_max = counts_at(0.0)
    if zero_max > _LIMITS_PAIR_BUDGET or zero_pairs > _LIMITS_TOTAL_PAIR_BUDGET:
        base["radius"] = {
            "enabled": False, "min": None, "max": None, "step": None,
            "default": None, "pair_budget": _LIMITS_PAIR_BUDGET,
            "target_mean_neighbors": _LIMITS_TARGET_MEAN_NEIGHBORS,
            "probe_count": 1, "zero_distance_pairs": zero_pairs,
            "reason": "Too many cells share identical coordinates for a safe radius query.",
        }
        return base

    if diagonal == 0:
        base["radius"] = {
            "enabled": True, "min": 0.01, "max": 1, "step": 0.01,
            "default": 1, "pair_budget": _LIMITS_PAIR_BUDGET,
            "target_mean_neighbors": _LIMITS_TARGET_MEAN_NEIGHBORS,
            "probe_count": 1, "safe_pairs": zero_pairs,
        }
        return base

    pair_counts = {0.0: (zero_pairs, zero_max)}

    def count_pairs(radius_value: float) -> tuple[int, int]:
        radius_value = float(radius_value)
        cached = pair_counts.get(radius_value)
        if cached is not None:
            return cached
        value = counts_at(radius_value)
        pair_counts[radius_value] = value
        return value

    def fits(radius_value: float) -> bool:
        total, largest = count_pairs(radius_value)
        return largest <= _LIMITS_PAIR_BUDGET and total <= _LIMITS_TOTAL_PAIR_BUDGET

    # Deterministically spread a small sample over the canonical valid row
    # order and use its 15th-neighbor scale (within each sampled cell's own
    # section) as the first bracket guess. This never changes the population
    # or the final metric; it only avoids starting a pair-count search at the
    # full bounding-box diagonal.
    sample_count = min(_LIMITS_RADIUS_SAMPLE_CELLS, n_cells)
    sample_idx = np.linspace(0, n_cells - 1, sample_count, dtype=np.int64)
    seeds = []
    sec_pos = entry.get("sec_pos")
    for p, part in enumerate(entry.get("sections") or []):
        n_s = int(part["rows"].size)
        if n_s < 2:
            continue
        mine = (sample_idx if len(entry["sections"]) == 1
                else sample_idx[sec_pos[sample_idx] == p])
        if not mine.size:
            continue
        sample_k = min(_LIMITS_TARGET_MEAN_NEIGHBORS, n_s - 1)
        sample_distances, _ = part["tree"].query(coords[mine], k=sample_k + 1)
        sample_distances = np.asarray(sample_distances)
        seeds.append(sample_distances[:, -1] if sample_distances.ndim > 1
                     else sample_distances)
    seed_values = np.concatenate(seeds) if seeds else np.zeros(0)
    seed_values = seed_values[np.isfinite(seed_values) & (seed_values > 0)]
    seed = (float(np.median(seed_values)) if seed_values.size
            else diagonal * 1e-6)
    seed = min(diagonal, max(seed, np.finfo(np.float64).eps * max(1.0, diagonal)))

    low = 0.0
    high = seed
    high_fits = fits(high)
    if high_fits:
        low = high
        for _ in range(_LIMITS_RADIUS_EXPANSIONS):
            if low >= diagonal:
                break
            high = min(diagonal, low * 2.0)
            high_fits = fits(high)
            if not high_fits:
                break
            low = high
        if low >= diagonal:
            high = low

    if not high_fits:
        for _ in range(_LIMITS_RADIUS_BINARY_STEPS):
            mid = (low + high) / 2.0
            if fits(mid):
                low = mid
            else:
                high = mid

    safe_raw = low
    if safe_raw <= 0:
        base["radius"] = {
            "enabled": False, "min": None, "max": None, "step": None,
            "default": None, "pair_budget": _LIMITS_PAIR_BUDGET,
            "target_mean_neighbors": _LIMITS_TARGET_MEAN_NEIGHBORS,
            "probe_count": len(pair_counts), "zero_distance_pairs": zero_pairs,
            "reason": "No stable positive radius fits the Colocalization pair budget.",
        }
        return base

    step = _nice_slider_step(safe_raw / 100.0)
    safe_max = math.floor((safe_raw / step) + 1e-12) * step
    if safe_max <= 0:
        safe_max = safe_raw
        step = safe_raw

    target_pairs = min(_LIMITS_TOTAL_PAIR_BUDGET,
                       n_cells * _LIMITS_TARGET_MEAN_NEIGHBORS)
    default_raw = safe_max
    if target_pairs < count_pairs(safe_max)[0]:
        default_low = 0.0
        default_high = safe_max
        for _ in range(_LIMITS_RADIUS_DEFAULT_STEPS):
            mid = (default_low + default_high) / 2.0
            if count_pairs(mid)[0] <= target_pairs:
                default_low = mid
            else:
                default_high = mid
        default_raw = default_low if default_low > 0 else step
    default_radius = round(default_raw / step) * step
    default_radius = min(safe_max, max(step, default_radius))

    base["radius"] = {
        "enabled": True,
        "min": _clean_limit_number(step),
        "max": _clean_limit_number(safe_max),
        "step": _clean_limit_number(step),
        "default": _clean_limit_number(default_radius),
        "pair_budget": _LIMITS_PAIR_BUDGET,
        "total_pair_budget": _LIMITS_TOTAL_PAIR_BUDGET,
        "target_mean_neighbors": _LIMITS_TARGET_MEAN_NEIGHBORS,
        "probe_count": len(pair_counts),
        "sample_cells": sample_count,
        "safe_pairs": count_pairs(safe_max)[0],
    }
    return base


def _limits_source_fingerprint(dataset_dir: str, meta: dict) -> list[dict]:
    """Small file fingerprint that invalidates persistent limits on change."""
    paths = [os.path.join(dataset_dir, "meta.json")]
    comp = meta.get("_composition") or []
    if comp:
        from backend.atlas import _safe_name
        paths.extend(os.path.join(dataset_dir, "sections", _safe_name(c["section_id"]),
                                  "cells.bin") for c in comp)
    else:
        paths.append(os.path.join(dataset_dir, "cells.bin"))
    out = []
    for path in paths:
        try:
            stat = os.stat(path)
            out.append({"path": os.path.relpath(path, dataset_dir),
                        "size": int(stat.st_size),
                        "mtime_ns": int(stat.st_mtime_ns)})
        except OSError:
            out.append({"path": os.path.relpath(path, dataset_dir),
                        "missing": True})
    return out


def _limits_cache_path(dataset_dir: str, meta: dict,
                       section_filter: Optional[int], entry: dict) -> tuple[str, str]:
    identity = {
        "version": _LIMITS_CACHE_VERSION,
        "section_filter": section_filter,
        "composition": _composition_key(meta),
        "n_cells_used": int(entry["coords"].shape[0]),
        "dims": int(entry["dims"]),
        "pair_budget": _LIMITS_PAIR_BUDGET,
        "total_pair_budget": _LIMITS_TOTAL_PAIR_BUDGET,
        "knn_edge_budget": _LIMITS_KNN_EDGE_BUDGET,
        "target_mean_neighbors": _LIMITS_TARGET_MEAN_NEIGHBORS,
        "radius_probes": _LIMITS_RADIUS_PROBES,
        "neighbours": _NEIGHBOURS,
        "sources": _limits_source_fingerprint(dataset_dir, meta),
    }
    blob = json.dumps(identity, sort_keys=True, separators=(",", ":")).encode()
    key = hashlib.sha1(blob).hexdigest()
    return (os.path.join(dataset_dir, "coloc_cache",
                         f"limits-v{_LIMITS_CACHE_VERSION}-{key}.json"), key)


def colocalization_limits(dataset_dir: str, body: dict) -> dict:
    """Return persistent dataset/population-specific K and Radius UI limits:
    for the population colocalize() and colocalize_ladder() compute over (on
    an atlas, the shown sections at full detail)."""
    if cKDTree is None:  # pragma: no cover
        return {"status": "error",
                "error": f"scipy.spatial.cKDTree unavailable: {_SCIPY_IMPORT_ERROR}"}
    dataset = body.get("dataset")
    if not isinstance(dataset, str) or not dataset:
        raise ValueError("Missing 'dataset' parameter")
    section_filter = body.get("section_filter")
    if section_filter is not None and not isinstance(section_filter, int):
        raise ValueError("'section_filter' must be an integer section_idx or null")

    meta_path = os.path.join(dataset_dir, "meta.json")
    if not os.path.isfile(meta_path):
        return {"status": "error", "error": f"dataset not found: {dataset_dir}"}
    meta = _stats_meta(json.load(open(meta_path)), body)
    entry = _get_or_build_tree(dataset_dir, meta, section_filter)
    cache_path, population_key = _limits_cache_path(
        dataset_dir, meta, section_filter, entry)
    if os.path.isfile(cache_path):
        try:
            cached = json.load(open(cache_path))
            if cached.get("version") == _LIMITS_CACHE_VERSION:
                cached.update({"status": "ok", "cached": True,
                               "population_key": population_key})
                return cached
        except Exception:
            pass

    result = _derive_colocalization_limits(entry)
    result.update({"status": "ok", "cached": False,
                   "population_key": population_key})
    _write_cache(cache_path, result)
    return result


def neighborhood_query(dataset_dir: str, body: dict) -> dict:
    """Return the KNN or Radius neighbors of ONE reference cell.

    Parameters
    ----------
    dataset_dir : str
        Absolute path to the dataset folder.
    body : dict
        {dataset, reference_index, mode: 'knn'|'radius', k?, max_distance?,
         radius?, section_filter?} — same field names/semantics as
         colocalize()'s body, plus `reference_index` (the canonical cells.bin
         / AnnData observation row to query neighbors for).

    Returns
    -------
    dict
        {status, reference_index, neighbor_indices, distances, mode, k,
         max_distance, radius, dims, n_cells_used, elapsed_sec}. All indices
         are CANONICAL (same row order as cells.bin / the frontend's
         VIEWER.fields arrays) — never a local/filtered-array index.
    """
    if cKDTree is None:  # pragma: no cover
        return {"status": "error",
                "error": f"scipy.spatial.cKDTree unavailable: {_SCIPY_IMPORT_ERROR}"}

    t0 = time.time()

    dataset = body.get("dataset")
    if not isinstance(dataset, str) or not dataset:
        raise ValueError("Missing 'dataset' parameter")
    mode = body.get("mode") or "knn"
    if mode not in ("knn", "radius"):
        raise ValueError(f"Unknown mode {mode!r}; expected 'knn' or 'radius'")
    try:
        reference_index = int(body.get("reference_index"))
    except (TypeError, ValueError):
        raise ValueError("'reference_index' must be an integer")
    section_filter = body.get("section_filter")
    if section_filter is not None and not isinstance(section_filter, int):
        raise ValueError("'section_filter' must be an integer section_idx or null")

    meta_path = os.path.join(dataset_dir, "meta.json")
    if not os.path.isfile(meta_path):
        return {"status": "error", "error": f"dataset not found: {dataset_dir}"}
    meta = _bind_atlas(json.load(open(meta_path)), body)
    n_total = int(meta["n_cells"])
    if reference_index < 0 or reference_index >= n_total:
        raise ValueError(f"reference_index {reference_index} out of range [0, {n_total})")

    entry = _get_or_build_tree(dataset_dir, meta, section_filter)
    coords, global_idx, keep = entry["coords"], entry["global_idx"], entry["keep"]
    dims = entry["dims"]

    if not entry["sections"] or not keep[reference_index]:
        return {"status": "error",
                "error": "reference_index is not part of the valid Colocalization population"}

    # Canonical global index -> local row in the filtered coords array
    # (colocalize() never needs this mapping since it only ever aggregates
    # into the matrix; this endpoint returns per-cell indices, so it is the
    # one place this mapping must be correct).
    local_ref = int(np.searchsorted(global_idx, reference_index))
    if local_ref >= global_idx.shape[0] or global_idx[local_ref] != reference_index:
        return {"status": "error",
                "error": "reference_index is not part of the valid Colocalization population"}

    # The reference cell's own section: its tree, and its rows (positions in
    # `coords`) that the tree's local indices stand for.
    part = entry["sections"][int(entry["sec_pos"][local_ref])]
    tree, sec_rows = part["tree"], part["rows"]
    ref_in_sec = int(np.searchsorted(sec_rows, local_ref))
    ref_point = coords[local_ref]
    n_local = int(sec_rows.size)

    k_out = None
    max_distance_out = None
    radius_out = None

    if mode == "knn":
        try:
            k = int(body.get("k", 10))
        except (TypeError, ValueError):
            raise ValueError(f"k must be an integer, got {body.get('k')!r}")
        if k < _KNN_K_MIN or k > _KNN_K_MAX:
            raise ValueError(f"k must be between {_KNN_K_MIN} and {_KNN_K_MAX} (got {k})")
        md = body.get("max_distance")
        if md is not None:
            try:
                md = float(md)
            except (TypeError, ValueError):
                raise ValueError(f"max_distance must be numeric, got {body.get('max_distance')!r}")
            if md <= 0:
                raise ValueError(f"max_distance must be > 0 (got {md})")

        kq = min(k, max(1, n_local - 1))
        dists, idxs = tree.query(ref_point, k=kq + 1)
        dists = np.atleast_1d(dists)
        idxs = np.atleast_1d(idxs)
        # Same positional self-drop convention as _compute_present_matrix's
        # KNN branch (element 0 is always the query point itself, distance 0
        # — the query point IS one of the tree's own points here).
        nbr_local = idxs[1:]
        nbr_d = dists[1:]
        valid = nbr_local < n_local
        if md is not None:
            valid = valid & (nbr_d <= md)
        nbr_local = nbr_local[valid]
        nbr_d = nbr_d[valid]
        k_out, max_distance_out = k, md
    else:  # radius
        r = body.get("radius")
        if r is None:
            raise ValueError("'radius' is required for mode='radius'")
        try:
            r = float(r)
        except (TypeError, ValueError):
            raise ValueError(f"radius must be numeric, got {body.get('radius')!r}")
        if r <= 0:
            raise ValueError(f"radius must be > 0 (got {r})")
        nbrs = tree.query_ball_point(ref_point, r)
        nbr_local = np.array([j for j in nbrs if j != ref_in_sec], dtype=np.int64)
        nbr_d = (np.linalg.norm(coords[sec_rows[nbr_local]] - ref_point, axis=1)
                 if nbr_local.size else np.array([], dtype=np.float64))
        radius_out = r

    neighbor_global = global_idx[sec_rows[nbr_local]].tolist() if nbr_local.size else []
    distances = nbr_d.tolist() if nbr_local.size else []

    return {
        "status": "ok",
        "reference_index": reference_index,
        "neighbor_indices": neighbor_global,
        "distances": distances,
        "mode": mode,
        "k": k_out,
        "max_distance": max_distance_out,
        "radius": radius_out,
        "dims": dims,
        "n_cells_used": int(coords.shape[0]),
        "elapsed_sec": round(time.time() - t0, 4),
    }


def _population(dataset_dir: str, meta: dict, section_filter: Optional[int]) -> dict:
    """The cells a colocalization matrix is computed over — ONE definition.

    colocalize() and colocalize_ladder() both call this, so a ladder rung and
    the single-parameter matrix can never be computed over different cells:
    a cell counts when its category is a real level (not the missing
    sentinel), it sits in the requested section, and it has finite
    coordinates (x, y, and z whenever the field exists). `n_nonfinite` counts
    the otherwise-valid cells dropped for having no position, so the result
    can say why n_cells_used differs from the dataset's count. `sec` is each
    kept cell's section code (None without a section_idx column): neighbours
    are searched within a section only.
    """
    fields = _load_cells_bin(dataset_dir, meta)
    ct_field_name, levels, missing_idx = _resolve_celltype_field(meta, fields)
    if not levels:
        return {"levels": [], "coords": np.empty((0, 2)), "ct": np.empty(0, np.int64),
                "sec": None, "n_nonfinite": 0}
    x = fields["x"][:]
    y = fields["y"][:]
    if "z" in fields:
        z = fields["z"][:]
        coords_full = np.stack([x, y, z], axis=1).astype(np.float64)
    else:
        coords_full = np.stack([x, y], axis=1).astype(np.float64)
    ct_full = fields[ct_field_name][:].astype(np.int64)

    keep = (ct_full != missing_idx) & (ct_full < len(levels))
    if section_filter is not None and "section_idx" in fields:
        keep = keep & (fields["section_idx"][:].astype(np.int64) ==
                       int(section_filter))
    # Same non-finite coordinate guard as _tree_entry(): drop positionless
    # cells rather than letting cKDTree reject the entire dataset.
    n_nonfinite = int((~np.isfinite(coords_full).all(axis=1) & keep).sum())
    keep = keep & np.isfinite(coords_full).all(axis=1)
    sec = (fields["section_idx"][:].astype(np.int64)[keep]
           if "section_idx" in fields else None)
    return {"levels": levels, "coords": coords_full[keep], "ct": ct_full[keep],
            "sec": sec, "n_nonfinite": n_nonfinite}


def _scope_fields(meta: dict, pop: dict) -> dict:
    """What a result says about the cells it read: how many sections, and on
    an atlas which ones (in the request's order)."""
    sec = pop.get("sec")
    out = {"n_sections": int(np.unique(sec).size) if sec is not None and sec.size else
           (1 if pop["coords"].shape[0] else 0)}
    if meta.get("atlas"):
        out["section_ids"] = list(meta.get("section_levels") or [])
    return out


def colocalize(dataset_dir: str, body: dict) -> dict:
    """Compute (or load-from-cache) the colocalization matrix.

    Parameters
    ----------
    dataset_dir : str
        Absolute path to the dataset folder (must contain `meta.json` and
        `cells.bin`).
    body : dict
        Request body (already JSON-parsed). See the module docstring for the
        supported fields.

    Returns
    -------
    dict
        JSON-serializable response with status, matrix, counts_per_type,
        cell_types, elapsed_sec, and cached.
    """
    if cKDTree is None:  # pragma: no cover
        return {"status": "error",
                "error": f"scipy.spatial.cKDTree unavailable: {_SCIPY_IMPORT_ERROR}"}

    t0 = time.time()

    # Validate the parameters (raises ValueError → 400 in the handler)
    params = _normalize_params(body)

    meta_path = os.path.join(dataset_dir, "meta.json")
    if not os.path.isfile(meta_path):
        return {"status": "error", "error": f"dataset not found: {dataset_dir}"}
    meta = _stats_meta(json.load(open(meta_path)), body)

    # --- cache check ----------------------------------------------------------
    cache_dir = os.path.join(dataset_dir, "coloc_cache")
    # The sections read are part of the question for an atlas: the same k
    # over a different set of sections is a different result.
    cache_key = _param_hash(params) + _composition_key(meta)
    cache_path = os.path.join(cache_dir, f"{cache_key}.json")
    if os.path.isfile(cache_path):
        try:
            cached = json.load(open(cache_path))
            cached["cached"] = True
            cached["elapsed_sec"] = round(time.time() - t0, 4)
            return cached
        except Exception:
            # Corrupted cache — fall through and recompute.
            try:
                os.remove(cache_path)
            except OSError:
                pass

    # --- load cells -----------------------------------------------------------
    pop = _population(dataset_dir, meta, params["section_filter"])
    levels = pop["levels"]
    if not levels:
        # No categorical column to colocalize on — return an empty,
        # well-formed result rather than a 500.
        result = {
            "status": "ok",
            "mode": params["mode"],
            "k": params.get("k"),
            "max_distance": params.get("max_distance"),
            "radius": params.get("radius"),
            "section_filter": params.get("section_filter"),
            "n_types": 0,
            "cell_types": [],
            "matrix": [],
            "counts_per_type": [],
            "n_cells_used": 0,
            "elapsed_sec": round(time.time() - t0, 4),
            "cached": False,
            "warning": "No cell-type or categorical column available for this dataset",
        }
        _write_cache(cache_path, result)
        return result

    # --- build coords + filter rows ------------------------------------------
    coords, ct, n_nonfinite = pop["coords"], pop["ct"], pop["n_nonfinite"]
    n_used = int(coords.shape[0])

    if n_used == 0:
        result = {
            "status": "ok",
            "mode": params["mode"],
            "k": params.get("k"),
            "max_distance": params.get("max_distance"),
            "radius": params.get("radius"),
            "section_filter": params.get("section_filter"),
            "n_types": len(levels),
            "cell_types": levels,
            "matrix": [[0.0] * len(levels) for _ in range(len(levels))],
            "counts_per_type": [0] * len(levels),
            "n_cells_used": 0,
            "elapsed_sec": round(time.time() - t0, 4),
            "cached": False,
            "warning": "No cells matched the filter",
        }
        _write_cache(cache_path, result)
        return result

    # --- compute -------------------------------------------------------------
    try:
        present, counts = _compute_present_matrix(
            coords, ct, n_types=len(levels),
            mode=params["mode"], k=params.get("k"),
            max_distance=params.get("max_distance"),
            radius=params.get("radius"), sec=pop["sec"],
        )
    except _ColocalizationBudgetError as exc:
        return exc.result()
    except ValueError as exc:
        # Performance guard fired or similar -> return a structured error
        return {"status": "error", "error": str(exc)}

    n_types = len(levels)
    matrix = np.zeros((n_types, n_types), dtype=np.float64)
    denom = counts.astype(np.float64)
    nonzero = denom > 0
    matrix[nonzero] = present[nonzero] / denom[nonzero, None]
    # Force diagonal to 1.0 for any type with cells (a cell's own neighborhood
    # is, by definition, dominated by its own type).
    diag_idx = np.where(counts > 0)[0]
    matrix[diag_idx, diag_idx] = 1.0
    # Clip rows for types with zero cells to all-zeros (already zero).
    matrix = np.clip(matrix, 0.0, 1.0)

    result = {
        "status": "ok",
        "mode": params["mode"],
        "k": params.get("k"),
        "max_distance": params.get("max_distance"),
        "radius": params.get("radius"),
        "section_filter": params.get("section_filter"),
        "n_types": n_types,
        "cell_types": levels,
        "matrix": matrix.tolist(),
        "counts_per_type": counts.tolist(),
        "n_cells_used": n_used,
        **_scope_fields(meta, pop),
        "elapsed_sec": round(time.time() - t0, 4),
        "cached": False,
    }
    # Never drop rows silently — a reader comparing n_cells_used against the
    # dataset's cell count deserves to know why they differ.
    if n_nonfinite:
        result["warning"] = (f"{n_nonfinite} cell{'' if n_nonfinite == 1 else 's'} "
                             "excluded: no finite spatial coordinates")
    _write_cache(cache_path, result)
    return result


# ---------------------------------------------------------------------------
# The ladder — colocalize() at every rung of the slider, from one search
# ---------------------------------------------------------------------------
def _ladder_rungs(values: np.ndarray, integral: bool) -> list:
    return [int(v) if integral else _clean_limit_number(v) for v in values]


def _normalize_ladder_params(body: dict) -> dict:
    """Validate a ladder request. Raises ValueError (-> HTTP 400).

    KNN:    k_max (1.._KNN_K_MAX), optional k_step (default 1), optional
            max_distance (> 0) — the same max_distance colocalize() applies,
            held fixed across the rungs.
    Radius: radius_max (> 0) and radius_step (> 0, default radius_max / 32);
            the rungs are radius_step, 2 radius_step, ... <= radius_max — the
            positions of a slider laid out with that step.
    """
    dataset = body.get("dataset")
    if not isinstance(dataset, str) or not dataset:
        raise ValueError("Missing 'dataset' parameter")
    mode = body.get("mode") or "knn"
    if mode not in ("knn", "radius"):
        raise ValueError(f"Unknown mode {mode!r}; expected 'knn' or 'radius'")
    section_filter = body.get("section_filter")
    if section_filter is not None and not isinstance(section_filter, int):
        raise ValueError("'section_filter' must be an integer section_idx or null")
    out: dict = {"dataset": dataset, "mode": mode, "section_filter": section_filter}

    def _num(key, cast, default=None):
        raw = body.get(key, default)
        if raw is None:
            return None
        try:
            val = cast(raw)
        except (TypeError, ValueError):
            raise ValueError(f"{key} must be numeric, got {raw!r}")
        if not math.isfinite(val) or val <= 0:
            raise ValueError(f"{key} must be > 0 (got {raw!r})")
        return val

    if mode == "knn":
        k_max = _num("k_max", int, 10)
        if k_max < _KNN_K_MIN or k_max > _KNN_K_MAX:
            raise ValueError(f"k_max must be between {_KNN_K_MIN} and {_KNN_K_MAX} (got {k_max})")
        out["k_max"] = k_max
        out["k_step"] = _num("k_step", int, 1)
        out["max_distance"] = _num("max_distance", float)
    else:
        r_max = _num("radius_max", float)
        if r_max is None:
            raise ValueError("'radius_max' is required for mode='radius'")
        out["radius_max"] = r_max
        out["radius_step"] = _num("radius_step", float) or r_max / 32.0
        if out["radius_step"] > r_max:
            raise ValueError("radius_step must not exceed radius_max")
    return out


def _ladder_grid(params: dict, n_types: int) -> tuple[list, int]:
    """(rungs, thinning factor). The slider's own positions, thinned by an
    integer factor only when T x T x R would pass _LADDER_MAX_ENTRIES."""
    per_rung = max(1, n_types * n_types)
    if params["mode"] == "knn":
        step, top = int(params["k_step"]), int(params["k_max"])
        count = top // step
        thin = max(1, math.ceil(count * per_rung / _LADDER_MAX_ENTRIES))
        vals = np.arange(1, count // thin + 1, dtype=np.int64) * (step * thin)
        return _ladder_rungs(vals, True), thin
    step, top = float(params["radius_step"]), float(params["radius_max"])
    count = int(math.floor(top / step + 1e-9))
    thin = max(1, math.ceil(count * per_rung / _LADDER_MAX_ENTRIES))
    # i * (step * thin), cleaned to the short decimal a slider would show, so
    # a rung and the slider value that selects it are the same double.
    vals = np.arange(1, count // thin + 1, dtype=np.float64) * (step * thin)
    return _ladder_rungs(vals, False), thin


def _first_rung_histogram(first: np.ndarray, ct: np.ndarray, n_types: int,
                          n_rungs: int) -> np.ndarray:
    """present[r][A][B] from first[i, B], the smallest rung (0-based) at which
    cell i has a B neighbour (n_rungs = never).

    One bincount over (A, B, first) of the (cell, type) entries that are ever
    present — A the cell's own type — then a cumulative sum over the rungs: a
    cell present at rung r stays present at every larger one. Only the hits
    are coded: they are far fewer than the full n x T grid, and coding the
    grid would be most of this step's cost (same bits)."""
    T, R = n_types, n_rungs
    flat = first.reshape(-1)
    hit = np.flatnonzero(flat < R)
    code = ((ct[hit // T] * T + hit % T) * R + flat[hit]).astype(np.int64)
    hist = np.bincount(code, minlength=T * T * R).reshape(T, T, R)
    return np.ascontiguousarray(np.cumsum(hist, axis=2).transpose(2, 0, 1))


def _ladder_present_knn(coords: np.ndarray, ct: np.ndarray, n_types: int,
                        rungs: list, max_distance: Optional[float],
                        sec: Optional[np.ndarray] = None) -> tuple[np.ndarray, dict]:
    """present[r][A][B] at every k rung, from one k_max search per section.

    Each section is searched in chunks of rows (_CHUNK_ENTRIES of rows x
    columns at a time), so memory is bounded per chunk whatever the number of
    cells; the counts are summed over the sections and the chunks."""
    n = coords.shape[0]
    T, R = n_types, len(rungs)
    present = np.zeros((R, T, T), dtype=np.int64)
    work = {"edges": 0, "ties_requeried": 0, "sections": 0, "chunks": 0}
    if n == 0 or T == 0 or R == 0:
        return present, work
    k_top = int(rungs[-1])
    groups = _section_rows(sec, n)
    # colocalize()'s own guard, at the largest rung.
    _knn_guard([int(g.size) for g in groups], k_top)
    clock = time.perf_counter
    t_search = t_bin = t_ties = 0.0

    def valid_of(cols_d, cols_i, n_s):
        ok = (cols_i < n_s) & np.isfinite(cols_d)
        if max_distance is not None:
            ok &= cols_d <= float(max_distance)
        return ok

    for rows in groups:
        n_s = int(rows.size)
        if n_s == 0:
            continue
        work["sections"] += 1
        cs, cts = coords[rows], ct[rows]
        # colocalize() queries kq + 1 with kq = min(k, max(1, n_s - 1)).
        kq_of = [min(int(k), max(1, n_s - 1)) for k in rungs]
        kq_top = max(kq_of)
        # The rung at which a neighbour of 0-based rank r first counts: the
        # first rung whose kq exceeds r (kq_of never decreases).
        rung_of_rank = np.searchsorted(np.asarray(kq_of), np.arange(kq_top), side="right")
        t0 = clock()
        tree = cKDTree(cs)
        t_search += clock() - t0
        # One extra column beyond the largest rung, so a tie at its boundary
        # is visible too; never more than there are points.
        q = min(kq_top + 2, n_s)
        ncol = min(kq_top, q - 1)
        rank_dtype = np.int16 if kq_top < 32767 else np.int32
        step = max(1, _CHUNK_ENTRIES // max(q, T))
        for a in range(0, n_s, step):
            b = min(n_s, a + step)
            m = b - a
            work["chunks"] += 1
            t0 = clock()
            dists, idxs = tree.query(cs[a:b], k=q, workers=-1)
            t1 = clock()
            if idxs.ndim == 1:
                idxs, dists = idxs[:, None], dists[:, None]
            work["edges"] += int(m * ncol)
            # first[i, B]: the smallest neighbour rank at which a B cell
            # appears, 0-based (column c of the query is rank c - 1; column 0
            # is the cell itself), kq_top = never. Columns are written from
            # the deepest rank up, so the shallowest wins; each row appears
            # once per column, so every write within one pass targets a
            # distinct element.
            first = np.full(m * T, kq_top, dtype=rank_dtype)
            row_base = np.arange(m, dtype=np.int64) * T
            for c in range(ncol, 0, -1):
                ok = valid_of(dists[:, c], idxs[:, c], n_s)
                first[row_base[ok] + cts[idxs[ok, c]]] = c - 1
            # As rungs: present at rung r from the first rung its rank counts at.
            hit = np.flatnonzero(first < kq_top)
            rung = np.full(m * T, R, dtype=np.int64)
            rung[hit] = rung_of_rank[first[hit]]
            present += _first_rung_histogram(rung, cts[a:b], T, R)
            first = first.reshape(m, T)
            t2 = clock()

            # Exactness at ties: see the module docstring. A row is
            # re-queried at a rung when the order cKDTree would give a query
            # of kq + 1 is not pinned down by distances alone.
            dup = dists[:, 0] == dists[:, 1] if q > 1 else np.zeros(m, dtype=bool)
            for ri, kq in enumerate(kq_of):
                amb = dup.copy()
                if kq + 1 < q:
                    amb |= dists[:, kq] == dists[:, kq + 1]
                rr = np.flatnonzero(amb)
                if rr.size == 0:
                    continue
                work["ties_requeried"] += int(rr.size)
                d2, i2 = tree.query(cs[a + rr], k=kq + 1)
                if i2.ndim == 1:
                    i2, d2 = i2[:, None], d2[:, None]
                nb_i, nb_d = i2[:, 1:], d2[:, 1:]
                ok = valid_of(nb_d, nb_i, n_s)
                truth = np.zeros((rr.size, T), dtype=bool)
                r_, c_ = np.nonzero(ok)
                truth[r_, cts[nb_i[r_, c_]]] = True
                ladder = first[rr] < kq                      # 0-based rank < kq
                delta = truth.astype(np.int64) - ladder.astype(np.int64)
                np.add.at(present[ri], cts[a + rr], delta)
            t_search += t1 - t0
            t_bin += t2 - t1
            t_ties += clock() - t2
    work["seconds"] = {"search": round(t_search, 3), "bin": round(t_bin, 3),
                       "ties": round(t_ties, 3)}
    return present, work


def _ladder_present_radius(coords: np.ndarray, ct: np.ndarray, n_types: int,
                           rungs: list, sec: Optional[np.ndarray] = None) -> tuple[np.ndarray, dict]:
    """present[r][A][B] at every radius rung, from one r_max pair search per
    section, summed over the sections."""
    n, dims = coords.shape[0], coords.shape[1] if coords.ndim == 2 else 2
    T, R = n_types, len(rungs)
    work = {"pairs": 0, "sections": 0}
    if n == 0 or T == 0 or R == 0:
        return np.zeros((R, T, T), dtype=np.int64), work
    r_top = float(rungs[-1])
    clock = time.perf_counter
    t0 = clock()
    groups = [g for g in _section_rows(sec, n) if g.size]
    trees = [cKDTree(coords[rows]) for rows in groups]
    # colocalize()'s own guards, at the largest rung.
    _radius_guard(trees, [int(g.size) for g in groups], r_top)
    t_search = clock() - t0
    t_bin = t_hist = 0.0
    present = np.zeros((R, T, T), dtype=np.int64)
    # r^2 formed as cKDTree forms its bound (`upper_bound * upper_bound`).
    r2 = np.array([float(r) * float(r) for r in rungs], dtype=np.float64)
    rung_dtype = np.int16 if R < 32767 else np.int32
    for rows, tree in zip(groups, trees):
        n_s = int(rows.size)
        work["sections"] += 1
        cs, cts = coords[rows], ct[rows]
        t0 = clock()
        pairs = tree.query_pairs(r_top, output_type="ndarray")
        work["pairs"] += int(2 * len(pairs))                   # directed
        t1 = clock()
        t_search += t1 - t0
        cols = [np.ascontiguousarray(cs[:, dim]) for dim in range(dims)]
        # The section's first-rung table, a block of its cells at a time when
        # cells x types would not fit _FIRST_MAX_ENTRIES.
        block = max(1, _FIRST_MAX_ENTRIES // max(1, T))
        for lo in range(0, n_s, block):
            hi = min(n_s, lo + block)
            t1 = clock()
            first = np.full((hi - lo) * T, R, dtype=rung_dtype)
            for s0 in range(0, len(pairs), _LADDER_PAIR_CHUNK):
                chunk = pairs[s0:s0 + _LADDER_PAIR_CHUNK]
                i = np.ascontiguousarray(chunk[:, 0])
                j = np.ascontiguousarray(chunk[:, 1])
                # d^2 summed dimension by dimension in index order — the order
                # of cKDTree's sqeuclidean leaf test — so `d2 <= r2` falls on
                # the same side of every rung as query_ball_point's `d <= r`.
                d2 = np.zeros(len(chunk), dtype=np.float64)
                for col in cols:
                    diff = col[j] - col[i]
                    d2 += diff * diff
                rung = np.searchsorted(r2, d2, side="left").astype(first.dtype)
                ok = rung < R
                i, j, rung = i[ok], j[ok], rung[ok]
                mine = (i >= lo) & (i < hi)
                np.minimum.at(first, (i[mine] - lo) * T + cts[j[mine]], rung[mine])
                mine = (j >= lo) & (j < hi)
                np.minimum.at(first, (j[mine] - lo) * T + cts[i[mine]], rung[mine])
            t2 = clock()
            present += _first_rung_histogram(first, cts[lo:hi], T, R)
            t_bin += t2 - t1
            t_hist += clock() - t2
    work["seconds"] = {"search": round(t_search, 3), "bin": round(t_bin, 3),
                       "histogram": round(t_hist, 3)}
    return present, work


def _ladder_hash(params: dict, rungs: list) -> str:
    keys = ("mode", "section_filter", "k_max", "k_step", "max_distance",
            "radius_max", "radius_step")
    blob = json.dumps({**{k: params.get(k) for k in keys}, "rungs": rungs,
                       "version": _LADDER_CACHE_VERSION, "neighbours": _NEIGHBOURS},
                      sort_keys=True, default=str).encode("utf-8")
    return hashlib.sha1(blob).hexdigest()


def colocalize_ladder(dataset_dir: str, body: dict) -> dict:
    """The colocalization matrix at every rung of a K or radius slider.

    Same population, same neighbourhood definition and the same budgets as
    colocalize(); see the module docstring for why every rung is exact.
    Returns counts rung-major (present[r][a][b] at (r * T + a) * T + b) as
    little-endian base64, plus counts_per_type — the denominator — so the
    client derives each rung's matrix exactly as colocalize() does.
    """
    if cKDTree is None:  # pragma: no cover
        return {"status": "error",
                "error": f"scipy.spatial.cKDTree unavailable: {_SCIPY_IMPORT_ERROR}"}
    import base64
    t0 = time.time()
    params = _normalize_ladder_params(body)
    meta_path = os.path.join(dataset_dir, "meta.json")
    if not os.path.isfile(meta_path):
        return {"status": "error", "error": f"dataset not found: {dataset_dir}"}
    meta = _stats_meta(json.load(open(meta_path)), body)

    pop = _population(dataset_dir, meta, params["section_filter"])
    levels = pop["levels"]
    T = len(levels)
    rungs, thin = _ladder_grid(params, T)
    if not rungs:
        raise ValueError("The requested range holds no rung (step larger than the maximum).")
    head = {
        "status": "ok",
        "kind": "colocalization_ladder",
        "mode": params["mode"],
        "section_filter": params["section_filter"],
        "rung_param": "k" if params["mode"] == "knn" else "radius",
        "rungs": rungs,
        "thinned_by": thin,
        "max_distance": params.get("max_distance"),
        "requested": {k: params.get(k) for k in
                      (("k_max", "k_step") if params["mode"] == "knn"
                       else ("radius_max", "radius_step"))},
    }
    cache_path = os.path.join(
        dataset_dir, "coloc_cache",
        f"ladder-v{_LADDER_CACHE_VERSION}-{_ladder_hash(params, rungs)}{_composition_key(meta)}.json")
    if os.path.isfile(cache_path):
        try:
            cached = json.load(open(cache_path))
            cached["cached"] = True
            cached["elapsed_sec"] = round(time.time() - t0, 4)
            return cached
        except Exception:
            try:
                os.remove(cache_path)
            except OSError:
                pass

    coords, ct = pop["coords"], pop["ct"]
    n_used = int(coords.shape[0])
    try:
        if params["mode"] == "knn":
            present, work = _ladder_present_knn(coords, ct, T, rungs, params["max_distance"],
                                                pop["sec"])
        else:
            present, work = _ladder_present_radius(coords, ct, T, rungs, pop["sec"])
    except _ColocalizationBudgetError as exc:
        return exc.result()
    counts = (np.bincount(ct, minlength=T)[:T].astype(np.int64)
              if T else np.zeros(0, dtype=np.int64))
    wide = bool(counts.size and counts.max() >= 65536)
    dtype = "<u4" if wide else "<u2"
    result = {
        **head,
        "n_types": T,
        "cell_types": levels,
        "counts_per_type": counts.tolist(),
        "n_cells_used": n_used,
        **_scope_fields(meta, pop),
        "work": work,
        "dtype": "u32" if wide else "u16",
        "layout": "present[r][a][b] at (r * n_types + a) * n_types + b, little-endian",
        "elapsed_sec": round(time.time() - t0, 4),
        "cached": False,
    }
    if not levels:
        result["warning"] = "No cell-type or categorical column available for this dataset"
    elif n_used == 0:
        result["warning"] = "No cells matched the filter"
    elif pop["n_nonfinite"]:
        nn = pop["n_nonfinite"]
        result["warning"] = (f"{nn} cell{'' if nn == 1 else 's'} "
                             "excluded: no finite spatial coordinates")
    # Last, after every metadata key: the ledger head-reads large files.
    result["present_b64"] = base64.b64encode(
        np.ascontiguousarray(present, dtype=dtype).tobytes()).decode("ascii")
    _write_cache(cache_path, result)
    return result


def _write_cache(cache_path: str, result: dict) -> None:
    """Write the result to the on-disk cache (best-effort)."""
    try:
        os.makedirs(os.path.dirname(cache_path), exist_ok=True)
        # Don't serialize `cached`/`elapsed_sec` from the live run into the
        # cache file — those should reflect each request, not the original.
        to_store = {k: v for k, v in result.items()
                    if k not in ("cached", "elapsed_sec")}
        tmp = cache_path + ".tmp"
        with open(tmp, "w") as f:
            json.dump(to_store, f)
        os.replace(tmp, cache_path)
    except OSError:
        # Caching is best-effort; don't fail the request because of disk
        # issues.
        pass


def main():  # pragma: no cover
    import argparse
    p = argparse.ArgumentParser(description="Cell-type colocalization matrix")
    p.add_argument("dataset_dir")
    p.add_argument("--mode", choices=["knn", "radius"], default="knn")
    p.add_argument("--k", type=int, default=10)
    p.add_argument("--max-distance", type=float, default=None)
    p.add_argument("--radius", type=float, default=None)
    p.add_argument("--section", type=int, default=None,
                   help="Restrict to a single section_idx")
    args = p.parse_args()
    body = {"dataset": os.path.basename(args.dataset_dir),
            "mode": args.mode, "k": args.k,
            "max_distance": args.max_distance, "radius": args.radius,
            "section_filter": args.section}
    print(json.dumps(colocalize(args.dataset_dir, body), indent=2))


if __name__ == "__main__":
    main()
