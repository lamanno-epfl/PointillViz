"""
Parsing / normalization of user-supplied categorical colors carried in .obs
columns (e.g. `cell_type_color` beside `cell_type`).

Everything here is pure Python + a static table: the conversion backend must
never depend on browser colour parsing, so the accepted syntaxes are spelled
out explicitly rather than delegated to a DOM.

Canonical output is always lowercase `#rrggbb`. That is the ONLY form the
frontend's own `hexToRgb()` (frontend/js/colors.js) understands — it slices
fixed 2-char pairs out of a 6-digit string — so normalizing here means an
imported colour needs no special handling anywhere downstream.
"""

from __future__ import annotations

import re

# The 148 CSS Color Module Level 4 named colours. Embedded rather than pulled
# from matplotlib so conversion has no extra dependency and gives byte-identical
# results on every machine.
CSS_NAMED_COLORS: dict[str, str] = {
    "aliceblue": "#f0f8ff", "antiquewhite": "#faebd7", "aqua": "#00ffff",
    "aquamarine": "#7fffd4", "azure": "#f0ffff", "beige": "#f5f5dc",
    "bisque": "#ffe4c4", "black": "#000000", "blanchedalmond": "#ffebcd",
    "blue": "#0000ff", "blueviolet": "#8a2be2", "brown": "#a52a2a",
    "burlywood": "#deb887", "cadetblue": "#5f9ea0", "chartreuse": "#7fff00",
    "chocolate": "#d2691e", "coral": "#ff7f50", "cornflowerblue": "#6495ed",
    "cornsilk": "#fff8dc", "crimson": "#dc143c", "cyan": "#00ffff",
    "darkblue": "#00008b", "darkcyan": "#008b8b", "darkgoldenrod": "#b8860b",
    "darkgray": "#a9a9a9", "darkgreen": "#006400", "darkgrey": "#a9a9a9",
    "darkkhaki": "#bdb76b", "darkmagenta": "#8b008b", "darkolivegreen": "#556b2f",
    "darkorange": "#ff8c00", "darkorchid": "#9932cc", "darkred": "#8b0000",
    "darksalmon": "#e9967a", "darkseagreen": "#8fbc8f", "darkslateblue": "#483d8b",
    "darkslategray": "#2f4f4f", "darkslategrey": "#2f4f4f", "darkturquoise": "#00ced1",
    "darkviolet": "#9400d3", "deeppink": "#ff1493", "deepskyblue": "#00bfff",
    "dimgray": "#696969", "dimgrey": "#696969", "dodgerblue": "#1e90ff",
    "firebrick": "#b22222", "floralwhite": "#fffaf0", "forestgreen": "#228b22",
    "fuchsia": "#ff00ff", "gainsboro": "#dcdcdc", "ghostwhite": "#f8f8ff",
    "gold": "#ffd700", "goldenrod": "#daa520", "gray": "#808080",
    "green": "#008000", "greenyellow": "#adff2f", "grey": "#808080",
    "honeydew": "#f0fff0", "hotpink": "#ff69b4", "indianred": "#cd5c5c",
    "indigo": "#4b0082", "ivory": "#fffff0", "khaki": "#f0e68c",
    "lavender": "#e6e6fa", "lavenderblush": "#fff0f5", "lawngreen": "#7cfc00",
    "lemonchiffon": "#fffacd", "lightblue": "#add8e6", "lightcoral": "#f08080",
    "lightcyan": "#e0ffff", "lightgoldenrodyellow": "#fafad2", "lightgray": "#d3d3d3",
    "lightgreen": "#90ee90", "lightgrey": "#d3d3d3", "lightpink": "#ffb6c1",
    "lightsalmon": "#ffa07a", "lightseagreen": "#20b2aa", "lightskyblue": "#87cefa",
    "lightslategray": "#778899", "lightslategrey": "#778899", "lightsteelblue": "#b0c4de",
    "lightyellow": "#ffffe0", "lime": "#00ff00", "limegreen": "#32cd32",
    "linen": "#faf0e6", "magenta": "#ff00ff", "maroon": "#800000",
    "mediumaquamarine": "#66cdaa", "mediumblue": "#0000cd", "mediumorchid": "#ba55d3",
    "mediumpurple": "#9370db", "mediumseagreen": "#3cb371", "mediumslateblue": "#7b68ee",
    "mediumspringgreen": "#00fa9a", "mediumturquoise": "#48d1cc", "mediumvioletred": "#c71585",
    "midnightblue": "#191970", "mintcream": "#f5fffa", "mistyrose": "#ffe4e1",
    "moccasin": "#ffe4b5", "navajowhite": "#ffdead", "navy": "#000080",
    "oldlace": "#fdf5e6", "olive": "#808000", "olivedrab": "#6b8e23",
    "orange": "#ffa500", "orangered": "#ff4500", "orchid": "#da70d6",
    "palegoldenrod": "#eee8aa", "palegreen": "#98fb98", "paleturquoise": "#afeeee",
    "palevioletred": "#db7093", "papayawhip": "#ffefd5", "peachpuff": "#ffdab9",
    "peru": "#cd853f", "pink": "#ffc0cb", "plum": "#dda0dd",
    "powderblue": "#b0e0e6", "purple": "#800080", "rebeccapurple": "#663399",
    "red": "#ff0000", "rosybrown": "#bc8f8f", "royalblue": "#4169e1",
    "saddlebrown": "#8b4513", "salmon": "#fa8072", "sandybrown": "#f4a460",
    "seagreen": "#2e8b57", "seashell": "#fff5ee", "sienna": "#a0522d",
    "silver": "#c0c0c0", "skyblue": "#87ceeb", "slateblue": "#6a5acd",
    "slategray": "#708090", "slategrey": "#708090", "snow": "#fffafa",
    "springgreen": "#00ff7f", "steelblue": "#4682b4", "tan": "#d2b48c",
    "teal": "#008080", "thistle": "#d8bfd8", "tomato": "#ff6347",
    "turquoise": "#40e0d0", "violet": "#ee82ee", "wheat": "#f5deb3",
    "white": "#ffffff", "whitesmoke": "#f5f5f5", "yellow": "#ffff00",
    "yellowgreen": "#9acd32",
}

