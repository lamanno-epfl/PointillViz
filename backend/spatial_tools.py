"""Spatial answers for the Assistant: layout, regions, neighbours, comparisons.

The pure-data layer behind the Assistant's spatial tools (backend/agent_tools.py):

  tissue_map      where each cell type sits in one section, measured the same
                  way in every tissue: a coarse map of the dominant type, and
                  per type its centre and extent, its patches, its depth from
                  the tissue edge, how clumped it is, and what it touches.
  query_region    what is inside an area: its composition against the
                  sections it lies in, and a screening ranking of genes.
  neighbours_of   which types surround one type, against shuffled labels.
  compare_cells   the app's own Wilcoxon (backend.diffexp.compute_diffexp)
                  between any two groups of cells.
  gene_search     exact, case-insensitive and similar gene names, with how
                  many cells detect each and which sections did not measure it.

Nothing here knows a tissue. Distances that decide anything are measured in
units of the section's own cell spacing (the median distance from a cell to
its nearest neighbour), so the same rules hold for a lymph node, a kidney, a
brain or an embryo, in whatever units the dataset's coordinates are.

Which cells: a `Space` holds the cells one call reads. On an atlas that is a
composition at full detail: the sections the viewer shows (or a selection was
drawn on), every row of each, whatever level of detail the browser draws, or
every section when no view of the atlas is known. Flat datasets are read
whole.

Geometry never crosses sections: the sections of an atlas share one
coordinate frame per section and can overlap, so every neighbour search runs
within one section. Positions are reported in the coordinates the viewer draws
(the numbers `set_viewer_selection` and `set_viewer_camera` take): a
section's own coordinates plus the offset its tile has in the viewer. An atlas
read without a view has no layout, so each section is in its own coordinates
and a shape is read in one named section's.
"""

from __future__ import annotations

import difflib
import json
import os
import threading
from collections import OrderedDict

import numpy as np

_NP_DTYPE = {"f32": "<f4", "u8": "<u1", "u16": "<u2", "u32": "<u4"}

#: Neighbour count of the Colocalization tab's default, used wherever a "k
#: nearest neighbours" is needed so the numbers line up with that tab.
DEFAULT_K = 10

#: A cell of a type links to another of the same type within this many cell
#: spacings; the linked groups are the type's patches.
PATCH_LINK_SPACINGS = 3.0

#: Side of one tissue-occupancy voxel, in cell spacings: large enough that
#: the ordinary gaps between cells are not empty space, small enough that a
#: lumen or a tear a few cells wide is.
EDGE_VOXEL_SPACINGS = 3.0

#: Longest side of the text map, in characters.
MAP_MAX_SIDE = 36

#: The map's symbols, most abundant type first. Types past these share "+",
#: which keeps the key short on a dataset with hundreds of fine types.
MAP_SYMBOLS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"

#: Permutations of the labels behind neighbours_of's baseline.
N_PERMUTATIONS = 50

#: compare_cells lists only genes detected in at least this share of one group.
MIN_PCT = 0.05

#: Worker threads for cKDTree queries. A handful, not every core: the server
#: shares the machine with the viewer and other requests.
_KD_WORKERS = 8


class SpatialError(ValueError):
    """A request this module cannot answer, with a sentence the model can act on."""


# ---------------------------------------------------------------------------
# Loading: one dataset's cells, section by section
# ---------------------------------------------------------------------------

class Space:
    """One dataset's cells in one index space, with per-section geometry.

    `fields` holds the per-cell record columns (as `region._load_cells_bin`
    gives them) with x/y in the section's OWN coordinates; `offsets` maps a
    section position to the (dx, dy) its tile has in the viewer. `meta` is
    bound to the composition for an atlas (`_composition`, as
    `serve._apply_atlas_composition` binds it), so gene reads through
    backend.diffexp land in this same index space.

    `laid_out` is True when the sections stand where the viewer draws them
    (a flat dataset, or an atlas read through the viewer's layout), so a
    shape in viewer coordinates falls on one section's tile; False for an
    atlas read without a view, whose sections each keep their own
    coordinates. `drawn`, when not None, marks the rows the browser had drawn
    when the selection this space was built for was made (a prefix of each
    section): the cells a selection drawn at a lower level of detail could
    have caught. `scope` says in words which cells the space holds.
    """

    def __init__(self, dataset_dir, meta, bound_meta, fields, section_ids,
                 section_codes, offsets, composition, viewer_frame,
                 laid_out=True, drawn=None, scope="", stamp=0.0):
        self.dataset_dir = dataset_dir
        self.meta = meta
        self.bound_meta = bound_meta
        self.fields = fields
        self.name = meta.get("name") or os.path.basename(dataset_dir)
        self.section_ids = list(section_ids)
        self.codes = np.asarray(section_codes, dtype=np.int32)
        self.offsets = offsets
        self.composition = composition
        self.viewer_frame = viewer_frame
        self.laid_out = bool(laid_out)
        self.drawn = drawn
        self.scope = scope
        self.stamp = stamp
        self.is_3d = (meta.get("spatial") or {}).get("mode") == "3d" and "z" in fields
        self.units = (meta.get("spatial") or {}).get("units") or "units"
        self.n = int(self.codes.shape[0])
        x = np.asarray(fields["x"], dtype=np.float64)
        y = np.asarray(fields["y"], dtype=np.float64)
        cols = [x, y]
        if self.is_3d:
            cols.append(np.asarray(fields["z"], dtype=np.float64))
        self.local = np.stack(cols, axis=1)
        self.finite = np.isfinite(self.local).all(axis=1)
        order = np.argsort(self.codes, kind="stable")
        counts = np.bincount(self.codes, minlength=len(self.section_ids))
        bounds = np.concatenate([[0], np.cumsum(counts)])
        self._members = [order[bounds[s]:bounds[s + 1]]
                         for s in range(len(self.section_ids))]
        self._label_cache: dict = {}
        self._trees: dict = {}

    def drawn_share(self) -> str:
        """"N of M cells" the browser had drawn in this space's sections, for
        a note beside a result read at that sample; "" when it drew them all."""
        if self.drawn is None:
            return ""
        return f"{int(self.drawn.sum()):,} of {self.n:,} cells"

    # ---- sections ------------------------------------------------------

    def members(self, s: int) -> np.ndarray:
        """Cell positions of section `s`, ascending."""
        return self._members[s]

    def section_position(self, section) -> int:
        """A section position from a section_id, a label or a position."""
        if section is None:
            raise SpatialError("No section given.")
        name = str(section).strip()
        if name in self.section_ids:
            return self.section_ids.index(name)
        for sec in self.meta.get("sections") or []:
            if str(sec.get("label")) == name and sec.get("section_id") in self.section_ids:
                return self.section_ids.index(sec["section_id"])
        if name.lstrip("-").isdigit() and 0 <= int(name) < len(self.section_ids):
            return int(name)
        listed = ", ".join(self.section_ids[:40])
        more = f" (+{len(self.section_ids) - 40} more)" if len(self.section_ids) > 40 else ""
        known = any(name in (str(sec.get("section_id")), str(sec.get("label")))
                    for sec in self.meta.get("sections") or [])
        if known:
            raise SpatialError(
                f"Section {name!r} is not among the cells this call reads: {self.scope}. "
                "To read it, show it in the viewer (set_viewer_sections), or ask the "
                "user to.")
        raise SpatialError(f"{name!r} is not a section of {self.name!r}. "
                           f"Sections: {listed}{more}.")

    def viewer_xy(self, cells: np.ndarray) -> np.ndarray:
        """Viewer coordinates (x, y[, z]) of the given cell positions."""
        out = self.local[cells].copy()
        if self.offsets:
            dx = np.zeros(len(self.section_ids))
            dy = np.zeros(len(self.section_ids))
            for s, (ox, oy) in self.offsets.items():
                dx[s], dy[s] = ox, oy
            sec = self.codes[cells]
            out[:, 0] += dx[sec]
            out[:, 1] += dy[sec]
        return out

    def offset_of(self, s: int) -> tuple:
        return self.offsets.get(s, (0.0, 0.0)) if self.offsets else (0.0, 0.0)

    # ---- labels --------------------------------------------------------

    def labels(self, field: str = None) -> tuple:
        """(field id, levels, codes, valid, colors) for the cell types or a
        categorical field; codes are int32 with every invalid cell at -1."""
        key = field or "cell_type_idx"
        hit = self._label_cache.get(key)
        if hit is not None:
            return hit
        from backend.diffexp import categorical_fields
        entries = {e["field"]: e for e in categorical_fields(self.meta)}
        if field is None:
            entry = entries.get("cell_type_idx")
            if entry is None or "cell_type_idx" not in self.fields:
                others = [f for f in entries if f != "cell_type_idx"]
                hint = (f" Pass `field` with one of its categorical fields: "
                        f"{', '.join(others)}." if others else
                        " It has no categorical field either.")
                raise SpatialError(f"{self.name!r} has no cell-type annotation.{hint}")
        else:
            entry = entries.get(field)
            if entry is None or field not in self.fields:
                raise SpatialError(
                    f"{field!r} is not a categorical field of {self.name!r}. "
                    f"Fields: {', '.join(entries) or '(none)'}.")
        levels = list(entry["levels"])
        raw = np.asarray(self.fields[entry["field"]]).astype(np.int64)
        valid = (raw != int(entry.get("missing_idx", 255))) & (raw >= 0) & (raw < len(levels))
        valid &= self.finite
        codes = np.where(valid, raw, -1).astype(np.int32)
        out = (entry["field"], levels, codes, valid, entry.get("colors") or {})
        self._label_cache[key] = out
        return out

    def level_index(self, field, value) -> int:
        _, levels, _, _, _ = self.labels(field)
        name = str(value)
        if name in levels:
            return levels.index(name)
        lower = [lv.lower() for lv in levels]
        if name.lower() in lower:
            return lower.index(name.lower())
        close = difflib.get_close_matches(name, levels, n=5, cutoff=0.6)
        hint = f" Close: {', '.join(close)}." if close else ""
        what = "cell type" if field is None else f"level of {field!r}"
        raise SpatialError(f"{name!r} is not a {what} in {self.name!r}.{hint}")

    # ---- trees -------------------------------------------------------------

    def tree(self, s: int, cells: np.ndarray, tag: str):
        """A cKDTree over `cells` (positions in section `s`), cached by tag."""
        from scipy.spatial import cKDTree
        key = (s, tag)
        hit = self._trees.get(key)
        if hit is not None:
            return hit
        t = cKDTree(self.local[cells])
        self._trees[key] = t
        if len(self._trees) > 24:
            self._trees.pop(next(iter(self._trees)))
        return t


