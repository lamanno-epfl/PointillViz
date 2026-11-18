"""
A region's summary, and the comparison of two regions, within a converted
PointillViz dataset. The summary is what the lasso region panel renders; the
comparison is what the Region comparison window renders.

Which cells a region is
-----------------------
A region arrives as the cell indices the browser selected, in the index space
it drew them in, and, when the selection has a 2D shape, that shape:
`geometry` = {"kind": "polygon", "points": [[x, y], ...]} in viewer
coordinates (the composed cells' frame, layout offsets included).

* A dataset that is not an atlas: the indices are every cell of the region.
* An atlas: statistics read the shown sections (`atlas_composition`) at full
  detail, whatever level of detail the browser draws (backend/atlas.py,
  statistics_meta). With a shape, the region is every cell of the shown
  sections inside it (`points_in_polygon`, the viewer's own test, on the
  coordinates the browser holds, `viewer_xy`). The loaded indices, mapped to
  the full composition (loaded_to_full_indices), must all lie inside the
  shape; a shape that disagrees with them is set aside. Without a shape (a 3D
  slab or volume, a selection combined from several) the region is the loaded
  indices, read over the cells the browser holds: below full detail that is a
  sample, and the result says so (`sampled`, `sample_fraction`).
Either way only the sections the region touches are read
(`resolve_regions`).

What a region is compared with
------------------------------
Its own section(s), never the pooled dataset:
* a level's share in the region against its share in the region's sections,
  stratified: frac_tissue = Σ_s n_region,s · share_s / n_region;
* a gene's mean and detection in the region against the cells of the same
  sections outside it, each section weighted by the region's cells in it;
* a continuous column's region mean against its mean in those sections,
  weighted the same way (`tissue_mean`).
This holds for an atlas and for a flat dataset whose cells carry
`section_idx`. A dataset of one section compares with the whole dataset.

Returned dict (JSON-serializable):
    {
      "dataset": "...",
      "n_cells_selected": 1234,
      "n_cells_total": 56789,                  # cells the region was drawn from
      "bbox": {"x": [...], "y": [...], "z": [...] or null},
      "reference": {"sections": ["s1"], "stratified": false},
                                               # the sections compared with;
                                               # [] = the whole dataset
      "cell_type_composition": [
        {"name": "T_cell", "count": 412, "frac_region": 0.33,
         "frac_tissue": 0.18, "enrichment_log2": 0.87}, ...
      ],
      "top_differential_genes": [
        {"gene": "Cd4", "mean_region": 3.1, "mean_other": 0.4,
         "log2fc": 2.95, "pct_region": 0.61, "pct_other": 0.12}, ...
      ],
      "top_genes_not_measured": 12,            # only when sections' panels
                                               # differ: genes left unranked
                                               # because the region (or the
                                               # rest) never measured them
      "section_breakdown": {...},
      "categorical_summaries": {...},          # for any extra categorical fields
      "continuous_summaries": {...}            # for any extra continuous fields
    }
plus, from a request (`region_summary_request`): "detail" ("full" | "sample"),
"selection" ("geometry" | "indices"), "sampled", "sample_fraction",
"n_cells_loaded" and, when a shape was set aside, "geometry_rejected".

This is the pure-data layer; nothing here talks to a model.
"""

from __future__ import annotations

import json
import os
from typing import Sequence

import numpy as np


# Match the dtype mapping in convert.py / serve.py
_NP_DTYPE = {"f32": "<f4", "u8": "<u1", "u16": "<u2", "u32": "<u4"}

# A shape with more vertices than this is not used (the point-in-polygon test
# costs one pass over the candidate cells per vertex).
MAX_GEOMETRY_POINTS = 100_000


def _load_meta(dataset_dir: str) -> dict:
    with open(os.path.join(dataset_dir, "meta.json")) as f:
        return json.load(f)


def _load_cells_bin(dataset_dir: str, meta: dict) -> dict[str, np.ndarray]:
    """Memory-map cells.bin and return per-field arrays.

    An atlas dataset has no root cells.bin — it is sharded per section — so
    the composition the request is bound to (`meta["_composition"]`) is
    reassembled instead, giving the same cell index space as the selection.
    """
    if meta.get("atlas"):
        from backend.atlas import compose_cells, default_composition
        comp = meta.get("_composition") or default_composition(meta)
        return compose_cells(dataset_dir, meta, comp)
    n_cells = meta["n_cells"]
    layout = meta["record_layout"]
    np_fields = [(c["name"], _NP_DTYPE[c["dtype"]]) for c in layout]
    rec_dtype = np.dtype(np_fields)
    arr = np.memmap(os.path.join(dataset_dir, "cells.bin"),
                    dtype=rec_dtype, mode="r", shape=(n_cells,))
    return {name: arr[name] for name, _ in np_fields}


# ---------------------------------------------------------------------------
# The shape of a selection, and the cells inside it.
# ---------------------------------------------------------------------------
def polygon_points(geometry) -> np.ndarray | None:
    """A {"kind": "polygon", "points": [[x, y], ...]} shape's vertices as a
    float64 (k, 2) array; None for anything else (another kind, fewer than
    three or more than MAX_GEOMETRY_POINTS points, a coordinate that is not a
    finite number)."""
    if not isinstance(geometry, dict) or geometry.get("kind") != "polygon":
        return None
    pts = geometry.get("points")
    if not isinstance(pts, list) or not 3 <= len(pts) <= MAX_GEOMETRY_POINTS:
        return None
    for p in pts:
        if (not isinstance(p, (list, tuple)) or len(p) != 2
                or any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in p)):
            return None
    arr = np.asarray(pts, dtype=np.float64)
    return arr if np.isfinite(arr).all() else None


