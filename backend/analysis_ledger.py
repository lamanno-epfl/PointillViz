"""The Analysis Ledger — an index over the results this app already cached.

Every analysis tab persists its result under
`datasets/<name>/{coloc,de,moran,community,lr}_cache/`. This module turns the
caches into a catalogue the tool layer can hand to the model: what was
computed, with which parameters, on how many cells, and where the full payload
lives — so the Assistant quotes a result the user already has instead of
recomputing it differently, with two numbers that look equally official.

The files are the ground truth, not the filenames. Filename hashes are only
sometimes derivable from parameters (community keys include st_mtime_ns; coloc
limits keys include a source fingerprint; atlas coloc names are param-hash +
56-hex composition keys), so the index is built by READING each file — the one
approach that works for all of them.

Three self-description schemes exist on disk, and all three are handled:

  a. a "summary" dict        de_cache/<sha1>.json; moran_cache global_*,
                             local_*, match_*, similar_*
  b. a "params" dict beside  moran_cache hotspots_*; community_cache/*;
     flat metadata           lr_cache pairs_* / score_*
  c. flat top-level keys,    coloc_cache results, limits-v1-* and
     no wrapper at all         ladder-v1-* (the matrix at every k/radius)

moran_cache is shared by THREE modules (moran.py, similar_genes.py,
annotation_match.py), so a file's kind is keyed on its filename prefix plus the
payload block it actually carries — never on the directory alone.

Scale: a moran local_*.json stores one class per cell, and up to
moran.MAX_LOCAL_CACHE of them are kept per dataset. Files over
FULL_PARSE_MAX are therefore never json.load'ed by index(): only the first
HEAD_BYTES are read and the longest complete top-level prefix is parsed with a
balanced-brace scanner. Every producer writes its summary/params block before
its per-cell tail, so the head always carries the metadata that matters.
read() loads the full payload regardless of size — trimming for a context
window is the tool layer's job, not this module's.

Deliberately stdlib-only (json/os/hashlib-free even), so the tool layer and
agent-side scripts can import it with no numpy and no SDK present.
"""

from __future__ import annotations

import json
import os
from typing import Optional

# Every directory a producer writes results into. Anything else under a
# dataset (plugin_cache, images, polygons, ...) is not an analysis result and
# read() refuses to serve it — the containment boundary as well as the scan
# list.
CACHE_DIRS = ("coloc_cache", "de_cache", "moran_cache", "community_cache",
              "lr_cache", "multiomics_cache")

# Above FULL_PARSE_MAX bytes a file is head-indexed; HEAD_BYTES is sized to
# cover every producer's early metadata block, including the candidate gene
# list hotspots writes before its params.
FULL_PARSE_MAX = 256 * 1024
HEAD_BYTES = 16 * 1024

# Kinds whose payload (or binary sidecar) carries one value per cell — the
# tool layer must not inline these, and a consumer aligning them to ds.coords
# needs to know they exist.
PERCELL_KINDS = frozenset(
    {"moran_local", "moran_hotspots", "overlap", "community", "lr_score"})

# moran_cache prefixes, one per producer entry point. Unprefixed files there
# (none today) stay unindexed rather than guessed at.
_MORAN_PREFIXES = (
    ("global_", "moran_global"), ("local_", "moran_local"),
    ("hotspots_", "moran_hotspots"), ("match_", "match"),
    ("similar_", "similar"), ("overlap_", "overlap"),
)
_LR_PREFIXES = (("pairs_", "lr_pairs"), ("score_", "lr_score"))
# multiomics_cache also holds .npy library-size sidecars; only this .json
# prefix is a result.
_MO_PREFIXES = (("coupling_", "mo_coupling"),)