_SPACES: "OrderedDict[tuple, Space]" = OrderedDict()
_SPACES_LOCK = threading.Lock()
_SPACES_MAX = 2


def _load_meta(dataset_dir: str) -> dict:
    with open(os.path.join(dataset_dir, "meta.json"), "r", encoding="utf-8") as fh:
        return json.load(fh)


def _comp_key(comp) -> str:
    """The cache key of the rows a composition reads (backend.atlas.composition_key)."""
    if not comp:
        return ""
    from backend.atlas import composition_key
    return composition_key(comp)


def load_space(dataset_dir: str, composition: list = None, *, laid_out: bool = False,
               drawn: list = None, scope: str = "") -> Space:
    """The cells of one dataset, ready for per-section geometry.

    Flat datasets read cells.bin: every cell, in the viewer's coordinates. An
    atlas reads `composition`: its sections in its order, `count` rows of each
    (`backend.atlas.full_detail_composition` gives every row), or every
    section at full detail in atlas order when it is None. `laid_out` says
    the composition's offsets are the viewer's layout, so a shape in viewer
    coordinates falls on these sections' tiles; otherwise each section keeps
    its own coordinates. `drawn` is the composition the browser drew when a
    selection was made (the same sections, a prefix of each): its rows are
    marked in `Space.drawn`. `scope` says in words which cells these are.
    Section coordinates stay the section's own; offsets are added on output.
    """
    meta = _load_meta(dataset_dir)
    try:
        stamp = os.path.getmtime(os.path.join(dataset_dir, "meta.json"))
    except OSError:
        stamp = 0.0
    is_atlas = bool(meta.get("atlas"))
    laid_out = bool(laid_out) and composition is not None if is_atlas else True
    tiles = (json.dumps([[float(c.get("offset_x") or 0.0), float(c.get("offset_y") or 0.0)]
                         for c in composition]) if is_atlas and laid_out else "")
    key = (os.path.realpath(dataset_dir), stamp, _comp_key(composition), tiles,
           _comp_key(drawn), scope)
    with _SPACES_LOCK:
        hit = _SPACES.get(key)
        if hit is not None:
            _SPACES.move_to_end(key)
            return hit

    drawn_mask = None
    if is_atlas:
        from backend.atlas import compose_cells, default_composition
        comp = [dict(c) for c in (composition or default_composition(meta))]
        local = [{**c, "offset_x": 0.0, "offset_y": 0.0} for c in comp]
        fields = compose_cells(dataset_dir, meta, local)
        section_ids = [str(c["section_id"]) for c in comp]
        codes = np.asarray(fields["section_idx"], dtype=np.int32)
        bound = dict(meta)
        bound["_composition"] = comp
        bound["n_cells"] = int(codes.shape[0])
        by_id = {s["section_id"]: s for s in meta.get("sections") or []}
        bound["sections"] = [{**by_id[c["section_id"]], "index": i,
                              "offset_x": c.get("offset_x", 0.0),
                              "offset_y": c.get("offset_y", 0.0)}
                             for i, c in enumerate(comp) if c["section_id"] in by_id]
        bound["section_levels"] = section_ids
        if laid_out:
            offsets = {i: (float(c.get("offset_x") or 0.0), float(c.get("offset_y") or 0.0))
                       for i, c in enumerate(comp)}
            frame = "the viewer's coordinates"
        else:
            offsets = {}
            frame = ("each section's own coordinates (no view of this atlas came "
                     "with this message, so its sections have no layout)")
        offsets = {s: o for s, o in offsets.items() if o != (0.0, 0.0)}
        if drawn is not None:
            if [str(c.get("section_id")) for c in drawn] != section_ids:
                raise SpatialError("The selection was drawn on other sections than "
                                   "these; ask the user to select again.")
            sizes = np.bincount(codes, minlength=len(section_ids))
            starts = np.concatenate([[0], np.cumsum(sizes)[:-1]])
            drawn_mask = np.zeros(codes.shape[0], dtype=bool)
            for s, c in enumerate(drawn):
                drawn_mask[starts[s]:starts[s] + min(int(c.get("count") or 0), int(sizes[s]))] = True
            if drawn_mask.all():
                drawn_mask = None
        if not scope:
            scope = (f"all {len(section_ids)} sections, every cell"
                     if composition is None else
                     f"{len(section_ids)} section{'s' if len(section_ids) != 1 else ''} "
                     f"({', '.join(section_ids[:12])}{', ...' if len(section_ids) > 12 else ''}), "
                     "every cell of each")
    else:
        n = int(meta["n_cells"])
        layout = meta["record_layout"]
        rec = np.dtype([(c["name"], _NP_DTYPE[c["dtype"]]) for c in layout])
        arr = np.memmap(os.path.join(dataset_dir, "cells.bin"), dtype=rec,
                        mode="r", shape=(n,))
        fields = {c["name"]: arr[c["name"]] for c in layout
                  if c.get("role") != "padding" and not c["name"].startswith("_pad")}
        levels = meta.get("section_levels") or [
            s.get("section_id") for s in sorted(meta.get("sections") or [],
                                                key=lambda s: int(s.get("index", 0)))]
        section_ids = [str(s) for s in levels] or ["all"]
        if "section_idx" in fields:
            codes = np.asarray(fields["section_idx"], dtype=np.int32)
            codes = np.where((codes >= 0) & (codes < len(section_ids)), codes, 0)
        else:
            codes = np.zeros(n, dtype=np.int32)
        bound = meta
        comp = None
        offsets = {}
        frame = "the viewer's coordinates"
        scope = scope or "every cell of the dataset"

    # The coarser cell-type levels, as _load_cells_bin adds them, so every
    # entry of categorical_fields has its codes here too.
    from backend.diffexp import _with_cell_type_levels
    fields = _with_cell_type_levels(meta, fields)
    space = Space(dataset_dir, meta, bound, fields, section_ids, codes,
                  offsets, comp, frame, laid_out=laid_out, drawn=drawn_mask,
                  scope=scope, stamp=stamp)
    with _SPACES_LOCK:
        _SPACES[key] = space
        while len(_SPACES) > _SPACES_MAX:
            _SPACES.popitem(last=False)
    return space


