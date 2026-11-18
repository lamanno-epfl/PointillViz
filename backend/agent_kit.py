"""The toolkit an assistant-written analysis script imports.

Every figure the Assistant panel shows was produced by a Python script Claude
Code wrote on the spot and ran with Bash. This module exists so those scripts
are SHORT and so they all come out looking like the same application.

Without it, each script would re-derive the same four things — where the repo
root is, how to open a converted dataset, what the app's colours are, and where
a PNG has to land to be servable — and would get at least one of them subtly
wrong each time. A tool the model has to reinvent per run is a tool that
produces inconsistent output; a three-line import is one it uses correctly on
the first try.

    from backend.agent_kit import dataset, style, save
    ds = dataset("my_dataset")
    style()
    ...
    save(fig, "density.png")

`save` is the only sanctioned way to write a figure: it puts the file in the
run directory the server is willing to serve from, which is what makes the
result appear in the browser rather than sit unreachable on disk.

Three more calls expose the app's own validated statistics and the user's
live selection: `wilcoxon` (Genes › Analysis's differential expression,
per cell or with sections as replicates),
`moran_genes` (the Spatial Patterns tab's Moran's I ranking) and `selection`
(what the user has lassoed right now). The first two are thin forwards to
`backend.diffexp` / `backend.moran` — same normalization, same tests, same
disk caches, same sign conventions as the tabs. That is the point: a script
that re-implements a rank-sum test will disagree with the Compare tab the
user ran an hour ago, both numbers will look equally official, and the user
has no way to tell which one to trust. Never write a second Wilcoxon or a
second Moran's I; call these.
"""

from __future__ import annotations

import os

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATASETS_DIR = os.path.join(ROOT, "datasets")

#: Where `save` writes. The server sets this per session before it starts the
#: CLI, and serves exactly this directory back to the browser — see
#: `agent.artifact_path`. Falling back to the cwd keeps the module importable
#: from a plain terminal for debugging, where nothing is being served anyway.
RUN_DIR = os.environ.get("POINTILLVIZ_RUN_DIR") or os.getcwd()

#: The viewer's own palette, so a figure dropped into the panel does not read
#: as a foreign object. These are the live values from frontend/css/style.css.
INK = "#0A0C18"
INK_CARD = "#10132A"
PHOSPHOR = "#6FE0BD"
WARM = "#EFE6D2"
WARM_MUTE = "#9A948A"
RULE = "#252840"
INDIGO = "#5B7BFF"
EDITION = "#E2B25A"

#: A categorical ramp that survives the dark ground. Ordered so the first few
#: are maximally distinct, because most plots use three or four.
CATEGORICAL = [
    "#6FE0BD", "#5B7BFF", "#E2B25A", "#F0729B", "#7FD1F5",
    "#B79BFF", "#8FD46A", "#FF9B6A", "#4FB3A0", "#C0C6E8",
]


def _ensure_root():
    # A script may run with any cwd; whatever made `backend.agent_kit`
    # importable is not guaranteed to make `backend.<anything else>` resolve,
    # so every function that reaches into the backend guards the path itself.
    import sys
    if ROOT not in sys.path:
        sys.path.insert(0, ROOT)


def _dataset_dir(name) -> str:
    # Duck-typed on `.dir` so an already-open `dataset(...)` handle is accepted
    # everywhere a name is — a script holding one should never have to carry
    # the name alongside it just to call a statistics wrapper.
    if not isinstance(name, str):
        return name.dir
    path = os.path.join(DATASETS_DIR, name)
    if not os.path.isdir(path):
        available = sorted(
            d for d in os.listdir(DATASETS_DIR)
            if os.path.isdir(os.path.join(DATASETS_DIR, d))
        )
        raise FileNotFoundError(
            f"No dataset {name!r} under {DATASETS_DIR}. Available: {', '.join(available)}"
        )
    return path


def dataset(name: str, composition=None):
    """Open a converted dataset by NAME (the directory under `datasets/`).

    Returns a `backend.plugin_api.Dataset` — the same read-only accessor the
    community tools get, so anything documented for a plugin works here.

    `composition`, on a sharded atlas, binds the exact section order/LOD/
    offsets to read cells and genes from — pass `selection()["atlas_composition"]`
    to work in the SAME cell space a bound atlas selection's indices are
    positions into. Omitted (or on a non-atlas dataset), the dataset reads
    itself in the default full-detail composition.
    """
    path = _dataset_dir(name)
    _ensure_root()
    from backend.plugin_api import Dataset
    return Dataset(path, composition=composition)


