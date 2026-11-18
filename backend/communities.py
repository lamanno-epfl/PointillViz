"""UMAP Communities — exploratory HDBSCAN groups over a STORED 2D embedding.

Contract
--------
POST /api/communities
    {dataset, embedding, detail: "coarse"|"medium"|"fine", atlas_composition?}
  -> {status: "ok", key, n_cells, n_valid, n_missing, n_communities,
      n_unassigned, frac_unassigned, detail, method, method_label, params,
      elapsed_s, cached, communities: [{id, label, n_cells, frac}, ...],
      labels_b64: base64(int32[n_cells]),
      confidence_b64: base64(float32[n_cells])}

GET /api/communities/job?id=…
  -> {status:"running", pct, msg} | {status:"done"} | {status:"error", error}
  The job record never carries the payload; on "done" the client re-POSTs
  /api/communities and is answered from the cache. Exactly the same split
  /api/qc/compute + /api/qc/job uses, and for the same reason: one
  representation of the result, not two.

POST /api/community_diffexp
    {dataset, key, community, atlas_composition?}
  -> the SAME payload shape /api/diffexp returns, with group A named
     "Community N" and group B "All other cells".

POST /api/community_diffexp_values
    {dataset, key, community, genes: [...]}
  -> the SAME payload shape /api/diffexp_values returns.

Why HDBSCAN over the UMAP, and NOT Leiden
-----------------------------------------
Leiden is the established community detection for single-cell data, but it
needs a k-nearest-neighbour GRAPH built in a high-dimensional expression or PCA
space. PointillViz stores neither: a converted dataset carries raw counts
(gene_counts.bin), the per-cell columns (cells.bin) and whatever 2D embeddings
the ingest was given — no PCA, no neighbour graph. Rebuilding one would mean
loading the whole expression matrix, choosing an HVG set, fitting a PCA and a
kNN graph per request; that is a different feature, not this one.

What IS on disk is the 2D embedding the user is already looking at. HDBSCAN is
density-based, needs no cluster count, marks low-density points as noise rather
than forcing them into a group, and reports a per-point membership strength —
all of which suit "find the visible blobs in this scatter plot". So this reads
exactly the geometry on screen and says so in the UI.

That is also its limit, stated here because the UI must not overstate it: these
are groups in a 2D PROJECTION. UMAP distorts density and can split or merge
populations that a graph in the full space would not. They are an exploratory
handle on the plot, never validated cell types and never Leiden communities.

Method
------
`sklearn.cluster.HDBSCAN` (scikit-learn >= 1.3, where it was added), Euclidean,
over the finite coordinates of the selected embedding. Never re-fitted, never a
new UMAP: the stored coordinates are read and clustered as they are.

The three detail presets map to HDBSCAN parameters as a FRACTION of the number
of valid cells, not as fixed cell counts — a min_cluster_size that finds a
few blobs in thousands of cells finds hundreds in millions. See PRESETS.

Labels and confidence
---------------------
Both arrays are indexed by the CANONICAL 0-based PointillViz cell index and are
as long as the dataset, so no second cell universe exists anywhere:

    labels[i] >= 0   community id (0-based, re-numbered by descending size)
    labels[i] == -1  HDBSCAN noise — "Unassigned"
    labels[i] == -2  no finite coordinate in this embedding — "Missing
                     embedding". Deliberately distinct from -1: a cell the
                     embedding never placed was not judged by HDBSCAN at all.
    confidence[i]    HDBSCAN membership probability in [0,1]; 0.0 for noise,
                     NaN for a missing coordinate.

Community ids are re-numbered by descending size (ties broken by the smallest
member's cell index), so the same clustering always produces the same ids and
therefore the same colours.

Caching
-------
`datasets/<name>/community_cache/<key>.json` (summary) plus `<key>.bin` (the
two arrays back to back), the same per-dataset cache-directory pattern
de_cache / coloc_cache / moran_cache use. The key is a sha1 over dataset
identity, embedding name, the embedding file's FINGERPRINT (size + mtime, or
the per-section composition for an atlas), the detail preset and
CACHE_VERSION — so re-opening the tab, switching to the tissue and back, or
asking again for the same preset all hit the cache, while an edited embedding
or a bumped algorithm never can.

The preset stands in for the resolved HDBSCAN parameters, which is not a
weaker key: the parameters are a pure function of (preset, number of valid
cells) and that count is a pure function of the fingerprinted file. Keying on
the preset is what lets a cache LOOKUP stat two files instead of parsing a
whole embedding CSV first. The one thing it does not cover is a change to
PRESETS or resolve_params itself — bump CACHE_VERSION for those.
"""