# ---------------------------------------------------------------------------
# Small numeric helpers
# ---------------------------------------------------------------------------

def _r(v, digits: int = 3):
    """A float rounded to `digits` significant figures, for compact replies."""
    if v is None:
        return None
    v = float(v)
    if not np.isfinite(v):
        return None
    if v == 0:
        return 0.0
    return float(f"{v:.{digits}g}")


def _pt(p) -> list:
    return [_r(c, 5) for c in p]


def _spacing(points: np.ndarray, tree=None) -> float:
    """Median distance from a cell to its nearest other cell."""
    from scipy.spatial import cKDTree
    n = points.shape[0]
    if n < 2:
        return 1.0
    rng = np.random.default_rng(0)
    probe = points if n <= 20000 else points[rng.choice(n, 20000, replace=False)]
    t = tree if tree is not None else cKDTree(points)
    d, _ = t.query(probe, k=2, workers=_KD_WORKERS)
    d = d[:, 1]
    d = d[np.isfinite(d) & (d > 0)]
    return float(np.median(d)) if d.size else 1.0


def _where_word(fx: float, fy: float) -> str:
    """A position word from a centre in section fractions (y grows downward
    on screen, so a small y is the top)."""
    col = "left" if fx < 1 / 3 else ("right" if fx > 2 / 3 else "")
    row = "top" if fy < 1 / 3 else ("bottom" if fy > 2 / 3 else "")
    if row and col:
        return f"{row}-{col}"
    return row or col or "centre"


# ---------------------------------------------------------------------------
# tissue_map
# ---------------------------------------------------------------------------

_MAP_CACHE: "OrderedDict[tuple, dict]" = OrderedDict()
_MAP_CACHE_MAX = 16


def tissue_map(space: Space, section=None, field: str = None,
               max_types: int = 15) -> dict:
    """The layout of one section, measured the same way in any tissue."""
    s = 0 if section is None else space.section_position(section)
    key = (space.dataset_dir, space.stamp, space.n, _comp_key(space.composition),
           tuple(sorted(space.offsets.items())), s, field, max_types)
    hit = _MAP_CACHE.get(key)
    if hit is not None:
        _MAP_CACHE.move_to_end(key)
        return hit
    out = _tissue_map(space, s, field, max_types)
    _MAP_CACHE[key] = out
    while len(_MAP_CACHE) > _MAP_CACHE_MAX:
        _MAP_CACHE.popitem(last=False)
    return out