def points_in_polygon(x, y, points) -> np.ndarray:
    """Boolean over cells: inside the polygon by the viewer's own test
    (frontend/js/util.js pointInPolygon), the even-odd rule with the same
    expression evaluated in float64 in the same order, so a cell the browser
    counts inside is inside here.

    An edge from y_i to y_j is crossed by the cells with min ≤ y < max (that
    is (y_i > y) != (y_j > y)), so with the cells sorted by y each edge visits
    only that run of them; cells outside the polygon's bounding box cross no
    edge an odd number of times and are skipped."""
    x = np.asarray(x, dtype=np.float64)
    y = np.asarray(y, dtype=np.float64)
    pts = np.asarray(points, dtype=np.float64)
    inside = np.zeros(x.shape[0], dtype=bool)
    if pts.shape[0] < 3 or x.size == 0:
        return inside
    cand = np.flatnonzero((x >= pts[:, 0].min()) & (x <= pts[:, 0].max())
                          & (y >= pts[:, 1].min()) & (y <= pts[:, 1].max()))
    if not cand.size:
        return inside
    order = np.argsort(y[cand], kind="stable")
    cand = cand[order]
    cx, cy = x[cand], y[cand]
    hit = np.zeros(cand.size, dtype=bool)
    j = pts.shape[0] - 1
    for i in range(pts.shape[0]):
        xi, yi = float(pts[i, 0]), float(pts[i, 1])
        xj, yj = float(pts[j, 0]), float(pts[j, 1])
        j = i
        if yi == yj:
            continue
        a = int(np.searchsorted(cy, min(yi, yj), side="left"))
        b = int(np.searchsorted(cy, max(yi, yj), side="left"))
        if a < b:
            hit[a:b] ^= cx[a:b] < (xj - xi) * (cy[a:b] - yi) / (yj - yi + 1e-12) + xi
    inside[cand] = hit
    return inside


def viewer_xy(dataset_dir: str, meta: dict, composition) -> tuple[np.ndarray, np.ndarray]:
    """The composed cells' coordinates as the browser holds them (atlas.js
    fillFields): a section's own float32 coordinates plus its layout offset,
    added in float64 and stored as float32. compose_cells adds the offset in
    float32, which can round the other way. float64 arrays."""
    from backend.atlas import compose_cells
    local = compose_cells(dataset_dir, meta, [
        {**c, "offset_x": 0.0, "offset_y": 0.0} for c in composition])
    sec = np.asarray(local["section_idx"], dtype=np.int64)
    ox = np.asarray([float(c.get("offset_x") or 0.0) for c in composition] or [0.0])
    oy = np.asarray([float(c.get("offset_y") or 0.0) for c in composition] or [0.0])
    x = (local["x"].astype(np.float64) + ox[sec]).astype(np.float32).astype(np.float64)
    y = (local["y"].astype(np.float64) + oy[sec]).astype(np.float32).astype(np.float64)
    return x, y


def _indices_of(region, n: int) -> np.ndarray:
    """A region's `cell_indices`, unique, sorted, inside [0, n)."""
    raw = (region or {}).get("cell_indices") if isinstance(region, dict) else None
    if raw is None:
        raw = []
    if not isinstance(raw, list):
        raise ValueError("cell_indices must be a list of cell indices.")
    idx = np.unique(np.asarray(raw, dtype=np.int64).ravel())
    return idx[(idx >= 0) & (idx < n)]


def resolve_regions(dataset_dir: str, meta: dict, body: dict, regions: list) -> dict:
    """The cells of one or more regions of a request (module docstring).

    `regions` = [{"cell_indices": [...], "geometry": {...}?}, ...] in the index
    space of `body["atlas_composition"]` (the browser's). Returns
      meta         the meta the statistics run on: an atlas's bound to the
                   sections the regions touch (at full detail, or as loaded
                   for a sample), any other dataset's unchanged;
      selections   per region, sorted cell indices in that meta's index space;
      detail       "full" | "sample";
      selection    "geometry" when the shapes gave every region, else "indices";
      sampled      True when the regions are a sample of their cells;
      sample_fraction  the share of the shown sections' cells the browser holds;
      n_loaded     per region, how many cells the browser selected;
      n_shown      the cells of the shown sections the regions were drawn from;
      geometry_rejected  why a shape was set aside, when one was.
    ValueError for a composition or index the atlas does not have.
    """
    if not meta.get("atlas"):
        n = int(meta["n_cells"])
        sels = [_indices_of(r, n) for r in regions]
        return {"meta": meta, "selections": sels, "detail": "full",
                "selection": "indices", "sampled": False, "sample_fraction": 1.0,
                "n_loaded": [int(s.size) for s in sels], "n_shown": n}

    from backend.atlas import (bind_composition, default_composition,
                               full_detail_composition, loaded_to_full_indices)
    shown = (body or {}).get("atlas_composition")
    if shown is not None and not isinstance(shown, list):
        raise ValueError("atlas_composition must be a list of sections.")
    full = full_detail_composition(meta, shown) if shown else default_composition(meta)
    loaded = shown if shown else full
    n_loaded_all = int(sum(int(c.get("count") or 0) for c in loaded))
    n_full_all = int(sum(int(c.get("count") or 0) for c in full))
    fraction = (n_loaded_all / n_full_all) if n_full_all else 1.0

    raw = [_indices_of(r, n_loaded_all) for r in regions]
    mapped = [loaded_to_full_indices(r, loaded, full) for r in raw]
    shapes = [polygon_points((r or {}).get("geometry")) if isinstance(r, dict) else None
              for r in regions]

    out = {"selection": "indices", "n_loaded": [int(r.size) for r in raw],
           "sample_fraction": min(1.0, fraction)}
    comp, sels = full, mapped
    if shapes and all(s is not None for s in shapes):
        x, y = viewer_xy(dataset_dir, meta, full)
        masks = [points_in_polygon(x, y, s) for s in shapes]
        outside = [int((~m[mp]).sum()) for m, mp in zip(masks, mapped)]
        if not any(outside):
            sels = [np.flatnonzero(m) for m in masks]
            out["selection"] = "geometry"
        else:
            out["geometry_rejected"] = (
                f"{sum(outside)} selected cell(s) lie outside the shape sent with them.")
    if out["selection"] != "geometry" and n_loaded_all < n_full_all:
        comp, sels = loaded, raw
        out["detail"], out["sampled"], out["n_shown"] = "sample", True, n_loaded_all
    else:
        out["detail"], out["sampled"], out["n_shown"] = "full", False, n_full_all

    # Only the sections the regions touch are read: a gene's rest and a
    # level's reference live in them, and every other section's cells would
    # be read for nothing.
    counts = np.asarray([int(c.get("count") or 0) for c in comp], dtype=np.int64)
    ends = np.cumsum(counts)
    starts = ends - counts
    every = np.concatenate(sels) if sels else np.zeros(0, dtype=np.int64)
    touched = np.unique(np.searchsorted(ends, every, side="right")) if every.size \
        else np.zeros(0, dtype=np.int64)
    if not touched.size:
        out.update(meta=bind_composition(meta, comp), selections=sels)
        return out
    sub = [comp[int(t)] for t in touched]
    sub_counts = counts[touched]
    sub_starts = np.cumsum(sub_counts) - sub_counts
    remapped = []
    for s in sels:
        sec = np.searchsorted(ends, s, side="right")
        rank = np.searchsorted(touched, sec)
        remapped.append(s - starts[sec] + sub_starts[rank])
    out.update(meta=bind_composition(meta, sub), selections=remapped)
    return out