def wilcoxon(name, field: str, group_a: str, group_b: str, *, section_filter=None,
             composition=None, min_total=None, method=None) -> dict:
    """Differential expression between two levels of one categorical field.

    This IS the app's implementation — `backend.diffexp.diffexp`, the exact
    code behind Genes › Analysis: CP10K + log1p normalization, the same test
    choice, Benjamini-Hochberg FDR, and the same on-disk cache, so the
    numbers returned here are the numbers the user already saw in the panel
    (or will see, from the cache entry this call writes). POSITIVE log2fc
    always means "higher in group A"; that sign convention is fixed in
    backend/diffexp.py and must not be re-derived anywhere else — quote it,
    never recompute it.

    The test is `summary["test"]`. Cells of one section are not independent
    replicates, so when the cells come from several sections (an atlas, or a
    dataset whose cells carry a section) and at least three sections hold at
    least ten cells of each group, each section is a replicate and the
    per-section means are compared with a paired t-test ("pseudobulk_paired_t");
    otherwise cells are compared one by one with the Wilcoxon rank-sum test
    ("wilcoxon"). A section covariate (`cat_sec_<name>`, e.g. a condition) is
    compared between sections with Welch's t-test ("pseudobulk_welch"), and
    refused with fewer than two sections on a side. `method="wilcoxon"` asks
    for the per-cell test of a per-cell annotation.

    Which cells: every section of an atlas, every cell of each, unless
    `composition` names the sections to read (pass
    `selection()["atlas_composition"]` to compare in the sections the user
    is showing; the level of detail in it does not matter). `section_filter`
    keeps one section: its id, or its position among those sections (the
    integer `selection()["section_filter"]` gives). `min_total` keeps the
    cells whose total expression is at least that value, as the panel does.

    `name` is a dataset name (directory under `datasets/`) or an open
    `dataset(...)` handle. Returns the result dict verbatim:
    {"summary": {n_cells_a, n_cells_b, test, n_sections_a, n_sections_b,
                 scope, method_label, ...},
     "genes": [{gene, log2fc, pval, fdr, mean_a, mean_b, pct_a, pct_b}, ...]}.
    Raises `backend.diffexp.DiffExpError` when the request cannot be computed
    (unknown field, level or section, identical groups, groups or sections
    too few); its message is already written for humans — show it, do not
    rephrase it.
    """
    path = _dataset_dir(name)
    _ensure_root()
    from backend.diffexp import diffexp
    body = {"field": field, "group_a": group_a, "group_b": group_b}
    if section_filter is not None:
        body["section_filter"] = (section_filter if isinstance(section_filter, str)
                                  else int(section_filter))
    if composition:
        body["atlas_composition"] = composition
    if min_total:
        body["min_total"] = min_total
    if method:
        body["method"] = method
    return diffexp(path, body)


def moran_genes(name, k: int = 6, min_pct: float = 0.01,
                section_filter=None) -> dict:
    """Rank every gene by spatial autocorrelation (Global Moran's I).

    This IS the Spatial Patterns tab's ranking — `backend.moran.moran_global`:
    per-section kNN weights, CP10K + log1p, analytic randomisation p-values,
    BH correction, and the same on-disk cache, with the tab's own defaults
    (k=6, min_pct=0.01). Statistics are per GENE, computed over the full
    dataset (or one section via `section_filter`, an integer section index).
    Returns {"summary": {...}, "genes": [{gene, moran_i, pval, qval, pct,
    rank}, ...]} verbatim; raises `backend.diffexp.DiffExpError` (missing
    coordinates, no expression matrix, bad params) with a message meant to be
    shown as-is. There is no per-cell output here: the app derives a gene's
    hotspot from Local Moran's I on the server (Annotation match, Similar
    spatial genes) and shows no per-cell classes.
    """
    path = _dataset_dir(name)
    _ensure_root()
    from backend.moran import moran_global
    return moran_global(path, {
        "k": int(k), "min_pct": float(min_pct),
        "section_filter": None if section_filter is None else int(section_filter),
    })


