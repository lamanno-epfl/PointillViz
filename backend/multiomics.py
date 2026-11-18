"""Multi-omics: several named cells x features matrices, compared on cell index i.

A modality is a named matrix over the SAME cells as cells.bin (RNA, protein,
one chromatin mark, ...). Everything cross-modal is computed here over cell
index i and returned as per-cell arrays the viewer paints with setPaint.

Contract
--------
Every response carries "spatial": true/false (meta.spatial.mode is 2d/3d).
When false (a spatial.mode 'none' import stores an embedding or zeros in
x/y) nothing is spatially smoothed whatever `smooth` asks, "smooth" comes
back false, every Lee's L is null and the labels say so (see "Smoothing").

POST /api/multiomics/features   {dataset}
  -> {status, n_cells, modalities: [{name, key, kind, mark, kind_label?, source,
      n_features, product, transform, counts, bit}], n_features, features: [name],
      mask: [int], aliases: {feature name in its modality: union feature}}
  `kind_label` is what the person called the modality's type in the wizard
  (Metabolome, a free text), for display only and absent without one. `kind`
  alone decides how the numbers are transformed.
POST /api/multiomics/feature    {dataset, feature, smooth?=true, k?=6}
  -> {status, feature, query, n_cells, smooth, spatial, k, names: [modality],
      modalities: [{name, key, kind, mark, present, matched, values_b64, p1,
                    p99, hi, range, mean, frac_nonzero, transform}],
      pearson: [[r]], lee_l: [[L]], summary: {n_present, spatial, smoothing,
      method_label}}
  `matched` is the modality's own name of the column actually drawn (CD90.2,
  not the CD90.1 that shares its gene). `hi` / `range` colour a map whose
  p99 <= p1 (detected in under ~1% of cells): range "p1-p99" (hi = p99),
  "detected-p99" (hi = p99 of the values above p1), "constant" or null
  (absent); p1 / p99 keep their meaning. lee_l is an M x M matrix of null
  when spatial is false. A query that only case-folds onto several rows is
  400 {code: "ambiguous_feature", candidates: [name]}.
POST /api/multiomics/coupling   {dataset, a, b, smooth?=true, k?=6,
                                 min_frac?=0.01, include_mt?=false}
  -> {status, a, b, summary: {..., smooth, spatial, n_sections, smoothing,
      method_label}, features: [{feature, r, lee_l, mean_a, mean_b, det_a,
      det_b, rank, name_a?, name_b?}], hist: {edges, counts}}
  Per feature, r is over the cells finite in both modalities (as feature()
  computes it); lee_l is null when spatial is false.

Feature matching
----------------
Features of different modalities are the same feature when their names match
case-insensitively, or when a modality maps a feature onto a gene with an
alias (protein CD140a -> Pdgfra). Every column of every modality has its own
union row: a second ADT aliased onto a gene another ADT already claims
(CD90.2 after CD90.1 -> Thy1; CD45R_B220 and CD45.2 after CD45 -> Ptprc)
becomes a row of its own under its own name, present in that modality only;
and a case-fold group that one modality holds twice (a var with both Foxp1
and FOXP1) matches by exact case instead, so `features` can hold names that
differ only in case. Lookups try the exact display name, then a column's
exact own name, then case-folded when unambiguous. `aliases` lists each own
name only under the row that draws it. `features` sends the union once, as
names plus one bitmask int per name (bit m = meta.modalities[m]); a union can
hold tens of thousands of names, so a per-name object would multiply its size.

Transforms (the label is returned with every value)
--------------------------------------------------
* rna / chromatin / other counts: log1p(x / libsize * 1e4), libsize = that
  modality's per-cell total. For the gene matrix that is the conversion-time
  totals column diffexp also prefers (cont_transcript_counts /
  cont_total_counts / cont_n_counts) when cells.bin has one, otherwise one
  pass over the file cached as libsize_<key>_<hash>.npy — never diffexp's
  de_cache/total_counts.npy, which is checked by length only.
* protein counts: CLR per cell, log1p(x) - mean over proteins of log1p(x).
* anything that is not integer counts (already normalised, z-scored): as-is.
A dense value that is NaN (an unmeasured spot) stays NaN through every
transform; CLR's per-cell reference averages the finite proteins only and is
NaN for a spot with none.

Smoothing
---------
Default on: the mean over each cell and its k (6) nearest spatial neighbours,
per section, over the neighbours' finite values. Single-spot chromatin is too
sparse to correlate raw. Off, and Lee's L null, when spatial is false: the
neighbours in an embedding stored as x/y are expression neighbours, and
averaging over them is kNN imputation that inflates every cross-modal r.

Lee's L
-------
L = (n / sum_i (sum_j w_ij)^2) * sum_i (W z_x)_i (W z_y)_i / (|z_x| |z_y|),
z = value - mean, W the row-standardised k-NN graph WITHOUT self (moran's).
Symmetric by construction; the diagonal is Lee's spatial smoothing scalar.
It is computed on the values this module returns, i.e. after smoothing.

Several sections
----------------
In a dataset whose cells carry `section_idx` with more than one section, every
mean above is the cell's own section's: Pearson r and Lee's L centre each
value within its section (Pearson r is then the pooled within-section
correlation). A difference between the sections' means is no part of either,
and the k-NN graph never joins two sections. One section: unchanged.

Caching
-------
datasets/<name>/multiomics_cache/: coupling_*.json (the Assistant ledger
indexes these) and libsize_*.npy sidecars. Keys hash the params,
CACHE_VERSION and the size + mtime of every file the numbers came from;
writes go to a pid+thread-suffixed tmp and os.replace, so two server threads
can never publish a torn file. Parsed matrices are kept in-process (LRU)
because the file parse dominates a cold request.
"""

from __future__ import annotations

import base64
import hashlib
import json
import math
import os
import re
import threading
from collections import OrderedDict
from typing import Optional

import numpy as np

from backend.diffexp import (
    DiffExpError, GeneLayoutDiffExpError, TARGET_SUM, _gene_index, _load_cells_bin,
    _load_meta, _read_gene, check_gene_index, gene_panels,
)
from backend.genecodec import decode_blocks

# ---------------------------------------------------------------------------
# Constants. Every choice the numbers depend on lives here.
# ---------------------------------------------------------------------------
CACHE_VERSION = 3
_TOTALS_FIELDS = ("cont_transcript_counts", "cont_total_counts", "cont_n_counts")
DEFAULT_SMOOTH_K = 6           # spatial neighbours; 6 + self = the 7-spot mean
DEFAULT_MIN_FRAC = 0.01        # a feature must be detected in >= 1% of cells...
MIN_DETECTED_CELLS = 20        # ...and in >= 20 cells, in BOTH modalities
BLOCK_FLOATS = 16_000_000      # floats per coupling block per side (64 MB f32)
HIST_BINS = 40
MAX_CACHE_FILES = 96           # per dataset, oldest pruned first
MATRIX_CACHE = 6               # transformed matrices kept in-process (LRU)
DENSE_MAX_FEATURES = 2048      # convert: wider (or sparse) matrices go to CSC

KINDS = ("rna", "chromatin", "protein", "other")
MARKS = ("accessibility", "active", "repressive")

_MT_RE = re.compile(r"^mt-", re.IGNORECASE)            # mt- genes would top every list

# ---------------------------------------------------------------------------
# Declarations: uns['modalities'], kinds, feature names. Shared with
# introspect.py and convert.py so the wizard, the converter and the server
# agree on what a modality is called and which features it has.
# ---------------------------------------------------------------------------
_KIND_ALIASES = {
    "gene": "rna", "genes": "rna", "expression": "rna", "gex": "rna",
    "transcriptome": "rna", "adt": "protein", "antibody": "protein",
    "proteins": "protein", "histone": "chromatin",
    "atac": ("chromatin", "accessibility"),
    "accessibility": ("chromatin", "accessibility"),
    "active": ("chromatin", "active"),
    "repressive": ("chromatin", "repressive"),
}

# Name tokens -> (kind, mark), first match wins, so a repressive mark is found
# before the generic "gene_activity" that every chromatin matrix carries.
# Nothing here says "protein": a matrix is Proteins because the user chose that
# in the wizard or uns['modalities'] says so, never because of what it is called.
_GUESS = (
    (("h3k27me3", "h3k9me3", "h3k9me2", "h4k20me3"), ("chromatin", "repressive")),
    (("h3k27ac", "h3k4me3", "h3k4me2", "h3k4me1", "h3k9ac", "h3k36me3"),
     ("chromatin", "active")),
    (("atac", "accessib", "dnase"), ("chromatin", "accessibility")),
    (("chromatin", "cuttag", "cut_tag", "histone", "gene_activity",
      "gene_score", "peak"), ("chromatin", None)),
    (("rna", "gex", "expression", "counts", "spliced"), ("rna", None)),
)

