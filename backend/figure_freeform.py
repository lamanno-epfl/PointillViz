"""Figure schema, part 3: free-form figures — composed_chart (any plot from
marks) and image_map (a matplotlib PNG with clickable regions).
Re-exported by figure_schema."""

from __future__ import annotations

import re

from backend.figure_core import *  # noqa: F401,F403
from backend.figure_core import (_HEX_RE, _bounded_str, _is_finite, _is_number,  # noqa: F401
                                 _validate_colormap, _validate_domain, _validate_labels)
from backend.figure_links import _validate_link, _validate_links  # noqa: F401


# ---------------------------------------------------------------------------
# Free-form figures: plots PointillViz itself does not have
# ---------------------------------------------------------------------------
# composed_chart — a small grammar of marks (point, line, area, bar, rect,
# text, rule, errorbar) on linear/log/band axes, in one or more panels. The
# model composes ANY plot from these — a histogram, a line along a gradient,
# a box plot, stacked or dodged bars, a ribbon — and every datum or series
# can carry the same link as the fixed chart types. It is rendered in the
# browser as SVG from data; no code, no markup.
#
# image_map — a matplotlib PNG plus the pixel regions of the artists the
# script linked (agent_kit.link + save_clickable_figure). The escape hatch for
# what the grammar cannot express: anything matplotlib draws can be clicked.

MARKS = ("point", "line", "area", "bar", "rect", "text", "rule", "errorbar")
SCALES = ("linear", "log", "band")
MAX_PANELS = 12
MAX_LAYERS = 12
MAX_MARK_DATA = 50_000          # all data of all layers of all panels
MAX_SERIES = 200
MAX_BAND_CATEGORIES = 200
MAX_REGIONS = 20_000
MAX_IMAGE_SIDE = 6000
_IMAGE_RE = re.compile(r"^(?!.*\.\.)[A-Za-z0-9_][A-Za-z0-9_./-]{0,199}\.png$")


def _num_or_none_list(raw, n, where):
    if not isinstance(raw, list) or len(raw) != n:
        raise ValueError(f"{where} must have exactly {n} entries")
    out = []
    for v in raw:
        if v is None or (_is_number(v) and not _is_finite(v)):
            out.append(None)
        elif _is_number(v):
            out.append(float(v))
        else:
            raise ValueError(f"{where} must contain only numbers or null")
    return out


def _pos_list(raw, n, where, scale):
    """A positional channel: numbers on a linear/log axis, category labels
    on a band axis."""
    if scale["scale"] == "band":
        if not isinstance(raw, list) or len(raw) != n:
            raise ValueError(f"{where} must have exactly {n} entries")
        cats = set(scale["categories"])
        out = []
        for v in raw:
            if v is None:
                out.append(None)
                continue
            if not isinstance(v, str) or v not in cats:
                raise ValueError(f"{where}: {v!r} is not one of the axis categories")
            out.append(v)
        return out
    out = _num_or_none_list(raw, n, where)
    if scale["scale"] == "log" and any(v is not None and v <= 0 for v in out):
        raise ValueError(f"{where}: a log axis takes only positive values")
    return out


def _validate_scale(raw, where):
    raw = raw or {}
    if not isinstance(raw, dict):
        raise ValueError(f"{where} must be an object")
    kind = raw.get("scale", "linear")
    if kind not in SCALES:
        raise ValueError(f"{where}.scale must be one of {SCALES}")
    out = {"scale": kind, "label": _bounded_str(raw.get("label"))}
    if kind == "band":
        out["categories"] = _validate_labels(raw.get("categories"), f"{where}.categories",
                                             MAX_BAND_CATEGORIES)
    else:
        dom = raw.get("domain")
        out["domain"] = _validate_domain(dom) if dom is not None else None
        if kind == "log" and out["domain"] and out["domain"][0] <= 0:
            raise ValueError(f"{where}.domain must be positive on a log axis")
    return out