from __future__ import annotations

import base64
import hashlib
import json
import os
import re
import time

import numpy as np

from backend.diffexp import (
    DiffExpError, MIN_GROUP_CELLS, _load_cells_bin, _load_meta,
    _total_counts, compute_diffexp, compute_diffexp_values,
)

# ---------------------------------------------------------------------------
# Constants. Every magic number the result depends on lives here.
# ---------------------------------------------------------------------------
CACHE_VERSION = 1          # bump when the numbers a cache entry holds change

# scikit-learn gained sklearn.cluster.HDBSCAN in 1.3. Below that the import
# succeeds for everything else in the package and fails only here, so the
# version is checked explicitly rather than left to an ImportError.
SKLEARN_MIN_VERSION = (1, 3)
SKLEARN_MIN_VERSION_STR = "1.3"

# Refusal ceiling. HDBSCAN builds a minimum spanning tree over the points; at
# a million 2D points that is minutes and gigabytes. A dataset above this gets
# an honest refusal rather than a server that stops answering.
MAX_EMBEDDING_CELLS = 1_000_000
# Below this there is no density structure to find and every point would be
# noise. HDBSCAN itself needs min_cluster_size >= 2.
MIN_EMBEDDING_CELLS = 20

# Detail presets. `frac` is the share of VALID cells one community must reach
# to be a community at all, which is what makes the presets transfer across
# dataset sizes; `floor`/`cap` keep that share sane at the extremes. `samples`
# is min_samples as a share of min_cluster_size — the conservativeness knob:
# higher means more points declared noise and tighter cores. `method` is
# HDBSCAN's own cluster_selection_method, and "leaf" is the canonical way to
# ask for the small leaves of the condensed tree instead of the most stable
# (excess-of-mass) cut, which is exactly what "Fine" means.
PRESETS = {
    "coarse": {"frac": 0.02,    "floor": 50, "samples": 0.25, "method": "eom",
               "label": "Coarse"},
    "medium": {"frac": 0.005,   "floor": 25, "samples": 0.10, "method": "eom",
               "label": "Medium"},
    "fine":   {"frac": 0.00125, "floor": 10, "samples": 0.05, "method": "leaf",
               "label": "Fine"},
}
DEFAULT_DETAIL = "medium"
MIN_CLUSTER_SIZE_CAP = 20_000   # a community is a population, not a continent
MIN_SAMPLES_CAP = 50            # beyond this HDBSCAN only adds noise, slowly

LABEL_NOISE = -1                # HDBSCAN noise -> "Unassigned"
LABEL_MISSING = -2              # no coordinate in this embedding


def _safe_name(s: str) -> str:
    """Same transform convert.py applies when it writes embedding_<safe>.csv,
    and the same one viewer.js applies when it fetches one."""
    return re.sub(r"[^A-Za-z0-9_.-]+", "_", s)


# ---------------------------------------------------------------------------
# Dependency probe.
# ---------------------------------------------------------------------------
def hdbscan_available() -> tuple[bool, str]:
    """(available, explanation). Never raises — this is the check the endpoint
    turns into a 503 with something a user can act on."""
    try:
        import sklearn
    except ImportError:
        return False, (
            "UMAP Communities needs scikit-learn "
            f"{SKLEARN_MIN_VERSION_STR} or newer, which is not installed in "
            "this server's Python environment. Install it "
            f"(pip install 'scikit-learn>={SKLEARN_MIN_VERSION_STR}') and "
            "restart the server.")
    raw = getattr(sklearn, "__version__", "0")
    try:
        parts = tuple(int(p) for p in raw.split(".")[:2])
    except ValueError:
        parts = (0, 0)
    if parts < SKLEARN_MIN_VERSION:
        return False, (
            f"UMAP Communities needs scikit-learn {SKLEARN_MIN_VERSION_STR} "
            f"or newer (sklearn.cluster.HDBSCAN was added in "
            f"{SKLEARN_MIN_VERSION_STR}); this environment has {raw}. "
            f"Upgrade it (pip install -U 'scikit-learn>="
            f"{SKLEARN_MIN_VERSION_STR}') and restart the server.")
    try:
        from sklearn.cluster import HDBSCAN            # noqa: F401
    except ImportError as exc:
        return False, (
            f"scikit-learn {raw} is installed but sklearn.cluster.HDBSCAN "
            f"could not be imported ({exc}).")
    return True, ""