# obsm keys that are cell embeddings, not feature matrices (X_pca_RNA has 30
# columns and must never be offered as a modality).
_EMBEDDING_TOKENS = ("umap", "tsne", "pca", "lsi", "embed", "harmony", "scvi",
                     "diffmap", "draw_graph", "phate", "mofa", "latent", "mde")

# uns['<key><suffix>'] arrays that name obsm[key]'s columns, in the order
# obsm_feature_names tries them, whatever the matrix holds. "_names" is the
# general one; the others are what imaging pipelines write next to their
# intensities (uns['IFQUANT_stainpanel'], one stain per column, in column order).
UNS_NAME_SUFFIXES = ("_names", "_channel_names", "_stainpanel", "_channels")


def normalise_kind(kind, mark=None) -> tuple[str, Optional[str]]:
    """(kind, mark) with kind in KINDS and mark in MARKS or None.

    Accepts the recipe spelling with the mark written into `kind` too
    ("kind": "accessibility").
    """
    k = str(kind or "").strip().lower()
    m = str(mark or "").strip().lower() or None
    alias = _KIND_ALIASES.get(k)
    if isinstance(alias, tuple):
        k, m = alias[0], (m if m in MARKS else alias[1])
    elif alias:
        k = alias
    if k not in KINDS:
        k = "other"
    if k != "chromatin" or m not in MARKS:
        m = None
    return k, m


def guess_kind(name) -> tuple[str, Optional[str]]:
    s = str(name or "").lower()
    for tokens, result in _GUESS:
        if any(t in s for t in tokens):
            return result
    return ("other", None)


def is_embedding_key(key) -> bool:
    s = str(key).lower()
    return any(t in s for t in _EMBEDDING_TOKENS)


def modality_key(name, used: set) -> str:
    """File-safe lowercase key, unique within `used` (which it extends).

    Same character rule as convert._safe_name, so `mod_<key>_counts.bin` is
    exactly the name the viewer composes.
    """
    base = re.sub(r"[^A-Za-z0-9_.-]+", "_", str(name)).strip("_").lower() or "modality"
    key, i = base, 2
    while key in used:
        key, i = f"{base}_{i}", i + 1
    used.add(key)
    return key


def _as_str(v) -> Optional[str]:
    if v is None:
        return None
    if isinstance(v, bytes):
        v = v.decode("utf-8", "replace")
    if isinstance(v, np.ndarray):
        if v.size != 1:
            return None
        v = v.reshape(-1)[0]
    s = str(v).strip()
    return s or None


def _as_str_list(v) -> Optional[list]:
    if v is None or isinstance(v, (str, bytes)):
        return None
    try:
        out = [_as_str(x) or "" for x in list(v)]
    except TypeError:
        return None
    return out or None


def _as_str_dict(v) -> dict:
    if not hasattr(v, "items"):
        return {}
    out = {}
    for k, val in v.items():
        k, val = _as_str(k), _as_str(val)
        if k and val:
            out[k] = val
    return out


def declared_modalities(uns) -> list[dict]:
    """uns['modalities'] ({name: {source, kind?, mark?, feature_aliases?,
    feature_names?, features?, order?}}) as a list, in the author's order.

    That is the stored order (scripts/muxseq_to_h5ad.py writes the group with
    track_order), except that an explicit `order` wins and the modality read
    from X comes first: without track_order h5py hands members back
    alphabetically, which would otherwise put RNA after H3K27me3.
    """
    try:
        raw = uns.get("modalities") if uns is not None else None
    except Exception:
        return []
    if not hasattr(raw, "items"):
        return []
    rows = []
    for pos, (name, spec) in enumerate(raw.items()):
        if not hasattr(spec, "get"):
            continue
        source = _as_str(spec.get("source"))
        if not source:
            continue
        if _as_str(spec.get("kind")):
            kind, mark = normalise_kind(_as_str(spec.get("kind")), _as_str(spec.get("mark")))
        else:
            kind, mark = guess_kind(f"{name} {source}")
            if kind == "other" and source in ("X", "raw"):
                kind = "rna"
            kind, mark = normalise_kind(kind, _as_str(spec.get("mark")) or mark)
        try:
            order = float(spec.get("order"))
        except (TypeError, ValueError):
            order = math.inf
        rows.append({
            "name": str(name), "source": source, "kind": kind, "mark": mark,
            "feature_names": _as_str_list(spec.get("feature_names")),
            "aliases": _as_str_dict(spec.get("feature_aliases", spec.get("aliases"))),
            "features": _as_str(spec.get("features")),
            "_sort": (order, 0 if source == "X" else 1, pos),
        })
    rows.sort(key=lambda r: r["_sort"])
    for r in rows:
        r.pop("_sort")
    return rows


def numeric_frame(mat):
    """(mat, dropped column names): a DataFrame obsm narrowed to its numeric
    and bool columns; anything else unchanged with nothing dropped. A
    categorical 'fov' column would otherwise fail the float32 cast in the
    writers after the gene stage and abort the whole ingest."""
    import pandas as pd

    if not isinstance(mat, pd.DataFrame):
        return mat, []
    ok = [pd.api.types.is_numeric_dtype(t) or pd.api.types.is_bool_dtype(t)
          for t in mat.dtypes]
    if all(ok):
        return mat, []
    return mat.loc[:, ok], [str(c) for c, keep in zip(mat.columns, ok) if not keep]


def _uns_channel_names(uns, uns_key, n) -> Optional[list]:
    """uns[uns_key] as n distinct, non-empty channel names, else None.

    Stricter than the uns['<key>_names'] rule: an array under one of the
    other suffixes is only taken for names when it is a 1-D list of strings
    (a '<key>_channels' of indices or a dict of channel metadata is not), and
    a repeat or a blank would leave a channel the viewer cannot pick by name.
    """
    try:
        v = uns.get(uns_key)
    except Exception:
        return None
    if v is None or isinstance(v, (str, bytes)) or hasattr(v, "items"):
        return None
    try:
        arr = np.asarray(v)
    except Exception:
        return None
    if arr.ndim != 1 or len(arr) != n or arr.dtype.kind not in "OSU":
        return None
    if arr.dtype.kind == "O" and not all(isinstance(x, (str, bytes)) for x in arr):
        return None
    names = _as_str_list(arr)
    if not names or not all(names) or len(set(names)) != n:
        return None
    return names


def obsm_feature_names(adata, key, declared: Optional[dict] = None):
    """(names, where-from) for obsm[key], or (None, None) when unknown.

    Priority: DataFrame columns (the numeric ones, which are all the writers
    keep) > uns['modalities'][m].feature_names > uns['<key>_names'] >
    uns['<key>_channel_names' | '<key>_stainpanel' | '<key>_channels']
    (UNS_NAME_SUFFIXES; a stain panel) > var_names when the column
    count equals n_vars (a gene-activity matrix aligned to var, the
    Spatial-Mux-seq recipe).
    """
    import pandas as pd

    mat = adata.obsm[key]
    n = int(mat.shape[1])
    if isinstance(mat, pd.DataFrame):
        return [str(c) for c in numeric_frame(mat)[0].columns], "columns"
    names = (declared or {}).get("feature_names")
    if names and len(names) == n:
        return list(names), "uns.modalities"
    try:
        v = _as_str_list(adata.uns.get(f"{key}_names"))
    except Exception:
        v = None
    if v and len(v) == n:
        return v, f"uns.{key}_names"
    for suffix in UNS_NAME_SUFFIXES[1:]:
        v = _uns_channel_names(adata.uns, f"{key}{suffix}", n)
        if v:
            return v, f"uns.{key}{suffix}"
    if n == int(adata.n_vars):
        return [str(x) for x in adata.var_names], "var"
    return None, None


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------
def _b64(arr) -> str:
    return base64.b64encode(np.ascontiguousarray(arr, dtype="<f4").tobytes()).decode("ascii")


def _num(v, nd=5):
    """JSON-safe rounded float (None for NaN/inf)."""
    try:
        f = float(v)
    except (TypeError, ValueError):
        return None
    return round(f, nd) if math.isfinite(f) else None