# ---------------------------------------------------------------------------
# Summary pieces.
# ---------------------------------------------------------------------------
def _bbox(coords: np.ndarray) -> list:
    return [float(coords.min()), float(coords.max())]


def _section_codes(meta: dict, fields: dict) -> np.ndarray | None:
    """Per-cell section codes when the cells come from more than one section
    (an atlas composition of several sections, a flat multi-section import),
    else None: the strata every reference is computed in."""
    codes = fields.get("section_idx")
    if codes is None or len(meta.get("section_levels") or []) < 2:
        return None
    return np.asarray(codes)


def _composition(idx_arr: np.ndarray, levels: list[str], missing_idx: int,
                 selected: np.ndarray, total_mask_size: int,
                 sections: np.ndarray | None = None) -> list[dict]:
    """Counts and region vs reference fractions for a categorical field.

    The reference share (`frac_tissue`) is the level's share among every
    labelled cell; with `sections` (per-cell section codes), its share in the
    region's own sections, stratified: Σ_s n_region,s · share_s / n_region."""
    if levels is None:
        return []
    K = len(levels)
    idx_arr = np.asarray(idx_arr)
    in_region = idx_arr[selected]
    region_counts = np.bincount(in_region[in_region != missing_idx],
                                minlength=K)[:K]
    n_region = max(1, int(region_counts.sum()))
    if sections is None:
        tissue_counts = np.bincount(idx_arr[idx_arr != missing_idx],
                                    minlength=K)[:K]
        n_tissue = max(1, int(tissue_counts.sum()))
        frac_ref = tissue_counts / n_tissue
    else:
        frac_ref = _stratified_shares(idx_arr, K, missing_idx, selected, sections)
    out = []
    for i, name in enumerate(levels):
        rc = int(region_counts[i])
        if rc == 0:
            continue
        fr = rc / n_region
        ft = float(frac_ref[i])
        log2fc = float(np.log2((fr + 1e-9) / (ft + 1e-9)))
        out.append({"name": name, "count": rc,
                    "frac_region": float(fr), "frac_tissue": ft,
                    "enrichment_log2": log2fc})
    out.sort(key=lambda d: -d["count"])
    return out


def _stratified_shares(idx_arr: np.ndarray, K: int, missing_idx: int,
                       selected: np.ndarray, sections: np.ndarray) -> np.ndarray:
    """Each level's expected share in the region from its sections:
    Σ_s w_s · share_s, w_s the region's labelled cells in section s over all
    its labelled cells, share_s the level's share among section s's labelled
    cells. With one section, w = 1 and the result is that section's shares."""
    sec = np.asarray(sections).astype(np.int64)
    codes = np.asarray(idx_arr).astype(np.int64)
    labelled = (codes != missing_idx) & (codes < K)
    S = int(sec.max()) + 1 if sec.size else 1
    joint = np.bincount(sec[labelled] * K + codes[labelled],
                        minlength=S * K)[:S * K].reshape(S, K)
    n_s = joint.sum(axis=1)
    sel_lab = labelled[selected]
    reg_s = np.bincount(sec[selected][sel_lab], minlength=S)[:S]
    n_reg = int(reg_s.sum())
    out = np.zeros(K, dtype=np.float64)
    if not n_reg:
        return out
    for s in np.flatnonzero(reg_s):
        out += (reg_s[s] / n_reg) * (joint[s] / n_s[s])
    return out


def _reference_mean(values: np.ndarray, selected: np.ndarray,
                    sections: np.ndarray | None) -> float | None:
    """A continuous column's mean over the region's reference: every cell with
    a value; with `sections`, each section the region touches weighted by the
    region's cells in it that have a value."""
    v = np.asarray(values, dtype=np.float64)
    ok = np.isfinite(v)
    if sections is None:
        return float(v[ok].mean()) if ok.any() else None
    sec = np.asarray(sections).astype(np.int64)
    S = int(sec.max()) + 1 if sec.size else 1
    sel_ok = ok[selected]
    reg_s = np.bincount(sec[selected][sel_ok], minlength=S)[:S]
    if not reg_s.sum():
        return None
    sums = np.bincount(sec[ok], weights=v[ok], minlength=S)[:S]
    cnts = np.bincount(sec[ok], minlength=S)[:S]
    total = 0.0
    for s in np.flatnonzero(reg_s):
        total += (reg_s[s] / reg_s.sum()) * (sums[s] / cnts[s])
    return float(total)