def _validate_color_by(raw, n, where):
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError(f"{where} must be an object")
    kind = raw.get("kind")
    if kind == "categorical":
        cats = raw.get("categories")
        if not isinstance(cats, list) or not cats or len(cats) > MAX_CATEGORIES:
            raise ValueError(f"{where}.categories must list 1..{MAX_CATEGORIES} labels")
        cats = [_bounded_str(c, allow_empty=False) for c in cats]
        vals = raw.get("values")
        if not isinstance(vals, list) or len(vals) != n:
            raise ValueError(f"{where}.values must have exactly {n} entries")
        cs = set(cats)
        for v in vals:
            if v is not None and v not in cs:
                raise ValueError(f"{where}: {v!r} is not one of its categories")
        colors = raw.get("colors")
        if colors is not None:
            if not isinstance(colors, dict) or any(
                    k not in cs or not isinstance(c, str) or not _HEX_RE.fullmatch(c)
                    for k, c in colors.items()):
                raise ValueError(f"{where}.colors must map a category to #rrggbb")
            colors = {k: c.lower() for k, c in colors.items()}
        return {"kind": "categorical", "categories": cats, "values": list(vals),
                "colors": colors, "label": _bounded_str(raw.get("label"))}
    if kind == "continuous":
        return {"kind": "continuous",
                "values": _num_or_none_list(raw.get("values"), n, f"{where}.values"),
                "colormap": _validate_colormap(raw.get("colormap")),
                "domain": _validate_domain(raw.get("domain")),
                "label": _bounded_str(raw.get("label"))}
    raise ValueError(f"{where}.kind must be 'categorical' or 'continuous'")


def _validate_text_list(raw, n, where):
    if raw is None:
        return None
    if not isinstance(raw, list) or len(raw) != n:
        raise ValueError(f"{where} must have exactly {n} entries")
    return [None if v is None else str(v)[:MAX_STR] for v in raw]


def _validate_color(raw, where):
    if raw is None:
        return None
    if not isinstance(raw, str) or not _HEX_RE.fullmatch(raw):
        raise ValueError(f"{where} must be #rrggbb")
    return raw.lower()


#: Which positional channels each mark takes, and which axis each lies on.
_MARK_CHANNELS = {
    "point":    (("x", "x"), ("y", "y")),
    "text":     (("x", "x"), ("y", "y")),
    "bar":      (("x", "x"), ("y", "y")),
    "rect":     (("x", "x"), ("y", "y"), ("x2", "x"), ("y2", "y")),
    "errorbar": (("x", "x"), ("y", "y"), ("y2", "y")),
}