def _tissue_map(space: Space, s: int, field, max_types: int) -> dict:
    from scipy import ndimage
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import connected_components

    field_id, levels, codes_all, valid_all, _ = space.labels(field)
    cells = space.members(s)
    cells = cells[space.finite[cells]]
    if cells.size < 3:
        raise SpatialError(f"Section {space.section_ids[s]!r} has fewer than 3 "
                           "cells with coordinates.")
    pts = space.local[cells]
    dims = pts.shape[1]
    off = np.zeros(dims)
    ox, oy = space.offset_of(s)
    off[0], off[1] = ox, oy
    tree_all = space.tree(s, cells, "finite")
    spacing = _spacing(pts, tree_all)

    lo = pts.min(axis=0)
    hi = pts.max(axis=0)
    span = np.maximum(hi - lo, spacing)

    # ---- depth from the tissue edge: distance to the nearest empty voxel
    voxel = EDGE_VOXEL_SPACINGS * spacing
    vshape = np.maximum(1, np.ceil(span / voxel).astype(int) + 1)
    vidx = np.minimum(((pts - lo) / voxel).astype(int), vshape - 1)
    occ = np.zeros(tuple(vshape), dtype=bool)
    occ[tuple(vidx.T)] = True
    occ = ndimage.binary_closing(occ, iterations=1, border_value=0) | occ
    padded = np.pad(occ, 1, constant_values=False)
    depth_grid = ndimage.distance_transform_edt(padded)[tuple(slice(1, -1) for _ in range(dims))]
    depth = depth_grid[tuple(vidx.T)] * voxel           # >= ~1 voxel inside the tissue
    pieces_lab, n_pieces = ndimage.label(occ)
    piece_sizes = np.bincount(pieces_lab[tuple(vidx.T)])[1:]
    n_big_pieces = int((piece_sizes >= max(3, 0.01 * cells.size)).sum())
    order = np.argsort(depth, kind="stable")
    rank = np.empty(cells.size, dtype=np.float64)
    rank[order] = np.arange(cells.size)
    # average ranks over ties, so a tie block straddling the quarter splits fairly
    _, inv, cnt = np.unique(depth, return_inverse=True, return_counts=True)
    sums = np.bincount(inv, weights=rank)
    pct = (sums[inv] / cnt[inv]) / max(1, cells.size - 1)
    outer = pct < 0.25
    outer_all = float(outer.mean())

    # ---- labels within this section
    codes = codes_all[cells]
    lab = codes >= 0
    n_lab = int(lab.sum())
    if n_lab == 0:
        raise SpatialError(f"No cell of section {space.section_ids[s]!r} carries a "
                           f"{'cell type' if field is None else field!r} label.")
    T = len(levels)
    type_counts = np.bincount(codes[lab], minlength=T)

    # ---- neighbours of every labelled cell (k nearest, self dropped)
    lab_cells_local = np.flatnonzero(lab)             # indices into `cells`
    k = int(min(DEFAULT_K, max(1, lab_cells_local.size - 1)))
    tree_lab = space.tree(s, cells[lab_cells_local], f"labels:{field_id}")
    _, nb = tree_lab.query(pts[lab_cells_local], k=k + 1, workers=_KD_WORKERS)
    nb = np.atleast_2d(nb)[:, 1:]
    nb_codes = codes[lab_cells_local][nb]             # (n_lab, k)
    own = codes[lab_cells_local]
    # pair counts own-type x neighbour-type
    pair = np.bincount(own[:, None].repeat(nb_codes.shape[1], 1).ravel() * T
                       + nb_codes.ravel(), minlength=T * T).reshape(T, T)

    # ---- the text map: dominant type per grid square
    side = MAP_MAX_SIDE
    if span[0] >= span[1]:
        cols = side
        rows = max(4, int(round(side * span[1] / span[0])))
    else:
        rows = side
        cols = max(4, int(round(side * span[0] / span[1])))
    cell_w = span[0] / cols
    cell_h = span[1] / rows
    gx = np.minimum(((pts[:, 0] - lo[0]) / cell_w).astype(int), cols - 1)
    gy = np.minimum(((pts[:, 1] - lo[1]) / cell_h).astype(int), rows - 1)
    rank_types = np.argsort(-type_counts, kind="stable")
    symbol_of = {}
    for i, t in enumerate(rank_types):
        if type_counts[t] == 0:
            break
        symbol_of[int(t)] = MAP_SYMBOLS[i] if i < len(MAP_SYMBOLS) else "+"
    gl = gy[lab] * cols + gx[lab]
    grid_counts = coo_matrix((np.ones(n_lab), (gl, codes[lab])),
                             shape=(rows * cols, T)).tocsr()
    occupied_any = np.bincount(gy * cols + gx, minlength=rows * cols)
    dom = np.asarray(grid_counts.argmax(axis=1)).ravel()
    dom_n = np.asarray(grid_counts.max(axis=1).todense()).ravel()
    min_square = max(2, int(0.1 * np.median(occupied_any[occupied_any > 0])))
    lines = []
    used = set()
    for r in range(rows):
        row = []
        for c in range(cols):
            g = r * cols + c
            if occupied_any[g] < min_square:
                row.append(".")
            elif dom_n[g] <= 0:
                row.append("?")
            else:
                sym = symbol_of.get(int(dom[g]), "+")
                used.add(sym)
                row.append(sym)
        lines.append("".join(row))
    legend = {symbol_of[int(t)]: levels[int(t)] for t in rank_types
              if int(t) in symbol_of and symbol_of[int(t)] in used and symbol_of[int(t)] != "+"}
    if "+" in used:
        legend["+"] = f"any type past the {len(MAP_SYMBOLS)} most abundant"

    # ---- per type
    shown = [int(t) for t in rank_types[:max_types] if type_counts[t] > 0]
    link = PATCH_LINK_SPACINGS * spacing
    types_out = []
    for t in shown:
        sel = np.flatnonzero(codes == t)              # indices into `cells`
        n_t = sel.size
        tp = pts[sel]
        centre = tp.mean(axis=0) + off
        q = np.percentile(tp, [5, 95], axis=0) + off
        frac = (tp.mean(axis=0)[:2] - lo[:2]) / span[:2]
        row = {"type": levels[t], "symbol": symbol_of.get(t, "+"),
               "n": int(n_t), "share": _r(n_t / n_lab),
               "centre": _pt(centre), "where": _where_word(frac[0], frac[1]),
               "extent_5_95": [_pt(q[0]), _pt(q[1])]}
        # clumping: same-type share among the k nearest neighbours
        if n_t == n_lab:
            row["pattern"] = "the only label in this section"
        elif n_t >= 2:
            p = (n_t - 1) / max(1, n_lab - 1)
            obs = pair[t, t] / max(1, pair[t].sum())
            clump = (obs - p) / (1 - p) if p < 1 else 0.0
            row["same_type_neighbours"] = _r(obs)
            row["same_type_expected"] = _r(p)
            row["clumping"] = _r(clump, 2)
            if n_t < 30:
                row["pattern"] = "too few cells to say"
            elif clump >= 0.5:
                row["pattern"] = "clustered"
            elif clump >= 0.2:
                row["pattern"] = "partly clustered"
            elif clump > -0.05:
                row["pattern"] = "mixed in, like random"
            else:
                row["pattern"] = "avoids its own type"
        # patches: same-type cells linked within PATCH_LINK_SPACINGS spacings
        if n_t >= 15:
            kk = int(min(8, n_t - 1))
            from scipy.spatial import cKDTree
            tt = cKDTree(tp)
            dd, ii = tt.query(tp, k=kk + 1, workers=_KD_WORKERS)
            dd, ii = dd[:, 1:], ii[:, 1:]
            keep = np.isfinite(dd) & (dd <= link)
            rr = np.repeat(np.arange(n_t), kk)[keep.ravel()]
            cc = ii.ravel()[keep.ravel()]
            g = coo_matrix((np.ones(rr.size, dtype=np.int8), (rr, cc)), shape=(n_t, n_t))
            n_comp, comp = connected_components(g, directed=False)
            sizes = np.bincount(comp, minlength=n_comp)
            min_patch = max(15, int(0.005 * n_t))
            big = np.flatnonzero(sizes >= min_patch)
            big = big[np.argsort(-sizes[big], kind="stable")]
            in_patches = int(sizes[big].sum())
            row["patches"] = int(big.size)
            row["share_in_patches"] = _r(in_patches / n_t)
            top = []
            for cidx in big[:3]:
                m = comp == cidx
                top.append({"n": int(m.sum()), "centre": _pt(tp[m].mean(axis=0) + off)})
            if top:
                row["largest_patches"] = top
        # edge: share in the outermost quarter of tissue depth
        in_outer = float(outer[sel].mean())
        row["in_outer_quarter"] = _r(in_outer)
        ratio = in_outer / outer_all if outer_all > 0 else 1.0
        row["edge"] = ("at the edge" if ratio >= 1.5 else
                       "inside, away from the edge" if ratio <= 0.5 else
                       "no edge preference")
        # next to: other types over-represented among its neighbours
        nbr = pair[t].astype(np.float64)
        tot = nbr.sum()
        nxt = []
        if tot > 0:
            exp = type_counts / max(1, n_lab - 1)
            share = nbr / tot
            cand = [(int(b), share[b], share[b] / exp[b]) for b in range(T)
                    if b != t and exp[b] > 0 and share[b] >= 0.02]
            cand.sort(key=lambda z: -z[2])
            nxt = [{"type": levels[b], "share_of_neighbours": _r(sh), "x_expected": _r(rt, 2)}
                   for b, sh, rt in cand[:3] if rt >= 1.3]
        row["next_to"] = nxt
        types_out.append(row)

    out = {
        "dataset": space.name,
        "section": space.section_ids[s],
        "scope": space.scope,
        "label_field": field_id,
        "coordinates": space.viewer_frame,
        "units": space.units,
        "n_cells": int(cells.size),
        "n_labelled": n_lab,
        "n_types": int((type_counts > 0).sum()),
        "cell_spacing": _r(spacing),
        "bounds": [_pt(lo + off), _pt(hi + off)],
        "tissue_pieces": n_big_pieces,
        "outer_quarter_all_cells": _r(outer_all),
        "map": {
            "rows": lines,
            "legend": legend,
            "x0": _r(lo[0] + off[0], 6), "y0": _r(lo[1] + off[1], 6),
            "square_width": _r(cell_w), "square_height": _r(cell_h),
            "read_as": ("one character per square, the most common type in it; "
                        "'.' no tissue. Row 0 is the top of the screen (y grows "
                        "downward); column j spans x0 + j*square_width."),
        },
        "types": types_out,
        "how_measured": (
            f"Every distance is in cell spacings ({_r(spacing)} {space.units}, the "
            "median distance from a cell to its nearest neighbour). clumping: "
            "(same-type share of the 10 nearest neighbours - that share under "
            "random labels) / (1 - it); 0 is random, 1 only its own type. "
            f"patches: same-type cells within {PATCH_LINK_SPACINGS:g} spacings "
            "linked; groups of at least max(15, 0.5% of the type) counted. edge: "
            "share of the type in the outermost quarter of tissue depth (the "
            "distance to empty space, lumens included) against all cells' share."),
    }
    if T and len(shown) < int((type_counts > 0).sum()):
        out["types_not_listed"] = int((type_counts > 0).sum()) - len(shown)
    if len(space.section_ids) > 1:
        out["other_sections"] = [sid for i, sid in enumerate(space.section_ids) if i != s][:40]
    return out


