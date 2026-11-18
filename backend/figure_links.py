"""Figure schema, part 2: links from figure elements to the Cell View —
the link vocabulary, cell groups and indices, the check of links against
a dataset, and the cell fingerprint. Re-exported by figure_schema."""

from __future__ import annotations

import re

from backend.figure_core import *  # noqa: F401,F403
from backend.figure_core import _ID_RE, _FIELD_RE, _bounded_str  # noqa: F401


# ---------------------------------------------------------------------------
# Links to the Cell View
# ---------------------------------------------------------------------------
# A figure element (a bar, a heatmap row/column/cell, a dot-plot label, a
# volcano point) may carry ONE link that says which cells it stands for, or
# which gene. The browser resolves it against the dataset actually open and
# reaches the viewer only through its existing public entry points
# (frontend/js/figureLinks.js): a spotlight (VIEWER.setHighlight) for cells,
# the Genes tab (VIEWER_CONTROL's set_viewer_paint path) for a gene. A link
# is DATA — a field name and labels, a group id, a gene symbol — never a
# selector, a callback or markup.
#
# Normalised shapes (what the renderer reads):
#   {"field": "<categorical field>", "values": ["label", ...]}
#   {"cells": "<id in spec.cell_groups>"}
#   {"gene": "<gene symbol>"}
# Accepted shorthands, rewritten into the first shape here so the renderer
# only ever sees one spelling:
#   {"cell_type": "T cell"} / {"cell_type": ["A", "B"]}  -> field cell_type_idx
#   {"section": "s1"}                                  -> field section_idx
#   {"field": "...", "value": "x"}                      -> values ["x"]

#: Shorthand key -> the meta.json field it names.
_LINK_SHORTHANDS = {"cell_type": "cell_type_idx", "section": "section_idx"}


def _validate_link(raw, where: str, groups: dict):
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError(f"{where} must be a link object or null")
    for short, field in _LINK_SHORTHANDS.items():
        if short in raw:
            if len(raw) != 1:
                raise ValueError(f"{where}: a {short!r} link takes no other keys")
            vals = raw[short]
            raw = {"field": field, "values": vals if isinstance(vals, list) else [vals]}
            break
    keys = set(raw)
    if keys == {"gene"}:
        gene = raw["gene"]
        if not isinstance(gene, str) or not gene.strip() or len(gene) > MAX_STR:
            raise ValueError(f"{where}.gene must be a non-empty gene symbol")
        return {"gene": gene}
    if keys == {"cells"}:
        gid = raw["cells"]
        if not isinstance(gid, str) or gid not in groups:
            raise ValueError(f"{where}.cells must name an id declared in cell_groups")
        return {"cells": gid}
    if "field" in keys and keys <= {"field", "values", "value"}:
        if ("value" in keys) == ("values" in keys):
            raise ValueError(f"{where}: give exactly one of 'value' or 'values' with 'field'")
        field = raw["field"]
        if not isinstance(field, str) or not _FIELD_RE.fullmatch(field):
            raise ValueError(f"{where}.field must be a categorical field name "
                             f"(e.g. 'cell_type_idx'), matching [A-Za-z0-9_.:-]")
        values = raw.get("values") if "values" in keys else [raw.get("value")]
        if (not isinstance(values, list) or not values
                or len(values) > MAX_LINK_VALUES):
            raise ValueError(f"{where}.values must list 1..{MAX_LINK_VALUES} labels")
        out = []
        for v in values:
            if not isinstance(v, str) or not v or len(v) > MAX_STR:
                raise ValueError(f"{where}.values must contain only non-empty label strings")
            if v not in out:
                out.append(v)
        return {"field": field, "values": out}
    raise ValueError(
        f"{where} must be one of {{'field': ..., 'values': [...]}}, "
        f"{{'cell_type': ...}}, {{'section': ...}}, {{'cells': <group id>}} "
        f"or {{'gene': ...}}")


