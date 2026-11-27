"""The Assistant's sessions, turns and events — for any agent runtime.

The premise: the user signs in ONCE, with the panel's button or in a terminal,
with whichever agent they already have, and never opens a terminal again.
Everything after that — asking a question, watching the analysis run, approving
a command, reading the figures — happens in the viewer. So every piece of state
an agent CLI would normally surface in a TUI has to have a route out to the
browser, and that is most of what this file is.

Which agent is running is not this file's business: `backend.agent_providers`
holds the registry and one module per runtime, and a `Session` knows only the
provider's id, which it stamps onto every event it records.

Shape
-----
One background thread owns one asyncio event loop, and every runtime lives on
it. `serve.py` is thread-per-connection and entirely synchronous, so
HTTP handlers reach the loop through `asyncio.run_coroutine_threadsafe` and
never await anything themselves. This mirrors the existing job tables
(`_ATLAS_JOBS`, `_QC_JOBS`, `_COMMUNITY_JOBS`) — a worker doing the slow thing,
a dict the handlers read under a lock.

Transport to the browser is a CURSOR POLL, not SSE. Every interesting thing
becomes an append-only event with a monotonic index; `GET /api/agent/events?
cursor=N` returns everything after N. Three features in this codebase already
poll a job endpoint, `AtlasHandler.timeout` is 30 s (so a parked stream needs a
heartbeat to survive), and ThreadingMixIn would hold one OS thread per open tab
for as long as a stream stayed open. Polling costs a request every 400 ms and
needs no transport surgery at all. The event list is the hard part and it is
already the right shape for SSE if that ever becomes worth doing.

Permissions
-----------
A permission prompt that could only be answered in the terminal would break the
premise outright, so `can_use_tool` turns one into an event and blocks on an
`asyncio.Future` the browser resolves with `POST /api/agent/permission`. Reads
and this app's own MCP tools are auto-allowed because prompting for them is
noise; `Bash` follows a session flag the user can see and flip in the panel.

Security
--------
This turns a data viewer into remote code execution as the user who started
it, so `serve.py` binds to loopback, always, and no runtime starts until somebody
asks a question. See ASSISTANT.md.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import secrets
import threading
import time
import uuid

from backend import agent_events, agent_providers, plugins, view_context

# The permission POLICY — which calls run without asking — lives in
# backend.agent_policy, where it needs no SDK and is therefore testable on a
# machine with no agent installed. Everything after "ask" (the prompt, the
# future, the timeout, the events) is transport and stays in this file. The
# names are re-exported deliberately: callers reach them as `agent.contained`,
# `agent.AUTO_ALLOW` and `agent._describe_call`.
from backend.agent_policy import (                              # noqa: F401
    ALLOW,
    ASK,
    AUTO_ALLOW,
    AUTO_ALLOW_PREFIXES,
    WRITE_TOOLS,
    contained,
    decide,
)
from backend.agent_policy import describe_call as _describe_call  # noqa: F401
from backend.agent_policy import is_effectful

_LOG = logging.getLogger("pointillviz.assistant")

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(HERE)
DATASETS_DIR = os.path.join(ROOT, "datasets")
RUNS_DIR = os.path.join(ROOT, "runs")

#: How long a session may sit untouched before it is swept. A session holds a
#: live CLI subprocess, so "until the server restarts" is not an acceptable
#: lifetime for something a closed browser tab left behind.
SESSION_TTL_S = 6 * 3600

#: How often the background sweeper looks. Ten minutes is fine granularity for
#: a six-hour TTL and costs one wake-up on an otherwise idle loop; the point of
#: the timer is that the sweep happens AT ALL when nobody starts a new session
#: — see `_sweep_forever`.
SWEEP_INTERVAL_S = 600

#: How long a permission prompt waits for a human before it is denied. Longer
#: than anyone needs to read one; short enough that a closed tab does not park
#: the session forever.
PERMISSION_TIMEOUT_S = 300

#: Beside each record: `{"provider": …, "id": …}`, the runtime's own id for
#: the notebook's conversation — what a continued notebook asks it to reopen.
CONVERSATION_FILE = "conversation.json"

#: The shape a runtime's conversation id must have to be kept or handed back
#: (UUIDs in practice). It reaches a vendor CLI's argument list, so anything
#: else is refused rather than escaped.
_CONVERSATION_ID_RE = re.compile(r"[0-9A-Za-z][0-9A-Za-z._:-]{0,127}")

#: How much of a notebook is carried into a new conversation when the runtime
#: could not reopen the old one: the whole of it up to this many characters
#: (about ten thousand tokens), else the first exchange and the latest ones
#: that fit. Per-item caps keep one long tool command or panel from taking it.
CARRY_MAX_CHARS = 40_000
CARRY_TOOL_CHARS = 200
CARRY_PANEL_CHARS = 1_200

_LOCK = threading.Lock()
_SESSIONS: dict = {}
_LOOP = None
_LOOP_THREAD = None


# ---------------------------------------------------------------------------
# The event loop thread
# ---------------------------------------------------------------------------

def _loop() -> asyncio.AbstractEventLoop:
    """The one loop every session lives on, started on first use."""
    global _LOOP, _LOOP_THREAD
    with _LOCK:
        if _LOOP is not None:
            return _LOOP
        loop = asyncio.new_event_loop()

        def run():
            asyncio.set_event_loop(loop)
            loop.run_forever()

        thread = threading.Thread(target=run, name="pv-agent-loop", daemon=True)
        thread.start()
        _LOOP, _LOOP_THREAD = loop, thread
        # Scheduling, not awaiting, so this returns with _LOCK still held and
        # the sweeper takes it later from the loop thread.
        asyncio.run_coroutine_threadsafe(_sweep_forever(), loop)
        return loop


def _call(coro, timeout: float = 60):
    """Run a coroutine on the agent loop from a server thread, and wait."""
    return asyncio.run_coroutine_threadsafe(coro, _loop()).result(timeout)


# ---------------------------------------------------------------------------
# System prompt
# ---------------------------------------------------------------------------

def _system_prompt(session) -> str:
    """What the model has to know that it cannot discover by looking.

    Three things, in order of how expensive getting them wrong is: that
    publishing is the only way to be seen, how to open a dataset, and where a
    figure must land. Everything else it can find with the MCP tools or by
    reading the repo, and telling it things it can look up just makes the
    prompt stale the first time the code changes.
    """
    return f"""You are the analysis assistant built into PointillViz, a browser-based
viewer for spatial transcriptomics. You run on the user's own machine, with
full tool access, in the PointillViz checkout at {ROOT}.

PointillViz's own tools are named below without any prefix — `publish_panel`,
`describe_dataset`, and so on. How your runtime addresses them is described at
the end of this prompt.

The user is in a browser and CANNOT see your terminal, your files, or your
stdout. They see two things: your prose in the chat transcript, and whatever
you publish as a panel.

## Publishing is the only way to be seen

`publish_panel` puts a result in the Results column. A figure
you saved but did not publish does not exist as far as the user is concerned.
Publish every finding worth keeping. Five kinds:

  figure              body = the path returned by agent_kit.save()
  interactive_figure  body = the path returned by one of agent_kit's
                       save_* figure helpers — hoverable, clickable, LINKED
                       to the Cell View; see "Interactive figures" below
  markdown            body = markdown text (interpretation, caveats, method notes)
  table               body = {{"columns": [...], "rows": [[...], ...]}}
  metrics             body = [{{"label": ..., "value": ..., "unit": ...}}]

A typical answer is one or two figures plus one short markdown panel saying
what they show.

Every answer that rests on numbers from a dataset publishes at least one
panel — a table or a list written only into the chat is not a result the user
can keep. Values per cell type, category or section are an interactive
figure (below), not prose.

Pass `dataset` on every publish_panel derived from data: it is the provenance
label the user reads under the panel. Name the dataset the numbers actually
came from — not whichever one is on screen. Alongside it pass `script` — the
path of the script that produced the result — and `n_cells`, the population
the number was computed over (the lasso count, the section, the dataset),
where meaningful. The script becomes the panel's derivation record, which
the user can open under the panel; the count keeps a statistic over 812
selected cells from reading as one over the whole dataset.

## Say what each step is for

Before each step — a tool call, a script, a command, or a group of calls you
start together — write one short line in the chat saying what you are about to
do and why. The panel shows that line with the steps it led to folded under it,
so the user can follow the work while it happens instead of waiting for the
end. One sentence per line; never announce a result you have not seen yet. End
with a couple of sentences that point at the panels.

Write mathematics in LaTeX: inline between single dollar signs, as in
$q = 4 \\times 10^{{-7}}$, and displayed equations between double dollar signs
on lines of their own. The chat and markdown panels render it. Never put a
formula in backticks or a code block, and write a literal dollar sign as \\$.

## Reading the data

Datasets are converted directories under {DATASETS_DIR}. Open one like this:

    import sys; sys.path.insert(0, {ROOT!r})
    from backend.agent_kit import dataset, style, save
    ds = dataset("<name>")

`ds` is a backend.plugin_api.Dataset:

    ds.n_cells                     int
    ds.is_3d                       bool
    ds.coords                      (n, 2) or (n, 3) float32 — use for geometry
    ds.xy                          (n, 2) float32
    ds.section                     (n,) int32 section index
    ds.sections                    list of section records
    ds.gene_names                  list[str]
    ds.gene("Sst")                 (n,) float32, cp10k-normalised by default;
                                   NaN where the cell's section did not measure it
    ds.gene_measured("Sst")        (n,) bool — False exactly where gene() is NaN
    ds.genes(["Sst", "Npy"])       (n, k) float32
    ds.cell_types()                (labels: list[str], codes: (n,) int32)
    ds.cell_type_colors            {{label: "#rrggbb"}}
    ds.categorical_fields()        list of {{name, label, levels}}
    ds.categorical("name")         (labels, codes)
    ds.continuous_fields()         list of {{name, label, min, max}}
    ds.continuous("name")          (n,) float32
    ds.knn(k=15)                   (idx (n,k) int64, dist (n,k) float32), cached
    ds.total_counts()              (n,) float32

Call `describe_dataset` before writing a script so you use
column names and gene names that actually exist. On a multi-section dataset,
`describe_sections` gives each section's cell-type
composition and its covariates (condition, genotype, subject, ...) — the axes
for "how does this differ across sections / conditions" questions. Sections of
an atlas can overlap in coordinate space: never do geometry across sections
(use `ds.section` to group, or `ds.knn`/`ds.kdtrees`, which are per-section).
Sections can also come from different technologies with different gene panels
(`describe_dataset` then reports `n_genes_shared` and a `genes_note`): a gene a
section did not measure is NaN there, never zero — use np.nanmean and friends,
or restrict to `ds.gene_measured(name)`, and never fill it with 0.

## Spatial questions: tools before scripts

Each of these answers in one call, with the app's own definitions:
`tissue_map` (where each type sits in a section: patches, edge or inside,
clumping, what it touches), `capture_view` (a picture of what the user
sees), `query_region` (what is in an area), `neighbours_of` (what surrounds
a type, against shuffled labels) and `compare_cells` (the Compare tab's
Wilcoxon between any two groups: a region, one type inside a region against
the same type elsewhere, the selection). `describe_dataset(genes=[...])`
checks gene names before a script uses them. To show the user where
something is: `focus_on`, `set_viewer_sections`, `set_viewer_selection`, and
`paint_values` for a per-cell result you computed. Positions from these
tools are the viewer's coordinates, the ones the viewer tools take. Write a
script for what they do not cover.

Move the camera to show something, not as a routine step: most answers need
one view, or none. When a finding only makes sense across scales (where a
region sits in the tissue, then what it holds, then a few of its cells), go
from coarse to fine, one camera move per level: first the section or the
whole pattern (`focus_on` a section or a cell type), then the region that
matters (`focus_on` with `bounds`), then the detail (`set_viewer_camera` with
a higher `zoom`). Say at each level what the user is looking at, use
`capture_view` when you need to see it yourself, stop at the finest level the
question needs, and do not zoom back and forth.

## Figures

    plt = style()                  # applies the app's dark palette, backend Agg
    fig, ax = plt.subplots(figsize=(7, 5))
    ...
    path = save(fig, "name.png")   # MUST be save(); writes into the run dir
    # then publish_panel(kind="figure", title=..., body=path, caption=...)

`save` is the only place a publishable figure can come from — it writes into
{session.run_dir}, which is the one directory the server will serve back to the
browser. Figures render on a dark background about 640 px wide; size and label
them for that.

## Interactive figures — prefer them

Whenever a chart's elements are cell types, categories, sections, groups of
cells or genes, publish it as an INTERACTIVE figure linked to the Cell View:
the user hovers an element to preview its cells and clicks to spotlight them
(or to paint the gene) in the main viewer. One agent_kit helper per shape:

  save_heatmap(rows, cols, values, row_links=, column_links=)   pairs of types
  save_dot_plot(rows, genes, means, fractions, row_links=, column_links=)   markers
  save_bar_chart(labels, values, links=, colors=)               values per category
  save_scatter_chart(x, y, labels=, links=)                     volcano, ranking
  save_interactive_figure(x, y, z=, color_layers=, cell_indices=)   cells in space
  save_composed_chart(layers=, x=, y=)                          ANY other plot, from marks
  link(artist, links=) + save_clickable_figure(fig, name)       a matplotlib figure made clickable

