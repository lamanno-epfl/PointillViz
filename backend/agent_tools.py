"""The PointillViz tools an assistant is given — defined once, for any runtime.

What lives here is the DEFINITION of each tool: its name, description, JSON
Schema and body, plus every validator they call. What does not live here is
how a particular agent is handed them. `backend.agent_mcp_claude` wraps this
registry in the Claude SDK's in-process MCP server; other runtimes wrap
the same registry differently, and the difference is not cosmetic. The Claude
Agent SDK accepts a server object running on this process's own event loop —
which is why `run_plugin` reaches the same plugin registry the Tools tab reads
and `publish_panel` appends straight to the event list the browser is polling.
Codex's app-server does not work that way: it spawns MCP servers itself, over
stdio, from a config it is handed. The same tools, reached from a CHILD
PROCESS.

Which is why every body takes a `SessionPort` rather than an `agent.Session`.
That surface is a few members wide (see `SessionPort`), so out of process the
port is a small proxy over a loopback call rather than a second copy of the
session model. Anything a tool needed beyond those members would have to
cross a process boundary as well; keeping the port this narrow is what keeps
that honest.

The tools divide into four jobs.

  SEE      list_datasets / describe_dataset / describe_sections / tissue_map
           get_view_context / capture_view / list_plugins / list_analyses /
           read_analysis
           What exists and what shape it is in. `describe_dataset` and
           `describe_sections` answer from meta.json alone — never by
           composing cells — so they are instant on the largest atlas;
           `describe_dataset(genes=[...])` also looks gene names up.
           `tissue_map` is where things are in one section (see
           backend/spatial_tools.py); `capture_view` is a picture of what the
           viewer shows, through the same browser round trip the viewer
           tools use, but ungated: it changes nothing.
           `get_view_context` answers what the VIEWER shows right now
           (camera, panels, paint, atlas composition) — see
           `backend/view_context.py`, the one schema shared by every
           runtime; the browser sends a compact prompt line with every
           message, and this is the full structured object behind it.
           `list_plugins` returns each installed community tool's full
           parameter schema, because a model that can only see tool NAMES
           will write its own version of a tool that already ships.
           `list_analyses` / `read_analysis` are the Analysis Ledger
           (backend/analysis_ledger.py): the results the user already
           computed in the app's own tabs, read back from the on-disk caches
           with the same parameters and the same numbers — so the model
           quotes what the user saw instead of recomputing a variant that
           looks equally official.

  ANALYSE  query_region / neighbours_of / compare_cells
           One spatial question each, answered on the server with the app's
           own definitions (backend/spatial_tools.py): what is in an area,
           what surrounds a type against shuffled labels, and the Compare
           tab's Wilcoxon between any two groups of cells.

  CONTROL  set_viewer_camera / focus_on / set_viewer_tab / set_viewer_sections
           set_viewer_paint / paint_values / set_viewer_selection
           Change what the browser shows, gated by Autopilot.

  DO       run_plugin
           One installed community tool, through `plugins.run_plugin` — the
           same subprocess the browser's Run button starts, with no time
           limit; Stop cancels it. `subset="selected"` binds the lasso the browser sent with the
           current message (materialized by agent.Session as
           <run_dir>/selection.json). Analysis that no installed tool covers
           is not modelled here at all: Claude writes a script and runs it
           with Bash, which is the whole reason this is Claude Code rather
           than a chat box.

  SHOW     publish_panel
           The one way anything reaches the user's screen. See PANEL_KINDS.
           Carries the derivation record: `dataset`, `n_cells` and `script`
           (the code that produced the result, snapshotted at publish time
           so the panel stays checkable after the run directory is gone).

`publish_panel` being the sole output channel is deliberate and is the contract
the frontend is written against. Prose in the transcript is conversation;
a panel is a result, and results are the things worth keeping, re-reading and
exporting. Making the model choose which is which — rather than scraping its
stdout and guessing — is what keeps the results column meaningful.
"""

from __future__ import annotations

import asyncio
import functools
import hashlib
import json
import math
import os
import re
import traceback
import uuid
from typing import Protocol

from backend import analysis_ledger, figure_schema, plugins


class SessionPort(Protocol):
    """All a tool may know about the conversation it is serving.

    The narrowness is the design rather than an accident of what happened to
    be needed: each member has to keep working from a child process, because
    these tools are also served over stdio, so every addition is something
    that must then cross a process boundary. `agent.Session` satisfies this
    by being itself.

    `run_dir`       the session's own directory. The only place a figure may
                    be written and the only one the server will serve back, so
                    it is also the containment root every path check resolves
                    against.
    `publish`       append one validated panel to the session's event list and
                    return its id — the single channel by which anything a
                    tool produces reaches the user's screen.
    `start_plugin`  run one installed tool to completion and return its result.
    `apply_viewer_action`
                    gate-then-apply one viewer-control change (camera, tab,
                    paint layer, sections, selection) against the notebook's
                    Off/Ask/Allow setting, and wait for the live browser tab
                    to confirm it actually happened. See
                    `agent.Session.apply_viewer_action` for the full contract
                    — every implementation of this port (the real `Session`
                    in-process, `LoopbackPort` over HTTP for Codex,
                    `UdsLoopbackPort` over a Unix socket for Antigravity)
                    reaches the SAME method there, which is what keeps the
                    Off/Ask/Allow decision itself in exactly one place.

    WHY `start_plugin` IS ON THE PORT rather than a direct call to
    `plugins.run_plugin`. That subprocess is started with
    `start_new_session=True` — its own process group, so `_kill_group` can
    take everything it spawned with it — and the ONLY thing that ever reaps it
    is that same `_kill_group`, running in the process that started it. So
    WHICH process starts it decides what happens when a session ends.

    In-process, the starter is the PointillViz server, which outlives every
    session-level teardown: closing a session disconnects the vendor's CLI,
    and the server cancels the plugin (`Session.cancel_plugin_runs`) and reaps it.

    Out-of-process, the tool server is a child that the vendor's app-server
    owns and destroys at teardown. A plugin started there keeps running after
    its parent is killed, under SIGTERM and SIGKILL alike, because its own
    session detaches it from the parent's group. So an ordinary New or
    runtime switch would detach a compute job for as long as it ran —
    invisible in the panel, and unstoppable from it.

    Putting it on the port makes the STARTER the same on both paths — the
    server — over the loopback `publish` already uses.
    """

    run_dir: str

    def publish(self, panel: dict) -> str:
        ...

    def start_plugin(self, dataset_dir: str, plugin_id: str, params: dict,
                     subset=None, section_filter=None, atlas_composition=None,
                     request_id: str = "") -> dict:
        ...

    async def apply_viewer_action(self, tool: str, args: dict) -> dict:
        ...


ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DATASETS_DIR = os.path.join(ROOT, "datasets")

#: The published-result contract, in one place. The frontend renders exactly
#: these five and nothing else; adding a sixth means adding a renderer in
#: frontend/js/assistant.js, and the error text below is what tells the model
#: so when it invents one.
PANEL_KINDS = ("figure", "interactive_figure", "markdown", "table", "metrics")

#: set_viewer_paint's `kind` discriminator — all seven kinds. `continuous`
#: is applied through `RIDGELINE.selectContinuousField(name)` (ridgeline.js):
#: a small, public, clearly-scoped entry point that drives the Continuous
#: tab's own Value <select> exactly the way a click does (see
#: viewerControl.js's `continuous` branch and ridgeline.js's own note on it)
#: — no private DOM structure, no `eval`, no arbitrary tab/field name. A kind
#: is in the enum only when its `field` can actually be applied.
#: niche/pathway/embedding/analysis-layer painting are not here — see
#: ASSISTANT.md's Known limits.
PAINT_KINDS = ("none", "cell_type", "gene", "gene_density", "multi_gene",
              "categorical", "continuous")

#: Mirrors frontend/js/util.js's `isModelScoreField` exactly, byte for byte:
#: PointillHist's own label-confidence columns (`ph_prob`/`ph_probability`/
#: `ph_probabilities`, `ph_top<N>_top<M>`) are model diagnostics, not
#: observations, and the Continuous tab's own <select> never lists them
#: (see `paintableContinuous`). Validating `field` against the FULL
#: `extra_continuous` list here would accept a name the frontend's
#: `RIDGELINE.selectContinuousField` then refuses — the two must agree on
#: what "a continuous field this dataset offers" means, so this is the same
#: filter, not a redefinition of it.
_MODEL_SCORE_FIELD_RES = (
    re.compile(r"^(cont_)?ph_?prob(abilit(y|ies))?$", re.IGNORECASE),
    re.compile(r"^(cont_)?ph_top\d+_top\d+$", re.IGNORECASE),
)


def _is_model_score_field(col):
    key = str((col or {}).get("source_obs") or (col or {}).get("name") or "").strip()
    return any(p.match(key) for p in _MODEL_SCORE_FIELD_RES)


def _paintable_continuous_fields(meta):
    return [c for c in (meta.get("extra_continuous") or [])
            if not _is_model_score_field(c)]


#: set_viewer_selection's own size ceiling on an EXPLICIT cell list, the only
#: cap in the selection stack (see ASSISTANT.md's Selection control section)
#: — the read side (`ASSISTANT._selection()`) sends whatever
#: `POLYGON.selectedIndices` happens to hold, uncapped, because that already
#: lives in the browser's own memory and never passes through a chat turn
#: twice. An assistant TYPING out cell ids is a different situation: a tool
#: call is text a model composes, not memory it already holds, so the cap
#: here is really about what is reasonable to ask a model to enumerate by
#: hand — a region the model wants to select at real scale belongs in
#: `polygon`/`rect`/`box3d` instead, none of which carry a per-cell cost at
#: all (the resulting count is computed entirely in the browser; only the
#: shape describing it crosses the wire).
MAX_EXPLICIT_SELECTION_CELLS = 5000

#: A polygon large enough to need more points than this is not something a
#: model is drawing by hand either — generous enough for any real lasso
#: shape a person or a model would actually describe.
MAX_SELECTION_POLYGON_POINTS = 500

#: A published table is a result summary, not a data export. Past a screenful
#: nobody reads it, and the whole thing travels as JSON through the poll.
MAX_TABLE_ROWS = 200
MAX_METRICS = 12

#: describe_dataset's gene lookup: names per call.
MAX_GENE_QUERIES = 50

#: paint_values: categories one layer may name, and the longest label.
MAX_PAINT_CATEGORIES = 60
MAX_PAINT_LABEL = 80

#: The schemas are written out as JSON Schema rather than with the `@tool`
#: shorthand ({"body": object}), and the reason is not stylistic.
#: `publish_panel`'s body is a STRING for a figure, an OBJECT for a table and
#: an ARRAY for metrics; the shorthand can only say one of those, and a model
#: facing that ambiguity spends tool calls searching the source for the shape
#: to send — a full schema, with the per-kind shapes written into the
#: description, is what stops it having to guess. A `body` property with no
#: `type` is any JSON value, which is exactly the truth here.
_PUBLISH_SCHEMA = {
    "type": "object",
    "properties": {
        "kind": {
            "type": "string",
            "enum": list(PANEL_KINDS),
            "description": "Which renderer to use.",
        },
        "title": {
            "type": "string",
            "description": "Short label — the only name the user gets for this result.",
        },
        "body": {
            "description": (
                "Shape depends on kind. "
                "figure: a STRING, the file path returned by agent_kit.save(). "
                "interactive_figure: a STRING, the file path returned by one "
                "of agent_kit's save_* figure helpers — save_interactive_figure "
                "(spatial points, 2D or 3D), save_heatmap, save_dot_plot, "
                "save_bar_chart, save_scatter_chart (volcano / ranked list), "
                "save_composed_chart (ANY other plot, composed from marks: "
                "points, lines, areas, bars, rects, text, rules, error bars) "
                "or save_clickable_figure (a matplotlib figure whose artists "
                "were linked with agent_kit.link). "
                "NOT a static image: the user can hover, zoom, and — when the "
                "figure carries links to a dataset — click a bar, a heatmap "
                "row/column/cell or a point to spotlight those cells (or paint "
                "that gene) in the main Cell View. Prefer it over figure for "
                "any chart whose elements are cell types, categories, "
                "sections, cell groups or genes. Never hand-write the JSON "
                "file yourself: the helpers validate the spec and its links "
                "against the dataset and raise a clear error before you waste "
                "a publish on a bad one. "
                "markdown: a STRING of markdown. "
                "table: an OBJECT {\"columns\": [str, ...], \"rows\": [[cell, ...], ...]} "
                "where every row has exactly as many cells as there are columns. "
                "metrics: an ARRAY of objects [{\"label\": str, \"value\": number|str, "
                "\"unit\": str (optional)}, ...]."
            ),
        },
        "caption": {
            "type": "string",
            "description": "Optional one-line note shown under the panel.",
        },
        "dataset": {
            "type": "string",
            "description": (
                "The dataset this result was COMPUTED FROM, stamped onto the "
                "panel as provenance the user relies on. Name the dataset that "
                "actually produced the numbers — not whichever one is on "
                "screen — e.g. 'my_dataset', or 'dataset_a vs dataset_b' "
                "for a comparison. Omit ONLY for panels not derived from any "
                "dataset."
            ),
        },
        "script": {
            "type": "string",
            "description": (
                "Optional. Path of the script that PRODUCED this result (the "
                "one you ran with Bash), inside this session's run directory. "
                "Its text is snapshotted onto the panel as the derivation "
                "record the user can open under the result — pass it whenever "
                "a number came out of code you wrote."
            ),
        },
        "n_cells": {
            "type": "integer",
            "description": (
                "Optional. How many cells the result was computed over — the "
                "lasso count, the section's size, or the whole dataset. Shown "
                "in the provenance line so a statistic over 812 selected "
                "cells is not read as one over ten million."
            ),
        },
    },
    "required": ["kind", "title", "body"],
}

#: A derivation record is read for a human to open, not for a script to run,
#: so it is capped: 20,000 characters is ~500 lines, past which the drawer is
#: no longer a record anyone reads and the whole thing travels inside every
#: poll response carrying that panel. Files past the cap keep their head and
#: a `truncated` flag; the file itself is untouched.
DERIVATION_MAX_CHARS = 20000

#: Ceilings for a ledger payload's INLINE view (read_analysis). Distinct from
#: the INLINE_* caps below because these payloads are not plugin-result-shaped:
#: a DE result is {summary, genes:[...5000 dicts...]}, a moran local map is
#: {summary, classes:[...one int per cell...]}. Fifty list items shows the
#: head of a ranking with its numbers; ten thousand marks the point past
#: which a list can only be per-cell and is not worth even a prefix.
LEDGER_INLINE_LIST = 50
LEDGER_PERCELL_MIN = 10000
LEDGER_PERCELL_KEYS = ("classes", "cells", "values", "labels")

#: list_analyses shows the newest entries only. Moran's local cache alone
#: holds up to 64 per-gene maps per dataset (moran.MAX_LOCAL_CACHE); on a
#: large atlas the full listing would be thousands of rows the model reads
#: once and forgets — the newest hundred is what the user is asking about.
LEDGER_INDEX_MAX = 100

#: Ceilings on what a run_plugin result may put INLINE into the model's
#: context. A legal 100x100 matrix result serialized through _text() runs to
#: well over a hundred thousand characters — tens of thousands of tokens for
#: one heatmap nobody reads as prose. Anything over these ceilings is written
#: to the session's run directory in full and replaced inline by a handle and
#: a shape; a script can read the file and slice what it needs.
INLINE_MATRIX_CELLS = 400
INLINE_SERIES_POINTS = 400
INLINE_TABLE_ROWS = 50


def _text(payload) -> dict:
    """An MCP tool result carrying one text block."""
    if not isinstance(payload, str):
        payload = json.dumps(payload, indent=2, default=str)
    return {"content": [{"type": "text", "text": payload}]}


def _error(message: str) -> dict:
    return {"content": [{"type": "text", "text": message}], "is_error": True}


def _text_compact(payload) -> dict:
    """An MCP tool result carrying one text block of compact JSON — for the
    spatial tools' larger replies, where indentation would be a third of the
    tokens."""
    return _text(json.dumps(payload, separators=(",", ":"), default=str,
                            ensure_ascii=False))


def _is_finite_number(v) -> bool:
    """A real, finite number — never a bool (an `int` subclass in Python,
    and `true` is not a coordinate), never NaN or +/-Infinity (both valid
    Python floats that a camera bound must still reject explicitly, since
    JSON itself has no way to carry them and a value THIS strict only
    arrives via a model that computed one on purpose)."""
    import math
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return False
    return math.isfinite(v)


def _dataset_dir(name: str) -> str:
    """Resolve a dataset NAME to its directory, refusing anything outside.

    `name` arrives from the model, so it is checked the way `serve.py` checks
    the ones that arrive from the browser: resolve, then prove the result is
    still under the datasets root.
    """
    path = os.path.abspath(os.path.join(DATASETS_DIR, name))
    if not path.startswith(os.path.abspath(DATASETS_DIR) + os.sep):
        raise ValueError(f"{name!r} is not a dataset name.")
    if not os.path.isdir(path):
        raise FileNotFoundError(f"No dataset {name!r}.")
    return path


#: How a composition read by a call came to be, for the sentences that name
#: its sections: "the sections <these words>: S1, S2".
WHERE_SELECTION = "the user's selection was drawn on"
WHERE_VIEW = "the viewer shows"