# ---------------------------------------------------------------------------
# Embedding access. The ONE place coordinates are read; it mirrors what
# viewer.js's fetchEmbedding / ATLAS.fetchEmbedding read in the browser, so the
# server and the plot cluster the same numbers in the same row order.
# ---------------------------------------------------------------------------
def _embedding_entry(meta: dict, name: str) -> dict:
    for e in (meta.get("embeddings") or []):
        if e.get("name") == name:
            return e
    raise DiffExpError(
        "unknown_embedding",
        f"{name!r} is not a stored embedding of this dataset.")


def _fingerprint_plain(dataset_dir: str, name: str) -> tuple[str, list]:
    """(path, fingerprint) for a non-atlas embedding CSV."""
    path = os.path.join(dataset_dir, f"embedding_{_safe_name(name)}.csv")
    try:
        st = os.stat(path)
    except OSError:
        raise DiffExpError(
            "missing_embedding_file",
            f"The stored coordinates for {name!r} are missing from this "
            "dataset on disk.")
    return path, [int(st.st_size), int(st.st_mtime_ns)]


def _read_embedding_plain(path: str, n_cells: int) -> np.ndarray:
    """float64 (n_cells, 2); rows without two finite numbers are NaN.

    Deliberately tolerant in exactly the ways viewer.js is: an optional header
    line, short files, and unparseable rows all become missing coordinates
    rather than an error, so the two sides agree on which cells the embedding
    placed.
    """
    xy = np.full((n_cells, 2), np.nan, dtype=np.float64)
    with open(path, "r") as f:
        first = f.readline()
        # A leading letter means a header row — the same test viewer.js makes.
        if not re.match(r"^\s*[A-Za-z]", first or ""):
            f.seek(0)
        for i, line in enumerate(f):
            if i >= n_cells:
                break
            parts = line.split(",", 2)
            if len(parts) < 2:
                continue
            try:
                x = float(parts[0])
                y = float(parts[1])
            except ValueError:
                continue
            if np.isfinite(x) and np.isfinite(y):
                xy[i, 0] = x
                xy[i, 1] = y
    return xy


def _atlas_slices(meta: dict, body: dict):
    """The composition this request's cell index space is built from."""
    comp = meta.get("_composition") or body.get("atlas_composition")
    if not comp:
        from backend.atlas import default_composition
        comp = default_composition(meta)
    return comp


def _read_embedding_atlas(dataset_dir: str, meta: dict, entry: dict,
                          comp: list) -> tuple[np.ndarray, list]:
    """Concatenated shard coordinates in composition order, plus fingerprint.

    Mirrors backend/atlas.py::compose_cells and the browser's
    ATLAS.fetchEmbedding: each shard contributes the FIRST `count` rows of its
    interleaved f32 embedding_<safe>.bin, in composition order. Any other
    ordering would silently re-map every cell index.
    """
    fname = entry.get("file") or f"embedding_{_safe_name(entry['name'])}.bin"
    parts = []
    fingerprint = []
    for c in comp:
        sid = c["section_id"]
        path = os.path.join(dataset_dir, "sections", _safe_name(sid), fname)
        try:
            st = os.stat(path)
        except OSError:
            raise DiffExpError(
                "missing_embedding_file",
                f"Atlas section {sid!r} has no stored coordinates for "
                f"{entry['name']!r}.")
        on_disk = int(st.st_size) // 8                     # two f32 per cell
        count = int(c.get("count") or on_disk)
        count = max(0, min(count, on_disk))
        arr = np.memmap(path, dtype="<f4", mode="r",
                        shape=(on_disk, 2))[:count]
        parts.append(np.asarray(arr, dtype=np.float64))
        fingerprint.append([sid, count, int(st.st_size), int(st.st_mtime_ns)])
    xy = (np.concatenate(parts, axis=0) if parts
          else np.zeros((0, 2), dtype=np.float64))
    return xy, fingerprint