# ---------------------------------------------------------------------------
# Regions
# ---------------------------------------------------------------------------

def _points_in_polygon(xy: np.ndarray, poly: np.ndarray) -> np.ndarray:
    """Even-odd ray cast, the rule the viewer's lasso uses."""
    x, y = xy[:, 0], xy[:, 1]
    inside = np.zeros(xy.shape[0], dtype=bool)
    n = poly.shape[0]
    j = n - 1
    for i in range(n):
        xi, yi = poly[i]
        xj, yj = poly[j]
        cross = ((yi > y) != (yj > y))
        with np.errstate(divide="ignore", invalid="ignore"):
            xint = (xj - xi) * (y - yi) / (yj - yi) + xi
        inside ^= cross & (x < xint)
        j = i
    return inside


def region_kind(region) -> str:
    """Which of circle, rect, polygon, around or selection a region names."""
    if not isinstance(region, dict) or not region:
        raise SpatialError("`region` must be an object with one of circle, rect, "
                           "polygon, around or selection.")
    keys = [k for k in ("circle", "rect", "polygon", "around", "selection") if k in region]
    if len(keys) != 1:
        raise SpatialError("`region` needs exactly one of circle, rect, polygon, "
                           f"around or selection; got {keys or '(none)'}.")
    return keys[0]


def region_mask(space: Space, region: dict, section=None,
                selection_indices=None) -> np.ndarray:
    """Boolean over the space's cells for one region description.

    A shape (circle, rect, polygon) is read in the coordinates tissue_map
    reports: the viewer's when the space is laid out as the viewer draws it,
    so it catches only cells of the sections the space holds, on their tiles;
    one section's own when the atlas has no layout, which then needs that
    `section`. `around` takes every cell within `radius` of a cell of the
    given type, the type's own cells excluded.
    """
    kind = region_kind(region)
    allowed = np.ones(space.n, dtype=bool) & space.finite
    if section is not None:
        s = space.section_position(section)
        allowed &= space.codes == s
    if kind == "selection":
        if selection_indices is None:
            raise SpatialError("The user has no selection this turn.")
        m = np.zeros(space.n, dtype=bool)
        idx = np.asarray(selection_indices, dtype=np.int64)
        idx = idx[(idx >= 0) & (idx < space.n)]
        m[idx] = True
        return m & allowed
    if kind == "around":
        spec = region["around"]
        if not isinstance(spec, dict):
            raise SpatialError("`around` must be {cell_type | field+value, radius}.")
        radius = spec.get("radius")
        if not isinstance(radius, (int, float)) or isinstance(radius, bool) or not radius > 0:
            raise SpatialError("`around.radius` must be a positive number, in the "
                               "dataset's coordinate units.")
        field = spec.get("field")
        value = spec.get("value", spec.get("cell_type"))
        if value is None:
            raise SpatialError("`around` needs `cell_type` (or `field` and `value`).")
        _, _, codes, _, _ = space.labels(field)
        t = space.level_index(field, value)
        m = np.zeros(space.n, dtype=bool)
        for s in range(len(space.section_ids)):
            mem = space.members(s)
            mem = mem[allowed[mem]]
            src = mem[codes[mem] == t]
            if src.size == 0 or mem.size == 0:
                continue
            from scipy.spatial import cKDTree
            tt = cKDTree(space.local[src])
            d, _ = tt.query(space.local[mem], k=1, distance_upper_bound=float(radius),
                            workers=_KD_WORKERS)
            m[mem[np.isfinite(d)]] = True
        m &= codes != t
        return m & allowed
    if section is None and not space.laid_out and len(space.section_ids) > 1:
        raise SpatialError(
            f"No view of {space.name!r} came with this message, so its "
            f"{len(space.section_ids)} sections have no layout: each is in its own "
            "coordinates and a shape could fall on any of them. Pass `section` (the "
            "shape is then read in that section's coordinates, as tissue_map reports "
            "them), or ask the user to open the atlas in the viewer.")
    xy = space.viewer_xy(np.arange(space.n))[:, :2]
    if kind == "circle":
        c = region["circle"]
        try:
            cx, cy = (float(v) for v in c["center"])
            r = float(c["radius"])
        except (KeyError, TypeError, ValueError):
            raise SpatialError("`circle` must be {center: [x, y], radius: r}.")
        if not (np.isfinite([cx, cy, r]).all() and r > 0):
            raise SpatialError("`circle` needs a finite centre and a positive radius.")
        m = (xy[:, 0] - cx) ** 2 + (xy[:, 1] - cy) ** 2 <= r * r
    elif kind == "rect":
        try:
            x0, y0, x1, y1 = (float(v) for v in region["rect"])
        except (TypeError, ValueError):
            raise SpatialError("`rect` must be [xmin, ymin, xmax, ymax].")
        if not (np.isfinite([x0, y0, x1, y1]).all() and x0 < x1 and y0 < y1):
            raise SpatialError("`rect` needs finite numbers with xmin < xmax and ymin < ymax.")
        m = (xy[:, 0] >= x0) & (xy[:, 0] <= x1) & (xy[:, 1] >= y0) & (xy[:, 1] <= y1)
    else:
        try:
            poly = np.asarray(region["polygon"], dtype=np.float64)
        except (TypeError, ValueError):
            raise SpatialError("`polygon` must be [[x, y], ...].")
        if poly.ndim != 2 or poly.shape[1] != 2 or poly.shape[0] < 3 \
                or not np.isfinite(poly).all():
            raise SpatialError("`polygon` needs at least 3 finite [x, y] points.")
        m = _points_in_polygon(xy, poly)
    return m & allowed


