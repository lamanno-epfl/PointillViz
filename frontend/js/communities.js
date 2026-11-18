// ---------------------------------------------------------------------------
// Embed > Cluster Analysis (UMAP Communities).
//
// Owns the whole "UMAP COMMUNITIES" section: the detail presets, the backend
// call and its polling, the result overview, the legend, the community
// selection, the cell-type composition, the annotation comparison, the
// marker-gene handoff and the CSV export. It also owns the dockable "Cluster
// Analysis" panel that section renders inside (see the "Cluster Analysis
// panel" block below) — tabs.js keeps only the "Open Cluster Analysis"
// launcher and a small dock anchor, the same split colocalization.js /
// diffexp.js / markerdotplot.js already use for their own panels.
//
// WHAT THIS IS, and what it is not. The groups come from HDBSCAN over the 2D
// coordinates of the embedding already on screen. They are NOT Leiden
// communities (that needs an expression/PCA neighbour graph PointillViz does
// not store — see the module docstring in backend/communities.py) and they are
// NOT cell types. Every string this module renders says so; nothing here may
// ever call them cell types or claim they are validated.
//
// STATE LIVES IN THIS MODULE, not in the DOM, and is keyed per dataset AND
// per embedding. tabs.js may rebuild the Embed panel at any time — a dataset
// switch, an atlas recomposition, a tab activation — and the finished result,
// the selection and the chosen annotation all survive it, because _render()
// redraws from _state rather than from what happened to be in the markup.
//
// ONE canonical result at a time: exactly one (dataset, embedding, preset)
// result is held, and asking for a different preset replaces it. There is no
// stack of results and no second cell universe — labels are indexed by the
// canonical 0-based PointillViz cell index, the same index cells.bin, the
// lasso, the highlight substrate and every other tab use.
// ---------------------------------------------------------------------------
const COMMUNITIES = {
  _hostEl: null,
  _ctx: null,
  _datasetName: null,
  _state: null,
  _inflight: 0,             // generation token; late responses are discarded
  _pollTimer: null,

  // The Cluster Analysis dockable panel — see the "Panel" section below.
  PANEL_ID: "cluster-analysis-panel",
  DOCK_KEY: "clusterAnalysis",
  _panelEl: null,
  _ctl: null,

  // The paint tab id. Deliberately "embed": this section lives in the Embed
  // tab, so the rail's painting dot, TABS.hoverInfo's routing and
  // TABS.markPainting all resolve to the tab the user is actually looking at.
  PAINT_TAB: "embed",

  DETAILS: [
    { id: "coarse", label: "Coarse",
      hint: "Fewer, larger, more stable groups." },
    { id: "medium", label: "Medium",
      hint: "A balanced starting point." },
    { id: "fine",   label: "Fine",
      hint: "More, smaller groups; more cells left unassigned." },
  ],
  DEFAULT_DETAIL: "medium",

  // Mirrored from backend/communities.py. -1 is HDBSCAN noise; -2 is a cell
  // the embedding never placed. Keeping them distinct is the whole point:
  // "we looked and it belongs to nothing" and "we never looked" are different
  // statements, and only the first is Unassigned.
  LABEL_NOISE: -1,
  LABEL_MISSING: -2,

  // Confidence -> colour. A community member never fades all the way to the
  // neutral grey, because grey is what Unassigned means: at confidence 0 a
  // member still keeps a quarter of its hue, so "weak member of Community 3"
  // stays visibly different from "member of nothing". Above that the mix is
  // linear in HDBSCAN's own probability — no invented cutoff, no threshold.
  CONF_FLOOR: 0.25,
  // Cells with no coordinate in this embedding: same neutral grey, visibly
  // fainter. They are drawn at all only in the tissue view (in the UMAP the
  // viewer hides them, since they have no position there).
  MISSING_ALPHA: 90,
  NORMAL_ALPHA: 200,

  // Annotation matrix. Reuses the Alluvial plot's existing Top-N + "Other"
  // convention and its neutral Other colour rather than inventing a second
  // one, so a field with hundreds of levels cannot grow the panel without
  // bound. See ALLUVIAL_MAX_CATEGORIES in alluvial.js.
  get MAX_ANNOTATION_COLUMNS() {
    return (typeof ALLUVIAL_MAX_CATEGORIES === "number")
      ? ALLUVIAL_MAX_CATEGORIES : 10;
  },
  get OTHER_COLOR() {
    return (typeof ALLUVIAL_OTHER_COLOR === "string")
      ? ALLUVIAL_OTHER_COLOR : "#7a7f96";
  },

  // Mirrored from backend/diffexp.py's MIN_GROUP_CELLS. Used only to word the
  // marker-gene button's disabled state before the request; the backend still
  // enforces it.
  MIN_MARKER_CELLS: 3,
  // Below this an "Unassigned" composition is noise rather than a finding.
  MIN_ANALYSABLE_CELLS: 3,

  POLL_MS: 700,

  _blankState() {
    return {
      detail: this.DEFAULT_DETAIL,   // the preset the NEXT run will use
      embedName: null,               // embedding the result belongs to
      result: null,                  // {summary, labels, confidence}
      running: false,
      pct: 0,
      msg: "",
      error: null,                   // {code, message}
      selected: null,                // community id, LABEL_NOISE, or null
      annotationField: null,         // Compare-annotations descriptor field
      paintActive: false,
    };
  },

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------
  mount(hostEl, ctx) {
    if (!hostEl || !ctx) return;
    const name = ctx.meta?.name || null;
    if (name !== this._datasetName) this.resetForDatasetSwitch();
    this._ctx = ctx;
    this._datasetName = name;
    if (!this._state) this._state = this._blankState();
    this._hostEl = hostEl;
    this._render();
  },

  // Dataset switch (VIEWER.open) and atlas recomposition (ATLAS.recompose).
  // Everything goes: the labels are indexed against a cell universe that no
  // longer exists, so keeping any of it could only mislead. The highlight and
  // the paint are dropped through the SHARED viewer paths, never by writing
  // viewer internals directly.
  resetForDatasetSwitch() {
    this._inflight++;
    this._stopPolling();
    this._releaseHighlight();
    this._releasePaint();
    this._state = null;
    this._datasetName = null;
    this._hostEl = null;
    // The Cluster Analysis panel is opened via a button and never rebuilt by
    // tabs.js, so — like the marker panel below, and like every other
    // float-capable analysis panel on a dataset switch — it is torn down
    // here rather than left to show the previous dataset's results the next
    // time it is opened.
    if (this._panelEl) {
      if (typeof DOCKABLE_PANELS !== "undefined") DOCKABLE_PANELS.destroy(this.DOCK_KEY);
      if (this._panelEl.parentNode) this._panelEl.parentNode.removeChild(this._panelEl);
      this._panelEl = null;
      this._ctl = null;
    }
    // The marker panel's ranking is indexed against the cell universe that
    // just went away. It is its own module with its own lifecycle, so it is
    // ASKED to reset rather than reached into; viewer.js calls it directly too,
    // and both paths are idempotent.
    if (typeof COMMUNITY_MARKERS !== "undefined") {
      COMMUNITY_MARKERS.resetForDatasetSwitch();
    }
  },

  // The user picked a different embedding in the Embed tab. A result derived
  // from the previous one describes different geometry, so it is dropped —
  // but the chosen preset is kept, because that is a preference, not a result.
  onEmbeddingChanged(name) {
    const s = this._state;
    if (!s) return;
    if (s.embedName && s.embedName === name) return;
    this._inflight++;
    this._stopPolling();
    this._releaseHighlight();
    this._releasePaint();
    const detail = s.detail;
    this._state = this._blankState();
    this._state.detail = detail;
    this._invalidateMarkers(
      "The embedding changed, so these marker genes no longer describe the "
      + "current communities. Find marker genes again.");
    this._render();
  },

  // Called by the Embed tab's onActivate. Two jobs: redraw from state (the
  // panel may have been rebuilt), and re-assert the highlight if a community
  // is selected but something else cleared the shared substrate in the
  // meantime — hovering another tab's legend does exactly that.
  onActivate(ctx) {
    if (ctx) this._ctx = ctx;
    this._render();
    this._reassertHighlight();
  },

  hasResult() {
    return !!(this._state && this._state.result);
  },

  // -------------------------------------------------------------------------
  // Cluster Analysis panel — the dockable window this whole section, and the
  // Community Marker Genes hand-off, live inside. tabs.js keeps only the
  // "Open Cluster Analysis" launcher and a small, never-innerHTML'd dock
  // anchor (.embed-cluster-dock-host); the panel element, its dock controller
  // and what mount()/_render() draw into are owned entirely here — the same
  // split diffexp.js, colocalization.js and markerdotplot.js already use.
  // -------------------------------------------------------------------------
  // The launcher's one job: get the SAME instance on screen, never a second
  // one. _ensurePanel() builds it at most once; every later call only
  // (re)mounts this section's content into it and either raises an
  // already-floating panel or, the very first time, undocks it into the
  // shared floating layer — it never rebuilds and it never itself starts a
  // computation. Community detection still only ever starts from the
  // explicit "Find communities" click inside.
  openPanel(ctx) {
    const c = ctx || this._ctx;
    const name = (c && c.meta && c.meta.name) || null;
    // Settle a dataset change BEFORE the panel chrome exists. mount() below
    // runs this SAME check and calls resetForDatasetSwitch() itself when it
    // sees one — which also tears down _panelEl (see resetForDatasetSwitch)
    // — so without settling _datasetName here first, a first-ever open would
    // have _ensurePanel() build the panel and then mount()'s own check would
    // immediately destroy the panel this very call just built.
    if (name !== this._datasetName) {
      this.resetForDatasetSwitch();
      this._datasetName = name;
    }
    const panel = this._ensurePanel();
    if (!panel) return false;
    panel.style.display = "";
    const body = panel.querySelector(".ca-communities-host");
    if (body) this.mount(body, c);
    const markerHost = panel.querySelector(".ca-markers-host");
    if (markerHost && typeof COMMUNITY_MARKERS !== "undefined") {
      COMMUNITY_MARKERS.mount(markerHost, c);
    }
    if (this._ctl) {
      if (this._ctl.isFloating()) {
        this._ctl.bringToFront();
      } else if (!panel.parentNode) {
        // Never placed anywhere yet — undock() is the single placement path
        // (appends into the shared floating layer, wires drag/resize, places
        // at the shared anchor, raises). A panel the USER has since docked
        // back into the Embed tab (panel.parentNode set, isFloating() still
        // false) is left exactly where they put it: it is already visible,
        // because the launcher that reached this code lives in that same tab.
        this._ctl.undock();
      }
    }
    // Opening never clears a spotlight; put a still-selected community's
    // highlight back if something else dropped it while the panel was shut.
    this._reassertHighlight();
    return true;
  },

  // Hidden, never destroyed — the result, the selection, the chosen
  // annotation and the marker panel all survive, exactly like every other
  // close-only floating panel (Export data, the two plugin panels). Only a
  // dataset switch tears the panel itself down (resetForDatasetSwitch above).
  closePanel() {
    if (this._panelEl) this._panelEl.style.display = "none";
    return true;
  },

  isPanelOpen() {
    return !!(this._panelEl && this._panelEl.style.display !== "none");
  },

  // While DOCKED this panel is ordinary Embed tab content: the .view cascade
  // already hides the whole tab on the way out, exactly like Colocalization,
  // Ridgeline and the other dockable panels, so only the FLOATING instance is
  // hidden here.
  hideForViewExit() {
    if (this._ctl && this._ctl.isFloating()) this.closePanel();
    return true;
  },

  // Resolved fresh on every dock/undock rather than cached: the Embed tab can
  // rebuild its DOM on a fresh dataset, and a stale reference here would make
  // dock() silently target a detached node forever.
  _dockAnchorEl() {
    return document.querySelector("#tab-panel-embed .embed-cluster-dock-host");
  },

  _ensurePanel() {
    if (this._panelEl) return this._panelEl;
    if (typeof DOCKABLE_PANELS === "undefined") return null;
    const p = document.createElement("div");
    p.id = this.PANEL_ID;
    p.className = "cluster-analysis-panel pv-panel-chrome";
    p.setAttribute("role", "dialog");
    p.setAttribute("aria-label", "Cluster Analysis");
    // A real <header>, a DIRECT child: PANEL_INTERACTIONS picks its drag
    // handle with `:scope > header`, and PANEL_RAIL injects the minimize
    // button into .pv-panel-actions the same way it does for every other
    // floating analysis panel.
    p.innerHTML = `
      <header class="ca-header pv-panel-header">
        <h4 class="ca-title pv-panel-title">
          <span class="material-symbols-outlined" aria-hidden="true">hub</span>
          Cluster Analysis</h4>
        <span class="ca-grip pv-panel-grip" aria-hidden="true"></span>
        <div class="ca-header-actions pv-panel-actions">
          <button type="button" class="btn-mini pv-panel-dock-btn ca-undock"
                  aria-label="Open Cluster Analysis as a floating panel"
                  title="Open as floating panel">⧉</button>
          <button type="button" class="btn-mini pv-panel-dock-btn ca-dock"
                  aria-label="Dock Cluster Analysis into the Embed tab"
                  title="Dock into Embed">⇤</button>
          <button type="button" class="btn-mini ca-close"
                  aria-label="Close Cluster Analysis" title="Close">&times;</button>
        </div>
      </header>
      <div class="ca-body pv-panel-body">
        <div class="ca-communities-host"></div>
        <div class="ca-markers-host"></div>
      </div>`;
    this._panelEl = p;
    p.querySelector(".ca-close").addEventListener("click", () => this.closePanel());
    p.querySelector(".ca-undock").addEventListener("click", (e) => {
      e.stopPropagation();
      if (this._ctl) this._ctl.undock();
    });
    p.querySelector(".ca-dock").addEventListener("click", (e) => {
      e.stopPropagation();
      if (this._ctl) this._ctl.dock();
    });
    // Created DOCKED-but-detached and undocked on open, exactly like Export
    // data (dataexport.js): undock() is the single placement path that
    // appends into the shared floating layer, wires drag/resize, places at
    // the shared anchor and raises. UNLIKE Export data this panel keeps a
    // real dock target — the Embed tab's own anchor — so a user who prefers
    // it inline can dock it back; dock() simply refuses while that anchor is
    // not in the document and the panel stays floating.
    this._ctl = DOCKABLE_PANELS.create({
      key: this.DOCK_KEY,
      panel: p,
      dockHost: () => this._dockAnchorEl(),
      undockButton: ".ca-undock",
      dockButton: ".ca-dock",
    });
    return p;
  },

  // -------------------------------------------------------------------------
  // Running
  // -------------------------------------------------------------------------
  _embeddingName() {
    // The embedding the SECTION acts on is whatever the Embed tab's picker
    // currently names — one selector, not two.
    const panel = document.getElementById("tab-panel-embed");
    const sel = panel && panel.querySelector(".embed-pick");
    if (sel && sel.value) return sel.value;
    if (typeof VIEWER !== "undefined" && VIEWER.embedName) return VIEWER.embedName;
    const embs = this._ctx?.meta?.embeddings || [];
    return embs.length ? embs[0].name : null;
  },

  _atlasBody() {
    if (typeof ATLAS === "undefined" || !ATLAS.active) return {};
    const comp = ATLAS.composition();
    return comp ? { atlas_composition: comp } : {};
  },

  async run(detail) {
    const s = this._state;
    if (!s || s.running) return;
    const embedName = this._embeddingName();
    if (!embedName) return;
    if (detail) s.detail = detail;

    // A new run invalidates the old result, its selection and its paint before
    // anything else: leaving the previous colours on screen while a different
    // preset computes would show labels that no longer match the legend.
    this._releaseHighlight();
    this._releasePaint();
    // A new run produces a new result key, so any marker ranking on screen was
    // computed against communities that are about to stop existing.
    this._invalidateMarkers(
      "The communities were recomputed, so these marker genes are out of "
      + "date. Find marker genes again.");
    s.result = null;
    s.selected = null;
    s.error = null;
    s.running = true;
    s.pct = 0;
    s.msg = "starting";
    s.embedName = embedName;
    this._render();

    const token = ++this._inflight;
    const body = {
      dataset: this._datasetName,
      embedding: embedName,
      detail: s.detail,
      ...this._atlasBody(),
    };

    let payload;
    try {
      payload = await apiJSON("/api/communities", body);
    } catch (err) {
      if (token !== this._inflight) return;      // superseded or dataset gone
      return this._fail(this._errorFrom(err,
        "The community detection could not be reached. Check that "
        + "the server is running and try again."));
    }
    if (token !== this._inflight) return;

    if (payload && payload.status === "running" && payload.job_id) {
      this._poll(payload.job_id, body, token);
      return;
    }
    this._accept(payload, token);
  },

  // The job poller. Mirrors the QC backfill's contract: the job record never
  // carries the payload, so on "done" the same POST is repeated and answered
  // from the server's cache.
  _poll(jobId, body, token) {
    this._stopPolling();
    const tick = async () => {
      if (token !== this._inflight) return;
      let job;
      try {
        job = await apiGET(`/api/communities/job?id=${encodeURIComponent(jobId)}`);
      } catch (err) {
        if (token !== this._inflight) return;
        return this._fail(this._errorFrom(err,
          "Lost contact with the community detection. Try again."));
      }
      if (token !== this._inflight) return;
      if (job.status === "running") {
        const s = this._state;
        if (s) { s.pct = job.pct || 0; s.msg = job.msg || ""; }
        this._render();
        this._pollTimer = setTimeout(tick, this.POLL_MS);
        return;
      }
      if (job.status === "error") {
        return this._fail({ code: job.code || "failed",
                            message: job.error || "The community detection failed." });
      }
      // done -> ask for the (now cached) result through the one endpoint that
      // ever returns one.
      let payload;
      try {
        payload = await apiJSON("/api/communities", body);
      } catch (err) {
        if (token !== this._inflight) return;
        return this._fail(this._errorFrom(err,
          "The finished communities could not be loaded. Try again."));
      }
      if (token !== this._inflight) return;
      this._accept(payload, token);
    };
    this._pollTimer = setTimeout(tick, this.POLL_MS);
  },

  _stopPolling() {
    if (this._pollTimer) { clearTimeout(this._pollTimer); this._pollTimer = null; }
  },

  // The ONE place a rejected request becomes a displayable error.
  //
  // Two genuinely different situations, and conflating them would make a
  // detailed 503 read as "the server is down":
  //   * the server ANSWERED and said why (HTTP 400/503 with {code, error}) —
  //     that sentence is the most useful thing anyone can show, so it is used
  //     verbatim and never overwritten with a guess;
  //   * fetch itself failed — no status, no body, nothing was answered — and
  //     only then is the generic unreachable message correct.
  // apiJSON/apiGET carry `status` and `payload` on the Error for exactly this
  // (see util.js). `fallback` is the wording for the second case only.
  _errorFrom(err, fallback) {
    const payload = err && err.payload;
    if (err && err.status) {
      const message = (payload && (payload.error || payload.message)) || null;
      return {
        code: (payload && payload.code) || `http_${err.status}`,
        message: message
          // The server answered but not in the structured shape — say that,
          // rather than blaming the network for a reply that did arrive.
          || `The server rejected the request (HTTP ${err.status}).`,
        status: err.status,
      };
    }
    return { code: "network", message: fallback };
  },

  _fail(error) {
    // Terminal by construction: the poll timer is cleared here, and nothing
    // reschedules it without a fresh run(), so an error can never leave a
    // poller running behind the message.
    this._stopPolling();
    const s = this._state;
    if (!s) return;
    s.running = false;
    s.error = error;
    this._render();
  },

  _accept(payload, token) {
    if (token !== this._inflight) return;
    this._stopPolling();
    const s = this._state;
    if (!s) return;
    s.running = false;
    if (!payload || payload.status !== "ok") {
      s.error = {
        code: payload?.code || "failed",
        message: payload?.error || "The community detection failed.",
      };
      this._render();
      return;
    }
    const n = this._ctx?.meta?.n_cells || 0;
    const labels = _pvDecodeI32(payload.labels_b64, n);
    const confidence = _pvDecodeF32(payload.confidence_b64, n);
    // A payload whose arrays do not span this dataset belongs to a different
    // cell universe — refuse it rather than index into it.
    if (!labels || !confidence || labels.length !== n || confidence.length !== n) {
      s.error = {
        code: "stale",
        message: "The result did not match this dataset. Run the detection "
               + "again.",
      };
      this._render();
      return;
    }
    s.result = { summary: payload, labels, confidence };
    s.error = null;
    this._render();
    // Colouring the plot is the point of the button, so a finished run paints
    // straight away — through the shared setPaint path, like every other tab.
    this.activatePaint();
  },

  // -------------------------------------------------------------------------
  // Colour
  // -------------------------------------------------------------------------
  // ONE derivation, read by everything that draws a community: the UMAP paint,
  // the tissue paint (the same paint function), the legend swatches, the
  // annotation matrix's row labels and the colour handed to the marker-gene
  // panel. Nothing downstream picks a colour of its own.
  //
  // A community whose cells are MORE THAN HALF one cell type is drawn in that
  // cell type's own stored colour, so the UMAP reads against the Types tab
  // without a second legend. The majority is strict (> 50% of every cell in
  // the community, cells with no cell type included in the denominator) and is
  // decided on the canonical encoded index, never on a name — no case folding,
  // no renaming, no new cell-type palette, and meta.cell_type_colors is only
  // ever read.
  //
  // Everything else keeps a community colour of its own from the SAME shared
  // paletteForN the app already uses, chosen to avoid the hexes the majority
  // communities just took. Those communities are not labelled "mixed" and are
  // not treated differently anywhere else — this is a colour choice only.
  _palette() {
    const s = this._state;
    const res = s && s.result;
    const n = res?.summary?.n_communities || 0;
    const sig = this._paletteSignature(n);
    if (!this._paletteCache || this._paletteCacheSig !== sig) {
      this._paletteCache = this._derivePalette(n);
      this._paletteCacheSig = sig;
    }
    return this._paletteCache;
  },

  // What the mapping depends on. Keyed on the community RESULT key rather than
  // the community count: that sha1 already covers dataset, embedding,
  // coordinate fingerprint and preset, so a new run, a preset change, an
  // embedding change and a dataset switch each produce a different key and
  // cannot reuse the previous colours. The cell-type colours are folded in too
  // because the Types tab's colour picker rewrites meta.cell_type_colors in
  // place (tabs.js) — a recoloured cell type must move its communities with
  // it. Nothing here changes between two renders of the same result, so
  // re-rendering is stable, and a geometry switch touches none of it.
  _paletteSignature(n) {
    const res = this._state && this._state.result;
    const key = res?.summary?.key || "-";
    const meta = this._ctx?.meta;
    const types = meta?.cell_types || [];
    const colors = meta?.cell_type_colors || {};
    let ct = "";
    for (let i = 0; i < types.length; i++) ct += types[i] + "=" + (colors[types[i]] || "") + ";";
    return `${this._datasetName || "-"}|${key}|${n}|${ct}`;
  },

  // Per-community majority cell type, or -1. One pass over the labels.
  // Returns null when this dataset has no primary cell-type annotation at all,
  // which is the signal to fall back to the plain community palette.
  _majorityTypes(n) {
    const res = this._state && this._state.result;
    const ctx = this._ctx;
    const arr = ctx?.fields?.cell_type_idx;
    const types = ctx?.meta?.cell_types;
    if (!res || !arr || !types || !types.length) return null;
    const labels = res.labels;
    const nTypes = types.length;
    const counts = new Uint32Array(n * nTypes);
    const totals = new Uint32Array(n);
    const missingIdx = (ctx?.meta?.cell_type_missing_idx ?? 255);
    for (let i = 0; i < labels.length; i++) {
      const lab = labels[i];
      if (lab < 0 || lab >= n) continue;
      totals[lab]++;                       // every cell counts in the denominator
      const t = arr[i];
      // The missing-cell-type sentinel is the TOP value of the column's dtype,
      // so it is 255 only while cell_type_idx is u8. Past 254 cell types the
      // column is promoted to u16 and 255 names a REAL type — hardcoding it
      // here would silently drop that type's cells from every community's
      // majority vote. meta.cell_type_missing_idx is the canonical answer;
      // the ?? 255 fallback covers datasets converted without it.
      if (t === missingIdx || t >= nTypes) continue;   // no cell type: no vote
      counts[lab * nTypes + t]++;
    }
    const out = new Int32Array(n).fill(-1);
    for (let c = 0; c < n; c++) {
      const half = totals[c] / 2;
      for (let t = 0; t < nTypes; t++) {
        if (counts[c * nTypes + t] > half) { out[c] = t; break; }   // strict, so at most one
      }
    }
    return out;
  },

  _derivePalette(n) {
    const toRgb = (hex) => (typeof hexToRgb === "function") ? hexToRgb(hex) : [136, 136, 136];
    // The plain paletteForN mapping: the fallback for every community that has
    // no usable majority colour — and for the whole dataset when there is no
    // cell-type annotation to consult.
    const base = (typeof paletteForN === "function") ? paletteForN(n) : [];
    const fallback = (c) => toRgb(base[c] || "#888888");

    const majority = this._majorityTypes(n);
    if (!majority) return Array.from({ length: n }, (_, c) => fallback(c));

    const types = this._ctx.meta.cell_types;
    const colorsMap = this._ctx.meta.cell_type_colors || {};
    const norm = (h) => (typeof normalizeHex === "function") ? normalizeHex(h)
      : (typeof h === "string" && /^#[0-9a-fA-F]{6}$/.test(h) ? h.toLowerCase() : null);

    const out = new Array(n);
    const taken = new Set();
    const needsOwn = [];
    for (let c = 0; c < n; c++) {
      const t = majority[c];
      const hex = t >= 0 ? norm(colorsMap[types[t]]) : null;
      if (hex) { out[c] = toRgb(hex); taken.add(hex); }
      else needsOwn.push(c);               // no majority, or no valid stored colour
    }
    if (!needsOwn.length) return out;

    // A pool from the SAME shared palette, long enough that skipping the hexes
    // the majority communities already took still leaves one per remaining
    // community. Walked in order and consumed in community-id order, so the
    // assignment is deterministic and two mixed communities cannot collide.
    const pool = (typeof paletteForN === "function")
      ? paletteForN(needsOwn.length + taken.size + 8) : [];
    let p = 0;
    for (const c of needsOwn) {
      let hex = null;
      while (p < pool.length) {
        const cand = norm(pool[p++]);
        if (cand && !taken.has(cand)) { hex = cand; break; }
      }
      // Pool exhausted (only possible with an unusual number of distinct
      // cell-type colours): the plain index colour is still deterministic.
      out[c] = hex ? toRgb(hex) : fallback(c);
      if (hex) taken.add(hex);
    }
    return out;
  },

  _neutral() {
    return (typeof NEUTRAL_CONTEXT_RGB !== "undefined")
      ? NEUTRAL_CONTEXT_RGB : [110, 120, 140];
  },

  colorHex(id) {
    if (id === this.LABEL_NOISE || id === this.LABEL_MISSING) {
      const g = this._neutral();
      return (typeof rgbToHex === "function") ? rgbToHex(g[0], g[1], g[2]) : "#6e7a8c";
    }
    const rgb = this._palette()[id] || [136, 136, 136];
    return (typeof rgbToHex === "function")
      ? rgbToHex(rgb[0], rgb[1], rgb[2]) : "#888888";
  },

  // The paint function handed to VIEWER.setPaint. Reads the two per-cell
  // arrays and nothing else; it never consults geometry, so the SAME function
  // colours the UMAP and the tissue identically — that is what makes "Show in
  // tissue" a pure geometry switch rather than a recomputation.
  _paintFn() {
    const s = this._state;
    const res = s && s.result;
    if (!res) return null;
    const labels = res.labels, conf = res.confidence;
    // Primed here, then read through the instance on every call rather than
    // captured: the mapping can legitimately change under a live paint (a cell
    // type recoloured in the Types tab moves its majority communities with
    // it), and a captured array would leave the canvas disagreeing with the
    // legend. _palette() itself is cached, so this stays one array lookup.
    this._palette();
    const self = this;
    const grey = this._neutral();
    const floor = this.CONF_FLOOR;
    const missingAlpha = this.MISSING_ALPHA;
    const alpha = this.NORMAL_ALPHA;
    return (i) => {
      const lab = labels[i];
      if (lab === this.LABEL_MISSING) {
        // Never confused with noise: same neutral, visibly fainter, and the
        // tooltip says "no coordinate in this embedding".
        return [grey[0], grey[1], grey[2], missingAlpha];
      }
      if (lab < 0) return [grey[0], grey[1], grey[2], alpha];
      const pal = self._paletteCache;
      const c = pal && pal[lab];
      if (!c) return [grey[0], grey[1], grey[2], alpha];
      const p = conf[i];
      const w = floor + (1 - floor) * (Number.isFinite(p) ? Math.max(0, Math.min(1, p)) : 1);
      return [
        (c[0] * w + grey[0] * (1 - w)) | 0,
        (c[1] * w + grey[1] * (1 - w)) | 0,
        (c[2] * w + grey[2] * (1 - w)) | 0,
        alpha,
      ];
    };
  },

  activatePaint() {
    const fn = this._paintFn();
    if (!fn || typeof VIEWER === "undefined") return false;
    this._state.paintActive = true;
    VIEWER.setPaint(this.PAINT_TAB, fn);
    this._render();
    return true;
  },

  // Only ever gives the paint BACK; never installs someone else's. Clearing to
  // no paint is what the viewer already does when a tab stops painting; the
  // Types and Genes tabs are the way back to Cell types or Gene colouring.
  _releasePaint() {
    const s = this._state;
    if (!s || !s.paintActive) return;
    s.paintActive = false;
    if (typeof VIEWER !== "undefined" && VIEWER.paintTabId === this.PAINT_TAB) {
      VIEWER.setPaint(null, null);
    }
  },

  isPainting() {
    return !!(this._state && this._state.paintActive
      && typeof VIEWER !== "undefined" && VIEWER.paintTabId === this.PAINT_TAB);
  },

  // Short name for this colouring, read via the Embed tab's paintDescription()
  // hook by VIEWER.describePaint(). Names the detail preset too, because two
  // presets over the same embedding are genuinely different colourings.
  paintDescription() {
    const sum = this._state && this._state.result && this._state.result.summary;
    if (!sum) return "UMAP Communities";
    return `Communities (${sum.detail_label || sum.detail})`;
  },

  // -------------------------------------------------------------------------
  // Selection — the SHARED highlight substrate, never a lasso selection.
  //
  // A community selection is an exploratory spotlight: it dims everything
  // else and changes nothing about what is selected in the app's sense.
  // POLYGON.selectedIndices and VIEWER._selectionMask are deliberately
  // untouched — writing either would turn a look into a region, and Region
  // Comparison, the region summary and the lasso exports would all silently
  // inherit it.
  // -------------------------------------------------------------------------
  select(id) {
    const s = this._state;
    if (!s || !s.result) return;
    if (s.selected === id) return this.clearSelection();
    s.selected = id;
    this._applyHighlight();
    this._render();
  },

  clearSelection() {
    const s = this._state;
    if (!s) return;
    // Release BEFORE forgetting what was selected: _releaseHighlight only
    // clears a highlight this module put there, and it decides that by
    // reading s.selected. Nulling first would make it a no-op and leave the
    // spotlight on screen with no selected row to explain it.
    this._releaseHighlight();
    s.selected = null;
    this._render();
  },

  _memberIndices(id) {
    const res = this._state?.result;
    if (!res) return null;
    const labels = res.labels;
    const set = new Set();
    for (let i = 0; i < labels.length; i++) if (labels[i] === id) set.add(i);
    return set;
  },

  _applyHighlight() {
    const s = this._state;
    if (!s || s.selected === null || typeof VIEWER === "undefined") return;
    const set = this._memberIndices(s.selected);
    if (set && set.size) VIEWER.setHighlight(set);
    else VIEWER.clearHighlight?.();
  },

  _releaseHighlight() {
    if (typeof VIEWER === "undefined") return;
    // Only clear a highlight this module is responsible for. A lasso brush or
    // another tab's spotlight is not ours to drop.
    if (this._state && this._state.selected !== null) VIEWER.clearHighlight?.();
  },

  // The shared highlight substrate has exactly one occupant, and other tabs
  // legitimately clear it (the categorical legends spotlight on hover and drop
  // it on mouseleave). When the user comes back to this section with a
  // community still selected, put it back rather than showing a selected row
  // over an unhighlighted plot.
  _reassertHighlight() {
    const s = this._state;
    if (!s || s.selected === null || typeof VIEWER === "undefined") return;
    if (VIEWER.highlight && VIEWER.highlight.size) return;
    this._applyHighlight();
  },

  // -------------------------------------------------------------------------
  // Geometry — "Show in tissue" / "Back to UMAP"
  // -------------------------------------------------------------------------
  // Nothing is recomputed, re-sorted or spatially re-clustered: setGeometry
  // swaps the coordinate buffer and preserves the paint function, and the
  // paint function is indexed by the canonical cell index, so the same cells
  // keep the same colours. The community assignment still comes only from the
  // UMAP; the tissue view only shows where those cells are.
  async toggleGeometry() {
    const s = this._state;
    if (!s || typeof VIEWER === "undefined") return;
    const name = s.embedName || this._embeddingName();
    if (VIEWER.geometryMode === "embedding") {
      await VIEWER.setGeometry("spatial");
    } else {
      if (!name) return;
      await VIEWER.setGeometry("embedding", name);
    }
    // The highlight survives a geometry swap by construction (it is a set of
    // cell indices, and _buildColors re-applies it every repaint); this only
    // covers the case where something cleared it while the user was away.
    this._reassertHighlight();
    // The Embed tab's own Show-on-UMAP button reads the same geometry, so it
    // has to relabel too — one geometry, two buttons that must agree.
    const tab = (typeof TABS !== "undefined")
      ? TABS.built?.find(t => t.id === "embed") : null;
    if (tab && tab.mod.syncShowButton) tab.mod.syncShowButton();
    this._render();
  },

  // -------------------------------------------------------------------------
  // Cell-type composition of the selected community
  // -------------------------------------------------------------------------
  // Uses the dataset's PRIMARY cell-type column with its stored labels and
  // stored colours — the same ones the Types tab paints with. No second
  // cell-type palette, and no re-derivation of what a cell type is.
  _composition() {
    const s = this._state;
    const ctx = this._ctx;
    if (!s || !s.result || s.selected === null || !ctx) return null;
    const arr = ctx.fields?.cell_type_idx;
    const types = ctx.meta?.cell_types;
    if (!arr || !types || !types.length) return null;

    const labels = s.result.labels;
    const counts = new Uint32Array(types.length);
    const missingIdx = (ctx.meta?.cell_type_missing_idx ?? 255);
    let total = 0, unknown = 0;
    for (let i = 0; i < labels.length; i++) {
      if (labels[i] !== s.selected) continue;
      total++;
      const v = arr[i];
      // Same canonical sentinel as the majority vote above: at more than 254
      // cell types the missing value is 65535, and 255 is an ordinary type
      // that must be counted rather than folded into "No cell type".
      if (v === missingIdx || v >= counts.length) { unknown++; continue; }
      counts[v]++;
    }
    if (!total) return null;
    const colorsMap = ctx.meta.cell_type_colors || {};
    const rows = [];
    for (let t = 0; t < types.length; t++) {
      if (!counts[t]) continue;
      rows.push({ label: types[t], color: colorsMap[types[t]] || "#888888",
                  n: counts[t], frac: counts[t] / total });
    }
    // The counts must add up to the community exactly, so cells whose
    // cell-type value is the missing sentinel are reported as their own row
    // rather than quietly dropped from the denominator.
    if (unknown) {
      rows.push({ label: "No cell type", color: this.OTHER_COLOR,
                  n: unknown, frac: unknown / total, isMissing: true });
    }
    rows.sort((a, b) => b.n - a.n || a.label.localeCompare(b.label));
    return { total, rows };
  },

  // -------------------------------------------------------------------------
  // Compare annotations — a community x annotation cross-table
  // -------------------------------------------------------------------------
  // The descriptor list is getAlluvialDescriptors(), the SAME gate every other
  // categorical chooser in the app uses; it is what keeps technical and pure
  // index columns out, and it is not re-implemented here.
  _descriptors() {
    const ctx = this._ctx;
    if (!ctx || typeof getAlluvialDescriptors !== "function") return [];
    return getAlluvialDescriptors(ctx.meta, ctx.fields) || [];
  },

  _descriptor() {
    const s = this._state;
    if (!s || !s.annotationField) return null;
    return this._descriptors().find(d => d.field === s.annotationField) || null;
  },

  // Rows are the communities of THIS result plus Unassigned — never a second,
  // independently derived grouping. Columns are the annotation's levels,
  // reduced to the Alluvial plot's Top-N + "Other" so a field with hundreds of
  // levels cannot grow the panel without bound.
  _matrix() {
    const s = this._state;
    const ctx = this._ctx;
    const d = this._descriptor();
    if (!s || !s.result || !d || !ctx) return null;
    const arr = ctx.fields?.[d.field];
    if (!arr) return null;

    const labels = s.result.labels;
    const nComm = s.result.summary.n_communities || 0;
    const levels = d.levels || [];
    const missing = d.missingValue ?? 255;

    // One pass: per-level totals (to pick the columns) and the full
    // community x level table.
    const totals = new Float64Array(levels.length);
    const table = [];
    const rowIds = [];
    for (let c = 0; c < nComm; c++) rowIds.push(c);
    rowIds.push(this.LABEL_NOISE);
    const rowOf = new Map(rowIds.map((id, r) => [id, r]));
    for (let r = 0; r < rowIds.length; r++) table.push(new Float64Array(levels.length + 1));

    const rowTotals = new Float64Array(rowIds.length);
    for (let i = 0; i < labels.length; i++) {
      const lab = labels[i];
      if (lab === this.LABEL_MISSING) continue;   // never clustered at all
      const r = rowOf.get(lab);
      if (r === undefined) continue;
      const v = arr[i];
      const col = (v === missing || v >= levels.length) ? levels.length : v;
      table[r][col]++;
      rowTotals[r]++;
      if (col < levels.length) totals[col]++;
    }

    // Column choice: the most abundant levels overall, so every row is read
    // against the same columns.
    const order = Array.from(levels.keys())
      .filter(i => totals[i] > 0)
      .sort((a, b) => totals[b] - totals[a] || a - b);
    const cap = this.MAX_ANNOTATION_COLUMNS;
    let cols, folded = [];
    if (order.length > cap) {
      cols = order.slice(0, cap - 1);
      folded = order.slice(cap - 1);
    } else {
      cols = order;
    }

    const columns = cols.map(i => ({
      label: levels[i],
      color: (d.colors && d.colors[levels[i]]) || this.colorHexForLevel(d, i),
      levelIdx: i,
    }));
    if (folded.length) {
      columns.push({ label: "Other", color: this.OTHER_COLOR, folded });
    }
    // Cells whose annotation value is the missing sentinel get their own
    // column, for the same reason the composition gets its own row: the
    // percentages must add to 100 without hiding anything.
    const anyMissing = table.some(row => row[levels.length] > 0);
    if (anyMissing) columns.push({ label: "Missing", color: this.OTHER_COLOR, missing: true });

    const rows = rowIds.map((id, r) => {
      const cells = columns.map(col => {
        let n = 0;
        if (col.missing) n = table[r][levels.length];
        else if (col.folded) for (const i of col.folded) n += table[r][i];
        else n = table[r][col.levelIdx];
        return { n, frac: rowTotals[r] ? n / rowTotals[r] : 0 };
      });
      return {
        id,
        label: id === this.LABEL_NOISE ? "Unassigned" : `Community ${id + 1}`,
        total: rowTotals[r],
        cells,
      };
    }).filter(row => row.total > 0);

    return { columns, rows, fieldLabel: d.fieldLabel };
  },

  // Fallback colour for an annotation level with no stored colour: the shared
  // per-index palette, same as diffexp.js's _colorIn does.
  colorHexForLevel(descriptor, i) {
    if (typeof paletteForN !== "function") return "#888888";
    return (paletteForN((descriptor.levels || []).length) || [])[i] || "#888888";
  },

  // -------------------------------------------------------------------------
  // Marker genes — hands off to the EXISTING Analysis panel
  // -------------------------------------------------------------------------
  // No second volcano, no second violin, no second statistic: COMMUNITY_MARKERS
  // is a SECOND INSTANCE of the diffexp.js panel (same prototype, same
  // renderers, same backend statistic), owning its own element, dock
  // controller, state and request token. Opening it never touches the Genes >
  // Analysis panel, and the two can be on screen at once.
  canFindMarkers() {
    const s = this._state;
    if (!s || !s.result || s.selected === null) return false;
    if (!(this._ctx?.meta?.genes?.n_genes > 0)) return false;
    if (typeof COMMUNITY_MARKERS === "undefined"
        || !COMMUNITY_MARKERS.openForCommunity) return false;
    return this._selectedSize() >= this.MIN_MARKER_CELLS;
  },

  _selectedSize() {
    const s = this._state;
    if (!s || !s.result || s.selected === null) return 0;
    if (s.selected === this.LABEL_NOISE) return s.result.summary.n_unassigned || 0;
    const c = (s.result.summary.communities || [])
      .find(x => x.id === s.selected);
    return c ? c.n_cells : 0;
  },

  _selectedLabel() {
    const s = this._state;
    if (!s || s.selected === null) return "";
    return s.selected === this.LABEL_NOISE
      ? "Unassigned" : `Community ${s.selected + 1}`;
  },

  // Tell the marker panel its groups are gone. Deliberately does NOT close or
  // move the panel: the user put it where it is, and a panel that vanished on
  // a preset click would be worse than one that says it is out of date.
  _invalidateMarkers(reason) {
    if (typeof COMMUNITY_MARKERS === "undefined") return;
    if (!COMMUNITY_MARKERS.invalidateSource) return;
    COMMUNITY_MARKERS.invalidateSource(reason);
  },

  findMarkers() {
    const s = this._state;
    if (!this.canFindMarkers()) return false;
    return COMMUNITY_MARKERS.openForCommunity(this._ctx, {
      key: s.result.summary.key,
      community: s.selected,
      groupLabel: this._selectedLabel(),
      detailLabel: s.result.summary.detail_label,
      embedding: s.result.summary.embedding,
      color: this.colorHex(s.selected),
      atlas: this._atlasBody().atlas_composition || null,
    });
  },

  // -------------------------------------------------------------------------
  // CSV export
  // -------------------------------------------------------------------------
  // Every cell of the dataset, in canonical cell-index order, with exactly
  // what the screen shows. Purely local: a Blob and an <a download>, the same
  // convention screenshot.js uses. Nothing is sent anywhere.
  exportCSV() {
    const s = this._state;
    if (!s || !s.result) return false;
    const { labels, confidence, summary } = s.result;
    const out = ["cell_index,community,confidence"];
    for (let i = 0; i < labels.length; i++) {
      const lab = labels[i];
      if (lab === this.LABEL_MISSING) {
        // No coordinate in this embedding: it was never clustered, so there is
        // no confidence to report and the field is left empty rather than
        // filled with a zero that would read as "certainly nothing".
        out.push(`${i},Missing embedding,`);
      } else if (lab === this.LABEL_NOISE) {
        out.push(`${i},Unassigned,${this._fmtConf(confidence[i])}`);
      } else {
        out.push(`${i},Community ${lab + 1},${this._fmtConf(confidence[i])}`);
      }
    }
    const blob = new Blob([out.join("\n") + "\n"], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = [
      this._datasetName || "dataset",
      summary.embedding || "embedding",
      summary.detail || "medium",
      "communities",
    ].join("_").replace(/[^A-Za-z0-9_.-]+/g, "_") + ".csv";
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 4000);
    return true;
  },

  _fmtConf(v) {
    return Number.isFinite(v) ? v.toFixed(4) : "";
  },

  // -------------------------------------------------------------------------
  // Hover — routed here by TABS.hoverInfo while this section owns the paint
  // -------------------------------------------------------------------------
  hover(i) {
    const s = this._state;
    if (!s || !s.result || !this.isPainting()) return "";
    const lab = s.result.labels[i];
    if (lab === this.LABEL_MISSING) {
      return `<span class="muted">Community:</span> no coordinate in `
           + `${this._esc(s.result.summary.embedding)}`;
    }
    if (lab === this.LABEL_NOISE) {
      return `<span class="muted">Community:</span> Unassigned`;
    }
    const p = s.result.confidence[i];
    return `<span class="muted">Community:</span> ${lab + 1}`
         + `<br><span class="muted">Membership confidence:</span> `
         + `${Number.isFinite(p) ? p.toFixed(2) : "—"}`;
  },

  // -------------------------------------------------------------------------
  // Rendering
  // -------------------------------------------------------------------------
  _esc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  },

  _num(n) { return Number(n || 0).toLocaleString("en-US"); },
  _pct(f) { return `${(100 * (f || 0)).toFixed(1)}%`; },

  _render() {
    const host = this._hostEl;
    if (!host) return;
    const s = this._state;
    if (!s) { host.innerHTML = ""; return; }
    const esc = (v) => this._esc(v);

    host.innerHTML = `
      <h4 class="embed-color-h">UMAP Communities</h4>
      <p class="muted uc-desc">Exploratory groups derived from the displayed
        UMAP geometry. Not cell types, and not Leiden communities.</p>

      <div class="uc-detail">
        <span class="uc-lbl">Detail</span>
        <div class="panel-actions uc-detail-btns" role="group"
             aria-label="Community detail level">
          ${this.DETAILS.map(d => `
            <button type="button" class="btn-mini uc-detail-btn${
                d.id === s.detail ? " active" : ""}"
              data-detail="${d.id}" aria-pressed="${d.id === s.detail}"
              title="${esc(d.hint)}">${esc(d.label)}</button>`).join("")}
        </div>
      </div>

      <div class="panel-actions uc-run-row">
        <button type="button" class="btn btn-primary uc-run" ${s.running ? "disabled" : ""}>
          ${s.running ? "Finding communities…" : "Find communities"}</button>
      </div>

      <div class="uc-body">${this._bodyHtml(esc)}</div>`;

    this._wire();
  },

  _bodyHtml(esc) {
    const s = this._state;
    if (s.running) {
      return `<div class="uc-state uc-running" role="status">
        <span class="de-spinner" aria-hidden="true"></span>
        ${esc(s.msg || "working")}${s.pct ? ` · ${s.pct}%` : ""}</div>`;
    }
    if (s.error) {
      // A missing optional dependency is not a failure and not an outage: the
      // server answered, correctly, that this one feature is not installed.
      // Saying "could not find communities" would blame the data, and saying
      // "check the server is running" would blame a server that just replied.
      // The version and the install command stay in the BACKEND's sentence
      // (backend/communities.py::hdbscan_available) so there is no second copy
      // here to drift out of date.
      if (s.error.code === "hdbscan_unavailable") {
        return `<div class="uc-state uc-unavailable" role="status">
          <strong>UMAP Communities unavailable.</strong>
          ${esc(s.error.message)}</div>`;
      }
      return `<div class="uc-state uc-error" role="alert">
        <strong>Could not find communities.</strong> ${esc(s.error.message)}</div>`;
    }
    if (!s.result) {
      return `<div class="uc-state">Run HDBSCAN over the coordinates of the
        selected embedding to group the cells you can see.</div>`;
    }

    const sum = s.result.summary;
    return `
      <div class="uc-summary">
        <p class="uc-headline">${this._num(sum.n_communities)}
          ${sum.n_communities === 1 ? "community" : "communities"} ·
          ${this._num(sum.n_valid)} cells ·
          ${this._pct(sum.frac_unassigned)} unassigned</p>
        <p class="muted uc-method" title="${esc(sum.params_label)}">
          ${esc(sum.detail_label)} · ${esc(sum.params_label)}${
            sum.cached ? " · cached" : ` · ${sum.elapsed_s}s`}</p>
        ${sum.n_missing ? `<p class="muted uc-missing">${this._num(sum.n_missing)}
          cells have no coordinate in ${esc(sum.embedding)} and were not
          clustered.</p>` : ""}
      </div>

      <div class="panel-actions uc-actions">
        <button type="button" class="btn-mini uc-geometry">${
          (typeof VIEWER !== "undefined" && VIEWER.geometryMode === "embedding")
            ? "Show in tissue" : "Back to UMAP"}</button>
        <button type="button" class="btn-mini uc-export">Export communities</button>
      </div>

      <ul class="legend uc-legend">${this._legendHtml(esc)}</ul>
      ${s.selected !== null ? `
        <div class="panel-actions uc-selection-actions">
          <button type="button" class="btn-mini uc-clear">Clear selection</button>
        </div>
        ${this._compositionHtml(esc)}
        ${this._annotationHtml(esc)}
        ${this._markersHtml(esc)}` : ""}`;
  },

  _legendHtml(esc) {
    const s = this._state;
    const sum = s.result.summary;
    const rows = (sum.communities || []).map(c => ({
      id: c.id, label: c.label, n: c.n_cells, frac: c.frac,
    }));
    if (sum.n_unassigned) {
      rows.push({ id: this.LABEL_NOISE, label: "Unassigned",
                  n: sum.n_unassigned, frac: sum.frac_unassigned });
    }
    if (!rows.length) {
      return `<li class="muted">HDBSCAN found no community at this detail
        level — every cell fell below the density threshold. Try Coarse.</li>`;
    }
    return rows.map(r => `
      <li data-community="${r.id}" class="${s.selected === r.id ? "selected" : ""}"
          role="option" tabindex="-1"
          aria-selected="${s.selected === r.id}"
          title="${esc(r.label)} — ${this._num(r.n)} cells, ${this._pct(r.frac)}">
        <span class="swatch" style="background:${esc(this.colorHex(r.id))}"
              aria-hidden="true"></span>
        <span class="label">${esc(r.label)}</span>
        <span class="count">${this._num(r.n)} · ${this._pct(r.frac)}</span>
      </li>`).join("");
  },

  _compositionHtml(esc) {
    const comp = this._composition();
    const label = this._selectedLabel();
    if (!comp) {
      return `<div class="uc-sub">
        <h5 class="uc-h2">Cell-type composition</h5>
        <p class="muted">This dataset has no cell-type column to break
          ${esc(label)} down by.</p></div>`;
    }
    if (comp.total < this.MIN_ANALYSABLE_CELLS) {
      return `<div class="uc-sub">
        <h5 class="uc-h2">Cell-type composition</h5>
        <p class="muted">${esc(label)} has only ${this._num(comp.total)} cells —
          too few to describe.</p></div>`;
    }
    const bar = comp.rows.map(r => `
      <span class="uc-bar-seg" style="width:${(100 * r.frac).toFixed(3)}%;
        background:${esc(r.color)}" title="${esc(r.label)} — ${this._num(r.n)}
        (${this._pct(r.frac)})"></span>`).join("");
    return `<div class="uc-sub">
      <h5 class="uc-h2">Cell-type composition</h5>
      <p class="muted uc-sub-note">${esc(label)} · ${this._num(comp.total)} cells</p>
      <div class="uc-bar" role="img"
        aria-label="Cell-type composition of ${esc(label)}">${bar}</div>
      <ul class="legend uc-comp-list">
        ${comp.rows.map(r => `
          <li title="${esc(r.label)} — ${this._num(r.n)} (${this._pct(r.frac)})">
            <span class="swatch" style="background:${esc(r.color)}"
                  aria-hidden="true"></span>
            <span class="label">${esc(r.label)}</span>
            <span class="count">${this._num(r.n)} · ${this._pct(r.frac)}</span>
          </li>`).join("")}
      </ul></div>`;
  },

  _annotationHtml(esc) {
    const s = this._state;
    const descs = this._descriptors();
    if (!descs.length) {
      return `<div class="uc-sub">
        <h5 class="uc-h2">Compare annotations</h5>
        <p class="muted">This dataset has no categorical annotation to compare
          against.</p></div>`;
    }
    const picker = `
      <label class="uc-lbl uc-annot-lbl" for="uc-annot">Annotation</label>
      <select class="input pv-flat-select uc-annot" id="uc-annot"
              aria-label="Annotation to compare the communities against">
        <option value=""${s.annotationField ? "" : " selected"}>Select an annotation…</option>
        ${descs.map(d => `<option value="${esc(d.field)}"${
          d.field === s.annotationField ? " selected" : ""
        }>${esc(d.fieldLabel)}</option>`).join("")}
      </select>`;

    const m = this._matrix();
    if (!m) {
      return `<div class="uc-sub">
        <h5 class="uc-h2">Compare annotations</h5>
        ${picker}
        <p class="muted uc-sub-note">Pick an annotation to see how it is
          distributed across the communities.</p></div>`;
    }
    // Percent WITHIN the community, so the rows are comparable to each other
    // regardless of how differently sized they are. The exact count is in the
    // tooltip of every cell.
    return `<div class="uc-sub">
      <h5 class="uc-h2">Compare annotations</h5>
      ${picker}
      <p class="muted uc-sub-note">Share of each community, by
        ${esc(m.fieldLabel)}. Hover a cell for exact counts.</p>
      <div class="uc-matrix-scroll">
      <table class="uc-matrix">
        <thead><tr><th scope="col" class="uc-matrix-corner">Community</th>
          ${m.columns.map(c => `<th scope="col" title="${esc(c.label)}">
            <span class="uc-matrix-swatch" style="background:${esc(c.color)}"
              aria-hidden="true"></span>${esc(c.label)}</th>`).join("")}
        </tr></thead>
        <tbody>
          ${m.rows.map(r => `<tr${r.id === s.selected ? ' class="selected"' : ""}>
            <th scope="row" title="${esc(r.label)} — ${this._num(r.total)} cells">
              <span class="uc-matrix-swatch"
                style="background:${esc(this.colorHex(r.id))}"
                aria-hidden="true"></span>${esc(r.label)}</th>
            ${r.cells.map((c, ci) => `<td
              title="${esc(r.label)} × ${esc(m.columns[ci].label)}: ${this._num(c.n)} cells (${this._pct(c.frac)})"
              style="background:${this._heat(c.frac)}">${
                c.frac >= 0.005 ? this._pct(c.frac) : "·"}</td>`).join("")}
          </tr>`).join("")}
        </tbody>
      </table></div></div>`;
  },

  // Cell shading for the matrix. One accent at varying strength rather than a
  // second categorical scheme, and expressed through color-mix on the existing
  // theme tokens so it stays legible in both themes.
  _heat(frac) {
    const f = Math.max(0, Math.min(1, frac || 0));
    if (f <= 0) return "transparent";
    return `color-mix(in srgb, var(--accent) ${(f * 60).toFixed(1)}%, transparent)`;
  },

  _markersHtml(esc) {
    const label = this._selectedLabel();
    const size = this._selectedSize();
    if (!(this._ctx?.meta?.genes?.n_genes > 0)) return "";
    if (size < this.MIN_MARKER_CELLS) {
      return `<div class="uc-sub">
        <h5 class="uc-h2">Marker genes</h5>
        <p class="muted">${esc(label)} has ${this._num(size)} cells — at least
          ${this.MIN_MARKER_CELLS} are needed to test for markers.</p></div>`;
    }
    return `<div class="uc-sub">
      <h5 class="uc-h2">Marker genes</h5>
      <p class="muted uc-sub-note">${esc(label)} vs all other UMAP cells,
        Wilcoxon rank-sum with BH correction — the same test as
        Genes → Analysis.</p>
      <div class="panel-actions">
        <button type="button" class="btn-mini uc-markers">Find marker genes</button>
      </div></div>`;
  },

  _wire() {
    const host = this._hostEl;
    if (!host) return;

    host.querySelectorAll(".uc-detail-btn").forEach(btn => {
      btn.onclick = () => {
        const s = this._state;
        if (!s || s.running) return;
        // Choosing a preset only ARMS it. Computation starts on the explicit
        // "Find communities" click and nowhere else.
        s.detail = btn.dataset.detail;
        this._render();
      };
    });

    const run = host.querySelector(".uc-run");
    if (run) run.onclick = () => this.run();

    const geo = host.querySelector(".uc-geometry");
    if (geo) geo.onclick = () => this.toggleGeometry();

    const exp = host.querySelector(".uc-export");
    if (exp) exp.onclick = () => this.exportCSV();

    const clear = host.querySelector(".uc-clear");
    if (clear) clear.onclick = () => this.clearSelection();

    const legend = host.querySelector(".uc-legend");
    if (legend) {
      if (typeof pvListbox === "function") pvListbox(legend, { label: "Communities" });
      legend.onclick = (e) => {
        const li = e.target.closest("li[data-community]");
        if (!li) return;
        this.select(parseInt(li.dataset.community, 10));
      };
      if (typeof pvSyncRoving === "function") pvSyncRoving(legend);
    }

    const annot = host.querySelector(".uc-annot");
    if (annot) {
      annot.onchange = () => {
        const s = this._state;
        if (!s) return;
        s.annotationField = annot.value || null;
        this._render();
      };
    }

    const markers = host.querySelector(".uc-markers");
    if (markers) markers.onclick = () => this.findMarkers();
  },
};

// base64 → Int32Array / Float32Array. Same shape as surfaceDepth.js's
// _decodeF32; kept local so neither module depends on the other's internals.
function _pvDecodeB64(b64) {
  if (typeof b64 !== "string" || !b64) return null;
  const bin = atob(b64);
  const buf = new ArrayBuffer(bin.length);
  const u8 = new Uint8Array(buf);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return buf;
}
function _pvDecodeI32(b64, n) {
  const buf = _pvDecodeB64(b64);
  if (!buf) return null;
  const a = new Int32Array(buf);
  return (n && a.length !== n) ? a.subarray(0, n) : a;
}
function _pvDecodeF32(b64, n) {
  const buf = _pvDecodeB64(b64);
  if (!buf) return null;
  const a = new Float32Array(buf);
  return (n && a.length !== n) ? a.subarray(0, n) : a;
}