# The self-description block each kind is expected to carry (scheme a/b).
# Used to CONFIRM a prefix-derived kind against the payload shape: a file
# whose block is missing still gets indexed under its prefix, but with an
# empty `describes` instead of one invented from the wrong keys.
_EXPECTED_BLOCK = {
    "de": "summary", "moran_global": "summary", "moran_local": "summary",
    "match": "summary", "similar": "summary",
    "moran_hotspots": "params", "community": "params",
    "lr_pairs": "params", "lr_score": "params",
    "mo_coupling": "summary",
}


def _classify(cache_dir: str, fname: str) -> Optional[str]:
    """Kind for one .json filename, or None for files that are not results
    (de_cache/total_counts.npy-style sidecars are filtered before this by the
    .json check; unknown moran/lr prefixes land here)."""
    if cache_dir == "de_cache":
        return "de"
    if cache_dir == "moran_cache":
        for prefix, kind in _MORAN_PREFIXES:
            if fname.startswith(prefix):
                return kind
        return None
    if cache_dir == "coloc_cache":
        if fname.startswith("limits-v1-"):
            return "coloc_limits"
        if fname.startswith("ladder-v1-"):
            return "coloc_ladder"
        return "coloc"
    if cache_dir == "community_cache":
        return "community"
    if cache_dir == "multiomics_cache":
        for prefix, kind in _MO_PREFIXES:
            if fname.startswith(prefix):
                return kind
        return None
    if cache_dir == "lr_cache":
        for prefix, kind in _LR_PREFIXES:
            if fname.startswith(prefix):
                return kind
        return None
    return None


def _parse_head(text: str) -> dict:
    """The longest complete top-level prefix of a (possibly truncated) JSON
    object, as a dict.

    Walks the characters once, tracking string/escape state and brace depth,
    and remembers every top-level comma — the last one marks the end of the
    last COMPLETE key/value pair, so `text[:cut] + "}"` is valid JSON no
    matter what the truncation sliced through. This is what lets index() read
    16 KB of a multi-megabyte per-cell file and still recover its summary:
    every producer writes the metadata before the tail array.
    """
    depth = 0
    in_str = False
    esc = False
    last_cut = -1
    for i, ch in enumerate(text):
        if esc:
            esc = False
            continue
        if in_str:
            if ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
            continue
        if ch == '"':
            in_str = True
        elif ch in "{[":
            depth += 1
        elif ch in "}]":
            depth -= 1
            if depth == 0:                     # whole document fit in the head
                try:
                    out = json.loads(text[:i + 1])
                    return out if isinstance(out, dict) else {}
                except ValueError:
                    return {}
        elif ch == "," and depth == 1:
            last_cut = i
    if last_cut < 0:
        return {}
    try:
        out = json.loads(text[:last_cut] + "}")
        return out if isinstance(out, dict) else {}
    except ValueError:
        return {}


def _load_payload(path: str, size: int) -> tuple[dict, str]:
    """(payload-or-prefix, "full"|"head"). A corrupt small file yields an
    empty payload rather than an exception: one bad cache entry must not
    take the whole ledger down."""
    if size <= FULL_PARSE_MAX:
        try:
            with open(path, "r", encoding="utf-8") as f:
                out = json.load(f)
            return (out if isinstance(out, dict) else {}), "full"
        except (ValueError, OSError):
            return {}, "full"
    try:
        with open(path, "rb") as f:
            head = f.read(HEAD_BYTES)
    except OSError:
        return {}, "head"
    # errors="replace": the byte cut can split a multi-byte character, and the
    # mangled char sits past the last complete pair anyway.
    return _parse_head(head.decode("utf-8", "replace")), "head"


def _pick(block: dict, keys: tuple) -> dict:
    # Present-but-null keys are kept: a stored section_filter of null MEANS
    # "all sections", which is information; a key the producer never wrote is
    # omitted rather than invented.
    return {k: block[k] for k in keys if k in block}