def _section_position(sections: list, section, composition: list, isolated,
                      where: str = WHERE_SELECTION) -> int:
    """Where a model-named section stands in the composition a call reads.

    That composition is a bound atlas selection's sections or the ones the
    viewer shows (`where` says which). By name whenever it can be, because a
    name means one section everywhere. A bare number does not: describe_sections
    numbers the whole dataset, while the call's cells are numbered by the
    sections it reads. Unless the two readings give one section, or it is the
    isolated section as the selection's own message gave it, the number is
    refused rather than guessed, because a wrong guess is a wrong specimen.
    """
    order = [entry["section_id"] for entry in composition]
    listed_ids = ", ".join(str(s) for s in order[:40])
    named = str(section).strip()
    for sec in sections:
        if sec.get("section_id") == named or sec.get("label") == named:
            if sec.get("section_id") in order:
                return order.index(sec["section_id"])
            raise ValueError(f"{named!r} is not among the sections {where}: "
                             f"{listed_ids}.")
    if isinstance(section, (int, float)):
        number = int(section)
    elif re.fullmatch(r"-?\d+", named):
        number = int(named)
    else:
        raise ValueError(f"{named!r} is not a section of this dataset. The sections "
                         f"{where}: {listed_ids}.")
    if number == isolated:
        return number
    listed = {int(sec.get("index", k)): sec.get("section_id")
              for k, sec in enumerate(sections)}
    if 0 <= number < len(order) and order[number] == listed.get(number):
        return number
    raise ValueError(
        f"Section number {number} is ambiguous here: describe_sections numbers the "
        f"whole dataset, and this call reads {len(order)} of its sections, the ones "
        f"{where}. Name the section by its section_id: {listed_ids}.")


def _resolve_section(dataset_dir: str, section, composition: list = None,
                     isolated: int = None, where: str = WHERE_SELECTION) -> int:
    """A section index from a model-supplied index, section_id or label.

    The wire below (`plugins.run_plugin` → `plugin_runner` → `Dataset`) takes
    an INTEGER section index; the model usually knows the section_id string
    from describe_sections. Accept either, resolve here, and fail with the
    list of valid ids rather than letting a wrong integer silently select a
    different specimen.

    With `composition`, the one the call reads (a bound atlas selection's
    sections, or the viewer's), the answer is the section's position in it,
    which is the code its cells carry in that run; `isolated` is the position
    the selection was drawn with isolated. See _section_position.
    """
    from backend.diffexp import _load_meta
    sections = _load_meta(dataset_dir).get("sections") or []
    if isinstance(section, bool):
        raise ValueError("section_filter must be a section index or id, not a bool.")
    if composition:
        return _section_position(sections, section, composition, isolated, where)
    # The EXACT index set, not a 0..len range: index keys are contiguous for
    # every importer today, but a range test would silently accept a hole if
    # that ever changes, and a wrong section is a wrong specimen.
    indices = {int(sec.get("index", k)) for k, sec in enumerate(sections)}
    if isinstance(section, (int, float)):
        i = int(section)
        if i not in indices:
            raise ValueError(
                f"Section index {i} does not exist; this dataset has "
                f"{len(sections)} sections (indices {sorted(indices)}).")
        return i
    s = str(section).strip()
    for sec in sections:
        if sec.get("section_id") == s or sec.get("label") == s:
            return int(sec.get("index"))
    # The schema declares ["integer", "string"], and a model that read that
    # union will sooner or later send the integer AS a string. A section
    # literally named "3" wins above; only then is the digits-only string
    # read as an index.
    if re.fullmatch(r"-?\d+", s) and int(s) in indices:
        return int(s)
    have = ", ".join(str(x.get("section_id")) for x in sections[:40])
    raise ValueError(f"{s!r} is not a section of this dataset. Sections: {have}")


#: The result kinds that hold one entry per cell: `cells` (a number) and
#: `labels` (a category code).
PER_CELL_KINDS = ("cells", "labels")


def _spill_result(payload: dict, run_dir: str, pid: str) -> str:
    """Write one plugin result to the session's run directory, in full.

    Everything but the per-cell arrays goes into one JSON file. `cells` and
    `labels` hold one entry per cell — up to ten million — and 100+ MB of
    JSON is not a file anyone slices; their values land beside the JSON as
    .npy (float32, NaN restored from the wire's nulls; a label is its
    category code) and the JSON carries the reference.
    """
    import numpy as np

    base = f"{pid}-{uuid.uuid4().hex[:8]}"
    out_dir = os.path.join(run_dir, "plugin_results")
    os.makedirs(out_dir, exist_ok=True)
    on_disk = dict(payload)
    for kind in PER_CELL_KINDS:
        block = payload.get(kind)
        if isinstance(block, dict) and isinstance(block.get("values"), list):
            npy = os.path.join(out_dir, f"{base}_{kind}.npy")
            vals = np.array([np.nan if v is None else v for v in block["values"]],
                            dtype=np.float32)
            np.save(npy, vals)
            on_disk[kind] = {**{k: v for k, v in block.items() if k != "values"},
                             "values_npy": npy,
                             "n_values": int(vals.shape[0])}
    path = os.path.join(out_dir, f"{base}.json")
    with open(path, "w") as fh:
        json.dump(on_disk, fh)
    return path


def _trim_result(payload: dict, spill_path) -> dict:
    """The inline (in-context) view of a plugin result.

    Small payloads pass through untouched; anything over the INLINE_* caps is
    replaced by a shape note pointing at `spill_path`. The per-cell arrays are
    never inlined — their presence is worth knowing, their contents are not;
    a `labels` result keeps its categories.
    """
    ref = f" Full result on disk at {spill_path} — read it with a script." \
        if spill_path else ""
    out = {}
    for key, value in payload.items():
        if key == "cells" and value is not None:
            out["cells"] = f"<one value per cell, omitted here.{ref}>"
            continue
        if key == "labels" and isinstance(value, dict):
            out["labels"] = {**{k: v for k, v in value.items() if k != "values"},
                             "values": f"<one category code per cell, omitted here.{ref}>"}
            continue
        if key == "matrix" and isinstance(value, dict):
            r = len(value.get("rows") or [])
            c = len(value.get("cols") or [])
            if r * c > INLINE_MATRIX_CELLS:
                out["matrix"] = {**{k: v for k, v in value.items() if k != "values"},
                                 "values": f"<{r}x{c} values, omitted here.{ref}>"}
                continue
        if key == "series" and isinstance(value, dict):
            lines = value.get("lines") or []
            total = sum(len(ln.get("x") or []) for ln in lines)
            if total > INLINE_SERIES_POINTS:
                slim = [{**{k: v for k, v in ln.items() if k not in ("x", "y")},
                         "x": f"<{len(ln.get('x') or [])} points, omitted here.{ref}>",
                         "y": f"<{len(ln.get('y') or [])} points, omitted here.{ref}>"}
                        for ln in lines]
                out["series"] = {**value, "lines": slim}
                continue
        if key == "vectors" and isinstance(value, dict):
            n = len(value.get("x") or [])
            slim = {k: v for k, v in value.items()
                    if k not in ("x", "y", "u", "v", "value")}
            slim["arrows"] = f"<{n} arrows (x/y/u/v), omitted here.{ref}>"
            out["vectors"] = slim
            continue
        if key == "table" and isinstance(value, dict):
            rows = value.get("rows") or []
            if len(rows) > INLINE_TABLE_ROWS:
                out["table"] = {**value, "rows": rows[:INLINE_TABLE_ROWS],
                                "rows_omitted":
                                    f"<{len(rows) - INLINE_TABLE_ROWS} more rows.{ref}>"}
                continue
        out[key] = value
    return out


def _needs_spill(payload: dict) -> bool:
    if any(payload.get(k) is not None for k in PER_CELL_KINDS + ("vectors",)):
        return True
    m = payload.get("matrix")
    if isinstance(m, dict) and \
            len(m.get("rows") or []) * len(m.get("cols") or []) > INLINE_MATRIX_CELLS:
        return True
    s = payload.get("series")
    if isinstance(s, dict) and \
            sum(len(ln.get("x") or []) for ln in (s.get("lines") or [])) > INLINE_SERIES_POINTS:
        return True
    t = payload.get("table")
    if isinstance(t, dict) and len(t.get("rows") or []) > INLINE_TABLE_ROWS:
        return True
    return False


def _resolve_selection(run_dir: str, dataset: str) -> dict:
    """The lasso the browser sent with the CURRENT message, as run_plugin's
    subset — from <run_dir>/selection.json, which agent.Session writes with
    every message that carries a selection and DELETES for every message
    that does not.

    Raises ValueError with the sentence the model should act on. Two refusals
    matter. No file means the user has no selection this turn — a stale one
    from an earlier message was deleted on purpose, because an answer
    computed over a lasso the user has since cleared is silently wrong. A
    file drawn on another dataset is refused outright: indices are row
    positions, and rows 5, 1, 7 of one dataset are three unrelated cells of
    another, so applying them would be a provenance lie with no error.

    On a sharded atlas, `selection.json` carries no inline `indices` — see
    `agent.Session._bind_selection`'s ATLAS SELECTIONS section — and this
    reads them from the binary sidecar `selection.bin` instead, RE-VERIFYING
    the composition's on-disk section sizes here as well as at bind time:
    `run_plugin` can be called much later than the message that bound the
    selection, and a section could have shrunk (or the dataset could have
    been re-imported) in between. The returned dict's `atlas_composition`,
    when present, must be passed to `session.start_plugin` unchanged — it is
    the exact cell space the indices were drawn in, not the atlas's current
    default.
    """
    path = os.path.join(run_dir, "selection.json")
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
    except FileNotFoundError:
        raise ValueError(
            "subset=\"selected\" but the user has no selection this session — "
            "no lasso or slab selection was sent with the current message. "
            "Ask them to select cells in the viewer and send again, or pass "
            "an explicit index array.")
    except (OSError, ValueError) as exc:
        raise ValueError(f"The session's selection.json could not be read ({exc}); "
                         "ask the user to re-send with their selection.")
    if raw is None:
        # What Session._bind_selection writes when a cleared selection's file
        # could not be removed: the JSON null IS "no selection".
        raise ValueError(
            "subset=\"selected\" but the user has no selection this session — "
            "the last one was cleared. Ask them to select cells in the viewer "
            "and send again, or pass an explicit index array.")
    if not isinstance(raw, dict):
        raise ValueError("The session's selection.json is malformed; ask the "
                         "user to re-send with their selection.")
    drawn_on = str(raw.get("dataset") or "")
    if drawn_on != dataset:
        raise ValueError(
            f"The user's selection was drawn on dataset '{drawn_on}', not "
            f"'{dataset}'. Cell indices are row positions and mean nothing "
            f"on another dataset, so it is not applied. Run on '{drawn_on}', "
            "or ask the user to select cells on the dataset you need.")
    atlas = raw.get("atlas")
    if atlas is not None:
        indices, atlas_composition = _resolve_atlas_selection(run_dir, drawn_on, raw, atlas)
    else:
        if not isinstance(raw.get("indices"), list):
            raise ValueError("The session's selection.json is malformed; ask "
                             "the user to re-send with their selection.")
        try:
            indices = [int(i) for i in raw["indices"]]
        except (TypeError, ValueError):
            raise ValueError("The session's selection.json holds non-integer "
                             "indices; ask the user to re-send with their "
                             "selection.")
        atlas_composition = None
    sf = raw.get("section_filter")
    out = {"indices": indices,
           "source": str(raw.get("source") or "lasso"),
           "section_filter": None if sf is None else int(sf),
           "n": len(indices)}
    if atlas_composition is not None:
        out["atlas_composition"] = atlas_composition
        if isinstance(atlas.get("geometry"), dict):
            out["geometry"] = atlas["geometry"]
    return out


def _resolve_atlas_selection(run_dir: str, dataset: str, raw: dict, atlas: dict) -> tuple:
    """(indices, composition) for a bound atlas selection, re-verified now.

    Re-runs the same on-disk-size check `Session._bind_selection` did at bind
    time, because a run_plugin call can arrive much later than the message
    that bound it — see `_resolve_selection`'s docstring.
    """
    import numpy as np

    if not isinstance(atlas, dict):
        raise ValueError("The session's atlas selection is malformed; ask "
                         "the user to re-select and send again.")
    composition = atlas.get("composition")
    indices_file = raw.get("indices_file")
    if not isinstance(composition, list) or not composition or \
            not isinstance(indices_file, str):
        raise ValueError("The session's atlas selection is malformed; ask "
                         "the user to re-select and send again.")
    # `indices_file` is a name THIS process wrote — see Session._bind_selection
    # — never a path; joined onto run_dir the same way selection.json itself
    # is trusted, with the same realpath containment `artifact_path` uses.
    root = os.path.realpath(run_dir)
    bin_path = os.path.realpath(os.path.join(root, os.path.basename(indices_file)))
    if not bin_path.startswith(root + os.sep) or not os.path.isfile(bin_path):
        raise ValueError("The session's atlas selection data is missing; ask "
                         "the user to re-select and send again.")
    try:
        from backend.atlas import section_on_disk_count
        from backend.diffexp import _load_meta
        dataset_dir = _dataset_dir(dataset)
        meta = _load_meta(dataset_dir)
        for entry in composition:
            on_disk = section_on_disk_count(dataset_dir, meta, entry["section_id"])
            if on_disk < int(entry.get("count") or 0):
                raise ValueError(
                    f"section {entry['section_id']!r} has fewer cells on "
                    "disk now than when this selection was drawn; ask the "
                    "user to re-select and send again.")
    except (OSError, ValueError, KeyError, TypeError) as exc:
        if isinstance(exc, ValueError) and "re-select" in str(exc):
            raise
        raise ValueError(f"The atlas's on-disk sections could not be "
                         f"verified ({exc}); ask the user to re-select and "
                         "send again.")
    indices = np.fromfile(bin_path, dtype="<i8").tolist()
    return indices, composition


def _spill_ledger(payload: dict, run_dir: str, ref: str, dataset: str = "") -> str:
    """Write one ledger payload, in full, to <run_dir>/analyses/<dataset>__<id>.json.

    Every read is spilled, not only the trimmed ones: the file is what a
    script reads to get EVERY number, and a script that has to check whether
    the reply was trimmed before knowing where to look is a script that
    guesses. The path is deterministic per id, so re-reading an entry
    rewrites the same file — atomically (tmp + os.replace), because the model
    may already have a script reading it.
    """
    out_dir = os.path.join(run_dir, "analyses")
    os.makedirs(out_dir, exist_ok=True)
    # Ids look like "de:0a1b2c3d4e5f"; a cache-relative path is accepted by
    # the ledger too. Either way the filename keeps only what a shell and a
    # URL both tolerate, and one ".json" — not two when the ref carried its own.
    stem = ref[:-len(".json")] if ref.endswith(".json") else ref
    stem = re.sub(r"[^A-Za-z0-9._-]+", "_", stem).strip("._") or "entry"
    # The dataset is part of the name: ledger ids are params-hash stems, and
    # the same request on two datasets yields the SAME id, so keying on the
    # id alone would let a second dataset's numbers silently overwrite the
    # first's spill while a script was still reading it.
    ds = re.sub(r"[^A-Za-z0-9._-]+", "_", str(dataset or "")).strip("._")
    path = os.path.join(out_dir, f"{ds}__{stem}.json" if ds else f"{stem}.json")
    tmp = f"{path}.{uuid.uuid4().hex[:8]}.tmp"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            json.dump(payload, fh)
        os.replace(tmp, path)
    except OSError:
        try:
            os.remove(tmp)
        except OSError:
            pass
        raise
    return path


def _trim_ledger_payload(payload: dict, spill_path) -> dict:
    """The inline view of a cached analysis result.

    Not `_trim_result`: that one knows the six plugin result kinds by their
    keys (matrix/series/table/...), and a ledger payload is whatever the
    producing tab wrote — a DE table is a top-level `genes` list of dicts, a
    moran local map a top-level `classes` list with one int per cell, a coloc
    matrix a nested list under `matrix`. So this walks the shape instead:
    `summary` and `params` blocks and scalar keys pass through untouched (they
    are the description), any list over LEDGER_INLINE_LIST keeps its head
    plus a note, and a list under a per-cell key that is long enough to BE
    per-cell is replaced by a count — its prefix would be fifty class labels
    of ten million, which informs nobody.
    """
    ref = f" — full payload at {spill_path}" if spill_path else ""

    def walk(value, key=None):
        if isinstance(value, dict):
            return {k: walk(v, k) for k, v in value.items()}
        if isinstance(value, list):
            n = len(value)
            if key in LEDGER_PERCELL_KEYS and n >= LEDGER_PERCELL_MIN:
                return f"<{n} values, one per cell, omitted here{ref}>"
            if n > LEDGER_INLINE_LIST:
                head = [walk(v) for v in value[:LEDGER_INLINE_LIST]]
                head.append(f"<{n - LEDGER_INLINE_LIST} more, omitted here{ref}>")
                return head
            return [walk(v) for v in value]
        return value

    out = {}
    for key, value in payload.items():
        if key in ("summary", "params") and isinstance(value, dict):
            out[key] = value
        else:
            out[key] = walk(value, key)
    return out