def _top_diff_genes(dataset_dir: str, meta: dict, selected: np.ndarray,
                    max_genes: int = 30, scan_top_n: int = 800,
                    skipped: dict | None = None, sf: np.ndarray | None = None,
                    sections: np.ndarray | None = None) -> dict:
    """
    Compute a quick log2FC-based ranking of genes (NOT a full Wilcoxon).
    For each of the `scan_top_n` highest-nnz genes, compute mean expression
    inside the region vs the rest, plus % expressing. Returns the top
    `max_genes` by log2FC. This is an at-a-glance panel readout, not a
    publication statistic — keep it fast. The real test is /api/diffexp.

    The rest is every other cell; with `sections` (per-cell section codes),
    the cells of the sections the region touches outside it, and with several
    such sections each section's mean and detection are weighted by the
    region's cells in it (_top_diff_genes_strata).

    Two readings of the one scan, {"log": [...], "raw": [...]}:
      log  means of log1p(CP10K) — the scale every statistic in the app uses
           (backend/expression.py) — and log2FC from them as Scanpy takes it,
           log2(expm1(mean) + 1e-3) per side; only when `sf`, the cells' CP10K
           size factors, is given (None otherwise: a scaled matrix). A cell
           that expresses nothing at all (size factor 0) is left out of both
           sides, as differential expression and Compare leave it out;
      raw  means of the stored values as they are (counts, or CP10K / CPM),
           log2FC = log2((mean_in + 1e-3) / (mean_out + 1e-3)).
    Each list is ranked on its own reading.

    A gene some section did not measure (sections of different panels, see
    diffexp.GenePanels) is compared over the cells that measured it, inside
    and outside alike; a gene the region or the rest never measured is not
    ranked at all — an unmeasured cell is never a zero. `skipped`, when given,
    is a dict that receives {"not_measured": count} for those.
    """
    from backend.diffexp import (DiffExpError, _check_entries, _gene_index,
                                 _read_gene, gene_panels)
    from backend.genecodec import GeneLayoutError
    # One reader for both shapes: the flat root index, or the atlas
    # composition `meta["_composition"]` binds (the browser's index space).
    try:
        gi, counts_path = _gene_index(dataset_dir, meta)
    except GeneLayoutError:
        # Gene files not in the packed layout: the region panel shows the
        # message (convert the dataset again) instead of a region without
        # markers.
        raise
    except (OSError, ValueError, KeyError, DiffExpError):
        return []
    if not gi.get("genes"):
        return []
    # The scan below skips genes by their nnz without reading them: an entry
    # with exactly one of nnz and length 0 raises here instead (read_gene's
    # rule), never passes for a gene without entries.
    reader = gi.get("_atlas_reader")
    if reader is not None:
        reader.check_entries()
    else:
        _check_entries(gi)
    n_total = meta["n_cells"]
    region_mask = np.zeros(n_total, dtype=bool)
    region_mask[selected] = True
    rest_mask = ~region_mask
    if sections is not None:
        sec = np.asarray(sections)
        touched = np.unique(sec[selected])
        if touched.size > 1:
            return _top_diff_genes_strata(gi, counts_path, meta, region_mask, sec,
                                          touched, max_genes, scan_top_n, skipped, sf)
        if touched.size == 1:
            rest_mask = (sec == touched[0]) & ~region_mask
    n_region = int(len(selected))
    n_other = int(rest_mask.sum())
    if n_region == 0 or n_other == 0:
        return {"log": [] if sf is not None else None, "raw": []}

    panels = gene_panels(gi)
    sizes: dict = {}                   # signature -> (measured inside, outside)
    n_unmeasured = 0
    # The log reading's cells: those that express anything (size factor > 0).
    if sf is not None:
        usable = np.asarray(sf[:n_total]) > 0
        region_use, other_use = region_mask & usable, rest_mask & usable
        sizes_use: dict = {}
        n_region_use, n_other_use = int(region_use.sum()), int(other_use.sum())

    # Rank genes by total nnz; scan only the top scan_top_n (covers virtually
    # all biologically interesting markers and keeps compute bounded).
    nnz_arr = np.array(gi["nnz"])
    rank_by_nnz = np.argsort(-nnz_arr)[:scan_top_n]

    out: list[dict] = []
    out_log: list[dict] = []
    with open(counts_path, "rb") as fh:
        for g_idx in rank_by_nnz:
            if nnz_arr[g_idx] < 5:
                continue
            nr, no = n_region, n_other
            sig = panels.lacking(int(g_idx))
            if sig:
                if sig not in sizes:
                    sizes[sig] = panels.measured_sizes(sig, region_mask, rest_mask)
                nr, no = sizes[sig]
                if nr == 0 or no == 0:
                    n_unmeasured += 1
                    continue
            cells, vals = _read_gene(fh, gi, int(g_idx))
            if len(cells) == 0:
                continue
            in_r = region_mask[cells]
            in_o = rest_mask[cells]
            vals_r = vals[in_r]
            vals_o = vals[in_o]
            sum_r = float(vals_r.sum())
            sum_o = float(vals_o.sum())
            pct_r = float(len(vals_r) / nr)
            pct_o = float(len(vals_o) / no) if no else 0.0
            mean_r = sum_r / nr
            mean_o = sum_o / no if no else 0.0
            if mean_r <= 0 and mean_o <= 0:
                continue
            log2fc = float(np.log2((mean_r + 1e-3) / (mean_o + 1e-3)))
            name = gi["genes"][int(g_idx)]
            out.append({
                "gene": name,
                "mean_region": round(mean_r, 4),
                "mean_other": round(mean_o, 4),
                "log2fc": round(log2fc, 3),
                "pct_region": round(pct_r, 3),
                "pct_other": round(pct_o, 3),
            })
            if sf is not None:
                nr_u, no_u = n_region_use, n_other_use
                if sig:
                    if sig not in sizes_use:
                        sizes_use[sig] = panels.measured_sizes(sig, region_use, other_use)
                    nr_u, no_u = sizes_use[sig]
                if nr_u and no_u:
                    x = np.log1p(vals * sf[cells])
                    lm_r = float(x[in_r].sum()) / nr_u
                    lm_o = float(x[in_o].sum()) / no_u
                    lfc = float(np.log2(np.expm1(lm_r) + 1e-3) - np.log2(np.expm1(lm_o) + 1e-3))
                    out_log.append({
                        "gene": name,
                        "mean_region": round(lm_r, 4),
                        "mean_other": round(lm_o, 4),
                        "log2fc": round(lfc, 3),
                        "pct_region": round(float(len(vals_r) / nr_u), 3),
                        "pct_other": round(float(len(vals_o) / no_u), 3),
                    })
    if skipped is not None:
        skipped["not_measured"] = n_unmeasured
    out.sort(key=lambda d: -d["log2fc"])
    out_log.sort(key=lambda d: -d["log2fc"])
    return {"log": out_log[:max_genes] if sf is not None else None, "raw": out[:max_genes]}