def _validate_layer(raw, where, xs, ys, groups, budget):
    if not isinstance(raw, dict):
        raise ValueError(f"{where} must be an object")
    mark = raw.get("mark")
    if mark not in MARKS:
        raise ValueError(f"{where}.mark must be one of {MARKS}")
    out = {"mark": mark, "name": _bounded_str(raw.get("name")),
           "color": _validate_color(raw.get("color"), f"{where}.color")}
    op = raw.get("opacity")
    if op is not None:
        if not _is_finite(op) or not 0 <= op <= 1:
            raise ValueError(f"{where}.opacity must lie in [0, 1]")
        op = float(op)
    out["opacity"] = op
    scales = {"x": xs, "y": ys}

    if mark == "rule":
        for axis in ("x", "y"):
            vals = raw.get(axis)
            if vals is not None:
                if scales[axis]["scale"] == "band":
                    raise ValueError(f"{where}: a rule needs a numeric {axis} axis")
                if not isinstance(vals, list) or not vals or len(vals) > 100:
                    raise ValueError(f"{where}.{axis} must list 1..100 positions")
                out[axis] = _pos_list(vals, len(vals), f"{where}.{axis}", scales[axis])
        if "x" not in out and "y" not in out:
            raise ValueError(f"{where}: a rule needs x or y positions")
        out["dash"] = bool(raw.get("dash", False))
        out["labels"] = _validate_text_list(raw.get("labels"), len(out.get("x") or out.get("y")),
                                            f"{where}.labels")
        return out

    if mark in ("line", "area"):
        series = raw.get("series")
        if not isinstance(series, list) or not series or len(series) > MAX_SERIES:
            raise ValueError(f"{where}.series must list 1..{MAX_SERIES} series")
        out_series = []
        for i, s in enumerate(series):
            w = f"{where}.series[{i}]"
            if not isinstance(s, dict):
                raise ValueError(f"{w} must be an object")
            x = s.get("x")
            if not isinstance(x, list) or not x:
                raise ValueError(f"{w}.x must be a non-empty array")
            n = len(x)
            budget[0] += n
            item = {"name": _bounded_str(s.get("name")),
                    "x": _pos_list(x, n, f"{w}.x", xs),
                    "y": _pos_list(s.get("y"), n, f"{w}.y", ys),
                    "color": _validate_color(s.get("color"), f"{w}.color"),
                    "link": _validate_link(s.get("link"), f"{w}.link", groups)}
            if mark == "area":
                y2 = s.get("y2")
                item["y2"] = _pos_list(y2, n, f"{w}.y2", ys) if y2 is not None else None
            out_series.append(item)
        out["series"] = out_series
        out["dash"] = bool(raw.get("dash", False))
        return out

    chans = _MARK_CHANNELS[mark]
    first = raw.get(chans[0][0])
    if not isinstance(first, list) or not first:
        raise ValueError(f"{where}.{chans[0][0]} must be a non-empty array")
    n = len(first)
    budget[0] += n
    for ch, axis in chans:
        val = raw.get(ch)
        if val is None and ch in ("x2", "y2"):
            if mark == "rect" and scales[axis]["scale"] != "band":
                raise ValueError(f"{where}: a rect on a numeric {axis} axis needs {ch}")
            if mark == "errorbar":
                raise ValueError(f"{where}: an errorbar needs y (low) and y2 (high)")
            out[ch] = None
            continue
        out[ch] = _pos_list(val, n, f"{where}.{ch}", scales[axis])
    if mark == "bar":
        base = raw.get("base")
        out["base"] = _num_or_none_list(base, n, f"{where}.base") if base is not None else None
        orient = raw.get("orientation", "vertical")
        if orient not in ("vertical", "horizontal"):
            raise ValueError(f"{where}.orientation must be vertical or horizontal")
        out["orientation"] = orient
        cat_axis = "x" if orient == "vertical" else "y"
        if scales[cat_axis]["scale"] != "band":
            # One width for every bar, or one per bar (unequal histogram
            # bins).
            w = raw.get("width")
            if isinstance(w, list):
                if len(w) != n or not all(_is_finite(v) and v > 0 for v in w):
                    raise ValueError(f"{where}.width as a list needs one positive width per bar")
                out["width"] = [float(v) for v in w]
            else:
                if not _is_finite(w) or w <= 0:
                    raise ValueError(f"{where}: bars on a numeric {cat_axis} axis need a "
                                     f"positive `width` in data units (e.g. a histogram bin), "
                                     f"or a list with one per bar")
                out["width"] = float(w)
        dodge = raw.get("dodge")
        if dodge is not None:
            if (not isinstance(dodge, dict) or not isinstance(dodge.get("n"), int)
                    or not 1 <= dodge["n"] <= 20 or not isinstance(dodge.get("index"), int)
                    or not 0 <= dodge["index"] < dodge["n"]):
                raise ValueError(f"{where}.dodge must be {{'index': i, 'n': k}} with 0 <= i < k <= 20")
            dodge = {"index": dodge["index"], "n": dodge["n"]}
        out["dodge"] = dodge
    if mark == "text":
        out["text"] = _validate_text_list(raw.get("text"), n, f"{where}.text")
        if out["text"] is None:
            raise ValueError(f"{where}.text is required for a text mark")
    if mark == "point":
        size = raw.get("size")
        if isinstance(size, list):
            size = _num_or_none_list(size, n, f"{where}.size")
            if any(v is not None and not 0 <= v <= 30 for v in size):
                raise ValueError(f"{where}.size radii must lie in [0, 30] px")
        elif size is not None:
            if not _is_finite(size) or not 0 < size <= 30:
                raise ValueError(f"{where}.size must be a radius in (0, 30] px")
            size = float(size)
        out["size"] = size
        out["shape"] = raw.get("shape", "circle") if raw.get("shape") in (None, "circle", "square") \
            else None
        if out["shape"] is None:
            raise ValueError(f"{where}.shape must be 'circle' or 'square'")
    out["color_by"] = _validate_color_by(raw.get("color_by"), n, f"{where}.color_by")
    out["tooltip"] = _validate_text_list(raw.get("tooltip"), n, f"{where}.tooltip")
    out["links"] = _validate_links(raw.get("links"), n, f"{where}.links", groups)
    return out


def _validate_panel(raw, where, groups, budget):
    if not isinstance(raw, dict):
        raise ValueError(f"{where} must be an object")
    xs = _validate_scale(raw.get("x"), f"{where}.x")
    ys = _validate_scale(raw.get("y"), f"{where}.y")
    layers = raw.get("layers")
    if not isinstance(layers, list) or not layers or len(layers) > MAX_LAYERS:
        raise ValueError(f"{where}.layers must list 1..{MAX_LAYERS} layers")
    return {"title": _bounded_str(raw.get("title")), "x": xs, "y": ys,
            "layers": [_validate_layer(l, f"{where}.layers[{i}]", xs, ys, groups, budget)
                       for i, l in enumerate(layers)]}