Each takes `dataset=ds` and returns the path for
publish_panel(kind="interactive_figure", body=path). A link is
{{"cell_type": "T cell"}}, {{"section": "<id>"}},
{{"field": "<categorical field>", "values": [...]}},
{{"cells": "<id in cell_groups>"}}, {{"gene": "Sst"}}, or None. Use the exact
labels the dataset has; every helper checks each link against the dataset and
raises at once if one cannot resolve. For example:

    path = save_bar_chart(labels, counts, dataset=ds,
                          links=[{{"cell_type": t}} for t in labels])

Before your first composed chart, clickable matplotlib figure or spatial
figure in a session, read {ROOT}/docs/assistant_figures.md — marks, axes,
panels, recipes (histogram, box plot, stacked bars), bounds and worked
examples. Use a static `figure` only when nothing in the plot is worth
clicking.

## Existing tools come first

`list_plugins` lists the community analysis tools installed
here, with their parameters. Several standard spatial statistics — neighbourhood
mixing, Ripley's cross-L, Getis-Ord hotspots, co-occurrence, local density,
percolation, permeability — already ship as validated tools. Check that list
before writing your own version of one, and run it with
`run_plugin` — which takes `section_filter` (one section of
a multi-section dataset) and `subset` (an index array, or the string
"selected" for the lasso the user sent with their message). A big result is
written in full into the run directory and summarized in the reply; read the
file with a script when you need the numbers. For anything the tools do not
cover, write a script and run it; that is the point of you being here rather
than a menu.

## Validated statistics come first

`agent_kit.wilcoxon(name, field, group_a, group_b, composition=...,
section_filter=...)` and `agent_kit.moran_genes(name, k=6)` ARE this app's own
implementations — the code behind Genes › Analysis (differential expression:
per cell, or with sections as replicates; `summary["test"]` says which) and the
Spatial Patterns tab, same normalization, same caches, same numbers the user
already saw there. On an atlas, pass
`composition=selection()["atlas_composition"]` (or the `atlas.composition`
`get_view_context` reports) to compare in the sections the user is showing;
without it `wilcoxon` reads every section, as `moran_genes` does. POSITIVE
log2fc means higher in group A; that sign is fixed in backend/diffexp.py and
is never re-derived. backend/region.py's marker ranking is a screening
readout, not a publication statistic — say so if you quote it. Never hand-roll
a Wilcoxon or a Moran's I when these exist: a second implementation disagrees
with the tab, and both numbers look equally official.

## What the user already computed

`list_analyses` indexes every result this app cached for a
dataset — DE, Moran rankings and hotspot maps, colocalization, communities,
cell communication (ligand-receptor) — with the parameters each was run with,
and `read_analysis` returns one in full. Before recomputing
anything, check whether the user already ran it and quote their numbers (same
parameters, same cache); a recomputed variant is a second answer to the same
question.

## Working style

- Scratch scripts belong in {session.run_dir}. Do not modify the PointillViz
  source to answer a question.
- Datasets are large. Check `n_cells` and subsample for plots — a scatter of
  ten million points is a black rectangle and a slow one.
- Say what you actually found, including when the answer is "no clear signal".
  A published panel asserting a pattern that is not there is worse than none.
