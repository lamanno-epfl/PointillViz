"""Which other genes form spatial hotspots in the same places?

Contract
--------
POST /api/similar_genes
    {dataset, gene, k?, min_pct?, alpha?, candidates?, metric?, atlas_composition?}
  -> {status: "ok", summary: {...}, matches: [...], reason: str|null, cached}

POST /api/similar_genes_overlap
    {dataset, gene, candidate, ..., atlas_composition?}
  -> {status: "ok", classes: [<one small int per cell>], counts: {...}}

On an atlas the hotspots are computed over the sections the request shows,
every cell of each (moran._scope), and the overlap's `classes` come back in
the request's own cell order: one per cell the browser holds at its level of
detail (atlas.loaded_to_full_indices), so they paint the cells they were
computed for. `counts` are over every cell.

Comparison uses the SIGNIFICANT High-High cells only — the hotspots. Low-Low
and the two outlier quadrants are deliberately not compared.

The hotspot index
-----------------
A similarity request needs one High-High mask per candidate gene. Computing
each one per request is a Local Moran pass per gene, and the class JSON of a
moran_local() result is far larger than a packed bitset, which takes one bit
per cell.

So the masks are stored as ONE packed bitset file per parameter set, built
lazily on the first similarity request and reused afterwards:

    moran_cache/hotspots_<sha1(params)>.bin    n_genes x ceil(n_cells / 8) bytes
    moran_cache/hotspots_<sha1(params)>.json   gene names, hotspot sizes, params

Once it exists, a comparison is pure bit arithmetic: AND the selected gene's
bits against the whole store and popcount per row. That is milliseconds for
hundreds of candidates, so selecting another gene is effectively free.

Candidates
----------
The top CANDIDATE_LIMIT genes of the Global Moran ranking that reach q < 0.05,
ordered by Moran's I descending. A gene with I near zero has no spatial
structure by definition, so it has no meaningful hotspot to compare against.

This is a BOUNDED search and the UI says so. It is not an approximation of a
full search dressed up as one: the summary reports how many genes were compared
and how many significant ones were left out, and the limit is a parameter.

On a dataset whose sections were measured on different gene panels, a gene
that some cell of the view did not measure has no reading there and cannot be
compared over the view's cells; it is left out of the candidates and counted
(`n_skipped_not_measured`), and selecting one answers with reason
"not_measured" — never a hotspot computed over zeros. On an atlas, showing
only sections that measured it brings it back.

Cache validity
--------------
The bitset key covers everything that can change a High-High mask: the dataset,
the rows read (an atlas's shown sections, atlas.composition_key), the spatial
coordinate dimensionality, the section restriction, the neighbour count, the
normalisation, how local significance is established (analytic here, so no
permutation count or seed, and per section when there are several), the
significance threshold, the minimum hotspot size, and the candidate rule with
its limit. A change to any of them produces a different file rather than a
silently stale one.
"""

from __future__ import annotations

import json
import os
from typing import Optional

import numpy as np

from backend.diffexp import (
    DiffExpError, _gene_index, _load_cells_bin, _read_gene, _size_factors,
    _total_counts, benjamini_hochberg, gene_panels,
)
from backend.moran import (
    DEFAULT_ALPHA, _cache_file, _get_graph, _hash, _local_stratified, _params,
    _read_cache, _scope, _write_cache, moran_global,
)
from backend.overlap_metrics import (
    DEFAULT_METRIC, MATCH_ALPHA, METRICS, MIN_HOTSPOT_CELLS, MIN_OVERLAP_CELLS,
    hypergeometric_p, overlap_stats,
)

# ---------------------------------------------------------------------------
CANDIDATE_LIMIT = 400    # configurable; how many ranked genes enter the index
CANDIDATE_Q = 0.05       # a candidate must be a significant spatial gene
INDEX_VERSION = 1        # bump when the stored bits would change meaning

# Overlap-view class codes.
OV_OTHER = 0
OV_BOTH = 1
OV_SELECTED = 2
OV_CANDIDATE = 3
OV_LABELS = {OV_BOTH: "Both hotspots", OV_SELECTED: "Selected gene only",
             OV_CANDIDATE: "Candidate gene only", OV_OTHER: "Neither / other cells"}


