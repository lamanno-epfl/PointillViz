"""Ligand-receptor analysis: which pairs could talk, and whether they touch.

Contract
--------
POST /api/lr_pairs
    {dataset, resource?, min_pct?, include_low?, section_filter?, atlas_composition?}
  -> {status:"ok", summary:{...}, cell_types:[...],
      pairs:[{ligand, receptor, score, expression, sender, receiver, pct_l,
              pct_r, low_expression}, ...]}

POST /api/lr_score
    {dataset, ligand, receptor, statistic?, k?, radius?, section_filter?,
     atlas_composition?}
  -> {status:"ok", ligand, receptor, statistic, summary:{...},
      matrix:{cell_types, values},
      cells:{n, values_b64[, source_b64][, cats_b64]
             [, view_b64, n_view[, recv_b64]]},  # one value per cell, binary
      proximity:{...}}                            # exposure only

  `cells` is indexed by the FULL dataset (n = meta.n_cells), little-endian
  base64: `values_b64` is float32 (NaN where the cell has no value), and for
  exposure `source_b64` is uint16 -- the category code of each receiver's
  nearest ligand+ cell in its own section, 65535 where there is none.

  On an atlas the full dataset is the sections the request shows, every row of
  each, as for `lr_pairs`; the caches key on those rows. When the browser draws
  them at less than full detail, `view_b64` (uint32, n_view long) gives, for
  each cell it draws, in its order, that cell's position in `cells`, so every
  number a client derives from the arrays stays the full-detail one and only
  the painting reads through the view. Exposure then also carries `recv_b64`
  (uint16): each cell's own code in `proximity.field`, 65535 where it has none.

TWO TIERS, AND THE SPLIT IS THE WHOLE DESIGN
--------------------------------------------
`lr_pairs` ranks the ENTIRE usable database non-spatially, because that ranking
is a function of two matrices that do not depend on the pair at all: mean
expression per cell type, and fraction expressing per cell type. Both are
computed once per (dataset, composition) and cached, after which scoring every
pair in the resource is a gather and a multiply.

On an atlas `lr_pairs` and `lr_score` read the sections the request shows,
every row of each (atlas.statistics_meta), whatever level of detail the browser
draws them at; every section when the request names none. Their caches key on
those rows (atlas.composition_key).

`lr_score` then computes a SPATIAL statistic for ONE pair, on demand. Nothing
here is ever precomputed per pair: the whole usable database would be slow to
sweep and large to store, would be invalidated by any change to k, the
section filter or the atlas composition, and would save little per request.

Two numbers per pair, because they answer different questions
-------------------------------------------------------------
`score` is NATMI specificity: how much of the ligand one sender type holds,
times how much of the receptor one receiver type holds. It says nothing about
how many cells carry the pair: a gene seen in a handful of cells of one type is
perfectly specific. Specificity alone can fill the top of the ranking with
pairs flagged `low_expression`, whose ligand and receptor only a tiny fraction
of the cells express, so `pairs` lists flagged pairs after the rest.

`expression` is the other question, with no cell type in it: each side's mean
over every cell of the populations ranked here, and the geometric mean of the
two, so a pair needs both sides. The client sorts on either (ligandreceptor.js).

Two spatial statistics, because they answer different questions
---------------------------------------------------------------
"morans" -- bivariate Moran's R, the statistic SpatialDM and LIANA+ use:

    R = z_receptor . (W z_ligand),   z = (x - mean) / ||x - mean||

with W the row-standardised k-nearest-neighbour graph. It asks whether a cell's
receptor level tracks the LIGAND LEVEL AROUND IT. It agrees with LIANA+
(li.mt.bivariate, global_name="morans") up to the float32 accumulation inside
LIANA+'s own z-scoring, which leaves ||z||^2 slightly off 1. This module
carries float64. On a dataset of several sections the mean is each cell's own
section's (the graph never joins two sections), so a difference between the
sections' means is no part of R.

Co-variation controls, each one LIANA+'s (li.mt.bivariate, li.pp.spatial_neighbors)
-----------------------------------------------------------------------------------
  graph       "knn" (k nearest, row-standardised; the default, k = 6) or
              "kernel": li.pp.spatial_neighbors' weights -- `kernel`
              (gaussian, exponential, linear, misty_rbf) of the distance over
              `bandwidth`, edges kept where the weight exceeds `cutoff`, at most
              MAX_NEIGHBOURS per cell, no self-weight. With no bandwidth given,
              the distance within which a cell has BANDWIDTH_NEIGHBOURS other
              cells on average (what li.pp.query_bandwidth reads off).
  local       the per-cell map. "contribution" (the default) is each cell's
              share of R, so the map sums to the global statistic; the others
              are li.mt.bivariate's local functions, same formulas: morans,
              cosine, pearson, spearman, masked_spearman, jaccard, product,
              norm_product.
  mask_negatives  LIANA+'s: every cell whose category is not high-high scores 0,
              and the p-value is one-sided.
  categories  LIANA+'s: from the sign of each variable's spatial lag of its
              z-score, 1 = high-high, -1 = one high and one low, 0 = low-low or
              undefined. Always in the payload (`cats_b64`), so a client can
              switch between the score and the categories without a request.
  n_perms     0 = SpatialDM's analytical p-value (the default), else that many
              permutations of the cells, seeded as LIANA+ seeds them.
  nz_prop     a pair whose ligand or receptor is non-zero in fewer than this
              share of the cells is not scored (0, the default, keeps every
              pair).
Everything a score shares with the others is computed once and kept in memory:
the weight matrix per graph setting with its Moran constants, the pair's
per-cell values, the global R with its p-value (permutations included), and
the pair's categories and sender x receiver matrix. Switching the map or the
masking recomputes only the map.

"exposure" -- of the cells that express the receptor, what fraction has a
ligand-expressing cell within `radius`, and which cell type is that nearest
source. It asks whether the two populations are physically within reach of
each other, which is a different and more literal question than co-variation,
and it is far easier to state in a figure legend. It carries no closed-form
null.

Exposure is scored ONCE, for every radius
------------------------------------------
Nothing expensive in exposure depends on the radius. The nearest ligand+ cell
of every cell, and its distance, are one tree query per section (a source is
always in the cell's own section, as the neighbour graph never joins two);
the radius only enters at `distance <= radius`. So the payload carries that
per-cell distance and the nearest source's category code, and ANY radius --
the share reached (an empirical CDF), the sender x receiver matrix, the
painted map -- is a threshold over those two arrays. The client scrubs the
radius against them with no request per tick (frontend/js/scaleScrub.js), and
the cache key has no radius in it: one file answers every radius.

Distances travel as float32, so every threshold here is applied to the SAME
float32 values the browser holds (promoted to float64, compared with the
float64 radius -- exactly what JavaScript does). The server's single-radius
answer and the client's scrubbed one are then equal by construction, not
approximately; the median is taken over those float32 values too.

Significance
------------
Moran's R uses SpatialDM's closed-form z-score null by default, NOT
permutations. A permutation null costs orders of magnitude more than the score
itself, per pair; the same reasoning backend/moran.py applies to Global
Moran's I. Note that LIANA+'s own analytic path cannot be used at this scale --
its _zscore_pvals densifies the weight matrix, which grows with the square of
the cell count. The variance below is computed from the sparse graph instead.
Several sections: R = sum_s a_s R_s, with R_s section s's own statistic and
a_s = |l_s| |r_s| / (|l| |r|) (each side centred within s); the null permutes
within sections, which fixes every a_s, so Var[R] = sum_s a_s^2 Var[R_s], each
Var[R_s] the formula above over section s's graph. One section: exactly the
formula above.

Exposure reports no p-value at all rather than an unjustified one.

Complexes
---------
A resource entry may name a protein complex, its subunits joined by "_".
LIANA's convention is the MINIMUM across subunits, and that is what is used
here: a complex is present only if every subunit is in the panel, and its
per-cell value is the minimum over the subunits' values. A complex therefore
costs one gene read per subunit rather than one per pair.

Disk cache
----------
`datasets/<name>/lr_cache/pairs_<sha1(params)>.json` for the ranking and
`.../score_<sha1(params)>.json` per scored pair — moran.py's exact on-disk
pattern, reusing its _hash/_read_cache/_write_cache. The point is AGREEMENT,
not speed: the ranking recomputes quickly, but without a file on disk a result
the user is looking at would be unreachable IN PRINCIPLE from any other
process — the Assistant's analysis ledger included. The in-process
_stats_cache / _resource_cache amortise the K x G pass within the server; the
disk files record what the user saw. A "params" block is injected into each
payload so backend/analysis_ledger.py can describe the file without decoding
its name. score_* files carry one value per cell, so they are pruned
mtime-oldest-first beyond MAX_SCORE_CACHE exactly as moran prunes local_*;
pairs_* accumulate like global_*. LR_CACHE_VERSION is inside the hash, so a
payload-shape change invalidates cleanly instead of serving the old shape
forever.

An exposure score_* file holds the radius-FREE evidence only (distances,
source codes, the populations worth drawing); the numbers at a radius are
derived from it on every request, cache hit or not, so a file written at 50 px
answers a request at 130 px correctly instead of replaying 50 px.
"""

from __future__ import annotations

import base64
import csv
import gzip
import hashlib
import math
import os
from typing import Optional

import numpy as np

from backend.diffexp import (
    DiffExpError, _gene_index, _load_cells_bin,
    _read_gene, _size_factors, _total_counts, benjamini_hochberg, gene_panels,
)
# The cache helpers are deliberately moran's, not copies: annotation_match.py
# and similar_genes.py already share them the same way, and one implementation
# of "a corrupt cache file is a miss, never an error" is enough.
from backend.hierarchy import cell_type_levels
from backend.moran import (
    _coords_and_sections, _get_graph, _hash, _read_cache, _scope, _write_cache,
)