def _top_diff_genes_strata(gi: dict, counts_path: str, meta: dict,
                           region_mask: np.ndarray, sec: np.ndarray,
                           touched: np.ndarray, max_genes: int, scan_top_n: int,
                           skipped: dict | None, sf: np.ndarray | None) -> dict:
    """_top_diff_genes for a region over several sections: the region's mean
    and detection over all its cells, the rest's per section and combined
    with the region's share of cells in each section as weights. A section the
    gene was not measured in, or whose cells all lie in the region, takes no
    part on either side for that gene's weights (the weights are renormalised
    over the others); the region's mean is over its measured cells."""
    from backend.diffexp import _read_gene, gene_panels
    n_total = int(meta["n_cells"])
    S = int(touched.size)
    # Group code per cell: j for the rest of touched section j, S + j for the
    # region's cells in it, -1 for every other cell.
    lut = np.full(int(sec.max()) + 1, -1, dtype=np.int64)
    lut[touched.astype(np.int64)] = np.arange(S)
    grp = lut[sec.astype(np.int64)]
    grp[region_mask] += S
    n_reg = np.bincount(grp[grp >= S] - S, minlength=S)[:S].astype(np.float64)
    n_rest = np.bincount(grp[(grp >= 0) & (grp < S)], minlength=S)[:S].astype(np.float64)
    if sf is not None:
        g_use = grp[np.asarray(sf[:n_total]) > 0]
        n_reg_u = np.bincount(g_use[g_use >= S] - S, minlength=S)[:S].astype(np.float64)
        n_rest_u = np.bincount(g_use[(g_use >= 0) & (g_use < S)], minlength=S)[:S].astype(np.float64)

    # Which touched sections measured a gene: a mask over them, per signature.
    panels = gene_panels(gi)
    levels = list(meta.get("section_levels") or [])
    ids = [levels[int(t)] if int(t) < len(levels) else None for t in touched]
    measured_of: dict = {}

    def measured(sig):
        if not sig:
            return np.ones(S, dtype=bool)
        hit = measured_of.get(sig)
        if hit is None:
            lacking = set(panels.section_ids(sig))
            hit = measured_of[sig] = np.asarray([i not in lacking for i in ids])
        return hit

    def weights(n_r, n_o, keep):
        """(region cells, rest weights per section) over the sections that
        measured the gene; None when the region or the rest has none."""
        nr = float(n_r[keep].sum())
        w = np.where(keep & (n_o > 0), n_r, 0.0)
        if nr == 0 or w.sum() == 0:
            return None
        return nr, w / w.sum()

    def side(sums, nnz, n_o, nr, w, keep):
        """(mean_region, mean_rest, pct_region, pct_rest)."""
        safe = np.where(n_o > 0, n_o, 1.0)
        return (float(sums[S:][keep].sum()) / nr, float((w * sums[:S] / safe).sum()),
                float(nnz[S:][keep].sum()) / nr, float((w * nnz[:S] / safe).sum()))

    nnz_arr = np.array(gi["nnz"])
    rank_by_nnz = np.argsort(-nnz_arr)[:scan_top_n]
    out: list[dict] = []
    out_log: list[dict] = []
    n_unmeasured = 0
    with open(counts_path, "rb") as fh:
        for g_idx in rank_by_nnz:
            if nnz_arr[g_idx] < 5:
                continue
            keep = measured(panels.lacking(int(g_idx)))
            wt = weights(n_reg, n_rest, keep)
            if wt is None:
                n_unmeasured += 1
                continue
            cells, vals = _read_gene(fh, gi, int(g_idx))
            if len(cells) == 0:
                continue
            g = grp[cells]
            ok = g >= 0
            g, v = g[ok], vals[ok]
            sums = np.bincount(g, weights=v, minlength=2 * S)[:2 * S]
            nnz = np.bincount(g, minlength=2 * S)[:2 * S].astype(np.float64)
            mean_r, mean_o, pct_r, pct_o = side(sums, nnz, n_rest, *wt, keep)
            if mean_r <= 0 and mean_o <= 0:
                continue
            name = gi["genes"][int(g_idx)]
            out.append({
                "gene": name,
                "mean_region": round(mean_r, 4),
                "mean_other": round(mean_o, 4),
                "log2fc": round(float(np.log2((mean_r + 1e-3) / (mean_o + 1e-3))), 3),
                "pct_region": round(pct_r, 3),
                "pct_other": round(pct_o, 3),
            })
            if sf is not None:
                lwt = weights(n_reg_u, n_rest_u, keep)
                if lwt is not None:
                    x = np.log1p(v * sf[cells[ok]])
                    lsums = np.bincount(g, weights=x, minlength=2 * S)[:2 * S]
                    lm_r, lm_o, lp_r, lp_o = side(lsums, nnz, n_rest_u, *lwt, keep)
                    lfc = float(np.log2(np.expm1(lm_r) + 1e-3) - np.log2(np.expm1(lm_o) + 1e-3))
                    out_log.append({
                        "gene": name,
                        "mean_region": round(lm_r, 4),
                        "mean_other": round(lm_o, 4),
                        "log2fc": round(lfc, 3),
                        "pct_region": round(lp_r, 3),
                        "pct_other": round(lp_o, 3),
                    })
    if skipped is not None:
        skipped["not_measured"] = n_unmeasured
    out.sort(key=lambda d: -d["log2fc"])
    out_log.sort(key=lambda d: -d["log2fc"])
    return {"log": out_log[:max_genes] if sf is not None else None, "raw": out[:max_genes]}