def selection():
    """The user's current lasso/slab selection, or None when there is none.

    The server materializes the browser's selection into the run directory
    with every message and DELETES the file when a message arrives without
    one — so this is what the user is looking at right now, never a stale
    earlier lasso. Returns {"indices": np.int64 array of cell positions in
    the dataset's CANONICAL row order (valid for Dataset accessors and as a
    run_plugin subset), "dataset": the name it was drawn on, "source":
    "lasso"|"slab", "section_filter": int|None, "n": int,
    "atlas_composition": list|None}; None when the file is absent or
    unreadable. Check "dataset" before applying the indices — a selection
    from one dataset means nothing on another.

    On a sharded atlas, `atlas_composition` is the exact section order/LOD/
    offsets the indices are positions into (see `agent.Session._bind_selection`'s
    atlas branch, and `backend.atlas.compose_cells`) — pass it straight to
    `dataset(name, composition=...)` so gene and coordinate reads land on the
    same cells the indices mean. It is None for an ordinary (non-atlas)
    dataset, where `indices` are already positions into the dataset's own
    canonical row order and no composition is needed.
    """
    import json
    import numpy as np
    try:
        with open(os.path.join(RUN_DIR, "selection.json"), "r") as fh:
            raw = json.load(fh)
        indices_file = raw.get("indices_file")
        if indices_file:
            # Compact/binary sidecar (atlas selections) — see
            # `agent.Session._bind_selection`. `os.path.basename` because
            # this is a name that process wrote, not a path to trust.
            bin_path = os.path.join(RUN_DIR, os.path.basename(indices_file))
            dtype = raw.get("indices_dtype") or "<i8"
            indices = np.fromfile(bin_path, dtype=dtype).astype(np.int64)
        else:
            indices = np.asarray(raw["indices"], dtype=np.int64)
        sf = raw.get("section_filter")
        atlas = raw.get("atlas") or {}
        return {
            "indices": indices,
            "dataset": str(raw["dataset"]),
            "source": str(raw["source"]),
            "section_filter": None if sf is None else int(sf),
            "n": int(raw.get("n", indices.size)),
            "atlas_composition": atlas.get("composition"),
        }
    except Exception:
        # Absent, half-written, or hand-mangled: a script must degrade to "no
        # selection", never crash mid-figure over a context file it does not own.
        return None


def style():
    """Apply the viewer's look to matplotlib, and pick a headless backend.

    Called before any pyplot import in the caller matters — this function does
    the import itself and forces Agg first, because a script run from the
    server has no display and matplotlib's default backend selection will
    otherwise try to find one and fail slowly.
    """
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    plt.rcParams.update({
        "figure.facecolor": INK,
        "axes.facecolor": INK,
        "savefig.facecolor": INK,
        "savefig.bbox": "tight",
        "savefig.dpi": 160,
        "text.color": WARM,
        "axes.labelcolor": WARM,
        "axes.edgecolor": RULE,
        "axes.titlecolor": WARM,
        "axes.grid": True,
        "grid.color": RULE,
        "grid.linewidth": 0.6,
        "grid.alpha": 0.55,
        "xtick.color": WARM_MUTE,
        "ytick.color": WARM_MUTE,
        "axes.titlesize": 12,
        "axes.labelsize": 10,
        "xtick.labelsize": 9,
        "ytick.labelsize": 9,
        "legend.fontsize": 9,
        "legend.frameon": False,
        "font.size": 10,
        "figure.autolayout": False,
        "axes.prop_cycle": plt.cycler(color=CATEGORICAL),
    })
    for side in ("top", "right"):
        plt.rcParams[f"axes.spines.{side}"] = False
    return plt


def _as_list(v):
    """A plain JSON-safe list from a Python list, a numpy array, or None."""
    if v is None:
        return None
    if hasattr(v, "tolist"):
        return v.tolist()
    return list(v)


def _write_figure(spec: dict, filename: str) -> str:
    """Validate one `interactive_figure` spec, check its links against the
    dataset it names, and write it atomically into the run directory.

    The ONE writer behind every save_* figure helper below: the shape check
    is `figure_schema.validate` and the link check is
    `figure_schema.check_against_dataset_dir` — the SAME two calls
    `agent_tools._normalise` repeats at publish time, so a spec that saves
    here publishes there."""
    import json as _json

    _ensure_root()
    from backend import figure_schema

    clean = figure_schema.validate(spec)
    if clean.get("dataset") and figure_schema._uses_links(clean):
        ds_dir = _dataset_dir(clean["dataset"])
        figure_schema.check_against_dataset_dir(clean, ds_dir)
        # Cell INDICES are only right for this conversion of the dataset:
        # stamp its fingerprint so the browser can refuse them after a
        # re-conversion under the same name (labels need no stamp).
        if clean.get("cell_indices") is not None or clean.get("cell_groups"):
            from backend.plugin_api import Dataset
            f = Dataset(ds_dir).fields
            clean["cells_fingerprint"] = figure_schema.cells_fingerprint(f["x"], f["y"])

    if not filename.lower().endswith(".json"):
        filename += ".json"
    filename = os.path.basename(filename)          # a basename, always
    os.makedirs(RUN_DIR, exist_ok=True)
    path = os.path.join(RUN_DIR, filename)
    tmp = f"{path}.tmp"
    # The NORMALISED spec, not the caller's dict: the browser reads this file
    # as-is, so shorthand links ({"cell_type": ...}) arrive already in the
    # one canonical spelling the renderer resolves. validate() is idempotent
    # on its own output, so the publish-time re-check accepts it unchanged.
    with open(tmp, "w", encoding="utf-8") as fh:
        _json.dump(clean, fh, allow_nan=False)   # strict JSON, what the browser parses
    os.replace(tmp, path)
    return path