# The vendored pair table. Two consensus resources only; see the file header
# for provenance. Kept gzipped (33 kB) and parsed once per process.
_RESOURCE_PATH = os.path.join(os.path.dirname(__file__), "resources", "lr_pairs.csv.gz")
_resource_cache: dict = {}
_stats_cache: dict = {}
_STATS_CACHE_MAX = 4

DEFAULT_RADIUS_PX = 50.0
MAX_CELL_TYPES = 60          # the matrix a client will actually draw
MIN_TYPE_CELLS = 5           # a 4-cell type is not a population
STATISTICS = ("morans", "exposure")
NO_SOURCE = 65535            # uint16 source code: no ligand+ source / unlabelled

# Co-variation controls (module docstring). Defaults reproduce the plain
# Moran's R request: a 6-nearest-neighbour graph, the contribution map, the
# analytical p-value, no expression filter.
GRAPHS = ("knn", "kernel")
KERNELS = ("gaussian", "exponential", "linear", "misty_rbf")
DEFAULT_K = 6
MAX_K = 50
MAX_NEIGHBOURS = 100          # li.pp.spatial_neighbors' max_neighbours
DEFAULT_CUTOFF = 0.1          # li.pp.spatial_neighbors' cutoff
BANDWIDTH_NEIGHBOURS = 6      # the default bandwidth holds this many cells on average
PERM_SEED = 1337              # li.mt.bivariate's seed
MAX_PERMS = 10000
PERM_BLOCK_CELLS = 1_000_000   # cells x permutations scored in one block
PERM_WORKERS = 4               # blocks scored at once, and held in memory at most
NO_CATEGORY = -128            # int8 category code of a cell outside the analysis
# name -> (label, signed, fixed bounds or None). Signed maps are drawn about
# zero; bounded ones on their own range.
LOCAL_SCORES = {
    "contribution": ("Moran's R", True, None),
    "morans": ("Local Moran's R", True, None),
    "cosine": ("Weighted cosine", False, (0.0, 1.0)),
    "pearson": ("Weighted Pearson", True, (-1.0, 1.0)),
    "spearman": ("Weighted Spearman", True, (-1.0, 1.0)),
    "masked_spearman": ("Masked Spearman", True, (-1.0, 1.0)),
    "jaccard": ("Weighted Jaccard", False, (0.0, 1.0)),
    "product": ("Weighted product", False, None),
    "norm_product": ("Normalised product", False, (0.0, 1.0)),
}

LR_CACHE_VERSION = 7         # bump on any payload-shape or meaning change
MAX_SCORE_CACHE = 64         # per-cell score_* files kept per dataset


def _b64(arr: np.ndarray, dtype: str) -> str:
    """Little-endian base64 of a typed array — the convention every per-cell
    payload in this app uses (communities, multiomics, surface_depth)."""
    return base64.b64encode(
        np.ascontiguousarray(arr, dtype=dtype).tobytes()).decode("ascii")


def _unb64(text: str, dtype: str) -> np.ndarray:
    return np.frombuffer(base64.b64decode(text), dtype=dtype)


# ---------------------------------------------------------------------------
# Disk cache (see the module docstring: agreement, not speed)
# ---------------------------------------------------------------------------
def _cache_file(dataset_dir: str, name: str) -> str:
    return os.path.join(dataset_dir, "lr_cache", name)


def _norm_section(body: dict) -> Optional[int]:
    # The same coercion _build_graph applies later, done up front so "1" and 1
    # hash to the same cache file instead of the same graph twice.
    sf = body.get("section_filter")
    return None if sf is None else int(sf)


def _prune_score_cache(dataset_dir: str) -> None:
    """Keep the per-cell score files bounded; pairs_* are never pruned."""
    folder = os.path.join(dataset_dir, "lr_cache")
    try:
        files = [f for f in os.listdir(folder) if f.startswith("score_")]
        if len(files) <= MAX_SCORE_CACHE:
            return
        files.sort(key=lambda f: os.path.getmtime(os.path.join(folder, f)))
        for f in files[:len(files) - MAX_SCORE_CACHE]:
            os.remove(os.path.join(folder, f))
    except OSError:
        pass


# ---------------------------------------------------------------------------
# Resource
# ---------------------------------------------------------------------------
def _resource(name: str) -> list[tuple[str, str]]:
    """(ligand, receptor) for one resource, parsed once per process."""
    if name in _resource_cache:
        return _resource_cache[name]
    if not os.path.exists(_RESOURCE_PATH):
        raise DiffExpError(
            "no_resource",
            "The ligand-receptor pair table is missing from this install "
            "(backend/resources/lr_pairs.csv.gz).")
    out: dict[str, list] = {}
    with gzip.open(_RESOURCE_PATH, "rt", newline="") as fh:
        rows = csv.reader(line for line in fh if not line.startswith("#"))
        header = next(rows)
        ri, li, pi = (header.index("resource"), header.index("ligand"),
                      header.index("receptor"))
        for row in rows:
            out.setdefault(row[ri], []).append((row[li], row[pi]))
    _resource_cache.update(out)
    return _resource_cache.get(name, [])


def _species_of(genes: list[str]) -> str:
    """Mouse or human, read off the symbol casing.

    Datasets carry no species field. Gene symbols settle it on their own:
    mouse symbols are Title-case (Dll1), human are upper (DLL1). Judged on the
    whole panel rather than any one symbol, since a handful of genes break the
    convention in both directions.
    """
    upper = sum(1 for g in genes if g.isupper())
    return "human" if upper > 0.5 * max(1, len(genes)) else "mouse"


def default_resource(genes: list[str]) -> str:
    return "consensus" if _species_of(genes) == "human" else "mouseconsensus"


def _subunits(symbol: str) -> list[str]:
    return str(symbol).split("_")


def _usable_pairs(resource: str, gene_pos: dict[str, int],
                  unmeasured=frozenset(), skipped: dict = None) -> list[dict]:
    """Resource entries whose every subunit is in the panel.

    Self-interactions (ligand == receptor) are dropped, matching LIANA, because
    a gene's spatial relationship with itself is autocorrelation, not signalling.

    A subunit in `unmeasured` — a gene some analysed cell's section did not
    measure (sections of different panels; diffexp.GenePanels) — leaves the
    pair out too: every score here is a statistic over ALL analysed cells, and
    those cells hold no reading for it, not a zero. Such pairs are counted in
    `skipped["not_measured"]` so the ranking can say how many it lost.
    """
    out = []
    n_unmeasured = 0
    for ligand, receptor in _resource(resource):
        if ligand == receptor:
            continue
        ls, rs = _subunits(ligand), _subunits(receptor)
        if any(s not in gene_pos for s in ls) or any(s not in gene_pos for s in rs):
            continue
        if unmeasured and any(s in unmeasured for s in ls + rs):
            n_unmeasured += 1
            continue
        out.append({"ligand": ligand, "receptor": receptor,
                    "l_sub": ls, "r_sub": rs})
    if skipped is not None:
        skipped["not_measured"] = n_unmeasured
    return out


# ---------------------------------------------------------------------------
# The pair-independent precompute: mean + fraction expressing, per cell type
# ---------------------------------------------------------------------------
def _cell_type_grouping(body: dict):
    """The cell-type grouping a request names: None for the cell types
    themselves (the default), else a coarser level of the cell-type hierarchy
    (`cell_type_level_<k>`)."""
    f = body.get("field")
    return None if f in (None, "", "cell_type_idx") else str(f)


def _celltype_field(meta: dict, fields: dict, want: str = None) -> tuple[str, list[str], int]:
    """(field name, levels, missing sentinel) — the same 3-tuple contract as
    colocalize._resolve_celltype_field. `want` names a coarser cell-type level
    (_cell_type_grouping); without it, the cell types themselves.

    The sentinel matters: a code column is u8 with missing=255 only while it
    has <=254 levels, and becomes u16 with missing=65535 above that. Callers
    must fold out-of-range codes away before any np.bincount, or the sentinel
    sizes the histogram by its own value (65536 bins) instead of by K.
    """
    if want:
        for lvl in cell_type_levels(meta):
            if lvl["field"] == want and want in fields:
                return want, list(lvl["labels"]), int(lvl["missing_idx"])
        raise DiffExpError(
            "unknown_field",
            f"{want!r} is not a cell-type level of this dataset. Pick the cell "
            "types or one of the levels offered.")
    for entry in (meta.get("extra_categorical") or []):
        name = entry.get("name")
        if name and name in fields and (entry.get("levels") or []):
            if name == "cell_type_idx" or entry.get("source_obs") == meta.get("celltype_obs"):
                return name, list(entry["levels"]), int(entry.get("missing_idx", 255))
    for entry in (meta.get("extra_categorical") or []):
        if entry.get("name") in fields and (entry.get("levels") or []):
            return entry["name"], list(entry["levels"]), int(entry.get("missing_idx", 255))
    raise DiffExpError(
        "no_cell_types",
        "This dataset has no categorical cell-type column, so ligand-receptor "
        "pairs cannot be resolved to sender and receiver populations.")


def _rows_of(meta: dict) -> str:
    """The key of the rows an atlas meta reads (atlas.composition_key), "" for
    other datasets: part of every in-memory cache key here, so two sets of
    sections never share an entry, even with as many cells."""
    comp = meta.get("_composition") if meta.get("atlas") else None
    if not comp:
        return ""
    from backend.atlas import composition_key
    return composition_key(comp)


def _section_ids(meta: dict) -> dict:
    """{"section_ids": [...]} on an atlas: the sections read, in the order
    their rows follow one another in a per-cell payload. {} otherwise."""
    return {"section_ids": list(meta.get("section_levels") or [])} if meta.get("atlas") else {}


