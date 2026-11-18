"""Online pathway lookups for the Pathways tab: Reactome and Gene Ontology.

The app ships one built-in collection, the 50 MSigDB Hallmark gene sets
(frontend/js/pathways.js, built by scripts/build_pathway_library.py). Reactome
and GO are far larger and change every release, so they are looked up when a
person asks: a search by name, then the genes of the pathway they pick. The
page never talks to those services itself: it asks this server, as it does for
the tool store's index, so the browser stays same-origin, a lookup is made once
for every tab, and a failure comes back as a sentence the panel can show.

  search(source, query)                  -> pathways whose name matches
  genes(source, id, species, evidence)   -> the pathway's genes in that species
  aliases(dataset_dir, species)          -> how this dataset's gene names meet
                                            the current symbols pathways use

SPECIES. A pathway's genes are handed out in the species of the dataset:
  * GO has annotations of its own for mouse and for human (QuickGO filters by
    NCBI taxon), so a mouse term lists mouse genes.
  * Reactome curates HUMAN pathways and infers the other species from them;
    its inferred mouse pathways are far thinner (the unfolded protein response
    keeps 11 of 94 genes, the TCA cycle 10 of 34). So the human pathway is
    used and, for mouse, each gene becomes its mouse orthologs from HGNC HCOP
    (backend/resources/orthologs_human_mouse.tsv.gz). Human genes with no
    mouse ortholog are reported, not dropped silently.

EVIDENCE (GO only). "curated" keeps annotations made by a curator, from
experiments or review (ECO:0000352 "evidence used in manual assertion" and
everything under it) — what MSigDB's own GO sets hold; "all" adds the
electronic, computer-predicted ones.

NAMES. Databases use today's official symbols; a panel may still carry older
ones (Tmem173 for Sting1, Arntl for Bmal1). aliases() reads NCBI Gene's
synonyms for the dataset's species and returns, for this dataset only, the
lower-cased symbols that should find one of its genes: a renamed gene's
current symbol, and the unambiguous aliases of every gene (CD25 -> Il2ra). A
synonym shared by two genes, or one that is another gene's official symbol,
is never used.

Lookups are cached in memory for a day; nothing is written to disk. A saved
pathway keeps its own gene list (My Pathways), so it scores offline later.
"""

from __future__ import annotations

import csv
import gzip
import html
import json
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from collections import OrderedDict

RESOURCES = os.path.join(os.path.dirname(os.path.abspath(__file__)), "resources")

REACTOME_URL = "https://reactome.org/ContentService"
QUICKGO_URL = "https://www.ebi.ac.uk/QuickGO/services"
USER_AGENT = "PointillViz (pathway lookup)"
TIMEOUT_S = 25
MAX_BYTES = 32 << 20
CACHE_TTL_S = 24 * 3600
CACHE_MAX = 400
SEARCH_LIMIT = 60
#: QuickGO rows per term; a term that fills it is reported as truncated.
GO_DOWNLOAD_LIMIT = 50000
#: A set larger than this is flagged as broad: it scores, but says little.
BROAD_GENES = 1500

SPECIES = {
    "human": {"taxon": "9606", "label": "human"},
    "mouse": {"taxon": "10090", "label": "mouse"},
}
SOURCES = ("reactome", "go")
EVIDENCE = ("curated", "all")
_ECO_MANUAL = "ECO:0000352"
_REACTOME_ID = re.compile(r"^R-HSA-\d{1,10}$")
_GO_ID = re.compile(r"^GO:\d{7}$")
_NAME = {"reactome": "Reactome", "go": "Gene Ontology (QuickGO)"}


class PathwayError(Exception):
    """A refusal or failure the panel can show as it is."""

    def __init__(self, code: str, message: str, status: int = 400):
        super().__init__(message)
        self.code, self.message, self.status = code, message, status

    def result(self) -> dict:
        return {"status": "error", "code": self.code, "error": self.message}