def _dataset_name(dataset):
    """A dataset NAME from a name or an open `dataset(...)` handle."""
    if dataset is None or isinstance(dataset, str):
        return dataset
    return os.path.basename(os.path.normpath(dataset.dir))


def _list_or_none(v):
    return None if v is None else _as_list(v)


def _matrix(v):
    if v is None:
        return None
    if hasattr(v, "tolist"):
        v = v.tolist()
    return [[None if (x is None or x != x) else x for x in _as_list(row)] for row in v]


def _int_list(v):
    if v is None:
        return None
    return [int(i) for i in _as_list(v)]


def save_interactive_figure(
    x, y, *, filename: str = "figure.json", title: str = None,
    x_label: str = None, y_label: str = None, color_layers=None,
    default_layer: str = None, tooltip_fields=None,
    z=None, cell_indices=None, dataset=None,
) -> str:
    """Write a validated SPATIAL `interactive_figure` spec into the run
    directory; return its path for
    `publish_panel(kind="interactive_figure", body=...)`.

    Unlike a static `save(fig, ...)` PNG, this is a PANNABLE, ZOOMABLE point
    plot with hover and a switchable color layer — see ASSISTANT.md's
    "Interactive figures" section for a worked example. Use it whenever the
    user would want to explore the points rather than just look at them.

    `x`, `y` — per-point coordinates (a list or a numpy array; up to
    `backend.figure_schema.MAX_POINTS`). Pass `z` as well for a 3D dataset:
    the figure then orbits like the 3D viewer instead of flattening.

    `cell_indices` + `dataset` — LINK the figure to the Cell View: the
    dataset cell index each point is (e.g. `np.flatnonzero(mask)` for a
    subset, `np.arange(ds.n_cells)` for all). The panel then spotlights a
    category's cells in the main viewer when the user clicks its legend
    entry or a point, and offers "Paint in Cell View" for the active layer.

    `color_layers` — a list of dicts, one per switchable color encoding, each
    either
        {"id": "cell_type", "label": "Cell Type", "kind": "categorical",
         "categories": [...], "values": [...per-point category or None...],
         "colors": {"category": "#rrggbb", ...}}          # colors optional
    or
        {"id": "score", "label": "Score", "kind": "continuous",
         "values": [...per-point number or None...],
         "colormap": "viridis"|"plasma"|"inferno"|"magma"|"cividis"|"icefire",
         "domain": [min, max]}                             # domain optional
    At least one layer is required. `default_layer` names which `id` is
    shown first (defaults to the first layer given).

    `tooltip_fields` — optional extra per-point values shown on hover
    alongside the active color layer, each
        {"id": "...", "label": "...", "kind": "categorical"|"continuous"|"text",
         "values": [...per-point...]}

    Raises ValueError, with the SAME message the server would give at
    publish time, the moment something is wrong — a script that reads
    "categorical value is not one of the declared categories" here never
    reaches `publish_panel` with a spec that would only fail there instead.
    Validated by `backend.figure_schema.validate`, the ONE schema every
    provider's rendered figure shares; nothing about the JSON shape is
    decided in this function.
    """
    _ensure_root()
    from backend import figure_schema

    x_list, y_list = _as_list(x), _as_list(y)
    n = len(x_list) if x_list is not None else 0
    layers = []
    for layer in (color_layers or []):
        layer = dict(layer)
        if "values" in layer:
            layer["values"] = _as_list(layer["values"])
        layers.append(layer)
    tips = []
    for field in (tooltip_fields or []):
        field = dict(field)
        if "values" in field:
            field["values"] = _as_list(field["values"])
        tips.append(field)

    points = {"n": n, "x": x_list, "y": y_list}
    if z is not None:
        points["z"] = _as_list(z)
    spec = {
        "schema_version": figure_schema.SCHEMA_VERSION,
        "type": "spatial_points_3d" if z is not None else "spatial_points_2d",
        "title": title, "x_label": x_label, "y_label": y_label,
        "points": points,
        "color_layers": layers,
        "default_layer": default_layer,
        "tooltip_fields": tips,
    }
    if cell_indices is not None:
        spec["cell_indices"] = _int_list(cell_indices)
    if dataset is not None:
        spec["dataset"] = _dataset_name(dataset)
    return _write_figure(spec, filename)