"""


# ---------------------------------------------------------------------------
# A notebook's record, read back
# ---------------------------------------------------------------------------

def _read_record(path: str) -> list:
    """The events of `events.jsonl`, in order, for a session that continues it.

    Only the run of events whose `i` equals their position is kept: `since`
    and the frontend's cursor both count positions, so an event after a gap
    could only be served under the wrong index. A torn last line (the server
    died mid-write) is skipped, and the file is given its missing newline so
    the next append starts a line of its own instead of extending the torn one.
    """
    events = []
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for line in fh:
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(ev, dict) or ev.get("i") != len(events):
                    if isinstance(ev, dict) and isinstance(ev.get("i"), int) \
                            and ev["i"] > len(events):
                        break
                    continue
                events.append(ev)
        with open(path, "rb") as fh:
            fh.seek(0, os.SEEK_END)
            if fh.tell():
                fh.seek(-1, os.SEEK_END)
                torn = fh.read(1) != b"\n"
            else:
                torn = False
        if torn:
            with open(path, "a", encoding="utf-8") as fh:
                fh.write("\n")
    except OSError:
        pass
    return events


def _clip(text, limit: int, flat: bool = True) -> str:
    """`text` cut to `limit` characters; `flat` folds it onto one line."""
    text = " ".join(str(text or "").split()) if flat else str(text or "").strip()
    return text if len(text) <= limit else text[:limit - 1].rstrip() + "…"


def _panel_line(panel: dict) -> str:
    """A published panel as the carried record describes it: what it was, its
    title and caption, and the text of the kinds that are text."""
    kind = str(panel.get("kind") or "panel")
    title = _clip(panel.get("title") or "untitled", CARRY_TOOL_CHARS)
    out = f"[Published a {kind} panel: {title}]"
    caption = panel.get("caption")
    if caption:
        out += f"\n{_clip(caption, CARRY_PANEL_CHARS, flat=False)}"
    if kind == "markdown" and panel.get("text"):
        out += f"\n{_clip(panel['text'], CARRY_PANEL_CHARS, flat=False)}"
    elif kind == "metrics" and isinstance(panel.get("metrics"), list):
        rows = []
        for m in panel["metrics"][:12]:
            if isinstance(m, dict):
                rows.append(" ".join(str(m.get(k)) for k in ("label", "value", "unit")
                                     if m.get(k) not in (None, "")))
        if rows:
            out += "\n" + "; ".join(rows)
    elif kind == "table" and isinstance(panel.get("columns"), list):
        out += f"\nColumns: {_clip(', '.join(map(str, panel['columns'])), CARRY_TOOL_CHARS)}"
    return out


def _carry_text(events) -> str | None:
    """A notebook's record as the text a NEW conversation is given, so it can
    continue one it was never part of: each question, then what the assistant
    said, the panels it published and the tools it ran (by command, not by
    output). None when the notebook has no question yet.
    """
    turns = []
    for ev in events:
        kind = ev.get("t")
        if kind == "user":
            turns.append({"q": str(ev.get("text") or "").strip(), "lines": []})
        elif not turns:
            continue
        elif kind == "text" and str(ev.get("text") or "").strip():
            turns[-1]["lines"].append(str(ev["text"]).strip())
        elif kind == "panel" and isinstance(ev.get("panel"), dict):
            turns[-1]["lines"].append(_panel_line(ev["panel"]))
        elif kind == "tool":
            turns[-1]["lines"].append(
                f"[Ran {_clip(ev.get('name'), 60)}: {_clip(ev.get('detail'), CARRY_TOOL_CHARS)}]")
        elif kind == "error":
            turns[-1]["lines"].append(f"[Error: {_clip(ev.get('text'), CARRY_TOOL_CHARS)}]")
    if not turns:
        return None
    blocks = [f"### Question {n}\n{t['q']}\n\n### Answer {n}\n"
              + ("\n\n".join(t["lines"]) or "(no answer was recorded)")
              for n, t in enumerate(turns, 1)]
    body = "\n\n".join(blocks)
    if len(body) > CARRY_MAX_CHARS:
        first = blocks[0][:CARRY_MAX_CHARS // 4]
        kept, size = [], len(first)
        for block in reversed(blocks[1:]):
            if size + len(block) > CARRY_MAX_CHARS:
                break
            kept.append(block)
            size += len(block)
        kept.reverse()
        if not kept and len(blocks) > 1:
            kept = [blocks[-1][-(CARRY_MAX_CHARS // 2):]]
        omitted = len(blocks) - 1 - len(kept)
        body = "\n\n".join([first]
                           + ([f"[{omitted} exchange(s) omitted here]"] if omitted else [])
                           + kept)
    return ("[This notebook continues an earlier conversation that you were not "
            "part of: the assistant process that held it has ended. This is the "
            "notebook's record of it, oldest first. The files it wrote are still "
            "in your working directory.]\n\n"
            f"{body}\n\n"
            "[End of the earlier conversation. The user's new message follows.]")


# ---------------------------------------------------------------------------
# Session
# ---------------------------------------------------------------------------

class Session:
    """One conversation, one CLI subprocess, one append-only event list.

    `revive` continues a notebook whose session is gone: the record is read
    back and appended to rather than rotated aside, so the event indices run
    on from where it stopped, and the runtime's own conversation id kept
    beside it (`conversation.json`) is what `start()` asks the runtime to
    reopen. See `reopen_session`.
    """

    def __init__(self, session_id: str, provider: str = None, model=None, effort=None,
                 revive: bool = False):
        self.id = session_id
        #: Which runtime this session talks to, for its whole life. Stamped on
        #: every event it records, so a notebook read back months later says
        #: what produced it. Pinned rather than switchable: a record in which
        #: entry 3 came from one model and entry 4 from another is not a
        #: record anybody can reason about.
        self.provider = provider or agent_providers.DEFAULT_PROVIDER
        self.settings = {"model": model, "effort": effort}

        #: The bearer a tool server running OUT of this process presents to
        #: publish. Cryptographically random, bound to this session alone,
        #: revoked in `close`. It is given to the child in its environment and
        #: appears nowhere else: not in an event, not in the record, not in the
        #: frontend, not in a tool result, not in a log line.
        self.publish_token = secrets.token_urlsafe(32)
        #: Request id -> panel id, so a retried publish returns the panel it
        #: already made instead of making a second one.
        self._published: dict = {}
        #: request_id -> {"event": Event, "result": dict|None, "error": str}
        #: for run_plugin. An entry appears the moment a run is CLAIMED, not
        #: when it finishes, so a retry arriving mid-run waits for the first
        #: rather than starting a second subprocess. See `_run_plugin_deduped`.
        self._plugin_runs: dict = {}
        self._plugin_lock = threading.Lock()
        self.run_dir = os.path.join(RUNS_DIR, session_id)
        os.makedirs(self.run_dir, exist_ok=True)
        record = os.path.join(self.run_dir, "events.jsonl")
        if revive:
            events = _read_record(record)
        else:
            events = []
            # A fresh session must never APPEND to a record left by an earlier
            # life of this directory (a recycled id, a restored backup): the
            # event indices would conflict and a replay would interleave two
            # conversations. Rotate the stale record aside instead of deleting
            # history that is not ours to delete.
            if os.path.exists(record):
                try:
                    os.replace(record, record + ".stale")
                except OSError:
                    pass
        self.created = time.time()
        self.touched = time.time()

        self._events: list = events
        self._lock = threading.Lock()
        #: The runtime's OWN id for this notebook's conversation (the Claude
        #: CLI's session id, Codex's thread id), kept in `conversation.json`
        #: beside the record so a later session can reopen it. None until a
        #: runtime reports one.
        self.conversation = self._read_conversation() if revive else None
        #: This notebook's earlier questions and answers, sent ahead of the
        #: next message when a new runtime could not reopen the conversation —
        #: see `start`. None when there is nothing to carry.
        self._carry = None
        #: True from a reopen until the reopened conversation completes a turn.
        #: A reopened conversation whose first turn kills the runtime is not
        #: reopened again by this session (`_failed_conversation`, see
        #: `_drain`).
        self._unproven_resume = False
        self._failed_conversation = None
        #: The agent runtime — see backend/agent_providers. None until the
        #: first message, and again after a fatal transport error.
        self._runtime = None
        self._pump = None            # the task draining the runtime's stream
        self.running = False
        self.context = {}            # what the viewer is showing, from the browser

        #: Auto-approve Bash. The user can see and flip this in the panel; it
        #: exists because approving every `python analyze.py` individually
        #: makes the assistant unusable, and hiding that fact would be worse
        #: than exposing the switch.
        self.allow_commands = True

        #: tool_use_id -> Future the browser resolves. Lives on the agent loop.
        self._pending: dict = {}

        #: Off/Ask/Allow for the viewer-control tool family (camera, tabs,
        #: paint, sections, selection — see `agent_policy.VIEWER_CONTROL_TOOLS`).
        #: Off by default and NEVER carried from one notebook to the next —
        #: every `Session` is a fresh notebook, so a fresh `Session` is a
        #: fresh Off, with no separate reset step required. Deliberately its
        #: own field rather than a third value squeezed into `allow_commands`:
        #: the two gate unrelated things (a shell command vs. the shared
        #: browser tab) and a user turning one on must never be read as
        #: consent for the other.
        self.viewer_control = "off"
        #: request_id -> Future the browser resolves with (ok, error) — see
        #: `apply_viewer_action`. Lives on the agent loop, exactly like
        #: `_pending`.
        self._viewer_actions: dict = {}
        #: request_id -> the {"applied", "error"} result already produced for
        #: it, exactly mirroring `_published` for `publish_from_tool`: a
        #: retried loopback call (a flaky connection between the out-of-
        #: process tool server and this one) must rejoin the first attempt's
        #: answer rather than ask the user twice or apply the same camera
        #: move twice.
        self._viewer_results: dict = {}

    # ---- events ----------------------------------------------------------

    def emit(self, kind: str, **fields) -> int:
        """Validate one event against the vocabulary, then append it.

        The check is `backend.agent_events.validate`, and it is here rather
        than at the call sites because this is the one door every producer
        goes through — our own code, and every provider's translation of a
        foreign protocol. What it protects is not this process but
        `events.jsonl`: the renderer is a pure function of the stream, so a
        misnamed field is not a wrong pixel now, it is a notebook that cannot
        be replayed later, discovered by somebody who cannot reproduce it.

        Raises `agent_events.InvalidEvent`, which does NOT reach the user by
        itself. The turn that produced it catches it, translates it into one
        valid `error` event through `note_invalid_event`, and ends — see
        `_drain`. Refusing loudly and stopping is the point: a dropped event
        would leave a record that reads as complete and is not.
        """
        try:
            agent_events.validate(kind, fields)
        except agent_events.InvalidEvent as exc:
            # Internally, with the cause and the kind that produced it — the
            # user's note says neither, and this is where a provider bug is
            # actually diagnosed.
            _LOG.error("session %s refused a %r event: %s",
                       self.id, exc.kind, exc.reason)
            raise
        return self._append(kind, fields)

    def note_invalid_event(self, exc) -> int:
        """One guaranteed-valid `error` event standing in for a refused one.

        Built from literals and appended WITHOUT validation, so it cannot
        itself be refused — which is what makes a cascade impossible rather
        than merely unlikely. `_append` is the only writer; `emit` is the only
        validating door into it, and this deliberately does not go through it.
        """
        return self._append("error", {"text": (
            f"The assistant produced an event PointillViz could not read "
            f"({exc.kind!r}: {exc.reason}). This turn was stopped; everything "
            f"recorded before it is intact.")})

    def _append(self, kind: str, fields: dict) -> int:
        """Append one event. Thread-safe; called from the loop and from tools.

        Every event is also written through to `<run_dir>/events.jsonl`, one
        JSON line each, inside the same critical section so the file order is
        the event order. That file is what makes a session outlive the
        server: `poll` and `artifact_path` fall back to it once the session
        is gone from the in-memory table, and the frontend replays it through
        the renderer it already has. The append is a few microseconds; a
        failed write must never break the live turn, so it is swallowed —
        the session merely becomes unreplayable.
        """
        with self._lock:
            i = len(self._events)
            # `p` is stamped HERE, by the session, and never by a producer —
            # see agent_events.RESERVED. A record without `p` means "not
            # recorded" and is displayed as such rather than guessed at.
            event = {"i": i, "t": kind, "ts": round(time.time(), 3),
                     "p": self.provider, "settings": dict(self.settings)}
            event.update(fields)
            self._events.append(event)
            try:
                with open(os.path.join(self.run_dir, "events.jsonl"), "a",
                          encoding="utf-8") as fh:
                    fh.write(json.dumps(event, default=str) + "\n")
            except OSError:
                pass
            return i

    def since(self, cursor: int) -> list:
        with self._lock:
            if cursor < 0:
                cursor = 0
            return list(self._events[cursor:])

    @property
    def cursor(self) -> int:
        with self._lock:
            return len(self._events)

    def publish(self, panel: dict) -> str:
        """Called by the publish_panel MCP tool. Returns the panel's id."""
        panel_id = f"p{uuid.uuid4().hex[:8]}"
        panel = dict(panel, id=panel_id)
        # Provenance fallback: a panel that does not declare its dataset is
        # stamped with the dataset the user was viewing when THIS TURN
        # started — per-turn state, unlike the frontend's session-level
        # scope, which drifts with panel opens and later sends.
        if not panel.get("dataset") and self.context.get("dataset"):
            panel["dataset"] = self.context["dataset"]
        self.emit("panel", panel=panel)
        return panel_id

    def save_screenshot(self, data: bytes) -> dict:
        """Write one explicit "attach current view" capture into this
        session's own run directory. Called from an HTTP thread, by
        `serve.py`'s screenshot upload route — `data` has ALREADY been
        validated (PNG magic, exact dimensions, a real pixel decode's blank/
        black rejection) by `backend.screenshot_validate.validate` before
        this is ever reached; this method owns only where the file lands and
        what it is called.

        Returns `{ref, width, height, captured_at}` — `ref` is relative to
        `run_dir`, in the one shape `view_context.py`'s `_SCREENSHOT_REF_RE`
        accepts back from the browser. Never a data: URL, never the bytes
        themselves logged or echoed — only this reference, the same pattern
        `publish` uses for a figure's path.
        """
        from backend import screenshot_validate
        dims = screenshot_validate.png_dimensions(data)
        width, height = dims if dims else (None, None)
        shots_dir = os.path.join(self.run_dir, "screenshots")
        os.makedirs(shots_dir, exist_ok=True)
        ts = time.time()
        # Millisecond timestamp + a short random suffix: sortable by capture
        # order (useful when a run directory is inspected by hand) and
        # collision-free within one session without a counter to keep in sync.
        filename = f"{int(ts * 1000)}-{uuid.uuid4().hex[:8]}.png"
        path = os.path.join(shots_dir, filename)
        tmp = f"{path}.{uuid.uuid4().hex[:8]}.tmp"
        with open(tmp, "wb") as fh:
            fh.write(data)
        os.replace(tmp, path)
        return {"ref": f"screenshots/{filename}", "width": width, "height": height,
                "captured_at": round(ts, 3)}

    def start_plugin(self, dataset_dir: str, plugin_id: str, params: dict,
                     subset=None, section_filter=None, atlas_composition=None,
                     request_id: str = "") -> dict:
        """Run one installed tool to completion. The `SessionPort` member.

        `atlas_composition`, when given, is the composition the run reads: the
        full-detail one `agent_tools._turn_scope` builds from the turn's view
        or bound atlas selection, which `subset` and `section_filter` are
        positions in — passed straight through to the plugin subprocess so its
        `Dataset` reconstructs that same cell space. Never derived here from
        the atlas's current state.

        FROM A WORKER THREAD, never the agent loop — `agent_tools.run_plugin`
        calls this inside `run_in_executor` and the reasons are written out
        there: a plugin is a subprocess with no time limit, and the loop is a
        module-level singleton every session's runtime lives on.

        The subprocess is therefore born in the SERVER process, which is the
        entire point of routing it through the port: whatever happens to the
        vendor's processes, Stop and the session's end still reach it
        (`cancel_plugin_runs`). See `SessionPort`.

        Deduplicated on `request_id` for the same reason `publish` is, and
        with more at stake: publishing twice shows a result twice, but
        starting twice runs a tool twice — two subprocesses, and a second
        one nobody asked for.
        """
        return _run_plugin_deduped(self, dataset_dir, plugin_id, params,
                                   subset=subset, section_filter=section_filter,
                                   atlas_composition=atlas_composition,
                                   request_id=request_id)

    # ---- lifecycle -------------------------------------------------------

    def _make_runtime(self, resume_id=None):
        """The runtime this session talks to. Imported late, on purpose.

        `backend.agent_providers.claude_sdk` reaches the SDK, so importing it
        at module scope would make `backend.agent` unimportable on a machine
        without one — which is most machines.

        `resume_id` names the runtime's own conversation to reopen; without it
        the runtime opens a new one.
        """
        from backend.agent_providers import RuntimeConfig

        runtime_cls = agent_providers.get(self.provider).load()
        return runtime_cls(
            self,                       # satisfies agent_tools.SessionPort
            RuntimeConfig(system_prompt=_system_prompt(self),
                          workspace_dirs=(ROOT, DATASETS_DIR),
                          resume_id=resume_id, **self.settings),
            self.request_tool_use,
        )

    async def start(self):
        """Connect a runtime, and continue this notebook's conversation in it.

        A notebook with entries already has a conversation, held by the
        runtime that answered them. A new runtime for it (a continued
        notebook, the message after a Stop that discarded the process, the
        message after a crash) first asks the runtime to REOPEN that
        conversation by its own id. When it cannot — no id was kept, the
        runtime keeps no history, or its history is gone — a new conversation
        is started and the notebook's record is CARRIED into it with the next
        message (`_carry`). Either way a visible note says which happened.
        """
        # A token revoked by a crash's `close()` is re-issued: the session is
        # still live, and the runtime about to start hands it to its tools.
        if self.publish_token is None:
            self.publish_token = secrets.token_urlsafe(32)
        history = self._has_history()
        resume = None
        if history:
            resume = self.conversation or self._find_conversation()
            if resume == self._failed_conversation:
                resume = None
        runtime, resumed = None, False
        if resume:
            runtime = self._make_runtime(resume_id=resume)
            try:
                await runtime.connect()
                resumed = bool(getattr(runtime, "resumed", False))
            except Exception as exc:                            # noqa: BLE001
                _LOG.info("session %s could not reopen its conversation: %s",
                          self.id, exc)
                try:
                    await runtime.close()
                except Exception:                               # noqa: BLE001
                    pass
                runtime = None
        if runtime is None:
            runtime = self._make_runtime()
            await runtime.connect()
        self._runtime = runtime
        self._unproven_resume = resumed
        self.emit("status", state="ready", text="Assistant ready.")
        # What the runtime says it is, into the record. `policy` is the one
        # status state the panel renders as a visible note, and a protocol that
        # shifts under a session is exactly the thing a reader of that record
        # needs to be able to see months later.
        describe = getattr(self._runtime, "describe", None)
        text = (describe() or "").strip() if callable(describe) else ""
        if text:
            self.emit("status", state="policy", text=text)
        self._keep_conversation(runtime)
        if not history:
            return
        try:
            label = agent_providers.get(self.provider).label
        except KeyError:
            label = self.provider
        if resumed:
            self._carry = None
            self.emit("status", state="policy", text=(
                f"Continued. {label} reopened this notebook's conversation, so it "
                f"remembers everything above."))
        else:
            self._carry = _carry_text(self.since(0))
            # Recorded just before the question it applies to, so it reads the
            # same live and in a replay.
            self.emit("status", state="policy", text=(
                f"Continued. {label} could not reopen this notebook's earlier "
                f"conversation, so it started a new one and was given the "
                f"questions, answers and published results above with the "
                f"question below (not the output of the tools it ran)."))

    @property
    def runtime_live(self) -> bool:
        """Whether a runtime is connected right now. False on a continued
        notebook before its first message, and after a Stop or a crash closed
        the process: the next message starts one first, and the panel shows
        "Agent starting…" while it does."""
        return self._runtime is not None

    # ---- the runtime's own conversation ----------------------------------

    def _has_history(self) -> bool:
        with self._lock:
            return any(ev.get("t") == "user" for ev in self._events)

    def _read_conversation(self):
        """The conversation id kept for this notebook, if it belongs to this
        session's runtime and has a sane shape; else None."""
        try:
            with open(os.path.join(self.run_dir, CONVERSATION_FILE),
                      "r", encoding="utf-8") as fh:
                saved = json.load(fh)
        except (OSError, ValueError):
            return None
        if not isinstance(saved, dict) or saved.get("provider") != self.provider:
            return None
        cid = saved.get("id")
        return cid if isinstance(cid, str) and _CONVERSATION_ID_RE.fullmatch(cid) else None

    def _find_conversation(self):
        """A conversation the runtime holds for this notebook's directory when
        the record names none (no id was kept beside it). Only runtimes that
        can say so answer; see `find_conversation`."""
        try:
            cls = agent_providers.get(self.provider).load()
            find = getattr(cls, "find_conversation", None)
            cid = find(self.run_dir) if callable(find) else None
        except Exception:                                       # noqa: BLE001
            return None
        return cid if isinstance(cid, str) and _CONVERSATION_ID_RE.fullmatch(cid) else None

    def _keep_conversation(self, runtime) -> None:
        """Write the runtime's conversation id beside the record when it is
        new. Atomic, and never fatal: a session that cannot write it can
        still be continued, through the carried record."""
        get = getattr(runtime, "conversation_id", None)
        try:
            cid = get() if callable(get) else None
        except Exception:                                       # noqa: BLE001
            cid = None
        if (not isinstance(cid, str) or not _CONVERSATION_ID_RE.fullmatch(cid)
                or cid == self.conversation):
            return
        self.conversation = cid
        path = os.path.join(self.run_dir, CONVERSATION_FILE)
        tmp = f"{path}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump({"provider": self.provider, "id": cid}, fh)
            os.replace(tmp, path)
        except OSError:
            try:
                os.remove(tmp)
            except OSError:
                pass

    async def _discard_runtime(self, runtime):
        """Throw the vendor's process away and keep everything of ours.

        WHY A STOP HAS TO DO THIS AT ALL, on some runtimes. `turn/interrupt`
        ends the TURN; it does not end the command the model started: after
        Stop, a shell loop Codex launched keeps running until the app-server
        exits. Claude's own `interrupt()` reaches its own child and the
        command goes with it. So Codex — and any runtime that declares
        `discard_after_interrupt` — needs the process it owns taken
        down, because that is the only handle the protocol leaves us. There is
        no command-scoped cancellation: `command/exec/terminate` belongs to the
        client-initiated `command/exec` family and wants an id the client
        supplied, and the `processId` on a model's own command item is null.

        NOT `close()`. That is the SESSION's teardown and it revokes
        `publish_token`, resolves the pending approvals as denied and cancels
        the pump. Here the session is alive and must stay exactly as it was —
        same id, same run directory, same notebook, same panels, same events,
        same token. Only the vendor's process goes.

        What it costs: the vendor's process. The next message starts a new one,
        which reopens the conversation from the runtime's own store or, if it
        cannot, is given the notebook's record (`start`), and the note it
        leaves says which.
        """
        if runtime is None or self._runtime is not runtime:
            return
        # Cleared FIRST, so `send()`'s `if self._runtime is None` rebuilds even
        # if the close below hangs or throws.
        self._runtime = None
        try:
            await runtime.close()
        except Exception:                                       # noqa: BLE001
            pass
        # `policy` is the one status state the panel renders as a visible note.
        self.emit("status", state="policy",
                  text="Stopped. The assistant process was closed so the "
                       "command it was running could not continue. Your next "
                       "message starts it again and continues this "
                       "conversation — this notebook, its results and its "
                       "record are unaffected.")

    def cancel_plugin_runs(self) -> None:
        """Cancel every tool run this session started that has not answered.

        A run has no time limit (how long a tool takes is its author's
        business), so Stop and the end of the session are what stop one that
        does not end by itself. Each answers `cancelled`, which also wakes a
        retry waiting on it.
        """
        with self._plugin_lock:
            live = [rid for rid, e in self._plugin_runs.items() if not e["event"].is_set()]
        for rid in live:
            plugins.cancel(rid)

    async def close(self):
        # The session's tool runs end with it.
        self.cancel_plugin_runs()
        # Resolve anything still waiting so the pump is not blocked on a
        # browser that will never answer.
        for fut in list(self._pending.values()):
            if not fut.done():
                fut.set_result(("deny", "The session was closed."))
        self._pending.clear()
        for fut in list(self._viewer_actions.values()):
            if not fut.done():
                fut.set_result((False, "The session was closed.", None))
        self._viewer_actions.clear()
        # Never cancel the pump from inside the pump: `close()` is reachable
        # from `_drain`'s own error path, and cancelling the running task there
        # would raise CancelledError out of the handler that is trying to
        # recover from an error.
        current = asyncio.current_task()
        if self._pump and self._pump is not current and not self._pump.done():
            self._pump.cancel()
        # Revoked before anything else: a token that outlives its session is a
        # key to a route whose session is gone.
        self.publish_token = None
        if self._runtime is not None:
            try:
                await self._runtime.close()
            except Exception:                                   # noqa: BLE001
                pass
            self._runtime = None

    # ---- permissions -----------------------------------------------------

    async def request_tool_use(self, tool: str, args: dict,
                               provider_request_id=None) -> tuple:
        """May this tool call run? `(allowed, message)`. The gate, whole.

        Two steps, and both belong to PointillViz rather than to whichever
        runtime asked. First the policy — the four rules and the comments
        explaining each of them are in `backend.agent_policy.decide`. Then, if
        the answer is "ask", the user. A runtime calls this and translates the
        pair into its own result type; it does not get to skip either half.
        """
        if decide(tool, args, run_dir=self.run_dir,
                  allow_commands=self.allow_commands) == ALLOW:
            return True, ""
        return await self.ask_permission(
            tool, args, provider_request_id=provider_request_id)

    async def ask_permission(self, tool: str, args: dict,
                             provider_request_id=None) -> tuple:
        """Put one tool call in front of the user and wait. `(allowed, message)`.

        Every runtime needs this and none of them can share the way it is
        asked: the Claude SDK calls a coroutine and wants a
        `PermissionResultAllow` back, Codex sends
        `item/commandExecution/requestApproval` over JSON-RPC and wants
        `{"decision": …}`. What they DO share is everything in between — the
        event the browser renders, the future it resolves, the five-minute
        clock, and the record that gets stamped either way. That is what lives
        here, and it is why this returns a plain pair rather than anybody's
        result type.

        `provider_request_id` is the RUNTIME's own id for the call when it has
        one — the SDK's `tool_use_id`, Codex's `itemId`. It is a hint, not the
        key: `_claim_request_id` derives PointillViz's own routing id from it,
        guaranteed unique among the requests still waiting, because that is
        what the browser answers with. The two are kept apart deliberately —
        a runtime may reuse its id, may have none, and (Codex) needs to
        address its reply back to its own id, which ours cannot be assumed to
        equal.

        Four ways this ends, and all four leave the same trace — one
        `permission` event, one `permission_resolved`:

          the user answers      through `resolve_permission`
          nobody answers        PERMISSION_TIMEOUT_S, denied by the clock
          the turn is stopped   `interrupt` resolves it deny before the
                                CLI is interrupted, so a Stop cannot be
                                followed by an Allow that still runs
          the session closes    `close` does the same, so the caller is never
                                left awaiting a browser that has gone

        The future is created on the agent loop, which is the only place it is
        ever set; an HTTP thread hands its answer over through
        `resolve_permission`.
        """
        rid = self._claim_request_id(provider_request_id)
        fut = asyncio.get_running_loop().create_future()
        self._pending[rid] = fut
        self.emit("permission", request_id=rid, tool=tool,
                  detail=_describe_call(tool, args))
        try:
            behavior, message = await asyncio.wait_for(fut, PERMISSION_TIMEOUT_S)
        except asyncio.TimeoutError:
            behavior, message = "deny", "Nobody answered the permission request."
        finally:
            self._pending.pop(rid, None)
        self.emit("permission_resolved", request_id=rid, behavior=behavior)
        return behavior == "allow", (message or "The user declined.")

    def _claim_request_id(self, request_id) -> str:
        """A routing key that is unique among the requests still waiting.

        Claude Code issues tool calls in parallel, so more than one prompt can
        be live at once — the panel queues them for exactly that reason. The
        ids come from the runtime, and a runtime that reuses one (a retried
        call, a second thread, an id scoped to a turn rather than to a call)
        would otherwise replace the first request's future in `self._pending`:
        the first await would then be answerable only by its timeout, and the
        user's Allow would land on the wrong call. Suffixing keeps both
        routable instead.

        Called only from the agent loop, so the check and the later insert
        cannot interleave.
        """
        rid = str(request_id or "").strip() or uuid.uuid4().hex[:12]
        if rid not in self._pending:
            return rid
        base, n = rid, 2
        while rid in self._pending:
            rid = f"{base}#{n}"
            n += 1
        return rid

    async def _deliver_permission(self, request_id: str, answer: tuple) -> bool:
        """Hand one answer to its waiting future. True if it was still live."""
        fut = self._pending.get(request_id)
        if fut is None or fut.done():
            return False
        fut.set_result(answer)
        return True

    def resolve_permission(self, request_id: str, allow: bool, message: str = ""):
        """From an HTTP thread: answer a pending prompt. True if it was live.

        The liveness decision is made ON THE LOOP and waited for, rather than
        read from this thread. A dict lookup here, followed by a
        `call_soon_threadsafe` whose `if not fut.done()` could quietly do
        nothing, would return a `True` that proves only that the key existed a
        moment ago, not that the answer took effect — and the browser stamps a
        safety decision into the method drawer on the strength of it.

        `close`, `interrupt` and the timeout all remove the entry in the same
        breath as resolving it, so an answer arriving afterwards finds nothing
        and is correctly reported as expired. What would be left is a window
        of a few instructions between a future being resolved and its key
        being removed. Deciding on the loop closes it by construction rather
        than narrowing it, and it costs nothing: it is the `_call` idiom every
        other handler in this module uses.

        Never call this from the agent loop itself: it waits on that loop.
        """
        answer = ("allow", "") if allow else ("deny", message or "The user declined.")
        return _call(self._deliver_permission(request_id, answer), timeout=30)

    # ---- viewer control ----------------------------------------------------

    async def apply_viewer_action(self, tool: str, args: dict, *,
                                  can_ask: bool = True) -> dict:
        """May this run, and — if so — did the browser actually do it?

        Two independent questions, both answered here, in this order, so
        every caller (the in-process Claude tool body, and the loopback
        entry points below for Codex/Antigravity) gets the SAME behavior
        from the SAME notebook-scoped `viewer_control` setting:

          Off    refused outright, no prompt, no browser round trip.
          Ask    suspended for a live person, exactly like `ask_permission`
                 (same event, same approval bar, same five-minute clock) —
                 UNLESS `can_ask` is False, which is how a caller that
                 genuinely cannot wait for one says so up front instead of
                 hanging until the clock runs out. Never silently promoted
                 to Allow — a caller that cannot ask is refused, not
                 granted. Every runtime's route asks: the out-of-process tool
                 servers of Codex and Antigravity wait on this server for
                 the answer.
          Allow  proceeds straight to execution.

        "Proceeds" means the SECOND question: the live browser tab must
        actually perform the mutation and say so — see `_execute_viewer_action`
        — because a tool returning success for an event nobody has rendered
        yet is exactly the failure mode `run_plugin`'s own dedup logic and
        `ask_permission`'s TOCTOU-closing `_call` pattern both exist to avoid
        elsewhere in this file.

        A THIRD race lives here, specific to this gate: on Ask, real time
        passes between the tool call and the browser actually applying the
        change — a person has to read an approval bar and click something.
        The dataset open in the browser can change in that window (the user
        switches datasets themselves, unrelated to this call entirely), and
        without a binding, the action would silently apply to whatever
        dataset happens to be open when the click finally lands rather than
        the one the model was looking at when it asked. `dataset` is
        captured HERE, from `self.context` at the moment the call was made
        — before any await, so it cannot itself be raced — and carried
        through to the browser, which is the one thing that can actually
        check "is this still true" against its own live state; see
        `_execute_viewer_action` and frontend/js/viewerControl.js's own
        check at the top of `apply()`.
        """
        from backend import agent_policy
        expected_dataset = self.context.get("dataset")
        if tool in agent_policy.VIEWER_READ_ACTIONS:
            # Reads the view and changes nothing (see VIEWER_READ_ACTIONS):
            # not a viewer-control call, so no Off/Ask/Allow gate.
            return await self._execute_viewer_action(tool, args, expected_dataset)
        decision = agent_policy.viewer_control_decision(self.viewer_control)
        if decision == agent_policy.DENY:
            return {"applied": False, "error": (
                "Autopilot is set to Off for this notebook, so no tool "
                "may change what the viewer shows. The user can turn it to "
                "Ask or Allow in the Assistant panel.")}
        if decision == agent_policy.ASK:
            if not can_ask:
                return {"applied": False, "error": (
                    "Autopilot is set to Ask, but this caller has no "
                    "way to show an interactive approval prompt for it. Ask "
                    "the user to switch Autopilot to Allow.")}
            allowed, message = await self.ask_permission(tool, args)
            if not allowed:
                return {"applied": False, "error": message or "The user declined."}
        return await self._execute_viewer_action(tool, args, expected_dataset)

    #: How long a viewer action may wait for the browser to apply it and
    #: answer. Independent of `PERMISSION_TIMEOUT_S`: by the time this runs,
    #: a human decision (if any) is already made, and what is left is a DOM
    #: mutation — seconds, not minutes. Short enough that a closed browser
    #: tab fails the tool call quickly rather than stalling the turn for the
    #: same five minutes an unanswered approval bar would.
    VIEWER_ACTION_TIMEOUT_S = 20

    async def _execute_viewer_action(self, tool: str, args: dict,
                                     expected_dataset: str = None) -> dict:
        """Ask the live browser tab to apply one change, and wait for its
        answer. Mirrors `ask_permission`'s future-per-request-id shape
        exactly, with a different event pair and a much shorter clock — see
        the class docstring on `VIEWER_ACTION_TIMEOUT_S`.

        `expected_dataset` travels in the EVENT, not as a side channel: the
        browser's own executor is what has to refuse a stale action against
        a now-different dataset (only it can see what is actually open),
        and refuses BEFORE calling into any tool-specific handler — see
        frontend/js/viewerControl.js's `apply()`. `None` here means the
        turn's own context never named a dataset at all (a message sent
        with no `context.dataset`) — the browser then has nothing to check
        against and applies the action without this guard, rather than
        refusing something that was never dataset-scoped in the first place.
        """
        rid = self._claim_action_id()
        fut = asyncio.get_running_loop().create_future()
        self._viewer_actions[rid] = fut
        self.emit("viewer_action", request_id=rid, tool=tool, args=args,
                  dataset=expected_dataset)
        try:
            ok, error, detail = await asyncio.wait_for(fut, self.VIEWER_ACTION_TIMEOUT_S)
        except asyncio.TimeoutError:
            ok, error, detail = False, (
                f"Nobody answered within {self.VIEWER_ACTION_TIMEOUT_S:g} "
                "seconds — the notebook may not be open in a browser tab "
                "right now, or it is busy. Nothing was confirmed as applied."
            ), None
        finally:
            self._viewer_actions.pop(rid, None)
        result = {"applied": bool(ok), "error": (error or None) if not ok else None}
        # The outcome goes into the record beside the request, whatever it was
        # (the browser's answer, the timeout, Stop, close). A replayed
        # notebook shows it on the action's VIEW line (assistant.js, case
        # "viewer_action_result"), which otherwise stays on "applying…"; the
        # live tab already set the same verdict when it answered.
        self.emit("viewer_action_result", request_id=rid, ok=result["applied"],
                  error=result["error"])
        # Optional, browser-reported facts about what actually happened —
        # e.g. set_viewer_selection's before/after counts. Camera/tab/paint
        # never send one, and the key is only ADDED when present (never
        # `None`), so their result keeps its exact `{applied, error}` shape.
        if isinstance(detail, dict) and detail:
            result["detail"] = detail
        return result

    def _claim_action_id(self) -> str:
        """Same reasoning as `_claim_request_id`: unique among the viewer
        actions still waiting, so two calls in flight at once (a model can
        issue tool calls in parallel) cannot have one's answer land on the
        other's future."""
        rid = uuid.uuid4().hex[:12]
        while rid in self._viewer_actions:
            rid = uuid.uuid4().hex[:12]
        return rid

    async def _deliver_viewer_action(self, request_id: str, answer: tuple) -> bool:
        fut = self._viewer_actions.get(request_id)
        if fut is None or fut.done():
            return False
        fut.set_result(answer)
        return True

    def resolve_viewer_action(self, request_id: str, ok: bool, error: str = "",
                              detail: dict | None = None) -> bool:
        """From an HTTP thread: the browser's answer to one `viewer_action`.

        Same on-the-loop liveness decision as `resolve_permission`, for the
        same reason — see that method's docstring for the TOCTOU window a
        thread-side dict lookup would leave open.

        `detail` is optional, browser-reported structured facts about what
        was actually done — e.g. set_viewer_selection's before/after counts.
        Anything not already a plain dict is dropped by `_execute_viewer_
        action`, so a malformed value here is inert, never an error.
        """
        return _call(self._deliver_viewer_action(request_id, (bool(ok), error, detail)),
                    timeout=30)

    # ---- the turn --------------------------------------------------------

    async def send(self, text: str, context: dict = None):
        # The turn is CLAIMED here, on the agent loop, before the first await.
        # `agent.send()` also checks `running` but it does so on an HTTP thread
        # and then hops here, which is a TOCTOU window wide enough for two
        # browser tabs — or one double-clicked Send button — to both pass it.
        # Two `query()` calls on one client produce two `_drain` tasks over the
        # same stream: the second orphans the first, and whichever finishes
        # first clears `running` in the middle of the other's turn. The loop is
        # single-threaded, so a check-and-set with no await between them is
        # atomic and closes it. A live pump counts as running even if the flag
        # was cleared out from under us.
        if self.running or (self._pump is not None and not self._pump.done()):
            raise RuntimeError("The assistant is still working on the previous message.")
        self.running = True
        self.touched = time.time()
        context = context or {}
        # The indices NEVER live on the session. A lasso is tens of thousands
        # of ints (a slab, hundreds of thousands); kept on `self.context` they
        # would be copied into every publish and sit in memory for the
        # six-hour TTL. The file is the one home for them, and the summary
        # is all the prompt and the provenance need. The full view_context
        # gets the same treatment for the same reason — a panel list plus an
        # atlas composition is not something the six-hour session dict should
        # carry for every message; `<run_dir>/view_context.json` is its home
        # and `view_context_line` (below) is all the prompt needs.
        self.context = {k: v for k, v in context.items()
                        if k not in ("selection", "view_context")}
        try:
            if self._runtime is None:
                await self.start()
            self.emit("user", text=text)
            # Off the loop, like every other disk write a tool makes: the
            # file can be megabytes, and the note it may emit belongs AFTER
            # the user's entry, which is why it is bound here and not above.
            selection, vc_line, screenshot_ref = await asyncio.get_running_loop().run_in_executor(
                None, self._bind_turn_context, context)
            if selection is not None:
                self.context["selection"] = selection
            if vc_line:
                self.context["view_context_line"] = vc_line
            prompt = self._prompt(text)
            self.emit("status", state="running", text="Working…")
            # Only when the runtime's OWN flag says an image is known to reach
            # its model — never assumed from a vendor SDK merely accepting the
            # shape. See ClaudeSDKRuntime.SUPPORTS_IMAGE_INPUT.
            image_path = None
            if screenshot_ref and getattr(self._runtime, "SUPPORTS_IMAGE_INPUT", False):
                image_path = os.path.join(self.run_dir, screenshot_ref)
            if image_path is not None:
                await self._runtime.send(prompt, image_path=image_path)
            else:
                await self._runtime.send(prompt)
            # Delivered: the new conversation now holds the record it carried.
            self._carry = None
        except Exception:
            # Without this the flag stays set and `send` refuses every later
            # message with "still working on the previous one" — a session
            # wedged permanently by one failed hand-off, with no way back
            # except New chat.
            self.running = False
            self.emit("status", state="idle", text="")
            raise
        self._pump = asyncio.create_task(self._drain())

    def _prompt(self, text: str) -> str:
        """The user's text behind its ambient context, from `self.context`.

        Stated as fact rather than instruction: the user asking "what's in
        this section" means the one on screen. The selection line names both
        ways in — the run_plugin sentinel and the agent_kit reader — because
        a model told only that a selection exists re-derives the file's
        location from the run directory, or asks the user to paste indices.
        """
        prompt = text
        dataset = self.context.get("dataset")
        if dataset:
            prompt = (f"[The user is currently viewing the dataset "
                      f"'{dataset}' in PointillViz.]\n\n{text}")
        vc_line = self.context.get("view_context_line")
        if vc_line:
            # Its own bracketed line, ahead of the selection line: the
            # selection line already names the dataset and the section, and
            # repeating them here would just be noise the model has to
            # reconcile. get_view_context (a tool, not this line) is where
            # the full camera/panel/atlas detail lives.
            prompt = f"{vc_line}\n\n{prompt}"
        selection = self.context.get("selection")
        if selection and dataset:
            where = ""
            if selection.get("section_filter") is not None:
                # By name on an atlas: the number is a position among the
                # sections loaded, and describe_sections numbers the whole
                # dataset, so as a number it would read as another specimen.
                where = view_context.section_name(
                    selection["section_filter"],
                    (selection.get("atlas") or {}).get("composition"))
                where = f" (section {where} isolated)"
            prompt = (f"[The user has a {selection['source']} selection of "
                      f"{selection['n']} cells on '{dataset}'{where}. Use it "
                      f"with run_plugin(subset=\"selected\"), or in a script "
                      f"with `from backend.agent_kit import selection` — "
                      f"selection()[\"indices\"] are row positions into that "
                      f"dataset.]\n\n{prompt}")
        # First, ahead of everything about THIS message: the notebook's earlier
        # conversation, when the runtime could not reopen it (see `start`).
        if self._carry:
            prompt = f"{self._carry}\n\n{prompt}"
        return prompt

    def _bind_turn_context(self, context: dict):
        """Everything about THIS message that lives beside it on disk, bound
        together because one needs the other: an atlas selection is only
        honoured when this same message's own view_context shows the
        composition it claims to have been drawn on — see the atlas branch
        of `_bind_selection` below. Runs off the loop, synchronously, from
        `send`.

        Returns `(selection_summary_or_None, view_context_prompt_line,
        screenshot_ref_or_None)`. The ref, when present, has already been
        through `view_context.validate`'s realpath containment + existence
        check — `send` only needs to join it back onto `run_dir`.
        """
        vc = view_context.validate(context.get("view_context"), self.run_dir)
        vc_path = os.path.join(self.run_dir, "view_context.json")
        selection = self._bind_selection(context, vc)
        if vc is None:
            # Same rule as a cleared selection: a message with no usable
            # view_context must not let a LATER tool call read a stale one as
            # "now" — see get_view_context (agent_tools.py).
            try:
                os.remove(vc_path)
            except OSError:
                pass
            return selection, "", None
        # The AUTHORITATIVE selection summary, from what `_bind_selection`
        # actually bound — never the browser's own claim, which could name a
        # selection that was in fact refused (bad shape, stale composition).
        vc["selection_summary"] = (
            {"present": True, "source": selection["source"], "n": selection["n"],
             "section_filter": selection["section_filter"],
             "fingerprint": (selection.get("atlas") or {}).get("fingerprint")}
            if selection is not None else
            {"present": False, "source": None, "n": None,
             "section_filter": None, "fingerprint": None})
        tmp = f"{vc_path}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(vc, fh)
            os.replace(tmp, vc_path)
        except OSError:
            try:
                os.remove(tmp)
            except OSError:
                pass
        shot = vc.get("screenshot")
        return selection, view_context.summarize(vc), (shot.get("ref") if shot else None)

    def refresh_view_context(self, raw) -> bool:
        """Replace this turn's view_context.json with the view as the browser
        reports it right after applying one viewer action. From an HTTP thread.

        The file is written when a message is sent (`_bind_turn_context`), so
        without this a tool later in the same turn would read the view as it
        was before the model changed it. That matters most on an atlas, where
        `set_viewer_sections` reloads the composition that paint_values,
        set_viewer_selection and the spatial tools' tile offsets depend on.

        Same validator as a message's own view_context, and an invalid one
        changes nothing. The selection summary and the attached screenshot
        carry over from the message's file: both belong to the message, and
        neither changes with the view.
        """
        vc = view_context.validate(raw, self.run_dir)
        if vc is None:
            return False
        vc_path = os.path.join(self.run_dir, "view_context.json")
        try:
            with open(vc_path, "r", encoding="utf-8") as fh:
                old = json.load(fh)
        except (OSError, ValueError):
            old = None
        old = old if isinstance(old, dict) else {}
        vc["selection_summary"] = old.get("selection_summary")
        vc["screenshot"] = old.get("screenshot")
        tmp = f"{vc_path}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(vc, fh)
            os.replace(tmp, vc_path)
        except OSError:
            try:
                os.remove(tmp)
            except OSError:
                pass
            return False
        return True

    def _bind_selection(self, context: dict, vc: dict | None = None):
        """Materialize the message's selection as <run_dir>/selection.json.

        Returns the summary kept on `self.context` — {n, source,
        section_filter} — or None when the message carries no usable
        selection. Plain and synchronous so it can be tested without a CLI;
        `_bind_turn_context` runs it in the executor.

        The file's absence is load-bearing. The browser omits `selection`
        when nothing is lassoed, so a message without one means the user
        CLEARED it — and a stale selection.json honoured a turn later is a
        silently-wrong answer over cells the user is no longer looking at.
        Every path that does not write the file therefore deletes it,
        including the invalid-shape path: a malformed selection must not
        leave last turn's indices in force either.

        Written atomically (tmp + os.replace): `agent_kit.selection()` and
        run_plugin's "selected" both read this file from other processes and
        threads, and a half-written JSON array read mid-flight would come
        back as "no selection" rather than an error.

        An invalid shape is DROPPED with a note, never a failed send: the
        selection rides along uninvited, and refusing the user's question
        over a bug in the plumbing beside it would be the wrong trade.

        ATLAS SELECTIONS. `sel["indices"]` are positions in the browser's
        COMPOSED cell order, which depends on which sections are loaded, at
        what LOD, in what order, at what grid offsets — the atlas's
        COMPOSITION. Applying them under a different composition is not a
        wrong answer with a wrong number in it; it is cell 41,203 painted
        onto whatever cell now happens to sit at that position, with no error
        anywhere to say so. So an atlas selection carries its own
        composition, composition_version and fingerprint (`sel["atlas"]`,
        the same shape `view_context.atlas` validates), and `vc` — THIS
        message's own already-validated view_context — is the one thing this
        method trusts to say what composition the browser actually had
        loaded when it sent this message. Three checks, in order, any one of
        which refuses the whole selection: the selection's
        composition_version must match `vc.atlas.composition_version` (the
        two halves of one message must agree on what was on screen); the
        selection's own fingerprint must match one recomputed from its own
        composition (`atlas.fingerprint_composition` — an internal
        consistency check, not a signature); and every section's on-disk
        cells.bin must still hold at least as many rows as the composition
        recorded (`atlas.section_on_disk_count`), because `compose_cells`
        silently clamps a shrunk shard and a stored selection must not be
        replayed against fewer, differently-positioned cells than it was
        drawn over. None of this ever falls back to a default, newer or
        differently-ordered composition — the STORED one is what gets used,
        or the selection is refused with a reason the model is shown.
        """
        path = os.path.join(self.run_dir, "selection.json")
        bin_path = os.path.join(self.run_dir, "selection.bin")

        def clear():
            # A stale file that survives here is honoured by the NEXT
            # subset="selected" and by agent_kit.selection() — a selection
            # the user cleared, silently re-applied. os.remove needs
            # directory permission; when that is what failed (a run
            # directory made read-only mid-session), overwriting the file
            # needs only file permission, and JSON `null` reads back as "no
            # selection" to both consumers.
            try:
                os.remove(bin_path)
            except OSError:
                pass
            try:
                os.remove(path)
                return
            except FileNotFoundError:
                return
            except OSError:
                pass
            try:
                with open(path, "w", encoding="utf-8") as fh:
                    fh.write("null")
            except OSError:
                pass
            if os.path.exists(path):
                try:
                    with open(path, "r", encoding="utf-8") as fh:
                        still = fh.read(8).strip() != "null"
                except OSError:
                    still = True
                if still:
                    self.emit("status", state="policy",
                              text="A previous selection could not be removed "
                                   "from the session and may still be applied "
                                   "by subset=\"selected\".")

        sel = context.get("selection")
        if sel is None:
            clear()
            return None
        reason = None
        dataset = str(context.get("dataset") or "")
        indices = None
        is_atlas = False
        atlas_record = None
        if not isinstance(sel, dict):
            reason = "it is not an object"
        elif not dataset:
            # Indices are row positions; without the dataset they index,
            # they cannot be applied to anything truthfully.
            reason = "it names no dataset"
        elif not isinstance(sel.get("indices"), list):
            reason = "it has no `indices` array"
        elif any(isinstance(i, bool) or not isinstance(i, int)
                 for i in sel["indices"]):
            reason = "`indices` must be integers"
        elif sel.get("source") not in ("lasso", "slab"):
            reason = "`source` must be 'lasso' or 'slab'"
        else:
            indices = list(sel["indices"])
            is_atlas = _is_atlas(dataset)
            if is_atlas:
                atlas_record, reason = _bind_atlas_selection(dataset, sel, vc)
        section_filter = None
        if reason is None:
            # `n` is validated but not used: the index list is the truth and
            # the browser's count is a convenience beside it. A non-integer
            # in either slot is a malformed message, not something to coerce
            # into a section it did not name.
            try:
                sf = sel.get("section_filter")
                if sf is not None:
                    if isinstance(sf, bool):
                        raise TypeError
                    section_filter = int(sf)
                raw_n = sel.get("n")
                if raw_n is not None and (isinstance(raw_n, bool) or int(raw_n) < 0):
                    raise TypeError
            except (TypeError, ValueError):
                reason = "`n` and `section_filter` must be integers"
        if reason is None and not indices:
            # No cells is no selection; the browser never sends this, and a
            # zero-length subset handed to a tool NaNs every cell.
            clear()
            return None
        if reason is not None:
            clear()
            # state="policy" because it is the one status state the panel
            # renders as a visible note (assistant.js _applyStatus); the
            # others only update the state word.
            self.emit("status", state="policy",
                      text=f"The selection sent with this message was ignored: "
                           f"{reason}. The answer covers the whole dataset.")
            return None
        record = {"dataset": dataset, "n": len(indices), "source": sel["source"],
                  "section_filter": section_filter, "ts": round(time.time(), 3)}
        tmp = f"{path}.{uuid.uuid4().hex[:8]}.tmp"
        bin_tmp = f"{bin_path}.{uuid.uuid4().hex[:8]}.tmp"
        try:
            if is_atlas:
                # Compact/binary, not millions of ints as JSON: a slab on a
                # multi-million-cell atlas can be hundreds of thousands of
                # int64s, and selection.json stays a few hundred bytes either
                # way.
                import numpy as np
                np.asarray(indices, dtype="<i8").tofile(bin_tmp)
                os.replace(bin_tmp, bin_path)
                record["atlas"] = atlas_record
                record["indices_file"] = "selection.bin"
                record["indices_dtype"] = "<i8"
            else:
                record["indices"] = indices
                try:
                    os.remove(bin_path)     # a dataset switch from atlas to flat
                except OSError:
                    pass
            with open(tmp, "w", encoding="utf-8") as fh:
                json.dump(record, fh)
            os.replace(tmp, path)
        except OSError as exc:
            for p in (tmp, bin_tmp):
                try:
                    os.remove(p)
                except OSError:
                    pass
            clear()
            self.emit("status", state="policy",
                      text=f"The selection could not be saved for the assistant "
                           f"({exc}); the answer covers the whole dataset.")
            return None
        out = {"n": len(indices), "source": sel["source"],
               "section_filter": section_filter}
        if atlas_record is not None:
            out["atlas"] = atlas_record
        return out

    async def _drain(self):
        """Turn the runtime's events into the notebook's, until the turn ends.

        The loop is the whole of it: a runtime yields `(kind, fields)` in
        the vocabulary of `backend.agent_events`, and `emit` validates and
        records. Which vendor produced them, and what their messages looked
        like before translation, is not visible from here — that is the point
        of the split, and it is what lets every runtime share the turn
        machinery below instead of each writing its own.
        """
        runtime = self._runtime
        try:
            async for kind, fields in runtime.stream():
                if kind == "tool":
                    fields = self._classify_tool(fields)
                self.emit(kind, **fields)
            # A reopened conversation that finished a turn has proved itself.
            self._unproven_resume = False
        except asyncio.CancelledError:
            raise
        except agent_events.InvalidEvent as exc:
            # An event the vocabulary refused. The turn ends here — controlled,
            # with one valid record of why — rather than continuing to consume
            # a stream whose translation is already known to be wrong. The
            # `finally` below clears `running` and emits the idle status, so
            # the panel closes the entry exactly as it does for a crash.
            self.note_invalid_event(exc)
        except Exception as exc:                                # noqa: BLE001
            from backend.agent_tools import format_exception
            self.emit("error", text=format_exception(exc))
            # A transport-level failure (a frame the reader could not decode, a
            # subprocess that died) leaves the connection permanently unusable
            # — every later send would fail the same way. Drop it so the next
            # message starts a new one instead of failing forever; that one
            # continues the conversation (see `start`), and its note says how.
            # Only the CLASSIFICATION is the runtime's; what to do about it is
            # this app's, and it is the same answer for every vendor.
            if runtime is not None and runtime.is_fatal(exc):
                # A conversation that was reopened and could not finish one
                # turn is not reopened again: the next runtime starts a new
                # one and is given the record instead.
                if self._unproven_resume:
                    self._failed_conversation = self.conversation
                try:
                    await self.close()
                except Exception:                               # noqa: BLE001
                    pass
                self._runtime = None
                self.emit("error", text="The assistant process stopped. "
                                        "Your next message starts it again and "
                                        "continues this conversation.")
        finally:
            self.running = False
            # The runtime may name its conversation only once a turn has run.
            if runtime is not None:
                self._keep_conversation(runtime)
            self.emit("status", state="idle", text="")

    def _classify_tool(self, fields: dict) -> dict:
        """Shorten a tool name for display, and mark it from the POLICY.

        A runtime reports the call by its own full name. Two things are added
        here and nowhere else: the display name, and `effectful` — "would this
        have been asked about on Ask?" — which comes from
        `agent_policy.is_effectful` and not from the runtime's opinion of its
        own command. Overwriting rather than defaulting is the point: a
        provider cannot mark a shell command harmless, because whatever it
        sends is replaced.
        """
        name = str(fields.get("name") or "")
        return {**fields, "name": _short(name), "effectful": is_effectful(name)}

    async def interrupt(self):
        # DENY every outstanding approval first, exactly as `close()` does.
        # Two things go wrong without this. The safety one: press Stop while
        # an approval bar is up, then press Allow — `resolve_permission` would
        # find a live future and the backend would return
        # `PermissionResultAllow` for a turn the user had explicitly stopped.
        # The mechanical one: the CLI is BLOCKED inside that unanswered
        # `can_use_tool`, so the pump cannot drain and the shielded wait below
        # would burn its full timeout before cancelling.
        for fut in list(self._pending.values()):
            if not fut.done():
                fut.set_result(("deny", "The turn was stopped."))
        self._pending.clear()
        for fut in list(self._viewer_actions.values()):
            if not fut.done():
                fut.set_result((False, "The turn was stopped.", None))
        self._viewer_actions.clear()
        # A tool the turn is running stops with it: a run has no time limit,
        # and the vendor's interrupt never reaches a process the server started.
        self.cancel_plugin_runs()
        # Captured before anything can replace it: the runtime this Stop is
        # about is the one that was running when Stop was pressed.
        runtime = self._runtime
        # ASKED NOW, ACTED ON LATER. Whether this Stop has to throw the runtime
        # away depends on what was running AT THE MOMENT STOP WAS PRESSED, and
        # the wait below is exactly when the event that changes that answer —
        # the command's `item/completed` — arrives. Asking after the drain
        # would discard a runtime for a command that had already finished on
        # its own, which costs the model's memory for nothing.
        #
        # Nothing between here and the capture awaits, so the pump cannot run
        # in the gap: the loop is single-threaded and this is atomic.
        decide = getattr(runtime, "should_discard_after_interrupt", None)
        discard = bool(decide()) if callable(decide) else False
        if self._runtime is not None and self.running:
            try:
                await self._runtime.interrupt()
                self.emit("status", state="idle", text="Stopped.")
            except Exception as exc:                            # noqa: BLE001
                self.emit("error", text=f"Could not interrupt: {exc}")
        # WAIT for the pump before declaring the session idle. `running` is
        # owned by `_drain`'s finally clause; clearing it here while the pump is
        # still draining means the next send() passes its guard and starts a
        # SECOND drain over the same client, and then the first one's finally
        # clause flips `running` off in the middle of that new turn. Shielded so
        # this wait does not cancel the pump, and cancelled outright if it will
        # not settle — an orphan task that later clears somebody else's flag is
        # worse than a lost tail of one interrupted turn.
        pump = self._pump
        if pump is not None and not pump.done():
            try:
                await asyncio.wait_for(asyncio.shield(pump), 10)
            except asyncio.TimeoutError:
                pump.cancel()
                try:
                    await pump
                except asyncio.CancelledError:
                    pass
                except Exception:                               # noqa: BLE001
                    pass
            except Exception:                                   # noqa: BLE001
                pass
        self.running = False
        # AFTER the pump, never before: the pump is what emits this turn's
        # `done`, and closing the runtime under it would cancel the task
        # mid-drain and lose the receipt the user just asked for. The DECISION
        # was taken before the wait, for the reason given there.
        if discard:
            await self._discard_runtime(runtime)


