#!/usr/bin/env python3
"""Build the Pathways tab's offline data from pinned public downloads.

The app ships one built-in collection, the 50 MSigDB Hallmark gene sets, and
looks Reactome and Gene Ontology up online (backend/pathways.py). Everything it
needs offline is generated here, never edited by hand:

  frontend/js/pathways.js
      The Hallmarks for human (MSigDB H) and mouse (MSigDB MH, MSigDB's own
      mapping through Alliance Genome orthologs), release 2026.2, unmodified;
      each with its official one-line description and its process category
      from Liberzon et al. 2015, Table 1.
  backend/resources/orthologs_human_mouse.tsv.gz
      HGNC HCOP human -> mouse orthologs predicted by at least
      HCOP_MIN_SUPPORT resources. Maps a Reactome pathway's human genes to
      mouse (Reactome's own mouse pathways are inferred and much thinner).
  backend/resources/gene_synonyms_{human,mouse}.tsv.gz
      NCBI Gene symbols and their synonyms, so a gene a pathway names by its
      current symbol still finds a panel that measured it under an older name
      (Sting1 / Tmem173, Bmal1 / Arntl).

Licences: MSigDB CC BY 4.0, HCOP CC0, NCBI Gene public domain; see
THIRD_PARTY_DATA.md. Every input is pinned by URL and md5 below. MSigDB
release files never change, so a different md5 is an error. HCOP and NCBI
publish one rolling file, so a refreshed download needs --refresh-rolling,
and the md5s actually used are written into each output's header.

Usage:
    python scripts/build_pathway_library.py [--cache DIR] [--refresh-rolling]

Downloads land in --cache (default ~/.cache/pointillviz-build) and are reused.
"""

from __future__ import annotations

import argparse
import csv
import gzip
import hashlib
import html
import io
import json
import os
import re
import sys
import urllib.request
import zipfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
RELEASE = "2026.2"
_MSIGDB = "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/" + RELEASE + ".{sp}/"

INPUTS = {
    "h_gmt": {"url": _MSIGDB.format(sp="Hs") + f"h.all.v{RELEASE}.Hs.symbols.gmt",
              "md5": "c945afd59d949398471c8768fe4d41b0", "rolling": False},
    "mh_gmt": {"url": _MSIGDB.format(sp="Mm") + f"mh.all.v{RELEASE}.Mm.symbols.gmt",
               "md5": "5e2aef1891d98afc5dedcc0800dd93b9", "rolling": False},
    "hs_xml": {"url": _MSIGDB.format(sp="Hs") + f"msigdb_v{RELEASE}.Hs.xml.zip",
               "md5": "bc0b7dd82727c71082cda279a4b7482d", "rolling": False},
    "hcop": {"url": "https://storage.googleapis.com/public-download-files/hcop/"
                    "human_mouse_hcop_fifteen_column.txt.gz",
             "md5": "4a55d5ca00825843b121fd4ee8ec84a1", "rolling": True},
    "ncbi_human": {"url": "https://ftp.ncbi.nlm.nih.gov/gene/DATA/GENE_INFO/Mammalia/"
                          "Homo_sapiens.gene_info.gz",
                   "md5": "af9b67425d8f1ad60e1c58173e9fd3af", "rolling": True},
    "ncbi_mouse": {"url": "https://ftp.ncbi.nlm.nih.gov/gene/DATA/GENE_INFO/Mammalia/"
                          "Mus_musculus.gene_info.gz",
                   "md5": "cfdbf4cf9a30c3f60507e298adcc5a31", "rolling": True},
}

#: An HCOP pair is kept when at least this many of its resources predict it
#: (21,822 human-mouse pairs over 18,308 human genes on the pinned file).
HCOP_MIN_SUPPORT = 3

#: NCBI gene types kept in the synonym tables ("biological-region" and
#: "unknown" are not genes a panel measures).
NCBI_TYPES = {"protein-coding", "ncRNA", "pseudo", "snoRNA", "snRNA", "tRNA",
              "rRNA", "scRNA", "miscRNA", "other"}