def save_heatmap(
    rows, columns, values, *, filename: str = "heatmap.json", title: str = None,
    colormap: str = "viridis", domain=None, value_label: str = None,
    show_values: bool = False, row_links=None, column_links=None,
    cell_groups=None, dataset=None, x_label: str = None, y_label: str = None,
) -> str:
    """An interactive HEATMAP (rows x columns), like the app's
    Colocalization and Niche Enrichment heatmaps.

    `values` — a rows x columns matrix (numpy or nested lists; NaN/None =
    no value). `colormap` — viridis/plasma/inferno/magma/cividis, or
    "icefire" for signed values (centred on 0 unless `domain` is given).

    `row_links` / `column_links` — one link (or None) per row / column:
    clicking that label spotlights its cells in the Cell View, and clicking
    a CELL spotlights the union of its row's and column's cells — exactly
    what the Colocalization heatmap does for a pair of cell types. A link is
        {"cell_type": "T cell"}                  a cell type
        {"section": "s1"}                        a section
        {"field": "cat_niche_medium", "values": ["N3"]}   any categorical field
        {"cells": "<id in cell_groups>"}         an explicit set of cells
        {"gene": "Sst"}                          paints that gene instead
    Links require `dataset` (the directory name the labels/indices belong
    to); they are checked against it here, so a misspelt label fails now.
    """
    _ensure_root()
    from backend import figure_schema
    spec = {
        "schema_version": figure_schema.SCHEMA_VERSION, "type": "heatmap",
        "title": title, "x_label": x_label, "y_label": y_label,
        "rows": [str(r) for r in _as_list(rows)],
        "columns": [str(c) for c in _as_list(columns)],
        "values": _matrix(values), "colormap": colormap, "domain": _list_or_none(domain),
        "value_label": value_label, "show_values": bool(show_values),
        "row_links": _list_or_none(row_links), "column_links": _list_or_none(column_links),
    }
    return _finish_chart(spec, filename, cell_groups, dataset)


def save_dot_plot(
    rows, columns, color_values, size_values, *, filename: str = "dot_plot.json",
    title: str = None, colormap: str = "viridis", domain=None,
    color_label: str = "Mean expression", size_label: str = "Fraction expressing",
    row_links=None, column_links=None, cell_groups=None, dataset=None,
) -> str:
    """An interactive DOT PLOT, like the Marker dot plot: one dot per
    (row, column), colour = `color_values`, size = `size_values` (a
    fraction in [0, 1]). Typical use: rows = cell types with
    `row_links=[{"cell_type": t} for t in rows]`, columns = genes with
    `column_links=[{"gene": g} for g in columns]` — clicking a row
    spotlights that type, clicking a gene paints it in the Cell View.
    Links work as in `save_heatmap`."""
    _ensure_root()
    from backend import figure_schema
    spec = {
        "schema_version": figure_schema.SCHEMA_VERSION, "type": "dot_plot",
        "title": title,
        "rows": [str(r) for r in _as_list(rows)],
        "columns": [str(c) for c in _as_list(columns)],
        "color_values": _matrix(color_values), "size_values": _matrix(size_values),
        "colormap": colormap, "domain": _list_or_none(domain),
        "color_label": color_label, "size_label": size_label,
        "row_links": _list_or_none(row_links), "column_links": _list_or_none(column_links),
    }
    return _finish_chart(spec, filename, cell_groups, dataset)