def _bool(body, key, default):
    v = body.get(key)
    if v is None:
        return default
    if isinstance(v, bool):
        return v
    raise DiffExpError(f"bad_{key}", f"{key} must be true or false.")


def _int(body, key, default, lo, hi):
    v = body.get(key)
    if v is None:
        return default
    try:
        iv = int(v)
    except (TypeError, ValueError):
        iv = None
    if iv is None or iv != v or not (lo <= iv <= hi):
        raise DiffExpError(f"bad_{key}", f"{key} must be an integer between {lo} and {hi}.")
    return iv


def _fp(path) -> list:
    st = os.stat(path)
    return [os.path.basename(path), int(st.st_size), int(st.st_mtime_ns)]


def _hash(obj) -> str:
    blob = json.dumps(obj, sort_keys=True, default=str).encode("utf-8")
    return hashlib.sha1(blob).hexdigest()


def _cache_path(dataset_dir, name) -> str:
    return os.path.join(dataset_dir, "multiomics_cache", name)


def _atomic_write(path, write) -> None:
    """write(tmp_path) then os.replace. A cache miss is never an error."""
    tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
    try:
        os.makedirs(os.path.dirname(path), exist_ok=True)
        write(tmp)
        os.replace(tmp, path)
    except OSError:
        try:
            os.remove(tmp)
        except OSError:
            pass
        return
    _prune(os.path.dirname(path))


def _write_json(path, payload) -> None:
    # dumps, not dump: dump streams through the pure-Python encoder, dumps
    # uses the C one. Same bytes.
    def w(tmp):
        with open(tmp, "w") as f:
            f.write(json.dumps(payload, separators=(",", ":")))
    _atomic_write(path, w)


def _write_npy(path, arr) -> None:
    def w(tmp):
        with open(tmp, "wb") as f:
            np.save(f, arr)
    _atomic_write(path, w)


def _read_json_cache(path) -> Optional[dict]:
    try:
        with open(path, "r") as f:
            out = json.load(f)
    except (OSError, ValueError):
        return None
    out["cached"] = True
    return out


def _read_npy(path) -> Optional[np.ndarray]:
    try:
        return np.load(path)
    except (OSError, ValueError):
        return None


def _prune(folder) -> None:
    try:
        files = [f for f in os.listdir(folder) if not f.endswith(".tmp")]
        if len(files) <= MAX_CACHE_FILES:
            return
        files.sort(key=lambda f: os.path.getmtime(os.path.join(folder, f)))
        for f in files[:len(files) - MAX_CACHE_FILES]:
            os.remove(os.path.join(folder, f))
    except OSError:
        pass


# In-process LRU with one build lock per key: the server is threaded, and two
# requests racing to parse the same large matrix would double the cold cost.
_LOCK = threading.Lock()
_BUILD_LOCKS: dict = {}
_MATRICES: "OrderedDict" = OrderedDict()     # transformed full matrices
_MODALITY_SETS: "OrderedDict" = OrderedDict()
_OPS: "OrderedDict" = OrderedDict()          # spatial smoothing / lag operators
_SECTIONS: "OrderedDict" = OrderedDict()     # each section's cells, several sections only


def _cached(store, cap, key, build):
    with _LOCK:
        if key in store:
            store.move_to_end(key)
            return store[key]
        lock = _BUILD_LOCKS.setdefault(key, threading.Lock())
    with lock:
        with _LOCK:
            if key in store:
                return store[key]
        val = build()
        with _LOCK:
            store[key] = val
            store.move_to_end(key)
            while len(store) > cap:
                store.popitem(last=False)
            _BUILD_LOCKS.pop(key, None)
    return val


# ---------------------------------------------------------------------------
# Chunked, threaded passes. Every pass below is elementwise, or accumulates
# each feature's entries in the same order as one whole-array call, so the
# numbers are bit-identical to the unchunked form. The chunks keep each
# temporary at 512 KB, which malloc recycles: a whole-array pass allocates
# large fresh temporaries per modality, and on a loaded box first-touch
# page faults (THP compaction) cost more than the arithmetic.
# ---------------------------------------------------------------------------
PASS_CHUNK = 1 << 16           # entries per chunk of a pass (512 KB of f64)
PASS_THREADS = 8


def _pmap(fn, items) -> list:
    """[fn(x) for x in items], on up to PASS_THREADS threads, in order."""
    if len(items) <= 1:
        return [fn(x) for x in items]
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=max(1, min(PASS_THREADS, len(items),
                                                   os.cpu_count() or 1))) as ex:
        return list(ex.map(fn, items))


def _cell_totals(X, n, integral) -> np.ndarray:
    """np.bincount(X.indices, weights=X.data, minlength=n), same bits.

    For integer counts (a u16 file) every partial sum is an integer far
    below 2**53, so per-thread partial sums add up exactly in any order,
    and bincount's whole-array int64 / float64 copies are never made.
    Anything else keeps the one ordered pass.
    """
    idx, w = X.indices, X.data
    if not integral or idx.size <= PASS_CHUNK:
        return np.bincount(idx, weights=w, minlength=n)
    size = max(PASS_CHUNK, n)            # entries per call >= its n-long result
    spans = [(s, min(idx.size, s + size)) for s in range(0, idx.size, size)]
    T = max(1, min(PASS_THREADS, len(spans), os.cpu_count() or 1))

    def part(t):
        acc = np.zeros(n)
        for lo, hi in spans[t::T]:
            acc += np.bincount(idx[lo:hi], weights=w[lo:hi], minlength=n)
        return acc

    parts = _pmap(part, list(range(T)))
    for p in parts[1:]:
        parts[0] += p
    return parts[0]


def _feature_spans(indptr, size=PASS_CHUNK) -> list:
    """(g0, g1) runs of whole features holding ~`size` entries each (a
    feature larger than that is a run of its own)."""
    F = indptr.size - 1
    spans, g0 = [], 0
    while g0 < F:
        g1 = int(np.searchsorted(indptr, indptr[g0] + size, side="right")) - 1
        g1 = min(F, max(g1, g0 + 1))
        spans.append((g0, g1))
        g0 = g1
    return spans


# ---------------------------------------------------------------------------
# Modality readers
# ---------------------------------------------------------------------------
def _read_csc(bin_path, gi, n_cells):
    """Whole gene_counts-format file as CSC (n_cells x n_features), f32.

    One decode of every feature's block at once (genecodec.decode_blocks: the
    packed layout of backend/genecodec.py, small blocks in vectorised
    batches), instead of a seek and a decode per feature. The file is
    memory-mapped, not read into a fresh buffer: its pages are already in the
    page cache, and a fresh anonymous buffer pays page faults for every page.

    `gi` must give each block's byte offset: an index without `offsets` (the
    composed index of a sharded atlas has none) is refused, never read from
    byte 0.
    """
    import scipy.sparse as sp

    nnz = np.asarray(gi["nnz"], dtype=np.int64)
    if gi.get("offsets") is None:
        raise GeneLayoutDiffExpError(
            "This gene index gives no byte offsets, so its file cannot be read "
            "feature by feature.")
    if int(nnz.sum()):
        raw = np.memmap(bin_path, dtype=np.uint8, mode="r")
        indptr, idx, vals = decode_blocks(raw, gi)
        del raw
    else:
        # Nothing stored (np.memmap refuses an empty file); decode_blocks still
        # checks that no index entry claims bytes.
        indptr, idx, vals = decode_blocks(np.zeros(0, dtype=np.uint8), gi)
    # int32 indices exactly as the per-feature copy cast them (the same bits),
    # f32 values as stored or as cast from u16.
    indices = idx.view(np.int32)
    data = vals.astype(np.float32, copy=False)
    X = sp.csc_matrix((data, indices, indptr), shape=(n_cells, nnz.size))
    X.eliminate_zeros()
    return X


class _Matrix:
    """A modality's whole TRANSFORMED matrix plus per-feature summaries.

    `data` is CSC (cells x features) for genes/sparse products and a dense
    (features x cells) array for dense ones; `block(cols)` hides the
    difference and always returns a fresh (cells x len(cols)) float32.
    """

    def __init__(self, data, det, mean, var):
        self.data, self.det, self.mean, self.var = data, det, mean, var

    def block(self, cols, c_order=False) -> np.ndarray:
        """A fresh (cells x len(cols)) float32 copy. CSC blocks come back in
        toarray's own F order unless `c_order`: the order feeds the column
        reductions' summation order, so only a caller that uses nothing but
        the VALUES (the smoothing product, which C-copies an F block first)
        may ask for C and skip that 64 MB copy."""
        cols = np.asarray(cols, dtype=np.int64)
        if isinstance(self.data, np.ndarray):
            return np.ascontiguousarray(self.data[cols].T)
        return self.data[:, cols].toarray(order="C" if c_order else None).astype(
            np.float32, copy=False)