#: Display names: MSigDB's own words, in sentence case, with the usual signs.
NAMES = {
    "HALLMARK_ADIPOGENESIS": "Adipogenesis",
    "HALLMARK_ALLOGRAFT_REJECTION": "Allograft rejection",
    "HALLMARK_ANDROGEN_RESPONSE": "Androgen response",
    "HALLMARK_ANGIOGENESIS": "Angiogenesis",
    "HALLMARK_APICAL_JUNCTION": "Apical junction",
    "HALLMARK_APICAL_SURFACE": "Apical surface",
    "HALLMARK_APOPTOSIS": "Apoptosis",
    "HALLMARK_BILE_ACID_METABOLISM": "Bile acid metabolism",
    "HALLMARK_CHOLESTEROL_HOMEOSTASIS": "Cholesterol homeostasis",
    "HALLMARK_COAGULATION": "Coagulation",
    "HALLMARK_COMPLEMENT": "Complement",
    "HALLMARK_DNA_REPAIR": "DNA repair",
    "HALLMARK_E2F_TARGETS": "E2F targets",
    "HALLMARK_EPITHELIAL_MESENCHYMAL_TRANSITION": "Epithelial–mesenchymal transition",
    "HALLMARK_ESTROGEN_RESPONSE_EARLY": "Estrogen response, early",
    "HALLMARK_ESTROGEN_RESPONSE_LATE": "Estrogen response, late",
    "HALLMARK_FATTY_ACID_METABOLISM": "Fatty acid metabolism",
    "HALLMARK_G2M_CHECKPOINT": "G2/M checkpoint",
    "HALLMARK_GLYCOLYSIS": "Glycolysis",
    "HALLMARK_HEDGEHOG_SIGNALING": "Hedgehog signaling",
    "HALLMARK_HEME_METABOLISM": "Heme metabolism",
    "HALLMARK_HYPOXIA": "Hypoxia",
    "HALLMARK_IL2_STAT5_SIGNALING": "IL-2/STAT5 signaling",
    "HALLMARK_IL6_JAK_STAT3_SIGNALING": "IL-6/JAK/STAT3 signaling",
    "HALLMARK_INFLAMMATORY_RESPONSE": "Inflammatory response",
    "HALLMARK_INTERFERON_ALPHA_RESPONSE": "Interferon-α response",
    "HALLMARK_INTERFERON_GAMMA_RESPONSE": "Interferon-γ response",
    "HALLMARK_KRAS_SIGNALING_DN": "KRAS signaling, down",
    "HALLMARK_KRAS_SIGNALING_UP": "KRAS signaling, up",
    "HALLMARK_MITOTIC_SPINDLE": "Mitotic spindle",
    "HALLMARK_MTORC1_SIGNALING": "mTORC1 signaling",
    "HALLMARK_MYC_TARGETS_V1": "MYC targets V1",
    "HALLMARK_MYC_TARGETS_V2": "MYC targets V2",
    "HALLMARK_MYOGENESIS": "Myogenesis",
    "HALLMARK_NOTCH_SIGNALING": "Notch signaling",
    "HALLMARK_OXIDATIVE_PHOSPHORYLATION": "Oxidative phosphorylation",
    "HALLMARK_P53_PATHWAY": "p53 pathway",
    "HALLMARK_PANCREAS_BETA_CELLS": "Pancreas β cells",
    "HALLMARK_PEROXISOME": "Peroxisome",
    "HALLMARK_PI3K_AKT_MTOR_SIGNALING": "PI3K/AKT/mTOR signaling",
    "HALLMARK_PROTEIN_SECRETION": "Protein secretion",
    "HALLMARK_REACTIVE_OXYGEN_SPECIES_PATHWAY": "Reactive oxygen species",
    "HALLMARK_SPERMATOGENESIS": "Spermatogenesis",
    "HALLMARK_TGF_BETA_SIGNALING": "TGF-β signaling",
    "HALLMARK_TNFA_SIGNALING_VIA_NFKB": "TNF-α signaling via NF-κB",
    "HALLMARK_UNFOLDED_PROTEIN_RESPONSE": "Unfolded protein response",
    "HALLMARK_UV_RESPONSE_DN": "UV response, down",
    "HALLMARK_UV_RESPONSE_UP": "UV response, up",
    "HALLMARK_WNT_BETA_CATENIN_SIGNALING": "Wnt/β-catenin signaling",
    "HALLMARK_XENOBIOTIC_METABOLISM": "Xenobiotic metabolism",
}