def _derivation(raw: str, session) -> dict:
    """Snapshot the script behind a published result.

    Same resolution as a figure in `_normalise` — realpath against the RUN
    directory, then containment — and for the same two reasons: a relative
    path means "the file I just wrote" (the CLI's cwd is the run directory,
    the server's is not), and a symlink planted there passes a textual check
    while pointing anywhere. The content is copied onto the panel rather than
    referenced because the panel outlives the run directory's usefulness: an
    events.jsonl replay a month later must still show the code, and a path
    into a swept directory would show nothing.

    Read with a character bound, in text mode: a model that passes a 100 MB
    data file as its "script" costs one bounded read, not a session-sized
    allocation, and `errors="replace"` keeps a stray byte from turning the
    whole record into an exception.
    """
    run_dir = os.path.realpath(session.run_dir)
    path = os.path.realpath(raw if os.path.isabs(raw)
                            else os.path.join(run_dir, raw))
    if not path.startswith(run_dir + os.sep):
        raise ValueError(
            f"`script` must be a file inside this session's run directory "
            f"({run_dir}); {path} is outside it. Pass the path of the script "
            "you ran from there.")
    if not os.path.isfile(path):
        raise ValueError(f"No script at {path} — pass the path of the file you ran.")
    with open(path, "r", encoding="utf-8", errors="replace") as fh:
        text = fh.read(DERIVATION_MAX_CHARS + 1)
    truncated = len(text) > DERIVATION_MAX_CHARS
    content = text[:DERIVATION_MAX_CHARS]
    return {"file": os.path.relpath(path, run_dir).replace(os.sep, "/"),
            "chars": len(content),
            "truncated": truncated,
            "bytes": os.path.getsize(path),
            "content": content}


def _read_view_context(run_dir: str):
    """This message's validated view_context, or None when none was sent."""
    try:
        with open(os.path.join(run_dir, "view_context.json"), "r", encoding="utf-8") as fh:
            vc = json.load(fh)
    except (OSError, ValueError):
        return None
    return vc if isinstance(vc, dict) else None


def _view_composition(vc, name: str):
    """The composition the viewer shows of atlas `name`, from this message's
    view_context: its sections, in its order, at the browser's level of detail
    and with its layout offsets. None when the message carried no view of it."""
    if not vc or vc.get("dataset") != name:
        return None
    comp = (vc.get("atlas") or {}).get("composition")
    return comp if isinstance(comp, list) and comp else None


def _ids_words(ids: list) -> str:
    return ", ".join(str(s) for s in ids[:12]) + (", ..." if len(ids) > 12 else "")


def _turn_scope(dataset_dir: str, run_dir: str, selection: dict = None) -> dict:
    """The cells the Assistant's tools read on one dataset this turn.

    Atlases follow the viewer: the sections this message's view_context shows,
    in its order and layout, every row of each whatever level of detail the
    browser draws (backend.atlas.full_detail_composition). With a bound
    selection, the sections it was drawn on, at full detail, and its indices
    moved to the same cells there (loaded_to_full_indices). Without a view of
    the atlas (a script, an older message, another dataset open), every
    section, each in its own coordinates. A flat dataset is read whole.

    {"meta": the dataset's meta.json; "composition": the composition read, or
     None for every section of an atlas and for a flat dataset; "laid_out":
     its offsets are the viewer's; "drawn": the selection's own composition
     when it was drawn at a lower level of detail, else None; "indices": the
     selection's cells in the composition read, or None; "where": WHERE_VIEW /
     WHERE_SELECTION; "words": which cells, in a sentence the results carry}
    """
    import numpy as np
    from backend.atlas import full_detail_composition, loaded_to_full_indices
    from backend.diffexp import _load_meta
    meta = _load_meta(dataset_dir)
    name = meta.get("name") or os.path.basename(dataset_dir)
    out = {"meta": meta, "composition": None, "laid_out": True, "drawn": None,
           "indices": None, "where": WHERE_VIEW, "words": "every cell of the dataset"}
    if not meta.get("atlas"):
        if selection is not None:
            out["indices"] = np.asarray(selection["indices"], dtype=np.int64)
            out["where"] = WHERE_SELECTION
        return out
    if selection is not None:
        loaded = selection.get("atlas_composition")
        if not loaded:
            raise ValueError("The user's atlas selection carries no composition; ask "
                             "them to select again and send.")
        full = full_detail_composition(meta, loaded)
        ids = [c["section_id"] for c in full]
        sampled = any(int(a.get("count") or 0) < int(b["count"]) for a, b in zip(loaded, full))
        indices = loaded_to_full_indices(selection["indices"], loaded, full)
        inside = ""
        if sampled and selection.get("geometry") is not None:
            # The outline brings every cell inside it, drawn or not, so the
            # selection is the whole region and nothing is read at the sample.
            from backend.plugins import full_detail_scope
            whole = full_detail_scope(dataset_dir, loaded,
                                      subset=[int(i) for i in selection["indices"]],
                                      geometry=selection["geometry"])
            indices = np.asarray(whole["subset"], dtype=np.int64)
            sampled = False
            inside = "; the selection is every cell inside the user's outline"
        out.update(composition=full, drawn=loaded if sampled else None,
                   indices=indices, where=WHERE_SELECTION,
                   words=(f"the {len(ids)} section{'s' if len(ids) != 1 else ''} the "
                          f"user's selection was drawn on ({_ids_words(ids)}), every "
                          f"cell of each{inside}"))
        return out
    shown = _view_composition(_read_view_context(run_dir), name)
    if shown:
        full = full_detail_composition(meta, shown)
        ids = [c["section_id"] for c in full]
        out.update(composition=full,
                   words=(f"the {len(ids)} section{'s' if len(ids) != 1 else ''} the "
                          f"viewer shows ({_ids_words(ids)}), every cell of each"))
        return out
    n = len(meta.get("sections") or [])
    out.update(laid_out=False,
               words=(f"all {n} sections, every cell: no view of this atlas came "
                      "with this message, so every section is read"))
    return out


def _spatial_space(name: str, run_dir: str, use_selection: bool = False):
    """(space, selection indices or None) for the spatial tools.

    The space holds the cells `_turn_scope` names: on an atlas, the sections
    the viewer shows at full detail, laid out as the viewer draws them; with
    the user's selection, the sections it was drawn on, its indices moved to
    the same cells; without a view, every section.
    """
    from backend import spatial_tools
    dataset_dir = _dataset_dir(name)
    sel = None
    if use_selection:
        try:
            sel = _resolve_selection(run_dir, name)
        except ValueError as exc:
            reason = str(exc).replace('subset="selected" but the', "The", 1)
            raise ValueError(f"`selection: true` needs the user's selection. {reason}")
    scope = _turn_scope(dataset_dir, run_dir, sel)
    space = spatial_tools.load_space(dataset_dir, scope["composition"],
                                     laid_out=scope["laid_out"], drawn=scope["drawn"],
                                     scope=scope["words"])
    return space, scope["indices"]


def _atlas_positions(meta: dict) -> dict:
    """{section_id: (first row in atlas order, rows)}: where each section's
    cells stand when the atlas is read whole, every section in atlas order
    (the order agent_kit.dataset(name) and paint_values use)."""
    out, pos = {}, 0
    for sec in meta.get("sections") or []:
        n = int(sec.get("n_cells") or 0)
        out[str(sec.get("section_id"))] = (pos, n)
        pos += n
    return out


def _atlas_order_to_run(meta: dict, indices: list, composition: list, words: str) -> list:
    """Cell indices given in atlas order, as positions in `composition` (a
    full-detail one). Refuses an index outside the atlas, or one whose section
    the composition does not read."""
    import numpy as np
    at = _atlas_positions(meta)
    order = [str(s.get("section_id")) for s in meta.get("sections") or []]
    total = sum(n for _, n in at.values())
    idx = np.asarray(indices, dtype=np.int64)
    if idx.size and (int(idx.min()) < 0 or int(idx.max()) >= total):
        raise ValueError(f"`subset` holds an index outside the {total:,} cells of this "
                         "atlas, which are numbered in atlas order.")
    run_start = np.full(len(order), -1, dtype=np.int64)
    pos = 0
    for c in composition:
        run_start[order.index(str(c["section_id"]))] = pos
        pos += int(c["count"])
    ends = np.cumsum([at[s][1] for s in order])
    sec = np.searchsorted(ends, idx, side="right")
    starts = ends - np.asarray([at[s][1] for s in order])
    outside = run_start[sec] < 0
    if outside.any():
        off = sorted({order[s] for s in np.unique(sec[outside])})
        raise ValueError(
            f"{int(outside.sum()):,} of the {idx.size:,} `subset` indices are cells of "
            f"sections this call does not read ({_ids_words(off)}); it reads {words}.")
    return (run_start[sec] + (idx - starts[sec])).tolist()


def _in_atlas_order(payload: dict, meta: dict, composition) -> dict:
    """A run's result with its per-cell arrays (cells, labels) moved from the
    order of the composition the tool read into atlas order, every section of
    the atlas, null where the tool read no cell. Unchanged when the tool read
    the atlas in that order already, or for an array of another length."""
    if not composition:
        return payload
    at = _atlas_positions(meta)
    total = sum(n for _, n in at.values())
    parts, pos = [], 0
    for c in composition:
        start, n = at[str(c["section_id"])]
        parts.append((start, pos, int(c["count"])))
        pos += int(c["count"])
    if pos == total and all(a == r for a, r, _ in parts):
        return payload
    out = dict(payload)
    for kind in PER_CELL_KINDS:
        block = payload.get(kind)
        if not isinstance(block, dict) or not isinstance(block.get("values"), list) \
                or len(block["values"]) != pos:
            continue
        vals = block["values"]
        whole = [None] * total
        for a, r, n in parts:
            whole[a:a + n] = vals[r:r + n]
        out[kind] = {**block, "values": whole}
    return out


def _uses_selection(*specs) -> bool:
    """Does any group or region description ask for the user's selection?"""
    def walk(v):
        if isinstance(v, dict):
            return v.get("selection") is True or any(walk(x) for x in v.values())
        if isinstance(v, list):
            return any(walk(x) for x in v)
        return False
    return any(walk(s) for s in specs)


def _default_section(space, run_dir: str):
    """The section the user is looking at: the one focused in the viewer, else
    the first one loaded there, else the dataset's first."""
    vc = _read_view_context(run_dir)
    if vc and vc.get("dataset") == space.name:
        comp = (vc.get("atlas") or {}).get("composition") or []
        focus = (vc.get("sections") or {}).get("focus")
        if isinstance(focus, int):
            sid = comp[focus]["section_id"] if 0 <= focus < len(comp) else (
                space.section_ids[focus] if 0 <= focus < len(space.section_ids) else None)
            if sid in space.section_ids:
                return sid
        if comp and comp[0].get("section_id") in space.section_ids:
            return comp[0]["section_id"]
    return space.section_ids[0]


def _check_section_arg(value, what: str = "section"):
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (str, int)):
        raise ValueError(f"`{what}` must be a section_id.")
    return value