def _describes(kind: str, payload: dict, sidecar: Optional[str]) -> dict:
    """Best-effort normalized description per kind. Absent keys are omitted —
    a payload missing some keys degrades to a thinner entry, never to an error."""
    block = payload.get(_EXPECTED_BLOCK.get(kind, ""), None)
    block = block if isinstance(block, dict) else {}

    if kind == "de":
        return _pick(block, ("field_label", "group_a", "group_b",
                             "method_label", "n_cells_a", "n_cells_b",
                             "section_filter"))
    if kind == "moran_global":
        # n_cells / n_cells_total / n_sections are what tell a whole-dataset
        # ranking from a section-restricted one — not every entry carries
        # the summary's own section_filter key, and both look alike
        # otherwise.
        return _pick(block, ("k", "min_pct", "section_filter", "n_cells",
                             "n_cells_total", "n_sections", "method_label",
                             "n_genes_tested"))
    if kind == "moran_local":
        d = _pick(payload, ("gene",))
        d.update(_pick(block, ("k", "alpha", "min_pct", "n_cells",
                               "section_filter")))
        return d
    if kind == "moran_hotspots":
        d = _pick(block, ("k", "min_pct", "alpha"))
        d.update(_pick(payload, ("n_genes", "n_candidates")))
        if sidecar is not None:
            n_genes = payload.get("n_candidates")
            n_bytes = payload.get("n_bytes")
            n = payload.get("n_cells")
            if n_genes is not None and n_bytes is not None and n is not None:
                d["how_to_load"] = (
                    f"masks = np.unpackbits(np.fromfile('<dataset_dir>/{sidecar}', "
                    f"dtype=np.uint8).reshape({n_genes}, {n_bytes}), axis=1)"
                    f"[:, :{n}].astype(bool)  # row i = hotspot mask of the "
                    "i-th gene in this entry's JSON 'genes' list, over the "
                    "graph's eligible cells")
        return d
    if kind == "similar":
        return _pick(block, ("gene", "metric", "candidate_limit",
                             "n_candidates", "n_hotspot", "n_cells"))
    if kind == "match":
        d = _pick(block, ("gene", "metric", "n_hotspot", "n_annotations",
                          "n_cells"))
        best = payload.get("best")
        if isinstance(best, dict):
            if "annotation" in best:
                d["best_annotation"] = best["annotation"]
            if "level" in best:
                d["best_level"] = best["level"]
        return d
    if kind == "overlap":
        return _pick(payload, ("gene", "candidate"))
    if kind == "coloc":
        return _pick(payload, ("mode", "k", "radius", "section_filter",
                               "n_types", "n_cells_used"))
    if kind == "coloc_ladder":
        d = _pick(payload, ("mode", "rung_param", "section_filter", "max_distance",
                            "n_types", "n_cells_used", "thinned_by"))
        rungs = payload.get("rungs")
        if isinstance(rungs, list) and rungs:
            d["rungs"] = {"first": rungs[0], "last": rungs[-1], "count": len(rungs)}
        n_types = payload.get("n_types")
        if isinstance(rungs, list) and n_types:
            dt = "'<u4'" if payload.get("dtype") == "u32" else "'<u2'"
            d["how_to_load"] = (
                f"present = np.frombuffer(base64.b64decode(p['present_b64']), dtype={dt})"
                f".reshape({len(rungs)}, {n_types}, {n_types})  # [rung][A][B]: cells of "
                "type A with >=1 type-B neighbour at that rung; / counts_per_type[A] "
                "is /api/colocalize's matrix there (diagonal forced to 1)")
        return d
    if kind == "coloc_limits":
        d = _pick(payload, ("n_cells_used", "dims"))
        # These files describe their OUTPUT (safe UI slider ranges) but not
        # their input: no section_filter, no atlas composition. Saying so here
        # keeps the model from citing them as evidence about a specific view.
        d["note"] = ("UI slider limits derived from one cached spatial "
                     "population; they record neither a section filter nor an "
                     "atlas composition, so they cannot be attributed to a "
                     "specific view of a multi-section dataset.")
        return d
    if kind == "community":
        d = dict(block)                        # HDBSCAN params, spread flat
        d.update(_pick(payload, ("method", "embedding", "detail", "n_cells",
                                 "n_valid", "n_communities")))
        if sidecar is not None:
            n = payload.get("n_cells")
            if n is not None:
                d["how_to_load"] = (
                    f"raw = np.fromfile('<dataset_dir>/{sidecar}', "
                    f"dtype=np.uint8); labels = raw[:{n}*4].view('<i4'); "
                    f"confidence = raw[{n}*4:].view('<f4')  # canonical cell "
                    "order; label -1 = noise, -2 = no embedding coordinate")
        return d
    if kind == "lr_pairs":
        d = _pick(block, ("resource", "min_pct", "section_filter"))
        summary = payload.get("summary")
        if isinstance(summary, dict) and "reported" in summary:
            d["n_pairs"] = summary["reported"]
        return d
    if kind == "lr_score":
        return _pick(block, ("ligand", "receptor", "statistic", "k", "radius",
                             "section_filter", "graph", "kernel", "bandwidth",
                             "cutoff", "local", "mask_negatives", "n_perms",
                             "nz_prop", "thresh"))
    if kind == "mo_coupling":
        return _pick(block, ("a", "b", "n_cells", "n_tested", "median_r",
                             "smooth", "k", "min_frac", "method_label"))
    return {}


