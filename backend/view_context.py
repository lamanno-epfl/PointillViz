"""The assistant's view of the viewer — one schema, validated, for any runtime.

`frontend/js/viewContext.js` builds this shape from `VIEWER`/`TABS`/
`PANEL_REGISTRY`/`ATLAS`/`POLYGON` at the moment a chat message is sent, and it
arrives here as `context["view_context"]` in the same POST body
`context["selection"]` already travels in (see `backend/agent.py::Session.send`).
It is BROWSER INPUT and is treated exactly like `_bind_selection` treats a
selection: validated against a fixed shape, every string and array bounded,
and dropped whole — never partially trusted — on any violation. There is no
second, looser code path for a "mostly valid" object.

What this module does NOT do: decide whether an atlas selection's composition
is still current. That check needs the STORED selection artifact (written
by `Session._bind_selection`), not the view_context alone, and lives there —
see `backend/atlas.fingerprint_composition` and the docstring on
`_bind_selection`'s atlas branch.

Two representations leave here:

  `validate(raw, run_dir)`   the FULL structured object, written verbatim to
                             `<run_dir>/view_context.json` and readable in full
                             through the `get_view_context` tool
                             (`backend/agent_tools.py`) — camera, panel list,
                             atlas composition, all of it.

  `summarize(vc)`            one compact, human-readable line spliced into the
                             prompt the way the existing dataset/selection
                             lines already are (`Session._prompt`). Never the
                             raw camera numbers, never the panel list, never
                             the atlas composition array, never a screenshot's
                             bytes — those stay artifact-only.
"""

from __future__ import annotations

import os

#: Bumped whenever a field is added, renamed or reinterpreted. `validate`
#: refuses anything else outright — a stale frontend bundle sending an old
#: shape is exactly the case a silent partial-accept would get wrong.
SCHEMA_VERSION = 1

_GEOMETRY_MODES = ("spatial", "embedding")
_SELECTION_SOURCES = ("lasso", "slab")
_PANEL_STATES = ("docked", "floating", "minimized", "hidden")
_ROTATIONS_2D = (0, 90, 180, 270)

#: Ceilings on untrusted browser input. Generous for anything this app's own
#: UI would ever produce, tight enough that a hand-crafted payload cannot turn
#: this into an unbounded-memory or unbounded-prompt attack.
MAX_STR = 300
MAX_ID_STR = 200
MAX_PANELS = 200
MAX_ATLAS_SECTIONS = 4096
MAX_SECTION_VISIBILITY = 4096
MAX_MULTI_GENE_SLOTS = 3

#: Where a screenshot ref must live, relative to the run directory — see
#: `Session._bind_screenshot`. Matched against the value the browser echoes
#: back in `view_context.screenshot.ref`; a value outside this shape (or that
#: does not resolve to a real file under `run_dir`) is dropped, not trusted.
import re as _re                                                  # noqa: E402
_SCREENSHOT_REF_RE = _re.compile(r"^screenshots/[A-Za-z0-9._-]{1,120}\.png$")

#: The charset a section_id is allowed to use. Deliberately the same shape
#: `backend.convert._safe_name` produces (so a real dataset's ids always
#: match), but REJECTING rather than sanitizing: a fingerprint computed over a
#: silently-rewritten id would no longer match what the browser hashed.
_SECTION_ID_RE = _re.compile(r"^[A-Za-z0-9_.-]{1,200}$")