def build_tools(session: SessionPort) -> list:
    """Every tool, bound to one session, as `[{name, description, schema, fn}]`.

    Bound per session rather than defined once globally: `session` is closed
    over by each body, so two browser tabs cannot publish into each other's
    notebook.

    The `tool` decorator below is LOCAL, and it collects rather than
    registers. That is what keeps every body underneath independent of how it
    is served — what consumes them is a choice made one level up.
    """
    registry = []

    def tool(name, description, schema):
        def collect(fn):
            registry.append({"name": name, "description": description,
                             "schema": schema, "fn": fn})
            return fn
        return collect

    # ---- SEE ---------------------------------------------------------------

    @tool(
        "list_datasets",
        "List the converted datasets available in this PointillViz install. "
        "Call this first when the user names a dataset loosely or not at all.",
        {"type": "object", "properties": {}},
    )
    async def list_datasets(args):
        manifest = os.path.join(DATASETS_DIR, "manifest.json")
        try:
            with open(manifest) as fh:
                entries = json.load(fh).get("datasets") or []
        except (OSError, ValueError):
            entries = []
        return _text({
            "datasets": [
                {k: e.get(k) for k in
                 ("name", "title", "n_cells", "n_genes", "spatial_mode",
                  "n_sections", "atlas")}
                for e in entries
            ],
            "note": "Use `name` (not `title`) everywhere a dataset is asked for.",
        })

    @tool(
        "describe_dataset",
        "The shape of one dataset: cell count, genes, cell types, sections "
        "(with covariates on a multi-section atlas), and the categorical / "
        "continuous columns available. Metadata only — instant even on a "
        "10M-cell atlas. Call before writing any analysis script so you use "
        "column names that exist. It lists only the first 40 genes: pass "
        "`genes` to look names up — each query comes back with its exact "
        "name, case-insensitive matches or similar names, how many cells "
        "detect it, and the sections that did not measure it.",
        {"type": "object",
         "properties": {"name": {"type": "string",
                                 "description": "The dataset's directory name."},
                        "genes": {"type": "array", "items": {"type": "string"},
                                  "minItems": 1, "maxItems": MAX_GENE_QUERIES,
                                  "description": "Optional. Gene names to look "
                                                 "up, in any case."}},
         "required": ["name"]},
    )
    async def describe_dataset(args):
        try:
            path = _dataset_dir(str(args["name"]))
        except (ValueError, FileNotFoundError) as exc:
            return _error(str(exc))
        genes = args.get("genes")
        if genes is not None:
            if not isinstance(genes, list) or not genes \
                    or len(genes) > MAX_GENE_QUERIES \
                    or not all(isinstance(g, str) and g.strip() and len(g) <= 80
                               for g in genes):
                return _error(f"`genes` must be 1 to {MAX_GENE_QUERIES} gene "
                              "names, each a non-empty string.")
        try:
            from backend import dataset_summary, spatial_tools
            # Executor, not the loop: metadata reads are milliseconds, but the
            # agent loop is a module-level singleton serving every session —
            # nothing that touches disk belongs on it (see run_plugin below).
            loop = asyncio.get_running_loop()
            payload = await loop.run_in_executor(
                None, functools.partial(dataset_summary.describe, path))
            if genes:
                payload["gene_search"] = await loop.run_in_executor(
                    None, functools.partial(spatial_tools.gene_search, path, genes))
            return _text(payload)
        except Exception as exc:                                # noqa: BLE001
            return _error(f"Could not read {args['name']!r}: {exc}")

    @tool(
        "describe_sections",
        "Per-section index of one dataset: each section's cell count, cell-type "
        "composition and covariates (condition, genotype, subject, ...), plus "
        "the covariate axes usable for cross-section comparison. On a "
        "multi-section atlas this answers from import-time metadata; on a "
        "single-file convert.py dataset it degrades — and says so — to the one "
        "section's computed composition plus provenance, because those "
        "datasets carry no covariates. Pass `section` for a full breakdown of "
        "one section.",
        {"type": "object",
         "properties": {
             "name": {"type": "string",
                      "description": "The dataset's directory name."},
             "section": {"type": "string",
                         "description": "Optional. One section_id (or label) "
                                        "for a full breakdown of that section."},
         },
         "required": ["name"]},
    )
    async def describe_sections(args):
        try:
            path = _dataset_dir(str(args["name"]))
        except (ValueError, FileNotFoundError) as exc:
            return _error(str(exc))
        section = args.get("section")
        section = str(section).strip() if section else None
        try:
            from backend import dataset_summary
            loop = asyncio.get_running_loop()
            payload = await loop.run_in_executor(
                None, functools.partial(dataset_summary.sections_index,
                                        path, section))
            return _text(payload)
        except KeyError as exc:
            return _error(str(exc.args[0]) if exc.args else str(exc))
        except Exception as exc:                                # noqa: BLE001
            return _error(f"Could not index {args['name']!r}: {exc}")

    async def _spatial_call(what: str, fn):
        """Run one spatial computation off the agent loop; its refusals come
        back as the sentence the model should act on."""
        from backend.spatial_tools import SpatialError
        loop = asyncio.get_running_loop()
        try:
            return await loop.run_in_executor(None, fn), None
        except (SpatialError, ValueError, FileNotFoundError) as exc:
            return None, _error(str(exc))
        except Exception as exc:                                # noqa: BLE001
            return None, _error(f"{what} failed: {format_exception(exc)}")

    @tool(
        "tissue_map",
        "The layout of one section, measured the same way in any tissue: a "
        "text map of the most common cell type per square, and for each of "
        "the most abundant types its centre and 5-95% extent, its patches "
        "(number, size, centres), how clumped it is (0 = mixed in like "
        "shuffled labels, 1 = only next to its own type), whether it sits at "
        "the tissue edge or inside, and the types it touches most. Positions "
        "are viewer coordinates: they go straight into query_region, "
        "focus_on and set_viewer_selection. Call it before a spatial "
        "analysis to know where things are. About a second per 100k cells, "
        "then cached. On a dataset with hundreds of fine types, map a coarser "
        "categorical `field` instead. On an atlas it reads the sections the "
        "viewer shows, every cell (all sections, each in its own "
        "coordinates, when no view of it came with the message); `scope` "
        "says which.",
        {"type": "object",
         "properties": {
             "name": {"type": "string",
                      "description": "The dataset's directory name."},
             "section": {"type": "string",
                         "description": "Optional. A section_id, one of the "
                                        "sections the viewer shows. Default: "
                                        "the section focused in the viewer, "
                                        "else the first one shown."},
             "field": {"type": "string",
                       "description": "Optional. A categorical field id "
                                      "(describe_dataset's categorical_fields"
                                      "[].name) to map instead of the cell "
                                      "types."},
             "max_types": {"type": "integer", "minimum": 1, "maximum": 40,
                           "description": "How many types to describe "
                                          "(default 15, most abundant first)."},
         },
         "required": ["name"]},
    )
    async def tissue_map(args):
        from backend import spatial_tools
        name = str(args.get("name") or "")
        field = args.get("field")
        if field is not None and (not isinstance(field, str) or not field.strip()):
            return _error("`field` must be a categorical field id.")
        max_types = args.get("max_types", 15)
        if isinstance(max_types, bool) or not isinstance(max_types, int) \
                or not 1 <= max_types <= 40:
            return _error("`max_types` must be an integer from 1 to 40.")

        def run():
            _check_section_arg(args.get("section"))
            space, _ = _spatial_space(name, session.run_dir)
            section = args.get("section") or _default_section(space, session.run_dir)
            return spatial_tools.tissue_map(space, section, field, max_types)
        out, err = await _spatial_call("tissue_map", run)
        return err or _text_compact(out)

    @tool(
        "get_view_context",
        "What the user's viewer actually shows right now: camera and zoom, "
        "2D/3D and geometry mode, the active tab, the paint/colour layer "
        "(with a human-readable description), the active gene, Expression "
        "Landscape state, section visibility and focus, every open panel's "
        "id and state (docked/floating/minimized/hidden), and — on a "
        "multi-section atlas — the exact composition (section order, "
        "per-section cell count, offsets) currently loaded. Captured at the "
        "moment the CURRENT message was sent; call this instead of guessing "
        "from the chat text alone whenever camera, panel or atlas detail "
        "matters. Returns null fields (never a guess) for anything the "
        "browser did not send or that failed validation.",
        {"type": "object", "properties": {}},
    )
    async def get_view_context(args):
        path = os.path.join(session.run_dir, "view_context.json")
        try:
            with open(path, "r", encoding="utf-8") as fh:
                vc = json.load(fh)
        except FileNotFoundError:
            return _text({"view_context": None,
                          "note": "No view_context was sent with the current "
                                  "message — the user's viewer state is "
                                  "unknown for this turn."})
        except (OSError, ValueError) as exc:
            return _error(f"Could not read view_context.json: {exc}")
        return _text({"view_context": vc})

    @tool(
        "capture_view",
        "A picture of what the user's Cell View shows right now: the same "
        "canvas, with its colours, camera, selection and visible sections. "
        "Use it to see the shape of the tissue and its patterns, and to check "
        "that a viewer change you made looks right. It changes nothing, so "
        "it does not need Autopilot. `size`: \"large\" (1280x800, the "
        "default) or \"small\" (640x400, fewer tokens).",
        {"type": "object",
         "properties": {"size": {"type": "string", "enum": ["large", "small"]}}},
    )
    async def capture_view(args):
        import base64
        size = args.get("size") or "large"
        if size not in ("large", "small"):
            return _error("`size` must be \"large\" or \"small\".")
        result = await session.apply_viewer_action("capture_view", {"size": size})
        if not result.get("applied"):
            return _error(result.get("error") or "The view could not be captured.")
        detail = result.get("detail") or {}
        ref = str(detail.get("ref") or "")
        run_dir = os.path.realpath(session.run_dir)
        path = os.path.realpath(os.path.join(run_dir, ref))
        if not ref or not path.startswith(run_dir + os.sep) or not os.path.isfile(path):
            return _error("The browser reported a capture, but no picture arrived.")
        with open(path, "rb") as fh:
            data = fh.read()
        from backend import screenshot_validate
        dims = screenshot_validate.png_dimensions(data)
        if dims is None:
            return _error("The captured file is not a PNG.")
        return {"content": [
            {"type": "image", "data": base64.b64encode(data).decode("ascii"),
             "mimeType": "image/png"},
            {"type": "text", "text": (
                f"The Cell View at {dims[0]}x{dims[1]}, saved in the run directory "
                f"as {ref}. Screen y grows downward.")},
        ]}

    # ---- ANALYSE --------------------------------------------------------
    #
    # Spatial questions answered on the server, in one call each, with the
    # app's own definitions: backend/spatial_tools.py. Every one reads the
    # dataset only and runs off the agent loop. On an atlas each reads the
    # cells `_turn_scope` names (the sections the viewer shows, every row of
    # each), and its result says which in `scope`.

    _REGION_SCHEMA = {
        "type": "object",
        "description": (
            "Exactly one of: circle {center: [x, y], radius}; rect [xmin, "
            "ymin, xmax, ymax]; polygon [[x, y], ...]; around {cell_type (or "
            "field + value), radius}: every cell within `radius` of a cell of "
            "that type, the type itself excluded; selection: true, the cells "
            "the user selected for this message. Shapes and radii are in the "
            "viewer's coordinates and the dataset's units, as tissue_map and "
            "get_view_context report them; a shape catches only cells of the "
            "sections the viewer shows. On an atlas with no view (tissue_map "
            "then reports each section's own coordinates) a shape needs "
            "`section`, and is read in that section's coordinates."),
        "properties": {
            "circle": {"type": "object"},
            "rect": {"type": "array", "items": {"type": "number"},
                     "minItems": 4, "maxItems": 4},
            "polygon": {"type": "array",
                        "items": {"type": "array", "items": {"type": "number"}},
                        "minItems": 3, "maxItems": MAX_SELECTION_POLYGON_POINTS},
            "around": {"type": "object"},
            "selection": {"type": "boolean"},
        },
    }

    @tool(
        "query_region",
        "What is inside one area of the tissue, in one call: how many cells, "
        "their cell-type composition against the section(s) the area lies in "
        "(log2 enrichment), the sections it touches, and the genes higher or "
        "lower inside (the lasso panel's quick ranking, a screen; use "
        "compare_cells for a test). Describe the area with `region`. On an "
        "atlas it reads the sections the viewer shows, every cell of each; "
        "`scope` in the result says which cells were read.",
        {"type": "object",
         "properties": {
             "name": {"type": "string",
                      "description": "The dataset's directory name."},
             "region": _REGION_SCHEMA,
             "section": {"type": "string",
                         "description": "Optional. Keep only this section's "
                                        "cells (a section_id)."},
             "field": {"type": "string",
                       "description": "Optional. A categorical field id to "
                                      "count instead of the cell types."},
             "genes": {"type": "boolean",
                       "description": "Rank genes too (default true)."},
         },
         "required": ["name", "region"]},
    )
    async def query_region(args):
        from backend import spatial_tools
        name = str(args.get("name") or "")
        region = args.get("region")
        field = args.get("field")

        def run():
            _check_section_arg(args.get("section"))
            space, sel = _spatial_space(name, session.run_dir,
                                        use_selection=_uses_selection(region))
            return spatial_tools.query_region(
                space, region, args.get("section"), field, sel,
                genes=args.get("genes", True) is not False)
        out, err = await _spatial_call("query_region", run)
        return err or _text_compact(out)

    @tool(
        "neighbours_of",
        "Which cell types surround one type, against a shuffle of the labels. "
        "For every cell of `cell_type`, its k nearest neighbours within its "
        "own section (k=10 by default); for each other type, how much more "
        "or less often it is a neighbour than a randomly relabelled cell of "
        "the same section would be (x_expected, z), and "
        "target_cells_touching, the share of the type's cells with at least "
        "one such neighbour: the Colocalization tab's k-NN number at this k "
        "when the tab reads the same sections. On an atlas it reads the "
        "sections the viewer shows, every cell of each (`scope` says which). "
        "Pass `field` + `value` to use another categorical field.",
        {"type": "object",
         "properties": {
             "name": {"type": "string",
                      "description": "The dataset's directory name."},
             "cell_type": {"type": "string",
                           "description": "The type whose surroundings to "
                                          "measure."},
             "field": {"type": "string",
                       "description": "Optional. A categorical field id; then "
                                      "pass its level as `value`."},
             "value": {"type": "string",
                       "description": "A level of `field`."},
             "section": {"type": "string",
                         "description": "Optional. One section_id; default "
                                        "every section the viewer shows."},
             "k": {"type": "integer", "minimum": 1, "maximum": 50,
                   "description": "Neighbours per cell (default 10)."},
         },
         "required": ["name"]},
    )
    async def neighbours_of(args):
        from backend import spatial_tools
        name = str(args.get("name") or "")
        field = args.get("field")
        value = args.get("value") if field else args.get("cell_type")
        if not value:
            return _error("Give `cell_type`, or `field` and `value`.")
        k = args.get("k", spatial_tools.DEFAULT_K)
        if isinstance(k, bool) or not isinstance(k, int) or not 1 <= k <= 50:
            return _error("`k` must be an integer from 1 to 50.")

        def run():
            _check_section_arg(args.get("section"))
            space, _ = _spatial_space(name, session.run_dir)
            return spatial_tools.neighbours_of(space, value, field,
                                               args.get("section"), k)
        out, err = await _spatial_call("neighbours_of", run)
        return err or _text_compact(out)

    _GROUP_SCHEMA = {
        "type": "object",
        "description": (
            "Keys are ANDed: cell_type or cell_types [..]; category {field, "
            "value} or {field, values: [..]}; section (a section_id); region "
            "(as in query_region); selection: true. group_b may also be "
            "{\"rest\": true}: every other cell of group_a's sections, "
            "narrowed by any other keys given."),
        "properties": {
            "cell_type": {"type": "string"},
            "cell_types": {"type": "array", "items": {"type": "string"}},
            "category": {"type": "object"},
            "section": {"type": "string"},
            "region": {"type": "object"},
            "selection": {"type": "boolean"},
            "rest": {"type": "boolean"},
        },
    }

    @tool(
        "compare_cells",
        "Differential expression between ANY two groups of cells, with the "
        "Compare tab's own statistics (CP10K + log1p, Wilcoxon rank-sum, "
        "Benjamini-Hochberg; positive log2fc = higher in group A): a region "
        "against the rest of its section, one cell type inside a region "
        "against the same type elsewhere, the user's selection against "
        "another type. Returns the top genes each way; the full table is "
        "written to the run directory. Cells count as independent samples, "
        "so for a contiguous region rank by log2fc and pct, not by p-value. "
        "On an atlas the groups are taken from the sections the viewer shows, "
        "every cell of each (`scope` says which).",
        {"type": "object",
         "properties": {
             "name": {"type": "string",
                      "description": "The dataset's directory name."},
             "group_a": _GROUP_SCHEMA,
             "group_b": _GROUP_SCHEMA,
             "top": {"type": "integer", "minimum": 1, "maximum": 50,
                     "description": "Genes listed each way (default 15)."},
         },
         "required": ["name", "group_a", "group_b"]},
    )
    async def compare_cells(args):
        from backend import spatial_tools
        name = str(args.get("name") or "")
        group_a, group_b = args.get("group_a"), args.get("group_b")
        top = args.get("top", 15)
        if isinstance(top, bool) or not isinstance(top, int) or not 1 <= top <= 50:
            return _error("`top` must be an integer from 1 to 50.")

        def run():
            space, sel = _spatial_space(name, session.run_dir,
                                        use_selection=_uses_selection(group_a, group_b))
            out = spatial_tools.compare_cells(space, group_a, group_b, sel, top)
            full = out.pop("_full", None)
            if full is not None:
                blob = json.dumps({"group_a": out["group_a"], "group_b": out["group_b"],
                                   **full}, default=str)
                digest = hashlib.sha1(blob.encode()).hexdigest()[:10]
                out_dir = os.path.join(session.run_dir, "analyses")
                os.makedirs(out_dir, exist_ok=True)
                path = os.path.join(out_dir, f"compare-{digest}.json")
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write(blob)
                out["full_table"] = path
            return out
        out, err = await _spatial_call("compare_cells", run)
        return err or _text_compact(out)

    # ---- CONTROL -------------------------------------------------------
    #
    # Every tool below actually CHANGES what the user's browser tab shows,
    # rather than reading it — a different kind of tool from everything
    # above, and gated differently. Each one's FIRST move is
    # `session.apply_viewer_action(...)`, which checks this notebook's
    # Autopilot setting (Off/Ask/Allow — see `agent_policy.
    # viewer_control_decision`) before anything reaches the browser, and
    # then waits for that browser tab to actually apply the change and say
    # so. Off refuses outright; Ask suspends for a live person exactly like
    # any other approval; nothing here ever reports success on the strength
    # of a queued event alone.

    @tool(
        "set_viewer_camera",
        "Move the main spatial viewer's camera. Every field is OPTIONAL and "
        "PATCHES the current camera — an omitted field is left exactly as it "
        "is, so \"zoom in a little\" can send just `zoom` without disturbing "
        "the pan position. Requires this notebook's Autopilot setting "
        "to be Ask or Allow (visible in the Assistant panel); refused "
        "outright when it is Off. On Ask, this call suspends for the user's "
        "decision exactly like any other approval. `fit` ignores every "
        "other field and asks the browser to compute the camera itself. "
        "One view is usually enough; when an answer spans scales, move "
        "coarse to fine (overview, region, detail).",
        {"type": "object",
         "properties": {
             "target": {"type": "array", "items": {"type": "number"},
                        "minItems": 2, "maxItems": 3,
                        "description": "[x, y] (2D) or [x, y, z] (3D) in the "
                                       "dataset's own data coordinates — the "
                                       "same numbers get_view_context.camera."
                                       "target reports."},
             "zoom": {"type": "number",
                      "description": "deck.gl log2 zoom. Roughly -10 (whole "
                                     "dataset) to 10 (single cells); values "
                                     "outside about [-15, 15] are refused as "
                                     "certainly a mistake."},
             "rotation_2d": {"type": "integer", "enum": [0, 90, 180, 270],
                             "description": "2D view only. Ignored in 3D."},
             "rotation_orbit": {"type": "number",
                                "description": "3D view only: the orbit "
                                               "angle in degrees."},
             "rotation_x": {"type": "number",
                            "description": "3D view only: the elevation "
                                           "angle in degrees, roughly -90 to 90."},
             "fit": {"type": "string", "enum": ["dataset", "selection"],
                     "description": "Frame the whole dataset, or the current "
                                    "selection (refused if there is none). "
                                    "Overrides every other field."},
         }},
    )
    async def set_viewer_camera(args):
        fit = args.get("fit")
        if fit is not None:
            if fit not in ("dataset", "selection"):
                return _error("`fit` must be \"dataset\" or \"selection\".")
            clean = {"fit": fit}
        else:
            clean = {}
            target = args.get("target")
            if target is not None:
                if (not isinstance(target, list) or len(target) not in (2, 3)
                        or not all(_is_finite_number(v) for v in target)
                        or any(abs(v) > 1e7 for v in target)):
                    return _error("`target` must be [x, y] or [x, y, z], finite "
                                  "numbers no larger in magnitude than 1e7.")
                clean["target"] = [float(v) for v in target]
            zoom = args.get("zoom")
            if zoom is not None:
                if not _is_finite_number(zoom) or not (-15 <= zoom <= 15):
                    return _error("`zoom` must be a finite number between -15 and 15.")
                clean["zoom"] = float(zoom)
            rot2d = args.get("rotation_2d")
            if rot2d is not None:
                if rot2d not in (0, 90, 180, 270):
                    return _error("`rotation_2d` must be 0, 90, 180 or 270.")
                clean["rotation_2d"] = int(rot2d)
            orbit = args.get("rotation_orbit")
            if orbit is not None:
                if not _is_finite_number(orbit) or abs(orbit) > 720:
                    return _error("`rotation_orbit` must be a finite number, "
                                  "at most 720 in magnitude.")
                clean["rotation_orbit"] = float(orbit)
            rotx = args.get("rotation_x")
            if rotx is not None:
                if not _is_finite_number(rotx) or not (-90 <= rotx <= 90):
                    return _error("`rotation_x` must be a finite number between -90 and 90.")
                clean["rotation_x"] = float(rotx)
            if not clean:
                return _error("Give at least one of target, zoom, rotation_2d, "
                              "rotation_orbit, rotation_x, or fit.")
        result = await session.apply_viewer_action("set_viewer_camera", clean)
        if not result.get("applied"):
            return _error(result.get("error") or "The camera was not changed.")
        return _text("The camera was moved.")

    @tool(
        "focus_on",
        "Fly the camera to a group of cells and frame it with a small margin. "
        "Exactly one of: `cell_type`; `category` {field, value}; `section` (a "
        "section_id); `bounds` [xmin, ymin, xmax, ymax] in viewer "
        "coordinates (e.g. a patch from tissue_map), framed exactly; "
        "`selection`: true. For a group it frames the 1st-99th percentile of "
        "the matching cells that are drawn (hidden sections left out), so a "
        "few stray cells do not zoom out to everything; a hidden section is "
        "refused until set_viewer_sections shows it. Requires `dataset`, the "
        "one open, and this notebook's Autopilot setting to be Ask or "
        "Allow. One view is usually enough; when an answer spans scales, "
        "frame coarse to fine (overview, region, detail).",
        {"type": "object",
         "properties": {
             "dataset": {"type": "string",
                         "description": "The dataset's directory name — must "
                                        "be the one actually open."},
             "cell_type": {"type": "string"},
             "category": {"type": "object",
                          "properties": {"field": {"type": "string"},
                                         "value": {"type": "string"}},
                          "description": "{field: a categorical field id, "
                                         "value: one of its levels}."},
             "section": {"type": "string"},
             "bounds": {"type": "array", "items": {"type": "number"},
                        "minItems": 4, "maxItems": 4},
             "selection": {"type": "boolean"},
             "padding": {"type": "number", "minimum": 0, "maximum": 1,
                         "description": "Margin as a fraction of the framed "
                                        "size (default 0.08)."},
         },
         "required": ["dataset"]},
    )
    async def focus_on(args):
        allowed = {"dataset", "cell_type", "category", "section", "bounds",
                   "selection", "padding"}
        extra = set(args) - allowed
        if extra:
            return _error(f"Unknown argument(s): {', '.join(sorted(extra))}.")
        dataset_name = str(args.get("dataset") or "")
        try:
            dataset_dir = _dataset_dir(dataset_name)
            from backend.diffexp import _load_meta, categorical_fields
            meta = _load_meta(dataset_dir)
        except (ValueError, FileNotFoundError, OSError) as exc:
            return _error(str(exc))
        targets = [k for k in ("cell_type", "category", "section", "bounds")
                   if args.get(k) is not None]
        if args.get("selection") is True:
            targets.append("selection")
        if len(targets) != 1:
            return _error("Give exactly one of cell_type, category, section, bounds "
                          f"or selection; got {targets or '(none)'}.")
        target = targets[0]
        clean = {}
        if target == "cell_type":
            name = str(args["cell_type"]).strip()
            types = list(meta.get("cell_types") or [])
            if not types:
                return _error(f"{dataset_name!r} has no cell-type annotation; "
                              "use `category`.")
            if name not in types:
                lower = {t.lower(): t for t in types}
                if name.lower() not in lower:
                    return _error(f"{name!r} is not a cell type of {dataset_name!r}.")
                name = lower[name.lower()]
            clean["cell_type"] = name
        elif target == "category":
            cat = args["category"]
            if not isinstance(cat, dict) or not cat.get("field") or cat.get("value") is None:
                return _error("`category` must be {field, value}.")
            entries = {e["field"]: e for e in categorical_fields(meta)}
            entry = entries.get(str(cat["field"]))
            if entry is None:
                return _error(f"{cat['field']!r} is not a categorical field of "
                              f"{dataset_name!r}. Fields: {', '.join(entries) or '(none)'}.")
            if str(cat["value"]) not in entry["levels"]:
                return _error(f"{cat['value']!r} is not a level of {cat['field']!r}.")
            clean["category"] = {"field": entry["field"], "value": str(cat["value"])}
        elif target == "section":
            sid = str(args["section"]).strip()
            ids = [str(s.get("section_id")) for s in meta.get("sections") or []]
            labels = {str(s.get("label")): str(s.get("section_id"))
                      for s in meta.get("sections") or []}
            if sid not in ids and sid in labels:
                sid = labels[sid]
            if sid not in ids:
                return _error(f"{sid!r} is not a section of {dataset_name!r}. "
                              f"Sections: {', '.join(ids[:40])}.")
            clean["section"] = sid
        elif target == "bounds":
            b = args["bounds"]
            if not (isinstance(b, list) and len(b) == 4
                    and all(_is_finite_number(v) for v in b)
                    and b[0] < b[2] and b[1] < b[3]):
                return _error("`bounds` must be [xmin, ymin, xmax, ymax], finite, "
                              "with xmin < xmax and ymin < ymax.")
            clean["bounds"] = [float(v) for v in b]
        else:
            clean["selection"] = True
        pad = args.get("padding")
        if pad is not None:
            if not _is_finite_number(pad) or not 0 <= pad <= 1:
                return _error("`padding` must be a number from 0 to 1.")
            clean["padding"] = float(pad)
        result = await session.apply_viewer_action("focus_on", clean)
        if not result.get("applied"):
            return _error(result.get("error") or "The camera was not moved.")
        detail = result.get("detail") or {}
        n = detail.get("n_cells")
        bounds = detail.get("bounds")
        msg = "The camera now frames them."
        if isinstance(n, int):
            msg = f"The camera now frames {n:,} cells."
        if isinstance(bounds, list) and len(bounds) == 4:
            msg += f" Bounds [{', '.join(f'{v:.6g}' for v in bounds if isinstance(v, (int, float)))}]."
        return _text(msg)

    @tool(
        "set_viewer_tab",
        "Activate one tab in the main spatial viewer's tab rail — the exact "
        "same effect as the user clicking it (e.g. \"genes\", \"types\", "
        "\"sections\"). Only a tab the CURRENTLY open dataset actually shows "
        "is valid; call get_view_context first if unsure which ones exist "
        "right now — its `active_tab` field names the one already active, "
        "and describes the dataset the ids below have to match. Requires "
        "this notebook's Autopilot setting to be Ask or Allow.",
        {"type": "object",
         "properties": {
             "tab_id": {"type": "string",
                        "description": "A tab id exactly as get_view_context's "
                                       "active_tab reports it, or as seen in "
                                       "the tab strip — e.g. \"genes\", "
                                       "\"types\", \"sections\", \"stats\"."},
         },
         "required": ["tab_id"]},
    )
    async def set_viewer_tab(args):
        tab_id = str(args.get("tab_id") or "").strip()
        # Same charset the compound paint ids already use ("genes:pathway")
        # — a real tab id, never a CSS selector or a path.
        if not tab_id or not re.match(r"^[A-Za-z0-9_:-]{1,64}$", tab_id):
            return _error("`tab_id` must be a short id, e.g. \"genes\" or "
                          "\"types\" — see get_view_context.active_tab.")
        result = await session.apply_viewer_action("set_viewer_tab", {"tab_id": tab_id})
        if not result.get("applied"):
            return _error(result.get("error") or "The tab was not changed.")
        return _text(f"Activated tab {tab_id!r}.")

    @tool(
        "set_viewer_sections",
        "Show, hide or focus sections of a multi-section dataset in the "
        "viewer, with the controls a user has. `op`: show / hide (the listed "
        "sections), only (exactly the listed ones shown, the rest hidden; "
        "`only` with one id shows just that section), all (every section), "
        "focus (ONE section stays bright, the others dim), unfocus. On an "
        "atlas, show / hide / only / all change which sections are loaded: "
        "the montage re-flows, the user's lasso is cleared and a "
        "paint_values layer is replaced. `sections`: section_ids as "
        "describe_sections reports them. Requires `dataset`, the one open, "
        "and this notebook's Autopilot setting to be Ask or Allow.",
        {"type": "object",
         "properties": {
             "dataset": {"type": "string",
                         "description": "The dataset's directory name — must "
                                        "be the one actually open."},
             "op": {"type": "string",
                    "enum": ["show", "hide", "only", "all", "focus", "unfocus"]},
             "sections": {"type": "array", "items": {"type": "string"},
                          "minItems": 1, "maxItems": 500},
         },
         "required": ["dataset", "op"]},
    )
    async def set_viewer_sections(args):
        allowed = {"dataset", "op", "sections"}
        extra = set(args) - allowed
        if extra:
            return _error(f"Unknown argument(s): {', '.join(sorted(extra))}.")
        op = str(args.get("op") or "")
        if op not in ("show", "hide", "only", "all", "focus", "unfocus"):
            return _error("`op` must be show, hide, only, all, focus or unfocus.")
        dataset_name = str(args.get("dataset") or "")
        try:
            dataset_dir = _dataset_dir(dataset_name)
            from backend.diffexp import _load_meta
            meta = _load_meta(dataset_dir)
        except (ValueError, FileNotFoundError, OSError) as exc:
            return _error(str(exc))
        secs = meta.get("sections") or []
        if len(secs) < 2:
            return _error(f"{dataset_name!r} has a single section; there is "
                          "nothing to show or hide.")
        ids = [str(s.get("section_id")) for s in secs]
        labels = {str(s.get("label")): str(s.get("section_id")) for s in secs}
        clean = {"op": op}
        names = args.get("sections")
        if op in ("all", "unfocus"):
            if names:
                return _error(f"`op={op!r}` takes no `sections`.")
        else:
            if not isinstance(names, list) or not names:
                return _error(f"`op={op!r}` needs `sections`.")
            resolved = []
            for raw in names:
                sid = str(raw).strip()
                if sid not in ids and sid in labels:
                    sid = labels[sid]
                if sid not in ids:
                    return _error(f"{sid!r} is not a section of {dataset_name!r}. "
                                  f"Sections: {', '.join(ids[:40])}.")
                if sid not in resolved:
                    resolved.append(sid)
            if op == "focus" and len(resolved) != 1:
                return _error("`op=\"focus\"` isolates exactly one section.")
            clean["sections"] = resolved
        result = await session.apply_viewer_action("set_viewer_sections", clean)
        if not result.get("applied"):
            return _error(result.get("error") or "The sections were not changed.")
        detail = result.get("detail") or {}
        parts = [f"Sections {op!r} applied."]
        vis = detail.get("visible")
        n_vis = detail.get("n_visible")
        if not isinstance(n_vis, int) and isinstance(vis, list):
            n_vis = len(vis)
        if isinstance(vis, list) and vis:
            shown = ", ".join(str(v) for v in vis[:20])
            more = n_vis - min(20, len(vis)) if isinstance(n_vis, int) else 0
            parts.append(f"Visible: {shown}" + (f" (+{more} more)." if more > 0 else "."))
        elif isinstance(n_vis, int):
            parts.append(f"{n_vis} sections visible.")
        if detail.get("focus"):
            parts.append(f"Focused on {detail['focus']}.")
        return _text(" ".join(parts))

    @tool(
        "set_viewer_paint",
        "Set what colours the cells in the main spatial viewer: the cell-type "
        "legend, one gene (raw or smoothed density), up to three genes as an "
        "RGB overlay, a categorical obs field, a continuous obs field, or a "
        "neutral reset. This also switches the visible tab to whichever one "
        "owns the requested layer (Genes for gene/gene_density/multi_gene, "
        "Cell Types/Categoricals/Continuous for the other three) — there is "
        "no way to paint by gene while a different tab stays on screen, the "
        "same as a real user cannot see a gene painted without opening the "
        "Genes tab themselves. Requires `dataset` — the one actually open in "
        "the viewer — so gene and field names are checked against its REAL "
        "metadata; call describe_dataset first if unsure what exists. "
        "Requires this notebook's Autopilot setting to be Ask or Allow.",
        {"type": "object",
         "properties": {
             "dataset": {"type": "string",
                        "description": "The dataset's directory name — must "
                                       "be the one actually open."},
             "kind": {"type": "string", "enum": list(PAINT_KINDS),
                      "description": "none: neutral/reset. cell_type: the "
                                     "dataset's cell-type legend. gene: one "
                                     "gene, raw values. gene_density: one "
                                     "gene, smoothed spatial density (2D "
                                     "spatial datasets only). multi_gene: 1-3 "
                                     "genes as an R/G/B overlay. categorical: "
                                     "an existing categorical obs field by "
                                     "its stable id. continuous: an existing "
                                     "continuous obs field by its stable id "
                                     "(the Continuous tab's own value, never "
                                     "a gene — use gene/gene_density for "
                                     "that)."},
             "gene": {"type": "string",
                      "description": "Required for kind=gene or "
                                     "gene_density."},
             "genes": {"type": "array", "items": {"type": "string"},
                       "minItems": 1, "maxItems": 3,
                       "description": "Required for kind=multi_gene: 1 to 3 "
                                      "gene names, mapped to R/G/B in the "
                                      "order given."},
             "field": {"type": "string",
                       "description": "Required for kind=categorical or "
                                      "kind=continuous: the field's stable "
                                      "id, e.g. from describe_dataset."},
             "colormap": {"type": "string", "enum": list(figure_schema.COLORMAPS),
                          "description": "Optional, only for kind=gene or "
                                         "gene_density. Changes the SAME "
                                         "Genes-tab colormap control a user "
                                         "click does (GENE_CMAP) — applies "
                                         "to both raw and density mode, and "
                                         "stays set for later gene picks "
                                         "until changed again."},
         },
         "required": ["dataset", "kind"]},
    )
    async def set_viewer_paint(args):
        allowed = {"dataset", "kind", "gene", "genes", "field", "colormap"}
        extra = set(args) - allowed
        if extra:
            return _error(f"Unknown argument(s): {', '.join(sorted(extra))}.")
        kind = str(args.get("kind") or "").strip()
        if kind not in PAINT_KINDS:
            return _error(f"`kind` must be one of {', '.join(PAINT_KINDS)}; "
                          f"got {kind!r}.")
        dataset_name = str(args.get("dataset") or "")
        try:
            dataset_dir = _dataset_dir(dataset_name)
        except (ValueError, FileNotFoundError) as exc:
            return _error(str(exc))
        try:
            from backend.diffexp import _load_meta, categorical_fields
            meta = _load_meta(dataset_dir)
        except (OSError, ValueError) as exc:
            return _error(f"Could not read {dataset_name!r}'s metadata: {exc}")

        clean = {"kind": kind}
        if kind == "cell_type":
            if not meta.get("cell_types"):
                return _error(f"{dataset_name!r} has no cell-type annotation.")
        elif kind in ("gene", "gene_density"):
            gene = str(args.get("gene") or "").strip()
            if not gene:
                return _error(f"`gene` is required for kind={kind!r}.")
            from backend.dataset_summary import _gene_names
            if gene not in _gene_names(dataset_dir, meta):
                return _error(f"{gene!r} is not a gene in {dataset_name!r}.")
            clean["gene"] = gene
            if kind == "gene_density" and \
                    (meta.get("spatial") or {}).get("mode") != "2d":
                return _error("Gene density is only available for a 2D "
                              "spatial dataset — this one is not.")
            colormap = args.get("colormap")
            if colormap is not None:
                if colormap not in figure_schema.COLORMAPS:
                    return _error("`colormap` must be one of "
                                  f"{', '.join(figure_schema.COLORMAPS)}.")
                clean["colormap"] = colormap
        elif kind == "multi_gene":
            genes = args.get("genes")
            if not isinstance(genes, list) or not (1 <= len(genes) <= 3) \
                    or not all(isinstance(g, str) and g for g in genes):
                return _error("`genes` must be an array of 1 to 3 gene names.")
            from backend.dataset_summary import _gene_names
            available = set(_gene_names(dataset_dir, meta))
            bad = [g for g in genes if g not in available]
            if bad:
                return _error(f"Unknown gene(s) for {dataset_name!r}: "
                              f"{', '.join(bad)}.")
            clean["genes"] = list(genes)
        elif kind == "categorical":
            field = str(args.get("field") or "").strip()
            fields = {f["field"] for f in categorical_fields(meta)
                     if f["field"] != "cell_type_idx"}
            if field not in fields:
                avail = ", ".join(sorted(fields)) or "(none)"
                return _error(f"{field!r} is not a categorical field on "
                              f"{dataset_name!r}. Available: {avail}.")
            clean["field"] = field
        elif kind == "continuous":
            field = str(args.get("field") or "").strip()
            fields = {c["name"] for c in _paintable_continuous_fields(meta)}
            if field not in fields:
                avail = ", ".join(sorted(fields)) or "(none)"
                return _error(f"{field!r} is not a continuous field on "
                              f"{dataset_name!r}. Available: {avail}.")
            clean["field"] = field
        # kind == "none": no further fields.

        result = await session.apply_viewer_action("set_viewer_paint", clean)
        if not result.get("applied"):
            return _error(result.get("error") or "The paint layer was not changed.")
        return _text(f"Paint set to {kind!r}.")

    @tool(
        "paint_values",
        "Paint your own per-cell result onto the tissue as a temporary colour "
        "layer with a key: a score, a distance, a label you computed in a "
        "script. `values`: path of a .npy file in the run directory holding "
        "one value per cell, in the order agent_kit's dataset(name) reads "
        "them (NaN = no value; on an atlas, every section in atlas order). "
        "`kind`: \"continuous\" (optional `colormap`, `domain` [lo, hi]) or "
        "\"categorical\" (integer codes 0..k-1, `categories` their k names, "
        "optional `colors` #rrggbb). The next paint change, by you or the "
        "user, replaces it. Requires `dataset`, the one open, and this "
        "notebook's Autopilot setting to be Ask or Allow.",
        {"type": "object",
         "properties": {
             "dataset": {"type": "string",
                         "description": "The dataset's directory name — must "
                                        "be the one actually open."},
             "values": {"type": "string",
                        "description": "Path of a .npy file in the run "
                                       "directory (np.save), one value per "
                                       "cell."},
             "kind": {"type": "string", "enum": ["continuous", "categorical"]},
             "label": {"type": "string",
                       "description": "What the colours mean, shown with the "
                                      "key."},
             "colormap": {"type": "string",
                          "enum": list(figure_schema.ALL_COLORMAPS)},
             "domain": {"type": "array", "items": {"type": "number"},
                        "minItems": 2, "maxItems": 2},
             "categories": {"type": "array", "items": {"type": "string"},
                            "minItems": 1, "maxItems": MAX_PAINT_CATEGORIES},
             "colors": {"type": "array", "items": {"type": "string"},
                        "minItems": 1, "maxItems": MAX_PAINT_CATEGORIES},
         },
         "required": ["dataset", "values", "kind"]},
    )
    async def paint_values(args):
        import numpy as np
        allowed = {"dataset", "values", "kind", "label", "colormap", "domain",
                   "categories", "colors"}
        extra = set(args) - allowed
        if extra:
            return _error(f"Unknown argument(s): {', '.join(sorted(extra))}.")
        kind = str(args.get("kind") or "")
        if kind not in ("continuous", "categorical"):
            return _error("`kind` must be \"continuous\" or \"categorical\".")
        dataset_name = str(args.get("dataset") or "")
        try:
            dataset_dir = _dataset_dir(dataset_name)
            from backend.diffexp import _load_meta
            meta = _load_meta(dataset_dir)
        except (ValueError, FileNotFoundError, OSError) as exc:
            return _error(str(exc))
        label = str(args.get("label") or "Assistant values").strip()[:MAX_PAINT_LABEL]
        run_dir = os.path.realpath(session.run_dir)
        raw = str(args.get("values") or "")
        path = os.path.realpath(raw if os.path.isabs(raw) else os.path.join(run_dir, raw))
        if not path.startswith(run_dir + os.sep):
            return _error(f"`values` must be a file inside this session's run "
                          f"directory ({run_dir}).")
        if not path.endswith(".npy") or not os.path.isfile(path):
            return _error(f"No .npy file at {path}; write one with np.save.")
        try:
            vals = np.load(path, allow_pickle=False)
        except (OSError, ValueError) as exc:
            return _error(f"Could not read {path}: {exc}")
        if vals.ndim != 1 or vals.dtype.kind not in "fiub":
            return _error("`values` must hold a 1-D numeric array, one value per cell.")
        vals = vals.astype(np.float64)

        vc = _read_view_context(session.run_dir)
        clean = {"kind": kind, "label": label}
        if meta.get("atlas"):
            sections = meta.get("sections") or []
            total = sum(int(s.get("n_cells") or 0) for s in sections)
            if vals.shape[0] != total:
                return _error(f"`values` has {vals.shape[0]:,} entries; {dataset_name!r} "
                              f"has {total:,} cells in its sections, in atlas order.")
            if not vc or vc.get("dataset") != dataset_name or \
                    not (vc.get("atlas") or {}).get("composition"):
                return _error(f"{dataset_name!r} is not open in the viewer with its "
                              "sections loaded, so there is nothing to paint.")
            start, pos = {}, 0
            for s in sections:
                start[str(s.get("section_id"))] = (pos, int(s.get("n_cells") or 0))
                pos += int(s.get("n_cells") or 0)
            parts = []
            for entry in vc["atlas"]["composition"]:
                sid = str(entry.get("section_id"))
                if sid not in start:
                    return _error(f"The viewer has section {sid!r} loaded, which "
                                  f"{dataset_name!r} does not list.")
                lo, n_sec = start[sid]
                count = min(int(entry.get("count") or n_sec), n_sec)
                parts.append(vals[lo:lo + count])
            shown = np.concatenate(parts) if parts else np.zeros(0)
            clean["composition_version"] = vc["atlas"].get("composition_version")
        else:
            n = int(meta.get("n_cells") or 0)
            if vals.shape[0] != n:
                return _error(f"`values` has {vals.shape[0]:,} entries; {dataset_name!r} "
                              f"has {n:,} cells.")
            if vc and vc.get("dataset") not in (None, dataset_name):
                return _error(f"{vc.get('dataset')!r} is open in the viewer, not "
                              f"{dataset_name!r}.")
            shown = vals

        if kind == "categorical":
            cats = args.get("categories")
            if not isinstance(cats, list) or not cats or len(cats) > MAX_PAINT_CATEGORIES \
                    or not all(isinstance(c, str) and c.strip() and len(c) <= 80 for c in cats):
                return _error(f"`categories` must name 1 to {MAX_PAINT_CATEGORIES} "
                              "categories, one per code.")
            codes = shown[np.isfinite(shown) & (shown >= 0)]
            if codes.size and (np.any(codes != np.round(codes)) or codes.max() >= len(cats)):
                return _error(f"Categorical `values` must be integer codes 0..{len(cats) - 1} "
                              "(NaN or negative for no value).")
            clean["categories"] = [c.strip() for c in cats]
            colors = args.get("colors")
            if colors is not None:
                if not isinstance(colors, list) or len(colors) != len(cats) or \
                        not all(isinstance(c, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", c)
                                for c in colors):
                    return _error("`colors` must be one #rrggbb per category.")
                clean["colors"] = colors
        else:
            cmap = args.get("colormap") or "viridis"
            if cmap not in figure_schema.ALL_COLORMAPS:
                return _error(f"`colormap` must be one of {', '.join(figure_schema.ALL_COLORMAPS)}.")
            clean["colormap"] = cmap
            dom = args.get("domain")
            if dom is not None:
                if not (isinstance(dom, list) and len(dom) == 2
                        and all(_is_finite_number(v) for v in dom) and dom[0] < dom[1]):
                    return _error("`domain` must be [lo, hi], finite, lo < hi.")
                clean["domain"] = [float(dom[0]), float(dom[1])]
            if not np.isfinite(shown).any():
                return _error("Every value is NaN; there is nothing to paint.")

        out_dir = os.path.join(session.run_dir, "paint")
        os.makedirs(out_dir, exist_ok=True)
        fname = f"{uuid.uuid4().hex[:12]}.f32"
        tmp = os.path.join(out_dir, fname + ".tmp")
        shown.astype("<f4").tofile(tmp)
        os.replace(tmp, os.path.join(out_dir, fname))
        clean["ref"] = f"paint/{fname}"
        clean["n_cells"] = int(shown.shape[0])
        result = await session.apply_viewer_action("paint_values", clean)
        if not result.get("applied"):
            return _error(result.get("error") or "Nothing was painted.")
        detail = result.get("detail") or {}
        n_p = detail.get("n_painted")
        msg = f"Painted {label!r}"
        if isinstance(n_p, int):
            msg += f" on {n_p:,} of {int(shown.shape[0]):,} cells"
        return _text(msg + ".")

    # ---- set_viewer_selection ------------------------------------------------
    #
    # Goes through the SAME production selection machinery a real lasso,
    # rectangle or 3D-box drag reaches — never a parallel "assistant
    # selection" state. `POLYGON.publishSelection()` (polygon.js) is the one
    # choke point every selection producer already funnels through (the
    # region panel, the visibility mask/highlight, the region-summary
    # request, the Region-Comparison CTA — all of it, for free); this tool's
    # frontend handler (viewerControl.js) calls the SAME function, via a
    # small public entry point on POLYGON (`selectByDataPolygon` —
    # `_select()`/`_selectIndices()` read mouse-drag state as an implicit
    # side channel rather than taking clean parameters, which is not
    # something to expose to a model-driven caller) and the SAME
    # `VIEWER.setSlabRange`/`isCellInsideSlabs` machinery the Slab tab's own
    # "Analyze active volume" button uses for 3D.
    #
    # Coordinates are always real DATASET coordinates — never screen/CSS
    # pixels — exactly like `POLYGON.vertices` already are (see polygon.js's
    # own file-header note).
    @tool(
        "set_viewer_selection",
        "Create, extend, shrink or clear the cell selection in the main "
        "spatial viewer — the SAME selection a person draws with the Lasso, "
        "Rectangle or 3D Box tools, with the SAME visible highlight and the "
        "SAME downstream region-summary/comparison behaviour. Requires "
        "`dataset` — the one actually open — and `op`: `clear` (empties the "
        "selection); `replace` (the new region becomes the whole "
        "selection); `add` (union with whatever is already selected); "
        "`remove` (subtract from whatever is already selected). `replace`/"
        "`add`/`remove` need exactly ONE of: `cells` (explicit stable cell "
        "ids — small selections only, see its own limit), `polygon` (a 2D "
        "region in real dataset coordinates, not screen pixels — the same "
        "geometry the Lasso tool draws), `rect` (an axis-aligned 2D "
        "rectangle in real dataset coordinates), or `box3d` (an "
        "axis-aligned 3D box in real dataset coordinates, 3D spatial "
        "datasets only — the same mechanism the Slab tab's Box mode uses; "
        "moves the visible clip box, same as a real Slab selection would). "
        "On a multi-section ATLAS dataset, every op except `clear` also "
        "requires `atlas` — call get_view_context first and pass its "
        "`view_context.atlas.composition`/`composition_version`/"
        "`fingerprint` verbatim; a composition that has since changed is "
        "refused rather than silently applied to the wrong arrangement. "
        "Requires this notebook's Autopilot setting to be Ask or "
        "Allow.",
        {"type": "object",
         "properties": {
             "dataset": {"type": "string",
                        "description": "The dataset's directory name — must "
                                       "be the one actually open."},
             "op": {"type": "string", "enum": ["replace", "add", "remove", "clear"],
                    "description": "replace: the region becomes the whole "
                                   "selection. add: union with the current "
                                   "selection. remove: subtract from the "
                                   "current selection. clear: empty it — "
                                   "takes no other field."},
             "cells": {"type": "array", "items": {"type": "integer", "minimum": 0},
                       "minItems": 1, "maxItems": MAX_EXPLICIT_SELECTION_CELLS,
                       "description": "Explicit stable cell ids (row "
                                      "positions in this dataset's own "
                                      "arrays, as get_view_context/"
                                      "describe_dataset report them). For a "
                                      "small, specific set of cells only — "
                                      f"at most {MAX_EXPLICIT_SELECTION_CELLS}. "
                                      "Use polygon/rect/box3d for a real "
                                      "region regardless of how many cells "
                                      "it ends up covering."},
             "polygon": {"type": "array",
                         "items": {"type": "array", "items": {"type": "number"},
                                  "minItems": 2, "maxItems": 2},
                         "minItems": 3, "maxItems": MAX_SELECTION_POLYGON_POINTS,
                         "description": "[[x, y], ...] in real dataset "
                                        "coordinates (never screen/CSS "
                                        "pixels) — the same 2D region shape "
                                        "the Lasso tool draws."},
             "rect": {"type": "array", "items": {"type": "number"},
                      "minItems": 4, "maxItems": 4,
                      "description": "[xmin, ymin, xmax, ymax] in real "
                                     "dataset coordinates."},
             "box3d": {"type": "object",
                       "properties": {
                           "x": {"type": "array", "items": {"type": "number"},
                                "minItems": 2, "maxItems": 2},
                           "y": {"type": "array", "items": {"type": "number"},
                                "minItems": 2, "maxItems": 2},
                           "z": {"type": "array", "items": {"type": "number"},
                                "minItems": 2, "maxItems": 2},
                       },
                       "description": "Any subset of {x,y,z}: [min, max] in "
                                      "real dataset coordinates per axis "
                                      "given; an axis left out is "
                                      "unrestricted. 3D spatial datasets "
                                      "only."},
             "atlas": {"type": "object",
                       "properties": {
                           "composition": {"type": "array",
                                           "items": {"type": "object"}},
                           "composition_version": {"type": "integer"},
                           "fingerprint": {"type": "string"},
                       },
                       "description": "Required for every op except `clear` "
                                      "on a multi-section atlas dataset — "
                                      "pass get_view_context's "
                                      "view_context.atlas object verbatim."},
         },
         "required": ["dataset", "op"]},
    )
    async def set_viewer_selection(args):
        allowed = {"dataset", "op", "cells", "polygon", "rect", "box3d", "atlas"}
        extra = set(args) - allowed
        if extra:
            return _error(f"Unknown argument(s): {', '.join(sorted(extra))}.")
        op = str(args.get("op") or "").strip()
        if op not in ("replace", "add", "remove", "clear"):
            return _error("`op` must be one of 'replace', 'add', 'remove', 'clear'; "
                          f"got {op!r}.")
        dataset_name = str(args.get("dataset") or "")
        try:
            dataset_dir = _dataset_dir(dataset_name)
        except (ValueError, FileNotFoundError) as exc:
            return _error(str(exc))
        try:
            from backend.diffexp import _load_meta
            meta = _load_meta(dataset_dir)
        except (OSError, ValueError) as exc:
            return _error(f"Could not read {dataset_name!r}'s metadata: {exc}")

        source_keys = [k for k in ("cells", "polygon", "rect", "box3d") if k in args]
        if op == "clear":
            if source_keys or "atlas" in args:
                return _error("`op=\"clear\"` takes no cells/polygon/rect/box3d/atlas "
                              f"— got {', '.join(source_keys + (['atlas'] if 'atlas' in args else []))}.")
            clean = {"op": "clear"}
        else:
            if len(source_keys) != 1:
                return _error(f'`op={op!r}` needs EXACTLY ONE of cells/polygon/rect/'
                              f"box3d; got {source_keys or '(none)'}.")
            kind = source_keys[0]
            clean = {"op": op}

            if kind == "cells":
                cells = args.get("cells")
                if not isinstance(cells, list) or not cells:
                    return _error("`cells` must be a non-empty array.")
                if len(cells) > MAX_EXPLICIT_SELECTION_CELLS:
                    return _error(f"`cells` may name at most "
                                  f"{MAX_EXPLICIT_SELECTION_CELLS} cells; for a "
                                  "larger region use polygon/rect/box3d instead.")
                clean_cells = []
                for c in cells:
                    if isinstance(c, bool) or not isinstance(c, int) or c < 0:
                        return _error("`cells` must be non-negative integers.")
                    clean_cells.append(c)
                # Bounds-checked here only for a FLAT dataset, whose n_cells is a
                # static, reliable fact of this file. An atlas's CURRENT composed
                # cell count depends on which sections are composed right now —
                # not something this meta.json alone can answer — so that bound
                # is instead enforced live, in the browser, against the actual
                # VIEWER.meta.n_cells at apply time (see viewerControl.js).
                n_cells = meta.get("n_cells")
                if not meta.get("atlas") and isinstance(n_cells, int):
                    bad = sorted({c for c in clean_cells if c >= n_cells})
                    if bad:
                        shown = ", ".join(str(b) for b in bad[:5])
                        more = f" (+{len(bad) - 5} more)" if len(bad) > 5 else ""
                        return _error(f"cell id(s) out of range for {dataset_name!r} "
                                      f"(n_cells={n_cells}): {shown}{more}.")
                clean["cells"] = sorted(set(clean_cells))   # deterministic dedupe

            elif kind == "polygon":
                polygon = args.get("polygon")
                if not isinstance(polygon, list) or len(polygon) < 3:
                    return _error("`polygon` needs at least 3 points.")
                if len(polygon) > MAX_SELECTION_POLYGON_POINTS:
                    return _error("`polygon` may have at most "
                                  f"{MAX_SELECTION_POLYGON_POINTS} points.")
                pts = []
                for p in polygon:
                    if not (isinstance(p, list) and len(p) == 2):
                        return _error("each polygon point must be [x, y].")
                    x, y = p
                    if isinstance(x, bool) or isinstance(y, bool) \
                            or not isinstance(x, (int, float)) or not isinstance(y, (int, float)):
                        return _error("polygon coordinates must be numbers.")
                    if not (math.isfinite(x) and math.isfinite(y)):
                        return _error("polygon coordinates must be finite — got "
                                      f"[{x!r}, {y!r}].")
                    pts.append([float(x), float(y)])
                # Shoelace area — a degenerate (collinear / zero-area) polygon is
                # refused rather than silently selecting nothing. Self-
                # intersecting polygons are NOT refused: the real Lasso's own
                # even-odd ray-cast test already gives those a well-defined
                # (if unusual-looking) membership, and this tool reuses that
                # exact test — see polygon.js's selectByDataPolygon.
                area2 = 0.0
                for i in range(len(pts)):
                    x1, y1 = pts[i]
                    x2, y2 = pts[(i + 1) % len(pts)]
                    area2 += x1 * y2 - x2 * y1
                if abs(area2) < 1e-9:
                    return _error("the polygon is degenerate (zero area) and "
                                  "would never select any cell.")
                clean["polygon"] = pts

            elif kind == "rect":
                rect = args.get("rect")
                if not (isinstance(rect, list) and len(rect) == 4):
                    return _error("`rect` must be [xmin, ymin, xmax, ymax].")
                if any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in rect):
                    return _error("`rect` values must be numbers.")
                if not all(math.isfinite(v) for v in rect):
                    return _error("`rect` values must be finite.")
                xmin, ymin, xmax, ymax = (float(v) for v in rect)
                if not (xmin < xmax and ymin < ymax):
                    return _error("`rect` must have xmin < xmax and ymin < ymax "
                                  f"— got {rect!r}.")
                clean["rect"] = [xmin, ymin, xmax, ymax]

            elif kind == "box3d":
                box = args.get("box3d")
                if not isinstance(box, dict) or not box:
                    return _error("`box3d` needs at least one of x/y/z as [min, max].")
                if (meta.get("spatial") or {}).get("mode") != "3d":
                    return _error(f"{dataset_name!r} is not a 3D spatial dataset.")
                unknown_axes = set(box) - {"x", "y", "z"}
                if unknown_axes:
                    return _error(f"`box3d` has unknown axis key(s): "
                                  f"{sorted(unknown_axes)}.")
                clean_box = {}
                for axis, rng in box.items():
                    if not (isinstance(rng, list) and len(rng) == 2):
                        return _error(f"`box3d.{axis}` must be [min, max].")
                    lo, hi = rng
                    if isinstance(lo, bool) or isinstance(hi, bool) \
                            or not isinstance(lo, (int, float)) or not isinstance(hi, (int, float)):
                        return _error(f"`box3d.{axis}` values must be numbers.")
                    if not (math.isfinite(lo) and math.isfinite(hi)):
                        return _error(f"`box3d.{axis}` values must be finite.")
                    if not (lo < hi):
                        return _error(f"`box3d.{axis}` must have min < max.")
                    clean_box[axis] = [float(lo), float(hi)]
                clean["box3d"] = clean_box

        # Atlas composition claim — required for every op except clear, on a
        # multi-section atlas. Reuses `Session._bind_atlas_selection` VERBATIM
        # (the exact same three checks the existing read-only selection path
        # already enforces — view_context agreement, fingerprint self-
        # consistency, on-disk shrinkage) rather than a second implementation
        # that could silently drift from it. `vc` is THIS message's own
        # already-validated view_context, written by `_bind_turn_context`
        # before the model's tool loop ever starts — the same file
        # get_view_context itself reads.
        if meta.get("atlas") and op != "clear":
            atlas_args = args.get("atlas")
            if not isinstance(atlas_args, dict):
                return _error(f"{dataset_name!r} is a multi-section atlas: `atlas` "
                              "(composition, composition_version, fingerprint) is "
                              "required — call get_view_context first and pass its "
                              "view_context.atlas object verbatim.")
            from backend.agent import _bind_atlas_selection
            vc_path = os.path.join(session.run_dir, "view_context.json")
            try:
                with open(vc_path, "r", encoding="utf-8") as fh:
                    vc = json.load(fh)
            except (OSError, ValueError):
                vc = None
            atlas_record, reason = _bind_atlas_selection(
                dataset_name, {"atlas": atlas_args}, vc)
            if reason:
                return _error(reason)
            clean["atlas"] = atlas_record
        elif "atlas" in args and not meta.get("atlas"):
            return _error(f"{dataset_name!r} is not a multi-section atlas; "
                          "`atlas` is not applicable.")

        result = await session.apply_viewer_action("set_viewer_selection", clean)
        if not result.get("applied"):
            return _error(result.get("error") or "The selection was not changed.")
        # `detail` — before/after counts, the delta, the fingerprint if any,
        # whether the visible highlight updated — comes from the BROWSER's
        # own report of what it actually did (see viewerControl.js's
        # `_setSelection`), carried back through `answer_viewer_action`'s
        # optional third field. Never invented here: the backend has no way
        # to know how many cells were selected before this call, since that
        # state lives only in the browser's own memory.
        detail = result.get("detail") or {}
        before = detail.get("before")
        after = detail.get("after")
        parts = [f"Selection {op!r} applied on {dataset_name!r}."]
        if isinstance(before, int) and isinstance(after, int):
            parts.append(f"{before:,} -> {after:,} cells selected.")
            if op in ("add", "remove") and isinstance(detail.get("changed"), int):
                verb = "added" if op == "add" else "removed"
                parts.append(f"{detail['changed']:,} {verb}.")
        fp = detail.get("fingerprint")
        if fp:
            parts.append(f"fingerprint {fp}.")
        if detail.get("applied_to_view") is False:
            parts.append("(the visible highlight did not update.)")
        return _text(" ".join(parts))

    @tool(
        "list_plugins",
        "The community analysis tools installed in this PointillViz, with the "
        "full parameter schema of each. Check this BEFORE writing your own "
        "implementation of a spatial statistic — if one of these covers the "
        "question, running it is faster and its numbers are already validated. "
        "Pass `dataset` to also learn which of them can run on that dataset.",
        {"type": "object",
         "properties": {"dataset": {
             "type": "string",
             "description": "Optional. A dataset name; adds an `available` "
                            "verdict and a reason to every tool."}}},
    )
    async def list_plugins(args):
        name = str(args.get("dataset") or "").strip()
        meta = None
        if name:
            try:
                meta = plugins._dataset_meta(_dataset_dir(name))
            except Exception as exc:                            # noqa: BLE001
                return _error(f"Could not read dataset {name!r}: {exc}")
        try:
            entries = plugins.list_plugins(meta)
        except Exception as exc:                                # noqa: BLE001
            return _error(f"Could not read the plugins folder: {exc}")
        out = []
        for entry in entries:
            row = {
                "id": entry.get("id"),
                "name": entry.get("name"),
                "description": entry.get("description"),
                "params": entry.get("params") or [],
                "outputs": entry.get("outputs") or [],
                "requires": entry.get("requires") or {},
            }
            if meta is not None:
                row["available"] = entry.get("available")
                row["unavailable_because"] = entry.get("reason") or ""
            out.append(row)
        return _text({
            "plugins_dir": plugins.PLUGINS_DIR,
            "installed": out,
            "note": ("Run one with run_plugin. Each tool's source is on disk at "
                     "plugins_dir/<id>/ and you may read it to see exactly what "
                     "it computes."),
        })

    @tool(
        "list_analyses",
        "The Analysis Ledger: every result the user ALREADY computed in this "
        "app for one dataset — differential expression, Moran's I rankings "
        "and hotspot maps, colocalization, communities, cell communication "
        "(ligand-receptor) — indexed from the on-disk caches with the "
        "parameters each was run with. Check it before recomputing anything: "
        "read_analysis returns the exact numbers the user saw in the tab.",
        {"type": "object",
         "properties": {"dataset": {"type": "string",
                                    "description": "The dataset's directory name."}},
         "required": ["dataset"]},
    )
    async def list_analyses(args):
        try:
            path = _dataset_dir(str(args["dataset"]))
        except (ValueError, FileNotFoundError) as exc:
            return _error(str(exc))
        try:
            # Executor: index() stats and head-reads every cache file, which
            # on a large atlas is thousands of files — see run_plugin below
            # for why nothing touching disk runs on the shared loop.
            loop = asyncio.get_running_loop()
            idx = await loop.run_in_executor(
                None, functools.partial(analysis_ledger.index, path))
        except Exception as exc:                                # noqa: BLE001
            return _error(f"Could not index the caches of {args['dataset']!r}: {exc}")
        entries = idx.get("entries") or []
        out = dict(idx, entries=entries[:LEDGER_INDEX_MAX])
        if len(entries) > LEDGER_INDEX_MAX:
            out["entries_omitted"] = (
                f"{len(entries) - LEDGER_INDEX_MAX} older entries not listed "
                f"(newest {LEDGER_INDEX_MAX} of {len(entries)} shown).")
        out["how_to_use"] = (
            "read_analysis(dataset, id) returns one entry in full — quote "
            "those numbers (same parameters, same cache as the tab the user "
            "ran) instead of recomputing them differently. Ligand-receptor "
            "entries (lr_pairs, lr_score) exist only after the user has run "
            "the Cell Communication tab; none listed means it was not run, "
            "not that there are no pairs.")
        return _text(out)

    @tool(
        "read_analysis",
        "One Analysis Ledger entry in full, by the `id` list_analyses gave it "
        "(or a cache-relative path such as de_cache/<hash>.json). Long lists "
        "are shown as a head plus a count and per-cell arrays as a count "
        "only; the complete payload is always written to the run directory "
        "and its path returned, so a script can read every number.",
        {"type": "object",
         "properties": {
             "dataset": {"type": "string", "description": "The dataset's directory name."},
             "id": {"type": "string",
                    "description": "An entry id from list_analyses, e.g. 'de:0a1b2c3d4e5f'."},
         },
         "required": ["dataset", "id"]},
    )
    async def read_analysis(args):
        try:
            path = _dataset_dir(str(args["dataset"]))
        except (ValueError, FileNotFoundError) as exc:
            return _error(str(exc))
        ref = str(args.get("id") or "").strip()
        if not ref:
            return _error("`id` is required — take one from list_analyses.")
        loop = asyncio.get_running_loop()
        try:
            payload = await loop.run_in_executor(
                None, functools.partial(analysis_ledger.read, path, ref))
        except KeyError as exc:
            # KeyError's str() wraps the message in quotes; the ledger wrote
            # a sentence (with the valid ids) meant to be read as-is.
            return _error(str(exc.args[0]) if exc.args else str(exc))
        except ValueError as exc:
            return _error(str(exc))
        except Exception as exc:                                # noqa: BLE001
            return _error(f"Could not read {ref!r}: {exc}")
        if not isinstance(payload, dict):
            return _error(f"{ref!r} is not a JSON object result.")
        spill_path = None
        try:
            spill_path = await loop.run_in_executor(
                None, functools.partial(_spill_ledger, payload,
                                        session.run_dir, ref, os.path.basename(path)))
        except OSError:
            spill_path = None                  # trim regardless; say so below
        out = {"dataset": os.path.basename(path), "id": ref,
               "payload": _trim_ledger_payload(payload, spill_path)}
        if spill_path:
            out["full_result_file"] = spill_path
        else:
            # Same rule as run_plugin's spill failure: a trimmed reply whose
            # omitted values are nowhere must say so. Here the source still
            # exists in the dataset's cache, so the way back is named.
            out["full_result_file_error"] = (
                "The full payload could not be written to the run directory, "
                "so the values omitted above are not in this reply. They are "
                "still in the dataset's cache: from a script, "
                "`from backend.analysis_ledger import read; "
                f"read({path!r}, {ref!r})`.")
        return _text(out)

    # ---- DO ----------------------------------------------------------------

    @tool(
        "run_plugin",
        "Run one installed community tool on a dataset and get its result back. "
        "Params must match the schema list_plugins reported for that tool. "
        "On an atlas the tool reads the sections the viewer shows, every cell "
        "of each (with subset=\"selected\", the sections the selection was "
        "drawn on; with no view of the atlas, every section); `scope` in the "
        "reply says which. "
        "`section_filter` restricts the tool's NEIGHBOUR GRAPH to one section; "
        "`subset` passes a cell selection the way the viewer's lasso does — "
        "an index array, or the string \"selected\" for the lasso/slab "
        "selection the user sent with their current message (refused when "
        "there is none, or when it was drawn on a different dataset). "
        "Both restrict only what the tool chooses to honour — per-cell arrays "
        "(genes, cell types, coordinates) stay full-length, so a tool mixing a "
        "restricted graph with unrestricted denominators would be wrong "
        "silently; the installed tools re-apply the filter themselves. "
        "Per-cell results (cells, labels) come back one entry per cell in the "
        "order agent_kit's dataset(name) reads (on an atlas: every section, in "
        "atlas order, null where the tool read no cell), so paint_values takes "
        "them as they are.",
        {"type": "object",
         "properties": {
             "dataset": {"type": "string", "description": "The dataset's directory name."},
             "plugin_id": {"type": "string", "description": "The tool's `id` from list_plugins."},
             "params": {"type": "object",
                        "description": "One key per parameter the tool declares."},
             "section_filter": {
                 "type": ["integer", "string"],
                 "description": "Optional. Run on ONE section: a section index, "
                                "section_id or label (see describe_sections). With "
                                "subset=\"selected\" on a multi-section atlas, name "
                                "it by section_id."},
             "subset": {
                 # A union type: JSON Schema cannot carry `items` for the
                 # array branch alone once the string branch exists, so the
                 # element constraint lives in the description and is
                 # enforced server-side below.
                 "type": ["array", "string"],
                 "description": "Optional. Either an array of INTEGER cell "
                                "indices to analyse, in the order agent_kit's "
                                "dataset(name) reads (on an atlas: every "
                                "section, in atlas order; cells of sections "
                                "the tool does not read are refused), or the "
                                "string \"selected\" for the selection the "
                                "user sent with this message. Tools that "
                                "honour it (most do) NaN-out everything else."},
         },
         "required": ["dataset", "plugin_id", "params"]},
    )
    async def run_plugin(args):
        try:
            path = _dataset_dir(str(args["dataset"]))
        except (ValueError, FileNotFoundError) as exc:
            return _error(str(exc))
        pid = str(args["plugin_id"])
        params = args.get("params") or {}
        if not isinstance(params, dict):
            return _error("`params` must be an object.")
        subset = args.get("subset")
        use_selection = False
        if subset is not None:
            if isinstance(subset, str):
                if subset.strip().lower() != "selected":
                    return _error("`subset` must be an array of cell indices "
                                  "or the string \"selected\".")
                use_selection = True
            elif isinstance(subset, list):
                # bool is an int subclass; `true` in an index array is a bug
                # in the caller, never cell 1.
                if any(isinstance(i, bool) for i in subset):
                    return _error("`subset` must contain only integers.")
                try:
                    subset = [int(i) for i in subset]
                except (TypeError, ValueError):
                    return _error("`subset` must contain only integers.")
            else:
                return _error("`subset` must be an array of cell indices "
                              "or the string \"selected\".")
        section = args.get("section_filter")
        selection = None
        try:
            # OFF THE LOOP. `agent._loop()` is a module-level singleton and
            # EVERY session's runtime lives on it, not only this session's. A
            # plugin is a subprocess with no time limit, and blocking the loop
            # for it would stop, for that whole time:
            #
            #   * every session's `_drain` pump, so no events are emitted and
            #     every panel on the machine sits on a spinner;
            #   * `answer_permission`, so an approval cannot be resolved;
            #   * `interrupt`, whose `_call(..., timeout=30)` times out and
            #     surfaces as "Could not interrupt" — Stop stops nothing.
            #
            # A thread hop costs one executor slot and none of that. There is no
            # race to trade it against: run_plugin touches nothing of the
            # session's, and `Session.emit` holds a lock because tools can
            # call it off-loop.
            loop = asyncio.get_running_loop()
            if use_selection:
                # selection.json is read here, in the executor, for the same
                # reason the plugin runs there — never disk on the loop.
                selection = await loop.run_in_executor(
                    None, functools.partial(_resolve_selection, session.run_dir,
                                            os.path.basename(path)))
            # The cells the tool reads: on an atlas, the sections the viewer
            # shows (or the selection was drawn on) at full detail. The
            # selection's indices are moved to the same cells there; an index
            # array the model passes is in atlas order and is moved the same
            # way.
            scope = await loop.run_in_executor(
                None, functools.partial(_turn_scope, path, session.run_dir, selection))
            composition = scope["composition"]
            if selection is not None:
                subset = [int(i) for i in scope["indices"]]
            elif subset is not None and composition is not None:
                subset = await loop.run_in_executor(
                    None, functools.partial(_atlas_order_to_run, scope["meta"],
                                            subset, composition, scope["words"]))
            if section is not None:
                # After the scope: on an atlas, its composition is what
                # numbers the sections in this run.
                section = await loop.run_in_executor(
                    None, functools.partial(
                        _resolve_section, path, section, composition=composition,
                        isolated=(selection or {}).get("section_filter"),
                        where=scope["where"]))
            if selection is not None:
                # The browser's Run button sends the isolated section WITH
                # the lasso drawn in it, from one viewer state. Reproduce
                # that pairing: inherit the selection's section when the
                # model named none, and refuse a different one — a lasso on
                # section 2 filtered to section 0 NaNs every cell and returns
                # an empty result that reads as "no signal".
                sel_section = selection["section_filter"]
                if sel_section is not None:
                    if section is None:
                        section = sel_section
                    elif section != sel_section:
                        return _error(
                            f"The user's selection was drawn with section "
                            f"{sel_section} isolated, but section_filter names "
                            f"section {section}; the two cannot both hold. Drop "
                            "section_filter to use the selection's own section.")
            # THROUGH THE PORT, not straight to `plugins.run_plugin`. The port
            # decides which PROCESS starts the subprocess, and that is the
            # whole question — see SessionPort. In-process it is this one;
            # over stdio it is the server, reached on the loopback.
            #
            # One id per tool call, generated HERE and not per HTTP attempt: a
            # retried request must join the run that is already going rather
            # than start a second copy of a tool that is not idempotent.
            request_id = uuid.uuid4().hex
            # The composition `subset` and `section` are positions in: the
            # scope's full-detail one on an atlas the viewer shows (or a
            # selection was drawn on), None for every section in atlas order
            # and for a flat dataset. See `_turn_scope` and
            # `Session.start_plugin`'s atlas_composition parameter.
            result = await loop.run_in_executor(
                None, functools.partial(session.start_plugin, path, pid, params,
                                        subset=subset, section_filter=section,
                                        atlas_composition=composition,
                                        request_id=request_id))
        except ValueError as exc:
            return _error(str(exc))
        except Exception as exc:                                # noqa: BLE001
            return _error(f"{pid} failed to start: {exc}")
        # `plugins._fail` reports failures as {"status": "error", code,
        # message} — there is no "error" key. Keying on that key alone would
        # let every failed run — timeout, crash, bad params, busy — sail
        # through as a success-shaped payload with `result: {}` and the
        # message dropped.
        if result.get("status") == "error" or result.get("error"):
            detail = result.get("message") or result.get("error") \
                or result.get("code") or "failed"
            return _error(f"{pid}: {detail}")
        payload = result.get("result") or {}
        if composition is not None:
            # Per-cell arrays in atlas order, the order a script's
            # agent_kit.dataset(name) and paint_values read.
            payload = await loop.run_in_executor(
                None, functools.partial(_in_atlas_order, payload, scope["meta"],
                                        composition))
        # Big payloads go to disk, not into context (see INLINE_* above):
        # the model keeps the shape and a handle, a script reads the numbers.
        spill_path = None
        spill_needed = _needs_spill(payload)
        if spill_needed:
            try:
                spill_path = await loop.run_in_executor(
                    None, functools.partial(_spill_result, payload,
                                            session.run_dir, pid))
            except OSError:
                spill_path = None              # trim regardless; say so below
        trimmed = _trim_result(payload, spill_path)
        out = {"plugin": pid, "seconds": result.get("seconds"), "scope": scope["words"],
               "result": trimmed, "logs": (result.get("logs") or [])[-20:]}
        if any(payload.get(k) is not None for k in PER_CELL_KINDS) \
                and scope["meta"].get("atlas"):
            out["per_cell_order"] = (
                "cells and labels hold one entry per cell of the whole atlas, every "
                "section in atlas order (agent_kit.dataset(name) and paint_values read "
                "this order), null where the tool read no cell.")
        if section is not None:
            out["section_filter"] = section
        if subset is not None:
            out["subset_size"] = len(subset)
        if selection is not None:
            out["selection"] = {"source": selection["source"],
                                "n": selection["n"],
                                "section_filter": selection["section_filter"]}
            if scope["drawn"] is not None:
                out["selection"]["note"] = (
                    "The selection holds the cells the viewer had drawn at its level "
                    "of detail; the tool read every cell of those sections, and the "
                    "unselected cells inside the lasso are not part of `subset`.")
        if spill_path:
            out["full_result_file"] = spill_path
        elif spill_needed:
            # A trimmed reply whose omitted arrays went NOWHERE must say so —
            # a placeholder that points at nothing reads as "the data is on
            # disk" when it is gone.
            out["full_result_file_error"] = (
                "The full result could not be written to the run directory; "
                "the omitted values are not recoverable from this reply. "
                "Re-run the tool if you need them.")
        return _text(out)

    # ---- SHOW --------------------------------------------------------------

    @tool(
        "publish_panel",
        "Put a result in the browser's Results column. THIS IS THE ONLY WAY "
        "the user sees anything you produce — a figure saved to disk that you "
        "do not publish is invisible to them. kind: 'figure' (body = the path "
        "returned by agent_kit.save), 'markdown' (body = markdown text), "
        "'table' (body = {columns:[...], rows:[[...]]}), or 'metrics' "
        "(body = [{label, value, unit?}]). Pass `dataset`, `script` (the "
        "script that produced the result) and `n_cells` where meaningful: "
        "they are the panel's provenance and derivation record.",
        _PUBLISH_SCHEMA,
    )
    async def publish_panel(args):
        kind = str(args.get("kind") or "").strip().lower()
        title = str(args.get("title") or "").strip()
        caption = str(args.get("caption") or "").strip()
        body = args.get("body")
        if kind not in PANEL_KINDS:
            return _error(f"kind must be one of {', '.join(PANEL_KINDS)}; got {kind!r}.")
        if not title:
            return _error("A panel needs a title — it is the only label the user gets.")
        try:
            panel = _normalise(kind, body, session)
        except ValueError as exc:
            return _error(str(exc))
        panel.update({"kind": kind, "title": title, "caption": caption})
        # Provenance on the RESULT, not the session: the model declares which
        # dataset the numbers came from; Session.publish falls back to the
        # send-time context for panels that omit it.
        dataset = str(args.get("dataset") or "").strip()[:120]
        if dataset:
            panel["dataset"] = dataset
        # The derivation record. A bad script path is an error, not a panel
        # without a drawer: the model named a file it believes produced the
        # number, and a panel published while that claim silently failed
        # would be exactly the unverifiable result the record exists to
        # prevent.
        script = str(args.get("script") or "").strip()
        if script:
            try:
                panel["derivation"] = _derivation(script, session)
            except ValueError as exc:
                return _error(str(exc))
        n_cells = args.get("n_cells")
        if n_cells is not None:
            # bool is an int subclass and `true` is not a population; a
            # float is accepted only when it is a whole number, because the
            # model reads counts back out of numpy and JSON has one number
            # type. Negative is a bug, not a count.
            whole = (isinstance(n_cells, int) and not isinstance(n_cells, bool)) or \
                (isinstance(n_cells, float) and n_cells.is_integer())
            if not whole or int(n_cells) < 0:
                return _error("`n_cells` must be a non-negative integer — the "
                              "number of cells the result was computed over.")
            panel["n_cells"] = int(n_cells)
        panel_id = session.publish(panel)
        return _text(f"Published {kind} panel {panel_id!r} — the user can see it now.")

    # The order the model is shown its tools in, fixed deliberately:
    # reshuffling it would be a silent edit to the first thing every session
    # reads. Written out as names rather than left to definition order, so
    # that adding a tool without deciding where it belongs fails here instead
    # of quietly moving another.
    order = ["list_datasets", "describe_dataset", "describe_sections",
             "tissue_map", "get_view_context", "capture_view",
             "query_region", "neighbours_of", "compare_cells",
             "set_viewer_camera", "focus_on", "set_viewer_tab",
             "set_viewer_sections", "set_viewer_paint", "paint_values",
             "set_viewer_selection", "list_plugins", "list_analyses",
             "read_analysis", "run_plugin", "publish_panel"]
    by_name = {t["name"]: t for t in registry}
    if len(by_name) != len(registry) or sorted(by_name) != sorted(order):
        raise RuntimeError(
            f"the tool registry does not match its declared order: defined="
            f"{sorted(t['name'] for t in registry)}, declared={sorted(order)}")
    return [by_name[name] for name in order]