_HEX_RE = re.compile(r"^#?([0-9a-fA-F]{3,8})$")
_RGB_RE = re.compile(
    r"^rgba?\(\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)"
    r"(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$",
    re.IGNORECASE,
)


def _clamp_channel(v: float) -> int:
    return max(0, min(255, int(round(v))))


def _channel_from_token(tok: str) -> float | None:
    tok = tok.strip()
    try:
        if tok.endswith("%"):
            return float(tok[:-1]) * 255.0 / 100.0
        return float(tok)
    except ValueError:
        return None


def normalize_color(value) -> str | None:
    """
    Return canonical lowercase ``#rrggbb``, or None when `value` is missing or
    is not a colour we accept.

    Accepted: ``#rgb``, ``#rrggbb``, ``#rrggbbaa`` (alpha dropped — the viewer
    carries opacity separately, so keeping it would be misleading), the same
    three without the leading ``#``, ``rgb()``/``rgba()`` with numeric or
    percentage channels, and CSS named colours.

    Empty strings, None, NaN and anything unparseable are all "missing"; this
    function never raises, so a stray value in one row can't fail an import.
    """
    if value is None:
        return None
    # NaN (float or numpy) — the canonical "missing" marker in a pandas column.
    if isinstance(value, float) and value != value:
        return None
    s = str(value).strip()
    if not s or s.lower() in {"nan", "none", "null", "na", "<na>"}:
        return None

    named = CSS_NAMED_COLORS.get(s.lower())
    if named:
        return named

    m = _HEX_RE.match(s)
    if m:
        h = m.group(1).lower()
        if len(h) == 3:
            return "#" + "".join(c * 2 for c in h)
        if len(h) == 4:              # #rgba — drop alpha
            return "#" + "".join(c * 2 for c in h[:3])
        if len(h) == 6:
            return "#" + h
        if len(h) == 8:              # #rrggbbaa — drop alpha
            return "#" + h[:6]
        return None                  # 5/7 hex digits is not a colour

    m = _RGB_RE.match(s)
    if m:
        chans = [_channel_from_token(t) for t in m.groups()[:3]]
        if any(c is None for c in chans):
            return None
        return "#{:02x}{:02x}{:02x}".format(*(_clamp_channel(c) for c in chans))

    return None


def is_blank(value) -> bool:
    """
    True for values that mean "no colour recorded" rather than "bad colour":
    None, NaN, empty/whitespace strings and the usual null spellings.

    Kept separate from "invalid" so the wizard's validation summary can report
    *unparseable* values honestly — a column of mostly-empty strings should not
    be presented to the user as hundreds of malformed colours.
    """
    if value is None:
        return True
    if isinstance(value, float) and value != value:
        return True
    s = str(value).strip()
    return not s or s.lower() in {"nan", "none", "null", "na", "<na>"}


def normalize_unique(values) -> dict:
    """
    Map every DISTINCT raw value to its normalized colour (or None).

    Normalizing per unique value rather than per row is what keeps this cheap
    on a multi-million-row column: a colour column has at most a few hundred
    distinct strings no matter how many cells carry them.
    """
    return {v: normalize_color(v) for v in values}


_BARE_HEX_RE = re.compile(r"^[0-9a-fA-F]+$")


def _offers_as_color(value) -> bool:
    """
    Does this value argue that its column holds colours? `normalize_color`,
    minus the bare codes a label column is full of: with no leading ``#``, a
    value of 3 or 4 hex digits (F11, C07, ABCD) or of decimal digits only
    (123, 112233) is an id, however valid it would be as a colour. ``#F11``,
    ``FF0000``, ``rgb(...)`` and named colours still count.
    """
    s = str(value).strip()
    if _BARE_HEX_RE.match(s) and (len(s) in (3, 4) or s.isdigit()):
        return False
    return normalize_color(value) is not None


def looks_like_color_column(values, *, min_valid_ratio: float = 0.8) -> bool:
    """
    True when a sample of non-missing values is overwhelmingly colour-like.

    Used only to decide which .obs columns to OFFER as colour columns in the
    wizard, so it is deliberately strict: a column of arbitrary strings that
    happens to contain the word "red" should not be suggested, and neither
    should niche_fine (F00, F11, ...) or niche_coarse (C00, ...), whose codes
    happen to be valid hex (see _offers_as_color). A column the user chooses
    is read by normalize_color, which still accepts them.
    """
    vals = [v for v in values if normalize_color(v) is not None or str(v).strip() != ""]
    if not vals:
        return False
    ok = sum(1 for v in vals if _offers_as_color(v))
    return (ok / len(vals)) >= min_valid_ratio