def save_bar_chart(
    labels, values, *, filename: str = "bar_chart.json", title: str = None,
    colors=None, links=None, orientation: str = "horizontal",
    value_label: str = None, cell_groups=None, dataset=None,
) -> str:
    """An interactive BAR CHART — one bar per label, like Cell-Type
    Distribution or a community/section breakdown. Hovering a bar previews
    its cells in the Cell View; clicking pins the spotlight (click again to
    release). `colors` — optional #rrggbb per bar (e.g. ds.cell_type_colors).
    `links` — one link (or None) per bar; links work as in `save_heatmap`."""
    _ensure_root()
    from backend import figure_schema
    spec = {
        "schema_version": figure_schema.SCHEMA_VERSION, "type": "bar_chart",
        "title": title,
        "bars": {"labels": [str(l) for l in _as_list(labels)],
                 "values": [None if (v is None or v != v) else v for v in _as_list(values)],
                 "colors": _list_or_none(colors), "links": _list_or_none(links)},
        "orientation": orientation, "value_label": value_label,
    }
    return _finish_chart(spec, filename, cell_groups, dataset)


def save_scatter_chart(
    x, y, *, filename: str = "scatter_chart.json", title: str = None,
    x_label: str = None, y_label: str = None, labels=None, color_layers=None,
    default_layer: str = None, links=None, cell_groups=None, dataset=None,
) -> str:
    """An interactive NON-SPATIAL scatter — a volcano plot, a ranked gene
    list, an MA plot — with one `labels` entry per point shown on hover.
    `links` — one link (or None) per point; for a volcano pass
    `[{"gene": g} for g in genes]` and a click paints that gene in the Cell
    View, like the Differential Expression volcano. `color_layers` as in
    `save_interactive_figure` (optional). Up to 20,000 points."""
    _ensure_root()
    from backend import figure_schema
    x_list, y_list = _as_list(x), _as_list(y)
    layers = []
    for layer in (color_layers or []):
        layer = dict(layer)
        if "values" in layer:
            layer["values"] = _as_list(layer["values"])
        layers.append(layer)
    spec = {
        "schema_version": figure_schema.SCHEMA_VERSION, "type": "scatter_chart",
        "title": title, "x_label": x_label, "y_label": y_label,
        "points": {"n": len(x_list) if x_list is not None else 0, "x": x_list, "y": y_list},
        "labels": _list_or_none(labels), "color_layers": layers,
        "default_layer": default_layer, "links": _list_or_none(links),
    }
    return _finish_chart(spec, filename, cell_groups, dataset)


def _jsonable(v):
    """Numpy arrays/scalars -> plain lists/numbers, NaN/inf -> None,
    recursively — so a script can hand any mix of numpy and lists to the
    free-form helpers below."""
    if isinstance(v, dict):
        return {str(k): _jsonable(x) for k, x in v.items()}
    if isinstance(v, (list, tuple)):
        return [_jsonable(x) for x in v]
    if hasattr(v, "tolist") and not isinstance(v, (str, bytes)):
        return _jsonable(v.tolist())
    if isinstance(v, float) and (v != v or v in (float("inf"), float("-inf"))):
        return None
    return v


def save_composed_chart(
    layers=None, *, x=None, y=None, panels=None, columns=None,
    filename: str = "chart.json", title: str = None, legend_links=None,
    cell_groups=None, dataset=None,
) -> str:
    """ANY plot PointillViz does not have, composed from marks — and as
    interactive as the app's own: every datum (or line series) can carry a
    link to the Cell View.

    One panel:   save_composed_chart(layers=[...], x={...}, y={...})
    Small multiples: save_composed_chart(panels=[{"title", "x", "y", "layers"}, ...],
                                         columns=2)

    Axes: {"scale": "linear"|"log"|"band", "label": str,
           "domain": [lo, hi] (optional), "categories": [...] (band only)}

    Layers, each {"mark": ..., "name": legend label, "color": "#rrggbb",
    "opacity": 0..1, ...}:
      point    x, y, size (px radius or per-point list), shape circle|square
      bar      x, y, width (data units, numeric axis) | band categories;
               base (stacked: the y each bar starts at), dodge {index, n},
               orientation vertical|horizontal (horizontal: y is the band)
      rect     x, y, x2, y2 (numeric), or x/y band cells
      errorbar x, y (low), y2 (high)
      text     x, y, text
      line / area   series=[{"name", "x", "y", "y2" (area band), "color",
                    "link"}]  — None in y breaks the line
      rule     x=[...] and/or y=[...] reference lines, labels, dash
    Per-datum extras for point/bar/rect/errorbar/text:
      color_by  {"kind": "categorical", "categories", "values", "colors"}
                or {"kind": "continuous", "values", "colormap", "domain"}
      tooltip   [str per datum]
      links     [link or None per datum]  — links as in save_heatmap
    `legend_links` maps a legend label (a layer/series name or a
    categorical color_by category) to a link, so the legend is clickable.
    Numpy arrays are fine anywhere; NaN means "no value"."""
    _ensure_root()
    from backend import figure_schema
    spec = {"schema_version": figure_schema.SCHEMA_VERSION, "type": "composed_chart",
            "title": title}
    if panels is not None:
        spec["panels"] = _jsonable(panels)
    else:
        spec["panels"] = [{"x": _jsonable(x or {}), "y": _jsonable(y or {}),
                           "layers": _jsonable(layers or [])}]
    if columns is not None:
        spec["columns"] = columns
    if legend_links is not None:
        spec["legend_links"] = _jsonable(legend_links)
    return _finish_chart(spec, filename, cell_groups, dataset)


