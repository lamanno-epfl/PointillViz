# The Assistant — Claude Code, ChatGPT Codex or Google Antigravity inside PointillViz

A proof of concept. It puts a real agent session behind a panel in the viewer:
you ask a question in the browser, it writes and runs its own analysis against
your converted datasets, and it publishes figures and notes into a numbered
notebook you can read, cite and export.

**Three runtimes, one notebook.** Claude Code, ChatGPT Codex and Google
Antigravity are all supported and you pick between them in the panel. They
see the same PointillViz tools, publish the same kinds of panel, write the
same event record and replay the same way. Where they differ, the difference
is theirs and is named in this file rather than smoothed over.

It uses **your own account with whichever CLI you already have**, not an API
key. You sign in once, with the button on the panel's card or in a terminal,
and after that you never need to again.

**PointillViz never asks for, receives or stores a password, an API key or an
OAuth token.** Every sign-in belongs to the vendor's own CLI and lives in that
CLI's own configuration — `~/.claude/`, `~/.codex/` or `~/.gemini/`. All this app does is
ask each CLI, read-only, whether somebody is signed in and by what KIND of
credential, and show that. Nothing is inferred from the shape or contents of a
token, and no credential file is ever read.

---

## Start it

You need **at least one** of the two runtimes. Install and sign in to either,
or both — the panel offers whichever it finds.

**1a. Claude Code.**

```bash
pip install claude-agent-sdk
claude auth login
```

The package bundles its own Claude Code binary, so Node is not required. The
sign-in opens your browser, you approve, and the CLI stores the credential in
`~/.claude/`. Any Claude plan works.

**1b. ChatGPT Codex.**

```bash
codex login
```

Codex ships with the ChatGPT desktop app, so if you have that you already have
the CLI even without one on `PATH`. An OpenAI API key you configured for Codex
OUTSIDE PointillViz works too — the panel reports whichever mode the CLI says
is in use, `subscription` or `api_key`, and calls it `unknown` rather than
guessing when it sees something new.

Either way this is the only terminal step. The panel detects the result and
tells you, per runtime, whether it is installed and whether anybody is signed
in.

You can also skip the terminal: a signed-out runtime's card has a **Sign in**
button that starts the same command on this computer, which opens the vendor's
page in your browser, and the card goes away once the runtime reports you signed
in. The card only ever shows that command's sign-in link. It has no field and
writes nothing to the command, so a sign-in that ends in "paste this code" (often
the case on a remote machine) belongs in a terminal, and the card gives you the
command for it. Antigravity's sign-in is read from `agy models`, which asks
Google's servers. When that check cannot be completed (no network, say) its
card does not block the panel, and it goes when you press **I'm signed in** or a
question is answered.

**2. Start the server,** the usual way: `pixi run serve`.

**3. Open the viewer and click Assistant**, bottom right — or press
**Cmd/Ctrl+J** from anywhere. The button is always there, and the panel says what
is missing, if anything: a runtime to install, or a sign-in.

---

## Choosing a runtime

The **Agent** pill in the composer names the runtime the notebook is on, and
opens a popover holding the picker. It lists every runtime the server
registered, and **only a signed-in, installed one can be chosen**. The others
are listed and disabled, carrying what the provider said about ITSELF — its own
reason and its own sign-in command — never a sentence composed here. A stored
choice that has since gone unusable gates the panel and explains itself; the
pill survives that gate, because it is the way out of it.

That survival is a deliberate exception and it is worth knowing about. Being
gated hides the notebook body, the approval bar and everything in the composer
EXCEPT the Agent pill — because the one case that matters is "you picked Codex
and Codex is signed out", where the picker is simultaneously the cause of the
gate and the only cure for it. The pill turns amber when the runtime it names
is not usable.

**A notebook belongs to one runtime.** The choice is fixed for the life of a
notebook and the picker locks as soon as the notebook has an entry — a record
whose questions were answered by different models, with nothing saying which,
is not a record. **New** starts a fresh notebook on the currently chosen
runtime, and switching the picker while a notebook is still empty simply
remakes the session on the other one. Either way the session that is left
behind is handed back to the server rather than merely forgotten, so its CLI
subprocess goes with it.

Every event carries the runtime that produced it, so a replayed notebook says
who answered it. The account shown beside the picker is the one ANSWERING the
notebook on screen, not the one a new notebook would use.

---

## Choosing a model and a thinking effort

Behind the **Agent** pill in the composer, alongside the runtime picker, sit
**Model** and **Thinking effort**, with a **Refresh**. Both are optional —
leave them on *Runtime default* and the session runs on the runtime's own
defaults, with no key on the wire.

Runtime, model and effort share one popover because they are one decision: an
effort level is a property of a model, and a model is a property of a runtime.

**The lists are the runtime's own, read from the runtime.** Nothing here is a
hardcoded table of model names, because such a table is wrong the week after it
is written and wrong in a way nobody notices: it goes on offering a model that
was retired and hiding one that shipped. `GET /api/agent/models?provider=…`
asks the installed runtime what it has:

| Runtime | Asked how |
|---|---|
| Claude Code | `ClaudeSDKClient.get_server_info()` — the model catalog the CLI already sends at session initialization. Read in a throwaway temp dir with no tools, no MCP servers and no session persistence, and **no user turn**, so it costs nothing and writes nothing |
| ChatGPT Codex | `model/list` on `codex app-server`, paginated, `includeHidden: false`. No thread is started, so it too runs no inference |
| Google Antigravity | `agy models`, one `id<TAB>label` per line, and `agy -p /effort --output-format json` for the efforts of the model `agy` runs when none is named. Neither starts a conversation |

Each entry carries its id, the runtime's own display name and description, and
**the effort levels that model supports** — which is not one global list.
`gpt-5.4-mini` stops at `xhigh`; `gpt-6-astra` goes to `ultra`; Claude's models
top out at `max`. So the effort control is rebuilt from the selected model
rather than offered as a fixed set, and a model that exposes no effort setting
at all disables the control and says so instead of offering levels that would
be refused.

**On Antigravity a model's effort is part of its id.** `agy` lists
`…-low`, `…-medium` and `…-high` as separate models and refuses a model
together with a different effort. So each listed model has no effort of its own
to choose, and the pair is refused before a session exists. *Runtime default*
does take an effort: `--effort` alone moves `agy`'s default model to that
level, and the levels offered there are that model's own.

Two places where the obvious implementation says something untrue, and does
not:

* **A vendor catalog's default is not this installation's default.** Codex's
  `model/list` reports what OpenAI ships; `~/.codex/config.toml` is what this
  machine actually runs when PointillViz sends no model. The two can disagree:
  the catalog may give the default model's effort as `low` while the config
  says `high`, and a thread started with no model then runs at `high`. So
  `config/read` is asked as well, and its answer wins where it exists —
  otherwise the untouched control would be labelled *Default (low)* for a turn
  that is going to run at `high`.
* **The SDK's `Literal` is a table, not an answer.** It would be easy to
  intersect the CLI's `supportedEffortLevels` with the values typed on
  `ClaudeAgentOptions.effort`. That Literal is a copy of the CLI's enum inside
  a pip package, so a stale install would silently delete a level the CLI
  supports and accepts — and the panel would report the loss as a fact about
  the *model*. The runtime's own answer is taken as the answer; the annotation
  is consulted only where the CLI declined to enumerate at all.

**Discovery is deliberately not part of the status probe.** `probe()` runs
every time the panel opens, and it is bounded and cheap on purpose; starting
two SDKs to render a launcher nobody has clicked would not be. The catalog is
fetched when the row is first drawn for a ready runtime and cached for five
minutes per provider on the server. Concurrent reads are **coalesced** — a
read spawns a CLI process, so the first caller claims it and the rest take its
answer, `force` included, since a forced read already in flight is the fresh
answer a second **Refresh** is asking for. A cache hit never waits behind one.

A **failure** is an error dict the panel renders and can retry, cached for ten
seconds rather than not at all: `model_settings` calls this from the
session-creation path, so a provider that fails *slowly* — installed and
signed in, but its model list never answering — would otherwise make every
new session pay the full timeout again, one click at a time. Ten seconds is
the same bargain `PROBE_CACHE_S` makes, and **Refresh** still bypasses it. When
discovery fails the row says so and stays usable: defaults keep running,
*Other model…* takes a literal id, and the effort control stays **open** so a
remembered level can still be cleared — greying it out while still sending it
would leave the panel no way out of its own state.

**Other model…** is the escape hatch for anything the catalog does not list —
a version-pinned id, a `[1m]` variant, a model that shipped this morning. It is
sent verbatim, and it is the reason the model field is validated as a *shape*
(`[A-Za-z0-9][A-Za-z0-9._:/\[\]-]{0,199}`) rather than against the catalog: a
whitelist here would be exactly the stale table the whole mechanism exists to
avoid. What the shape rule does buy is that a value with a space or
a leading `-` cannot reach a runtime that puts it on a command line.

**Effort, unlike the model, is validated against the catalog**, because it is a
closed vocabulary that the runtime itself enumerates per model. `max` on
`gpt-5.4-mini` is refused with a 400 and a sentence, before a session is
allocated or a subprocess is spawned:

```
POST /api/agent/session  {"provider":"codex","model":"gpt-5.4-mini","effort":"max"}
400  {"error": "Thinking effort 'max' is not supported for this model."}
```

**A notebook is nailed to its model and its effort, exactly as it is to its
runtime**, and for the same reason: a record whose entries were answered at
different depths by different models, with nothing saying which, is not a
record. The controls lock the moment the notebook has an entry, and they then
show **what the record says**, not what this browser has saved as a preference.
Changing either on an empty notebook replaces the session — the abandoned one
is handed back to the server, so its subprocess goes with it — and **New**
starts a fresh notebook on whatever is currently chosen.

The choice is stamped on **every event**, beside the provider, and comes back
out of `poll()` for a live session and out of `events.jsonl` for an archived
one. `settings` is in `agent_events.RESERVED`, so a model cannot forge it into
a notebook's own record. For a record whose events carry no `settings` key,
`_poll_archived` answers `{}`, which the panel draws as *Runtime default*. What
it must never do is fall through to the preferences saved in THIS browser,
which say nothing about a record written on another one.

Preferences are remembered per runtime in the browser's `STORE`, so switching
Claude → Codex → Claude does not silently carry a Codex model over. They are a
starting point for the NEXT notebook, never a claim about an existing one — and
they are **reconciled against the catalog before they are sent**. A remembered
effort that the chosen model no longer offers is dropped, shown as dropped, and
not sent; a remembered effort that merely *cannot be checked* — because the
catalog failed to load, or because the model is a pinned id nothing lists — is
kept and passed on for the runtime to judge. The difference matters: the first
is something the runtime told us, the second is something nobody knows.

---

## What it can do

Ask in plain language. It can:

- **Read any converted dataset** through the same accessor the community tools
  use — coordinates, genes, cell types, categorical and continuous columns, a
  cached k-NN graph.
- **Run the installed community tools.** It sees the `plugins/` folder with
  every tool's full parameter schema, and is told to prefer a validated tool
  over reimplementing one.
- **Write and run its own analysis** when no tool fits. This is the point: it is
  a coding agent, not a menu. It writes a Python script, runs it, looks at the
  figure it produced, and fixes it if it came out wrong.
- **Publish results** into the notebook as figures, markdown, tables or metric
  tiles.