def _resolve_run_dir_path(body, session, what: str):
    """A model-supplied path, resolved and proven inside `session.run_dir`.

    Shared by the "figure" and "interactive_figure" kinds — same realpath
    containment `backend.agent.contained` uses on the write side. `what`
    completes "body must be ..." in the raised message.

    realpath, not abspath: abspath is string arithmetic and a symlink
    planted in the run directory passes a textual containment check while
    pointing anywhere on the filesystem.

    A RELATIVE path is resolved against the RUN DIRECTORY, not the server
    process's cwd. The CLI runs with `cwd=run_dir`, so `save(fig, "d.png")`
    followed by `publish_panel(body="d.png")` means the file the model just
    wrote — but realpath() resolves against the SERVER's cwd, which is the
    repo root, and the containment check would otherwise refuse a perfectly
    correct publish while naming a path the model had never used.

    Returns `(path, run_dir)`, both realpath-resolved.
    """
    if not isinstance(body, str) or not body:
        raise ValueError(f"For this kind, body must be {what}.")
    run_dir = os.path.realpath(session.run_dir)
    raw = str(body)
    path = os.path.realpath(raw if os.path.isabs(raw) else os.path.join(run_dir, raw))
    if not path.startswith(run_dir + os.sep):
        raise ValueError(
            f"A published file must live in this session's run directory "
            f"({run_dir}); {path} is outside and the server will not serve it.")
    if not os.path.isfile(path):
        raise ValueError(f"No file at {path} — save it before publishing.")
    return path, run_dir