# ---------------------------------------------------------------------------
# Hotspot computation, shared by the index builder and the overlap view.
# ---------------------------------------------------------------------------
def _hotspot_mask(dense: np.ndarray, g: dict, alpha: float) -> Optional[np.ndarray]:
    """Significant High-High cells of one gene, as a boolean mask.

    The same Local Moran maths moran_local() runs, without building the class
    array or the JSON around it — that is what makes the index affordable.
    A graph of several sections tests each cell against its own section
    (moran._local_stratified), with one Benjamini-Hochberg step over all.
    """
    from scipy.stats import norm
    if g["n_sections"] > 1:
        st = _local_stratified(dense, g, None)
        if st is None:
            return None
        qvals = benjamini_hochberg(st["pvals"])
        return (qvals < alpha) & (st["z"] > 0) & (st["lag"] > 0)
    n = g["n"]
    z = dense - dense.mean()
    ss = float((z ** 2).sum())
    if ss <= 0:
        return None
    m2 = ss / n
    lag = (z[g["nbr"]] * g["mask"]).sum(axis=1) * g["wrow"]
    local_i = z * lag / m2
    b2 = n * float((z ** 4).sum()) / (ss * ss)
    wi2 = (g["wrow"] ** 2) * g["mask"].sum(axis=1)
    wikh = 1.0 - wi2
    e_i = -1.0 / (n - 1)
    var = (wi2 * (n - b2) / (n - 1)
           + 2.0 * wikh * (2 * b2 - n) / ((n - 1) * (n - 2))
           - e_i * e_i)
    good = var > 0
    pvals = np.ones(n, dtype=np.float64)
    if good.any():
        zs = (local_i[good] - e_i) / np.sqrt(var[good])
        pvals[good] = 2.0 * norm.sf(np.abs(zs))
    qvals = benjamini_hochberg(pvals)
    return (qvals < alpha) & (z > 0) & (lag > 0)


def _measured_everywhere(gi: dict, gene_idx: int, g: dict) -> bool:
    """Did every cell of the graph measure this gene?

    Hotspots are compared by overlap against ONE cell universe, the graph's
    cells. A gene some of those cells' sections did not measure (sections of
    different panels; diffexp.GenePanels) has no reading there — neither in
    nor out of a hotspot — so it cannot share that universe and is left out
    of the comparison (counted in the summary) rather than read as zeros.
    Restricting the analysis to sections that measured it (on an atlas,
    showing only those sections; or section_filter) brings it back.
    """
    um = gene_panels(gi).unmeasured_mask(gene_idx)
    return um is None or not um[g["idx_all"]].any()


def _dense_expression(gi: dict, fh, gene_idx: int, g: dict,
                      sf: np.ndarray, local_of_global: np.ndarray) -> np.ndarray:
    """CP10K + log1p expression of one gene over the graph's cells."""
    idx, val = _read_gene(fh, gi, gene_idx)
    dense = np.zeros(g["n"], dtype=np.float64)
    if idx.size:
        rows = local_of_global[idx]
        keep = rows >= 0
        dense[rows[keep]] = np.log1p(val[keep] * sf[idx[keep]])
    return dense


# ---------------------------------------------------------------------------
# The bitset index
# ---------------------------------------------------------------------------
def _index_params(body: dict, rows: str = "") -> dict:
    """Everything that can change a stored bit. See the module docstring.
    `rows` is the key of the rows read (moran._scope)."""
    p = _params(body, rows)
    alpha = float(body.get("alpha") if body.get("alpha") is not None else DEFAULT_ALPHA)
    # Explicit None check, NOT `or`: a passed 0 is falsy and `or` would
    # silently substitute the default instead of rejecting an invalid value.
    raw = body.get("candidates")
    limit = int(CANDIDATE_LIMIT if raw is None else raw)
    if not (1 <= limit <= 5000):
        raise DiffExpError("bad_candidates",
                           "The candidate limit must be between 1 and 5000.")
    return {
        "k": p["k"], "min_pct": p["min_pct"],
        "section_filter": p["section_filter"],
        "alpha": alpha,
        "normalization": "cp10k_log1p",
        "significance": "analytic",       # no permutations, so no count or seed
        "min_hotspot": MIN_HOTSPOT_CELLS,
        "candidate_rule": f"global_q<{CANDIDATE_Q}_by_moran_i",
        "candidate_limit": limit,
        "index_version": INDEX_VERSION,
        "moran_version": p["version"],
        **({"rows": p["rows"]} if "rows" in p else {}),
    }


