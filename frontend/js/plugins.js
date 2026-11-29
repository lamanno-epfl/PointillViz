/* ==========================================================================
   plugins.js — community tools, everything the user ever sees of them.

   A community tool is a manifest, a Python or R entry point, usually a pixi
   environment, and optional assets. The viewer generates the form, renders
   native results, and hosts a tool's custom views in opaque-origin sandboxed
   iframes. Tool scripts never execute in the parent document. There are no
   tool-specific host integrations.

   THE ONE SECURITY RULE ON THIS SIDE. A tool's strings are input from a
   stranger, not markup from this repo. Every place tool-supplied text reaches
   the page — a name, a description, a summary, a table cell, an axis label, a
   gate message, a source listing, a category name — it is written as a TEXT
   NODE. The summary is markdown, so it gets a parser that emits an AST of
   {text, strong, em, code} and a renderer that turns that AST into elements:
   `innerHTML` never sees a character a tool wrote. Figures arrive as data:
   URLs and are drawn through <img>, so a scripted SVG stays a picture. (The
   tool's own code is a different matter and this file says so out loud in
   the install dialog — see STORE_WARNING.)

   THE RESULT IS VISUAL FIRST. A run answers with the map, the curve, the
   matrix and the table, in that order, and with nothing above them. The words
   a tool writes — its description, its byline, and the summary it wrote for
   this run — live in the About drawer behind the header's info button, which
   grows a dot when a summary arrives while the drawer is shut. Prose at the
   head of the panel would push the picture below the fold on every run, and
   the picture is what a spatial tool exists to produce.

   PAINT PRIORITY follows ligandreceptor.js exactly, under the TOOLS tab's own
   id. That is not a placeholder: a tool is launched from Tools, and reusing
   the tab id is what makes TABS.hoverInfo find hoverText() below and what
   makes the tab strip's painting dot mean the same thing it means everywhere
   else. A run that finishes while the user has moved to another tab must not
   repaint under them (_applyPaintIfOwned); the Tools tab's onActivate puts the
   map back when they return.

   ONE WINDOW PER TOOL. Each installed tool gets its own floating window the
   first time it is opened (TOOL_WINDOW below): its own form, run, result and
   map, so two tools can be read side by side and a run keeps going while
   another tool is open. Every window carries the tool's name in its header
   and its icon on the minimize rail, which is what tells two of them apart.
   A window is a float-only user of the shared DOCKABLE_PANELS controller: it
   has no sidebar home to dock into, so it is created docked-but-detached and
   immediately undocked, which is the ONE code path in the app that places,
   wires and raises a floating panel.

   THE CANVAS HOLDS ONE MAP AND ONE ARROW FIELD. The window whose map was put
   on it last owns the map (PLUGINS._mapWindow): hover and the capture legend
   read that window, and closing it takes the map off. The arrows follow the
   same rule (PLUGINS._arrowsWindow). A run that ends while its window is out
   of sight paints nothing; its card in Tools says Running… while it works and
   Done (or Failed) until its window is seen again, and a notice says so.

   THE STORE IS NOT A PANEL. It is the lower part of the Community Tools group
   in the Tools tab, under the tools already installed: the registry's tools as
   cards with their own art, a name and one row of tags, an Install button and
   a link to the tool's page on the store website, where the words are. An
   install moves a card from the lower part to the upper one, and an uninstall
   moves it back. The install dialog is the app's ordinary .modal: choosing
   where a tool's packages go, and then watching the install, is one decision
   the rest of the screen should wait for.

   Globals used, all loaded before this file: GENE_CMAP / icefire / paletteForN
   / hexToRgb (colors.js), POLYGON (polygon.js), VIEWER (viewer.js), and —
   resolved lazily at call time, since tabs.js loads after this file — TABS,
   geneSearchSequence, colorbarHTML, panelHead, showModal (util.js).
   ========================================================================== */