- **Read what you already computed.** The Analysis Ledger (`list_analyses`
  / `read_analysis`) indexes every result the app cached on disk — DE runs,
  Moran rankings and hotspot maps, colocalization, communities,
  Cell Communication (ligand-receptor) — so it quotes the numbers you saw in
  the tab instead of recomputing them differently.
- **Use the app's own statistics.** `agent_kit.wilcoxon` is Genes ›
  Analysis's differential expression (per cell, or with sections as
  replicates; `summary["test"]` says which) and `agent_kit.moran_genes` the
  Spatial Patterns ranking, same caches and same sign convention; the prompt
  tells it never to hand-roll a second one.
- **See your lasso — on a single-file dataset or a sharded atlas.** A
  selection travels with each message; `run_plugin(subset="selected")` and
  `agent_kit.selection()` read it. On an atlas, the selection carries its
  exact composition (section order, LOD, offsets), a fingerprint and, when it
  is one 2D shape, its outline; the backend refuses it — with a plain-language
  reason — rather than silently reapplying it to a different composition. See
  *Atlas selections* below.
- **See what the viewer is showing.** Every message carries a compact,
  human-readable summary of the camera, geometry mode, active tab, paint
  layer, active gene, panel states and (on an atlas) the loaded composition —
  see *View-awareness* below. `get_view_context` returns the full structured
  object when a detail the summary line omits actually matters.
- **See a screenshot, when you attach one.** Press the `@` disc in the
  composer before sending to include a capture of the current canvas, which
  reaches only a provider that supports image input (see *View-awareness*).
- **Look at the view itself.** `capture_view` returns a picture of the Cell
  View as it is now (1280x800, or 640x400 for fewer tokens): the shape of the
  tissue, its patterns, and whether a viewer change it made looks right. It
  changes nothing, so it runs under any Autopilot setting; each capture
  shows in the notebook as a VIEW line.
- **Know where things are.** `tissue_map` describes one section's layout
  with the same measurements in every tissue: a text map of the most common
  type per square, and per type its centre and extent, its patches, how
  clumped it is, whether it sits at the tissue edge, and what it touches.
  Distances are in units of the section's own cell spacing, so no rule is
  tuned to a tissue; the model names what it sees.
- **Answer a spatial question in one call.** `query_region` (what is in a
  circle, rectangle, polygon, around a cell type, or the selection),
  `neighbours_of` (what surrounds a type, against shuffled labels; its
  `target_cells_touching` is the Colocalization tab's k-NN number when the tab
  reads the same sections) and `compare_cells` (the Compare tab's Wilcoxon
  between any two groups of cells, e.g. one type inside a region against the
  same type elsewhere). `describe_dataset(genes=[...])` looks gene names up
  before a script uses them. See `backend/spatial_tools.py`. On an atlas each
  reads the sections the viewer shows, every cell of each, and says so in
  `scope`; without a view of the atlas, every section.

- **Publish figures linked to the Cell View.** Heatmaps, dot plots, bar
  charts, volcano-style scatters and 2D/3D spatial figures, and also plots
  the app does not have — composed from marks, or drawn with matplotlib and
  made clickable — whose elements the user can hover and click to spotlight
  cells or paint a gene in the main viewer — see *Interactive figures*.

- **Show you where.** With Autopilot on Ask or Allow it can move the
  camera (`set_viewer_camera`, or `focus_on` a cell type, category, section,
  box or the selection), show, hide or focus sections
  (`set_viewer_sections`), paint a layer the app has (`set_viewer_paint`) or
  a per-cell result it computed itself (`paint_values`, with a key), and
  select cells (`set_viewer_selection`). See *Autopilot* below.

### Try it with

```
What cell types are in <dataset>, and how are they arranged in space?
Which cell types sit next to each other more than chance would put them?
Compare total counts across sections and tell me if any section looks off.
```

---

## View-awareness

One shared, versioned schema (`backend/view_context.py`, mirrored exactly by
`frontend/js/viewContext.js`) — not a separate implementation per provider.
Claude Code, Codex and Antigravity all see the same fields, through the same
`get_view_context` tool, because all three consume the same
`agent_tools.build_tools()` registry.

**What is captured, every message, automatically.** `VIEW_CONTEXT.build()`
reads the browser's own live state — `VIEWER.viewState`/`rotation2D` (camera,
zoom, 2D rotation), `VIEWER.geometryMode`/`view3D`, `TABS.activeId`,
`VIEWER.paintTabId` + `VIEWER.describePaint()` (the human-readable paint
label every tab already knows how to produce), the active gene (a small
`activeGene()` hook on the Genes tab, the same pattern `paintDescription()`
uses), Expression Landscape state, section visibility/focus, every open
analysis panel's id and state (docked / floating / minimized / hidden — a
join of `PANEL_REGISTRY` × the DOM × the `.pv-panel-floating` class ×
`PANEL_RAIL`), and — on a sharded atlas — the exact loaded composition. It
never contains a function, a DOM node, or a large per-cell array; it is what
travels as JSON in the same POST body as `context.selection`.

**What reaches the model's PROMPT** is a single compact sentence (
`view_context.summarize()`) — dataset, zoom, active tab, paint description,
gene, a panel-state summary, an atlas-composition summary. Never the raw
camera numbers, never the panel array, never the atlas composition array,
never a screenshot's bytes. The **full structured object** is written to
`<run_dir>/view_context.json` and readable in full through the
`get_view_context` tool when a detail the summary omits (an exact panel id,
the full composition) actually matters.

**Validation.** Everything arriving from the browser is untrusted input:
`view_context.validate()` bounds every string and array, restricts a
section_id to a safe charset, and — like `Session._bind_selection` — drops
the WHOLE object on any structural violation rather than partially trusting
it. A schema-version mismatch (a stale cached frontend bundle) is dropped the
same way.

### Atlas selections

A lasso or slab on a sharded atlas is only bound together with the EXACT
composition it was drawn under — section order, per-section loaded count
(LOD), grid offsets, a composition version, and a fingerprint
(`backend/atlas.py::fingerprint_composition`, mirrored byte-for-byte by
`ATLAS.compositionFingerprint()` in the browser). `Session._bind_selection`
refuses the selection — with a plain-language reason the model is shown,
never a silently wrong analysis — unless ALL of:

1. the selection's `composition_version` matches the SAME message's own
   `view_context.atlas.composition_version` (the two halves of one message
   must agree on what was on screen);
2. a fingerprint recomputed from the selection's own stored composition
   matches what it claims (catches drift/corruption, not forgery — a client
   controls both halves, so this is an internal-consistency check, not a
   signature);
3. every section the composition names still holds at least as many cells on
   disk as it recorded (`backend/atlas.py::section_on_disk_count`) —
   `compose_cells` silently clamps a shrunk shard, which would otherwise
   paint index *i* onto a different cell than the one actually lassoed.

Nothing ever falls back to the default, a newer, or a differently-ordered
composition — the STORED one decides the cells, or the selection is refused.
`agent_kit.selection()` returns the indices with that composition, which they
are positions in. The Assistant's tools (`run_plugin`, the spatial tools) read
its sections, in its order, at full detail (`agent_tools._turn_scope`), the
indices moved to the same cells (`backend/atlas.py::loaded_to_full_indices`).
A selection that is one 2D shape also carries its outline
(`POLYGON.selectionGeometry()`, stored as `atlas.geometry` after
`plugins._outline_points` checks it; a malformed one refuses the selection):
drawn below full detail, it then holds every cell inside the outline, the
undrawn ones included (`plugins.full_detail_scope`). Large atlas selections are
stored binary (`<run_dir>/selection.bin`, raw `<i8` indices), never as millions
of JSON integers; `selection.json` carries only the composition, the
fingerprint, the outline, and a pointer to the binary file. The full-detail
composition rides through `run_plugin` → `SessionPort.start_plugin` →
`plugins.run_plugin` → the SDK's runner →
`pointillviz_tool.Dataset(..., composition=...)` — one extension point every
atlas-aware reader (`_load_cells_bin`, `_gene_index`) honours via
`meta["_composition"]`, the same one `serve.py`'s own atlas routes use.

`set_viewer_selection` (see "Selection control" below) reuses
`_bind_atlas_selection` for the WRITE direction — the assistant CREATING a
selection on a sharded atlas is validated by the identical three checks, not
a second implementation.

### Screenshots