def region_summary(dataset_dir: str, selected: Sequence[int],
                   meta_override: dict | None = None) -> dict:
    """Compute a structured summary of the cells at `selected` indices.

    `meta_override` carries an atlas meta already bound to a composition
    (resolve_regions, or serve.py's binding of the browser's view), so
    `selected` is read in that composition's index space. Every reference is
    the region's own section(s) when the cells come from several (module
    docstring).
    """
    meta = meta_override or _load_meta(dataset_dir)
    n_total = int(meta["n_cells"])
    selected = np.asarray(selected, dtype=np.int64)
    selected = selected[(selected >= 0) & (selected < n_total)]
    if selected.size == 0:
        return {"dataset": meta["name"], "n_cells_selected": 0,
                "n_cells_total": n_total, "warning": "Empty selection"}

    fields = _load_cells_bin(dataset_dir, meta)
    sections = _section_codes(meta, fields)

    # Bounding box
    bbox = {}
    for ax in ("x", "y", "z"):
        if ax in fields:
            bbox[ax] = _bbox(fields[ax][selected])
        else:
            bbox[ax] = None

    out: dict = {
        "dataset": meta["name"],
        "title": meta.get("title"),
        "provenance": meta.get("provenance", {}),
        "n_cells_selected": int(selected.size),
        "n_cells_total": n_total,
        "bbox": bbox,
        "spatial_mode": meta.get("spatial", {}).get("mode"),
        "reference": _reference_of(meta, fields, selected),
    }

    # Cell-type composition
    if meta.get("cell_types") and "cell_type_idx" in fields:
        # NOT a literal 255: cell_type_idx is promoted to u16 (sentinel 65535)
        # once a dataset exceeds 254 types, and index 255 then names a real
        # cell type. A meta without the key has a u8 column, hence the 255
        # default.
        out["cell_type_composition"] = _composition(
            fields["cell_type_idx"], meta["cell_types"],
            int(meta.get("cell_type_missing_idx", 255)), selected, n_total,
            sections=sections)

    # Extra categorical compositions
    out["categorical_summaries"] = {}
    for cat in meta.get("extra_categorical", []):
        if cat["name"] == "cell_type_idx":
            continue
        if cat["name"] not in fields:
            continue
        out["categorical_summaries"][cat["source_obs"]] = _composition(
            fields[cat["name"]], cat["levels"], cat.get("missing_idx", 255),
            selected, n_total, sections=sections,
        )

    # Continuous summaries; `tissue_mean` is the column's mean over the
    # region's reference (its own sections, weighted as the shares are).
    out["continuous_summaries"] = {}
    for cont in meta.get("extra_continuous", []):
        if cont["name"] not in fields:
            continue
        vals = fields[cont["name"]][selected]
        valid = vals[np.isfinite(vals)]
        if valid.size:
            out["continuous_summaries"][cont["source_obs"]] = {
                "min": float(valid.min()), "max": float(valid.max()),
                "mean": float(valid.mean()), "median": float(np.median(valid)),
                "tissue_mean": _reference_mean(fields[cont["name"]], selected, sections),
            }

    # Section breakdown
    if "section_idx" in fields:
        section_levels = meta.get("section_levels", [])
        sec_in_region = fields["section_idx"][selected]
        counts = np.bincount(sec_in_region, minlength=len(section_levels))
        out["section_breakdown"] = {
            section_levels[i]: int(counts[i])
            for i in range(min(len(section_levels), len(counts)))
            if counts[i] > 0
        }

    # Top differential genes (quick log2FC, not Wilcoxon), on two readings:
    # log1p(CP10K) (the default, the scale every statistic uses) and the raw
    # stored values. A scaled matrix has no log1p(CP10K): raw only, and why.
    if meta.get("genes"):
        from backend.diffexp import DiffExpError, _size_factors, _total_counts
        from backend.expression import values_of
        skipped: dict = {}
        sf = None
        try:
            sf = _size_factors(_total_counts(dataset_dir, meta, fields))
        except DiffExpError as exc:
            out["top_genes_log_unavailable"] = str(exc)
        lists = _top_diff_genes(
            dataset_dir, meta, selected, max_genes=30, scan_top_n=600,
            skipped=skipped, sf=sf, sections=sections,
        )
        kind = values_of(meta)
        out["top_differential_genes"] = lists["log"] if lists["log"] is not None else lists["raw"]
        out["top_differential_genes_raw"] = lists["raw"]
        out["top_genes_scale"] = "log1p_cp10k" if lists["log"] is not None else "raw"
        out["top_genes_raw_unit"] = (
            "values" if kind["kind"] == "scaled"
            else ("CPM" if kind.get("target_sum") == 1e6 else "CP10K") if "cp10k" in kind["kind"]
            else "counts")
        # Sections of different panels: genes the region (or the rest of the
        # tissue) never measured could not be compared. Counted, never zeros.
        if skipped.get("not_measured"):
            out["top_genes_not_measured"] = int(skipped["not_measured"])

    return out


def _reference_of(meta: dict, fields: dict, selected: np.ndarray) -> dict:
    """What the region is compared with: the sections it touches (an atlas,
    or a dataset of several sections), or the whole dataset ([])."""
    levels = list(meta.get("section_levels") or [])
    codes = fields.get("section_idx")
    if codes is None or not levels or (not meta.get("atlas") and len(levels) < 2):
        return {"sections": [], "stratified": False}
    touched = np.unique(np.asarray(codes)[selected])
    ids = [str(levels[int(t)]) for t in touched if int(t) < len(levels)]
    return {"sections": ids, "stratified": len(ids) > 1}