def _is_atlas(dataset: str) -> bool:
    """Is `dataset` (a name under DATASETS_DIR) a sharded atlas? False when
    unknown or unreadable — the caller then treats the selection as an
    ordinary one and the dataset-name check downstream refuses the rest."""
    try:
        with open(os.path.join(DATASETS_DIR, dataset, "meta.json"),
                  "r", encoding="utf-8") as fh:
            return bool(json.load(fh).get("atlas"))
    except (OSError, ValueError):
        return False


def _bind_atlas_selection(dataset: str, sel: dict, vc: dict | None):
    """Validate one atlas selection's composition claim. See the docstring on
    `Session._bind_selection`'s ATLAS SELECTIONS section for the full
    reasoning; this is the three checks it describes, in order.

    Returns `(atlas_record, None)` — the record to store alongside the
    selection — on success, or `(None, reason)` to refuse it. Never raises:
    a dataset whose meta.json cannot be read, or a composition entry naming a
    section this dataset does not have, is exactly the kind of mismatch this
    exists to catch, not an internal error.
    """
    raw = sel.get("atlas")
    if not isinstance(raw, dict):
        return None, ("selections on a multi-section atlas need composition "
                      "details (composition, composition_version, "
                      "fingerprint); none were sent")
    try:
        comp = view_context.validate_composition_list(raw.get("composition"))
    except ValueError:
        comp = None
    version = raw.get("composition_version")
    fp = raw.get("fingerprint")
    if comp is None or isinstance(version, bool) or not isinstance(version, int) \
            or not isinstance(fp, str) or not fp.startswith("sha256:"):
        return None, "the atlas selection's composition details are malformed"
    # Check 1: the SAME message's view_context must show the SAME composition
    # version. The browser builds both from one snapshot of ATLAS at send
    # time, so if they disagree the client is malformed or forged — either
    # way, not something to apply silently.
    vc_atlas = (vc or {}).get("atlas") or {}
    if not vc_atlas.get("active") or vc_atlas.get("composition_version") != version:
        return None, ("the view changed after this selection was drawn "
                      "(composition version mismatch) — re-select and send "
                      "again")
    from backend.atlas import fingerprint_composition, section_on_disk_count
    # Check 2: the fingerprint recomputed from the selection's OWN composition
    # must match what it claims. Not a signature — a client controls both
    # halves — but it catches accidental corruption/truncation in transit,
    # and it is the one hash both this method and view_context.atlas compare
    # against, so the two can never silently drift apart in what "the same
    # composition" means.
    if fingerprint_composition(dataset, version, comp) != fp:
        return None, ("the selection's composition fingerprint does not "
                      "match its own composition data — it was not applied")
    # Check 3: every section this composition names must still hold at least
    # as many rows on disk as it recorded. `atlas.compose_cells` silently
    # clamps a shrunk shard to whatever remains — replaying a stored
    # selection against that would paint index i onto a DIFFERENT cell than
    # the one the user lassoed, with no error anywhere to say so.
    dataset_dir = os.path.join(DATASETS_DIR, dataset)
    try:
        with open(os.path.join(dataset_dir, "meta.json"), "r", encoding="utf-8") as fh:
            meta = json.load(fh)
        for entry in comp:
            on_disk = section_on_disk_count(dataset_dir, meta, entry["section_id"])
            if on_disk < entry["count"]:
                return None, (f"section {entry['section_id']!r} has fewer "
                              "cells on disk than when this selection was "
                              "drawn — re-select and send again")
    except (OSError, ValueError, KeyError):
        return None, "the atlas's on-disk sections could not be verified"
    record = {"composition": comp, "composition_version": version, "fingerprint": fp}
    # The selection's outline (POLYGON.selectionGeometry, viewer coordinates),
    # when it is one 2D shape: agent_tools._turn_scope adds the cells inside it
    # that the browser's level of detail does not draw.
    if raw.get("geometry") is not None:
        try:
            points = plugins._outline_points(raw["geometry"])
        except ValueError:
            return None, "the atlas selection's outline is malformed"
        record["geometry"] = {"kind": "polygon", "points": points.tolist()}
    return record, None