# ===========================================================================
# HTTP, with a small in-memory cache
# ===========================================================================
def _base(source: str) -> str:
    """The service root; the environment can point it elsewhere (tests)."""
    env = "POINTILLVIZ_REACTOME_URL" if source == "reactome" else "POINTILLVIZ_QUICKGO_URL"
    return (os.environ.get(env) or (REACTOME_URL if source == "reactome" else QUICKGO_URL)).rstrip("/")


_CACHE: "OrderedDict[tuple, tuple[float, bytes | None]]" = OrderedDict()
_CACHE_LOCK = threading.Lock()


def _get(source: str, path: str, params=None, accept: str = "application/json",
         allow_404: bool = False) -> bytes | None:
    """GET <service><path>?<params>; None for a 404 when `allow_404`."""
    url = _base(source) + path
    if params:
        url += "?" + urllib.parse.urlencode(params, doseq=True)
    key = (accept, url)
    now = time.monotonic()
    with _CACHE_LOCK:
        hit = _CACHE.get(key)
        if hit and now - hit[0] < CACHE_TTL_S:
            _CACHE.move_to_end(key)
            return hit[1]
    name = _NAME[source]
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT, "Accept": accept})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_S) as resp:
            data = resp.read(MAX_BYTES + 1)
    except urllib.error.HTTPError as exc:
        if exc.code == 404 and allow_404:
            data = None
        else:
            raise PathwayError("upstream", f"{name} answered {exc.code} {exc.reason}.", 502)
    except (urllib.error.URLError, OSError) as exc:
        raise PathwayError("offline", f"{name} could not be reached. Check the internet "
                                      "connection and try again.", 503) from exc
    if data is not None and len(data) > MAX_BYTES:
        raise PathwayError("upstream", f"{name} sent more than {MAX_BYTES >> 20} MB.", 502)
    with _CACHE_LOCK:
        _CACHE[key] = (now, data)
        _CACHE.move_to_end(key)
        while len(_CACHE) > CACHE_MAX:
            _CACHE.popitem(last=False)
    return data


def _json(data: bytes | None, source: str):
    try:
        return json.loads(data.decode("utf-8")) if data else None
    except (UnicodeDecodeError, ValueError):
        raise PathwayError("upstream", f"{_NAME[source]} sent an answer that is not JSON.", 502)


_BLOCK_TAG = re.compile(r"</?(?:p|br|div|li|ul|ol|h[1-6]|tr|td|th|table)\b[^>]*>", re.I)


def _plain(text) -> str:
    """Text with any markup removed: a block tag (a paragraph of a summary)
    becomes a space, an inline one (a search highlight, even inside a word,
    as in <span>WNT</span>5A) nothing."""
    s = _BLOCK_TAG.sub(" ", str(text or ""))
    s = html.unescape(re.sub(r"<[^>]+>", "", s))
    s = re.sub(r"\s+", " ", s).strip()
    return re.sub(r"\s+([.,;:!?)])", r"\1", s)


def _release(source: str) -> str | None:
    """Reactome's release number or GO's release date; None if unknown."""
    try:
        if source == "reactome":
            data = _get("reactome", "/data/database/version", accept="text/plain")
            v = (data or b"").decode("utf-8", "replace").strip()
            return v if re.fullmatch(r"\d{1,4}", v) else None
        about = _json(_get("go", "/ontology/go/about"), "go") or {}
        ts = (about.get("go") or {}).get("timestamp")
        return ts if isinstance(ts, str) and re.fullmatch(r"\d{4}-\d{2}-\d{2}", ts) else None
    except PathwayError:
        return None


def _check_source(source) -> str:
    if source not in SOURCES:
        raise PathwayError("bad_request", f"Unknown pathway source {source!r} "
                                          f"(expected one of {', '.join(SOURCES)}).")
    return source


def _check_species(species) -> str:
    if species not in SPECIES:
        raise PathwayError("bad_request", f"Unknown species {species!r} (expected human or mouse).")
    return species