def _png_size(path: str):
    """(width, height) from a PNG's IHDR chunk — no imaging library."""
    import struct
    with open(path, "rb") as fh:
        head = fh.read(24)
    if len(head) < 24 or head[12:16] != b"IHDR":
        return (None, None)
    return struct.unpack(">II", head[16:24])


def _normalise(kind: str, body, session) -> dict:
    """Validate one panel body and reduce it to what the frontend renders.

    Raises ValueError with a message written FOR THE MODEL: it is the only
    feedback it gets, and a vague one costs a whole retry.
    """
    if kind == "figure":
        path, run_dir = _resolve_run_dir_path(
            body, session,
            what="the file path of a saved image — use `from backend.agent_kit "
                 "import save; save(fig, 'name.png')` and pass what it returns")
        fmt = _image_format(path)
        if fmt is None:
            raise ValueError(
                f"{os.path.basename(path)} is not a PNG, JPEG or WebP. A published "
                f"figure is opened full-size as a document on the viewer's own "
                f"origin, so only raster images are accepted — an SVG can carry "
                f"script and is refused here. Save the figure as PNG: "
                f"`save(fig, 'name.png')`.")
        # RELATIVE to the run directory, not just the basename. The artifact
        # route splits the URL once on '/' and passes the whole tail to
        # artifact_path, which joins it back onto the run directory — so a
        # subdirectory works end to end. basename() would silently drop it: a
        # figure written to `plots/density.png` would publish successfully,
        # tell the model it had succeeded, and 404 in the browser forever.
        return {"file": os.path.relpath(path, run_dir).replace(os.sep, "/"),
                "format": fmt,
                "bytes": os.path.getsize(path)}

    if kind == "interactive_figure":
        path, run_dir = _resolve_run_dir_path(
            body, session,
            what="the file path returned by `from backend.agent_kit import "
                 "save_interactive_figure; save_interactive_figure(spec, 'name.json')`")
        # Re-validated on the file's ACTUAL bytes — save_interactive_figure's
        # own check is a courtesy to the model (fail fast, before a publish
        # call is spent on a bad spec), never the trust boundary. See
        # backend/figure_schema.py's module docstring.
        try:
            with open(path, "rb") as fh:
                data = fh.read(figure_schema.MAX_FILE_BYTES + 1)
        except OSError as exc:
            raise ValueError(f"Could not read {path}: {exc}")
        try:
            spec = figure_schema.validate_bytes(data)
        except ValueError as exc:
            raise ValueError(
                f"{os.path.basename(path)} is not a valid interactive_figure "
                f"spec: {exc}. Build it with agent_kit.save_interactive_figure, "
                f"which validates the same way before writing the file.")
        # The panel event (and events.jsonl) carry only this small reference
        # — never the point/color arrays themselves. The browser fetches the
        # full spec from the SAME artifact route a static figure's bytes come
        # from (GET /api/agent/artifact/<session>/<file>), through the same
        # realpath containment, only once it actually renders the panel.
        # An image_map's PNG is a second file: it must sit in the same run
        # directory (the artifact route serves nothing else), be a real PNG,
        # and have the pixel size the regions were measured at.
        if spec["type"] == "image_map":
            img_path, _ = _resolve_run_dir_path(
                os.path.join(os.path.dirname(path), spec["image"]), session,
                what="a PNG written by agent_kit.save_clickable_figure")
            if _image_format(img_path) != "png":
                raise ValueError(f"{spec['image']} is not a PNG; save the figure with "
                                 f"agent_kit.save_clickable_figure.")
            size = _png_size(img_path)
            if size != (spec["width"], spec["height"]):
                raise ValueError(
                    f"{spec['image']} is {size[0]}x{size[1]} px but the regions were "
                    f"measured on {spec['width']}x{spec['height']} — re-save it with "
                    f"agent_kit.save_clickable_figure instead of editing either file.")
        # Links are checked against the dataset they name, with the SAME
        # loader save time used (figure_schema.check_against_dataset_dir) —
        # a hand-written file that skipped agent_kit gets the same refusal
        # a script would have, instead of a figure whose clicks do nothing.
        if spec.get("dataset") and figure_schema._uses_links(spec):
            try:
                ds_dir = _dataset_dir(spec["dataset"])
            except (ValueError, FileNotFoundError) as exc:
                raise ValueError(
                    f"{os.path.basename(path)} links to dataset {spec['dataset']!r}, "
                    f"which is not available here: {exc}")
            try:
                figure_schema.check_against_dataset_dir(spec, ds_dir)
            except ValueError as exc:
                raise ValueError(
                    f"{os.path.basename(path)} has a link that cannot resolve: {exc}")
        out = {"file": os.path.relpath(path, run_dir).replace(os.sep, "/"),
               "schema_version": spec["schema_version"],
               "bytes": len(data)}
        out.update(figure_schema.summarise(spec))
        return out

    if kind == "markdown":
        if not isinstance(body, str) or not body.strip():
            raise ValueError("For kind='markdown', body must be non-empty markdown text.")
        return {"text": body}

    if kind == "table":
        if not isinstance(body, dict):
            raise ValueError("For kind='table', body must be {columns:[...], rows:[[...]]}.")
        columns = body.get("columns")
        rows = body.get("rows")
        if not isinstance(columns, list) or not columns:
            raise ValueError("A table needs a non-empty `columns` list.")
        if not isinstance(rows, list):
            raise ValueError("A table needs a `rows` list of row arrays.")
        width = len(columns)
        clean = []
        for row in rows[:MAX_TABLE_ROWS]:
            if not isinstance(row, list):
                raise ValueError("Every entry in `rows` must itself be a list.")
            if len(row) != width:
                raise ValueError(
                    f"Row {len(clean)} has {len(row)} cells but there are "
                    f"{width} columns.")
            clean.append([_scalar(v) for v in row])
        return {"columns": [str(c) for c in columns], "rows": clean,
                "truncated": len(rows) > MAX_TABLE_ROWS}

    # metrics
    if not isinstance(body, list) or not body:
        raise ValueError("For kind='metrics', body must be a non-empty list of "
                         "{label, value, unit?} objects.")
    out = []
    for item in body[:MAX_METRICS]:
        if not isinstance(item, dict) or "label" not in item or "value" not in item:
            raise ValueError("Each metric needs at least `label` and `value`.")
        out.append({"label": str(item["label"]),
                    "value": _scalar(item["value"]),
                    "unit": str(item.get("unit") or "")})
    return {"metrics": out}