#: Process categories from Liberzon et al., Cell Systems 2015, Table 1 (the
#: paper writes PANCREAS_BETA_CELL, UV_RESPONSE_DOWN, IL2_JAK_STAT5_SIGNALING
#: and KRAS_SIGNALING_DOWN for MSigDB's names used here). Listed in the order
#: the app shows them.
CATEGORIES = {
    "Immune": ["ALLOGRAFT_REJECTION", "COAGULATION", "COMPLEMENT", "INTERFERON_ALPHA_RESPONSE",
               "INTERFERON_GAMMA_RESPONSE", "IL6_JAK_STAT3_SIGNALING", "INFLAMMATORY_RESPONSE"],
    "Signaling": ["ANDROGEN_RESPONSE", "ESTROGEN_RESPONSE_EARLY", "ESTROGEN_RESPONSE_LATE",
                  "IL2_STAT5_SIGNALING", "KRAS_SIGNALING_UP", "KRAS_SIGNALING_DN", "MTORC1_SIGNALING",
                  "NOTCH_SIGNALING", "PI3K_AKT_MTOR_SIGNALING", "HEDGEHOG_SIGNALING",
                  "TGF_BETA_SIGNALING", "TNFA_SIGNALING_VIA_NFKB", "WNT_BETA_CATENIN_SIGNALING"],
    "Proliferation": ["E2F_TARGETS", "G2M_CHECKPOINT", "MYC_TARGETS_V1", "MYC_TARGETS_V2",
                      "P53_PATHWAY", "MITOTIC_SPINDLE"],
    "Metabolic": ["BILE_ACID_METABOLISM", "CHOLESTEROL_HOMEOSTASIS", "FATTY_ACID_METABOLISM",
                  "GLYCOLYSIS", "HEME_METABOLISM", "OXIDATIVE_PHOSPHORYLATION",
                  "XENOBIOTIC_METABOLISM"],
    "Pathway": ["APOPTOSIS", "HYPOXIA", "PROTEIN_SECRETION", "UNFOLDED_PROTEIN_RESPONSE",
                "REACTIVE_OXYGEN_SPECIES_PATHWAY"],
    "DNA damage": ["DNA_REPAIR", "UV_RESPONSE_DN", "UV_RESPONSE_UP"],
    "Development": ["ADIPOGENESIS", "ANGIOGENESIS", "EPITHELIAL_MESENCHYMAL_TRANSITION",
                    "MYOGENESIS", "SPERMATOGENESIS", "PANCREAS_BETA_CELLS"],
    "Cellular component": ["APICAL_JUNCTION", "APICAL_SURFACE", "PEROXISOME"],
}

CITATION = ("Liberzon A, Birger C, Thorvaldsdóttir H, Ghandi M, Mesirov JP, Tamayo P. "
            "The Molecular Signatures Database hallmark gene set collection. "
            "Cell Systems 1(6):417–425 (2015). doi:10.1016/j.cels.2015.12.004")
MOUSE_CITATION = ("Castanza AS, Recla JM, Eby D, Thorvaldsdóttir H, Bult CJ, Mesirov JP. "
                  "Extending support for mouse data in the Molecular Signatures Database "
                  "(MSigDB). Nature Methods 20:1619–1620 (2023). doi:10.1038/s41592-023-02014-7")