def _short(name: str) -> str:
    return name.split("__")[-1] if name.startswith("mcp__") else name


# ---------------------------------------------------------------------------
# Public API used by serve.py
# ---------------------------------------------------------------------------

def status(force: bool = False) -> dict:
    """What the panel needs to decide whether it can be used, and by whom.

    SCHEMA. `sdk`, `sdk_reason` and `auth` MIRROR the active provider, for
    the consumers that read them. New code reads `providers`.

        {
          "active":   "claude",              which provider a new session uses
          "providers": [
            {"id": "claude", "label": "Claude Code",
             "available": bool,              the runtime is installed
             "reason":    str,               why not, when it is not
             "state":     "ready" | "logged_out" | "missing" | "error",
             "auth": {"logged_in": bool, "label": str, "hint": str, ...}}
          ],
          "sdk": bool, "sdk_reason": str, "auth": {...}    # the mirror
        }

    `force` bypasses the probe cache — the gate's Retry button uses it, so
    "sign in, then press Retry" answers on the first press.
    """
    providers = agent_providers.statuses(force=force)
    by_id = {p["id"]: p for p in providers}
    default = by_id.get(agent_providers.DEFAULT_PROVIDER)
    # The one the panel opens on: one that can answer, else the default, unless
    # the default is not even installed and something else is. Then that one's
    # card is the useful first sight: its sign-in button, not somebody else's
    # install command.
    active = default if (default and default["state"] == "ready") else \
        next((p for p in providers if p["state"] == "ready"), None)
    if active is None:
        active = default if (default and default["state"] != "missing") else \
            next((p for p in providers if p["state"] in ("unknown", "logged_out")),
                 default or providers[0])
    return {
        "active": active["id"],
        "providers": providers,
        # ---- mirror of the active provider, see the docstring ----
        "sdk": active["available"],
        "sdk_reason": active["reason"],
        "auth": dict(active["auth"], available=active["available"],
                     reason=active["auth"].get("reason") or active["reason"]),
    }