def _index_paths(dataset_dir: str, params: dict) -> tuple[str, str]:
    key = _hash(params, "hotspots")
    return (_cache_file(dataset_dir, f"hotspots_{key}.bin"),
            _cache_file(dataset_dir, f"hotspots_{key}.json"))


def build_index(dataset_dir: str, body: dict) -> dict:
    """Builds (or loads) the packed hotspot store for the candidate set."""
    meta, rows_key = _scope(dataset_dir, body)
    params = _index_params(body, rows_key)
    bin_path, idx_path = _index_paths(dataset_dir, params)
    if os.path.exists(bin_path) and os.path.exists(idx_path):
        try:
            with open(idx_path, "r") as f:
                meta_idx = json.load(f)
            meta_idx["cached"] = True
            meta_idx["bin_path"] = bin_path
            return meta_idx
        except (json.JSONDecodeError, OSError):
            pass                                   # corrupt -> rebuild

    ranking = moran_global(dataset_dir, body)      # cached; never recomputed
    ranked = [x for x in ranking["genes"] if x["qval"] < CANDIDATE_Q]
    n_significant = len(ranked)
    chosen = ranked[:params["candidate_limit"]]    # already sorted by I desc

    g = _get_graph(dataset_dir, meta, params["k"], params["section_filter"])
    fields = _load_cells_bin(dataset_dir, meta)
    sf = _size_factors(_total_counts(dataset_dir, meta, fields))
    gi, counts_path = _gene_index(dataset_dir, meta)
    by_name = {name: i for i, name in enumerate(gi["genes"])}
    n = g["n"]
    local_of_global = np.full(g["n_all"], -1, dtype=np.int64)
    local_of_global[g["idx_all"]] = np.arange(n)

    n_bytes = (n + 7) // 8
    rows, names, sizes = [], [], []
    skipped_small = skipped_unmeasured = 0
    with open(counts_path, "rb") as fh:
        for entry in chosen:
            gene_idx = by_name.get(entry["gene"])
            if gene_idx is None:
                continue
            if not _measured_everywhere(gi, gene_idx, g):
                skipped_unmeasured += 1
                continue
            dense = _dense_expression(gi, fh, gene_idx, g, sf, local_of_global)
            mask = _hotspot_mask(dense, g, params["alpha"])
            if mask is None:
                continue
            size = int(mask.sum())
            if size < MIN_HOTSPOT_CELLS:
                skipped_small += 1
                continue
            rows.append(np.packbits(mask))
            names.append(entry["gene"])
            sizes.append(size)

    store = (np.vstack(rows) if rows
             else np.zeros((0, n_bytes), dtype=np.uint8))
    os.makedirs(os.path.dirname(bin_path), exist_ok=True)
    store.tofile(bin_path)
    meta_idx = {
        "genes": names, "sizes": sizes, "n_cells": n, "n_bytes": int(store.shape[1])
        if store.size else n_bytes,
        "n_candidates": len(names),
        "n_considered": len(chosen),
        "n_significant": n_significant,
        "n_skipped_small": skipped_small,
        "n_skipped_not_measured": skipped_unmeasured,
        "n_not_included": max(0, n_significant - len(chosen)),
        "params": params,
        "cached": False,
    }
    with open(idx_path, "w") as f:
        json.dump(meta_idx, f)
    meta_idx["bin_path"] = bin_path
    return meta_idx


def _load_store(meta_idx: dict) -> np.ndarray:
    n_rows = len(meta_idx["genes"])
    n_bytes = meta_idx["n_bytes"]
    if n_rows == 0:
        return np.zeros((0, n_bytes), dtype=np.uint8)
    return np.fromfile(meta_idx["bin_path"], dtype=np.uint8).reshape(n_rows, n_bytes)


