"""The `interactive_figure` panel schema — one shared, versioned, validated
shape for every provider, mirrored by `frontend/js/interactiveFigure.js`
(spatial points, 2D/3D), `frontend/js/figureCharts.js` (heatmap, dot
plot, bar chart, scatter chart), `frontend/js/figureComposed.js` (any plot
composed from marks) and `frontend/js/figureImageMap.js` (a matplotlib PNG
with clickable regions). Elements may carry LINKS to the Cell View,
resolved in the browser by `frontend/js/figureLinks.js` — see the "Links to
the Cell View" section below.

Same discipline as `backend/view_context.py`: this is DECLARATIVE DATA the
model writes (via `agent_kit.save_interactive_figure`, then
`publish_panel(kind="interactive_figure", ...)`), never markup or script.
The renderer that consumes it (frontend/js/interactiveFigure.js) builds a
deck.gl scene and DOM controls purely from validated numbers and bounded
strings — no `eval`, no dynamic `<script>`, no string-built event handlers,
so there is nothing here for those to reach even in principle. Validation
happens TWICE, deliberately: once here at save time
(`agent_kit.save_interactive_figure`, so a malformed spec fails fast with a
model-facing message before a tool call is ever spent on it), and again at
publish time (`agent_tools._normalise`, on the file's ACTUAL bytes — the
save-time check is a courtesy, not a trust boundary).

An invalid shape is REFUSED, never partially accepted — same policy
`view_context.validate` and `Session._bind_selection` already use, for the
same reason: a figure half-drawn from a spec that silently dropped invalid
color values is a wrong answer with no error anywhere.
"""

from __future__ import annotations

# The schema lives in three modules; this one is the public face every
# caller imports, and it re-exports all of them unchanged.
from backend.figure_core import *  # noqa: F401,F403
from backend.figure_core import (  # noqa: F401
    _HEX_RE, _ID_RE, _FIELD_RE)
from backend.figure_core import (  # noqa: F401
    _is_number, _is_finite, _bounded_str, _validate_labels, _validate_matrix,
    _validate_colormap, _validate_domain)
from backend.figure_links import *  # noqa: F401,F403
from backend.figure_links import (  # noqa: F401
    _validate_link, _validate_links, _validate_cell_groups, _validate_cell_indices,
    _uses_links, _FP_RE, _LINK_SHORTHANDS)
from backend.figure_freeform import *  # noqa: F401,F403
from backend.figure_freeform import (  # noqa: F401
    _validate_composed_chart, _validate_image_map, _IMAGE_RE)

#: Every figure type this version understands. A distinct field (not
#: inferred from shape) so a new type is an ADDITION, never a
#: reinterpretation of what an existing one already means:
#:   spatial_points_2d / spatial_points_3d — points in tissue space
#:   heatmap      — a rows x columns matrix (Colocalization, Niche Enrichment)
#:   dot_plot     — colour + size per (row, column) (the Marker dot plot)
#:   bar_chart    — one value per labelled bar (Cell-Type Distribution,
#:                  Communities, a per-section count)
#:   scatter_chart — NON-spatial x/y points with a label each (a volcano,
#:                  a ranked gene list, an MA plot)
#:   composed_chart — ANY plot composed from marks (point, line, area, bar,
#:                  rect, text, rule, errorbar), for plots the app lacks
#:   image_map    — a matplotlib PNG with clickable regions per artist
SPATIAL_TYPES = ("spatial_points_2d", "spatial_points_3d")
CHART_TYPES = ("heatmap", "dot_plot", "bar_chart", "scatter_chart",
               "composed_chart", "image_map")
FIGURE_TYPES = SPATIAL_TYPES + CHART_TYPES


def _validate_points(raw) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("points")
    n = raw.get("n")
    if isinstance(n, bool) or not isinstance(n, int) or n <= 0 or n > MAX_POINTS:
        raise ValueError(f"points.n must be an integer in 1..{MAX_POINTS}")
    x, y = raw.get("x"), raw.get("y")
    if not isinstance(x, list) or not isinstance(y, list) or len(x) != n or len(y) != n:
        raise ValueError("points.x and points.y must both be arrays of length points.n")
    out_x, out_y = [], []
    for v in x:
        if not _is_finite(v):
            raise ValueError("points.x must contain only finite numbers (drop or "
                             "clip NaN/inf, e.g. a -log10(p) of a p-value of 0)")
        out_x.append(float(v))
    for v in y:
        if not _is_finite(v):
            raise ValueError("points.y must contain only finite numbers (drop or "
                             "clip NaN/inf, e.g. a -log10(p) of a p-value of 0)")
        out_y.append(float(v))
    return {"n": n, "x": out_x, "y": out_y}