def _screen_genes(space: Space, mask_in: np.ndarray, mask_bg: np.ndarray,
                  top: int = 15, scan_top_n: int = 600) -> dict:
    """The region panel's quick ranking (backend/region.py), against an
    explicit background: mean inside vs outside on raw counts, log2 of the
    ratio, for the most detected genes. A screening readout, not a test."""
    from backend.diffexp import DiffExpError, _gene_index, _read_gene, gene_panels
    try:
        gi, counts_path = _gene_index(space.dataset_dir, space.bound_meta)
    except (OSError, ValueError, KeyError, DiffExpError):
        return {"up": [], "down": []}
    if not gi.get("genes"):
        return {"up": [], "down": []}
    other = mask_bg & ~mask_in
    n_in, n_out = int(mask_in.sum()), int(other.sum())
    if n_in == 0 or n_out == 0:
        return {"up": [], "down": []}
    panels = gene_panels(gi)
    nnz = np.asarray(gi["nnz"])
    scan = np.argsort(-nnz)[:scan_top_n]
    rows = []
    sizes = {}
    with open(counts_path, "rb") as fh:
        for g in scan:
            if nnz[g] < 5:
                continue
            nr, no = n_in, n_out
            sig = panels.lacking(int(g))
            if sig:
                if sig not in sizes:
                    sizes[sig] = panels.measured_sizes(sig, mask_in, other)
                nr, no = sizes[sig]
                if nr == 0 or no == 0:
                    continue
            cells, vals = _read_gene(fh, gi, int(g))
            if len(cells) == 0:
                continue
            vin = vals[mask_in[cells]]
            vout = vals[other[cells]]
            mi, mo = float(vin.sum()) / nr, float(vout.sum()) / no
            if mi <= 0 and mo <= 0:
                continue
            rows.append((gi["genes"][int(g)], float(np.log2((mi + 1e-3) / (mo + 1e-3))),
                         mi, mo, len(vin) / nr, len(vout) / no))
    rows.sort(key=lambda r: -r[1])

    def fmt(r):
        return {"gene": r[0], "log2_ratio": _r(r[1]), "mean_in": _r(r[2]),
                "mean_out": _r(r[3]), "pct_in": _r(r[4]), "pct_out": _r(r[5])}
    return {"up": [fmt(r) for r in rows[:top] if r[1] > 0],
            "down": [fmt(r) for r in rows[::-1][:top] if r[1] < 0]}


def query_region(space: Space, region: dict, section=None, field: str = None,
                 selection_indices=None, genes: bool = True) -> dict:
    """What is inside one area: composition against its sections, genes.

    The background is every cell of the sections the region touches. A
    selection drawn at a lower level of detail holds only the cells the
    browser drew, so its background is read at that same sample (Space.drawn):
    the cells the selection could have caught, and no unselected cell from
    inside it.
    """
    m = region_mask(space, region, section, selection_indices)
    n_in = int(m.sum())
    if n_in == 0:
        raise SpatialError("No cell falls inside that region. Check the coordinates "
                           "against tissue_map's bounds or get_view_context's camera.")
    touched = np.unique(space.codes[m])
    bg = np.isin(space.codes, touched) & space.finite
    sampled = region_kind(region) == "selection" and space.drawn is not None
    if sampled:
        bg &= space.drawn
    vxy = space.viewer_xy(np.flatnonzero(m))
    out = {
        "dataset": space.name,
        "scope": space.scope,
        "coordinates": space.viewer_frame,
        "units": space.units,
        "n_cells": n_in,
        "share_of_background": _r(n_in / max(1, int(bg.sum()))),
        "background": ("the section" if touched.size == 1 else
                       f"the {touched.size} sections the region falls on"),
        "sections": {space.section_ids[t]: int((space.codes[m] == t).sum())
                     for t in touched[:40]},
        "bounds": [_pt(vxy.min(axis=0)), _pt(vxy.max(axis=0))],
    }
    if sampled:
        out["sample_note"] = (
            "The selection holds only the cells the viewer had drawn "
            f"({space.drawn_share()} of the sections it was drawn on), so its "
            "background is counted at that same sample.")
    try:
        field_id, levels, codes, _, _ = space.labels(field)
    except SpatialError as exc:
        out["composition_note"] = str(exc)
        levels = None
    if levels is not None:
        cin = np.bincount(codes[m & (codes >= 0)], minlength=len(levels))
        cbg = np.bincount(codes[bg & (codes >= 0)], minlength=len(levels))
        nin, nbg = max(1, cin.sum()), max(1, cbg.sum())
        comp = []
        for t in np.argsort(-cin, kind="stable"):
            if cin[t] == 0:
                break
            fr, fb = cin[t] / nin, cbg[t] / nbg
            comp.append({"type": levels[t], "n": int(cin[t]), "share": _r(fr),
                         "share_background": _r(fb),
                         "log2_enrichment": _r(np.log2((fr + 1e-9) / (fb + 1e-9)), 2)})
        out["label_field"] = field_id
        out["composition"] = comp[:30]
        if len(comp) > 30:
            out["composition_not_listed"] = len(comp) - 30
    if genes and (space.meta.get("genes") or {}).get("n_genes"):
        g = _screen_genes(space, m, bg)
        out["genes_higher_inside"] = g["up"]
        out["genes_lower_inside"] = g["down"]
        out["genes_note"] = ("Screening ranking (mean counts inside vs the rest of "
                             "the background, most-detected 600 genes), not a test. "
                             "For a Wilcoxon with FDR use compare_cells.")
    return out


# ---------------------------------------------------------------------------
# neighbours_of
# ---------------------------------------------------------------------------