# ===========================================================================
# Search
# ===========================================================================
def search(source: str, query: str, limit: int = SEARCH_LIMIT) -> dict:
    """{status, source, query, results: [{id, name}], release}.

    Reactome: its human pathways (the ones it curates). GO: biological
    processes only, obsolete terms left out. A query that is itself an ID
    (R-HSA-195721, GO:0001666) returns that one entry."""
    _check_source(source)
    q = re.sub(r"\s+", " ", str(query or "")).strip()
    if not q:
        raise PathwayError("bad_request", "Type a pathway name to search for.")
    if len(q) > 200:
        raise PathwayError("bad_request", "That search is longer than 200 characters.")
    limit = max(1, min(int(limit or SEARCH_LIMIT), 200))
    results = []
    if source == "reactome":
        if _REACTOME_ID.match(q.upper()):
            info = _json(_get("reactome", f"/data/query/{q.upper()}", allow_404=True), source)
            if info and info.get("displayName"):
                results.append({"id": q.upper(), "name": _plain(info["displayName"])})
        else:
            data = _get("reactome", "/search/query", {
                "query": q, "species": "Homo sapiens", "types": "Pathway",
                "cluster": "true", "rows": limit}, allow_404=True)
            seen = set()
            for group in (_json(data, source) or {}).get("results") or []:
                for e in group.get("entries") or []:
                    sid = e.get("stId") or e.get("id")
                    if isinstance(sid, str) and _REACTOME_ID.match(sid) and sid not in seen:
                        seen.add(sid)
                        results.append({"id": sid, "name": _plain(e.get("name"))})
    else:
        if _GO_ID.match(q.upper()):
            term = _go_term(q.upper())
            if term and term["aspect"] == "biological_process" and not term["obsolete"]:
                results.append({"id": q.upper(), "name": term["name"]})
        else:
            data = _get("go", "/ontology/go/search", {"query": q, "limit": 200})
            for r in (_json(data, source) or {}).get("results") or []:
                rid = r.get("id")
                if (isinstance(rid, str) and _GO_ID.match(rid) and not r.get("isObsolete")
                        and r.get("aspect") == "biological_process"):
                    results.append({"id": rid, "name": _plain(r.get("name"))})
    return {"status": "ok", "source": source, "query": q,
            "results": results[:limit], "release": _release(source)}


def _go_term(goid: str) -> dict | None:
    d = _json(_get("go", f"/ontology/go/terms/{goid}", allow_404=True), "go") or {}
    rows = d.get("results") or []
    if not rows:
        return None
    r = rows[0]
    return {"name": _plain(r.get("name")), "aspect": r.get("aspect"),
            "obsolete": bool(r.get("isObsolete")),
            "definition": _plain((r.get("definition") or {}).get("text"))}


# ===========================================================================
# Genes of one pathway
# ===========================================================================
_ORTHO = None
_ORTHO_LOCK = threading.Lock()


def _read_tsv_gz(name: str):
    with gzip.open(os.path.join(RESOURCES, name), "rt", encoding="utf-8") as fh:
        for row in csv.reader((ln for ln in fh if not ln.startswith("#")), delimiter="\t"):
            if row:
                yield row


def orthologs() -> dict:
    """human symbol -> sorted list of its mouse orthologs (HGNC HCOP)."""
    global _ORTHO
    with _ORTHO_LOCK:
        if _ORTHO is None:
            out = {}
            for row in _read_tsv_gz("orthologs_human_mouse.tsv.gz"):
                if len(row) >= 2 and row[0] and row[1]:
                    out.setdefault(row[0], set()).add(row[1])
            _ORTHO = {h: sorted(m) for h, m in out.items()}
        return _ORTHO