class _Modality:
    def __init__(self, dataset_dir, meta, entry, bit, used_keys):
        self.dataset_dir, self.meta, self.entry, self.bit = dataset_dir, meta, entry, bit
        self.name = str(entry.get("name") or entry.get("key") or f"modality {bit}")
        self.key = str(entry.get("key") or modality_key(self.name, used_keys))
        self.kind, self.mark = normalise_kind(entry.get("kind"), entry.get("mark"))
        self.kind_label = str(entry.get("kind_label") or "").strip() or None
        self.source = entry.get("source")
        prod = entry.get("product") or {}
        self.pkind = prod.get("kind")
        self.n_cells = int(meta["n_cells"])
        z_scored = False
        # Genes a section did not measure (a multi-section import over
        # different panels; diffexp.GenePanels). feature() reads them as NaN
        # on those cells, the convention a dense modality's unmeasured spot
        # already follows; coupling, which works on the whole sparse matrix
        # with zeros implicit, leaves them out instead.
        self.partial = None
        stored = None
        if self.pkind == "genes":
            gi, path = _gene_index(dataset_dir, meta)
            # A gene transform: not counts, so taken as stored like any other
            # normalised matrix. Without its mark `_read_gene` returns the stored
            # value, not the linear one the size-factor analyses want.
            stored = gi.get("transform")
            if stored:
                gi = {k: v for k, v in gi.items() if k != "transform"}
            self.index, self.bin_path = gi, path
            self.names = [str(g) for g in gi["genes"]]
            counts_default = gi.get("value_dtype") == "u16"
            panels = gene_panels(gi)
            if panels.partial:
                self.partial = np.fromiter((bool(panels.lacking(j)) for j in range(len(self.names))),
                                           dtype=bool, count=len(self.names))
        elif self.pkind in ("sparse", "dense"):
            # basename(): meta is data, never a path to follow out of the dataset.
            idx_path = os.path.join(dataset_dir, os.path.basename(str(prod.get("index"))))
            self.bin_path = os.path.join(dataset_dir, os.path.basename(str(prod.get("bin"))))
            try:
                with open(idx_path, "r") as f:
                    self.index = json.load(f)
            except (OSError, ValueError):
                raise DiffExpError(
                    "missing_modality_files",
                    f"Modality {self.name!r} lists files that are missing from "
                    "the dataset; re-import it.")
            if self.pkind == "sparse":
                # Outside the try: files not in the packed gene layout are their
                # own refusal (code "gene_layout"), not files missing. A dense
                # product is a plain f32 matrix, in no gene layout.
                check_gene_index(self.index, f"Modality {self.name!r} "
                                 f"({os.path.basename(idx_path)})")
                self.names = [str(g) for g in self.index["genes"]]
                counts_default = self.index.get("value_dtype") == "u16"
            else:
                self.names = [str(c) for c in self.index["channels"]]
                z_scored = bool(self.index.get("z_scored"))
                counts_default = False
        else:
            raise DiffExpError("bad_modality",
                               f"Modality {self.name!r} has no readable product.")
        if not os.path.exists(self.bin_path):
            raise DiffExpError("missing_modality_files",
                               f"Modality {self.name!r} has no data file; re-import it.")
        counts = entry.get("counts")
        self.counts = bool(counts_default if counts is None else counts) and not z_scored
        if stored and not self.counts:
            self.transform = ("log1p(CP10K)" if stored.get("cp10k") and stored.get("log1p")
                              else "log1p" if stored.get("log1p") else "CP10K")
        elif not self.counts:
            self.transform = "z-scored (as stored)" if z_scored else "as-is"
        elif self.kind == "protein":
            self.transform = "CLR"
        else:
            self.transform = "log1p(CP10K)"
        # labels / keys / by_key are set by _assign_keys over the whole set.
        self.labels: list = list(self.names)
        self.keys: list = [nm.lower() for nm in self.names]
        self.by_key: dict = {}
        self.fingerprint = [self.key, self.pkind, self.counts, self.kind] + _fp(self.bin_path)
        self._lib = None
        self._clr = None

    # --- per-cell normalisers --------------------------------------------
    def _memmap(self):
        return np.memmap(self.bin_path, dtype="<f4", mode="r",
                         shape=(len(self.names), self.n_cells))

    def _obs_totals(self) -> Optional[np.ndarray]:
        """The conversion-time totals column diffexp prefers, if cells.bin has
        one — so RNA here stays the number the Genes tab and DE use."""
        fields = _load_cells_bin(self.dataset_dir, self.meta)
        for name in _TOTALS_FIELDS:
            arr = fields.get(name)
            if arr is None:
                continue
            t = np.asarray(arr, dtype=np.float64)
            if t.shape == (self.n_cells,) and np.isfinite(t).all() and t.max() > 0:
                return t
        return None

    def libsize(self, X=None) -> np.ndarray:
        """Per-cell total of this modality. `X` is the file already read as
        CSC, when the caller has it, to save a second pass.

        Never diffexp's de_cache/total_counts.npy: that file is checked by
        length only, so a re-import with the same cell count would reuse the
        old library. Ours is keyed on the file's size + mtime."""
        if self._lib is not None:
            return self._lib
        lib = self._obs_totals() if self.pkind == "genes" else None
        if lib is None and self.pkind in ("genes", "sparse"):
            path = _cache_path(self.dataset_dir,
                               f"libsize_{self.key}_{_hash(self.fingerprint)[:16]}.npy")
            lib = _read_npy(path)
            if lib is None or lib.shape != (self.n_cells,):
                if X is None:
                    X = _read_csc(self.bin_path, self.index, self.n_cells)
                lib = _cell_totals(X, self.n_cells, self.index.get("value_dtype") == "u16")
                _write_npy(path, lib)
        elif lib is None:
            mm, lib = self._memmap(), np.zeros(self.n_cells, dtype=np.float64)
            for c in range(len(self.names)):
                lib += np.nan_to_num(mm[c])
        self._lib = np.asarray(lib, dtype=np.float64)
        return self._lib

    def clr_center(self) -> np.ndarray:
        """Per cell, mean over features of log1p(x) — CLR's reference.

        Dense: over the cell's FINITE features only, NaN for a cell with none
        (an unmeasured spot must not become CLR 0 for every protein)."""
        if self._clr is not None:
            return self._clr
        F = max(1, len(self.names))
        if self.pkind == "dense":
            mm = self._memmap()
            acc = np.zeros(self.n_cells, dtype=np.float64)
            cnt = np.zeros(self.n_cells, dtype=np.int64)
            for c in range(len(self.names)):
                col = np.asarray(mm[c], dtype=np.float64)
                fin = np.isfinite(col)
                acc += np.log1p(np.clip(np.where(fin, col, 0.0), 0, None))
                cnt += fin
            with np.errstate(divide="ignore", invalid="ignore"):
                self._clr = np.where(cnt > 0, acc / np.maximum(cnt, 1), np.nan)
            return self._clr
        X = _read_csc(self.bin_path, self.index, self.n_cells)
        acc = np.bincount(X.indices, weights=np.log1p(np.clip(X.data, 0, None)),
                          minlength=self.n_cells)
        self._clr = acc / F
        return self._clr

    def _transform(self, x: np.ndarray, rows=None) -> np.ndarray:
        """Transform raw values `x` at cells `rows` (all cells when None).
        A non-finite raw value (unmeasured) stays NaN."""
        if not self.counts:
            return x.astype(np.float32, copy=False)
        if self.kind == "protein":
            ref = self.clr_center() if rows is None else self.clr_center()[rows]
            return (np.log1p(np.clip(x, 0, None)) - ref).astype(np.float32)
        lib = self.libsize() if rows is None else self.libsize()[rows]
        out = np.zeros(x.shape, dtype=np.float32)
        ok = (lib > 0) & (x != 0)
        out[ok] = np.log1p(x[ok] / lib[ok] * TARGET_SUM)
        bad = ~np.isfinite(x)
        if bad.any():
            out[bad] = np.nan
        return out

    # --- one feature ------------------------------------------------------
    def raw_column(self, j) -> np.ndarray:
        if self.pkind == "dense":
            return np.array(self._memmap()[j], dtype=np.float64)
        v = np.zeros(self.n_cells, dtype=np.float64)
        with open(self.bin_path, "rb") as fh:
            idx, val = _read_gene(fh, self.index, int(j))
        if idx.size:
            v[idx] = val
        if self.partial is not None and self.partial[int(j)]:
            v[gene_panels(self.index).unmeasured_mask(int(j))] = np.nan
        return v

    def partial_mask(self) -> np.ndarray:
        """Per feature: True for a gene some section did not measure."""
        if self.partial is None:
            return np.zeros(len(self.names), dtype=bool)
        return self.partial

    def column(self, j) -> tuple[np.ndarray, np.ndarray]:
        raw = self.raw_column(j)
        return raw, self._transform(raw)

    # --- the whole matrix -------------------------------------------------
    def matrix(self) -> _Matrix:
        return _cached(_MATRICES, MATRIX_CACHE, (self.dataset_dir, tuple(self.fingerprint)),
                       self._build_matrix)

    def _build_matrix(self) -> _Matrix:
        n = self.n_cells
        F = len(self.names)
        if self.pkind == "dense":
            raw = np.array(self._memmap(), dtype=np.float32)          # (F, n)
            fin = np.isfinite(raw)
            holes = not fin.all()
            raw[~fin] = 0.0
            det = ((raw != 0) & fin).sum(axis=1)
            if not self.counts:
                T = raw
            elif self.kind == "protein":
                T = (np.log1p(np.clip(raw, 0, None)) - self.clr_center()[None, :]).astype(np.float32)
            else:
                lib = self.libsize()
                with np.errstate(divide="ignore", invalid="ignore"):
                    T = np.where(lib[None, :] > 0,
                                 np.log1p(raw / lib[None, :] * TARGET_SUM), 0).astype(np.float32)
            if not holes:
                return _Matrix(T, det, T.mean(axis=1, dtype=np.float64),
                               T.var(axis=1, dtype=np.float64))
            # An unmeasured (NaN) value stays NaN, as in feature(); coupling
            # then uses the cells finite in both. Summaries are over the
            # finite cells.
            T[~fin] = np.nan
            cnt = np.maximum(fin.sum(axis=1), 1)
            Tz = np.where(fin, T, 0.0)
            mean = Tz.sum(axis=1, dtype=np.float64) / cnt
            var = np.maximum((Tz.astype(np.float64) ** 2).sum(axis=1) / cnt - mean ** 2, 0.0)
            return _Matrix(T, det, mean, var)
        X = _read_csc(self.bin_path, self.index, n)
        if self.counts and self.kind != "protein":
            self.libsize(X)
        if self.counts and self.kind == "protein":
            if self._clr is None:
                self._clr = np.bincount(X.indices, weights=np.log1p(np.clip(X.data, 0, None)),
                                        minlength=n) / max(1, F)
            # CLR is not zero-preserving: a zero protein becomes -center.
            # Densify (a protein panel is narrow) rather than lose that.
            dense = np.log1p(np.clip(X.toarray().T, 0, None)) - self._clr[None, :]
            det = np.diff(X.indptr)
            T = dense.astype(np.float32)
            return _Matrix(T, det, T.mean(axis=1, dtype=np.float64),
                           T.var(axis=1, dtype=np.float64))
        # _transform is elementwise, so chunk by chunk in place is the whole
        # array at once; libsize is ready before the threads start.
        data, rows = X.data, X.indices

        def transform(span):
            lo, hi = span
            data[lo:hi] = self._transform(data[lo:hi].astype(np.float64), rows[lo:hi])

        _pmap(transform, [(s, min(data.size, s + PASS_CHUNK))
                          for s in range(0, data.size, PASS_CHUNK)])
        X.eliminate_zeros()
        det = np.diff(X.indptr)
        s1, s2 = np.zeros(F), np.zeros(F)

        def sums(span):
            # bincount over whole features: each feature's entries summed in
            # the same order as one bincount over the matrix.
            g0, g1 = span
            seg = X.data[X.indptr[g0]:X.indptr[g1]]
            cols = np.repeat(np.arange(g1 - g0), det[g0:g1])
            s1[g0:g1] = np.bincount(cols, weights=seg, minlength=g1 - g0)
            s2[g0:g1] = np.bincount(cols, weights=seg.astype(np.float64) ** 2, minlength=g1 - g0)

        _pmap(sums, _feature_spans(X.indptr))
        mean = s1 / n
        var = np.maximum(s2 / n - mean ** 2, 0.0)
        return _Matrix(X, det, mean, var)