def _is_number(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _bounded_str(v, max_len=MAX_STR):
    if not isinstance(v, str):
        return None
    v = v.strip()
    return v[:max_len] if v else None


def _validate_camera(raw) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("camera")
    target = raw.get("target")
    if not isinstance(target, list) or not (1 <= len(target) <= 3) or \
            not all(_is_number(x) for x in target):
        raise ValueError("camera.target")
    zoom = raw.get("zoom")
    if not _is_number(zoom):
        raise ValueError("camera.zoom")
    rot_orbit = raw.get("rotation_orbit")
    rot_x = raw.get("rotation_x")
    if rot_orbit is not None and not _is_number(rot_orbit):
        raise ValueError("camera.rotation_orbit")
    if rot_x is not None and not _is_number(rot_x):
        raise ValueError("camera.rotation_x")
    rot_2d = raw.get("rotation_2d", 0)
    if rot_2d not in _ROTATIONS_2D:
        raise ValueError("camera.rotation_2d")
    return {
        "target": [float(x) for x in target],
        "zoom": float(zoom),
        "rotation_orbit": None if rot_orbit is None else float(rot_orbit),
        "rotation_x": None if rot_x is None else float(rot_x),
        "rotation_2d": int(rot_2d),
    }


def _validate_paint(raw) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("paint")
    return {
        "tab_id": _bounded_str(raw.get("tab_id"), MAX_ID_STR),
        "description": _bounded_str(raw.get("description")) or "No colouring",
    }


def _validate_gene(raw) -> dict:
    if raw is None:
        return {"active": None, "multi_gene": None}
    if not isinstance(raw, dict):
        raise ValueError("gene")
    multi = raw.get("multi_gene")
    multi_out = None
    if multi is not None:
        if not isinstance(multi, dict):
            raise ValueError("gene.multi_gene")
        slots = multi.get("slots")
        if slots is not None:
            if not isinstance(slots, list) or len(slots) > MAX_MULTI_GENE_SLOTS:
                raise ValueError("gene.multi_gene.slots")
            slots = [_bounded_str(s, MAX_ID_STR) for s in slots]
        multi_out = {"active": bool(multi.get("active")), "slots": slots or []}
    return {"active": _bounded_str(raw.get("active"), MAX_ID_STR),
            "multi_gene": multi_out}


def _validate_landscape(raw):
    if raw is None:
        return None
    if not isinstance(raw, dict) or not raw.get("active"):
        return None
    mult = raw.get("multiplier")
    return {
        "active": True,
        "gene": _bounded_str(raw.get("gene"), MAX_ID_STR),
        "mode": _bounded_str(raw.get("mode"), 40) or "",
        "multiplier": float(mult) if _is_number(mult) else None,
    }


def _validate_sections(raw) -> dict:
    if not isinstance(raw, dict):
        raise ValueError("sections")
    vis = raw.get("visibility")
    vis_out = None
    if vis is not None:
        if not isinstance(vis, list) or len(vis) > MAX_SECTION_VISIBILITY:
            raise ValueError("sections.visibility")
        vis_out = [1 if bool(v) else 0 for v in vis]
    focus = raw.get("focus")
    if focus is not None and (isinstance(focus, bool) or not isinstance(focus, int)):
        raise ValueError("sections.focus")
    return {"visibility": vis_out, "focus": focus}


def _validate_panels(raw) -> list:
    if raw is None:
        return []
    if not isinstance(raw, list) or len(raw) > MAX_PANELS:
        raise ValueError("panels")
    out = []
    for entry in raw:
        if not isinstance(entry, dict):
            raise ValueError("panels[]")
        state = entry.get("state")
        if state not in _PANEL_STATES:
            raise ValueError("panels[].state")
        pid = _bounded_str(entry.get("id"), MAX_ID_STR)
        if not pid:
            raise ValueError("panels[].id")
        out.append({
            "id": pid,
            "title": _bounded_str(entry.get("title"), MAX_ID_STR) or pid,
            "category": _bounded_str(entry.get("category"), 60) or "",
            "state": state,
        })
    return out


def validate_composition_list(comp) -> list:
    """One atlas composition array — `[{section_id, count, offset_x, offset_y}, ...]`
    — bounded and shape-checked. Raises ValueError (never returns a partial
    list) on anything malformed.

    Shared by `view_context.atlas.composition` (this module) and a bound
    atlas SELECTION's own composition (`agent.Session._bind_selection`'s
    atlas branch) — the two must accept exactly the same shape, since a
    selection's composition is fingerprinted against a view_context's with
    `atlas.fingerprint_composition`.
    """
    if not isinstance(comp, list) or not comp or len(comp) > MAX_ATLAS_SECTIONS:
        raise ValueError("composition")
    out = []
    for entry in comp:
        if not isinstance(entry, dict):
            raise ValueError("composition[]")
        sid = entry.get("section_id")
        if not isinstance(sid, str) or not _SECTION_ID_RE.match(sid):
            raise ValueError("composition[].section_id")
        count = entry.get("count")
        if isinstance(count, bool) or not isinstance(count, int) or count < 0:
            raise ValueError("composition[].count")
        ox, oy = entry.get("offset_x"), entry.get("offset_y")
        if not _is_number(ox) or not _is_number(oy):
            raise ValueError("composition[].offset")
        out.append({"section_id": sid, "count": count,
                    "offset_x": float(ox), "offset_y": float(oy)})
    return out


def _validate_atlas(raw):
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("atlas")
    if not raw.get("active"):
        return {"active": False, "composition": None,
                "composition_version": None, "fingerprint": None}
    out_comp = validate_composition_list(raw.get("composition"))
    version = raw.get("composition_version")
    if isinstance(version, bool) or not isinstance(version, int):
        raise ValueError("atlas.composition_version")
    fp = raw.get("fingerprint")
    if not isinstance(fp, str) or not fp.startswith("sha256:") or len(fp) > 80:
        raise ValueError("atlas.fingerprint")
    return {"active": True, "composition": out_comp,
            "composition_version": version, "fingerprint": fp}


def _validate_screenshot(raw, run_dir):
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise ValueError("screenshot")
    ref = raw.get("ref")
    if not isinstance(ref, str) or not _SCREENSHOT_REF_RE.match(ref):
        raise ValueError("screenshot.ref")
    # The ref must resolve to a REAL file already written under this
    # session's run directory by the screenshot upload route — the browser
    # names a ref it was given, it does not get to invent one. Symlink-safe
    # the same way `agent.artifact_path` is: realpath, then prove containment.
    root = os.path.realpath(run_dir)
    path = os.path.realpath(os.path.join(root, ref))
    if not path.startswith(root + os.sep) or not os.path.isfile(path):
        return None          # silently dropped, not a hard validation failure
    w, h = raw.get("width"), raw.get("height")
    ts = raw.get("captured_at")
    return {
        "ref": ref,
        "width": int(w) if isinstance(w, int) and not isinstance(w, bool) else None,
        "height": int(h) if isinstance(h, int) and not isinstance(h, bool) else None,
        "captured_at": float(ts) if _is_number(ts) else None,
    }


def validate(raw: dict, run_dir: str) -> dict | None:
    """The full `view_context`, or None when `raw` is not a usable one.

    Mirrors `Session._bind_selection`'s policy exactly: an invalid shape is
    DROPPED WHOLE, never partially accepted, and never raises past this
    function — a caller that cannot make sense of the browser's state answers
    "unknown" rather than guessing at half of it.
    """
    if not isinstance(raw, dict):
        return None
    if raw.get("schema_version") != SCHEMA_VERSION:
        return None
    try:
        geometry_mode = raw.get("geometry_mode")
        if geometry_mode not in _GEOMETRY_MODES:
            raise ValueError("geometry_mode")
        captured_at = raw.get("captured_at")
        out = {
            "schema_version": SCHEMA_VERSION,
            "dataset": _bounded_str(raw.get("dataset"), MAX_ID_STR),
            "captured_at": float(captured_at) if _is_number(captured_at) else None,
            "geometry_mode": geometry_mode,
            "view3D": bool(raw.get("view3D")),
            "camera": _validate_camera(raw.get("camera")),
            "active_tab": _bounded_str(raw.get("active_tab"), MAX_ID_STR),
            "paint": _validate_paint(raw.get("paint")),
            "gene": _validate_gene(raw.get("gene")),
            "landscape": _validate_landscape(raw.get("landscape")),
            "sections": _validate_sections(raw.get("sections")),
            "panels": _validate_panels(raw.get("panels")),
            "atlas": _validate_atlas(raw.get("atlas")),
            # Rebuilt by the caller from the AUTHORITATIVE bound selection
            # after `_bind_selection` runs — never trusted from the browser's
            # own claim, which could drift from what was actually bound.
            "selection_summary": None,
            "screenshot": _validate_screenshot(raw.get("screenshot"), run_dir),
        }
    except ValueError:
        return None
    return out


def _panel_summary(panels: list) -> str:
    by_state: dict[str, list] = {}
    for p in panels:
        if p["category"] == "hud":
            continue
        by_state.setdefault(p["state"], []).append(p["title"])
    if not by_state:
        return ""
    order = ["docked", "floating", "minimized"]
    bits = []
    for state in order:
        names = by_state.get(state)
        if names:
            bits.append(f"{', '.join(names[:6])} {state}"
                        + (f" (+{len(names) - 6} more)" if len(names) > 6 else ""))
    return "; ".join(bits)


def section_name(position: int, composition: list = None):
    """How to call a section the viewer numbers: its id on an atlas, where the
    number is only a position among the sections loaded; otherwise the number."""
    if composition and 0 <= position < len(composition):
        return composition[position]["section_id"]
    return position


def _section_summary(sections: dict, composition: list = None) -> str:
    vis = sections.get("visibility")
    focus = sections.get("focus")
    if focus is not None:
        return f"section {section_name(focus, composition)} isolated"
    if vis is None:
        return ""
    total = len(vis)
    shown = sum(vis)
    if total <= 1 or shown == total:
        return ""
    return f"{shown} of {total} sections visible"


def summarize(vc: dict) -> str:
    """One prompt-safe sentence — never the raw camera/panel/atlas arrays."""
    if not vc:
        return ""
    bits = []
    geo = "3D" if vc["view3D"] else "2D"
    bits.append(f"{geo} {vc['geometry_mode']} view, zoom {vc['camera']['zoom']:.1f}")
    if vc.get("active_tab"):
        bits.append(f"'{vc['active_tab']}' tab active")
    paint_desc = (vc.get("paint") or {}).get("description")
    if paint_desc and paint_desc != "No colouring":
        bits.append(f"coloured by {paint_desc}")
    gene = (vc.get("gene") or {}).get("active")
    if gene:
        bits.append(f"gene '{gene}'")
    landscape = vc.get("landscape")
    if landscape and landscape.get("active"):
        g = landscape.get("gene")
        bits.append(f"Expression Landscape active" + (f" ({g})" if g else ""))
    sec = _section_summary(vc.get("sections") or {}, (vc.get("atlas") or {}).get("composition"))
    if sec:
        bits.append(sec)
    panels = _panel_summary(vc.get("panels") or [])
    if panels:
        bits.append(f"panels: {panels}")
    atlas = vc.get("atlas")
    if atlas and atlas.get("active"):
        n_sections = len(atlas.get("composition") or [])
        n_cells = sum(e.get("count", 0) for e in (atlas.get("composition") or []))
        bits.append(f"atlas composition v{atlas.get('composition_version')} "
                    f"({n_sections} sections, {n_cells} cells loaded)")
    if vc.get("screenshot"):
        bits.append("a screenshot of the current view was attached to this message")
    dataset = vc.get("dataset") or ""
    prefix = f"[Viewer state for '{dataset}': " if dataset else "[Viewer state: "
    return prefix + "; ".join(bits) + ".]"