# ---------------------------------------------------------------------------
# Similarity
# ---------------------------------------------------------------------------
def similar_genes(dataset_dir: str, body: dict) -> dict:
    gene = body.get("gene")
    if not gene or not isinstance(gene, str):
        raise DiffExpError("missing_gene", "No gene selected.")
    metric_name = str(body.get("metric") or DEFAULT_METRIC)
    metric_fn = METRICS.get(metric_name)
    if metric_fn is None:
        raise DiffExpError("bad_metric", f"Unknown metric {metric_name!r}.")

    _meta, rows_key = _scope(dataset_dir, body)
    params = _index_params(body, rows_key)
    path = _cache_file(dataset_dir,
                       f"similar_{_hash({**params, 'metric': metric_name}, gene)}.json")
    hit = _read_cache(path)
    if hit is not None:
        return hit

    meta_idx = build_index(dataset_dir, body)
    store = _load_store(meta_idx)
    names = meta_idx["genes"]
    sizes = np.array(meta_idx["sizes"], dtype=np.int64)
    n = meta_idx["n_cells"]

    summary = {
        "gene": gene,
        "metric": metric_name,
        "candidate_limit": params["candidate_limit"],
        "n_candidates": meta_idx["n_candidates"],
        "n_significant": meta_idx["n_significant"],
        "n_not_included": meta_idx["n_not_included"],
        "n_skipped_small": meta_idx["n_skipped_small"],
        "n_skipped_not_measured": meta_idx.get("n_skipped_not_measured", 0),
        "min_hotspot": MIN_HOTSPOT_CELLS,
        "min_overlap": MIN_OVERLAP_CELLS,
        "match_alpha": MATCH_ALPHA,
        "n_cells": n,
        "index_cached": bool(meta_idx.get("cached")),
    }

    # The selected gene's own hotspot: from the index when it is a candidate,
    # otherwise computed once here (a gene can be selected without being in the
    # top 400).
    if gene in names:
        sel_bits = store[names.index(gene)]
        sel_size = int(sizes[names.index(gene)])
    else:
        sel_bits, sel_size = _selected_bits(dataset_dir, body, gene, params)
        if isinstance(sel_bits, str):
            # "not_measured": some cells of this view did not measure the gene.
            result = {"status": "ok", "summary": {**summary, "n_hotspot": 0},
                      "matches": [], "reason": sel_bits, "cached": False}
            _write_cache(path, result)
            return result
        if sel_bits is None:
            result = {"status": "ok", "summary": {**summary, "n_hotspot": 0},
                      "matches": [], "reason": "no_hotspot", "cached": False}
            _write_cache(path, result)
            return result
    summary["n_hotspot"] = sel_size

    if sel_size < MIN_HOTSPOT_CELLS:
        result = {"status": "ok", "summary": summary, "matches": [],
                  "reason": "hotspot_too_small", "cached": False}
        _write_cache(path, result)
        return result
    if not names:
        result = {"status": "ok", "summary": summary, "matches": [],
                  "reason": "no_candidates", "cached": False}
        _write_cache(path, result)
        return result

    # One AND plus one popcount over the whole store. numpy's bitwise_count
    # makes this a few milliseconds for hundreds of candidates.
    overlaps = np.bitwise_count(np.bitwise_and(store, sel_bits)).sum(axis=1).astype(np.int64)
    keep = np.array([nm != gene for nm in names])   # never compare with itself
    if not keep.any():
        result = {"status": "ok", "summary": summary, "matches": [],
                  "reason": "no_candidates", "cached": False}
        _write_cache(path, result)
        return result

    idx = np.flatnonzero(keep)
    pvals = hypergeometric_p(overlaps[idx], sel_size, sizes[idx], n)
    qvals = benjamini_hochberg(pvals)

    matches = []
    for j, i in enumerate(idx):
        st = overlap_stats(int(overlaps[i]), sel_size, int(sizes[i]), n, metric_fn)
        matches.append({
            "gene": names[i], **st,
            "pval": float(pvals[j]), "qval": float(qvals[j]),
        })
    # Documented order: q ascending, similarity descending, enrichment
    # descending, then the gene name.
    matches.sort(key=lambda m: (m["qval"], -m["score"], -m["enrichment"], m["gene"]))
    # Only what clears BOTH floors is presented as a match.
    matches = [m for m in matches
               if m["overlap"] >= MIN_OVERLAP_CELLS and m["qval"] < MATCH_ALPHA]
    for rank, m in enumerate(matches, 1):
        m["rank"] = rank

    result = {
        "status": "ok", "summary": summary, "matches": matches,
        "reason": None if matches else "no_significant_match", "cached": False,
    }
    _write_cache(path, result)
    return result