def _validate_values(raw, n, numeric: bool):
    if not isinstance(raw, list) or len(raw) != n:
        raise ValueError("a values array must have exactly points.n entries")
    out = []
    for v in raw:
        if v is None:
            out.append(None)
            continue
        if numeric:
            if not _is_number(v):
                raise ValueError("a continuous values array must contain only numbers or null")
            # NaN/inf is "no value here", the same as null — never a colour.
            out.append(float(v) if _is_finite(v) else None)
        else:
            if not isinstance(v, str):
                raise ValueError("a categorical values array must contain only strings or null")
            out.append(v[:MAX_STR])
    return out


def _validate_color_layer(raw, n) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("color_layers[]")
    layer_id = raw.get("id")
    if not isinstance(layer_id, str) or not _ID_RE.fullmatch(layer_id):
        raise ValueError("color_layers[].id must match [A-Za-z0-9_.-]{1,64}")
    label = _bounded_str(raw.get("label")) or layer_id
    kind = raw.get("kind")
    if kind not in COLOR_LAYER_KINDS:
        raise ValueError(f"color_layers[].kind must be one of {COLOR_LAYER_KINDS}")
    if kind == "categorical":
        categories = raw.get("categories")
        if not isinstance(categories, list) or not categories or len(categories) > MAX_CATEGORIES:
            raise ValueError(f"categorical layer needs 1..{MAX_CATEGORIES} categories")
        categories = [_bounded_str(c, allow_empty=False) for c in categories]
        if len(set(categories)) != len(categories):
            raise ValueError("categorical layer categories must be unique")
        values = _validate_values(raw.get("values"), n, numeric=False)
        cat_set = set(categories)
        for v in values:
            if v is not None and v not in cat_set:
                raise ValueError("a categorical value is not one of the declared categories")
        colors_raw = raw.get("colors")
        colors = None
        if colors_raw is not None:
            if not isinstance(colors_raw, dict):
                raise ValueError("color_layers[].colors must be an object of category -> #rrggbb")
            colors = {}
            for cat, hexval in colors_raw.items():
                if cat not in cat_set or not isinstance(hexval, str) or not _HEX_RE.fullmatch(hexval):
                    raise ValueError("color_layers[].colors must map a declared category to #rrggbb")
                colors[cat] = hexval.lower()
        return {"id": layer_id, "label": label, "kind": "categorical",
                "categories": categories, "values": values, "colors": colors}
    # continuous
    values = _validate_values(raw.get("values"), n, numeric=True)
    colormap = raw.get("colormap")
    if colormap not in ALL_COLORMAPS:
        raise ValueError(f"continuous layer colormap must be one of {ALL_COLORMAPS}")
    domain = raw.get("domain")
    if domain is not None:
        if not isinstance(domain, list) or len(domain) != 2 or not all(_is_number(v) for v in domain):
            raise ValueError("color_layers[].domain must be [min, max]")
        domain = [float(domain[0]), float(domain[1])]
    return {"id": layer_id, "label": label, "kind": "continuous",
            "values": values, "colormap": colormap, "domain": domain}


def _validate_tooltip_field(raw, n) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("tooltip_fields[]")
    field_id = raw.get("id")
    if not isinstance(field_id, str) or not _ID_RE.fullmatch(field_id):
        raise ValueError("tooltip_fields[].id must match [A-Za-z0-9_.-]{1,64}")
    label = _bounded_str(raw.get("label")) or field_id
    kind = raw.get("kind")
    if kind not in TOOLTIP_FIELD_KINDS:
        raise ValueError(f"tooltip_fields[].kind must be one of {TOOLTIP_FIELD_KINDS}")
    values = _validate_values(raw.get("values"), n, numeric=(kind == "continuous"))
    return {"id": field_id, "label": label, "kind": kind, "values": values}


# Per-type validators
# ---------------------------------------------------------------------------

def _validate_spatial(raw: dict, fig_type: str, groups: dict) -> dict:
    points = _validate_points(raw.get("points"))
    n = points["n"]
    if fig_type == "spatial_points_3d":
        z = (raw.get("points") or {}).get("z")
        if not isinstance(z, list) or len(z) != n or not all(_is_finite(v) for v in z):
            raise ValueError("spatial_points_3d needs points.z: finite numbers, one per point")
        points["z"] = [float(v) for v in z]

    layers_raw = raw.get("color_layers")
    if not isinstance(layers_raw, list) or not layers_raw or len(layers_raw) > MAX_COLOR_LAYERS:
        raise ValueError(f"color_layers must have 1..{MAX_COLOR_LAYERS} entries")
    layers = [_validate_color_layer(entry, n) for entry in layers_raw]
    ids = [l["id"] for l in layers]
    if len(set(ids)) != len(ids):
        raise ValueError("color_layers[].id must be unique")

    default_layer = raw.get("default_layer")
    if default_layer is not None:
        if not isinstance(default_layer, str) or default_layer not in ids:
            raise ValueError("default_layer must name one of color_layers[].id")
    else:
        default_layer = ids[0]

    tooltip_raw = raw.get("tooltip_fields")
    tooltip_fields = []
    if tooltip_raw is not None:
        if not isinstance(tooltip_raw, list) or len(tooltip_raw) > MAX_TOOLTIP_FIELDS:
            raise ValueError(f"tooltip_fields may have at most {MAX_TOOLTIP_FIELDS} entries")
        tooltip_fields = [_validate_tooltip_field(entry, n) for entry in tooltip_raw]

    out = {
        "points": points,
        "color_layers": layers,
        "default_layer": default_layer,
        "tooltip_fields": tooltip_fields,
    }
    cell_indices = _validate_cell_indices(raw.get("cell_indices"), n)
    if cell_indices is not None:
        out["cell_indices"] = cell_indices
    return out