#: Magic bytes for the three raster formats a figure may be published as.
#: Checked by CONTENT, not by extension: the extension is chosen by the model
#: and `name.png` containing `<svg onload=…>` is exactly the input that matters.
_IMAGE_MAGIC = (
    (b"\x89PNG\r\n\x1a\n", "png"),
    (b"\xff\xd8\xff", "jpeg"),
    (b"GIF87a", "gif"),
    (b"GIF89a", "gif"),
)


def _image_format(path: str):
    """'png' | 'jpeg' | 'gif' | 'webp' for a raster image, else None.

    Why a publish-time gate at all. These bytes are written by a language model
    into a directory the permission policy lets it write to WITHOUT asking
    (agent.Session._can_use_tool), and the panel's figure button opens the
    artifact URL as a top-level document on the viewer's own origin — the
    origin the same-origin guard exists to trust. An SVG is markup and carries
    script; served from there it is script execution inside the app. The
    response headers on that route are the second gate, and this is the first.

    Deliberately NOT a Pillow decode: the check has to hold with no optional
    dependency installed, and 16 bytes answers the only question being asked.
    """
    try:
        with open(path, "rb") as fh:
            head = fh.read(16)
    except OSError:
        return None
    for magic, name in _IMAGE_MAGIC:
        if head.startswith(magic):
            return name
    # RIFF....WEBP — the size word sits between the two markers.
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp"
    return None