def _md5(path: str) -> str:
    h = hashlib.md5()
    with open(path, "rb") as fh:
        for block in iter(lambda: fh.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def fetch(key: str, cache: str, refresh_rolling: bool) -> tuple[str, str]:
    """(local path, md5) of a pinned input, downloaded into `cache` once."""
    spec = INPUTS[key]
    path = os.path.join(cache, spec["url"].rsplit("/", 1)[1])
    if spec["rolling"] and refresh_rolling and os.path.exists(path):
        os.remove(path)
    if not os.path.exists(path):
        print(f"  downloading {spec['url']}", file=sys.stderr)
        tmp = path + ".part"
        req = urllib.request.Request(spec["url"], headers={"User-Agent": "pointillviz-build/1.0"})
        with urllib.request.urlopen(req, timeout=600) as resp, open(tmp, "wb") as out:
            while True:
                block = resp.read(1 << 20)
                if not block:
                    break
                out.write(block)
        os.replace(tmp, path)
    md5 = _md5(path)
    if md5 != spec["md5"]:
        if not spec["rolling"]:
            raise SystemExit(f"{path}: md5 {md5}, pinned {spec['md5']} — a release file "
                             "never changes; delete it and download again.")
        if not refresh_rolling:
            raise SystemExit(f"{path}: md5 {md5}, pinned {spec['md5']}. This source publishes "
                             "one rolling file; pass --refresh-rolling to build from it.")
        print(f"  {key}: rolling file refreshed, md5 {md5}", file=sys.stderr)
    return path, md5


def read_gmt(path: str) -> dict[str, list[str]]:
    sets = {}
    with open(path, encoding="utf-8") as fh:
        for line in fh:
            parts = line.rstrip("\n").split("\t")
            if len(parts) >= 3:
                sets[parts[0]] = sorted(set(g for g in parts[2:] if g))
    return sets


def read_descriptions(path: str) -> dict[str, str]:
    """DESCRIPTION_BRIEF of every HALLMARK_ set.

    Read line by line rather than with an XML parser: the release's XML is not
    well-formed (a stray token at line 330 of the 2026.2 file stops ElementTree),
    and every GENESET element sits on a line of its own."""
    out = {}
    name_re = re.compile(r'\bSTANDARD_NAME="(HALLMARK_[A-Z0-9_]+)"')
    brief_re = re.compile(r'\bDESCRIPTION_BRIEF="([^"]*)"')
    with zipfile.ZipFile(path) as zf:
        member = next(n for n in zf.namelist() if n.endswith(".xml"))
        with zf.open(member) as fh:
            for raw in io.TextIOWrapper(fh, encoding="utf-8", errors="replace"):
                if "<GENESET" not in raw:
                    continue
                m = name_re.search(raw)
                if not m:
                    continue
                b = brief_re.search(raw)
                text = html.unescape(b.group(1)) if b else ""
                # MSigDB's own words, minus its "[GeneID=3569]" cross-references.
                text = re.sub(r"\s*\[GeneID=[0-9,\s]+\]", "", text)
                out[m.group(1)] = re.sub(r"\s+", " ", text).strip()
    return out


def build_hallmarks(h: dict, mh: dict, desc: dict) -> dict:
    cat_of = {f"HALLMARK_{n}": c for c, names in CATEGORIES.items() for n in names}
    ids = sorted(h)
    problems = [i for i in ids if i not in mh or i not in NAMES or i not in cat_of or not desc.get(i)]
    if len(ids) != 50 or problems or set(ids) != set(mh) or len(cat_of) != 50:
        raise SystemExit(f"Hallmark inputs disagree: {len(ids)} human, {len(mh)} mouse, "
                         f"{len(cat_of)} categorised; problems: {problems}")
    order = {c: k for k, c in enumerate(CATEGORIES)}
    sets = sorted(({
        "id": i, "name": NAMES[i], "category": cat_of[i], "description": desc[i],
        "human": h[i], "mouse": mh[i],
    } for i in ids), key=lambda s: (order[s["category"]], s["name"].lower()))
    return {
        "collection": "MSigDB Hallmark", "release": RELEASE,
        "license": "CC BY 4.0",
        "licenseUrl": "https://www.gsea-msigdb.org/gsea/msigdb_license_terms.jsp",
        "citation": CITATION, "mouseCitation": MOUSE_CITATION,
        # The MSigDB page a card links to: the collections of the species the
        # dataset's genes are matched in.
        "collectionUrls": {sp: f"https://www.gsea-msigdb.org/gsea/msigdb/{sp}/collections.jsp"
                           for sp in ("human", "mouse")},
        "categories": list(CATEGORIES), "sets": sets,
    }


def write_js(lib: dict, md5s: dict) -> str:
    path = os.path.join(ROOT, "frontend", "js", "pathways.js")
    head = (
        "// PointillViz — the built-in pathways: the 50 MSigDB Hallmark gene sets.\n"
        "//\n"
        "// GENERATED by scripts/build_pathway_library.py — do not edit by hand.\n"
        f"// MSigDB {RELEASE}: human H (h.all, md5 {md5s['h_gmt']}) and mouse MH\n"
        f"// (mh.all, md5 {md5s['mh_gmt']}), gene lists unmodified; descriptions are\n"
        f"// the DESCRIPTION_BRIEF of msigdb_v{RELEASE}.Hs.xml (md5 {md5s['hs_xml']}) with\n"
        "// its [GeneID=…] cross-references removed; process categories from\n"
        "// Liberzon et al. 2015, Table 1. Licence CC BY 4.0 (THIRD_PARTY_DATA.md).\n"
        "//\n"
        "// Each set carries its genes for both species; getPathwayGroups (tabs.js)\n"
        "// hands out the list of the dataset's species. Reactome and GO are looked\n"
        "// up online instead (backend/pathways.py).\n"
    )
    # One line per field and one per gene list: small, and a new release reads
    # as a diff of the lists that changed.
    dump = lambda v: json.dumps(v, ensure_ascii=False)
    lines = ["window.PATHWAY_HALLMARKS = {"]
    for k, v in lib.items():
        if k != "sets":
            lines.append(f"  {dump(k)}: {dump(v)},")
    lines.append('  "sets": [')
    for i, s in enumerate(lib["sets"]):
        lines.append("    {")
        for k in ("id", "name", "category", "description"):
            lines.append(f"      {dump(k)}: {dump(s[k])},")
        lines.append(f'      "human": {dump(s["human"])},')
        lines.append(f'      "mouse": {dump(s["mouse"])}')
        lines.append("    }" + ("," if i < len(lib["sets"]) - 1 else ""))
    lines.append("  ]")
    lines.append("};")
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(head + "\n".join(lines) + "\n")
    return path


def _write_tsv_gz(path: str, header: list[str], rows: list[tuple]) -> None:
    buf = io.StringIO()
    for line in header:
        buf.write("# " + line + "\n")
    w = csv.writer(buf, delimiter="\t", lineterminator="\n")
    w.writerows(rows)
    # mtime=0: the same rows give the same bytes, so a rebuild is not a diff.
    with open(path, "wb") as fh, gzip.GzipFile(fileobj=fh, mode="wb", mtime=0, filename="") as gz:
        gz.write(buf.getvalue().encode("utf-8"))


def build_orthologs(hcop: str, md5: str) -> int:
    pairs = set()
    with gzip.open(hcop, "rt", encoding="utf-8") as fh:
        for r in csv.DictReader(fh, delimiter="\t"):
            hs, mm = r["human_symbol"], r["mouse_symbol"]
            if hs in ("", "-") or mm in ("", "-"):
                continue
            if len([s for s in r["support"].split(",") if s]) >= HCOP_MIN_SUPPORT:
                pairs.add((hs, mm))
    rows = sorted(pairs)
    _write_tsv_gz(os.path.join(ROOT, "backend", "resources", "orthologs_human_mouse.tsv.gz"), [
        "HGNC HCOP human-mouse orthologs (CC0), human_mouse_hcop_fifteen_column.txt.gz md5 " + md5,
        f"pairs predicted by at least {HCOP_MIN_SUPPORT} resources; built by scripts/build_pathway_library.py",
        "human_symbol\tmouse_symbol",
    ], rows)
    return len(rows)


def build_synonyms(gene_info: str, md5: str, species: str) -> int:
    rows = []
    with gzip.open(gene_info, "rt", encoding="utf-8") as fh:
        head = fh.readline().lstrip("#").strip().split("\t")
        col = {k: i for i, k in enumerate(head)}
        for line in fh:
            c = line.rstrip("\n").split("\t")
            if c[col["type_of_gene"]] not in NCBI_TYPES:
                continue
            syn = c[col["Synonyms"]]
            rows.append((c[col["Symbol"]], "" if syn == "-" else syn))
    rows.sort()
    _write_tsv_gz(os.path.join(ROOT, "backend", "resources", f"gene_synonyms_{species}.tsv.gz"), [
        f"NCBI Gene symbols and synonyms ({species}; public domain), "
        f"{os.path.basename(gene_info)} md5 {md5}",
        "built by scripts/build_pathway_library.py",
        "symbol\tsynonyms (|-separated)",
    ], rows)
    return len(rows)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--cache", default=os.path.expanduser("~/.cache/pointillviz-build"))
    ap.add_argument("--refresh-rolling", action="store_true",
                    help="download HCOP and NCBI Gene again and build from the new files")
    a = ap.parse_args(argv)
    os.makedirs(a.cache, exist_ok=True)
    got = {k: fetch(k, a.cache, a.refresh_rolling) for k in INPUTS}
    md5s = {k: v[1] for k, v in got.items()}
    lib = build_hallmarks(read_gmt(got["h_gmt"][0]), read_gmt(got["mh_gmt"][0]),
                          read_descriptions(got["hs_xml"][0]))
    print(f"wrote {write_js(lib, md5s)}: {len(lib['sets'])} Hallmark sets")
    print(f"orthologs: {build_orthologs(got['hcop'][0], md5s['hcop'])} human-mouse pairs")
    for sp in ("human", "mouse"):
        print(f"synonyms ({sp}): {build_synonyms(got['ncbi_' + sp][0], md5s['ncbi_' + sp], sp)} genes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