def neighbours_of(space: Space, value, field: str = None, section=None,
                  k: int = DEFAULT_K, n_perm: int = N_PERMUTATIONS) -> dict:
    """Which labels surround cells of one label, against shuffled labels.

    Per section of the space (or the one `section`): the k nearest labelled
    neighbours of every cell of the target, self dropped. Baseline: within
    each section, the labels of the OTHER cells shuffled among themselves,
    positions and the target's cells fixed, `n_perm` times; it asks whether a
    type sits next to the target more often than a random non-target cell of
    the same section would. Counts are summed over the sections.
    `target_cells_touching` is the share of target cells with at least one
    neighbour of that type: the Colocalization tab's k-NN number for the pair
    (no distance limit) when the tab reads the same cells and searches
    neighbours within each section.
    """
    field_id, levels, codes, valid, _ = space.labels(field)
    t = space.level_index(field, value)
    T = len(levels)
    k = int(k)
    if not 1 <= k <= 50:
        raise SpatialError("`k` must be between 1 and 50.")
    secs = [space.section_position(section)] if section is not None else range(len(space.section_ids))
    rng = np.random.default_rng(12345)
    obs_tot = np.zeros(T)
    perm_tot = np.zeros((n_perm, T))
    present_tot = np.zeros(T)
    n_target = 0
    slots_tot = 0
    per_section = []
    for s in secs:
        mem = space.members(s)
        mem = mem[valid[mem]]
        tgt = np.flatnonzero(codes[mem] == t)
        if tgt.size == 0 or mem.size < 2:
            continue
        kq = int(min(k, mem.size - 1))
        tr = space.tree(s, mem, f"labels:{field_id}")
        _, nb = tr.query(space.local[mem[tgt]], k=kq + 1, workers=_KD_WORKERS)
        nb = np.atleast_2d(nb)[:, 1:]
        lab = codes[mem]
        nb_lab = lab[nb]
        obs = np.bincount(nb_lab.ravel(), minlength=T).astype(np.float64)
        # A-cells with at least one neighbour of each type (the tab's matrix row)
        rows = np.repeat(np.arange(tgt.size), kq)
        pres = np.zeros(T)
        uniq = np.unique(rows * T + nb_lab.ravel())
        pres += np.bincount(uniq % T, minlength=T)
        # baseline: shuffle labels among the non-target cells only
        non_t = lab != t
        slot_non_t = non_t[nb].ravel()
        slot_cells = nb.ravel()[slot_non_t]
        pool_pos = np.flatnonzero(non_t)
        remap = np.full(lab.size, -1, dtype=np.int64)
        remap[pool_pos] = np.arange(pool_pos.size)
        slot_pool = remap[slot_cells]
        pool_labels = lab[pool_pos]
        perm_counts = np.zeros((n_perm, T))
        for p in range(n_perm):
            shuffled = pool_labels[rng.permutation(pool_labels.size)]
            perm_counts[p] = np.bincount(shuffled[slot_pool], minlength=T)
        perm_counts[:, t] = obs[t]                     # own-type slots are not shuffled
        obs_tot += obs
        perm_tot += perm_counts
        present_tot += pres
        n_target += tgt.size
        slots_tot += nb.size
        if len(space.section_ids) > 1:
            mean_p = perm_counts.mean(axis=0)
            ratio = np.where(mean_p > 0, obs / np.maximum(mean_p, 1e-12), np.nan)
            top = [int(b) for b in np.argsort(-np.nan_to_num(ratio, nan=-1)) if b != t
                   and obs[b] >= 3][:3]
            per_section.append({"section": space.section_ids[s], "n_target": int(tgt.size),
                                "most_enriched": [{"type": levels[b], "x_expected": _r(ratio[b], 2)}
                                                  for b in top]})
    if n_target == 0:
        raise SpatialError(f"No labelled cell of {levels[t]!r} in "
                           f"{'that section' if section is not None else space.name!r}.")
    mean_p = perm_tot.mean(axis=0)
    sd_p = perm_tot.std(axis=0, ddof=1) if n_perm > 1 else np.zeros(T)
    rows = []
    for b in range(T):
        if b == t or (obs_tot[b] == 0 and mean_p[b] == 0):
            continue
        ratio = obs_tot[b] / mean_p[b] if mean_p[b] > 0 else float("inf")
        z = (obs_tot[b] - mean_p[b]) / sd_p[b] if sd_p[b] > 0 else None
        rows.append({"type": levels[b], "_obs": float(obs_tot[b]),
                     "share_of_neighbours": _r(obs_tot[b] / slots_tot),
                     "expected_share": _r(mean_p[b] / slots_tot),
                     "x_expected": _r(ratio, 3) if np.isfinite(ratio) else None,
                     "z": _r(z, 3) if z is not None else None,
                     "target_cells_touching": _r(present_tot[b] / n_target)})
    rows.sort(key=lambda r: -(r["x_expected"] if r["x_expected"] is not None else 1e9))
    # A ratio over one or two neighbour slots is noise, however large.
    solid = [r for r in rows if r.pop("_obs") >= 5]
    enriched = [r for r in solid if (r["x_expected"] or 0) > 1][:15]
    depleted = [r for r in rows[::-1] if r["x_expected"] is not None and r["x_expected"] < 1
                and (r["expected_share"] or 0) * slots_tot >= 5][:8]
    read = [space.section_ids[s] for s in secs]
    out = {
        "dataset": space.name,
        "scope": space.scope if section is None else f"section {read[0]}, every cell",
        "target": levels[t],
        "label_field": field_id,
        "k": k,
        "n_target_cells": int(n_target),
        "sections": read[:40],
        "own_type_share_of_neighbours": _r(obs_tot[t] / slots_tot),
        "enriched": enriched,
        "depleted": depleted,
        "how_measured": (
            f"The {k} nearest labelled neighbours of every {levels[t]} cell, within "
            "its own section, self excluded. target_cells_touching: the share of "
            f"{levels[t]} cells with at least one such neighbour, the Colocalization "
            "tab's k-NN number at this k (no distance limit) when the tab reads the "
            "same sections at full detail. Baseline: within each section, the labels "
            f"of the other cells shuffled among themselves {n_perm} times, positions "
            "fixed; counts summed over the sections. x_expected = observed / baseline "
            "neighbour count; z = (observed - baseline mean) / baseline sd."),
    }
    if per_section:
        out["per_section"] = per_section[:40]
    return out


# ---------------------------------------------------------------------------
# compare_cells
# ---------------------------------------------------------------------------

def _uses_selection(spec) -> bool:
    """Does a group (or its region) name the user's selection?"""
    if not isinstance(spec, dict):
        return False
    region = spec.get("region")
    return spec.get("selection") is True or (isinstance(region, dict)
                                             and region.get("selection") is True)


def group_mask(space: Space, spec: dict, which: str, selection_indices=None,
               other: np.ndarray = None, other_sampled: bool = False) -> tuple:
    """(mask, description) for one group: the intersection of every key given.

    `rest` is every cell of the other group's sections that is not in it; when
    that group is a selection drawn at a lower level of detail
    (`other_sampled`), only the cells the browser had drawn, so no unselected
    cell from inside the selection counts as the rest.
    """
    if not isinstance(spec, dict) or not spec:
        raise SpatialError(f"`{which}` must be an object, e.g. "
                           "{\"cell_type\": \"B cell\", \"section\": \"S28\"}.")
    known = {"cell_type", "cell_types", "category", "section", "region", "selection", "rest"}
    extra = set(spec) - known
    if extra:
        raise SpatialError(f"`{which}` has unknown key(s) {sorted(extra)}; use "
                           f"{', '.join(sorted(known))}.")
    m = space.finite.copy()
    parts = []
    rest = None
    if spec.get("rest"):
        if other is None:
            raise SpatialError("`rest` is only allowed in group_b: every cell of "
                               "group_a's sections that is not in group_a.")
        secs = np.unique(space.codes[other])
        m &= np.isin(space.codes, secs) & ~other
        rest = ("not in group A, in the same section" if secs.size == 1 else
                f"not in group A, in the same {secs.size} sections")
        if other_sampled and space.drawn is not None:
            m &= space.drawn
            rest += ", among the cells the viewer had drawn"
    if "cell_type" in spec or "cell_types" in spec:
        names = spec.get("cell_types") or [spec.get("cell_type")]
        if not isinstance(names, list) or not names:
            raise SpatialError("`cell_types` must be a non-empty list of names.")
        _, levels, codes, _, _ = space.labels(None)
        idx = [space.level_index(None, n) for n in names]
        m &= np.isin(codes, idx)
        parts.append(" or ".join(levels[i] for i in idx))
    if "category" in spec:
        c = spec["category"]
        if not isinstance(c, dict) or "field" not in c or ("value" not in c and "values" not in c):
            raise SpatialError("`category` must be {field, value} or {field, values}.")
        vals = c.get("values") or [c.get("value")]
        _, levels, codes, _, _ = space.labels(c["field"])
        idx = [space.level_index(c["field"], v) for v in vals]
        m &= np.isin(codes, idx)
        parts.append(f"{c['field']} = " + " or ".join(levels[i] for i in idx))
    if "section" in spec:
        s = space.section_position(spec["section"])
        m &= space.codes == s
        parts.append(f"section {space.section_ids[s]}")
    if "region" in spec:
        # In the group's own section's coordinates when the atlas has no layout.
        m &= region_mask(space, spec["region"], spec.get("section"), selection_indices)
        parts.append("inside the region")
    if spec.get("selection"):
        if selection_indices is None:
            raise SpatialError("The user has no selection this turn.")
        sel = np.zeros(space.n, dtype=bool)
        idx = np.asarray(selection_indices, dtype=np.int64)
        sel[idx[(idx >= 0) & (idx < space.n)]] = True
        m &= sel
        parts.append("the user's selection")
    if rest:
        parts.append(rest)
    if not parts:
        raise SpatialError(f"`{which}` selects nothing: give at least one of "
                           f"{', '.join(sorted(known - {'rest'}))}.")
    return m, ", ".join(parts)


