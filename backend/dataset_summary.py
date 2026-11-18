"""Metadata-only summaries of a converted dataset, for the Assistant's SEE tools.

Nothing here instantiates `backend.plugin_api.Dataset`: its `cell_types()`
composes every cell of an atlas, and a sharded atlas has no root
gene_index.json for `gene_names` to read. Everything the tools need to report
is already in `meta.json` plus, for flat datasets, the root `gene_index.json`.
This module reads those and never touches cells.bin — with one exception it
owns and states: `sections_index` on a *flat* dataset computes the cell-type
composition with a single bincount over the memmapped cell-type column,
because convert.py datasets carry no `section_stats`.

Two dataset shapes, one report shape:

  * **Atlas** (`meta["atlas"]`): per-section `section_stats` (cell-type and
    categorical counts, continuous summaries) and `section_covariates`
    (condition / genotype / subject axes) were written at import time. The
    index is assembled purely from meta.json.
  * **Flat** (convert.py): one section, no covariates, no stats. The index
    degrades — deliberately and audibly — to provenance plus a computed
    composition, so the tool never ships an axis that silently returns
    nothing.
"""

from __future__ import annotations

import json
import os

import numpy as np

from backend.diffexp import _load_cells_bin, _load_meta, categorical_fields

#: Above this, a flat dataset's composition is not computed on demand: the
#: bincount itself is cheap but materializing the memmapped column walks the
#: whole cells.bin. The guard is for a file of many millions of cells
#: converted as one flat dataset.
MAX_BINCOUNT_CELLS = 5_000_000

#: Caps on list payloads. These reports travel into a language-model context;
#: a reference with a thousand or more cell-type labels must arrive as a count
#: plus a sample, not in full.
MAX_LABELS = 200
MAX_SECTIONS_LISTED = 60


def _gene_names(dataset_dir: str, meta: dict) -> list:
    """Gene names without opening any counts file.

    Atlas meta.json carries the full list (`genes.genes`); convert.py meta
    only carries `n_genes`, so the flat case falls back to the root
    gene_index.json — small, and the only extra file this module ever reads.
    """
    g = meta.get("genes") or {}
    names = g.get("genes")
    if names:
        return list(names)
    path = os.path.join(dataset_dir, "gene_index.json")
    if os.path.exists(path):
        try:
            with open(path) as fh:
                return list(json.load(fh).get("genes") or [])
        except (OSError, ValueError):
            return []
    return []


def _panel_sizes(meta: dict, n_genes: int):
    """(genes measured in every section, {section_id: its panel size}) when
    the sections were measured on different gene panels, else (None, {}).

    A dataset joining sections of different panels keeps the UNION of the
    genes; each section lists the ones it lacks as `unmeasured_genes`
    (backend/atlas.py's docstring). Sizes only — the lists themselves can run
    to thousands of indices and never go into a report.
    """
    lacking, sizes = set(), {}
    for s in meta.get("sections") or []:
        miss = s.get("unmeasured_genes") or []
        if miss:
            lacking.update(miss)
            sizes[s.get("section_id")] = n_genes - len(miss)
    if not lacking:
        return None, {}
    return n_genes - len(lacking), sizes


def _capped(labels: list, cap: int = MAX_LABELS):
    """(shown, note) — the full list when it fits, a sample plus a count note
    when it does not."""
    labels = list(labels)
    if len(labels) <= cap:
        return labels, None
    return labels[:cap], f"{len(labels) - cap} more not listed (of {len(labels)} total)"


def _celltype_counts(meta: dict):
    """Per-level cell-type counts from meta alone, or None.

    Atlas imports record them on the cell-type entry of `extra_categorical`;
    convert.py does not record counts at all.
    """
    field = meta.get("celltype_field") or "cell_type_idx"
    for entry in meta.get("extra_categorical") or []:
        if entry.get("name") == field and entry.get("counts"):
            return [int(v) for v in entry["counts"]]
    return None


def _flat_section_compositions(dataset_dir: str, meta: dict):
    """{section index: cell-type counts} for a flat dataset, or None.

    The one place this module touches cells.bin, and only under the size
    guard. A multi-section convert.py dataset carries a per-cell
    `section_idx` column (written when section_obs has >1 level), so its
    composition is computed PER SECTION — attributing the whole file's
    composition to one section would be a wrong answer wearing that
    section's name. A single-section dataset gets one entry, keyed 0.
    Counts align to meta["cell_types"].
    """
    entries = categorical_fields(meta)
    if not entries or not meta.get("cell_types"):
        return None
    if int(meta.get("n_cells") or 0) > MAX_BINCOUNT_CELLS:
        return None
    entry = entries[0]
    try:
        fields = _load_cells_bin(dataset_dir, meta)
    except (OSError, ValueError, KeyError):
        return None
    raw = fields.get(entry["field"])
    if raw is None:
        return None
    codes = np.asarray(raw).astype(np.int64)
    n_levels = len(entry["levels"])
    ok = (codes >= 0) & (codes < n_levels)
    sections = meta.get("sections") or []
    sec_raw = fields.get("section_idx")
    if sec_raw is None or len(sections) <= 1:
        return {0: np.bincount(codes[ok], minlength=n_levels).tolist()}
    sec = np.asarray(sec_raw).astype(np.int64)
    out = {}
    for s in sections:
        i = int(s.get("index") or 0)
        v = codes[ok & (sec == i)]
        out[i] = np.bincount(v, minlength=n_levels).tolist()
    return out