def index(dataset_dir: str) -> dict:
    """Catalogue every cached analysis result under one dataset.

    Entries come back newest-first — the result the user just produced is the
    one they are most likely asking about. Nothing is capped here; the tool
    layer decides how much of the catalogue fits a context window.
    """
    dataset_dir = os.path.realpath(dataset_dir)
    dataset = os.path.basename(dataset_dir)
    entries: list[dict] = []
    for cdir in CACHE_DIRS:
        folder = os.path.join(dataset_dir, cdir)
        if not os.path.isdir(folder):
            continue
        try:
            names = sorted(os.listdir(folder))
        except OSError:
            continue
        # .bin files are sidecars of a .json entry, never entries themselves;
        # anything else (total_counts.npy, tmp files) is not a result at all.
        bins = {n for n in names if n.endswith(".bin")}
        for fname in names:
            if not fname.endswith(".json"):
                continue
            kind = _classify(cdir, fname)
            if kind is None:
                continue
            path = os.path.join(folder, fname)
            try:
                st = os.stat(path)
            except OSError:
                continue                       # deleted between listdir and stat
            payload, indexed_from = _load_payload(path, st.st_size)
            stem = fname[:-len(".json")]
            sidecar = (f"{cdir}/{stem}.bin"
                       if f"{stem}.bin" in bins else None)
            entries.append({
                "kind": kind,
                "file": f"{cdir}/{fname}",
                "bytes": int(st.st_size),
                "mtime": float(st.st_mtime),
                "describes": _describes(kind, payload, sidecar),
                "percell": kind in PERCELL_KINDS,
                "sidecar": sidecar,
                "indexed_from": indexed_from,
            })

    # An id must mean the same FILE for as long as that file exists, whatever
    # else gets written beside it: the model lists, then reads, and the app
    # writes new cache files in between (a limits file per population change,
    # a hotspots file per parameter set). So the 12 id characters are taken
    # from the HASH part of the stem — after the kind's fixed prefix — which
    # is 48 bits of sha1 rather than 2 hex digits behind "limits-v1-"; and
    # the vanishingly rare collision is resolved symmetrically, every member
    # of the colliding group carrying its full stem, so a newcomer can never
    # take over an id that resolved to another file a moment ago (it can
    # only make the short id disappear, which read() reports as unknown).
    def _hash_part(e: dict) -> str:
        stem = os.path.basename(e["file"])[:-len(".json")]
        for prefix, _kind in (_MORAN_PREFIXES + _LR_PREFIXES + _MO_PREFIXES
                              + (("limits-v1-", None), ("ladder-v1-", None))):
            if stem.startswith(prefix):
                return stem[len(prefix):]
        return stem

    groups: dict[str, list] = {}
    for e in entries:
        groups.setdefault(f"{e['kind']}:{_hash_part(e)[:12]}", []).append(e)
    for short, members in groups.items():
        if len(members) == 1:
            members[0]["id"] = short
        else:
            for e in members:
                e["id"] = f"{e['kind']}:{os.path.basename(e['file'])[:-len('.json')]}"

    entries.sort(key=lambda e: (-e["mtime"], e["file"]))
    return {
        "dataset": dataset,
        "entries": entries,
        "n_entries": len(entries),
        "note": ("Analyses this app already computed and cached on disk for "
                 f"'{dataset}', newest first. These are the exact numbers the "
                 "user saw in the viewer — prefer reading one over "
                 "recomputing it differently. Entries with indexed_from="
                 "'head' were too large to parse fully, so only their early "
                 "metadata is shown; read(id) loads the whole payload. "
                 "percell entries carry one value per cell (in the payload or "
                 "the .bin sidecar named beside them). The files' own "
                 "'cached' field is a write-time artefact, always false — "
                 "ignore it."),
    }