def create_session(provider: str = None, model=None, effort=None) -> dict:
    spec = agent_providers.get(provider)          # KeyError names the choices
    probe = agent_providers.probe(spec.id)
    if not probe["available"]:
        raise RuntimeError(probe["reason"] or f"{spec.label} is not available.")
    settings = agent_providers.model_settings(spec.id, model, effort)
    _sweep()
    session_id = uuid.uuid4().hex[:12]
    session = Session(session_id, provider=spec.id, **settings)
    try:
        _call(session.start(), timeout=120)
    except Exception:
        _call(session.close(), timeout=30)
        raise
    with _LOCK:
        _SESSIONS[session_id] = session
    return _describe(session)


def _describe(session: Session) -> dict:
    """What the panel is told about a session it is about to show."""
    return {"session_id": session.id, "cursor": session.cursor,
            "allow_commands": session.allow_commands,
            "viewer_control": session.viewer_control,
            "running": session.running,
            "runtime_live": session.runtime_live,
            "provider": session.provider, "settings": dict(session.settings)}


#: One continuation at a time, so two tabs continuing the same notebook get
#: one session between them rather than two writers of one record.
_REOPEN_LOCK = threading.Lock()


def reopen_session(session_id: str) -> dict:
    """Continue a notebook: its live session, or a new one on its record.

    A live session is simply handed back. Otherwise a `Session` is made with
    the notebook's OWN id, on the runtime and settings its record names, and
    `revive=True`, so the record is appended to and the run directory —
    scripts, figures, the published panels' files — is the one it always had.
    No runtime starts here: the first message does that (`Session.send` →
    `start`), and that is when the runtime's conversation is reopened or,
    failing that, the record is carried into a new one.

    Raises KeyError for an id that names no notebook (or one with nothing in
    it to continue), RuntimeError when its runtime is not available here.
    """
    sid = str(session_id or "")
    with _LOCK:
        live = _SESSIONS.get(sid)
    if live is not None:
        live.touched = time.time()
        return _describe(live)
    summary = _notebook_summary(_record_path(sid))
    if summary is None or not summary["entries"]:
        raise KeyError("This notebook has nothing to continue.")
    # A record whose events name no runtime is continued on the default one:
    # continuing needs SOME runtime, and the new entries name the one that
    # answers them.
    spec = agent_providers.get(summary["provider"] or agent_providers.DEFAULT_PROVIDER)
    probe = agent_providers.probe(spec.id)
    if not probe["available"]:
        raise RuntimeError(f"This notebook runs on {spec.label}, which is not "
                           f"available here: {probe['reason'] or 'not installed.'}")
    recorded = summary["settings"] or {}
    settings = {"model": None, "effort": None}
    for model, effort in ((recorded.get("model"), recorded.get("effort")),
                          (recorded.get("model"), None)):
        try:
            settings = agent_providers.model_settings(spec.id, model, effort)
            break
        except ValueError:
            continue
    with _REOPEN_LOCK:
        with _LOCK:
            live = _SESSIONS.get(sid)
        if live is not None:
            return _describe(live)
        _sweep()
        session = Session(sid, provider=spec.id, revive=True, **settings)
        with _LOCK:
            _SESSIONS[sid] = session
    return _describe(session)