def compare_cells(space: Space, group_a: dict, group_b: dict, selection_indices=None,
                  top: int = 15) -> dict:
    """backend.diffexp.compute_diffexp between two groups of cells."""
    from backend.diffexp import (MIN_GROUP_CELLS, DiffExpError, _total_counts,
                                 compute_diffexp)
    if not (space.meta.get("genes") or {}).get("n_genes"):
        raise SpatialError(f"{space.name!r} carries no gene-expression matrix.")
    ma, da = group_mask(space, group_a, "group_a", selection_indices)
    mb, db = group_mask(space, group_b, "group_b", selection_indices, other=ma,
                        other_sampled=_uses_selection(group_a))
    both = ma & mb
    overlap = int(both.sum())
    if overlap:
        # A cell in both groups would be compared with itself: it joins neither.
        ma = ma & ~both
        mb = mb & ~both
    totals = _total_counts(space.dataset_dir, space.bound_meta, space.fields)
    usable = totals > 0
    ma &= usable
    mb &= usable
    n_a, n_b = int(ma.sum()), int(mb.sum())
    if n_a < MIN_GROUP_CELLS or n_b < MIN_GROUP_CELLS:
        raise SpatialError(f"Not enough cells: group A has {n_a}, group B has {n_b} "
                           f"(at least {MIN_GROUP_CELLS} each).")
    try:
        res = compute_diffexp(space.dataset_dir, space.bound_meta, ma, mb, totals,
                              n_a, n_b, labels={"field": "assistant", "field_label":
                                                "Assistant groups", "group_a": da,
                                                "group_b": db, "color_a": None,
                                                "color_b": None})
    except DiffExpError as exc:
        raise SpatialError(str(exc))
    genes = res.get("genes") or []
    sig = [g for g in genes if g.get("fdr", 1.0) < 0.05]
    # A gene seen in two cells of one group has an enormous fold change and
    # means nothing: the lists rank only genes detected in MIN_PCT of a group.
    ranked = [g for g in sig if max(g.get("pct_a") or 0, g.get("pct_b") or 0) >= MIN_PCT]

    def fmt(g):
        return {"gene": g["gene"], "log2fc": _r(g.get("log2fc")), "fdr": _r(g.get("fdr"), 2),
                "pct_a": _r(g.get("pct_a")), "pct_b": _r(g.get("pct_b")),
                "mean_a": _r(g.get("mean_a")), "mean_b": _r(g.get("mean_b"))}
    up = sorted([g for g in ranked if (g.get("log2fc") or 0) > 0], key=lambda g: -g["log2fc"])
    down = sorted([g for g in ranked if (g.get("log2fc") or 0) < 0], key=lambda g: g["log2fc"])
    summary = res.get("summary") or {}
    out = {
        "dataset": space.name,
        "scope": space.scope,
        "group_a": {"is": da, "n_cells": n_a},
        "group_b": {"is": db, "n_cells": n_b},
        "n_genes_tested": summary.get("n_genes_tested"),
        "n_genes_fdr_below_0.05": len(sig),
        f"higher_in_a (fdr < 0.05, detected in >= {MIN_PCT:.0%} of a group)":
            [fmt(g) for g in up[:top]],
        f"higher_in_b (fdr < 0.05, detected in >= {MIN_PCT:.0%} of a group)":
            [fmt(g) for g in down[:top]],
        "method": ("The app's Compare-tab statistics (backend/diffexp.py): CP10K + log1p, "
                   "Wilcoxon rank-sum, Benjamini-Hochberg FDR; positive log2fc means "
                   "higher in group A. Cells are treated as independent, so for "
                   "spatially contiguous groups the p-values are optimistic: rank by "
                   "log2fc and pct."),
    }
    for key in ("genes_not_measured", "n_genes_not_measured", "not_measured_note"):
        if key in summary:
            out[key] = summary[key]
    if overlap:
        out["note"] = f"{overlap} cells were in both groups and were left out of both."
    if space.drawn is not None and (_uses_selection(group_a) or _uses_selection(group_b)):
        out["sample_note"] = (
            "The selection holds only the cells the viewer had drawn "
            f"({space.drawn_share()} of the sections it was drawn on); a `rest` "
            "beside it is read among those drawn cells, every other key among all "
            "cells.")
    out["_full"] = res
    return out


# ---------------------------------------------------------------------------
# gene_search
# ---------------------------------------------------------------------------

def gene_search(dataset_dir: str, queries: list) -> list:
    """Exact, case-insensitive and similar gene names, with detection."""
    from backend.dataset_summary import _gene_names
    meta = _load_meta(dataset_dir)
    names = _gene_names(dataset_dir, meta)
    if not names:
        return [{"query": q, "match": None, "note": "This dataset has no genes."} for q in queries]
    lower = {}
    for i, n in enumerate(names):
        lower.setdefault(n.lower(), []).append(i)
    nnz = n_meas = None
    try:
        if meta.get("atlas"):
            from backend.atlas import composed_gene_index, default_composition
            gi = composed_gene_index(dataset_dir, meta, default_composition(meta))
            nnz = np.asarray(gi["nnz"], dtype=np.float64)
            n_meas = np.asarray(gi["n_measured"], dtype=np.float64)
        else:
            with open(os.path.join(dataset_dir, "gene_index.json"), "r") as fh:
                gi = json.load(fh)
            nnz = np.asarray(gi.get("nnz") or [], dtype=np.float64)
            n_meas = np.full(nnz.shape, float(gi.get("n_cells") or meta.get("n_cells") or 0))
            for sec in meta.get("sections") or []:
                miss = [g for g in (sec.get("unmeasured_genes") or []) if g < nnz.size]
                if miss:
                    n_meas[np.asarray(miss)] -= float(sec.get("n_cells") or 0)
    except (OSError, ValueError, KeyError):
        nnz = None
    lacking = {}
    for sec in meta.get("sections") or []:
        for g in sec.get("unmeasured_genes") or []:
            lacking.setdefault(int(g), []).append(str(sec.get("section_id")))

    def info(i):
        row = {"gene": names[i]}
        if nnz is not None and i < nnz.size:
            row["cells_detected"] = int(nnz[i])
            if n_meas is not None and n_meas[i] > 0:
                row["pct_cells_detected"] = _r(nnz[i] / n_meas[i])
        if i in lacking:
            row["not_measured_in_sections"] = lacking[i][:20]
        return row

    out = []
    lower_names = list(lower)
    for q in queries:
        q = str(q).strip()
        row = {"query": q}
        if q in names:
            row["match"] = info(names.index(q))
        else:
            hits = lower.get(q.lower())
            row["match"] = None
            if hits:
                row["case_insensitive"] = [info(i) for i in hits[:5]]
        if row.get("match") is None and not row.get("case_insensitive"):
            close = difflib.get_close_matches(q.lower(), lower_names, n=6, cutoff=0.7)
            pref = [n for n in lower_names if n.startswith(q.lower()) and n != q.lower()][:6]
            seen, sim = set(), []
            for n in pref + close:
                for i in lower[n]:
                    if i not in seen and names[i] != q:
                        seen.add(i)
                        sim.append(info(i))
            row["similar"] = sim[:8]
            if not row.get("case_insensitive") and not sim:
                row["note"] = (f"No gene like {q!r} in this dataset's "
                               f"{len(names):,}-gene panel.")
        out.append(row)
    return out