def _validate_links(raw, n: int, where: str, groups: dict):
    """An optional array of exactly `n` links-or-null. Returns None if absent."""
    if raw is None:
        return None
    if not isinstance(raw, list) or len(raw) != n:
        raise ValueError(f"{where} must be an array with exactly {n} entries "
                         f"(a link object or null each)")
    return [_validate_link(v, f"{where}[{i}]", groups) for i, v in enumerate(raw)]


def _validate_cell_groups(raw) -> dict:
    if raw is None:
        return {}
    if not isinstance(raw, dict) or len(raw) > MAX_CELL_GROUPS:
        raise ValueError(f"cell_groups must be an object of up to {MAX_CELL_GROUPS} "
                         f"id -> [cell index, ...]")
    out, total = {}, 0
    for gid, idx in raw.items():
        if not isinstance(gid, str) or not _ID_RE.fullmatch(gid):
            raise ValueError("cell_groups ids must match [A-Za-z0-9_.-]{1,64}")
        if not isinstance(idx, list) or not idx:
            raise ValueError(f"cell_groups[{gid!r}] must be a non-empty list of cell indices")
        total += len(idx)
        if total > MAX_GROUP_CELLS_TOTAL:
            raise ValueError(f"cell_groups hold more than {MAX_GROUP_CELLS_TOTAL} "
                             f"cell indices in total")
        for i in idx:
            if isinstance(i, bool) or not isinstance(i, int) or i < 0:
                raise ValueError(f"cell_groups[{gid!r}] must contain only "
                                 f"non-negative integer cell indices")
        out[gid] = list(idx)
    return out


def _validate_cell_indices(raw, n: int):
    if raw is None:
        return None
    if not isinstance(raw, list) or len(raw) != n:
        raise ValueError("cell_indices must have exactly points.n entries "
                         "(the dataset cell index each point is)")
    for i in raw:
        if isinstance(i, bool) or not isinstance(i, int) or i < 0:
            raise ValueError("cell_indices must contain only non-negative integers")
    return list(raw)


# ---------------------------------------------------------------------------


def _uses_links(spec: dict) -> bool:
    if spec.get("cell_indices") is not None or spec.get("cell_groups"):
        return True
    return any(link is not None for link in iter_links(spec))


def iter_links(spec: dict):
    """Every link object in a validated spec, in a stable order."""
    for key in ("row_links", "column_links", "links"):
        for link in (spec.get(key) or []):
            yield link
    bars = spec.get("bars")
    if bars:
        for link in (bars.get("links") or []):
            yield link
    for panel in (spec.get("panels") or []):
        for layer in panel["layers"]:
            for link in (layer.get("links") or []):
                yield link
            for s in (layer.get("series") or []):
                yield s.get("link")
    for link in (spec.get("legend_links") or {}).values():
        yield link
    for region in (spec.get("regions") or []):
        yield region.get("link")


_FP_RE = re.compile(r"^[0-9a-f]{8}$")
#: How many (x, y) pairs the fingerprint samples. Mirrored by
#: frontend/js/figureLinks.js's datasetFingerprint(); change both together.
FINGERPRINT_SAMPLES = 4096


def cells_fingerprint(x, y) -> str:
    """A fingerprint of a dataset's cell ORDER: FNV-1a-32 over n_cells (uint32
    LE) and the float32 bit patterns of up to FINGERPRINT_SAMPLES evenly
    spaced (x, y) pairs, every NaN as 0x7fc00000. The browser computes the
    same from the same cells.bin, so a figure whose links are cell indices
    can tell when its dataset was converted again under the same name."""
    import numpy as np

    xs = np.ascontiguousarray(np.asarray(x, dtype=np.float32))
    ys = np.ascontiguousarray(np.asarray(y, dtype=np.float32))
    n = int(xs.shape[0])
    m = min(n, FINGERPRINT_SAMPLES)
    idx = (np.arange(m, dtype=np.int64) * n) // max(m, 1)
    words = np.empty(1 + 2 * m, dtype=np.uint32)
    words[0] = n
    xb, yb = xs[idx].view(np.uint32).copy(), ys[idx].view(np.uint32).copy()
    xb[np.isnan(xs[idx])] = 0x7FC00000
    yb[np.isnan(ys[idx])] = 0x7FC00000
    words[1::2], words[2::2] = xb, yb
    h = 0x811C9DC5
    for b in words.astype("<u4").tobytes():
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return f"{h:08x}"