def _load_embedding(dataset_dir: str, meta: dict, name: str,
                    body: dict) -> np.ndarray:
    """Coordinates float64[n_cells, 2] for the request's index space."""
    entry = _embedding_entry(meta, name)
    n_cells = int(meta["n_cells"])
    if meta.get("atlas"):
        comp = _atlas_slices(meta, body)
        xy, _fp = _read_embedding_atlas(dataset_dir, meta, entry, comp)
        if xy.shape[0] < n_cells:                    # short shard -> missing
            pad = np.full((n_cells - xy.shape[0], 2), np.nan)
            xy = np.concatenate([xy, pad], axis=0)
        return xy[:n_cells]
    path, _fp = _fingerprint_plain(dataset_dir, name)
    return _read_embedding_plain(path, n_cells)


def _fingerprint(dataset_dir: str, meta: dict, name: str, body: dict) -> list:
    """What identifies the coordinate SOURCE, without reading the coordinates.

    Deliberately stat-only. The cache key is derived from this, and a key that
    required parsing the whole CSV would make every cache LOOKUP cost most of
    what it was meant to save.
    """
    if meta.get("atlas"):
        entry = _embedding_entry(meta, name)
        fname = entry.get("file") or f"embedding_{_safe_name(entry['name'])}.bin"
        fp = []
        for c in _atlas_slices(meta, body):
            sid = c["section_id"]
            path = os.path.join(dataset_dir, "sections", _safe_name(sid), fname)
            try:
                st = os.stat(path)
            except OSError:
                raise DiffExpError(
                    "missing_embedding_file",
                    f"Atlas section {sid!r} has no stored coordinates for "
                    f"{entry['name']!r}.")
            on_disk = int(st.st_size) // 8
            count = max(0, min(int(c.get("count") or on_disk), on_disk))
            fp.append([sid, count, int(st.st_size), int(st.st_mtime_ns)])
        return fp
    _path, fp = _fingerprint_plain(dataset_dir, name)
    return fp


# ---------------------------------------------------------------------------
# Presets -> HDBSCAN parameters.
# ---------------------------------------------------------------------------
def resolve_detail(detail) -> str:
    d = str(detail or DEFAULT_DETAIL).lower()
    if d not in PRESETS:
        raise DiffExpError(
            "unknown_detail",
            f"{detail!r} is not a detail level. Choose coarse, medium or fine.")
    return d