class _ModSet(list):
    """The modalities of one meta.json, plus their feature union (`union`,
    built once by _assign_keys)."""
    union: dict


def _assign_keys(mods) -> None:
    """Give every column of every modality its own union key.

    1. Per modality, a label unique within it: the column's own name, or its
       alias. Own names are claimed first, so a column literally called Thy1
       keeps that name; an alias whose name is already taken (CD90.2 after
       CD90.1, both -> Thy1) falls back to the column's own name and becomes
       a row of its own. An exact repeat gets " (2)", " (3)", ...
    2. Labels match across modalities case-insensitively, EXCEPT in a
       case-fold group that one modality holds twice (a var with both Foxp1
       and FOXP1): that group matches by exact case, so neither is lost.
    3. m.labels becomes the union display name of the row each column is on.
    """
    for m in mods:
        aliases = m.entry.get("aliases") or {}
        labels = [None] * len(m.names)
        seen, seen_fold = set(), set()

        def claim(j, lab):
            base, i = lab, 2
            while lab in seen:
                lab, i = f"{base} ({i})", i + 1
            seen.add(lab)
            seen_fold.add(lab.lower())
            labels[j] = lab

        aliased = []
        for j, nm in enumerate(m.names):
            al = aliases.get(nm)
            if al and al != nm:
                aliased.append((j, str(al)))
            else:
                claim(j, nm)
        for j, al in aliased:
            claim(j, m.names[j] if al.lower() in seen_fold else al)
        m.labels = labels

    split = set()
    for m in mods:
        first: dict = {}
        for lab in m.labels:
            f = lab.lower()
            if first.setdefault(f, lab) != lab:
                split.add(f)

    order, display, mask = [], {}, {}
    for m in mods:
        m.keys = [lab if lab.lower() in split else lab.lower() for lab in m.labels]
        m.by_key = {kk: j for j, kk in enumerate(m.keys)}
        for j, kk in enumerate(m.keys):
            if kk not in mask:
                order.append(kk)
                display[kk] = m.labels[j]
                mask[kk] = 0
            mask[kk] |= 1 << m.bit

    # Lookup for _resolve: exact display, exact own name (first modality
    # wins), then case-folded — a set when the fold is ambiguous.
    exact = {display[kk]: kk for kk in order}
    own: dict = {}
    fold: dict = {}

    def add_fold(s, kk):
        f = s.lower()
        prev = fold.get(f)
        if prev is None:
            fold[f] = kk
        elif isinstance(prev, set):
            prev.add(kk)
        elif prev != kk:
            fold[f] = {prev, kk}

    for kk in order:
        add_fold(display[kk], kk)
    aliases_out: dict = {}
    for m in mods:
        m.labels = [display[kk] for kk in m.keys]
        for j, nm in enumerate(m.names):
            kk = m.keys[j]
            own.setdefault(nm, kk)
            add_fold(nm, kk)
            if nm != m.labels[j]:
                aliases_out.setdefault(nm, kk)       # only the row that plots it
    mods.union = {"order": order, "display": display, "mask": mask,
                  "aliases": aliases_out, "exact": exact, "own": own, "fold": fold}


def _modalities(dataset_dir, meta) -> list:
    entries = [m for m in (meta.get("modalities") or []) if isinstance(m, dict)]
    if not entries:
        raise DiffExpError(
            "no_modalities",
            "This dataset declares no modalities. Re-import it and tick the "
            "matrices to compare under Modalities.")

    def build():
        used: set = set(str(e.get("key")) for e in entries if e.get("key"))
        mods = _ModSet(_Modality(dataset_dir, meta, e, i, used) for i, e in enumerate(entries))
        _assign_keys(mods)
        return mods

    key = (dataset_dir, tuple(_fp(os.path.join(dataset_dir, "meta.json"))))
    return _cached(_MODALITY_SETS, 8, key, build)