def _record_path(session_id: str) -> str:
    """`runs/<id>/events.jsonl`, contained the way `_poll_archived` contains
    it. Raises KeyError for anything that is not a notebook's record."""
    run_dir = _archived_run_dir(session_id)
    path = os.path.realpath(os.path.join(run_dir, "events.jsonl"))
    if not path.startswith(run_dir + os.sep) or not os.path.isfile(path):
        raise KeyError("No such assistant session — start a new one.")
    return path


def _notebook_summary(path: str):
    """What the notebook list shows for one record, read in one pass: its
    first question, how many entries, when it began and was last written,
    and the runtime and settings it names. None for an unreadable record."""
    title, entries, first_ts = "", 0, None
    provider, settings = None, {}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for line in fh:
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(ev, dict):
                    continue
                if first_ts is None and isinstance(ev.get("ts"), (int, float)):
                    first_ts = ev["ts"]
                if provider is None and isinstance(ev.get("p"), str):
                    provider = ev["p"]
                if not settings and isinstance(ev.get("settings"), dict):
                    settings = ev["settings"]
                if ev.get("t") == "user":
                    entries += 1
                    if not title:
                        title = _clip(ev.get("text"), 160)
        updated = os.path.getmtime(path)
    except OSError:
        return None
    return {"title": title, "entries": entries, "created": first_ts or updated,
            "updated": updated, "provider": provider, "settings": settings}


def list_notebooks(limit: int = 200) -> dict:
    """Every notebook with at least one question, most recently written first.

    `live` says whether a session holds it now (and `running` whether a turn
    is under way in it); every other one is continued with `reopen_session`.
    """
    out = []
    try:
        names = os.listdir(RUNS_DIR)
    except OSError:
        names = []
    for name in names:
        if not _SESSION_ID_RE.fullmatch(name):
            continue
        try:
            summary = _notebook_summary(_record_path(name))
        except KeyError:
            continue
        if summary is None or not summary["entries"]:
            continue
        with _LOCK:
            live = _SESSIONS.get(name)
        out.append({"id": name, **summary,
                    "live": live is not None,
                    "running": bool(live is not None and live.running)})
    out.sort(key=lambda n: n["updated"], reverse=True)
    return {"notebooks": out[:max(1, int(limit))]}


def save_screenshot(session_id: str, data: bytes) -> dict:
    """`Session.save_screenshot`, reached by session id. From an HTTP thread —
    see `serve.py`'s screenshot upload route. Raises KeyError for an unknown
    or closed session, the same refusal shape every other route in this
    module uses."""
    return get(session_id).save_screenshot(data)


def close_session(session_id: str) -> dict:
    """Give a session up NOW instead of at the six-hour sweep.

    `Session.close()` resolves the waiting approvals, cancels the pump,
    revokes the publish token and closes the runtime and with it the CLI
    subprocess. Without this route its only callers would be `_drain`'s own
    error path and `_expired()`, which will not touch a session until
    `SESSION_TTL_S` has passed — so a session the browser walked away from
    would keep a live child process, an open runtime and a VALID PUBLISH
    TOKEN for six hours: a key to a route whose notebook nobody can see any
    more.

    The panel walks away from a session in one situation it can be certain
    about: the user changed the runtime while the notebook was still empty, so
    the session created eagerly by `newSession`/`open` holds no record anyone
    has read. That is the caller this exists for.

    IDEMPOTENT, AND NEVER AN ERROR. Closing a session twice, or closing one the
    sweep already took, is not a fault worth reporting to a browser that has
    already moved on — `closed` says which of the two happened for anyone who
    wants to know. The only thing that would be a fault is declining to close a
    live one, which is why a running session is closed rather than refused:
    `close()` cancels its own pump, and "New means new" has to mean it.
    """
    with _LOCK:
        session = _SESSIONS.pop(str(session_id or ""), None)
    if session is None:
        return {"closed": False}
    _call(session.close(), timeout=30)
    return {"closed": True}


def get(session_id: str) -> Session:
    with _LOCK:
        session = _SESSIONS.get(session_id)
    if session is None:
        raise KeyError("No such assistant session — start a new one.")
    session.touched = time.time()
    return session


def send(session_id: str, text: str, context: dict = None) -> dict:
    session = get(session_id)
    if session.running:
        raise RuntimeError("The assistant is still working on the previous message.")
    _call(session.send(text, context), timeout=120)
    return {"cursor": session.cursor}


#: A live session id is uuid4().hex[:12] — see create_session. The archived
#: fallbacks below join a CLIENT-supplied id onto RUNS_DIR, so anything that
#: is not exactly that shape is refused before it touches the filesystem.
_SESSION_ID_RE = re.compile(r"[0-9a-f]{12}")


def _archived_run_dir(session_id: str) -> str:
    """The run directory of a session that is no longer in the table.

    Raises KeyError — the same error `get` raises — when the id is not a
    session id shape, or resolves outside RUNS_DIR, or has no directory.
    """
    sid = str(session_id or "")
    if not _SESSION_ID_RE.fullmatch(sid):
        raise KeyError("No such assistant session — start a new one.")
    root = os.path.realpath(RUNS_DIR)
    path = os.path.realpath(os.path.join(root, sid))
    if not (path.startswith(root + os.sep) and os.path.isdir(path)):
        raise KeyError("No such assistant session — start a new one.")
    return path


def _poll_archived(session_id: str, cursor: int) -> dict:
    """Serve a dead session's events from its events.jsonl record.

    This is what turns a browser reload — or a server restart — into a
    replay instead of a 410: the renderer is a pure function of the event
    stream, so handing the stream back rebuilds the notebook. `archived`
    tells the frontend the session cannot be sent to; a torn tail line
    (the server died mid-write) is skipped rather than fatal.
    """
    run_dir = _archived_run_dir(session_id)
    # realpath on the FILE too, exactly as artifact_path treats filenames: the
    # model can write into its own run directory without a prompt, and a
    # symlink named events.jsonl must not turn this route into an arbitrary
    # file read rendered into the notebook.
    path = os.path.realpath(os.path.join(run_dir, "events.jsonl"))
    if not path.startswith(run_dir + os.sep) or not os.path.isfile(path):
        raise KeyError("No such assistant session — start a new one.")
    cursor = max(0, int(cursor))
    events = []
    # Provenance is read from the WHOLE record, not from the slice after the
    # cursor. A caller polling the tail of a session that has just been swept
    # normally gets no events at all, and answering "no runtime, no model" to
    # that would let a routine poll erase what the notebook on screen was
    # actually answered by — the one thing this record exists to say.
    provider, settings = None, {}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            for line in fh:
                try:
                    ev = json.loads(line)
                    if not isinstance(ev, dict):
                        continue
                    keep = int(ev.get("i", -1)) >= cursor
                except (ValueError, TypeError):
                    continue          # a torn or corrupt line, never a 500
                # `None` for a record whose events carry no `p`, and `{}` for
                # one without `settings`: the panel shows nothing rather than
                # asserting provenance nobody wrote down.
                if provider is None and ev.get("p"):
                    provider = ev["p"]
                if not settings and isinstance(ev.get("settings"), dict):
                    settings = ev["settings"]
                if keep:
                    events.append(ev)
    except OSError:
        raise KeyError("No such assistant session — start a new one.")
    return {"events": events, "cursor": cursor + len(events),
            "running": False, "allow_commands": False, "viewer_control": "off",
            "archived": True, "provider": provider, "settings": settings}


def poll(session_id: str, cursor: int) -> dict:
    try:
        session = get(session_id)
    except KeyError:
        # Not live any more — but its record may be on disk (see emit).
        return _poll_archived(session_id, cursor)
    events = session.since(cursor)
    return {"events": events, "cursor": cursor + len(events),
            "running": session.running,
            "runtime_live": session.runtime_live,
            "allow_commands": session.allow_commands,
            "viewer_control": session.viewer_control,
            "provider": session.provider, "settings": dict(session.settings)}


def interrupt(session_id: str) -> dict:
    session = get(session_id)
    _call(session.interrupt(), timeout=30)
    return {"ok": True}


def set_allow_commands(session_id: str, allow: bool) -> dict:
    session = get(session_id)
    session.allow_commands = bool(allow)
    session.emit("status", state="policy",
                 text=("Commands run without asking."
                       if allow else "Every command needs approval."))
    return {"allow_commands": session.allow_commands}


def set_viewer_control(session_id: str, value: str) -> dict:
    from backend import agent_policy
    value = str(value or "").strip().lower()
    if value not in agent_policy.VIEWER_CONTROL_STATES:
        raise ValueError(f"viewer_control must be one of "
                         f"{', '.join(agent_policy.VIEWER_CONTROL_STATES)}; got {value!r}.")
    session = get(session_id)
    session.viewer_control = value
    text = {"off": "Autopilot is off — the assistant cannot change the viewer.",
           "ask": "Autopilot asks before every change to the viewer.",
           "allow": "Autopilot is set to Allow — the assistant may change the "
                    "viewer without asking, for this notebook."}[value]
    session.emit("status", state="policy", text=text)
    return {"viewer_control": session.viewer_control}