def _scalar(v):
    """JSON-safe cell value. NaN and numpy scalars both reach here routinely.

    OverflowError is in the catch list because Python ints are unbounded and
    `float(10**400)` raises rather than returning inf. Uncaught, that would
    escape `_normalise` and kill the whole publish_panel call with a traceback
    the model could not act on, instead of the fixable per-cell message the
    rest of this file goes to such lengths to produce.
    """
    if v is None or isinstance(v, (bool, str)):
        return v
    try:
        f = float(v)
    except (TypeError, ValueError, OverflowError):
        return str(v)
    if f != f or f in (float("inf"), float("-inf")):
        return None
    return int(v) if isinstance(v, int) or f.is_integer() and abs(f) < 1e15 else f


def validate_panel(panel, port) -> dict:
    """Re-check a panel that arrived from OUTSIDE this process.

    `_normalise` already ran, in the tool, in the child. That is not a reason
    to trust what came back: the loopback route is reachable by anything on
    this machine that holds the session's token, and a figure path is a path
    the server will serve. So the shape is checked again, and a figure is
    proved to be inside THIS session's run directory — with `realpath`, for
    the reason `agent.contained` documents.

    Raises ValueError with a message meant for the caller's tool result.
    """
    from backend.agent import contained
    if not isinstance(panel, dict):
        raise ValueError("A panel must be a JSON object.")
    kind = panel.get("kind")
    if kind not in PANEL_KINDS:
        raise ValueError(f"kind must be one of {', '.join(PANEL_KINDS)}; got {kind!r}.")
    if not isinstance(panel.get("title"), str) or not panel["title"].strip():
        raise ValueError("A panel needs a non-empty title.")
    if kind == "figure":
        rel = panel.get("file")
        if not isinstance(rel, str) or not rel:
            raise ValueError("A figure panel must carry the file it was saved as.")
        if not contained(rel, port.run_dir):
            raise ValueError(
                f"{rel!r} is not inside this session's run directory; a figure "
                "can only be published from where agent_kit.save() writes.")
    elif kind == "markdown" and not isinstance(panel.get("text"), str):
        raise ValueError("A markdown panel must carry text.")
    elif kind == "table" and not isinstance(panel.get("rows"), list):
        raise ValueError("A table panel must carry rows.")
    elif kind == "metrics" and not isinstance(panel.get("metrics"), list):
        raise ValueError("A metrics panel must carry metrics.")
    return panel


def format_exception(exc: BaseException) -> str:
    """A one-paragraph traceback tail, for the error event the browser shows."""
    return "".join(traceback.format_exception_only(type(exc), exc)).strip()
