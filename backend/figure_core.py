"""Figure schema, part 1: versions, bounds, colormaps and the primitive
checks every figure type shares. Re-exported by backend/figure_schema.py,
the module everything else imports."""

from __future__ import annotations

import re

SCHEMA_VERSION = 1


#: Matches frontend/js/colors.js's GENE_COLORMAPS ids exactly — the renderer
#: samples GENE_CMAP, the app's own existing LUT table, never a per-figure
#: palette the model invents. New maps require the SAME id added there.
COLORMAPS = ("viridis", "plasma", "inferno", "magma", "cividis")
#: The app's one diverging map (colors.js `icefire`, the Niche Enrichment
#: heatmap's), for signed values such as a z-score or a log2 enrichment.
#: Centred on 0 unless the spec gives a `domain`.
DIVERGING_COLORMAPS = ("icefire",)
ALL_COLORMAPS = COLORMAPS + DIVERGING_COLORMAPS

COLOR_LAYER_KINDS = ("categorical", "continuous")
TOOLTIP_FIELD_KINDS = ("categorical", "continuous", "text")

#: Bounds on untrusted model output. Generous for a published SUMMARY figure
#: (a selection, a plugin result) and far below what would make a browser
#: tab struggle — this is not a replica of the whole dataset, the main
#: viewer already does that job.
MAX_POINTS = 50_000
MAX_COLOR_LAYERS = 8
MAX_TOOLTIP_FIELDS = 8
MAX_CATEGORIES = 64
MAX_STR = 200
#: Non-spatial charts are summaries a person reads label by label; past
#: these sizes they stop being readable long before the browser struggles.
MAX_AXIS = 150                 # heatmap / dot-plot rows, and columns
MAX_BARS = 500
MAX_CHART_POINTS = 20_000      # a volcano over every gene of a panel
#: Links (see "Links to the Cell View" below).
MAX_LINK_VALUES = 64
MAX_CELL_GROUPS = 256
MAX_GROUP_CELLS_TOTAL = 1_000_000
#: Ceiling on the saved JSON file itself — coordinates + several color/
#: tooltip layers at MAX_POINTS can add up; this is the second, absolute
#: bound past which a spec is refused regardless of what the per-field
#: checks above already allowed through.
MAX_FILE_BYTES = 8 * 1024 * 1024

_HEX_RE = re.compile(r"^#[0-9a-fA-F]{6}$")
_ID_RE = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
#: A categorical field name as the dataset's meta.json spells it
#: (`cell_type_idx`, `cat_niche_medium`, `section_idx`, ...).
_FIELD_RE = re.compile(r"^[A-Za-z0-9_.:-]{1,128}$")


def _is_number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _is_finite(v) -> bool:
    # NaN and +-inf are numbers to Python but not to JSON: json.dump writes
    # them as NaN/Infinity, which the browser's JSON.parse refuses, and the
    # whole figure would then render as "malformed".
    return _is_number(v) and v == v and v not in (float("inf"), float("-inf"))


def _bounded_str(v, max_len=MAX_STR, allow_empty=True):
    if v is None:
        return None
    if not isinstance(v, str):
        raise ValueError("expected a string")
    v = v[:max_len]
    if not allow_empty and not v.strip():
        raise ValueError("expected a non-empty string")
    return v


def _validate_labels(raw, where: str, max_n: int, unique=True) -> list:
    if not isinstance(raw, list) or not raw or len(raw) > max_n:
        raise ValueError(f"{where} must list 1..{max_n} labels")
    out = []
    for v in raw:
        if not isinstance(v, str):
            raise ValueError(f"{where} must contain only strings")
        out.append(v[:MAX_STR])
    if unique and len(set(out)) != len(out):
        raise ValueError(f"{where} must be unique")
    return out


def _validate_matrix(raw, n_rows: int, n_cols: int, where: str, lo=None, hi=None):
    if not isinstance(raw, list) or len(raw) != n_rows:
        raise ValueError(f"{where} must have one row per entry of rows ({n_rows})")
    out = []
    for r, row in enumerate(raw):
        if not isinstance(row, list) or len(row) != n_cols:
            raise ValueError(f"{where}[{r}] must have one value per column ({n_cols})")
        clean = []
        for v in row:
            if v is None:
                clean.append(None)
                continue
            if not _is_number(v):
                raise ValueError(f"{where} must contain only finite numbers or null")
            if not _is_finite(v):
                clean.append(None)            # NaN/inf: no value, like null
                continue
            v = float(v)
            if (lo is not None and v < lo) or (hi is not None and v > hi):
                raise ValueError(f"{where} values must lie in [{lo}, {hi}]")
            clean.append(v)
        out.append(clean)
    return out


def _validate_colormap(raw, default="viridis") -> str:
    if raw is None:
        return default
    if raw not in ALL_COLORMAPS:
        raise ValueError(f"colormap must be one of {ALL_COLORMAPS}")
    return raw


def _validate_domain(raw):
    if raw is None:
        return None
    if (not isinstance(raw, list) or len(raw) != 2
            or not all(_is_number(v) for v in raw) or not raw[0] < raw[1]):
        raise ValueError("domain must be [min, max] with min < max")
    return [float(raw[0]), float(raw[1])]