def _prepare(dataset_dir) -> tuple[dict, list]:
    meta = _load_meta(dataset_dir)
    if meta.get("atlas"):
        raise DiffExpError(
            "atlas_unsupported",
            "Multi-omics needs one converted dataset with one cell order; "
            "sharded atlases are not supported yet. Open a single converted "
            "section instead.")
    return meta, _modalities(dataset_dir, meta)


def _pick(mods, body, key, default_index=None):
    want = body.get(key)
    if want is None and default_index is not None and default_index < len(mods):
        return mods[default_index]
    if not isinstance(want, str) or not want:
        raise DiffExpError(f"missing_{key}", f"Choose modality {key.upper()}.")
    for m in mods:
        if want.lower() in (m.name.lower(), m.key.lower()):
            return m
    raise DiffExpError("unknown_modality",
                       f"{want!r} is not a modality of this dataset.",
                       modalities=[m.name for m in mods])


def _pair(mods, body):
    if len(mods) < 2:
        raise DiffExpError("one_modality",
                           "This needs two modalities; the dataset declares one.")
    a = _pick(mods, body, "a", 0)
    b = _pick(mods, body, "b", 1 if a is mods[0] else 0)
    if a is b:
        raise DiffExpError("same_modality", "Choose two different modalities.")
    return a, b


# ---------------------------------------------------------------------------
# Spatial operators
# ---------------------------------------------------------------------------
def _spatial_ops(dataset_dir, meta, k) -> dict:
    """S (smoothing: self + k NN mean, all cells) and W (row-standardised k-NN
    lag without self, over eligible cells), from moran's per-section graph."""
    def build():
        import scipy.sparse as sp
        # _build_graph, not moran's _get_graph: that cache is keyed on n_cells
        # only, so a re-import with new coordinates would reuse a stale graph;
        # this cache's key carries cells.bin's size and mtime.
        from backend.moran import _build_graph

        g = _build_graph(dataset_dir, meta, k, None)
        n, n_all, idx = g["n"], g["n_all"], g["idx_all"]
        cnt = g["mask"].sum(axis=1)
        rl = np.repeat(np.arange(n), cnt)
        cl = g["nbr"][g["mask"]]
        W = sp.csr_matrix((g["wrow"][rl].astype(np.float32), (rl, cl)), shape=(n, n))
        rowsum = np.asarray(W.sum(axis=1)).ravel()
        s_rows = float((rowsum.astype(np.float64) ** 2).sum())
        deg_all = np.zeros(n_all, dtype=np.float64)
        deg_all[idx] = cnt
        rows = np.concatenate([idx[rl], np.arange(n_all)])
        cols = np.concatenate([idx[cl], np.arange(n_all)])
        S = sp.csr_matrix(((1.0 / (1.0 + deg_all[rows])).astype(np.float32), (rows, cols)),
                          shape=(n_all, n_all))
        return {"S": S, "W": W, "idx": idx, "n": n, "n_all": n_all,
                "all_eligible": n == n_all,
                "lee_factor": (n / s_rows) if s_rows > 0 else float("nan"),
                "n_sections": g["n_sections"], "k": k,
                # The eligible cells of each section (positions among them),
                # when there are several: Lee's L centres within each.
                "groups": (_groups_of(g["sec"]) if g["n_sections"] > 1 else None)}

    key = (dataset_dir, k, int(meta["n_cells"]),
           tuple(_fp(os.path.join(dataset_dir, "cells.bin"))))
    return _cached(_OPS, 4, key, build)


def _groups_of(codes) -> list:
    """Positions 0..n-1 grouped by their section code, ascending within each."""
    codes = np.asarray(codes, dtype=np.int64)
    order = np.argsort(codes, kind="stable")
    return np.split(order, np.flatnonzero(np.diff(codes[order])) + 1)


def _section_groups(dataset_dir, meta) -> Optional[list]:
    """Each section's cells (positions in cells.bin order), when the cells
    carry `section_idx` with more than one section; None otherwise."""
    def build():
        sec = _load_cells_bin(dataset_dir, meta).get("section_idx")
        if sec is None:
            return None
        sec = np.asarray(sec, dtype=np.int64)
        return _groups_of(sec) if np.unique(sec).size > 1 else None

    key = (dataset_dir, int(meta["n_cells"]),
           tuple(_fp(os.path.join(dataset_dir, "cells.bin"))))
    return _cached(_SECTIONS, 4, key, build)


def _center_sections(X, groups, ok=None):
    """_center_ok within each section: X minus each column's mean over the
    section's `ok` cells (every cell when None), 0 outside `ok`. Returns
    (centred X, per-column count of `ok` cells, None without `ok`)."""
    out = np.empty_like(X) if ok is None else np.zeros_like(X)
    cnt = None
    for rows in groups:
        part = X[rows]
        if ok is None:
            out[rows] = part - part.mean(axis=0, dtype=np.float64).astype(X.dtype)
        else:
            c, n_ok = _center_ok(part, ok[rows])
            out[rows] = c
            cnt = n_ok if cnt is None else cnt + n_ok
    return out, cnt


def _is_spatial(meta) -> bool:
    """Real spatial coordinates? A spatial.mode 'none' import stores the
    embedding (or zeros) in x/y, and smoothing over embedding neighbours is
    kNN imputation, not spatial smoothing."""
    return (meta.get("spatial") or {}).get("mode") in ("2d", "3d")


def _all_finite(X) -> bool:
    """np.isfinite(X).all() without the (n x c) bool temporary: min and max
    propagate NaN and are +-inf exactly when an inf is present."""
    return X.size == 0 or bool(np.isfinite(X.min()) and np.isfinite(X.max()))


def _smooth(ops, X):
    """Neighbourhood mean (self + k NN) over each cell's FINITE members, so
    one unmeasured (NaN) cell does not blank its neighbours. One vector or an
    (n x c) block; `ops` None = no smoothing."""
    if ops is None:
        return X
    if _all_finite(X):
        return ops["S"] @ X
    fin = np.isfinite(X)
    num = ops["S"] @ np.where(fin, X, 0).astype(np.float32)
    den = ops["S"] @ fin.astype(np.float32)
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.where(den > 0, num / den, np.nan).astype(np.float32)


def _eligible(ops, X):
    return X if ops["all_eligible"] else X[ops["idx"]]


def _center_ok(X, ok):
    """X minus its per-column mean over `ok`, 0 elsewhere (ok (n,) or (n, c))."""
    ok = np.broadcast_to(ok if ok.ndim == 2 else ok[:, None], X.shape)
    cnt = ok.sum(axis=0)
    Xz = np.where(ok, X, 0)
    with np.errstate(divide="ignore", invalid="ignore"):
        mu = Xz.sum(axis=0, dtype=np.float64) / cnt
    return np.where(ok, X - mu.astype(X.dtype), 0), cnt


def _pearson_cols(X, Y, groups=None) -> np.ndarray:
    """Column-wise Pearson r of two (n x c) blocks over the cells finite in
    BOTH, as feature() does; NaN where constant or under 3 such cells.
    `groups` (each section's rows, several sections only) centres each value
    within its section."""
    ok = np.isfinite(X) & np.isfinite(Y)
    if groups is not None:
        X, cnt = _center_sections(X, groups, None if ok.all() else ok)
        Y, _ = _center_sections(Y, groups, None if ok.all() else ok)
    elif ok.all():
        cnt = None
        X = X - X.mean(axis=0, dtype=np.float64).astype(X.dtype)
        Y = Y - Y.mean(axis=0, dtype=np.float64).astype(Y.dtype)
    else:
        X, cnt = _center_ok(X, ok)
        Y, _ = _center_ok(Y, ok)
    num = np.einsum("ij,ij->j", X, Y, dtype=np.float64)
    den = np.sqrt(np.einsum("ij,ij->j", X, X, dtype=np.float64)
                  * np.einsum("ij,ij->j", Y, Y, dtype=np.float64))
    if cnt is not None:
        den = np.where(cnt >= 3, den, 0.0)
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.where(den > 0, num / den, np.nan)