def _validate_composed_chart(raw: dict, groups: dict) -> dict:
    panels = raw.get("panels")
    if panels is None and "layers" in raw:
        # The single-panel shorthand: x, y and layers at the top level.
        panels = [{"x": raw.get("x"), "y": raw.get("y"), "layers": raw.get("layers")}]
    if not isinstance(panels, list) or not panels or len(panels) > MAX_PANELS:
        raise ValueError(f"composed_chart needs `layers` (one panel) or `panels` "
                         f"(1..{MAX_PANELS}), each with x, y and layers")
    budget = [0]
    out_panels = [_validate_panel(p, f"panels[{i}]", groups, budget)
                  for i, p in enumerate(panels)]
    if budget[0] > MAX_MARK_DATA:
        raise ValueError(f"a composed_chart holds at most {MAX_MARK_DATA} data in total")
    columns = raw.get("columns", min(len(out_panels), 2))
    if not isinstance(columns, int) or isinstance(columns, bool) or not 1 <= columns <= 4:
        raise ValueError("columns must be 1..4")
    legend_links = raw.get("legend_links")
    if legend_links is not None:
        if not isinstance(legend_links, dict) or len(legend_links) > MAX_CATEGORIES:
            raise ValueError("legend_links must map a legend label to a link")
        legend_links = {str(k)[:MAX_STR]: _validate_link(v, f"legend_links[{k!r}]", groups)
                        for k, v in legend_links.items()}
    return {"panels": out_panels, "columns": columns, "legend_links": legend_links}


def _validate_image_map(raw: dict, groups: dict) -> dict:
    image = raw.get("image")
    if not isinstance(image, str) or not _IMAGE_RE.fullmatch(image):
        raise ValueError("image must be the run-directory-relative path of the PNG "
                         "save_clickable_figure wrote (e.g. 'plot.png')")
    w, h = raw.get("width"), raw.get("height")
    for v, name in ((w, "width"), (h, "height")):
        if isinstance(v, bool) or not isinstance(v, int) or not 1 <= v <= MAX_IMAGE_SIDE:
            raise ValueError(f"{name} must be the image's pixel {name}, 1..{MAX_IMAGE_SIDE}")
    regions = raw.get("regions")
    if not isinstance(regions, list) or not regions or len(regions) > MAX_REGIONS:
        raise ValueError(f"regions must list 1..{MAX_REGIONS} regions")
    out = []
    for i, r in enumerate(regions):
        where = f"regions[{i}]"
        if not isinstance(r, dict):
            raise ValueError(f"{where} must be an object")
        shape = r.get("shape")
        item = {"shape": shape}
        if shape == "rect":
            box = r.get("box")
            if (not isinstance(box, list) or len(box) != 4 or not all(_is_finite(v) for v in box)
                    or not (box[0] <= box[2] and box[1] <= box[3])):
                raise ValueError(f"{where}.box must be [x0, y0, x1, y1] in image pixels")
            item["box"] = [float(v) for v in box]
        elif shape == "circle":
            c = r.get("center")
            rad = r.get("r")
            if (not isinstance(c, list) or len(c) != 2 or not all(_is_finite(v) for v in c)
                    or not _is_finite(rad) or rad <= 0):
                raise ValueError(f"{where} needs center [x, y] and r > 0 in image pixels")
            item["center"] = [float(c[0]), float(c[1])]
            item["r"] = float(rad)
        elif shape in ("polygon", "polyline"):
            pts = r.get("points")
            if (not isinstance(pts, list) or len(pts) < 2 or len(pts) > 5000
                    or not all(isinstance(p, list) and len(p) == 2
                               and all(_is_finite(v) for v in p) for p in pts)):
                raise ValueError(f"{where}.points must be 2..5000 [x, y] image pixels")
            item["points"] = [[float(p[0]), float(p[1])] for p in pts]
        else:
            raise ValueError(f"{where}.shape must be rect, circle, polygon or polyline")
        item["link"] = _validate_link(r.get("link"), f"{where}.link", groups)
        tip = r.get("tooltip")
        item["tooltip"] = None if tip is None else str(tip)[:MAX_STR * 2]
        if item["link"] is None and item["tooltip"] is None:
            raise ValueError(f"{where} needs a link, a tooltip or both")
        out.append(item)
    return {"image": image, "width": w, "height": h, "regions": out,
            "alt": _bounded_str(raw.get("alt"))}