def read(dataset_dir: str, id_or_relpath: str) -> dict:
    """Full JSON payload of one ledger entry, by id or by cache-relative path.

    Containment is judged on realpath against this dataset's known cache
    directories — a traversal, an absolute path, or a symlink pointing
    elsewhere is refused, because this function is reachable from a tool the
    model calls with a string it composed itself.
    """
    dataset_dir = os.path.realpath(dataset_dir)
    ref = str(id_or_relpath)
    if ":" in ref and "/" not in ref and os.sep not in ref:
        idx = index(dataset_dir)
        match = next((e for e in idx["entries"] if e["id"] == ref), None)
        if match is None:
            raise KeyError(
                f"unknown ledger id {ref!r} for dataset "
                f"'{idx['dataset']}'; valid ids: {_id_listing(idx)}")
        ref = match["file"]

    # Refused BEFORE resolution, not only after: a reference with a `..`
    # component or an absolute path can resolve back inside the caches (the
    # dataset's own parent, re-entered) and pass the containment test below,
    # yet nothing legitimate ever composes one — ids and cache-relative paths
    # are the whole vocabulary. Treat the shape itself as the escape attempt.
    if os.path.isabs(ref) or ".." in ref.replace(os.sep, "/").split("/"):
        raise ValueError(
            f"{ref!r} is not a cache-relative path; use an entry id from "
            "list_analyses or a relative path such as de_cache/<hash>.json.")
    target = os.path.realpath(os.path.join(dataset_dir, ref))
    contained = False
    for cdir in CACHE_DIRS:
        base = os.path.realpath(os.path.join(dataset_dir, cdir))
        if target.startswith(base + os.sep):
            contained = True
            break
    if not contained:
        raise ValueError(
            f"{ref!r} is outside this dataset's analysis caches "
            f"({', '.join(CACHE_DIRS)}); the ledger only serves cached "
            "analysis results.")
    if not target.endswith(".json"):
        raise ValueError(
            f"{ref!r} is a binary sidecar, not a JSON result — load it with "
            "numpy using the snippet in its entry's describes.how_to_load.")
    if not os.path.isfile(target):
        raise KeyError(
            f"{ref!r} does not exist (anymore?) in this dataset's caches; "
            f"valid ids: {_id_listing(index(dataset_dir))}")
    with open(target, "r", encoding="utf-8") as f:
        return json.load(f)


def _id_listing(idx: dict, cap: int = 40) -> str:
    """The valid ids, capped: an error message listing thousands of local_*
    entries would itself flood the context it is meant to fix."""
    ids = [e["id"] for e in idx["entries"]]
    if len(ids) > cap:
        return ", ".join(ids[:cap]) + f", ... (+{len(ids) - cap} more)"
    return ", ".join(ids) if ids else "(none — no cached analyses yet)"