(function () {
  "use strict";

  // The Tools tab's id, deliberately. See the header note on paint priority.
  const PAINT_KEY = "tools";
  const TOOL_DOCK_KEY = "pluginTool";

  // Gene lists are bounded at 200 rows everywhere else in the app (Genes tab,
  // Landscape, the dot plot); a manifest cannot opt out of that.
  const GENE_ROWS_SHOWN = 200;
  // The store part is read again when the Tools tab is shown and its listing
  // is older than this: the host's own INDEX_TTL_S, so a visit inside the
  // window costs no request and one after it shows what the registry has now.
  const STORE_STALE_MS = 5 * 60 * 1000;

  // Said in the install dialog, in these words, every time. The runner is not
  // a sandbox, and the moment a user is about to press Install is the only
  // moment that sentence can still change what they do.
  const STORE_WARNING =
    "A tool is arbitrary code that runs on this computer, with the permissions of " +
    "whoever started PointillViz: it can read and change anything they can. " +
    "Read its code before you install it.";

  // Every tool in the registry has a page on the store website, at one fixed
  // address per id. The website is the place for the README, the gate report
  // and the download; the app links there and never guesses another path.
  const STORE_PAGE_BASE = "https://store.pointillviz.com/tools/";

  // An install job is watched by polling /api/plugins/jobs: once a second is
  // enough for a stage that takes seconds to minutes, and the dialog shows the
  // last few lines of what pixi and the gates are saying.
  const JOB_POLL_MS = 1000;
  const JOB_LOG_LINES = 12;

  // A cell the tool has no answer for. The result contract makes NaN mean
  // exactly that, so it must read as ABSENCE: the neutral the viewer already
  // paints an unpainted silhouette with (viewer.js NEUTRAL_CONTEXT_RGB), at the
  // alpha the Genes tab uses for a non-expressing cell. Mapping NaN to the low
  // end of the ramp instead would be a lie with a number attached — "no
  // neighbours here" and "entropy 0" are different findings and would draw
  // identically.
  const NO_VALUE_RGBA = [
    ...(typeof NEUTRAL_CONTEXT_RGB !== "undefined" ? NEUTRAL_CONTEXT_RGB : [110, 120, 140]),
    55,
  ];

  // ========================================================================
  // Transport
  // ========================================================================
  // NOT apiJSON(). apiJSON throws on any non-2xx and keeps only `.error` off
  // the body, and for two of these routes the error body IS the payload: an
  // install rejection carries the validation report the tool author needs to
  // read, and a run failure carries the tool's own PluginError message and
  // traceback. Throwing those away and showing "HTTP 400" would make the one
  // moment the system has something useful to say the one moment it says
  // nothing. Every plugin route goes through here, so there is still exactly
  // one transport for them.
  async function pluginFetch(path, body, method) {
    const init = { method: method || (body === undefined ? "GET" : "POST") };
    if (body !== undefined) {
      init.headers = { "Content-Type": "application/json" };
      init.body = JSON.stringify(body);
    }
    let res, data = null;
    try {
      res = await fetch(path, init);
    } catch (err) {
      return { ok: false, status: 0, body: { status: "error", code: "network",
               message: String((err && err.message) || err) } };
    }
    try { data = await res.json(); } catch { data = null; }
    if (!data || typeof data !== "object") {
      data = { status: res.ok ? "ok" : "error", code: "bad_reply",
               message: `${path} → HTTP ${res.status}` };
    }
    return { ok: res.ok && data.status !== "error", status: res.status, body: data };
  }

  // One sentence out of any reply shape, so no caller has to guess which of
  // `message` / `error` / `reason` the route used.
  function errText(body, fallback) {
    if (!body) return fallback;
    return String(body.message || body.error || body.reason || fallback);
  }

  // ========================================================================
  // Safe markdown (the result's "summary")
  // ========================================================================
  // A DELIBERATELY tiny subset, and a parser rather than a sanitizer. Sanitizing
  // means starting from "anything is allowed" and subtracting, which is a list
  // you can be wrong about; parsing means starting from nothing and adding four
  // inline forms and two block forms, which is a list you cannot be wrong about
  // because everything else falls through as literal text.
  //
  // Links become their TEXT, not an <a>. A tool that can put a live link in the
  // panel can phish from inside the viewer, and a tool has no reason to need
  // one — the store page is where a tool gets to link out.
  const INLINE_RE =
    /(\*\*|__)([\s\S]+?)\1|(\*|_)([\s\S]+?)\3|`([^`]+)`|\[([^\]]*)\]\(([^)\s]*)\)/g;

  /** Markdown -> a plain AST. Pure: no DOM, no globals. */
  function parseSummary(text) {
    const src = String(text == null ? "" : text).replace(/\r\n?/g, "\n");
    const blocks = [];
    for (const raw of src.split(/\n{2,}/)) {
      const lines = raw.split("\n").map(l => l.trimEnd()).filter(l => l.trim() !== "");
      if (!lines.length) continue;
      const bullets = lines.every(l => /^\s*[-*+]\s+/.test(l));
      const numbers = lines.every(l => /^\s*\d+[.)]\s+/.test(l));
      if (bullets || numbers) {
        blocks.push({
          type: "list",
          ordered: numbers,
          items: lines.map(l => parseInline(l.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, ""))),
        });
      } else {
        // A hard-wrapped paragraph is one paragraph: joining on a space is what
        // every markdown renderer does, and splitting on the newline would put
        // a line break in the middle of a sentence the tool author wrapped at
        // 79 columns.
        blocks.push({ type: "p", spans: parseInline(lines.join(" ")) });
      }
    }
    return blocks;
  }

  /** One line of inline markdown -> [{kind:"text"|"strong"|"em"|"code", text}]. */
  function parseInline(line) {
    const spans = [];
    const push = (kind, text) => { if (text) spans.push({ kind, text }); };
    let at = 0;
    INLINE_RE.lastIndex = 0;
    let m;
    while ((m = INLINE_RE.exec(line)) !== null) {
      push("text", line.slice(at, m.index));
      if (m[2] !== undefined) push("strong", m[2]);
      else if (m[4] !== undefined) push("em", m[4]);
      else if (m[5] !== undefined) push("code", m[5]);
      else push("text", m[6] || m[7] || "");
      at = m.index + m[0].length;
    }
    push("text", line.slice(at));
    return spans;
  }

  const SPAN_TAG = { strong: "strong", em: "em", code: "code" };

  /** The AST -> real nodes. The only place summary text touches the page. */
  function renderSummary(text, host) {
    host.replaceChildren();
    for (const block of parseSummary(text)) {
      if (block.type === "list") {
        const list = document.createElement(block.ordered ? "ol" : "ul");
        list.className = "pvt-md-list";
        for (const spans of block.items) {
          const li = document.createElement("li");
          appendSpans(li, spans);
          list.appendChild(li);
        }
        host.appendChild(list);
      } else {
        const p = document.createElement("p");
        p.className = "pvt-md-p";
        appendSpans(p, block.spans);
        host.appendChild(p);
      }
    }
  }

  function appendSpans(parent, spans) {
    for (const s of spans) {
      const tag = SPAN_TAG[s.kind];
      if (!tag) { parent.appendChild(document.createTextNode(s.text)); continue; }
      const el = document.createElement(tag);
      el.textContent = s.text;                     // never innerHTML
      parent.appendChild(el);
    }
  }

  // ========================================================================
  // Small DOM helpers
  // ========================================================================
  // `text` is always assigned through textContent, so every call site is safe
  // by construction rather than by remembering to escape.
  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    return node;
  }
  function num(v) { return Number.isFinite(v) ? v.toLocaleString("en-US") : String(v ?? ""); }

  // ========================================================================
  // Ramp resolution (the result's "cells")
  // ========================================================================
  /**
   * The finite values' p1..p99, which is what the manifest promises when a
   * tool declares no `domain`. Pure; exported for the tests.
   *
   * Percentiles rather than min..max because one runaway cell — and a
   * neighbourhood statistic on a lone cell at the tissue edge produces them —
   * otherwise compresses every real value into the bottom of the ramp.
   */
  function quantileDomain(values) {
    const finite = [];
    for (let i = 0; i < values.length; i++) {
      const v = values[i];
      if (Number.isFinite(v)) finite.push(v);
    }
    if (!finite.length) return null;
    finite.sort((a, b) => a - b);
    const at = (p) => finite[Math.max(0, Math.min(finite.length - 1,
                        Math.round(p * (finite.length - 1))))];
    return [at(0.01), at(0.99)];
  }

  /**
   * The domain and the ramp a `cells` payload should be drawn with. Pure.
   *
   * `diverging` decides the RAMP, not only the domain, and it overrides
   * `colormap`. The manifest's colormap list is the five sequential gene maps,
   * and a sequential map on a symmetric domain puts zero — the value that
   * means "no signal" — in the middle of the ramp, where viridis is teal and
   * magma is purple: a strong colour standing for nothing. colors.js has
   * exactly one two-sided table with a neutral middle (ICEFIRE_LUT), so a
   * signed quantity gets it. Documented here because the result contract says
   * only "centres the ramp on zero" and leaves which ramp open.
   */
  function rampFor(cells) {
    const diverging = !!(cells && cells.diverging);
    // Over every value the tool returned (`values_all`, when the map shows
    // only the cells the viewer draws of them), so the ramp is the same at
    // every level of detail.
    let domain = Array.isArray(cells && cells.domain) && cells.domain.length === 2
      ? [Number(cells.domain[0]), Number(cells.domain[1])]
      : quantileDomain((cells && (cells.values_all || cells.values)) || []);
    if (!domain || !Number.isFinite(domain[0]) || !Number.isFinite(domain[1])) domain = [0, 1];
    if (diverging) {
      const m = Math.max(Math.abs(domain[0]), Math.abs(domain[1])) || 1;
      domain = [-m, m];
    }
    // A flat field still has to draw: a zero-width domain divides by zero and
    // paints every cell NaN, which would look exactly like "the tool returned
    // nothing".
    if (domain[1] <= domain[0]) domain = [domain[0] - 0.5, domain[0] + 0.5];
    const name = String((cells && cells.colormap) || "viridis");
    // "icefire" is accepted by NAME as well, not only implied by `diverging`:
    // it is the id colors.js uses and the one a tool author reading that file
    // will reach for, and refusing it there would silently downgrade a signed
    // statistic to a one-sided ramp.
    const known = name === "icefire"
      || (typeof GENE_CMAP !== "undefined" && GENE_CMAP.has(name));
    return {
      diverging, domain,
      colormap: diverging ? "icefire" : (known ? name : "viridis"),
    };
  }

  // ========================================================================
  // A run reads every cell; the viewer draws some of them
  // ========================================================================
  /**
   * The drawn cells' rows in what a run read: for each drawn cell i (its
   * index in the viewer's composition `drawn`), map[i] is its index in `read`,
   * the composition the tool read (the same sections, in the same order, with
   * at least as many rows of each). A section's drawn rows are the first rows
   * of its rows in both. Null when the two are the same cells; undefined when
   * they cannot be matched (other sections, or fewer rows read than drawn).
   * Pure; exported for the tests.
   */
  function drawnRows(drawn, read) {
    if (!Array.isArray(drawn) || !Array.isArray(read) || drawn.length !== read.length) {
      return undefined;
    }
    let n = 0, same = true;
    for (let s = 0; s < drawn.length; s++) {
      const d = drawn[s] || {}, r = read[s] || {};
      const dc = Number(d.count), rc = Number(r.count);
      if (String(d.section_id) !== String(r.section_id) || !Number.isInteger(dc)
          || !Number.isInteger(rc) || dc < 0 || dc > rc) return undefined;
      if (dc !== rc) same = false;
      n += dc;
    }
    if (same) return null;
    const map = new Int32Array(n);
    let at = 0, start = 0;
    for (let s = 0; s < drawn.length; s++) {
      const dc = Number(drawn[s].count);
      for (let i = 0; i < dc; i++) map[at + i] = start + i;
      at += dc;
      start += Number(read[s].count);
    }
    return map;
  }

  /**
   * A result whose per-cell kinds (`cells`, `labels`, in every sweep step)
   * hold one value per cell the tool read, re-indexed for the cells the
   * viewer draws: `values` becomes the drawn cells' values (`map` from
   * drawnRows) and `values_all` keeps the tool's own, which the colour ramp
   * and the category counts are taken over. Every other kind is not indexed
   * by cells (vectors carry coordinates, tables and charts are not per cell)
   * and passes through unchanged. Null when a per-cell array does not have
   * one value per cell read (`nRead`): such an answer cannot be placed on
   * the cells, and is not guessed at. Pure; exported for the tests.
   */
  function drawnResult(result, map, nRead) {
    if (!result || typeof result !== "object" || !map) return result;
    const out = { ...result };
    for (const kind of ["cells", "labels"]) {
      const block = result[kind];
      if (!block || !Array.isArray(block.values)) continue;
      const all = block.values;
      if (all.length !== nRead) return null;
      const values = new Array(map.length);
      for (let i = 0; i < map.length; i++) values[i] = all[map[i]];
      out[kind] = { ...block, values, values_all: all };
    }
    if (result.sweep && Array.isArray(result.sweep.steps)) {
      const steps = [];
      for (const step of result.sweep.steps) {
        const mapped = (step && !step.error) ? drawnResult(step, map, nRead) : step;
        if (mapped === null) return null;
        steps.push(mapped);
      }
      out.sweep = { ...result.sweep, steps };
    }
    return out;
  }

  /** t in [0,1] -> [r,g,b], through the SAME LUTs the rest of the app samples. */
  function rampColor(colormap, t) {
    if (colormap === "icefire" && typeof icefire === "function") return icefire(t);
    if (typeof GENE_CMAP !== "undefined") return GENE_CMAP.color(t, colormap);
    return [Math.round(255 * t), Math.round(255 * t), Math.round(255 * t)];
  }

  /** The CSS gradient for a colorbar, generated FROM the LUT above. */
  function rampCss(colormap) {
    if (colormap === "icefire") {
      return (typeof ICEFIRE_CSS !== "undefined") ? ICEFIRE_CSS : null;
    }
    if (typeof GENE_CMAP !== "undefined") return GENE_CMAP.cssGradient(colormap);
    return null;
  }

  /** True when every non-null entry of a column is a number. Pure. */
  function columnIsNumeric(rows, col) {
    let seen = false;
    for (const row of rows) {
      const v = row[col];
      if (v == null) continue;
      if (typeof v !== "number" || !Number.isFinite(v)) return false;
      seen = true;
    }
    return seen;
  }

  /** A number the way a result table should show it. Pure. */
  function fmtNumber(v) {
    if (v == null) return "—";
    if (typeof v !== "number") return String(v);
    if (!Number.isFinite(v)) return "—";
    if (v === 0) return "0";
    const a = Math.abs(v);
    if (a >= 1e6 || a < 1e-3) return v.toExponential(2);
    if (Number.isInteger(v)) return v.toLocaleString("en-US");
    return v.toFixed(a >= 100 ? 1 : a >= 1 ? 3 : 4);
  }

  // ========================================================================
  // The module
  // ========================================================================
  const PLUGINS = {
    // ---- installed-tool state -------------------------------------------
    _datasetName: null,
    _list: null,              // [{manifest, available, reason}] as normalised below
    _listError: null,
    _listLoading: false,
    _listToken: 0,
    _groupEl: null,           // the Community Tools section inside the Tools tab
    _toolsPanel: null,        // the Tools tab panel that section lives in
    _ctx: null,
    // /api/plugins/system: {gpu, gpu_name, pixi, shared_available, shared_reason, …}.
    // The machine's, not the dataset's, so it survives a dataset switch.
    _system: null,
    _systemPromise: null,

    // ---- the tool windows (TOOL_WINDOW) ----------------------------------
    _windows: new Map(),      // tool id -> its window, from the first open to a dataset switch
    // The window opened, clicked or brought back last. A call PLUGINS does
    // not answer itself (run, cancelRun, resultParams, …) and the window
    // fields read through PLUGINS (_toolEl, _result, …) are that window's.
    _activeId: null,
    _mapWindow: null,         // the window whose map the Tools paint shows
    _arrowsWindow: null,      // the window whose arrows PVVectorGlyphs draws

    // ---- the Tool Store part of the group ---------------------------------
    _storeTools: null,        // the registry index's tools, as /api/plugins/store sends them
    _storePlaceholders: null, // [{id, name, description}]: shown as Coming soon, never installable
    _storeError: null,        // the host's sentence when the store could not be read
    _storeLoading: false,
    _storeToken: 0,
    _storeAt: 0,              // Date.now() when the last listing arrived (or failed to)
    _storeGen: 0,             // refreshes so far; part of every art URL, see _storeArt()
    _revealPending: false,    // openStore() is waiting for both lists to land, see _revealStore()
    _pillKey: "",             // the Update pills the installed cards were drawn with, see _updateKey()

    // ---- the install dialog ----------------------------------------------
    // {source, name, version, language, gpu, env, choice, view, …}: one
    // install from choosing an environment to its last gate. `view` is
    // choose | checking | warn | progress | done | error.
    _installEl: null,
    _installOpen: false,
    _install: null,
    _jobPollMs: JOB_POLL_MS,

    // ====================================================================
    // Lifecycle
    // ====================================================================
    // Called from viewer.js's central dataset-switch cleanup, beside
    // PANEL_RAIL.reset(). It has to run THERE rather than lazily on the next
    // Tools build(), for the same reason the dockable panels do: a floating
    // tool window lives in document.body, so TABS.build()'s wipe of #tab-panels
    // never reaches it, and a result computed against the previous dataset's
    // cell indices would stay on screen — and stay paintable — over a dataset
    // whose cells are different cells.
    reset() {
      // Every window is DESTROYED, not hidden: its contents are a form built
      // from one dataset's fields and a result indexed by one dataset's cells.
      // A run still going has nobody left to answer, so destroy() tells the
      // server to stop it rather than leaving it to finish for nothing.
      for (const w of this._windows.values()) w.destroy();
      this._windows.clear();
      this._activeId = null; this._mapWindow = null; this._arrowsWindow = null;
      this._listToken++;
      this._storeToken++;
      this._datasetName = null;
      this._list = null; this._listError = null; this._listLoading = false;
      this._groupEl = null; this._toolsPanel = null; this._ctx = null;
      // The store part goes with the Tools panel TABS.build() is about to
      // replace; the next dataset's Tools tab reads the listing again, which
      // the host answers from its own cache.
      this._storeTools = null; this._storePlaceholders = null;
      this._storeError = null; this._storeLoading = false; this._storeAt = 0;
      this._revealPending = false; this._pillKey = "";
      // The install dialog is left alone: an install belongs to the computer,
      // not to the dataset on screen, and it carries on across the switch.
    },

    // An atlas recomposition keeps the dataset and replaces its cell index
    // space, without passing through VIEWER.open() and reset(). Every window's
    // result is indexed by the composition it ran on, and a run still going
    // will answer in the old indices; each window stays open, with its form as
    // the user left it, and says why its result went.
    onCompositionChanged() {
      for (const w of this._windows.values()) w.onCompositionChanged();
      this._renderRunBadges();
    },

    // ====================================================================
    // (a) The Community Tools group in the Tools tab
    // ====================================================================
    // Called from tabs.js's Tools build(), AFTER it has grouped its own
    // launchers, so this section is always last. It owns everything below its
    // own heading and nothing above it.
    mountToolsGroup(panel, ctx) {
      if (!panel) return null;
      const host = panel.querySelector(".tools-launcher-list");
      if (!host) return null;
      this._toolsPanel = panel;
      this._ctx = ctx;
      const name = (ctx && ctx.meta && ctx.meta.name) || null;
      if (this._datasetName !== name) { this._datasetName = name; this._list = null; }

      const section = el("section", "tools-launcher-group pvt-group");
      section.setAttribute("aria-labelledby", "tools-group-community");
      const heading = el("h3", "tools-launcher-group-title", "Community Tools");
      heading.id = "tools-group-community";
      // THE SAME HEAD AS THE BUILT-IN GROUPS — tick and count —
      // because a community group that looked different would read as
      // second-class, which is the same principle _card() already follows for
      // the cards themselves. aria-labelledby points at the <h3> alone, so the
      // section's accessible name is the heading's and the count stays
      // aria-hidden. The count is filled by _renderCards(), which is where the
      // number first exists: this list arrives from a fetch.
      const head = el("div", "tools-launcher-group-head");
      const count = el("span", "tools-group-count", "");
      count.setAttribute("aria-hidden", "true");
      head.append(heading, count);
      // TWO PARTS, IN THIS ORDER: what is on this computer, then what the
      // store has that is not. One group rather than two, so the store reads
      // as where the cards above come from.
      section.append(head, this._installedPart(), this._storePart());
      host.appendChild(section);
      this._groupEl = section;

      this._renderCards();
      this._renderStore();
      if (!this._list && !this._listLoading) this._loadInstalled();
      if (!this._storeTools && !this._storeLoading) this._loadStore(false);
      return section;
    },

    // The installed tools: launcher cards, opened by a click as the built-ins
    // are, and the one other way to get a tool, a file.
    _installedPart() {
      const part = el("section", "pvt-part pvt-part-installed");
      part.setAttribute("aria-labelledby", "pvt-part-installed-title");
      const head = el("div", "pvt-part-head");
      const title = el("h4", "pvt-part-title", "Installed");
      title.id = "pvt-part-installed-title";
      const install = el("button", "btn-mini pvt-install-file", "Install from file");
      install.type = "button";
      // A hidden <input type=file> rather than a drop zone: the picker is the
      // one file-choosing affordance the OS already gives every user, and a
      // drop zone would be a second one with its own failure modes.
      const picker = el("input", "pvt-file-input");
      picker.type = "file";
      picker.accept = ".pvtool,application/zip";
      picker.hidden = true;
      picker.onchange = () => {
        const file = picker.files && picker.files[0];
        picker.value = "";                       // re-picking the SAME file must fire again
        if (file) this.installFromFile(file);
      };
      install.onclick = () => picker.click();
      head.append(title, install, picker);
      const list = el("div", "tools-launcher-group-list pvt-card-list");
      const status = el("p", "muted pvt-group-status");
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      part.append(head, list, status);
      return part;
    },

    // The store, live: the registry's index as the host last read it, with a
    // refresh that reads it again now. Focusable (tabindex -1) only so that
    // openStore() can land on it.
    _storePart() {
      const part = el("section", "pvt-part pvt-part-store");
      part.setAttribute("aria-labelledby", "pvt-part-store-title");
      part.tabIndex = -1;
      const head = el("div", "pvt-part-head");
      const title = el("h4", "pvt-part-title", "Tool Store");
      title.id = "pvt-part-store-title";
      // Lit while the cards below are the registry's current answer; the
      // tooltip says when that answer came. Decoration for the eye only: the
      // status line is what a screen reader hears.
      const live = el("span", "pvt-store-live");
      live.setAttribute("aria-hidden", "true");
      const refresh = el("button", "btn-mini pvt-store-refresh");
      refresh.type = "button";
      refresh.setAttribute("aria-label", "Refresh the store");
      refresh.title = "Refresh";
      const glyph = el("span", "material-symbols-outlined", "refresh");
      glyph.setAttribute("aria-hidden", "true");
      refresh.append(glyph);
      refresh.onclick = () => this.refreshStore();
      head.append(title, live, refresh);
      const grid = el("ul", "tools-launcher-group-list pvt-store-grid");
      grid.setAttribute("aria-label", "Tools in the store");
      const status = el("p", "muted pvt-store-status");
      status.setAttribute("role", "status");
      status.setAttribute("aria-live", "polite");
      part.append(head, grid, status);
      return part;
    },

    // Returns its promise: an install has something to say and the refresh it
    // triggers rewrites the very line it would say it on, so the caller has to
    // be able to wait for the refresh and speak afterwards.
    async _loadInstalled() {
      const token = ++this._listToken;
      this._listLoading = true; this._listError = null;
      this._renderCards();
      const dataset = encodeURIComponent(this._datasetName || "");
      const res = await pluginFetch(`/api/plugins?dataset=${dataset}`);
      if (token !== this._listToken) return;
      this._listLoading = false;
      if (!res.ok) {
        this._listError = errText(res.body, "The installed tools could not be listed.");
        this._list = null;
      } else {
        // The route flattens the manifest INTO the row (backend/plugins.py) and
        // adds `available` / `reason` for the named dataset, plus where the tool
        // came from (`source`), how it was installed (`mode`: own, shared or
        // app), its `language` and its `gpu`. Lifting it back out once, here,
        // is what lets everything below talk about a manifest without also
        // seeing installed_at and source.
        //
        // A row can also be a plugin directory whose plugin.json will not parse:
        // it carries `error` and no params or outputs, and it is listed ON
        // PURPOSE so the user can remove it. It arrives with available:false, so
        // it lands in the disabled-with-reason path like any other blocked tool.
        this._list = (res.body.plugins || []).filter(p => p && p.id).map(p => ({
          manifest: p,
          available: p.available !== false && !p.error,
          reason: String(p.reason || p.error || ""),
        }));
      }
      this._renderCards();
      this._renderStore();              // what is installed leaves the store part
      this._revealStore();
    },

    _renderCards() {
      const section = this._groupEl;
      if (!section || !section.isConnected) return;
      const list = section.querySelector(".pvt-card-list");
      const status = section.querySelector(".pvt-group-status");
      // Cleared with the cards it counts: an uninstall that empties the list
      // returns below before the count is written again.
      const count = section.querySelector(".tools-group-count");
      list.replaceChildren();
      status.replaceChildren();
      if (count) count.textContent = "";
      // The Update pills these cards are about to carry, so a store listing
      // that offers nothing new can leave the cards alone (_loadStore).
      this._pillKey = this._updateKey();
      // A validation report belongs to ONE install. It is appended after the
      // status line, so it survives a re-render that rewrote that line and
      // would otherwise sit under an unrelated message from the next install.
      const stale = section.querySelector(".pvt-report");
      if (stale) stale.remove();

      if (this._listLoading && !this._list) {
        status.textContent = "Looking for installed tools…";
        this._syncBuiltinEmptyNote();
        return;
      }
      if (this._listError) {
        status.textContent = this._listError;
        status.classList.add("pvt-err");
        this._syncBuiltinEmptyNote();
        return;
      }
      status.classList.remove("pvt-err");
      const tools = this._list || [];
      if (!tools.length) {
        // One line, not an empty box: the store right under it is the
        // invitation, and a part that vanished would leave its heading
        // pointing at nothing.
        status.textContent = "No community tools are installed.";
        this._syncBuiltinEmptyNote();
        return;
      }
      // Available first, then alphabetical: a tool this dataset cannot run is
      // still shown (see below) but must not push runnable ones down the list.
      const order = tools.slice().sort((a, b) =>
        (a.available === b.available)
          ? String(a.manifest.name || a.manifest.id)
              .localeCompare(String(b.manifest.name || b.manifest.id))
          : (a.available ? -1 : 1));
      for (const entry of order) list.appendChild(this._slot(entry));
      // Written in the same childList batch as the cards it counts, so the
      // Tools gallery's late-cards observer sees one mutation rather than two.
      if (count) count.textContent = order.length ? String(order.length) : "";
      this._syncBuiltinEmptyNote();
    },

    // tabs.js prints "No analysis tools are available for this dataset." when
    // none of the BUILT-IN launchers apply. With community tools listed right
    // below it that sentence becomes false, so it is suppressed rather than
    // left to contradict the cards under it. Reverted the moment the list is
    // empty again, so a dataset with no tools at all still says so.
    _syncBuiltinEmptyNote() {
      const panel = this._toolsPanel;
      if (!panel || !panel.isConnected) return;
      const note = panel.querySelector(".tools-empty");
      if (note) note.hidden = !!(this._list && this._list.length);
    },

    // The card, plus the two controls a card cannot carry itself.
    //
    // A launcher card is a single native <button> — that is the built-ins' rule
    // and nested actions are invalid inside one — so an UNAVAILABLE card, being
    // disabled, has no clickable surface at all. Uninstall lives inside the tool
    // panel, which an unavailable tool cannot open, and a plugin directory whose
    // plugin.json will not parse is listed precisely so it CAN be removed. The
    // Remove button therefore sits outside the card, in a wrapper, and only for
    // the tools that have no other way to be acted on. The Update pill, for a
    // tool the store has a newer version of, lives in the same wrapper for the
    // same reason: pressing it must update the tool, not open it.
    _slot(entry) {
      const card = this._card(entry);
      const update = this._storeUpdate(entry.manifest);
      let node = card;
      if (!entry.available || update) {
        const inner = el("div", "pvt-card-slot");
        inner.append(card);
        if (update) inner.append(this._updatePill(entry.manifest, update));
        if (!entry.available) {
          const remove = el("button", "btn-mini pvt-card-remove", "Remove");
          remove.type = "button";
          remove.setAttribute("aria-label",
            `Remove ${entry.manifest.name || entry.manifest.id}`);
          remove.onclick = () => this.uninstall(entry.manifest.id);
          inner.append(remove);
        }
        node = inner;
      }
      // Every card in the gallery — built-in or community — sits in a
      // .tools-card-slot, which is what lets its "?" be a SIBLING of a
      // <button> that may not contain it. The wrapper above
      // sits nested inside it, so the Remove button is one level deeper and
      // a descendant query from the panel still finds it. The guard keeps the
      // headless test harness for this file, which never defines TOOLS_GALLERY,
      // on the bare path.
      return (typeof TOOLS_GALLERY !== "undefined" && TOOLS_GALLERY.slotFor)
        ? TOOLS_GALLERY.slotFor(node) : node;
    },

    // The store's entry for an installed tool when the store has a NEWER
    // version of it, else null. An installed tool is never offered again in
    // the store part; a newer version is said on its own card instead.
    _storeUpdate(m) {
      const t = (this._storeTools || []).find(x => x.id === m.id);
      return t && newerVersion(t.version, String(m.version || "")) ? t : null;
    },

    // Which installed tools would carry a pill right now, as one string: what
    // tells _loadStore whether the cards need drawing again.
    _updateKey() {
      return (this._list || []).map(e => {
        const t = this._storeUpdate(e.manifest);
        return t ? `${e.manifest.id}@${t.version}` : "";
      }).filter(Boolean).join(",");
    },

    // A small gold "Update" on the installed card. Its own focusable <button>,
    // a SIBLING of the card's (plugins.css puts it in the card's head, beside
    // the "?"), so a press opens the install dialog as an update and never the
    // tool's panel. On the Tools page's compact cards plugins.css draws it as
    // a glyph. Named in full for a screen reader: the visible word is one.
    _updatePill(m, t) {
      const name = String(m.name || m.id);
      const pill = el("button", "pvt-card-update", "Update");
      pill.type = "button";
      pill.dataset.updateId = String(m.id);
      pill.dataset.updateName = name;
      pill.dataset.updateTo = String(t.version);
      pill.title = `v${m.version || "?"} is installed; the store has v${t.version}.`;
      pill.onclick = (e) => {
        if (e && typeof e.stopPropagation === "function") e.stopPropagation();
        this.updateFromStore(m.id);
      };
      this._paintPill(pill);              // which also gives it its name
      return pill;
    },

    // While an update runs, its pill says so: busy and named for it, written
    // in place rather than by a re-render that would rebuild every card under
    // the user's pointer. The word stays "Update", so the pill keeps the width
    // the card's title leaves it (plugins.css).
    _paintPill(pill) {
      const running = this._installRunning() && this._install.source
        && this._install.source.id === pill.dataset.updateId;
      const label = `${running ? "Updating" : "Update"} ${pill.dataset.updateName} ` +
                    `to v${pill.dataset.updateTo}`;
      pill.classList.toggle("is-busy", !!running);
      if (pill.getAttribute("aria-label") !== label) pill.setAttribute("aria-label", label);
      if (running) pill.setAttribute("aria-busy", "true");
      else pill.removeAttribute("aria-busy");
    },

    _renderUpdatePills() {
      const section = this._groupEl;
      if (!section || !section.isConnected) return;
      section.querySelectorAll(".pvt-card-update").forEach(pill => this._paintPill(pill));
    },

    // ONE CONSTRUCTION FOR A STORE DEEP LINK, called from two places — the
    // store card, and provenance(), which the About drawer and the gallery's
    // pill read. The store website gives every registry tool the page
    // /tools/<id>/, and that page is where its README, its source, its gate
    // report and its download live.
    storePageUrl(id) {
      if (!id) return null;
      return `${STORE_PAGE_BASE}${encodeURIComponent(id)}/`;
    },

    // WHERE A TOOL CAME FROM — four states, not two, and the difference is not
    // academic. backend/plugins.py defaults a plugin directory with no
    // .pv_source.json sidecar to {kind: "local"}, and a hand-copied tool may
    // exist in no store at all. A two-state badge would call those "from the
    // store" and link them to a page that does not list them.
    provenance(id) {
      const row = (this._list || []).find(e => e.manifest && e.manifest.id === id);
      const src = (row && row.manifest && row.manifest.source) || null;
      const kind = (src && src.kind) || "unknown";
      // NEVER A DEAD ANCHOR: only a store tool can have a link at all. Every
      // other kind renders as a badge with no <a>.
      return { kind, url: kind === "store" ? this.storePageUrl(id) : null };
    },

    // One card, in the built-in launchers' visual language: same
    // .tool-launcher-card, same title row, same two-fact meta grid. A community
    // tool that looked different would read as second-class, and it is not.
    _card(entry) {
      const m = entry.manifest;
      const card = el("button", "tool-launcher-card pvt-card");
      card.type = "button";
      // A DATA ATTRIBUTE, NOT A CLASS. Five systems key on the card's
      // `tool-launcher-<key>` classes; this is how the gallery asks a community
      // card which manifest it stands for without adding a sixth thing that
      // looks like one.
      card.dataset.pvtId = m.id;
      const name = String(m.name || m.id);
      const version = m.version ? `v${m.version}` : "";
      const author = String(m.author || "").replace(/\s*<[^>]*>\s*/, "").trim();

      const titleRow = el("span", "tool-launcher-title-row");
      const stack = el("span", "tool-launcher-title-stack");
      stack.append(el("span", "tool-launcher-title", name));
      stack.append(el("span", "tool-launcher-subtitle",
        [author, version].filter(Boolean).join(" · ") || "community tool"));
      titleRow.append(stack);
      const open = el("span", "tool-launcher-open");
      if (entry.available) {
        open.append(document.createTextNode("Open "));
        const arrow = el("span", null, "→");
        arrow.setAttribute("aria-hidden", "true");
        open.append(arrow);
      } else {
        open.textContent = "Unavailable";
        open.classList.add("pvt-open-off");
      }
      titleRow.append(open);

      const content = el("span", "tool-launcher-content");
      const preview = el("span", "tool-launcher-preview pvt-preview");
      preview.setAttribute("aria-hidden", "true");
      // Material Symbols, the same icon set the tab rail uses, so a manifest's
      // `icon` costs the bundle nothing and a tool without one still gets a
      // mark rather than an empty box.
      const glyph = el("span", "material-symbols-outlined pvt-preview-icon",
        String(m.icon || "extension"));
      // The run state, on the picture's corner: a span, as everything inside a
      // launcher <button> must be, and outside the title stack the gallery's
      // search reads. _paintRunBadge() writes it.
      const badge = el("span", "pvt-card-run");
      badge.hidden = true;
      if (m.has_preview) {
        // The bundle's own 240x140 card art, in the same slot
        // and the same two classes toolpreviews.js uses for the one built-in
        // raster preview — so sizing and `object-fit: contain` are inherited
        // and a community card lands in exactly a built-in's proportions.
        // Referenced through an <img>, not inlined: that is what keeps a
        // scripted SVG inert, and the route's CSP covers a direct open.
        const img = el("img", "tlp tlp-img");
        img.src = `/api/plugins/preview?id=${encodeURIComponent(m.id)}`;
        img.alt = "";
        img.setAttribute("role", "presentation");
        img.draggable = false;
        img.decoding = "async";
        img.loading = "lazy";
        // has_preview was true when the list was fetched. An uninstall between
        // then and the load leaves a broken-image box, which is strictly worse
        // than the glyph this tool would otherwise have had.
        img.onerror = () => {
          preview.classList.remove("pvt-preview-art");
          preview.replaceChildren(glyph, badge);
        };
        preview.classList.add("pvt-preview-art");
        preview.appendChild(img);
      } else {
        preview.appendChild(glyph);
      }
      preview.appendChild(badge);
      const meta = el("span", "tool-launcher-meta");
      meta.append(this._fact("Shows", [String(m.description || "").trim() || "No description."]));
      if (entry.available) {
        const kinds = [...(m.outputs || []), ...(m.optional_outputs || [])].map(k => KIND_LABEL[k] || k);
        meta.append(this._fact("Draws", kinds.length ? kinds : ["—"]));
      } else {
        // The reason, on the card, always. A tool the user installed and cannot
        // find is indistinguishable from a failed install; a tool that says
        // "needs cell-type annotation, which this dataset does not have" is a
        // finished thought and needs no support request.
        meta.append(this._fact("Not here", [entry.reason || "not available for this dataset."]));
      }
      content.append(preview, meta);
      card.append(titleRow, content);

      if (entry.available) {
        card.setAttribute("aria-label", `Open ${name}`);
        card.onclick = () => this.openTool(m.id);
      } else {
        card.disabled = true;
        card.classList.add("pvt-card-off");
        card.setAttribute("aria-label", `${name} — ${entry.reason}`);
        card.title = `${name} ${entry.reason}`;
      }
      card.dataset.pvtName = name;
      this._paintRunBadge(card);
      return card;
    },

    _fact(kicker, lines) {
      const fact = el("span", "tool-launcher-fact");
      fact.append(el("span", "tool-launcher-kicker", kicker));
      for (const line of lines) fact.append(el("span", null, line));
      return fact;
    },

    // ---- the run state on a card -----------------------------------------
    // Running… while the tool's run is going; Done or Failed when it ended
    // with its window out of sight, until that window is seen. Written in
    // place, so no card is rebuilt under the pointer. The state joins the
    // card's name too, since the badge sits inside an aria-hidden picture.
    _paintRunBadge(card) {
      const badge = card && card.querySelector(".pvt-card-run");
      if (!badge) return;
      const w = this._windows.get(card.dataset.pvtId);
      const state = !w ? "" : w._running ? "running" : (w._unseen || "");
      const word = RUN_BADGE[state] || "";
      badge.hidden = !state;
      badge.textContent = word;
      badge.dataset.state = state;
      if (card.disabled) return;
      const name = card.dataset.pvtName || card.dataset.pvtId;
      const label = state ? `Open ${name}, ${RUN_BADGE_SAID[state]}` : `Open ${name}`;
      if (card.getAttribute("aria-label") !== label) card.setAttribute("aria-label", label);
    },

    _renderRunBadges() {
      const section = this._groupEl;
      if (!section || !section.isConnected) return;
      section.querySelectorAll(".pvt-card").forEach(card => this._paintRunBadge(card));
    },

    // ====================================================================
    // (b, c) The tool windows: one per tool, each its own form, run, result
    // ====================================================================
    // Opens the tool's window: built the first time, brought forward (or back
    // from the minimize rail) after that. Nothing in any other window changes.
    openTool(id) {
      const entry = (this._list || []).find(p => p.manifest.id === id);
      if (!entry || !entry.available) return false;
      let w = this._windows.get(id);
      if (!w) {
        w = makeToolWindow(entry.manifest);
        this._windows.set(id, w);
      }
      this._activeId = id;
      // Whether there is a GPU is a question for the computer, asked once, and
      // only for a tool that could use one.
      if (entry.manifest.gpu && !this._system) {
        this._loadSystem().then(() => {
          if (this._windows.get(id) === w && w._toolEl) w._renderRunState();
        });
      }
      const opened = w.open();
      this._renderRunBadges();
      return opened;
    },

    // The notice's Open: from the Tools page the tool's window would open
    // behind the gallery, so the page is left first, the way a card click
    // leaves it.
    revealTool(id) {
      if (typeof TOOLS_GALLERY !== "undefined" && TOOLS_GALLERY.isOpen()) {
        TOOLS_GALLERY.backToViewer({ restoreFocus: false });
      }
      return this.openTool(id);
    },

    // Without an id, the active window.
    closeTool(id) {
      const w = id == null ? this._activeWindow() : this._windows.get(id);
      return w ? w.close() : false;
    },

    // The active window's Run, and the parameters of its result: false and
    // null when there is no window, as for a window with nothing to run.
    async run(opts) {
      const w = this._activeWindow();
      return w ? w.run(opts) : false;
    },
    resultParams() {
      const w = this._activeWindow();
      return w ? w.resultParams() : null;
    },

    // PANEL_REGISTRY.deactivateScope("viewer") on leaving the Spatial
    // Workspace. Hide, never destroy — the same contract every floating
    // analysis panel keeps.
    hideForViewExit() {
      let any = false;
      for (const w of this._windows.values()) any = w.hideForViewExit() || any;
      return any;
    },

    // A window's result counts as seen once its window is on screen. Leaving
    // the Tools page puts every open window back in view without touching
    // any of them, so TOOLS_GALLERY says when that happens.
    markShownSeen() {
      for (const w of this._windows.values()) {
        if ((w._unseen || w._showOnSeen) && w._onScreen()) w._seen();
      }
    },

    window(id) { return this._windows.get(id) || null; },
    _activeWindow() { return this._windows.get(this._activeId) || null; },

    // An uninstalled tool's window goes with it.
    _dropWindow(id) {
      const w = this._windows.get(id);
      if (!w) return;
      w.destroy();
      this._windows.delete(id);
      if (this._activeId === id) this._activeId = null;
      this._renderRunBadges();
    },

    // A run that ended while its window was out of sight. The notice offers to
    // open it, and only in the Spatial Workspace, asked again when it is
    // pressed: elsewhere the window cannot be shown.
    _notifyEnded(w) {
      if (typeof toast !== "function") return;
      const entry = w._openEntry();
      const name = String((entry && (entry.manifest.name || entry.manifest.id)) || w._openId);
      const inViewer = () => {
        const view = typeof document.getElementById === "function"
          ? document.getElementById("view-viewer") : null;
        return !view || view.classList.contains("active");
      };
      const action = inViewer()
        ? { label: "Open", onClick: () => { if (inViewer()) this.revealTool(w._openId); } }
        : undefined;
      if (w._runError) {
        const why = String(w._runError).split("\n")[0];
        toast(`${name} failed: ${why.length > 140 ? why.slice(0, 139) + "…" : why}`, "err", action);
      } else {
        toast(Number.isFinite(w._seconds)
          ? `${name} finished in ${w._seconds.toFixed(1)} s.` : `${name} finished.`, null, action);
      }
    },

    // The window whose map is the one on the canvas: the paint function there
    // is one of its own. Read from the canvas rather than remembered, because
    // other modules save and restore the canvas's paint around their own.
    _canvasWindow() {
      const fn = typeof VIEWER !== "undefined" ? VIEWER.paintFn : null;
      if (!fn) return null;
      for (const w of this._windows.values()) if (w._paints(fn)) return w;
      return null;
    },

    // The window an export of "the community tool's per-cell result" takes:
    // the one whose map is on the canvas, else the latest per-cell result.
    perCellWindow() {
      const has = (w) => !!(w && w._result && ((w._result.cells && w._result.cells.values)
        || (w._result.labels && w._result.labels.values)));
      const shown = this._canvasWindow();
      if (has(shown)) return shown;
      let latest = null;
      for (const w of this._windows.values()) {
        if (has(w) && (!latest || (w._resultAt || 0) > (latest._resultAt || 0))) latest = w;
      }
      return latest;
    },

    // The Tools tab puts the map back on return (tabs.js onActivate): the map
    // of the window whose map was put on last.
    applyPaintIfOwned() {
      const w = this._mapWindow;
      return w ? w._applyPaintIfOwned() : false;
    },

    // Hover and the capture legend read the map on the canvas.
    hoverText(i) {
      const w = this._canvasWindow() || this._mapWindow;
      return w ? w.hoverText(i) : "";
    },

    legendDescriptor() {
      const w = this._canvasWindow() || this._mapWindow;
      return w ? w.legendDescriptor() : null;
    },

    // Open from the Export workspace: the tool's window, with the item's
    // values and, when it rode along, its result (else a run).
    async _exportRestore(st) {
      if (!st || !st.tool) return;
      const entry = (this._list || []).find(p => p.manifest.id === st.tool);
      if (!entry) throw new Error(`the tool “${st.tool}” is not installed any more`);
      if (!entry.available) throw new Error(`the tool “${st.tool}” is not available on this dataset`);
      if (!this.openTool(st.tool)) throw new Error(`the tool “${st.tool}” could not be opened`);
      await this._windows.get(st.tool)._restore(st, entry);
    },
  };

  // ==========================================================================
  // One tool's window
  // ==========================================================================
  // Every window is an object with TOOL_WINDOW as its prototype and its own
  // state (makeToolWindow). What all windows share — the installed list, the
  // dataset's fields, the computer's GPU — is read from PLUGINS.
  const TOOL_WINDOW = {
    open() {
      const panel = this._ensureToolPanel();
      if (!panel) return false;
      // A window on the minimize rail comes back where it was, as it does
      // from its own tab there.
      if (typeof PANEL_RAIL !== "undefined" && PANEL_RAIL.isMinimized(panel)) PANEL_RAIL.restore(panel);
      this._hiddenForViewExit = false;
      panel.style.display = "";
      this._seen();
      // close() takes the arrows off the canvas but keeps the field, so
      // reopening the tool puts them back when they were on as it closed —
      // unless another window's arrows have taken the canvas since.
      if (this._glyphsBack && !this._glyphsOn && !PLUGINS._arrowsWindow) this._showGlyphsIfPossible();
      this._glyphsBack = false;
      this._renderTool();
      if (this._toolCtl) {
        if (this._toolCtl.isFloating()) this._toolCtl.bringToFront();
        else this._toolCtl.undock();       // places, wires and raises — one call
      }
      return true;
    },

    // On screen: shown and not on the minimize rail. The Tools page and the
    // Export workspace hide floating windows by visibility, without touching
    // them, so the computed style is asked too.
    _onScreen() {
      const p = this._toolEl;
      if (!p || !p.isConnected || p.style.display === "none") return false;
      if (typeof PANEL_RAIL !== "undefined" && PANEL_RAIL.isMinimized(p)) return false;
      const cs = typeof getComputedStyle === "function" ? getComputedStyle(p) : null;
      return !(cs && (cs.visibility === "hidden" || cs.display === "none"));
    },

    // The window is in view again. A result that ended out of sight counts as
    // seen, and its map and arrows go on the canvas as they would have on
    // arrival.
    _seen() {
      if (this._unseen) {
        this._unseen = null;
        PLUGINS._renderRunBadges();
      }
      if (!this._showOnSeen) return;
      this._showOnSeen = false;
      if (this._paintFn) {
        PLUGINS._mapWindow = this;
        this._applyPaintIfOwned();
      }
      this._showGlyphsIfPossible();
    },

    // Is `fn` one of this window's maps?
    _paints(fn) {
      return !!fn && (fn === this._paintFn || (this._cellsPaint && fn === this._cellsPaint.fn)
        || (this._labelsPaint && fn === this._labelsPaint.fn));
    },

    // The tool's state ends here: its run is stopped on the server, its map
    // and arrows leave the canvas, and its window leaves the page (and the
    // minimize rail, when it waited there).
    destroy() {
      this._cancelOnServer();
      this._runToken++;
      this._clearResult();
      if (this._seenMo) { this._seenMo.disconnect(); this._seenMo = null; }
      if (this._toolCtl) { this._toolCtl.destroy(); this._toolCtl = null; }
      const node = this._toolEl;
      if (node && node.parentNode) node.parentNode.removeChild(node);
      this._toolEl = null;
      if (typeof PANEL_RAIL !== "undefined" && typeof PANEL_RAIL._sync === "function") PANEL_RAIL._sync();
    },

    // See PLUGINS.onCompositionChanged.
    onCompositionChanged() {
      const hadRun = this._running || !!this._result;
      this._cancelOnServer();
      this._runToken++;
      this._clearResult();
      this._unseen = null;
      this._compositionMoved = hadRun;
      if (this._toolEl) {
        this._renderRunState();
        this._renderResult();
      }
    },

    // Clears the RESULT half only — the form and the window survive, because
    // re-running with one parameter changed is the normal case.
    _clearResult() {
      // A canvas still coloured by a result that no longer exists is worse than
      // a plain silhouette — the same rule the LR tab's clear button follows.
      // Asked while the maps still exist, since the canvas is matched to them.
      this._takeMapOff();
      if (this._sweepScrub) this._sweepScrub.cancel();
      this._sweep = null;
      this._result = null; this._resultParams = null; this._logs = null; this._seconds = null;
      this._runError = null; this._running = false;
      this._runId = null; this._cancelling = false; this._cancelError = null; this._cancelled = false;
      this._compositionMoved = false;
      this._showOnSeen = false;
      this._cellsPaint = null; this._labelsPaint = null;
      this._paintFn = null; this._paintMeta = null;
      // The arrows go with it, when they are this window's.
      this._glyphs = null;
      this.hideGlyphs();
    },

    // This window's map leaves the canvas, if it is the one there.
    _takeMapOff() {
      if (PLUGINS._mapWindow === this) PLUGINS._mapWindow = null;
      if (typeof VIEWER === "undefined" || !this._paints(VIEWER.paintFn)) return;
      if (typeof TABS !== "undefined" && TABS.paintingId === PAINT_KEY) VIEWER.setPaint(PAINT_KEY, null);
    },

    _ensureToolPanel() {
      if (this._toolEl) return this._toolEl;
      if (typeof DOCKABLE_PANELS === "undefined") return null;
      const p = el("div", "plugin-tool-panel pv-panel-chrome");
      // Ids carry the tool (_dom), so two windows never share one: a label's
      // htmlFor would otherwise reach the other window's control. Inside a
      // window "_" follows the tool, a character no tool id has, so one tool's
      // ids cannot be another's.
      p.id = `plugin-tool-panel-${domSafe(this._openId)}`;
      // The minimize rail draws the window's tab with this icon (panelRail.js),
      // the same one the tool's card carries.
      const entry = this._openEntry();
      p.dataset.panelIcon = String((entry && entry.manifest.icon) || "extension");
      // A real <header>, a DIRECT child: PANEL_INTERACTIONS picks its drag
      // handle with `:scope > header`, which is what keeps the drag on this row
      // and off the form, the canvases and the table.
      p.innerHTML = `
        <header class="pvt-header pv-panel-header">
          <h4 class="pvt-title pv-panel-title">Community tool</h4>
          <span class="pvt-grip pv-panel-grip" aria-hidden="true"></span>
          <div class="pvt-header-actions pv-panel-actions">
            <button type="button" class="btn-mini pvt-info" aria-expanded="false"
                    aria-controls="${this._dom}_about" aria-label="About this tool" title="About this tool">
              <span class="material-symbols-outlined" aria-hidden="true">info</span>
            </button>
            <button type="button" class="btn-mini pvt-close" aria-label="Close this tool" title="Close">&times;</button>
          </div>
        </header>
        <div class="pvt-body pv-panel-body">
          <section class="pvt-about" id="${this._dom}_about" hidden>
            <p class="pvt-desc muted"></p>
            <div class="pvt-about-run" hidden></div>
            <p class="pvt-about-links" hidden></p>
          </section>
          <div class="pvt-sweep-summary" hidden></div>
          <form class="pvt-form" novalidate></form>
          <p class="pvt-scope muted"></p>
          <div class="pvt-device" hidden></div>
          <div class="pvt-actions">
            <button type="button" class="btn btn-primary pvt-run">Run</button>
            <button type="button" class="btn-mini pvt-cancel" hidden>Cancel</button>
            <button type="button" class="btn-mini pvt-uninstall">Uninstall</button>
          </div>
          <div class="pvt-status muted" role="status" aria-live="polite"></div>
          <details class="pvt-logs" hidden><summary>Tool log</summary><pre class="pvt-log-body"></pre></details>
          <section class="pvt-out pvt-out-sweep" hidden></section>
          <section class="pvt-out pvt-out-cells" hidden></section>
          <section class="pvt-out pvt-out-labels" hidden></section>
          <section class="pvt-out pvt-out-vectors" hidden></section>
          <section class="pvt-out pvt-out-views" hidden></section>
          <section class="pvt-out pvt-out-images" hidden></section>
          <section class="pvt-out pvt-out-series" hidden></section>
          <section class="pvt-out pvt-out-radar" hidden></section>
          <section class="pvt-out pvt-out-chord" hidden></section>
          <section class="pvt-out pvt-out-matrix" hidden></section>
          <section class="pvt-out pvt-out-table" hidden></section>
          <section class="pvt-out pvt-out-files" hidden></section>
        </div>`;
      this._toolEl = p;
      p.querySelector(".pvt-close").onclick = () => this.close();
      p.querySelector(".pvt-info").onclick = () => this.toggleAbout();
      p.querySelector(".pvt-run").onclick = () => this.run();
      p.querySelector(".pvt-cancel").onclick = () => this.cancelRun();
      p.querySelector(".pvt-uninstall").onclick = () => PLUGINS.uninstall(this._openId);
      // A form that submits would reload the page; the Run button is the only
      // way to start a tool.
      p.querySelector(".pvt-form").addEventListener("submit", (e) => e.preventDefault());
      // The window the user works in is the one PLUGINS answers for.
      p.addEventListener("pointerdown", () => { PLUGINS._activeId = this._openId; }, true);
      // Back from the minimize rail is a style change on this element: the
      // moment the window is on screen again, a run that ended out of sight is
      // seen (_seen).
      if (typeof MutationObserver !== "undefined") {
        this._seenMo = new MutationObserver(() => {
          if ((this._unseen || this._showOnSeen) && this._onScreen()) this._seen();
        });
        this._seenMo.observe(p, { attributes: true, attributeFilter: ["style"] });
      }
      // Created DOCKED-but-detached and undocked on open: undock() is the one
      // path in the app that appends to the shared floating layer, wires
      // drag/resize, places at the shared anchor and raises. There is no dock
      // host, so dock() correctly refuses — this window has no sidebar home
      // and carries no dock button. One controller per window, hence one key.
      this._toolCtl = DOCKABLE_PANELS.create({ key: `${TOOL_DOCK_KEY}:${this._openId}`, panel: p });
      return p;
    },

    close() {
      // Hidden, not destroyed: the form values and the result survive, so
      // reopening the tool costs nothing. The MAP does not survive — a
      // colouring whose window is gone cannot be read or cleared.
      this._hiddenForViewExit = true;
      if (this._toolEl) this._toolEl.style.display = "none";
      this._takeMapOff();
      // Same rule for the arrows, and for the same reason: an overlay whose
      // window is gone cannot be read or turned off. The FIELD is kept, so
      // reopening the tool can put it straight back.
      this._glyphsBack = this._glyphsOn;
      this.hideGlyphs();
      return true;
    },

    // PANEL_REGISTRY.deactivateScope("viewer") on leaving the Spatial
    // Workspace. Hide, never destroy — the same contract every floating
    // analysis panel keeps.
    hideForViewExit() {
      if (!this._toolEl) return false;
      this._hiddenForViewExit = true;
      this._toolEl.style.display = "none";
      return true;
    },

    // A control changed. Two things depend on a value: which rows the form
    // shows (a `show_when` names a select or a switch) and the Run state (which
    // required parameters are still unanswered). Both are re-derived in place
    // and nothing is rebuilt — a form that rebuilt itself on every keystroke
    // would move focus out of the box being typed into, and showing a row is
    // only its `hidden` changing.
    _afterValueChange() {
      if (!this._toolEl || !this._openId) return;
      this._renderShown();
      this._renderRunState();
    },

    _openEntry() {
      return (PLUGINS._list || []).find(p => p.manifest.id === this._openId) || null;
    },

    _renderTool() {
      const p = this._toolEl;
      const entry = this._openEntry();
      if (!p || !entry) return;
      const m = entry.manifest;
      p.querySelector(".pvt-title").textContent = String(m.name || m.id);
      this._renderAbout(m);
      this._renderForm(m);
      this._renderRunState();      // which re-derives the scope line too
      this._renderResult();
    },

    // ---- the About drawer ------------------------------------------------
    // Everything the tool says in words, in one place the user opens on
    // purpose: what it does, who wrote it, where its page is, and the summary
    // it wrote for the last run. The panel body itself opens on the form.
    _renderAbout(m) {
      const p = this._toolEl;
      const desc = p.querySelector(".pvt-desc");
      desc.replaceChildren();
      desc.append(el("span", null, String(m.description || "")));
      const byline = [String(m.author || "").replace(/\s*<[^>]*>\s*/, "").trim(),
                      m.version ? `v${m.version}` : ""].filter(Boolean).join(" · ");
      if (byline) desc.append(el("span", "pvt-byline", byline));
      const links = p.querySelector(".pvt-about-links");
      links.replaceChildren();
      // The README, the gate report and the version history live on the store
      // page and nowhere else; this is the only route to them from a panel the
      // user reached through the launcher. Only a tool installed FROM the
      // store has one, which is what provenance() decides.
      const page = PLUGINS.provenance(m.id).url;
      if (page) {
        const link = el("a", "btn-mini pvt-about-page", "Open store page");
        link.href = page;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        links.append(link);
      }
      links.hidden = !links.childNodes.length;
    },

    // `hidden` and aria-expanded, and nothing else: a drawer that animated
    // would be the only one in this panel that does.
    toggleAbout(open) {
      const p = this._toolEl;
      if (!p) return false;
      const about = p.querySelector(".pvt-about");
      const info = p.querySelector(".pvt-info");
      const show = open === undefined ? about.hidden : !!open;
      about.hidden = !show;
      info.setAttribute("aria-expanded", String(show));
      // Opening it IS reading it, so the unread mark has nothing left to say.
      if (show) info.classList.remove("pvt-info-unread");
      return show;
    },

    // ---- the generated form --------------------------------------------
    // One control per declared parameter, and the mapping is the manifest's
    // table verbatim. Rebuilt whole on every render because a category_value
    // list depends on another control's CURRENT value: re-deriving it is one
    // pass over a handful of parameters, and keeping the two menus consistent
    // by patching would need a dependency graph for no measurable gain.
    _renderForm(manifest) {
      const form = this._toolEl.querySelector(".pvt-form");
      form.replaceChildren();
      const params = manifest.params || [];
      if (!params.length) {
        form.appendChild(el("p", "muted pvt-noparams", "This tool takes no settings."));
        return;
      }
      for (const spec of params) {
        const row = this._control(spec, manifest);
        if (row) form.appendChild(row);
      }
      // After every control has settled its value (a select falls back to its
      // first option, a level to the empty slot), because what is shown
      // depends on those values and not on the manifest's defaults alone.
      this._renderShown();
    },

    // ---- conditional parameters (show_when) ------------------------------
    // Every parameter keeps its row and its control whether or not the
    // current answers need it, and a row the form does not show is only
    // `hidden`: the value it holds stays in the form, so switching back to the
    // choice that shows it finds what the user had left there, and showing it
    // costs no rebuild. run() leaves the hidden ones out (runParams).
    //
    // Dependents of one choice that follow each other read as one group: one
    // rule down their side (.pvt-field-joined carries it across the form's gap
    // between them), so a choice's options are seen to belong to it rather
    // than to the form at large. "One choice" is the parameter the show_when
    // chain starts from, so a switch inside a group and the row it reveals in
    // turn stay in the group.
    _renderShown() {
      const entry = this._openEntry();
      const form = this._toolEl && this._toolEl.querySelector(".pvt-form");
      if (!entry || !form) return;
      const specs = new Map((entry.manifest.params || []).map(p => [p.name, p]));
      const shown = visibleParams(entry.manifest, this._values);
      let above = null;            // the choice the row above hangs off, when it is a dependent
      for (const row of form.children) {
        const name = row.dataset.param;
        if (name === undefined || !specs.has(name)) continue;
        const hide = !shown.has(name);
        if (row.hidden !== hide) row.hidden = hide;
        if (hide) continue;        // takes no space, so it does not part a group
        const root = specs.get(name).show_when ? showRoot(specs, name) : null;
        row.classList.toggle("pvt-field-joined", root !== null && root === above);
        above = root;
      }
    },

    _control(spec, manifest) {
      // A parameter that appears for one answer of a select or a switch above
      // it is drawn as part of that choice (.pvt-field-dependent).
      const row = el("div", `pvt-field pvt-field-${spec.type}`
        + (spec.show_when ? " pvt-field-dependent" : ""));
      // The parameter this row asks for: what _renderShown() reads.
      row.dataset.param = spec.name;
      const id = `${this._dom}_p_${spec.name}`;
      const label = el("label", "pvt-label", String(spec.label || spec.name));
      label.htmlFor = id;
      // The manifest's `help` is read through the "?" beside the label
      // (paramHelp.js), never as a line under the control. Outside the
      // <label>, so the control's name stays the label alone.
      const help = spec.help
        ? globalThis.PARAM_HELP?.button(String(spec.label || spec.name), String(spec.help)) : null;
      const set = (v) => { this._values[spec.name] = v; this._afterValueChange(); };

      // A switch reads on one line, as every checkbox in the app does: the
      // box, then its label (which toggles it, through htmlFor), then the "?".
      // Under its label as a line of its own, a lone square would read as a
      // stray mark rather than as the control the label names.
      if (spec.type === "bool") {
        const line = el("div", "pvt-label-row pvt-switch-row");
        line.append(this._boolControl(spec, id, set), label);
        if (help) line.append(help);
        row.appendChild(line);
        return row;
      }
      if (help) {
        const head = el("div", "pv-help-row pvt-label-row");
        head.append(label, help);
        row.appendChild(head);
      } else {
        row.appendChild(label);
      }

      switch (spec.type) {
        case "int":
        case "float":    row.appendChild(this._numberControl(spec, id, set)); break;
        case "text":     row.appendChild(this._textControl(spec, id, set)); break;
        case "json":     row.appendChild(this._jsonControl(spec, id, set)); break;
        case "select":   row.appendChild(this._selectControl(spec, id, set,
                            (spec.options || []).map(o => ({ value: String(o.value),
                              label: String(o.label || o.value) })))); break;
        case "gene":     row.appendChild(this._geneControl(spec, id, false)); break;
        case "genes":    row.appendChild(this._geneControl(spec, id, true)); break;
        case "categorical_field":
          row.appendChild(this._selectControl(spec, id, set, this._categoricalOptions(),
            /* rerender */ true)); break;
        case "continuous_field":
          row.appendChild(this._selectControl(spec, id, set, this._continuousOptions())); break;
        case "category_value":
          row.appendChild(this._selectControl(spec, id, set,
            this._levelOptions(spec, manifest))); break;
        default:
          // An unknown type can only come from a manifest the host accepted and
          // this file has not caught up with. Say so instead of silently
          // dropping a parameter the tool will then be missing.
          row.appendChild(el("p", "pvt-err",
            `This viewer does not know the parameter type "${spec.type}".`));
      }
      if (spec.sweep && (spec.type === "int" || spec.type === "float")) {
        row.appendChild(this._sweepControl(spec));
      }
      return row;
    },

    // "Sweep from … to … in … steps · Run sweep": the tool at every step in
    // ONE subprocess (every separate run pays a process start before the
    // tool does anything), and afterwards a slider that only moves between the
    // returned results. Defaults: the parameter's minimum to twice its current
    // value — a range around the setting the user is looking at, not the whole
    // declared range, whose far end can cost minutes on a large dataset.
    _sweepControl(spec) {
      const lo = Number(spec.min), hi = Number(spec.max);
      const step = Number(spec.step) || (spec.type === "int" ? 1 : 0.01);
      const cur = clampNum(this._values[spec.name], lo, hi, spec.type);
      let f = this._sweepForm;
      if (!f || f.param !== spec.name) {
        f = this._sweepForm = { param: spec.name, from: lo,
          to: clampNum(Math.max(2 * cur, lo + step), lo, hi, spec.type),
          steps: Math.max(2, Math.min(12, Number(spec.sweep_steps) || 8)) };
      }
      const row = el("div", "pvt-sweep");
      row.appendChild(el("span", "pvt-sweep-lbl", "Sweep"));
      const box = (key, min, max, stp, type, aria) => {
        const b = el("input", `input pvt-sweep-${key}`);
        b.type = "number"; b.min = String(min); b.max = String(max); b.step = String(stp);
        b.value = String(f[key]);
        b.setAttribute("aria-label", aria);
        b.onchange = () => { f[key] = clampNum(b.value, min, max, type); b.value = String(f[key]); };
        return b;
      };
      const label = String(spec.label || spec.name);
      row.append(
        box("from", lo, hi, step, spec.type, `${label}: sweep from`), el("span", "muted", "to"),
        box("to", lo, hi, step, spec.type, `${label}: sweep to`),
        box("steps", 2, 12, 1, "int", "Number of sweep steps"), el("span", "muted", "steps"));
      const go = el("button", "btn-mini pvt-sweep-run", "Run sweep");
      go.type = "button";
      go.title = "One run per step, then scrub";
      go.onclick = () => this.run({ sweep: true });
      row.appendChild(go);
      return row;
    },

    // Slider AND number box, both bounded by the declared min/max. The slider
    // is for exploring, the box for reproducing: a k the user read in a paper
    // cannot be hit reliably by dragging, and a slider cannot be typed.
    _numberControl(spec, id, set) {
      const wrap = el("div", "pvt-slab-row");
      const lo = Number(spec.min), hi = Number(spec.max);
      const step = Number(spec.step) || (spec.type === "int" ? 1 : 0.01);
      const start = clampNum(this._values[spec.name], lo, hi, spec.type);
      this._values[spec.name] = start;
      const range = el("input", "pvt-range");
      range.type = "range"; range.id = id;
      range.min = String(lo); range.max = String(hi); range.step = String(step);
      range.value = String(start);
      range.setAttribute("aria-label", String(spec.label || spec.name));
      const box = el("input", "input pvt-number");
      box.type = "number";
      box.min = String(lo); box.max = String(hi); box.step = String(step);
      box.value = String(start);
      box.setAttribute("aria-label", `${spec.label || spec.name} (exact value)`);
      range.oninput = () => { const v = clampNum(range.value, lo, hi, spec.type);
                              box.value = String(v); set(v); };
      // `change`, not `input`: clamping on every keystroke turns a half-typed
      // "1" on the way to "15" into the minimum and eats the next digit.
      box.onchange = () => { const v = clampNum(box.value, lo, hi, spec.type);
                             box.value = String(v); range.value = String(v); set(v); };
      wrap.append(range, box);
      return wrap;
    },

    // The checkbox alone: _control() puts it on its label's line.
    _boolControl(spec, id, set) {
      const input = el("input", "pvt-switch");
      input.type = "checkbox"; input.id = id;
      input.checked = boolValue(this._values[spec.name]);
      this._values[spec.name] = input.checked;
      input.onchange = () => set(input.checked);
      return input;
    },

    _textControl(spec, id, set) {
      const input = el("input", "input pvt-text");
      input.type = "text"; input.id = id;
      input.autocomplete = "off"; input.spellcheck = false;
      input.value = String(this._values[spec.name] ?? "");
      input.oninput = () => set(input.value);
      return input;
    },

    _jsonControl(spec, id, set) {
      const input = el("textarea", "input pvt-json");
      input.id = id; input.rows = 6; input.spellcheck = false;
      const value = this._values[spec.name];
      input.value = typeof value === "string" ? value : (value == null ? "" : JSON.stringify(value, null, 2));
      input.oninput = () => {
        const blankAllowed = input.value === "" && (spec.optional || spec.default != null);
        input.setAttribute("aria-invalid", String(!blankAllowed && !validJSONSetting(input.value)));
        set(input.value);
      };
      return input;
    },

    // A dropdown cannot be empty, so falling back to the first option is
    // normally the right answer: the first entry of a categorical_field or a
    // continuous_field is a COLUMN, and the first entry of a `select` is the
    // author's own first choice. Both are answers a user would recognise, and
    // both are the manifest speaking.
    //
    // `category_value` is the exception, and it is the one type whose options
    // are DATA rather than authorship: the order is whatever the dataset's
    // category codes happen to be, so its first entry is an accident of
    // ingest. A level picker that declares no `default` therefore gets an
    // empty first slot rather than that accident — which of the two it is
    // depends on `optional`:
    //
    //   required  -> the slot is inert, `missingRequired()` keeps Run blocked
    //                and the status line names the field. Otherwise the viewer
    //                would pick, say, tissue-permeability's barrier on the
    //                user's behalf and paint a confident map about a cell type
    //                nobody named — the same class of error as drawing NaN at
    //                the low end of the ramp — and would silently re-pick from
    //                the NEW column on a field switch.
    //   optional  -> the slot is selectable and means "unset; the tool
    //                decides", which is the documented behaviour the manifest
    //                promises ("Defaults to the longest reportable interface")
    //                and which pinning the first level makes unreachable.
    //                interface-coherence declares two optional pair members;
    //                pinned to the first level they would be the SAME level,
    //                and pressing Run on an untouched form would fail.
    //
    // An author who wants a specific level pre-chosen says so with `default`,
    // and then nothing here applies.
    _blankSlot(spec) {
      if (spec.type !== "category_value") return null;
      const d = spec.default;
      if (d !== undefined && d !== null && d !== "") return null;
      return spec.optional
        ? { label: "— the tool's choice —", disabled: false }
        : { label: "— choose one —", disabled: true };
    },

    _selectControl(spec, id, set, options, rerender) {
      const sel = el("select", "input pv-flat-select pvt-select");
      sel.id = id;
      const blank = this._blankSlot(spec);
      // Matched as a string, and kept as the option's own string. Option values
      // are strings here, while a manifest's `default` reaches the form as the
      // author wrote it: compared as written, a select over 5 and 10 with
      // default 10 would match nothing and open on 5, so the form — and the
      // rows show_when draws from it — would start from another answer than
      // the host and the gates assume.
      const held = this._values[spec.name];
      const match = held == null ? null : options.find(o => o.value === String(held));
      let current = match ? match.value : null;
      if (current === null) {
        // Not only the first render: the form is rebuilt whole whenever the
        // field above changes, and a level from the PREVIOUS column has to
        // fall back to the empty slot rather than to the new column's first
        // level.
        current = blank ? "" : (options.length ? options[0].value : "");
      }
      this._values[spec.name] = current;
      if (blank) {
        const placeholder = el("option", null, blank.label);
        placeholder.value = "";
        placeholder.disabled = blank.disabled;   // a required answer, once given, stays given
        placeholder.selected = current === "";
        sel.appendChild(placeholder);
      }
      for (const o of options) {
        const opt = el("option", null, o.label);      // textContent, never innerHTML
        opt.value = o.value;
        if (o.value === current) opt.selected = true;
        sel.appendChild(opt);
      }
      if (!options.length) {
        sel.disabled = true;
        sel.appendChild(el("option", null, "— none in this dataset —"));
      }
      sel.onchange = () => {
        set(sel.value);
        // A categorical_field change has to repopulate every category_value
        // that names it. Rebuilding the form is the whole of that rule,
        // in one place.
        if (rerender) {
          this._renderForm(this._openEntry().manifest);
          // The rebuild itself changes values — a level the new column does
          // not have falls back, and a required one falls back to nothing —
          // and set()'s own _afterValueChange already ran, before any of that.
          // Without this the Run button keeps the enabled state it had for the
          // OLD column and offers to run a tool whose barrier is now unset.
          this._afterValueChange();
        }
      };
      return sel;
    },

    _categoricalOptions() {
      const meta = (PLUGINS._ctx && PLUGINS._ctx.meta) || {};
      const out = [];
      for (const c of (meta.extra_categorical || [])) {
        out.push({
          value: String(c.name),
          // cell_type_idx is the storage name of the cell-type column everywhere
          // in this app; nobody calls it that out loud.
          label: c.name === "cell_type_idx" ? "Cell types" : String(c.source_obs || c.name),
        });
        // A cell-type hierarchy's coarser levels follow the cell types: the
        // tool reads them as any column (the SDK derives their codes).
        if (c.name === "cell_type_idx") {
          for (const L of this._cellTypeLevels(meta)) {
            out.push({ value: L.field, label: `Cell types (${L.name})` });
          }
        }
      }
      return out;
    },

    _cellTypeLevels(meta) {
      return typeof HIERARCHY !== "undefined" ? HIERARCHY.cellTypeLevels(meta) : [];
    },

    _continuousOptions() {
      const meta = (PLUGINS._ctx && PLUGINS._ctx.meta) || {};
      return (meta.extra_continuous || []).map(c => ({
        value: String(c.name), label: String(c.source_obs || c.name),
      }));
    },

    // The levels of whichever column `field_param` currently names — never a
    // frozen copy, so changing the field above changes this list below.
    _levelOptions(spec, manifest) {
      const meta = (PLUGINS._ctx && PLUGINS._ctx.meta) || {};
      let fieldName = null;
      if (spec.field_param) fieldName = this._values[spec.field_param];
      if (!fieldName) {
        // No field_param (or it has not been answered yet): fall back to the
        // first categorical_field in the same manifest, then to cell types.
        const other = (manifest.params || []).find(p => p.type === "categorical_field");
        fieldName = (other && this._values[other.name]) || "cell_type_idx";
      }
      const col = (meta.extra_categorical || []).find(c => c.name === fieldName)
        || this._cellTypeLevels(meta).map(L => ({ name: L.field, levels: L.labels }))
          .find(c => c.name === fieldName);
      return ((col && col.levels) || []).map(l => ({ value: String(l), label: String(l) }));
    },

    // A gene picker on top of the app's ONE gene sequence (tabs.js
    // geneSearchSequence): the same case-insensitive match and the same
    // expressing-cell-count ordering the Genes tab and the Landscape use, so a
    // plugin's gene box cannot rank genes differently from the rest of the app.
    _geneControl(spec, id, multi) {
      const wrap = el("div", "pvt-gene");
      const chips = el("div", "pvt-gene-chips");
      const search = el("input", "input pvt-gene-search");
      search.type = "search"; search.id = id;
      search.placeholder = multi ? "Add a gene…" : "Search genes…";
      search.autocomplete = "off"; search.spellcheck = false;
      search.setAttribute("aria-label", String(spec.label || spec.name));
      const list = el("ul", "legend pvt-gene-list");
      list.setAttribute("aria-label", "Matching genes");
      const maxItems = multi ? (Number(spec.max_items) || 20) : 1;

      const current = () => {
        const v = this._values[spec.name];
        if (multi) return Array.isArray(v) ? v : (v ? [String(v)] : []);
        return v ? [String(v)] : [];
      };
      const commit = (genes) => {
        this._values[spec.name] = multi ? clampGenes(genes, maxItems) : (genes[0] || "");
        drawChips(); drawList(search.value);
        this._afterValueChange();
      };
      // A manifest `preset` fills the list once, when the tool opens, with the
      // Marker Dot Plot's "Top markers": the genes detected in the most cells,
      // taken from geneSearchSequence so the two can never rank differently.
      // After that the list is the user's (emptied stays empty); the buttons
      // put the preset back or clear it.
      const preset = multi && spec.preset === "top_markers";
      const presetGenes = () => ((typeof geneSearchSequence === "function")
        ? geneSearchSequence(PLUGINS._ctx, "") : [])
        .slice(0, Math.min(Number(spec.preset_n) || maxItems, maxItems)).map(o => o.name);
      if (preset) {
        const key = `${PLUGINS._datasetName}|${spec.name}`;
        const genes = this._seeded.has(key) ? [] : presetGenes();
        if (genes.length) {                  // no gene index yet: try again on the next render
          this._seeded.add(key);
          if (!current().length) this._values[spec.name] = clampGenes(genes, maxItems);
        }
      }
      const drawChips = () => {
        chips.replaceChildren();
        const picked = current();
        for (const g of picked) {
          const chip = el("span", "pvt-chip");
          chip.append(el("span", "pvt-chip-name", g));
          const x = el("button", "pvt-chip-x", "×");
          x.type = "button";
          x.setAttribute("aria-label", `Remove ${g}`);
          x.onclick = () => commit(picked.filter(o => o !== g));
          chip.append(x);
          chips.appendChild(chip);
        }
        if (!picked.length) chips.appendChild(el("span", "muted pvt-chip-empty", "No gene chosen."));
        if (multi) {
          chips.appendChild(el("span", "muted pvt-chip-count",
            `${picked.length}/${maxItems}`));
        }
        if (preset) {
          const top = el("button", "btn-mini pvt-gene-preset", "Top markers");
          top.type = "button";
          top.title = "The genes detected in the most cells, as in the Marker Dot Plot";
          top.onclick = () => commit(presetGenes());
          const clear = el("button", "btn-mini pvt-gene-clear", "Clear");
          clear.type = "button";
          clear.disabled = !picked.length;
          clear.onclick = () => commit([]);
          chips.append(top, clear);
        }
      };
      const drawList = (filter) => {
        list.replaceChildren();
        const seq = (typeof geneSearchSequence === "function")
          ? geneSearchSequence(PLUGINS._ctx, filter) : [];
        if (!seq.length) {
          list.appendChild(el("li", "muted", filter ? "No gene matches." : "No gene index."));
          return;
        }
        const picked = new Set(current());
        for (const o of seq.slice(0, GENE_ROWS_SHOWN)) {
          const li = el("li", "pvt-gene-row");
          li.append(el("span", "label", o.name));
          li.append(el("span", "count", typeof fmtCells === "function"
            ? fmtCells(o.nnz) : num(o.nnz)));
          if (picked.has(o.name)) li.classList.add("selected");
          li.onclick = () => {
            const now = current();
            if (!multi) return commit([o.name]);
            if (picked.has(o.name)) return commit(now.filter(g => g !== o.name));
            commit(now.concat(o.name));
          };
          if (typeof pvListRow === "function") pvListRow(li, picked.has(o.name));
          list.appendChild(li);
        }
        if (typeof pvSyncRoving === "function") pvSyncRoving(list);
      };
      search.oninput = () => drawList(search.value);
      if (typeof pvListbox === "function") pvListbox(list, { label: "Genes", multiselect: multi });
      drawChips(); drawList("");
      wrap.append(chips, search, list);
      return wrap;
    },

    // ---- what the run is scoped to --------------------------------------
    // The lasso and the isolated section are read at RUN time, not stored:
    // they are the viewer's state, and a tool must run against what the user is
    // looking at now rather than against what they were looking at when the
    // panel opened.
    _subset() {
      if (typeof POLYGON === "undefined") return null;
      const sel = POLYGON.selectedIndices;
      if (!sel || !sel.length) return null;
      return Array.from(sel);
    },

    // "The section the user isolated" is not a stored field: the viewer's
    // per-section visibility IS that state, and exactly one visible section out
    // of several is what isolation looks like. Deriving it here rather than
    // adding a second flag keeps the two from ever disagreeing.
    _sectionFilter() {
      if (typeof VIEWER === "undefined") return null;
      const vis = VIEWER.sectionVisibility;
      const nSec = ((VIEWER.meta && VIEWER.meta.section_levels) || []).length;
      if (!vis || nSec < 2) return null;
      let only = -1;
      for (let i = 0; i < vis.length; i++) {
        if (vis[i] !== 1) continue;
        if (only >= 0) return null;                    // more than one: not isolated
        only = i;
      }
      return only >= 0 ? only : null;
    },

    // The selection's outline in viewer coordinates, {kind: "polygon", points},
    // or null when the selection has no 2D shape (a slab, a 3D volume).
    // The server adds the cells inside it that the viewer did not draw.
    _selectionGeometry() {
      if (typeof POLYGON === "undefined" || typeof POLYGON.selectionGeometry !== "function") {
        return null;
      }
      try {
        const g = POLYGON.selectionGeometry();
        return (g && g.kind === "polygon" && Array.isArray(g.points) && g.points.length >= 3)
          ? g : null;
      } catch (e) { return null; }
    },

    // A run's result for the cells the viewer draws. An atlas run is answered
    // with the composition the tool read (`read`: every row of the sections on
    // view), which its per-cell arrays are indexed by; they are moved to the
    // drawn cells (`drawn`, the composition the run was sent with). Null when
    // they cannot be placed on those cells.
    _forDrawnCells(result, drawn, read) {
      if (!drawn || !Array.isArray(read)) return result;
      const map = drawnRows(drawn, read);
      if (map === undefined) return null;
      if (map === null) return result;
      const nRead = read.reduce((a, c) => a + Number(c.count), 0);
      return drawnResult(result, map, nRead);
    },

    // What Run reads, and what it hands the tool. A run reads every cell of the
    // sections on view, whatever level of detail draws them (an atlas: "3 of 9
    // sections, all cells"); a selection and an isolated section are offered to
    // the tool, which decides whether to use them, so the line says that and no
    // more.
    _renderScope() {
      const line = this._toolEl.querySelector(".pvt-scope");
      const subset = this._subset();
      const section = this._sectionFilter();
      const atlas = (typeof ATLAS !== "undefined" && ATLAS.active
                     && typeof ATLAS.scopeText === "function") ? ATLAS.scopeText({ allCells: true }) : "";
      let text = atlas ? `Runs on ${atlas}.` : "Runs on every cell in this dataset.";
      const offered = [];
      if (subset) offered.push(`your selection (${this._selectionWords(subset.length)})`);
      if (section != null) {
        const levels = (VIEWER.meta && VIEWER.meta.section_levels) || [];
        offered.push(`the isolated section ${levels[section] ?? section}`);
      }
      if (offered.length) {
        const what = offered.join(" and ");
        text += ` ${what[0].toUpperCase()}${what.slice(1)} ${offered.length > 1 ? "are" : "is"} offered to the tool.`;
      }
      line.textContent = text;
    },

    // How many cells the selection holds, as the tool will receive it. Below
    // full detail a lasso's outline brings in the cells the viewer did not
    // draw, so its count is only known to the server; a selection without an
    // outline is the drawn cells, a sample.
    _selectionWords(n) {
      const sample = (typeof ATLAS !== "undefined" && ATLAS.active
                      && typeof ATLAS.sampleText === "function") ? ATLAS.sampleText() : "";
      if (!sample) return `${num(n)} cells`;
      if (this._selectionGeometry()) return "every cell inside it";
      return `${num(n)} cells of the ${sample}`;
    },

    // ---- run (c) ---------------------------------------------------------
    async run(opts) {
      const entry = this._openEntry();
      if (!entry || this._running) return false;
      // Not merely a disabled button: the manifest contract says the viewer
      // will not run the tool until every required parameter is answered, and
      // a rule that lives only on a button is not a rule.
      if (missingRequired(entry.manifest, this._values).length) return false;
      // A sweep: the declared sweep parameter over the sweep row's range, the
      // other parameters as the form holds them.
      let sweepBody = null;
      if (opts && opts.sweep) {
        const spec = (entry.manifest.params || []).find(p => p.sweep);
        const f = this._sweepForm;
        if (!spec || !f || f.param !== spec.name) return false;
        sweepBody = { param: spec.name, from: f.from, to: f.to, steps: f.steps };
      }
      const token = ++this._runToken;
      this._clearResult();
      this._running = true;
      this._unseen = null;
      // The run's name on the server, so Cancel can say which run to stop.
      this._runId = newRunId();
      const device = this._deviceFor(entry.manifest);
      this._renderRunState();
      this._renderResult();
      PLUGINS._renderRunBadges();
      const params = runParams(entry.manifest, this._values);
      // What this run is computed with, copied now: the user may move a slider
      // or switch a choice while it runs, and the answer must not take on
      // settings it never saw. JSON, because that is what the host receives.
      const sentParams = JSON.parse(JSON.stringify(params));
      const body = {
        dataset: PLUGINS._datasetName,
        plugin_id: entry.manifest.id,
        params,
        device,
        run_id: this._runId,
      };
      const subset = this._subset();
      if (subset) body.subset = subset;
      const section = this._sectionFilter();
      if (section != null) body.section_filter = section;
      // The subset and the section are indices into what the viewer has
      // composed, so an atlas run carries that composition. The tool reads
      // every cell of those sections, not only the ones drawn: the server
      // moves the subset to the same cells, adds the undrawn cells inside the
      // selection's outline, and answers with the composition it read, which
      // the per-cell arrays are indexed by.
      let drawn = null;
      if (typeof ATLAS !== "undefined" && ATLAS.active) {
        ATLAS.tag(body);
        drawn = body.atlas_composition || null;
        const outline = subset ? this._selectionGeometry() : null;
        if (outline) body.selection_geometry = outline;
      }
      if (sweepBody) body.sweep = sweepBody;
      this._runningSweep = !!sweepBody;

      const res = await pluginFetch("/api/plugins/run", body);
      // Superseded (a second Run in this window, a new composition, a dataset
      // switch): the answer belongs to a question nobody is asking any more.
      // Another window's run never supersedes this one.
      if (token !== this._runToken) return false;
      this._running = false;
      this._runId = null;
      this._cancelling = false; this._cancelError = null;
      if (!res.ok) {
        const body = res.body || {};
        // Cancelled is what the user asked for, not a failure: it is said
        // plainly and not in red.
        if (body.code === "cancelled") this._cancelled = true;
        else this._runError = errText(body, "The tool did not finish.");
        this._logs = body.logs || null;
        // A traceback and the tail of stderr are the only things that tell a
        // tool AUTHOR what broke; they go in the log drawer rather than the
        // status line, which is for the sentence a USER can act on.
        for (const extra of [body.traceback, body.stderr]) {
          if (extra) this._logs = (this._logs || []).concat(String(extra).split("\n"));
        }
      } else {
        const result = this._forDrawnCells(res.body.result || {}, drawn, res.body.composition);
        if (!result) {
          this._runError = "The tool's answer does not fit the cells on view, so it is not shown.";
          this._logs = res.body.logs || null;
        } else {
          if (result.sweep) {
            this._sweep = this._normaliseSweep(result.sweep, entry.manifest);
            this._result = this._sweepStep();
            this._sweepFormOpen = false;
          } else {
            this._sweep = null;
            this._result = result;
          }
          this._resultParams = sentParams;
          this._logs = res.body.logs || null;
          this._resultAt = Date.now();
          // `seconds` is wall clock including interpreter start; `tool_seconds`
          // is the child's own measure. The user waited the wall clock, so that
          // is the number reported.
          this._seconds = Number(res.body.seconds);
          this._buildPaints(this._result);
          this._buildGlyphs(this._result.vectors);
          // Drawn on the canvas only from a window the user is looking at. A
          // window out of sight keeps its map and arrows for the moment it is
          // seen (_seen), rather than replacing what another window put there.
          if (this._onScreen()) {
            if (this._paintFn) PLUGINS._mapWindow = this;
            this._applyPaintIfOwned();
            this._showGlyphsIfPossible();
          } else {
            this._showOnSeen = true;
          }
        }
      }
      this._ended();
      this._renderRunState();
      this._renderResult();
      return res.ok && !this._runError;
    },

    // The run is over, whichever way. The card stops saying Running…; a run
    // that ended out of sight is announced, and its card says Done or Failed
    // until the window is seen. A cancel was the user's own doing and is
    // neither.
    _ended() {
      if (this._cancelled || this._onScreen()) {
        this._unseen = null;
      } else {
        this._unseen = this._runError ? "failed" : "done";
        PLUGINS._notifyEnded(this);
      }
      PLUGINS._renderRunBadges();
    },

    // The parameters the result on screen was computed with, as a copy, or
    // null when there is no result: exactly what its run sent, and for a sweep
    // the swept parameter at the step shown. Read by the export's provenance
    // (exportProviders.js) rather than the form's values: after a gene run
    // those still hold the column and level the run never sent, and any
    // slider moved since.
    resultParams() {
      if (!this._resultParams) return null;
      const out = JSON.parse(JSON.stringify(this._resultParams));
      const sw = this._sweep;
      if (sw && sw.index >= 0 && sw.index < sw.values.length) out[sw.param] = sw.values[sw.index];
      return out;
    },

    // A real cancel: the server kills the run's process group, and the run's
    // own request then answers `cancelled` (or with its result, if it finished
    // first — the tool's answer stands). Until that answer arrives the panel
    // says it is cancelling; nothing is discarded on the client's say-so.
    async cancelRun() {
      if (!this._running || !this._runId || this._cancelling) return false;
      const runId = this._runId;
      this._cancelling = true;
      this._cancelError = null;
      this._renderRunState();
      const res = await this._cancelOnServer();
      if (!res || res.ok || this._runId !== runId) return !!(res && res.ok);
      // Still running: say why the button did nothing, and offer it again.
      this._cancelling = false;
      this._cancelError = errText(res.body, "The server did not stop it.");
      this._renderRunState();
      return false;
    },

    // Fire-and-forget for destroy() and a new composition; awaited by cancelRun().
    _cancelOnServer() {
      if (!this._running || !this._runId) return null;
      return pluginFetch("/api/plugins/cancel", { run_id: this._runId });
    },

    // ---- the device ------------------------------------------------------
    // "cpu" or "gpu", sent with every run. A tool that declares no `gpu` runs
    // on the CPU. "optional" starts on the CPU; "required" starts on the GPU
    // when the computer has one. A machine with no GPU runs everything on the
    // CPU, which every tool must support.
    _deviceFor(manifest) {
      if (!manifest || !manifest.gpu) return "cpu";
      if (!(PLUGINS._system && PLUGINS._system.gpu)) return "cpu";
      return this._deviceChoice || (manifest.gpu === "required" ? "gpu" : "cpu");
    },

    // The same two-way switch the app uses everywhere (.pv-seg), shown only
    // for a tool that can use a GPU. GPU is disabled — with the reason as its
    // title — when there is none.
    _renderDevice(manifest) {
      const box = this._toolEl.querySelector(".pvt-device");
      box.replaceChildren();
      box.hidden = !manifest.gpu;
      if (!manifest.gpu) return;
      const sys = PLUGINS._system;
      const hasGpu = !!(sys && sys.gpu);
      const current = this._deviceFor(manifest);
      box.append(el("span", "pvt-label", "Device"));
      const seg = el("div", "pv-seg pvt-device-seg");
      seg.setAttribute("role", "radiogroup");
      seg.setAttribute("aria-label", "Device");
      for (const [value, text] of [["cpu", "CPU"], ["gpu", "GPU"]]) {
        const b = el("button", "pv-seg-btn pvt-device-btn", text);
        b.type = "button";
        b.dataset.device = value;
        b.setAttribute("role", "radio");
        b.setAttribute("aria-checked", String(current === value));
        b.classList.toggle("active", current === value);
        b.disabled = this._running || (value === "gpu" && !hasGpu);
        if (value === "gpu") {
          b.title = hasGpu ? String(sys.gpu_name || "Run on the GPU")
            : sys ? "This computer has no GPU." : "Looking for a GPU…";
        }
        b.onclick = () => {
          this._deviceChoice = value;
          this._renderDevice(manifest);
          // The row was rebuilt; keep the keyboard where the user left it.
          const again = box.querySelector(`.pvt-device-btn[data-device="${value}"]`);
          if (again && typeof again.focus === "function") again.focus();
        };
        seg.append(b);
      }
      box.append(seg);
      if (manifest.gpu === "required" && sys && !hasGpu) {
        box.append(el("p", "muted pvt-device-note",
          "This tool is meant for a GPU, and this computer has none. It will run on " +
          "the CPU, perhaps slowly."));
      }
    },

    _renderRunState() {
      const p = this._toolEl;
      const entry = this._openEntry();
      if (!p || !entry) return;
      // Re-derived here rather than only on open: the lasso and the isolated
      // section are viewer state the user changes with the panel still on
      // screen, and a line saying "every cell" over a live selection would be
      // describing a request that is not the one Run will send.
      this._renderScope();
      this._renderDevice(entry.manifest);
      const run = p.querySelector(".pvt-run");
      const cancel = p.querySelector(".pvt-cancel");
      const status = p.querySelector(".pvt-status");
      const missing = missingRequired(entry.manifest, this._values);
      run.disabled = this._running || missing.length > 0;
      run.textContent = this._running ? "Running…" : "Run";
      // Named, not just greyed out. A disabled button with no reason is the
      // single most common way a form dead-ends, and the answer here is always
      // one specific field.
      run.title = missing.length
        ? `Choose ${missing.join(" and ")} first.` : "Run this tool";
      cancel.hidden = !this._running;
      cancel.disabled = this._cancelling;
      status.classList.toggle("pvt-err", !!this._runError);
      if (this._running) {
        // Said out loud, because a panel that looks idle while a tool works
        // looks broken. The device is named when the tool had a choice of one.
        const dev = this._deviceFor(entry.manifest) === "gpu" ? "GPU" : "CPU";
        status.textContent = this._cancelling ? "Cancelling…"
          : (this._runningSweep ? "Sweeping…"
             : entry.manifest.gpu ? `Working on the ${dev}…` : "Working…")
            + (this._cancelError ? ` It could not be cancelled: ${this._cancelError}` : "");
      } else if (this._runError) {
        status.textContent = this._runError;
      } else if (this._cancelled) {
        status.textContent = "Cancelled.";
      } else if (this._compositionMoved) {
        status.textContent = "The sections on view changed. Run again for the sections now shown.";
      } else if (missing.length) {
        status.textContent = missing.length === 1
          ? `Choose ${missing[0]} to run this tool.`
          : `Choose ${missing.slice(0, -1).join(", ")} and ${missing[missing.length - 1]} to run this tool.`;
      } else if (this._result) {
        status.textContent = Number.isFinite(this._seconds)
          ? `Done in ${this._seconds.toFixed(1)} s.` : "Done.";
      } else {
        status.textContent = "";
      }
      const logs = p.querySelector(".pvt-logs");
      // Plain strings: ds.log() lines plus anything the tool print()ed, which
      // backend/plugin_runner.py folds in as log lines rather than letting an
      // unexpected stdout write break the newline-delimited protocol.
      const lines = (this._logs || []).map(String);
      logs.hidden = !lines.length;
      p.querySelector(".pvt-log-body").textContent = lines.join("\n");
    },

    // ====================================================================
    // (d) Native results and extensible views/downloads
    // ====================================================================
    // Fixed order — cells, labels, vectors, views, images, series, radar, chord,
    // matrix, table, files — because a result is read from the picture
    // outwards: where it is in the tissue, which way it is going there, the
    // figures the tool drew itself, how it behaves along an axis, how it
    // distributes across pairs, and the numbers behind all of it. `labels` is
    // the categorical twin of `cells` (both colour the map) and sits beside
    // it; `vectors` sits directly under the two because arrows are an
    // annotation OF the map, and a control for them anywhere else would be a
    // control for something the reader cannot see from it. A kind the tool did
    // not return is left `hidden` and therefore occupies nothing. The
    // text-only kind, the summary, is prose and belongs to the About drawer —
    // see the header note.
    _renderResult() {
      const p = this._toolEl;
      if (!p) return;
      const r = this._result || {};
      this._renderSweep();
      this._section(".pvt-about-run", r.summary, (host) => {
        host.append(el("h5", "pvt-out-title", "This run"));
        renderSummary(r.summary, host.appendChild(el("div", "pvt-about-summary")));
      });
      this._section(".pvt-out-cells", r.cells, (host) => this._renderCells(host, r.cells));
      this._section(".pvt-out-labels", r.labels, (host) => this._renderLabels(host, r.labels));
      this._section(".pvt-out-vectors", r.vectors, (host) => this._renderVectors(host, r.vectors));
      this._section(".pvt-out-views", r.views, (host) => this._renderViews(host, r.views));
      this._section(".pvt-out-images", r.images, (host) => this._renderImages(host, r.images));
      this._section(".pvt-out-series", r.series, (host) => this._renderSeries(host, r.series));
      this._section(".pvt-out-radar", r.radar, host => RADIAL.radar(host, r.radar));
      this._section(".pvt-out-chord", r.chord, host => RADIAL.chord(host, r.chord));
      this._section(".pvt-out-matrix", r.matrix, (host) => this._renderMatrix(host, r.matrix));
      this._section(".pvt-out-table", r.table, (host) => this._renderTable(host, r.table));
      this._section(".pvt-out-files", r.files, (host) => this._renderFiles(host, r.files));
      // A run whose prose landed behind a shut drawer would otherwise finish
      // silently. The mark says text arrived; it does not open the drawer,
      // because a finished run answers with the picture first and the words
      // only when they are asked for.
      const about = p.querySelector(".pvt-about");
      p.querySelector(".pvt-info").classList.toggle(
        "pvt-info-unread", !about.querySelector(".pvt-about-run").hidden && about.hidden);
      this._mountExportButtons();
    },

    // ---- the export "+" per returned kind ---------------------------------
    // Zero work for a tool author: every kind a run returned gets the same
    // "+" the app's own plots have (EXPORT_ADD.plot). What is frozen per kind:
    //   cells   → one obs column (the per-cell values), the map as the picture
    //   labels  → one category obs column (each cell's category), the map as the picture
    //   vectors → a table x/y/u/v(/value), the map as the picture
    //   series  → a table line/x/y, the chart canvas
    //   matrix  → a table row × cols, the heatmap canvas
    //   table   → the table as it is, with no picture
    //   radar   → a table profile/axis/value, the SVG (vector + PNG)
    //   chord   → a table source/target/value/score, the SVG
    // The state of the moment is the tool, its parameter values and — when it
    // is small enough to travel — the result itself, so Open puts the panel
    // back as it was without a second run; a large result is re-run.
    EXPORT_KINDS: ["cells", "labels", "vectors", "series", "radar", "chord", "matrix", "table"],
    EXPORT_RESULT_MAX: 1500000,

    _mountExportButtons() {
      if (typeof EXPORT_ADD === "undefined" || !this._toolEl) return;
      const entry = this._openEntry();
      if (!entry) return;
      const m = entry.manifest;
      const r = this._result || {};
      for (const kind of this.EXPORT_KINDS) {
        const host = this._toolEl.querySelector(`.pvt-out-${kind}`);
        if (!host || host.hidden || r[kind] == null) continue;
        const payload = r[kind];
        const toolName = String(m.name || m.id);
        EXPORT_ADD.plot(host, {
          // No tab: a tool window floats over any tab, and the Tools tab
          // itself is the gallery, which hides floating panels.
          id: `plugin:${m.id}:${kind}`, tab: null, provider: `plugin:${m.id}:${kind}`,
          label: `this ${(KIND_LABEL[kind] || kind).toLowerCase()}`,
          // The key is the settings, not the run: the same values give the
          // same picture, so a re-run with them is "in the folder" and a
          // changed value marks the kept item stale.
          key: () => (this._openId === m.id && this._result && this._result[kind] != null)
            ? `plugin:${m.id}:${kind}:${JSON.stringify(this._values)}:${this._sweep ? this._sweep.index : "-"}` : null,
          title: () => {
            const sub = payload && (payload.title || payload.label);
            return `${toolName} · ${sub ? String(sub) : (KIND_LABEL[kind] || kind)}`;
          },
          data: () => this._exportData(kind, payload, m),
          picture: async () => {
            if (kind === "cells" || kind === "labels") {
              // The map is the picture, so it shows this kind when it is taken:
              // a result with both kinds paints one of them at a time.
              const paint = kind === "labels" ? this._labelsPaint : this._cellsPaint;
              if (paint && typeof VIEWER !== "undefined" && VIEWER.paintFn !== paint.fn) {
                this._paintWith(paint);
                await new Promise(res => requestAnimationFrame(() => requestAnimationFrame(res)));
              }
              return "stage";
            }
            if (kind === "vectors") return "stage";
            if (kind === "table") return null;
            return host.querySelector("svg, canvas") || host;
          },
          params: () => this._exportParams(m, kind),
          // `kind` says which map Open paints when the result has both.
          state: () => Object.assign(this._exportState(m), { kind }),
          fields: () => this._exportFields(m),
          // A changed value is a new run with it (the window shows "computing…").
          apply: async (st) => { await PLUGINS._exportRestore(Object.assign({}, st, { result: null })); },
          restore: (st) => PLUGINS._exportRestore(st),
          leave: () => this.close(),
        });
      }
    },

    _exportSlug(s) {
      return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48) || "tool";
    },

    _exportData(kind, p, m) {
      const tool = this._exportSlug(m.id);
      const prov = { tool: m.id, version: m.version || null, params: { ...this._values } };
      if (kind === "cells") {
        const values = Float64Array.from(p.values || [], v => (v == null ? NaN : Number(v)));
        const label = this._exportSlug(p.label || "value");
        return { columns: [{ name: label.includes(tool) ? label : `${tool}_${label}`, type: "float", values, unit: p.units || null }] };
      }
      if (kind === "labels") {
        const cats = (p.categories || []).map(String), codes = p.values || [];
        const label = this._exportSlug(p.label || "labels");
        return { columns: [{
          name: label.includes(tool) ? label : `${tool}_${label}`, type: "category", categories: cats, values: codes, keepOrder: true,
          // A cell the tool left without a category is empty, never the first one.
          format: (i) => {
            const v = codes[i], c = (v === null || v === undefined) ? -1 : Number(v);
            return (Number.isInteger(c) && c >= 0 && c < cats.length) ? cats[c] : "";
          },
        }] };
      }
      if (kind === "vectors") {
        const n = (p.x || []).length;
        const hasVal = Array.isArray(p.value);
        const columns = ["x", "y", "u", "v"].concat(hasVal ? ["value"] : []);
        const rows = [];
        for (let i = 0; i < n; i++) {
          const row = [p.x[i], p.y[i], p.u[i], p.v[i]];
          if (hasVal) row.push(p.value[i]);
          rows.push(row);
        }
        return { tables: [{ name: `${tool}_vectors`, columns, rows, provenance: prov }] };
      }
      if (kind === "series") {
        const rows = [];
        (p.lines || []).forEach((l, li) => {
          const label = String(l.label || `line ${li + 1}`);
          const n = Math.min((l.x || []).length, (l.y || []).length);
          for (let i = 0; i < n; i++) rows.push([label, l.x[i], l.y[i]]);
        });
        return { tables: [{ name: `${tool}_series`, columns: ["line", p.x_label || "x", p.y_label || "y"], rows, provenance: prov }] };
      }
      if (kind === "matrix") {
        const cols = (p.cols || []).map(String);
        const rows = (p.rows || []).map((name, i) => [String(name)].concat(cols.map((_, j) => ((p.values || [])[i] || [])[j] ?? null)));
        return { tables: [{ name: `${tool}_matrix`, columns: ["row"].concat(cols), rows, provenance: prov }] };
      }
      if (kind === "table") {
        return { tables: [{ name: `${tool}_${this._exportSlug(p.title || "table")}`, columns: (p.columns || []).map(String),
                            rows: (p.rows || []).map(r => (Array.isArray(r) ? r : [r])), provenance: prov }] };
      }
      if (kind === "radar") {
        const rows = (p.profiles || []).flatMap(pr => (p.axes || []).map((a, i) => [String(pr.label), String(a), pr.values[i] ?? null]));
        return { tables: [{ name: `${tool}_radar`, columns: ["profile", "axis", p.units || "value"], rows, provenance: prov }] };
      }
      if (kind === "chord") {
        const name = (n) => n ? (n.group ? `${n.group}: ${n.label}` : n.label) : "";
        const rows = (p.links || []).map(l => [name(p.nodes[l.source]), name(p.nodes[l.target]), l.value, l.score ?? null]);
        return { tables: [{ name: `${tool}_chord`, columns: ["source", "target", p.units || "count", "score"], rows, provenance: prov }] };
      }
      return {};
    },

    _exportParams(m, kind) {
      const out = { tool: m.id, version: m.version || null, kind };
      for (const [k, v] of Object.entries(this._values || {})) {
        out[k] = (v != null && typeof v === "object") ? JSON.stringify(v) : v;
      }
      if (this._sweep) out.sweep = `${this._sweep.label} = ${this._sweep.values[this._sweep.index]}`;
      if (this._seconds != null && Number.isFinite(this._seconds)) out.seconds = Math.round(this._seconds * 10) / 10;
      return out;
    },

    // The manifest's parameters as the parameter window's fields. The window
    // edits state.values, so each field's key is "values.<name>".
    _exportFields(m) {
      const out = [];
      for (const p of (m.params || [])) {
        const base = { key: "values." + p.name, param: p.name, label: String(p.label || p.name), help: p.help || p.description || undefined };
        if (p.type === "int" || p.type === "float") {
          const hasRange = Number.isFinite(Number(p.min)) && Number.isFinite(Number(p.max));
          out.push(Object.assign(base, { type: hasRange ? "range" : "number", min: p.min, max: p.max, step: p.step != null ? p.step : (p.type === "int" ? 1 : "any") }));
        } else if (p.type === "bool") out.push(Object.assign(base, { type: "toggle" }));
        else if (p.type === "select") out.push(Object.assign(base, { type: "select", options: (p.options || p.choices || []).map(o => (o && typeof o === "object") ? { value: o.value, label: o.label || o.value } : o) }));
        else if (p.type === "gene") out.push(Object.assign(base, { type: "gene" }));
        else if (p.type === "genes") out.push(Object.assign(base, { type: "genes" }));
        else if (p.type === "text" || p.type === "json") out.push(Object.assign(base, { type: "text" }));
        else {
          // field pickers: the form's own select carries the dataset's choices
          const sel = this._toolEl && this._toolEl.querySelector(`.pvt-form select#${this._dom}_p_${CSS.escape(p.name)}`);
          if (sel) out.push(Object.assign(base, { type: "select", options: Array.from(sel.options).map(o => ({ value: o.value, label: o.textContent })) }));
          else out.push(Object.assign(base, { type: "text" }));
        }
      }
      return out;
    },

    _exportState(m) {
      const st = { tool: m.id, values: { ...this._values } };
      // The result rides along when it is small: Open then shows exactly what
      // was there, without running the tool again.
      try {
        const text = JSON.stringify(this._result || null);
        if (text && text.length <= this.EXPORT_RESULT_MAX) {
          st.result = JSON.parse(text);
          if (this._sweep) st.sweep = { index: this._sweep.index };
          st.seconds = this._seconds;
        }
      } catch (_) { /* a result that will not serialise is re-run instead */ }
      return st;
    },

    // The window's half of PLUGINS._exportRestore, once the window is open.
    async _restore(st, entry) {
      this._values = { ...defaultValues(entry.manifest), ...(st.values || {}) };
      this._renderForm(entry.manifest);
      if (st.result) {
        // The item's result replaces whatever this window was doing, a run
        // still going included.
        this._cancelOnServer();
        this._runToken++;
        this._running = false; this._runError = null;
        this._unseen = null;
        PLUGINS._renderRunBadges();
        this._sweep = null;
        this._result = st.result;
        this._seconds = (st.seconds != null) ? Number(st.seconds) : null;
        this._resultAt = Date.now();
        this._buildPaints(this._result);
        this._buildGlyphs(this._result.vectors);
        this._applyPaintIfOwned();
        this._showGlyphsIfPossible();
        this._renderRunState();
        this._renderResult();
      } else {
        await this.run();
      }
      const kept = st.kind === "cells" ? this._cellsPaint : st.kind === "labels" ? this._labelsPaint : null;
      if (kept) this._usePaint(kept);
      // Reopened from the export: the map is what the item shows, so it is
      // painted (the colouring from before Open comes back on leaving).
      if (this._paintFn && typeof VIEWER !== "undefined") {
        VIEWER.setPaint(PAINT_KEY, this._paintFn);
        PLUGINS._mapWindow = this;
      }
    },

    // ---- the sweep ------------------------------------------------------
    _normaliseSweep(raw, manifest) {
      const spec = (manifest.params || []).find(p => p.name === raw.param) || {};
      const values = (raw.values || []).map(Number);
      const want = Number(this._values[raw.param]);
      // Open on the step nearest the value the form holds: the sweep is read
      // against the setting the user already had.
      let index = 0;
      values.forEach((v, i) => { if (Math.abs(v - want) < Math.abs(values[index] - want)) index = i; });
      return { param: raw.param, label: String(spec.label || raw.param), values,
               steps: raw.steps || [], index };
    },

    // The result at the slider's step — a refused step is shown as its
    // sentence, never as an empty picture that looks like an answer.
    _sweepStep() {
      const sw = this._sweep;
      if (!sw) return null;
      const step = sw.steps[sw.index] || {};
      return step.error ? { __refused: step.error } : step;
    },

    _renderSweep() {
      this._renderSweepChrome();
      const host = this._toolEl && this._toolEl.querySelector(".pvt-out-sweep");
      if (!host) return;
      const sw = this._sweep;
      host.hidden = !sw;
      if (!sw) { host.replaceChildren(); host._sweep = null; return; }
      if (host._sweep !== sw) {
        // Built once per sweep; a drag only updates what follows the index.
        // One row, directly above the swept output (every kind the step did
        // not return is hidden and takes no space).
        host._sweep = sw;
        host.replaceChildren();
        const row = el("div", "pvt-slab-row pvt-sweep-row");
        const range = el("input", "pvt-range pvt-sweep-range");
        range.type = "range"; range.min = "0"; range.max = String(sw.values.length - 1);
        range.step = "1"; range.value = String(sw.index);
        range.setAttribute("aria-label", `${sw.label}: sweep step`);
        row.append(el("span", "pvt-sweep-lbl", sw.label), range, el("span", "pvt-sweep-value"));
        host.appendChild(row);
        if (!this._sweepScrub && typeof SCALE_SCRUB !== "undefined") {
          this._sweepMeter = SCALE_SCRUB.frameMeter();
          this._sweepScrub = SCALE_SCRUB.coalesce(() => this._applySweepIndex(), this._sweepMeter);
        }
        range.oninput = () => {
          if (!this._sweep) return;
          this._sweep.index = Math.max(0, Math.min(this._sweep.values.length - 1, Number(range.value) | 0));
          if (this._sweepScrub) this._sweepScrub.schedule(); else this._applySweepIndex();
        };
      }
      const i = sw.index, v = sw.values[i];
      const step = sw.steps[i] || {};
      const value = host.querySelector(".pvt-sweep-value");
      value.textContent = step.error ? `${fmtNumber(v)} · no result` : fmtNumber(v);
      value.title = step.error ? String(step.error.message || "") : "";
      value.classList.toggle("pvt-err", !!step.error);
    },

    // While a sweep result is shown the form folds into one line, so the
    // sweep slider and the output it drives fit the panel together.
    _renderSweepChrome() {
      const p = this._toolEl;
      if (!p) return;
      const sw = this._sweep;
      const folded = !!sw && !this._sweepFormOpen;
      p.classList.toggle("pvt-sweeping", folded);
      const box = p.querySelector(".pvt-sweep-summary");
      if (!box) return;
      box.hidden = !folded;
      // Called on every scrub frame: rebuilt only when the sweep or the fold
      // changed.
      const key = folded ? sw : null;
      if (box._for === key) return;
      box._for = key;
      box.replaceChildren();
      if (!folded) return;
      const lo = sw.values[0], hi = sw.values[sw.values.length - 1];
      box.append(el("span", "pvt-sweep-summary-text",
        `${sw.label} ${fmtNumber(lo)}–${fmtNumber(hi)} · ${sw.values.length} steps`));
      const edit = el("button", "btn-mini pvt-sweep-edit", "Edit");
      edit.type = "button";
      edit.onclick = () => { this._sweepFormOpen = true; this._renderSweepChrome(); };
      box.appendChild(edit);
    },

    // One sweep frame: the result at the new step, drawn by the same
    // renderers a single run uses.
    _applySweepIndex() {
      if (!this._sweep || !this._toolEl) return;
      this._result = this._sweepStep();
      this._renderResult();
    },

    // Measured cost of one sweep frame, in ms (tests read it).
    sweepStats() { return this._sweepMeter ? this._sweepMeter.stats() : { n: 0 }; },

    _section(selector, payload, draw) {
      const host = this._toolEl.querySelector(selector);
      if (!host) return;
      // Preserve a view's zoom/controls during native overlay toggles and
      // panel reopen. A new result or clear removes the old browsing context.
      if (selector === ".pvt-out-views" && host._viewPayload === payload) return;
      if (selector === ".pvt-out-views") host._viewPayload = payload;
      host.replaceChildren();
      const present = payload != null && !(typeof payload === "string" && !payload.trim());
      host.hidden = !present;
      if (present) draw(host);
    },

    _renderViews(host, views) {
      // Tool HTML never enters the parent DOM. No same-origin, forms, popups,
      // top navigation or download privileges; no parent message/RPC bridge.
      const csp = "default-src 'none'; script-src 'unsafe-inline' blob:; " +
        "style-src 'unsafe-inline'; img-src data: blob:; font-src data:; " +
        "connect-src 'none'; frame-src 'none'; object-src 'none'; " +
        "base-uri 'none'; form-action 'none'";
      for (const view of views) {
        host.appendChild(el("h5", "pvt-out-title", view.title));
        const frame = el("iframe", "pvt-custom-view");
        frame.title = view.title;
        frame.setAttribute("sandbox", "allow-scripts");
        frame.setAttribute("referrerpolicy", "no-referrer");
        frame.setAttribute("allow", "camera 'none'; microphone 'none'; geolocation 'none'; clipboard-read 'none'; clipboard-write 'none'");
        frame.style.height = `${view.height}px`;
        // The host policy precedes all tool markup. Later meta policies can
        // only restrict it further, never grant additional privileges.
        frame.srcdoc = '<!doctype html><meta charset="utf-8">' +
          `<meta http-equiv="Content-Security-Policy" content="${csp}">` + view.html;
        host.appendChild(frame);
      }
    },

    _renderFiles(host, files) {
      host.appendChild(el("h5", "pvt-out-title", "Downloads"));
      for (const file of files) {
        const button = el("button", "btn-mini pvt-download", `${file.name} (${num(file.size)} bytes)`);
        button.type = "button";
        button.onclick = () => {
          const bytes = Uint8Array.from(atob(file.base64), c => c.charCodeAt(0));
          // Always download as bytes, never navigate a same-origin window to
          // active content such as HTML/SVG supplied by a tool.
          const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
          const a = el("a"); a.href = url; a.download = file.name;
          document.body.appendChild(a); a.click(); a.remove();
          setTimeout(() => URL.revokeObjectURL(url), 1000);
        };
        host.appendChild(button);
      }
    },

    // Figures the tool drew itself (matplotlib, ggplot2, …). Always an <img>
    // with a data: URL, never inlined markup: an SVG inside <img> cannot run a
    // script or reach the page, which is the same reason card art is drawn
    // that way.
    _renderImages(host, images) {
      for (const img of images) {
        if (!img) continue;
        const title = String(img.title || "Figure");
        host.append(el("h5", "pvt-out-title", title));
        const src = imageSrc(img);
        if (!src) {
          host.append(el("p", "muted", "This figure could not be shown."));
          continue;
        }
        const node = el("img", "pvt-image");
        node.alt = title;
        node.decoding = "async";
        node.src = src;
        // The panel shrinks a figure to its own width; a click (or Enter)
        // opens it at the size the tool drew it.
        node.tabIndex = 0;
        node.title = "Open at full size";
        node.onclick = () => openFigure(src, title);
        node.onkeydown = (e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openFigure(src, title); }
        };
        host.append(node);
      }
    },

    // ---- the map: cells and labels --------------------------------------
    // Both kinds are built on arrival. A result that carries both shows its
    // categories first — a niche map is the answer and a score is its detail —
    // and each section's "Paint the map" switches to the other.
    _buildPaints(result) {
      this._cellsPaint = this._buildPaint(result && result.cells);
      this._labelsPaint = this._buildLabels(result && result.labels);
      this._usePaint(this._labelsPaint || this._cellsPaint);
    },

    _usePaint(paint) {
      this._paintFn = paint ? paint.fn : null;
      this._paintMeta = paint ? paint.meta : null;
    },

    // "Paint the map": this map becomes the one hover reads, and it goes on
    // the canvas now — the user asked.
    _paintWith(paint) {
      if (!paint || typeof VIEWER === "undefined") return false;
      this._usePaint(paint);
      VIEWER.setPaint(PAINT_KEY, paint.fn);
      PLUGINS._mapWindow = this;
      return true;
    },

    // ---- cells ----------------------------------------------------------
    _buildPaint(cells) {
      if (!cells || !Array.isArray(cells.values) || !cells.values.length) return null;
      const values = Float64Array.from(cells.values, v => (v == null ? NaN : Number(v)));
      const ramp = rampFor({ ...cells, values });
      const [lo, hi] = ramp.domain;
      const span = hi - lo;
      const cmap = ramp.colormap;
      const meta = {
        kind: "cells",
        label: String(cells.label || "value"),
        units: String(cells.units || ""),
        domain: ramp.domain, colormap: cmap, diverging: ramp.diverging,
        values,
      };
      const fn = (i) => {
        const v = values[i];
        if (!Number.isFinite(v)) return NO_VALUE_RGBA;    // absence, not zero
        const t = Math.max(0, Math.min(1, (v - lo) / span));
        const rgb = rampColor(cmap, t);
        return [rgb[0], rgb[1], rgb[2], 220];
      };
      return { fn, meta };
    },

    _renderCells(host, cells) {
      host.append(el("h5", "pvt-out-title", String(cells.label || "Per-cell value")));
      const cp = this._cellsPaint;
      if (!cp) {
        host.append(el("p", "muted", "This tool returned no usable per-cell values."));
        return;
      }
      const meta = cp.meta;
      const [lo, hi] = meta.domain;
      // The colorbar is the app's own (tabs.js colorbarHTML), painted with a
      // gradient generated FROM the LUT the cells are sampled from, so the
      // legend cannot drift from the map. Bare numbers at the ends and the unit
      // in the middle label, the way the Genes and Obsm colorbars already read:
      // repeating "cells / unit²" at both ends of a 200px bar spends the whole
      // width on a constant.
      if (typeof colorbarHTML === "function") {
        const bar = el("div", "pvt-colorbar");
        // The middle slot carries the UNITS, not the label: the section heading
        // right above already says "log10 local density", and repeating it
        // inside a 200px bar would squeeze the two numbers that are the only
        // thing the bar is actually for. The units are the one fact the
        // heading does not carry. Tool-written, so through the app's own
        // escaper — the same one hoverText uses, and the only tool text that
        // reaches this shared HTML builder.
        const esc = (typeof escapeHtml === "function") ? escapeHtml : String;
        bar.innerHTML = colorbarHTML("", fmtNumber(lo), fmtNumber(hi),
          esc(meta.units || ""), rampCss(meta.colormap));
        host.append(bar);
      }
      const legend = el("p", "muted pvt-cells-note");
      legend.append(document.createTextNode(meta.diverging
        ? "Diverging, centred on zero. " : ""));
      legend.append(document.createTextNode(
        "Cells the tool had no value for are drawn dim rather than at the low end of the ramp."));
      host.append(legend);
      const paint = el("button", "btn btn-primary pvt-paint", "Paint the map");
      paint.type = "button";
      paint.onclick = () => this._paintWith(this._cellsPaint);
      host.append(paint);
    },

    // ---- labels ---------------------------------------------------------
    // One category per cell, painted the way communities.js paints its
    // computed labels: a flat colour per category from the tool's own `colors`
    // or the app's paletteForN, and NO_VALUE_RGBA for a cell the tool left
    // without one. Deliberately NOT makeCategoricalTab, whose legend writes
    // recolours and renames into the dataset's meta.json — a tool's result is
    // transient and must never edit the dataset.
    _buildLabels(labels) {
      if (!labels || !Array.isArray(labels.values) || !labels.values.length) return null;
      const categories = (labels.categories || []).map(String);
      const k = categories.length;
      if (!k) return null;
      const palette = (typeof paletteForN === "function") ? paletteForN(k) : [];
      const given = Array.isArray(labels.colors) ? labels.colors : [];
      const hex = categories.map((_, c) => {
        const h = given[c];
        return (typeof h === "string" && /^#[0-9a-fA-F]{6}$/.test(h)) ? h : (palette[c] || "#888888");
      });
      const rgb = hex.map(h => (typeof hexToRgb === "function") ? hexToRgb(h) : [136, 136, 136]);
      // `Number(null)` is 0, which is a real category, so null is caught
      // before the cast — the same trap the vectors renderer documents.
      const codeOf = (v) => {
        const c = (v === null || v === undefined) ? -1 : Number(v);
        return (Number.isInteger(c) && c >= 0 && c < k) ? c : -1;
      };
      const n = labels.values.length;
      const codes = new Int32Array(n);
      for (let i = 0; i < n; i++) codes[i] = codeOf(labels.values[i]);
      // The legend counts every cell the tool labelled (`values_all` when the
      // map draws only some of them), whatever level of detail is drawn.
      const every = Array.isArray(labels.values_all) ? labels.values_all : labels.values;
      const counts = new Array(k).fill(0);
      let missing = 0;
      for (let i = 0; i < every.length; i++) {
        const c = codeOf(every[i]);
        if (c >= 0) counts[c]++; else missing++;
      }
      const meta = {
        kind: "labels", label: String(labels.label || "Labels"),
        categories, hex, codes, counts, missing,
      };
      const fn = (i) => {
        const c = codes[i];
        if (!(c >= 0)) return NO_VALUE_RGBA;              // absence, not a category
        const col = rgb[c];
        return [col[0], col[1], col[2], 210];
      };
      return { fn, meta };
    },

    _renderLabels(host, labels) {
      const lp = this._labelsPaint;
      host.append(el("h5", "pvt-out-title", lp ? lp.meta.label : String(labels.label || "Labels")));
      if (!lp) {
        host.append(el("p", "muted", "This tool returned no usable labels."));
        return;
      }
      const m = lp.meta;
      // The shared .legend rows — swatch, name, count — written as nodes: a
      // category name is tool text.
      const list = el("ul", "legend pvt-labels-legend");
      list.setAttribute("aria-label", m.label);
      const row = (color, name, count) => {
        const li = el("li", "pvt-labels-row");
        const sw = el("span", "swatch");
        sw.style.background = color;
        sw.setAttribute("aria-hidden", "true");
        li.append(sw, el("span", "label", name), el("span", "count", num(count)));
        li.title = name;
        return li;
      };
      m.categories.forEach((name, c) => list.append(row(m.hex[c], name, m.counts[c])));
      if (m.missing) {
        const nv = NO_VALUE_RGBA;
        const none = row(`rgba(${nv[0]},${nv[1]},${nv[2]},${(nv[3] / 255).toFixed(2)})`,
          "No value", m.missing);
        none.classList.add("pvt-labels-none");
        list.append(none);
      }
      host.append(list);
      const paint = el("button", "btn btn-primary pvt-paint", "Paint the map");
      paint.type = "button";
      paint.onclick = () => this._paintWith(this._labelsPaint);
      host.append(paint);
    },

    // ---- vectors --------------------------------------------------------
    // The overlay half of a result. Unlike the other five kinds this one does
    // not draw INSIDE the panel at all — it installs an arrow field on the
    // canvas through PVVectorGlyphs (vectorglyphs.js) — so everything here is
    // the control and the legend for something the reader looks at elsewhere.
    _buildGlyphs(vectors) {
      this._glyphs = null;
      if (!vectors || !Array.isArray(vectors.x)) return;
      const { x, y, u, v } = vectors;
      const n = x.length;
      // Drop the arrows the tool had no answer for. NaN reaches here as null
      // (check_result's convention) and an arrow needs all four numbers to be
      // an arrow at all — drawing a partial one at the origin, which is what a
      // silent Number(null) === 0 would do, is the version of this that looks
      // like a measurement.
      const keep = [];
      for (let i = 0; i < n; i++) {
        if (Number.isFinite(x[i]) && Number.isFinite(y[i])
            && Number.isFinite(u[i]) && Number.isFinite(v[i])) keep.push(i);
      }
      if (!keep.length) return;
      const m = keep.length;
      const fx = new Float64Array(m), fy = new Float64Array(m);
      const fu = new Float64Array(m), fv = new Float64Array(m);
      // Colour scalar: whatever the tool named, else the magnitude. Through
      // the SAME rampFor the `cells` payload uses, so a tool that returns both
      // gets one ramp across its two pictures rather than two that disagree.
      const raw = Array.isArray(vectors.value) ? vectors.value : null;
      const values = new Float64Array(m);
      for (let j = 0; j < m; j++) {
        const i = keep[j];
        fx[j] = x[i]; fy[j] = y[i]; fu[j] = u[i]; fv[j] = v[i];
        // `Number(null)` is 0, not NaN, so the null the contract uses for "no
        // value" has to be caught BEFORE the cast — otherwise a colour scalar
        // the tool left blank is drawn at the bottom of the ramp, which reads
        // as a small value rather than as an absent one.
        const rv = raw ? raw[i] : Math.hypot(u[i], v[i]);
        const cv = (rv === null || rv === undefined) ? NaN : Number(rv);
        values[j] = Number.isFinite(cv) ? cv : NaN;
      }
      const ramp = rampFor({ ...vectors, values });
      const [lo, hi] = ramp.domain;
      const span = hi - lo;
      const rgba = new Uint8Array(m * 4);
      for (let j = 0; j < m; j++) {
        const val = values[j];
        // A colour scalar the tool had no value for still gets an arrow: its
        // DIRECTION is a measurement even when the thing it was coloured by is
        // not. It is drawn in the app's no-value grey, the same one the cells
        // use, rather than at the bottom of the ramp.
        const rgb = Number.isFinite(val)
          ? rampColor(ramp.colormap, Math.max(0, Math.min(1, (val - lo) / span)))
          : NO_VALUE_RGBA;
        const o = j * 4;
        rgba[o] = rgb[0]; rgba[o + 1] = rgb[1]; rgba[o + 2] = rgb[2]; rgba[o + 3] = 235;
      }
      this._glyphs = {
        x: fx, y: fy, u: fu, v: fv, rgba,
        pitch: Number(vectors.pitch) > 0 ? Number(vectors.pitch) : null,
        label: String(vectors.label || "vector"),
        units: String(vectors.units || ""),
        domain: ramp.domain, colormap: ramp.colormap, diverging: ramp.diverging,
        dropped: n - m, total: n,
        coloured: !!raw,
      };
    },

    /** Install the arrows on the canvas, if there are any and nothing blocks them. */
    showGlyphs() {
      const G = (typeof PVVectorGlyphs !== "undefined") ? PVVectorGlyphs : null;
      if (!G || !this._glyphs) return false;
      // The canvas holds one arrow field: another window's comes off, and its
      // button goes back to offering them.
      const before = PLUGINS._arrowsWindow;
      G.setField(this._glyphs);
      this._glyphsOn = true;
      PLUGINS._arrowsWindow = this;
      if (before && before !== this) {
        before._glyphsOn = false;
        before._renderVectorsSection();
      }
      this._renderResult();
      return true;
    },

    // The arrows' section alone, whose button follows the canvas: the rest of
    // the window (a sorted table, a drawn chart) is left as it is.
    _renderVectorsSection() {
      if (!this._toolEl) return;
      const r = this._result || {};
      this._section(".pvt-out-vectors", r.vectors, (host) => this._renderVectors(host, r.vectors));
    },

    // Takes the arrows off the canvas when they are this window's; the field
    // itself is kept.
    hideGlyphs() {
      const G = (typeof PVVectorGlyphs !== "undefined") ? PVVectorGlyphs : null;
      this._glyphsOn = false;
      if (PLUGINS._arrowsWindow !== this) return false;
      PLUGINS._arrowsWindow = null;
      if (!G) return false;
      return G.clear();
    },

    // Shown on arrival, the same way the map's paint is applied on arrival: a
    // result whose whole point is an overlay, sitting behind a button nobody
    // pressed, reads as a tool that returned nothing.
    _showGlyphsIfPossible() {
      if (!this._glyphs) return false;
      const G = (typeof PVVectorGlyphs !== "undefined") ? PVVectorGlyphs : null;
      if (!G || G.blockedReason({})) return false;
      return this.showGlyphs();
    },

    _renderVectors(host, vectors) {
      host.append(el("h5", "pvt-out-title",
        String(vectors.title || vectors.label || "Arrows")));
      const g = this._glyphs;
      if (!g) {
        host.append(el("p", "muted", "This tool returned no drawable arrows."));
        return;
      }
      const G = (typeof PVVectorGlyphs !== "undefined") ? PVVectorGlyphs : null;
      const blocked = G ? G.blockedReason({}) : "Arrows are unavailable in this build.";

      // The colorbar is the app's own, painted from the LUT the arrows are
      // sampled from, so the legend cannot drift from the overlay.
      if (typeof colorbarHTML === "function" && g.coloured) {
        const bar = el("div", "pvt-colorbar");
        const esc = (typeof escapeHtml === "function") ? escapeHtml : String;
        bar.innerHTML = colorbarHTML("", fmtNumber(g.domain[0]), fmtNumber(g.domain[1]),
          esc(g.label || ""), rampCss(g.colormap));
        host.append(bar);
      }

      const legend = el("p", "muted pvt-vectors-note");
      legend.append(document.createTextNode(
        `${num(g.x.length)} arrow${g.x.length === 1 ? "" : "s"}. Length is the ` +
        `magnitude${g.units ? ` (${g.units})` : ""}, scaled so the longest fits ` +
        "one step of the lattice; direction is the direction. " +
        (g.coloured ? "Colour is the value the tool coloured them by."
                    : "Colour is the magnitude.")));
      if (g.dropped) {
        legend.append(document.createTextNode(
          ` ${num(g.dropped)} of ${num(g.total)} had no value and are not drawn.`));
      }
      host.append(legend);

      if (blocked) {
        // Named, not silently absent. An overlay that does not appear and does
        // not say why is indistinguishable from a broken one.
        const why = el("p", "muted pvt-vectors-blocked", blocked);
        host.append(why);
        return;
      }
      const on = !!this._glyphsOn;
      const btn = el("button", `btn ${on ? "btn-mini" : "btn-primary"} pvt-glyphs`,
        on ? "Hide the arrows" : "Overlay the arrows");
      btn.type = "button";
      btn.onclick = () => { if (this._glyphsOn) { this.hideGlyphs(); this._renderResult(); } else this.showGlyphs(); };
      host.append(btn);
    },

    // ---- table ----------------------------------------------------------
    _renderTable(host, table) {
      const cols = (table.columns || []).map(String);
      const rows = (table.rows || []).map(r => (Array.isArray(r) ? r : [r]));
      if (table.title) host.append(el("h5", "pvt-out-title", String(table.title)));
      if (!cols.length || !rows.length) {
        host.append(el("p", "muted", "The tool returned an empty table."));
        return;
      }
      const numeric = cols.map((_, c) => columnIsNumeric(rows, c));
      // Sort state lives on the section, not on the module: it belongs to THIS
      // table and dies with it, and a module-level field would carry a column
      // index from one tool's table into another tool's.
      const state = { col: Math.max(0, cols.indexOf(String(table.sort_by ?? ""))), dir: -1 };
      if (table.sort_by == null || !cols.includes(String(table.sort_by))) state.col = -1;

      const wrap = el("div", "pvt-table-wrap");
      const tbl = el("table", "pvt-table");
      const thead = el("thead");
      const hrow = el("tr");
      const body = el("tbody");
      cols.forEach((name, c) => {
        const th = el("th", numeric[c] ? "pvt-num" : null);
        const btn = el("button", "pvt-sort", name);
        btn.type = "button";
        btn.onclick = () => {
          state.dir = (state.col === c) ? -state.dir : (numeric[c] ? -1 : 1);
          state.col = c;
          fill();
        };
        th.appendChild(btn);
        hrow.appendChild(th);
      });
      thead.appendChild(hrow);
      const fill = () => {
        const order = rows.slice();
        if (state.col >= 0) {
          const c = state.col, dir = state.dir;
          order.sort((a, b) => {
            const x = a[c], y = b[c];
            // Nulls last in BOTH directions: a missing value is not the
            // smallest value, and sorting it to the top hides the real extreme.
            if (x == null && y == null) return 0;
            if (x == null) return 1;
            if (y == null) return -1;
            if (numeric[c]) return (x - y) * dir;
            return String(x).localeCompare(String(y)) * dir;
          });
        }
        body.replaceChildren();
        for (const r of order) {
          const tr = el("tr");
          cols.forEach((_, c) => {
            const v = r[c];
            const td = el("td", numeric[c] ? "pvt-num" : null,
              numeric[c] ? fmtNumber(v) : (v == null ? "—" : String(v)));
            tr.appendChild(td);
          });
          body.appendChild(tr);
        }
        thead.querySelectorAll("th").forEach((th, c) => {
          th.setAttribute("aria-sort", state.col !== c ? "none"
            : (state.dir > 0 ? "ascending" : "descending"));
        });
      };
      fill();
      tbl.append(thead, body);
      wrap.appendChild(tbl);
      host.append(wrap);
      host.append(el("p", "muted pvt-table-note", `${num(rows.length)} rows.`));
    },

    // ---- series ---------------------------------------------------------
    // A canvas, not SVG: 5,000 points per line (the manifest's ceiling) times
    // several lines is tens of thousands of path nodes in a panel that also
    // scrolls, and a Monte-Carlo envelope is one filled shape either way.
    _renderSeries(host, series) {
      if (series.title) host.append(el("h5", "pvt-out-title", String(series.title)));
      const lines = (series.lines || []).filter(l => l && l.x && l.y && l.x.length);
      if (!lines.length) { host.append(el("p", "muted", "The tool returned an empty chart.")); return; }
      const wrap = el("div", "pvt-chart-wrap");
      const cv = el("canvas", "pvt-chart");
      const tip = el("div", "pvt-chart-tip");
      tip.hidden = true;
      wrap.append(cv, tip);
      host.append(wrap);
      const legend = el("ul", "pvt-chart-legend");
      const palette = (typeof paletteForN === "function") ? paletteForN(lines.length) : [];
      lines.forEach((l, i) => {
        const li = el("li", "pvt-chart-key");
        const sw = el("span", "pvt-chart-swatch");
        sw.style.background = String(l.color || palette[i] || "#8ab4f8");
        if (l.dashed) sw.classList.add("pvt-chart-swatch-dashed");
        li.append(sw, el("span", null, String(l.label || `line ${i + 1}`)));
        legend.append(li);
      });
      host.append(legend);
      // Deferred one frame: the canvas has no layout until it is in the
      // document, and sizing it from a zero-width box draws a 1px chart.
      const draw = () => this._drawSeries(cv, tip, series, lines, palette);
      requestAnimationFrame(draw);
      // The panel is resizable, so the chart has to follow its box. One
      // observer per chart, released with the section it draws into.
      if (typeof ResizeObserver === "function") {
        const ro = new ResizeObserver(() => draw());
        ro.observe(wrap);
      }
    },

    _drawSeries(cv, tip, series, lines, palette) {
      const wrap = cv.parentNode;
      if (!wrap || !wrap.isConnected) return;
      const W = Math.max(200, wrap.clientWidth || 320);
      const H = Math.max(150, Math.round(W * 0.58));
      const DPR = Math.min(2, window.devicePixelRatio || 1);
      cv.width = Math.round(W * DPR); cv.height = Math.round(H * DPR);
      cv.style.width = W + "px"; cv.style.height = H + "px";
      const ctx = cv.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      ctx.clearRect(0, 0, W, H);

      const logX = !!series.log_x;
      const pad = { l: 52, r: 10, t: 10, b: 34 };
      const plotW = W - pad.l - pad.r, plotH = H - pad.t - pad.b;
      const rules = (series.rules || []).map(Number).filter(Number.isFinite);
      let xMin = Infinity, xMax = -Infinity, yMin = Infinity, yMax = -Infinity;
      for (const l of lines) {
        for (let i = 0; i < l.x.length; i++) {
          const x = Number(l.x[i]), y = Number(l.y[i]);
          if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
          // A log axis cannot show zero or a negative; those points are dropped
          // from the RANGE too, or one of them would set the minimum to -inf.
          if (logX && !(x > 0)) continue;
          if (x < xMin) xMin = x; if (x > xMax) xMax = x;
          if (y < yMin) yMin = y; if (y > yMax) yMax = y;
        }
      }
      // A reference line the axis does not reach is a reference line nobody can
      // see, so the rules widen the y range rather than being clipped away.
      for (const r of rules) { if (r < yMin) yMin = r; if (r > yMax) yMax = r; }
      if (!Number.isFinite(xMin) || !Number.isFinite(yMin)) return;
      if (xMax <= xMin) { xMin -= 0.5; xMax += 0.5; }
      if (yMax <= yMin) { yMin -= 0.5; yMax += 0.5; }
      const padY = (yMax - yMin) * 0.06;
      yMin -= padY; yMax += padY;
      const lx = (v) => (logX ? Math.log10(Math.max(v, Number.MIN_VALUE)) : v);
      const xa = lx(xMin), xb = lx(xMax);
      const X = (v) => pad.l + ((lx(v) - xa) / ((xb - xa) || 1)) * plotW;
      const Y = (v) => pad.t + plotH - ((v - yMin) / ((yMax - yMin) || 1)) * plotH;

      const css = getComputedStyle(document.documentElement);
      const ink = (name, fallback) => (css.getPropertyValue(name) || "").trim() || fallback;
      const axis = ink("--border", "#3a3f52");
      const text = ink("--text-muted", "#8b90a3");
      ctx.font = "10px var(--font-mono, monospace)";
      ctx.strokeStyle = axis; ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad.l, pad.t); ctx.lineTo(pad.l, pad.t + plotH);
      ctx.lineTo(pad.l + plotW, pad.t + plotH);
      ctx.stroke();
      ctx.fillStyle = text;
      ctx.textAlign = "right"; ctx.textBaseline = "middle";
      for (const v of [yMin, (yMin + yMax) / 2, yMax]) {
        ctx.fillText(fmtNumber(v), pad.l - 6, Y(v));
      }
      ctx.textAlign = "center"; ctx.textBaseline = "top";
      for (const v of [xMin, xMax]) ctx.fillText(fmtNumber(v), X(v), pad.t + plotH + 6);
      if (series.x_label) {
        ctx.fillText(String(series.x_label) + (logX ? " (log)" : ""),
          pad.l + plotW / 2, pad.t + plotH + 19);
      }
      if (series.y_label) {
        ctx.save();
        ctx.translate(11, pad.t + plotH / 2); ctx.rotate(-Math.PI / 2);
        ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.fillText(String(series.y_label), 0, 0);
        ctx.restore();
      }

      // Rules first, so a line drawn over one still reads as the foreground.
      ctx.save();
      ctx.setLineDash([3, 3]); ctx.strokeStyle = text; ctx.globalAlpha = 0.7;
      for (const r of rules) {
        ctx.beginPath(); ctx.moveTo(pad.l, Y(r)); ctx.lineTo(pad.l + plotW, Y(r)); ctx.stroke();
      }
      ctx.restore();

      const colorOf = (l, i) => String(l.color || palette[i] || "#8ab4f8");
      lines.forEach((l, i) => {
        const prev = i > 0 ? lines[i - 1] : null;
        // `band` fills to the PREVIOUS line — that is how a Monte-Carlo
        // envelope arrives: a lower bound, then an upper bound flagged band.
        // Filled before the strokes so the envelope sits behind its own edges.
        if (l.band && prev) {
          ctx.save();
          ctx.globalAlpha = 0.18;
          ctx.fillStyle = colorOf(l, i);
          ctx.beginPath();
          let started = false;
          for (let k = 0; k < l.x.length; k++) {
            const x = Number(l.x[k]), y = Number(l.y[k]);
            if (!Number.isFinite(x) || !Number.isFinite(y) || (logX && !(x > 0))) continue;
            if (!started) { ctx.moveTo(X(x), Y(y)); started = true; } else ctx.lineTo(X(x), Y(y));
          }
          for (let k = prev.x.length - 1; k >= 0; k--) {
            const x = Number(prev.x[k]), y = Number(prev.y[k]);
            if (!Number.isFinite(x) || !Number.isFinite(y) || (logX && !(x > 0))) continue;
            ctx.lineTo(X(x), Y(y));
          }
          if (started) { ctx.closePath(); ctx.fill(); }
          ctx.restore();
        }
      });
      lines.forEach((l, i) => {
        ctx.save();
        ctx.strokeStyle = colorOf(l, i);
        ctx.lineWidth = 1.6;
        ctx.setLineDash(l.dashed ? [5, 4] : []);
        ctx.beginPath();
        let started = false;
        for (let k = 0; k < l.x.length; k++) {
          const x = Number(l.x[k]), y = Number(l.y[k]);
          if (!Number.isFinite(x) || !Number.isFinite(y) || (logX && !(x > 0))) {
            started = false; continue;                 // a gap, not a straight line across it
          }
          if (!started) { ctx.moveTo(X(x), Y(y)); started = true; } else ctx.lineTo(X(x), Y(y));
        }
        ctx.stroke();
        ctx.restore();
      });

      // Hover: the nearest point ON EACH LINE at the cursor's x, because the
      // question a series answers is "what are the lines doing here", not
      // "which single point am I closest to".
      cv.onmousemove = (e) => {
        const box = cv.getBoundingClientRect();
        const px = e.clientX - box.left;
        if (px < pad.l || px > pad.l + plotW) { tip.hidden = true; return; }
        const wantX = logX
          ? Math.pow(10, xa + ((px - pad.l) / plotW) * (xb - xa))
          : xMin + ((px - pad.l) / plotW) * (xMax - xMin);
        const parts = [];
        lines.forEach((l, i) => {
          let best = -1, bestD = Infinity;
          for (let k = 0; k < l.x.length; k++) {
            const d = Math.abs(Number(l.x[k]) - wantX);
            if (d < bestD) { bestD = d; best = k; }
          }
          if (best >= 0) parts.push(`${l.label || `line ${i + 1}`}: ${fmtNumber(Number(l.y[best]))}`);
        });
        tip.hidden = false;
        tip.textContent = `${series.x_label || "x"} ≈ ${fmtNumber(wantX)} · ${parts.join(" · ")}`;
      };
      cv.onmouseleave = () => { tip.hidden = true; };
    },

    // ---- matrix ---------------------------------------------------------
    _renderMatrix(host, matrix) {
      if (matrix.title) host.append(el("h5", "pvt-out-title", String(matrix.title)));
      const rows = (matrix.rows || []).map(String);
      const cols = (matrix.cols || []).map(String);
      const vals = matrix.values || [];
      if (!rows.length || !cols.length) {
        host.append(el("p", "muted", "The tool returned an empty matrix."));
        return;
      }
      const wrap = el("div", "pvt-matrix-wrap");
      const cv = el("canvas", "pvt-matrix");
      const tip = el("div", "pvt-matrix-tip");
      tip.hidden = true;
      wrap.append(cv, tip);
      const note = el("p", "muted pvt-matrix-note");
      note.hidden = true;
      host.append(wrap, note);
      const draw = () => this._drawMatrix(cv, tip, rows, cols, vals, matrix);
      requestAnimationFrame(draw);
      if (typeof ResizeObserver === "function") new ResizeObserver(() => draw()).observe(wrap);
    },

    _drawMatrix(cv, tip, rows, cols, vals, matrix) {
      const wrap = cv.parentNode;
      if (!wrap || !wrap.isConnected) return;
      const flat = [];
      for (const row of vals) for (const v of (row || [])) if (Number.isFinite(v)) flat.push(v);
      const ramp = rampFor({ values: flat, colormap: matrix.colormap,
                             diverging: !!matrix.diverging });
      const [lo, hi] = ramp.domain;
      const span = (hi - lo) || 1;

      const css = getComputedStyle(document.documentElement);
      const ink = (name, fb) => (css.getPropertyValue(name) || "").trim() || fb;
      const text = ink("--text-muted", "#8b90a3");
      const W = Math.max(200, wrap.clientWidth || 320);
      const DPR = Math.min(2, window.devicePixelRatio || 1);
      const probe = cv.getContext("2d");
      if (!probe) return;
      probe.setTransform(1, 0, 0, 1, 0, 0);
      probe.font = "10px monospace";
      // The label gutters are MEASURED, not guessed: a fixed gutter either clips
      // "Oligodendrocyte precursor" or spends half the panel on "A".
      const fit = (labels, cap, floorPx) => Math.min(cap, Math.max(floorPx,
        Math.ceil(Math.max(...labels.map(t => probe.measureText(t).width))) + 8));
      let gutter = fit(rows, 140, 40);
      let headroom = fit(cols, 120, 28);
      const size = (g) => Math.max(6, Math.min(26, Math.floor((W - g - 4) / cols.length)));
      let cell = size(gutter);
      // Below roughly one line-height per cell the labels overlap into a smudge.
      // When they cannot be DRAWN they must not RESERVE either: an empty label
      // gutter beside a grid of 6px cells is the worst of both, paid for by the
      // grid. Handing that width back is what keeps the cells legible, and the
      // hover tooltip still names every row and column.
      const labelled = cell >= 9;
      if (!labelled) { gutter = 0; headroom = 0; cell = size(0); }
      const gridW = cell * cols.length, gridH = cell * rows.length;
      const H = headroom + gridH + 4;
      cv.width = Math.round((gutter + gridW + 4) * DPR); cv.height = Math.round(H * DPR);
      cv.style.width = (gutter + gridW + 4) + "px"; cv.style.height = H + "px";
      const ctx = cv.getContext("2d");
      ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
      ctx.clearRect(0, 0, gutter + gridW + 4, H);
      ctx.font = "10px monospace";

      for (let r = 0; r < rows.length; r++) {
        for (let c = 0; c < cols.length; c++) {
          const v = Number((vals[r] || [])[c]);
          if (!Number.isFinite(v)) {
            // Same rule as the cells map: a missing entry is drawn as absence,
            // never as the bottom of the ramp.
            ctx.fillStyle = `rgba(${NO_VALUE_RGBA[0]},${NO_VALUE_RGBA[1]},${NO_VALUE_RGBA[2]},0.25)`;
          } else {
            const rgb = rampColor(ramp.colormap, Math.max(0, Math.min(1, (v - lo) / span)));
            ctx.fillStyle = `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`;
          }
          ctx.fillRect(gutter + c * cell, headroom + r * cell, cell - 0.5, cell - 0.5);
        }
      }
      if (labelled) {
        ctx.fillStyle = text;
        ctx.textAlign = "right"; ctx.textBaseline = "middle";
        for (let r = 0; r < rows.length; r++) {
          ctx.fillText(rows[r], gutter - 4, headroom + r * cell + cell / 2);
        }
        ctx.save();
        ctx.textAlign = "left"; ctx.textBaseline = "middle";
        for (let c = 0; c < cols.length; c++) {
          ctx.save();
          ctx.translate(gutter + c * cell + cell / 2, headroom - 4);
          ctx.rotate(-Math.PI / 2);
          ctx.fillText(cols[c], 0, 0);
          ctx.restore();
        }
        ctx.restore();
      }
      // An unlabelled heatmap has to say so, or it reads as a picture rather
      // than as a matrix somebody can interrogate.
      const note = wrap.parentNode && wrap.parentNode.querySelector(".pvt-matrix-note");
      if (note) {
        note.hidden = labelled;
        note.textContent = `${rows.length} x ${cols.length} — too dense to label at this ` +
          "width; hover a cell for its row and column.";
      }

      cv.onmousemove = (e) => {
        const box = cv.getBoundingClientRect();
        const c = Math.floor((e.clientX - box.left - gutter) / cell);
        const r = Math.floor((e.clientY - box.top - headroom) / cell);
        if (r < 0 || c < 0 || r >= rows.length || c >= cols.length) { tip.hidden = true; return; }
        const v = Number((vals[r] || [])[c]);
        tip.hidden = false;
        tip.textContent = `${rows[r]} · ${cols[c]}: ${Number.isFinite(v) ? fmtNumber(v) : "no value"}`;
      };
      cv.onmouseleave = () => { tip.hidden = true; };
    },

    // ====================================================================
    // Paint ownership — ligandreceptor.js's rule, verbatim
    // ====================================================================
    _applyPaintIfOwned() {
      if (!this._paintFn || typeof VIEWER === "undefined") return false;
      const owns = typeof TABS !== "undefined" && TABS.paintingId === PAINT_KEY;
      const onTab = typeof TABS !== "undefined" && TABS.activeId === PAINT_KEY;
      if (!owns && !onTab) return false;
      VIEWER.setPaint(PAINT_KEY, this._paintFn);
      PLUGINS._mapWindow = this;
      return true;
    },

    // The Continuous tab's contract: name the value (or the category) under
    // the cursor. Reached through TABS.hoverInfo, which finds the Tools tab
    // because PAINT_KEY is the Tools tab's id, and PLUGINS.hoverText, which
    // asks the window whose map is on the canvas.
    hoverText(i) {
      const meta = this._paintMeta;
      if (!meta || !this._paintFn) return "";
      // The ONE place this file emits an HTML string rather than nodes, because
      // the hover readout's contract is a string and viewer.js assigns it with
      // innerHTML. The tool's own label, units and category names therefore go
      // through the app's own escapeHtml — the same escaper every other
      // hoverText uses, not a second one written here.
      const esc = (typeof escapeHtml === "function") ? escapeHtml : String;
      if (meta.kind === "labels") {
        const c = meta.codes[i];
        if (!(c >= 0)) return "";
        return `<span class="muted">${esc(meta.label)}:</span> ${esc(meta.categories[c])}`;
      }
      const v = meta.values[i];
      if (!Number.isFinite(v)) return "";
      const unit = meta.units ? ` ${meta.units}` : "";
      return `<span class="muted">${esc(meta.label)}:</span> ` +
             `${fmtNumber(v)}${esc(unit)}`;
    },

    // The capture legend (screenshot.js) for a labels map on the canvas: the
    // categories that have cells, in the colours they are drawn in. A ramp
    // has no legend here.
    legendDescriptor() {
      const meta = this._paintMeta;
      if (!meta || meta.kind !== "labels" || typeof VIEWER === "undefined"
          || VIEWER.paintFn !== this._paintFn) return null;
      const swatches = meta.categories
        .map((label, c) => ({ label, color: meta.hex[c], n: meta.counts[c] }))
        .filter(s => s.n > 0)
        .map(({ label, color }) => ({ label, color }));
      return swatches.length ? { kind: "swatches", title: meta.label, swatches } : null;
    },
  };

  Object.assign(PLUGINS, {
    // ====================================================================
    // (e) The Tool Store part of the group
    // ====================================================================
    // THE STORE IS NOT A PANEL: it is the lower part of the Community Tools
    // group. This entry point brings that part into view, opening the Tools
    // tab first when another tab is on screen, and puts focus on it.
    openStore() {
      if (typeof TABS !== "undefined" && TABS.activeId !== "tools"
          && typeof TABS.activate === "function"
          && typeof VIEWER !== "undefined" && typeof VIEWER._ctx === "function") {
        TABS.activate("tools", VIEWER._ctx());
      }
      if (!this._groupEl || !this._groupEl.isConnected
          || !this._groupEl.querySelector(".pvt-part-store")) return false;
      if (!this._storeTools && !this._storeLoading) this._loadStore(false);
      this._revealPending = true;
      return this._revealStore();
    },

    // openStore()'s scroll and focus. Done now, and again as each list
    // arrives until both have: a Tools tab built a moment ago is still
    // waiting for its installed cards, and they land ABOVE the store part and
    // would push it back down the page after a single early scroll.
    _revealStore() {
      if (!this._revealPending) return false;
      const part = this._groupEl && this._groupEl.isConnected
        ? this._groupEl.querySelector(".pvt-part-store") : null;
      if (!part) { this._revealPending = false; return false; }
      if (!this._listLoading && !this._storeLoading) this._revealPending = false;
      if (typeof part.scrollIntoView === "function") {
        try { part.scrollIntoView({ block: "start", behavior: "smooth" }); }
        catch (e) { part.scrollIntoView(); }
      }
      if (typeof part.focus === "function") {
        try { part.focus({ preventScroll: true }); } catch (e) { part.focus(); }
      }
      return true;
    },

    // The refresh control: the index read again now, past every cache on the
    // way — the host's five minutes and, through _storeGen, the art.
    refreshStore() {
      return this._loadStore(true);
    },

    // Called when the Tools tab is shown. A listing older than the host's own
    // cache is read again, so the part stays live without a request on every
    // visit; one that failed is retried on the same clock, and the refresh
    // button is there for anyone who will not wait.
    syncStore() {
      if (!this._groupEl || !this._groupEl.isConnected || this._storeLoading) return false;
      if (this._storeAt && Date.now() - this._storeAt < STORE_STALE_MS) return false;
      this._loadStore(false);
      return true;
    },

    async _loadStore(fresh) {
      const token = ++this._storeToken;
      this._storeLoading = true; this._storeError = null;
      this._renderStore();
      // Through the viewer's own route, never straight at the registry: the
      // host fetches and caches the index (a URL or a local folder), and a
      // same-origin request is the one no browser policy can block.
      const res = await pluginFetch(fresh ? "/api/plugins/store?fresh=1" : "/api/plugins/store");
      if (token !== this._storeToken) return;
      this._storeLoading = false;
      this._storeAt = Date.now();
      if (!res.ok) {
        // Offline or a registry that is down: the part says so in one line,
        // and the installed tools above it never depended on any of this.
        this._storeError = errText(res.body, "The store could not be reached.");
        this._storeTools = null;
        this._storePlaceholders = null;
      } else {
        const body = res.body;
        this._storeTools = (body.tools || []).map(t => t.manifest ? { ...t.manifest, ...t } : t)
          .filter(t => t && t.id);
        this._storePlaceholders = (body.placeholders || []).filter(x => x && x.id);
        if (fresh) this._storeGen++;
      }
      this._renderStore();
      // The installed cards carry the Update pills, which follow this
      // listing. They are drawn again only when the pills it calls for have
      // changed: a refresh that finds nothing new leaves the cards — and a
      // card the user has open in the gallery — exactly where they were.
      if (this._updateKey() !== this._pillKey) this._renderCards();
      this._revealStore();
    },

    // The installed version of a store tool, or null. The installed list is
    // the authority once it has loaded — it is what an install or an uninstall
    // refreshes — and the store's own `installed_version` until then.
    _installedVersion(t) {
      if (this._list) {
        const row = this._list.find(e => e.manifest.id === t.id);
        return row ? String(row.manifest.version || "") : null;
      }
      return t.installed_version == null ? null : String(t.installed_version);
    },

    // What the store has for this computer: the tools that are NOT installed.
    // An installed tool is in the part above, whatever its version, and a
    // newer version in the store is the Update pill on its card there.
    _storeOffers() {
      return (this._storeTools || []).filter(t => this._installedVersion(t) == null);
    },

    // Drawn from the listing and the installed list together, and called
    // after either changes: that is what moves a card from this part to the
    // one above on an install, and back on an uninstall, in a single render.
    _renderStore() {
      const section = this._groupEl;
      if (!section || !section.isConnected) return;
      const part = section.querySelector(".pvt-part-store");
      if (!part) return;
      const grid = part.querySelector(".pvt-store-grid");
      const status = part.querySelector(".pvt-store-status");
      const live = part.querySelector(".pvt-store-live");
      const refresh = part.querySelector(".pvt-store-refresh");
      grid.replaceChildren();
      status.textContent = "";
      status.title = "";
      // Busy, never disabled: a disabled button would drop the focus of
      // whoever just pressed it, and a second press only starts a newer read,
      // which _storeToken makes the one that lands.
      part.setAttribute("aria-busy", String(!!this._storeLoading));
      refresh.classList.toggle("is-loading", !!this._storeLoading);
      const ok = !!this._storeTools && !this._storeError;
      live.classList.toggle("is-live", ok);
      live.title = ok && this._storeAt
        ? `Live · ${new Date(this._storeAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
        : "";
      if (this._storeError) {
        // ONE short line. The host's own sentence (which address, which
        // error) is its tooltip, for whoever has to find out why.
        status.textContent = "The store can't be reached.";
        status.title = this._storeError;
        return;
      }
      if (!this._storeTools) {
        if (this._storeLoading) status.textContent = "Loading the store…";
        return;
      }
      const offers = this._storeOffers();
      // A placeholder that is installed here already (a tool copied in by
      // hand before it was published) is not "coming" to this computer.
      const soon = (this._storePlaceholders || [])
        .filter(p => this._installedVersion(p) == null);
      for (const t of offers) grid.append(this._storeCard(t));
      // After the tools, as on the store website: a promise is listed, but it
      // is not a tool yet.
      for (const p of soon) grid.append(this._soonCard(p));
      if (!offers.length && !soon.length) {
        status.textContent = (this._storeTools.length ? "Everything in the store is installed."
          : "The store has no tools yet.");
      }
    },

    // ONE store tool, drawn as the store website draws it and with less: its
    // art, its name, one row of tags, Install, and a way to its page. No
    // description and no byline — the description is the card's tooltip, and
    // everything else in words is what the store page is for.
    //
    // The card itself is not a control. Its two controls are a native
    // <button> and an <a>, each with a name that says which tool it acts on,
    // so a card is two tab stops and reads as "Install X" and "X on the store
    // website".
    _storeCard(t) {
      const id = String(t.id);
      const name = String(t.name || id);
      const li = el("li", "pvt-store-cell");
      // What the Tools gallery's search reads (TOOLS_GALLERY.applyFilter), so
      // a query that finds an installed tool also finds one still in the
      // store. Written once, here: the card is rebuilt, never edited.
      li.dataset.toolsSearch = [name, id, t.author, t.description, LANGUAGE_LABEL[t.language],
        ...(t.tags || []), ...(t.outputs || [])].filter(Boolean).join(" ").toLowerCase();
      const card = el("article", "pvt-store-card");
      // A DATA ATTRIBUTE OF ITS OWN, not the installed cards' data-pvt-id: the
      // two kinds of card answer different lookups (an id here is a tool that
      // is NOT installed), and a selector for one must never find the other.
      card.dataset.storeId = id;
      card.append(this._storeArt(t), el("h5", "pvt-store-name", name));
      // The description is the card's tooltip for the eye and, for a screen
      // reader, a line that is not drawn, which the Install button points at.
      const desc = String(t.description || "").trim();
      const descId = `pvt-store-desc-${id}`;
      if (desc) {
        card.title = desc;
        const said = el("p", "sr-only pvt-store-desc", desc);
        said.id = descId;
        card.append(said);
      }
      const tags = this._storeTags(t);
      if (tags) card.append(tags);

      const foot = el("div", "pvt-store-foot");
      const busy = this._installRunning() && this._install.source && this._install.source.id === id;
      const install = el("button", "btn-mini pvt-store-install", busy ? "Installing…" : "Install");
      install.type = "button";
      install.setAttribute("aria-label", `${busy ? "Installing" : "Install"} ${name}`);
      if (desc) install.setAttribute("aria-describedby", descId);
      // While an install runs, pressing any Install brings that install's
      // dialog back rather than starting a second one (_openInstall).
      install.onclick = () => this.installFromStore(id);
      const page = externalLink("pvt-store-page", null, this.storePageUrl(id));
      page.setAttribute("aria-label", `${name} on the store website`);
      page.title = "Store page";
      const glyph = el("span", "material-symbols-outlined", "open_in_new");
      glyph.setAttribute("aria-hidden", "true");
      page.append(glyph);
      foot.append(install, page);
      card.append(foot);
      li.append(card);
      return li;
    },

    // The tool's own preview.svg, through the host and never straight from
    // the registry, drawn through an <img> so an author's SVG stays a picture.
    // The URL carries the tool's version and the store's refresh count, which
    // is what makes it safe for the browser to cache: a new release or a
    // refresh asks again. Without art, or when it will not load, a neutral
    // plate with the manifest's glyph.
    _storeArt(t) {
      const plate = el("div", "pvt-store-art");
      plate.setAttribute("aria-hidden", "true");
      const tile = () => el("span", "material-symbols-outlined pvt-store-glyph",
        String(t.icon || "extension"));
      if (t.preview_url) {
        const img = el("img", "pvt-store-img");
        img.src = `/api/plugins/store/preview?id=${encodeURIComponent(t.id)}` +
                  `&v=${encodeURIComponent(t.version || "")}&r=${this._storeGen}`;
        img.alt = "";
        img.draggable = false;
        img.decoding = "async";
        img.loading = "lazy";
        img.onerror = () => plate.replaceChildren(tile());
        plate.append(img);
      } else {
        plate.append(tile());
      }
      return plate;
    },

    // ONE row of tags, in the store website's words: what the tool is written
    // in and whether it can use a GPU first (what installing it costs), then
    // what it draws. The row never wraps into a second one — a tag that does
    // not fit the card's width is left out whole rather than cut (plugins.css).
    _storeTags(t) {
      const ul = el("ul", "pvt-store-tags");
      ul.setAttribute("aria-label", "Language and outputs");
      const lang = LANGUAGE_LABEL[t.language];
      if (lang) ul.append(el("li", "pvt-store-tag pvt-store-tag-lang", lang));
      if (t.gpu) ul.append(el("li", "pvt-store-tag pvt-store-tag-gpu", "GPU"));
      // `summary` is every tool's; it tells a card nothing.
      const kinds = [...(t.outputs || []), ...(t.optional_outputs || [])]
        .map(String).filter((k, i, all) => k !== "summary" && all.indexOf(k) === i);
      for (const k of kinds) {
        const tag = el("li", "pvt-store-tag pvt-store-tag-out", k);
        if (KIND_LABEL[k]) tag.title = KIND_LABEL[k];
        ul.append(tag);
      }
      return ul.childNodes.length ? ul : null;
    },

    // "Coming soon": announced, not published. Dimmed, as on the store
    // website, with an empty plate, its name, and nothing to press.
    _soonCard(p) {
      const li = el("li", "pvt-store-cell");
      const name = String(p.name || p.id);
      li.dataset.toolsSearch = [name, p.id, p.description].filter(Boolean).join(" ").toLowerCase();
      const card = el("article", "pvt-store-card pvt-store-soon");
      const desc = String(p.description || "").trim();
      if (desc) card.title = desc;
      const plate = el("div", "pvt-store-art");
      plate.setAttribute("aria-hidden", "true");
      const foot = el("div", "pvt-store-foot");
      foot.append(el("span", "pvt-store-soon-tag", "Coming soon"));
      card.append(plate, el("h5", "pvt-store-name", name), foot);
      li.append(card);
      return li;
    },

    // ====================================================================
    // (f, g) Install and uninstall
    // ====================================================================
    // Every install goes through ONE dialog: where the tool's packages go, a
    // check of PointillViz's environment when that is the choice, then the
    // server's install job, watched to its last gate. A store tool always
    // brings a pixi environment — the registry accepts nothing else. A file
    // gets the same choice: whether it brings one is the server's to read, a
    // tool without one runs in PointillViz's own environment whichever was
    // chosen, and the finished install says where it runs.
    //
    // A store tool's gate findings ride along as `risks`: the store card is
    // kept to a picture and a name, so the dialog is where "this one opens
    // sockets" is said — at the moment the user decides, not in the report
    // that arrives once it is already installed.
    //
    // `from` is set for an UPDATE (the Update pill on an installed card): the
    // version it replaces. Same dialog, same job — the host's install is a
    // swap — and only the words change, so the user reads "Update" where they
    // pressed it.
    installFromStore(id, from) {
      const t = (this._storeTools || []).find(x => x.id === id) || { id };
      return this._openInstall({
        source: { id }, name: String(t.name || id), version: String(t.version || ""),
        language: t.language || null, gpu: t.gpu || null,
        risks: riskWords((t.report || {}).risks),
        from: from == null ? null : String(from),
      });
    },

    // The Update pill's action: the store's newer version, over the one
    // installed.
    updateFromStore(id) {
      const entry = (this._list || []).find(e => e.manifest.id === id);
      return this.installFromStore(id, entry ? String(entry.manifest.version || "") : "");
    },

    // A .pvtool is a zip, and JSON is the only body shape every one of these
    // routes speaks, so it travels as base64 rather than as a second
    // multipart code path on the server.
    async installFromFile(file) {
      const status = this._groupEl && this._groupEl.querySelector(".pvt-group-status");
      if (status) { status.classList.remove("pvt-err"); status.textContent = `Reading ${file.name}…`; }
      let b64 = null;
      try {
        b64 = await new Promise((resolve, reject) => {
          const fr = new FileReader();
          fr.onerror = () => reject(new Error("The file could not be read."));
          // readAsDataURL, then drop the "data:...;base64," prefix: it is the
          // one FileReader mode that produces base64 without a manual pass over
          // a multi-megabyte byte array.
          fr.onload = () => resolve(String(fr.result || "").split(",", 2)[1] || "");
          fr.readAsDataURL(file);
        });
      } catch (err) {
        if (status) { status.classList.add("pvt-err"); status.textContent = String(err.message || err); }
        return false;
      }
      if (status) status.textContent = "";
      return this._openInstall({
        source: { bundle_b64: b64, filename: file.name }, name: String(file.name),
        version: "", language: null, gpu: null,
      });
    },

    _openInstall(spec) {
      // One install at a time, on the server and here: asking for another
      // while one runs brings the running one back into view.
      if (this._installRunning()) { this._showInstall(true); return false; }
      if (!this._ensureInstallDialog()) return false;
      const st = this._install = {
        ...spec, choice: "own", mode: "own", view: "choose",
        note: "", check: null, jobId: null, stage: "download", log: [],
        report: null, manifest: null, installed: null, error: null,
        opener: (typeof document !== "undefined" && document.activeElement) || null,
      };
      this._showInstall(true);
      this._renderInstall();
      // Whether PointillViz's environment can take a tool depends on how
      // PointillViz was started, so it is asked afresh for every install.
      this._loadSystem(true).then(() => {
        if (this._install === st && st.view === "choose") this._renderInstall();
      });
      return true;
    },

    _installRunning() {
      return !!(this._install && this._install.view === "progress");
    },

    // The app's own .modal, built once and kept: an install outlives a
    // dataset switch, so reset() does not touch it.
    _ensureInstallDialog() {
      if (this._installEl && this._installEl.isConnected) return this._installEl;
      if (typeof document === "undefined" || !document.body) return null;
      const p = el("div", "modal pvi-modal");
      p.id = "plugin-install-modal";
      p.style.display = "none";
      p.innerHTML = `
        <div class="modal-backdrop"></div>
        <div class="modal-dialog pvi-dialog" role="dialog" aria-modal="true" aria-labelledby="pvi-title">
          <header>
            <span class="pvi-title" id="pvi-title">Install a community tool</span>
            <button type="button" class="btn-mini pvi-close" aria-label="Close">&times;</button>
          </header>
          <div class="pvi-body">
            <div class="pvi-content"></div>
            <p class="pvi-status muted" role="status" aria-live="polite"></p>
            <div class="pvi-actions"></div>
          </div>
        </div>`;
      p.querySelector(".pvi-close").onclick = () => this.closeInstall();
      p.addEventListener("keydown", (e) => {
        if (e.key === "Escape") { e.stopPropagation(); this.closeInstall(); }
      });
      document.body.appendChild(p);
      this._installEl = p;
      return p;
    },

    // util.js's showModal when it is there, for the entrance every other
    // dialog in the app has.
    _showInstall(open) {
      const p = this._installEl;
      if (!p) return;
      this._installOpen = !!open;
      if (typeof showModal === "function") showModal(p.id, open);
      else p.style.display = open ? "" : "none";
      if (open) this._focusInstall();
    },

    closeInstall() {
      const st = this._install;
      if (!this._installEl) return false;
      this._showInstall(false);
      // A running job carries on: polling continues, and the Tools group
      // reports how it ended. Anything else ends here — a check still in
      // flight lands nowhere.
      if (!this._installRunning()) this._install = null;
      if (st && st.opener && st.opener.isConnected && typeof st.opener.focus === "function") {
        st.opener.focus();
      }
      return true;
    },

    _focusInstall() {
      const p = this._installEl;
      const b = p && (p.querySelector(".pvi-actions .btn-primary") || p.querySelector(".pvi-close"));
      if (b && typeof b.focus === "function") b.focus();
    },

    _renderInstall() {
      const p = this._installEl, st = this._install;
      if (!p || !st) return;
      p.querySelector(".pvi-title").textContent = `${verbs(st)[0]} ${st.name}`;
      const content = p.querySelector(".pvi-content");
      content.replaceChildren();
      // An update says what it replaces: "v1.0.0 → v2.0.0".
      const version = !st.version ? ""
        : st.from != null ? `v${st.from || "?"} → v${st.version}` : `v${st.version}`;
      const facts = [version, LANGUAGE_LABEL[st.language] || "",
                     st.gpu ? `GPU ${st.gpu}` : "", st.source.id ? "" : "From a file"];
      if (facts.some(Boolean)) content.append(el("p", "muted pvi-facts", facts.filter(Boolean).join(" · ")));
      if (st.view === "choose" || st.view === "checking") this._installChoose(content, st);
      else if (st.view === "warn") this._installWarn(content, st);
      else this._installProgress(content, st);
      // Focus follows a change of view, never a poll: re-focusing every second
      // would pull the caret out of a log line someone is selecting.
      if (st._focused !== st.view && this._installOpen) { st._focused = st.view; this._focusInstall(); }
    },

    _installSay(text, error) {
      const s = this._installEl.querySelector(".pvi-status");
      s.textContent = text || "";
      s.classList.toggle("pvt-err", !!error);
    },

    // [label, class, onclick, disabled] per button, left to right; the
    // primary action is last, where the eye ends.
    _installButtons(buttons) {
      const row = this._installEl.querySelector(".pvi-actions");
      row.replaceChildren();
      for (const [text, cls, onclick, disabled] of buttons) {
        const b = el("button", `btn ${cls || ""}`.trim(), text);
        b.type = "button";
        b.disabled = !!disabled;
        b.onclick = onclick;
        row.append(b);
      }
    },

    _installChoose(content, st) {
      const sys = this._system;
      // pixi builds a tool's own environment. Not known until /system answers,
      // and nothing is refused on a guess. A store tool is sure to bring an
      // environment; a file may not, and then installs without pixi.
      const noPixi = !!sys && sys.pixi === false;
      const off = { own: noPixi && !!st.source.id, shared: !(sys && sys.shared_available) };
      if (off.shared && st.choice === "shared") st.choice = "own";
      const busy = st.view === "checking";
      const set = el("fieldset", "pvi-choices");
      // What each choice means is the legend's "?" (paramHelp.js); the group
      // keeps the question alone as its name.
      set.setAttribute("aria-label", "Where should its packages go?");
      const legend = el("legend", "pvi-legend", "Where should its packages go?");
      const q = globalThis.PARAM_HELP?.button("where its packages go",
        INSTALL_CHOICES.map(o => `${o.title}: ${o.desc}`).join("\n"));
      if (q) legend.append(" ", q);
      set.append(legend);
      for (const opt of INSTALL_CHOICES) {
        const isOff = off[opt.value];
        const label = el("label", "pvi-choice");
        label.classList.toggle("is-off", isOff);
        const input = el("input", "pvi-radio");
        input.type = "radio";
        input.name = "pvi-mode";
        input.value = opt.value;
        input.checked = st.choice === opt.value;
        input.disabled = isOff || busy;
        input.onchange = () => { if (input.checked) { st.choice = opt.value; st.note = ""; this._installSay(""); } };
        const text = el("span", "pvi-choice-text");
        text.append(el("span", "pvi-choice-title", opt.title));
        // Disabled, never hidden, and with the server's reason: the choice
        // exists, and the user is told what would make it available.
        if (opt.value === "own" && noPixi) {
          text.append(el("span", "pvi-choice-why", NO_PIXI));
        } else if (isOff) {
          text.append(el("span", "pvi-choice-why", sys
            ? String(sys.shared_reason || "It is not available here.")
            : "Checking whether it is available…"));
        }
        label.append(input, text);
        set.append(label);
      }
      content.append(set);
      // What the store's gates found this tool touching, in RISK_LABEL's
      // words, right above the sentence that says why it matters.
      if (st.risks && st.risks.length) {
        content.append(el("p", "pvi-risks", `Uses ${st.risks.join(", ")}.`));
      }
      content.append(el("p", "pvi-warning", STORE_WARNING));
      this._installSay(busy ? "Checking PointillViz's environment…" : st.note, !busy && !!st.note);
      this._installButtons([
        ["Cancel", "pvi-cancel", () => this.closeInstall()],
        [verbs(st)[0], "btn-primary pvi-go", () => this._confirmInstall(), busy || off[st.choice]],
      ]);
    },

    // PointillViz's environment is checked before anything is changed. A
    // consistent result installs straight away, with no warning; an
    // inconsistent one (a package PointillViz already has would change or go,
    // or the solver found no answer at all) is shown, and the user decides.
    async _confirmInstall() {
      const st = this._install;
      if (!st || st.view !== "choose") return false;
      if (st.choice !== "shared") return this._startInstall("own");
      st.view = "checking";
      st.note = "";
      this._renderInstall();
      const res = await pluginFetch("/api/plugins/install/check", { source: st.source, mode: "shared" });
      if (this._install !== st || st.view !== "checking") return false;
      const b = res.body || {};
      if (b.consistent === true) return this._startInstall("shared");
      if (b.consistent === false) {
        st.check = { changes: Array.isArray(b.changes) ? b.changes : [], error: String(b.error || "") };
        st.view = "warn";
        this._renderInstall();
        return false;
      }
      st.view = "choose";
      st.note = errText(b, "PointillViz's environment could not be checked.");
      this._renderInstall();
      return false;
    },

    _installWarn(content, st) {
      const changes = st.check.changes;
      if (changes.length) {
        content.append(el("p", "pvi-lead",
          `Installing ${st.name} into PointillViz's environment would change packages ` +
          "PointillViz already has:"));
        const ul = el("ul", "pvi-changes");
        for (const ch of changes) {
          const li = el("li", "pvi-change");
          // A real space between the two, so the line reads and copies as one.
          li.append(el("span", "pvi-pkg", String(ch.name || "")), " ",
            el("span", "pvi-ver",
              `${ch.before == null ? "—" : ch.before} → ${ch.after == null ? "removed" : ch.after}`));
          ul.append(li);
        }
        content.append(ul, el("p", "muted pvi-note",
          "PointillViz may not work as it should afterwards. In its own environment the tool " +
          "changes nothing."));
      } else {
        content.append(el("p", "pvi-lead",
          `${st.name} does not fit into PointillViz's environment. The package solver said:`));
        content.append(el("pre", "pvi-log pvi-solver", st.check.error || "Nothing more."));
      }
      this._installSay("");
      // A solve that failed here fails the same way for real, so only a list
      // of changes leaves the user "Install anyway".
      this._installButtons([
        changes.length ? ["Install anyway", "pvi-anyway", () => this._startInstall("shared")]
          : ["Cancel", "pvi-cancel", () => this.closeInstall()],
        ["Use own environment", "btn-primary pvi-own", () => this._startInstall("own")],
      ]);
    },

    async _startInstall(mode) {
      const st = this._install;
      if (!st) return false;
      Object.assign(st, { mode, view: "progress", stage: "download", log: [], jobId: null,
                          report: null, manifest: null, installed: null, error: null });
      this._renderInstall();
      this._renderStore();              // its store card now says Installing…
      this._renderUpdatePills();        // or its Update pill, that it is updating
      const res = await pluginFetch("/api/plugins/install", { source: st.source, mode });
      if (this._install !== st) return false;
      const job = res.ok ? res.body.job : null;
      st.jobId = (job && typeof job === "object") ? job.id : job;
      if (!st.jobId) {
        await this._endInstall(res.body || {}, false, "The server did not start the install.");
        return false;
      }
      this._pollJob(st);
      return true;
    },

    // Polled, not pushed: the host's job record is the whole state, and asking
    // for it again is always safe.
    async _pollJob(st) {
      const res = await pluginFetch(`/api/plugins/jobs?id=${encodeURIComponent(st.jobId)}`);
      if (this._install !== st || st.view !== "progress") return;
      const b = res.body || {};
      // A dropped connection is not a failed install — the job carries on on
      // the server — so the next poll simply asks again.
      if (b.code !== "network") {
        if (b.stage) st.stage = String(b.stage);
        if (Array.isArray(b.log)) st.log = b.log;
        if (b.status === "done") return this._endInstall(b, true);
        if (b.status === "error" || !res.ok) return this._endInstall(b, false);
        this._renderInstall();
      }
      setTimeout(() => this._pollJob(st), this._jobPollMs);
    },

    async _endInstall(body, ok, fallback) {
      const st = this._install;
      st.view = ok ? "done" : "error";
      st.report = body.report || null;
      st.manifest = body.manifest || null;
      st.installed = body.mode || null;
      if (Array.isArray(body.log)) st.log = body.log;
      // A job's failure is {code, message} under `error`; a refused request
      // speaks in `message`.
      st.error = ok ? null : String((body.error && typeof body.error === "object" && body.error.message)
        || errText(body, fallback || "The install did not finish."));
      this._renderInstall();
      // Shown in the dialog when it is open; otherwise under the Tools group,
      // where the user will look next.
      const shown = this._installOpen;
      if (!shown) this._install = null;
      if (ok) await this._afterInstall(body, !shown, st);   // which moves its card up
      else {
        this._renderStore();
        this._renderUpdatePills();
        this._showInstallFailure(st, !shown);
      }
    },

    _installProgress(content, st) {
      const done = st.view === "done", failed = st.view === "error";
      const at = done ? STAGES.length : Math.max(0, STAGES.indexOf(st.stage));
      const ol = el("ol", "pvi-stages");
      STAGES.forEach((stage, k) => {
        const word = stage === "download" && !st.source.id ? "Unpack" : STAGE_WORD[stage];
        const li = el("li", "pvi-stage", word);
        li.classList.add(k < at ? "is-done" : k > at ? "is-todo" : failed ? "is-failed" : "is-current");
        if (k === at) li.setAttribute("aria-current", "step");
        ol.append(li);
      });
      content.append(ol);
      // Where it runs: the job's answer once it is done ("app" for a tool
      // without an environment of its own, whatever was chosen), the choice
      // until then.
      const mode = st.installed || st.mode;
      const where = mode === "shared" ? " into PointillViz's environment"
        : mode === "own" ? " into its own environment" : "";
      const [, doing, did] = verbs(st);
      if (done) {
        const m = st.manifest || {};
        content.append(el("p", "pvi-outcome", `${did} ${m.name || st.name}` +
          `${m.version ? `${st.from != null ? " to" : ""} v${m.version}` : ""}${where}.`));
      } else if (failed) {
        content.append(el("p", "pvi-outcome pvt-err",
          `${st.name} was not ${did.toLowerCase()}: ${st.error}`));
      } else {
        content.append(el("p", "pvi-lead", `${doing} ${st.name}${where}.`));
        content.append(el("p", "muted pvi-stage-text", stageText(st)));
      }
      // The log is for watching and for failing; a finished install says
      // what matters in its report instead.
      const lines = (st.log || []).slice(-JOB_LOG_LINES).map(String);
      if (lines.length && !done) content.append(el("pre", "pvi-log", lines.join("\n")));
      if (done || failed) {
        const box = this._reportBox(st.report, failed);
        if (box) content.append(box);
      }
      this._installSay(done || failed ? "" : "Closing this window does not stop the install.");
      this._installButtons([["Close", done || failed ? "btn-primary pvi-done" : "pvi-hide",
                             () => this.closeInstall()]]);
    },

    async _afterInstall(body, withReport, st) {
      const m = (body && body.manifest) || {};
      const update = !!st && st.from != null;
      // Refetch rather than splice the new manifest into the list: `available`
      // and `reason` are the SERVER's answer for THIS dataset, and inventing
      // them here would be a second copy of check_requires in JavaScript. The
      // same refetch is what takes an updated tool's pill away.
      // AWAITED, because that refetch rewrites the status line this then writes.
      await this._loadInstalled();
      const status = this._groupEl && this._groupEl.querySelector(".pvt-group-status");
      if (status) {
        status.classList.remove("pvt-err");
        status.textContent = `${update ? "Updated" : "Installed"} ${m.name || m.id || "the tool"}` +
          `${m.version ? `${update ? " to" : ""} v${m.version}` : ""}.`;
      }
      // The report is worth showing even on success: the `imports` gate is
      // advisory and reports network / process / write / exec usage that a
      // user is entitled to see before they run the thing.
      if (withReport && body && body.report) this._showReport(body.report, false);
    },

    // The moment a tool AUTHOR learns what is wrong. Gate name, then its
    // message, one row each — never the raw JSON, in which this information
    // would be lost.
    _showInstallFailure(st, withReport) {
      const status = this._groupEl && this._groupEl.querySelector(".pvt-group-status");
      if (status) {
        status.classList.add("pvt-err");
        status.textContent = `${st.name} was not ${verbs(st)[2].toLowerCase()}: ${st.error}`;
      }
      if (withReport) this._showReport(st.report, true);
    },

    // Defensive about the report's shape: it is produced by the SDK's gates
    // and this renderer must not be the reason a failure becomes invisible.
    // null when there is nothing to say.
    _reportBox(report, failed) {
      if (!report) return null;
      const gates = normaliseGates(report);
      const box = el("div", "pvt-report");
      box.append(el("h5", "pvt-report-title",
        failed ? "Validation failed" : "Validation report"));
      const ul = el("ul", "pvt-report-list");
      for (const g of gates) {
        // A passing gate is not news. What a reader needs is the one that
        // FAILED, the advisory that WARNED, and the run of SKIPs underneath —
        // a wall of skips only explains itself next to the failure that caused
        // it, and nine green rows would bury both.
        if (g.status === "pass") continue;
        const li = el("li", `pvt-gate pvt-gate-${g.status}`);
        li.append(el("span", "pvt-gate-name", g.id));
        li.append(el("span", "pvt-gate-mark", GATE_MARK[g.status] || g.status));
        if (g.message) li.append(el("p", "pvt-gate-msg", g.message));
        // detail.notes is the one part of `detail` the validator promises: a
        // list of pre-formatted lines (a traceback tail, "tool.py:4  import
        // socket"). Monospace, because they are already laid out.
        for (const d of g.notes) li.append(el("pre", "pvt-gate-detail", d));
        ul.append(li);
      }
      // The disclosure the human is actually being asked to accept: this is
      // not a sandbox. Shown on SUCCESS too — "installed, and by the way it
      // imports socket" is the only version of this sentence that arrives in
      // time to matter.
      const risks = riskWords(report.risks);
      const imports = (report.imports || []).map(String);
      if (risks.length || imports.length) {
        const li = el("li", "pvt-gate pvt-gate-disclose");
        li.append(el("span", "pvt-gate-name", "what this tool touches"));
        if (risks.length) li.append(el("p", "pvt-gate-msg", `Uses ${risks.join(", ")}.`));
        if (imports.length) li.append(el("pre", "pvt-gate-detail", `imports ${imports.join(", ")}`));
        ul.append(li);
      }
      if (!ul.childNodes.length) return null;
      box.append(ul);
      return box;
    },

    // Under the Tools group's status line, for an install whose dialog was
    // closed before it ended. Replaces any previous report, so two installs
    // cannot stack two.
    _showReport(report, failed) {
      const box = this._reportBox(report, failed);
      const status = this._groupEl && this._groupEl.querySelector(".pvt-group-status");
      if (!box || !status) return;
      const old = this._groupEl.querySelector(".pvt-report");
      if (old) old.remove();
      status.after(box);
    },

    // A confirm, because uninstalling is the one action here that destroys
    // something the user cannot get back with a click — a tool installed from a
    // file may not exist in any store.
    async uninstall(id) {
      if (!id) return false;
      const entry = (this._list || []).find(p => p.manifest.id === id);
      const name = (entry && entry.manifest.name) || id;
      // What uninstall removes, by how the tool was installed: its folder
      // always, with its own environment inside it, or its packages from
      // PointillViz's environment.
      const mode = entry && entry.manifest.mode;
      const what = mode === "shared"
        ? "This deletes the tool and takes its packages out of PointillViz's environment."
        : mode === "own" ? "This deletes the tool and its own environment."
        : "This deletes the tool.";
      if (typeof confirm === "function"
          && !confirm(`Remove "${name}"? ${what} If you installed it from a file, ` +
                      "you will need that file to get it back.")) {
        return false;
      }
      const res = await pluginFetch("/api/plugins/uninstall", { id });
      const w = this._windows.get(id);
      if (!res.ok) {
        // Said where the button was: the tool's window, or — for a tool that
        // cannot be opened — the Tools group under its card.
        const where = (w && w._toolEl && w._toolEl.querySelector(".pvt-status"))
          || (this._groupEl && this._groupEl.querySelector(".pvt-group-status"));
        if (where) {
          where.classList.add("pvt-err");
          where.textContent = errText(res.body, "The tool could not be removed.");
        }
        return false;
      }
      this._dropWindow(id);
      this._loadInstalled();
      return true;
    },

    // /api/plugins/system, once per page unless `fresh`. A failure is
    // remembered as "no GPU, no shared environment", with the server's
    // sentence as the reason, so neither choice is offered on a guess.
    _loadSystem(fresh) {
      if (this._systemPromise && !fresh) return this._systemPromise;
      this._systemPromise = pluginFetch("/api/plugins/system").then((res) => {
        this._system = res.ok ? res.body : {
          gpu: false, shared_available: false,
          shared_reason: errText(res.body, "PointillViz could not say whether it is available."),
        };
        return this._system;
      });
      return this._systemPromise;
    },
  });

  // ---- the windows' construction and PLUGINS' answers for its active one ----

  // A tool id as part of an element id: what the manifest allows, and nothing
  // a selector would read as syntax. Never "_", which the ids inside a window
  // keep as the separator after the tool.
  function domSafe(id) { return String(id).replace(/[^A-Za-z0-9-]/g, "-"); }

  // A new window for one tool: its state, nothing on screen yet (open() builds
  // the element).
  function makeToolWindow(manifest) {
    const w = Object.create(TOOL_WINDOW);
    Object.assign(w, {
      _openId: String(manifest.id),      // the tool this window shows, for good
      _dom: "pvt-" + domSafe(manifest.id),
      _toolEl: null,
      _toolCtl: null,
      _seenMo: null,
      _values: defaultValues(manifest),  // param name -> current value
      _seeded: new Set(),       // "<dataset>|<param>" a genes preset has filled
      _deviceChoice: null,      // "cpu" | "gpu" once the user picks; null = the tool's default
      _runToken: 0,
      _running: false,
      _runId: null,             // the server's handle on the run in flight, for Cancel
      _cancelling: false,
      _cancelError: null,
      _cancelled: false,
      _result: null,
      // The params the run behind `_result` sent, frozen when it was sent:
      // what resultParams() reports, never the form's values, which move on.
      _resultParams: null,
      _resultAt: null,
      _logs: null,
      _seconds: null,
      _runError: null,
      _compositionMoved: false,
      // "done" | "failed": a run that ended out of sight and has not been
      // seen yet (the card's badge). null otherwise.
      _unseen: null,
      _showOnSeen: false,       // that run's map and arrows wait for the window to be seen
      _glyphsBack: false,       // the arrows were on when the window was closed
      // The per-cell maps a result can carry, each {fn, meta}: `cells` (a ramp)
      // and `labels` (categories). Only one colours the canvas at a time, and
      // _paintFn/_paintMeta are always that one.
      _cellsPaint: null,
      _labelsPaint: null,
      _paintFn: null,
      _paintMeta: null,         // {kind, label, …} for hover, colorbar and legend
      _glyphs: null,            // the normalised `vectors` payload PVVectorGlyphs draws
      _glyphsOn: false,         // ...and whether it is currently on the canvas
      _hiddenForViewExit: false,
      // A SWEEP (the manifest's "sweep"): {param, label, values, steps, index},
      // one result per value of the tool's declared sweep parameter, from ONE
      // run. The slider only indexes `steps`; `_result` is always the step it
      // points at.
      _sweep: null,
      _sweepForm: null,         // {param, from, to, steps} the sweep row submits
      _sweepScrub: null,        // one application per animation frame
      _sweepMeter: null,
      _runningSweep: false,
      _sweepFormOpen: false,    // "Edit" reopened the form under a sweep result
    });
    return w;
  }

  // PLUGINS answers for its ACTIVE window — the one opened, clicked or
  // brought back last: a window field read through PLUGINS is that window's,
  // and a window method PLUGINS does not have itself runs on that window.
  // Everything that concerns all windows (reset, the map, hover, closing
  // for a view exit) is PLUGINS' own and never forwarded.
  for (const key of Object.keys(makeToolWindow({ id: "-", params: [] }))) {
    if (Object.prototype.hasOwnProperty.call(PLUGINS, key)) continue;
    Object.defineProperty(PLUGINS, key, {
      configurable: true,
      get() { const w = this._activeWindow(); return w ? w[key] : null; },
      set(v) { const w = this._activeWindow(); if (w) w[key] = v; },
    });
  }
  // A window's own lifecycle is not forwarded: openTool and closeTool name
  // the tool, and destroy() belongs to reset() and uninstall().
  const NOT_FORWARDED = new Set(["open", "close", "destroy"]);
  for (const key of Object.keys(TOOL_WINDOW)) {
    if (NOT_FORWARDED.has(key) || Object.prototype.hasOwnProperty.call(PLUGINS, key)) continue;
    const value = TOOL_WINDOW[key];
    if (typeof value !== "function") {
      Object.defineProperty(PLUGINS, key, { configurable: true, value });
      continue;
    }
    PLUGINS[key] = function (...args) {
      const w = this._activeWindow();
      return w ? w[key](...args) : undefined;
    };
  }

  // The card's run badge, in words and in the card's name.
  const RUN_BADGE = { running: "Running…", done: "Done", failed: "Failed" };
  const RUN_BADGE_SAID = { running: "running", done: "done", failed: "failed" };

  // ---- helpers used by the module above -----------------------------------

  // The output kinds, in the words a user reads rather than the keys a tool
  // returns.
  const KIND_LABEL = {
    summary: "Summary", cells: "Map", labels: "Category map", vectors: "Arrows",
    table: "Table", series: "Chart", matrix: "Heatmap", radar: "Radar profiles",
    chord: "Chord diagram", views: "Custom views", images: "Figures", files: "Downloads",
  };

  // A tool's `language`, as the store's badge says it.
  const LANGUAGE_LABEL = { python: "Python", r: "R" };

  /**
   * True when version `a` is later than `b`. Pure. Dotted numbers compare as
   * numbers, so 1.10.0 is later than 1.9.0; anything that is not a number
   * compares as text, and a missing part counts as 0 — so a tool whose
   * installed manifest has no version at all is behind any published one.
   */
  function newerVersion(a, b) {
    const pa = String(a == null ? "" : a).split("."), pb = String(b == null ? "" : b).split(".");
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] || "0", y = pb[i] || "0";
      const nx = Number(x), ny = Number(y);
      const c = (Number.isFinite(nx) && Number.isFinite(ny)) ? nx - ny : x.localeCompare(y);
      if (c) return c > 0;
    }
    return false;
  }

  // The two places a tool's packages can go, in the order and the words the
  // install dialog offers them.
  const INSTALL_CHOICES = [
    { value: "own", title: "Own environment (recommended)",
      desc: "The tool gets a pixi environment of its own, inside its folder. Nothing " +
            "PointillViz uses can change." },
    { value: "shared", title: "PointillViz's environment",
      desc: "Its packages are added to the environment PointillViz runs in. This takes " +
            "less disk space, and you are warned first if it would change a package " +
            "PointillViz already has." },
  ];

  // Under "Own environment" on a computer without pixi.
  const NO_PIXI = "pixi is not installed, so a tool's own environment cannot be built here. " +
                  "Install it from https://pixi.sh.";

  /** The dialog's three words for this job: an install, or an update. Pure. */
  function verbs(st) {
    return st && st.from != null ? ["Update", "Updating", "Updated"]
      : ["Install", "Installing", "Installed"];
  }

  // An install job's stages (GET /api/plugins/jobs), as the dialog's steps.
  const STAGES = ["download", "environment", "gates", "done"];
  const STAGE_WORD = { download: "Download", environment: "Environment", gates: "Checks", done: "Done" };

  /** What the job is doing now, in a sentence. Pure. */
  function stageText(st) {
    if (st.stage === "environment") {
      return st.mode === "shared" ? "Adding its packages to PointillViz's environment…"
        : "Building its environment with pixi. The first build downloads its packages, " +
          "which can take a while.";
    }
    if (st.stage === "gates") return "Running the checks on a small test dataset, on the CPU…";
    return st.source && st.source.id ? "Downloading the tool…" : "Unpacking the tool…";
  }

  // The validator's risk kinds, in words. ONE map, read by both the install
  // dialog and the post-install report, so the same tool cannot be described
  // two ways in two places — the dialog saying "filesystem_write" and the
  // report saying something else is how a user stops trusting either.
  const RISK_LABEL = {
    network: "the network", subprocess: "subprocesses",
    filesystem_write: "file writes", dynamic_exec: "eval/exec",
    env: "environment variables",
  };
  const riskWords = (list) => (list || []).map(k => RISK_LABEL[k] || String(k));

  // The words a bool parameter reads as true when its value is not a boolean:
  // the SDK's own list (pointillviz_tool.manifest), so the form and the host
  // read "yes" the same way.
  const BOOL_TRUE = ["1", "true", "yes", "on"];

  /**
   * A bool parameter's value as the host's coerce_params reads it: a boolean
   * as itself, anything else true only when it is one of BOOL_TRUE in any
   * case, so nothing at all is false. Pure.
   */
  function boolValue(v) {
    return typeof v === "boolean" ? v : BOOL_TRUE.includes(String(v).toLowerCase());
  }

  /**
   * The manifest's declared defaults, before the user touches anything.
   *
   * A bool's default is read as the host reads it (boolValue): the normalised
   * manifest keeps what the author wrote, so a default of "true" must draw the
   * switch on, as the gates and the host run it, and not off.
   */
  function defaultValues(manifest) {
    const out = {};
    for (const p of (manifest.params || [])) {
      if (p.type === "genes") out[p.name] = clampGenes(p.default, Number(p.max_items) || 20);
      else if (p.type === "bool") out[p.name] = boolValue(p.default);
      else if (p.default != null) out[p.name] = p.default;
      else out[p.name] = "";
    }
    return out;
  }

  /**
   * A `genes` value, cut to the manifest's own ceiling. THE single enforcement
   * of max_items on this side, covering every way a value gets in — including
   * a manifest `default` longer than max_items, which would otherwise show
   * more chips than backend coerce_params would actually run. Pure.
   */
  function clampGenes(list, maxItems) {
    const arr = Array.isArray(list) ? list : (list ? [list] : []);
    return arr.map(String).slice(0, Math.max(0, maxItems));
  }

  /**
   * The names of the parameters the form shows for these values, as a Set.
   * Pure.
   *
   * The SDK's visible_params, rule for rule, because the host decides by the
   * same rule which values a run may use: what the form hides must be exactly
   * what the host ignores. A parameter without `show_when` is shown. One with
   * `"show_when": {"param": c, "in": [...]}` is shown while c is itself shown
   * and holds one of the listed values. c's value is the one in `values`, or
   * c's declared `default` when that is null, undefined or "", read as the
   * host's coerce_params reads it: a bool as true or false (a switch with no
   * value is off, which is how the form draws it), anything else as a string,
   * and a select with no value at all matches nothing.
   *
   * A show_when naming a parameter the manifest does not declare, or a chain
   * that loops back on itself, leaves its parameter shown, as the SDK does:
   * the host refuses such a manifest, and hiding a control over a mistake in
   * one would take an answer away from the user.
   */
  function visibleParams(manifest, values) {
    const params = (manifest && manifest.params) || [];
    const specs = new Map(params.map(p => [p.name, p]));
    const vals = values || {};
    const holds = (control, allowed) => {
      let v = vals[control.name];
      if (v === undefined || v === null || v === "") v = control.default;
      if (control.type === "bool") return allowed.includes(boolValue(v));
      if (v === undefined || v === null || v === "") return false;
      return allowed.some(a => String(a) === String(v));
    };
    const shown = (name) => {
      const seen = new Set([name]);
      let rule = specs.get(name).show_when;
      while (rule) {
        const control = typeof rule.param === "string" ? specs.get(rule.param) : undefined;
        if (!control || seen.has(rule.param)) return true;
        if (!holds(control, Array.isArray(rule.in) ? rule.in : [])) return false;
        seen.add(rule.param);
        rule = control.show_when;
      }
      return true;
    };
    return new Set(params.filter(p => shown(p.name)).map(p => p.name));
  }

  /**
   * The parameter a show_when chain starts from: `name`'s controlling
   * parameter, its controlling parameter, and so on up to the first that
   * declares none. Pure. Only for drawing: two dependent rows with the same
   * start belong to one choice.
   */
  function showRoot(specs, name) {
    const seen = new Set();
    let at = name;
    while (!seen.has(at)) {
      seen.add(at);
      const rule = (specs.get(at) || {}).show_when;
      if (!rule || typeof rule.param !== "string" || !specs.has(rule.param)) return at;
      at = rule.param;
    }
    return at;
  }

  /**
   * The `params` a run sends: the values the form holds, less every parameter
   * it hides. Pure.
   *
   * A hidden value is the user's answer to a question the form is no longer
   * asking — a gene picked before switching to a column — and the host gives
   * a hidden parameter its default, or None, whatever arrives. Not sending it
   * is the contract (PLUGINS.md), and the form keeps it for when the question
   * comes back. A tool without show_when shows every parameter, so this is
   * every value.
   */
  function runParams(manifest, values) {
    const shown = visibleParams(manifest, values);
    const out = {};
    for (const [name, v] of Object.entries(values || {})) if (shown.has(name)) out[name] = v;
    return out;
  }

  /**
   * The labels of every parameter the tool cannot run without and the user has
   * not answered. Pure.
   *
   * `optional: true` opts out; everything else must hold a value. A `bool` is
   * never unanswered — false IS an answer — and a `genes` picker needs at least
   * one gene, not a non-null array. A parameter the form hides (show_when) is
   * not being asked at all: it never blocks Run, not even with JSON that would
   * not parse, because the host ignores whatever it holds.
   */
  function missingRequired(manifest, values) {
    const shown = visibleParams(manifest, values);
    const out = [];
    for (const p of (manifest.params || [])) {
      if (!shown.has(p.name)) continue;
      const v = (values || {})[p.name];
      if (p.type === "json" && v != null && v !== "" && !validJSONSetting(v)) {
        out.push(`${p.label || p.name} (valid JSON object or array)`);
        continue;
      }
      if (p.optional) continue;
      const empty = p.type === "bool" ? false
        : p.type === "genes" ? !(Array.isArray(v) && v.length)
        : (v === undefined || v === null || v === "");
      if (empty) out.push(String(p.label || p.name));
    }
    return out;
  }

  function validJSONSetting(value) {
    try {
      const parsed = typeof value === "string" ? JSON.parse(value) : value;
      return parsed !== null && typeof parsed === "object";
    } catch { return false; }
  }

  function clampNum(raw, lo, hi, type) {
    let v = Number(raw);
    if (!Number.isFinite(v)) v = lo;
    v = Math.max(lo, Math.min(hi, v));
    return type === "int" ? Math.round(v) : v;
  }

  // The four gate statuses the SDK's gates emit, in the words a reader needs.
  // "warn" is NOT an error: it only ever comes from the advisory `imports`
  // gate, which discloses rather than refuses. "skip" covers a gate after a
  // failure and a gate that does not apply (`environment` for a tool with no
  // pixi.toml), and its message says which.
  const GATE_MARK = { fail: "failed", warn: "advisory", skip: "skipped", pass: "passed" };

  /**
   * A validation report's gate list -> [{id, required, status, message, notes}].
   * Pure.
   *
   * The shape is the SDK's (pointillviz_tool.validate), frozen: `gates`, each with `id`,
   * `required`, a four-valued `status` (NOT a boolean) and a one-sentence
   * `message` already written for a human. The only part of the free-form
   * `detail` this reads is `detail.notes`, the one key that file promises;
   * anything else there is gate-specific and rendering it would be guessing.
   * Missing pieces degrade to a readable row rather than throwing, because this
   * renderer is the only way a rejected bundle ever explains itself.
   */
  function normaliseGates(report) {
    const list = Array.isArray(report && report.gates) ? report.gates : [];
    return list.map(g => ({
      id: String(g.id || "gate"),
      required: g.required !== false,
      status: String(g.status || "pass").toLowerCase(),
      message: String(g.message || ""),
      notes: (g.detail && Array.isArray(g.detail.notes)) ? g.detail.notes.map(String) : [],
    }));
  }

  /** An <a> that opens in a new tab and tells that tab nothing about this one. */
  function externalLink(cls, text, href) {
    const a = el("a", cls, text);
    a.href = href;
    a.target = "_blank";
    a.rel = "noopener noreferrer";
    return a;
  }

  /**
   * A fresh run id for /api/plugins/run and /api/plugins/cancel. randomUUID
   * exists only in a secure context, and a viewer opened over plain http from
   * another machine is not one, so there is a fallback that is unique enough
   * for one browser's runs.
   */
  function newRunId() {
    const c = (typeof crypto !== "undefined") ? crypto : null;
    if (c && typeof c.randomUUID === "function") return c.randomUUID();
    return `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  }

  /**
   * An `images` entry -> a data: URL, or null. Pure. PNG arrives as base64
   * already; SVG arrives as text and is base64-encoded here (UTF-8 first), so
   * it can only ever be an <img> source and never markup on the page.
   */
  function imageSrc(img) {
    if (img && typeof img.png === "string" && img.png) return `data:image/png;base64,${img.png}`;
    if (img && typeof img.svg === "string" && img.svg) {
      const bytes = new TextEncoder().encode(img.svg);
      let bin = "";
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      }
      return `data:image/svg+xml;base64,${btoa(bin)}`;
    }
    return null;
  }

  /**
   * One tool figure at its own size, over the whole page: the page scrolls
   * when the figure is larger than the window. A click outside the figure, the
   * close button or Escape closes it, and focus goes back where it was. The
   * source is the same data: URL the panel shows, so it is still only an <img>.
   */
  function openFigure(src, title) {
    const back = document.activeElement;
    const shade = el("div", "pvt-figure-viewer");
    shade.setAttribute("role", "dialog");
    shade.setAttribute("aria-modal", "true");
    shade.setAttribute("aria-label", title);
    const img = el("img", "pvt-figure-full");
    img.alt = title;
    img.src = src;
    const close = el("button", "pvt-figure-close", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close the figure");
    shade.append(img, close);
    const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); done(); } };
    const done = () => {
      shade.remove();
      document.removeEventListener("keydown", onKey, true);
      if (back && back.isConnected) back.focus({ preventScroll: true });
    };
    shade.addEventListener("click", (e) => { if (e.target !== img) done(); });
    document.addEventListener("keydown", onKey, true);
    document.body.appendChild(shade);
    close.focus({ preventScroll: true });
  }

  // Exported for the tests, which run this module for real rather than
  // re-implementing its rules: a test that asserts against its own copy of
  // quantileDomain proves nothing about the copy the viewer ships.
  PLUGINS._parseSummary = parseSummary;
  PLUGINS._quantileDomain = quantileDomain;
  PLUGINS._rampFor = rampFor;
  PLUGINS._drawnRows = drawnRows;
  PLUGINS._drawnResult = drawnResult;
  PLUGINS._columnIsNumeric = columnIsNumeric;
  PLUGINS._normaliseGates = normaliseGates;
  PLUGINS._defaultValues = defaultValues;
  PLUGINS._missingRequired = missingRequired;
  PLUGINS._visibleParams = visibleParams;
  PLUGINS._imageSrc = imageSrc;
  PLUGINS._newerVersion = newerVersion;
  PLUGINS._noValueRGBA = NO_VALUE_RGBA;
  PLUGINS._makeToolWindow = makeToolWindow;
  PLUGINS.PAINT_KEY = PAINT_KEY;

  window.PLUGINS = PLUGINS;
})();