Never sent automatically. Pressing the **`@` disc** in the composer arms the
NEXT message only — one-shot, cleared whether the capture succeeds or fails.
Capture uses the app's screenshot pipeline
(`SCREENSHOT._captureThumbnail640x400()`, `frontend/js/screenshot.js`),
which rejects a blank/cleared frame client-side. The PNG is uploaded
once, to `POST /api/agent/sessions/<id>/screenshot` (same-origin only, like
every `/api/agent/*` route), and validated AGAIN server-side
(`backend/screenshot_validate.py`): PNG magic bytes, exact 640×400
dimensions (or 1280×800, `capture_view`'s large size), and a real pixel
decode's blank/black rejection — not merely a
re-check of the browser's own gate. It is written under
`<run_dir>/screenshots/`, the session's own directory, with the same
realpath containment `agent.artifact_path` uses everywhere else. The
response is a REFERENCE — `{ref, width, height, captured_at}` — never bytes,
never a `data:` URL, and it never appears in `events.jsonl`.

`capture_view` is the other way in: the model asks for a picture itself.
The browser captures the same canvas the same way, uploads it through the
same route and validation, and the tool hands the PNG to the model as an
image block in its result. It runs under any Autopilot setting,
because it changes nothing the user sees (`agent_policy.VIEWER_READ_ACTIONS`);
each capture appears in the notebook as a VIEW line, so none is silent.

Whether that reference ever reaches a provider AS AN IMAGE depends on one
class attribute, `SUPPORTS_IMAGE_INPUT`, on each runtime
(`backend/agent_providers/*.py`) — **true only where it has been verified that
the image reaches the model**, never assumed from reading a vendor SDK's
types. `Session.send` checks the connected runtime's own flag before ever
passing `image_path`; when a provider's flag is false, the screenshot stays
reachable only through `get_view_context`'s `screenshot.ref`, plus a
one-clause prompt note that a screenshot was attached but this runtime
cannot see it. The flag is true on all three. Claude (`claude_sdk.py`) and
Codex (`codex_app_server.py`) receive the picture inside the message.
Antigravity (`antigravity_cli.py`) takes text only in a message, so its `send`
names the screenshot's file in the run directory and the model opens it with
its own file-reading tool, which shows it the picture.

Two clarifications:

* **The upload route is not read-only.** `POST /api/agent/sessions/<id>/
  screenshot` WRITES the validated PNG into `<run_dir>/screenshots/` — a
  real file, on disk, in the session's own directory. "Read-only" describes
  the `get_view_context` tool and the view-state machinery generally;
  the screenshot route is a deliberate, narrow, session-contained write, not
  a read.
* **"No secrets in a screenshot" is not a guarantee this app can make.** A
  screenshot is a picture of whatever the canvas is actually showing — if
  that includes sensitive data, the screenshot does too. What IS guaranteed:
  an attached one is captured only after the user presses Attach for THAT
  message, and a `capture_view` one only when the model calls the tool,
  shown as a VIEW line in the notebook; either stays local to this session's
  own run directory, its bytes never appear in the prompt text or in
  `events.jsonl`, and it is sent to the provider only with the one message
  or tool result it belongs to — not a claim about the CONTENT of the image,
  only about when, where and to whom it travels.

---

## One panel, and why it is a notebook

The distinction that matters is between **what happened** and **what was
found** — between a log line about a font cache and the figure that answers
your question. Scraping results out of a transcript gives both the same weight,
so the model is made to *choose*: only what it passes to `publish_panel`
becomes a result.

It is one panel, and the split lives in typography and disclosure rather than
in geometry, so a result can never be closed independently of the question
that produced it — which is exactly what a scientific record must never allow.

So: **an ENTRY is one turn.** Numbered, separated by a hairline, and it owns
everything about that turn.

| Inside an entry | |
|---|---|
| the **prompt** | your question, verbatim, in a source cell |
| the **steps** | under each line the model writes before it works, a folded `<details>` — **Method**, then the names of the steps it holds — with the tool calls, thinking blocks, approval records and viewer changes that came after that line, in the order they happened. **Folded by default** — the line says what is happening, the list says how, and springing the lists open would bury the prose under tool rows exactly while it is being written. One click opens a list. A list that holds an approval or a viewer change opens by itself when the turn ends: that record is why the turn paused, so it is not left to be found. While the turn runs, a dot pulses beside the newest list |
| the **stream** | the model's prose, the step lists under it and everything it published, in arrival order. Each published result gets a rule-topped section, a mono-caps title, a kind tag and a stable handle — `R01`, `R02` — a provenance line naming the dataset it was computed from, the cell count, the file size and the run directory, and, when the model passed `script=`, a collapsed **Derivation** drawer holding the code that produced it |
| the **receipt** | buttons to copy the entry as Markdown or put its question back in the composer, and "interrupted" when the turn was stopped. **No step count, no stopwatch, no price, no token tally** — see below |

And two ways to find things again:

- **Trace / Readouts** — a channel filter over the one DOM tree. `Readouts`
  drops the step lists and the chatter and leaves the questions and their
  published results: the report, not the session. A result that lands while you
  are reading the trace marks the tab, so nothing filtered can go unnoticed.
- **The index**, behind the result count in the top-right of the fascia.
  `R01…`, newest first; clicking one scrolls to it and flashes it. The button
  says only what it opens.

Any published result can fill the panel — the ⤢ button, or the same entry in
the index — and `Escape` unwinds one layer at a time: the index, then the
focused result, then the panel. Never out from under a pending approval.

The panel drags, resizes, docks and minimises like every other floating panel
in the app, and it is `scope: "global"`, so going back to Home mid-analysis does
not tear the notebook down.

### From Enter to the answer

The question is on screen the moment it is sent: the box empties, Send locks
and its entry appears before any request leaves. When the agent has to start
first — the first message of a new notebook, a continued notebook, or the
message after a Stop or a crash closed its process — the entry says **Agent
starting…** and the stage's word says *Starting* until the server records the
question. Starting takes from under a second to a few seconds (the runtime's
sign-in check, then its process). The server says whether a session's process
is up (`runtime_live`, on the session and on every poll), so a message to a
running agent shows no starting line. The server's record of the question then
takes that entry over rather than a copy of it appearing below, and the notes a
starting agent sends (its version, "Continued…") sit above it, where a replay
puts them. A message the server could not take — no session, a refusal, no
answer — goes back in the box, its entry leaves the notebook, and the reason is
shown.

The system prompt asks the model for one short line before each step, or group
of steps, it takes, so a turn reads as it happens: a line, its folded step list,
the next line. Codex streams its prose, and the panel receives it paragraph by
paragraph — a cut only ever falls on a blank line outside a code fence and a
displayed formula, so no formula, fence or sentence arrives in two halves.

### The composer, and the orb

The composer is one glass object: a frosted slab with a diffuse four-corner
bloom bleeding past its edges, holding the `@` disc (attach the current view),
the field, the **Agent** and **Mode** pills, and a circular send. It is not
`.pv-glass-surface` — that class clips to its own radius, which would cut the
bloom off at exactly the edge the bloom exists to cross — and its frost is
painted rather than a real `backdrop-filter`, because the panel above it is
already one and a nested blur would only frost its parent's near-opaque
gradient. The bloom is `--composer-bloom`, a single token holding the whole
gradient stack, which is also its off-switch: `system.css` repoints it to
`none` under both `prefers-reduced-transparency` and `prefers-contrast`.

Two states of one orb say what the session is doing, and there is a reason it
is only two:

| Orb | When |
|---|---|
| `composing` | The agent is not working. The resting state. |
| `solving` | A turn is running. |

It lives on the **stage**, a band between the fascia and the trace, at 64px and
centred, with the state word and the dataset name beside it. One orb, mounted
when the panel opens and destroyed when it closes; it is never unmounted to
change state, only told to change.

The library ships a `searching` state meaning "a tool is running", and this
panel deliberately does not use it — **that is not observable here.** A `tool`
event (`backend/agent_events.py`) carries `{name, detail, effectful}` and fires
once, at the OPENING edge; there is no tool-result event, and both the Codex and
Antigravity adapters discard the closing edge on purpose. Driving `searching`
from "the last event was a tool call" would be a proxy for *last told*, not for
*in flight*. Two honest states beat three where one is guessed.

The pending-approval state does not become a third orb state, for the same kind
of reason: there is no "blocked" animation to use, and an orb that merely slowed
down would read as "still working" — precisely the misreading that state is most
prone to. The stage says it in words instead, and tints the state word and the
orb's halo amber.

### Taking the notebook with you

The header's **download** button writes one self-contained `.html` file: every
figure inlined as a base64 `data:` URI, every `<details>` drawer forced open,
every formula as MathML (which a browser draws without KaTeX's stylesheet and
fonts), every interactive control stripped, and a print stylesheet that keeps
an entry off a page break — so `Ctrl/Cmd+P` in the exported file produces a
usable PDF. A copied entry carries each formula as its LaTeX source.
HTML and not PDF directly, for three reasons: the notebook is already HTML, so
fidelity is free and the text stays selectable and searchable; the vendored
jsPDF can only lay out text fed to it line by line (`reportDesigner.js` is 250
lines of millimetre arithmetic for a *fixed* template, and a notebook is
arbitrary reflowing content with tables, code and images); and jsPDF's `.html()`
plugin renders through html2canvas, which throws on this app's `color-mix()` CSS
and would give a raster page with no selectable text anyway.

A figure whose session has ended says so in the file, in place of a broken
image.

### Notebooks: going back, and continuing

**New** (`+`) leaves the notebook on screen; it does not delete it. Every
notebook with a question in it is listed behind the header's **Notebooks**
button (`GET /api/agent/notebooks`: its first question, how many entries, the
runtime, when it was last written), and choosing one replays its record in the
panel. Its next question **continues it**: the server makes a session with the
notebook's own id, on the runtime and settings its record names
(`POST /api/agent/session {"notebook": id}` → `agent.reopen_session`), with the
record and the run directory it always had. New entries are appended to
`events.jsonl`, with indices that run on. A notebook whose session ended under
it (closed by New, swept after six hours, lost with a server restart) is
continued the same way by its next question. Autopilot starts Off, as in
any new session.

How the model gets the conversation back, in order:

1. **Reopened.** Each runtime keeps its conversations in its own store, and
   PointillViz keeps the runtime's id for the notebook's conversation in
   `runs/<id>/conversation.json`. Claude Code is started with
   `resume=<CLI session id>` (checked first with the SDK's
   `get_session_messages` under the notebook's run directory, the CLI's working
   directory); Codex reopens its thread with `thread/resume`; Antigravity is
   started with `--conversation <id>` and names the conversation it opened in
   its first message, which is checked against the one asked for. The model has
   the whole conversation back, tool calls and their output included, and the
   notebook says *Continued. … reopened this notebook's conversation*.
2. **Carried.** When the runtime cannot reopen it (no id was kept, or its store
   no longer holds the conversation)
   a new conversation is started and the notebook's record is sent ahead of the
   next message, once: each question, what the assistant said, the panels it
   published (title, caption, and the text of markdown and metrics panels) and
   the tool calls it made, by command and without their output. It is bounded
   at 40,000 characters (the first exchange and the latest ones that fit). The
   notebook says *Continued. … could not reopen …*, and the record keeps only
   the user's own words.

A conversation that is reopened and cannot finish its first turn is not
reopened again by that session; the next message carries the record instead.
The same continuation applies after a Stop that closes the Codex process to end
a running command (see **Stop**) and after a runtime that dies mid-turn.

**Where the copies are.** Both CLIs keep their own copy of each notebook's
conversation, as they do for any conversation in a terminal: Claude Code under
its configuration directory (`projects/`, keyed by the notebook's run
directory), Codex under `~/.codex/sessions/`, which is why its threads are
started with `ephemeral: false`. Deleting a notebook's run directory does not
delete those copies.

---

## The output contract

This is the structure the whole feature is built around. The model has exactly
one way to put something on your screen: the `publish_panel` MCP tool.

| `kind` | `body` | Rendered as |
|---|---|---|
| `figure` | the path returned by `agent_kit.save(fig, "name.png")` | a static image, click to open full size |
| `interactive_figure` | the path returned by one of `agent_kit`'s `save_*` figure helpers | a spatial scatter (2D or 3D), heatmap, dot plot, bar chart or volcano-style scatter the user can hover and click, linked to the Cell View — see below |
| `markdown` | markdown text | prose, lists, code |
| `table` | `{"columns": [...], "rows": [[...], ...]}` | a scrolling table (first 200 rows) |
| `metrics` | `[{"label": ..., "value": ..., "unit": ...}]` | a row of stat tiles |

A figure must be written by `backend.agent_kit.save`, which puts it in that
session's run directory — the one place the server will serve back to the
browser. A PNG written anywhere else is refused at publish time with a message
telling the model why, rather than reaching you as a broken image.

Adding a sixth kind means adding a renderer in
[frontend/js/assistant.js](frontend/js/assistant.js) and a validator branch in
[backend/agent_tools.py](backend/agent_tools.py). Those two places, and the
table above.

### Formulas

The chat and `markdown` panels render LaTeX with KaTeX
([frontend/vendor/katex/](frontend/vendor/katex/), vendored): `$…$` and
`\(…\)` inline, `$$…$$` and `\[…\]` displayed. The system prompt asks for
exactly that, and for a literal dollar sign written as `\$`. A single-dollar
formula opens and closes on a non-space and is not followed by a digit, so
"between $5 and $10" stays two prices; a dollar inside code stays code, and an
`_`, `*` or `|` inside a formula is TeX rather than emphasis or a table cell.
KaTeX keeps its defaults for trust (`\href`, `\url` and the HTML extensions are
off) and escapes what it emits, so a formula can no more add markup than the
prose around it. A formula KaTeX cannot parse is shown, in red, as its source.

### Interactive figures

A static PNG cannot answer "what is this point's exact value", "show me
this coloured by something else instead", or "where are these cells in the
tissue?". `interactive_figure` can. It covers the same kinds of plot the app
itself draws, and every element can be LINKED to the main Cell View, so a
figure the Assistant made behaves like the app's own:

| `type` | helper | mirrors | hover | click |
|---|---|---|---|---|
| `heatmap` | `save_heatmap` | Colocalization, Niche Enrichment | value; previews the cells | a row/column label pins its cells; a CELL pins its row's and column's cells together |
| `dot_plot` | `save_dot_plot` | the Marker dot plot | mean and fraction | a row pins its cells; a gene column paints the gene; a dot does both |
| `bar_chart` | `save_bar_chart` | Cell-Type Distribution, Communities | previews the bar's cells | pins them; again releases |
| `scatter_chart` | `save_scatter_chart` | the DE volcano, a ranked list | label and values | a gene point paints the gene |
| `spatial_points_2d` / `_3d` | `save_interactive_figure` | the viewer itself | point values | with `cell_indices`, a legend entry or point pins its category's cells; "Paint in Cell View" paints the active layer |

```python
from backend.agent_kit import dataset, save_heatmap, save_interactive_figure
ds = dataset("<name>")
labels, codes = ds.cell_types()
path = save_heatmap(labels, labels, z, colormap="icefire", value_label="z-score",
                    row_links=[{"cell_type": t} for t in labels],
                    column_links=[{"cell_type": t} for t in labels], dataset=ds)
path = save_interactive_figure(
    x=ds.coords[:, 0], y=ds.coords[:, 1], z=ds.coords[:, 2], title="Cell types",
    color_layers=[{"id": "cell_type", "label": "Cell type", "kind": "categorical",
                   "categories": labels,
                   "values": [labels[c] if c >= 0 else None for c in codes]}],
    cell_indices=np.arange(ds.n_cells), dataset=ds)
# then publish_panel(kind="interactive_figure", title=..., body=path, ...)
```

**A link is data, not behaviour.** One of `{"field": <categorical field>,
"values": [labels]}` (with the shorthands `{"cell_type": ...}` and
`{"section": ...}`), `{"cells": <id in cell_groups>}` for an explicit set of
cells, or `{"gene": <symbol>}`. A figure with links names its `dataset`.
Links are checked against that dataset's meta.json and gene list when the
script saves the figure AND again when it is published
(`figure_schema.check_against_dataset_dir`, one loader for both), so a
misspelt label fails in the script instead of producing a figure whose
clicks do nothing. The saved file holds the normalised form, so the browser
only ever resolves one spelling.

**The browser reaches the viewer through the doors the app already has.**
[frontend/js/figureLinks.js](frontend/js/figureLinks.js) resolves a link
against the dataset that is OPEN — labels to level indices through
`getCategoricalDescriptors` (the Cell Types / Niches / Cats source), sections
through `meta.section_levels`/`fields.section_idx` — and then calls
`VIEWER.setHighlight` (the spotlight the legend, Communities and the UMAP
inset share), `VIEWER_CONTROL.apply("set_viewer_paint", {kind: "gene"})` (the
Genes tab's own path, the one the Assistant's viewer control uses) or
`VIEWER.setPaint` with `tagPaintValues` (as a community tool's result does).
It never names a DOM node or a selector. A figure linked to another dataset
than the one open says so and does nothing. The spotlight has one owner: a
figure clears only a highlight it set itself, a hover restores the pinned
set, another figure taking it over un-marks the first, and removing a figure
releases its pin. The viewer announces every spotlight change on the LIVE bus
(topic `highlight`, see [frontend/js/live.js](frontend/js/live.js)), so a pin
the app's own legend or a Communities row replaces stops being shown as
pinned, and a new dataset drops it. Clicks are user actions, so they need no
Viewer-control approval — they do exactly what the same click in the app's
own plot does.

**Hover is debounced, clicks are not.** A preview waits 60 ms for the
pointer to settle (`FIGURE_LINKS.PREVIEW_DELAY_MS`), so sweeping across a
heatmap asks the viewer to recolour once, where the pointer stops — not once
per cell passed. Resolving a link and the viewer's own colour rebuild for a
spotlight both scale linearly with the number of cells, so on a large atlas
each recolour is costly — which is what the debounce is for.

**"Paint in Cell View" has a way back.** The viewer header names the paint
(`Assistant figure: <title> · <layer>`, via `VIEWER.setPaint`'s optional
label) instead of an internal id, and the button turns into "Restore Cell
View colours", which puts back the paint that was showing before.

**Zoom and pan on numeric axes.** Scatter charts and composed charts zoom
with a pinch or Ctrl/⌘ + wheel — a plain wheel keeps scrolling the
notebook — pan by dragging the background, and reset with a double-click or
"Reset zoom". Band (category) axes do not zoom.

**A figure knows which conversion of its dataset it was made on.** Links by
label (cell type, section, field) survive a re-conversion. Links by cell
INDEX (`cell_indices`, `cell_groups`) do not, so agent_kit stamps such a
figure with `cells_fingerprint`: FNV-1a-32 over `n_cells` and the float32
bits of up to 4096 evenly spaced (x, y) pairs from `cells.bin`
(`figure_schema.cells_fingerprint`). The browser computes the same from the
same file (`FIGURE_LINKS.datasetFingerprint`), and a figure whose
fingerprint no longer matches says the dataset was converted again and
leaves the viewer alone.

#### Plots the app does not have

The table above mirrors the app's own plots. For everything else there are
two more types, so a plot that exists nowhere in PointillViz is still
interactive:

| `type` | helper | what it is |
|---|---|---|
| `composed_chart` | `save_composed_chart` | any plot composed from eight marks — `point`, `line`, `area`, `bar`, `rect`, `text`, `rule`, `errorbar` — on `linear`, `log` or `band` axes, in one panel or several (`panels`, `columns`). Histograms, a line along a gradient, box plots, stacked or grouped bars, ribbons, dot-and-whisker plots, small multiples |
| `image_map` | `link` + `save_clickable_figure` | a matplotlib PNG whose linked artists are clickable regions — the escape hatch for what the marks cannot express (a violin, a dendrogram) |

In a composed chart every datum of a point/bar/rect/errorbar/text layer can
carry a link, every line or area SERIES can, and `legend_links` makes a
legend entry clickable. It is drawn natively
([frontend/js/figureComposed.js](frontend/js/figureComposed.js)) through the
same chart shell as the fixed types, so hover, pin, keyboard, the link chip
and the theme come with it. Decoration (rules, grid, axes, ticks) never takes
a click from the data under it.

```python
from backend.agent_kit import style, link, save_clickable_figure
plt = style()
fig, ax = plt.subplots()
parts = ax.violinplot(per_type)
ax.set_xticks(range(1, len(types) + 1), types)
link(parts["bodies"], links=[{"cell_type": t} for t in types], tooltips=types)
path = save_clickable_figure(fig, "violins.png", dataset=ds)
```

`link()` takes what a plotting call returned: a scatter (one circle per
point), bars, violin bodies or `fill_between` (one polygon each), a line
(a polyline), text labels, any patch. `save_clickable_figure` measures every
linked artist at the exact resolution it then writes the PNG at, with
`savefig.bbox` forced to `standard` — a "tight" crop would shift every
region. At publish, the PNG must sit beside the spec in the run directory,
be a real PNG, and have the size the regions were measured on.
[frontend/js/figureImageMap.js](frontend/js/figureImageMap.js) lays the
regions over the image as SVG in the image's own pixel space, so they scale
with it. The notebook export keeps the picture and drops the regions.

**One rendering stack.** Spatial figures use the SAME deck.gl build the main
viewer runs on ([frontend/js/interactiveFigure.js](frontend/js/interactiveFigure.js)),
in an `OrbitView` for 3D like the viewer's own. Charts are SVG built with
`createElementNS` ([frontend/js/figureCharts.js](frontend/js/figureCharts.js)).
Both use the same colour primitives the legends use
([frontend/js/colors.js](frontend/js/colors.js): `GENE_CMAP`, `paletteForN`,
`hexToRgb`, and `icefire` for signed values, centred on 0).

**One schema, every provider, validated twice.** The spec
(`backend/figure_schema.py`) is a plain, versioned, bounded JSON object:
up to 50,000 spatial points and 8 colour layers, 150 x 150 heatmap or dot-
plot cells, 500 bars, 20,000 scatter-chart points, 256 cell groups. A new
figure type is an ADDITION to `FIGURE_TYPES` under the same
`schema_version`, never a reinterpretation of an existing one, so every
figure published before keeps validating unchanged. It is checked by the
`save_*` helper (so a mistake costs one script run, not a failed publish)
and AGAIN at publish time on the file's actual bytes
(`agent_tools._normalise`, the same re-validation `figure` gets). Claude's
in-process adapter and the stdio adapter Codex AND Antigravity both mount
their MCP child on hand out the byte-identical schema and route through the
identical validator.

**No `eval`, no dynamic `<script>`, no string-built event handlers, no
CDN.** The spec is DATA — coordinates, labels, numbers, link objects —
never markup or code, and no renderer interpolates a model-controlled
string into `innerHTML`; every title, label and tooltip value goes through
`.textContent`. Large arrays never enter the prompt or `events.jsonl` — the
panel event carries only a small reference (`{file, figure_type, linked,
linked_dataset, bytes}` plus the type's counts); the browser fetches the
actual spec from the SAME realpath-contained artifact route a static
figure's bytes come from, only once it renders the panel.

---

## The toolkit its scripts import

[backend/agent_kit.py](backend/agent_kit.py) exists so the scripts it writes are
short and all come out looking like the same application:

```python
from backend.agent_kit import dataset, style, save, wilcoxon, moran_genes, selection

ds  = dataset("<name>")        # a backend.plugin_api.Dataset
plt = style()                  # the app's dark palette, backend Agg
...
path = save(fig, "density.png")   # into the run dir; returns the path

de  = wilcoxon("<name>", "cell_type_idx", "<group A>", "<group B>")
                               # Genes › Analysis's numbers: same test choice,
                               # same cache, POSITIVE log2fc = higher in group A;
                               # composition= / section_filter= / min_total= /
                               # method= are keyword-only
mo  = moran_genes("<name>", k=6)        # the Spatial Patterns ranking
sel = selection()              # {"indices", "dataset", "source", ...} or None
```

`wilcoxon` and `moran_genes` are deliberately thin: they forward to
`backend/diffexp.py` and `backend/moran.py`, the one implementation of each
statistic in the app, so a number the Assistant publishes is the number the tab
shows. On an atlas `wilcoxon` reads every section unless `composition=` names
the ones to read (`selection()["atlas_composition"]`: the sections the user
shows, at any level of detail), and `moran_genes` reads every section.

---

## Permissions

**Local** reads and this app's own MCP tools run without asking — prompting for
`Read` and `Grep` is noise. Writes are allowed inside the session's run
directory only.

`WebFetch` and `WebSearch` are **not** on that list, even though they are
reads. They are reads that leave the machine, and `Read`/`Glob`/`Grep` carry no
path containment — deliberately, so the model can read the repo and the
datasets — so auto-approving egress composes the two into a way to read a
private file and post it somewhere, with no prompt and no trace. They go
through the approval bar, where you see the URL first.

**Shell commands follow the Mode pill** in the composer, which is `Auto` by
default. Switch it to `Ask` and a command that changes something waits for an
Allow/Deny in a bar pinned above the composer — which is the whole reason
permission prompts are routed to the browser at all. A prompt that could only be
answered in a terminal would break the premise. The bar shows the command as
text, counts down the five-minute timeout, and leaves a stamped record in that
entry's step list whichever way it goes.

One honest caveat about that control: **the runtime classifies trivially
read-only commands itself and approves them before this switch is consulted.**
On `Ask`, `touch /tmp/x` prompts and is genuinely blocked; `echo hello` still
runs. That split is deliberate — gating `ls` would make the assistant unusable —
but it does mean `Ask` is not "every command asks". The Codex thread is started
`approvalPolicy: untrusted` with a `read-only` sandbox, which is the
conservative end of both axes: the sandbox covers very little, so requests
arrive at PointillViz's gate rather than being settled quietly one layer down.

**Antigravity reaches the same gate through a pre-tool hook.** `agy` has no
message on which a tool call could be paused from outside, but it runs a hook
command before every tool call — its own tools and an MCP server's alike — and
obeys the answer. The session's agent is given one hook
(`backend/agent_providers/antigravity_hook.py`), which carries the call over the
session's Unix-domain socket to `Session.request_tool_use`: the policy first,
then, when the policy says so, the approval bar. An allowed call is answered
`auto_approve`; a declined one, or one nobody answers, is answered `deny` with
the reason, which the model reads. `agy`'s own tools are decided under the
policy's names (`run_command` as `Bash`, `write_file` as `Write`, `search_web`
as `WebSearch`), so the same rules apply: a write inside the run directory runs,
a write outside it asks, the web asks. Two things differ from the caveat above.
`agy` classifies nothing itself, so on `Ask` every command waits, `echo`
included. And the hook fails closed: if it crashes, answers anything else or
outlives its time limit, `agy` refuses the call. `agy`'s own permission mode is
set, for that one process (`--settings`), to approve nothing by itself, and its
terminal sandbox is off: a command the gate passed runs as you, as it does on
Claude Code.

Anything else — writing outside the run directory, any tool not on the allow
list — always asks.

**Allow and Deny both work, on every runtime, and both leave a record.** A
denial is not a failure: the command does not run, nothing is created, the
model is told and reports it, and the entry closes normally with the refusal
stamped in its drawer. (On Codex an allowed command still runs inside Codex's
own sandbox first: see the known limits for a machine where that sandbox cannot
start.)

**`run_plugin` is auto-allowed, on every runtime, by the same prefix rule.**
`agent_policy` allows every `mcp__pointillviz__` call without asking, and
`run_plugin` is one of them — so a model can start an installed community tool
as a subprocess, with that tool's own manifest limits, without an approval bar.
This is the same on every runtime. Whether a tool that starts a subprocess
should instead require an approval is an open question; the answer would apply
to every runtime alike.

### Autopilot

A SEPARATE, notebook-scoped setting — **Off / Ask / Allow**, a labelled
select next to the Mode pill, defaulting to **Off** and never carried from
one notebook to the next. It gates the family of tools that actually MOVE the
live browser tab rather than only reading it or publishing a result panel:
`set_viewer_camera` (pan/zoom/rotate), `focus_on` (frame a group of cells),
`set_viewer_tab` (activate a tab), `set_viewer_sections` (show, hide or focus
sections), `set_viewer_paint` (colour the cells), `paint_values` (colour
them by a per-cell result the model computed) and `set_viewer_selection`
(create/extend/shrink/clear the cell selection — see its own section below).
`capture_view` is not in this family: it reads the canvas and changes
nothing, so it runs under any setting. Per-panel dock/float/minimize state
is not implemented yet (see "Known limits" below).

**The setting's OWN acknowledgement is race-safe.** `ASSISTANT.
viewerControl` is confirmed truth only — set exclusively from the backend's
own response to `POST /api/agent/policy`, never optimistically the instant
the select changes. Picking a value before any session exists is remembered
(`_viewerControlPending`, a distinct "pending" CSS state on the select — see
`_syncViewerControl`) and pushed for real, through the same method, the
moment `_createSession()` creates one — so the session the server starts
never defaults to Off behind a select that shows another value. A monotonic
per-call sequence number discards a superseded call's late answer in either
direction (two rapid changes resolve correctly regardless of response order),
and the session epoch used by `_createSession()`'s own resume race discards a
response whose session closed or was replaced mid-flight — while still
clearing a now-orphaned pending marker so the select is never stranded
showing "pending" for a request nothing will ever resolve.

**Deliberately NOT covered by the blanket `mcp__pointillviz__` auto-allow
rule** the rest of this section describes. That rule answers "does the
runtime need to show its OWN native prompt for this MCP call" — which stays
yes-without-asking for every PointillViz tool, viewer-control included,
because the SDK's own gate, and Codex's static `approval_mode`, cannot see
this app's own state. The REAL decision — may
this call run, right now, for this notebook — is made a second time, inside
the tool's own body, by `Session.apply_viewer_action`, which is what actually
enforces Off/Ask/Allow identically for Claude, Codex and Antigravity: Off
refuses immediately with no browser round trip at all; Ask suspends for a
real person through the SAME approval bar a Bash command raises (same event,
same five-minute clock, same stamped drawer record — see the section above);
Allow proceeds straight through. `agent_policy.viewer_control_decision` is
the one function that gives the three states meaning; nothing downstream
reads the setting any other way.

**A granted call still is not "done" until the browser says so.** A second,
shorter round trip (`viewer_action` / `viewer_action_result`, a 20-second
clock — plenty for a DOM mutation, far short of the five minutes a human
decision gets) asks the ONE live browser tab actually running this notebook
to apply the change against the real `VIEWER`/`PVMotion` objects — the exact
calls the toolbar's own buttons make — and waits for a genuine
applied/failed answer before the tool call returns. A closed tab or a busy
one times out honestly; nothing here reports success on the strength of an
event nobody has rendered yet.

**On Codex and Antigravity the ask happens on the server.** Their tools run in
a tool server of their own process, which cannot raise a prompt. It sends the
viewer action back to the server (over HTTP for Codex, over the session's
Unix-domain socket for Antigravity), the server raises the approval bar, and
the call waits for the answer, with no time limit on the tool call itself. Off,
Ask and Allow therefore behave the same on all three.

**The three states, on every runtime.** Off leaves the camera
untouched (with the refused call still visible in its step list, not
silently dropped); Ask raises the approval bar and leaves the camera untouched
until it is answered, then moves it to exactly the requested values; Allow
moves it immediately with no bar at all.

**Dataset drift during Ask.** Real time passes between a tool call and a
person clicking Allow — long enough for the user to switch datasets
themselves, unrelated to the call. `Session.apply_viewer_action` captures
`context["dataset"]` at the moment the call is made (before any await, so it
cannot itself be raced) and carries it in the `viewer_action` event;
`viewerControl.js`'s `apply()` refuses BEFORE any tool-specific handler runs
if the dataset actually open no longer matches. One check in the shared
entry point, so it covers every viewer-control tool alike, not a per-tool
copy.

### Paint control

`set_viewer_paint` sits behind the exact same Off/Ask/Allow gate as camera
and tab — nothing new to learn there. What is specific to paint: **seven
kinds are implemented** — `none` (neutral reset), `cell_type`, `gene`,
`gene_density`, `multi_gene` (1–3 genes, R/G/B), `categorical`, and
`continuous` — each going through the exact tabs.js/ridgeline.js function a
click reaches (`_pickGene`, `_showMode`, `VIEWER.multiGene`, the "cats" tab's
own `<select>` `onchange`, or RIDGELINE's own `selectContinuousField(name)`),
never a second paint-state. `RIDGELINE.selectContinuousField` is the public
entry point for `continuous`: unlike `cell_type`/`categorical` (a plain
`<select>` `viewerControl.js` drives the same way a click does), the
continuous-field UI is owned entirely by the RIDGELINE module. The method is
small and clearly scoped: it looks the requested name up in `this._conts`
(built from `paintableContinuous(meta)` — the SAME list the Value
`<select>`'s own options come from), forces the value source to "obs" if a
gene was active, sets the `<select>`'s value, and calls `_showValue()` — the
exact function the `<select>`'s own `onchange` calls. No private DOM structure is exposed
as a permanent API, no `eval`, no model-supplied JS, and no arbitrary
tab/field name reaches it unchecked: the backend (`agent_tools.py`'s
`_paintable_continuous_fields`) validates `field` against the dataset's real
metadata FIRST, using the identical model-score-field filter
(`isModelScoreField`/`_is_model_score_field`) the frontend's own `<select>`
options are built from, so a name the tool accepts is always one
`RIDGELINE.selectContinuousField` can actually apply — a model
label-confidence column (`ph_prob`, `ph_top1_top2`, …) is a real
`extra_continuous` entry but is refused for `kind=continuous` the same way
it is invisible in the Continuous tab's own dropdown. Niche/pathway/
embedding/analysis-layer painting are not implemented: no comparable public
entry point exists for them yet.

**`colormap` (kind=gene/gene_density) sets the colour scheme.** `GENE_CMAP`
(`colors.js`) is the production colormap control: the single module-level
object the Genes tab's own "Colormap" `<select>` drives, shared by raw AND
density mode, and the one source both the spatial viewer's per-cell colours
and the colorbar legend read from; `figure_schema.COLORMAPS` matches
`GENE_CMAP`'s ids exactly. `viewerControl.js`'s gene/gene_density branch
calls `GENE_CMAP.set(colormap)` followed by the module's own
`_refreshGeneColors()` (the exact repaint/colorbar refresh a real click
triggers) once the gene itself is confirmed active, and verifies the id
actually took (`GENE_CMAP.set` is a no-op for an id it does not recognise)
before reporting success.

**No `activate_tab` option.** The tool always leaves the tab it activated on
screen. In this app, `TABS.activate(id)` for ANY tab is itself what makes
that tab's own `build()`/`onActivate()` reassert `VIEWER.setPaint(id, ...)`,
so restoring a previously-active tab afterward would reassert ITS paint over
the new one. There is no "paint via the Genes tab while staying on Types"
here, any more than a real user can see a gene painted without opening the
Genes tab themselves.

**Gene/multi-gene races reuse tabs.js's own protection, not a second
token.** `_pickGene`'s `_geneReqToken` (tabs.js) already makes sure a
slower, earlier fetch can never overwrite a faster, later one; awaiting it
from `set_viewer_paint` inherits that guarantee for free, and acknowledgement
only ever happens once the fetch actually resolves — never on the strength
of having merely started it.

An unknown gene name and an unknown continuous field are both refused before
they ever reach the browser.

### Selection control

`set_viewer_selection` sits behind the exact same Off/Ask/Allow gate as
camera/tab/paint. What is specific to selection: it creates, extends,
shrinks or clears the cell selection in the main spatial viewer through the
SAME production machinery a real Lasso, Rectangle or 3D-Box drag already
uses — never a parallel "assistant selection" state.

**Canonical state.** `POLYGON.selectedIndices` (`polygon.js`) — a
`Uint32Array`, never a plain `Array` (an `Array.isArray` guard on it is
always false) — plus `POLYGON.selectionSource`
(`"lasso" | "slab" | "volume" | null`). Values are row positions into the
CURRENTLY OPEN dataset's own arrays (`VIEWER.fields.x/y/z`) — for an atlas,
that means positions in the current COMPOSED view, not a stable per-cell
identity; nothing in this codebase has one (see "Atlas selections" above —
the write side follows the same "pin the composition, refuse on drift" rule
as the read side).
`POLYGON.publishSelection(indices, opts)` is the ONE choke point every
producer — Lasso, the Slab tab's "Analyze active volume" button, and this
tool — funnels through: it sets the two fields above, calls
`VIEWER.setSelectionOutline()` (the real per-cell highlight/dim), opens the
Region panel, fires the region-summary request, and offers the
Region-Comparison CTA. `set_viewer_selection` calls it directly; nothing
about highlighting, the region panel or downstream analysis tabs is
reimplemented.

**Operations.** `replace` (the region becomes the whole selection), `add`
(union with whatever is already selected), `remove` (subtract), `clear`
(empty it). `add`/`remove` are computed as a plain `Set` union/difference
against `POLYGON.selectedIndices` in the browser — the EXISTING selection is
never re-sent or re-validated, since it already lives, correctly, in the
browser's own memory (a stale one would already have been cleared by
`ATLAS`'s own recompose handling, which calls `POLYGON.closeSession()` on
every composition change).

**Input shapes.** Exactly one of `cells` (explicit stable cell ids — small
selections only, see the size limit below), `polygon` (a 2D region in real
DATASET coordinates, never screen/CSS pixels), `rect` (an axis-aligned 2D
rectangle, converted to the same 4-corner polygon a real Rectangle drag
would produce), or `box3d` (an axis-aligned 3D box, 3D spatial datasets
only) — required for every op except `clear`, which takes none.

- `polygon`/`rect` go through `POLYGON.selectByDataPolygon(points)`, a small
  public entry point of `polygon.js`: the SAME `pointInPolygon()` ray-cast
  test `_select()`'s own 2D branch uses, just taking clean `[[x,y],...]`
  parameters instead of reading `this.vertices` as a mouse-drag side channel.
  Deliberately 2D-only: the real 2D branch tests dataset coordinates directly,
  but the real 3D branch re-projects through the CURRENT camera — an
  assistant-supplied polygon going through that path would mean something
  different depending on wherever the camera happened to be pointed at
  apply time, which is why 3D gets its own, camera-independent shape
  instead (below).
- `box3d` reuses `VIEWER.setSlabRange`/`resetSlab` per axis (an axis left
  out of the object is left unrestricted, i.e. `resetSlab`) and
  `VIEWER.isCellInsideSlabs`, then sets `VIEWER.setSlabSelectionMode("box")`
  — the exact same mechanism and the exact same visible clip-box side effect
  the Slab tab's own "Analyze active volume" button has. This is **not** a
  limitation accepted for convenience: it is the one 3D selection shape this
  app has a clean, camera-independent production path for. An arbitrary 3D
  VOLUME (`VOLSEL`, deformable sphere/box tools) does not have an equally
  clean "give me a shape in real coordinates" entry point, so axis-aligned
  box selection is what is implemented; a general volume shape remains a
  known limit, not silently promised.
- `cells` are bounds-checked against a FLAT dataset's own real `n_cells`
  server-side (a static, reliable fact of its `meta.json`); for an atlas,
  that bound is instead enforced live in the browser against the CURRENT
  `VIEWER.meta.n_cells`, since a static file cannot answer "how many cells
  are in the composed view right now."

**Atlas datasets** require an `atlas` object
(`composition`/`composition_version`/`fingerprint`) on every op except
`clear` — get it from `get_view_context`'s own `view_context.atlas` and pass
it verbatim. Validated by `Session._bind_atlas_selection` — the exact same
three checks (same-message view_context agreement, fingerprint
self-consistency, on-disk shrinkage) the READ-side atlas-selection path
enforces, reached by reading THIS message's own already-persisted
`<run_dir>/view_context.json` (the same file `get_view_context` itself reads)
rather than a second implementation that could silently drift from the
first. On top of that, the BROWSER independently checks `ATLAS.version`
against the claimed `composition_version` at the moment the action actually
applies — the same TOCTOU discipline `expectedDataset` gives every
viewer-control tool, extended to atlas composition identity specifically,
since real time (an Ask approval) can pass between the backend's check and
the browser's execution.

**Size and safety limits.** `cells` is capped at
`agent_tools.MAX_EXPLICIT_SELECTION_CELLS` (5000) and `polygon` at
`agent_tools.MAX_SELECTION_POLYGON_POINTS` (500) — the only two places a
model could otherwise be asked to type out something unbounded. Neither
`polygon`/`rect`/`box3d` nor the RESULT of any operation ever needs a size
cap of its own: a spatial region's membership is computed entirely in the
browser, from data it already has loaded, so an arbitrarily large resulting
selection never crosses the wire in either direction — the tool's own
success report carries only COUNTS (before/after/changed), never an index
array. This is also why the binary selection artifact
(`<run_dir>/selection.bin`, used by the READ side for a large atlas
selection) is not reused here: there is no large array to move across this
particular boundary in the first place. Coordinates are validated finite
(no NaN/Infinity), a degenerate (zero-area) polygon is refused via the
shoelace formula, and a self-intersecting polygon is evaluated with the same
even-odd rule the real Lasso already uses rather than specially rejected.
Duplicate cell ids are deduplicated deterministically (sorted, unique)
before reaching the gate.

**What the tool reports back.** `apply_viewer_action`'s `{applied, error}`
result has one OPTIONAL field, `detail` — a small, size-bounded
(`backend/serve.py`, ≤20 keys / ≤4KB JSON) dict the browser can attach to
its own `viewer_action_result` answer. Camera/tab/paint never send one
(their result is exactly `{applied, error}`);
`set_viewer_selection`'s own handler fills it with
`{before, after, changed, fingerprint, applied_to_view}`, all read from what
the browser ACTUALLY did (`POLYGON.selectedIndices.length` before and after
`publishSelection`), never invented backend-side — the backend has no way to
know how many cells were selected before a call, since that state lives
only in the browser's own memory.

**Known limit: 3D selection is `PARTIAL` by design, not by gap.** Only an
axis-aligned box (the Slab tab's own shape) is implemented; an arbitrary 3D
volume (sphere, freeform) is not, for the reason given above.

---

## What a turn cost, and what it was thinking

**Nothing about cost, elapsed time, step count or token usage is rendered
anywhere in this panel.** Not in the fascia, not in the receipt, not in a
step list's summary, and not in an export. A running price, a step tally
and a stopwatch are three ways of telling someone to hurry up while they are
reading an answer, and none of them changes what the answer says.

The data still arrives and is kept: `done` carries `turns`, `seconds`,
`cost_usd` and `usage`, and all four go into the session record on disk. The
per-runtime parsing below is kept as well (`_usageBits` / `_usageDetail`), so
this is a display decision that a preference could reverse without
re-deriving anything.

**Each runtime reports in its own terms, and nothing is converted.** The Claude
SDK computes a price. Codex reports token counts and no price at all, and
`cost_usd` stays empty there rather than being derived from a local price
table, which would put a number in a scientific record that nobody could
reconcile with a bill.

**What Codex persists is one turn's own token counts and nothing else.** The
app-server will also answer `account/rateLimits/read` and `account/usage/read`,
free and without a model turn. Neither is used, deliberately: rate limit
windows, reset timestamps, credit balances, lifetime totals, usage
streaks and a plan name describe a subscription, not an analysis, and a
notebook is the record of one conversation. The panel refuses to render such
fields even if some future producer wrote them — the allowlist drops them at
the parser, not at the renderer — and no plan name is compared
against anything — there is no list of subscription tiers in this codebase and
there must not be one.

**Thinking is shown where the runtime offers it for display.** Claude's
thinking blocks go into the step list of the stretch of work they belong to. Codex streams `reasoning` deltas and
may attach a summary to a completed reasoning item; both are translated into
the same `thinking` event. Only what the protocol offers FOR DISPLAY is read,
and an EMPTY reasoning item produces nothing — a "Thinking" line about nothing
would be a claim that the model reasoned and said nothing, which is a different
and false statement. The reasoning items Codex sends can carry an empty summary
and empty content — the channel exists, nothing comes down it — so in practice
that drawer is often quiet on the Codex path. Antigravity delivers no reasoning
text at all, only a count of thinking tokens, which is shown with the turn's
other counts; its drawer has no Thinking line.

---

## Stop

Stop interrupts the turn on every runtime, and each closes the entry as
**stopped** rather than as a success. What differs is what it takes to stop the
command the model launched.

**Claude's own interrupt reaches its own child.** A running shell command ends
with the turn. Nothing else is needed and nothing else is done — the
conversation survives.

**Codex's `turn/interrupt` ends the turn but not the command.** The command
keeps running until the app-server exits. The protocol offers no
command-scoped cancellation for a command the MODEL started, so PointillViz
closes and discards the Codex runtime it owns — which takes the command with
it.

That costs the process: the next message starts a new app-server, which
reopens the thread from Codex's own store (`thread/resume`; see **Notebooks:
going back, and continuing**). So it is done **only when a native command is
actually running**.
The runtime tracks command items between their started and completed edges, and
the session asks before it drains the turn — a command that finished on its own
a moment before Stop is not a reason to throw anything away. **A Stop during
prose or reasoning keeps the runtime and the conversation.**

**Antigravity has no cancel message, so a Stop is a signal to its process
group.** `agy` reports the turn as interrupted and takes no further one, so
PointillViz discards that process after every Stop, during prose as well as
during a command. The next message starts a new one that reopens the
conversation (`--conversation`), and the notebook says so.

When the runtime IS discarded, the notebook is untouched — same session, run
directory, panels, events and publish token — and a visible note says the
process was closed, that the next message continues the conversation, and that
the notebook is unaffected.

---

## Security

**The Assistant turns a data viewer into remote code execution as you.**

That is not a hedge; it is what the feature *is*. Either runtime runs real
commands on your machine with your permissions.

Six things follow, and they are not configurable:

1. **Nothing runs until you ask.** The button is always there, but no runtime
   starts until you send a question. Before that, the only thing that happens is
   the read-only check of whether each runtime is installed and signed in.
2. **The server binds to `127.0.0.1` only.** There is no authentication in this
   server to put in front of a shell, so PointillViz never listens on the
   network. On a remote machine, forward the port (VS Code, `ssh -L`); a
   forwarded connection arrives on loopback. A loopback port is shared by everyone
   logged in to that computer, so before any of a new connection is read, the
   kernel is asked which account holds its other end (`NETLINK_SOCK_DIAG`, or
   `/proc/net/tcp` if it does not take the question). The connection is refused
   unless that socket is connected and belongs to the account that started the
   server, or to root (`backend/connection_owner.py`).
   A forward counts as whoever opened it, so yours passes and a colleague's does
   not. An administrator of that computer, or anyone using your login, can still
   reach it, so do not leave it running on a computer you do not trust.
3. **The Assistant routes are same-origin only,** and this is a separate
   defence from the loopback bind rather than a belt-and-braces version of it.
   Loopback does not help here at all: an attacking page runs *in the victim's
   own browser*, which is exactly where `127.0.0.1` is reachable. With the
   viewer's ordinary `Access-Control-Allow-Origin: *` — right for a read-only
   data server, catastrophic in front of a shell — any page the user happened
   to have open could `POST /api/agent/session`, `POST /api/agent/send`, and
   read the results back out of `/api/agent/events`. So on `/api/agent/*` only:
   `Sec-Fetch-Site` must be `same-origin` or `none`, any `Origin` header must
   match this server's, the CORS preflight is refused outright, and no
   `Access-Control-Allow-Origin` is emitted — so even a request that slipped
   past yields a response the attacking page cannot read. A non-browser client
   (curl, a script, a test) sends neither header and is let through: it was
   never subject to the same-origin policy in the first place.
4. **The session is scoped** to the PointillViz checkout and the datasets
   directory, with the working directory set to a per-session run folder.
   Containment is checked with `realpath`, not `abspath`: a symlink dropped in
   the run directory has a path that is *textually* inside it, and a string
   comparison would let it be written, published and served.

5. **No credential ever reaches this app.** PointillViz asks each CLI, with a
   read-only and non-interactive probe, whether somebody is signed in and by
   what kind of credential. It never asks for, receives, stores or reads a
   password, an API key or an OAuth token, and it never opens a credential
   file. A probe may not log anybody in: only a person pressing the card's Sign
   in button starts a sign-in, and that button runs the vendor's own command,
   behind the same guard as every other route here. The card has no field,
   writes nothing to the command and keeps only its link, so the sign-in itself
   happens on the vendor's page (`backend/agent_login.py`).
6. **The out-of-process tool server reaches back over loopback only,** with a
   per-session bearer it is handed in its environment. That route accepts
   `127.0.0.1`/`::1` and nothing else, compares the token in constant time,
   and answers unknown session, closed session and wrong token identically so
   a probe cannot enumerate. The token never appears in an event, the record,
   a tool result or a log line, and neither does the URL — the tool server is
   given three variables and no inherited environment, so no key that reached
   this app could reach a shell command it runs. **Antigravity does not use
   this route.** There is no documented way to hand `agy`'s MCP child an HTTP
   bearer, and a token written into `.agents/mcp_config.json` would sit in a
   file the agent can read. Instead it gets a session-scoped Unix-domain
   socket, restricted to four actions: `run_plugin`, `publish_panel`, a
   viewer action, and the question `agy`'s pre-tool hook asks before every
   tool call (see Permissions). The first three dispatch into the SAME
   `run_plugin_from_tool`/`publish_from_tool`/`apply_viewer_action_from_tool`
   functions the HTTP route calls — no second policy path, no second
   validation path, and `atlas_composition` is re-validated there exactly as
   it is on the HTTP route. The fourth is answered by the session's own gate
   and executes nothing: `agy` acts only on what its own hook prints, so an
   answer is worth nothing to any other process that asks. The caller is checked before a byte of its request
   is read: OS user via `SO_PEERCRED`/`LOCAL_PEERCRED` (a real syscall, not a
   `ps` comparison), and process ancestry up to the specific `agy` this
   session started, by kernel-reported start time, not by trusting an
   intermediate PID. A caller that cannot be reliably placed in that family is
   refused, not admitted on a best guess. That check answers "which session
   family is this," not "which single process is this" — a shell command
   `agy` spawns is as legitimate a caller as its MCP server, because the
   policy and validation behind both are the same regardless of which one
   asks. The socket is re-checked for a closed session on every request,
   including one accepted just before `close()` runs, and `close()` itself
   waits briefly for handlers already in flight before cancelling what is
   left, so nothing dispatches after it starts and nothing it created — the
   socket, and the private, mode-0700 directory a too-long run path falls
   back to instead of a shared temp file — survives it. It is bounded in
   message size, wait time and concurrency so a slow plugin cannot stall the
   shared agent event loop. A retried request ID with the SAME payload never
   re-executes — it joins the first run's result, exactly as it already does
   on the HTTP path — but this channel additionally binds the id to a
   fingerprint of the payload BEFORE that reuse happens: the same id with a
   CHANGED payload is refused outright as a conflict, UDS-locally, rather
   than silently joining a result that was never asked for (the HTTP path
   does not need this, because neither Claude nor Codex ever reuses a
   request id across two different calls). See `_UdsLoopbackServer` in
   `agent_providers/antigravity_cli.py` for the exact boundary.

Sessions are swept after six hours idle, which closes the CLI subprocess a
closed browser tab left behind. Closing or replacing a session hands it back to
the server immediately rather than waiting for that sweep.

---

## How it is wired

```
browser                      serve.py                 agent.py              runtime
──────────────────────────────────────────────────────────────────────────────────
click Assistant  ──GET──►  /api/agent/status  ──►  probe every provider
press Sign in    ──POST─►  /api/agent/login   ──►  the runtime's own sign-in command
pick a runtime   ──GET──►  /api/agent/models  ──►  runtime's own catalog ──ask──►  ●
                 ──POST─►  /api/agent/session ──►  Session(provider=…, model=…,
                                                           effort=…)
type a question  ──POST─►  /api/agent/send    ──►  Session.send()   ──turn───►  ●
                                                          │                     │
     ◄──poll───────GET───  /api/agent/events   ◄── event list  ◄──── events ─────┤
Allow / Deny     ──POST─►  /api/agent/permission ──►  resolves an asyncio.Future │
figure appears   ──GET──►  /api/agent/artifact/<session>/<file>                  │
                           /api/agent/internal/publish    ◄── loopback ──────────┤
                           /api/agent/internal/run_plugin ◄── loopback ──────────┘
```

**Two runtimes behind one seam.** A `ProviderSpec` per CLI declares how to probe
it and how to build a runtime; `Session` knows neither. Each adapter translates
its vendor's stream into the one validated event vocabulary and calls the one
policy module for permissions, so the browser, the record and the rules are
identical whichever runtime answered. The Claude adapter drives
`claude_agent_sdk` in this process and mounts the tools in-process. The Codex
adapter speaks JSON-RPC to `codex app-server` over stdio and mounts the same
tools as a stdio MCP child, which reaches back over loopback — the two bottom
rows above — for the two things a disposable child must not own: publishing to
the notebook, and running a plugin.

**One background thread** runs one asyncio loop; every `ClaudeSDKClient` lives on
it. `serve.py` is thread-per-connection and synchronous, so handlers hand work
over with `run_coroutine_threadsafe` and never await. Same shape as the atlas /
QC / communities job tables.

**Transport is a cursor poll**, not SSE. Events are append-only with a monotonic
index, so a dropped request costs one round trip and never a message. Other
features here poll a job endpoint too; the handler timeout is 30 s and
`ThreadingMixIn` would hold an OS thread per open tab for a parked stream. The
event list is already the right shape for SSE if that becomes worth doing.

**Permission prompts** become an event, and `can_use_tool` blocks on an
`asyncio.Future` that `POST /api/agent/permission` resolves.

### Files

| File | What it is |
|---|---|
| [backend/agent.py](backend/agent.py) | Sessions, the event loop thread, the event list, permissions, the system prompt, the loopback tool routes |
| [backend/agent_events.py](backend/agent_events.py) | The event vocabulary both runtimes translate into, and what may be persisted |
| [backend/agent_policy.py](backend/agent_policy.py) | The permission rules, with no SDK anywhere — both paths pass through them |
| [backend/agent_providers/](backend/agent_providers/) | The registry and one module per runtime: `claude_sdk.py`, `codex_app_server.py`, `antigravity_cli.py` |
| [backend/agent_mcp_claude.py](backend/agent_mcp_claude.py) | The registry as an in-process MCP server |
| [backend/agent_mcp_stdio.py](backend/agent_mcp_stdio.py) | The registry as a stdio MCP server, with the loopback way back (HTTP for Codex, a Unix-domain socket for Antigravity) |
| [backend/agent_tools.py](backend/agent_tools.py) | The one tool registry: see / do / show |
| [backend/agent_kit.py](backend/agent_kit.py) | What its analysis scripts import |
| [backend/view_context.py](backend/view_context.py) | The one `view_context` schema — validation and the compact prompt summary — shared by every runtime |
| [backend/screenshot_validate.py](backend/screenshot_validate.py) | Server-side PNG + blank/black validation for an attached screenshot |
| [backend/serve.py](backend/serve.py) | Browser routes and loopback routes, all thin; the same-origin guard |
| [backend/connection_owner.py](backend/connection_owner.py) | Which account opened a connection, and refusing it if that is not the one that started the server |
| [frontend/js/viewContext.js](frontend/js/viewContext.js) | Builds `view_context` from `VIEWER`/`TABS`/`PANEL_REGISTRY`/`PANEL_RAIL`/`ATLAS`/`POLYGON` at send time |
| [frontend/js/assistant.js](frontend/js/assistant.js) | The panel, the entry lifecycle, the poll loop, the renderers, the screenshot toggle, the orb mounts |
| [backend/figure_schema.py](backend/figure_schema.py) | The one `interactive_figure` schema every caller imports: figure types, the spatial and fixed chart shapes, `validate`, `summarise`. Re-exports the three modules below |
| [backend/figure_core.py](backend/figure_core.py) | Versions, bounds, colormaps and the primitive checks every figure type shares |
| [backend/figure_links.py](backend/figure_links.py) | The link vocabulary, cell groups and indices, the check of links against a dataset, the cell fingerprint |
| [backend/figure_freeform.py](backend/figure_freeform.py) | `composed_chart` (marks) and `image_map` (clickable matplotlib PNG) |
| [frontend/js/interactiveFigure.js](frontend/js/interactiveFigure.js) | Fetches and validates a figure; renders spatial ones in deck.gl (2D or 3D) and hands charts to figureCharts.js |
| [frontend/js/figureCharts.js](frontend/js/figureCharts.js) | Heatmap, dot plot, bar chart and scatter chart, as SVG |
| [frontend/js/figureComposed.js](frontend/js/figureComposed.js) | `composed_chart`: any plot from marks, drawn through the chart shell |
| [frontend/js/figureImageMap.js](frontend/js/figureImageMap.js) | `image_map`: a matplotlib PNG with clickable regions |
| [frontend/js/figureLinks.js](frontend/js/figureLinks.js) | Links from a figure to the Cell View: resolution against the open dataset, spotlight ownership, debounced previews, gene and layer paint with restore, the dataset fingerprint |
| [docs/assistant_figures.md](docs/assistant_figures.md) | The figure reference the MODEL reads on demand: links, every helper, marks, recipes, bounds. The system prompt carries only the short version |
| [frontend/vendor/thinking-orbs/](frontend/vendor/thinking-orbs/) | `thinking-orbs-universal` 1.1.0, vendored (MIT, 3 files, 27 kB, no bundler). Loaded by dynamic `import()` from `assistant.js` — NOT a `<script type="module">` island, which would be deferred past the panel's synchronous construction. See its `NOTICE.md` |
| [frontend/vendor/katex/](frontend/vendor/katex/) | KaTeX 0.19.1, vendored (MIT): `katex.min.js`, `katex.min.css` and the woff2 fonts, for the formulas in the chat and markdown panels. See its `NOTICE.md` |
| [frontend/css/assistant.css](frontend/css/assistant.css) | Panel styling on the app's tokens |

### MCP tools

**All twenty-one, to every runtime.** The registry is one — `agent_tools.build_tools`
— and each adapter wraps the whole of it: in-process for the Claude SDK, over
stdio for Codex (and, over the same stdio server via a Unix-domain socket
loopback, Antigravity). Codex's grant is an explicit opt-in list so a tool
added tomorrow does not arrive by itself; it holds every tool of the registry.

| Tool | |
|---|---|
| `list_datasets` | what is converted here |
| `describe_dataset` | cells, genes, cell types, sections, columns — metadata-only, so instant even on a large atlas; `genes=[...]` looks names up (exact, case-insensitive, similar), with detection and the sections that did not measure each |
| `describe_sections` | per-section composition and covariates (condition / genotype / subject axes); degrades audibly on single-file datasets |
| `tissue_map` | one section's layout, measured the same way in any tissue: a text map of the most common type per square, and per type centre, extent, patches, clumping against shuffled labels, edge or inside, and the types it touches (`backend/spatial_tools.py`) |
| `get_view_context` | the full structured view of the viewer right now — camera, panels, paint, active gene, and (on an atlas) the loaded composition; see *View-awareness* above |
| `capture_view` | a picture of the Cell View as it is now (1280x800 or 640x400), returned to the model as an image; travels the viewer-action round trip but changes nothing, so no Autopilot gate (`agent_policy.VIEWER_READ_ACTIONS`) |
| `query_region` | what is in a circle, rectangle, polygon, around a cell type, or the selection: count, composition against the sections it lies in, and the lasso panel's screening gene ranking; a shape catches only cells of the sections the viewer shows, and on an atlas with no view it needs `section` |
| `neighbours_of` | which types surround one type within its section, against the other cells' labels shuffled 50 times; `target_cells_touching` is the share of the type's cells with at least one neighbour of each type, the Colocalization tab's k-NN row at the same k when the tab reads the same sections |
| `compare_cells` | the Compare tab's Wilcoxon (`diffexp.compute_diffexp`) between any two groups of cells — types, categories, sections, regions, the selection, or the rest of a group's sections; the full table goes to the run directory |
| `set_viewer_camera` | move the live browser's camera (pan/zoom/rotate/fit) — behind the notebook-scoped Off/Ask/Allow *Autopilot* gate; see *Permissions* above |
| `focus_on` | frame a cell type, a category level, a section, a box or the selection (1st-99th percentile of the loaded cells) — same gate |
| `set_viewer_tab` | activate one tab in the live browser's tab rail, the same `TABS.activate()` path a click makes — same gate, same applied/failed confirmation |
| `set_viewer_sections` | show, hide, keep only, show all, focus or unfocus sections, as the Sections tab does — same gate |
| `paint_values` | paint a per-cell result the model computed (a `.npy` in the run directory, atlas order on an atlas) as a temporary continuous or categorical layer with a key; the server maps atlas values onto the loaded composition — same gate |
| `set_viewer_paint` | set what colours the cells: cell type, one gene (raw or density, with a real colormap choice), up to three genes as an RGB overlay, a categorical field, a continuous field, or a neutral reset — through the SAME tabs.js/ridgeline.js/colors.js functions a click reaches; see *Paint control* above for the full kind list and what is deliberately not supported yet |
| `set_viewer_selection` | create, extend, shrink or clear the cell selection: explicit cells, a 2D polygon/rectangle in real dataset coordinates, or an axis-aligned 3D box — through the SAME `POLYGON.publishSelection()` every real Lasso/Rectangle/Slab selection funnels through; see *Selection control* above |
| `list_plugins` | installed community tools with full parameter schemas; optionally which can run on a given dataset |
| `run_plugin` | run one, through the same subprocess and limits the Run button uses; takes `section_filter` and `subset` (an index list, or `"selected"` for the lasso selection the browser sent with the message); big results are written to the run directory and summarized inline. On an atlas the tool reads every cell of the sections the viewer shows (or the selection was drawn on); an index list is in atlas order, and `cells` / `labels` come back in atlas order. **The subprocess always belongs to the PointillViz server**, whichever runtime asked — out-of-process it is started over the loopback route, because a tool started by a disposable child is a tool nothing will ever reap. Retries are deduplicated on a stable per-call id, so a repeated request joins the run in flight instead of starting a second |
| `list_analyses` | the Analysis Ledger: every result the user already computed in the app (DE, Moran rankings and hotspot maps, colocalization, communities, Cell Communication), indexed by reading the on-disk caches |
| `read_analysis` | one ledger entry in full — the same numbers the user saw, spilled to the run directory and summarized inline |
| `publish_panel` | the only way anything reaches the screen; five kinds — `figure`, `interactive_figure`, `markdown`, `table`, `metrics` — carries `dataset`, `n_cells` and a `script` derivation record (the code that produced the result, shown in a drawer under the panel) |

---

## Known limits of this proof of concept

- **A Stop costs Antigravity its process.** Its protocol has no cancel
  message, so every Stop discards the `agy` process and the next message
  reopens the conversation in a new one (see **Stop**). Nothing of the notebook
  is lost; the restart takes a few seconds.
- **Antigravity shows no reasoning text**, only a count of thinking tokens,
  and its models carry their effort in their id (see **Choosing a model and a
  thinking effort**).
- **Antigravity's sign-in check needs the network.** It is `agy models`,
  which asks Google's servers. Without an answer the runtime stays selectable
  and its card says the state is unknown.
- **Antigravity's commands run outside any sandbox of `agy`'s**, as Claude
  Code's do: what stands in front of a command is the Mode pill and the
  approval bar. Every tool call of `agy`'s is put to that gate by a hook, and a
  hook that cannot answer is a refused call.
- **Where Codex's own sandbox cannot start, an allowed command still fails
  once.** Codex runs a command it was allowed to run inside its sandbox, and on
  a machine that forbids the user namespaces that sandbox needs (many
  containers) the command fails before it starts. The model then asks to run
  it outside the sandbox, which is asked about again. On `Auto` this costs one
  failed call per session; on `Ask` each such command is asked about twice.
- **Codex's built-in web search is not asked about and leaves no drawer
  line.** It is a tool of the model's host, not of this machine, and Codex's
  protocol raises no approval for it. `WebFetch` and `WebSearch` on Claude
  Code, and `agy`'s web tools on Antigravity, do go through the approval bar.
- **Canvas control covers camera, tab, paint, sections and selection — not
  panel dock/float state.** `set_viewer_camera` (pan/zoom/rotate/fit),
  `focus_on`, `set_viewer_tab` (activate a tab through the same
  `TABS.activate()` path a click makes), `set_viewer_sections`,
  `set_viewer_paint`
  (`none`/`cell_type`/`gene`/`gene_density`/`multi_gene`/`categorical`/
  `continuous`, plus a real `colormap` — see *Paint control* above),
  `paint_values` and `set_viewer_selection`
  (`replace`/`add`/`remove`/`clear`, explicit cells, a 2D polygon/rectangle,
  or an axis-aligned 3D box — see *Selection control* above) all sit behind
  the notebook-scoped Off/Ask/Allow "Autopilot" setting — see
  *Permissions* above — and an unknown tab id, gene name or cell id is
  rejected with nothing changed. It cannot move a panel between
  docked/floating/minimized; that would be the same architecture (the same
  Off/Ask/Allow gate, the same browser-apply-and-confirm round trip, the same
  dataset-drift binding) extended to more tool bodies. Selection's own
  remaining gap: an arbitrary 3D volume shape (only the axis-aligned box is
  implemented — see *Selection control*'s own note).
- **A clickable matplotlib figure keeps its own colours.** It is a PNG
  drawn in the app's dark style, so it does not follow a switch to the light
  theme, and it does not zoom (charts drawn by the app do both). Re-drawing it
  in a second theme would need the script's own colour choices redone, which
  the PNG does not carry. Cell-index links (`cell_indices`, `cell_groups`)
  are refused on a sharded atlas, whose cell order the browser composes; link
  by field there.
- **No mid-turn "live view" refresh, and no assistant-triggered raw/
  unregistered dataset access.** `get_view_context` reports the view as it
  stood when the CURRENT message was sent, not a fresh snapshot fetched
  during a long-running turn — a separate "Live view sharing: Off / Current
  turn" permission, its own action-id-and-browser-ack round trip (the same
  shape `apply_viewer_action` establishes), would be needed for that.
  Similarly, there is no notebook-scoped flow for the user to explicitly hand
  the assistant a raw `.h5ad` file or an unregistered dataset folder to
  inspect — every dataset the assistant can see is one already converted and
  registered in this PointillViz install.
- **Atlas selections are strict, on purpose.** A lasso or slab selection
  (single-file dataset or sharded atlas) travels with each message
  (materialized as `runs/<session>/selection.json` [+ `selection.bin` for an
  atlas]; `run_plugin(subset="selected")` and `agent_kit.selection()` read
  it; it is cleared when a message carries none). On an atlas it is bound
  only together with its exact composition and a matching fingerprint — see
  *Atlas selections* above — so a recompose, a dataset switch, or a stale
  message between drawing the lasso and sending it gets a plain refusal
  instead of a silently misaligned analysis, more often than a single-file
  dataset would. Its indices are moved to the same cells at full detail; with
  its outline (a shape drawn on the tissue) the cells inside it that the viewer
  did not draw join it. A selection without an outline (a slab, a volume, a
  selection combined from several) holds the drawn cells, so a background or
  `rest` beside it is read at the drawn sample.
- **Image input only where it is verified.** `SUPPORTS_IMAGE_INPUT` is
  `False` on a runtime until its image input has been verified end to end; a
  provider whose flag is `False` still sees a screenshot's reference (via
  `get_view_context`) but not its pixels. All three runtimes have it `True`.
  See *Screenshots* above.
- **A CLI process that dies is restarted by the next message**, which
  continues the conversation: reopened from the runtime's own store, or carried
  into a new one as the notebook's record (see **Notebooks: going back, and
  continuing**). The carried record holds no tool output, so a model continuing
  that way re-reads files rather than remembering them.
- **Figures need an interpreter the shell may not choose.** `agent_kit.save`
  and the figure panel work, but the model runs its scripts through an ordinary
  login shell, and `python` there is whatever the user's PATH resolves — which
  can be a Python without matplotlib even when the server itself runs one with
  it, and then the model cannot make the figure. This affects every runtime
  identically; it is an environment gap, not a provider difference, and
  interpreter discovery is left as a shared improvement.
- **A user Stop is rendered as an error on the Claude path.** Codex reports
  `interrupted` and the entry closes neutrally; Claude's SDK reports a result
  marked as an error and the entry closes red. The behaviour is correct on both
  — the turn did stop — but the presentation disagrees; aligning it means
  changing Claude's events.
- **Stop and closing a session end the tool runs the session started.**
  Each `run_plugin` carries a run id (the request id), and `Session.interrupt`
  and `Session.close()` both call `cancel_plugin_runs()`, which cancels them
  through `plugins.cancel`: a process-group kill that also reaches anything
  the tool itself spawned. Tools have no time limit, so this is what ends a
  hung run the Assistant started. This is shared, provider-neutral code —
  identical for Claude, Codex and Antigravity. If a vendor drops its MCP
  child without a Stop, the run carries on in the server to its end.
- **A hard crash of the server process can leave a directory behind under
  `/tmp`.** Antigravity's own loopback socket normally lives inside the
  session's `run_dir`; only when that natural path would exceed AF_UNIX's
  length limit does it fall back to a directory of its own, created fresh
  per session with `mkdtemp` and mode 0700 — readable by nobody but the
  user who ran the server. A regular `close()`, however it is reached
  (Stop, the panel's Close button, the six-hour sweep), removes both that
  socket and that directory itself; nothing about the fallback changes
  that. What close() cannot do anything about is not running at all: if
  the whole server PROCESS is killed outright — a crash, a `kill -9`, a
  power loss — mid-session, its cleanup code never executes, and the
  session's randomly-named, user-only directory is simply left where
  `mkdtemp` put it. There is no automatic crash recovery or startup sweep
  for these leftovers; a directory found this way is evidence that a
  server process died uncleanly at some point, in the past — it is NOT
  evidence of a process still running now.
- **One conversation at a time per session.** Sending while it is working is
  refused rather than queued.
- **A notebook outlives its session.** Every event is written through to
  `runs/<session>/events.jsonl` as it is emitted. Reopening the panel replays
  the most recent notebook (a live one is re-adopted mid-turn), any other is
  opened from **Notebooks**, and figures resolve either way (both `poll` and the
  artifact route fall back to the on-disk record). Notebooks are listed and
  continued, not deleted: the panel has no way to remove one.

## Durability

The notebook is a durable record. `Session.emit` writes every event through to
`runs/<session>/events.jsonl`, `poll` and `artifact_path` fall back to the
on-disk record when the session is gone from the table, and the frontend
replays the last session on open — live sessions re-adopted mid-turn, dead
ones as a read-only record with figures resolving and approval records marked
expired rather than re-armed. Older notebooks are listed and continued from
**Notebooks**.

## Where to take it

The open directions are shared across runtimes rather than per provider:
interpreter discovery for figures, a policy for `run_plugin` that does not lean
on a prefix, richer tool-result states in the step lists, and a common
presentation for a user Stop.