def check_against_dataset(spec: dict, meta: dict, gene_names=None) -> None:
    """Refuse a link that cannot resolve in the dataset it names: an unknown
    field, a label that field does not have, a cell index past n_cells, a
    gene the dataset does not measure. Called with that dataset's meta.json
    at save time AND at publish time, so a misspelt label costs one script
    run instead of a figure whose clicks silently do nothing.

    `gene_names` is an optional collection; without it gene links are only
    shape-checked. A sharded atlas composes its cell order in the browser,
    so cell-index links (`cell_indices`, `cell_groups`) are refused there."""
    levels_by_field = {}
    if meta.get("cell_types"):
        levels_by_field["cell_type_idx"] = list(meta["cell_types"])
    for c in (meta.get("extra_categorical") or []):
        if c.get("name") and c.get("levels") and c["name"] != "cell_type_idx":
            levels_by_field[c["name"]] = list(c["levels"])
    if meta.get("section_levels"):
        levels_by_field["section_idx"] = list(meta["section_levels"])

    is_atlas = bool(meta.get("atlas"))
    n_cells = meta.get("n_cells")
    if is_atlas and (spec.get("cell_indices") is not None or spec.get("cell_groups")):
        raise ValueError(
            f"{meta.get('name')!r} is a sharded atlas: its cell order is composed in "
            f"the browser, so cell_indices/cell_groups cannot be linked there. Link "
            f"by field instead, e.g. {{'cell_type': ...}} or {{'section': ...}}")
    if isinstance(n_cells, int):
        for gid, idx in (spec.get("cell_groups") or {}).items():
            if idx and max(idx) >= n_cells:
                raise ValueError(f"cell_groups[{gid!r}] has an index >= n_cells ({n_cells})")
        ci = spec.get("cell_indices")
        if ci and max(ci) >= n_cells:
            raise ValueError(f"cell_indices has an index >= n_cells ({n_cells})")

    genes = set(gene_names) if gene_names is not None else None
    for link in iter_links(spec):
        if not link:
            continue
        if "field" in link:
            levels = levels_by_field.get(link["field"])
            if levels is None:
                raise ValueError(
                    f"link field {link['field']!r} is not a categorical field of "
                    f"{meta.get('name')!r}. Available: {', '.join(sorted(levels_by_field)) or '(none)'}")
            missing = [v for v in link["values"] if v not in levels]
            if missing:
                raise ValueError(
                    f"link field {link['field']!r} has no level(s) {missing[:5]} — "
                    f"use the exact labels the dataset has (e.g. {levels[:5]})")
        elif "gene" in link and genes is not None and link["gene"] not in genes:
            raise ValueError(f"link gene {link['gene']!r} is not measured in "
                             f"{meta.get('name')!r}")


def check_against_dataset_dir(spec: dict, dataset_dir: str) -> None:
    """`check_against_dataset`, reading the dataset's own meta.json and gene
    list from disk — the ONE loader both save time (agent_kit) and publish
    time (agent_tools._normalise) call, so the two can never disagree about
    what a dataset has. A gene list that cannot be read degrades to a shape
    check for gene links rather than refusing the figure."""
    import json
    import os

    meta_path = os.path.join(dataset_dir, "meta.json")
    try:
        with open(meta_path, "r", encoding="utf-8") as fh:
            meta = json.load(fh)
    except (OSError, ValueError) as exc:
        raise ValueError(f"could not read the metadata of {os.path.basename(dataset_dir)!r} "
                         f"to check this figure's links ({exc})")
    genes = None
    if any(link and "gene" in link for link in iter_links(spec)):
        try:
            from backend.plugin_api import Dataset
            genes = Dataset(dataset_dir).gene_names
        except Exception:                                   # noqa: BLE001
            genes = None
    check_against_dataset(spec, meta, genes)