def genes(source: str, pid: str, species: str, evidence: str = "curated") -> dict:
    """The genes of one pathway, in `species`.

    {status, source, id, name, description, url, release, species, evidence,
     genes, n_source, mapped: [{from, to}], unmapped, broad, truncated}
    `mapped` lists the human genes whose mouse ortholog has another name;
    `unmapped` the human genes with no mouse ortholog."""
    _check_source(source)
    _check_species(species)
    pid = str(pid or "").strip().upper()
    if source == "reactome":
        if not _REACTOME_ID.match(pid):
            raise PathwayError("bad_request", f"{pid or 'An empty ID'} is not a Reactome human "
                                              "pathway ID (R-HSA-…).")
        info = _json(_get("reactome", f"/data/query/{pid}", allow_404=True), source)
        if not info:
            raise PathwayError("not_found", f"Reactome has no pathway {pid}.", 404)
        ents = _json(_get("reactome", f"/data/participants/{pid}/referenceEntities",
                          allow_404=True), source) or []
        human = sorted({e["geneName"][0] for e in ents if isinstance(e, dict)
                        and isinstance(e.get("geneName"), list) and e["geneName"]
                        and isinstance(e["geneName"][0], str) and e["geneName"][0]})
        summ = info.get("summation") or []
        description = _plain(summ[0].get("text")) if summ and isinstance(summ[0], dict) else ""
        out_genes, mapped, unmapped = human, [], []
        if species == "mouse":
            orth = orthologs()
            acc = set()
            for h in human:
                ms = orth.get(h)
                if not ms:
                    unmapped.append(h)
                    continue
                for m in ms:
                    acc.add(m)
                    if m.upper() != h.upper():
                        mapped.append({"from": h, "to": m})
            out_genes = sorted(acc)
        return {"status": "ok", "source": source, "id": pid,
                "name": _plain(info.get("displayName")) or pid, "description": description,
                "url": f"https://reactome.org/content/detail/{pid}",
                "release": _release(source), "species": species, "evidence": None,
                "genes": out_genes, "n_source": len(human), "mapped": mapped,
                "unmapped": unmapped, "broad": len(out_genes) > BROAD_GENES, "truncated": False}

    if not _GO_ID.match(pid):
        raise PathwayError("bad_request", f"{pid or 'An empty ID'} is not a GO term ID (GO:…).")
    if evidence not in EVIDENCE:
        raise PathwayError("bad_request", f"Unknown evidence {evidence!r} (curated or all).")
    term = _go_term(pid)
    if not term:
        raise PathwayError("not_found", f"Gene Ontology has no term {pid}.", 404)
    params = [("goId", pid), ("goUsage", "descendants"),
              ("goUsageRelationships", "is_a,part_of,occurs_in"),
              ("taxonId", SPECIES[species]["taxon"]), ("taxonUsage", "exact"),
              ("geneProductType", "protein"), ("selectedFields", "symbol,qualifier"),
              ("downloadLimit", str(GO_DOWNLOAD_LIMIT))]
    if evidence == "curated":
        params += [("evidenceCode", _ECO_MANUAL), ("evidenceCodeUsage", "descendants")]
    data = _get("go", "/annotation/downloadSearch", params, accept="text/tsv") or b""
    lines = [ln for ln in data.decode("utf-8", "replace").splitlines() if ln.strip()]
    head = [h.strip().upper() for h in (lines[0].split("\t") if lines else [])]
    si = next((i for i, h in enumerate(head) if "SYMBOL" in h), 0)
    qi = next((i for i, h in enumerate(head) if "QUALIFIER" in h), 1)
    found = set()
    for ln in lines[1:]:
        c = ln.split("\t")
        if len(c) > max(si, qi) and c[si] and not c[qi].upper().startswith("NOT"):
            found.add(c[si])
    out_genes = sorted(found)
    return {"status": "ok", "source": source, "id": pid, "name": term["name"] or pid,
            "description": term["definition"],
            "url": f"https://www.ebi.ac.uk/QuickGO/term/{pid}",
            "release": _release(source), "species": species, "evidence": evidence,
            "genes": out_genes, "n_source": len(out_genes), "mapped": [], "unmapped": [],
            "broad": len(out_genes) > BROAD_GENES,
            "truncated": len(lines) - 1 >= GO_DOWNLOAD_LIMIT}