def _selected_bits(dataset_dir: str, body: dict, gene: str,
                   params: dict) -> tuple[Optional[np.ndarray], int]:
    """Hotspot bits for a gene that is not part of the candidate index.

    ("not_measured", 0) when some cells of the graph did not measure the gene
    (_measured_everywhere): it has no hotspot over this view's universe."""
    meta, _rows = _scope(dataset_dir, body)
    g = _get_graph(dataset_dir, meta, params["k"], params["section_filter"])
    gi, counts_path = _gene_index(dataset_dir, meta)
    try:
        gene_idx = gi["genes"].index(gene)
    except ValueError:
        raise DiffExpError("unknown_gene", f"{gene!r} is not a gene of this dataset.")
    if not _measured_everywhere(gi, gene_idx, g):
        return "not_measured", 0
    fields = _load_cells_bin(dataset_dir, meta)
    sf = _size_factors(_total_counts(dataset_dir, meta, fields))
    local_of_global = np.full(g["n_all"], -1, dtype=np.int64)
    local_of_global[g["idx_all"]] = np.arange(g["n"])
    with open(counts_path, "rb") as fh:
        dense = _dense_expression(gi, fh, gene_idx, g, sf, local_of_global)
    mask = _hotspot_mask(dense, g, params["alpha"])
    if mask is None:
        return None, 0
    return np.packbits(mask), int(mask.sum())


# ---------------------------------------------------------------------------
# Overlap view
# ---------------------------------------------------------------------------
def similar_genes_overlap(dataset_dir: str, body: dict) -> dict:
    """Per-cell classes for the two-hotspot comparison of ONE candidate.

    The classes are computed over the cells the statistics read (moran._scope)
    and returned in the request's own cell order (_in_request_order)."""
    gene = body.get("gene")
    cand = body.get("candidate")
    if not gene or not cand:
        raise DiffExpError("missing_gene", "Both genes are required.")
    meta, rows_key = _scope(dataset_dir, body)
    params = _index_params(body, rows_key)
    path = _cache_file(dataset_dir,
                       f"overlap_{_hash(params, gene + '|' + cand)}.json")
    hit = _read_cache(path)
    if hit is not None:
        return _in_request_order(dataset_dir, meta, body, hit)

    meta_idx = build_index(dataset_dir, body)
    store = _load_store(meta_idx)
    names = meta_idx["genes"]
    n = meta_idx["n_cells"]

    def bits_for(name):
        if name in names:
            return store[names.index(name)]
        b, _ = _selected_bits(dataset_dir, body, name, params)
        return b

    a = bits_for(gene)
    b = bits_for(cand)
    if isinstance(a, str) or isinstance(b, str):
        raise DiffExpError("not_measured",
                           "One of the two genes was not measured in every "
                           "section of this view, so it has no hotspot here.")
    if a is None or b is None:
        raise DiffExpError("no_hotspot",
                           "One of the two genes has no significant hotspot.")
    ma = np.unpackbits(a)[:n].astype(bool)
    mb = np.unpackbits(b)[:n].astype(bool)

    local = np.full(n, OV_OTHER, dtype=np.uint8)
    local[ma & mb] = OV_BOTH
    local[ma & ~mb] = OV_SELECTED
    local[~ma & mb] = OV_CANDIDATE

    g = _get_graph(dataset_dir, meta, params["k"], params["section_filter"])
    classes = np.full(g["n_all"], OV_OTHER, dtype=np.uint8)
    classes[g["idx_all"]] = local

    counts = {OV_LABELS[c]: int((local == c).sum())
              for c in (OV_BOTH, OV_SELECTED, OV_CANDIDATE, OV_OTHER)}
    result = {"status": "ok", "gene": gene, "candidate": cand,
              "counts": counts, "classes": classes.tolist(), "cached": False}
    _write_cache(path, result)
    return _in_request_order(dataset_dir, meta, body, result)


def _in_request_order(dataset_dir: str, meta: dict, body: dict, result: dict) -> dict:
    """`result` with its per-cell classes in the request's own cell order.

    On an atlas the classes are computed over every row of the shown sections
    (moran._scope), while the browser holds a prefix of each at its level of
    detail (`atlas_composition`): each cell it holds takes the class of the
    same cell (atlas.loaded_to_full_indices). Other datasets, and a request
    naming no composition, read the classes as they are."""
    loaded = body.get("atlas_composition")
    if not meta.get("atlas") or not loaded:
        return result
    from backend.atlas import loaded_to_full_indices
    classes = np.asarray(result["classes"], dtype=np.uint8)
    n_loaded = int(sum(int(c.get("count") or 0) for c in loaded))
    pick = loaded_to_full_indices(np.arange(n_loaded), loaded, meta["_composition"])
    return {**result, "classes": classes[pick].tolist()}