def _group_stats(dataset_dir: str, meta: dict, rows: np.ndarray, field: str = None) -> dict:
    """K x G mean expression and fraction expressing, over `rows` only.

    ONE pass over the expression matrix, shared by every pair in the resource
    and by every request until the composition changes. This is the only thing
    worth precomputing on the non-spatial side; see the module docstring.
    """
    key = (dataset_dir, meta.get("n_cells"), int(rows.size), field,
           hashlib.sha1(rows[:: max(1, rows.size // 512)].tobytes()).hexdigest(),
           _rows_of(meta))
    hit = _stats_cache.get(key)
    if hit is not None:
        return hit

    fields = _load_cells_bin(dataset_dir, meta)
    field, levels, _missing = _celltype_field(meta, fields, field)
    codes_all = np.asarray(fields[field], dtype=np.int64)
    codes = codes_all[rows]
    K, n = len(levels), rows.size
    # Unlabelled cells carry the column's missing sentinel. Fold every
    # out-of-range code into ONE spare bin K (sliced off below) rather than
    # dropping the rows: `rows`, `slot`, `n` and the per-gene `local` gather
    # all stay aligned one-to-one, and no bincount is ever sized by 65535.
    codes = np.where((codes >= 0) & (codes < K), codes, K)

    sf = _size_factors(_total_counts(dataset_dir, meta, fields))
    gi, counts_path = _gene_index(dataset_dir, meta)
    G = len(gi["genes"])

    # Dense position lookup so a gene's sparse indices map to a row slot in one
    # gather rather than a search per entry.
    slot = np.full(meta["n_cells"], -1, dtype=np.int64)
    slot[rows] = np.arange(n)

    counts = np.bincount(codes, minlength=K + 1)[:K].astype(np.float64)
    mean = np.zeros((K, G), dtype=np.float32)
    frac = np.zeros((K, G), dtype=np.float32)
    denom = np.maximum(counts, 1.0)
    # Genes some of these cells' sections did not measure (sections of
    # different panels): their per-type means would count the unmeasured
    # cells as zeros, so they are not computed and are named instead —
    # _usable_pairs and _pair_vectors leave them out. Judged once per set of
    # sections lacking a gene; a dataset has as few of those as panels.
    panels = gene_panels(gi)
    lacking: dict = {}
    unmeasured = set()
    with open(counts_path, "rb") as fh:
        for j in range(G):
            sig = panels.lacking(j)
            if sig:
                if sig not in lacking:
                    lacking[sig] = bool(panels.mask(sig)[rows].any())
                if lacking[sig]:
                    unmeasured.add(gi["genes"][j])
                    continue
            idx, val = _read_gene(fh, gi, j)
            if idx.size == 0:
                continue
            local = slot[idx]
            keep = local >= 0
            if not keep.any():
                continue
            local = local[keep]
            v = np.log1p(val[keep] * sf[idx[keep]])
            c = codes[local]
            mean[:, j] = np.bincount(c, weights=v, minlength=K + 1)[:K] / denom
            frac[:, j] = np.bincount(c, minlength=K + 1)[:K] / denom

    out = {"levels": levels, "field": field, "counts": counts,
           "mean": mean, "frac": frac, "genes": gi["genes"],
           "gene_pos": {g: i for i, g in enumerate(gi["genes"])},
           "unmeasured": frozenset(unmeasured)}
    _stats_cache[key] = out
    while len(_stats_cache) > _STATS_CACHE_MAX:
        _stats_cache.pop(next(iter(_stats_cache)))
    return out


def _complex_reduce(mat: np.ndarray, cols: list[int]) -> np.ndarray:
    """LIANA's rule for a complex: the minimum across its subunits."""
    if len(cols) == 1:
        return mat[:, cols[0]]
    return mat[:, cols].min(axis=1)


# ---------------------------------------------------------------------------
# Tier 1 -- rank the whole database, non-spatially
# ---------------------------------------------------------------------------
def lr_pairs(dataset_dir: str, body: dict) -> dict:
    # The cells of the request's view: on an atlas the shown sections, every
    # row of each (moran._scope).
    meta, rows_key = _scope(dataset_dir, body)
    if not (meta.get("genes") or {}).get("n_genes"):
        raise DiffExpError(
            "no_expression",
            "This dataset carries no gene-expression matrix, so ligand-receptor "
            "pairs cannot be scored.")
    gi, _ = _gene_index(dataset_dir, meta)
    genes = gi["genes"]
    resource = str(body.get("resource") or default_resource(genes))
    min_pct = float(body.get("min_pct", 0.05))
    include_low = body.get("include_low") is True

    # `k` is deliberately NOT in the cache key: the ranking uses the graph
    # only for idx_all (which cells are eligible), and eligibility depends on
    # coordinates and the section filter, never on k. Two requests differing
    # only in k produce identical rankings and must hit the same file.
    params = {"resource": resource, "min_pct": min_pct, "include_low": include_low,
              "section_filter": _norm_section(body),
              "version": LR_CACHE_VERSION}
    if rows_key:
        params["rows"] = rows_key        # an atlas: the rows read
    # A coarser cell-type level is keyed only when asked for, so the cell
    # types' own rankings keep their files.
    field = _cell_type_grouping(body)
    if field:
        params["field"] = field
    cache_path = _cache_file(dataset_dir, f"pairs_{_hash(params)}.json")
    hit = _read_cache(cache_path)
    if hit is not None:
        return hit

    g = _get_graph(dataset_dir, meta, int(body.get("k") or 6),
                   params["section_filter"])
    st = _group_stats(dataset_dir, meta, g["idx_all"], field)
    gene_pos = st["gene_pos"]

    skipped_pairs: dict = {}
    usable = _usable_pairs(resource, gene_pos, st["unmeasured"], skipped_pairs)
    if not usable:
        lost = skipped_pairs.get("not_measured") or 0
        raise DiffExpError(
            "no_pairs",
            f"None of the {len(_resource(resource)):,} interactions in the "
            f"'{resource}' resource are measurable on this "
            f"{len(genes):,}-gene panel"
            + (f" ({lost:,} need a gene that some of these sections did not "
               "measure)." if lost else "."))

    mean, frac = st["mean"], st["frac"]
    K = len(st["levels"])
    keep_types = st["counts"] >= 5           # a 4-cell type is not a population
    kt = np.flatnonzero(keep_types)
    # Cells per population, which is what turns its means into the tissue's.
    weight = st["counts"][kt]
    n_ranked = float(weight.sum())

    rows, skipped = [], 0
    for p in usable:
        lc = [gene_pos[s] for s in p["l_sub"]]
        rc = [gene_pos[s] for s in p["r_sub"]]
        pl = _complex_reduce(st["frac"], lc)
        pr = _complex_reduce(st["frac"], rc)
        # Detected somewhere, in a real population, on both sides.
        low = pl[kt].max(initial=0.0) < min_pct or pr[kt].max(initial=0.0) < min_pct
        ml = _complex_reduce(mean, lc)[kt]
        mr = _complex_reduce(mean, rc)[kt]
        sl, sr = float(ml.sum()), float(mr.sum())
        low = low or sl <= 0 or sr <= 0
        if low:
            skipped += 1
            if not include_low:
                continue
        # NATMI expression specificity, as LIANA+ li.mt.natmi computes it.
        spec = np.outer(ml / sl, mr / sr) if sl > 0 and sr > 0 else np.zeros((len(kt), len(kt)))
        if kt.size and sl > 0 and sr > 0:
            a, b = np.unravel_index(int(np.argmax(spec)), spec.shape)
        else:
            a = int(np.argmax(ml)) if kt.size else 0
            b = int(np.argmax(mr)) if kt.size else 0
        # Four significant digits, not six decimals: the rarest pairs sit near
        # 1e-5, where a fixed number of decimals would flatten their order.
        expression = math.sqrt(float(ml @ weight) * float(mr @ weight)) / n_ranked if n_ranked else 0.0
        rows.append({
            "ligand": p["ligand"], "receptor": p["receptor"],
            "score": round(float(spec[a, b]), 6) if kt.size else 0.0,
            "expression": float(f"{expression:.4g}"),
            "sender": st["levels"][int(kt[a])] if kt.size and sl > 0 else "",
            "receiver": st["levels"][int(kt[b])] if kt.size and sr > 0 else "",
            "pct_l": round(float(pl[kt].max(initial=0.0)), 4),
            "pct_r": round(float(pr[kt].max(initial=0.0)), 4),
            "low_expression": bool(low),
        })
    # The default order: see the module docstring.
    rows.sort(key=lambda r: (r["low_expression"], -r["score"]))

    # `params` sits BEFORE the pairs array on purpose: the analysis ledger
    # head-reads files over 256 KB, and a ranking of a few thousand pairs can
    # cross that line. Metadata first means the head is always enough.
    result = {
        "status": "ok",
        "params": params,
        "summary": {
            "resource": resource,
            "species": _species_of(genes),
            "resource_total": len(_resource(resource)),
            "measurable": len(usable),
            "reported": len(rows),
            "skipped_low": skipped,
            "min_pct": min_pct,
            "n_cells": int(g["n"]),
            "n_sections": int(g["n_sections"]),
            **_section_ids(meta),
            "cell_types": int(keep_types.sum()),
            "panel_genes": len(genes),
            "score_label": "NATMI expression specificity",
            # Sections of different panels only: pairs left out because one
            # of their genes was not measured in every analysed section.
            **({"not_measured": int(skipped_pairs.get("not_measured") or 0),
                "genes_not_measured": len(st["unmeasured"])}
               if st["unmeasured"] else {}),
        },
        "cell_types": [st["levels"][i] for i in kt],
        "pairs": rows,
        "cached": False,
    }
    _write_cache(cache_path, result)
    return result


# ---------------------------------------------------------------------------
# Tier 2 -- one pair, spatially, on demand
# ---------------------------------------------------------------------------
def _pair_vectors(dataset_dir: str, meta: dict, st: dict, g: dict,
                  ligand: str, receptor: str) -> tuple[np.ndarray, np.ndarray]:
    """Dense per-cell ligand and receptor values over the graph's cells.

    One read per SUBUNIT, reduced by minimum for a complex. Values are the same
    log1p(size-factor-scaled) counts every other analysis in this app uses, so a
    score here is comparable with the ranking in lr_pairs.
    """
    gi, counts_path = _gene_index(dataset_dir, meta)
    gene_pos = st["gene_pos"]
    n = g["n"]
    slot = np.full(g["n_all"], -1, dtype=np.int64)
    slot[g["idx_all"]] = np.arange(n)
    fields = _load_cells_bin(dataset_dir, meta)
    sf = _size_factors(_total_counts(dataset_dir, meta, fields))

    def one(symbol: str) -> np.ndarray:
        subs = _subunits(symbol)
        acc = None
        with open(counts_path, "rb") as fh:
            for s in subs:
                if s not in gene_pos:
                    raise DiffExpError(
                        "unknown_gene",
                        f"'{s}' is not in this dataset's gene panel.")
                if s in st["unmeasured"]:
                    raise DiffExpError(
                        "not_measured",
                        f"'{s}' was not measured in every section of this "
                        "view, so this pair cannot be scored over its cells. "
                        "Restrict the view to sections that measured it.")
                idx, val = _read_gene(fh, gi, gene_pos[s])
                v = np.zeros(n, dtype=np.float64)
                if idx.size:
                    local = slot[idx]
                    keep = local >= 0
                    v[local[keep]] = np.log1p(val[keep] * sf[idx[keep]])
                acc = v if acc is None else np.minimum(acc, v)
        return acc

    return one(ligand), one(receptor)


def _centred(g: dict, v: np.ndarray) -> np.ndarray:
    """v minus its mean: each cell's own section's when the graph has several
    sections (the graph never joins two), the whole graph's otherwise."""
    if g["n_sections"] > 1:
        mean_s = np.bincount(g["sec"], weights=v, minlength=g["n_sections"]) / g["sec_n"]
        return v - mean_s[g["sec"]]
    return v - v.mean()


def _spatialdm_var(n, s_w, s_w2, s_ww):
    """SpatialDM's null variance of R for n cells (scalars or per section)."""
    return (n * n * s_w2 - 2.0 * n * s_ww + s_w * s_w) / (n * n * (n - 1.0) ** 2)


def _morans(g: dict, lig: np.ndarray, rec: np.ndarray) -> dict:
    """Bivariate Moran's R plus SpatialDM's closed-form z-test.

    The lag is taken over the sparse neighbour lists the graph already carries
    (moran.py's `nbr`/`mask`/`wrow`), so the weight matrix is never densified --
    LIANA+'s own analytic path does densify it, which does not scale.
    Several sections: centred per section, and the null variance summed over
    the sections (module docstring, Significance).
    """
    n = g["n"]

    def unit(v):
        v = _centred(g, v)
        d = float(np.sqrt((v * v).sum()))
        return v / d if d > 0 else v

    lz, rz = unit(lig), unit(rec)
    if not (np.any(lz) and np.any(rz)):
        raise DiffExpError(
            "constant_gene",
            "One side of this pair has the same value in every cell here, so "
            "there is no spatial pattern to measure.")
    # Neighbour mean of the ligand, at every cell.
    lag = (lz[g["nbr"]] * g["mask"]).sum(axis=1) * g["wrow"]
    local = rz * lag                                   # per-cell contribution
    R = float(local.sum())

    # SpatialDM's global variance, from the sparse graph:
    #   [n^2 sum(w^2) - 2n sum_ij (W W)_ij + (sum w)^2] / [n^2 (n-1)^2]
    #
    # Every term below is a row/column reduction the graph already carries, so
    # W is never materialised. `deg` is the row's neighbour count and `wrow` is
    # 1/deg, so a row's weights sum to 1 -- EXCEPT for an isolated cell, where
    # _build_graph leaves deg at 1 with an all-False mask and the row sums to 0.
    # Writing the row sums out rather than assuming 1 is what keeps a dataset
    # with isolated cells (a lone cell in a thin section) from getting a
    # slightly wrong null.
    deg = g["mask"].sum(axis=1).astype(np.float64)
    rowsum = deg * g["wrow"]                            # 1, or 0 if isolated
    if g["n_sections"] > 1:
        # R = sum_s a_s R_s, a_s = |lz_s| |rz_s| (lz, rz have unit norm);
        # each section's own n and graph sums.
        S, sec = g["n_sections"], g["sec"]
        a = np.sqrt(np.bincount(sec, weights=lz * lz, minlength=S)
                    * np.bincount(sec, weights=rz * rz, minlength=S))
        n_s = g["sec_n"]
        use = (n_s >= 2) & (a > 0)
        var_s = _spatialdm_var(
            n_s[use],
            np.bincount(sec, weights=rowsum, minlength=S)[use],
            np.bincount(sec, weights=g["wrow"] ** 2 * deg, minlength=S)[use],
            # sum_ij (W W)_ij within s = sum_{k in s} colsum_k * rowsum_k.
            np.bincount(sec, weights=g["c"] * rowsum, minlength=S)[use])
        var = float((a[use] ** 2 * var_s).sum())
    else:
        s_w = float(rowsum.sum())
        s_w2 = float((g["wrow"] ** 2 * deg).sum())
        # sum_ij (W W)_ij = sum_k (colsum_k * rowsum_k); colsum is the graph's `c`.
        s_ww = float((g["c"] * rowsum).sum())
        var = (n * n * s_w2 - 2.0 * n * s_ww + s_w * s_w) / (n * n * (n - 1.0) ** 2)
    sd = float(np.sqrt(max(var, 1e-300)))
    from scipy.stats import norm
    zscore = R / sd
    pval = float(2.0 * norm.sf(abs(zscore)))
    return {"statistic": "morans", "score": R, "z": float(zscore), "pval": pval,
            "local": local, "sd": sd}


# ---------------------------------------------------------------------------
# Co-variation controls (module docstring): options, weights, caches, scores
# ---------------------------------------------------------------------------
_kernel_cache: dict = {}
_KERNEL_CACHE_MAX = 3
_bandwidth_cache: dict = {}
_vec_cache: dict = {}
_VEC_CACHE_MAX = 16
_global_cache: dict = {}
_GLOBAL_CACHE_MAX = 64
_pair_cache: dict = {}         # a pair's sender x receiver matrix and categories, per graph
_PAIR_CACHE_MAX = 16
_wstats_cache: dict = {}       # id(W) -> (weak reference to W, its Moran constants)
_KERNEL_CHUNK = 20000          # rows per tree query: bounds the (rows x 101) arrays


def _remember(cache: dict, key, value, limit: int):
    cache[key] = value
    while len(cache) > limit:
        cache.pop(next(iter(cache)))
    return value


def _sig(v: float) -> float:
    """Six significant digits: one cache file per setting a slider can reach."""
    return float(f"{float(v):.6g}")


def _covary_options(body: dict) -> dict:
    """The co-variation settings a request names, checked, with defaults."""
    graph = str(body.get("graph") or "knn")
    if graph not in GRAPHS:
        raise DiffExpError("bad_graph", f"Unknown neighbourhood '{graph}'.")
    opts: dict = {"graph": graph}
    if graph == "knn":
        try:
            k = int(body.get("k") or DEFAULT_K)
        except (TypeError, ValueError):
            raise DiffExpError("bad_k", "k must be a whole number.")
        if not 1 <= k <= MAX_K:
            raise DiffExpError("bad_k", f"k must be between 1 and {MAX_K}.")
        opts["k"] = k
    else:
        kernel = str(body.get("kernel") or "gaussian")
        if kernel not in KERNELS:
            raise DiffExpError("bad_kernel", f"Unknown kernel '{kernel}'.")
        try:
            cutoff = float(body.get("cutoff", DEFAULT_CUTOFF))
            bw = body.get("bandwidth")
            bandwidth = None if bw in (None, "", 0) else float(bw)
        except (TypeError, ValueError):
            raise DiffExpError("bad_kernel", "bandwidth and cutoff must be numbers.")
        if not (math.isfinite(cutoff) and 0.0 <= cutoff < 1.0):
            raise DiffExpError("bad_kernel", "cutoff must be at least 0 and below 1.")
        if bandwidth is not None and not (math.isfinite(bandwidth) and bandwidth > 0):
            raise DiffExpError("bad_kernel", "bandwidth must be a positive number.")
        opts.update({"kernel": kernel, "cutoff": _sig(cutoff),
                     "bandwidth": None if bandwidth is None else _sig(bandwidth)})
    local = str(body.get("local") or "contribution")
    if local not in LOCAL_SCORES:
        raise DiffExpError("bad_local", f"Unknown local score '{local}'.")
    try:
        n_perms = int(body.get("n_perms") or 0)
        nz_prop = float(body.get("nz_prop") or 0.0)
    except (TypeError, ValueError):
        raise DiffExpError("bad_option", "n_perms and nz_prop must be numbers.")
    if not 0 <= n_perms <= MAX_PERMS:
        raise DiffExpError("bad_option", f"n_perms must be between 0 and {MAX_PERMS}.")
    if not (math.isfinite(nz_prop) and 0.0 <= nz_prop < 1.0):
        raise DiffExpError("bad_option", "nz_prop must be at least 0 and below 1.")
    opts.update({"local": local, "mask_negatives": body.get("mask_negatives") is True,
                 "n_perms": n_perms, "nz_prop": _sig(nz_prop)})
    return opts


def _graph_coords(dataset_dir: str, meta: dict, g: dict) -> np.ndarray:
    """The coordinates the neighbour graph was built on, one row per graph cell."""
    coords, _sect, _dims = _coords_and_sections(meta, _load_cells_bin(dataset_dir, meta))
    return coords[g["idx_all"]]


def _knn_weights(g: dict):
    """The kNN graph as a sparse matrix, row-standardised as moran.py builds it."""
    W = g.get("_lr_csr")
    if W is None:
        from scipy.sparse import csr_matrix
        n = g["n"]
        deg = g["mask"].sum(axis=1)
        W = csr_matrix((np.repeat(g["wrow"], deg),
                        (np.repeat(np.arange(n), deg), g["nbr"][g["mask"]])), shape=(n, n))
        g["_lr_csr"] = W
    return W


def _kernel_fn(d: np.ndarray, kernel: str, bandwidth: float) -> np.ndarray:
    """li.pp.spatial_neighbors' kernels, the same expressions."""
    if kernel == "gaussian":
        return np.exp(-(d ** 2.0) / (2.0 * bandwidth ** 2.0))
    if kernel == "misty_rbf":
        return np.exp(-(d ** 2.0) / (bandwidth ** 2.0))
    if kernel == "exponential":
        return np.exp(-d / bandwidth)
    w = 1.0 - d / bandwidth
    w[w < 0] = 0.0
    return w


def _kernel_reach(kernel: str, bandwidth: float, cutoff: float) -> float:
    """The distance at which the kernel falls to `cutoff`: no edge beyond it."""
    if cutoff <= 0.0:
        return math.inf
    if kernel == "gaussian":
        return bandwidth * math.sqrt(-2.0 * math.log(cutoff))
    if kernel == "misty_rbf":
        return bandwidth * math.sqrt(-math.log(cutoff))
    if kernel == "exponential":
        return -bandwidth * math.log(cutoff)
    return bandwidth * (1.0 - cutoff)


def _default_bandwidth(dataset_dir: str, meta: dict, g: dict, section_filter) -> float:
    """The distance within which a cell has BANDWIDTH_NEIGHBOURS other cells
    on average (li.pp.query_bandwidth's neighbour count), over a sample of at
    most 20,000 cells, within each cell's own section."""
    key = (dataset_dir, meta.get("n_cells"), _rows_of(meta), section_filter, g["n"])
    hit = _bandwidth_cache.get(key)
    if hit is not None:
        return hit
    from scipy.spatial import cKDTree
    coords = _graph_coords(dataset_dir, meta, g)
    rng = np.random.default_rng(0)
    sample = (np.sort(rng.choice(g["n"], 20000, replace=False))
              if g["n"] > 20000 else np.arange(g["n"]))
    near = []
    for s in range(g["n_sections"]):
        members = np.flatnonzero(g["sec"] == s)
        mine = sample[g["sec"][sample] == s]
        if members.size < 2 or mine.size == 0:
            continue
        kq = min(51, members.size)
        d, _ = cKDTree(coords[members]).query(coords[mine], k=kq, workers=-1)
        near.append(np.atleast_2d(d)[:, 1:].ravel())      # the cell itself first
    flat = np.sort(np.concatenate(near)) if near else np.zeros(0)
    want = BANDWIDTH_NEIGHBOURS * sample.size
    bw = float(flat[min(want, flat.size) - 1]) if flat.size else 1.0
    bw = _sig(float(f"{max(bw, 1e-9):.3g}"))
    return _remember(_bandwidth_cache, key, bw, 8)


def _kernel_weights(dataset_dir: str, meta: dict, g: dict, kernel: str,
                    bandwidth: float, cutoff: float, section_filter):
    """li.pp.spatial_neighbors(bandwidth, cutoff, max_neighbours=MAX_NEIGHBOURS,
    kernel, set_diag=False) as a sparse matrix over the graph's cells, built
    within each section (no edge joins two sections, as in the kNN graph)."""
    key = (dataset_dir, meta.get("n_cells"), _rows_of(meta), section_filter, g["n"],
           kernel, bandwidth, cutoff)
    hit = _kernel_cache.get(key)
    if hit is not None:
        return hit
    from scipy.sparse import csr_matrix
    from scipy.spatial import cKDTree
    coords = _graph_coords(dataset_dir, meta, g)
    n = g["n"]
    reach = _kernel_reach(kernel, bandwidth, cutoff)
    bound = reach * (1.0 + 1e-9) if math.isfinite(reach) else np.inf
    counts = np.zeros(n, dtype=np.int64)
    parts = []
    for s in range(g["n_sections"]):
        members = np.flatnonzero(g["sec"] == s)
        if members.size < 2:
            continue
        sub = coords[members]
        tree = cKDTree(sub)
        # The cell itself is one of the max_neighbours + 1 nearest, as in
        # LIANA+'s query; its weight is then dropped (set_diag=False).
        kq = min(MAX_NEIGHBOURS + 1, members.size)
        for a in range(0, members.size, _KERNEL_CHUNK):
            b = min(members.size, a + _KERNEL_CHUNK)
            d, j = tree.query(sub[a:b], k=kq, distance_upper_bound=bound, workers=-1)
            d = d.reshape(b - a, kq)
            j = j.reshape(b - a, kq)
            own = np.arange(a, b)[:, None]
            ok = np.isfinite(d) & (j < members.size) & (j != own)
            w = np.zeros_like(d)
            w[ok] = _kernel_fn(d[ok], kernel, bandwidth)
            ok &= w > cutoff
            per_row = ok.sum(axis=1)
            counts[members[a:b]] = per_row
            parts.append((members[a:b], per_row, members[j[ok]], w[ok]))
    nnz = int(counts.sum())
    if not nnz:
        raise DiffExpError(
            "empty_graph",
            "No two cells are close enough at this bandwidth and cutoff: raise "
            "the bandwidth or lower the cutoff.")
    # CSR assembled in place: each row's edges, nearest first, at the row's
    # offset. Rows within a chunk ascend, so one repeat places a chunk.
    indptr = np.zeros(n + 1, dtype=np.int64)
    np.cumsum(counts, out=indptr[1:])
    indices = np.empty(nnz, dtype=np.int32)
    data = np.empty(nnz, dtype=np.float64)
    for rows, per_row, cols, vals in parts:
        start = np.repeat(indptr[rows] - (np.cumsum(per_row) - per_row), per_row)
        dest = start + np.arange(per_row.sum())
        indices[dest] = cols
        data[dest] = vals
    W = csr_matrix((data, indices, indptr), shape=(n, n))
    return _remember(_kernel_cache, key, W, _KERNEL_CACHE_MAX)


def _pair_vectors_cached(dataset_dir: str, meta: dict, st: dict, g: dict,
                         ligand: str, receptor: str, section_filter):
    """_pair_vectors, kept for the pairs used most recently: every graph and
    every score of a pair read the same two vectors."""
    key = (dataset_dir, meta.get("n_cells"), _rows_of(meta), section_filter, g["n"],
           ligand, receptor)
    hit = _vec_cache.get(key)
    if hit is None:
        hit = _remember(_vec_cache, key,
                        _pair_vectors(dataset_dir, meta, st, g, ligand, receptor),
                        _VEC_CACHE_MAX)
    return hit


def _section_stats(g: dict, v: np.ndarray):
    """(centred v, per-cell population standard deviation): each cell's own
    section's when the graph has several sections, the whole graph's otherwise."""
    if g["n_sections"] > 1:
        S, sec, n_s = g["n_sections"], g["sec"], g["sec_n"]
        c = v - (np.bincount(sec, weights=v, minlength=S) / n_s)[sec]
        sd = np.sqrt(np.bincount(sec, weights=c * c, minlength=S) / n_s)[sec]
        return c, sd
    c = v - v.mean()
    return c, np.full(v.size, math.sqrt(float((c * c).mean())))


def _zscore(g: dict, v: np.ndarray) -> np.ndarray:
    """LIANA+'s _zscore: (v - mean) / population sd, clipped to +-10; NaN
    where the variable is constant."""
    c, sd = _section_stats(g, v)
    with np.errstate(invalid="ignore", divide="ignore"):
        z = c / sd
    return np.clip(z, -10.0, 10.0)


def _unit(g: dict, v: np.ndarray) -> np.ndarray:
    """v centred and scaled to unit norm, the global statistic's z (as _morans)."""
    v = _centred(g, v)
    d = float(np.sqrt((v * v).sum()))
    return v / d if d > 0 else v


def _weight_stats(W) -> dict:
    """li.mt.bivariate's normalisation for Moran's R, W * n / sum(W), as the
    scale `c` applied to products with W, and the row and column sums of the
    normalised weights that SpatialDM's variance reads. Kept per graph, so
    every pair and every score on it reuses them."""
    hit = _wstats_cache.get(id(W))
    if hit is not None and hit[0]() is W:
        return hit[1]
    import weakref
    from scipy.sparse import csr_matrix
    s = float(W.sum())
    c = W.shape[0] / s if s > 0 else 1.0
    sq = csr_matrix((W.data * W.data, W.indices, W.indptr), shape=W.shape)
    st = {"c": c,
          "rowsum": np.asarray(W.sum(axis=1)).ravel() * c,
          "colsum": np.asarray(W.sum(axis=0)).ravel() * c,
          "row_w2": np.asarray(sq.sum(axis=1)).ravel() * (c * c)}
    _remember(_wstats_cache, id(W), (weakref.ref(W), st), _KERNEL_CACHE_MAX + 2)
    return st


def _categories(g: dict, W, lig: np.ndarray, rec: np.ndarray) -> np.ndarray:
    """LIANA+'s local categories: the sign of each variable's spatial lag of
    its z-score; 1 = high-high, -1 = one high and one low, 0 = low-low or
    undefined (a lag of exactly zero, or a constant variable)."""
    def sign(v):
        lag = W @ _zscore(g, v)
        return np.where(lag > 0, 1.0, np.where(lag < 0, -1.0, np.nan))
    s = sign(lig) + sign(rec)
    return np.where(s == 2, 1, np.where(s == 0, -1, 0)).astype(np.int8)


def _row_midranks(V: np.ndarray, valid: np.ndarray) -> np.ndarray:
    """1-based ranks of each row's valid entries, ties averaged (scipy's
    'average' method, LIANA+'s _midranks); 0 where an entry is not valid."""
    m = V.shape[1]
    big = np.where(valid, V, np.inf)
    order = np.argsort(big, axis=1, kind="stable")
    s = np.take_along_axis(big, order, axis=1)
    pos = np.broadcast_to(np.arange(m), s.shape)
    first = np.ones(s.shape, dtype=bool)
    first[:, 1:] = s[:, 1:] != s[:, :-1]
    last = np.ones(s.shape, dtype=bool)
    last[:, :-1] = s[:, :-1] != s[:, 1:]
    start = np.maximum.accumulate(np.where(first, pos, 0), axis=1)
    end = np.minimum.accumulate(np.where(last, pos, m - 1)[:, ::-1], axis=1)[:, ::-1]
    ranks = np.empty(s.shape, dtype=np.float64)
    np.put_along_axis(ranks, order, 0.5 * (start + end) + 1.0, axis=1)
    return np.where(valid, ranks, 0.0)


def _masked_spearman(x: np.ndarray, y: np.ndarray, W) -> np.ndarray:
    """li.mt.bivariate's masked_spearman: per cell, the weighted Pearson
    correlation of the ranks WITHIN its neighbourhood (the cells it has a
    positive weight to). Same thresholds as LIANA+'s _wcorr."""
    n = W.shape[0]
    Wc = W.tocsr()
    deg = np.diff(Wc.indptr)
    m = int(deg.max()) if n else 0
    if m == 0:
        return np.zeros(n)
    pos = np.arange(Wc.indices.size) - np.repeat(Wc.indptr[:-1], deg)
    rows = np.repeat(np.arange(n), deg)
    nbr = np.zeros((n, m), dtype=np.int64)
    w = np.zeros((n, m), dtype=np.float64)
    nbr[rows, pos] = Wc.indices
    w[rows, pos] = Wc.data
    valid = w > 0
    rx = _row_midranks(x[nbr], valid)
    ry = _row_midranks(y[nbr], valid)
    w = np.where(valid, w, 0.0)
    wsum = w.sum(axis=1)
    wx, wy = (w * rx).sum(axis=1), (w * ry).sum(axis=1)
    num = wsum * (w * rx * ry).sum(axis=1) - wx * wy
    ss_x = wsum * (w * rx * rx).sum(axis=1)
    ss_y = wsum * (w * ry * ry).sum(axis=1)
    dx, dy = ss_x - wx ** 2, ss_y - wy ** 2
    ok = (dx > 1e-6 * ss_x) & (dy > 1e-6 * ss_y) & (num != 0)
    out = np.zeros(n)
    out[ok] = num[ok] / np.sqrt(dx[ok] * dy[ok])
    return np.clip(out, -1.0, 1.0)


def _local_score(name: str, g: dict, W, c: float, lig: np.ndarray, rec: np.ndarray) -> np.ndarray:
    """One per-cell map, x = ligand and y = receptor, as li.mt.bivariate
    computes it (`W` the graph's weights, `c` their Moran normalisation)."""
    x, y = lig, rec
    eps = float(np.finfo(np.float32).eps)
    if name == "contribution":
        return c * (_unit(g, y) * (W @ _unit(g, x)))
    if name == "morans":
        zx = np.nan_to_num(_zscore(g, x), nan=0.0)
        zy = np.nan_to_num(_zscore(g, y), nan=0.0)
        return c * (zx * (W @ zy) + zy * (W @ zx))
    if name == "cosine":
        return (W @ (x * y)) / np.sqrt((W @ (x * x)) * (W @ (y * y)) + eps)
    if name in ("pearson", "spearman"):
        if name == "spearman":
            from scipy.stats import rankdata
            x, y = rankdata(x), rankdata(y)
        ws = np.asarray(W.sum(axis=1)).ravel()
        wx, wy = W @ x, W @ y
        num = ws * (W @ (x * y)) - wx * wy
        ss_x, ss_y = ws * (W @ (x * x)), ws * (W @ (y * y))
        dx, dy = ss_x - wx ** 2, ss_y - wy ** 2
        dx[dx <= 1e-6 * ss_x] = 0.0
        dy[dy <= 1e-6 * ss_y] = 0.0
        den = np.sqrt(dx * dy)
        out = np.divide(num, den, out=np.zeros_like(num), where=den != 0)
        return np.clip(out, -1.0, 1.0)
    if name == "masked_spearman":
        return _masked_spearman(x, y, W)
    if name == "jaccard":
        bx, by = x > 0, y > 0
        return (W @ (bx & by).astype(np.float64)) / (W @ (bx | by).astype(np.float64) + eps)
    if name == "product":
        return (W @ x) * (W @ y)
    if name == "norm_product":
        a, b = W @ x, W @ y
        na, nb = float(np.abs(a).max()) or 1.0, float(np.abs(b).max()) or 1.0
        return (a / na) * (b / nb)
    raise DiffExpError("bad_local", f"Unknown local score '{name}'.")


def _covary_global(g: dict, W, wst: dict, lig: np.ndarray, rec: np.ndarray,
                   n_perms: int, one_sided: bool) -> dict:
    """Global Moran's R on the normalised weights, its SpatialDM z-score, and
    the p-value: analytical, or from `n_perms` permutations of the cells with
    LIANA+'s seed (within each section when the graph has several)."""
    from scipy.stats import norm
    n = g["n"]
    lz, rz = _unit(g, lig), _unit(g, rec)
    if not (np.any(lz) and np.any(rz)):
        raise DiffExpError(
            "constant_gene",
            "One side of this pair has the same value in every cell here, so "
            "there is no spatial pattern to measure.")
    c = wst["c"]
    R = c * float(rz @ (W @ lz))
    rowsum, colsum, row_w2 = wst["rowsum"], wst["colsum"], wst["row_w2"]
    if g["n_sections"] > 1:
        S, sec = g["n_sections"], g["sec"]
        a = np.sqrt(np.bincount(sec, weights=lz * lz, minlength=S)
                    * np.bincount(sec, weights=rz * rz, minlength=S))
        n_s = g["sec_n"]
        use = (n_s >= 2) & (a > 0)
        var_s = _spatialdm_var(n_s[use],
                               np.bincount(sec, weights=rowsum, minlength=S)[use],
                               np.bincount(sec, weights=row_w2, minlength=S)[use],
                               np.bincount(sec, weights=colsum * rowsum, minlength=S)[use])
        var = float((a[use] ** 2 * var_s).sum())
    else:
        var = float(_spatialdm_var(n, rowsum.sum(), row_w2.sum(), (colsum * rowsum).sum()))
    z = R / float(np.sqrt(max(var, 1e-300)))
    out = {"score": R, "z": float(z), "n_perms": int(n_perms)}
    if n_perms <= 0:
        out["pval"] = float(norm.sf(z) if one_sided else 2.0 * norm.sf(abs(z)))
        out["pval_method"] = "analytic"
        return out
    # The permutations are drawn in LIANA+'s order (permutation(n) is a
    # shuffle of arange(n)) and scored a block at a time on worker threads:
    # one pass over W serves every permutation in a block.
    from collections import deque
    from concurrent.futures import ThreadPoolExecutor
    rng = np.random.default_rng(PERM_SEED)
    groups = ([np.flatnonzero(g["sec"] == s) for s in range(g["n_sections"])]
              if g["n_sections"] > 1 else None)
    block = int(max(1, min(64, PERM_BLOCK_CELLS // max(1, n))))
    identity = np.arange(n)

    def draw(b):
        idx = np.empty((b, n), dtype=np.intp)
        for t in range(b):
            idx[t] = identity
            if groups is None:
                rng.shuffle(idx[t])
            else:
                for members in groups:
                    idx[t, members] = members[rng.permutation(members.size)]
        return idx

    def score(idx):
        cols = idx.T
        p = c * np.einsum("ij,ij->j", rz[cols], W @ lz[cols])
        return int(np.count_nonzero(R > p if one_sided else abs(R) > np.abs(p)))

    beat, done, pending = 0, 0, deque()
    with ThreadPoolExecutor(PERM_WORKERS) as pool:
        while done < n_perms:
            b = min(block, n_perms - done)
            pending.append(pool.submit(score, draw(b)))
            done += b
            if len(pending) >= PERM_WORKERS:
                beat += pending.popleft().result()
        beat += sum(f.result() for f in pending)
    out["pval"] = float(1.0 - beat / n_perms)
    out["pval_method"] = "permutation"
    return out


def _resolve_graph(dataset_dir: str, meta: dict, opts: dict, section_filter):
    """(graph for the cells, weight matrix, graph summary) for the options;
    fills a kernel's default bandwidth into `opts`."""
    k = opts["k"] if opts["graph"] == "knn" else DEFAULT_K
    g = _get_graph(dataset_dir, meta, k, section_filter)
    if opts["graph"] == "knn":
        W = _knn_weights(g)
    else:
        if opts.get("bandwidth") is None:
            opts["bandwidth"] = _default_bandwidth(dataset_dir, meta, g, section_filter)
        W = _kernel_weights(dataset_dir, meta, g, opts["kernel"], opts["bandwidth"],
                            opts["cutoff"], section_filter)
    return g, W


def _type_matrix(dataset_dir: str, meta: dict, g: dict, st: dict, W, c: float,
                 lig: np.ndarray, rec: np.ndarray) -> np.ndarray:
    """Sender x receiver: each edge's share of R, summed by the sender's
    (neighbour's) and the receiver's (cell's) type; the full matrix sums to R.
    Two sparse products, so no per-edge arrays are built."""
    from scipy.sparse import csr_matrix
    fields = _load_cells_bin(dataset_dir, meta)
    codes = np.asarray(fields[st["field"]], dtype=np.int64)[g["idx_all"]]
    K, n = len(st["levels"]), g["n"]
    lab = np.flatnonzero((codes >= 0) & (codes < K))
    lz, rz = _unit(g, lig), _unit(g, rec)

    def by_type(v):
        return csr_matrix((v[lab], (lab, codes[lab])), shape=(n, K))
    sent = W @ by_type(lz)          # each cell: its neighbours' ligand, by their type
    m = (sent.T @ by_type(rz)).tocoo()
    mat = np.zeros((K, K))
    np.add.at(mat, (m.row, m.col), m.data)
    return c * mat


def _covary_payload(dataset_dir: str, meta: dict, params: dict, g, W) -> dict:
    """The co-variation answer for one pair under the request's settings."""
    ligand, receptor = params["ligand"], params["receptor"]
    section_filter = params["section_filter"]
    st = _group_stats(dataset_dir, meta, g["idx_all"], params.get("field"))
    lig, rec = _pair_vectors_cached(dataset_dir, meta, st, g, ligand, receptor, section_filter)
    n = g["n"]
    props = {"ligand": float((lig > 0).mean()) if n else 0.0,
             "receptor": float((rec > 0).mean()) if n else 0.0}
    nz = params["nz_prop"]
    if nz > 0 and (props["ligand"] < nz or props["receptor"] < nz):
        low = "ligand" if props["ligand"] < nz else "receptor"
        raise DiffExpError(
            "below_nz_prop",
            f"The {low} is non-zero in {props[low] * 100:.1f}% of the cells, "
            f"below the {nz * 100:g}% minimum set for scoring.")
    wst = _weight_stats(W)
    gkey = (dataset_dir, meta.get("n_cells"), _rows_of(meta), section_filter, ligand, receptor,
            params["graph"], params.get("k"), params.get("kernel"),
            params.get("bandwidth"), params.get("cutoff"))
    one_sided = params["mask_negatives"]
    hit = _global_cache.get(gkey + (params["n_perms"], one_sided))
    glob = hit if hit is not None else _remember(
        _global_cache, gkey + (params["n_perms"], one_sided),
        _covary_global(g, W, wst, lig, rec, params["n_perms"], one_sided), _GLOBAL_CACHE_MAX)

    levels = st["levels"]
    K = len(levels)
    # What every score of this pair on this graph shares: the categories and
    # the sender x receiver matrix.
    pkey = gkey + (st["field"],)
    shared = _pair_cache.get(pkey)
    if shared is None:
        shared = _remember(_pair_cache, pkey, {
            "cats": _categories(g, W, lig, rec),
            "mat": _type_matrix(dataset_dir, meta, g, st, W, wst["c"], lig, rec),
        }, _PAIR_CACHE_MAX)
    cats, mat = shared["cats"], shared["mat"]
    local = _local_score(params["local"], g, W, wst["c"], lig, rec)
    if params["mask_negatives"]:
        local = np.where(cats != 1, 0.0, local)
    order = _drawn_types(mat, np.flatnonzero(st["counts"] >= MIN_TYPE_CELLS))

    n_all = int(g["n_all"])
    values = np.full(n_all, np.nan, dtype=np.float32)
    loc32 = local.astype(np.float32)
    values[g["idx_all"]] = np.where(np.isfinite(loc32), loc32, np.nan)
    cats_all = np.full(n_all, NO_CATEGORY, dtype=np.int8)
    cats_all[g["idx_all"]] = cats
    label, signed, bounds = LOCAL_SCORES[params["local"]]
    summary = {
        "n_cells": int(n),
        **_section_ids(meta),
        "units": (meta.get("spatial") or {}).get("units") or "px",
        "graph": params["graph"],
        "mean_neighbours": round(float(W.nnz) / max(1, n), 2),
        "local": params["local"], "local_label": label,
        "mask_negatives": params["mask_negatives"],
        "nz_prop": params["nz_prop"], "props": {k_: round(v, 4) for k_, v in props.items()},
        "score": round(float(glob["score"]), 6),
        "z": round(float(glob["z"]), 3),
        "pval": glob["pval"], "pval_method": glob["pval_method"], "n_perms": glob["n_perms"],
        "categories": {"high_high": int((cats == 1).sum()), "mixed": int((cats == -1).sum()),
                       "low_low": int((cats == 0).sum())},
    }
    if params["graph"] == "knn":
        summary["k"] = params["k"]
    else:
        summary.update({"kernel": params["kernel"], "bandwidth": params["bandwidth"],
                        "cutoff": params["cutoff"]})
    # The kernel's default bandwidth, so a client can offer it before the
    # user moves the slider (cached; a kNN request pays for it once).
    summary["default_bandwidth"] = _default_bandwidth(dataset_dir, meta, g, section_filter)
    return {
        "status": "ok",
        "ligand": ligand, "receptor": receptor, "statistic": "morans",
        "params": params,
        "summary": summary,
        "scale": {"signed": signed, "bounds": list(bounds) if bounds else None},
        "matrix": {
            "field": st["field"],
            "label": "Contribution to Moran's R",
            "cell_types": [levels[i] for i in order],
            "values": mat[np.ix_(order, order)].tolist(),
        },
        "cells": {"n": n_all, "values_b64": _b64(values, "<f4"),
                  "cats_b64": _b64(cats_all, "<i1"), "no_category": NO_CATEGORY},
        "cached": False,
    }


def _exposure(g: dict, coords: np.ndarray, lig: np.ndarray, rec: np.ndarray,
              thresh: float) -> dict:
    """Distance from every cell to the nearest ligand+ cell of its own
    section, and which one.

    The exposure metric, WITHOUT a radius: the radius is only ever a
    threshold over `dist` (see the module docstring), applied later by
    _exposure_at here or by the client while it scrubs. Cells with no
    eligible source get inf and are reported as misses rather than dropped.

    One tree per section of the graph (`g["sec"]`; one section when the graph
    names none), as moran._build_graph builds the neighbour graph: a ligand+
    cell of another section is another specimen, however close the layout
    draws it, so a cell's distance never depends on which other sections are
    read with it.
    """
    try:
        from scipy.spatial import cKDTree
    except ImportError:
        raise DiffExpError("no_scipy", "scipy is required for spatial analysis.")
    n = g["n"]
    is_lig = lig > thresh
    lig_pos = np.flatnonzero(is_lig)
    rec_pos = np.flatnonzero(rec > thresh)
    if lig_pos.size == 0 or rec_pos.size == 0:
        raise DiffExpError(
            "no_positive_cells",
            "No cell expresses one side of this pair here, so there is no "
            "exposure to measure.")
    sec = g.get("sec")
    groups = ([np.arange(n)] if sec is None
              else [np.flatnonzero(sec == s) for s in range(int(g["n_sections"]))])
    dist = np.full(n, np.inf)
    source = np.zeros(n, dtype=np.int64)       # read only where dist is finite
    for members in groups:
        lp = members[is_lig[members]]
        if not lp.size:
            continue                             # no source in this section
        tree = cKDTree(coords[lp])
        k = 2 if lp.size > 1 else 1
        d, nn = tree.query(coords[members], k=k, workers=-1)
        if k == 1:
            d, nn = d[:, None], nn[:, None]
        # A ligand+ cell must not find ITSELF at distance zero.
        is_self = lp[nn[:, 0]] == members
        if k == 1:
            dist[members] = np.where(is_self, np.inf, d[:, 0])
            src = nn[:, 0]
        else:
            dist[members] = np.where(is_self, d[:, 1], d[:, 0])
            src = np.where(is_self, nn[:, 1], nn[:, 0])
        source[members] = lp[src]
    # float32 is what travels to the client, so it is what every threshold
    # and the median are taken over -- server and client then agree exactly.
    d32 = dist.astype(np.float32)
    finite = d32[rec_pos][np.isfinite(d32[rec_pos])].astype(np.float64)
    return {"statistic": "exposure", "z": None, "pval": None,
            "median_dist": float(np.median(finite)) if finite.size else None,
            "n_receptor_pos": int(rec_pos.size), "n_ligand_pos": int(lig_pos.size),
            "n_with_source": int(finite.size),
            "d32": d32, "source": source, "rec_pos": rec_pos}


def _exposure_at(d32: np.ndarray, source: np.ndarray, recv: np.ndarray,
                 K: int, radius: float) -> dict:
    """The radius-dependent numbers, from the radius-free evidence.

    All three arrays are indexed by the FULL dataset: `d32` is the float32
    nearest-source distance (NaN where the cell is not a receptor+ cell of the
    graph, +inf where it has no source), `source` the uint16 category code of
    that source (NO_SOURCE where there is none or it is unlabelled) and `recv`
    the receiver's own category code. This is the reference implementation of
    what frontend/js/scaleScrub.js does per frame; tests hold the two equal.
    """
    rec = ~np.isnan(d32)
    n_rec = int(rec.sum())
    # float32 promoted to float64 against the float64 radius — what JS does.
    within = np.isfinite(d32) & (d32.astype(np.float64) <= radius)
    n_reached = int(within.sum())
    hit = np.flatnonzero(within)
    src = source[hit].astype(np.int64)
    dst = np.asarray(recv[hit], dtype=np.int64)
    # Of the receptor+ cells of type b that are within reach, which type is
    # the ligand source? Rows sum to the count reached; an unlabelled cell on
    # either end cannot be placed in the K x K radix and is left out of the
    # matrix (it still counts towards the share).
    lab = (src < K) & (dst >= 0) & (dst < K)
    mat = np.bincount(src[lab] * K + dst[lab],
                      minlength=K * K).reshape(K, K).astype(np.float64)
    return {"score": (n_reached / n_rec) if n_rec else 0.0,
            "n_reached": n_reached, "n_receptor_pos": n_rec, "matrix": mat}


def _drawn_types(mat: np.ndarray, eligible: np.ndarray) -> np.ndarray:
    """Only the populations worth drawing, ordered by their share of the signal.

    `eligible` are the types with at least MIN_TYPE_CELLS cells; of those the
    MAX_CELL_TYPES with the most weight (row + column magnitude) are kept, in
    level order."""
    kt = np.asarray(eligible, dtype=np.int64)
    sub = np.abs(mat[np.ix_(kt, kt)])
    weight = sub.sum(axis=1) + sub.sum(axis=0)
    # numpy's default sort kind: which of several equal-weight types
    # survives the cut depends on it, so it must stay the same.
    order = kt[np.argsort(-weight)][:MAX_CELL_TYPES]
    return np.sort(order)


def _radius_of(body: dict) -> float:
    # Absent, null or 0 fall back to the default; anything else must be a
    # positive finite number rather than a silent default.
    raw = body.get("radius")
    try:
        radius = float(raw or DEFAULT_RADIUS_PX)
    except (TypeError, ValueError):
        raise DiffExpError("bad_radius", f"radius must be a number, got {raw!r}.")
    if not math.isfinite(radius) or radius <= 0:
        raise DiffExpError("bad_radius", "radius must be a positive number.")
    return radius


def lr_score(dataset_dir: str, body: dict) -> dict:
    # The cells of the request's view: on an atlas the shown sections, every
    # row of each (moran._scope), whatever level of detail the browser draws.
    meta, rows_key = _scope(dataset_dir, body)
    # Where the browser's cells sit among those rows, checked before any
    # computing or cache I/O, so a request that cannot be painted leaves
    # nothing behind.
    view = _view_index(meta, body)
    ligand = str(body.get("ligand") or "").strip()
    receptor = str(body.get("receptor") or "").strip()
    if not ligand or not receptor:
        raise DiffExpError("no_pair", "Choose a ligand-receptor pair first.")
    statistic = str(body.get("statistic") or "morans")
    if statistic not in STATISTICS:
        raise DiffExpError("bad_statistic",
                           f"Unknown statistic '{statistic}'.")
    section_filter = _norm_section(body)

    params = {"ligand": ligand, "receptor": receptor, "statistic": statistic,
              "section_filter": section_filter,
              "version": LR_CACHE_VERSION}
    if rows_key:
        params["rows"] = rows_key        # an atlas: the rows read
    field = _cell_type_grouping(body)
    if field:
        params["field"] = field
    radius = None
    if statistic == "exposure":
        # `thresh` decides who is a receptor+/ligand+ cell, so it shapes the
        # evidence and is keyed. The RADIUS is not: it is a threshold applied
        # to the cached distances (see _exposure_view), so every radius shares
        # one file. Keying Moran's R on either would fragment the cache across
        # requests that are provably identical.
        params["k"] = int(body.get("k") or DEFAULT_K)
        try:
            thresh = float(body.get("thresh") or 0.0)
        except (TypeError, ValueError):
            raise DiffExpError("bad_thresh", "thresh must be a number.")
        if not (math.isfinite(thresh) and thresh >= 0.0):
            raise DiffExpError("bad_thresh", "thresh must be zero or a positive number.")
        params["thresh"] = thresh
        radius = _radius_of(body)
    else:
        opts = _covary_options(body)
        if opts["graph"] == "kernel" and opts.get("bandwidth") is None:
            # Resolved before the key, so the file names the bandwidth used.
            g0 = _get_graph(dataset_dir, meta, DEFAULT_K, section_filter)
            opts["bandwidth"] = _default_bandwidth(dataset_dir, meta, g0, section_filter)
        params.update(opts)
    cache_path = _cache_file(dataset_dir, f"score_{_hash(params)}.json")
    result = _read_cache(cache_path)
    if result is None:
        if statistic == "morans":
            g, W = _resolve_graph(dataset_dir, meta, dict(params), section_filter)
            result = _covary_payload(dataset_dir, meta, params, g, W)
        else:
            result = _score_evidence(dataset_dir, meta, params)
        _write_cache(cache_path, result)
        _prune_score_cache(dataset_dir)
    if statistic == "exposure":
        result = _exposure_view(dataset_dir, meta, result, radius)
    if view is not None:
        result = _with_view(dataset_dir, meta, result, view)
    return result


def _view_index(meta: dict, body: dict) -> Optional[np.ndarray]:
    """On an atlas drawn at less than full detail: for each cell the browser
    draws (`body["atlas_composition"]`, its sections, order and row counts),
    its position among the rows a statistic reads (`meta["_composition"]`).
    None when the two are the same cells in the same order: outside an atlas,
    or with every row of each shown section drawn."""
    loaded = body.get("atlas_composition")
    full = meta.get("_composition") if meta.get("atlas") else None
    if not loaded or not full:
        return None
    if [int(c.get("count") or 0) for c in loaded] == [int(c["count"]) for c in full]:
        return None
    from backend.atlas import loaded_to_full_indices
    n_view = int(sum(int(c.get("count") or 0) for c in loaded))
    return loaded_to_full_indices(np.arange(n_view), loaded, full)


def _with_view(dataset_dir: str, meta: dict, result: dict,
               view: np.ndarray) -> dict:
    """The payload with the browser's view of its per-cell arrays (module
    docstring): `view_b64`, and for exposure every cell's own code in the
    proximity field, which the browser holds only for the cells it draws."""
    cells = dict(result["cells"])
    cells["view_b64"] = _b64(view, "<u4")
    cells["n_view"] = int(view.size)
    if result.get("statistic") == "exposure":
        prox = result["proximity"]
        codes = np.asarray(_load_cells_bin(dataset_dir, meta)[prox["field"]], dtype=np.int64)
        K = len(prox["levels"])
        cells["recv_b64"] = _b64(np.where((codes >= 0) & (codes < K), codes, NO_SOURCE), "<u2")
    out = dict(result)
    out["cells"] = cells
    return out


def _score_evidence(dataset_dir: str, meta: dict, params: dict) -> dict:
    """Exposure's evidence for one pair: everything that does not depend on a
    radius -- the per-cell nearest-source distance and source code, plus which
    populations are worth drawing; the numbers AT a radius are added by
    _exposure_view per request. (Co-variation: _covary_payload.)
    """
    ligand, receptor = params["ligand"], params["receptor"]
    statistic, k = params["statistic"], params["k"]
    g = _get_graph(dataset_dir, meta, k, params["section_filter"])
    st = _group_stats(dataset_dir, meta, g["idx_all"], params.get("field"))
    lig, rec = _pair_vectors(dataset_dir, meta, st, g, ligand, receptor)

    fields = _load_cells_bin(dataset_dir, meta)
    codes = np.asarray(fields[st["field"]], dtype=np.int64)[g["idx_all"]]
    levels = st["levels"]
    K = len(levels)
    n_all = int(g["n_all"])
    # The matrix below packs (sender, receiver) as `a * K + b` and
    # reshapes a K*K bincount. An unlabelled cell's sentinel would blow that
    # radix apart (65535 * K + 65535 with minlength=K*K -> reshape error), so
    # mark those cells and exclude every edge that touches one.
    labelled = (codes >= 0) & (codes < K)
    codes = np.where(labelled, codes, 0)
    counts = st["counts"]
    eligible = np.flatnonzero(counts >= MIN_TYPE_CELLS)
    summary = {"n_cells": int(g["n"]), "k": k, **_section_ids(meta),
               "units": (meta.get("spatial") or {}).get("units") or "px"}

    parts = [np.asarray(fields["x"], dtype=np.float64),
             np.asarray(fields["y"], dtype=np.float64)]
    if (meta.get("spatial") or {}).get("mode") == "3d" and "z" in fields:
        parts.append(np.asarray(fields["z"], dtype=np.float64))
    coords = np.stack(parts, axis=1)[g["idx_all"]]
    res = _exposure(g, coords, lig, rec, params["thresh"])
    rec_pos = res["rec_pos"]
    # Non-receivers are context, not evidence of exposure: NaN. A receiver
    # with no source keeps +inf, so "unreachable" and "not a receiver" stay
    # two different claims on the wire.
    dist = np.full(n_all, np.nan, dtype=np.float32)
    dist[g["idx_all"][rec_pos]] = res["d32"][rec_pos]
    source = np.full(n_all, NO_SOURCE, dtype=np.uint16)
    has = np.isfinite(res["d32"][rec_pos])
    src_local = res["source"][rec_pos[has]]
    src_code = np.where(labelled[src_local], codes[src_local], NO_SOURCE)
    source[g["idx_all"][rec_pos[has]]] = src_code.astype(np.uint16)
    summary.update({
        "median_dist": res["median_dist"],
        "n_ligand_pos": res["n_ligand_pos"],
        "n_receptor_pos": res["n_receptor_pos"],
        "n_with_source": res["n_with_source"],
    })
    return {
        "status": "ok",
        "ligand": ligand, "receptor": receptor, "statistic": statistic,
        "params": params,
        "summary": summary,
        # Radius-free description of the evidence below. `eligible` are the
        # populations with >= MIN_TYPE_CELLS cells, i.e. the ones a matrix
        # may draw; `field` names the categorical column the codes index.
        "proximity": {
            "field": st["field"],
            "levels": list(levels),
            "eligible": [int(i) for i in eligible],
            "max_types": MAX_CELL_TYPES,
            "no_source": NO_SOURCE,
            "label": "Reached receptor+ cells",
        },
        "cells": {"n": n_all,
                  "values_b64": _b64(dist, "<f4"),
                  "source_b64": _b64(source, "<u2")},
        "cached": False,
    }


def _exposure_view(dataset_dir: str, meta: dict, evidence: dict,
                   radius: float) -> dict:
    """The exposure payload at one radius: the evidence, plus the share, the
    count reached and the sender x receiver matrix AT `radius`.

    Runs on every request, cache hit or not — which is what lets the cache
    key drop the radius. Kept for callers that ask for one radius (the
    Assistant, scripts); the browser derives the same numbers itself for
    every radius while the slider moves.
    """
    prox = evidence["proximity"]
    cells = evidence["cells"]
    d32 = _unb64(cells["values_b64"], "<f4")
    source = _unb64(cells["source_b64"], "<u2")
    fields = _load_cells_bin(dataset_dir, meta)
    recv = np.asarray(fields[prox["field"]])
    K = len(prox["levels"])
    eligible = np.asarray(prox["eligible"], dtype=np.int64)
    at = _exposure_at(d32, source, recv, K, radius)
    order = _drawn_types(at["matrix"], eligible)
    out = dict(evidence)
    out["summary"] = {**evidence["summary"],
                      "score": round(float(at["score"]), 6),
                      "z": None, "pval": None,
                      "radius": radius, "n_reached": at["n_reached"]}
    out["matrix"] = {
        "field": prox["field"],
        "label": prox.get("label") or "Reached receptor+ cells",
        "cell_types": [prox["levels"][i] for i in order],
        "values": at["matrix"][np.ix_(order, order)].tolist(),
    }
    return out