# ===========================================================================
# The dataset's gene names against current symbols
# ===========================================================================
_SYN: dict = {}
_SYN_LOCK = threading.Lock()
_ALIASES: dict = {}
_ALIASES_LOCK = threading.Lock()


def _synonyms(species: str) -> dict:
    """{official: set(UPPER symbols), syn_of: UPPER symbol -> [synonyms],
        alias_to: UPPER alias -> set(official symbols)} from NCBI Gene."""
    with _SYN_LOCK:
        if species not in _SYN:
            official, syn_of, alias_to = set(), {}, {}
            for row in _read_tsv_gz(f"gene_synonyms_{species}.tsv.gz"):
                sym = row[0]
                official.add(sym.upper())
                syns = [s for s in (row[1].split("|") if len(row) > 1 and row[1] else []) if s]
                if syns:
                    syn_of.setdefault(sym.upper(), []).extend(syns)
                for s in syns:
                    if s.upper() != sym.upper():
                        alias_to.setdefault(s.upper(), set()).add(sym)
            _SYN[species] = {"official": official, "syn_of": syn_of, "alias_to": alias_to}
        return _SYN[species]


def alias_map(names, species: str) -> tuple[dict, dict]:
    """(aliases, renamed) for a list of dataset gene names.

    aliases: lower-cased symbol -> dataset gene, for every symbol that should
             find one of these genes without matching it directly;
    renamed: dataset gene -> its current official symbol, for genes the
             dataset carries under an older name."""
    t = _synonyms(_check_species(species))
    official, syn_of, alias_to = t["official"], t["syn_of"], t["alias_to"]
    ds = {}
    for g in names:
        if isinstance(g, str) and g:
            ds.setdefault(g.upper(), g)
    aliases, renamed = {}, {}
    # The dataset's own name for each gene, keyed by that gene's CURRENT symbol.
    current = {}
    for G, g in ds.items():
        if G in official:
            current[G] = g
            continue
        cands = alias_to.get(G) or ()
        if len(cands) == 1:
            cur = next(iter(cands))
            if cur.upper() not in ds:
                renamed[g] = cur
                current[cur.upper()] = g
                aliases[cur.lower()] = g
    # Unambiguous aliases of each gene, never another gene's symbol.
    for CUR, g in current.items():
        for s in syn_of.get(CUR, ()):
            S = s.upper()
            if S in official or S in ds or len(alias_to.get(S, ())) != 1:
                continue
            aliases.setdefault(s.lower(), g)
    return aliases, renamed


def aliases(dataset_dir: str, species: str) -> dict:
    """{status, species, aliases, renamed, n_genes} for one dataset, cached
    until its gene index or meta changes."""
    from backend.dataset_summary import _gene_names
    _check_species(species)
    meta_path = os.path.join(dataset_dir, "meta.json")
    stamp = []
    for p in (meta_path, os.path.join(dataset_dir, "gene_index.json")):
        try:
            st = os.stat(p)
            stamp.append((st.st_mtime_ns, st.st_size))
        except OSError:
            stamp.append(None)
    key = (os.path.realpath(dataset_dir), species, tuple(stamp))
    with _ALIASES_LOCK:
        if key in _ALIASES:
            return _ALIASES[key]
    try:
        with open(meta_path, encoding="utf-8") as fh:
            meta = json.load(fh)
    except (OSError, ValueError) as exc:
        raise PathwayError("bad_dataset", f"The dataset's meta.json could not be read ({exc}).", 500)
    names = _gene_names(dataset_dir, meta)
    al, rn = alias_map(names, species)
    out = {"status": "ok", "species": species, "aliases": al, "renamed": rn,
           "n_genes": len(names)}
    with _ALIASES_LOCK:
        if len(_ALIASES) > 32:
            _ALIASES.clear()
        _ALIASES[key] = out
    return out