# ---- clickable matplotlib figures (image_map) --------------------------------

def link(artist, links=None, tooltips=None):
    """Make a matplotlib artist clickable in the published figure.

    `artist` is what a plotting call returned: a scatter's PathCollection
    (one region per point), a BarContainer or list of patches (one per bar),
    a violin/fill_between PolyCollection (one per polygon), a Line2D (the
    line), a Text or a list of Texts (e.g. ax.get_xticklabels()), or any
    single Patch. `links` is ONE link for every item or a list with one per
    item (None = no link); `tooltips` likewise with strings. Links work as
    in save_heatmap. Call before save_clickable_figure(fig, ...)."""
    fig = _figure_of(artist)
    if fig is None:
        raise ValueError("link(): this artist is not attached to a figure yet")
    registry = getattr(fig, "_pv_links", None)
    if registry is None:
        registry = []
        fig._pv_links = registry
    registry.append((artist, links, tooltips))
    return artist


def _figure_of(artist):
    items = artist if isinstance(artist, (list, tuple)) else [artist]
    for a in items:
        get = getattr(a, "get_figure", None)
        fig = get() if callable(get) else getattr(a, "figure", None)
        if fig is not None:
            # A SubFigure's `.figure` is the root Figure; a Figure's is itself.
            return getattr(fig, "figure", None) or fig
    return None


def _pick(values, i, n):
    if values is None:
        return None
    if isinstance(values, (list, tuple)) or hasattr(values, "tolist"):
        vals = list(values)
        if len(vals) != n:
            raise ValueError(
                f"link(): {len(vals)} links/tooltips for {n} items. Tick labels are "
                f"the usual cause — matplotlib draws more ticks than categories; "
                f"fix them first with ax.set_xticks(positions, labels).")
        return vals[i]
    return values


def _regions_for(artist, renderer, height):
    """[(shape dict), ...] in IMAGE pixels (origin top-left) for one artist."""
    import numpy as np
    from matplotlib.collections import PathCollection, Collection
    from matplotlib.container import Container
    from matplotlib.lines import Line2D
    from matplotlib.patches import Patch, Rectangle
    from matplotlib.text import Text

    def flip(pts):
        pts = np.asarray(pts, dtype=float).reshape(-1, 2)
        return [[float(x), float(height - y)] for x, y in pts]

    def box_of(bb):
        return {"shape": "rect", "box": [float(bb.x0), float(height - bb.y1),
                                         float(bb.x1), float(height - bb.y0)]}

    if isinstance(artist, (list, tuple, Container)):
        out = []
        for a in artist:
            out.extend(_regions_for(a, renderer, height))
        return out
    if isinstance(artist, PathCollection) and len(artist.get_offsets()):
        offs = artist.get_offset_transform().transform(artist.get_offsets())
        sizes = artist.get_sizes()
        dpi = artist.figure.dpi
        out = []
        for i, (x, y) in enumerate(offs):
            s = sizes[i % len(sizes)] if len(sizes) else 36.0
            r = max(3.0, float(np.sqrt(s) / 2.0 * dpi / 72.0))
            out.append({"shape": "circle", "center": [float(x), float(height - y)], "r": r})
        return out
    if isinstance(artist, Collection):
        tr = artist.get_transform()
        return [{"shape": "polygon", "points": flip(tr.transform(p.vertices))}
                for p in artist.get_paths() if len(p.vertices) >= 2]
    if isinstance(artist, Line2D):
        pts = artist.get_transform().transform(artist.get_xydata())
        pts = pts[np.isfinite(pts).all(axis=1)]
        return [{"shape": "polyline", "points": flip(pts[:5000])}] if len(pts) >= 2 else []
    if isinstance(artist, (Rectangle, Text)):
        return [box_of(artist.get_window_extent(renderer))]
    if isinstance(artist, Patch):
        path = artist.get_transform().transform_path(artist.get_path())
        return [{"shape": "polygon", "points": flip(path.vertices)}]
    get = getattr(artist, "get_window_extent", None)
    if callable(get):
        return [box_of(get(renderer))]
    raise ValueError(f"link(): cannot locate a {type(artist).__name__} in the image")