def region_summary_request(dataset_dir: str, body: dict) -> dict:
    """POST /api/region_summary: {dataset, cell_indices, geometry?,
    atlas_composition?} -> the summary of the region those describe, at full
    detail where the shape allows (module docstring), with how it was read."""
    meta = _load_meta(dataset_dir)
    scope = resolve_regions(dataset_dir, meta, body, [{
        "cell_indices": body.get("cell_indices"), "geometry": body.get("geometry")}])
    sel = scope["selections"][0]
    out = region_summary(dataset_dir, sel,
                         meta_override=scope["meta"] if meta.get("atlas") else None)
    out.update({
        "n_cells_total": int(scope["n_shown"]),
        "n_cells_loaded": int(scope["n_loaded"][0]),
        "detail": scope["detail"],
        "selection": scope["selection"],
        "sampled": bool(scope["sampled"]),
        "sample_fraction": float(scope["sample_fraction"]),
    })
    if scope.get("geometry_rejected"):
        out["geometry_rejected"] = scope["geometry_rejected"]
    return out


# ---------------------------------------------------------------------------
# Region A vs region B.
# ---------------------------------------------------------------------------
def _categorical_fields(meta: dict, fields: dict) -> list[tuple[str, list, int]]:
    """(field, levels, missing code) for every categorical column the cells
    carry: the cell types and each extra categorical column."""
    out = []
    if meta.get("cell_types") and "cell_type_idx" in fields:
        out.append(("cell_type_idx", list(meta["cell_types"]),
                    int(meta.get("cell_type_missing_idx", 255))))
    for c in meta.get("extra_categorical") or []:
        if c.get("name") == "cell_type_idx" or c.get("name") not in fields:
            continue
        out.append((c["name"], list(c.get("levels") or []), int(c.get("missing_idx", 255))))
    return out


def _level_counts(codes: np.ndarray, sel: np.ndarray, K: int, missing: int) -> list[int]:
    v = np.asarray(codes)[sel]
    v = v[(v != missing) & (v < K)].astype(np.int64)
    return np.bincount(v, minlength=K)[:K].astype(int).tolist()


def _finite_mean(values: np.ndarray, sel: np.ndarray):
    v = np.asarray(values, dtype=np.float64)[sel]
    v = v[np.isfinite(v)]
    return (float(v.mean()) if v.size else None), int(v.size)


def compare_regions(dataset_dir: str, body: dict) -> dict:
    """POST /api/region_compare: region A vs region B, at full detail where
    both have a shape (resolve_regions).

    Body: {dataset, a: {cell_indices, geometry?}, b: {...},
           atlas_composition?, part: "groups" | "genes"}.
      groups  each region's cells (n_a, n_b; a cell in both regions is in
              both), per categorical column the count of each level in A and
              in B, per continuous column the mean over each region;
      genes   the per-cell Wilcoxon rank-sum on log1p(CP10K) of every gene
              detected in A or B, BH-corrected, as /api/diffexp returns it
              (backend/diffexp.py compute_diffexp).
    """
    from backend.diffexp import DiffExpError
    part = body.get("part") or "groups"
    if part not in ("groups", "genes"):
        raise ValueError("part must be 'groups' or 'genes'.")
    meta = _load_meta(dataset_dir)
    scope = resolve_regions(dataset_dir, meta, body, [body.get("a"), body.get("b")])
    sel_a, sel_b = scope["selections"]
    if not sel_a.size or not sel_b.size:
        raise DiffExpError("empty_region", "Region A or B has no cells.")
    work = scope["meta"]
    fields = _load_cells_bin(dataset_dir, work)
    n = int(work["n_cells"])
    mask_a = np.zeros(n, dtype=bool)
    mask_a[sel_a] = True
    mask_b = np.zeros(n, dtype=bool)
    mask_b[sel_b] = True
    info = {
        "n_a": int(sel_a.size), "n_b": int(sel_b.size),
        "n_overlap": int((mask_a & mask_b).sum()),
        "n_a_loaded": int(scope["n_loaded"][0]), "n_b_loaded": int(scope["n_loaded"][1]),
        "detail": scope["detail"], "selection": scope["selection"],
        "sampled": bool(scope["sampled"]), "sample_fraction": float(scope["sample_fraction"]),
        "sections": [str(s) for s in (work.get("section_levels") or [])] if meta.get("atlas") else [],
    }
    if scope.get("geometry_rejected"):
        info["geometry_rejected"] = scope["geometry_rejected"]

    if part == "groups":
        categorical = {}
        for name, levels, missing in _categorical_fields(work, fields):
            categorical[name] = {
                "a": _level_counts(fields[name], sel_a, len(levels), missing),
                "b": _level_counts(fields[name], sel_b, len(levels), missing),
            }
        continuous = {}
        for c in work.get("extra_continuous") or []:
            if c.get("name") not in fields:
                continue
            ma, na = _finite_mean(fields[c["name"]], sel_a)
            mb, nb = _finite_mean(fields[c["name"]], sel_b)
            continuous[c["name"]] = {"a": ma, "b": mb, "n_a": na, "n_b": nb}
        return {"status": "ok", **info, "categorical": categorical, "continuous": continuous}

    from backend.diffexp import MIN_GROUP_CELLS, _total_counts, compute_diffexp
    totals = _total_counts(dataset_dir, work, fields)
    # A cell that expresses nothing (total 0) has no CP10K scale and takes
    # part in neither group, as in differential expression.
    usable = totals > 0
    ga, gb = mask_a & usable, mask_b & usable
    n_a, n_b = int(ga.sum()), int(gb.sum())
    if n_a < MIN_GROUP_CELLS or n_b < MIN_GROUP_CELLS:
        raise DiffExpError(
            "too_few_cells",
            f"Not enough cells to compare: region A has {n_a} cells with any "
            f"expression, region B {n_b}, and at least {MIN_GROUP_CELLS} are "
            "needed in each.", n_a=n_a, n_b=n_b)
    labels = {"field": "region", "field_label": "Region",
              "group_a": "A", "group_b": "B"}
    if (ga & gb).any():
        result = _diffexp_overlapping(dataset_dir, work, ga, gb, totals, n_a, n_b, labels)
    else:
        result = compute_diffexp(dataset_dir, work, ga, gb, totals, n_a, n_b, labels)
    result["summary"].update(info)
    result["summary"]["n_overlap_tested"] = int((ga & gb).sum())
    return result