def _lee_cols(ops, X, Y, ok=None) -> np.ndarray:
    """Column-wise Lee's L over eligible cells (see the module docstring).

    `ok` (bool per cell, or per cell and column) keeps only those values;
    the others enter as z = 0, i.e. at the mean, so they neither add nor
    subtract co-pattern. Without `ok`, non-finite values are left out the
    same way.
    """
    X = _eligible(ops, X)
    Y = _eligible(ops, Y)
    if ok is None:
        fin = np.isfinite(X) & np.isfinite(Y)
        ok = None if fin.all() else fin
    else:
        ok = _eligible(ops, ok)
    groups = ops.get("groups")
    if groups is not None:
        X, _ = _center_sections(X, groups, ok)
        Y, _ = _center_sections(Y, groups, ok)
    elif ok is None:
        X = X - X.mean(axis=0, dtype=np.float64).astype(X.dtype)
        Y = Y - Y.mean(axis=0, dtype=np.float64).astype(Y.dtype)
    else:
        X, _ = _center_ok(X, ok)
        Y, _ = _center_ok(Y, ok)
    LX, LY = ops["W"] @ X, ops["W"] @ Y
    num = np.einsum("ij,ij->j", LX, LY, dtype=np.float64)
    den = np.sqrt(np.einsum("ij,ij->j", X, X, dtype=np.float64)
                  * np.einsum("ij,ij->j", Y, Y, dtype=np.float64))
    with np.errstate(divide="ignore", invalid="ignore"):
        return np.where(den > 0, ops["lee_factor"] * num / den, np.nan)


def _pearson_lee(ops, X, Y, groups=None) -> tuple[np.ndarray, np.ndarray]:
    """(_pearson_cols(X, Y, groups), _lee_cols(ops, X, Y)) of two scratch
    blocks, which it centres IN PLACE. With every value finite and every cell
    eligible the two centre X and Y identically and share |x| |y|, so that
    is done once; the arithmetic is theirs, the bits the same. Otherwise
    (NaN spots, cells without coordinates) it is literally the two calls.
    `groups`: each section's cells, several sections only (centred within)."""
    if ops is None:
        return _pearson_cols(X, Y, groups), np.full(X.shape[1], np.nan)
    if not (ops["all_eligible"] and _all_finite(X) and _all_finite(Y)):
        return _pearson_cols(X, Y, groups), _lee_cols(ops, X, Y)
    if groups is not None:
        for rows in groups:
            X[rows] -= X[rows].mean(axis=0, dtype=np.float64).astype(X.dtype)
            Y[rows] -= Y[rows].mean(axis=0, dtype=np.float64).astype(Y.dtype)
    else:
        X -= X.mean(axis=0, dtype=np.float64).astype(X.dtype)
        Y -= Y.mean(axis=0, dtype=np.float64).astype(Y.dtype)
    den = np.sqrt(np.einsum("ij,ij->j", X, X, dtype=np.float64)
                  * np.einsum("ij,ij->j", Y, Y, dtype=np.float64))
    num_r = np.einsum("ij,ij->j", X, Y, dtype=np.float64)
    LX, LY = ops["W"] @ X, ops["W"] @ Y
    num_l = np.einsum("ij,ij->j", LX, LY, dtype=np.float64)
    with np.errstate(divide="ignore", invalid="ignore"):
        return (np.where(den > 0, num_r / den, np.nan),
                np.where(den > 0, ops["lee_factor"] * num_l / den, np.nan))


def _smooth_label(smooth, k, spatial=True) -> str:
    if not spatial:
        return "unsmoothed (no spatial coordinates)"
    return (f"mean over each cell and its {k} nearest spatial neighbours"
            if smooth else "unsmoothed")


# ---------------------------------------------------------------------------
# /api/multiomics/features
# ---------------------------------------------------------------------------
def _union(mods):
    U = mods.union
    return U["order"], U["display"], U["mask"], U["aliases"]


def _mod_summary(m) -> dict:
    return {"name": m.name, "key": m.key, "kind": m.kind, "mark": m.mark,
            **({"kind_label": m.kind_label} if m.kind_label else {}),
            "source": m.source, "n_features": len(m.names),
            "product": m.pkind, "transform": m.transform, "counts": m.counts,
            "bit": m.bit}


def features(dataset_dir, body) -> dict:
    meta, mods = _prepare(dataset_dir)
    order, display, mask, aliases = _union(mods)
    return {
        "status": "ok",
        "n_cells": int(meta["n_cells"]),
        "modalities": [_mod_summary(m) for m in mods],
        "n_features": len(order),
        "features": [display[kk] for kk in order],
        "mask": [mask[kk] for kk in order],
        "aliases": {src: display[kk] for src, kk in aliases.items()},
    }


# ---------------------------------------------------------------------------
# /api/multiomics/feature
# ---------------------------------------------------------------------------
def _resolve(mods, name) -> Optional[str]:
    """Union key for a query: exact display name, then a column's exact own
    name (CD90.2, CD140a), then case-folded when that is unambiguous."""
    U = mods.union
    q = name.strip()
    kk = U["exact"].get(q)
    if kk is None:
        kk = U["own"].get(q)
    if kk is not None:
        return kk
    hit = U["fold"].get(q.lower())
    if isinstance(hit, set):
        names = sorted(U["display"][x] for x in hit)
        raise DiffExpError("ambiguous_feature",
                           f"{name!r} matches {', '.join(names)}; give the exact case.",
                           candidates=names)
    return hit


def _display_range(fin, p1, p99):
    """(hi, how) for colouring: p99, unless p99 <= p1 (a feature detected in
    under ~1% of cells), then the p99 of the values above p1. p1 / p99
    themselves are returned unchanged."""
    if not fin.size:
        return np.nan, None
    if p99 > p1:
        return p99, "p1-p99"
    rest = fin[fin > p1]
    if rest.size:
        return float(np.percentile(rest, 99)), "detected-p99"
    return p99, "constant"


def feature(dataset_dir, body) -> dict:
    meta, mods = _prepare(dataset_dir)
    name = body.get("feature")
    if not isinstance(name, str) or not name.strip():
        raise DiffExpError("missing_feature", "No feature selected.")
    spatial = _is_spatial(meta)
    smooth = _bool(body, "smooth", True) and spatial
    k = _int(body, "k", DEFAULT_SMOOTH_K, 1, 30)
    kk = _resolve(mods, name)
    if kk is None:
        raise DiffExpError("unknown_feature",
                           f"{name!r} is not a feature of any modality here.")
    ops = _spatial_ops(dataset_dir, meta, k) if spatial else None
    groups = _section_groups(dataset_dir, meta)
    sec_code = None
    if groups is not None:
        sec_code = np.zeros(int(meta["n_cells"]), dtype=np.int64)
        for p, rows in enumerate(groups):
            sec_code[rows] = p
    n = int(meta["n_cells"])
    nan_b64 = None
    rows, vals = [], []
    for m in mods:
        # Keys are unique within a modality, so this is exactly the column
        # the query named; `matched` says which one is drawn.
        j = m.by_key.get(kk)
        if j is None:
            if nan_b64 is None:
                nan_b64 = _b64(np.full(n, np.nan, dtype=np.float32))
            rows.append({"name": m.name, "key": m.key, "kind": m.kind, "mark": m.mark,
                         "present": False, "matched": None, "values_b64": nan_b64,
                         "p1": None, "p99": None, "hi": None, "range": None,
                         "mean": None, "frac_nonzero": None, "transform": m.transform})
            vals.append(None)
            continue
        raw, v = m.column(j)
        if smooth:
            v = _smooth(ops, v)
        v = np.asarray(v, dtype=np.float32)
        fin = v[np.isfinite(v)]
        p1, p99 = (np.percentile(fin, [1, 99]) if fin.size else (np.nan, np.nan))
        hi, how = _display_range(fin, p1, p99)
        rows.append({"name": m.name, "key": m.key, "kind": m.kind, "mark": m.mark,
                     "present": True, "matched": m.names[j], "values_b64": _b64(v),
                     "p1": _num(p1, 6), "p99": _num(p99, 6),
                     "hi": _num(hi, 6), "range": how,
                     "mean": _num(fin.mean() if fin.size else np.nan, 6),
                     "frac_nonzero": _num((np.nan_to_num(raw) != 0).mean(), 5),
                     "transform": m.transform})
        vals.append(v)

    M = len(mods)
    pearson = [[None] * M for _ in range(M)]
    lee = [[None] * M for _ in range(M)]
    present = [i for i in range(M) if vals[i] is not None]
    # Pairwise over the cells finite in BOTH maps (a dense matrix may carry
    # NaN for an unmeasured cell); a constant map gives NaN -> null. No
    # spatial coordinates -> no Lee's L (the matrix stays all null).
    for a in present:
        for b in present:
            if b < a:
                pearson[a][b], lee[a][b] = pearson[b][a], lee[b][a]
                continue
            ok = np.isfinite(vals[a]) & np.isfinite(vals[b])
            if ok.sum() < 3:
                continue
            x = np.where(ok, vals[a], 0).astype(np.float64)
            y = np.where(ok, vals[b], 0).astype(np.float64)
            pearson[a][b] = _num(_pearson_cols(
                x[ok][:, None], y[ok][:, None],
                None if sec_code is None else _groups_of(sec_code[ok]))[0], 4)
            if ops is not None:
                lee[a][b] = _num(_lee_cols(ops, x[:, None], y[:, None], ok)[0], 4)
    state = "smoothed" if smooth else "unsmoothed"
    return {
        "status": "ok",
        "feature": mods.union["display"][kk],
        "query": name,
        "n_cells": n,
        "smooth": smooth,
        "spatial": spatial,
        "k": k,
        "names": [m.name for m in mods],
        "modalities": rows,
        "pearson": pearson,
        "lee_l": lee,
        "summary": {
            "n_present": len(present),
            "spatial": spatial,
            "smoothing": _smooth_label(smooth, k, spatial),
            "method_label": (f"Pearson r and Lee's L ({k}-NN, row-standardised) "
                             f"on the {state} values" if spatial else
                             "Pearson r across cells on the unsmoothed values "
                             "(no spatial coordinates, so no Lee's L)")
                            + ("; centred per section" if groups is not None else ""),
        },
    }