def _covariate_axes(meta: dict) -> list:
    """The section-level grouping axes, with which sections carry each level."""
    out = []
    sections = meta.get("sections") or []
    for cov in meta.get("section_covariates") or []:
        per_level: dict = {}
        for s in sections:
            v = (s.get("covariates") or {}).get(cov["name"])
            if v is not None:
                per_level.setdefault(str(v), []).append(s.get("section_id"))
        out.append({
            "name": cov.get("name"),
            "label": cov.get("label"),
            "levels": cov.get("levels") or sorted(per_level),
            "is_grouping": bool(cov.get("is_grouping")),
            "sections_per_level": {k: len(v) for k, v in per_level.items()},
        })
    return out


def _declared_covariates(meta: dict, sec: dict) -> dict:
    """One section's covariate values, restricted to the DECLARED axes.

    The raw per-section dict carries every constant obs column of the source
    file — file names, GUIDs, dates — which is provenance, not a grouping.
    Reports list only the axes meta['section_covariates'] declares; the full
    dict stays available in the single-section detail.
    """
    declared = [c.get("name") for c in meta.get("section_covariates") or []]
    cov = sec.get("covariates") or {}
    return {k: cov[k] for k in declared if k in cov}


def describe(dataset_dir: str) -> dict:
    """The `describe_dataset` payload, from metadata only.

    Reads meta.json (plus, for flat datasets, the root gene_index.json for
    gene names) and composes nothing. Works identically for sharded atlases
    and convert.py datasets.
    """
    meta = _load_meta(dataset_dir)
    name = meta.get("name") or os.path.basename(dataset_dir)
    genes = _gene_names(dataset_dir, meta)

    cell_types = list(meta.get("cell_types") or [])
    ct_shown, ct_note = _capped(cell_types)
    counts = _celltype_counts(meta)
    if counts is not None:
        ct_shown = [{"type": t, "n_cells": c}
                    for t, c in list(zip(cell_types, counts))[:MAX_LABELS]]

    sections = meta.get("sections") or []
    n_shared, panel = _panel_sizes(meta, len(genes))
    sec_rows = []
    for s in sections[:MAX_SECTIONS_LISTED]:
        row = {"index": s.get("index"), "section_id": s.get("section_id"),
               "label": s.get("label"), "n_cells": s.get("n_cells")}
        if s.get("section_id") in panel:
            row["n_genes_measured"] = panel[s.get("section_id")]
        cov = _declared_covariates(meta, s)
        if cov:
            row["covariates"] = cov
        sec_rows.append(row)

    out = {
        "name": name,
        "title": meta.get("title") or name,
        "dir": dataset_dir,
        "atlas": bool(meta.get("atlas")),
        "n_cells": int(meta.get("n_cells") or 0),
        "is_3d": (meta.get("spatial") or {}).get("mode") == "3d",
        "n_genes": len(genes),
        "genes_sample": genes[:40],
        "n_cell_types": len(cell_types),
        "cell_types": ct_shown,
        "n_sections": len(sections),
        "sections": sec_rows,
        "categorical_fields": [
            {"name": e["field"], "label": e["label"],
             "n_levels": len(e.get("levels") or [])}
            for e in categorical_fields(meta)
        ],
        "continuous_fields": [
            {"name": c["name"], "label": c.get("source_obs") or c["name"],
             "min": c.get("min"), "max": c.get("max")}
            for c in (meta.get("extra_continuous") or [])
        ],
        "how_to_load": (
            f'from backend.agent_kit import dataset; ds = dataset("{name}")'
        ),
    }
    if ct_note:
        out["cell_types_note"] = ct_note
    if n_shared is not None:
        out["n_genes_shared"] = n_shared
        out["genes_note"] = (
            f"The sections were measured on different gene panels: {len(genes):,} "
            f"genes in all, {n_shared:,} measured in every section (per section: "
            "n_genes_measured). A gene a section did not measure has no value "
            "there — NaN in ds.gene(), and left out of the app's statistics — "
            "never a zero.")
    if len(sections) > MAX_SECTIONS_LISTED:
        out["sections_note"] = (f"{len(sections) - MAX_SECTIONS_LISTED} more "
                                f"sections not listed — use describe_sections.")
    axes = _covariate_axes(meta)
    if axes:
        out["section_covariates"] = axes
    if len(sections) > 1 or axes:
        out["per_section"] = ("Call describe_sections for per-section cell-type "
                              "composition and covariate groupings.")
    return out