def answer_viewer_action(session_id: str, request_id: str, ok: bool, error: str = "",
                         detail: dict | None = None, view_context=None) -> dict:
    session = get(session_id)
    if ok and view_context is not None:
        # Before the answer is delivered, so the tool that asked, and every
        # tool after it in this turn, reads the view as it is now.
        session.refresh_view_context(view_context)
    live = session.resolve_viewer_action(request_id, ok, error, detail)
    return {"ok": live}


def answer_permission(session_id: str, request_id: str, allow: bool) -> dict:
    session = get(session_id)
    live = session.resolve_permission(request_id, allow)
    return {"ok": live}


def _authenticate_loopback(session_id: str, token: str) -> "Session":
    """The bearer check every loopback route shares. Raises KeyError for
    anything the caller must not be told apart from an unknown session — see
    `publish_from_tool`."""
    presented = str(token or "")
    with _LOCK:
        session = _SESSIONS.get(str(session_id or ""))
    # Constant-time, and only after a session was found; `compare_digest`
    # needs two strings, so a missing session compares against a random one of
    # its own so that the failure takes the same shape.
    expected = getattr(session, "publish_token", None) or secrets.token_urlsafe(32)
    if session is None or not session.publish_token or \
            not secrets.compare_digest(presented, expected):
        raise KeyError("No such assistant session — start a new one.")
    return session


def publish_from_tool(session_id: str, token: str, panel: dict,
                      request_id: str = "") -> dict:
    """The loopback route's whole backend. From an HTTP thread.

    Raises KeyError for anything the caller must not be told apart — an
    unknown session, a closed one, a wrong token — so a probe cannot use the
    difference to enumerate sessions. Everything else raises ValueError with a
    message the tool shows the model.
    """
    session = _authenticate_loopback(session_id, token)
    rid = str(request_id or "")
    if rid and rid in session._published:
        # A retry of a request that already landed. The same panel id comes
        # back; nothing is appended a second time.
        return {"id": session._published[rid], "duplicate": True}
    from backend.agent_tools import validate_panel
    validate_panel(panel, session)
    panel_id = _call(_publish_on_loop(session, panel), timeout=30)
    if rid:
        session._published[rid] = panel_id
    return {"id": panel_id, "duplicate": False}


def apply_viewer_action_from_tool(session_id: str, token: str, tool: str,
                                  args: dict, request_id: str = "",
                                  can_ask: bool = True) -> dict:
    """The viewer-action loopback route's whole backend. From an HTTP thread.

    Reached two ways: by Codex's `LoopbackPort` over the HTTP route, which
    presents the session's bearer, and by Antigravity's `UdsLoopbackPort`
    through `antigravity_cli._UdsLoopbackServer`, which verifies the caller
    and supplies the bearer itself (see that class's own docstring). Both
    converge on the same `Session.apply_viewer_action`, which is what keeps
    the Off/Ask/Allow decision itself in ONE place regardless of transport.

    Deduplicated by `request_id` exactly like `publish_from_tool`: a retried
    HTTP call (a flaky loopback connection, not a flaky user) must rejoin the
    first attempt's answer rather than ask the user a second time or apply
    the same camera move twice.
    """
    session = _authenticate_loopback(session_id, token)
    rid = str(request_id or "")
    if rid and rid in session._viewer_results:
        return dict(session._viewer_results[rid], duplicate=True)
    result = _call(session.apply_viewer_action(str(tool or ""), args or {},
                                               can_ask=bool(can_ask)),
                  timeout=Session.VIEWER_ACTION_TIMEOUT_S + PERMISSION_TIMEOUT_S + 30)
    if rid:
        session._viewer_results[rid] = result
    return dict(result, duplicate=False)


def _run_plugin_deduped(session, dataset_dir, plugin_id, params,
                        subset=None, section_filter=None, atlas_composition=None,
                        request_id=""):
    """`plugins.run_plugin`, run at most ONCE per request id, and cancellable.

    run_plugin is not idempotent: it starts a subprocess, and two of them are
    two of everything. A transport retry — the loopback client's, or a
    vendor's — must therefore JOIN the run already in flight rather than start
    a second, and wait for it as long as it takes.

    The entry is created while holding the lock and BEFORE the run starts, so
    the window a second caller could slip through does not exist. A failure is
    remembered too: replaying an exception is the same answer, and re-running
    a tool that just crashed is not.

    The request id is also the run's id, which `Session.cancel_plugin_runs`
    stops it by: a run has no time limit, so Stop and the end of the session
    are what end one that does not end by itself. A call without an id gets a
    fresh one, which no other call can share.
    """
    request_id = request_id or uuid.uuid4().hex
    with session._plugin_lock:
        entry = session._plugin_runs.get(request_id)
        mine = entry is None
        if mine:
            entry = {"event": threading.Event(), "result": None, "error": None}
            session._plugin_runs[request_id] = entry
    if not mine:
        entry["event"].wait()
        if entry["error"]:
            raise RuntimeError(entry["error"])
        return dict(entry["result"], duplicate=True)
    try:
        result = plugins.run_plugin(dataset_dir, plugin_id, params,
                                    subset=subset, section_filter=section_filter,
                                    atlas_composition=atlas_composition,
                                    run_id=request_id)
    except Exception as exc:                                    # noqa: BLE001
        entry["error"] = f"{type(exc).__name__}: {exc}"
        entry["event"].set()                # never leave a joiner waiting
        raise
    entry["result"] = result
    entry["event"].set()
    return result


def run_plugin_from_tool(session_id: str, token: str, payload: dict,
                         request_id: str = "") -> dict:
    """The run_plugin loopback route's whole backend. From an HTTP thread.

    Same authentication as `publish_from_tool`, and the same refusal shape:
    an unknown session, a closed one and a wrong token are one answer, so a
    probe cannot tell them apart.

    WHAT THIS DOES THAT PUBLISH DOES NOT, and why each is here rather than
    trusted from the caller:

      RE-DECIDES THE POLICY. The tool server already asked
      `agent_policy.decide` on its side. This asks again, on this side of the
      process boundary, because what arrives here is an HTTP request from a
      process the vendor started — the child's verdict is a claim, not a
      guarantee, and the whole reason that inner gate exists is that a
      vendor's reviewer must never be the only thing in front of these tools.

      RE-VALIDATES THE NAME AND THE ARGUMENTS. The dataset directory has to be
      inside DATASETS_DIR, the plugin id has to be one the registry actually
      holds, params must be an object, subset must be plain integers and
      section_filter an integer. A child that sends anything else is not a
      child this server recognises.

      RUNS IT HERE. That is the point of the route: the subprocess is born in
      this process, so session teardown does not detach it.

    On an HTTP thread, never the agent loop — `ThreadingMixIn` gives this
    request its own thread, and blocking it blocks nothing else. Putting a
    ten-minute subprocess on the agent loop would stop every session's pump,
    every approval and every interrupt for its duration.
    """
    presented = str(token or "")
    with _LOCK:
        session = _SESSIONS.get(str(session_id or ""))
    expected = getattr(session, "publish_token", None) or secrets.token_urlsafe(32)
    if session is None or not session.publish_token or \
            not secrets.compare_digest(presented, expected):
        raise KeyError("No such assistant session — start a new one.")

    payload = payload if isinstance(payload, dict) else {}
    plugin_id = str(payload.get("plugin_id") or "")
    dataset_dir = str(payload.get("dataset_dir") or "")
    params = payload.get("params")
    if not isinstance(params, dict):
        raise ValueError("`params` must be an object.")

    # The dataset, checked by ROUND-TRIPPING IT THROUGH THE TOOL LAYER'S OWN
    # RESOLVER rather than by a second rule of this route's own. `_dataset_dir`
    # is what turns a model-supplied name into a directory everywhere else in
    # this app, so asking it whether this path is one it would have produced is
    # both the strictest available check and the only one that cannot disagree
    # with the in-process path.
    #
    # Not `contained(dataset_dir, DATASETS_DIR)`: `contained` RESOLVES
    # SYMLINKS, `_dataset_dir` does not. A dataset symlinked into datasets/ —
    # the ordinary way to keep large data on another volume — would then be
    # accepted in-process and refused here with "No such dataset", exactly
    # the kind of one-sided rule this route must not have.
    #
    # The round trip still refuses everything it should: a path outside
    # datasets/, a traversal, and a nested directory all have a basename that
    # `_dataset_dir` either cannot find or resolves somewhere else.
    from backend.agent_tools import _dataset_dir
    try:
        resolved = _dataset_dir(os.path.basename(os.path.abspath(dataset_dir)))
    except (ValueError, FileNotFoundError):
        resolved = None
    if not dataset_dir or resolved != os.path.abspath(dataset_dir):
        raise ValueError("No such dataset.")
    dataset_dir = resolved

    # The plugin, by a name the registry actually holds. Checked before the
    # policy so an unknown id is answered as an unknown id.
    if plugin_id not in {p.get("id") for p in plugins.list_plugins()}:
        raise ValueError(f"No such tool {plugin_id!r}.")

    subset = payload.get("subset")
    if subset is not None:
        if not isinstance(subset, list) or any(isinstance(i, bool) for i in subset):
            raise ValueError("`subset` must be an array of integers.")
        try:
            subset = [int(i) for i in subset]
        except (TypeError, ValueError):
            raise ValueError("`subset` must be an array of integers.")
    section_filter = payload.get("section_filter")
    if section_filter is not None:
        try:
            section_filter = int(section_filter)
        except (TypeError, ValueError):
            raise ValueError("`section_filter` must be an integer.")

    # Same re-validation rule as subset/section_filter above, and for the
    # same reason: what the child claims is a claim, not a guarantee. Shape
    # only — the composition is the full-detail one `agent_tools._turn_scope`
    # built from this turn's own view_context or bound selection (whose atlas
    # SECURITY checks, fingerprint, version and on-disk size, ran in-process
    # inside `_resolve_atlas_selection`); the tool server never lets a model
    # invent one — see `agent_tools.run_plugin`.
    atlas_composition = payload.get("atlas_composition")
    if atlas_composition is not None:
        try:
            atlas_composition = view_context.validate_composition_list(atlas_composition)
        except ValueError:
            raise ValueError("`atlas_composition` is malformed.")

    from backend.agent_mcp_stdio import QUALIFIED
    if decide(QUALIFIED.format("run_plugin"),
              {"dataset": dataset_dir, "plugin_id": plugin_id},
              run_dir=session.run_dir, allow_commands=False) != ALLOW:
        raise ValueError(
            "PointillViz's own policy requires a user decision for this call, "
            "and this route has no way to ask for one. Nothing was executed.")

    result = _run_plugin_deduped(session, dataset_dir, plugin_id, params,
                                 subset=subset, section_filter=section_filter,
                                 atlas_composition=atlas_composition,
                                 request_id=str(request_id or ""))
    return {"result": result}


async def _publish_on_loop(session, panel):
    """`Session.publish` on the agent loop, where the event list is owned."""
    return session.publish(panel)


def artifact_path(session_id: str, filename: str) -> str:
    """Resolve a published figure to a path, refusing anything outside the run.

    `filename` comes off a URL, so it gets the same treatment `serve.py` gives
    dataset paths: join, resolve, then prove the result is still inside. The
    resolution follows symlinks (see `contained`) — without that, a link the
    model dropped in the run directory turns this route into arbitrary file
    read over HTTP.

    A session gone from the table still resolves against its run directory on
    disk (same id validation and containment as `_poll_archived`), so a
    replayed notebook's figures render instead of 404ing — the exact failure
    ASSISTANT.md's durability section describes.
    """
    try:
        run_dir = os.path.realpath(get(session_id).run_dir)
    except KeyError:
        run_dir = os.path.realpath(_archived_run_dir(session_id))
    path = os.path.realpath(os.path.join(run_dir, filename))
    if not path.startswith(run_dir + os.sep):
        raise KeyError("Not an artifact of this session.")
    if not os.path.isfile(path):
        raise KeyError("No such artifact.")
    return path


def _expired() -> list:
    """Sessions past their TTL, removed from the table under the lock.

    Returned rather than closed here, because which side of the loop boundary
    the caller is on decides how `close()` has to be awaited — and holding a
    threading lock across that hop is how deadlocks get written.
    """
    now = time.time()
    with _LOCK:
        stale = [sid for sid, s in _SESSIONS.items()
                 if now - s.touched > SESSION_TTL_S and not s.running]
        return [_SESSIONS.pop(sid) for sid in stale]


def _sweep() -> None:
    """Close idle sessions. From a SERVER thread — see `_sweep_forever`."""
    for session in _expired():
        try:
            _call(session.close(), timeout=30)
        except Exception:                                       # noqa: BLE001
            # A session we already stopped tracking failing to shut down
            # cleanly is not a reason to fail the new one being created.
            pass


async def _sweep_forever() -> None:
    """The same sweep, on a timer, on the agent loop. Started by `_loop`.

    Reached only from `create_session`, `_sweep` would miss the one case it
    exists for: a user opens the panel, asks a question, closes the tab, and
    nobody else ever starts a session. Nothing runs, so nothing sweeps, and
    that CLI subprocess lives until the server is restarted. ASSISTANT.md
    promises a six-hour sweep; a timer is what makes that true rather than
    conditional on somebody else showing up.

    It awaits `close()` directly instead of going through `_call`: this
    coroutine IS on the agent loop, and `_call` would block that loop waiting
    on a future only that same loop can complete.
    """
    while True:
        await asyncio.sleep(SWEEP_INTERVAL_S)
        for session in _expired():
            try:
                await session.close()
            except Exception:                                   # noqa: BLE001
                pass