def save_clickable_figure(fig, filename: str = "figure.png", *, title: str = None,
                          dataset=None, cell_groups=None, alt: str = None) -> str:
    """Save a matplotlib figure as a CLICKABLE interactive figure: the PNG
    plus the pixel region of every artist registered with link(). Hovering
    a region shows its tooltip and previews its cells in the Cell View;
    clicking pins them (or paints its gene). The escape hatch for plots
    save_composed_chart cannot express — anything matplotlib draws.

    Returns the path of the figure spec (.json) to publish as
    publish_panel(kind="interactive_figure", body=path). The PNG is written
    beside it, at exactly the resolution the regions were measured at."""
    import matplotlib

    _ensure_root()
    from backend import figure_schema

    registry = getattr(fig, "_pv_links", None) or []
    if not registry:
        raise ValueError("save_clickable_figure: nothing is linked — call "
                         "agent_kit.link(artist, links=..., tooltips=...) first, "
                         "or use save(fig, ...) for a static figure")
    stem = os.path.splitext(os.path.basename(filename))[0] or "figure"
    png_name, json_name = f"{stem}.png", f"{stem}.json"
    os.makedirs(RUN_DIR, exist_ok=True)
    png_path = os.path.join(RUN_DIR, png_name)

    # Measure and save at ONE resolution, uncropped: savefig.dpi would
    # otherwise re-lay the figure out at another scale, and bbox "tight"
    # would shift every region by the crop.
    dpi_rc = matplotlib.rcParams.get("savefig.dpi", "figure")
    dpi = fig.dpi if dpi_rc in ("figure", None) else float(dpi_rc)
    fig.set_dpi(dpi)
    with matplotlib.rc_context({"savefig.bbox": "standard"}):
        fig.canvas.draw()
        renderer = fig.canvas.get_renderer()
        width, height = fig.canvas.get_width_height()
        regions = []
        for artist, links, tips in registry:
            shapes = _regions_for(artist, renderer, height)
            for i, shape in enumerate(shapes):
                region = dict(shape)
                lk = _pick(links, i, len(shapes))
                tp = _pick(tips, i, len(shapes))
                if lk is None and tp is None:
                    continue
                region["link"] = _jsonable(lk)
                region["tooltip"] = None if tp is None else str(tp)
                regions.append(region)
        fig.savefig(png_path, dpi=dpi)
    try:
        import matplotlib.pyplot as plt
        plt.close(fig)
    except Exception:
        pass
    spec = {"schema_version": figure_schema.SCHEMA_VERSION, "type": "image_map",
            "title": title, "image": png_name, "width": int(width), "height": int(height),
            "regions": regions, "alt": alt}
    return _finish_chart(spec, json_name, cell_groups, dataset)


def _finish_chart(spec, filename, cell_groups, dataset):
    if cell_groups is not None:
        spec["cell_groups"] = {str(k): _int_list(v) for k, v in dict(cell_groups).items()}
    if dataset is not None:
        spec["dataset"] = _dataset_name(dataset)
    spec = {k: v for k, v in spec.items() if v is not None}
    return _write_figure(spec, filename)


def save(fig, filename: str) -> str:
    """Write a matplotlib figure into the run directory; return its path.

    The returned path is what `publish_panel` wants for a figure. Writing a PNG
    anywhere else produces a file the server will refuse to serve, which shows
    up in the browser as a broken result rather than as an error — hence this
    being the only documented way to do it.
    """
    if not filename.lower().endswith((".png", ".svg")):
        filename += ".png"
    # A basename, always: a script that passes "../../etc/x.png" gets a file in
    # the run directory called "x.png" rather than an escape.
    filename = os.path.basename(filename)
    os.makedirs(RUN_DIR, exist_ok=True)
    path = os.path.join(RUN_DIR, filename)
    fig.savefig(path)
    try:
        import matplotlib.pyplot as plt
        plt.close(fig)
    except Exception:
        pass
    return path