def _top_types(counts, cell_types: list, top: int) -> list:
    """The most frequent cell types of one section, with fractions."""
    counts = np.asarray(counts, dtype=np.int64)
    total = int(counts.sum())
    if total <= 0:
        return []
    order = np.argsort(counts)[::-1]
    out = []
    for i in order[:top]:
        if counts[i] <= 0:
            break
        out.append({"type": cell_types[i] if i < len(cell_types) else str(i),
                    "n": int(counts[i]),
                    "frac": round(float(counts[i]) / total, 4)})
    return out


def _section_detail(meta: dict, sec: dict, stats: dict) -> dict:
    """Everything meta.json knows about one atlas section."""
    cell_types = list(meta.get("cell_types") or [])
    out = {
        "section_id": sec.get("section_id"),
        "label": sec.get("label"),
        "index": sec.get("index"),
        "n_cells": sec.get("n_cells"),
        "covariates": sec.get("covariates") or {},
        "source_file": sec.get("source_file"),
    }
    if sec.get("unmeasured_genes"):
        # A count, not the list: see _panel_sizes.
        out["n_genes_not_measured"] = len(sec["unmeasured_genes"])
    cc = stats.get("cell_type_counts")
    if cc:
        out["cell_type_composition"] = _top_types(cc, cell_types, top=len(cell_types))
    by_field = {e["name"]: e for e in meta.get("extra_categorical") or []}
    cat_out = {}
    for fname, counts in (stats.get("categorical_counts") or {}).items():
        entry = by_field.get(fname) or {}
        levels = entry.get("levels") or []
        cat_out[fname] = _top_types(counts, levels, top=12)
    if cat_out:
        out["categorical_composition"] = cat_out
    if stats.get("continuous"):
        out["continuous_summaries"] = stats["continuous"]
    return out


def sections_index(dataset_dir: str, section: str = None,
                   top_types: int = 8) -> dict:
    """The per-section index: composition and covariates per section.

    Atlas datasets answer entirely from meta.json's `section_stats` and
    `section_covariates`. Flat (convert.py) datasets have neither, so the
    report degrades to the one section's computed composition plus
    provenance, and says so in `note`.

    `section` names one section_id for a full breakdown instead of the
    cohort overview.
    """
    meta = _load_meta(dataset_dir)
    name = meta.get("name") or os.path.basename(dataset_dir)
    cell_types = list(meta.get("cell_types") or [])
    sections = meta.get("sections") or []
    stats = meta.get("section_stats") or {}

    out = {
        "dataset": name,
        "atlas": bool(meta.get("atlas")),
        "n_sections": len(sections),
        "n_cells": int(meta.get("n_cells") or 0),
    }

    if section is not None:
        sec = next((s for s in sections
                    if s.get("section_id") == section or s.get("label") == section),
                   None)
        if sec is None:
            have = ", ".join(str(s.get("section_id")) for s in sections[:40])
            raise KeyError(f"{section!r} is not a section of {name!r}. "
                           f"Sections: {have}")
        sec_stats = stats.get(sec.get("section_id")) or {}
        if not sec_stats and not meta.get("atlas"):
            comps = _flat_section_compositions(dataset_dir, meta)
            counts = (comps or {}).get(int(sec.get("index") or 0))
            if counts is not None:
                sec_stats = {"cell_type_counts": counts}
        out["section"] = _section_detail(meta, sec, sec_stats)
        return out

    axes = _covariate_axes(meta)
    if axes:
        out["covariate_axes"] = axes

    rows = []
    for sec in sections[:MAX_SECTIONS_LISTED]:
        sid = sec.get("section_id")
        row = {"section_id": sid, "label": sec.get("label"),
               "index": sec.get("index"), "n_cells": sec.get("n_cells")}
        if sec.get("unmeasured_genes"):
            row["n_genes_not_measured"] = len(sec["unmeasured_genes"])
        cov = _declared_covariates(meta, sec)
        if cov:
            row["covariates"] = cov
        cc = (stats.get(sid) or {}).get("cell_type_counts")
        if cc:
            row["top_cell_types"] = _top_types(cc, cell_types, top_types)
        rows.append(row)
    out["sections"] = rows
    if len(sections) > MAX_SECTIONS_LISTED:
        out["sections_note"] = (f"{len(sections) - MAX_SECTIONS_LISTED} more "
                                "sections not listed — pass `section` for one.")

    if not meta.get("atlas"):
        comps = _flat_section_compositions(dataset_dir, meta)
        if comps:
            for row in rows:
                counts = comps.get(int(row.get("index") or 0))
                if counts is not None:
                    row["top_cell_types"] = _top_types(counts, cell_types,
                                                       top_types)
        prov = meta.get("provenance") or {}
        out["provenance"] = {k: prov.get(k) for k in
                             ("source_h5ad", "tissue", "organism", "modality")
                             if prov.get(k)}
        note = ("This is a convert.py dataset: no section covariates and no "
                "import-time per-section stats. ")
        if comps:
            note += ("The composition shown was computed from the cell-type "
                     "column"
                     + ("" if len(comps) > 1
                        else "; there is no cross-section axis to compare on")
                     + ".")
        else:
            note += ("No composition could be computed here (the dataset is "
                     "too large for an on-demand pass, or has no cell-type "
                     "column).")
        out["note"] = note
    return out