def _diffexp_overlapping(dataset_dir: str, meta: dict, mask_a: np.ndarray,
                         mask_b: np.ndarray, totals: np.ndarray, n_a: int,
                         n_b: int, labels: dict) -> dict:
    """compute_diffexp for two groups that share cells: a cell in both regions
    is in both groups, its value in each sample. compute_diffexp files every
    cell under one group, so this is its loop with one membership per group;
    the normalisation, the rank-sum, the BH correction, the fold change and
    the payload are diffexp's own, and on groups that share no cell the two
    agree."""
    from backend.diffexp import (MAX_LISTED_UNMEASURED, MIN_GROUP_CELLS, PSEUDOCOUNT,
                                 TARGET_SUM, _gene_index, _neg_log10_two_sided,
                                 _rank_sum_p, _read_gene, _size_factors,
                                 benjamini_hochberg, bh_neg_log10, gene_panels)
    sf = _size_factors(totals)
    gi, counts_path = _gene_index(dataset_dir, meta)
    gene_names = gi["genes"]
    n_genes = len(gene_names)
    log2fc = np.zeros(n_genes)
    pvals = np.ones(n_genes)
    nlps = np.zeros(n_genes)
    mean_a = np.zeros(n_genes)
    mean_b = np.zeros(n_genes)
    pct_a = np.zeros(n_genes)
    pct_b = np.zeros(n_genes)
    tested = np.zeros(n_genes, dtype=bool)
    panels = gene_panels(gi)
    sizes: dict = {}
    gene_n: dict = {}
    not_comparable: list = []
    with open(counts_path, "rb") as fh:
        for g in range(n_genes):
            na, nb = n_a, n_b
            sig = panels.lacking(g)
            if sig:
                if sig not in sizes:
                    sizes[sig] = panels.measured_sizes(sig, mask_a, mask_b)
                na, nb = sizes[sig]
                if na < MIN_GROUP_CELLS or nb < MIN_GROUP_CELLS:
                    not_comparable.append(gene_names[g])
                    continue
            idx, val = _read_gene(fh, gi, g)
            if idx.size == 0:
                continue
            in_a, in_b = mask_a[idx], mask_b[idx]
            if not (in_a.any() or in_b.any()):
                continue
            v_a = np.log1p(val[in_a] * sf[idx[in_a]])
            v_b = np.log1p(val[in_b] * sf[idx[in_b]])
            mean_a[g] = v_a.sum() / na
            mean_b[g] = v_b.sum() / nb
            pct_a[g] = v_a.size / na
            pct_b[g] = v_b.size / nb
            log2fc[g] = (np.log2(np.expm1(mean_a[g]) + PSEUDOCOUNT)
                         - np.log2(np.expm1(mean_b[g]) + PSEUDOCOUNT))
            z, pvals[g] = _rank_sum_p(v_a, v_b, na, nb)
            nlps[g] = _neg_log10_two_sided(z)
            tested[g] = True
            if sig:
                gene_n[g] = (na, nb)
    fdr = np.ones(n_genes)
    nlfdr = np.zeros(n_genes)
    if tested.any():
        fdr[tested] = benjamini_hochberg(pvals[tested])
        nlfdr[tested] = bh_neg_log10(nlps[tested])
    genes = [{
        "gene": gene_names[g],
        "log2fc": round(float(log2fc[g]), 4),
        "pval": float(pvals[g]),
        "fdr": float(fdr[g]),
        "nlfdr": round(float(nlfdr[g]), 4),
        "mean_a": round(float(mean_a[g]), 4),
        "mean_b": round(float(mean_b[g]), 4),
        "pct_a": round(float(pct_a[g]), 4),
        "pct_b": round(float(pct_b[g]), 4),
        **({"n_a": gene_n[g][0], "n_b": gene_n[g][1]} if g in gene_n else {}),
    } for g in range(n_genes) if tested[g]]
    summary = {
        "field": labels["field"], "field_label": labels["field_label"],
        "group_a": labels["group_a"], "group_b": labels["group_b"],
        "color_a": labels.get("color_a"), "color_b": labels.get("color_b"),
        "n_cells_a": n_a, "n_cells_b": n_b,
        "n_genes_tested": int(tested.sum()), "n_genes_total": n_genes,
        "method": "wilcoxon", "method_label": "Wilcoxon rank-sum, BH-corrected",
        "normalization": "CP10K + log1p", "target_sum": TARGET_SUM,
    }
    if panels.partial:
        summary["n_genes_partial"] = len(gene_n)
        summary["n_genes_not_measured"] = len(not_comparable)
        summary["genes_not_measured"] = not_comparable[:MAX_LISTED_UNMEASURED]
    return {"status": "ok", "summary": summary, "genes": genes, "cached": False}


def main():
    import argparse
    p = argparse.ArgumentParser(description="Compute region summary")
    p.add_argument("dataset_dir")
    p.add_argument("--indices", required=True,
                   help="Comma-separated list of cell indices OR @file.json (a list)")
    args = p.parse_args()
    if args.indices.startswith("@"):
        ids = json.load(open(args.indices[1:]))
    else:
        ids = [int(x) for x in args.indices.split(",") if x.strip()]
    print(json.dumps(region_summary(args.dataset_dir, ids), indent=2))


if __name__ == "__main__":
    main()