# ---------------------------------------------------------------------------
# /api/multiomics/coupling
# ---------------------------------------------------------------------------
def coupling(dataset_dir, body) -> dict:
    meta, mods = _prepare(dataset_dir)
    A, B = _pair(mods, body)
    spatial = _is_spatial(meta)
    smooth = _bool(body, "smooth", True) and spatial
    include_mt = _bool(body, "include_mt", False)
    k = _int(body, "k", DEFAULT_SMOOTH_K, 1, 30)
    min_frac = body.get("min_frac")
    min_frac = DEFAULT_MIN_FRAC if min_frac is None else min_frac
    if not isinstance(min_frac, (int, float)) or isinstance(min_frac, bool) \
            or not (0.0 <= float(min_frac) < 1.0):
        raise DiffExpError("bad_min_frac", "min_frac must be between 0 and 1.")
    min_frac = float(min_frac)
    params = {"op": "coupling", "a": A.fingerprint, "b": B.fingerprint,
              "cells": _fp(os.path.join(dataset_dir, "cells.bin")),
              "smooth": smooth, "k": k, "min_frac": min_frac, "spatial": spatial,
              "include_mt": include_mt, "version": CACHE_VERSION}
    path = _cache_path(dataset_dir, f"coupling_{_hash(params)}.json")
    hit = _read_json_cache(path)
    if hit is not None:
        return hit

    n = int(meta["n_cells"])
    # Shared features, in A's order. Keys are unique within a modality, so
    # every column (CD45R_B220 as well as CD45, FOXP1 as well as Foxp1) is
    # tested on the row it is drawn on.
    ja, jb, n_mt = [], [], 0
    for j, kk in enumerate(A.keys):
        jj = B.by_key.get(kk)
        if jj is None:
            continue
        if not include_mt and (_MT_RE.match(A.labels[j]) or _MT_RE.match(B.names[jj])):
            n_mt += 1
            continue
        ja.append(j)
        jb.append(jj)
    n_shared = len(ja) + n_mt
    # Independent, so side by side when cold (warm they are cache lookups).
    MA, MB, ops = _pmap(lambda build: build(), [
        A.matrix, B.matrix, lambda: _spatial_ops(dataset_dir, meta, k) if spatial else None])
    ja, jb = np.asarray(ja, dtype=np.int64), np.asarray(jb, dtype=np.int64)
    min_cells = max(MIN_DETECTED_CELLS, int(math.ceil(min_frac * n)))
    keep = (MA.det[ja] >= min_cells) & (MB.det[jb] >= min_cells) if ja.size else np.zeros(0, bool)
    n_low = int((~keep).sum())
    # A gene some section did not measure has no reading on those cells; the
    # correlation below runs over every cell with zeros implicit, so it is
    # left out (counted) rather than correlated over zeros.
    unmeasured = (A.partial_mask()[ja] | B.partial_mask()[jb]) if ja.size else np.zeros(0, bool)
    n_unmeasured = int((keep & unmeasured).sum())
    keep &= ~unmeasured
    ja, jb = ja[keep], jb[keep]
    S = ops if smooth else None
    groups = _section_groups(dataset_dir, meta)

    step = int(min(4096, max(16, BLOCK_FLOATS // max(1, n))))
    chunks = [(s, min(ja.size, s + step)) for s in range(0, ja.size, step)]

    def run(span):
        # block() and _smooth() hand back fresh arrays: scratch for _pearson_lee.
        lo, hi = span
        c = S is not None                  # smoothed: only the values are used
        return _pearson_lee(ops, _smooth(S, MA.block(ja[lo:hi], c)),
                            _smooth(S, MB.block(jb[lo:hi], c)), groups)

    r = np.full(ja.size, np.nan)
    L = np.full(ja.size, np.nan)
    if chunks:
        # numpy and scipy's sparse products release the GIL, so blocks overlap.
        from concurrent.futures import ThreadPoolExecutor
        workers = max(1, min(8, len(chunks), os.cpu_count() or 1))
        with ThreadPoolExecutor(max_workers=workers) as ex:
            for (lo, hi), (rr, ll) in zip(chunks, ex.map(run, chunks)):
                r[lo:hi], L[lo:hi] = rr, ll

    ok = np.isfinite(r)
    n_const = int((~ok).sum())
    order = np.argsort(-np.where(ok, r, -np.inf), kind="stable")
    rows = []
    for rank, i in enumerate((i for i in order if ok[i]), 1):
        a_j, b_j = int(ja[i]), int(jb[i])
        row = {"feature": A.labels[a_j], "r": _num(r[i], 5), "lee_l": _num(L[i], 5),
               "mean_a": _num(MA.mean[a_j], 5), "mean_b": _num(MB.mean[b_j], 5),
               "det_a": _num(MA.det[a_j] / n, 4), "det_b": _num(MB.det[b_j] / n, 4),
               "rank": rank}
        if A.names[a_j] != row["feature"]:
            row["name_a"] = A.names[a_j]
        if B.names[b_j] != row["feature"]:
            row["name_b"] = B.names[b_j]
        rows.append(row)
    edges = np.linspace(-1.0, 1.0, HIST_BINS + 1)
    counts = np.histogram(np.clip(r[ok], -1, 1), bins=edges)[0] if ok.any() else np.zeros(HIST_BINS, int)
    result = {
        "status": "ok",
        "a": A.name,
        "b": B.name,
        "summary": {
            "a": A.name, "b": B.name, "n_cells": n,
            "n_shared": n_shared, "n_excluded_mt": n_mt,
            "n_skipped_low": n_low, "n_skipped_constant": n_const,
            **({"n_skipped_not_measured": n_unmeasured} if n_unmeasured else {}),
            "n_tested": len(rows),
            "median_r": _num(np.median(r[ok]) if ok.any() else np.nan, 4),
            "min_frac": min_frac, "min_cells": min_cells,
            "smooth": smooth, "k": k, "include_mt": include_mt,
            "spatial": spatial,
            "n_sections": (ops["n_sections"] if ops is not None
                           else max(1, len(meta.get("sections") or []))),
            "transform_a": A.transform, "transform_b": B.transform,
            "smoothing": _smooth_label(smooth, k, spatial),
            **({"centring": "per section"} if groups is not None else {}),
            "method_label": (f"Pearson r of {'smoothed ' if smooth else ''}"
                             f"{A.transform} {A.name} vs {B.transform} {B.name}"
                             + (f" · Lee's L ({k}-NN)" if spatial else
                                " across cells (no spatial coordinates, so no Lee's L)")
                             + (" · centred per section" if groups is not None else "")),
        },
        "features": rows,
        "hist": {"edges": [round(float(e), 4) for e in edges],
                 "counts": [int(c) for c in counts]},
        "cached": False,
    }
    _write_json(path, result)
    return result


ROUTES = {"features": features, "feature": feature, "coupling": coupling}