def _validate_heatmap(raw: dict, groups: dict) -> dict:
    rows = _validate_labels(raw.get("rows"), "rows", MAX_AXIS)
    cols = _validate_labels(raw.get("columns"), "columns", MAX_AXIS)
    return {
        "rows": rows, "columns": cols,
        "values": _validate_matrix(raw.get("values"), len(rows), len(cols), "values"),
        "colormap": _validate_colormap(raw.get("colormap")),
        "domain": _validate_domain(raw.get("domain")),
        "value_label": _bounded_str(raw.get("value_label")),
        "show_values": bool(raw.get("show_values", False)),
        "row_links": _validate_links(raw.get("row_links"), len(rows), "row_links", groups),
        "column_links": _validate_links(raw.get("column_links"), len(cols), "column_links", groups),
    }


def _validate_dot_plot(raw: dict, groups: dict) -> dict:
    rows = _validate_labels(raw.get("rows"), "rows", MAX_AXIS)
    cols = _validate_labels(raw.get("columns"), "columns", MAX_AXIS)
    return {
        "rows": rows, "columns": cols,
        "color_values": _validate_matrix(raw.get("color_values"), len(rows), len(cols),
                                         "color_values"),
        "size_values": _validate_matrix(raw.get("size_values"), len(rows), len(cols),
                                        "size_values", lo=0.0, hi=1.0),
        "colormap": _validate_colormap(raw.get("colormap")),
        "domain": _validate_domain(raw.get("domain")),
        "color_label": _bounded_str(raw.get("color_label")),
        "size_label": _bounded_str(raw.get("size_label")),
        "row_links": _validate_links(raw.get("row_links"), len(rows), "row_links", groups),
        "column_links": _validate_links(raw.get("column_links"), len(cols), "column_links", groups),
    }


def _validate_bar_chart(raw: dict, groups: dict) -> dict:
    bars = raw.get("bars")
    if not isinstance(bars, dict):
        raise ValueError("bar_chart needs bars: {labels: [...], values: [...]}")
    labels = _validate_labels(bars.get("labels"), "bars.labels", MAX_BARS)
    n = len(labels)
    values = _validate_matrix([bars.get("values")], 1, n, "bars.values")[0]
    colors = bars.get("colors")
    if colors is not None:
        if not isinstance(colors, list) or len(colors) != n:
            raise ValueError("bars.colors must have one #rrggbb (or null) per bar")
        for c in colors:
            if c is not None and (not isinstance(c, str) or not _HEX_RE.fullmatch(c)):
                raise ValueError("bars.colors entries must be #rrggbb or null")
        colors = [c.lower() if c else None for c in colors]
    orientation = raw.get("orientation", "horizontal")
    if orientation not in ("horizontal", "vertical"):
        raise ValueError("orientation must be 'horizontal' or 'vertical'")
    return {
        "bars": {"labels": labels, "values": values, "colors": colors,
                 "links": _validate_links(bars.get("links"), n, "bars.links", groups)},
        "orientation": orientation,
        "value_label": _bounded_str(raw.get("value_label")),
    }


def _validate_scatter_chart(raw: dict, groups: dict) -> dict:
    points = _validate_points(raw.get("points"))
    n = points["n"]
    if n > MAX_CHART_POINTS:
        raise ValueError(f"a scatter_chart takes at most {MAX_CHART_POINTS} points")
    labels = raw.get("labels")
    if labels is not None:
        if not isinstance(labels, list) or len(labels) != n:
            raise ValueError("labels must have exactly points.n entries (string or null)")
        labels = [None if v is None else _bounded_str(v) for v in labels]
    layers_raw = raw.get("color_layers") or []
    if not isinstance(layers_raw, list) or len(layers_raw) > MAX_COLOR_LAYERS:
        raise ValueError(f"color_layers may have at most {MAX_COLOR_LAYERS} entries")
    layers = [_validate_color_layer(entry, n) for entry in layers_raw]
    ids = [l["id"] for l in layers]
    if len(set(ids)) != len(ids):
        raise ValueError("color_layers[].id must be unique")
    default_layer = raw.get("default_layer")
    if default_layer is not None and default_layer not in ids:
        raise ValueError("default_layer must name one of color_layers[].id")
    return {
        "points": points,
        "labels": labels,
        "color_layers": layers,
        "default_layer": default_layer or (ids[0] if ids else None),
        "links": _validate_links(raw.get("links"), n, "links", groups),
    }