def resolve_params(detail: str, n_valid: int) -> dict:
    """The concrete HDBSCAN parameters for a preset at THIS dataset's size.

    Scaled by the number of valid cells rather than fixed, so the same three
    buttons mean the same thing on a small embedding and on a large section. The
    returned dict is both what HDBSCAN is called with and what the UI's method
    line shows — there is no second, prettier version of these numbers.
    """
    p = PRESETS[detail]
    mcs = int(round(n_valid * p["frac"]))
    mcs = max(p["floor"], min(MIN_CLUSTER_SIZE_CAP, mcs))
    # Never ask for a community larger than half the data: with
    # min_cluster_size > n/2 HDBSCAN can only ever return one cluster.
    mcs = max(2, min(mcs, max(2, n_valid // 2)))
    ms = int(round(mcs * p["samples"]))
    ms = max(5, min(MIN_SAMPLES_CAP, ms))
    ms = min(ms, mcs)
    return {
        "min_cluster_size": mcs,
        "min_samples": ms,
        "cluster_selection_method": p["method"],
        "metric": "euclidean",
    }


# ---------------------------------------------------------------------------
# Cache.
# ---------------------------------------------------------------------------
def _cache_dir(dataset_dir: str) -> str:
    return os.path.join(dataset_dir, "community_cache")


def _cache_key(meta: dict, embedding: str, fingerprint: list,
               detail: str) -> str:
    """The identity of a community result.

    `detail` rather than the resolved HDBSCAN parameters, and that is not a
    weaker key: the parameters are a pure function of (detail, number of valid
    cells), and the number of valid cells is a pure function of the embedding
    file the fingerprint already identifies. Keying on the preset is therefore
    exactly as specific, and it is the difference between a cache LOOKUP that
    stats two files and one that parses the whole CSV first.

    The one thing that relationship does not cover is a change to the PRESETS
    table itself — same preset, same file, different parameters. That is what
    CACHE_VERSION is for, and it must be bumped whenever PRESETS or
    resolve_params changes.
    """
    blob = json.dumps({
        "dataset": meta.get("name"),
        "embedding": embedding,
        "fingerprint": fingerprint,
        "detail": detail,
        "version": CACHE_VERSION,
    }, sort_keys=True, default=str).encode("utf-8")
    return hashlib.sha1(blob).hexdigest()


def _cache_paths(dataset_dir: str, key: str) -> tuple[str, str]:
    d = _cache_dir(dataset_dir)
    return os.path.join(d, f"{key}.json"), os.path.join(d, f"{key}.bin")


def _read_cache(dataset_dir: str, key: str):
    """(summary, labels, confidence) or None. A half-written or corrupt pair is
    a miss, never an error — the caller simply recomputes."""
    jpath, bpath = _cache_paths(dataset_dir, key)
    try:
        with open(jpath, "r") as f:
            summary = json.load(f)
        raw = np.fromfile(bpath, dtype=np.uint8)
    except (OSError, json.JSONDecodeError, ValueError):
        return None
    n = int(summary.get("n_cells") or 0)
    if n <= 0 or raw.size != n * 8:
        return None
    labels = raw[:n * 4].view("<i4")
    conf = raw[n * 4:].view("<f4")
    return summary, labels, conf


def _write_cache(dataset_dir: str, key: str, summary: dict,
                 labels: np.ndarray, conf: np.ndarray) -> None:
    jpath, bpath = _cache_paths(dataset_dir, key)
    try:
        os.makedirs(os.path.dirname(jpath), exist_ok=True)
        # Arrays first: a summary on disk is the cache's "this is complete"
        # marker, so it must never be readable before the bytes it describes.
        with open(bpath, "wb") as f:
            f.write(labels.astype("<i4", copy=False).tobytes())
            f.write(conf.astype("<f4", copy=False).tobytes())
        with open(jpath, "w") as f:
            json.dump(summary, f)
    except OSError:
        pass                                   # a cache miss is not an error


# ---------------------------------------------------------------------------
# The computation.
# ---------------------------------------------------------------------------
def _relabel_by_size(raw: np.ndarray) -> np.ndarray:
    """Re-number HDBSCAN's cluster ids by descending size.

    HDBSCAN's own numbering follows the condensed tree, which is stable for a
    fixed input but carries no meaning. Sorting by size (ties broken by the
    smallest member's row, so equal-sized clusters cannot swap) makes
    "Community 1" always the largest AND pins the palette index of every
    community, which is what keeps colours identical between two runs and
    between the UMAP and the tissue.
    """
    out = np.full(raw.shape, LABEL_NOISE, dtype=np.int32)
    ids = np.unique(raw[raw >= 0])
    if ids.size == 0:
        return out
    order = sorted(
        (int(c) for c in ids),
        key=lambda c: (-int((raw == c).sum()), int(np.argmax(raw == c))))
    for new_id, old in enumerate(order):
        out[raw == old] = new_id
    return out


def _run_hdbscan(xy: np.ndarray, params: dict):
    from sklearn.cluster import HDBSCAN
    model = HDBSCAN(
        min_cluster_size=int(params["min_cluster_size"]),
        min_samples=int(params["min_samples"]),
        cluster_selection_method=params["cluster_selection_method"],
        metric=params["metric"],
    )
    model.fit(xy)
    probs = getattr(model, "probabilities_", None)
    if probs is None:
        probs = np.ones(xy.shape[0], dtype=np.float64)
    return np.asarray(model.labels_), np.asarray(probs, dtype=np.float64)


def resolve_request(dataset_dir: str, body: dict) -> dict:
    """Everything a request means, WITHOUT reading a coordinate or clustering.

    The one place a request is turned into (meta, embedding, detail, key). Both
    the cache peek and the computation go through it, so a rule added here —
    the atlas single-section refusal, a renamed embedding, a new fingerprint
    input — cannot apply to one of them and not the other.

    Raises DiffExpError for anything the user can act on.
    """
    meta = _load_meta(dataset_dir)
    if meta.get("atlas"):
        # An atlas keeps one INDEPENDENTLY-FITTED embedding per section, so a
        # joint plot over several is not a UMAP of anything and the tab is not
        # offered for it (embeddingIsMeaningful, frontend/js/util.js). The same
        # rule is re-checked here so the endpoint cannot be talked into it.
        comp = _atlas_slices(meta, body)
        if len(comp) != 1:
            raise DiffExpError(
                "multi_section_atlas",
                "Each atlas section has its own independently fitted "
                "embedding, so communities can only be derived while exactly "
                "one section is composed.")
        meta = dict(meta)
        meta["_composition"] = comp
        meta["n_cells"] = int(sum(int(c.get("count") or 0) for c in comp)) \
            or meta.get("n_cells", 0)

    embedding = body.get("embedding")
    if not embedding or not isinstance(embedding, str):
        raise DiffExpError("missing_embedding", "Select an embedding first.")
    _embedding_entry(meta, embedding)               # refuses an unknown name
    detail = resolve_detail(body.get("detail"))
    fingerprint = _fingerprint(dataset_dir, meta, embedding, body)
    return {
        "meta": meta,
        "embedding": embedding,
        "detail": detail,
        "fingerprint": fingerprint,
        "key": _cache_key(meta, embedding, fingerprint, detail),
    }


def compute(dataset_dir: str, body: dict, progress=None) -> dict:
    """Full result for one (dataset, embedding, detail), cache-first.

    `progress(pct, msg)` is the same optional callback backend/qc.py takes, so
    the same job wrapper can drive either.
    """
    def note(pct, msg):
        if progress:
            try:
                progress(pct, msg)
            except Exception:
                pass

    req = resolve_request(dataset_dir, body)
    meta, embedding, detail, key = (req["meta"], req["embedding"],
                                    req["detail"], req["key"])
    n_cells = int(meta["n_cells"])

    cached = _read_cache(dataset_dir, key)
    if cached is not None:
        summary, labels, conf = cached
        return _payload(summary, labels, conf, cached=True)

    note(5, "reading coordinates")
    xy = _load_embedding(dataset_dir, meta, embedding, body)
    finite = np.isfinite(xy[:, 0]) & np.isfinite(xy[:, 1])
    valid_idx = np.flatnonzero(finite)
    n_valid = int(valid_idx.size)
    if n_valid < MIN_EMBEDDING_CELLS:
        raise DiffExpError(
            "too_few_cells",
            f"Only {n_valid} cells have coordinates in {embedding!r}, and at "
            f"least {MIN_EMBEDDING_CELLS} are needed to find communities.",
            n_valid=n_valid)
    if n_valid > MAX_EMBEDDING_CELLS:
        raise DiffExpError(
            "too_many_cells",
            f"{n_valid:,} cells is above the {MAX_EMBEDDING_CELLS:,}-cell "
            "ceiling for community detection. Compose fewer sections, or use "
            "a smaller dataset.",
            n_valid=n_valid)

    params = resolve_params(detail, n_valid)

    ok, why = hdbscan_available()
    if not ok:
        raise DiffExpError("hdbscan_unavailable", why)

    note(15, f"clustering {n_valid:,} cells")
    t0 = time.perf_counter()
    raw, probs = _run_hdbscan(xy[valid_idx], params)
    elapsed = time.perf_counter() - t0
    note(85, "labelling")

    ordered = _relabel_by_size(raw)

    labels = np.full(n_cells, LABEL_MISSING, dtype=np.int32)
    labels[valid_idx] = ordered
    conf = np.full(n_cells, np.nan, dtype=np.float32)
    conf[valid_idx] = np.clip(probs, 0.0, 1.0).astype(np.float32)
    # HDBSCAN reports probability 0 for noise; make that explicit rather than
    # relying on it, so "Unassigned" never shows a stray confidence.
    conf[labels == LABEL_NOISE] = 0.0

    n_comm = int(ordered.max()) + 1 if (ordered >= 0).any() else 0
    sizes = [int((labels == c).sum()) for c in range(n_comm)]
    n_unassigned = int((labels == LABEL_NOISE).sum())
    n_missing = int((labels == LABEL_MISSING).sum())

    summary = {
        "status": "ok",
        "key": key,
        "dataset": meta.get("name"),
        "embedding": embedding,
        "detail": detail,
        "detail_label": PRESETS[detail]["label"],
        "n_cells": n_cells,
        "n_valid": n_valid,
        "n_missing": n_missing,
        "n_communities": n_comm,
        "n_unassigned": n_unassigned,
        "frac_unassigned": (n_unassigned / n_valid) if n_valid else 0.0,
        "method": "hdbscan",
        "method_label": "HDBSCAN over the stored 2D embedding",
        "params": params,
        "params_label": (
            f"HDBSCAN · min_cluster_size {params['min_cluster_size']} · "
            f"min_samples {params['min_samples']} · "
            f"{params['cluster_selection_method']}"),
        "elapsed_s": round(elapsed, 3),
        "communities": [
            {"id": c, "label": f"Community {c + 1}", "n_cells": sizes[c],
             "frac": (sizes[c] / n_valid) if n_valid else 0.0}
            for c in range(n_comm)
        ],
    }
    _write_cache(dataset_dir, key, summary, labels, conf)
    note(100, "done")
    return _payload(summary, labels, conf, cached=False)


def _payload(summary: dict, labels: np.ndarray, conf: np.ndarray,
             cached: bool) -> dict:
    """Summary + the two per-cell arrays as base64 typed arrays.

    base64 of the raw buffer, not a JSON list: the labels alone would be a
    long list of integers to parse on the main thread, against bytes the
    browser turns into an Int32Array in one step. Same convention
    /api/surface_depth uses for its per-cell float array.
    """
    out = dict(summary)
    out["cached"] = bool(cached)
    out["labels_b64"] = base64.b64encode(
        np.asarray(labels, dtype="<i4").tobytes()).decode("ascii")
    out["confidence_b64"] = base64.b64encode(
        np.asarray(conf, dtype="<f4").tobytes()).decode("ascii")
    return out


def cache_key_for(dataset_dir: str, body: dict):
    """The cache key this request WOULD use, or None if it cannot be derived.

    The job table dedupes on this, so two clients asking for the same preset
    join one computation instead of racing to write the same cache entry. A
    None here is not an error: it means the request is refusable, and compute()
    is left to raise the properly worded DiffExpError a moment later rather
    than this returning a second, vaguer version of it.
    """
    try:
        return resolve_request(dataset_dir, body)["key"]
    except (DiffExpError, OSError, KeyError, ValueError):
        return None


def peek_cached(dataset_dir: str, body: dict):
    """The cached result for this request, or None — WITHOUT computing.

    This is what makes a cache hit free: it stats the embedding file to build
    the key and reads the cache, and never parses coordinates or clusters.
    Switching between the UMAP and the tissue, re-entering the tab, or asking
    again for a preset already computed all land here.
    """
    key = cache_key_for(dataset_dir, body)
    if key is None:
        return None
    hit = _read_cache(dataset_dir, key)
    if hit is None:
        return None
    summary, labels, conf = hit
    return _payload(summary, labels, conf, cached=True)


# ---------------------------------------------------------------------------
# Marker genes: Community N vs every other cell of the same UMAP.
#
# No temporary categorical column is written anywhere. The cached labels ARE
# the grouping; this derives two boolean masks from them and hands those to the
# SAME statistical core /api/diffexp runs on — one Wilcoxon implementation, one
# BH implementation, one normalization, one sign convention.
# ---------------------------------------------------------------------------
def _masks_for_community(dataset_dir: str, body: dict):
    key = body.get("key")
    if not key or not isinstance(key, str) or not re.fullmatch(r"[0-9a-f]{40}", key):
        raise DiffExpError("missing_key",
                           "Run the community detection again before asking "
                           "for its marker genes.")
    hit = _read_cache(dataset_dir, key)
    if hit is None:
        raise DiffExpError(
            "stale_communities",
            "These communities are no longer available on the server. Run "
            "the detection again.")
    summary, labels, _conf = hit

    try:
        cid = int(body.get("community"))
    except (TypeError, ValueError):
        raise DiffExpError("missing_community", "No community was selected.")
    if cid == LABEL_NOISE:
        group_label = "Unassigned"
    elif 0 <= cid < int(summary.get("n_communities") or 0):
        group_label = f"Community {cid + 1}"
    else:
        raise DiffExpError("unknown_community",
                           f"Community {cid} is not part of this result.")

    meta = _load_meta(dataset_dir)
    if meta.get("atlas"):
        comp = _atlas_slices(meta, body)
        meta = dict(meta)
        meta["_composition"] = comp
        meta["n_cells"] = int(sum(int(c.get("count") or 0) for c in comp)) \
            or meta.get("n_cells", 0)
    if int(meta["n_cells"]) != int(labels.size):
        raise DiffExpError(
            "stale_communities",
            "The dataset changed since these communities were computed. Run "
            "the detection again.")
    if not meta.get("genes", {}).get("n_genes"):
        raise DiffExpError(
            "no_expression",
            "This dataset carries no gene-expression matrix, so marker genes "
            "cannot be computed.")

    fields = _load_cells_bin(dataset_dir, meta)
    totals = _total_counts(dataset_dir, meta, fields)
    usable = totals > 0

    # "All other cells" is every other cell THE UMAP PLACED — cells the
    # embedding never placed were not part of the clustering and are not part
    # of its complement either. Saying "all other cells" while silently
    # including cells that were never in the plot would be a different test.
    placed = labels != LABEL_MISSING
    mask_a = (labels == cid) & usable
    mask_b = placed & (labels != cid) & usable

    n_a, n_b = int(mask_a.sum()), int(mask_b.sum())
    if n_a < MIN_GROUP_CELLS or n_b < MIN_GROUP_CELLS:
        raise DiffExpError(
            "too_few_cells",
            f"Not enough cells to compare: {group_label} has {n_a} and the "
            f"rest of the embedding has {n_b}, and at least "
            f"{MIN_GROUP_CELLS} are needed in each. Pick a larger community, "
            "or a coarser detail level.",
            n_a=n_a, n_b=n_b)
    return meta, summary, group_label, mask_a, mask_b, totals, n_a, n_b


def community_diffexp(dataset_dir: str, body: dict) -> dict:
    (meta, summary, group_label, mask_a, mask_b,
     totals, n_a, n_b) = _masks_for_community(dataset_dir, body)

    # Cached under the SAME de_cache directory and the same param hash helper
    # the field-based comparison uses; only the identity of the two groups
    # differs, and the community key already covers dataset, embedding,
    # coordinates and HDBSCAN parameters.
    from backend.diffexp import CACHE_VERSION as DE_CACHE_VERSION
    from backend.diffexp import _cache_paths as de_cache_paths
    from backend.diffexp import _param_hash

    params = {"field": "__umap_community__",
              "group_a": f"{body.get('key')}:{body.get('community')}",
              "group_b": "rest", "method": "wilcoxon",
              "section_filter": body.get("section_filter"),
              "version": (DE_CACHE_VERSION, CACHE_VERSION)}
    cache_file = de_cache_paths(dataset_dir, _param_hash(params))
    if os.path.exists(cache_file):
        try:
            with open(cache_file, "r") as f:
                cached = json.load(f)
            cached["cached"] = True
            return cached
        except (json.JSONDecodeError, OSError):
            pass                                  # corrupt entry -> recompute

    result = compute_diffexp(
        dataset_dir, meta, mask_a, mask_b, totals, n_a, n_b,
        labels={
            "field": "__umap_community__",
            "field_label": f"UMAP Communities ({summary.get('detail_label')})",
            "group_a": group_label,
            "group_b": "All other cells",
            "color_a": None,
            "color_b": None,
        })
    try:
        os.makedirs(os.path.dirname(cache_file), exist_ok=True)
        with open(cache_file, "w") as f:
            json.dump(result, f)
    except OSError:
        pass
    return result


def community_diffexp_values(dataset_dir: str, body: dict) -> dict:
    (_meta, _summary, _label, mask_a, mask_b,
     totals, n_a, n_b) = _masks_for_community(dataset_dir, body)
    genes = body.get("genes") or []
    # `_meta` may carry the client's atlas composition; the gene reads must
    # share the masks' composed index space (see diffexp._gene_index).
    return compute_diffexp_values(dataset_dir, mask_a, mask_b, totals,
                                  n_a, n_b, genes, meta=_meta)