_TYPE_VALIDATORS = {
    "heatmap": _validate_heatmap,
    "dot_plot": _validate_dot_plot,
    "bar_chart": _validate_bar_chart,
    "scatter_chart": _validate_scatter_chart,
    "composed_chart": _validate_composed_chart,
    "image_map": _validate_image_map,
}


def validate(raw: dict) -> dict:
    """The full, bounded `interactive_figure` spec. Raises ValueError (never
    returns a partial object) with a message written for the model — this is
    the only feedback a failed `save_interactive_figure`/publish gets."""
    if not isinstance(raw, dict):
        raise ValueError("the figure spec must be a JSON object")
    if raw.get("schema_version") != SCHEMA_VERSION:
        raise ValueError(f"schema_version must be {SCHEMA_VERSION}")
    fig_type = raw.get("type")
    if fig_type not in FIGURE_TYPES:
        raise ValueError(f"type must be one of {FIGURE_TYPES}")

    groups = _validate_cell_groups(raw.get("cell_groups"))
    if fig_type in SPATIAL_TYPES:
        body = _validate_spatial(raw, fig_type, groups)
    else:
        body = _TYPE_VALIDATORS[fig_type](raw, groups)

    spec = {
        "schema_version": SCHEMA_VERSION,
        "type": fig_type,
        "title": _bounded_str(raw.get("title")),
        "x_label": _bounded_str(raw.get("x_label")),
        "y_label": _bounded_str(raw.get("y_label")),
    }
    spec.update(body)
    if groups:
        spec["cell_groups"] = groups

    dataset = raw.get("dataset")
    if dataset is not None:
        dataset = _bounded_str(dataset, allow_empty=False)
    if _uses_links(spec) and not dataset:
        raise ValueError(
            "a figure with links, cell_groups or cell_indices must name the "
            "`dataset` they refer to (the directory name, e.g. 'my_dataset') "
            "— the browser only applies them while that dataset is open")
    if dataset:
        spec["dataset"] = dataset
    fp = raw.get("cells_fingerprint")
    if fp is not None:
        if not isinstance(fp, str) or not _FP_RE.fullmatch(fp):
            raise ValueError("cells_fingerprint must be 8 lowercase hex digits "
                             "(agent_kit writes it; do not set it by hand)")
        spec["cells_fingerprint"] = fp
    return spec


def summarise(spec: dict) -> dict:
    """The small, fixed reference a published panel event carries instead of
    the arrays themselves (see agent_tools._normalise)."""
    # `linked_dataset`, not `dataset`: the panel's own `dataset` key is the
    # provenance label publish_panel stamps on (which may read "a vs b"),
    # and this must never overwrite it.
    out = {"figure_type": spec["type"],
           "linked": _uses_links(spec),
           "linked_dataset": spec.get("dataset")}
    if spec["type"] in SPATIAL_TYPES or spec["type"] == "scatter_chart":
        out["n_points"] = spec["points"]["n"]
        out["n_color_layers"] = len(spec.get("color_layers") or [])
    elif spec["type"] in ("heatmap", "dot_plot"):
        out["n_rows"] = len(spec["rows"])
        out["n_columns"] = len(spec["columns"])
    elif spec["type"] == "bar_chart":
        out["n_bars"] = len(spec["bars"]["labels"])
    elif spec["type"] == "composed_chart":
        out["n_panels"] = len(spec["panels"])
        out["n_layers"] = sum(len(p["layers"]) for p in spec["panels"])
        out["marks"] = sorted({l["mark"] for p in spec["panels"] for l in p["layers"]})
    elif spec["type"] == "image_map":
        out["n_regions"] = len(spec["regions"])
        out["image"] = spec["image"]
    return out


def validate_bytes(data: bytes) -> dict:
    """`validate()`, from the raw file bytes a publish call points at — the
    size ceiling is enforced BEFORE the (comparatively expensive) JSON parse
    and per-field validation, so an oversized file costs a stat and a
    refusal, not a full parse."""
    import json

    if len(data) > MAX_FILE_BYTES:
        raise ValueError(
            f"the figure file is {len(data)} bytes, over the {MAX_FILE_BYTES}-byte limit")
    try:
        raw = json.loads(data.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        raise ValueError(f"the figure file is not valid JSON ({exc})")
    return validate(raw)
